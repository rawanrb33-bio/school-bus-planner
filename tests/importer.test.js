// Run with: node --test tests/importer.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeArabic, readFile, withoutDuplicates } = require("../static/importer.js");

const utf8 = (s) => new TextEncoder().encode(s);
const ROWS = "type,name,grade,lat,lng\r\nschool,مدرستي,,32.539,35.856\r\nstudent,أحمد العلي,3,32.552,35.872\r\nteacher,منى الخطيب,,32.548,35.845\r\n";
const names = (r) => r.people.map((p) => `${p.type}:${p.name}`);
const EXPECTED = ["student:أحمد العلي", "teacher:منى الخطيب"];

// Encode Arabic letters the way older Arabic Windows does, using the platform's own decoder.
function windows1256(s) {
  const table = new Map();
  for (let i = 0; i < 256; i++) table.set(new TextDecoder("windows-1256").decode(Uint8Array.of(i)), i);
  return Uint8Array.from([...s].map((c) => { assert.ok(table.has(c), c); return table.get(c); }));
}

test("reads the encodings and separators Excel uses for Arabic lists", () => {
  const utf16 = new Uint8Array(Buffer.from("\uFEFF" + ROWS.replaceAll(",", "\t"), "utf16le"));
  const files = { utf8: utf8(ROWS), bom: utf8("\uFEFF" + ROWS), semicolons: utf8(ROWS.replaceAll(",", ";")), utf16, arabicWindows: windows1256(ROWS) };
  for (const [label, file] of Object.entries(files)) {
    const r = readFile(file);
    assert.deepEqual(names(r), EXPECTED, label);
    assert.equal(r.school.name, "مدرستي", label);
  }
});

test("Arabic headings and types keep teachers as teachers", () => {
  const r = readFile(utf8("النوع,الاسم,الصف,خط العرض,خط الطول\nطالبة,سارة,4,32.55,35.87\nمعلمة,منى,,32.54,35.86\nمدرسة,مدرستي,,32.53,35.85\n"));
  assert.deepEqual(names(r), ["student:سارة", "teacher:منى"]);
  assert.equal(r.people[0].grade, "4");
  assert.equal(r.school.name, "مدرستي");
  assert.equal(r.unknownType, 0);
});

test("Arabic digits and decimal commas are numbers", () => {
  const r = readFile(utf8("name;lat;lng\nأ;٣٢٫٥٥٢;٣٥٫٨٧٢\nب;32,55;35,87\n"));
  assert.deepEqual(r.people.map((p) => [p.lat, p.lng]), [[32.552, 35.872], [32.55, 35.87]]);
});

test("CSV pickup-at-home values are imported without changing the default", () => {
  const r = readFile(utf8("type,name,lat,lng,استلام من المنزل\nstudent,مريم,32.55,35.87,نعم\nstudent,ليان,32.56,35.88,لا\nstudent,سلمى,32.57,35.89,ربما\n"));
  assert.equal(r.people[0].door, true);
  assert.equal(r.people[1].door, undefined);
  assert.equal(r.people[2].door, undefined);
  assert.equal(r.unknownDoor, 1);
});

test("swapped locations are corrected, impossible ones are reported with their row", () => {
  const r = readFile(utf8("name,lat,lng\nأ,35.872,32.552\nب,999,35.8\nج,,\nد,32.5abc,35.8\nه,48.85,2.35\n"));
  assert.deepEqual(r.people.map((p) => [p.name, p.lat, p.lng]), [["أ", 32.552, 35.872], ["ه", 48.85, 2.35]]);
  assert.equal(r.swapped, 1);
  assert.deepEqual(r.badLines, [3, 4, 5]);
  assert.deepEqual(r.farLines, [6]);
});

test("rows without a location are never dropped silently", () => {
  const r = readFile(utf8("type,name,lat,lng\nstudent,أ,32.55,35.87\nstudent,ب,,\n"));
  assert.equal(r.people.length, 1);
  assert.deepEqual(r.badLines, [3]);
});

test("an exported plan can be imported again with its names and types", () => {
  const r = readFile(utf8("الباص,نوع الباص,وقت الاستلام,الاسم,طالب/معلم,الصف,lat,lng\n1,باص كبير,06:55,أحمد,طالب,3,32.55,35.87\n1,باص كبير,06:59,منى,معلم,,32.54,35.86\n1,باص كبير,07:35,الوصول إلى المدرسة,,,,\n"));
  assert.deepEqual(names(r), ["student:أحمد", "teacher:منى"]);
  assert.deepEqual(r.badLines, []);
});

test("empty files, missing columns and foreign JSON give a clear message", () => {
  assert.match(readFile(utf8("")).error, /فارغ/);
  assert.match(readFile(utf8("name,latitud\nأ,1\n")).error, /lat/);
  assert.match(readFile(utf8('{"people":[]}')).error, /نسخة احتياطية/);
  assert.match(readFile(utf8("{not json")).error, /نسخة احتياطية/);
});

test("a backup file is recognised", () => {
  const data = { app: "busplanner", people: [{ id: "s1" }] };
  assert.deepEqual(readFile(utf8(JSON.stringify(data))).backup, data);
});

test("importing the same list twice adds nobody, but keeps look-alike children", () => {
  const one = { type: "student", name: "طالب", lat: 32.5, lng: 35.8 };
  assert.equal(withoutDuplicates([one, one], []).length, 2);
  assert.equal(withoutDuplicates([one, one], [one, one]).length, 0);
  assert.equal(withoutDuplicates([one, one], [one]).length, 1);
  assert.equal(withoutDuplicates([{ ...one, grade: "5" }], [{ ...one, grade: "3" }]).length, 1);
});

test("search treats different spellings of a letter as equal", () => {
  const found = (name, q) => normalizeArabic(name).includes(normalizeArabic(q));
  for (const [name, q] of [["أحمد العلي", "احمد"], ["إيمان الربابعة", "ايمان الربابعه"], ["هدى", "هدي"], ["مُحَمَّد", "محمد"]]) assert.ok(found(name, q), q);
  assert.ok(!found("أحمد", "سارة"));
});
