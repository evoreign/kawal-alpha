# Tests for command-injection.yaml (`opengrep scan --test`). Not run.
import os
import shlex
import subprocess

from flask import Flask, request

app = Flask(__name__)


@app.route("/ping")
def ping():
    host = request.args.get("host")
    # ruleid: python.command-injection.shell-command-from-request-input
    os.system("ping -c 1 " + host)
    return "ok"


@app.route("/lookup")
def lookup():
    # ruleid: python.command-injection.shell-command-from-request-input
    out = subprocess.check_output(f"nslookup {request.args['name']}", shell=True)
    return out


@app.route("/popen")
def popen():
    name = request.form["name"]
    # ruleid: python.command-injection.shell-command-from-request-input
    return os.popen(f"cat /srv/{name}").read()


@app.route("/quoted")
def quoted():
    host = shlex.quote(request.args.get("host", ""))
    # ok: python.command-injection.shell-command-from-request-input
    os.system("ping -c 1 " + host)
    return "ok"


@app.route("/list")
def listed():
    host = request.args.get("host", "")
    # ok: python.command-injection.shell-command-from-request-input
    subprocess.run(["ping", "-c", "1", host], check=True)
    return "ok"


@app.route("/fixed")
def fixed():
    # ok: python.command-injection.shell-command-from-request-input
    os.system("uptime")
    return "ok"


@app.route("/calc")
def calc():
    # ruleid: python.code-injection.eval-of-request-input
    return str(eval(request.args["expression"]))


@app.route("/run", methods=["POST"])
def run():
    # ruleid: python.code-injection.eval-of-request-input
    exec(request.get_json()["code"])
    return "ok"


@app.route("/number")
def number():
    # ok: python.code-injection.eval-of-request-input
    return str(eval("1 + " + str(int(request.args["n"]))))


@app.route("/literal")
def literal():
    import ast

    # ok: python.code-injection.eval-of-request-input
    return str(eval("[1, 2]")) + str(ast.literal_eval(request.args["data"]))
