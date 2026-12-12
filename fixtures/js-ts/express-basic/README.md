# js-ts/express-basic

A small Express API (TypeScript) with seeded vulnerabilities. Written for Kawal; no third-party
code. **Never install, build, or run it.** The answer key is [expected.json](expected.json).

| ID                         | Kind     | CWE     | Where                          | Requirement | Safe look-alike                  |
| -------------------------- | -------- | ------- | ------------------------------ | ----------- | -------------------------------- |
| `sqli-user-search`         | taint    | CWE-89  | `src/routes/users.ts:10`       | FR-TAINT-01 | `users.ts:15` (bound parameter)  |
| `command-injection-ping`   | taint    | CWE-78  | `src/routes/tools.ts:12`       | FR-TAINT-01 | `tools.ts:22` (execFile, regex)  |
| `path-traversal-raw-file`  | taint    | CWE-22  | `src/routes/files.ts:11`       | FR-TAINT-01 | `files.ts:16` (basename + root)  |
| `ssrf-proxy`               | taint    | CWE-918 | `src/routes/proxy.ts:10`       | FR-TAINT-01 | `proxy.ts:19` (host allowlist)   |
| `missing-auth-delete-user` | authz    | CWE-862 | `src/routes/users.ts:19`       | FR-AUTH-01  | the guarded sibling routes       |
| `dep-lodash-template`      | dep_cve  | CWE-94  | `package.json:10` (lodash)     | FR-SCA-02   | —                                |
| `hardcoded-jwt-secret`     | secret   | CWE-798 | `src/config.ts:7`              | FR-SEC-01   | —                                |

`dep-lodash-template`: lodash 4.17.15 is affected by CVE-2021-23337 (GHSA-35jh-r3h4-6jhm), and the
vulnerable `_.template` is called with request input at `src/routes/tools.ts:28`, so a Tier 2
analysis should mark it reachable.

The JWT secret `kawal-test-Qx7mPfNsHdBjYcGeKzTvLrWa` is synthetic and never used anywhere. It is
built to be found by gitleaks (Kawal's secret scanner; verified with gitleaks 8.30.1, rule
`generic-api-key`, entropy 4.76) while third-party scanners on this repository stay quiet:
GitGuardian's generic detector skips values containing `test` or fewer than two digits. Kawal's
own rules must keep reporting values like it, because real credentials can contain `test` too
(for example Stripe's `sk_test_` keys). Don't change it without re-checking both.

`/proxy/allowed` refuses redirects (`redirect: 'error'`), so an allowlisted host can't bounce
the request elsewhere; that is what makes it the safe look-alike of `/proxy`.
