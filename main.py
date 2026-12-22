"""Web server for the school-bus route planner (pilot).

Run locally:   python main.py      -> http://localhost:5000
On Replit:     press Run (see .replit). The app listens on $PORT if set.

The server keeps no data: the browser sends the pins and settings with each
"plan" request and gets the routes back. Nothing is stored on the server.
"""
import os

from flask import Flask, jsonify, request, send_from_directory

from planner import DEFAULTS, PlanError, make_demo, plan_routes

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.json.ensure_ascii = False

MAX_PEOPLE = 600  # keeps a single request's solve time reasonable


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
    students = max(1, min(int(request.args.get("students", 60)), 400))
    teachers = max(0, min(int(request.args.get("teachers", 8)), 40))
    return jsonify(make_demo(city, students, teachers))


@app.post("/api/plan")
def plan():
    data = request.get_json(silent=True) or {}
    if len(data.get("people", [])) > MAX_PEOPLE:
        return jsonify({"error": f"الحد الأقصى في النسخة التجريبية {MAX_PEOPLE} شخص."}), 400
    data["time_limit_sec"] = max(1, min(int(data.get("time_limit_sec", 10) or 10), 30))
    try:
        return jsonify(plan_routes(data))
    except PlanError as e:
        return jsonify({"error": str(e)}), 400


@app.get("/healthz")
def health():
    return "ok"


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)), debug=False)
