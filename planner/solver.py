"""Morning school-bus routing with Google OR-Tools.

Three rules come before everything else:
  1. Every child on the list gets a seat. If the school has too few buses, the plan
     adds some and says so. A child who lives too far away for the longest ride
     allowed still gets a seat, and the plan says how long that child rides.
  2. A teacher is on every bus before the first child gets on. If the list has too
     few teachers, the plan names the buses that still need one.
  3. The bus waits at every stop, because children are sometimes late.
After that come as few buses as possible, and then as little driving as possible.

First the children are divided over the buses, each with one seat kept free, and
then each bus gets the teacher whose home is the smallest detour. The teacher is the
first stop, so picking the teacher up makes no child's ride longer.

The trick that keeps the children's part simple: we solve the morning run
*backwards*. Every bus starts at the school and "drives out" to its stops; the route
is then reversed. Seen that way, the time a bus has spent since leaving the school
when it reaches a stop is exactly how long the child at that stop will ride in the
real (forward) morning run. So "nobody rides longer than X minutes" becomes a plain
upper limit on that running time.
"""
import math
import time
from datetime import datetime, timedelta

import numpy as np
from ortools.constraint_solver import pywrapcp, routing_enums_pb2
from ortools.graph.python import linear_sum_assignment

from .places import PLACES
from .roads import DEGREE_M, ROADS

CHILD_LEFT_OUT = 1_000_000_000  # per child, while searching. No finished plan leaves a child out
BUS_USED = 1_000_000
BUS_MISSING = 10_000_000  # for a bus that the school doesn't have
GROUP_SIZE = 4  # neighbours at one stop ride together in groups of up to this many
FIRST_PLANS = ("SAVINGS", "PARALLEL_CHEAPEST_INSERTION", "PATH_CHEAPEST_ARC")

SAME_HOME_M = 20  # pins this close together are one building
FAR_FROM_STREET_M = 150  # further than this, the pin is probably wrong or the street isn't on the map
NO_STREET_M = 1000
WRONG_PLACE_MIN = 120  # a child who lives further than this from the school has a pin in the wrong place
FAR_HOME_EXTRA_MIN = 15  # children who can't keep to the longest ride may ride this much longer than a direct trip

MAX_PEOPLE = 1000  # students and teachers together; one calculation stays under about a minute on a slow server
MAX_BUSES = 200
MAX_BUSES_OF_A_KIND = 100

DEFAULTS = {
    "bell_time": "07:45",
    "arrive_before_min": 10,
    "max_ride_min": 45,
    "wait_min": 2,  # at every stop. Children who share a stop share these minutes
    "per_passenger_sec": 10,  # for every further person who gets on at the same stop
    "avg_speed_kmh": 30,
    "walking_distance_m": 100,  # maximum walk along quiet local streets to a shared stop
    "teacher_mode": "optional",  # the teachers a bus doesn't need: optional (if on the way) | required | none
    "teacher_detour_min": 5,
    "time_limit_sec": 10,
    "buses": [{"name": "باص كبير", "capacity": 26, "count": 4},
              {"name": "باص صغير", "capacity": 14, "count": 3}],
}

# setting: (lowest, highest, name on screen). static/index.html uses the same limits.
LIMITS = {
    "arrive_before_min": (0, 60, "الوصول قبل الجرس"),
    "max_ride_min": (5, 120, "أقصى مدة ركوب للطالب"),
    "wait_min": (0, 10, "انتظار الباص عند كل موقف"),
    "per_passenger_sec": (0, 120, "مدة صعود كل راكب"),
    "avg_speed_kmh": (5, 80, "متوسط سرعة الباص"),
    "walking_distance_m": (0, 500, "أقصى مسافة مشي إلى موقف مشترك"),
    "teacher_detour_min": (0, 30, "أقصى انحراف لاصطحاب معلم"),
    "time_limit_sec": (1, 30, "أقصى وقت لحساب الخطة"),
}


