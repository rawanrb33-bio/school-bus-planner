"""Morning school-bus routing with Google OR-Tools.

The trick that keeps the model simple: we solve the morning run *backwards*.
Every bus starts at the school and "drives out" to its stops; the route is then
reversed. Seen that way, the time a bus has spent since leaving the school when
it reaches a stop is exactly how long the child at that stop will ride in the
real (forward) morning run. So "nobody rides longer than X minutes" becomes a
plain upper limit on that running time.

Objective, in order of importance:
  1. seat as many children as possible (leaving one out costs more than every bus)
  2. if all teachers must ride, pick them up, but never in a child's place
  3. use as few buses as possible
  4. keep driving time short
  5. if teachers ride only when they are on the way, pick one up only if the
     detour is shorter than a set limit
Once the routes are known, each one gets the smallest free bus that fits it.
"""
import math
import time
from datetime import datetime, timedelta

import numpy as np
from ortools.constraint_solver import pywrapcp, routing_enums_pb2

from .roads import DEGREE_M, ROADS

CHILD_LEFT_OUT = 1_000_000_000  # per child
TEACHER_LEFT_OUT = 10_000_000  # when all teachers must ride
BUS_USED = 1_000_000
GROUP_SIZE = 4  # neighbours at one stop ride together in groups of up to this many
FIRST_PLANS = ("SAVINGS", "PARALLEL_CHEAPEST_INSERTION", "PATH_CHEAPEST_ARC")

SAME_HOME_M = 20  # pins this close together are one building
FAR_FROM_STREET_M = 150  # further than this, the pin is probably wrong or the street isn't on the map
NO_STREET_M = 1000

MAX_PEOPLE = 1000  # students and teachers together; one calculation stays under about a minute on a slow server
MAX_BUSES = 200
MAX_BUSES_OF_A_KIND = 100

DEFAULTS = {
    "bell_time": "07:45",
    "arrive_before_min": 10,
    "max_ride_min": 45,
    "stop_dwell_sec": 60,
    "per_passenger_sec": 10,
    "avg_speed_kmh": 30,
    "walking_distance_m": 100,  # maximum walk along quiet local streets to a shared stop
    "teacher_mode": "optional",  # optional | required | none
    "teacher_detour_min": 5,
    "time_limit_sec": 10,
    "buses": [{"name": "باص كبير", "capacity": 26, "count": 4},
              {"name": "باص صغير", "capacity": 14, "count": 3}],
}

# setting: (lowest, highest, name on screen). static/index.html uses the same limits.
LIMITS = {
    "arrive_before_min": (0, 60, "الوصول قبل الجرس"),
    "max_ride_min": (5, 120, "أقصى مدة ركوب للطالب"),
    "stop_dwell_sec": (0, 600, "مدة التوقف عند كل منزل"),
    "per_passenger_sec": (0, 120, "مدة صعود كل راكب"),
    "avg_speed_kmh": (5, 80, "متوسط سرعة الباص"),
    "walking_distance_m": (0, 500, "أقصى مسافة مشي إلى موقف مشترك"),
    "teacher_detour_min": (0, 30, "أقصى انحراف لاصطحاب معلم"),
    "time_limit_sec": (1, 30, "أقصى وقت لحساب الخطة"),
}


class PlanError(ValueError):
    """A problem the user can fix. The message is shown on screen."""


def number_between(value, low, high, name):
    try:
        n = float(value)
    except (TypeError, ValueError, OverflowError):
        n = math.nan
    if not low <= n <= high:  # also true for NaN
        raise PlanError(f"قيمة «{name}» يجب أن تكون بين {low} و{high}.")
    return n


def _hhmm(dt):
    return dt.strftime("%H:%M")


def _has_place(p):
    return isinstance(p, dict) and all(
        isinstance(p.get(k), (int, float)) and abs(p[k]) <= top for k, top in (("lat", 90), ("lng", 180)))


