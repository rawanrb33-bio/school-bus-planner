import json
from pathlib import Path

import numpy as np
import pytest

from planner import PLACES, make_demo, plan_routes
from planner.places import AREA, LANDMARK, NEAR_M, STREET, normalize
from planner.roads import ROADS


def test_every_street_has_an_entry_for_its_name():
    # After a new roads.npz, tools/build_places.py must run again. Otherwise the names shift to other streets.
    assert len(PLACES.streets) == len(ROADS.a)
    assert PLACES.streets.max() < len(PLACES.street_names)
    assert len(PLACES.names) == len(PLACES.kind) == len(PLACES.lat)


@pytest.mark.parametrize("name, lat, lng", [
    # Streets in Amman with positions that are easy to check on any map.
    ("شارع الملكة رانيا", 32.0137, 35.8743), ("شارع وصفي التل", 31.9905, 35.8640), ("شارع مكة", 31.9760, 35.8440)])
def test_well_known_streets_have_their_own_name(name, lat, lng):
    near = [i for i, full in enumerate(PLACES.names) if PLACES.kind[i] == STREET and all(w in full for w in name.split()[1:])]
    metres = np.hypot(PLACES.lat[near] - lat, (PLACES.lng[near] - lng) * .85) * 111_195
    assert metres.min() < 3500


def test_a_home_is_described_by_what_is_around_it():
    mosque = next(i for i, name in enumerate(PLACES.names) if PLACES.kind[i] == LANDMARK and name == "مسجد الكالوتي")
    lat, lng = PLACES.lat[mosque] + .0005, PLACES.lng[mosque]  # about 55 m north of it
    around = PLACES.describe(ROADS.spot(lat, lng).street, lat, lng)
    assert around["landmark"] == "مسجد الكالوتي"
    assert 20 <= around["landmark_m"] <= 90
    assert around["area"]


def test_what_is_unknown_is_left_out():
    lat, lng = 30.5, 37.8  # the empty desert
    assert PLACES.describe(int(np.flatnonzero(PLACES.streets == 0)[0]), lat, lng) == {}


def test_every_stop_says_what_is_around_it():
    d = make_demo("amman", 30, 4, seed=1)
    plan = plan_routes({**d, "time_limit_sec": 1})
    around = [s["around"] for r in plan["routes"] for s in r["stops"]]
    assert all(set(a) <= {"street", "landmark", "landmark_m", "area"} for a in around)
    assert sum("street" in a for a in around) > len(around) / 2
    assert all(0 <= a["landmark_m"] <= NEAR_M for a in around if "landmark" in a)
    assert "place" not in json.dumps(plan)  # what families wrote stays in the browser


def test_search_prefers_the_same_name_and_what_is_close():
    amman, irbid = (31.98, 35.87), (32.54, 35.856)
    assert PLACES.search("خلدا", *amman)[0]["name"] == "خلدا"
    found = PLACES.search("جامعة اليرموك", *irbid)[0]
    assert found["name"] == "جامعة اليرموك" and found["kind"] == "landmark" and found["km"] < 2
    assert PLACES.search("مدرسة", *amman)[0]["km"] < 5 and PLACES.search("مدرسة", *irbid)[0]["km"] < 5
    assert PLACES.search("  ", *amman) == PLACES.search("qqqq", *amman) == []
    assert len(PLACES.search("شارع", *amman)) == 8


def test_search_ignores_how_a_letter_is_written():
    assert normalize("أحمد") == normalize("احمد") and normalize("مُؤتة") == normalize("موته")
    assert [p["name"] for p in PLACES.search("النزهه", 32.54, 35.856)] == [p["name"] for p in PLACES.search("النزهة", 32.54, 35.856)]


def test_names_are_arabic_and_places_are_in_jordan():
    for name in PLACES.names + PLACES.street_names[1:]:
        assert any("\u0620" <= c <= "\u064a" for c in name) and not any("a" <= c.lower() <= "z" for c in name), name
    assert 29 < PLACES.lat.min() and PLACES.lat.max() < 33.5 and 34.8 < PLACES.lng.min() and PLACES.lng.max() < 39.4
    assert (PLACES.kind == AREA).sum() > 1000 and (PLACES.kind == LANDMARK).sum() > 1500


def test_the_file_credits_are_shown():
    root = Path(__file__).parent.parent
    assert "Overture" in (root / "README.md").read_text(encoding="utf-8")