class PlanError(ValueError):
    """A problem the user can fix. The message is shown on screen, with the names of
    the people it is about: `ids` says who they are."""

    def __init__(self, message, ids=()):
        super().__init__(message)
        self.ids = list(ids)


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
    """Returns (settings, school, people, buses, kinds of bus, bell time)."""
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
    if not any(p["type"] == "student" for p in people):
        raise PlanError("أضف طالبًا واحدًا على الأقل.")

    buses, kinds = [], []
    for b in cfg["buses"] if isinstance(cfg["buses"], list) else []:
        b = b if isinstance(b, dict) else {}
        seats = int(number_between(b.get("capacity"), 2, 80, "عدد المقاعد"))  # a teacher and a child
        count = int(number_between(b.get("count"), 0, MAX_BUSES_OF_A_KIND, "عدد الباصات"))
        kinds.append({"type": str(b.get("name") or f"باص {seats} مقعد"), "capacity": seats})
        buses += [kinds[-1]] * count
    if not kinds:
        raise PlanError("أضف نوع باص واحدًا على الأقل.")
    if len(buses) > MAX_BUSES:
        raise PlanError(f"الحد الأقصى {MAX_BUSES} باص.")
    return cfg, school, people, buses, kinds, bell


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
    return [{"place": i, "people": s["people"][k:k + size]}
            for i, s in enumerate(places, start=1) if s["kind"] == "student" for k in range(0, len(s["people"]), size)]


# ---------- dividing the children over the buses ----------