def _validate(data):
    if not isinstance(data, dict):
        raise PlanError("الطلب غير صالح. حدّث الصفحة وحاول مرة أخرى.")
    supplied = {k: v for k, v in data.items() if v is not None}
    # Older saved pages called this setting merge_radius_m. Keep their stored
    # preference working, but give it the new, precise meaning: legal walking distance.
    if "walking_distance_m" not in supplied and "merge_radius_m" in supplied:
        supplied["walking_distance_m"] = supplied["merge_radius_m"]
    cfg = {**DEFAULTS, **supplied}
    for key, limits in LIMITS.items():
        cfg[key] = number_between(cfg[key], *limits)
    if cfg["teacher_mode"] not in ("optional", "required", "none"):
        raise PlanError("طريقة التعامل مع المعلمين غير معروفة.")
    try:
        bell = datetime.strptime(str(cfg["bell_time"]), "%H:%M")
    except ValueError:
        raise PlanError("صيغة وقت الجرس يجب أن تكون HH:MM.")

    school = data.get("school")
    if not _has_place(school):
        raise PlanError("حدّد موقع المدرسة على الخريطة.")

    people = data.get("people") or []
    if not isinstance(people, list) or len(people) > MAX_PEOPLE:
        raise PlanError(f"الحد الأقصى في النسخة التجريبية {MAX_PEOPLE} شخص.")
    # Never skip a person quietly: a child missing from the plan is the worst mistake.
    if not all(_has_place(p) and p.get("type") in ("student", "teacher") and "id" in p for p in people):
        raise PlanError("بعض الأشخاص بدون موقع أو نوع صحيح. راجع القائمة.")
    if any("door" in p and not isinstance(p["door"], bool) for p in people):
        raise PlanError("خيار استلام الطالب من المنزل يجب أن يكون نعم أو لا.")
    if cfg["teacher_mode"] == "none":
        people = [p for p in people if p["type"] != "teacher"]
    if not any(p["type"] == "student" for p in people):
        raise PlanError("أضف طالبًا واحدًا على الأقل.")

    buses = []
    for b in cfg["buses"] if isinstance(cfg["buses"], list) else []:
        b = b if isinstance(b, dict) else {}
        seats = int(number_between(b.get("capacity"), 1, 80, "عدد المقاعد"))
        count = int(number_between(b.get("count"), 0, MAX_BUSES_OF_A_KIND, "عدد الباصات"))
        buses += [{"type": str(b.get("name") or f"باص {seats} مقعد"), "capacity": seats}] * count
    if not buses:
        raise PlanError("أضف نوع باص واحدًا على الأقل.")
    if len(buses) > MAX_BUSES:
        raise PlanError(f"الحد الأقصى {MAX_BUSES} باص.")
    return cfg, school, people, buses, bell


def _find_homes(children):
    """Children in one building (siblings, neighbours) form one home. Returns the homes
    and the straight-line distances between them, in metres."""
    lat, lng = (np.array([p[k] for p in children], float) for k in ("lat", "lng"))
    metres = np.hypot(lat[:, None] - lat, (lng[:, None] - lng) * np.cos(np.radians(lat))) * DEGREE_M
    homes, first, done = [], [], set()
    for i, p in enumerate(children):
        if i not in done:
            together = [j for j in np.flatnonzero(metres[i] <= SAME_HOME_M).tolist() if j not in done]
            homes.append({"kind": "student", "lat": p["lat"], "lng": p["lng"], "people": [children[j] for j in together]})
            first.append(i)
            done.update(together)
    return homes, metres[np.ix_(first, first)]


