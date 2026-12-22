"""Morning school-bus routing with Google OR-Tools.

The trick that keeps the model simple: we solve the morning run *backwards*.
Every bus starts at the school and "drives out" to its stops; the route is then
reversed. Seen that way, the time a bus has spent since leaving the school when
it reaches a stop is exactly how long the child at that stop will ride in the
real (forward) morning run. So "nobody rides longer than X minutes" becomes a
plain upper limit on that running time.

Objective, in order of importance:
  1. pick up every student (dropping one costs far more than anything else)
  2. use as few buses as possible (big fixed cost per bus used, slightly
     cheaper for smaller buses so a small bus is chosen when it is enough)
  3. keep driving time short
  4. pick up a teacher only if the detour is shorter than a set limit
"""
from datetime import datetime, timedelta

from ortools.constraint_solver import pywrapcp, routing_enums_pb2

from .geo import haversine_m, travel_matrix

STUDENT_DROP_PENALTY = 100_000_000
BUS_FIXED_COST = 1_000_000

DEFAULTS = {
    "bell_time": "07:45",
    "arrive_before_min": 10,
    "max_ride_min": 45,
    "stop_dwell_sec": 60,
    "per_passenger_sec": 10,
    "avg_speed_kmh": 30,
    "road_factor": 1.35,
    "merge_radius_m": 100,
    "teacher_mode": "optional",  # optional | required | none
    "teacher_detour_min": 5,
    "time_limit_sec": 10,
    "buses": [{"name": "باص كبير", "capacity": 26, "count": 4},
              {"name": "باص صغير", "capacity": 14, "count": 3}],
}


class PlanError(ValueError):
    pass


def _hhmm(dt):
    return dt.strftime("%H:%M")


def _group_stops(people, radius_m):
    """Merge students living within `radius_m` of each other (e.g. siblings,
    same building) into one stop. Each teacher gets their own stop so that
    skipping a teacher never skips a child."""
    stops = []
    for p in people:
        if p["type"] == "student":
            for s in stops:
                if s["kind"] == "student" and haversine_m((s["lat"], s["lng"]), (p["lat"], p["lng"])) <= radius_m:
                    s["people"].append(p)
                    break
            else:
                stops.append({"kind": "student", "lat": p["lat"], "lng": p["lng"], "people": [p]})
        else:
            stops.append({"kind": "teacher", "lat": p["lat"], "lng": p["lng"], "people": [p]})
    return stops


def _validate(data):
    cfg = {**DEFAULTS, **{k: v for k, v in data.items() if v is not None}}
    school = data.get("school")
    if not school or "lat" not in school or "lng" not in school:
        raise PlanError("حدّد موقع المدرسة على الخريطة.")
    people = [p for p in data.get("people", []) if p.get("lat") is not None and p.get("lng") is not None]
    if cfg["teacher_mode"] == "none":
        people = [p for p in people if p["type"] != "teacher"]
    if not any(p["type"] == "student" for p in people):
        raise PlanError("أضف طالبًا واحدًا على الأقل.")
    buses = []
    for b in cfg["buses"]:
        cap, cnt = int(b.get("capacity", 0)), int(b.get("count", 0))
        if cap > 0 and cnt > 0:
            buses += [{"type": b.get("name") or f"باص {cap} مقعد", "capacity": cap}] * cnt
    if not buses:
        raise PlanError("أضف نوع باص واحدًا على الأقل.")
    try:
        bell = datetime.strptime(cfg["bell_time"], "%H:%M")
    except ValueError:
        raise PlanError("صيغة وقت الجرس يجب أن تكون HH:MM.")
    return cfg, school, people, buses, bell


