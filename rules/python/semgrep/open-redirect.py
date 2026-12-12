# Tests for open-redirect.yaml (`opengrep scan --test`). Not run.
from flask import Flask, redirect, request, url_for

app = Flask(__name__)


@app.route("/go")
def go():
    # ruleid: python.open-redirect.redirect-to-request-input
    return redirect(request.args["next"])


@app.route("/go-form", methods=["POST"])
def go_form():
    target = request.form.get("target")
    # ruleid: python.open-redirect.redirect-to-request-input
    return redirect(target)


@app.route("/section")
def section():
    # ok: python.open-redirect.redirect-to-request-input
    return redirect(f"/sections/{request.args['id']}")


@app.route("/named")
def named():
    # ok: python.open-redirect.redirect-to-request-input
    return redirect(url_for("index", next=request.args.get("next")))


@app.route("/fixed")
def fixed():
    # ok: python.open-redirect.redirect-to-request-input
    return redirect("/dashboard")
