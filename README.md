# مخطِّط باصات المدرسة · School Bus Route Planner (pilot)

A web app for bus coordinators at private schools in Jordan. You put students and
teachers on the map as pins, set the bell time, the buses you have and the
longest ride allowed. The app suggests the **fewest buses** and gives each bus a
**timed stop order**. It replaces the yearly spreadsheet-and-phone-calls job.

Built for the *Build Local, Ship Live* sprint, "Kill a spreadsheet" track.

> **Pilot rule: made-up data only.** Children's home locations are sensitive.
> The "إنشاء بيانات تجريبية" button creates invented students and teachers around
> real neighbourhoods in Irbid and Amman. The server stores nothing: data stays in
> the user's browser (localStorage) and is sent only when routes are calculated.

## What it does

1. **Pins:** add the school, students and teachers by clicking the map, by CSV
   import (`type,name,grade,lat,lng`), or with demo data. Drag pins to move them.
2. **Settings:** bell time, how many minutes before the bell buses should arrive,
   longest ride, stop time per house, bus types (seats × count), and how to treat
   teachers (pick up only if on the way, pick up all, or none).
3. **Plan:** OR-Tools finds the fewest buses so that every child has a seat,
   nobody rides longer than the limit, and every bus reaches school on time.
   Each bus gets a stop list with pickup times.
4. **Output:** colour-coded routes on the map, per-bus cards, Excel-ready CSV
   export (with Google Maps links per stop), and printable driver sheets.

## How the planning works (plain version)

- Students living within 100 m of each other (siblings, same building) share one stop.
- The solver plans each morning run **backwards from the school**. Seen that way,
  the time a bus has driven when it reaches a house equals that child's ride
  time, so "no more than 45 minutes" is a simple cap.
- Using an extra bus costs far more than extra driving, so the solver first
  reduces the number of buses and then shortens routes. If two bus sizes would
  both work, it picks the smaller one.
- Teachers in "on the way" mode are picked up only if the detour is under N
  minutes. Otherwise they are listed as "not on the route".
- **Travel times are estimates:** straight-line distance × 1.35 (roads aren't
  straight) ÷ 30 km/h. To use real road times, swap `planner/geo.py:travel_matrix`
  for a routing service (OSRM, Google Distance Matrix). Nothing else changes.

## Run locally

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python main.py            # http://localhost:5000
python -m pytest tests    # (pip install pytest)
```

## Move to Replit

1. On Replit, choose **Create → Import from GitHub** (after pushing this folder to
   a repo), or create a Python Repl and upload the files.
2. `.replit` is included: **Run** starts `python main.py` on port 5000.
   Dependencies come from `pyproject.toml` / `requirements.txt`.
3. **Deploy** (autoscale) uses `gunicorn main:app` (already in `.replit`).

There are no API keys or database. Map tiles come from OpenStreetMap, which is
fine for a pilot. For heavier use, switch to a paid tile provider.

## Project layout

```
main.py              Flask server: /, /api/demo, /api/plan
planner/solver.py    OR-Tools model (capacity, max ride, fewest buses, teachers)
planner/geo.py       distances & travel-time estimates (swap for real roads later)
planner/demo.py      made-up students/teachers for Irbid & Amman
static/              Arabic RTL interface (Leaflet map, vendored)
tests/               solver tests
```

## Ideas after the pilot

- Real road travel times (OSRM / Google), and Jordanian traffic at 6:30–7:30.
- Afternoon runs, with different home times by grade (from class timetables).
- One supervisor (مشرفة) per bus, a rule for kindergarten ride time, girls/boys buses.
- Accounts per school, a parent-facing "your pickup time" page, WhatsApp sharing.
- Manual edits: drag a student between buses and recalculate times.
