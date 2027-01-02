/* School bus route planner – browser side.
 * All data lives in the browser (localStorage). The server only computes routes:
 * it gets ids and locations, never names.
 */
(() => {
  "use strict";

  const { ARRIVAL_ROW, normalizeArabic, readFile, withoutDuplicates } = window.BusImport;
  const STORE_KEY = "busplanner.v1";
  const MAX_PEOPLE = 1000; // same as MAX_PEOPLE in planner/solver.py
  const BIG_LIST = 300; // more people than this get a longer search, which can save a bus on a slow server
  const BIG_LIST_SECONDS = 20; // static/index.html mentions both numbers
  const UNDO_STEPS = 20;
  const COLORS = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#42d4f4",
    "#f032e6", "#9a6324", "#469990", "#800000", "#808000", "#000075", "#bfef45", "#a9a9a9"];
  const SETTING_IDS = ["bell_time", "arrive_before_min", "max_ride_min", "stop_dwell_sec", "teacher_mode",
    "teacher_detour_min", "avg_speed_kmh", "walking_distance_m", "time_limit_sec"];
  const DEFAULT_BUSES = [{ name: "باص كبير", capacity: 26, count: 4 }, { name: "باص صغير", capacity: 14, count: 3 }];
  const TYPE_NAMES = { school: "المدرسة", student: "طالب", teacher: "معلم" };

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---------- state ----------
  let state = cleanState(null);
  let past = []; // earlier versions of `state`, newest last, for undo
  let mapMode = "none"; // none | move | school | student | teacher
  let nextId = 1;
  let chosenId = null; // the person last clicked in the list
  let solving = false;

  /* Keep only what is usable, so a damaged save or backup can't break the app. */
  function cleanState(raw) {
    const s = raw && typeof raw === "object" ? raw : {};
    const near = (v, top) => typeof v === "number" && Math.abs(v) <= top; // false for NaN
    const placed = (p) => !!p && near(p.lat, 90) && near(p.lng, 180);
    const ids = new Set();
    return {
      school: placed(s.school) ? s.school : null,
      people: (Array.isArray(s.people) ? s.people : [])
        .filter((p) => placed(p) && TYPE_NAMES[p.type] && p.id && !ids.has(p.id) && ids.add(p.id))
        .map((p) => ({ ...p, door: p.type === "student" && p.door === true })),
      buses: (Array.isArray(s.buses) ? s.buses : DEFAULT_BUSES)
        .map((b) => ({ name: String(b?.name ?? "باص"), capacity: Number(b?.capacity) || 0, count: Number(b?.count) || 0 })),
      settings: (() => {
        const settings = { ...(s.settings || {}) };
        if (settings.walking_distance_m == null && settings.merge_radius_m != null)
          settings.walking_distance_m = settings.merge_radius_m;
        delete settings.merge_radius_m;
        delete settings.road_factor;
        return settings;
      })(),
      result: s.result?.summary && Array.isArray(s.result.routes) ? s.result : null,
    };
  }

  function adopt(next) {
    state = next;
    nextId = 1 + Math.max(0, ...state.people.map((p) => parseInt(String(p.id).replace(/\D/g, ""), 10) || 0));
  }
  const newId = (type) => (type === "teacher" ? "t" : "s") + nextId++;

  function readSaved() {
    try { return cleanState(JSON.parse(localStorage.getItem(STORE_KEY) || "null")); }
    catch (_) { return cleanState(null); }
  }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
    catch (_) { notify("تعذّر حفظ البيانات في هذا المتصفح. احفظ نسخة احتياطية الآن حتى لا تضيع."); }
  }

  /* Call before every change the user makes. */
  function remember() {
    past.push(structuredClone(state));
    if (past.length > UNDO_STEPS) past.shift();
  }
  function undo() {
    if (!past.length) return;
    adopt(past.pop());
    refresh(); save();
    notify("تم التراجع عن آخر تغيير.");
  }

  /* Everything a plan depends on. A plan is current only while this is unchanged. */
  const signature = () => JSON.stringify([
    state.school && [state.school.lat, state.school.lng],
    state.people.map((p) => [p.id, p.type, p.lat, p.lng, p.door]),
    state.buses.map((b) => [b.name, b.capacity, b.count]),
    SETTING_IDS.map((id) => (id === "time_limit_sec" ? null : state.settings[id])),
  ]);
  const planIsCurrent = () => !!state.result && state.result.inputs === signature();

  // ---------- messages ----------
  let toastTimer;
  function notify(text, canUndo = false) {
    $("#toast-text").textContent = text;
    $("#toast-undo").hidden = !canUndo;
    $("#toast").hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $("#toast").hidden = true; }, 10000);
  }
  function setStatus(text, isError = false) {
    $("#solve-status").textContent = (isError ? "⚠️ " : "") + text;
    $("#solve-status").classList.toggle("error", isError);
  }
  $("#toast-undo").addEventListener("click", undo);
  $("#btn-undo").addEventListener("click", undo);

  /* Opens a dialog. Gives the value of the button pressed, or "" for Escape. */
  function openDialog(dialog) {
    dialog.returnValue = "";
    dialog.showModal();
    return new Promise((done) => dialog.addEventListener("close", () => done(dialog.returnValue), { once: true }));
  }

  /* A small help mark works with mouse, keyboard and touch, not just hover titles. */
  function decorateHelp(root = document) {
    root.querySelectorAll("[data-help]").forEach((host) => {
      if (host.querySelector(".help-toggle")) return;
      const text = host.dataset.help;
      const labelText = [...host.childNodes].find((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue.trim());
      if (labelText) {
        const label = document.createElement("span");
        label.className = "field-label";
        label.textContent = labelText.nodeValue.trim();
        host.replaceChild(label, labelText);
      }
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "help-toggle";
      toggle.title = text;
      toggle.setAttribute("aria-label", `مساعدة: ${text}`);
      toggle.setAttribute("aria-expanded", "false");
      const popover = document.createElement("span");
      popover.className = "help-popover";
      popover.setAttribute("role", "tooltip");
      popover.hidden = true;
      popover.textContent = text;
      toggle.setAttribute("aria-controls", `help-${decorateHelp.nextId++}`);
      popover.id = toggle.getAttribute("aria-controls");
      toggle.textContent = "؟";
      const label = host.querySelector(":scope > .field-label");
      if (label) {
        label.append(toggle, popover);
      } else {
        const control = host.querySelector(":scope > input, :scope > select");
        if (control) control.after(toggle, popover);
        else host.append(toggle, popover);
      }
    });
  }
  decorateHelp.nextId = 1;
  document.addEventListener("click", (event) => {
    const active = event.target.closest(".help-toggle");
    document.querySelectorAll(".help-toggle[aria-expanded='true']").forEach((button) => {
      if (button === active) return;
      button.setAttribute("aria-expanded", "false");
      document.getElementById(button.getAttribute("aria-controls")).hidden = true;
    });
    if (!active) return;
    const open = active.getAttribute("aria-expanded") !== "true";
    active.setAttribute("aria-expanded", String(open));
    document.getElementById(active.getAttribute("aria-controls")).hidden = !open;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    document.querySelectorAll(".help-toggle[aria-expanded='true']").forEach((button) => {
      button.setAttribute("aria-expanded", "false");
      document.getElementById(button.getAttribute("aria-controls")).hidden = true;
    });
  });

  /* Asks a question with one or two answers. Gives "main", "other" or "" when cancelled. */
  async function askChoice(title, facts, notes, { main, other }) {
    $("#choice-title").textContent = title;
    $("#choice-text").innerHTML = `<p>${facts.map(esc).join("<br>")}</p>` +
      (notes.length ? `<ul class="warn">${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : "");
    for (const [id, label] of [["#choice-main", main], ["#choice-other", other]]) {
      $(id).hidden = !label; $(id).textContent = label || "";
    }
    const answer = await openDialog($("#choice-dialog"));
    return answer === "cancel" ? "" : answer;
  }

  async function api(url, options) {
    let r;
    try { r = await fetch(url, options); }
    catch (_) { throw new Error("تعذّر الاتصال بالخادم. تحقّق من الإنترنت وحاول مرة أخرى."); }
    const d = await r.json().catch(() => null);
    if (!r.ok || !d) throw new Error(d?.error || "حدث خطأ في الخادم. حاول مرة أخرى.");
    return d;
  }

  // ---------- after a change ----------
  /* Marks a plan as old as soon as its data or settings change, and current again after an undo. */
  function updatePlanState() {
    const stale = !!state.result && !planIsCurrent();
    $("#results").classList.toggle("stale", stale);
    $("#stale-note").hidden = !stale;
    $("#btn-export").disabled = $("#btn-print").disabled = stale;
    for (const pane of ["routes", "stops"]) map.getPane(pane).classList.toggle("stale", stale);
    $("#btn-undo").disabled = !past.length;
    if (!solving) setStatus(stale ? "تغيّرت البيانات أو الإعدادات. أعد الحساب لتحديث الخطة." : "");
  }
  function peopleChanged() { drawPins(); renderPeople(); renderBusTotal(); updatePlanState(); save(); }
  /* Redraws everything. It doesn't save, so tabs that follow each other can't loop. */
  function refresh() {
    renderSettings(); drawPins(); renderPeople(); renderResults(); drawRoutes(); updatePlanState();
  }

  // Another tab saved newer data: use it, so the two tabs don't overwrite each other.
  window.addEventListener("storage", (e) => {
    if (e.key !== STORE_KEY || !e.newValue) return;
    past = [];
    adopt(readSaved());
    refresh();
  });

  // ---------- map ----------
  const map = L.map("map", { zoomControl: true }).setView([32.25, 35.88], 9);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  map.createPane("routes").style.zIndex = 450;
  map.createPane("stops").style.zIndex = 590;
  const pinLayer = L.layerGroup().addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const markers = new Map();

  const schoolIcon = L.divIcon({ className: "school-icon", html: "🏫", iconSize: [28, 28], iconAnchor: [14, 14] });
  const handleIcon = L.divIcon({ className: "", iconSize: [28, 28] });

  function movePins(pins, { lat, lng }) {
    remember();
    for (const pin of pins) { pin.lat = +lat.toFixed(6); pin.lng = +lng.toFixed(6); }
    peopleChanged();
    notify(pins.length > 3 ? `تم نقل كل من في هذا الموقع (${pins.length}).` : `تم نقل ${pins.map((p) => p.name).join(" و")}.`, true);
  }

  /* Siblings often share one spot. Ask, so nobody stays at the old address unnoticed. */
  async function moveSpot(here, to) {
    let ids = here.map((p) => p.id);
    if (here.length > 1) {
      const one = here.find((p) => p.id === chosenId) || here[0];
      const answer = await askChoice("أكثر من شخص في هذا الموقع", [here.map((p) => p.name).join("، ")], [],
        { main: `نقل الجميع (${here.length})`, other: `نقل ${one.name} فقط` });
      if (!answer) return drawPins(); // puts the pin back
      if (answer === "other") ids = [one.id];
    }
    movePins(state.people.filter((p) => ids.includes(p.id)), to);
  }

  function drawPins() {
    pinLayer.clearLayers();
    markers.clear();
    const movable = mapMode === "move";
    if (state.school) {
      L.marker([state.school.lat, state.school.lng], { icon: schoolIcon, draggable: movable, zIndexOffset: 1000 })
        .bindTooltip(esc(state.school.name || TYPE_NAMES.school))
        .on("dragend", (e) => movePins([state.school], e.target.getLatLng()))
        .addTo(pinLayer);
    }
    const spots = new Map(); // people by location
    const label = (p) => `${esc(p.name)}${p.grade ? " · صف " + esc(p.grade) : ""}${p.door ? " · استلام من المنزل" : ""}`;
    for (const p of state.people) {
      markers.set(p.id, L.circleMarker([p.lat, p.lng], {
        radius: 6, color: "#fff", weight: 1.5, fillColor: p.type === "teacher" ? "#d97706" : "#2563eb", fillOpacity: 0.9,
      }).bindTooltip(label(p), { direction: "top" }).addTo(pinLayer));
      const spot = `${p.lat},${p.lng}`;
      spots.set(spot, [...(spots.get(spot) || []), p]);
    }
    if (!movable) return;
    // Leaflet can't drag circle markers, so an invisible marker on top of each spot does the dragging.
    for (const here of spots.values()) {
      L.marker([here[0].lat, here[0].lng], { draggable: true, opacity: 0, keyboard: false, icon: handleIcon })
        .bindTooltip(here.map(label).join("<br>"), { direction: "top" })
        .on("drag", (e) => here.forEach((p) => markers.get(p.id).setLatLng(e.target.getLatLng())))
        .on("dragend", (e) => moveSpot(here, e.target.getLatLng()))
        .addTo(pinLayer);
    }
  }

  function fitAll() {
    const pts = state.people.map((p) => [p.lat, p.lng]);
    if (state.school) pts.push([state.school.lat, state.school.lng]);
    if (pts.length) map.fitBounds(pts, { padding: [30, 30], maxZoom: 15 });
  }

  /* Opens the small form. Gives { name, type, grade }, or null if the user cancels. */
  async function askDetails(title, p) {
    const f = $("#person-form").elements;
    $("#person-title").textContent = title;
    $("#person-more").hidden = p.type === "school";
    f.namedItem("name").value = p.name || "";
    f.namedItem("grade").value = p.grade || "";
    f.namedItem("type").value = p.type === "teacher" ? "teacher" : "student";
    f.namedItem("door").checked = p.door === true;
    $("#door-wrap").hidden = p.type !== "student";
    const closed = openDialog($("#person-dialog"));
    f.namedItem("name").select();
    if (await closed !== "save") return null;
    const type = p.type === "school" ? "school" : f.namedItem("type").value;
    return { type, name: f.namedItem("name").value.trim() || TYPE_NAMES[type],
      grade: f.namedItem("grade").value.trim(), door: type === "student" && f.namedItem("door").checked };
  }
  $("#person-form").elements.namedItem("type").addEventListener("change", (event) => {
    $("#door-wrap").hidden = event.target.value !== "student";
    if (event.target.value !== "student") $("#person-form").elements.namedItem("door").checked = false;
  });

  map.on("click", async (e) => {
    if (!TYPE_NAMES[mapMode]) return;
    const at = { lat: +e.latlng.lat.toFixed(6), lng: +e.latlng.lng.toFixed(6) };
    if (mapMode === "school") {
      const got = await askDetails("المدرسة", { type: "school", name: state.school?.name || "مدرستي" });
      if (!got) return;
      remember();
      state.school = { name: got.name, ...at };
    } else {
      if (state.people.length >= MAX_PEOPLE) return notify(`وصلت إلى الحد الأقصى: ${MAX_PEOPLE} شخص.`);
      const got = await askDetails(mapMode === "teacher" ? "إضافة معلم/ة" : "إضافة طالب", { type: mapMode });
      if (!got) return;
      remember();
       state.people.push({ id: newId(got.type), type: got.type, name: got.name,
         ...(got.grade && { grade: got.grade }), ...(got.door && { door: true }), ...at });
    }
    peopleChanged();
  });

  $("#map-mode").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    mapMode = b.dataset.mode;
    document.querySelectorAll("#map-mode button").forEach((x) => {
      x.classList.toggle("active", x === b); x.setAttribute("aria-pressed", x === b);
    });
    $(".mapwrap").classList.toggle("adding", !!TYPE_NAMES[mapMode]);
    drawPins();
  });

  // ---------- people list ----------
  function renderPeople() {
    const q = normalizeArabic($("#people-filter").value);
    const nS = state.people.filter((p) => p.type === "student").length;
    $("#people-count").textContent = `(${nS} طالب · ${state.people.length - nS} معلم)`;
    const buttons = (id, name) => `<button class="icon" data-edit="${id}" title="تعديل" aria-label="تعديل ${esc(name)}">✎</button>`;
    const rows = state.people
      .filter((p) => !q || normalizeArabic(p.name).includes(q) || normalizeArabic(p.area).includes(q))
      .map((p) => `<li><i class="dot ${p.type}"></i>
        <button class="name" data-go="${esc(p.id)}">${esc(p.name)}${p.grade ? ` <small class="muted">صف ${esc(p.grade)}</small>` : ""}${p.door ? ' <small class="door-tag">استلام من المنزل</small>' : ""}</button>
        <small class="muted">${esc(p.area || "")}</small>
        ${buttons(esc(p.id), p.name)}
        <button class="icon del" data-del="${esc(p.id)}" title="حذف" aria-label="حذف ${esc(p.name)}">✕</button></li>`);
    const school = state.school ? `<li><i class="dot school"></i><button class="name" data-go="school"><b>${esc(state.school.name)}</b></button>${buttons("school", state.school.name)}</li>` : "";
    $("#people-list").innerHTML = school + rows.join("");
  }

  async function editPin(id) {
    const find = () => (id === "school" ? state.school : state.people.find((p) => p.id === id));
    const before = find();
    if (!before) return;
    const got = await askDetails("تعديل البيانات", id === "school" ? { ...before, type: "school" } : before);
    if (!got || !find()) return;
    remember();
    const pin = find(); // looked up again: another tab may have changed the list meanwhile
    pin.name = got.name;
    if (id !== "school") {
      pin.type = got.type;
      if (got.grade) pin.grade = got.grade; else delete pin.grade;
      if (got.door) pin.door = true; else delete pin.door;
    }
    peopleChanged(); renderResults(); drawRoutes();
  }

  $("#people-list").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.edit) return editPin(b.dataset.edit);
    if (b.dataset.del) {
      const p = state.people.find((x) => x.id === b.dataset.del);
      if (!p) return;
      remember();
      state.people = state.people.filter((x) => x !== p);
      peopleChanged();
      return notify(`تم حذف ${p.name}.`, true);
    }
    chosenId = b.dataset.go;
    if (b.dataset.go === "school") return map.setView([state.school.lat, state.school.lng], 15);
    const p = state.people.find((x) => x.id === b.dataset.go);
    if (p) { map.setView([p.lat, p.lng], 16); markers.get(p.id)?.openTooltip(); }
  });
  $("#people-filter").addEventListener("input", renderPeople);

  // ---------- settings ----------
  const valueOf = (el) => (el.type === "number" ? Number(el.value) : el.value);

  /* Shows or clears the message under a field. Returns true when the value can be used. */
  function checkField(el) {
    const ok = el.checkValidity();
    el.setAttribute("aria-invalid", !ok);
    let note = el.parentElement.querySelector(".field-error");
    if (!ok && !note) { note = document.createElement("small"); note.className = "field-error"; el.after(note); }
    if (note) {
      note.hidden = ok;
      note.textContent = el.type === "number" ? `أدخل رقمًا صحيحًا بين ${el.min} و${el.max}.` : "أدخل وقتًا صحيحًا.";
    }
    return ok;
  }
  const showDetour = () => { $("#detour-wrap").hidden = $("#teacher_mode").value !== "optional"; };

  /* Shows the saved settings. A missing or unusable value goes back to its default. */
  function renderSettings() {
    for (const id of SETTING_IDS) {
      const el = $("#" + id), fallback = el.defaultValue ?? el.options[0].value;
      el.value = state.settings[id] ?? fallback;
      if (!el.value || !el.checkValidity()) el.value = fallback;
      state.settings[id] = valueOf(el);
      checkField(el);
    }
    showDetour();
    renderBuses();
  }
  for (const id of SETTING_IDS) $("#" + id).addEventListener("change", (e) => {
    const value = valueOf(e.target);
    if (!checkField(e.target) || value === state.settings[id]) return;
    remember();
    state.settings[id] = value;
    showDetour(); updatePlanState(); save();
  });

  function renderBusTotal() {
    const n = state.buses.reduce((a, b) => a + b.count, 0);
    const seats = state.buses.reduce((a, b) => a + b.capacity * b.count, 0);
    const missing = countOf(state.people, "student") - seats;
    $("#seat-total").textContent = `المجموع: ${n} باص · ${seats} مقعد. ` +
      (missing > 0 ? `⚠️ المقاعد أقل من عدد الطلاب. الناقص: ${missing} على الأقل.` : "سيقترح التطبيق أقل عدد ممكن منها.");
    $("#seat-total").classList.toggle("short", missing > 0);
  }
  function renderBuses() {
    $("#bus-rows").innerHTML = state.buses.map((b, i) => `<tr>
      <td><input data-i="${i}" data-k="name" maxlength="40" aria-label="نوع الباص" value="${esc(b.name)}"></td>
      <td><input data-i="${i}" data-k="capacity" type="number" required min="1" max="80" aria-label="عدد المقاعد" value="${b.capacity}"></td>
      <td><input data-i="${i}" data-k="count" type="number" required min="0" max="100" aria-label="عدد الباصات" value="${b.count}"></td>
      <td><button class="btn small danger" data-rm="${i}" aria-label="حذف ${esc(b.name)}">✕</button></td></tr>`).join("");
    renderBusTotal();
    decorateHelp($("#bus-rows"));
  }
  function busesChanged() { renderBuses(); updatePlanState(); save(); }
  $("#bus-rows").addEventListener("change", (e) => {
    const el = e.target, bus = state.buses[+el.dataset.i], key = el.dataset.k;
    if (!checkField(el) || valueOf(el) === bus[key]) return;
    remember();
    bus[key] = valueOf(el);
    renderBusTotal(); updatePlanState(); save(); // the row itself stays, so the keyboard focus does too
  });
  $("#bus-rows").addEventListener("click", (e) => {
    const rm = e.target.closest("[data-rm]"); if (!rm) return;
    remember();
    const [b] = state.buses.splice(+rm.dataset.rm, 1);
    busesChanged();
    notify(`تم حذف ${b.name}.`, true);
  });
  $("#btn-add-bus").addEventListener("click", () => {
    remember();
    state.buses.push({ name: "باص", capacity: 20, count: 1 });
    busesChanged();
  });

  // ---------- tabs ----------
  function showTab(name) {
    document.querySelectorAll(".tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.tab === name); t.setAttribute("aria-selected", t.dataset.tab === name);
    });
    document.querySelectorAll(".tabpane").forEach((p) => p.classList.toggle("active", p.id === "tab-" + name));
  }
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));

  // ---------- demo, clear, files ----------
  /* The same buses, or more of each kind when they are too few for a made-up school of this
   * size. A bus often runs out of time before it is full, so there must be seats to spare. */
  function enoughBuses(buses, people) {
    if (!buses.some((b) => b.count && b.capacity)) buses = DEFAULT_BUSES;
    const sum = (of) => buses.reduce((n, b) => n + of(b), 0);
    const times = Math.max((2 + people / 14) / sum((b) => b.count), 1.5 * people / sum((b) => b.count * b.capacity));
    return times > 1 ? buses.map((b) => ({ ...b, count: Math.min(100, Math.ceil(b.count * times)) })) : buses;
  }
  $("#btn-demo").addEventListener("click", async () => {
    if (![$("#demo-students"), $("#demo-teachers")].map(checkField).every(Boolean)) return;
    if (state.people.length && !confirm("سيتم استبدال القائمة الحالية ببيانات وهمية. متابعة؟")) return;
    const q = new URLSearchParams({ city: $("#demo-city").value, students: $("#demo-students").value, teachers: $("#demo-teachers").value });
    try {
      const d = await api("/api/demo?" + q);
      const before = state.buses, buses = enoughBuses(before, d.people.length);
      remember();
      adopt({ ...state, school: d.school, people: d.people, buses, result: null });
      refresh(); save(); fitAll();
      if (buses !== before)
        notify(`زدنا عدد الباصات إلى ${buses.reduce((n, b) => n + b.count, 0)} لتكفي هذه المدرسة الوهمية. يمكنك تغييره في «الإعدادات والباصات».`);
    } catch (err) { notify(err.message); }
  });
  $("#btn-clear").addEventListener("click", () => {
    if (!confirm("مسح المدرسة وجميع الطلاب والمعلمين؟")) return;
    remember();
    adopt({ ...state, school: null, people: [], result: null });
    refresh(); save();
    notify("تم مسح القائمة.", true);
  });

  function download(filename, text, mime) {
    const bom = mime.startsWith("text/csv") ? "\uFEFF" : ""; // so Excel shows Arabic correctly
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([bom + text], { type: mime })); a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function csvCell(v) {
    // Excel would run a name that starts with one of these as a formula.
    const s = (typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? "'" : "") + String(v ?? "");
    return /[",;\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  const downloadCsv = (filename, rows) =>
    download(filename, rows.map((r) => r.map(csvCell).join(",")).join("\r\n"), "text/csv;charset=utf-8");

  $("#btn-csv-template").addEventListener("click", () => downloadCsv("نموذج_الطلاب.csv", [
    ["النوع", "الاسم", "الصف", "المنطقة", "خط العرض", "خط الطول", "استلام من المنزل"],
    ["مدرسة", "مدرستي", "", "", 32.539, 35.856, ""],
    ["طالب", "طالب تجريبي", "3", "الحي الشرقي", 32.552, 35.872, "نعم"],
    ["طالب", "طالبة تجريبية", "4", "الحي الشرقي", 32.551, 35.873, "لا"],
    ["معلم", "معلمة تجريبية", "", "حي النزهة", 32.548, 35.845, ""],
  ]));
  $("#btn-backup").addEventListener("click", () => {
    const now = new Date();
    download(`نسخة_احتياطية_${now.toLocaleDateString("en-CA")}.json`,
      JSON.stringify({ app: "busplanner", version: 1, saved_at: now.toISOString(), ...state }), "application/json");
  });

  $("#btn-import").addEventListener("click", () => $("#file-in").click());
  $("#file-in").addEventListener("change", async (e) => {
    const file = e.target.files[0]; if (!file) return;
    let got;
    try { got = readFile(await file.arrayBuffer()); } catch (_) { got = { error: "تعذّرت قراءة الملف." }; }
    e.target.value = ""; // so the same file can be chosen again after fixing it
    if (got.error) return notify(got.error);
    if (got.backup) return restoreBackup(got.backup);
    return importList(got);
  });

  const countOf = (people, type) => people.filter((p) => p.type === type).length;
  const headcount = (people) => `الطلاب: ${countOf(people, "student")} · المعلمون: ${countOf(people, "teacher")}`;
  const lineList = (lines) => lines.slice(0, 12).join("، ") + (lines.length > 12 ? "…" : "");

  async function importList(got) {
    const fresh = withoutDuplicates(got.people, state.people);
    const facts = [headcount(got.people)];
    if (got.school) facts.push(`المدرسة: ${got.school.name}`);
    const notes = [];
    if (got.badLines.length) notes.push(`أسطر بدون موقع صحيح، ولن تُضاف (${got.badLines.length}). أرقامها في الملف: ${lineList(got.badLines)}`);
    if (got.farLines.length) notes.push(`مواقع خارج الأردن، راجعها بعد الإضافة (${got.farLines.length}). أرقام أسطرها: ${lineList(got.farLines)}`);
    if (got.swapped) notes.push(`أسطر كان فيها خط العرض مكان خط الطول، وصحّحناها: ${got.swapped}`);
    if (got.unknownType) notes.push(`أسطر نوعها غير معروف، وستُضاف كطلاب: ${got.unknownType}`);
    if (got.unknownDoor) notes.push(`قيم «استلام من المنزل» غير مفهومة، اعتبرناها «لا»: ${got.unknownDoor}`);
    if (fresh.length < got.people.length) notes.push(`موجودون في القائمة، ولن يُضافوا مرة أخرى: ${got.people.length - fresh.length}`);
    if (got.school && state.school) notes.push("سيتغيّر موقع المدرسة إلى الموقع الموجود في الملف.");
    const canAdd = state.people.length + fresh.length <= MAX_PEOPLE, canReplace = got.people.length <= MAX_PEOPLE;
    if (!canAdd) notes.push(`لا يمكن الإضافة: سيتجاوز العدد الحد الأقصى (${MAX_PEOPLE} شخص).`);

    const choice = await askChoice("استيراد القائمة", facts, notes, {
      main: canAdd && "إضافة إلى القائمة",
      other: state.people.length && got.people.length && canReplace && "استبدال القائمة الحالية",
    });
    if (!choice) return;
    const replace = choice === "other";
    const added = replace ? got.people : withoutDuplicates(got.people, state.people);
    remember();
    state.people = [...(replace ? [] : state.people), ...added.map((p) => ({ id: newId(p.type), ...p }))];
    if (got.school) state.school = got.school;
    refresh(); save(); fitAll();
    notify(`تم الاستيراد. ${headcount(added)}.`, true);
  }

  async function restoreBackup(raw) {
    const next = cleanState(raw);
    const saved = new Date(raw.saved_at);
    const facts = [headcount(next.people), `أنواع الباصات: ${next.buses.length}`];
    if (!isNaN(saved)) facts.unshift(`تاريخ الحفظ: ${saved.toLocaleDateString("en-GB")}`);
    const lost = raw.people.length - next.people.length;
    const choice = await askChoice("استعادة نسخة احتياطية", facts,
      [...(lost ? [`أشخاص بياناتهم تالفة، ولن يُستعادوا: ${lost}`] : []), "ستحل هذه النسخة محل كل البيانات والإعدادات الحالية."],
      { main: "استعادة هذه النسخة" });
    if (!choice) return;
    remember();
    adopt(next);
    refresh(); save(); fitAll();
    notify("تمت استعادة النسخة الاحتياطية.", true);
  }

  // ---------- solve ----------
  $("#btn-solve").addEventListener("click", async () => {
    const wrong = [...document.querySelectorAll("#tab-settings input")].filter((el) => !el.closest("[hidden]") && !checkField(el));
    if (wrong.length) {
      showTab("settings");
      wrong[0].closest("details")?.setAttribute("open", "");
      wrong[0].focus();
      wrong[0].scrollIntoView({ block: "center" });
      return setStatus("صحّح القيم المحددة بالأحمر أولًا.", true);
    }
    const inputs = signature();
    const who = Object.fromEntries(state.people.map((p) => [p.id, { name: p.name, grade: p.grade, type: p.type }]));
    const school = state.school && { ...state.school };
    const big = state.people.length > BIG_LIST;
    solving = true;
    $("#btn-solve").disabled = true;
    setStatus(big ? "جارِ البحث عن أفضل توزيع. القائمة كبيرة، وقد يستغرق ذلك نحو نصف دقيقة…"
      : `جارِ البحث عن أفضل توزيع (حتى ${state.settings.time_limit_sec} ثانية)…`);
    let problem = "";
    try {
      const plan = await api("/api/plan", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...state.settings, buses: state.buses,
          time_limit_sec: Math.max(state.settings.time_limit_sec, big ? BIG_LIST_SECONDS : 0),
          school: school && { lat: school.lat, lng: school.lng },
          people: state.people.map(({ id, type, lat, lng, door }) => ({ id, type, lat, lng, ...(door && { door: true }) })), // names stay in the browser
        }),
      });
      if (inputs !== signature()) throw new Error("تغيّرت البيانات أثناء الحساب، فلم نعرض النتيجة. اضغط «احسب خطة الباصات» مرة أخرى.");
      state.result = { ...plan, inputs, who, school };
      save();
      renderResults(); drawRoutes(); showTab("results");
    } catch (err) { problem = err.message; }
    solving = false;
    $("#btn-solve").disabled = false;
    updatePlanState();
    if (problem) setStatus(problem, true);
  });

  // ---------- results ----------
  const color = (i) => COLORS[i % COLORS.length];
  /* The plan holds ids only. Use today's name, or the one the person had when the plan was made. */
  const who = (p) => state.people.find((x) => x.id === p.id) || state.result.who?.[p.id] || p;
  const schoolOf = (d) => d.school || state.school;
  const lastPoint = (d) => (schoolOf(d) ? [[schoolOf(d).lat, schoolOf(d).lng]] : []);

  /* Children the plan leaves out: too far away, or no room on the buses. */
  function leftOut(d) {
    const minutes = new Map(d.too_far.flatMap((t) => (t.ids || []).map((id) => [id, t.direct_min])));
    const all = d.unassigned_students.map((p) => ({ ...who(p), id: p.id, minutes: minutes.get(p.id) }));
    return { far: all.filter((p) => p.minutes !== undefined), noSeat: all.filter((p) => p.minutes === undefined) };
  }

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

    const w = [], { far, noSeat } = leftOut(d);
    /* A long list of names starts folded, so it doesn't bury the plan below it. */
    const warning = (title, names, advice = "", kind = "") => `<div class="warn${kind}"><b>${title} (${names.length})${names.length > 15 ? "." : ":"}</b> ` +
      (names.length > 15 ? `${advice}<details><summary>عرض الأسماء</summary>${names.join("، ")}</details>` : `${names.join("، ")}. ${advice}`) + "</div>";
    if (noSeat.length)
      w.push(warning("طلاب بدون مقعد", noSeat.map((p) => esc(p.name)), s.seats_available < s.students_total
        ? `عدد المقاعد ${s.seats_available} وعدد الطلاب ${s.students_total}. أضف باصات في «الإعدادات والباصات».`
        : "أضف باصات أو زِد أقصى مدة الركوب."));
    if (far.length)
      w.push(warning("طلاب أبعد من أقصى مدة ركوب، حتى برحلة مباشرة", far.map((p) => `${esc(p.name)} (${Math.round(p.minutes)} د)`),
        "راجع مواقعهم أو زِد أقصى مدة الركوب."));
    if (d.far_from_street?.length) {
      const homes = d.far_from_street.map((home) => {
        const names = home.ids.map((id) => state.people.find((p) => p.id === id)?.name || id);
        return `${names.map(esc).join(" و")} (${Math.round(home.metres)} م)`;
      });
      w.push(warning("مواقع بعيدة عن شارع مناسب للتوقف", homes,
        "راجع هذه المواقع؛ الخط المتقطع على الخريطة يوضح وصلة تقديرية إلى أقرب شارع."));
    }
    if (d.teachers_not_picked.length)
      w.push(warning("معلمون خارج الخطة", d.teachers_not_picked.map((p) => esc(who(p).name)), "", " info"));
    w.push(...d.notes.map((n) => `<div class="warn info">${esc(n)}</div>`));
    $("#warnings").innerHTML = w.join("");

    const open = new Set([...document.querySelectorAll(".bus-card.open")].map((c) => +c.dataset.bus));
    $("#bus-cards").innerHTML = d.routes.map((r, i) => `
      <div class="card bus-card${open.has(i) ? " open" : ""}" style="--c:${color(i)}" data-bus="${i}">
        <header>
          <h3><button aria-expanded="${open.has(i)}">باص ${r.bus_no} <span class="muted">· ${esc(r.bus_type)}</span></button></h3>
          <div class="meta">${r.first_pickup} ← ${r.arrive_school}<br>${r.seats_used}/${r.capacity} مقعد · ${r.stops.length} توقف · ${r.distance_km} كم</div>
        </header>
        <div class="bar" style="margin:0 .8rem .4rem"><i style="width:${Math.round(100 * r.seats_used / r.capacity)}%"></i></div>
        <div class="body">
          <table>
            <thead><tr><th>#</th><th>الوقت</th><th>الركاب</th><th>مدة الركوب</th></tr></thead>
            <tbody>
              ${r.stops.map((st) => `<tr data-lat="${st.lat}" data-lng="${st.lng}">
                <td>${st.order}</td><td class="time">${st.pickup_time}</td>
                <td class="who">${st.people.map((p) => `${p.type === "teacher" ? "👩‍🏫 " : ""}${esc(who(p).name)}${who(p).grade ? ` <small>(${esc(who(p).grade)})</small>` : ""}${p.door ? ' <small class="door-tag">استلام من المنزل</small>' : ""}${p.walk_m ? ` <small class="walk-tag">مشي ${Math.round(p.walk_m)} م</small>` : ""}`).join("<br>")}</td>
                <td>${Math.round(st.ride_min)} د</td></tr>`).join("")}
              <tr class="school-row"><td>🏫</td><td class="time">${r.arrive_school}</td><td>${ARRIVAL_ROW}</td><td></td></tr>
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
    card.querySelector("header button").setAttribute("aria-expanded", card.classList.toggle("open"));
    const r = state.result.routes[+card.dataset.bus];
    map.fitBounds([...r.stops.map((s) => [s.lat, s.lng]), ...lastPoint(state.result)], { padding: [40, 40] });
  });

  function drawRoutes() {
    routeLayer.clearLayers();
    const d = state.result; if (!d) return;
    d.routes.forEach((r, i) => {
      const c = color(i);
      L.polyline(r.path?.length ? r.path : [...r.stops.map((s) => [s.lat, s.lng]), ...lastPoint(d)],
        { pane: "routes", color: c, weight: 4, opacity: 0.85 })
        .bindTooltip(`باص ${r.bus_no}`).addTo(routeLayer);
      r.stops.forEach((s) => {
        if (Math.hypot(s.lat - s.road_lat, s.lng - s.road_lng) > 0.00002)
          L.polyline([[s.road_lat, s.road_lng], [s.lat, s.lng], [s.road_lat, s.road_lng]],
            { pane: "routes", color: c, weight: 2, opacity: 0.75, dashArray: "4 6" }).addTo(routeLayer);
      });
      const school = schoolOf(d);
      if (school && Math.hypot(school.lat - r.school_road_lat, school.lng - r.school_road_lng) > 0.00002)
        L.polyline([[r.school_road_lat, r.school_road_lng], [school.lat, school.lng]],
          { pane: "routes", color: c, weight: 2, opacity: 0.75, dashArray: "4 6" }).addTo(routeLayer);
      r.stops.forEach((s) => {
        const riderNotes = s.people.map((p) => {
          const flags = [p.door ? "استلام من المنزل" : "", p.walk_m ? `يمشي ${Math.round(p.walk_m)} م إلى الموقف` : ""].filter(Boolean);
          return `${esc(who(p).name)}${flags.length ? ` <small>(${flags.map(esc).join(" · ")})</small>` : ""}`;
        });
        L.marker([s.lat, s.lng], {
          pane: "stops",
          icon: L.divIcon({ className: "", html: `<div class="stop-num" style="--c:${c}">${s.order}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }),
        }).bindPopup(`<b>باص ${r.bus_no} · توقف ${s.order}</b><br>الاستلام: <b>${s.pickup_time}</b><br>
            ${riderNotes.join("<br>")}<br><small>مدة الركوب ≈ ${Math.round(s.ride_min)} دقيقة</small>`)
          .addTo(routeLayer);
      });
    });
  }

  // ---------- export & print (only offered while the plan is current) ----------
  const mapLink = (p) => `https://maps.google.com/?q=${p.lat},${p.lng}`;

  $("#btn-export").addEventListener("click", () => {
    if (!planIsCurrent()) return;
    const d = state.result, { far, noSeat } = leftOut(d);
    const rows = [["الباص", "نوع الباص", "رقم التوقف", "وقت الاستلام", "الاسم", "طالب/معلم", "الصف",
      "استلام من المنزل", "مشي إلى الموقف (م)", "مدة الركوب (د)", "lat", "lng", "رابط الخريطة"]];
    // Children without a bus come first, so nobody misses them.
    for (const [list, reason] of [[noSeat, "بدون مقعد"], [far, "أبعد من أقصى مدة ركوب"]])
      for (const p of list) rows.push(["بدون باص", reason, "", "", p.name, "طالب", p.grade || "",
        p.door ? "نعم" : "لا", "", "", p.lat, p.lng, mapLink(p)]);
    for (const t of d.teachers_not_picked.map(who))
      rows.push(["بدون باص", "خارج الخطة", "", "", t.name, "معلم", "", "", "", "", t.lat, t.lng, mapLink(t)]);
    for (const r of d.routes) {
      for (const s of r.stops) for (const p of s.people)
        rows.push([r.bus_no, r.bus_type, s.order, s.pickup_time, who(p).name, p.type === "teacher" ? "معلم" : "طالب", who(p).grade || "",
          p.door ? "نعم" : "لا", p.walk_m ? Math.round(p.walk_m) : "", Math.round(s.ride_min), s.lat, s.lng, mapLink(s)]);
      rows.push([r.bus_no, r.bus_type, "", r.arrive_school, ARRIVAL_ROW, "", "", "", "", "", "", "", ""]);
    }
    downloadCsv("خطة_الباصات.csv", rows);
  });

  $("#btn-print").addEventListener("click", () => {
    if (!planIsCurrent()) return;
    const w = window.open("", "_blank");
    if (!w) return notify("منع المتصفح فتح صفحة الطباعة. اسمح بالنوافذ المنبثقة لهذا الموقع ثم حاول مرة أخرى.");
    const d = state.result, { far, noSeat } = leftOut(d), missing = [...noSeat, ...far];
    const cover = missing.length ? `
      <section class="sheet">
        <h1>${esc(schoolOf(d)?.name || "")} — طلاب بدون باص (${missing.length})</h1>
        <p><b>ورقة للمنسّق.</b> هؤلاء الطلاب ليسوا في أي ورقة من أوراق السائقين.</p>
        <table><thead><tr><th>الاسم</th><th>الصف</th><th>السبب</th><th>الموقع</th></tr></thead><tbody>
        ${missing.map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.grade || "")}</td>
          <td>${p.minutes === undefined ? "لا يوجد مقعد" : `أبعد من أقصى مدة ركوب (${Math.round(p.minutes)} د)`}</td>
          <td class="ll">${p.lat}, ${p.lng}</td></tr>`).join("")}
        </tbody></table>
      </section>` : "";
    const sheets = d.routes.map((r) => `
      <section class="sheet">
        <h1>${esc(schoolOf(d)?.name || "")} — باص ${r.bus_no} (${esc(r.bus_type)})</h1>
        <p>أول استلام: <b>${r.first_pickup}</b> · الوصول للمدرسة: <b>${r.arrive_school}</b> · الركاب: ${r.seats_used}/${r.capacity}</p>
        <table><thead><tr><th>#</th><th>الوقت</th><th>الركاب</th><th>الموقع</th><th>✓</th></tr></thead><tbody>
        ${r.stops.map((s) => `<tr><td>${s.order}</td><td><b>${s.pickup_time}</b></td>
          <td>${s.people.map((p) => `${esc(who(p).name)}${p.door ? ' <b>استلام من المنزل</b>' : ""}${p.walk_m ? ` <small>يمشي ${Math.round(p.walk_m)} م إلى الموقف</small>` : ""}`).join("، ")}</td>
          <td class="ll">${s.lat}, ${s.lng}</td><td class="chk"></td></tr>`).join("")}
        <tr><td>🏫</td><td><b>${r.arrive_school}</b></td><td colspan="3">${ARRIVAL_ROW}</td></tr>
        </tbody></table>
      </section>`).join("");
    w.document.write(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>أوراق السائقين</title>
      <style>body{font-family:"IBM Plex Sans Arabic",Tahoma,sans-serif;margin:1.5cm}h1{font-size:18px}
      table{width:100%;border-collapse:collapse;font-size:13px}th,td{border:1px solid #999;padding:5px;text-align:right}
      .ll{direction:ltr;font-size:11px;color:#555}.chk{width:30px}.sheet{page-break-after:always}</style></head>
      <body>${cover}${sheets}<script>window.print()<\/script></body></html>`);
    w.document.close();
  });

  // ---------- init ----------
  adopt(readSaved());
  showTab("data");
  refresh();
  decorateHelp();
  if (state.people.length || state.school) fitAll();
})();
