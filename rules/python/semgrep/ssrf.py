# Tests for ssrf.yaml (`opengrep scan --test`). Not run.
import requests
from flask import Flask, request

app = Flask(__name__)


@app.route("/proxy")
def proxy():
    # ruleid: python.ssrf.request-to-outbound-url
    return requests.get(request.args["url"]).text


@app.route("/proxy-post", methods=["POST"])
def proxy_post():
    url = request.get_json()["target"]
    # ruleid: python.ssrf.request-to-outbound-url
    return requests.post(url, json={}).text


@app.route("/repo")
def repo():
    name = request.args["name"]
    # ok: python.ssrf.request-to-outbound-url
    return requests.get(f"https://api.github.com/repos/{name}").text


@app.route("/repo-concat")
def repo_concat():
    # ok: python.ssrf.request-to-outbound-url
    return requests.get("https://api.github.com/users/" + request.args["user"]).text


@app.route("/fixed")
def fixed():
    # ok: python.ssrf.request-to-outbound-url
    return requests.get("https://api.github.com/zen").text
