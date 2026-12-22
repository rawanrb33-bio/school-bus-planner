"""Distances and travel times between map pins.

Pilot version: straight-line (haversine) distance multiplied by a "road factor"
(roads are never straight) and divided by an average city speed. This needs no
internet service and no API key.

To use real road times later, replace `travel_matrix` with a call to a routing
engine (e.g. OSRM `table` service or Google Distance Matrix) that returns the
same shape: a square list of lists of seconds.
"""
from math import asin, cos, radians, sin, sqrt

EARTH_RADIUS_M = 6_371_000


def haversine_m(a, b):
    """Great-circle distance in metres between (lat, lng) pairs."""
    lat1, lng1 = map(radians, a)
    lat2, lng2 = map(radians, b)
    h = sin((lat2 - lat1) / 2) ** 2 + cos(lat1) * cos(lat2) * sin((lng2 - lng1) / 2) ** 2
    return 2 * EARTH_RADIUS_M * asin(sqrt(h))


def road_distance_m(a, b, road_factor):
    return haversine_m(a, b) * road_factor


def travel_matrix(points, avg_speed_kmh=30.0, road_factor=1.35):
    """Return (seconds, metres) matrices between all points."""
    mps = avg_speed_kmh * 1000 / 3600
    n = len(points)
    dist = [[0] * n for _ in range(n)]
    secs = [[0] * n for _ in range(n)]
    for i in range(n):
        for j in range(i + 1, n):
            d = road_distance_m(points[i], points[j], road_factor)
            dist[i][j] = dist[j][i] = int(round(d))
            secs[i][j] = secs[j][i] = int(round(d / mps))
    return secs, dist
