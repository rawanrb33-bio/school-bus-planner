import json
import re
import urllib.error
from pathlib import Path

import pytest

from main import app
from planner.solver import MAX_PEOPLE

ARABIC = "[\u0600-\u06FF]"
GOOD = {
    "school": {"lat": 32.539, "lng": 35.856},
    "people": [{"id": "s1", "type": "student", "lat": 32.55, "lng": 35.87}],
    "buses": [{"name": "b", "capacity": 26, "count": 1}],
    "time_limit_sec": 1,
}


@pytest.fixture
def client():
    return app.test_client()


def _assert_arabic_error(r, status):
    assert r.status_code == status
    assert any("\u0600" <= c <= "\u06FF" for c in r.get_json()["error"])


def test_plan(client):
    r = client.post("/api/plan", json=GOOD)
    assert r.status_code == 200
    assert r.get_json()["summary"]["students_assigned"] == 1


@pytest.mark.parametrize("body", ["", "[1, 2]", "null", "{not json", json.dumps({**GOOD, "people": None}), json.dumps({**GOOD, "avg_speed_kmh": 0})])
def test_bad_plan_requests_get_an_arabic_message(client, body):
    _assert_arabic_error(client.post("/api/plan", data=body, content_type="application/json"), 400)


def test_a_home_in_the_wrong_place_is_pointed_out(client):
    far = {"id": "s2", "type": "student", "lat": 35.856, "lng": 32.539}
    r = client.post("/api/plan", json={**GOOD, "people": GOOD["people"] + [far]})
    _assert_arabic_error(r, 400)
    assert r.get_json()["ids"] == ["s2"]


def test_places_are_found_by_name(client):
    found = client.get("/api/places?q=نزهة&lat=32.54&lng=35.856").get_json()
    assert any(p["name"] == "حي النزهة" and p["km"] < 5 for p in found)
    assert client.get("/api/places?q=").get_json() == client.get("/api/places").get_json() == []
    _assert_arabic_error(client.get("/api/places?q=x&lat=abc"), 400)


@pytest.mark.parametrize("link", ["", None, 5, "http://maps.app.goo.gl/x", "https://example.com/maps/x", "https://maps.app.goo.gl.example.com/x",
                                  "https://user@maps.app.goo.gl/x", "https://goo.gl/other", "https://127.0.0.1/", "file:///etc/passwd"])
def test_only_short_google_maps_links_are_opened(client, monkeypatch, link):
    monkeypatch.setattr("main.urllib.request.build_opener", lambda *_: pytest.fail("asked for another address"))
    _assert_arabic_error(client.post("/api/link", json={"link": link}), 400)


def test_a_short_link_leads_to_the_full_one(client, monkeypatch):
    full = "https://www.google.com/maps/place/x/@31.95,35.91,17z/data=!3d31.9512!4d35.9123"
    asked = []

    class Opener:
        def open(self, request, timeout):
            asked.append((request.get_method(), request.full_url))
            raise urllib.error.HTTPError(request.full_url, 302, "Found", {"Location": full} if "good" in request.full_url else {}, None)

    monkeypatch.setattr("main.urllib.request.build_opener", lambda *_: Opener())
    assert client.post("/api/link", json={"link": "https://maps.app.goo.gl/good"}).get_json() == {"link": full}
    _assert_arabic_error(client.post("/api/link", json={"link": "https://maps.app.goo.gl/gone"}), 400)
    assert asked == [("HEAD", "https://maps.app.goo.gl/good"), ("HEAD", "https://maps.app.goo.gl/gone")]


def test_oversized_request_is_refused(client):
    _assert_arabic_error(client.post("/api/plan", data=b" " * 600_000, content_type="application/json"), 413)


def test_unexpected_failure_gets_an_arabic_message(client, monkeypatch):
    def broken(data):
        raise RuntimeError("secret detail")

    monkeypatch.setattr("main.plan_routes", broken)
    r = client.post("/api/plan", json=GOOD)
    _assert_arabic_error(r, 500)
    assert "secret" not in r.get_data(as_text=True)


def test_demo(client):
    people = client.get("/api/demo?city=amman&students=5&teachers=2").get_json()["people"]
    assert [p["type"] for p in people].count("student") == 5


def test_the_largest_demo_on_screen_is_allowed_and_can_be_planned(client):
    html = (Path(__file__).parent.parent / "static" / "index.html").read_text(encoding="utf-8")
    students, teachers = (int(re.search(rf'id="demo-{kind}"[^>]* max="(\d+)"', html)[1]) for kind in ("students", "teachers"))
    assert students >= 600
    assert students + teachers <= MAX_PEOPLE
    people = client.get(f"/api/demo?students={students}&teachers={teachers}").get_json()["people"]
    assert len(people) == students + teachers
    assert client.get(f"/api/demo?students={students + 1}").status_code == 400
    assert client.get(f"/api/demo?teachers={teachers + 1}").status_code == 400


def test_a_full_list_fits_in_one_request():
    person = {"id": "s1000000000", "type": "student", "lat": 32.123456, "lng": 35.123456, "door": True}
    assert len(json.dumps({**GOOD, "people": [person] * MAX_PEOPLE})) < app.config["MAX_CONTENT_LENGTH"] / 2


@pytest.mark.parametrize("query", ["students=", "students=abc", "students=0", "students=9999", "teachers=-1"])
def test_bad_demo_requests_get_an_arabic_message(client, query):
    _assert_arabic_error(client.get("/api/demo?" + query), 400)


def test_pages(client):
    assert client.get("/").status_code == 200
    assert client.get("/static/importer.js").status_code == 200
    assert client.get("/missing").status_code == 404