def plan_routes(data):
    cfg, school, people, buses, bell = _validate(data)
    max_ride = int(float(cfg["max_ride_min"]) * 60)
    arrival = bell - timedelta(minutes=float(cfg["arrive_before_min"]))

    stops = _group_stops(people, float(cfg["merge_radius_m"]))
    for s in stops:
        s["dwell"] = int(cfg["stop_dwell_sec"]) + int(cfg["per_passenger_sec"]) * (len(s["people"]) - 1)

    # Node 0 = school, 1..n = stops, n+1 = "end" (route finishes anywhere).
    points = [(school["lat"], school["lng"])] + [(s["lat"], s["lng"]) for s in stops]
    secs, metres = travel_matrix(points, float(cfg["avg_speed_kmh"]), float(cfg["road_factor"]))

    # Stops that cannot meet the ride limit even with a direct trip.
    too_far, keep = [], []
    for i, s in enumerate(stops, start=1):
        direct = secs[i][0] + s["dwell"]
        if direct > max_ride:
            too_far.append({"people": s["people"], "direct_min": round(direct / 60, 1)})
        else:
            keep.append(i)
    if not keep:
        raise PlanError("كل الطلاب أبعد من أقصى مدة ركوب مسموحة. زِد المدة أو راجع المواقع.")

    nodes = [0] + keep  # model index -> matrix index
    n = len(nodes)
    end = n
    demand = [0] + [len(stops[i - 1]["people"]) for i in keep] + [0]
    dwell = [0] + [stops[i - 1]["dwell"] for i in keep] + [0]

    def transit(a, b):
        # time from model node a to model node b, plus the stop time at b
        if b == end or a == end:
            return 0
        return secs[nodes[a]][nodes[b]] + dwell[b]

    n_veh = len(buses)
    manager = pywrapcp.RoutingIndexManager(n + 1, n_veh, [0] * n_veh, [end] * n_veh)
    routing = pywrapcp.RoutingModel(manager)

    def time_cb(fi, ti):
        return transit(manager.IndexToNode(fi), manager.IndexToNode(ti))

    time_idx = routing.RegisterTransitCallback(time_cb)
    routing.SetArcCostEvaluatorOfAllVehicles(time_idx)
    routing.AddDimension(time_idx, 0, max_ride, True, "Time")

    def demand_cb(fi):
        return demand[manager.IndexToNode(fi)]

    dem_idx = routing.RegisterUnaryTransitCallback(demand_cb)
    routing.AddDimensionWithVehicleCapacity(dem_idx, 0, [b["capacity"] for b in buses], True, "Seats")

    for v, b in enumerate(buses):
        routing.SetFixedCostOfVehicle(BUS_FIXED_COST + b["capacity"] * 1000, v)

    teacher_penalty = int(float(cfg["teacher_detour_min"]) * 60)
    for m in range(1, n):
        s = stops[nodes[m] - 1]
        if s["kind"] == "teacher" and cfg["teacher_mode"] == "optional":
            routing.AddDisjunction([manager.NodeToIndex(m)], teacher_penalty)
        else:
            routing.AddDisjunction([manager.NodeToIndex(m)], STUDENT_DROP_PENALTY)

    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    params.time_limit.FromSeconds(max(1, int(cfg["time_limit_sec"])))

    sol = routing.SolveWithParameters(params)
    if sol is None:
        raise PlanError("لم يتم العثور على حل. جرّب زيادة عدد الباصات أو أقصى مدة ركوب.")

    tdim = routing.GetDimensionOrDie("Time")
    routes, visited = [], set()
    for v in range(n_veh):
        idx = routing.Start(v)
        if routing.IsEnd(sol.Value(routing.NextVar(idx))):
            continue
        seq = []  # (model node, ride seconds) in backwards order
        idx = sol.Value(routing.NextVar(idx))
        while not routing.IsEnd(idx):
            m = manager.IndexToNode(idx)
            seq.append((m, sol.Value(tdim.CumulVar(idx))))
            visited.add(m)
            idx = sol.Value(routing.NextVar(idx))
        seq.reverse()  # forward morning order: farthest-in-time first

        route_stops, onboard, km = [], 0, 0.0
        for k, (m, ride) in enumerate(seq):
            s = stops[nodes[m] - 1]
            onboard += len(s["people"])
            nxt = nodes[seq[k + 1][0]] if k + 1 < len(seq) else 0
            km += metres[nodes[m]][nxt] / 1000
            route_stops.append({
                "order": k + 1,
                "lat": s["lat"], "lng": s["lng"],
                "kind": s["kind"],
                "pickup_time": _hhmm(arrival - timedelta(seconds=ride)),
                "ride_min": round(ride / 60, 1),
                "onboard_after": onboard,
                "people": [{"id": p["id"], "name": p.get("name", ""), "type": p["type"],
                            "grade": p.get("grade", "")} for p in s["people"]],
            })
        students = sum(1 for s in route_stops for p in s["people"] if p["type"] == "student")
        teachers = sum(1 for s in route_stops for p in s["people"] if p["type"] == "teacher")
        routes.append({
            "bus_no": len(routes) + 1,
            "bus_type": buses[v]["type"],
            "capacity": buses[v]["capacity"],
            "students": students,
            "teachers": teachers,
            "seats_used": students + teachers,
            "first_pickup": route_stops[0]["pickup_time"],
            "arrive_school": _hhmm(arrival),
            "longest_ride_min": route_stops[0]["ride_min"],
            "distance_km": round(km, 1),
            "stops": route_stops,
        })

    unassigned_students, teachers_not_picked = [], []
    for m in range(1, n):
        if m not in visited:
            s = stops[nodes[m] - 1]
            (teachers_not_picked if s["kind"] == "teacher" else unassigned_students).extend(s["people"])
    for t in too_far:
        unassigned_students.extend(p for p in t["people"] if p["type"] == "student")
        teachers_not_picked.extend(p for p in t["people"] if p["type"] == "teacher")

    all_rides = [p_stop["ride_min"] for r in routes for p_stop in r["stops"]]
    seats_total = sum(b["capacity"] for b in buses)
    n_students = sum(1 for p in people if p["type"] == "student")
    return {
        "summary": {
            "buses_used": len(routes),
            "buses_available": n_veh,
            "students_total": n_students,
            "students_assigned": sum(r["students"] for r in routes),
            "teachers_picked": sum(r["teachers"] for r in routes),
            "teachers_total": sum(1 for p in people if p["type"] == "teacher"),
            "seats_available": seats_total,
            "arrive_school": _hhmm(arrival),
            "bell_time": cfg["bell_time"],
            "earliest_pickup": min((r["first_pickup"] for r in routes), default=None),
            "longest_ride_min": max(all_rides, default=0),
            "avg_ride_min": round(sum(all_rides) / len(all_rides), 1) if all_rides else 0,
            "total_km": round(sum(r["distance_km"] for r in routes), 1),
            "stops": sum(len(r["stops"]) for r in routes),
        },
        "routes": routes,
        "unassigned_students": [{"id": p["id"], "name": p.get("name", "")} for p in unassigned_students],
        "teachers_not_picked": [{"id": p["id"], "name": p.get("name", "")} for p in teachers_not_picked],
        "too_far": [{"names": [p.get("name", "") for p in t["people"]], "direct_min": t["direct_min"]} for t in too_far],
        "notes": [
            "أوقات السفر تقديرية (مسافة مستقيمة × معامل طرق ÷ متوسط سرعة) وليست من خرائط طرق حقيقية.",
        ],
    }
