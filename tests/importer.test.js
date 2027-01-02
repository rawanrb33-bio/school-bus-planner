// Run with: node --test tests/importer.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { deflateRawSync } = require("node:zlib");
const { MESSAGE_START, compareLists, homeMessage, normalizeArabic, positionIn, readFile, readText } = require("../static/importer.js");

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

/* A zip file like the ones Excel and WhatsApp make. */
function zip(files) {
  const parts = [], index = []; let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const label = Buffer.from(name), raw = Buffer.from(text), packed = deflateRawSync(raw);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(label.length, 26);
    const entry = Buffer.alloc(46); entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(raw.length, 24); entry.writeUInt16LE(label.length, 28); entry.writeUInt32LE(at, 42);
    parts.push(local, label, packed); index.push(entry, label); at += 30 + label.length + packed.length;
  }
  const directory = Buffer.concat(index), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(index.length / 2, 8); end.writeUInt16LE(index.length / 2, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...parts, directory, end]));
}

test("reads the encodings and separators Excel uses for Arabic lists", async () => {
  const utf16 = new Uint8Array(Buffer.from("\uFEFF" + ROWS.replaceAll(",", "\t"), "utf16le"));
  const files = { utf8: utf8(ROWS), bom: utf8("\uFEFF" + ROWS), semicolons: utf8(ROWS.replaceAll(",", ";")), utf16, arabicWindows: windows1256(ROWS) };
  for (const [label, file] of Object.entries(files)) {
    const r = await readFile(file);
    assert.deepEqual(names(r), EXPECTED, label);
    assert.equal(r.school.name, "مدرستي", label);
  }
});

test("Arabic headings and types keep teachers as teachers", async () => {
  const r = await readFile(utf8("النوع,الاسم,الصف,خط العرض,خط الطول\nطالبة,سارة,4,32.55,35.87\nمعلمة,منى,,32.54,35.86\nمدرسة,مدرستي,,32.53,35.85\n"));
  assert.deepEqual(names(r), ["student:سارة", "teacher:منى"]);
  assert.equal(r.people[0].grade, "4");
  assert.equal(r.school.name, "مدرستي");
  assert.equal(r.unknownType, 0);
});

test("the words that describe a home are kept", async () => {
  const r = await readFile(utf8("الاسم,الصف,المنطقة,رقم البناية,وصف المكان,رابط المنزل\nسارة,4,خلدا,12,\"بناية بيضاء، بجانب المسجد\",\"https://maps.google.com/?q=31.99,35.84\"\n"));
  assert.deepEqual(r.people, [{ type: "student", name: "سارة", lat: 31.99, lng: 35.84, grade: "4", area: "خلدا", house: "12", place: "بناية بيضاء، بجانب المسجد" }]);
});

test("Arabic digits and decimal commas are numbers", async () => {
  const r = await readFile(utf8("name;lat;lng\nأ;٣٢٫٥٥٢;٣٥٫٨٧٢\nب;32,55;35,87\n"));
  assert.deepEqual(r.people.map((p) => [p.lat, p.lng]), [[32.552, 35.872], [32.55, 35.87]]);
});

test("CSV pickup-at-home values are imported without changing the default", async () => {
  const r = await readFile(utf8("type,name,lat,lng,استلام من المنزل\nstudent,مريم,32.55,35.87,نعم\nstudent,ليان,32.56,35.88,لا\nstudent,سلمى,32.57,35.89,ربما\n"));
  assert.deepEqual(r.people.map((p) => p.door), [true, undefined, undefined]);
  assert.equal(r.unknownDoor, 1);
});

test("nobody is dropped when a position is missing, wrong or swapped", async () => {
  const r = await readFile(utf8("name,lat,lng\nأ,35.872,32.552\nب,999,35.8\nج,,\nد,32.5abc,35.8\nه,48.85,2.35\n"));
  assert.deepEqual(r.people.map((p) => [p.name, p.lat, p.lng]),
    [["أ", 32.552, 35.872], ["ب", undefined, undefined], ["ج", undefined, undefined], ["د", undefined, undefined], ["ه", 48.85, 2.35]]);
  assert.equal(r.swapped, 1);
  assert.deepEqual(r.badPlaceLines, [3, 5]);
  assert.deepEqual(r.farLines, [6]);
});

test("a school's own list works as it is: title above, no positions, other columns", async () => {
  const list = "مدرسة النور,,,,\nكشف الطلبة,,,,\nالرقم,اسم الطالب,الصف,الشعبة,هاتف ولي الأمر\n1,سارة أحمد العلي,الرابع,أ,0790000001\n2,يوسف سمير حداد,الثاني,ب,0790000002\n";
  const r = await readFile(utf8(list));
  assert.deepEqual(r.people, [
    { type: "student", name: "سارة أحمد العلي", grade: "الرابع أ" }, { type: "student", name: "يوسف سمير حداد", grade: "الثاني ب" }]);
});

