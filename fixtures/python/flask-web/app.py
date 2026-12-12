import hashlib
import os
import pickle
import random
import secrets
import shlex

import requests
from flask import Flask, redirect, render_template_string, request, send_file
from jinja2 import Environment, select_autoescape
from werkzeug.utils import secure_filename

app = Flask(__name__)
STORAGE = "/srv/storage"


@app.route("/ping")
def ping():
    host = request.args.get("host", "")
    os.system("ping -c 1 " + host)
    return "ok"


@app.route("/ping-safe")
def ping_safe():
    host = shlex.quote(request.args.get("host", ""))
    os.system("ping -c 1 " + host)
    return "ok"


@app.route("/calc")
def calc():
    return str(eval(request.args["expression"]))


@app.route("/calc-safe")
def calc_safe():
    return str(eval("1 + " + str(int(request.args["n"]))))


@app.route("/file")
def read_file():
    return open(os.path.join(STORAGE, request.args["name"])).read()


@app.route("/file-safe")
def read_file_safe():
    name = secure_filename(request.args["name"])
    return send_file(os.path.join(STORAGE, name))


@app.route("/fetch")
def fetch():
    return requests.get(request.args["url"]).text


@app.route("/fetch-safe")
def fetch_safe():
    return requests.get(f"https://api.github.com/repos/{request.args['name']}").text


@app.route("/go")
def go():
    return redirect(request.args["next"])


@app.route("/go-safe")
def go_safe():
    return redirect(f"/sections/{request.args['id']}")


@app.route("/preview", methods=["POST"])
def preview():
    return render_template_string(request.form["template"])


@app.route("/preview-safe", methods=["POST"])
def preview_safe():
    return render_template_string("Hello {{ name }}", name=request.form["name"])


@app.route("/restore", methods=["POST"])
def restore():
    return str(pickle.loads(request.get_data()))


@app.route("/cache")
def cache():
    with open("/var/cache/app.pkl", "rb") as handle:
        return str(pickle.load(handle))


def call_partner(url):
    return requests.get(url, verify=False)


def call_partner_checked(url):
    return requests.get(url, verify=True)


def store_password(password):
    return hashlib.md5(password.encode()).hexdigest()


def etag(body):
    return hashlib.md5(body).hexdigest()


def new_reset_token():
    reset_token = "".join(random.choice("abcdef0123456789") for _ in range(16))
    return reset_token


def new_api_token():
    api_token = secrets.token_urlsafe(32)
    return api_token


unsafe_env = Environment(autoescape=False)
safe_env = Environment(autoescape=select_autoescape())

if __name__ == "__main__":
    app.run(debug=True)
