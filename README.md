# مخطِّط باصات المدرسة · School Bus Route Planner (pilot)

A web app for bus coordinators at private schools in Jordan. You put students and
teachers on the map as pins, set the bell time, the buses you have and the
longest ride allowed. The app suggests the **fewest buses**, puts a teacher on each of
them, and gives each bus a **timed stop order**. It replaces the yearly
spreadsheet-and-phone-calls job.

Built for the *Build Local, Ship Live* sprint, "Kill a spreadsheet" track.

> **Pilot rule: made-up data only.** Children's home locations are sensitive.
> The "إنشاء بيانات تجريبية" button creates invented students and teachers around
> real neighbourhoods in Irbid and Amman. The server stores nothing: data stays in
> the user's browser (localStorage). Only locations are sent when routes are
> calculated, never names, house numbers or descriptions.

## What it does

1. **List:** add the school, and then students and teachers in whichever way is least
   work. All ways can be mixed, and someone who is already on the list is completed,
   not added twice.
   - **The school's own Excel list**, as it is. Positions may be missing.
   - **Paste:** rows from Excel, plain names, or the families' WhatsApp messages. An
     exported WhatsApp chat can be opened too.
   - **A link for the families** (`/parents`): they mark their home on the map, say how
     to find the door, and get a WhatsApp message for the school. The page saves nothing.
   - **"من مكاني الآن":** standing at the door, for example during a bus round, the
     phone's own position marks the home.
   - **A click on the map**, with a search for streets, neighbourhoods and landmarks.
     Brothers and sisters are added with one more name.

   People without a position stay on the list. The app then asks for their homes one by
   one, and doesn't plan before everybody has one. Every change can be undone. A backup
   file holds the whole list, the settings and the plan. A colleague's backup can be
   added to your own list. One school can have up to 1,000 people, for example 900
   students and 100 teachers.
2. **Settings:** bell time, how many minutes before the bell buses should arrive,
   longest ride, how long the bus waits at each stop, bus types (seats × count), and what
   to do with teachers that no bus needs (pick up if on the way, pick up all, or none).
3. **Plan:** OR-Tools looks for the fewest buses so that every bus reaches school on
   time and nobody rides longer than the limit. Three rules are never broken:
   - **Every student on the list has a seat.** If the school has too few buses, the plan
     adds the missing ones and says how many. Students who live too far away for the
     limit also get a seat, and their names are shown.
   - **Every bus has a teacher on board before the first student gets in.** If there are
     too few teachers, the plan names the buses that may not leave yet.
   - **A bus waits at every stop** for the time in the settings, 2 minutes by default.

   If anything changes afterwards, the plan is marked as old and can't be printed or
   exported until it is calculated again. Names and descriptions can change freely.
4. **Output:** colour-coded routes on the map, and a card for each bus. A click on a bus
   shows only that bus. The printed driver sheets describe each home in words: building
   number, the family's description, street, nearest landmark and neighbourhood, but no
   coordinates, because a driver can't look those up. They also say when the bus comes,
   how long it waits, who gets in, and who the teacher is. An Excel-ready CSV file has
   all of it, and can be imported again.

### Lists from Excel

Excel (`.xlsx`) and CSV files both work, and so does a heading above the table. The column
names can be Arabic or English: `الاسم` (name), or first, father's and family name apart;
`النوع` (type: student, teacher or school), `الصف` (grade), `المنطقة` (area), `رقم البناية`
(house), `وصف المكان` (place), and the position as a Google Maps link, as `lat` and `lng`,
or not at all. Enter `نعم` under `استلام من المنزل` when the bus must stop at the student's
home. Only the name is required. Before adding anything, the app shows what it understood
and what it couldn't read. CSV files can be UTF-8, UTF-16 or older Arabic Windows files,
separated by commas, semicolons or tabs.

## How the planning works (plain version)

- Students pinned to one building share a stop. Parents can require a stop at
  that home. Other homes may share a stop only when their street walking route
  is within the configured maximum and does not use a main road. The default
  maximum walk is 100 m. A big building can be shared between buses, in groups
  of up to 4.
