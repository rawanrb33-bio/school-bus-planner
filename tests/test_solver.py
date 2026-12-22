from planner import PlanError, make_demo, plan_routes


def _plan(**kw):
    d = make_demo("irbid", 40, 5, seed=7)
    d.update(time_limit_sec=2, **kw)
    return plan_routes(d)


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
    small = _plan(buses=[{"name": "s", "capacity": 10, "count": 10}])
    big = _plan(buses=[{"name": "b", "capacity": 50, "count": 10}], max_ride_min=90)
    assert big["summary"]["buses_used"] < small["summary"]["buses_used"]


def test_too_few_seats_reports_unassigned():
    r = _plan(buses=[{"name": "s", "capacity": 10, "count": 1}])
    assert len(r["unassigned_students"]) >= 30


def test_siblings_share_a_stop():
    school = {"lat": 32.539, "lng": 35.856}
    people = [
        {"id": "a", "type": "student", "name": "A", "lat": 32.55, "lng": 35.87},
        {"id": "b", "type": "student", "name": "B", "lat": 32.55, "lng": 35.87},
    ]
    r = plan_routes({"school": school, "people": people, "time_limit_sec": 1})
    assert r["summary"]["stops"] == 1


def test_missing_school_is_a_clear_error():
    try:
        plan_routes({"people": [{"id": "a", "type": "student", "lat": 1, "lng": 1}]})
    except PlanError as e:
        assert "المدرسة" in str(e)
    else:
        raise AssertionError("expected PlanError")
