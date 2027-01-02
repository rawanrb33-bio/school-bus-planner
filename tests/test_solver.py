import json
import re
from datetime import datetime
from pathlib import Path

import pytest

from planner import PlanError, make_demo, plan_routes, solver
from planner.roads import ROADS, Spot

SCHOOL = {"lat": 32.539, "lng": 35.856}
KM = 0.009  # about one kilometre, in degrees


def _plan(**kw):
    d = make_demo("irbid", 40, 5, seed=7)
    d.update(time_limit_sec=2, **kw)
    return plan_routes(d)


def _home(name, kids, north, east, kind="student"):
    return [{"id": f"{name}{i}", "type": kind, "lat": SCHOOL["lat"] + north * KM, "lng": SCHOOL["lng"] + east * KM}
            for i in range(kids)]


def _buses(seats, count):
    return [{"name": "b", "capacity": seats, "count": count}]


def _route(people, buses, **kw):
    return plan_routes({"school": SCHOOL, "people": people, "buses": buses, "time_limit_sec": 2, **kw})


def _riders(r):
    return [p["id"] for route in r["routes"] for s in route["stops"] for p in s["people"]]


def test_everyone_gets_a_seat_within_limits():
    r = _plan(max_ride_min=45)
    s = r["summary"]
    assert s["students_assigned"] == s["students_total"] == 40
    for route in r["routes"]:
        assert route["seats_used"] <= route["capacity"]
        assert all(st["ride_min"] <= 45 for st in route["stops"])
        times = [st["pickup_time"] for st in route["stops"]]
        assert times == sorted(times)  # stops in time order
        assert times[-1] <= route["arrive_school"]


def test_fewer_buses_when_bigger_buses():
    small = _plan(buses=_buses(10, 10))
    big = _plan(buses=_buses(50, 10), max_ride_min=90)
    assert big["summary"]["buses_used"] < small["summary"]["buses_used"]


def test_too_few_seats_reports_unassigned():
    r = _plan(buses=_buses(10, 1))
    assert len(r["unassigned_students"]) == 30


def test_siblings_share_a_stop():
    r = _route(_home("a", 2, 1, 1), _buses(26, 1))
    assert r["summary"]["stops"] == 1


def test_missing_school_is_a_clear_error():
    with pytest.raises(PlanError, match="المدرسة"):
        plan_routes({"people": _home("a", 1, 1, 1)})


def test_a_big_building_is_shared_between_buses():
    r = _route(_home("a", 15, 2, 1), _buses(14, 3))
    assert r["summary"]["students_assigned"] == 15
    assert r["summary"]["buses_used"] == 2


def test_free_seats_are_used_even_if_neighbours_must_split():
    three_buildings = _home("a", 8, 2, 0) + _home("b", 8, 2, .6) + _home("c", 8, 2.5, .3)
    assert _route(three_buildings, _buses(14, 2))["unassigned_students"] == []
    # Exactly as many seats as children, in one building.
    assert _route(_home("a", 28, 2, 0), _buses(14, 2))["unassigned_students"] == []


def test_a_full_building_is_one_stop_with_one_boarding_time():
    r = _route(_home("a", 9, 2, 0), _buses(26, 1), stop_dwell_sec=60)
    [stop] = r["routes"][0]["stops"]
    spots = [ROADS.spot(SCHOOL["lat"], SCHOOL["lng"]), Spot(*stop["road_position"])]
    drive = ROADS.seconds(spots)[1][0]
    assert len(stop["people"]) == 9
    assert stop["ride_min"] == round((drive + 60 + 8 * 10) / 60, 1)


def test_as_few_children_as_possible_are_left_out():
    far_building_and_near_homes = _home("a", 8, 6, 0) + _home("b", 1, 1, 0) + _home("c", 1, 0, 1.2) + _home("d", 1, -1, 0)
    r = _route(far_building_and_near_homes, _buses(10, 1))
    assert len(r["unassigned_students"]) == 1


def test_a_teacher_never_takes_a_childs_seat():
    people = [p for i in range(9) for p in _home(f"s{i}", 1, .5 + .3 * i, 0)] + _home("far", 1, -5, 0) + _home("t", 1, .6, .4, "teacher")
    r = _route(people, _buses(10, 1), teacher_mode="required")
    assert r["unassigned_students"] == []
    assert [t["id"] for t in r["teachers_not_picked"]] == ["t0"]