class _Search:
    """Looks for the best routes over one list of parts.

    `seats` holds the children's seats on each bus of the school. When these buses
    are too few, missing buses with `extra_seats` seats each are added behind them.
    `limits[place]` is how long the children of a place may ride, in seconds.

    `runs` holds the best routes so far: lists of part numbers (counted from 1),
    nearest the school first. Number 0 is the school, and the last number is a
    free "end" that lets a run finish anywhere. Every child is always on one of them.
    `missing` says how many of the runs need a bus that the school doesn't have.
    """

    def __init__(self, parts, seats, extra_seats, limits, secs, cfg):
        self.parts, self.own, self.extra_seats, self.cfg = parts, sorted(seats, reverse=True), extra_seats, cfg
        self.children = sum(len(p["people"]) for p in parts)
        self.limits = [0] + [limits[p["place"]] for p in parts]
        self.steps = self._step_times(secs)
        # Bigger schools need longer to find an improvement.
        self.patience = min(0.3 * cfg["time_limit_sec"], 0.1 + 0.02 * len(parts))
        self.runs = self._simple_plan()
        self.missing = max(0, len(self.runs) - len(self.own))
        self.cost = sum(price for _, price in self.fleet(len(self.runs))) + sum(
            self.steps[a][b] for run in self.runs for a, b in zip([0] + run, run))

    def fleet(self, buses):
        """(children's seats, price) of this many buses, the largest first. The school's
        own buses are used before any bus is added to them."""
        own = [(seats, BUS_USED) for seats in self.own[:buses]]
        return sorted(own + [(self.extra_seats, BUS_MISSING)] * (buses - len(own)), key=lambda bus: (-bus[0], bus[1]))

    def buses(self):
        """How many buses the best plan so far chooses from."""
        return len(self.own) + self.missing if self.missing else len(self.runs)

    def _step_times(self, secs):
        """Seconds from one part to the next, going outwards from the school, with the
        time the bus stands still at the second one."""
        wait, extra = int(self.cfg["wait_min"] * 60), int(self.cfg["per_passenger_sec"])
        place = [0] + [p["place"] for p in self.parts]
        size = [0] + [len(p["people"]) for p in self.parts]

        def step(a, b):
            if a == b or b == 0:
                return 0
            if place[a] == place[b]:  # the bus is already standing here
                return extra * size[b]
            # In the morning the bus drives from b to a, so look up that direction.
            return secs[place[b]][place[a]] + wait + extra * (size[b] - 1)

        nodes = range(len(place))
        return [[step(a, b) for b in nodes] + [0] for a in nodes] + [[0] * (len(place) + 1)]

    def _simple_plan(self):
        """A plan with a seat for everyone, made without searching: every bus goes on to
        the nearest home left, until it is full or the ride gets too long."""
        size = np.array([0] + [len(p["people"]) for p in self.parts])
        steps, limits = np.array(self.steps)[:-1, :-1], np.array(self.limits)
        left, runs = np.ones(len(size), bool), []
        left[0] = False
        while left.any():
            seats = self.own[len(runs)] if len(runs) < len(self.own) else self.extra_seats
            run, at, ride = [], 0, 0
            while True:
                fits = left & (ride + steps[at] <= limits) & (size <= seats)
                if not fits.any():
                    break
                near = int(np.where(fits, steps[at], np.inf).argmin())
                run.append(near)
                left[near], seats, ride, at = False, seats - size[near], ride + steps[at][near], near
            runs.append(run)
        return [run for run in runs if run]

    def _load(self, run):
        return sum(len(self.parts[i - 1]["people"]) for i in run)

    def _solve(self, seconds, buses, start=None, first=FIRST_PLANS[0], goal=None):
        """One OR-Tools search with a number of buses, starting from the runs in `start` if
        given. Keeps the result if it beats the best so far, and returns whether it did.
        Ends early when nothing improves for a while, or when the cost is below `goal`."""
        end = len(self.parts) + 1
        fleet = self.fleet(buses)
        manager = pywrapcp.RoutingIndexManager(end + 1, buses, [0] * buses, [end] * buses)
        routing = pywrapcp.RoutingModel(manager)

        drive = routing.RegisterTransitMatrix(self.steps)
        routing.SetArcCostEvaluatorOfAllVehicles(drive)
        routing.AddDimension(drive, 0, max(self.limits), True, "Time")
        ride = routing.GetDimensionOrDie("Time")
        load = routing.RegisterUnaryTransitVector([0] + [len(p["people"]) for p in self.parts] + [0])
        routing.AddDimensionWithVehicleCapacity(load, 0, [seats for seats, _ in fleet], True, "Seats")
        # Large and small buses cost the same here. A discount for small buses makes the
        # search fill small buses first, and it then ends up using more of them.
        for v, (_, price) in enumerate(fleet):
            routing.SetFixedCostOfVehicle(price, v)
        for i, part in enumerate(self.parts, start=1):
            ride.CumulVar(manager.NodeToIndex(i)).SetMax(self.limits[i])
            routing.AddDisjunction([manager.NodeToIndex(i)], CHILD_LEFT_OUT * len(part["people"]))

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
            plan = []
            for run, (seats, _) in zip(sorted(start, key=self._load, reverse=True), fleet):  # both largest first
                run = list(run)
                while self._load(run) > seats:  # the search finds these children another seat
                    run.pop()
                plan.append(run)
            plan = routing.ReadAssignmentFromRoutes(plan, True)
            found = plan and routing.SolveFromAssignmentWithParameters(plan, params)
        if not found or found.ObjectiveValue() >= self.cost:
            return False

        self.cost, self.runs, self.missing = found.ObjectiveValue(), [], 0
        for v, (_, price) in enumerate(fleet):
            run, idx = [], found.Value(routing.NextVar(routing.Start(v)))
            while not routing.IsEnd(idx):
                run.append(manager.IndexToNode(idx))
                idx = found.Value(routing.NextVar(idx))
            if run:
                self.runs.append(run)
                self.missing += price == BUS_MISSING
        return True

    def find_fewest_buses(self, deadline):
        total, buses = self.cfg["time_limit_sec"], self.buses()
        # Several quick starts, because none of them is best for every school. A
        # large school may need the time of all three to get its first plan.
        found = False
        for i, first in enumerate(FIRST_PLANS):
            found |= self._solve(0.08 * total * (1 if found else i + 1), buses, first=first)
        # Then try to manage with one bus fewer, for as long as that works.
        while deadline - time.monotonic() > 0.3 * total:
            fewer = self.buses() - 1
            if sum(seats for seats, _ in self.fleet(fewer)) < self.children:
                break
            emptiest = min(self.runs, key=self._load)
            others = [run for run in self.runs if run is not emptiest]
            seconds = min(0.35 * total, deadline - time.monotonic() - 0.2 * total)
            if not self._solve(seconds, fewer, start=others, goal=self.cost):
                break

    def shorten_routes(self, deadline):
        self._solve(max(0.1, deadline - time.monotonic()), self.buses(), start=self.runs)


def _find_runs(places, buses, kinds, limits, secs, cfg):
    """Returns the best search, after using about the allowed time."""
    deadline = time.monotonic() + cfg["time_limit_sec"]
    seats = [b["capacity"] - 1 for b in buses]  # one seat on every bus is the teacher's
    extra_seats = max(k["capacity"] for k in kinds) - 1
    best = None
    # Neighbours ride together, unless looking at each child alone could save a bus
    # that the school doesn't have.
    for size in (min([GROUP_SIZE, extra_seats, *seats]), 1):
        parts = _split(places, size)
        if best and len(parts) == len(best.parts):
            break
        search = _Search(parts, seats, extra_seats, limits, secs, cfg)
        if search.buses() > MAX_BUSES:  # hundreds of tiny buses: too many to search through
            return search
        search.find_fewest_buses(deadline)
        if best is None or search.cost < best.cost:
            best = search
        if not best.missing or best.children > sum(seats):
            break
    best.shorten_routes(deadline)
    return best


