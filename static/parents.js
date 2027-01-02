/* The page for families: it turns what they fill in into a WhatsApp message for the school.
 * The planner reads that message when the teacher pastes it. Nothing is saved or sent anywhere else.
 * The link holds the school's name (s), WhatsApp number (w) and position (at) behind the # sign. */
(() => {
  "use strict";

  const { homeMessage } = window.BusImport;
  const { $, esc, whereAmI, placeSearch, streetMap, copyText } = window.BusPage;
  const link = new URLSearchParams(location.hash.slice(1));
  const [lat, lng] = (link.get("at") || "").split(",").map(Number);
  const start = Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lat, lng] : null;
  const phone = /^\d{9,15}$/.test(link.get("w") || "") ? link.get("w") : "";
  let home = null; // { lat, lng }

  $("#school-name").textContent = (link.get("s") || "").slice(0, 80);

  // ---------- who ----------
  function addRider() {
    const row = document.createElement("div");
    row.className = "grid2 rider-row";
    row.innerHTML = `<label>الاسم الكامل <input class="rider-name" maxlength="80" autocomplete="off"></label>
      <label class="rider-grade">الصف <input maxlength="20" autocomplete="off"></label>`;
    $("#riders").append(row);
    return row;
  }
  const isTeacher = () => $("#is-teacher").checked;
  const riders = () => [...document.querySelectorAll(".rider-row")].slice(0, isTeacher() ? 1 : undefined)
    .map((row) => ({ name: row.querySelector(".rider-name").value, grade: row.querySelector(".rider-grade input").value }))
    .filter((r) => r.name.trim());
  $("#add-rider").addEventListener("click", () => addRider().querySelector("input").focus());
  $("#is-teacher").addEventListener("change", () => {
    $("#add-rider").hidden = $("#door-wrap").hidden = isTeacher();
    document.querySelectorAll(".rider-row").forEach((row, i) => {
      row.hidden = isTeacher() && i > 0;
      row.querySelector(".rider-grade").hidden = isTeacher();
    });
  });

  // ---------- where ----------
  const map = streetMap("home-map", start || [31.95, 35.91], start ? 13 : 10);
  const pin = L.marker(map.getCenter(), { draggable: true });
  pin.on("dragend", () => putHome(pin.getLatLng()));
  function putHome({ lat, lng }, words = "تم تحديد المنزل. إذا كان الدبوس في مكان خاطئ، فاسحبوه إلى المنزل.") {
    home = { lat: +lat.toFixed(6), lng: +lng.toFixed(6) };
    pin.setLatLng(home).addTo(map);
    $("#home-state").textContent = "✓ " + words;
    update();
  }
  map.on("click", (e) => putHome(e.latlng));
  placeSearch($("#home-search"), $("#home-found"), {
    near: () => home || map.getCenter(),
    found: (at) => {
      map.setView([at.lat, at.lng], at.kind === "area" ? 15 : 17);
      if (at.kind === "link") putHome(at);
      else $("#home-state").textContent = "انقروا الآن على المنزل نفسه في الخريطة.";
    },
  });
  $("#here").addEventListener("click", async () => {
    $("#home-state").textContent = "جارِ تحديد الموقع…";
    try {
      const at = await whereAmI();
      map.setView([at.lat, at.lng], 18);
      putHome(at, at.metres > 40 ? `الموقع تقريبي (بفارق نحو ${at.metres} م). اسحبوا الدبوس إلى المنزل بالضبط.` : undefined);
    } catch (err) { $("#home-state").textContent = err.message; }
  });

  // ---------- the message ----------
  const text = (id) => $(id).value.trim();
  function update() {
    const people = riders(), missing = [!people.length && (isTeacher() ? "اسمكم" : "اسم الطالب"), !home && "موقع المنزل على الخريطة",
      !text("#house") && !text("#place") && "رقم البناية أو وصف المكان"].filter(Boolean);
    const message = missing.length ? "" : homeMessage({ people, teacher: isTeacher(), house: text("#house"), place: text("#place"), area: text("#area"),
      door: !isTeacher() && $("#door").checked, ...home });
    $("#missing").textContent = missing.length ? `بقي: ${missing.join("، ")}.` : "";
    $("#message").textContent = message;
    $("#message").hidden = !message;
    $("#copy").disabled = !message;
    $("#send").setAttribute("aria-disabled", !message);
    if (message) $("#send").href = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`; else $("#send").removeAttribute("href");
    return message;
  }
  document.addEventListener("input", update);
  document.addEventListener("change", update);
  $("#copy").addEventListener("click", async () => {
    const copied = await copyText(update());
    $("#copy").textContent = copied ? "تم النسخ ✓" : "حدّدوا الرسالة في الأسفل وانسخوها";
  });

  addRider();
  update();
})();