def test_required_teachers_get_a_bus_of_their_own_if_needed():
    people = _home("s", 10, 1, 0) + _home("t", 1, -4, 0, "teacher")
    r = _route(people, _buses(10, 2), teacher_mode="required")
    assert r["teachers_not_picked"] == []
    assert r["summary"]["buses_used"] == 2


def test_mixed_fleet_uses_few_buses_and_no_bus_larger_than_needed():
    d = make_demo("irbid", 100, 6, seed=3)
    d.update(time_limit_sec=4, buses=[{"name": "big", "capacity": 26, "count": 12}, {"name": "small", "capacity": 14, "count": 12}])
    r = plan_routes(d)
    assert r["unassigned_students"] == []
    # Real street times can make an extra bus necessary under the same ride-time cap.
    assert r["summary"]["buses_used"] <= 7
    assert all(route["bus_type"] == "small" for route in r["routes"] if route["seats_used"] <= 14)


@pytest.mark.parametrize("city, students, teachers", [("amman", 600, 40), ("irbid", 900, 100)])
def test_a_big_school_gets_a_plan_for_every_child(city, students, teachers):
    d = make_demo(city, students, teachers, seed=1)
    d.update(time_limit_sec=4, buses=_buses(26, 50) + _buses(14, 30))
    r = plan_routes(d)
    assert r["summary"]["students_assigned"] == r["summary"]["students_total"] == students
    listed = _riders(r) + [p["id"] for p in r["teachers_not_picked"]]
    assert sorted(listed) == sorted(p["id"] for p in d["people"])
    assert all(route["seats_used"] <= route["capacity"] for route in r["routes"])
    assert r["summary"]["longest_ride_min"] <= 45
    assert r["summary"]["buses_used"] <= students / 15  # a search that finds nothing useful needs far more


def test_everybody_appears_exactly_once():
    d = make_demo("amman", 70, 10, seed=4)
    d.update(time_limit_sec=2, teacher_mode="required", buses=_buses(14, 5) + _buses(26, 1))
    r = plan_routes(d)
    listed = _riders(r) + [p["id"] for p in r["unassigned_students"] + r["teachers_not_picked"]]
    assert sorted(listed) == sorted(p["id"] for p in d["people"])


def test_timetable_adds_up_when_driven_forwards():
    d = make_demo("irbid", 60, 8, seed=1)
    d.update(time_limit_sec=2)
    for route in plan_routes(d)["routes"]:
        points = [Spot(*s["road_position"]) for s in route["stops"]]
        points.append(Spot(*route["school_road_position"]))
        secs = ROADS.seconds(points, d.get("avg_speed_kmh", solver.DEFAULTS["avg_speed_kmh"]))
        left = 0
        for k in reversed(range(len(route["stops"]))):
            left += 60 + 10 * (len(route["stops"][k]["people"]) - 1) + secs[k][k + 1]
            shown = datetime.strptime(route["arrive_school"], "%H:%M") - datetime.strptime(route["stops"][k]["pickup_time"], "%H:%M")
            assert 0 <= shown.seconds - left < 60  # rounded to the earlier minute, never later


def test_street_times_can_differ_by_driving_direction():
    d = make_demo("amman", 8, 0, seed=4)
    spots = [ROADS.spot(p["lat"], p["lng"]) for p in [d["school"], *d["people"]]]
    secs = ROADS.seconds(spots)
    assert any(secs[i][j] != secs[j][i] for i in range(len(spots)) for j in range(i + 1, len(spots)))


def test_children_can_walk_to_a_shared_stop_but_door_pickup_is_preserved():
    d = make_demo("amman", 60, 0, seed=7)
    a, b = d["people"][3], d["people"][18]
    pair = [{k: v for k, v in p.items() if k in ("id", "type", "lat", "lng")} for p in (a, b)]
    sa, sb = (ROADS.spot(p["lat"], p["lng"]) for p in pair)
    distance = ROADS.walks_from(sa, [sb], 500)[0]
    assert 80 < distance < 500

    shared = plan_routes({"school": d["school"], "people": pair, "buses": _buses(10, 1),
                          "walking_distance_m": round(distance) + 1, "max_ride_min": 90})
    assert shared["summary"]["stops"] == 1
    rider = next(p for stop in shared["routes"][0]["stops"] for p in stop["people"] if p["id"] == pair[1]["id"])
    assert rider["walk_m"] > 0

    separate = plan_routes({"school": d["school"], "people": pair, "buses": _buses(10, 1),
                            "walking_distance_m": 0, "max_ride_min": 90})
    assert separate["summary"]["stops"] == 2

    pair[0]["door"] = True
    forced = plan_routes({"school": d["school"], "people": pair, "buses": _buses(10, 1),
                           "walking_distance_m": 500, "max_ride_min": 90})
    door_rider = next(p for stop in forced["routes"][0]["stops"] for p in stop["people"] if p["id"] == pair[0]["id"])
    assert door_rider["door"] is True
    assert door_rider["walk_m"] == 0
    door_stop = next(stop for route in forced["routes"] for stop in route["stops"]
                     if any(p["id"] == pair[0]["id"] for p in stop["people"]))
    assert (door_stop["lat"], door_stop["lng"]) == (pair[0]["lat"], pair[0]["lng"])


