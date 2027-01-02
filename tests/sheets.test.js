// Run with: node --test tests/sheets.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { compareLists, readFile } = require("../static/importer.js");
const { count, driverSheets, placeWords, planRows, riderWords } = require("../static/sheets.js");

const at = { lat: 31.987654, lng: 35.876543 };
const PEOPLE = {
  t1: { name: "أ. هالة المثال", house: "8", ...at },
  s1: { name: "سلمى المثال", grade: "4", house: "12", place: "بيت مستقل، بوابة زرقاء", area: "خلدا", ...at },
  s2: { name: "كرم المثال", grade: "1", house: "12", place: "بيت مستقل، بوابة زرقاء", ...at },
  s3: { name: "زين التجربة", grade: "7", house: "31", place: "فوق المخبز", ...at, lat: 31.988654 },
  s4: { name: "ليان <b>التجربة</b>", grade: "2", ...at, lat: 31.971234 },
  t2: { name: "أ. باسل المثال", place: "مقابل الحديقة", ...at },
};
const who = (p) => PEOPLE[p.id];
const rider = (id, more = {}) => ({ id, type: id.startsWith("t") ? "teacher" : "student", door: false, walk_m: 0, ...more });
const stop = (order, people, more = {}) => ({
  order, ...at, kind: people[0].type, home_of: people[0].id, pickup_time: `06:4${order}`, leave_time: `06:4${order + 2}`, ride_min: 30.4, people,
  around: { street: "شارع السعدي", landmark: "مسجد الفاروق", landmark_m: 50, area: "تلاع العلي" }, ...more,
});
const route = (stops, more = {}) => ({
  bus_no: 1, bus_type: "باص كبير", capacity: 26, missing: false, escort: "t1", students: 4, first_pickup: "06:41", arrive_school: "07:35", stops, ...more,
});
const ROUTE = route([
  stop(1, [rider("t1")]),
  stop(2, [rider("s1", { door: true }), rider("s2"), rider("s3", { walk_m: 79.6 })]),
  stop(3, [rider("s4")], { around: { street: "", landmark: "", landmark_m: 0, area: "" } }),
]);
const options = { who, school: "مدرسة المثال", wait: 2 };
const textOf = (html) => html.replace(/<style>.*?<\/style>/s, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("a driver reads where each home is in words, never as coordinates", () => {
  const html = driverSheets([ROUTE], options), text = textOf(html);
  assert.match(text, /بناية رقم 12، بيت مستقل، بوابة زرقاء/);
  assert.match(text, /شارع السعدي · على بعد 50 م من مسجد الفاروق · خلدا/);
  assert.doesNotMatch(html, /\d+\.\d{3}|maps\.google|undefined|null|NaN/);
});

test("every rider is on the sheet with a box to tick, and the teacher is named on top", () => {
  const html = driverSheets([ROUTE], options), text = textOf(html);
  assert.equal(html.match(/class="rider"/g).length, 5);
  for (const name of ["هالة المثال", "سلمى المثال · صف 4", "كرم المثال · صف 1", "زين التجربة · صف 7"]) assert.ok(text.includes(name), name);
  assert.match(text, /المعلم\/ة في الباص: أ\. هالة المثال/);
  assert.match(text, /06:42 06:44/); // comes, and waits until
  assert.match(text, /ينتظر الباص دقيقتين عند كل موقف/);
});

test("names can't add anything to the page", () => {
  const html = driverSheets([ROUTE], options);
  assert.ok(html.includes("ليان &lt;b&gt;التجربة&lt;/b&gt;"));
});

test("a home without any words gets a line to write on", () => {
  const rows = driverSheets([ROUTE], options).split("<tr").slice(2);
  assert.deepEqual(rows.map((r) => r.includes('class="blank"')), [false, false, true, false]);
});

test("a bus without a teacher may not leave, and a bus that the school lacks is marked", () => {
  const text = textOf(driverSheets([route(ROUTE.stops.slice(1), { escort: null, missing: true })], options));
  assert.match(text, /لا يتحرك الباص بدون معلم/);
  assert.match(text, /باص إضافي/);
});

test("each bus has its own sheet", () => {
  assert.equal(driverSheets([ROUTE, { ...ROUTE, bus_no: 2 }], options).match(/<section class="sheet">/g).length, 2);
});

test("someone with another home than the stop keeps the words for it", () => {
  const [, shared] = ROUTE.stops;
  assert.deepEqual(shared.people.map((p) => riderWords(p, shared, who)), [
    { door: "استلام من باب المنزل", home: "" }, { door: "", home: "" }, { door: "", home: "يمشي 80 م من: بناية رقم 31، فوق المخبز" }]);
  // a neighbour in the same building, and a child who walks from a home without words
  const near = stop(1, [rider("s1"), rider("s3"), rider("s4", { walk_m: 40 })]);
  assert.deepEqual(near.people.map((p) => riderWords(p, near, who).home), ["", "بناية رقم 31، فوق المخبز", "يمشي 40 م إلى هنا"]);
});

test("a stop is described by the home it is at, also when everybody on this bus walks there", () => {
  const walkers = stop(1, [rider("s3", { walk_m: 80 })], { home_of: "s1" });
  assert.deepEqual(placeWords(walkers, who), { typed: "بناية رقم 12، بيت مستقل، بوابة زرقاء", around: "شارع السعدي · على بعد 50 م من مسجد الفاروق · خلدا" });
  const beside = stop(1, [rider("s3")], { around: { street: "", landmark: "مسجد الفاروق", landmark_m: 15, area: "تلاع العلي" } });
  assert.equal(placeWords(beside, who).around, "بجانب مسجد الفاروق · تلاع العلي");
  assert.deepEqual(placeWords(stop(1, [rider("s4")], { around: undefined }), who), { typed: "", around: "" });
});

test("the Excel file has everybody in it and can be imported again", async () => {
  const rows = planRows({ routes: [ROUTE], teachers_not_picked: [{ id: "t2" }] }, who);
  assert.ok(rows.every((r) => r.length === rows[0].length));
  const cell = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const again = await readFile(new TextEncoder().encode(rows.map((r) => r.map(cell).join(",")).join("\r\n")));
  const list = Object.entries(PEOPLE).map(([id, p]) => ({ id, type: id.startsWith("t") ? "teacher" : "student", ...p }));
  assert.deepEqual(again.people.map((p) => p.name).sort(), list.map((p) => p.name).sort());
  assert.deepEqual(compareLists(again.people, list).fresh, []);
});

test("Arabic number words", () => {
  assert.deepEqual([1, 2, 3, 10, 11, 99, 100, 103, 600].map((n) => count(n, "student")),
    ["طالب واحد", "طالبان", "3 طلاب", "10 طلاب", "11 طالبًا", "99 طالبًا", "100 طالب", "103 طلاب", "600 طالب"]);
});
