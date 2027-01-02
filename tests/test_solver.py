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


def _check(r, people):
    """What must be true of every plan. The children's lives depend on these."""
    students = sorted(p["id"] for p in people if p["type"] == "student")
    assert sorted(p["id"] for route in r["routes"] for s in route["stops"] for p in s["people"] if p["type"] == "student") == students
    assert r["summary"]["students_assigned"] == r["summary"]["students_total"] == len(students)
    listed = _riders(r) + [p["id"] for p in r["teachers_not_picked"]]
    assert sorted(listed) == sorted(p["id"] for p in people)
    for route in r["routes"]:
        kinds = [s["kind"] for s in route["stops"]]
        assert (route["escort"] is not None) == (kinds[0] == "teacher")  # on the bus before the first child
        assert route["seats_used"] + (route["escort"] is None) <= route["capacity"]  # there is a seat for the teacher in any case
        times = [t for s in route["stops"] for t in (s["pickup_time"], s["leave_time"])] + [route["arrive_school"]]
        assert times == sorted(times)
    assert r["summary"]["buses_without_teacher"] == sum(route["escort"] is None for route in r["routes"])
    assert r["summary"]["missing_buses"] == sum(route["missing"] for route in r["routes"])


@pytest.mark.parametrize("buses", [
    _buses(26, 10), _buses(10, 1), _buses(14, 0), _buses(2, 3), _buses(8, 2) + _buses(40, 1)],
    ids=["enough", "one small bus", "no bus at all", "tiny buses", "mixed"])
@pytest.mark.parametrize("teachers", [0, 3, 30])
def test_every_child_gets_a_seat_whatever_the_school_has(buses, teachers):
    d = make_demo("irbid", 40, teachers, seed=7)
    r = plan_routes({**d, "buses": buses, "time_limit_sec": 1})
    _check(r, d["people"])
    assert r["long_rides"] == [] and r["summary"]["longest_ride_min"] <= 45
    assert r["summary"]["missing_buses"] == max(0, r["summary"]["buses_used"] - r["summary"]["buses_available"])
    # Every teacher is needed, or every bus has one.
    assert r["summary"]["buses_without_teacher"] == max(0, r["summary"]["buses_used"] - teachers)


def test_hundreds_of_tiny_buses_still_make_a_plan():
    d = make_demo("irbid", 250, 5, seed=2)
    r = plan_routes({**d, "buses": _buses(2, 1), "time_limit_sec": 1})
    _check(r, d["people"])
    assert r["summary"]["buses_used"] == 250


def test_fewer_buses_when_bigger_buses():
    small = _plan(buses=_buses(10, 10))
    big = _plan(buses=_buses(50, 10), max_ride_min=90)
    assert big["summary"]["buses_used"] < small["summary"]["buses_used"]


def test_the_schools_own_buses_are_used_before_it_needs_more():
    # 39 children fill three small buses exactly. A missing large bus would also do, but the school would have to find it.
    people = _home("a", 13, 2, 0) + _home("b", 13, 2, .6) + _home("c", 13, 2.5, .3) + _home("t", 3, 3, 0, "teacher")
    r = _route(people, _buses(14, 3) + _buses(40, 0))
    _check(r, people)
    assert r["summary"]["buses_used"] == 3
    assert r["summary"]["missing_buses"] == 0


def test_siblings_share_a_stop():
    r = _route(_home("a", 2, 1, 1), _buses(26, 1))
    assert r["summary"]["stops"] == 1


def test_missing_school_is_a_clear_error():
    with pytest.raises(PlanError, match="المدرسة"):
        plan_routes({"people": _home("a", 1, 1, 1)})


def test_a_big_building_is_shared_between_buses():
    people = _home("a", 15, 2, 1) + _home("t", 2, 2, 1, "teacher")
    r = _route(people, _buses(14, 3))
    _check(r, people)
    assert r["summary"]["buses_used"] == 2


def test_free_seats_are_used_even_if_neighbours_must_split():
    three_buildings = _home("a", 8, 2, 0) + _home("b", 8, 2, .6) + _home("c", 8, 2.5, .3)
    assert _route(three_buildings, _buses(14, 2))["summary"]["missing_buses"] == 0
    # Exactly as many seats as children and teachers, in one building.
    assert _route(_home("a", 26, 2, 0), _buses(14, 2))["summary"]["missing_buses"] == 0


