"""Made-up students and teachers for the pilot.

No real person's home is used. Pins are scattered around real neighbourhood
centres so the map looks realistic, but every name and location is invented.
"""
import random

SCHOOLS = {
    "irbid": {
        "name": "مدرسة تجريبية - إربد",
        "lat": 32.5390, "lng": 35.8560,
        # (neighbourhood, lat, lng, spread in degrees)
        "areas": [
            ("الحي الشرقي", 32.5520, 35.8720, 0.006),
            ("حي النزهة", 32.5480, 35.8450, 0.005),
            ("الحصن", 32.4870, 35.8800, 0.006),
            ("حي التركمان", 32.5600, 35.8560, 0.005),
            ("حي الروضة", 32.5300, 35.8650, 0.005),
            ("بشرى", 32.5150, 35.8150, 0.006),
            ("حي الأبرار", 32.5420, 35.8300, 0.004),
        ],
    },
    "amman": {
        "name": "مدرسة تجريبية - عمّان",
        "lat": 31.9800, "lng": 35.8700,
        "areas": [
            ("خلدا", 31.9990, 35.8450, 0.006),
            ("تلاع العلي", 32.0060, 35.8640, 0.005),
            ("دابوق", 31.9950, 35.8200, 0.006),
            ("الصويفية", 31.9560, 35.8620, 0.004),
            ("عبدون", 31.9450, 35.8850, 0.004),
            ("الجبيهة", 32.0230, 35.8680, 0.006),
            ("شفا بدران", 32.0500, 35.8950, 0.007),
            ("ضاحية الرشيد", 32.0150, 35.8850, 0.004),
        ],
    },
}

FIRST_NAMES = [
    "أحمد", "محمد", "يوسف", "عمر", "زيد", "كريم", "سند", "ليث", "آدم", "حمزة",
    "سارة", "لين", "جود", "ريم", "تالا", "مريم", "هيا", "دانة", "ميرا", "سلمى",
    "نور", "رزان", "يزن", "مالك", "خالد", "فرح", "لانا", "جنى", "عون", "قيس",
]
FAMILY_NAMES = [
    "العلي", "الخطيب", "الزعبي", "النابلسي", "الحوراني", "العمري", "الشرع",
    "المومني", "الربابعة", "البطاينة", "الحياري", "الطراونة", "القضاة", "العتوم",
    "الجراح", "الكيلاني", "الصمادي", "الرواشدة",
]
TEACHER_FIRST = ["أ. رنا", "أ. هالة", "أ. سامر", "أ. منى", "أ. وائل", "أ. عبير",
                 "أ. نسرين", "أ. باسل", "أ. ديما", "أ. غادة", "أ. فادي", "أ. إيمان"]
# What a family writes so that the driver finds the door. About one home in five has no
# number, and a few have no words either, as in a real list.
HOMES = [
    "بناية حجر أبيض، الطابق الثاني", "بيت مستقل، بوابة زرقاء", "بيت مستقل، بوابة سوداء كبيرة",
    "عمارة من أربعة طوابق، المدخل من الخلف", "مقابل البقالة", "بجانب الحديقة الصغيرة", "آخر بيت على اليمين",
    "فوق محل الحلويات", "بناية على الزاوية، لونها بيج", "بيت له درج خارجي", "خلف المدرسة القديمة", "بناية جديدة أمامها نخلة",
]
GRADES = ["KG2", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"]


def make_demo(city="irbid", students=60, teachers=8, seed=None):
    rnd = random.Random(seed)
    words = random.Random(seed)  # apart, so that the homes stay in the same places
    cfg = SCHOOLS[city]
    people = []
    pid = 0

    def pin(area):
        _, lat, lng, spread = area
        return round(lat + rnd.gauss(0, spread), 6), round(lng + rnd.gauss(0, spread), 6)

    def door():
        house, place = str(words.randint(1, 140)), words.choice(HOMES)
        return {**({"house": house} if words.random() < .8 else {}), **({"place": place} if words.random() < .8 else {})}

    i = 0
    while i < students:
        area = rnd.choice(cfg["areas"])
        lat, lng = pin(area)
        home = door()
        family = rnd.choice(FAMILY_NAMES)
        # ~20% of homes have siblings sharing the same pin
        kids = 2 if rnd.random() < 0.2 and students - i >= 2 else 1
        for _ in range(kids):
            pid += 1
            people.append({
                "id": f"s{pid}", "type": "student",
                "name": f"{rnd.choice(FIRST_NAMES)} {family}",
                "grade": rnd.choice(GRADES), "area": area[0], **home,
                "lat": lat, "lng": lng,
            })
            i += 1
    for t in range(teachers):
        area = rnd.choice(cfg["areas"])
        lat, lng = pin(area)
        pid += 1
        people.append({
            "id": f"t{pid}", "type": "teacher",
            "name": f"{TEACHER_FIRST[t % len(TEACHER_FIRST)]} {rnd.choice(FAMILY_NAMES)}",
            "area": area[0], **door(), "lat": lat, "lng": lng,
        })
    return {
        "school": {"name": cfg["name"], "lat": cfg["lat"], "lng": cfg["lng"]},
        "people": people,
    }
