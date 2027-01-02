"""Web server for the school-bus route planner (pilot).

Run locally:   python main.py      -> http://localhost:5000
On Replit:     press Run (see .replit). The app listens on $PORT if set.

The server keeps no data: the browser sends the locations and settings with each
"plan" request and gets the routes back. Nothing is stored on the server, and
names, house numbers and descriptions are never sent to it.
"""
import os
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from flask import Flask, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException

from planner import DEFAULTS, PLACES, PlanError, make_demo, number_between, plan_routes

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.json.ensure_ascii = False
app.config["MAX_CONTENT_LENGTH"] = 512 * 1024  # a full list of 1,000 people is well under this


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/parents")
def parents():
    """The page where a family writes down where the bus must come. It makes a WhatsApp message."""
    return send_from_directory(app.static_folder, "parents.html")


@app.get("/api/places")
def places():
    """Streets, neighbourhoods and landmarks with these words in their name."""
    lat = number_between(request.args.get("lat", 31.95), -90, 90, "خط العرض")
    lng = number_between(request.args.get("lng", 35.91), -180, 180, "خط الطول")
    return jsonify(PLACES.search(request.args.get("q", "")[:80], lat, lng))


class StayHere(urllib.request.HTTPRedirectHandler):
    """Reads where a link leads without going there."""

    def redirect_request(self, *_):
        return None


@app.post("/api/link")
def long_link():
    """Gives the full address behind a short Google Maps link (maps.app.goo.gl), because
    only the full one holds the position. It asks nobody but Google's own link shortener."""
    link = (request.get_json(silent=True) or {}).get("link")
    parts = urlsplit(link if isinstance(link, str) else "")
    if parts.scheme != "https" or not (parts.netloc == "maps.app.goo.gl" or parts.netloc == "goo.gl" and parts.path.startswith("/maps/")):
        raise PlanError("هذا ليس رابط موقع من خرائط Google.")
    try:
        urllib.request.build_opener(StayHere).open(urllib.request.Request(link, method="HEAD"), timeout=6).close()
    except urllib.error.HTTPError as e:  # a redirect ends up here, because we stay where we are
        if e.headers.get("Location"):
            return jsonify({"link": e.headers["Location"]})
    except OSError:
        pass
    raise PlanError("تعذّر فتح رابط خرائط Google. افتحه وضع الدبوس على الخريطة بنفسك.")


@app.get("/api/defaults")
def defaults():
    return jsonify(DEFAULTS)


@app.get("/api/demo")
def demo():
    city = request.args.get("city", "irbid")
    if city not in ("irbid", "amman"):
        city = "irbid"
    students = number_between(request.args.get("students", 60), 1, 900, "عدد الطلاب")
    teachers = number_between(request.args.get("teachers", 10), 0, 100, "عدد المعلمين")
    return jsonify(make_demo(city, int(students), int(teachers)))


@app.post("/api/plan")
def plan():
    return jsonify(plan_routes(request.get_json(silent=True)))


@app.get("/healthz")
def health():
    return "ok"


@app.errorhandler(PlanError)
def user_error(e):
    return jsonify({"error": str(e), "ids": e.ids}), 400


@app.errorhandler(Exception)
def other_error(e):
    """The browser always gets a message it can show, never an English error page."""
    if isinstance(e, HTTPException) and not request.path.startswith("/api/"):
        return e
    if isinstance(e, HTTPException) and e.code < 500:
        return jsonify({"error": "الطلب غير صالح. حدّث الصفحة وحاول مرة أخرى."}), e.code
    app.logger.exception("Unexpected error on %s", request.path)
    return jsonify({"error": "حدث خطأ في الخادم. حاول مرة أخرى."}), 500


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)), debug=False)
