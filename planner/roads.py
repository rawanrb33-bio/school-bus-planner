"""Driving times, routes and walking distances on Jordan's real streets.

The streets come from OpenStreetMap and are stored in roads.npz, which
tools/build_roads.py makes. Everything is worked out on this server, so nobody's
home location is sent to a map company.

To answer quickly, the file also holds a hierarchy: the junctions in order of
importance, with shortcuts that skip the less important ones. A search only ever
moves on to more important junctions, so it visits about 250 of the 230,000. The
answer is still exactly the fastest way.
"""
from heapq import heapify, heappop, heappush
from math import inf
from pathlib import Path
from typing import NamedTuple

import numpy as np

DEGREE_M = 111_195  # one degree of latitude, in metres
AVERAGE_KMH = 30  # the speeds in roads.npz fit this average
FORWARDS, BACKWARDS = 1, 2
DRIVEWAY_M = 50  # homes stand back from the middle of the street. Anything beyond this is a track
TRACK_KMH = 10  # that isn't on the map, and the bus drives it slowly


class Spot(NamedTuple):
    """The place on a street where a bus stops for a pin."""
    street: int
    part: float  # how far along the street, from 0 to 1
    away_m: float  # from the pin to the street


def _starts(sizes):
    return np.concatenate([[0], np.cumsum(sizes, dtype=np.int64)])


