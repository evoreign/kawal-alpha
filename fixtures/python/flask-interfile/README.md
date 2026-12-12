# python/flask-interfile

A small Flask app whose path traversal spans two files: the route takes the request value, the
storage module opens the file. Written for Kawal; no third-party code. **Never install, build, or
run it.** The answer key is [expected.json](expected.json).

| ID                          | Kind  | CWE    | Where                     | Requirement | Safe look-alike                       |
| --------------------------- | ----- | ------ | ------------------------- | ----------- | ------------------------------------- |
| `path-traversal-report`     | taint | CWE-22 | `storage/reader.py:2`     | FR-TAINT-01 | `app.py:17` (`os.path.basename`)      |

The source is `request.args` at `app.py:12`; the finding is at the `open` in `reader.py`.