# ---------- teachers, and a real bus for each route ----------

def _to_stops(run, parts):
    """The stops of a run in the morning order: farthest first."""
    stops = []
    for i in reversed(run):
        part = parts[i - 1]
        if stops and stops[-1]["place"] == part["place"]:
            stops[-1]["people"] = stops[-1]["people"] + part["people"]
        else:
            stops.append({"place": part["place"], "kind": "student", "people": part["people"]})
    return stops


def _teacher_stop(place, places):
    return {"place": place, "kind": "teacher", "people": places[place - 1]["people"]}


def _standing(people, cfg):
    """Seconds the bus stands still at a stop with this many people."""
    return int(cfg["wait_min"] * 60) + int(cfg["per_passenger_sec"]) * (people - 1)


def _set_rides(stops, secs, cfg):
    """Gives each stop `ride`: the seconds from arriving there to arriving at the school."""
    ride, after = 0, 0
    for stop in reversed(stops):
        ride += secs[stop["place"]][after] + _standing(len(stop["people"]), cfg)
        stop["ride"], after = ride, stop["place"]


def _choose_buses(loads, free, kinds):
    """Gives each route the smallest of the free buses that fits, the fullest route first, and
    takes it out of `free`. If none is left, the school is missing a bus: the smallest kind that fits."""
    chosen = [None] * len(loads)
    for i in sorted(range(len(loads)), key=lambda i: -loads[i]):
        fits = [b for b in free if b["capacity"] >= loads[i]]
        bus = min(fits or (b for b in kinds if b["capacity"] >= loads[i]), key=lambda b: b["capacity"])
        if fits:
            free.remove(bus)
        chosen[i] = {**bus, "missing": not fits}
    return chosen


def _pick_teachers(routes, teachers, places, secs):
    """Puts a teacher on every route, before the first child, so that the teachers' homes
    are as small a detour as possible. If there are too few teachers, the routes where the
    detour would be longest go without. Returns the teachers who are left."""
    buses, n = len(routes), max(len(routes), len(teachers))
    drive = [[secs[t][route["stops"][0]["place"]] for t in teachers] for route in routes]
    cost = np.zeros((n, n), np.int64)  # the rows or columns that are left over stand for nobody
    cost[:buses, :len(teachers)] = np.array(drive, np.int64).reshape(buses, -1) ** 2  # two small detours beat a large one
    match = linear_sum_assignment.SimpleLinearSumAssignment()
    match.add_arcs_with_cost(*np.indices(cost.shape).reshape(2, -1), cost.ravel())
    match.solve()
    left = dict(enumerate(teachers))
    for r, route in enumerate(routes):
        teacher = left.pop(match.right_mate(r), None)
        if teacher:
            route["stops"].insert(0, _teacher_stop(teacher, places))
    return list(left.values())


def _add_teachers(routes, teachers, places, limits, secs, cfg):
    """Picks up the other teachers, wherever that takes the least extra driving. They never
    take a child's seat or make a child ride too long. Returns the teachers who are left."""
    longest = math.inf if cfg["teacher_mode"] == "required" else cfg["teacher_detour_min"] * 60

    def cheapest(t, route):
        """The least extra driving for this teacher, and before which stop."""
        best, slack, before = (math.inf, 0), math.inf, None
        stops = route["stops"]
        # A bus that has no teacher yet keeps a seat free for one.
        if sum(len(s["people"]) for s in stops) + (stops[0]["kind"] == "student") >= route["bus"]["capacity"]:
            return best
        for k, stop in enumerate([*stops, {"place": 0, "kind": "school"}]):
            after = stop["place"]
            extra = secs[t][after] + (secs[before][t] - secs[before][after] if k else 0)
            if extra < best[0] and extra + _standing(1, cfg) <= slack:
                best = extra, k
            if stop["kind"] == "student":  # these children are on the bus when it goes on
                slack = min(slack, limits[after] - stop["ride"])
            before = after
        return best

    options = {t: [cheapest(t, route) for route in routes] for t in teachers}
    while options:
        extra, k, r, t = min((*option, r, t) for t, found in options.items() for r, option in enumerate(found))
        if extra > longest or extra == math.inf:
            break
        routes[r]["stops"].insert(k, _teacher_stop(t, places))
        _set_rides(routes[r]["stops"], secs, cfg)
        del options[t]
        for other in options:
            options[other][r] = cheapest(other, routes[r])
    return list(options)


