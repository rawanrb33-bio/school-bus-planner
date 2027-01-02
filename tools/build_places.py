"""Makes planner/places.npz: the names that a driver knows a place by. These are the
names of the streets in roads.npz, of neighbourhoods and villages, and of landmarks
such as mosques, schools and pharmacies.

    pip install numpy pyarrow shapely requests
    python tools/build_places.py /tmp/places

Run it again after every new roads.npz, because the streets are matched by their number.
It reads the parts about Jordan from two open copies of OpenStreetMap and keeps them in
the folder given (about 10 minutes, mostly for Daylight, which has to be read in full):

- Overture Maps, https://docs.overturemaps.org: streets, neighbourhoods and the outlines
  of schools, hospitals, parks and mosques
- Daylight, https://daylightmap.org, its last release (November 2024): single points, such
  as a pharmacy or a small mosque

Both are made from OpenStreetMap, © OpenStreetMap contributors, licence ODbL. Overture also
lists shops from Facebook pages. Don't use those: when we compared them with schools and
hospitals on OpenStreetMap, a quarter were more than 400 metres from the right place.
"""
import io
import json
import re
import sys
import time
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import requests
import shapely

OVERTURE = "https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com", "release/2026-12-16.0/theme="
DAYLIGHT = "https://daylight-openstreetmap.s3.us-west-2.amazonaws.com", "parquet/osm_features/release%3Dv1.58/type%3Dnode/"
BOX = (34.8, 29.1, 39.4, 33.45)  # west, south, east and north of Jordan
ROADS = Path(__file__).parent.parent / "planner" / "roads.npz"
OUT = ROADS.with_name("places.npz")
METRES = np.array([111_195 * np.cos(np.radians(32)), 111_195])  # in one degree of longitude and of latitude
DRIVING = ("motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street", "unknown", "service")
STREET, AREA, LANDMARK = 0, 1, 2

# What to call a landmark when its name doesn't say so: the first word, and the other words that do say it.
CALLED = {
    "mosque": ("مسجد", "مسجد|جامع|مصلى"), "church": ("كنيسة", "كنيسة|دير|كاتدرائية"),
    "school": ("مدرسة", "مدرس|مدارس|روضة|أكاديمي|كلية|معهد|مركز"), "hospital": ("مستشفى", "مستشف|مركز|مدينة"),
    "clinic": ("مركز صحي", "مركز|عياد|مستوصف|مجمع"), "pharmacy": ("صيدلية", "صيدلي"),
    "bank": ("بنك", "بنك|مصرف"), "fuel": ("محطة", "محط|كازي|محروقات"), "police": ("مركز أمن", "أمن|شرط|مركز|مديرية"),
    "supermarket": ("سوبرماركت", "ماركت|سوق|أسواق|مول|بقالة|هايبر|تموين|المؤسسة"), "mall": ("مول", "مول|مجمع|سنتر|مركز|سوق"),
    "bakery": ("مخبز", "مخبز|مخابز|فرن|أفران|حلويات"), "park": ("حديقة", "حديق|حدائق|منتزه|متنزه"),
    "college": ("كلية", "كلية|جامعة|معهد|أكاديمي|مركز"), "university": ("جامعة", "جامعة|كلية|معهد"), "stadium": ("ملعب", "ملعب|ستاد|مدينة|نادي"),
    "library": ("مكتبة", "مكتبة|مركز"), "post_office": ("بريد", "بريد"), "fire_station": ("دفاع مدني", "دفاع|إطفاء"),
    "bus_station": ("مجمع باصات", "مجمع|محطة|موقف"), "hotel": ("فندق", "فندق|أجنحة|شقق|نزل"),
}
TYPES = {  # the same kinds under OpenStreetMap's and Overture's own names
    "place_of_worship": "mosque", "kindergarten": "school", "doctors": "clinic", "convenience": "supermarket", "department_store": "mall",
    "cathedral": "church", "chapel": "church",
}


# ---------- reading Jordan's part of files that hold the whole world ----------

class Remote(io.RawIOBase):
    """A file on the internet, of which only the parts that are needed are fetched."""

    def __init__(self, url):
        self.url, self.at, self.web = url, 0, requests.Session()
        self.size = int(self.web.head(url, timeout=60).headers["Content-Length"])

    def readable(self):
        return True

    seekable = readable

    def tell(self):
        return self.at

    def seek(self, to, how=0):
        self.at = to + (0, self.at, self.size)[how]
        return self.at

    def read(self, n=-1):
        n = self.size - self.at if n is None or n < 0 else min(n, self.size - self.at)
        if n <= 0:
            return b""
        for wait in (1, 5, 20, None):
            try:
                got = self.web.get(self.url, headers={"Range": f"bytes={self.at}-{self.at + n - 1}"}, timeout=120)
                got.raise_for_status()
                break
            except requests.RequestException:
                if wait is None:
                    raise
                time.sleep(wait)
        self.at += n
        return got.content