- The bus waits 2 minutes at each stop. Students who share a stop share these minutes,
  with 10 seconds more for each further student. This costs buses: a made-up school with
  600 students in Amman needs 44 or 45 of them, against 31 or 32 with 1 minute at each
  stop. A longest ride of 60 minutes instead of 45 brings it back to 31.
- The solver plans each morning run **backwards from the school**. Seen that way,
  the time a bus has driven when it reaches a house equals that child's ride
  time, so "no more than 45 minutes" is a simple cap.
- Using an extra bus costs far more than extra driving, so the solver first
  reduces the number of buses and then shortens routes: it makes a few quick
  plans, tries to manage with one bus fewer for as long as that works, and spends
  the remaining time on shorter routes. Each route then gets the smallest free bus
  that fits. Small schools finish before the time limit. With more than 300
  people, the page asks for a search of at least 20 seconds, which can save a bus on a
  slow server.
- Every child is on a route from the first step of the search to the last. A bus that the
  school doesn't have costs far more than using one it has, so the plan asks for as few
  as possible.
- One seat on each bus is kept for its teacher. When the routes are ready, teachers are
  matched to buses so that the detours are short in total. The teacher is picked up first.
- The other teachers in "on the way" mode are picked up only if the detour is under N
  minutes. Otherwise they are listed as "not in the plan". A teacher never takes a
  child's seat.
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
node --test tests/*.test.js
```

## Move to Replit

1. On Replit, choose **Create → Import from GitHub** (after pushing this folder to
   a repo), or create a Python Repl and upload the files.
2. `.replit` is included: **Run** starts `python main.py` on port 5000.
   Dependencies come from `pyproject.toml` / `requirements.txt`.
3. **Deploy** (autoscale) uses `gunicorn main:app` (already in `.replit`). Keep
   `--threads`: without it, pages stop loading while other people calculate.

There are no API keys or database. The only outside addresses the server ever opens are
short Google Maps links (`maps.app.goo.gl`), because only Google knows which position they
stand for.

### Map data

Map tiles, streets and place names all come from OpenStreetMap, © OpenStreetMap
contributors, under the Open Database License (ODbL); see
https://www.openstreetmap.org/copyright.

- `planner/roads.npz`, the street network, is based on the Geofabrik Jordan extract dated
  2026-12-27. To refresh it, download the latest Jordan PBF extract from
  https://download.geofabrik.de/asia/jordan-latest.osm.pbf and run
  `python tools/build_roads.py <file.osm.pbf>`.
- `planner/places.npz`, the names of streets, neighbourhoods and landmarks, comes from two
  open copies of OpenStreetMap: [Overture Maps](https://docs.overturemaps.org/attribution/)
  (release 2026-12-16.0) and [Daylight](https://daylightmap.org) (v1.58, November 2024).
  Rebuild it after every new `roads.npz` with `python tools/build_places.py <folder>`.

Then run the tests. Many streets have no name on the map, above all in Irbid, so what the
family or the teacher writes about a home is what really helps a driver.

## Project layout

```
main.py               Flask server: the two pages, /api/demo, /api/plan, /api/places, /api/link
planner/solver.py     OR-Tools model (seats, ride time, waiting, door pickup, walking, teachers)
planner/roads.py      local Jordan street routing and route shapes
planner/roads.npz     compressed OpenStreetMap street network used at runtime
planner/places.py     describes a position in words, and finds places by name
planner/places.npz    names of streets, neighbourhoods and landmarks
planner/demo.py       made-up students/teachers for Irbid & Amman
tools/build_roads.py  builds the street network from a Jordan PBF extract
tools/build_places.py builds the names
static/app.js         Arabic RTL interface (Leaflet map, vendored)
static/importer.js    reads Excel, CSV and backup files, WhatsApp messages and map links
static/sheets.js      driver sheets and the Excel file of a plan
static/parents.js     the page for the families
static/common.js      what both pages share: map, search, help texts
tests/                tests for the solver, server, names, file import and driver sheets
```

## Ideas after the pilot

- Measured Jordanian school-morning traffic speeds.
- Afternoon runs, with different home times by grade (from class timetables).
- A rule for kindergarten ride time, girls/boys buses.
- Accounts per school, a parent-facing "your pickup time" page.
- Manual edits: drag a student between buses and recalculate times.