def _teacher_routes(teachers, free, kinds, places, secs):
    """Routes without children, for teachers who must be picked up but find no seat."""
    routes, left = [], set(teachers)
    while left:
        seats, stops, at = max(b["capacity"] for b in free or kinds), [], 0
        while left and len(stops) < seats:
            at = min(sorted(left), key=lambda t: secs[t][at])
            left.remove(at)
            stops.insert(0, _teacher_stop(at, places))
        routes.append({"stops": stops, "bus": _choose_buses([len(stops)], free, kinds)[0]})
    return routes


def _count(people, kind):
    return sum(p["type"] == kind for p in people)


def _describe(route, number, places, spots, arrival, cfg):
    """One bus of the plan, as the browser shows it."""
    path_spots = [spots[s["place"]] for s in route["stops"]] + [spots[0]]
    path, metres = ROADS.route(path_spots)
    # Street paths end at the nearest stop-safe street segment. Add the
    # estimated driveway/entrance distance in the route total as well.
    metres += sum(max(0, spot.away_m - 50) * (1 if i in (0, len(path_spots) - 1) else 2)
                  for i, spot in enumerate(path_spots))

    def position(spot):
        return [int(spot.street), float(spot.part), float(spot.away_m)]

    stops, onboard = [], 0
    for k, s in enumerate(route["stops"], start=1):
        place, spot = places[s["place"] - 1], spots[s["place"]]
        onboard += len(s["people"])
        road_lat, road_lng = ROADS.place(spot)
        stops.append({
            "order": k,
            "lat": place["lat"], "lng": place["lng"],
            "road_lat": float(road_lat), "road_lng": float(road_lng),
            "road_position": position(spot),
            "around": PLACES.describe(spot.street, place["lat"], place["lng"]),
            "home_of": place["people"][0]["id"],
            "kind": place["kind"],
            "pickup_time": _hhmm(arrival - timedelta(seconds=s["ride"])),
            "leave_time": _hhmm(arrival - timedelta(seconds=s["ride"] - _standing(len(s["people"]), cfg))),
            "ride_min": round(s["ride"] / 60, 1),
            "onboard_after": onboard,
            "people": [{"id": p["id"], "type": p["type"],
                        "door": p.get("door", False) if p["type"] == "student" else False,
                        "walk_m": place["walk"].get(id(p), 0)} for p in s["people"]],
        })
    people = [p for s in route["stops"] for p in s["people"]]
    school_lat, school_lng = ROADS.place(spots[0])
    child_stops = [s for s in stops if s["kind"] == "student"]
    return {
        "bus_no": number,
        "bus_type": route["bus"]["type"],
        "capacity": route["bus"]["capacity"],
        "missing": route["bus"]["missing"],  # the school doesn't have this bus
        "escort": stops[0]["people"][0]["id"] if stops[0]["kind"] == "teacher" else None,  # with the children from the start
        "students": _count(people, "student"),
        "teachers": _count(people, "teacher"),
        "seats_used": len(people),
        "first_pickup": stops[0]["pickup_time"],
        "first_child": child_stops[0]["pickup_time"] if child_stops else None,
        "arrive_school": _hhmm(arrival),
        "longest_ride_min": child_stops[0]["ride_min"] if child_stops else 0,
        "distance_km": round(metres / 1000, 1),
        "stops": stops,
        "path": path,
        "school_road_position": position(spots[0]),
        "school_road_lat": float(school_lat),
        "school_road_lng": float(school_lng),
    }


