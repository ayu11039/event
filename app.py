from __future__ import annotations

import os
import webbrowser
from threading import Timer

from flask import Flask, jsonify, request, send_from_directory

from eventernote import EventernoteError, get_year_events, normalize_user_id

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
app = Flask(__name__, static_folder=os.path.join(BASE_DIR, "static"), static_url_path="/static")
app.config["JSON_AS_ASCII"] = False


@app.after_request
def add_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/health")
def health():
    return jsonify({"ok": True})


@app.get("/api/events")
def api_events():
    try:
        user_id = normalize_user_id(request.args.get("user_id", ""))
        year = int(request.args.get("year", "0"))
        if not 2000 <= year <= 2100:
            raise EventernoteError("対象年を選択してください。")
        result = get_year_events(user_id, year)
        return jsonify(result)
    except ValueError:
        return jsonify({"error": "年の指定が正しくありません。"}), 400
    except EventernoteError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        app.logger.exception("Unexpected Eventernote fetch failure")
        return jsonify({"error": "取得処理で予期しないエラーが発生しました。時間をおいて再度お試しください。"}), 500


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    if os.environ.get("OPEN_BROWSER", "1") == "1":
        Timer(1.0, lambda: webbrowser.open_new_tab(f"http://127.0.0.1:{port}")).start()
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
