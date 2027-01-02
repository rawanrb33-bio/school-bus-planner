/* School bus route planner – browser side.
 * All data lives in the browser (localStorage). The server only computes routes:
 * it gets ids and locations, never names or what families wrote about their home.
 */
(() => {
  "use strict";

  const { MESSAGE_START, compareLists, normalizeArabic, positionIn, readFile, readText } = window.BusImport;
  const { $, esc, api, post, decorateHelp, fullPosition, whereAmI, placeSearch, streetMap, copyText } = window.BusPage;
  const { count, driverSheets, homeWords, placeWords, planRows, riderWords } = window.BusSheets;
  const STORE_KEY = "busplanner.v1";
  const MAX_PEOPLE = 1000; // same as MAX_PEOPLE in planner/solver.py
  const BIG_LIST = 300; // more people than this get a longer search, which can save a bus on a slow server
  const BIG_LIST_SECONDS = 20; // static/index.html mentions both numbers
  const UNDO_STEPS = 20;
  const COLORS = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#42d4f4",
    "#f032e6", "#9a6324", "#469990", "#800000", "#808000", "#000075", "#bfef45", "#a9a9a9"];
  const SETTING_IDS = ["bell_time", "arrive_before_min", "max_ride_min", "wait_min", "teacher_mode",
    "teacher_detour_min", "avg_speed_kmh", "walking_distance_m", "time_limit_sec"];
  const DEFAULT_BUSES = [{ name: "باص كبير", capacity: 26, count: 4 }, { name: "باص صغير", capacity: 14, count: 3 }];
  const TYPE_NAMES = { school: "المدرسة", student: "طالب", teacher: "معلم" };
  const DETAILS = ["grade", "house", "place", "area", "door"]; // what we may know about a person besides the name and position

  // ---------- state ----------
  let state = cleanState(null);
  let past = []; // earlier versions of `state`, newest last, for undo
  let mapMode = "none"; // none | move | school | student | teacher
  let nextId = 1;
  let chosenId = null; // the person last clicked in the list
  let placing = null; // the id of the person whose home the next click on the map sets
  let shownBus = null; // the number in `result.routes` of the only bus on the map, or null for all
  let solving = false;

  function placed(p) {
    const near = (v, top) => typeof v === "number" && Math.abs(v) <= top; // false for NaN
    return !!p && near(p.lat, 90) && near(p.lng, 180);
  }

  /* Keep only what is usable, so a damaged save or backup can't break the app. A person whose
   * position is missing stays on the list: every child entered must get a seat. */
  function cleanState(raw) {
    const s = raw && typeof raw === "object" ? raw : {};
    const ids = new Set();
    return {
      school: placed(s.school) ? s.school : null,
      people: (Array.isArray(s.people) ? s.people : [])
        .filter((p) => p && ["student", "teacher"].includes(p.type) && p.id && !ids.has(p.id) && ids.add(p.id))
        .map((p) => {
          const { lat, lng, ...rest } = p;
          return { ...rest, name: String(p.name || TYPE_NAMES[p.type]), ...(placed(p) && { lat, lng }), door: p.type === "student" && p.door === true };
        }),
      buses: (Array.isArray(s.buses) ? s.buses : DEFAULT_BUSES)
        .map((b) => ({ name: String(b?.name ?? "باص"), capacity: Number(b?.capacity) || 0, count: Number(b?.count) || 0 })),
      settings: (() => {
        const settings = { ...(s.settings || {}) };
        if (settings.walking_distance_m == null && settings.merge_radius_m != null)
          settings.walking_distance_m = settings.merge_radius_m;
        for (const old of ["merge_radius_m", "road_factor", "stop_dwell_sec"]) delete settings[old];
        return settings;
      })(),
      phone: String(s.phone || ""), // where the families' messages go
      // Plans made before every bus had a teacher can't be shown any more.
      result: s.result?.summary && "missing_buses" in s.result.summary && Array.isArray(s.result.routes) ? s.result : null,
    };
  }

  function adopt(next) {
    state = next;
    shownBus = null;
    nextId = 1 + Math.max(0, ...state.people.map((p) => parseInt(String(p.id).replace(/\D/g, ""), 10) || 0));
  }
  const newId = (type) => (type === "teacher" ? "t" : "s") + nextId++;
  const find = (id) => state.people.find((p) => p.id === id);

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
    state.people.map((p) => [p.id, p.type, p.lat, p.lng, p.door === true]),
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

  /* Asks a question with one or two answers. Gives "main", "other" or "" when cancelled. */
  async function askChoice(title, facts, notes, { main, other }, preview = []) {
    $("#choice-title").textContent = title;
    $("#choice-text").innerHTML = `<p>${facts.map(esc).join("<br>")}</p>` +
      (preview.length ? `<ul class="preview">${preview.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : "") +
      (notes.length ? `<ul class="warn">${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : "");
    for (const [id, label] of [["#choice-main", main], ["#choice-other", other]]) {
      $(id).hidden = !label; $(id).textContent = label || "";
    }
    const answer = await openDialog($("#choice-dialog"));
    return answer === "cancel" ? "" : answer;
  }

  // ---------- after a change ----------
  /* Marks a plan as old as soon as its data or settings change, and current again after an undo. */
  function updatePlanState() {
    const stale = !!state.result && !planIsCurrent();
    $("#results").classList.toggle("stale", stale);
    $("#stale-note").hidden = !stale;
    document.querySelectorAll("#btn-export, #btn-print, [data-print]").forEach((b) => { b.disabled = stale; });
    for (const pane of ["routes", "stops"]) map.getPane(pane).classList.toggle("stale", stale);
    $("#btn-undo").disabled = !past.length;
    if (!solving) setStatus(stale ? "تغيّرت البيانات أو الإعدادات. أعد الحساب لتحديث الخطة." : "");
  }
  function peopleChanged() { drawPins(); renderPeople(); renderBusTotal(); updatePlanState(); save(); }
  /* Redraws everything. It doesn't save, so tabs that follow each other can't loop. */
  function refresh() {
    if (placing && (!find(placing) || placed(find(placing)))) stopPlacing();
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
  const map = streetMap("map", [32.25, 35.88], 9);
  map.createPane("routes").style.zIndex = 450;
  map.createPane("stops").style.zIndex = 590;
  const pinLayer = L.layerGroup().addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const foundLayer = L.layerGroup().addTo(map); // what the search found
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
    const riding = shownBus === null ? null : new Set(state.result.routes[shownBus].stops.flatMap((s) => s.people.map((p) => p.id)));
    if (state.school) {
      L.marker([state.school.lat, state.school.lng], { icon: schoolIcon, draggable: movable, zIndexOffset: 1000 })
        .bindTooltip(esc(state.school.name || TYPE_NAMES.school))
        .on("dragend", (e) => movePins([state.school], e.target.getLatLng()))
        .addTo(pinLayer);
    }
    const spots = new Map(); // people by location
    const label = (p) => `${esc(p.name)}${p.grade ? " · صف " + esc(p.grade) : ""}${p.door ? " · استلام من المنزل" : ""}`;
    for (const p of state.people) {
      if (!placed(p) || (riding && !riding.has(p.id))) continue;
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

  /* Shows all these points, clear of the search field above them and the legend below. */
  function fit(points, maxZoom) {
    const { y } = map.getSize(), above = shownBus !== null && y > 400 ? 104 : 64; // a small map shows one of the two fields
    if (points.length) map.fitBounds(points, { paddingTopLeft: [30, Math.min(above, y * .36)], paddingBottomRight: [30, Math.min(54, y * .2)], maxZoom });
  }
  function fitAll() {
    fit([...state.people, state.school].filter(placed).map((p) => [p.lat, p.lng]), 15);
  }

  const search = placeSearch($("#map-search"), $("#map-found"), {
    near: () => state.school || map.getCenter(),
    found: (at) => {
      foundLayer.clearLayers();
      if (at.kind === "link" && placing) return putAt(placing, at);
      map.setView([at.lat, at.lng], { area: 15, street: 16 }[at.kind] || 17);
      L.circleMarker([at.lat, at.lng], { radius: 16, color: "#0f766e", weight: 3, fill: false, dashArray: "5 5", interactive: false }).addTo(foundLayer);
      if (at.kind === "link" && ["student", "teacher"].includes(mapMode)) addPerson({ type: mapMode, lat: at.lat, lng: at.lng });
    },
  });

  // ---------- adding and editing people ----------

  /* Opens the small form. Gives the details, with `at` when a link was pasted and `more` when
   * a brother or sister comes next. Gives null if the user cancels. */
  let pasted = null; // the position in the link field of the form
  async function askDetails(title, p) {
    const f = $("#person-form").elements, field = (k) => f.namedItem(k);
    $("#person-title").textContent = title;
    $("#person-more").hidden = $("#btn-sibling").hidden = p.type === "school";
    for (const k of ["name", "grade", "house", "place", "area"]) field(k).value = p[k] || "";
    field("type").value = p.type === "teacher" ? "teacher" : "student";
    field("door").checked = p.door === true;
    field("link").value = "";
    field("link").placeholder = placed(p) ? "محدّد ✓ · لتغييره الصق رابطًا هنا" : "غير محدّد · الصق رابط خرائط Google، أو حدّده على الخريطة بعد الحفظ";
    $("#link-error").hidden = true;
    pasted = null;
    showTypeFields();
    const closed = openDialog($("#person-dialog"));
    field("name").focus();
    if (p.sibling) field("name").setSelectionRange(0, 0); else field("name").select();
    const answer = await closed;
    if (answer !== "save" && answer !== "sibling") return null;
    const type = p.type === "school" ? "school" : field("type").value, text = (k) => field(k).value.trim();
    return { type, name: text("name") || TYPE_NAMES[type], grade: type === "student" ? text("grade") : "", house: text("house"), place: text("place"), area: text("area"),
      door: type === "student" && field("door").checked, at: pasted, more: answer === "sibling" };
  }
  function showTypeFields() {
    const student = $("#person-form").elements.namedItem("type").value === "student";
    $("#door-wrap").hidden = $("#grade-wrap").hidden = !student;
  }
  $("#person-form").elements.namedItem("type").addEventListener("change", showTypeFields);
  // The form stays open until a link in it has been understood.
  $("#person-form").addEventListener("submit", async (e) => {
    const answer = e.submitter?.value || "save", field = e.target.elements.namedItem("link");
    if (answer === "cancel" || !field.value.trim()) return;
    e.preventDefault();
    try {
      pasted = await fullPosition(positionIn(field.value));
      if (!pasted) throw new Error("لم نجد موقعًا في هذا النص. الصق رابطًا من خرائط Google.");
      $("#person-dialog").close(answer);
    } catch (err) {
      $("#link-error").textContent = err.message; $("#link-error").hidden = false;
      field.focus();
    }
  });

  function setDetails(p, got) {
    p.type = got.type; p.name = got.name;
    for (const k of DETAILS) { if (got[k]) p[k] = got[k]; else delete p[k]; }
    if (got.at) { p.lat = got.at.lat; p.lng = got.at.lng; delete p.link; }
  }
  /* A new child in the home of `p`. Only the first name and the grade are still to be written. */
  const siblingOf = ({ id, link, grade, name, ...home }) => ({ ...home, ...(link && { link }), type: "student", sibling: true, name: name.includes(" ") ? " " + name.split(" ").at(-1) : "" });

  /* Asks who lives at `start` ({ type, lat, lng, ... }) and adds them, with brothers and sisters. */
  async function addPerson(start) {
    for (let next = start; next;) {
      if (state.people.length >= MAX_PEOPLE) return notify(`وصلت إلى الحد الأقصى: ${MAX_PEOPLE} شخص.`);
      const got = await askDetails(next.sibling ? "إضافة أخ أو أخت من المنزل نفسه" : next.type === "teacher" ? "إضافة معلم/ة" : "إضافة طالب", next);
      if (!got) return;
      remember();
      const p = { id: newId(got.type), ...(placed(next) && { lat: next.lat, lng: next.lng }), ...(next.link && { link: next.link }) };
      setDetails(p, got);
      state.people.push(p);
      peopleChanged();
      notify(`تمت إضافة ${p.name}.${placed(p) ? "" : " بقي أن تحدّد موقعه."}`, true);
      next = got.more ? siblingOf(p) : null;
    }
  }

  async function editPin(id) {
    const now = () => (id === "school" ? state.school : find(id));
    const before = now();
    if (!before) return;
    const got = await askDetails("تعديل البيانات", id === "school" ? { ...before, type: "school" } : before);
    if (!got || !now()) return;
    remember();
    const pin = now(); // looked up again: another tab may have changed the list meanwhile
    if (id === "school") {
      pin.name = got.name;
      return peopleChanged();
    }
    const here = state.people.filter((x) => x === pin || (placed(pin) && x.lat === pin.lat && x.lng === pin.lng));
    // The home is described in the same words for everybody who lives there.
    const family = addressOf(got) === addressOf(pin) ? [] : here.filter((x) => x !== pin && addressOf(x) === addressOf(pin));
    for (const x of family) setDetails(x, { ...x, house: got.house, place: got.place, area: got.area });
    if (family.length) notify(`تغيّر وصف المنزل أيضًا عند ${family.map((x) => x.name).join(" و")}.`, true);
    setDetails(pin, { ...got, at: placed(pin) ? null : got.at });
    peopleChanged(); renderResults(); drawRoutes();
    chosenId = id;
    if (got.at && here.length && placed(pin) && (pin.lat !== got.at.lat || pin.lng !== got.at.lng)) await moveSpot(here, got.at);
    if (got.more && find(id)) addPerson(siblingOf(find(id)));
  }

  map.on("click", async (e) => {
    const at = { lat: +e.latlng.lat.toFixed(6), lng: +e.latlng.lng.toFixed(6) };
    if (placing) return putAt(placing, at);
    if (!TYPE_NAMES[mapMode]) return;
    foundLayer.clearLayers();
    if (mapMode !== "school") return addPerson({ type: mapMode, ...at });
    const got = await askDetails("المدرسة", { type: "school", name: state.school?.name || "مدرستي" });
    if (!got) return;
    remember();
    state.school = { name: got.name, ...at };
    peopleChanged();
  });

  function setMapMode(mode) {
    mapMode = mode;
    document.querySelectorAll("#map-mode button").forEach((x) => {
      x.classList.toggle("active", x.dataset.mode === mode); x.setAttribute("aria-pressed", x.dataset.mode === mode);
    });
    $(".mapwrap").classList.toggle("adding", !!TYPE_NAMES[mode] || !!placing);
    drawPins();
  }
  $("#map-mode").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (placing) stopPlacing();
    setMapMode(b.dataset.mode);
  });

  $("#btn-here").addEventListener("click", async () => {
    notify("جارِ تحديد موقعك…");
    try {
      const at = await whereAmI();
      $("#toast").hidden = true;
      map.setView([at.lat, at.lng], 17);
      if (at.metres > 60) notify(`الموقع تقريبي (بفارق نحو ${at.metres} م). راجع مكان الدبوس بعد الحفظ، ويمكنك نقله.`);
      addPerson({ type: "student", lat: at.lat, lng: at.lng });
    } catch (err) { notify(err.message); }
  });

  // ---------- placing the people who have no position yet, one after the other ----------

  const unplaced = () => state.people.filter((p) => !placed(p));
  const addressOf = (p) => [p.area, homeWords(p)].filter(Boolean).join(" · ");

  function startPlacing(id) {
    const p = find(id);
    if (!p) return stopPlacing();
    placing = id;
    setMapMode("none");
    search.clear();
    foundLayer.clearLayers();
    $("#placing").hidden = false;
    document.body.classList.add("is-placing");
    $("#placing-name").textContent = `أين منزل ${p.name}؟`;
    $("#placing-info").textContent = [p.grade && `صف ${p.grade}`, addressOf(p)].filter(Boolean).join(" · ");
    $("#placing-hint").innerHTML = p.link ? `<a href="${esc(p.link)}" target="_blank" rel="noopener">افتح رابط الأهل</a> لترى المكان، ثم انقر عليه في هذه الخريطة.`
      : `انقر على المنزل في الخريطة، أو ابحث أولًا عن الشارع أو الحي. (بقي ${unplaced().length})`;
    $("#placing-skip").hidden = unplaced().length < 2;
    if (p.area) showArea(p);
  }
  async function showArea(p) {
    const { lat, lng } = state.school || map.getCenter();
    const found = await api("/api/places?" + new URLSearchParams({ q: p.area, lat, lng })).catch(() => []);
    const area = found.find((x) => x.kind === "area" && x.km < 40) || found.find((x) => x.km < 40);
    if (area && placing === p.id) map.setView([area.lat, area.lng], 15);
  }
  function stopPlacing() {
    placing = null;
    $("#placing").hidden = true;
    document.body.classList.remove("is-placing");
    setMapMode(mapMode);
  }
  /* The next person without a position, after this one on the list. */
  function nextUnplaced(id) {
    const at = state.people.findIndex((p) => p.id === id);
    return [...state.people.slice(at + 1), ...state.people.slice(0, at)].find((p) => !placed(p));
  }
  function putAt(id, { lat, lng }) {
    const p = find(id);
    if (!p) return stopPlacing();
    remember();
    // Brothers and sisters whose home is described in the same words live there too.
    const family = (x) => normalizeArabic(x.name).split(" ").at(-1), home = (x) => normalizeArabic([x.area, x.house, x.place].join("|"));
    const together = [p, ...unplaced().filter((x) => x !== p && (p.house || p.place) && family(x) === family(p) && home(x) === home(p))];
    for (const x of together) { x.lat = +lat.toFixed(6); x.lng = +lng.toFixed(6); delete x.link; }
    peopleChanged();
    const next = nextUnplaced(id);
    notify(`تم تحديد موقع ${together.map((x) => x.name).join(" و")}.${next ? "" : " اكتملت كل المواقع."}`, true);
    if (next) startPlacing(next.id); else stopPlacing();
  }
  $("#btn-place").addEventListener("click", () => startPlacing(unplaced()[0]?.id));
  $("#placing-stop").addEventListener("click", stopPlacing);
  $("#placing-skip").addEventListener("click", () => startPlacing(nextUnplaced(placing)?.id));
  $("#placing-here").addEventListener("click", async () => {
    const id = placing;
    notify("جارِ تحديد موقعك…");
    try { const at = await whereAmI(); if (placing === id) { map.setView([at.lat, at.lng], 17); putAt(id, at); } }
    catch (err) { notify(err.message); }
  });

  // ---------- people list ----------
  function renderPeople() {
    const q = normalizeArabic($("#people-filter").value);
    const nS = countOf(state.people, "student"), lost = unplaced();
    $("#people-count").textContent = `(${nS} طالب · ${state.people.length - nS} معلم)`;
    $("#unplaced").hidden = !lost.length;
    $("#unplaced-text").textContent = `📍 بدون موقع: ${count(lost.length, "person")}.`;
    const edit = (id, name) => `<button class="icon" data-edit="${id}" title="تعديل" aria-label="تعديل ${esc(name)}">✎</button>`;
    const rows = [...lost, ...state.people.filter(placed)]
      .filter((p) => !q || normalizeArabic([p.name, p.grade, p.area, p.house, p.place].join(" ")).includes(q))
      .map((p) => `<li><i class="dot ${p.type}"></i>
        <button class="name" data-go="${esc(p.id)}">${esc(p.name)}${p.grade ? ` <small class="muted">صف ${esc(p.grade)}</small>` : ""}${p.door ? ' <small class="door-tag">استلام من المنزل</small>' : ""}<small class="muted home">${esc(addressOf(p))}</small></button>
        ${placed(p) ? "" : `<button class="place-now" data-place="${esc(p.id)}">📍 حدّد الموقع</button>`}
        ${edit(esc(p.id), p.name)}
        <button class="icon del" data-del="${esc(p.id)}" title="حذف" aria-label="حذف ${esc(p.name)}">✕</button></li>`);
    const school = state.school ? `<li><i class="dot school"></i><button class="name" data-go="school"><b>${esc(state.school.name)}</b></button>${edit("school", state.school.name)}</li>` : "";
    $("#people-list").innerHTML = school + rows.join("");
  }

  $("#people-list").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.edit) return editPin(b.dataset.edit);
    if (b.dataset.place) return startPlacing(b.dataset.place);
    if (b.dataset.del) {
      const p = find(b.dataset.del);
      if (!p) return;
      remember();
      state.people = state.people.filter((x) => x !== p);
      if (placing === p.id) stopPlacing();
      peopleChanged();
      return notify(`تم حذف ${p.name}.`, true);
    }
    chosenId = b.dataset.go;
    if (b.dataset.go === "school") return map.setView([state.school.lat, state.school.lng], 15);
    const p = find(b.dataset.go);
    if (!p) return;
    if (!placed(p)) return startPlacing(p.id);
    map.setView([p.lat, p.lng], 16); markers.get(p.id)?.openTooltip();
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

  const busCount = (buses) => buses.reduce((n, b) => n + b.count, 0);
  const childSeats = (buses) => buses.reduce((n, b) => n + Math.max(0, b.capacity - 1) * b.count, 0); // the other seat is the teacher's
  function renderBusTotal() {
    const seats = childSeats(state.buses), missing = countOf(state.people, "student") - seats;
    $("#seat-total").textContent = `المجموع: ${count(busCount(state.buses), "bus")}، فيها ${seats} مقعدًا للطلاب بعد حجز مقعد للمعلم/ة في كل باص. ` +
      (missing > 0 ? `⚠️ المقاعد أقل من عدد الطلاب. الناقص: ${missing} على الأقل. ستخبرك الخطة كم باصًا ينقصك.` : "سيقترح التطبيق أقل عدد ممكن منها.");
    $("#seat-total").classList.toggle("short", missing > 0);
  }
  function renderBuses() {
    $("#bus-rows").innerHTML = state.buses.map((b, i) => `<tr>
      <td><input data-i="${i}" data-k="name" maxlength="40" aria-label="نوع الباص" value="${esc(b.name)}"></td>
      <td><input data-i="${i}" data-k="capacity" type="number" required min="2" max="80" aria-label="عدد المقاعد" value="${b.capacity}"></td>
      <td><input data-i="${i}" data-k="count" type="number" required min="0" max="100" aria-label="عدد الباصات" value="${b.count}"></td>
      <td><button class="btn small danger" data-rm="${i}" aria-label="حذف ${esc(b.name)}">✕</button></td></tr>`).join("");
    renderBusTotal();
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
    if (name !== "results" && shownBus !== null) showBus(null);
  }
  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));

  // ---------- demo, clear ----------
  /* About as many buses as a school of this size needs when each of them waits at every stop. */
  const busesFor = (students) => 3 + students / 13;

  /* The same buses, or more of each kind when they are too few for a made-up school of this size. */
  function enoughBuses(buses, students) {
    if (!childSeats(buses)) buses = DEFAULT_BUSES;
    const times = Math.max(busesFor(students) / busCount(buses), 1.2 * students / childSeats(buses));
    return times > 1.1 ? buses.map((b) => ({ ...b, count: Math.min(100, Math.ceil(b.count * times)) })) : buses;
  }
  // Every bus needs a teacher, so the number of made-up teachers follows the number of students.
  $("#demo-students").addEventListener("input", (e) => {
    if (e.target.checkValidity()) $("#demo-teachers").value = Math.min(100, Math.ceil(busesFor(+e.target.value)) + 1);
  });
  $("#btn-demo").addEventListener("click", async () => {
    if (![$("#demo-students"), $("#demo-teachers")].map(checkField).every(Boolean)) return;
    if (state.people.length && !confirm("سيتم استبدال القائمة الحالية ببيانات وهمية. متابعة؟")) return;
    const q = new URLSearchParams({ city: $("#demo-city").value, students: $("#demo-students").value, teachers: $("#demo-teachers").value });
    try {
      const d = await api("/api/demo?" + q);
      const before = state.buses, buses = enoughBuses(before, countOf(d.people, "student"));
      remember();
      adopt({ ...state, school: d.school, people: d.people, buses, result: null });
      refresh(); save(); fitAll();
      if (buses !== before)
        notify(`زدنا عدد الباصات إلى ${busCount(buses)} لتكفي هذه المدرسة الوهمية. يمكنك تغييره في «الإعدادات والباصات».`);
    } catch (err) { notify(err.message); }
  });
  $("#btn-clear").addEventListener("click", () => {
    if (!confirm("مسح المدرسة وجميع الطلاب والمعلمين؟")) return;
    remember();
    adopt({ ...state, school: null, people: [], result: null });
    refresh(); save();
    notify("تم مسح القائمة.", true);
  });

  // ---------- files ----------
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

  $("#btn-csv-template").addEventListener("click", () => downloadCsv("نموذج_القائمة.csv", [
    ["النوع", "الاسم", "الصف", "المنطقة", "رقم البناية", "وصف المكان", "الموقع (رابط خرائط Google، إن وُجد)", "استلام من المنزل"],
    ["طالب", "طالب تجريبي", "3", "الحي الشرقي", "12", "بناية حجر أبيض، الطابق الثاني", "https://maps.google.com/?q=32.552,35.872", "نعم"],
    ["طالب", "طالبة تجريبية", "4", "حي النزهة", "", "بيت مستقل، بوابة زرقاء", "", "لا"],
    ["معلم", "معلمة تجريبية", "", "حي الروضة", "7", "مقابل البقالة", "", ""],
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
    try { got = await readFile(await file.arrayBuffer()); } catch (_) { got = { error: "تعذّرت قراءة الملف." }; }
    e.target.value = ""; // so the same file can be chosen again after fixing it
    if (got.error) return notify(got.error);
    if (got.backup) return restoreBackup(got.backup);
    return importList(got);
  });

  const countOf = (people, type) => people.filter((p) => p.type === type).length;
  const headcount = (people) => `الطلاب: ${countOf(people, "student")} · المعلمون: ${countOf(people, "teacher")}`;
  const lineList = (lines) => lines.slice(0, 12).join("، ") + (lines.length > 12 ? "…" : "");

  /* Shows what was understood, and then adds new people and completes the ones already there. */
  async function importList(got, canReplace = true) {
    const { fresh, updates, same } = compareLists(got.people, state.people);
    if (!fresh.length && !updates.length && !got.school) return notify(same ? "كل من في هذه القائمة موجودون عندك، ولم يتغيّر شيء." : "لا يوجد أحد في هذه القائمة.");
    const hasPlace = (p) => placed(p) || p.short;
    const noPlace = fresh.filter((p) => !hasPlace(p)).length + updates.filter((u) => !hasPlace(u.p) && !placed(find(u.id))).length;
    const facts = [headcount(got.people)];
    if (got.school) facts.push(`المدرسة: ${got.school.name}`);
    if (updates.length || same) facts.push(`جدد: ${fresh.length} · تكتمل أو تتغيّر بياناتهم: ${updates.length} · موجودون كما هم: ${same}`);
    const preview = [...updates, ...fresh.map((p) => ({ p }))].slice(0, 5).map(({ was, p }) =>
      [was && was !== p.name ? `${was} (في الرسالة: ${p.name})` : p.name, p.grade && `صف ${p.grade}`, addressOf(p), hasPlace(p) && "📍"].filter(Boolean).join(" · "));
    if (fresh.length + updates.length > preview.length) preview.push("…");
    const notes = [];
    if (noPlace) notes.push(`بدون موقع: ${noPlace}. نضيفهم الآن، ثم تحدّد مواقعهم على الخريطة واحدًا بعد الآخر.`);
    if (got.badPlaceLines.length) notes.push(`مواقع غير مفهومة (${got.badPlaceLines.length}). أرقام الأسطر: ${lineList(got.badPlaceLines)}`);
    if (got.farLines.length) notes.push(`مواقع خارج الأردن، راجعها بعد الإضافة (${got.farLines.length}). أرقام الأسطر: ${lineList(got.farLines)}`);
    if (got.swapped) notes.push(`أسطر كان فيها خط العرض مكان خط الطول، وصحّحناها: ${got.swapped}`);
    if (got.unknownType) notes.push(`أسطر نوعها غير معروف، وستُضاف كطلاب: ${got.unknownType}`);
    if (got.unknownDoor) notes.push(`قيم «استلام من المنزل» غير مفهومة، اعتبرناها «لا»: ${got.unknownDoor}`);
    if (got.ignored) notes.push(`رسائل ليس فيها موقع أو اسم طالب، وتجاهلناها: ${got.ignored}`);
    if (got.school && state.school) notes.push("سيتغيّر موقع المدرسة إلى الموقع الموجود في الملف.");
    const canAdd = state.people.length + fresh.length <= MAX_PEOPLE;
    if (!canAdd) notes.push(`لا يمكن الإضافة: سيتجاوز العدد الحد الأقصى (${MAX_PEOPLE} شخص).`);

    const choice = await askChoice("هل هذا صحيح؟", facts, notes, {
      main: canAdd && (fresh.length || !updates.length ? "نعم، أضف إلى القائمة" : "نعم، أكمل البيانات"),
      other: canReplace && state.people.length && got.people.length && got.people.length <= MAX_PEOPLE && "استبدال القائمة الحالية",
    }, preview);
    if (!choice) return;
    await openShortLinks(got.people);
    // Looked up again: another tab may have changed the list meanwhile.
    const now = compareLists(got.people, choice === "other" ? [] : state.people);
    remember();
    if (choice === "other") state.people = [];
    for (const { id, p } of now.updates) {
      const { name, type, ...news } = p;
      Object.assign(find(id), news);
      if (placed(p)) delete find(id).link;
    }
    state.people.push(...now.fresh.map((p) => ({ ...p, id: newId(p.type) })));
    if (got.school) state.school = got.school;
    if (shownBus !== null) showBus(null);
    refresh(); save(); fitAll();
    notify(`تم. ${headcount(got.people)}.` + (unplaced().length ? ` بدون موقع حتى الآن: ${unplaced().length}.` : ""), true);
  }

  /* Short Google Maps links have to be opened to know the position. If that fails, the link
   * stays with the person, so that the teacher can open it while placing the home. */
  async function openShortLinks(people) {
    const todo = people.filter((p) => p.short), all = todo.length;
    const worker = async () => {
      for (let p; (p = todo.pop());) {
        notify(`جارِ فتح روابط خرائط Google… بقي ${todo.length + 1} من ${all}`);
        try { const { lat, lng } = await fullPosition({ short: p.short }); Object.assign(p, { lat, lng }); }
        catch (_) { p.link = p.short; }
        delete p.short;
      }
    };
    await Promise.all([1, 2, 3, 4].map(worker));
  }

  async function restoreBackup(raw) {
    const next = cleanState(raw);
    const saved = new Date(raw.saved_at);
    const facts = [headcount(next.people), `أنواع الباصات: ${next.buses.length}`];
    if (!isNaN(saved)) facts.unshift(`تاريخ الحفظ: ${saved.toLocaleDateString("en-GB")}`);
    const lost = raw.people.length - next.people.length;
    const choice = await askChoice("نسخة احتياطية", facts,
      [...(lost ? [`أشخاص بياناتهم تالفة، ولن يُستعادوا: ${lost}`] : []), "الاستعادة تضع هذه النسخة محل كل البيانات والإعدادات الحالية."],
      { main: "استعادة هذه النسخة", other: state.people.length && next.people.length && "إضافة الأشخاص إلى قائمتي فقط" });
    if (!choice) return;
    if (choice === "other")
      return importList({ people: next.people.map(({ id, ...p }) => p), badPlaceLines: [], farLines: [] }, false);
    remember();
    adopt(next);
    refresh(); save(); fitAll();
    notify("تمت استعادة النسخة الاحتياطية.", true);
  }

  // ---------- pasting, and the link for the families ----------
  $("#btn-paste").addEventListener("click", async () => {
    $("#paste-text").value = "";
    if (await openDialog($("#paste-dialog")) !== "read") return;
    const got = readText($("#paste-text").value);
    if (got.error) return notify(got.error);
    if (!got.position) return importList(got, false);
    try {
      const at = await fullPosition(got.position);
      map.setView([at.lat, at.lng], 17);
      addPerson({ type: "student", lat: at.lat, lng: at.lng });
    } catch (err) { notify(err.message); }
  });
  $("#paste-example").addEventListener("click", () => {
    const { lat, lng } = state.school || { lat: 32.539, lng: 35.856 };
    const at = (north, east) => `https://maps.google.com/?q=${(lat + north).toFixed(5)},${(lng + east).toFixed(5)}`;
    $("#paste-text").value = [
      `[10:15 م، 02/01/2027] أم سلمى (مثال): ${MESSAGE_START}`, "الطالب: سلمى المثال", "الصف: 4", "الطالب: كرم المثال", "الصف: 1",
      "رقم البناية: 12", "وصف المكان: بناية حجر أبيض، الطابق الثاني", "استلام من المنزل: نعم", `الموقع: ${at(.011, .008)}`,
      `[10:22 م، 02/01/2027] أبو زين (مثال): ${MESSAGE_START}`, "الطالب: زين التجربة", "الصف: 7",
      "وصف المكان: بيت مستقل، بوابة زرقاء", `الموقع: ${at(-.009, .012)}`,
      `[10:30 م، 02/01/2027] أم ليان (مثال): الموقع: ${at(.006, -.012)}`,
    ].join("\n");
  });

  /* "0791234567" and "+962 79 123 4567" both become 962791234567, as WhatsApp links need. */
  const phoneOf = (text) => String(text).replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x0660).replace(/[^\d+]/g, "").replace(/^(\+|00)/, "").replace(/^0/, "962");
  function parentsLink() {
    const phone = phoneOf(state.phone), { name = "", lat, lng } = state.school || {};
    // Behind the # sign, so the browser doesn't send any of it to the server.
    return `${location.origin}/parents#` + new URLSearchParams({ ...(name && { s: name }), ...(phone && { w: phone }), ...(state.school && { at: `${lat.toFixed(3)},${lng.toFixed(3)}` }) });
  }
  function showParentsLink() { $("#parents-link").value = $("#parents-open").href = parentsLink(); }
  $("#btn-parents").addEventListener("click", () => {
    $("#parents-phone").value = state.phone;
    showParentsLink();
    openDialog($("#parents-dialog"));
  });
  $("#parents-phone").addEventListener("input", (e) => {
    const ok = !e.target.value.trim() || /^\d{9,15}$/.test(phoneOf(e.target.value));
    e.target.setCustomValidity(ok ? "" : "رقم غير صحيح");
    e.target.setAttribute("aria-invalid", !ok);
    state.phone = ok ? e.target.value.trim() : "";
    showParentsLink(); save();
  });
  $("#parents-copy").addEventListener("click", async () => {
    const text = `مرحبًا، نجهّز خطة باصات ${state.school?.name || "المدرسة"}. افتحوا هذا الرابط وأنتم في المنزل، وحدّدوا مكانه واكتبوا رقمه ووصفه، ثم أرسلوا لنا الرسالة التي تظهر لكم:\n${parentsLink()}`;
    if (await copyText(text)) return notify("تم نسخ الرسالة. الصقها الآن في واتساب.");
    $("#parents-link").select();
    notify("المتصفح لا يسمح بالنسخ. الرابط محدّد أمامك: انسخه بنفسك.");
  });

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
    if (unplaced().length) {
      showTab("data");
      $("#unplaced").scrollIntoView({ block: "center" });
      return setStatus(`حدّد المواقع الناقصة أولًا (${unplaced().length})، حتى يكون لكل طالب مقعد.`, true);
    }
    const inputs = signature();
    const people = Object.fromEntries(state.people.map((p) => [p.id, { ...p }]));
    const school = state.school && { ...state.school };
    const big = state.people.length > BIG_LIST;
    solving = true;
    $("#btn-solve").disabled = true;
    setStatus(big ? "جارِ البحث عن أفضل توزيع. القائمة كبيرة، وقد يستغرق ذلك نحو نصف دقيقة…"
      : `جارِ البحث عن أفضل توزيع (حتى ${state.settings.time_limit_sec} ثانية)…`);
    let problem = "";
    try {
      const plan = await post("/api/plan", {
        ...state.settings, buses: state.buses,
        time_limit_sec: Math.max(state.settings.time_limit_sec, big ? BIG_LIST_SECONDS : 0),
        school: school && { lat: school.lat, lng: school.lng },
        people: state.people.map(({ id, type, lat, lng, door }) => ({ id, type, lat, lng, ...(door && { door: true }) })), // names stay in the browser
      });
      if (inputs !== signature()) throw new Error("تغيّرت البيانات أثناء الحساب، فلم نعرض النتيجة. اضغط «احسب خطة الباصات» مرة أخرى.");
      state.result = { ...plan, inputs, who: people, school };
      shownBus = null;
      save();
      renderResults(); drawPins(); drawRoutes(); showTab("results"); fitAll();
    } catch (err) {
      const names = (err.ids || []).map((id) => people[id]?.name).filter(Boolean);
      problem = err.message + (names.length ? ` (${names.slice(0, 5).join("، ")}${names.length > 5 ? "…" : ""})` : "");
      if (names.length === 1) { $("#people-filter").value = names[0]; renderPeople(); showTab("data"); }
    }
    solving = false;
    $("#btn-solve").disabled = false;
    updatePlanState();
    if (problem) setStatus(problem, true);
  });

  // ---------- results ----------
  const color = (i) => COLORS[i % COLORS.length];
  /* The plan holds ids only. Use today's details, or the ones the person had when the plan was made. */
  const who = (p) => find(p.id) || state.result.who?.[p.id] || p;
  const schoolOf = (d) => d.school || state.school;

  /* A long list of names starts folded, so it doesn't bury the plan below it. `html` is ready to show. */
  function warning(title, names, advice = "", kind = "") {
    const long = names.length > 15;
    return `<div class="warn${kind}"><b>${title} (${names.length})${long ? "." : ":"}</b> ` +
      (long ? `${advice}<details><summary>عرض القائمة</summary>${names.join("، ")}</details>` : `${names.join("، ")}. ${advice}`) + "</div>";
  }

  function warningsFor(d) {
    const s = d.summary, w = [], fewer = "لتقليل العدد: زِد «أقصى مدة ركوب» أو «أقصى مشي إلى موقف مشترك» في الإعدادات.";
    if (s.missing_buses)
      w.push(`<div class="warn"><b>تحتاج المدرسة إلى ${count(s.missing_buses, "bus")} إضافة إلى ما لديها (${s.buses_available}).</b>
        لكل طالب مقعد في هذه الخطة، والباصات الناقصة مكتوب عليها «باص إضافي». ${fewer}
        <button id="btn-more-buses" class="btn small">أضفها إلى باصات المدرسة</button></div>`);
    if (s.buses_without_teacher)
      w.push(warning("باصات ينقصها معلم/ة", d.routes.filter((r) => !r.escort).map((r) => `باص ${r.bus_no}`),
        `أضف ${count(s.buses_without_teacher, "teacher")} على الأقل إلى القائمة ثم أعد الحساب. لا يتحرك باص فيه طلاب بدون معلم/ة.`));
    if (d.long_rides.length)
      w.push(warning(`طلاب رحلتهم أطول من الحد (${s.max_ride_min} دقيقة)`, d.long_rides.map((p) => `${esc(who(p).name)} (${Math.round(p.ride_min)} د)`),
        "لهم مقاعد في الخطة، لأن منازلهم أبعد من ذلك حتى برحلة مباشرة. راجع مواقعهم."));
    if (d.far_from_street.length)
      w.push(warning("مواقع بعيدة عن شارع مناسب للتوقف", d.far_from_street.map((home) =>
        `${home.ids.map((id) => esc(who({ id }).name)).join(" و")} (${Math.round(home.metres)} م)`),
        "راجع هذه المواقع؛ الخط المتقطع على الخريطة يوضح وصلة تقديرية إلى أقرب شارع."));
    const silent = d.routes.flatMap((r) => r.stops.filter((st) => !placeWords(st, who).typed).map((st) => `${esc(who({ id: st.home_of }).name)} (باص ${r.bus_no})`));
    if (silent.length)
      w.push(warning("منازل بدون رقم أو وصف", silent, "لن يجد السائق في ورقته إلا الشارع أو الحي. أضف الوصف من زر ✎ في القائمة؛ لا يحتاج ذلك إلى إعادة الحساب.", " info"));
    if (d.teachers_not_picked.length)
      w.push(warning("معلمون خارج الخطة", d.teachers_not_picked.map((p) => esc(who(p).name)), "", " info"));
    return w;
  }

  /* One person at a stop, ready to show. */
  function riderLine(p, st) {
    const { door, home } = riderWords(p, st, who), { name, grade } = who(p);
    return `${p.type === "teacher" ? "👩‍🏫 " : ""}${esc(name)}${grade ? ` <small>(${esc(grade)})</small>` : ""}${
      door ? ` <small class="door-tag">${door}</small>` : ""}${home ? ` <small class="walk-tag">${esc(home)}</small>` : ""}`;
  }

  function stopRow(st) {
    const { typed, around } = placeWords(st, who);
    return `<tr data-lat="${st.lat}" data-lng="${st.lng}"><td>${st.order}</td><td class="time">${st.pickup_time}<small>حتى ${st.leave_time}</small></td>
      <td class="who">${st.people.map((p) => riderLine(p, st)).join("<br>")}
        <div class="where">${typed ? `<b>${esc(typed)}</b><br>` : ""}${esc(around)}</div></td>
      <td>${Math.round(st.ride_min)} د</td></tr>`;
  }

  function renderResults() {
    const d = state.result;
    $("#results").hidden = !d; $("#results-empty").hidden = !!d;
    if (!d) return;
    const s = d.summary;
    $("#stats").innerHTML = [
      [s.buses_used, `باص مطلوب (لديك ${s.buses_available})`],
      [`${s.students_assigned}/${s.students_total}`, "طالب له مقعد"],
      [`${s.buses_used - s.buses_without_teacher}/${s.buses_used}`, "باص فيه معلم/ة"],
      [s.earliest_pickup, "أبكر وقت استلام طالب"],
      [s.arrive_school, `الوصول (الجرس ${s.bell_time})`],
      [`${Math.round(s.longest_ride_min)} د`, `أطول مدة ركوب (المتوسط ${Math.round(s.avg_ride_min)})`],
    ].map(([v, l]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join("");
    $("#warnings").innerHTML = warningsFor(d).join("");
    $("#plan-notes").innerHTML = d.notes.map((n) => `<div class="warn info">${esc(n)}</div>`).join("");
    $("#bus-cards").innerHTML = d.routes.map((r, i) => `
      <div class="card bus-card" style="--c:${color(i)}" data-bus="${i}">
        <header>
          <h3><button aria-expanded="false">باص ${r.bus_no} <span class="muted">· ${esc(r.bus_type)}</span></button>
            ${r.missing ? '<span class="tag">باص إضافي</span>' : ""}${r.escort ? "" : '<span class="tag">ينقصه معلم/ة</span>'}</h3>
          <div class="meta">${r.first_pickup} ← ${r.arrive_school}<br>${r.seats_used}/${r.capacity} مقعد · ${r.stops.length} توقف · ${r.distance_km} كم</div>
        </header>
        <div class="bar"><i style="width:${Math.round(100 * r.seats_used / r.capacity)}%"></i></div>
        <div class="body">
          <p class="escort">${r.escort ? `👩‍🏫 <b>${esc(who({ id: r.escort }).name)}</b> في الباص قبل أول طالب` : "⚠️ <b>لا يوجد معلم/ة لهذا الباص.</b> أضف معلمًا إلى القائمة ثم أعد الحساب."}</p>
          <table>
            <thead><tr><th>#</th><th>الوقت</th><th>الركاب والمكان</th><th>المدة</th></tr></thead>
            <tbody>${r.stops.map(stopRow).join("")}
              <tr class="school-row"><td>🏫</td><td class="time">${r.arrive_school}</td><td>الوصول إلى المدرسة</td><td></td></tr>
            </tbody>
          </table>
          <button class="btn small" data-print="${i}">طباعة ورقة هذا الباص</button>
        </div>
      </div>`).join("");
    markShownBus();
  }

  // ---------- one bus or all of them ----------

  function markShownBus() {
    document.querySelectorAll(".bus-card").forEach((card) => {
      const open = +card.dataset.bus === shownBus;
      card.classList.toggle("open", open);
      card.querySelector("header button").setAttribute("aria-expanded", open);
    });
    $("#one-bus").hidden = shownBus === null;
    if (shownBus !== null) $("#one-bus").textContent = `باص ${state.result.routes[shownBus].bus_no} فقط · عرض كل الباصات ✕`;
  }

  /* Shows one bus alone on the map, with its stops, riders and card. With null, all of them. */
  function showBus(i) {
    shownBus = i;
    map.closePopup();
    markShownBus(); drawRoutes(); drawPins();
    if (i === null) return fitAll();
    const r = state.result.routes[i], school = schoolOf(state.result);
    fit([...r.path, ...r.stops.map((s) => [s.lat, s.lng]), [school.lat, school.lng]]);
    document.querySelector(`.bus-card[data-bus="${i}"]`).scrollIntoView({ block: "start" });
  }
  $("#one-bus").addEventListener("click", () => showBus(null));
  /* A click on a route or on the button in a stop's bubble. */
  function pickBus(i) { showTab("results"); showBus(i); }
  $("#map").addEventListener("click", (e) => {
    const b = e.target.closest("[data-only]");
    if (b) pickBus(+b.dataset.only);
  }, true); // before the bubble, which keeps clicks to itself

  $("#bus-cards").addEventListener("click", (e) => {
    const print = e.target.closest("[data-print]");
    if (print) return printSheets([state.result.routes[+print.dataset.print]]);
    const tr = e.target.closest("tr[data-lat]");
    if (tr) return map.setView([+tr.dataset.lat, +tr.dataset.lng], 17);
    const card = e.target.closest(".bus-card");
    if (card && e.target.closest("header")) showBus(+card.dataset.bus === shownBus ? null : +card.dataset.bus);
  });

  /* The school gets the buses that the plan found missing. The plan stays as it is. */
  $("#warnings").addEventListener("click", (e) => {
    if (e.target.id !== "btn-more-buses" || !planIsCurrent()) return;
    remember();
    const d = state.result;
    for (const r of d.routes.filter((x) => x.missing)) {
      const kind = state.buses.find((b) => b.name === r.bus_type && b.capacity === r.capacity);
      if (kind && kind.count < 100) kind.count++; else state.buses.push({ name: r.bus_type, capacity: r.capacity, count: 1 });
      r.missing = false;
    }
    d.summary.buses_available += d.summary.missing_buses;
    d.summary.missing_buses = 0;
    d.inputs = signature();
    busesChanged(); renderResults();
    notify(`لدى المدرسة الآن ${count(busCount(state.buses), "bus")} في الإعدادات.`, true);
  });

  function drawRoutes() {
    routeLayer.clearLayers();
    const d = state.result; if (!d) return;
    const school = schoolOf(d);
    const { x, y } = map.getSize(); // style.css hides the search field on a small map while a bubble is open
    const bubble = { maxWidth: Math.min(300, x - 60), autoPanPaddingTopLeft: [10, y > 400 ? 96 : 8] };
    d.routes.forEach((r, i) => {
      if (shownBus !== null && shownBus !== i) return;
      const c = color(i), line = (points, style) => L.polyline(points, { pane: "routes", color: c, ...style }).addTo(routeLayer);
      const dashed = { weight: 2, opacity: 0.75, dashArray: "4 6" };
      line(r.path, { weight: 4, opacity: 0.85 }).bindTooltip(`باص ${r.bus_no}`)
        .on("click", () => { if (mapMode === "none" && !placing && shownBus !== i) pickBus(i); });
      for (const s of r.stops) if (Math.hypot(s.lat - s.road_lat, s.lng - s.road_lng) > 0.00002) line([[s.road_lat, s.road_lng], [s.lat, s.lng]], dashed);
      if (Math.hypot(school.lat - r.school_road_lat, school.lng - r.school_road_lng) > 0.00002)
        line([[r.school_road_lat, r.school_road_lng], [school.lat, school.lng]], dashed);
      for (const s of r.stops) {
        const { typed, around } = placeWords(s, who);
        L.marker([s.lat, s.lng], {
          pane: "stops",
          icon: L.divIcon({ className: "", html: `<div class="stop-num" style="--c:${c}">${s.order}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }),
        }).bindPopup(`<b>باص ${r.bus_no} · توقف ${s.order}</b><br>يصل <b>${s.pickup_time}</b> وينتظر حتى <b>${s.leave_time}</b><br>
            ${s.people.map((p) => riderLine(p, s)).join("<br>")}<br><small>${[typed, around].filter(Boolean).map(esc).join("<br>")}</small>
            ${shownBus === null ? `<br><button class="btn small" data-only="${i}">عرض هذا الباص فقط</button>` : ""}`, bubble)
          .addTo(routeLayer);
      }
    });
  }

  // ---------- export & print (only offered while the plan is current) ----------
  $("#btn-export").addEventListener("click", () => {
    if (planIsCurrent()) downloadCsv("خطة_الباصات.csv", planRows(state.result, who));
  });

  function printSheets(routes) {
    if (!planIsCurrent()) return;
    const w = window.open("", "_blank");
    if (!w) return notify("منع المتصفح فتح صفحة الطباعة. اسمح بالنوافذ المنبثقة لهذا الموقع ثم حاول مرة أخرى.");
    w.document.write(driverSheets(routes, { who, school: schoolOf(state.result)?.name || "", wait: state.settings.wait_min }));
    w.document.close();
    w.setTimeout(() => w.print(), 300); // after the page has been drawn
  }
  $("#btn-print").addEventListener("click", () => printSheets(state.result.routes));

  // ---------- init ----------
  decorateHelp();
  adopt(readSaved());
  showTab("data");
  refresh();
  fitAll();
})();
