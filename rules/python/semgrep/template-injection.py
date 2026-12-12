# Tests for template-injection.yaml (`opengrep scan --test`). Not run.
from flask import Flask, render_template, render_template_string, request
from jinja2 import Template

app = Flask(__name__)


@app.route("/preview", methods=["POST"])
def preview():
    # ruleid: python.template-injection.template-from-request-input
    return render_template_string(request.form["template"])


@app.route("/hello")
def hello():
    # ruleid: python.template-injection.template-from-request-input
    return render_template_string("Hello " + request.args["name"])


@app.route("/jinja", methods=["POST"])
def jinja():
    # ruleid: python.template-injection.template-from-request-input
    return Template(request.get_data(as_text=True)).render()


@app.route("/data")
def data():
    # ok: python.template-injection.template-from-request-input
    return render_template_string("Hello {{ name }}", name=request.args["name"])


@app.route("/file")
def from_file():
    # ok: python.template-injection.template-from-request-input
    return render_template("hello.html", name=request.args["name"])
