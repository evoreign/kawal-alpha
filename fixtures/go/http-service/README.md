# go/http-service

A Go net/http module (`main.go`) with one seeded instance each of seven weaknesses, every one next
to a safe look-alike. Written for Kawal; no third-party code. **Never install, build, run, or
"fix" it.** The answer key is [expected.json](expected.json).

It tests the Go rules (FR-TAINT-01): each seeded weakness must be reported at its line, and no
look-alike may be. Lines: SQL injection 23, path traversal 34, SSRF 44, open redirect 54, XSS 62,
TLS verification 70, predictable token 78.