class Roads:
    def __init__(self, path=Path(__file__).with_name("roads.npz")):
        data = np.load(path)
        self.date = str(data["date"])
        # The file stores differences between neighbours, because small numbers take less space.
        self.a = np.cumsum(data["from_junction"])
        self.b = self.a + data["to_junction"]
        self.directions = data["directions"]
        self.main = data["main"][data["kind"]]
        self.avoid_m = data["avoid_m"][data["kind"]]  # infinite where a bus can't stop

        # Every street is a line through a few points.
        self.first = _starts(data["shape_size"])
        self.points = np.cumsum(data["shape"], axis=0) / 1e5
        lat, lng = self.points.T
        steps = np.hypot(np.diff(lat), np.diff(lng) * np.cos(np.radians(lat[:-1]))) * DEGREE_M
        steps[self.first[1:-1] - 1] = 0  # from the end of one street to the start of the next
        along = np.concatenate([[0], np.cumsum(steps)])
        self.along = along - np.repeat(along[self.first[:-1]], data["shape_size"])  # metres from the start of the street
        self.length = self.along[self.first[1:] - 1]
        self.ms = np.maximum(1, self.length / data["speed"][data["kind"]] * 3600)
        self.south, self.west = (np.minimum.reduceat(x, self.first[:-1]) for x in (lat, lng))
        self.north, self.east = (np.maximum.reduceat(x, self.first[:-1]) for x in (lat, lng))

        # Links to more important junctions, out of each junction and into it. Reading
        # single numbers from a memoryview is much faster than from an array.
        def links(name):
            sizes = data[name + "_size"]
            own = np.repeat(np.arange(len(sizes)), sizes)
            return [memoryview(x) for x in (
                _starts(sizes), own + data[name + "_junction"], data[name + "_ms"], own + data[name + "_via"])]

        self.up, self.down = links("up"), links("down")

        # For walking: the streets that meet at each junction, and the junctions on a main road.
        ends = np.concatenate([self.a, self.b])
        self.streets_at = np.argsort(ends, kind="stable") % len(self.a)
        self.first_at = _starts(np.bincount(ends, minlength=len(data["up_size"])))
        self.on_main = np.zeros(len(data["up_size"]), bool)
        self.on_main[self.a[self.main]] = self.on_main[self.b[self.main]] = True

    # ---------- from a pin to the street ----------

    def spot(self, lat, lng):
        """The best place on a street to stop for this pin: nearly always the closest."""
        shrink, reach = np.cos(np.radians(lat)), 100
        while True:
            d_lat, d_lng = reach / DEGREE_M, reach / DEGREE_M / max(shrink, 0.01)
            near = np.flatnonzero((self.south <= lat + d_lat) & (self.north >= lat - d_lat)
                                  & (self.west <= lng + d_lng) & (self.east >= lng - d_lng) & (self.avoid_m < inf))
            if len(near):
                sizes = self.first[near + 1] - self.first[near] - 1
                street = np.repeat(near, sizes)
                i = np.arange(sizes.sum()) + np.repeat(self.first[near] - np.concatenate([[0], np.cumsum(sizes)[:-1]]), sizes)
                x1, x2 = ((self.points[k, 1] - lng) * shrink * DEGREE_M for k in (i, i + 1))
                y1, y2 = ((self.points[k, 0] - lat) * DEGREE_M for k in (i, i + 1))
                dx, dy = x2 - x1, y2 - y1
                t = np.clip(-(x1 * dx + y1 * dy) / np.maximum(dx * dx + dy * dy, 1e-9), 0, 1)
                away = np.hypot(x1 + t * dx, y1 + t * dy)
                cost = away + self.avoid_m[street]
                k = cost.argmin()
                if cost[k] <= reach or reach > 1e7:  # nothing outside the box can be closer
                    s = int(street[k])
                    metres = self.along[i[k]] + t[k] * (self.along[i[k] + 1] - self.along[i[k]])
                    return Spot(s, float(metres / self.length[s]) if self.length[s] else 0.0, float(away[k]))
            reach *= 4

    def place(self, spot):
        """The position (lat, lng) of a spot."""
        return self._line(spot.street, spot.part, spot.part)[0]

    # ---------- fastest way ----------

    def _ends(self, spot, leaving):
        """The junctions a bus can drive to from this spot, or come from: {junction: ms}."""
        s, ms, ends = spot.street, float(self.ms[spot.street]), {}
        for junction, share, bit in ((int(self.b[s]), 1 - spot.part, FORWARDS if leaving else BACKWARDS),
                                     (int(self.a[s]), spot.part, BACKWARDS if leaving else FORWARDS)):
            if self.directions[s] & bit:
                ends[junction] = min(share * ms, ends.get(junction, inf))
        return ends

    def _search(self, spot, leaving, came=None):
        """The time to every more important junction worth passing: {junction: ms}.
        Fills `came` with {junction: (previous junction, skipped junction)}."""
        first, junction, times, via = self.up if leaving else self.down
        best = self._ends(spot, leaving)
        heap, done = [(ms, x) for x, ms in best.items()], {}
        heapify(heap)
        while heap:
            ms, x = heappop(heap)
            if x in done:
                continue
            done[x] = ms
            for k in range(first[x], first[x + 1]):
                y, total = junction[k], ms + times[k]
                if total < best.get(y, inf):
                    best[y] = total
                    heappush(heap, (total, y))
                    if came is not None:
                        came[y] = (x, via[k])
        return done

    def _on_one_street(self, a, b):
        """Milliseconds from a to b without leaving their street, if that is possible."""
        if a.street == b.street and self.directions[a.street] & (FORWARDS if b.part >= a.part else BACKWARDS):
            return abs(b.part - a.part) * float(self.ms[a.street])
        return inf

    def seconds(self, spots, avg_speed_kmh=AVERAGE_KMH):
        """Driving times between all spots: seconds[a][b] is the drive from a to b."""
        arriving = [self._search(s, leaving=False) for s in spots]
        junctions = np.fromiter((x for found in arriving for x in found), np.int64)
        ms = np.fromiter((t for found in arriving for t in found.values()), float)
        target = np.repeat(np.arange(len(spots)), [len(found) for found in arriving])
        order = np.argsort(junctions, kind="stable")
        junctions, ms, target = junctions[order], ms[order], target[order]

        result = np.full((len(spots), len(spots)), inf)
        for row, spot in zip(result, spots):
            found = self._search(spot, leaving=True)
            x, first_part = np.fromiter(found, np.int64), np.fromiter(found.values(), float)
            low, high = np.searchsorted(junctions, x, "left"), np.searchsorted(junctions, x, "right")
            sizes = high - low
            k = np.arange(sizes.sum()) + np.repeat(low - np.concatenate([[0], np.cumsum(sizes)[:-1]]), sizes)
            np.minimum.at(row, target[k], np.repeat(first_part, sizes) + ms[k])

        by_street = {}
        for i, s in enumerate(spots):
            by_street.setdefault(s.street, []).append(i)
        for same in by_street.values():
            for i in same:
                for j in same:
                    result[i, j] = min(result[i, j], self._on_one_street(spots[i], spots[j]))

        track = np.array([max(0, s.away_m - DRIVEWAY_M) for s in spots]) / TRACK_KMH * 3.6
        result = result / 1000 * AVERAGE_KMH / avg_speed_kmh + track[:, None] + track
        np.fill_diagonal(result, 0)
        return np.rint(result).astype(int).tolist()

    # ---------- the way itself ----------

    def _line(self, street, start, end):
        """The points of a street between two parts of it, in driving order."""
        i, j = self.first[street], self.first[street + 1]
        metres, points = self.along[i:j], self.points[i:j]
        if (start, end) in ((0, 1), (1, 0)):
            return points if end else points[::-1]
        low, high = min(start, end) * self.length[street], max(start, end) * self.length[street]
        tips = [[np.interp(m, metres, points[:, axis]) for axis in (0, 1)] for m in (low, high)]
        inside = points[(metres > low) & (metres < high)]
        line = np.concatenate([[tips[0]], inside, [tips[1]]])
        return line if end >= start else line[::-1]

    def _streets(self, x, y, via):
        """The real streets behind one step from junction x to y: [(street, start, end)]."""
        if via in (x, y):  # not a shortcut
            here = self.streets_at[self.first_at[x]:self.first_at[x + 1]].tolist()
            return [min([(s, 0, 1) for s in here if self.a[s] == x and self.b[s] == y and self.directions[s] & FORWARDS]
                        + [(s, 1, 0) for s in here if self.b[s] == x and self.a[s] == y and self.directions[s] & BACKWARDS],
                        key=lambda step: self.ms[step[0]])]

        def skipped(links, other):
            first, junction, _, vias = links
            return vias[next(k for k in range(first[via], first[via + 1]) if junction[k] == other)]

        return self._streets(x, via, skipped(self.down, x)) + self._streets(via, y, skipped(self.up, y))

    def _way(self, a, b):
        """The streets from a to b: [(street, start, end)]."""
        came_up, came_down = {}, {}
        ahead, back = self._search(a, True, came_up), self._search(b, False, came_down)
        top = min(ahead.keys() & back.keys(), key=lambda x: ahead[x] + back[x])
        if self._on_one_street(a, b) <= ahead[top] + back[top]:
            return [(a.street, a.part, b.part)]
        steps, x = [], top
        while x in came_up:
            before, via = came_up[x]
            steps = self._streets(before, x, via) + steps
            x = before
        steps.insert(0, self._tip(a, x, leaving=True))
        x = top
        while x in came_down:
            after, via = came_down[x]
            steps += self._streets(x, after, via)
            x = after
        return steps + [self._tip(b, x, leaving=False)]

    def _tip(self, spot, junction, leaving):
        """The piece of street between a spot and the junction where its search began."""
        s = spot.street
        forwards = [(junction == self.b[s], 1, FORWARDS), (junction == self.a[s], 0, BACKWARDS)]
        if not leaving:
            forwards = [(junction == self.a[s], 0, FORWARDS), (junction == self.b[s], 1, BACKWARDS)]
        end = min((end for here, end, bit in forwards if here and self.directions[s] & bit), key=lambda e: abs(e - spot.part))
        return (s, spot.part, end) if leaving else (s, end, spot.part)

    def route(self, spots):
        """Drives past the spots in order. Returns the line to draw, as [lat, lng] pairs, and its length in metres."""
        steps = [step for a, b in zip(spots, spots[1:]) for step in self._way(a, b)]
        line = np.concatenate([self._line(*step) for step in steps]).round(5)
        moved = np.concatenate([[True], (np.diff(line, axis=0) != 0).any(axis=1)])
        return line[moved].tolist(), float(sum(abs(end - start) * self.length[s] for s, start, end in steps))

    # ---------- walking ----------

    def walks_from(self, spot, others, limit_m):
        """How far a child walks along the streets from `spot` to each of the others, in
        metres (inf if it is over the limit). Never along or across a main road."""
        def ends(s):
            return ((int(self.a[s.street]), s.part * self.length[s.street]), (int(self.b[s.street]), (1 - s.part) * self.length[s.street]))

        best, heap = {}, []
        if not self.main[spot.street]:
            heap = [(m, x) for x, m in ends(spot) if m <= limit_m]
            heapify(heap)
        while heap:
            metres, x = heappop(heap)
            if x in best or self.on_main[x]:
                continue
            best[x] = metres
            for s in self.streets_at[self.first_at[x]:self.first_at[x + 1]].tolist():
                total = metres + float(self.length[s])
                if total <= limit_m:
                    heappush(heap, (total, int(self.b[s] if self.a[s] == x else self.a[s])))

        def to(other):
            if self.main[other.street] or self.main[spot.street]:
                return inf
            same = abs(other.part - spot.part) * self.length[spot.street] if other.street == spot.street else inf
            metres = min([same] + [best.get(x, inf) + m for x, m in ends(other)])
            return float(metres) if metres <= limit_m else inf

        return [to(other) for other in others]


ROADS = Roads()
