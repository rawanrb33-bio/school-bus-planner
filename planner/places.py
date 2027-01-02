"""The names of streets, neighbourhoods and landmarks in Jordan.

They turn a position into words for the driver, and let the page find a place by its
name. places.npz holds them. tools/build_places.py makes it from OpenStreetMap, so no
home and no search is ever sent to a map company.
"""
import re
from pathlib import Path

import numpy as np

from .roads import DEGREE_M

STREET, AREA, LANDMARK = 0, 1, 2
KINDS = ("street", "area", "landmark")
NEAR_M = 250  # a landmark further than this from the home doesn't help the driver
WIDE_M = 120  # and neither does one wider than this, like a university, because it is near many homes
AREA_M = 1500  # a neighbourhood's name belongs to the homes up to this far from its middle
SEARCH_KM = 25  # what is found this close to the school comes first


def normalize(text):
    """Letters that people write in different ways become the same one. static/importer.js does this too."""
    text = re.sub("[\u064b-\u0652\u0670\u0640]", "", str(text or "").lower())
    text = text.translate(str.maketrans("أإآٱىةؤئ", "اااايهوي"))
    return " ".join(re.sub(r"[^\w\s]", " ", text).split())


class Places:
    def __init__(self, path=Path(__file__).with_name("places.npz")):
        data = np.load(path)
        self.streets = data["streets"]  # for every street in roads.npz: the number of its name, 0 if it has none
        self.street_names = [None, *data["street_names"].tobytes().decode().split("\n")]
        self.names = data["names"].tobytes().decode().split("\n")
        self.kind, self.radius = data["kind"], data["radius"].astype(float)
        self.lat, self.lng = data["place"].T / 1e5
        self.plain = [f" {normalize(name)} " for name in self.names]

    def _metres(self, lat, lng):
        return np.hypot(self.lat - lat, (self.lng - lng) * np.cos(np.radians(lat))) * DEGREE_M

    def describe(self, street, lat, lng):
        """What the driver sees around a home on this street: its name, the closest landmark
        and the neighbourhood. Leaves out what isn't known."""
        metres = self._metres(lat, lng)

        def closest(kind, limit):
            away = np.where((self.kind == kind) & (self.radius <= WIDE_M), np.maximum(0, metres - self.radius), np.inf)
            i = int(away.argmin())
            return (self.names[i], int(round(away[i], -1))) if away[i] <= limit else (None, None)

        landmark, landmark_m = closest(LANDMARK, NEAR_M)
        found = {"street": self.street_names[self.streets[street]], "landmark": landmark, "landmark_m": landmark_m, "area": closest(AREA, AREA_M)[0]}
        return {key: value for key, value in found.items() if value is not None}

    def search(self, text, lat, lng, limit=8):
        """The places with these words in their name, the best first. `lat` and `lng` say where the school is."""
        words = normalize(text).split()
        if not words:
            return []
        metres = self._metres(lat, lng)
        whole = f" {' '.join(words)} "

        def rank(i):
            plain = self.plain[i]
            # The exact name, then names that begin with these words, then whole words anywhere, then the start of words.
            fit = (0 if plain == whole else 1 if plain.startswith(whole) else 2 if whole in plain
                   else 3 if all(f" {w}" in plain or f" ال{w}" in plain for w in words) else 4)
            return metres[i] > SEARCH_KM * 1000, fit, self.kind[i] == STREET, metres[i]

        found = sorted((i for i, plain in enumerate(self.plain) if all(w in plain for w in words)), key=rank)[:limit]
        areas = np.flatnonzero(self.kind == AREA)

        def around(i):
            """The neighbourhood, to tell apart streets that share a name."""
            k = areas[np.hypot(self.lat[areas] - self.lat[i], (self.lng[areas] - self.lng[i]) * .85).argmin()]
            return "" if k == i else self.names[k]

        return [{"name": self.names[i], "kind": KINDS[self.kind[i]], "area": around(i),
                 "lat": float(self.lat[i]), "lng": float(self.lng[i]), "km": round(float(metres[i]) / 1000, 1)} for i in found]


PLACES = Places()