def test_a_full_building_is_one_stop_with_one_wait():
    r = _route(_home("a", 9, 2, 0), _buses(26, 1), wait_min=2)
    [stop] = r["routes"][0]["stops"]
    spots = [ROADS.spot(SCHOOL["lat"], SCHOOL["lng"]), Spot(*stop["road_position"])]
    drive = ROADS.seconds(spots)[1][0]
    assert len(stop["people"]) == 9
    assert stop["ride_min"] == round((drive + 2 * 60 + 8 * 10) / 60, 1)


def test_the_bus_waits_at_every_stop():
    people = _home("a", 1, 2, 0) + _home("b", 1, 3, 0) + _home("t", 1, 4, 0, "teacher")
    for wait in (0, 2, 5):
        r = _route(people, _buses(26, 1), wait_min=wait)
        for stop in r["routes"][0]["stops"]:
            arrives, leaves = (datetime.strptime(stop[k], "%H:%M") for k in ("pickup_time", "leave_time"))
            assert abs((leaves - arrives).total_seconds() - wait * 60) <= 60  # both are shown without their seconds
    assert solver.DEFAULTS["wait_min"] == 2


def test_the_teacher_is_picked_up_before_any_child():
    # The teacher lives next to the school, and still rides out with the bus to the first child.
    people = [p for i in range(6) for p in _home(f"s{i}", 1, 1 + i, 0)] + _home("t", 1, .3, 0, "teacher")
    r = _route(people, _buses(26, 1))
    _check(r, people)
    assert [s["kind"] for s in r["routes"][0]["stops"]] == ["teacher"] + ["student"] * 6
    assert r["routes"][0]["escort"] == "t0"
    assert r["routes"][0]["first_child"] > r["routes"][0]["first_pickup"]


def test_each_bus_gets_the_teacher_who_lives_near_its_first_child():
    north, south = _home("n", 9, 6, 0), _home("s", 9, -5, 0)
    people = north + south + _home("tn", 1, 6.5, 0, "teacher") + _home("ts", 1, -5.5, 0, "teacher") + _home("tx", 1, 0, 9, "teacher")
    r = _route(people, _buses(10, 2))
    assert sorted((route["escort"], route["stops"][1]["people"][0]["id"][0]) for route in r["routes"]) == [("tn0", "n"), ("ts0", "s")]


def test_buses_without_a_teacher_are_named_and_keep_a_seat_for_one():
    people = _home("a", 18, 2, 0) + _home("t", 1, 2, 0, "teacher")
    r = _route(people, _buses(10, 2))
    _check(r, people)
    assert r["summary"]["buses_without_teacher"] == 1
    assert sorted(route["seats_used"] for route in r["routes"]) == [9, 10]


def test_other_teachers_ride_only_if_it_is_on_the_way():
    people = _home("a", 3, 4, 0) + _home("escort", 1, 4.1, 0, "teacher") + _home("near", 1, 2, 0, "teacher") + _home("far", 1, -6, 0, "teacher")
    for mode, left in (("optional", ["far0"]), ("none", ["near0", "far0"]), ("required", [])):
        r = _route(people, _buses(26, 1), teacher_mode=mode)
        _check(r, people)
        assert [t["id"] for t in r["teachers_not_picked"]] == left


def test_teachers_never_make_a_child_ride_too_long():
    d = make_demo("irbid", 40, 30, seed=3)
    r = plan_routes({**d, "buses": _buses(26, 8), "teacher_mode": "required", "max_ride_min": 30, "time_limit_sec": 1})
    _check(r, d["people"])
    assert r["teachers_not_picked"] == []
    rides = [s["ride_min"] for route in r["routes"] for s in route["stops"] if s["kind"] == "student"]
    assert max(rides) == r["summary"]["longest_ride_min"] <= 30


def test_required_teachers_get_a_bus_of_their_own_if_needed():
    people = _home("s", 9, 1, 0) + _home("t", 3, -4, 0, "teacher")
    r = _route(people, _buses(10, 2), teacher_mode="required")
    _check(r, people)
    assert r["teachers_not_picked"] == []
    assert sorted(route["teachers"] for route in r["routes"]) == [1, 2]
    assert r["summary"]["missing_buses"] == 0


