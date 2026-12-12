# go/http-interfile

A small Go net/http service whose path traversal spans two packages: the handler takes the request
value, `internal/files` reads the file. Written for Kawal; no third-party code. **Never build or
run it.** The answer key is [expected.json](expected.json).

| ID                        | Kind  | CWE    | Where                          | Requirement | Safe look-alike                 |
| ------------------------- | ----- | ------ | ------------------------------ | ----------- | ------------------------------- |
| `path-traversal-download` | taint | CWE-22 | `internal/files/files.go:6`    | FR-TAINT-01 | `main.go:16` (`filepath.Base`)  |

The source is `r.URL.Query()` at `main.go:11`; the finding is at the `os.ReadFile` in `files.go`.
