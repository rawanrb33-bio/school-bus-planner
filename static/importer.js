/* Reads student lists saved by Excel, and backup files saved by this app.
 * Pure functions with no page access, so tests/importer.test.js can run them in Node.
 */
(function (root) {
  "use strict";

  const HEADINGS = {
    type: ["type", "النوع", "نوع", "طالب/معلم", "الصفة"],
    name: ["name", "الاسم", "اسم", "اسم الطالب", "الاسم الكامل"],
    grade: ["grade", "class", "الصف", "صف", "المرحلة"],
    area: ["area", "المنطقة", "الحي", "العنوان"],
    lat: ["lat", "latitude", "خط العرض", "العرض"],
    lng: ["lng", "lon", "long", "longitude", "خط الطول", "الطول"],
    door: ["door", "door pickup", "pickup at home", "must stop at home", "استلام من المنزل", "توقف عند المنزل", "الباص عند المنزل"],
  };
  const TYPES = {
    student: ["student", "طالب", "طالبة", "طالب/ة"],
    teacher: ["teacher", "معلم", "معلمة", "معلم/ة", "مدرس", "استاذ", "استاذة"],
    school: ["school", "مدرسة", "المدرسة"],
  };
  const JORDAN = { lat: [29, 33.5], lng: [34.8, 39.4] };
  const ARRIVAL_ROW = "الوصول إلى المدرسة"; // the last row of each bus in an exported plan

  /* Same letter written differently (أ/ا, ة/ه, ى/ي) or with vowel marks counts as equal. */
  const normalizeArabic = (s) => String(s ?? "").toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/ؤ/g, "و").replace(/ئ/g, "ي")
    .replace(/\s+/g, " ").trim();

  const lookup = (table, value) => {
    const v = normalizeArabic(value);
    return Object.keys(table).find((k) => table[k].some((x) => normalizeArabic(x) === v));
  };

  /* Excel saves Arabic text as UTF-8, UTF-16 or the older Arabic Windows encoding. */
  function decode(buffer) {
    const b = new Uint8Array(buffer);
    if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder("utf-16le").decode(b);
    if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder("utf-16be").decode(b);
    try { return new TextDecoder("utf-8", { fatal: true }).decode(b); }
    catch (_) { return new TextDecoder("windows-1256").decode(b); }
  }

  function delimiterOf(text) {
    const line = text.split(/\r|\n/).find((l) => l.trim()) || "";
    const count = (d) => line.split(d).length;
    return [",", ";", "\t", "؛"].reduce((best, d) => (count(d) > count(best) ? d : best));
  }

  /* Returns [{ line, cells }], skipping empty rows. `line` is the row number shown in Excel. */
  function parseCsv(text, sep) {
    const rows = []; let cells = [], cell = "", quoted = false, line = 1;
    const endRow = () => {
      cells.push(cell);
      if (cells.some((c) => c.trim())) rows.push({ line, cells });
      cells = []; cell = ""; line++;
    };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (c === '"' && !cell) quoted = true;
      else if (c === sep) { cells.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; endRow(); }
      else cell += c;
    }
    if (cell || cells.length) endRow();
    return rows;
  }

  /* "٣٢٫٥٥" and "32,55" both mean 32.55. Anything that isn't a plain number is rejected. */
  function toNumber(value) {
    const s = String(value ?? "").trim()
      .replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x0660).replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 0x06F0)
      .replace(/[٫,]/, ".");
    return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
  }

  const within = (v, [lo, hi]) => v >= lo && v <= hi;
  const inJordan = (lat, lng) => within(lat, JORDAN.lat) && within(lng, JORDAN.lng);

  function readCsv(text) {
    const rows = parseCsv(text, delimiterOf(text));
    if (!rows.length) return { error: "الملف فارغ." };
    const col = {};
    rows[0].cells.forEach((h, i) => { const k = lookup(HEADINGS, h); if (k && !(k in col)) col[k] = i; });
    if (!("lat" in col) || !("lng" in col))
      return { error: "لم نجد عمودَي الموقع. يجب أن يحتوي السطر الأول على lat و lng (أو خط العرض وخط الطول). نزّل نموذج CSV للاطلاع." };

    const out = { school: null, people: [], badLines: [], farLines: [], swapped: 0, unknownType: 0, unknownDoor: 0 };
    for (const { line, cells } of rows.slice(1)) {
      const text = (k) => (k in col ? String(cells[col[k]] ?? "").trim().replace(/^'(?=[=+\-@])/, "") : "");
      if (text("name") === ARRIVAL_ROW) continue;
      let lat = toNumber(text("lat")), lng = toNumber(text("lng"));
      if (!inJordan(lat, lng) && inJordan(lng, lat)) { [lat, lng] = [lng, lat]; out.swapped++; }
      if (!within(lat, [-90, 90]) || !within(lng, [-180, 180])) { out.badLines.push(line); continue; }
      if (!inJordan(lat, lng)) out.farLines.push(line);
      lat = +lat.toFixed(6); lng = +lng.toFixed(6);
      const type = lookup(TYPES, text("type"));
      if (type === "school") { out.school = { name: text("name") || "المدرسة", lat, lng }; continue; }
      if (!type && text("type")) out.unknownType++;
      const p = { type: type || "student", name: text("name") || (type === "teacher" ? "معلم" : "طالب"), lat, lng };
      const doorText = normalizeArabic(text("door"));
      const yes = ["نعم", "yes", "true", "1", "لازم", "مطلوب", "mandatory", "required"].includes(doorText);
      const no = ["لا", "no", "false", "0", "اختياري", "غير مطلوب"].includes(doorText);
      if (doorText && !yes && !no) out.unknownDoor++;
      if (p.type === "student" && yes) p.door = true;
      if (text("grade")) p.grade = text("grade");
      if (text("area")) p.area = text("area");
      out.people.push(p);
    }
    if (!out.people.length && !out.school)
      return { error: "لا يوجد في الملف أي سطر بموقع صحيح.", badLines: out.badLines };
    return out;
  }

  /* Reads any supported file. Gives { backup }, { error } or the result of readCsv. */
  function readFile(buffer) {
    const text = decode(buffer).replace(/^\uFEFF/, "");
    if (text.trimStart()[0] === "{") {
      try {
        const data = JSON.parse(text);
        if (data.app === "busplanner" && Array.isArray(data.people)) return { backup: data };
      } catch (_) { /* reported below */ }
      return { error: "هذا الملف ليس نسخة احتياطية صالحة من هذا التطبيق." };
    }
    return readCsv(text);
  }

  /* The people in `incoming` that `existing` doesn't already hold. Two unnamed
   * children in one building stay two children: matches are counted, not merged. */
  function withoutDuplicates(incoming, existing) {
    const key = (p) => [p.type, normalizeArabic(p.name), normalizeArabic(p.grade), p.lat, p.lng].join("|");
    const have = new Map();
    for (const p of existing) have.set(key(p), (have.get(key(p)) || 0) + 1);
    return incoming.filter((p) => {
      const left = have.get(key(p)) || 0;
      if (left) have.set(key(p), left - 1);
      return !left;
    });
  }

  root.BusImport = { ARRIVAL_ROW, normalizeArabic, readFile, withoutDuplicates };
  if (typeof module !== "undefined") module.exports = root.BusImport;
})(typeof window === "undefined" ? globalThis : window);
