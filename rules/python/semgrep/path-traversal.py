# Tests for path-traversal.yaml (`opengrep scan --test`). Not run.
import os

from flask import Flask, request, send_file
from werkzeug.utils import secure_filename

app = Flask(__name__)
STORAGE = "/srv/storage"


@app.route("/raw")
def raw():
    name = request.args.get("name")
    # ruleid: python.path-traversal.file-from-request-input
    return open(os.path.join(STORAGE, name)).read()


@app.route("/download")
def download():
    # ruleid: python.path-traversal.file-from-request-input
    return send_file(STORAGE + "/" + request.args["file"])


@app.route("/delete", methods=["POST"])
def delete():
    # ruleid: python.path-traversal.file-from-request-input
    os.remove(os.path.join(STORAGE, request.form["file"]))
    return "ok"


@app.route("/safe")
def safe():
    name = os.path.basename(request.args.get("name", ""))
    # ok: python.path-traversal.file-from-request-input
    return open(os.path.join(STORAGE, name)).read()


@app.route("/upload", methods=["POST"])
def upload():
    name = secure_filename(request.files["f"].filename)
    # ok: python.path-traversal.file-from-request-input
    return send_file(os.path.join(STORAGE, name))


@app.route("/fixed")
def fixed():
    # ok: python.path-traversal.file-from-request-input
    return open("/srv/storage/readme.txt").read()