def test_mixed_fleet_uses_few_buses_and_no_bus_larger_than_needed():
    d = make_demo("irbid", 100, 12, seed=3)
    d.update(time_limit_sec=4, buses=[{"name": "big", "capacity": 26, "count": 12}, {"name": "small", "capacity": 14, "count": 12}])
    r = plan_routes(d)
    _check(r, d["people"])
    assert r["summary"]["buses_used"] <= 9
    assert all(route["bus_type"] == "small" for route in r["routes"] if route["students"] < 14 and route["teachers"] == 1)


@pytest.mark.parametrize("city, students, teachers", [("amman", 600, 60), ("irbid", 900, 100)])
def test_a_big_school_gets_a_plan_for_every_child(city, students, teachers):
    d = make_demo(city, students, teachers, seed=1)
    d.update(time_limit_sec=4, buses=_buses(26, 50) + _buses(14, 30))
    r = plan_routes(d)
    _check(r, d["people"])
    assert r["summary"]["longest_ride_min"] <= 45
    assert r["summary"]["buses_without_teacher"] == r["summary"]["missing_buses"] == 0
    assert r["summary"]["buses_used"] <= students / 11.5  # a search that finds nothing useful needs far more


def test_timetable_adds_up_when_driven_forwards():
    d = make_demo("irbid", 60, 12, seed=1)
    d.update(time_limit_sec=2)
    for route in plan_routes(d)["routes"]:
        points = [Spot(*s["road_position"]) for s in route["stops"]]
        points.append(Spot(*route["school_road_position"]))
        secs = ROADS.seconds(points, d.get("avg_speed_kmh", solver.DEFAULTS["avg_speed_kmh"]))
        left = 0
        for k in reversed(range(len(route["stops"]))):
            left += 120 + 10 * (len(route["stops"][k]["people"]) - 1) + secs[k][k + 1]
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


def test_children_who_live_too_far_away_still_ride_and_are_named():
    people = _home("near", 2, 1, 0) + _home("far", 2, -25, 0) + _home("t", 2, 0, 0, "teacher")
    r = _route(people, _buses(26, 2), max_ride_min=20)
    _check(r, people)
    assert [p["id"] for p in r["long_rides"]] == ["far0", "far1"]
    alone = _route([p for p in people if "far" in p["id"]], _buses(26, 1), max_ride_min=120)["summary"]["longest_ride_min"]
    assert all(20 < p["ride_min"] <= alone + solver.FAR_HOME_EXTRA_MIN for p in r["long_rides"])
    assert all(s["ride_min"] <= 20 for route in r["routes"] for s in route["stops"] if s["people"][0]["id"].startswith("near"))


def test_a_pin_in_the_wrong_place_stops_the_plan_and_is_named():
    people = _home("near", 2, 1, 0) + [{"id": "sea", "type": "student", "lat": 35.856, "lng": 32.539}]  # the wrong way round
    with pytest.raises(PlanError) as error:
        _route(people, _buses(26, 1))
    assert error.value.ids == ["sea"]
    # A teacher in the wrong place stops nobody.
    people[-1]["type"] = "teacher"
    assert [t["id"] for t in _route(people, _buses(26, 1))["teachers_not_picked"]] == ["sea"]


def test_a_small_school_does_not_wait_for_the_whole_time_limit():
    start = datetime.now()
    _route(_home("a", 1, 1, 0), _buses(26, 4), time_limit_sec=10)
    assert (datetime.now() - start).total_seconds() < 3


def test_names_are_not_needed_and_not_returned():
    people = [{**p, "name": "سارة", "grade": "4"} for p in _home("a", 1, 1, 0)]
    assert "سارة" not in json.dumps(_route(people, _buses(26, 1)), ensure_ascii=False)


@pytest.mark.parametrize("change", [
    {"avg_speed_kmh": 0}, {"walking_distance_m": 501}, {"max_ride_min": 0}, {"wait_min": -1}, {"arrive_before_min": -60},
    {"avg_speed_kmh": "abc"}, {"avg_speed_kmh": float("nan")}, {"time_limit_sec": 9999}, {"teacher_mode": "x"},
    {"bell_time": ""}, {"bell_time": "25:00"}, {"bell_time": 5}, {"school": None}, {"school": {"lat": "x", "lng": 1}},
    {"buses": []}, {"buses": "x"}, {"buses": [None]}, {"buses": _buses("abc", 1)}, {"buses": _buses(1, 1)}, {"buses": _buses(26, 5000)}, {"buses": _buses(26, 50) * 5},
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
