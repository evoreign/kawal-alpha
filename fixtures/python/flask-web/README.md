# python/flask-web

A Flask module (`app.py`) with one seeded instance each of twelve weaknesses, most next to a safe
look-alike. Written for Kawal; no third-party code. **Never install, build, run, or "fix" it.** The
answer key is [expected.json](expected.json).

It tests the Python rules (FR-TAINT-01): each seeded weakness must be reported at its line, and no
look-alike may be. Lines: shell command 20, eval 33, path traversal 43, SSRF 54, open redirect 64,
template injection 74, pickle 84, TLS verification 94, MD5 password hash 102, predictable token
110, Jinja autoescape 119, Flask debug 123. Look-alikes are in `expected.json`.