def _find_stops(people, walk_m):
    """Decides where the buses stop. Returns the places, each with its people and how far
    each of them walks to get there.

    A home where a parent wants the bus at the door is always a stop. Everyone else may
    walk up to `walk_m` along the streets to a neighbour's stop, and the stops are chosen
    so that there are few of them. Each teacher has a stop of their own, so that skipping
    a teacher never skips a child.
    """
    homes, metres = _find_homes([p for p in people if p["type"] == "student"])
    for home in homes:
        home["spot"] = ROADS.spot(home["lat"], home["lng"])
    stops = {i for i, home in enumerate(homes) if any(p.get("door") for p in home["people"])}

    # reach[i]: the homes that the children of home i can walk to.
    reach = [{i: 0} for i in range(len(homes))]
    for i in range(len(homes)):
        near = [j for j in np.flatnonzero(metres[i] <= walk_m).tolist() if j != i] if i not in stops else []
        if near:
            walks = ROADS.walks_from(homes[i]["spot"], [homes[j]["spot"] for j in near], walk_m)
            reach[i].update((j, m) for j, m in zip(near, walks) if m < math.inf)

    waiting = {i for i in range(len(homes)) if not stops & reach[i].keys()}
    visitors = [{i for i in waiting if j in reach[i]} for j in range(len(homes))]
    while waiting:  # the home that most of the others can walk to becomes the next stop
        best = max(sorted(waiting), key=lambda j: len(visitors[j] & waiting))
        stops.add(best)
        waiting -= visitors[best]

    places = {j: {**homes[j], "people": list(homes[j]["people"]), "walk": {}} for j in sorted(stops)}
    for i in range(len(homes)):
        if i not in stops:
            stop = min(stops & reach[i].keys(), key=reach[i].get)
            places[stop]["people"] += homes[i]["people"]
            places[stop]["walk"].update((id(p), round(reach[i][stop])) for p in homes[i]["people"])
    return [*places.values()] + [
        {"kind": "teacher", "lat": p["lat"], "lng": p["lng"], "people": [p], "walk": {}, "spot": ROADS.spot(p["lat"], p["lng"])}
        for p in people if p["type"] == "teacher"]


def _split(places, size):
    """Cut each place into parts of up to `size` people, so that a big building
    can be shared between buses."""
    return [{"place": i, "kind": s["kind"], "people": s["people"][k:k + size]}
            for i, s in enumerate(places, start=1) for k in range(0, len(s["people"]), size)]


