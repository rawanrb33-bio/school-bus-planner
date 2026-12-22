/* School bus route planner – browser side.
 * All data lives in the browser (localStorage). The server only computes routes.
 */
(() => {
  "use strict";

  const STORE_KEY = "busplanner.v1";
  const COLORS = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#42d4f4",
    "#f032e6", "#9a6324", "#469990", "#800000", "#808000", "#000075", "#bfef45", "#a9a9a9"];
  const SETTING_IDS = ["bell_time", "arrive_before_min", "max_ride_min", "stop_dwell_sec", "teacher_mode",
    "teacher_detour_min", "avg_speed_kmh", "road_factor", "merge_radius_m", "time_limit_sec"];
  const AR_DIGITS = (n) => String(n);

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------- state ----------
  let state = {
    school: null,
    people: [],
    buses: [{ name: "باص كبير", capacity: 26, count: 4 }, { name: "باص صغير", capacity: 14, count: 3 }],
    settings: {},
    result: null,
  };
  let addMode = "none";
  let nextId = 1;

  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (_) { /* quota */ }
  }
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (s) state = { ...state, ...s };
    } catch (_) { /* ignore */ }
    nextId = 1 + Math.max(0, ...state.people.map((p) => parseInt(String(p.id).replace(/\D/g, ""), 10) || 0));
  }

  // ---------- map ----------
  const map = L.map("map", { zoomControl: true }).setView([32.25, 35.88], 9);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  const pinLayer = L.layerGroup().addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const markers = new Map();

  const schoolIcon = L.divIcon({ className: "school-icon", html: "🏫", iconSize: [28, 28], iconAnchor: [14, 14] });

  function personMarker(p) {
    const color = p.type === "teacher" ? "#d97706" : "#2563eb";
    const m = L.circleMarker([p.lat, p.lng], {
      radius: 6, color: "#fff", weight: 1.5, fillColor: color, fillOpacity: 0.9,
    });
    m.bindTooltip(`${esc(p.name)}${p.grade ? " · صف " + esc(p.grade) : ""}`, { direction: "top" });
    return m;
  }

  function drawPins() {
    pinLayer.clearLayers();
    markers.clear();
    if (state.school) {
      const sm = L.marker([state.school.lat, state.school.lng], { icon: schoolIcon, draggable: true, zIndexOffset: 1000 })
        .bindTooltip(esc(state.school.name || "المدرسة"));
      sm.on("dragend", (e) => { const ll = e.target.getLatLng(); state.school.lat = +ll.lat.toFixed(6); state.school.lng = +ll.lng.toFixed(6); invalidate(); });
      pinLayer.addLayer(sm);
    }
    for (const p of state.people) {
      // circle markers are not draggable in Leaflet; use a tiny draggable marker underneath
      const m = personMarker(p);
      const handle = L.marker([p.lat, p.lng], { draggable: true, opacity: 0, keyboard: false,
        icon: L.divIcon({ className: "", iconSize: [14, 14] }) });
      handle.on("drag", (e) => m.setLatLng(e.target.getLatLng()));
      handle.on("dragend", (e) => {
        const ll = e.target.getLatLng(); p.lat = +ll.lat.toFixed(6); p.lng = +ll.lng.toFixed(6); invalidate();
      });
      handle.bindTooltip(`${esc(p.name)}${p.grade ? " · صف " + esc(p.grade) : ""}`, { direction: "top" });
      pinLayer.addLayer(m); pinLayer.addLayer(handle);
      markers.set(p.id, m);
    }
  }

  function fitAll() {
    const pts = state.people.map((p) => [p.lat, p.lng]);
    if (state.school) pts.push([state.school.lat, state.school.lng]);
    if (pts.length) map.fitBounds(pts, { padding: [30, 30], maxZoom: 15 });
  }

  map.on("click", (e) => {
    if (addMode === "none") return;
    const lat = +e.latlng.lat.toFixed(6), lng = +e.latlng.lng.toFixed(6);
    if (addMode === "school") {
      const name = prompt("اسم المدرسة:", state.school?.name || "مدرستي");
      if (name === null) return;
      state.school = { name, lat, lng };
    } else {
      const isT = addMode === "teacher";
      const name = prompt(isT ? "اسم المعلم/ة:" : "اسم الطالب:", "");
      if (name === null) return;
      const p = { id: (isT ? "t" : "s") + nextId++, type: addMode, name: name || (isT ? "معلم" : "طالب"), lat, lng };
      if (!isT) {
        const g = prompt("الصف (اختياري):", "");
        if (g) p.grade = g;
      }
      state.people.push(p);
    }
    invalidate();
  });

  // ---------- people list ----------
  function renderPeople() {
    const q = ($("#people-filter").value || "").trim();
    const list = $("#people-list");
    const nS = state.people.filter((p) => p.type === "student").length;
    const nT = state.people.length - nS;
    $("#people-count").textContent = `(${AR_DIGITS(nS)} طالب · ${AR_DIGITS(nT)} معلم)`;
    const rows = state.people
      .filter((p) => !q || (p.name || "").includes(q) || (p.area || "").includes(q))
      .slice(0, 500)
      .map((p) => `<li data-id="${esc(p.id)}"><i class="dot ${p.type}"></i>
        <span class="name">${esc(p.name)}${p.grade ? ` <small class="muted">صف ${esc(p.grade)}</small>` : ""}</span>
        <small class="muted">${esc(p.area || "")}</small>
        <button class="del" title="حذف" data-del="${esc(p.id)}">✕</button></li>`);
    list.innerHTML = (state.school ? `<li data-school="1"><i class="dot school"></i><span class="name"><b>${esc(state.school.name)}</b></span></li>` : "") + rows.join("");
  }
  $("#people-list").addEventListener("click", (e) => {
    const del = e.target.closest("[data-del]");
    if (del) {
      state.people = state.people.filter((p) => p.id !== del.dataset.del);
      invalidate(); return;
    }
    const li = e.target.closest("li");
    if (!li) return;
    if (li.dataset.school) { map.setView([state.school.lat, state.school.lng], 15); return; }
    const p = state.people.find((x) => x.id === li.dataset.id);
    if (p) { map.setView([p.lat, p.lng], 16); markers.get(p.id)?.openTooltip(); }
  });
  $("#people-filter").addEventListener("input", renderPeople);

  // ---------- settings ----------
  function renderSettings() {
    for (const id of SETTING_IDS) if (state.settings[id] !== undefined) $("#" + id).value = state.settings[id];
    $("#detour-wrap").hidden = $("#teacher_mode").value !== "optional";
    renderBuses();
  }
  function readSettings() {
    for (const id of SETTING_IDS) {
      const el = $("#" + id);
      state.settings[id] = el.type === "number" ? Number(el.value) : el.value;
    }
  }
  for (const id of SETTING_IDS) $("#" + id).addEventListener("change", () => {
    readSettings(); $("#detour-wrap").hidden = $("#teacher_mode").value !== "optional"; save();
  });

  function renderBuses() {
    $("#bus-rows").innerHTML = state.buses.map((b, i) => `<tr>
      <td><input data-i="${i}" data-k="name" value="${esc(b.name)}"></td>
      <td><input data-i="${i}" data-k="capacity" type="number" min="1" max="80" value="${b.capacity}"></td>
      <td><input data-i="${i}" data-k="count" type="number" min="0" max="50" value="${b.count}"></td>
      <td><button class="btn small danger" data-rm="${i}">✕</button></td></tr>`).join("");
    const seats = state.buses.reduce((a, b) => a + b.capacity * b.count, 0);
    const n = state.buses.reduce((a, b) => a + b.count, 0);
    $("#seat-total").textContent = `المجموع: ${n} باص · ${seats} مقعد. سيقترح التطبيق أقل عدد ممكن منها.`;
  }
  $("#bus-rows").addEventListener("change", (e) => {
    const el = e.target; if (!el.dataset.k) return;
    const b = state.buses[+el.dataset.i];
    b[el.dataset.k] = el.dataset.k === "name" ? el.value : Math.max(0, parseInt(el.value, 10) || 0);
    renderBuses(); save();
  });
  $("#bus-rows").addEventListener("click", (e) => {
    const rm = e.target.closest("[data-rm]"); if (!rm) return;
    state.buses.splice(+rm.dataset.rm, 1); renderBuses(); save();
  });
  $("#btn-add-bus").addEventListener("click", () => {
    state.buses.push({ name: "باص", capacity: 20, count: 1 }); renderBuses(); save();
  });

  // ---------- tabs & modes ----------
  function showTab(name) {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
    document.querySelectorAll(".tabpane").forEach((p) => p.classList.toggle("active", p.id === "tab-" + name));
  }
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));
  $("#add-mode").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    addMode = b.dataset.mode;
    document.querySelectorAll("#add-mode button").forEach((x) => x.classList.toggle("active", x === b));
    document.querySelector(".mapwrap").classList.toggle("adding", addMode !== "none");
  });

  // ---------- demo / csv ----------
  $("#btn-demo").addEventListener("click", async () => {
    if (state.people.length && !confirm("سيتم استبدال البيانات الحالية. متابعة؟")) return;
    const q = new URLSearchParams({ city: $("#demo-city").value, students: $("#demo-students").value, teachers: $("#demo-teachers").value });
    const r = await fetch("/api/demo?" + q);
    const d = await r.json();
    state.school = d.school; state.people = d.people; state.result = null;
    nextId = state.people.length + 1;
    invalidate(); fitAll();
  });
  $("#btn-clear").addEventListener("click", () => {
    if (!confirm("مسح المدرسة وجميع الطلاب والمعلمين؟")) return;
    state.school = null; state.people = []; invalidate();
  });

  function download(filename, text, mime = "text/csv;charset=utf-8") {
    const blob = new Blob(["\uFEFF" + text], { type: mime }); // BOM so Excel shows Arabic correctly
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  const csvCell = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const toCsv = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n");

  $("#btn-csv-template").addEventListener("click", () => {
    download("نموذج_الطلاب.csv", toCsv([
      ["type", "name", "grade", "lat", "lng"],
      ["school", "مدرستي", "", "32.539", "35.856"],
      ["student", "طالب تجريبي", "3", "32.552", "35.872"],
      ["teacher", "معلمة تجريبية", "", "32.548", "35.845"],
    ]));
  });

  function parseCsv(text) {
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"') q = true;
      else if (c === ",") { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => c.trim()));
  }
  $("#csv-in").addEventListener("change", async (e) => {
    const f = e.target.files[0]; if (!f) return;
    const rows = parseCsv((await f.text()).replace(/^\uFEFF/, ""));
    const head = rows.shift().map((h) => h.trim().toLowerCase());
    const col = (k) => head.indexOf(k);
    if (col("lat") < 0 || col("lng") < 0) { alert("الملف يجب أن يحتوي على أعمدة lat و lng. حمّل النموذج للاطلاع."); return; }
    let added = 0, bad = 0;
    for (const r of rows) {
      const lat = parseFloat(r[col("lat")]), lng = parseFloat(r[col("lng")]);
      if (!isFinite(lat) || !isFinite(lng)) { bad++; continue; }
      const type = (r[col("type")] || "student").trim().toLowerCase();
      const name = (r[col("name")] || "").trim();
      if (type === "school") { state.school = { name: name || "المدرسة", lat, lng }; continue; }
      const t = type === "teacher" ? "teacher" : "student";
      const p = { id: (t === "teacher" ? "t" : "s") + nextId++, type: t, name: name || (t === "teacher" ? "معلم" : "طالب"), lat, lng };
      if (col("grade") >= 0 && r[col("grade")]) p.grade = r[col("grade")].trim();
      state.people.push(p); added++;
    }
    e.target.value = "";
    invalidate(); fitAll();
    alert(`تمت إضافة ${added}${bad ? ` · تم تجاهل ${bad} سطر بدون إحداثيات صحيحة` : ""}`);
  });

  // ---------- solve ----------
  function invalidate() {
    if (state.result) { state.result = null; routeLayer.clearLayers(); renderResults(); }
    drawPins(); renderPeople(); save();
  }

  $("#btn-solve").addEventListener("click", async () => {
    readSettings();
    const btn = $("#btn-solve"), status = $("#solve-status");
    btn.disabled = true;
    status.textContent = `جارِ البحث عن أفضل توزيع (حتى ${state.settings.time_limit_sec} ثوانٍ)…`;
    try {
      const r = await fetch("/api/plan", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...state.settings, school: state.school, people: state.people, buses: state.buses }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "حدث خطأ");
      state.result = d; save();
      status.textContent = "";
      renderResults(); drawRoutes(); showTab("results");
    } catch (err) {
      status.textContent = "⚠️ " + err.message;
    } finally { btn.disabled = false; }
  });

  // ---------- results ----------
  const color = (i) => COLORS[i % COLORS.length];

  function renderResults() {
    const d = state.result;
    $("#results").hidden = !d; $("#results-empty").hidden = !!d;
    if (!d) return;
    const s = d.summary;
    $("#stats").innerHTML = [
      [s.buses_used, `باص مطلوب (من ${s.buses_available})`],
      [`${s.students_assigned}/${s.students_total}`, "طالب له مقعد"],
      [s.earliest_pickup || "–", "أبكر وقت استلام"],
      [s.arrive_school, `الوصول (الجرس ${s.bell_time})`],
      [`${Math.round(s.longest_ride_min)} د`, "أطول مدة ركوب"],
      [`${Math.round(s.avg_ride_min)} د`, "متوسط مدة الركوب"],
    ].map(([v, l]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join("");

    const w = [];
    if (d.unassigned_students.length)
      w.push(`<div class="warn"><b>${d.unassigned_students.length} طالب بدون باص:</b> ${d.unassigned_students.map((p) => esc(p.name)).join("، ")}.
        ${d.too_far.length ? "بعضهم أبعد من أقصى مدة ركوب حتى برحلة مباشرة. " : ""}جرّب زيادة عدد الباصات أو أقصى مدة الركوب.</div>`);
    if (d.teachers_not_picked.length)
      w.push(`<div class="warn info"><b>معلمون ليسوا على الطريق (${d.teachers_not_picked.length}):</b> ${d.teachers_not_picked.map((p) => esc(p.name)).join("، ")}</div>`);
    w.push(...d.notes.map((n) => `<div class="warn info">${esc(n)}</div>`));
    $("#warnings").innerHTML = w.join("");

    $("#bus-cards").innerHTML = d.routes.map((r, i) => `
      <div class="card bus-card" style="--c:${color(i)}" data-bus="${i}">
        <header>
          <h3>باص ${r.bus_no} <span class="muted">· ${esc(r.bus_type)}</span></h3>
          <div class="meta">${r.first_pickup} ← ${r.arrive_school}<br>${r.seats_used}/${r.capacity} مقعد · ${r.stops.length} توقف · ${r.distance_km} كم</div>
        </header>
        <div class="bar" style="margin:0 .8rem .4rem"><i style="width:${Math.round(100 * r.seats_used / r.capacity)}%"></i></div>
        <div class="body">
          <table>
            <thead><tr><th>#</th><th>الوقت</th><th>الركاب</th><th>مدة الركوب</th></tr></thead>
            <tbody>
              ${r.stops.map((st) => `<tr data-lat="${st.lat}" data-lng="${st.lng}">
                <td>${st.order}</td><td class="time">${st.pickup_time}</td>
                <td class="who">${st.people.map((p) => `${p.type === "teacher" ? "👩‍🏫 " : ""}${esc(p.name)}${p.grade ? ` <small>(${esc(p.grade)})</small>` : ""}`).join("<br>")}</td>
                <td>${Math.round(st.ride_min)} د</td></tr>`).join("")}
              <tr class="school-row"><td>🏫</td><td class="time">${r.arrive_school}</td><td>الوصول إلى المدرسة</td><td></td></tr>
            </tbody>
          </table>
        </div>
      </div>`).join("");
  }

  $("#bus-cards").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-lat]");
    if (tr) { map.setView([+tr.dataset.lat, +tr.dataset.lng], 17); return; }
    const card = e.target.closest(".bus-card");
    if (!card || !e.target.closest("header")) return;
    card.classList.toggle("open");
    const r = state.result.routes[+card.dataset.bus];
    map.fitBounds([...r.stops.map((s) => [s.lat, s.lng]), [state.school.lat, state.school.lng]], { padding: [40, 40] });
  });

  function drawRoutes() {
    routeLayer.clearLayers();
    const d = state.result; if (!d) return;
    d.routes.forEach((r, i) => {
      const c = color(i);
      const pts = [...r.stops.map((s) => [s.lat, s.lng]), [state.school.lat, state.school.lng]];
      L.polyline(pts, { color: c, weight: 4, opacity: 0.85 }).bindTooltip(`باص ${r.bus_no}`).addTo(routeLayer);
      r.stops.forEach((s) => {
        L.marker([s.lat, s.lng], {
          icon: L.divIcon({ className: "", html: `<div class="stop-num" style="--c:${c}">${s.order}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }),
          zIndexOffset: 500,
        }).bindPopup(`<b>باص ${r.bus_no} · توقف ${s.order}</b><br>الاستلام: <b>${s.pickup_time}</b><br>
            ${s.people.map((p) => esc(p.name)).join("<br>")}<br><small>مدة الركوب ≈ ${Math.round(s.ride_min)} دقيقة</small>`)
          .addTo(routeLayer);
      });
    });
  }

  // ---------- export & print ----------
  $("#btn-export").addEventListener("click", () => {
    const d = state.result; if (!d) return;
    const rows = [["الباص", "نوع الباص", "رقم التوقف", "وقت الاستلام", "الاسم", "طالب/معلم", "الصف", "مدة الركوب (د)", "lat", "lng", "رابط الخريطة"]];
    for (const r of d.routes) {
      for (const s of r.stops) for (const p of s.people)
        rows.push([r.bus_no, r.bus_type, s.order, s.pickup_time, p.name, p.type === "teacher" ? "معلم" : "طالب", p.grade || "",
          Math.round(s.ride_min), s.lat, s.lng, `https://maps.google.com/?q=${s.lat},${s.lng}`]);
      rows.push([r.bus_no, r.bus_type, "", r.arrive_school, "الوصول إلى المدرسة", "", "", "", "", "", ""]);
    }
    download("خطة_الباصات.csv", toCsv(rows));
  });

  $("#btn-print").addEventListener("click", () => {
    const d = state.result; if (!d) return;
    const w = window.open("", "_blank");
    const sheets = d.routes.map((r) => `
      <section class="sheet">
        <h1>${esc(state.school?.name || "")} — باص ${r.bus_no} (${esc(r.bus_type)})</h1>
        <p>أول استلام: <b>${r.first_pickup}</b> · الوصول للمدرسة: <b>${r.arrive_school}</b> · الركاب: ${r.seats_used}/${r.capacity}</p>
        <table><thead><tr><th>#</th><th>الوقت</th><th>الركاب</th><th>الموقع</th><th>✓</th></tr></thead><tbody>
        ${r.stops.map((s) => `<tr><td>${s.order}</td><td><b>${s.pickup_time}</b></td>
          <td>${s.people.map((p) => esc(p.name)).join("، ")}</td>
          <td class="ll">${s.lat}, ${s.lng}</td><td class="chk"></td></tr>`).join("")}
        <tr><td>🏫</td><td><b>${r.arrive_school}</b></td><td colspan="3">الوصول إلى المدرسة</td></tr>
        </tbody></table>
      </section>`).join("");
    w.document.write(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>أوراق السائقين</title>
      <style>body{font-family:"IBM Plex Sans Arabic",Tahoma,sans-serif;margin:1.5cm}h1{font-size:18px}
      table{width:100%;border-collapse:collapse;font-size:13px}th,td{border:1px solid #999;padding:5px;text-align:right}
      .ll{direction:ltr;font-size:11px;color:#555}.chk{width:30px}.sheet{page-break-after:always}</style></head>
      <body>${sheets}<script>window.print()<\/script></body></html>`);
    w.document.close();
  });

  // ---------- init ----------
  load();
  renderSettings(); drawPins(); renderPeople(); renderResults(); drawRoutes();
  if (state.people.length || state.school) fitAll();
})();
