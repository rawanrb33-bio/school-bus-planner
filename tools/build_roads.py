"""Makes planner/roads.npz, the streets the planner drives on, from OpenStreetMap.

Run it once or twice a year to pick up new streets (it takes about a minute):

    curl -L -o /tmp/jordan.osm.pbf https://download.geofabrik.de/asia/jordan-latest.osm.pbf
    python tools/build_roads.py /tmp/jordan.osm.pbf
    python -m pytest tests

It needs only the packages in requirements.txt. The data is (c) OpenStreetMap
contributors, under the Open Database License (openstreetmap.org/copyright).
"""
import io
import struct
import sys
import time
import zipfile
import zlib
from heapq import heapify, heappop, heappush
from math import inf
from pathlib import Path

import numpy as np
from google.protobuf import descriptor_pb2, descriptor_pool, message_factory

OUTPUT = Path(__file__).parent.parent / "planner" / "roads.npz"

# Kind of road: typical speed in km/h of a school bus in the morning, stops excluded.
# Together they average the default bus speed, 30 km/h, on trips to school.
SPEED = {
    "motorway": 70, "motorway_link": 40, "trunk": 55, "trunk_link": 32, "primary": 40, "primary_link": 27,
    "secondary": 34, "secondary_link": 24, "tertiary": 28, "tertiary_link": 20,
    "unclassified": 25, "residential": 18, "living_street": 10, "road": 18,
}
KINDS = list(SPEED)
MAIN = KINDS[:8]  # too busy for a child to cross
# A bus can't stop on a motorway or a ramp. On a highway it can, but a street up to 40 m further away is better.
NO_STOPPING = ("motorway", "motorway_link", "trunk_link", "primary_link", "secondary_link")
AVOID_M = {**dict.fromkeys(NO_STOPPING, inf), "trunk": 40}
CLOSED = ("no", "private", "military")
SHAPE_TOLERANCE_M = 2  # bends smaller than this are left out
DEGREE_M = 111_195


# ---------- reading the OpenStreetMap file ----------

def _messages():
    """The few parts of the file format needed here (wiki.openstreetmap.org/wiki/PBF_Format)."""
    F = descriptor_pb2.FieldDescriptorProto
    one, many = F.LABEL_OPTIONAL, F.LABEL_REPEATED
    layout = {
        "BlobHeader": [("type", 1, F.TYPE_STRING, one), ("datasize", 3, F.TYPE_INT32, one)],
        "Blob": [("raw", 1, F.TYPE_BYTES, one), ("zlib_data", 3, F.TYPE_BYTES, one)],
        "Strings": [("s", 1, F.TYPE_BYTES, many)],
        "Dense": [("id", 1, F.TYPE_SINT64, many), ("lat", 8, F.TYPE_SINT64, many), ("lon", 9, F.TYPE_SINT64, many)],
        "Way": [("keys", 2, F.TYPE_UINT32, many), ("vals", 3, F.TYPE_UINT32, many), ("refs", 8, F.TYPE_SINT64, many)],
        "Group": [("dense", 2, "Dense", one), ("ways", 3, "Way", many)],
        "Block": [("strings", 1, "Strings", one), ("groups", 2, "Group", many), ("granularity", 17, F.TYPE_INT32, one),
                  ("lat_offset", 19, F.TYPE_INT64, one), ("lon_offset", 20, F.TYPE_INT64, one)],
    }
    file = descriptor_pb2.FileDescriptorProto(name="osm.proto", package="osm")
    for name, fields in layout.items():
        message = file.message_type.add(name=name)
        for field_name, number, kind, label in fields:
            field = message.field.add(name=field_name, number=number, label=label)
            if isinstance(kind, str):
                field.type, field.type_name = F.TYPE_MESSAGE, ".osm." + kind
            else:
                field.type = kind
                field.options.packed = label == many and kind != F.TYPE_BYTES
    pool = descriptor_pool.DescriptorPool()
    pool.Add(file)
    return {name: message_factory.GetMessageClass(pool.FindMessageTypeByName("osm." + name)) for name in layout}


def read_osm(path):
    """Returns the ids and positions of all points, and (tags, point ids) of every way that is a road."""
    make = {name: cls.FromString for name, cls in _messages().items()}
    ids, lats, lngs, ways = [], [], [], []
    running = lambda values: np.cumsum(np.fromiter(values, np.int64, len(values)))  # the file stores differences
    with open(path, "rb") as f:
        while size := f.read(4):
            header = make["BlobHeader"](f.read(struct.unpack(">I", size)[0]))
            blob = make["Blob"](f.read(header.datasize))
            if header.type != "OSMData":
                continue
            block = make["Block"](blob.raw or zlib.decompress(blob.zlib_data))
            words = [w.decode() for w in block.strings.s]
            unit = (block.granularity or 100) * 1e-9
            for group in block.groups:
                if group.dense.id:
                    ids.append(running(group.dense.id))
                    lats.append(block.lat_offset * 1e-9 + unit * running(group.dense.lat))
                    lngs.append(block.lon_offset * 1e-9 + unit * running(group.dense.lon))
                for way in group.ways:
                    tags = {words[k]: words[v] for k, v in zip(way.keys, way.vals)}
                    if tags.get("highway") in SPEED and len(way.refs) > 1:
                        ways.append((tags, running(way.refs)))
    return np.concatenate(ids), np.concatenate(lats), np.concatenate(lngs), ways