class _Search:
    """Looks for the best routes over one list of parts.

    `runs` holds the best routes so far: lists of part numbers (counted from 1),
    nearest the school first. Number 0 is the school, and the last number is a
    free "end" that lets a run finish anywhere.
    """

    def __init__(self, parts, seats, secs, cfg):
        self.parts, self.seats, self.cfg = parts, seats, cfg
        self.children = sum(len(p["people"]) for p in parts if p["kind"] == "student")
        self.steps = self._step_times(secs)
        # Bigger schools need longer to find an improvement.
        self.patience = min(0.3 * cfg["time_limit_sec"], 0.1 + 0.02 * len(parts))
        self.cost, self.runs = math.inf, []

    def _step_times(self, secs):
        """Seconds from one part to the next, going outwards from the school,
        with the time people need to board at the second one."""
        first, extra = int(self.cfg["stop_dwell_sec"]), int(self.cfg["per_passenger_sec"])
        place = [0] + [p["place"] for p in self.parts]
        size = [0] + [len(p["people"]) for p in self.parts]

        def step(a, b):
            if a == b or b == 0:
                return 0
            if place[a] == place[b]:  # the bus is already standing here
                return extra * size[b]
            # In the morning the bus drives from b to a, so look up that direction.
            return secs[place[b]][place[a]] + first + extra * (size[b] - 1)

        nodes = range(len(place))
        return [[step(a, b) for b in nodes] + [0] for a in nodes] + [[0] * (len(place) + 1)]

    def _penalty(self, part):
        if part["kind"] == "student":
            return CHILD_LEFT_OUT * len(part["people"])
        if self.cfg["teacher_mode"] == "required":
            return TEACHER_LEFT_OUT
        return int(self.cfg["teacher_detour_min"] * 60)

    def _load(self, run):
        return sum(len(self.parts[i - 1]["people"]) for i in run)

    def _solve(self, seconds, buses=None, start=None, first=FIRST_PLANS[0], goal=None):
        """One OR-Tools search, starting from the runs in `start` if given. Keeps
        the result if it beats the best so far, and returns whether it did. Ends
        early when nothing improves for a while, or when the cost is below `goal`."""
        end = len(self.parts) + 1
        seats = self.seats[:buses]
        manager = pywrapcp.RoutingIndexManager(end + 1, len(seats), [0] * len(seats), [end] * len(seats))
        routing = pywrapcp.RoutingModel(manager)

        drive = routing.RegisterTransitMatrix(self.steps)
        routing.SetArcCostEvaluatorOfAllVehicles(drive)
        routing.AddDimension(drive, 0, int(self.cfg["max_ride_min"] * 60), True, "Time")
        load = routing.RegisterUnaryTransitVector([0] + [len(p["people"]) for p in self.parts] + [0])
        routing.AddDimensionWithVehicleCapacity(load, 0, seats, True, "Seats")
        # Every bus costs the same here. A discount for small buses makes the search
        # fill small buses first, and it then ends up using more of them.
        routing.SetFixedCostOfAllVehicles(BUS_USED)
        for i, part in enumerate(self.parts, start=1):
            routing.AddDisjunction([manager.NodeToIndex(i)], self._penalty(part))

        params = pywrapcp.DefaultRoutingSearchParameters()
        params.first_solution_strategy = getattr(routing_enums_pb2.FirstSolutionStrategy, first)
        params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
        params.time_limit.FromMilliseconds(max(1, int(seconds * 1000)))

        # Doing without a bus is worth a longer look than shortening a route.
        patience = self.patience if goal is None else 4 * self.patience
        # Processor time, not clock time: a busy server must not make the search give up early.
        best = {"cost": math.inf, "at": time.thread_time()}
        checks = {"count": 0, "stop": False}

        def on_solution():
            cost = routing.CostVar().Max()
            if cost < best["cost"]:
                best["cost"], best["at"] = cost, time.thread_time()

        # The solver calls this very often. It also lets the web server answer other
        # visitors: without a Python call, the solver blocks every thread until it ends.
        def should_stop():
            checks["count"] += 1
            if checks["count"] % 256 == 0 and best["cost"] < math.inf:
                checks["stop"] = (time.thread_time() - best["at"] > patience
                                  or (goal is not None and best["cost"] < goal))
            return checks["stop"]

        routing.AddAtSolutionCallback(on_solution)
        routing.AddSearchMonitor(routing.solver().CustomLimit(should_stop))

        if start is None:
            found = routing.SolveWithParameters(params)
        else:
            routing.CloseModelWithParameters(params)
            fullest_first = sorted(start, key=self._load, reverse=True)  # matches the order of `seats`
            plan = routing.ReadAssignmentFromRoutes(fullest_first, True)
            found = plan and routing.SolveFromAssignmentWithParameters(plan, params)
        if not found or found.ObjectiveValue() >= self.cost:
            return False

        self.cost, self.runs = found.ObjectiveValue(), []
        for v in range(len(seats)):
            run, idx = [], found.Value(routing.NextVar(routing.Start(v)))
            while not routing.IsEnd(idx):
                run.append(manager.IndexToNode(idx))
                idx = found.Value(routing.NextVar(idx))
            if run:
                self.runs.append(run)
        return True

    def children_left_out(self):
        return self.children - sum(self._load([i]) for run in self.runs for i in run
                                   if self.parts[i - 1]["kind"] == "student")

    def find_fewest_buses(self, deadline):
        total = self.cfg["time_limit_sec"]
        # Several quick starts, because none of them is best for every school. A
        # large school may need the time of all three to get its first plan.
        for i, first in enumerate(FIRST_PLANS):
            self._solve(0.08 * total * (1 if self.runs else i + 1), first=first)
        # Then try to manage with one bus fewer, for as long as that works.
        while self.runs and not self.children_left_out() and deadline - time.monotonic() > 0.3 * total:
            fewer = len(self.runs) - 1
            if sum(self.seats[:fewer]) < self.children:
                break
            emptiest = min(self.runs, key=self._load)
            others = [run for run in self.runs if run is not emptiest]
            seconds = min(0.35 * total, deadline - time.monotonic() - 0.2 * total)
            if not self._solve(seconds, buses=fewer, start=others, goal=self.cost):
                break

    def shorten_routes(self, deadline):
        self._solve(max(0.1, deadline - time.monotonic()), start=self.runs or None)


