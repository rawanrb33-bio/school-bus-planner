# Running this project on Replit

This project is a Flask web app. The `Start application` workflow runs it with
`python main.py` on port 5000. Publishing uses gunicorn with threads, set in
`.replit`.

To install dependencies in a fresh environment:

```bash
pip install -r requirements.txt
```

No API keys or database are required. Student names, house numbers and descriptions
stay in the browser. The server gets ids, locations, pickup preferences and settings
when it calculates routes, and never names.

To run the tests (about a minute and a half):

```bash
pip install pytest
python -m pytest tests
node --test tests/*.test.js
```
