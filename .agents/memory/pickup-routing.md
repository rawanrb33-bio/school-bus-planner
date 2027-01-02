---
name: Pickup and street-routing rules
description: Product requirements for school-bus pickup preferences, shared stops, and road routing.
---

Students marked for home pickup must never be reassigned to a shared stop. Other students may walk to a shared stop only along eligible local streets and within a visible, bounded distance.

**Why:** The user described parent refusal as a real constraint, not a preference the optimizer may trade away. The user also requires routes to follow real streets in Jordanian cities.

**How to apply:** Preserve the home-pickup flag through editing, imports, backups, planning, and driver output. Explain any approximate off-street link and never present static street-speed estimates as live traffic.