def files(server, folder):
    listing = requests.get(f"{server}/?list-type=2&prefix={folder}&max-keys=1000", timeout=60).text
    return [f"{server}/{key}" for key in re.findall(r"<Key>([^<]+)</Key>", listing)]


def in_box(west, east, south, north):
    return pc.and_(pc.and_(pc.less_equal(west, BOX[2]), pc.greater_equal(east, BOX[0])),
                   pc.and_(pc.less_equal(south, BOX[3]), pc.greater_equal(north, BOX[1])))


def overture(folder, kind, columns):
    """One of Overture's tables, for the box around Jordan. Its files are sorted by place, so most can be skipped."""
    path = folder / f"{kind.split('=')[-1]}.parquet"
    if not path.exists():
        def read(url):
            file = pq.ParquetFile(Remote(url))
            number = {file.metadata.schema.column(i).path: i for i in range(file.metadata.num_columns)}
            for g in range(file.metadata.num_row_groups):
                size = [file.metadata.row_group(g).column(number["bbox." + side]).statistics for side in ("xmin", "xmax", "ymin", "ymax")]
                if size[0].min <= BOX[2] and size[1].max >= BOX[0] and size[2].min <= BOX[3] and size[3].max >= BOX[1]:
                    part = file.read_row_group(g, columns=list({*columns, "bbox"}))
                    box = part["bbox"].combine_chunks()
                    yield part.filter(in_box(*(pc.struct_field(box, side) for side in ("xmin", "xmax", "ymin", "ymax"))))

        with ThreadPoolExecutor(12) as pool:
            parts = pool.map(lambda url: list(read(url)), files(OVERTURE[0], OVERTURE[1] + kind + "/"))
            pq.write_table(pa.concat_tables(part for found in parts for part in found), path)
    return pq.read_table(path, columns=columns)


def daylight_piece(job):
    url, g = job
    file = pq.ParquetFile(Remote(url))
    where = file.read_row_group(g, columns=["min_lon", "min_lat"])
    near = in_box(where["min_lon"], where["min_lon"], where["min_lat"], where["min_lat"])
    where, tags = where.filter(near), file.read_row_group(g, columns=["tags"]).filter(near)["tags"]
    return [(lat, lng, dict(t)) for lat, lng, t in zip(where["min_lat"].to_pylist(), where["min_lon"].to_pylist(), tags.to_pylist())
            if any(key.startswith("name") for key, _ in t)]


def daylight(folder):
    """The named points of OpenStreetMap around Jordan: [(lat, lng, tags)]."""
    path = folder / "points.json"
    if not path.exists():
        urls = files(*DAYLIGHT)
        jobs = [(url, g) for url in urls for g in range(pq.ParquetFile(Remote(url)).metadata.num_row_groups)]
        with ProcessPoolExecutor(6) as pool:
            path.write_text(json.dumps([point for piece in pool.map(daylight_piece, jobs) for point in piece], ensure_ascii=False))
    return json.loads(path.read_text())


# ---------- names ----------

def arabic(name):
    """A usable Arabic name, or None."""
    name = re.sub(r"\s+", " ", str(name or "")).strip(" -،,.")
    return name if re.search("[\u0620-\u064a]{2}", name) and not re.search("[A-Za-z\u0590-\u05ff]|لا يوجد", name) and len(name) <= 60 else None


def overture_name(names):
    return names and (arabic(dict(names["common"] or []).get("ar")) or arabic(names["primary"]))


def street_name(names):
    name = overture_name(names)
    if not name:
        return None
    name = re.sub(r"^(ش\.?|شاع|شارغ) ", "شارع ", name)
    known = re.match("شارع|طريق|الطريق|ممر|دو[اّ]+ر|الدوار|درج|جسر|ميدان|ساحة|نفق|أوتوستراد|اوتوستراد|سكة|مثلث|إشارة|تقاطع", name)
    return name if known else "شارع " + name


def landmark_name(kind, name):
    name, kind = arabic(name), TYPES.get(kind, kind)
    if not name or kind not in CALLED:
        return None
    first, known = CALLED[kind]
    if re.fullmatch(rf"(ال)?({known})?[ةهى]?", name):  # only "mosque" or "pharmacy", which says nothing
        return None
    return name if re.search(known, name) else f"{first} {name}"


# ---------- the three kinds of place ----------

