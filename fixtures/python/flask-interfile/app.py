import os

from flask import Flask, request

from storage.reader import read_report

app = Flask(__name__)


@app.route("/reports")
def report():
    return read_report(request.args.get("name", ""))


@app.route("/reports/safe")
def report_safe():
    return read_report(os.path.basename(request.args.get("name", "")))
