/* Turns what people already have into a list of students: Excel and CSV files, rows copied
 * from Excel, a list of names, WhatsApp messages and chats, and Google Maps links.
 * Pure functions with no page access, so tests/importer.test.js can run them in Node.
 *
 * Nobody is ever dropped. A student whose position is missing or unreadable is still in the
 * result, without lat and lng, and the page then asks for it.
 */
(function (root) {
  "use strict";

  const JORDAN = { lat: [29, 33.5], lng: [34.8, 39.4] };
  const ARRIVAL_ROW = "الوصول إلى المدرسة"; // the last row of each bus in an exported plan
  const MESSAGE_START = "🚌 موقع المنزل لباص المدرسة"; // the first line of a message from the parents page
  const TYPES = {
    student: ["student", "طالب", "طالبة", "طالب/ة"],
    teacher: ["teacher", "معلم", "معلمة", "معلم/ة", "مدرس", "استاذ", "استاذة", "مرافقة", "مرافق"],
    school: ["school", "مدرسة", "المدرسة"],
  };
  /* What a column or a line of a message holds, by its heading. The exact words are tried first,
   * and then the first pattern that fits. "skip" catches headings that only look like a name. */
  const HEADINGS = {
    type: ["type", "النوع", "نوع", "طالب/معلم", "الصفة"],
    name: ["name", "الاسم", "اسم", "اسم الطالب", "الاسم الكامل", "الطالب", "الطالبة", "المعلم", "المعلمة", "المعلم/ة"],
    grade: ["grade", "class", "الصف", "صف", "المرحلة"],
    section: ["section", "الشعبة", "شعبة"],
    area: ["area", "المنطقة", "الحي", "منطقة السكن"],
    house: ["house", "building", "رقم البناية", "رقم المنزل", "رقم البيت", "رقم العمارة", "البناية"],
    place: ["address", "description", "وصف المكان", "الوصف", "وصف المنزل", "العنوان", "أقرب معلم"],
    lat: ["lat", "latitude", "خط العرض", "العرض"],
    lng: ["lng", "lon", "long", "longitude", "خط الطول", "الطول"],
    link: ["location", "map", "الموقع", "اللوكيشن", "لوكيشن", "رابط المنزل", "رابط الخريطة", "الموقع على الخريطة"],
    door: ["door", "door pickup", "pickup at home", "must stop at home", "استلام من المنزل", "توقف عند المنزل", "الباص عند المنزل"],
    street: ["الشارع"], // these two are in an exported plan, and the app works them out again
    skip: ["المعلم القريب"],
  };
  const HINTS = [ // letters as normalizeArabic leaves them
    ["skip", /ولي|الاب |الام |والد|parent|guardian|هاتف|جوال|موبايل|phone|mobile|وطني|national|تاريخ|date|timestamp|طابع|بريد|mail|الباص|بطاقه/],
    ["first", /الاسم الاول|first name/], ["father", /اسم الاب$|father/], ["family", /العايله|الكنيه|اسم الجد|last name|family|surname/],
    ["link", /رابط|لوكيشن|خريطه|خرايط|location|google|gps/],
    ["house", /رقم (ال)?(منزل|بيت|بنايه|عماره|مبني)|house n|building n/],
    ["place", /وصف|علامه|عنوان|address|landmark/],
    ["area", /منطقه|سكن|(^| )ال?حي( |$)|area|district/],
    ["section", /شعبه|section/], ["grade", /(^| )ال?صف( |$)|grade|class/],
    ["name", /اسم|name|طالب|student/],
  ];

  /* Same letter written differently (أ/ا, ة/ه, ى/ي) or with vowel marks counts as equal. */
  const normalizeArabic = (s) => String(s ?? "").toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/ؤ/g, "و").replace(/ئ/g, "ي")
    .replace(/\s+/g, " ").trim();

  const lookup = (table, value) => {
    const v = normalizeArabic(value);
    return Object.keys(table).find((k) => table[k].some((x) => normalizeArabic(x) === v));
  };
  const headingOf = (text) => lookup(HEADINGS, text) ||
    (normalizeArabic(text).length <= 60 && HINTS.find(([, pattern]) => pattern.test(normalizeArabic(text)))?.[0]) || undefined;

  const latinDigits = (s) => String(s ?? "")
    .replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 0x0660).replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 0x06F0).replace(/٫/g, ".");

  // ---------- positions ----------

  const within = (v, [lo, hi]) => v >= lo && v <= hi;
  const inJordan = (lat, lng) => within(lat, JORDAN.lat) && within(lng, JORDAN.lng);

  /* Gives { lat, lng, swapped?, far? }, or null when this can't be a position. */
  function position(lat, lng) {
    const swapped = !inJordan(lat, lng) && inJordan(lng, lat);
    if (swapped) [lat, lng] = [lng, lat];
    if (!within(lat, [-90, 90]) || !within(lng, [-180, 180])) return null; // false for NaN too
    return { lat: +lat.toFixed(6), lng: +lng.toFixed(6), ...(swapped && { swapped }), ...(!inJordan(lat, lng) && { far: true }) };
  }

  /* "٣٢٫٥٥" and "32,55" both mean 32.55. Anything that isn't a plain number is rejected. */
  function toNumber(value) {
    const s = latinDigits(value).trim().replace(",", ".");
    return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
  }

  /* The position in a map link or in plain words: { lat, lng }, { short: link } when only
   * Google knows where the link leads, or null. */
  function positionIn(text) {
    let s = latinDigits(text).replace(/[\u200E\u200F\u202A-\u202E]/g, "");
    try { s = decodeURIComponent(s.replace(/\+/g, " ")); } catch (_) { /* a stray % sign: use it as it is */ }
    const n = "(-?\\d{1,3}\\.\\d+)";
    for (const pattern of [
      `!3d${n}!4d${n}`, // the pin itself, in a long Google link
      `[?&](?:q|query|ll|sll|daddr|destination|center)=(?:loc:)?\\s*${n}\\s*,\\s*${n}`, `geo:${n},${n}`,
      `/(?:place|search|dir)/(?:[^/]*/)*?${n}\\s*,\\s*${n}`, `@${n},${n}`, // only what the map shows around it
    ]) {
      const found = s.match(new RegExp(pattern));
      if (found) return position(+found[1], +found[2]);
    }
    const short = s.match(/https:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps)\/[\w-]+/);
    if (short) return { short: short[0] };
    const plain = s.match(/(?:^|[^\d.])(-?\d{1,3}\.\d{3,})\s*°?\s*[,،;\s]\s*(-?\d{1,3}\.\d{3,})(?![\d.])/);
    if (plain) return position(+plain[1], +plain[2]);
    const degrees = s.match(/(\d{1,2})°\s*(\d{1,2})['′]\s*([\d.]+)["″]\s*N[,\s]+(\d{1,3})°\s*(\d{1,2})['′]\s*([\d.]+)["″]\s*E/i);
    if (degrees) {
      const [, d1, m1, s1, d2, m2, s2] = degrees.map(Number);
      return position(d1 + m1 / 60 + s1 / 3600, d2 + m2 / 60 + s2 / 3600);
    }
    return null;
  }
  const LINK = /(?:https?:\/\/|geo:)\S+/g;

  // ---------- one person ----------

  const clean = (s) => String(s ?? "").replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "").replace(/\s+/g, " ").trim();
  const emptyResult = () => ({ school: null, people: [], farLines: [], badPlaceLines: [], swapped: 0, unknownType: 0, unknownDoor: 0, ignored: 0 });

  /* Adds one person (or the school) to `out`. `field` holds text by column name. */
  function addPerson(out, field, line, only = null) {
    const text = (k) => clean(field[k]).replace(/^'(?=[=+\-@])/, "");
    const given = text("lat") || text("lng");
    let at = given ? position(toNumber(field.lat), toNumber(field.lng)) : null;
    if (!at) at = positionIn(text("link")) || positionIn(text("place"));
    if (!at && (given || /https?:/.test(text("link")))) out.badPlaceLines.push(line);
    if (at?.swapped) out.swapped++;
    if (at?.far) out.farLines.push(line);
    const where = at && (at.short ? { short: at.short } : { lat: at.lat, lng: at.lng });

    const type = lookup(TYPES, text("type"));
    const name = text("name") || [text("first"), text("father"), text("family")].filter(Boolean).join(" ");
    if (type === "school") {
      if (where && !where.short) out.school = { name: name || "المدرسة", ...where };
      return;
    }
    if (!type && text("type")) out.unknownType++;
    const p = { type: type || "student", name: name || (type === "teacher" ? "معلم" : "طالب"), ...where };
    const doorText = normalizeArabic(text("door"));
    const yes = ["نعم", "yes", "true", "1", "لازم", "مطلوب", "mandatory", "required"].includes(doorText);
    const no = ["لا", "no", "false", "0", "اختياري", "غير مطلوب"].includes(doorText);
    if (doorText && !yes && !no) out.unknownDoor++;
    if (p.type === "student" && yes) p.door = true;
    const grade = [text("grade"), text("section")].filter(Boolean).join(" ");
    if (grade && p.type === "student") p.grade = grade.slice(0, 20);
    if (text("area")) p.area = text("area").slice(0, 60);
    if (text("house")) p.house = text("house").slice(0, 20);
    const words = clean(text("place").replace(LINK, " "));
    if (words) p.place = words.slice(0, 120);
    if (only) for (const k of Object.keys(p)) if (!only.includes(k)) delete p[k];
    out.people.push(p);
  }

  // ---------- tables ----------

  /* Excel saves Arabic text as UTF-8, UTF-16 or the older Arabic Windows encoding. */
  function decode(buffer) {
    const b = new Uint8Array(buffer);
    if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder("utf-16le").decode(b);
    if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder("utf-16be").decode(b);
    try { return new TextDecoder("utf-8", { fatal: true }).decode(b); }
    catch (_) { return new TextDecoder("windows-1256").decode(b); }
  }

  function delimiterOf(text) {
    const lines = text.split(/\r|\n/).filter((l) => l.trim()).slice(0, 20);
    const count = (d) => lines.reduce((n, line) => n + line.split(d).length - 1, 0);
    return ["\t", ",", ";", "؛"].reduce((best, d) => (count(d) > count(best) ? d : best));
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

  function headingsIn(cells) {
    const col = {};
    cells.forEach((h, i) => { const k = headingOf(h); if (k && k !== "skip" && !(k in col)) col[k] = i; });
    return col;
  }
  const namesSomeone = (col) => "name" in col || "first" in col || "lat" in col && "lng" in col || "link" in col;

  /* Columns without headings: decides by what is in them. */
  function guessColumns(rows) {
    const col = {}, width = Math.max(...rows.map((r) => r.cells.length));
    const share = (i, test) => rows.filter((r) => test(clean(r.cells[i]))).length / rows.filter((r) => clean(r.cells[i])).length;
    for (let i = 0; i < width; i++) {
      const is = (test) => share(i, test) > 0.6; // NaN for an empty column, so false
      const number = (v) => !isNaN(toNumber(v));
      const k = is((v) => positionIn(v)) ? "link"
        : is((v) => lookup(TYPES, v)) ? "type"
        : is((v) => number(v) && within(toNumber(v), JORDAN.lat)) && /\.\d/.test(latinDigits(rows[0].cells[i])) ? "lat"
        : is((v) => number(v) && within(toNumber(v), JORDAN.lng)) && /\.\d/.test(latinDigits(rows[0].cells[i])) ? "lng"
        : is((v) => /^\+?[\d\s-]{7,}$/.test(latinDigits(v))) ? "skip" // telephone numbers
        : is((v) => number(v) && toNumber(v) > 12) ? "skip" // row numbers
        : is((v) => /^(kg ?\d|\d{1,2}|(ال)?صف .*|(ال)?(اول|ثاني|ثالث|رابع|خامس|سادس|سابع|ثامن|تاسع|عاشر|روضه|تمهيدي|بستان).*)( ?[ابجدهو])?$/.test(normalizeArabic(latinDigits(v)))) ? "grade"
        : !("name" in col) ? "name" : !("area" in col) ? "area" : "place";
      if (k === "skip" || k in col) continue;
      if (k === "grade" && rows.length > 2 && rows.every((r, n) => toNumber(r.cells[i]) === toNumber(rows[0].cells[i]) + n)) continue; // 1, 2, 3, ...
      col[k] = i;
    }
    return col;
  }

  function readTable(rows, { guess = false } = {}) {
    if (!rows.length) return { error: "الملف فارغ." };
    // Lists from a school system often have a title above the headings.
    const top = rows.slice(0, 15).findIndex((r) => namesSomeone(headingsIn(r.cells)) && (r.cells.filter((c) => clean(c)).length > 1 || rows.length > 1 && headingOf(r.cells.find(clean)) === "name"));
    if (top < 0 && !guess)
      return { error: "لم نجد عمود الاسم. يجب أن يحتوي أحد الأسطر الأولى على عناوين الأعمدة، مثل: الاسم، الصف، المنطقة. نزّل نموذج القائمة للاطلاع." };
    const col = top < 0 ? guessColumns(rows) : headingsIn(rows[top].cells), out = emptyResult();
    for (const { line, cells } of rows.slice(top + 1)) {
      const field = Object.fromEntries(Object.entries(col).map(([k, i]) => [k, cells[i]]));
      if (clean(field.name) === ARRIVAL_ROW) continue;
      if (!Object.entries(field).some(([k, v]) => k !== "type" && k !== "door" && clean(v))) continue;
      addPerson(out, field, line);
    }
    if (!out.people.length && !out.school) return { error: "لا يوجد في القائمة أي طالب." };
    return out;
  }

  // ---------- WhatsApp ----------

  /* The start of a message in a copied or exported chat, for example
   * "[10:15, 02/01/2027] أم سارة: " or "02/01/2027, 22:15 - أم سارة: ". */
  const SENT = /^[\u200E\u200F\u202A-\u202E]*\[?[\d٠-٩]{1,4}[\u200E\u200F]*[/.:\-][\d٠-٩/.:\-,،\s\u200E\u200F\u202F\u00A0apmصم]*(?:\]|\s-)\s*([^:\n]{1,60}):\s?(.*)$/i;
  const FIELD = /^\s*[*_]?([^:\n]{2,25}?)[*_]?\s*:\s*(.*)$/;

  function splitMessages(text) {
    const messages = [];
    for (const line of text.split(/\r\n|\r|\n/)) {
      const sent = line.match(SENT);
      if (sent) messages.push({ from: clean(sent[1]), lines: [sent[2]] });
      else if (line.includes(MESSAGE_START) && messages.at(-1)?.lines.some(clean)) messages.push({ from: "", lines: [line] });
      else if (messages.length) messages.at(-1).lines.push(line);
      else messages.push({ from: "", lines: [line] });
    }
    return messages;
  }

  /* The message that the parents page writes. readMessages below understands it. */
  function homeMessage({ people, teacher, house, place, area, door, lat, lng }) {
    const line = (heading, value) => (clean(value) ? [`${heading}: ${clean(value)}`] : []);
    return [MESSAGE_START, ...people.flatMap((p) => (teacher ? line("المعلم/ة", p.name) : [...line("الطالب", p.name), ...line("الصف", p.grade)])),
      ...line("رقم البناية", house), ...line("وصف المكان", place), ...line("المنطقة", area), ...(door ? ["استلام من المنزل: نعم"] : []),
      `الموقع: https://maps.google.com/?q=${lat},${lng}`].join("\n");
  }

  /* A family may list several children, and then the home they share. */
  function readMessages(messages) {
    const out = emptyResult();
    messages.forEach(({ from, lines }, i) => {
      const children = [], home = {};
      for (const line of lines) {
        const [, heading, value] = line.replace(/^[\u200E\u200F]/, "").match(FIELD) || [], k = heading && headingOf(heading);
        if (k === "name" && clean(value)) children.push({ name: value, type: /معلم/.test(heading) ? "معلم" : "طالب" });
        else if (["grade", "section"].includes(k) && children.length) children.at(-1)[k] = value;
        else if (["area", "house", "place", "door", "link"].includes(k)) home[k] = value;
      }
      if (children.length) return children.forEach((child) => addPerson(out, { ...home, ...child }, i + 1));
      // A shared location, perhaps with the child's name beside it. Otherwise the sender's name is the best there is.
      const text = lines.join("\n");
      if (!positionIn(text)) { if (from) out.ignored++; return; }
      const words = clean(text.replace(LINK, " ").replace(/(^|\n)\s*[\u200E\u200F]*(الموقع|location|موقع)\s*:/i, " ").replace(/[-:،,]+\s*$/, ""));
      addPerson(out, { name: words.length > 1 && words.length <= 60 && !positionIn(words) ? words : from, link: text }, i + 1);
    });
    if (!out.people.length) return { error: "لم نجد في هذا النص أي موقع أو اسم طالب." };
    return out;
  }

  /* Reads text that somebody pasted. Gives { position } when it is nothing but a place. */
  function readText(text) {
    text = text.replace(/^\uFEFF/, "").trim();
    if (!text) return { error: "الصق النص أولًا." };
    const lines = text.split(/\r\n|\r|\n/).filter((l) => l.trim());
    if (lines.some((l) => SENT.test(l)) || text.includes(MESSAGE_START)) return readMessages(splitMessages(text));
    if (lines.length === 1 && !text.includes("\t") && positionIn(text) && !clean(text.replace(LINK, " ").replace(/[-\d.,،°'"′″NE\s]/gi, "")))
      return { position: positionIn(text) };
    const fields = lines.map((l) => l.match(FIELD)).filter((f) => f && headingOf(f[1]) && headingOf(f[1]) !== "skip");
    if (fields.length >= 2 && fields.some((f) => headingOf(f[1]) === "name")) return readMessages([{ from: "", lines }]);
    const sep = delimiterOf(text), rows = parseCsv(text, sep);
    const isTable = rows.length && rows.filter((r) => r.cells.length > 1).length > rows.length / 2;
    if (isTable) return readTable(rows, { guess: true });
    if (rows.length > 1 && namesSomeone(headingsIn(rows[0].cells))) return readTable(rows);
    // One name on each line, perhaps numbered, perhaps with a place.
    const out = emptyResult();
    lines.forEach((line, i) => {
      const name = clean(line.replace(LINK, " ")).replace(/^[\d٠-٩]+\s*[.)\-–]\s*|^[-•*–]\s*/, "");
      addPerson(out, { name, link: (line.match(LINK) || []).join(" ") }, i + 1);
    });
    return out;
  }

  // ---------- files ----------

  /* The files inside a zip file: { name: async () => bytes }. Excel files are zip files. */
  function unzip(buffer) {
    const view = new DataView(buffer), files = {};
    let end = buffer.byteLength - 22;
    while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) throw new Error("not a zip file");
    let at = view.getUint32(end + 16, true);
    for (let n = view.getUint16(end + 10, true); n > 0; n--) {
      const method = view.getUint16(at + 10, true), size = view.getUint32(at + 20, true), nameSize = view.getUint16(at + 28, true);
      const start = view.getUint32(at + 42, true);
      const name = new TextDecoder().decode(new Uint8Array(buffer, at + 46, nameSize));
      files[name] = async () => {
        const from = start + 30 + view.getUint16(start + 26, true) + view.getUint16(start + 28, true);
        const packed = new Uint8Array(buffer, from, size);
        if (!method) return packed;
        const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      };
      at += 46 + nameSize + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
    return files;
  }

  const unescapeXml = (s) => s.replace(/&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex, dec, name) =>
    (name ? { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[name.toLowerCase()] : String.fromCodePoint(hex ? parseInt(hex, 16) : +dec)));
  const textIn = (xml) => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1])).join("");

  /* The rows of the first sheet that isn't empty, as parseCsv gives them. */
  async function readWorkbook(files) {
    const xml = async (name) => (files[name] ? new TextDecoder().decode(await files[name]()) : "");
    const shared = [...(await xml("xl/sharedStrings.xml")).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => textIn(m[1]));
    const target = new Map([...(await xml("xl/_rels/workbook.xml.rels")).matchAll(/<Relationship\b[^>]*>/g)].map(([tag]) =>
      [tag.match(/\bId="([^"]+)"/)?.[1], tag.match(/\bTarget="([^"]+)"/)?.[1]]));
    const sheets = [...(await xml("xl/workbook.xml")).matchAll(/<sheet\b[^>]*>/g)].map(([tag]) => target.get(tag.match(/\br:id="([^"]+)"/)?.[1]))
      .filter(Boolean).map((path) => (path.startsWith("/") ? path.slice(1) : "xl/" + path));
    for (const sheet of sheets) {
      const rows = [];
      for (const [, attributes, body] of (await xml(sheet)).matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
        const cells = [];
        for (const [, cell, inside = ""] of body.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const letters = cell.match(/\br="([A-Z]+)/)?.[1] || "", type = cell.match(/\bt="(\w+)"/)?.[1];
          const i = letters ? [...letters].reduce((n, c) => 26 * n + c.charCodeAt(0) - 64, 0) - 1 : cells.length;
          const value = inside.match(/<v\b[^>]*>([\s\S]*?)<\/v>/)?.[1] ?? "";
          cells[i] = type === "s" ? shared[+value] ?? "" : type === "inlineStr" ? textIn(inside) : type === "e" ? "" : unescapeXml(value);
        }
        const row = Array.from(cells, (c) => c ?? "");
        if (row.some((c) => c.trim())) rows.push({ line: +attributes.match(/\br="(\d+)"/)?.[1] || rows.length + 1, cells: row });
      }
      if (rows.length) return rows;
    }
    return [];
  }

  /* Reads any supported file. Gives { backup }, { error } or a list like readText does. */
  async function readFile(buffer) {
    const b = new Uint8Array(buffer), bytes = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    if (b[0] === 0x50 && b[1] === 0x4B) {
      const files = unzip(bytes);
      if (files["xl/workbook.xml"]) return readTable(await readWorkbook(files));
      const chat = Object.keys(files).find((name) => name.endsWith(".txt"));
      return chat ? readText(decode(await files[chat]())) : { error: "لم نجد في هذا الملف المضغوط ملف Excel أو محادثة WhatsApp." };
    }
    if (b[0] === 0xD0 && b[1] === 0xCF)
      return { error: "هذا ملف Excel قديم (xls). افتحه في Excel، ثم اختر «حفظ باسم» ونوع الملف xlsx، وحاول مرة أخرى." };
    const text = decode(bytes).replace(/^\uFEFF/, "");
    if (text.trimStart()[0] === "{") {
      try {
        const data = JSON.parse(text);
        if (data.app === "busplanner" && Array.isArray(data.people)) return { backup: data };
      } catch (_) { /* reported below */ }
      return { error: "هذا الملف ليس نسخة احتياطية صالحة من هذا التطبيق." };
    }
    if (text.split(/\r|\n/).some((l) => SENT.test(l)) || text.includes(MESSAGE_START)) return readText(text);
    return readTable(parseCsv(text, delimiterOf(text)));
  }

  // ---------- joining a new list with the one on screen ----------

  const placed = (p) => typeof p.lat === "number";
  const GENERIC = ["طالب", "طالبة", "معلم", "معلمة"].map(normalizeArabic);

  /* Compares a new list with the people already there. Gives
   *   updates: [{ id, was, p }] for people whose home or details are in the new list,
   *   fresh: the people to add, and same: how many are there already, exactly like this.
   * A message from a family often says more, or less, of the name than the school's list does,
   * so "سارة العلي" also finds "سارة أحمد العلي" if she is the only one and has no home yet.
   * Two unnamed children in one building stay two children: matches are counted, not merged. */
  function compareLists(incoming, existing) {
    const words = (p) => normalizeArabic(p.name).split(" ");
    const grade = (p) => normalizeArabic(latinDigits(p.grade));
    const sameGrade = (a, b) => !grade(a) || !grade(b) || grade(a) === grade(b);
    const sameName = (a, b) => normalizeArabic(a.name) === normalizeArabic(b.name);
    const partOf = (a, b) => a.length > 1 && a[0] === b[0] && a.every((w) => b.includes(w));
    const left = new Set(existing), result = { updates: [], fresh: [], same: 0 };
    const take = (p, test) => {
      const found = [...left].filter((q) => q.type === p.type && test(q));
      return found;
    };
    const rest = incoming.filter((p) => {
      const twin = take(p, (q) => sameName(p, q) && grade(p) === grade(q) && p.lat === q.lat && p.lng === q.lng &&
        ["house", "place", "area", "door"].every((k) => !p[k] || p[k] === q[k]))[0];
      if (twin) { left.delete(twin); result.same++; }
      return !twin;
    });
    for (const p of rest) {
      const named = !GENERIC.includes(normalizeArabic(p.name));
      let found = named ? take(p, (q) => sameName(p, q) && sameGrade(p, q)) : [];
      if (!found.length && named) {
        found = take(p, (q) => !placed(q) && sameGrade(p, q) && (partOf(words(p), words(q)) || partOf(words(q), words(p))));
        if (found.length > 1) found = [];
      }
      const match = found.find((q) => !placed(q)) || found[0];
      if (!match) { result.fresh.push(p); continue; }
      left.delete(match);
      result.updates.push({ id: match.id, was: match.name, p });
    }
    return result;
  }

  root.BusImport = { ARRIVAL_ROW, MESSAGE_START, compareLists, homeMessage, normalizeArabic, positionIn, readFile, readText };
  if (typeof module !== "undefined") module.exports = root.BusImport;
})(typeof window === "undefined" ? globalThis : window);