def name_streets(folder):
    """The name of each street in roads.npz, or None, and the middle of each street."""
    table = overture(folder, "transportation/type=segment", ["names", "subtype", "class", "geometry"])
    table = table.filter(pc.and_(pc.equal(table["subtype"], "road"), pc.is_in(table["class"], pa.array(DRIVING))))
    names = [street_name(n) for n in table["names"].to_pylist()]
    lines = shapely.from_wkb(table["geometry"].to_numpy(zero_copy_only=False))
    tree = shapely.STRtree(shapely.transform(lines, lambda at: at * METRES))

    roads = np.load(ROADS)
    first = np.concatenate([[0], np.cumsum(roads["shape_size"].astype(int))])
    points = np.cumsum(roads["shape"], axis=0)[:, ::-1] / 1e5 * METRES

    def on_street(i, part):
        line = points[first[i]:first[i + 1]]
        along = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(line, axis=0).T))])
        return [np.interp(part * along[-1], along, line[:, axis]) for axis in (0, 1)]

    # Three places along each street have a say in its name.
    spots = np.array([on_street(i, part) for i in range(len(first) - 1) for part in (.3, .5, .7)])
    found, line = tree.query_nearest(shapely.points(spots), max_distance=8, all_matches=False)
    votes = defaultdict(Counter)
    for spot, number in zip(found.tolist(), line.tolist()):
        votes[spot // 3][names[number]] += 1
    streets = [None] * (len(first) - 1)
    for i, count in votes.items():
        name, most = count.most_common(1)[0]
        streets[i] = name if most >= 2 or len(count) == 1 else None
    return streets, spots[1::3] / METRES


def find_areas(folder):
    """Neighbourhoods, villages and towns: [(name, lng, lat)]."""
    table = overture(folder, "divisions/type=division", ["names", "subtype", "country", "geometry"])
    for row in table.to_pylist():
        name = overture_name(row["names"])
        if row["country"] == "JO" and name and row["subtype"] in ("neighborhood", "macrohood", "locality") and not re.match(r"حارة \d", name):
            at = shapely.from_wkb(row["geometry"])
            yield name, at.x, at.y


def find_landmarks(folder, jordan):
    """[(name, lng, lat, radius in metres)]"""
    for lat, lng, tags in daylight(folder):
        kinds = [tags[key] for key in ("amenity", "shop", "leisure", "tourism", "healthcare") if key in tags]
        for kind in kinds:
            if kind == "place_of_worship" and tags.get("religion") == "christian":
                kind = "church"
            name = landmark_name(kind, tags.get("name:ar") or tags.get("name"))
            if name and jordan.contains(shapely.Point(lng, lat)):
                yield name, lng, lat, 0
                break
    for kind in ("base/type=land_use", "buildings/type=building"):
        table = overture(folder, kind, ["names", "subtype", "class", "bbox"])
        for row in table.filter(pc.is_valid(table["names"])).to_pylist():
            by_subtype = {"religious": "mosque", "education": "school", "medical": "hospital"}.get(row["subtype"])
            name = landmark_name(row["class"], overture_name(row["names"])) or landmark_name(by_subtype, overture_name(row["names"]))
            box = np.array([[row["bbox"][axis + end] for axis in "xy"] for end in ("min", "max")])
            lng, lat = box.mean(axis=0).tolist()
            if name and jordan.contains(shapely.Point(lng, lat)):
                yield name, lng, lat, float(np.hypot(*((box[1] - box[0]) * METRES))) / 2


def main(folder):
    folder.mkdir(parents=True, exist_ok=True)
    outlines = overture(folder, "divisions/type=division_area", ["subtype", "country", "geometry"]).to_pylist()
    jordan = max((shapely.from_wkb(row["geometry"]) for row in outlines if row["country"] == "JO" and row["subtype"] == "country"), key=lambda g: g.area)
    shapely.prepare(jordan)

    streets, middles = name_streets(folder)
    names = sorted({name for name in streets if name})
    number = {name: i for i, name in enumerate(names, start=1)}  # 0 is a street without a name

    # To search for: a long street is listed once for every 3 km or so, because many towns share names.
    places, seen = [], defaultdict(list)
    for name, (lng, lat) in sorted((name, tuple(at)) for name, at in zip(streets, middles) if name):
        if all(np.hypot(*((np.array([lng, lat]) - other) * METRES)) > 3000 for other in seen[name]):
            seen[name].append(np.array([lng, lat]))
            places.append((name, STREET, lng, lat, 0))
    areas, landmarks = sorted(set(find_areas(folder))), sorted(set(find_landmarks(folder, jordan)))
    for kind, found, apart in ((AREA, [(*a, 0) for a in areas], 1000), (LANDMARK, landmarks, 300)):
        seen.clear()
        for name, lng, lat, radius in found:  # the same place is often there twice, as a point and as an outline
            if all(np.hypot(*((np.array([lng, lat]) - other) * METRES)) > apart for other in seen[name]):
                seen[name].append(np.array([lng, lat]))
                places.append((name, kind, lng, lat, min(radius, 65_535)))

    label, kind, lng, lat, radius = zip(*places)
    np.savez_compressed(
        OUT, streets=np.array([number.get(name, 0) for name in streets], np.uint16),
        street_names=np.frombuffer("\n".join(names).encode(), np.uint8), names=np.frombuffer("\n".join(label).encode(), np.uint8),
        kind=np.array(kind, np.uint8), place=np.rint(np.column_stack([lat, lng]) * 1e5).astype(np.int32), radius=np.array(radius, np.uint16))
    print(f"{OUT}: {OUT.stat().st_size / 1e6:.1f} MB, {len(names)} street names on {np.mean([bool(s) for s in streets]):.0%} of the streets,",
          ", ".join(f"{kind.count(k)} {what}" for k, what in ((STREET, "streets"), (AREA, "areas"), (LANDMARK, "landmarks"))), "to search for")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