def plan_routes(data):
    cfg, school, people, buses, kinds, bell = _validate(data)
    arrival = bell - timedelta(minutes=cfg["arrive_before_min"])

    # Number 0 is the school, 1..n are the places.
    places = _find_stops(people, cfg["walking_distance_m"])
    spots = [ROADS.spot(school["lat"], school["lng"])] + [s["spot"] for s in places]
    if spots[0].away_m > NO_STREET_M:
        raise PlanError("لا يوجد شارع قريب من موقع المدرسة. راجع موقعها على الخريطة. التطبيق يعرف شوارع الأردن فقط.")
    secs = ROADS.seconds(spots, cfg["avg_speed_kmh"])

    # How long the children of each place may ride. Some can't keep to the longest ride
    # allowed, even if the bus brings them straight to school.
    longest = int(cfg["max_ride_min"] * 60)
    direct = [0] + [secs[i][0] + _standing(min(GROUP_SIZE, len(s["people"])), cfg) for i, s in enumerate(places, start=1)]
    limits = [longest if d <= longest else d + FAR_HOME_EXTRA_MIN * 60 for d in direct]
    wrong = [s for s, d in zip(places, direct[1:]) if d > WRONG_PLACE_MIN * 60]
    if any(s["kind"] == "student" for s in wrong):
        raise PlanError("يبدو أن موقع هؤلاء الطلاب خاطئ، فهو أبعد من ساعتين عن المدرسة. "
                        "صحّح المواقع ثم احسب الخطة، حتى لا يبقى أي طالب بدون باص.",
                        [p["id"] for s in wrong if s["kind"] == "student" for p in s["people"]])

    best = _find_runs(places, buses, kinds, limits, secs, cfg)
    routes, free = [{"stops": _to_stops(run, best.parts)} for run in best.runs], list(buses)
    for route, bus in zip(routes, _choose_buses([best._load(run) + 1 for run in best.runs], free, kinds)):
        route["bus"] = bus

    left = _pick_teachers(routes, [i for i, s in enumerate(places, start=1) if s["kind"] == "teacher" and s not in wrong], places, secs)
    for route in routes:
        _set_rides(route["stops"], secs, cfg)
    if cfg["teacher_mode"] != "none":
        left = _add_teachers(routes, left, places, limits, secs, cfg)
    if cfg["teacher_mode"] == "required":
        routes += _teacher_routes(left, free, kinds, places, secs)
        for route in routes:
            _set_rides(route["stops"], secs, cfg)
    routes.sort(key=lambda route: route["bus"]["missing"])

    riding = {id(p) for route in routes for s in route["stops"] for p in s["people"]}
    if any(p["type"] == "student" and id(p) not in riding for p in people):
        raise RuntimeError("a child is missing from the plan")  # can't happen; better no plan than a wrong one
    routes = [_describe(route, k, places, spots, arrival, cfg) for k, route in enumerate(routes, start=1)]
    rides = [(p["id"], s["ride_min"]) for r in routes for s in r["stops"] for p in s["people"] if p["type"] == "student"]
    return {
        "summary": {
            "buses_used": len(routes),
            "buses_available": len(buses),
            "missing_buses": sum(r["missing"] for r in routes),
            "buses_without_teacher": sum(r["escort"] is None for r in routes),
            "students_total": _count(people, "student"),
            "students_assigned": sum(r["students"] for r in routes),
            "teachers_picked": sum(r["teachers"] for r in routes),
            "teachers_total": _count(people, "teacher"),
            "arrive_school": _hhmm(arrival),
            "bell_time": cfg["bell_time"],
            "earliest_pickup": min(r["first_child"] for r in routes if r["first_child"]),
            "max_ride_min": cfg["max_ride_min"],
            "longest_ride_min": max(ride for _, ride in rides),
            "avg_ride_min": round(sum(ride for _, ride in rides) / len(rides), 1),
            "total_km": round(sum(r["distance_km"] for r in routes), 1),
            "stops": sum(len(r["stops"]) for r in routes),
        },
        "routes": routes,
        "long_rides": [{"id": who, "ride_min": ride} for who, ride in rides if ride > cfg["max_ride_min"]],
        "teachers_not_picked": [{"id": p["id"]} for p in people if p["type"] == "teacher" and id(p) not in riding],
        "far_from_street": [{"ids": [p["id"] for p in s["people"]], "metres": round(s["spot"].away_m)}
                            for s in places if s["spot"].away_m > FAR_FROM_STREET_M],
        "notes": [
            "المسافات محسوبة على الشوارع الحقيقية من خرائط OpenStreetMap، حسب اتجاه السير. الأوقات لا تعرف ازدحام اليوم. "
            "إذا كانت الرحلات أبطأ من الخطة، فقلّل «متوسط سرعة الباص» في الإعدادات.",
            "الخط المتصل يتبع الشوارع؛ والخط المتقطع يقدّر الوصلة القصيرة بين أقرب شارع وموقع المنزل أو المدرسة.",
        ],
    }