test("first, father's and family names in separate columns become one name", async () => {
  const r = await readFile(utf8("الاسم الأول,اسم الأب,العائلة,الصف\nسارة,أحمد,العلي,4\n"));
  assert.equal(r.people[0].name, "سارة أحمد العلي");
});

test("reads an Excel file: shared and inline text, empty cells, a first sheet without rows", async () => {
  const sheet = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c><c r="D1" t="inlineStr"><is><t>رقم البناية</t></is></c></row>
    <row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3"/><c r="C3"><v>4</v></c><c r="D3" t="str"><v>12</v></c></row></sheetData></worksheet>`;
  const file = zip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="a" sheetId="1" r:id="rId9"/><sheet name="b" sheetId="2" r:id="rId3"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId3" Type="x" Target="worksheets/sheet2.xml"/><Relationship Target="/xl/worksheets/sheet1.xml" Id="rId9"/></Relationships>',
    "xl/sharedStrings.xml": '<sst><si><t>اسم الطالب</t></si><si><r><t>ال</t></r><r><t xml:space="preserve">صف</t></r></si><si><t>سارة &amp; لين</t></si></sst>',
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData/></worksheet>", "xl/worksheets/sheet2.xml": sheet,
  });
  assert.deepEqual((await readFile(file)).people, [{ type: "student", name: "سارة & لين", grade: "4", house: "12" }]);
});

test("an exported plan can be imported again with its names and types", async () => {
  const r = await readFile(utf8("الباص,نوع الباص,رقم التوقف,وقت الوصول,ينتظر حتى,الاسم,طالب/معلم,الصف,رقم البناية,وصف المكان,المنطقة,الشارع,المعلم القريب,رابط المنزل\n" +
    "1,باص كبير,1,06:50,06:52,منى,معلم,,,,,,,\"https://maps.google.com/?q=32.54,35.86\"\n1,باص كبير,2,06:55,06:57,أحمد,طالب,3,7,بيت أبيض,خلدا,شارع مكة,مسجد,\"https://maps.google.com/?q=32.55,35.87\"\n" +
    "1,باص كبير,,07:35,,الوصول إلى المدرسة,,,,,,,,\n"));
  assert.deepEqual(r.people, [{ type: "teacher", name: "منى", lat: 32.54, lng: 35.86 },
    { type: "student", name: "أحمد", lat: 32.55, lng: 35.87, grade: "3", area: "خلدا", house: "7", place: "بيت أبيض" }]);
  assert.deepEqual(r.badPlaceLines, []);
});

test("files that can't be used give a clear message", async () => {
  assert.match((await readFile(utf8(""))).error, /فارغ/);
  assert.match((await readFile(utf8("a,b\n1,2\n"))).error, /الاسم/);
  assert.match((await readFile(utf8('{"people":[]}'))).error, /نسخة احتياطية/);
  assert.match((await readFile(utf8("{not json"))).error, /نسخة احتياطية/);
  assert.match((await readFile(Uint8Array.of(0xD0, 0xCF, 0x11, 0xE0))).error, /xlsx/);
  assert.match((await readFile(zip({ "photo.jpg": "x" }))).error, /WhatsApp/);
});

test("a backup file is recognised", async () => {
  const data = { app: "busplanner", people: [{ id: "s1" }] };
  assert.deepEqual((await readFile(utf8(JSON.stringify(data)))).backup, data);
});

test("finds the position in every kind of map link", () => {
  const at = { lat: 31.9512, lng: 35.9123 };
  for (const text of [
    "https://maps.google.com/?q=31.9512,35.9123", "https://www.google.com/maps?q=31.9512%2C35.9123&z=17&hl=ar", "https://maps.google.com/maps?q=loc:31.9512,35.9123",
    "https://www.google.com/maps/search/?api=1&query=31.9512,35.9123", "https://www.google.com/maps/search/31.9512,+35.9123?entry=tts",
    "https://www.google.com/maps/place/Some+Place/@31.9,35.8,17z/data=!3m1!4b1!4m4!3m3!8m2!3d31.9512!4d35.9123", "https://www.google.com/maps/@31.9512,35.9123,15z",
    "https://maps.apple.com/?ll=31.9512,35.9123&q=home", "geo:31.9512,35.9123?z=17", "31.9512, 35.9123", "(31.9512 35.9123)", "٣١٫٩٥١٢، ٣٥٫٩١٢٣", "الموقع: https://maps.google.com/?q=31.9512,35.9123",
  ]) assert.deepEqual(positionIn(text), at, text);
  assert.deepEqual(positionIn("35.9123, 31.9512"), { ...at, swapped: true });
  assert.deepEqual(positionIn("31°57'04.3\"N 35°54'44.3\"E"), { lat: 31.951194, lng: 35.912306 });
  assert.deepEqual(positionIn("https://maps.app.goo.gl/AbC-123?g_st=iw"), { short: "https://maps.app.goo.gl/AbC-123" });
  for (const text of ["", "سارة العلي", "0791234567", "https://example.com", "شارع 12.5", "https://www.google.com/maps/place/Amman/data=!4m2!3m1!1s0x151c:0x1"]) assert.equal(positionIn(text), null, text);
});