# ---------- streets between junctions ----------

def _allowed(tags):
    return tags.get("access") not in CLOSED and tags.get("motor_vehicle") not in CLOSED


def _directions(tags):
    """1: only forwards, 2: only backwards, 3: both ways."""
    oneway = tags.get("oneway")
    if oneway in ("-1", "reverse"):
        return 2
    if oneway in ("yes", "true", "1") or tags.get("junction") in ("roundabout", "circular"):
        return 1
    return 1 if tags["highway"] == "motorway" and oneway != "no" else 3


def _simplify(x, y):
    """Which points to keep so that the line stays within the tolerance (Douglas-Peucker)."""
    keep, todo = {0, len(x) - 1}, [(0, len(x) - 1)]
    while todo:
        a, b = todo.pop()
        if b - a < 2:
            continue
        dx, dy = x[b] - x[a], y[b] - y[a]
        square = dx * dx + dy * dy
        worst, at = -1, a
        for i in range(a + 1, b):
            t = max(0, min(1, ((x[i] - x[a]) * dx + (y[i] - y[a]) * dy) / square)) if square else 0
            away = (x[i] - x[a] - t * dx) ** 2 + (y[i] - y[a] - t * dy) ** 2
            if away > worst:
                worst, at = away, i
        if worst > SHAPE_TOLERANCE_M ** 2:
            keep.add(at)
            todo += [(a, at), (at, b)]
    return sorted(keep)


def make_streets(ids, lats, lngs, ways):
    """Cuts the roads at every junction. Returns (first junction, last junction, kind, directions, shape)."""
    roads = [(tags, np.searchsorted(ids, refs)) for tags, refs in ways if _allowed(tags)]
    uses = np.bincount(np.concatenate([points for _, points in roads]), minlength=len(ids))
    for _, points in roads:
        uses[points[[0, -1]]] += 1
    streets = []
    for tags, points in roads:
        kind, directions = KINDS.index(tags["highway"]), _directions(tags)
        cuts = np.flatnonzero(uses[points] > 1)
        for a, b in zip(cuts, cuts[1:]):
            part = points[a:b + 1]
            lat, lng = lats[part], lngs[part]
            kept = _simplify((lng * np.cos(np.radians(lat[0])) * DEGREE_M).tolist(), (lat * DEGREE_M).tolist())
            shape = np.rint(np.column_stack([lat, lng])[kept] * 1e5).astype(np.int32)
            streets.append((int(part[0]), int(part[-1]), kind, directions, shape))
    return streets


def travel_ms(streets):
    """Milliseconds to drive each street."""
    result = []
    for _, _, kind, _, shape in streets:
        lat, lng = shape.T / 1e5
        metres = np.hypot(np.diff(lat), np.diff(lng) * np.cos(np.radians(lat[0]))).sum() * DEGREE_M
        result.append(max(1, round(metres / SPEED[KINDS[kind]] * 3600)))
    return result


def connected_part(streets):
    """Drops the few streets that can't be reached from the rest, or that can't be left again."""
    ahead, back = {}, {}
    for a, b, _, directions, _ in streets:
        for start, end, bit in ((a, b, 1), (b, a, 2)):
            if directions & bit:
                ahead.setdefault(start, []).append(end)
                back.setdefault(end, []).append(start)

    def reach(start, links):
        seen, todo = {start}, [start]
        while todo:
            for b in links.get(todo.pop(), ()):
                if b not in seen:
                    seen.add(b)
                    todo.append(b)
        return seen

    middle = max(ahead, key=lambda j: len(ahead[j]) + len(back.get(j, ())))
    good = reach(middle, ahead) & reach(middle, back)
    kept = [s for s in streets if s[0] in good and s[1] in good]
    if len(kept) < 0.95 * len(streets):
        raise SystemExit(f"Only {len(kept)} of {len(streets)} streets are connected. The file looks damaged.")
    return kept


# ---------- the hierarchy ----------

