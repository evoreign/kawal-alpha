# Tests for catalog-bandit.yaml (`opengrep scan --test`). Not run.
import os
import ssl
import subprocess
import tarfile

import paramiko
from Crypto.PublicKey import RSA
from django.utils.html import format_html, mark_safe


def shell(cmd, name):
    # ruleid: python.subprocess.shell-with-built-command
    subprocess.run(cmd, shell=True)
    # ruleid: python.subprocess.shell-with-built-command
    subprocess.Popen("ls " + name, shell=True)
    # ok: python.subprocess.shell-with-built-command
    subprocess.run("ls -l", shell=True)
    # ok: python.subprocess.shell-with-built-command
    subprocess.run(["ls", name])


def unpack(path):
    # ruleid: python.tarfile.extract-without-filter
    tarfile.open(path).extractall("out")
    # ok: python.tarfile.extract-without-filter
    tarfile.open(path).extractall("out", filter="data")


def connect():
    client = paramiko.SSHClient()
    # ruleid: python.paramiko.accepts-unknown-host-keys
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    # ok: python.paramiko.accepts-unknown-host-keys
    client.set_missing_host_key_policy(paramiko.RejectPolicy())


def lookups(User, name):
    # ruleid: python.django.sql-built-from-strings
    User.objects.raw(f"SELECT * FROM users WHERE name = '{name}'")
    # ruleid: python.django.sql-built-from-strings
    User.objects.raw("SELECT * FROM users WHERE name = '%s'" % name)
    # ok: python.django.sql-built-from-strings
    User.objects.raw("SELECT * FROM users WHERE name = %s", [name])


def render(name):
    # ruleid: python.django.mark-safe-of-built-text
    mark_safe(f"<b>{name}</b>")
    # ok: python.django.mark-safe-of-built-text
    mark_safe("<b>fixed</b>")
    # ok: python.django.mark-safe-of-built-text
    format_html("<b>{}</b>", name)


def keys():
    # ruleid: python.crypto.rsa-key-too-small
    RSA.generate(1024)
    # ok: python.crypto.rsa-key-too-small
    RSA.generate(3072)


def tls():
    # ruleid: python.ssl.obsolete-protocol
    context = ssl.SSLContext(ssl.PROTOCOL_TLSv1)
    # ok: python.ssl.obsolete-protocol
    return ssl.create_default_context()


def modes(path):
    # ruleid: python.os.world-writable-mode
    os.chmod(path, 0o777)
    # ruleid: python.os.world-writable-mode
    os.chmod(path, 0o666)
    # ok: python.os.world-writable-mode
    os.chmod(path, 0o640)
    # ok: python.os.world-writable-mode
    os.chmod(path, 0o750)
