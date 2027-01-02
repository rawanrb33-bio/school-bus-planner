"""Checks the compressed street hierarchy against the uncontracted OSM graph."""
from heapq import heappop, heappush
from math import inf

from planner.demo import make_demo
from planner.roads import BACKWARDS, FORWARDS, ROADS


def _plain_shortest_time(start, targets):
    """Dijkstra over raw streets, independent of the shortcut hierarchy."""
    beginnings = ROADS._ends(start, leaving=True)
    goal_links = [ROADS._ends(target, leaving=False) for target in targets]
    goals = set().union(*(set(links) for links in goal_links))
    distance = dict(beginnings)
    heap = [(ms, junction) for junction, ms in beginnings.items()]
    from heapq import heapify
    heapify(heap)
    settled = set()
    while heap and not goals <= settled:
        elapsed, junction = heappop(heap)
        if junction in settled or elapsed > distance[junction]:
            continue
        settled.add(junction)
        for street in ROADS.streets_at[ROADS.first_at[junction]:ROADS.first_at[junction + 1]]:
            if ROADS.a[street] == junction and ROADS.directions[street] & FORWARDS:
                other = int(ROADS.b[street])
            elif ROADS.b[street] == junction and ROADS.directions[street] & BACKWARDS:
                other = int(ROADS.a[street])
            else:
                continue
            total = elapsed + float(ROADS.ms[street])
            if total < distance.get(other, inf):
                distance[other] = total
                heappush(heap, (total, other))

    results = []
    for target, links in zip(targets, goal_links):
        connected = min((distance[j] + tail for j, tail in links.items()), default=inf)
        results.append(min(connected, ROADS._on_one_street(start, target)))
    return results


def test_shortcut_routing_matches_plain_directed_shortest_paths():
    demo = make_demo("amman", 8, 0, seed=4)
    places = [demo["school"], *demo["people"]]
    spots = [ROADS.spot(p["lat"], p["lng"]) for p in places]
    start, targets = spots[0], spots[1:6]
    raw_ms = _plain_shortest_time(start, targets)
    matrix = ROADS.seconds([start, *targets])

    for i, exact_ms in enumerate(raw_ms, start=1):
        first, last = start, targets[i - 1]
        track_seconds = (max(0, first.away_m - 50) + max(0, last.away_m - 50)) / 10 * 3.6
        expected_seconds = round(exact_ms / 1000 + track_seconds)
        assert abs(matrix[0][i] - expected_seconds) <= 1


def test_calculated_route_returns_street_geometry():
    demo = make_demo("irbid", 8, 0, seed=2)
    from planner.solver import plan_routes

    demo.update(time_limit_sec=2, max_ride_min=90)
    result = plan_routes(demo)
    for route in result["routes"]:
        assert len(route["path"]) > len(route["stops"]) + 1
        assert route["path"][0] != route["path"][-1]
        assert len(route["school_road_position"]) == 3
        assert all(len(point) == 2 for point in route["path"])
        assert abs(route["path"][0][0] - route["stops"][0]["road_lat"]) < 0.00002
        assert abs(route["path"][0][1] - route["stops"][0]["road_lng"]) < 0.00002
