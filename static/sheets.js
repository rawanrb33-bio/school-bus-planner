/* Puts a plan into words for people: where each stop is, the sheets for the drivers, and the
 * table for Excel. Pure functions with no page access, so tests/sheets.test.js can run them in Node.
 *
 * A driver can't look up coordinates while driving, so they are never on a sheet. Instead it says
 * the building number and the description that the family or the teacher wrote, and then the
 * street, landmark and neighbourhood that the server found for that position.
 *
 * `who` is a function that gives the details (name, grade, house, place, area) of a person in the plan.
 */
(function (root) {
  "use strict";

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* Arabic has a word for one, for two, for 3 to 10, for 11 to 99, and for whole hundreds. */
  const WORDS = {
    student: ["طالب واحد", "طالبان", "طلاب", "طالبًا", "طالب"], teacher: ["معلم واحد", "معلمان", "معلمين", "معلمًا", "معلم"],
    person: ["شخص واحد", "شخصان", "أشخاص", "شخصًا", "شخص"], bus: ["باص واحد", "باصان", "باصات", "باصًا", "باص"],
    minute: ["دقيقة واحدة", "دقيقتين", "دقائق", "دقيقة", "دقيقة"], home: ["منزل واحد", "منزلان", "منازل", "منزلًا", "منزل"],
  };
  function count(n, what) {
    const [one, two, few, many, hundred] = WORDS[what], rest = n % 100;
    return n === 1 ? one : n === 2 ? two : `${n} ${rest > 10 ? many : rest > 2 ? few : hundred}`;
  }

  /* What people wrote so that a driver finds the door, for example "building 12, blue gate". */
  const homeWords = (d) => [d.house && `بناية رقم ${d.house}`, d.place].filter(Boolean).join("، ");

  /* A detail of the home where the bus stops. Children who walk there have another home. */
  const atStop = (stop, who, detail) =>
    [{ id: stop.home_of }, ...stop.people.filter((p) => !p.walk_m)].map((p) => who(p)[detail]).find(Boolean);

  /* Where a stop is: { typed, around }. `typed` is what people wrote, `around` what the map knows. */
  function placeWords(stop, who) {
    const map = stop.around || {};
    return {
      typed: homeWords({ house: atStop(stop, who, "house"), place: atStop(stop, who, "place") }),
      around: [map.street, map.landmark && (map.landmark_m > 20 ? `على بعد ${map.landmark_m} م من ${map.landmark}` : `بجانب ${map.landmark}`), atStop(stop, who, "area") || map.area]
        .filter(Boolean).join(" · "),
    };
  }

  /* What to know about one person at a stop: { door, home }. `home` is there when that person
   * walks to the stop, or lives there behind another door than the stop's own words say. */
  function riderWords(p, stop, who) {
    const d = who(p), differs = ["house", "place"].some((k) => d[k] && d[k] !== atStop(stop, who, k)), home = differs ? homeWords(d) : "";
    return { door: p.door ? "استلام من باب المنزل" : "", home: p.walk_m ? `يمشي ${Math.round(p.walk_m)} م ${home ? `من: ${home}` : "إلى هنا"}` : home };
  }

  function sheet(route, { who, school, wait }) {
    const teacher = route.escort !== null && who({ id: route.escort });
    const rows = route.stops.map((s) => {
      const { typed, around } = placeWords(s, who);
      return `<tr${s.kind === "teacher" ? ' class="teacher"' : ""}><td>${s.order}</td><td class="time">${s.pickup_time}</td><td class="time">${s.leave_time}</td>
        <td><b>${esc(typed) || '<span class="blank"></span>'}</b><div>${esc(around)}</div></td>
        <td>${s.people.map((p) => {
          const { door, home } = riderWords(p, s, who);
          return `<div class="rider"><i></i><span>${esc(who(p).name)}${p.type === "teacher" ? " (معلم/ة)" : who(p).grade ? ` · صف ${esc(who(p).grade)}` : ""}${
            door ? ` <b>${door}</b>` : ""}${home ? ` <small>(${esc(home)})</small>` : ""}</span></div>`;
        }).join("")}</td></tr>`;
    });
    return `<section class="sheet">
      <h1>باص ${route.bus_no} <small>${esc(route.bus_type)}${route.missing ? " · باص إضافي تحتاجه المدرسة" : ""}</small></h1>
      <p>${esc(school)}</p>
      <p class="facts"><span>أول موقف: <b>${route.first_pickup}</b></span><span>الوصول إلى المدرسة: <b>${route.arrive_school}</b></span><span>عدد الطلاب: <b>${route.students}</b></span></p>
      <p class="facts"><span>المعلم/ة في الباص: ${teacher ? `<b>${esc(teacher.name)}</b>` : '<span class="blank"></span> <b>لا يتحرك الباص بدون معلم/ة</b>'}</span></p>
      <table><thead><tr><th>#</th><th>يصل</th><th>ينتظر حتى</th><th>مكان المنزل</th><th>من يصعد</th></tr></thead><tbody>${rows.join("")}
      <tr class="school"><td>🏫</td><td class="time">${route.arrive_school}</td><td></td><td colspan="2"><b>الوصول إلى المدرسة</b> · عدّ الطلاب قبل أن يغلق الباص: ${count(route.students, "student")}</td></tr></tbody></table>
      <p class="note">${wait ? `ينتظر الباص ${count(wait, "minute")} عند كل موقف، ولا يغادر قبل الوقت المكتوب.` : "لا يغادر الباص قبل الوقت المكتوب."} ضع ✓ بجانب كل طالب عند صعوده.</p>
    </section>`;
  }

  /* A whole page to print: one sheet of paper or more for each of the routes. */
  function driverSheets(routes, options) {
    return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>أوراق السائقين</title><style>
      @page { size: A4; margin: 12mm; }
      body { font: 14px/1.45 "IBM Plex Sans Arabic", "Segoe UI", Tahoma, sans-serif; margin: 0 auto; max-width: 190mm; color: #111; }
      .sheet { page-break-after: always; padding: 4mm 0; } .sheet:last-of-type { page-break-after: auto; }
      h1 { font-size: 24px; margin: 0; } h1 small { font-size: 15px; font-weight: 400; } p { margin: 2px 0; }
      .facts { display: flex; gap: 6mm; flex-wrap: wrap; font-size: 15px; }
      table { width: 100%; border-collapse: collapse; margin: 3mm 0 2mm; } thead { display: table-header-group; } tr { page-break-inside: avoid; }
      th, td { border: 1px solid #888; padding: 5px 6px; text-align: right; vertical-align: top; } th { background: #eee; white-space: nowrap; } th:last-child { width: 33%; }
      .time { font-weight: 700; white-space: nowrap; font-variant-numeric: tabular-nums; } .teacher td { background: #fff7e6; } .school td { background: #eef7f5; }
      .rider { display: flex; gap: 5px; align-items: baseline; } .rider i { flex: none; width: 12px; height: 12px; border: 1.5px solid #333; align-self: center; }
      .blank { display: inline-block; min-width: 38mm; border-bottom: 1px dotted #555; height: 1em; } .note { font-size: 13px; }
    </style></head><body>${routes.map((r) => sheet(r, options)).join("")}</body></html>`;
  }

  // ---------- for Excel ----------

  const mapLink = (p) => `https://maps.google.com/?q=${p.lat},${p.lng}`;

  /* The plan as rows. importer.js can read them again. */
  function planRows(plan, who) {
    const rows = [["الباص", "نوع الباص", "رقم التوقف", "وقت الوصول", "ينتظر حتى", "الاسم", "طالب/معلم", "الصف", "رقم البناية", "وصف المكان", "المنطقة",
      "الشارع", "المعلم القريب", "استلام من المنزل", "مشي إلى الموقف (م)", "مدة الركوب (د)", "رابط الخريطة (للمنسّق)"]]; // the last column, out of the way: it is for checking a home and for importing the file again
    const home = (p, around = {}) => [p.house || "", p.place || "", p.area || around.area || "", around.street || "", around.landmark || ""];
    for (const r of plan.routes) {
      const type = r.bus_type + (r.missing ? " (إضافي)" : "");
      for (const s of r.stops) for (const p of s.people) {
        const d = who(p);
        rows.push([r.bus_no, type, s.order, s.pickup_time, s.leave_time, d.name, p.type === "teacher" ? "معلم" : "طالب", d.grade || "", ...home(d, p.walk_m ? {} : s.around),
          p.type === "teacher" ? "" : p.door ? "نعم" : "لا", p.walk_m ? Math.round(p.walk_m) : "", Math.round(s.ride_min), mapLink(d)]);
      }
      rows.push([r.bus_no, type, "", r.arrive_school, "", root.BusImport?.ARRIVAL_ROW || "الوصول إلى المدرسة", "", "", "", "", "", "", "", "", "", "", ""]);
    }
    for (const t of plan.teachers_not_picked.map(who))
      rows.push(["بدون باص", "", "", "", "", t.name, "معلم", "", ...home(t), "", "", "", mapLink(t)]);
    return rows;
  }

  root.BusSheets = { count, driverSheets, homeWords, placeWords, planRows, riderWords };
  if (typeof module !== "undefined") module.exports = root.BusSheets;
})(typeof window === "undefined" ? globalThis : window);
