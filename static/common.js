/* What the planner page (app.js) and the parents page (parents.js) share. */
window.BusPage = (() => {
  "use strict";

  const { positionIn } = window.BusImport;
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function api(url, options) {
    let r;
    try { r = await fetch(url, options); }
    catch (_) { throw new Error("تعذّر الاتصال بالخادم. تحقّق من الإنترنت وحاول مرة أخرى."); }
    const d = await r.json().catch(() => null);
    if (!r.ok || !d) throw Object.assign(new Error(d?.error || "حدث خطأ في الخادم. حاول مرة أخرى."), { ids: d?.ids || [] });
    return d;
  }
  const post = (url, body) => api(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  // ---------- help ----------
  /* A small help mark works with mouse, keyboard and touch, not just hover titles. There is one
   * bubble for the whole page. It is placed on the screen itself and not inside the scrolling
   * panel, so nothing can cut it off. */
  const bubble = Object.assign(document.createElement("div"), { id: "help-bubble", className: "help-bubble", hidden: true });
  bubble.setAttribute("role", "status");
  let helped = null; // the mark whose text is showing

  function closeHelp() {
    helped?.setAttribute("aria-expanded", "false");
    helped = null;
    bubble.hidden = true;
  }
  function placeHelp() {
    if (!helped) return;
    const edge = 8, mark = helped.getBoundingClientRect();
    const width = document.documentElement.clientWidth, height = window.innerHeight;
    if (!mark.width || mark.bottom < 0 || mark.top > height) return closeHelp(); // scrolled away
    const box = bubble.getBoundingClientRect(), below = mark.bottom + 6, above = mark.top - 6 - box.height;
    const keepIn = (at, size, all) => Math.max(edge, Math.min(at, all - size - edge));
    bubble.style.left = `${keepIn(mark.right - box.width, box.width, width)}px`;
    bubble.style.top = `${keepIn(below + box.height > height - edge && above >= edge ? above : below, box.height, height)}px`;
  }
  function decorateHelp(root = document) {
    root.querySelectorAll("[data-help]").forEach((host) => {
      if (host.querySelector(".help-toggle")) return;
      const words = [...host.childNodes].find((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue.trim());
      const toggle = Object.assign(document.createElement("button"), { type: "button", className: "help-toggle", textContent: "؟" });
      toggle.setAttribute("aria-label", "مساعدة");
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-controls", bubble.id);
      if (!words) return host.append(toggle);
      const label = Object.assign(document.createElement("span"), { className: "field-label", textContent: words.nodeValue.trim() });
      label.append(toggle);
      host.replaceChild(label, words);
    });
  }
  document.addEventListener("click", (event) => {
    const mark = event.target.closest(".help-toggle"), again = mark === helped;
    closeHelp(); // a click anywhere closes it, also on the text itself
    if (!mark || again) return;
    event.preventDefault();
    helped = mark;
    mark.setAttribute("aria-expanded", "true");
    bubble.textContent = mark.closest("[data-help]").dataset.help;
    (mark.closest("dialog") || document.body).append(bubble); // a dialog covers everything outside it
    bubble.hidden = false;
    placeHelp();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !helped) return;
    event.preventDefault(); // closes only the help, not the dialog behind it
    closeHelp();
  }, true);
  window.addEventListener("scroll", placeHelp, { capture: true, passive: true });
  window.addEventListener("resize", placeHelp);

  // ---------- places ----------

  /* A short Google Maps link only says where it leads when it is opened, which our server does. */
  async function fullPosition(at) {
    if (!at?.short) return at;
    const full = positionIn((await post("/api/link", { link: at.short })).link);
    if (!full || full.short) throw new Error("لا يوجد في هذا الرابط موقع واضح. افتحه وضع الدبوس على الخريطة بنفسك.");
    return full;
  }

  /* Where this phone or computer is now: { lat, lng, metres }. */
  function whereAmI() {
    return new Promise((done, fail) => {
      if (!navigator.geolocation) return fail(new Error("هذا المتصفح لا يعرف موقعك. انقر على الخريطة بدلًا من ذلك."));
      navigator.geolocation.getCurrentPosition(
        ({ coords }) => done({ lat: +coords.latitude.toFixed(6), lng: +coords.longitude.toFixed(6), metres: Math.round(coords.accuracy) }),
        (e) => fail(new Error(e.code === 1 ? "المتصفح لا يسمح بمعرفة موقعك. اسمح بذلك من إعدادات المتصفح، أو انقر على الخريطة."
          : "تعذّر تحديد موقعك. شغّل خدمة الموقع في جهازك، أو انقر على الخريطة.")),
        { enableHighAccuracy: true, timeout: 15000 });
    });
  }

  /* Turns a search field and the list under it into a search for streets, neighbourhoods and
   * landmarks. It understands map links too. Calls `found` with { name, lat, lng }. */
  function placeSearch(input, list, { near, found }) {
    const signs = { street: "🛣️", area: "🏘️", landmark: "📌", link: "🔗" };
    let places = [], asked = 0, timer;
    const show = (html) => { list.innerHTML = html; list.hidden = !html; };
    const close = () => { places = []; show(""); };

    async function choose(place) {
      close();
      try { found({ ...place, ...await fullPosition(place) }); }
      catch (err) { show(`<li class="muted">${esc(err.message)}</li>`); }
    }
    async function search() {
      const number = ++asked, text = input.value.trim(), at = positionIn(text);
      if (at) places = [{ name: "الموقع الذي في الرابط", kind: "link", ...at }];
      else if (text.length < 2) return close();
      else {
        const { lat, lng } = near();
        try { places = await api("/api/places?" + new URLSearchParams({ q: text, lat, lng })); }
        catch (err) { return show(`<li class="muted">${esc(err.message)}</li>`); }
        if (number !== asked) return; // something else was typed meanwhile
      }
      show(places.map((p, i) => `<li><button type="button" data-i="${i}">${signs[p.kind]} ${esc(p.name)}${p.area ? ` <small class="muted">${esc(p.area)}</small>` : ""}</button></li>`).join("") ||
        `<li class="muted">لم نجد هذا الاسم. جرّب اسم الحي، أو حرّك الخريطة بنفسك.</li>`);
    }
    input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(search, 250); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
      if (e.key !== "Enter") return;
      e.preventDefault();
      clearTimeout(timer);
      search().then(() => places.length && choose(places[0]));
    });
    list.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (b) choose(places[+b.dataset.i]);
    });
    document.addEventListener("click", (e) => { if (!list.contains(e.target) && e.target !== input) close(); });
    return { clear: () => { input.value = ""; close(); } };
  }

  /* The street map that both pages draw on. */
  function streetMap(id, at, zoom) {
    const map = L.map(id).setView(at, zoom);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · <a href="https://docs.overturemaps.org/attribution/">Overture</a>',
    }).addTo(map);
    return map;
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch (_) { return false; }
  }

  return { $, esc, api, post, decorateHelp, fullPosition, whereAmI, placeSearch, streetMap, copyText };
})();
