"""Web server for the school-bus route planner (pilot).

Run locally:   python main.py      -> http://localhost:5000
On Replit:     press Run (see .replit). The app listens on $PORT if set.

The server keeps no data: the browser sends the locations and settings with each
"plan" request and gets the routes back. Nothing is stored on the server, and
names are never sent to it.
"""
import os

from flask import Flask, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException

from planner import DEFAULTS, PlanError, make_demo, number_between, plan_routes

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.json.ensure_ascii = False
app.config["MAX_CONTENT_LENGTH"] = 512 * 1024  # a full list of 1,000 people is well under this


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/defaults")
def defaults():
    return jsonify(DEFAULTS)


@app.get("/api/demo")
def demo():
    city = request.args.get("city", "irbid")
    if city not in ("irbid", "amman"):
        city = "irbid"
    students = number_between(request.args.get("students", 60), 1, 900, "عدد الطلاب")
    teachers = number_between(request.args.get("teachers", 8), 0, 100, "عدد المعلمين")
    return jsonify(make_demo(city, int(students), int(teachers)))


@app.post("/api/plan")
def plan():
    return jsonify(plan_routes(request.get_json(silent=True)))


@app.get("/healthz")
def health():
    return "ok"


@app.errorhandler(PlanError)
def user_error(e):
    return jsonify({"error": str(e)}), 400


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
