# مخطِّط باصات المدرسة · School Bus Route Planner (pilot)

A web app for bus coordinators at private schools in Jordan. You put students and
teachers on the map as pins, set the bell time, the buses you have and the
longest ride allowed. The app suggests the **fewest buses** and gives each bus a
**timed stop order**. It replaces the yearly spreadsheet-and-phone-calls job.

Built for the *Build Local, Ship Live* sprint, "Kill a spreadsheet" track.

> **Pilot rule: made-up data only.** Children's home locations are sensitive.
> The "إنشاء بيانات تجريبية" button creates invented students and teachers around
> real neighbourhoods in Irbid and Amman. The server stores nothing: data stays in
> the user's browser (localStorage). Only locations are sent when routes are
> calculated, never names.

## What it does

1. **Pins:** add the school, students and teachers by clicking the map, by CSV
   import, or with demo data. Edit or delete anyone in the list, and choose "نقل"
   to drag pins. Every change can be undone. A backup file holds the whole list,
   the settings and the plan, and can be opened on another computer.
   One school can have up to 1,000 people, for example 900 students and 100 teachers.
   A student can be marked for pickup at the home; that home is never replaced
   by a shared stop. Other students may walk up to the configured limit along
   quiet local streets to a nearby stop.
2. **Settings:** bell time, how many minutes before the bell buses should arrive,
   longest ride, stop time per house, bus types (seats × count), and how to treat
   teachers (pick up only if on the way, pick up all, or none).
3. **Plan:** OR-Tools finds the fewest buses so that every child has a seat,
   nobody rides longer than the limit, and every bus reaches school on time.
   Each bus gets a stop list with pickup times. If anything changes afterwards,
   the plan is marked as old and can't be printed or exported until it is
   calculated again.
4. **Output:** colour-coded routes on the map, per-bus cards, Excel-ready CSV
   export (with Google Maps links per stop), and printable driver sheets. Children
   without a bus come first in the export and get their own printed page.

### CSV files

The first row names the columns, in English or Arabic: `type` (النوع), `name`
(الاسم), `grade` (الصف), `area` (المنطقة), `lat` (خط العرض) and `lng` (خط الطول).
`استلام من المنزل` is an optional column; enter `نعم` when the bus must stop at
the student's home. Only latitude and longitude are required. The app reads
UTF-8, UTF-16 and older Arabic Windows files, separated by commas, semicolons or
tabs. Before adding anything it shows which rows have no usable location, and
which people are already listed.

## How the planning works (plain version)

- Students pinned to one building share a stop. Parents can require a stop at
  that home. Other homes may share a stop only when their street walking route
  is within the configured maximum and does not use a main road. The default
  maximum walk is 100 m. A big building can be shared between buses, in groups
  of up to 4. If that still leaves a child out, the solver looks at each child alone.
- The solver plans each morning run **backwards from the school**. Seen that way,
  the time a bus has driven when it reaches a house equals that child's ride
  time, so "no more than 45 minutes" is a simple cap.
- Using an extra bus costs far more than extra driving, so the solver first
  reduces the number of buses and then shortens routes: it makes a few quick
  plans, tries to manage with one bus fewer for as long as that works, and spends
  the remaining time on shorter routes. Each route then gets the smallest free bus
  that fits. Small schools finish well before the time limit. With more than 300
  people, the page asks for a search of at least 20 seconds, which can save a bus on a
  slow server.
- Leaving a child out costs more than anything else, counted per child. In "pick up
  all teachers" mode, a teacher never takes a child's seat.
- Teachers in "on the way" mode are picked up only if the detour is under N
  minutes. Otherwise they are listed as "not on the route".
- **Roads and travel times:** route shapes and distances follow the local streets
  in OpenStreetMap, including one-way direction. The app calculates routes on
  its own server; it does not send home locations to a routing company. Short
  dashed links from a street to a home pin are estimated driveway connections,
  not mapped street routes. Estimated speeds depend on the kind of street and
  can be adjusted with the average-speed setting. They are not live traffic
  measurements, so actual school-morning travel may take longer. The old "road
  factor" was a straight-line distance multiplier; the planner no longer uses it.

## Run locally

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python main.py            # http://localhost:5000
pip install pytest && python -m pytest tests
node --test tests/importer.test.js
```

## Move to Replit

1. On Replit, choose **Create → Import from GitHub** (after pushing this folder to
   a repo), or create a Python Repl and upload the files.
2. `.replit` is included: **Run** starts `python main.py` on port 5000.
   Dependencies come from `pyproject.toml` / `requirements.txt`.
3. **Deploy** (autoscale) uses `gunicorn main:app` (already in `.replit`). Keep
   `--threads`: without it, pages stop loading while other people calculate.

There are no API keys or database. Map tiles and the static Jordan street
network come from OpenStreetMap. The network is based on the Geofabrik Jordan
extract dated 2026-12-27. OpenStreetMap contributors provide the data under the
Open Database License (ODbL); see
https://www.openstreetmap.org/copyright. Refresh the road data by downloading
the latest Jordan PBF extract from
https://download.geofabrik.de/asia/jordan-latest.osm.pbf and running
`python tools/build_roads.py <file.osm.pbf>`, then run the tests.

## Project layout

```
main.py              Flask server: /, /api/demo, /api/plan
planner/solver.py    OR-Tools model (capacity, ride time, door pickup, walking, teachers)
planner/roads.py     local Jordan street routing and route shapes
planner/roads.npz    compressed OpenStreetMap street network used at runtime
tools/build_roads.py builds the street network from a Jordan PBF extract
planner/demo.py      made-up students/teachers for Irbid & Amman
static/app.js        Arabic RTL interface (Leaflet map, vendored)
static/importer.js   reads CSV and backup files
tests/               solver, server and file import tests
```

## Ideas after the pilot

- Measured Jordanian school-morning traffic speeds.
- Afternoon runs, with different home times by grade (from class timetables).
- One supervisor (مشرفة) per bus, a rule for kindergarten ride time, girls/boys buses.
- Accounts per school, a parent-facing "your pickup time" page, WhatsApp sharing.
- Manual edits: drag a student between buses and recalculate times.