const MESSAGE = `${MESSAGE_START}
الطالب: سارة العلي
الصف: 4
الطالب: يوسف العلي
الصف: 2
رقم البناية: 12
وصف المكان: بناية بيضاء: الطابق الثاني
المنطقة: خلدا
استلام من المنزل: نعم
الموقع: https://maps.google.com/?q=31.9990,35.8450`;
const HOME = { lat: 31.999, lng: 35.845, area: "خلدا", house: "12", place: "بناية بيضاء: الطابق الثاني" };
const CHILDREN = [{ type: "student", name: "سارة العلي", grade: "4", ...HOME, door: true }, { type: "student", name: "يوسف العلي", grade: "2", ...HOME, door: true }];

test("a family's message gives every child of the home", () => {
  assert.deepEqual(readText(MESSAGE).people, CHILDREN);
  const teacher = readText(`${MESSAGE_START}\nالمعلم/ة: أ. رنا\nالموقع: https://maps.google.com/?q=31.98,35.85`);
  assert.deepEqual(teacher.people, [{ type: "teacher", name: "أ. رنا", lat: 31.98, lng: 35.85 }]);
});

test("the planner understands exactly what the parents page writes", () => {
  const home = { lat: 31.999, lng: 35.845, house: "12", place: "بيت: بوابة\nزرقاء", area: "خلدا" };
  const family = homeMessage({ ...home, people: [{ name: "سارة العلي", grade: "4" }, { name: "يوسف: العلي", grade: "" }], door: true });
  const at = { ...home, place: "بيت: بوابة زرقاء" };
  assert.deepEqual(readText(family).people, [{ type: "student", name: "سارة العلي", grade: "4", ...at, door: true }, { type: "student", name: "يوسف: العلي", ...at, door: true }]);
  const teacher = homeMessage({ ...home, people: [{ name: "أ. رنا", grade: "" }], teacher: true });
  assert.deepEqual(readText(teacher).people, [{ type: "teacher", name: "أ. رنا", ...at }]);
});

test("several messages can be pasted at once, with or without WhatsApp's dates", () => {
  const second = MESSAGE.replace("سارة العلي", "ليث حداد").replace(/الطالب: يوسف العلي\nالصف: 2\n/, "").replace("31.9990", "31.9800");
  for (const text of [`${MESSAGE}\n${second}`, `[10:15 م، 02/01/2027] أم سارة: ${MESSAGE}\n[10:20 م، 02/01/2027] ‎+962 7 9000 0000: ${second}`,
    `02/01/2027, 22:15 - أم سارة: ${MESSAGE}\n02/01/2027, 22:20 - أبو ليث: ${second}`]) {
    const r = readText(text);
    assert.deepEqual(r.people.map((p) => [p.name, p.lat]), [["سارة العلي", 31.999], ["يوسف العلي", 31.999], ["ليث حداد", 31.98]], text.slice(0, 30));
  }
});

test("an exported WhatsApp chat gives a student for each location that was shared", async () => {
  const chat = "٢‏/١‏/٢٠٢٧، ١٠:١٥ م - الرسائل مشفرة\n٢‏/١‏/٢٠٢٧، ١٠:١٦ م - المعلمة: أرسلوا مواقع المنازل\n" +
    "٢‏/١‏/٢٠٢٧، ١٠:١٧ م - أم سارة 4ب: الموقع: https://maps.google.com/?q=31.999,35.845\n٢‏/١‏/٢٠٢٧، ١٠:١٨ م - أبو ليث: شكرًا\n" +
    "٢‏/١‏/٢٠٢٧، ١٠:١٩ م - أبو ليث: ليث حداد صف ٣ https://maps.app.goo.gl/xYz12\n";
  for (const r of [readText(chat), await readFile(utf8(chat)), await readFile(zip({ "_chat.txt": chat }))]) {
    assert.deepEqual(r.people, [{ type: "student", name: "أم سارة 4ب", lat: 31.999, lng: 35.845 }, { type: "student", name: "ليث حداد صف ٣", short: "https://maps.app.goo.gl/xYz12" }]);
    assert.equal(r.ignored, 2);
  }
  const iphone = "[02/01/2027, 10:17:05 PM] أم سارة: ‎Location: https://maps.google.com/?q=31.999,35.845";
  assert.deepEqual(readText(iphone).people, [{ type: "student", name: "أم سارة", lat: 31.999, lng: 35.845 }]);
});