def _find_runs(places, seats, secs, cfg):
    """Returns (parts, runs), using at most the allowed search time."""
    deadline = time.monotonic() + cfg["time_limit_sec"]
    children = sum(len(s["people"]) for s in places if s["kind"] == "student")
    unavoidable = max(0, children - sum(seats))
    best = None
    # Neighbours ride together if everyone fits that way. Otherwise look at each child alone.
    for size in (GROUP_SIZE, 1):
        parts = _split(places, size)
        if best and len(parts) == len(best.parts):
            break
        search = _Search(parts, sorted(seats, reverse=True)[:len(parts)], secs, cfg)
        search.find_fewest_buses(deadline)
        if best is None or search.cost < best.cost:
            best = search
        if best.children_left_out() <= unavoidable:
            break
    best.shorten_routes(deadline)
    if not best.runs:
        raise PlanError("لم يتم العثور على حل. جرّب زيادة عدد الباصات أو أقصى مدة ركوب.")
    return best


def _smallest_buses(loads, buses):
    """Gives each run the smallest free bus that fits, fullest run first."""
    free = sorted(buses, key=lambda b: b["capacity"])
    chosen = [None] * len(loads)
    for i in sorted(range(len(loads)), key=lambda i: -loads[i]):
        k = next(k for k, b in enumerate(free) if b["capacity"] >= loads[i])
        chosen[i] = free.pop(k)
    return chosen


def _count(people, kind):
    return sum(p["type"] == kind for p in people)