def test_too_far_children_are_named_and_the_rest_still_ride():
    r = _route(_home("near", 2, 1, 0) + _home("far", 2, 40, 0), _buses(26, 1))
    assert sorted(_riders(r)) == ["near0", "near1"]
    assert [p["id"] for p in r["unassigned_students"]] == ["far0", "far1"]
    assert r["too_far"][0]["ids"] == ["far0", "far1"]


def test_a_small_school_does_not_wait_for_the_whole_time_limit():
    start = datetime.now()
    _route(_home("a", 1, 1, 0), _buses(26, 4), time_limit_sec=10)
    assert (datetime.now() - start).total_seconds() < 3


def test_names_are_not_needed_and_not_returned():
    people = [{**p, "name": "سارة", "grade": "4"} for p in _home("a", 1, 1, 0)]
    assert "سارة" not in json.dumps(_route(people, _buses(26, 1)), ensure_ascii=False)


@pytest.mark.parametrize("change", [
    {"avg_speed_kmh": 0}, {"walking_distance_m": 501}, {"max_ride_min": 0}, {"stop_dwell_sec": -300}, {"arrive_before_min": -60},
    {"avg_speed_kmh": "abc"}, {"avg_speed_kmh": float("nan")}, {"time_limit_sec": 9999}, {"teacher_mode": "x"},
    {"bell_time": ""}, {"bell_time": "25:00"}, {"bell_time": 5}, {"school": None}, {"school": {"lat": "x", "lng": 1}},
    {"buses": []}, {"buses": "x"}, {"buses": [None]}, {"buses": _buses("abc", 1)}, {"buses": _buses(0, 1)}, {"buses": _buses(26, 5000)}, {"buses": _buses(26, 50) * 5},
    {"people": "x"}, {"people": []}, {"people": [None]}, {"people": [{"id": "a", "type": "student"}]},
    {"people": [{"id": "a", "type": "student", "lat": 999, "lng": 35}]}, {"people": [{"id": "a", "type": "student", "lat": float("nan"), "lng": 35}]},
    {"people": [{"id": "a", "lat": 32.5, "lng": 35.8}]}, {"people": [{"type": "student", "lat": 32.5, "lng": 35.8}]},
    {"people": _home("a", solver.MAX_PEOPLE + 1, 1, 0)},
])
def test_unusable_input_is_a_clear_error(change):
    good = {"school": SCHOOL, "people": _home("a", 2, 1, 0), "buses": _buses(26, 1), "time_limit_sec": 1}
    with pytest.raises(PlanError, match="[\u0600-\u06FF]"):  # the message is in Arabic
        plan_routes({**good, **change})


def test_the_screen_and_the_planner_allow_the_same_values():
    html = (Path(__file__).parent.parent / "static" / "index.html").read_text(encoding="utf-8")
    for key, (low, high, _) in solver.LIMITS.items():
        field = re.search(rf'<input id="{key}"[^>]*>', html)
        if key == "per_passenger_sec":  # not on screen
            continue
        assert f'min="{low}"' in field[0] and f'max="{high}"' in field[0], key
        assert f'value="{solver.DEFAULTS[key]}"' in field[0], key
    script = (Path(__file__).parent.parent / "static" / "app.js").read_text(encoding="utf-8")
    assert f"const MAX_PEOPLE = {solver.MAX_PEOPLE};" in script
    assert f'max="{solver.MAX_BUSES_OF_A_KIND}" aria-label="عدد الباصات"' in script


def test_old_road_and_merge_settings_migrate_safely():
    request = {"school": SCHOOL, "people": _home("a", 1, 1, 0), "buses": _buses(26, 1),
               "merge_radius_m": 75, "road_factor": 1.35}
    cfg, *_ = solver._validate(request)
    assert cfg["walking_distance_m"] == 75
    assert "road_factor" not in solver.LIMITS