test("rows copied from Excel work with and without headings", () => {
  const withHeadings = readText("الاسم\tالصف\tالمنطقة\nسارة العلي\t4\tخلدا\nليث حداد\t3\tعبدون");
  const without = readText("1\tسارة العلي\t4\tخلدا\t0790000001\n2\tليث حداد\t3\tعبدون\t0790000002\n3\tنور سعيد\t4\tخلدا\t0790000003");
  const wanted = [{ type: "student", name: "سارة العلي", grade: "4", area: "خلدا" }, { type: "student", name: "ليث حداد", grade: "3", area: "عبدون" }];
  assert.deepEqual(withHeadings.people, wanted);
  assert.deepEqual(without.people.slice(0, 2), wanted);
  const withPlaces = readText("سارة العلي\tالرابع أ\t31.999\t35.845\nليث حداد\tالثالث\t31.98\t35.87");
  assert.deepEqual(withPlaces.people[0], { type: "student", name: "سارة العلي", lat: 31.999, lng: 35.845, grade: "الرابع أ" });
});

test("a plain list of names works, one on each line", () => {
  const r = readText("1. سارة العلي\n٢- ليث حداد\n• نور سعيد https://maps.google.com/?q=31.9,35.8\n\n");
  assert.deepEqual(r.people.map((p) => p.name), ["سارة العلي", "ليث حداد", "نور سعيد"]);
  assert.deepEqual([r.people[0].lat, r.people[2].lat], [undefined, 31.9]);
});

test("a link alone is a place, not a student", () => {
  assert.deepEqual(readText("https://maps.google.com/?q=31.9512,35.9123"), { position: { lat: 31.9512, lng: 35.9123 } });
  assert.deepEqual(readText(" 31.9512, 35.9123 "), { position: { lat: 31.9512, lng: 35.9123 } });
  assert.deepEqual(readText("https://maps.app.goo.gl/AbC").position, { short: "https://maps.app.goo.gl/AbC" });
  assert.match(readText("  ").error, /الصق/);
});

test("importing the same list twice adds nobody, but keeps look-alike children", () => {
  const one = { type: "student", name: "طالب", lat: 32.5, lng: 35.8 };
  const count = (incoming, existing) => compareLists(incoming, existing.map((p, i) => ({ id: i, ...p }))).fresh.length;
  assert.equal(count([one, one], []), 2);
  assert.equal(count([one, one], [one, one]), 0);
  assert.equal(count([one, one], [one]), 1);
  assert.equal(count([{ ...one, lat: 32.6 }], [one]), 1); // "student" is not a name, so this is somebody else
});

test("a family's message completes the child who is already on the list", () => {
  const list = [{ id: "s1", type: "student", name: "سارة أحمد العلي", grade: "٤" }, { id: "s2", type: "student", name: "سارة سمير العلي", grade: "5" },
    { id: "s3", type: "student", name: "يوسف العلي", grade: "2", lat: 31, lng: 35 }, { id: "t4", type: "teacher", name: "يوسف العلي" }];
  const r = compareLists(CHILDREN, list);
  assert.deepEqual(r.updates.map((u) => [u.id, u.p.name]), [["s1", "سارة العلي"], ["s3", "يوسف العلي"]]);
  assert.deepEqual(r.fresh, []);
  // Two children fit equally well: don't guess.
  const twins = compareLists([{ type: "student", name: "سارة العلي", lat: 31.9, lng: 35.9 }], list);
  assert.deepEqual([twins.updates.length, twins.fresh.length], [0, 1]);
});

test("search treats different spellings of a letter as equal", () => {
  const found = (name, q) => normalizeArabic(name).includes(normalizeArabic(q));
  for (const [name, q] of [["أحمد العلي", "احمد"], ["إيمان الربابعة", "ايمان الربابعه"], ["هدى", "هدي"], ["مُحَمَّد", "محمد"]]) assert.ok(found(name, q), q);
  assert.ok(!found("أحمد", "سارة"));
});
