# js-ts/nestjs-basic

A small NestJS API with seeded vulnerabilities. Written for Kawal; no third-party code. **Never
install, build, or run it.** The answer key is [expected.json](expected.json).

It covers the same bug classes as `js-ts/express-basic` in NestJS style, so detection can't depend
on one framework: sources are decorator parameters (`@Query`, `@Body`, `@Param`), the SQL injection
crosses from a controller into a service, and guards are applied per method in
`ReportsController` but per class elsewhere.

| ID                            | Kind    | CWE      | Where                                  | Requirement | Safe look-alike                        |
| ----------------------------- | ------- | -------- | -------------------------------------- | ----------- | -------------------------------------- |
| `sqli-search-through-service` | taint   | CWE-89   | `src/users/users.service.ts:9`         | FR-TAINT-01 | `users.service.ts:13` (bound parameter) |
| `command-injection-render`    | taint   | CWE-78   | `src/reports/reports.controller.ts:25` | FR-TAINT-01 | —                                      |
| `path-traversal-raw`          | taint   | CWE-22   | `src/files/files.controller.ts:15`     | FR-TAINT-01 | `files.controller.ts:20` (contained)   |
| `missing-guard-delete-report` | authz   | CWE-862  | `src/reports/reports.controller.ts:29` | FR-AUTH-01  | `reports.controller.ts:10` (guarded)   |
| `dep-axios-redos`             | dep_cve | CWE-1333 | `package.json:9` (axios 0.21.1)        | FR-SCA-02   | —                                      |

The lockfile is a minimal pnpm lockfile with placeholder integrity values: it describes versions
for analysis and is never installed.
