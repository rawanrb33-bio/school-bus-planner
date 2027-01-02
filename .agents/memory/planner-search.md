---
name: Judging planner changes
description: How to tell whether a change to the route search helps, and what the default fleet hides
---

Judge a change to the search by the total number of buses over about 16 made-up schools: both cities, 40 to 250 children, and several fleets, including one with plenty of both bus sizes.

**Why:** results for one school vary by a bus from run to run. The default fleet also hides problems: on 27 December 2026 the first version needed 76 buses for 8 schools that need 58, but looked fine with the default fleet.

**How to apply:** also check that every page still loads while several people calculate, using the publish command. The solver blocks other visitors unless it calls Python regularly, so removing its Python callbacks for speed freezes the site even with threads.
