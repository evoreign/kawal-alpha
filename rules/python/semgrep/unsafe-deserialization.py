# Tests for unsafe-deserialization.yaml (`opengrep scan --test`). Not run.
import json
import pickle

from flask import Flask, request

app = Flask(__name__)


@app.route("/load", methods=["POST"])
def load():
    # ruleid: python.deserialization.pickle-of-request-input
    obj = pickle.loads(request.get_data())
    return str(obj)


@app.route("/restore", methods=["POST"])
def restore():
    blob = request.files["state"].read()
    # ruleid: python.deserialization.pickle-of-request-input
    return str(pickle.loads(blob))


@app.route("/json", methods=["POST"])
def from_json():
    # ok: python.deserialization.pickle-of-request-input
    return str(json.loads(request.get_data()))


@app.route("/cache")
def cache():
    with open("/var/cache/app.pkl", "rb") as handle:
        # ok: python.deserialization.pickle-of-request-input
        return str(pickle.load(handle))