def contract(ahead, settle=60):
    """Removes the junctions one by one, least important first. When the fastest way
    between two neighbours went through the removed junction, a shortcut takes its place.

    `ahead[a][b]` is the time from a to b. Returns the links each junction had when it
    was removed, out of it and into it (they all lead to more important ones), and the
    junction each shortcut skips. This is known as a contraction hierarchy
    (Geisberger et al., 2008).
    """
    back = [{} for _ in ahead]
    for a, following in enumerate(ahead):
        for b, ms in following.items():
            back[b][a] = ms
    skips, depth = {}, [0] * len(ahead)

    def shortcuts(x):
        found, out = [], ahead[x]
        if not out:
            return found
        slowest = max(out.values())
        for a, first in back[x].items():
            waiting = len(out) - (a in out)
            if not waiting:
                continue
            # Is there another way that is as fast? Giving up early only adds a needless shortcut.
            limit, best, heap, settled = first + slowest, {a: 0}, [(0, a)], 0
            while heap and settled < settle:
                ms, y = heappop(heap)
                if ms > best[y]:
                    continue
                settled += 1
                if y in out and y != a:
                    waiting -= 1
                    if not waiting:
                        break
                for z, more in ahead[y].items():
                    total = ms + more
                    if z != x and total <= limit and total < best.get(z, inf):
                        best[z] = total
                        heappush(heap, (total, z))
            found += [(a, b, first + second) for b, second in out.items()
                      if b != a and best.get(b, inf) > first + second]
        return found

    def importance(x, extra):
        return 2 * len(extra) - len(back[x]) - len(ahead[x]) + depth[x]

    heap = [(importance(x, shortcuts(x)), x) for x in range(len(ahead))]
    heapify(heap)
    while heap:
        _, x = heappop(heap)
        extra = shortcuts(x)
        now = importance(x, extra)
        if heap and now > heap[0][0]:  # it became more important since it was queued
            heappush(heap, (now, x))
            continue
        for near, links in ((ahead[x], back), (back[x], ahead)):
            for y in near:
                del links[y][x]
                depth[y] = max(depth[y], depth[x] + 1)
        for a, b, ms in extra:
            if ms < ahead[a].get(b, inf):
                ahead[a][b] = back[b][a] = ms
                skips[a, b] = x
    return ahead, back, skips


def build(path):
    began = time.time()
    say = lambda text: print(f"{time.time() - began:4.0f} s  {text}", flush=True)
    ids, lats, lngs, ways = read_osm(path)
    say(f"{len(ways):,} roads read")
    streets = connected_part(make_streets(ids, lats, lngs, ways))

    # Number the junctions from south to north in strips of 1 km. Neighbours then have
    # similar numbers, and storing only the differences makes the file much smaller.
    place = {j: tuple(shape[k]) for a, b, _, _, shape in streets for j, k in ((a, 0), (b, -1))}
    number = {j: i for i, j in enumerate(sorted(place, key=lambda j: (place[j][0] // 1000, place[j][1], place[j][0], j)))}
    streets = sorted(((number[a], number[b], *rest) for a, b, *rest in streets), key=lambda s: s[:2])
    say(f"{len(streets):,} streets between {len(number):,} junctions")

    ahead = [{} for _ in number]
    for (a, b, _, directions, _), ms in zip(streets, travel_ms(streets)):
        for start, end, bit in ((a, b, 1), (b, a, 2)):
            if directions & bit and a != b:
                ahead[start][end] = min(ms, ahead[start].get(end, inf))
    up, down, skips = contract(ahead)
    say(f"{len(skips):,} shortcuts made")

    a, b, kind, directions, shapes = zip(*streets)
    data = {
        "from_junction": np.diff(np.array(a, np.int32), prepend=0),
        "to_junction": np.array(b, np.int32) - np.array(a, np.int32),
        "kind": np.array(kind, np.uint8),
        "directions": np.array(directions, np.uint8),
        "shape_size": np.array([len(shape) for shape in shapes], np.uint16),
        "shape": np.diff(np.concatenate(shapes), axis=0, prepend=0).astype(np.int32),
        "speed": np.array([SPEED[k] for k in KINDS], np.uint8),
        "main": np.array([k in MAIN for k in KINDS]),
        "avoid_m": np.array([AVOID_M.get(k, 0) for k in KINDS], np.float32),
        "date": np.array(time.strftime("%Y-%m-%d", time.gmtime(Path(path).stat().st_mtime))),
    }
    for name, arcs, pair in (("up", up, lambda x, y: (x, y)), ("down", down, lambda x, y: (y, x))):
        # "via" is the junction a shortcut skips, or 0 for a real street.
        flat = [(y - x, ms, skips.get(pair(x, y), x) - x) for x, links in enumerate(arcs) for y, ms in sorted(links.items())]
        data[name + "_size"] = np.array([len(links) for links in arcs], np.uint16)
        for column, values in zip(("junction", "ms", "via"), zip(*flat)):
            data[f"{name}_{column}"] = np.array(values, np.int32)
    with zipfile.ZipFile(OUTPUT, "w", zipfile.ZIP_LZMA) as file:  # np.savez can't compress this well
        for name, values in data.items():
            buffer = io.BytesIO()
            np.save(buffer, values)
            file.writestr(name + ".npy", buffer.getvalue())
    say(f"{OUTPUT} written, {OUTPUT.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    build(sys.argv[1])