def plan_routes(data):
    cfg, school, people, buses, bell = _validate(data)
    arrival = bell - timedelta(minutes=cfg["arrive_before_min"])

    # Number 0 is the school, 1..n are the places.
    places = _find_stops(people, cfg["walking_distance_m"])
    spots = [ROADS.spot(school["lat"], school["lng"])] + [s["spot"] for s in places]
    if spots[0].away_m > NO_STREET_M:
        raise PlanError("لا يوجد شارع قريب من موقع المدرسة. راجع موقعها على الخريطة. التطبيق يعرف شوارع الأردن فقط.")
    secs = ROADS.seconds(spots, cfg["avg_speed_kmh"])

    # Places that cannot meet the ride limit even with a direct trip.
    direct = [0] + [secs[i][0] + int(cfg["stop_dwell_sec"]) for i in range(1, len(spots))]
    too_far = [i for i in range(1, len(spots)) if direct[i] > cfg["max_ride_min"] * 60]
    if all(s["kind"] == "teacher" or i in too_far for i, s in enumerate(places, start=1)):
        raise PlanError("كل الطلاب أبعد من أقصى مدة ركوب مسموحة. زِد المدة أو راجع المواقع.")
    reachable = [{**s, "people": []} if i in too_far else s for i, s in enumerate(places, start=1)]

    best = _find_runs(reachable, [b["capacity"] for b in buses], secs, cfg)

    routes, riding = [], set()
    for run, bus in zip(best.runs, _smallest_buses([best._load(r) for r in best.runs], buses)):
        # How long people ride from each part, then the forward morning order: farthest first.
        rides, ride = [], 0
        for a, b in zip([0] + run, run):
            ride += best.steps[a][b]
            rides.append(ride)
        stops = []
        for i, ride in zip(reversed(run), reversed(rides)):
            part = best.parts[i - 1]
            if stops and stops[-1]["place"] == part["place"]:
                stops[-1]["people"] += part["people"]
            else:
                stops.append({"place": part["place"], "kind": part["kind"], "ride": ride, "people": list(part["people"])})

        path_spots = [spots[s["place"]] for s in stops] + [spots[0]]
        path, metres = ROADS.route(path_spots)
        # Street paths end at the nearest stop-safe street segment. Add the
        # estimated driveway/entrance distance in the route total as well.
        metres += sum(max(0, spot.away_m - 50) * (1 if i in (0, len(path_spots) - 1) else 2)
                      for i, spot in enumerate(path_spots))
        route_stops, onboard = [], 0
        for k, s in enumerate(stops, start=1):
            onboard += len(s["people"])
            riding.update(id(p) for p in s["people"])
            place = places[s["place"] - 1]
            route_stops.append({
                "order": k,
                "lat": place["lat"], "lng": place["lng"],
                "road_lat": float(ROADS.place(spots[s["place"]])[0]),
                "road_lng": float(ROADS.place(spots[s["place"]])[1]),
                "road_position": [int(spots[s["place"]].street), float(spots[s["place"]].part),
                                  float(spots[s["place"]].away_m)],
                "home_of": place["people"][0]["id"],
                "kind": s["kind"],
                "pickup_time": _hhmm(arrival - timedelta(seconds=s["ride"])),
                "ride_min": round(s["ride"] / 60, 1),
                "onboard_after": onboard,
                "people": [{"id": p["id"], "type": p["type"],
                            "door": p.get("door", False) if p["type"] == "student" else False,
                            "walk_m": place["walk"].get(id(p), 0)} for p in s["people"]],
            })
        on_bus = [p for s in stops for p in s["people"]]
        routes.append({
            "bus_no": len(routes) + 1,
            "bus_type": bus["type"],
            "capacity": bus["capacity"],
            "students": _count(on_bus, "student"),
            "teachers": _count(on_bus, "teacher"),
            "seats_used": len(on_bus),
            "first_pickup": route_stops[0]["pickup_time"],
            "arrive_school": _hhmm(arrival),
            "longest_ride_min": route_stops[0]["ride_min"],
            "distance_km": round(metres / 1000, 1),
            "stops": route_stops,
            "path": path,
            "school_road_position": [int(spots[0].street), float(spots[0].part), float(spots[0].away_m)],
            "school_road_lat": float(ROADS.place(spots[0])[0]),
            "school_road_lng": float(ROADS.place(spots[0])[1]),
        })

    waiting = [p for p in people if id(p) not in riding]
    student_rides = [s["ride_min"] for r in routes for s in r["stops"] for p in s["people"] if p["type"] == "student"]
    return {
        "summary": {
            "buses_used": len(routes),
            "buses_available": len(buses),
            "students_total": _count(people, "student"),
            "students_assigned": sum(r["students"] for r in routes),
            "teachers_picked": sum(r["teachers"] for r in routes),
            "teachers_total": _count(people, "teacher"),
            "seats_available": sum(b["capacity"] for b in buses),
            "arrive_school": _hhmm(arrival),
            "bell_time": cfg["bell_time"],
            "earliest_pickup": min((r["first_pickup"] for r in routes), default=None),
            "longest_ride_min": max((r["longest_ride_min"] for r in routes), default=0),
            "avg_ride_min": round(sum(student_rides) / len(student_rides), 1) if student_rides else 0,
            "total_km": round(sum(r["distance_km"] for r in routes), 1),
            "stops": sum(len(r["stops"]) for r in routes),
        },
        "routes": routes,
        "unassigned_students": [{"id": p["id"]} for p in waiting if p["type"] == "student"],
        "teachers_not_picked": [{"id": p["id"]} for p in waiting if p["type"] == "teacher"],
        "too_far": [{"ids": [p["id"] for p in places[i - 1]["people"]], "direct_min": round(direct[i] / 60, 1)} for i in too_far],
        "far_from_street": [{"ids": [p["id"] for p in s["people"]], "metres": round(s["spot"].away_m)}
                            for s in places if s["spot"].away_m > FAR_FROM_STREET_M],
        "notes": [
            "المسافات محسوبة على الشوارع الحقيقية من خرائط OpenStreetMap، حسب اتجاه السير. الأوقات لا تعرف ازدحام اليوم. "
            "إذا كانت الرحلات أبطأ من الخطة، فقلّل «متوسط سرعة الباص» في الإعدادات.",
            "الخط المتصل يتبع الشوارع؛ والخط المتقطع يقدّر الوصلة القصيرة بين أقرب شارع وموقع المنزل أو المدرسة.",
        ],
    }
