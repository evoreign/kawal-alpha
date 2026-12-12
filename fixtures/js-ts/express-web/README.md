# js-ts/express-web

An Express module (`src/routes.ts`) with one seeded instance each of ten web weaknesses, every one
next to a safe look-alike. Written for Kawal; no third-party code. **Never install, build, run, or
"fix" it.** The answer key is [expected.json](expected.json).

It tests the rules added after the first four (FR-TAINT-01): each seeded weakness must be reported at
its line, and no look-alike may be.

| ID | CWE | Where | Safe look-alike |
| --- | --- | --- | --- |
| `open-redirect-next` | CWE-601 | `src/routes.ts:23` | `:31` (host allowlist) |
| `reflected-xss-hello` | CWE-79 | `:35` | `:39` (escaped) |
| `eval-calc` | CWE-95 | `:43` | `:49` (lookup table) |
| `nosql-login` | CWE-943 | `:53` | `:58` (string cast) |
| `prototype-pollution-settings` | CWE-1321 | `:63` | `:67` (pick fields) |
| `template-injection-preview` | CWE-1336 | `:71` | `:75` (fixed template) |
| `tls-verification-disabled` | CWE-295 | `:19` | `:20` (verification on) |
| `cors-any-origin-credentials` | CWE-942 | `:16` | `:17` (listed origin) |
| `weak-password-hash` | CWE-328 | `:79` | `:83` (MD5 of a body, not a password) |
| `predictable-reset-token` | CWE-338 | `:87` | `:92` (jitter, not a secret) |
