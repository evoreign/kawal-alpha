# Tests for insecure-config.yaml (`opengrep scan --test`). Not run.
import hashlib
import random
import secrets
import ssl

import requests
from flask import Flask
from jinja2 import Environment, select_autoescape

app = Flask(__name__)


def fetch_insecure(url):
    # ruleid: python.tls.verification-disabled
    return requests.get(url, verify=False)


def context_insecure():
    # ruleid: python.tls.verification-disabled
    return ssl._create_unverified_context()


def fetch_checked(url):
    # ok: python.tls.verification-disabled
    return requests.get(url, verify=True)


def fetch_default(url):
    # ok: python.tls.verification-disabled
    return requests.get(url)


if __name__ == "__main__":
    # ruleid: python.flask.debug-mode-enabled
    app.run(debug=True)

# ok: python.flask.debug-mode-enabled
app.run(host="0.0.0.0")


def store_password(password):
    # ruleid: python.crypto.weak-password-hash
    return hashlib.md5(password.encode()).hexdigest()


def store_secret(secret):
    # ruleid: python.crypto.weak-password-hash
    return hashlib.sha1(secret).hexdigest()


def etag(body):
    # ok: python.crypto.weak-password-hash
    return hashlib.md5(body).hexdigest()


def hash_password(password):
    # ok: python.crypto.weak-password-hash
    return hashlib.sha256(password.encode()).hexdigest()


# ruleid: python.crypto.predictable-token
reset_token = "".join(random.choice("abcdef0123456789") for _ in range(16))

# ruleid: python.crypto.predictable-token
session_id = str(random.randint(0, 10**9))

# ok: python.crypto.predictable-token
jitter = random.random()

# ok: python.crypto.predictable-token
api_token = secrets.token_urlsafe(32)

# ruleid: python.jinja.autoescape-off
unsafe_env = Environment(autoescape=False)

# ok: python.jinja.autoescape-off
safe_env = Environment(autoescape=select_autoescape())
