---
name: Rules every plan must keep
description: What the school requires of each plan and of the driver sheets, and why.
---

- Every student on the list gets a seat. When buses are missing, the plan adds them and says so. It never leaves a student out.
- Every bus has a teacher on board before the first student.
- A bus waits 2 minutes at each stop by default.
- Driver sheets describe a home in words (building number, description, street, landmark) and never with coordinates.

**Why:** The user set these on 2 January 2027. Families at private schools pay extra for the bus, so a student who was entered expects a seat. In Jordan, private-school students may not ride without a teacher. Some students come late. Drivers can't use a phone to look up coordinates.

**How to apply:** Saving a bus is never a reason to break one of these. Tests in tests/test_solver.py and tests/sheets.test.js check them.
