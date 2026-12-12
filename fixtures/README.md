# fixtures/

Intentionally vulnerable sample apps, PR scenarios, webhook payloads, and attack cases used by
tests. **Hostile content: read AGENTS.md before touching anything here.**

| Fixture                                                         | What it is                                                                 | Seeded / safe |
| --------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------- |
| [js-ts/express-basic](js-ts/express-basic/README.md)            | Express API: SQLi, command injection, traversal, SSRF, missing auth, lodash CVE, secret | 7 / 4 |
| [js-ts/nestjs-basic](js-ts/nestjs-basic/README.md)              | NestJS API: the same classes through decorators, services, and guards      | 5 / 3         |
| [polyglot/shop](polyglot/shop/README.md)                        | TypeScript, Python, Go, and Terraform in one repo (M1's exit test)         | 8 / 5         |
| [multi-push/sqli-lifecycle](multi-push/sqli-lifecycle/README.md) | One PR over three pushes: new, still open after a line shift, resolved     | 1–2 per push  |
| [js-ts/express-web](js-ts/express-web/README.md)                | Express: open redirect, XSS, eval, NoSQL injection, prototype pollution, template injection, TLS off, CORS, MD5 password, Math.random token | 10 / 11 |
| [python/flask-web](python/flask-web/README.md)                  | Flask: shell command, eval, traversal, SSRF, redirect, template injection, pickle, TLS off, MD5, token, Jinja autoescape, debug mode | 12 / 11 |
| [go/http-service](go/http-service/README.md)                    | Go net/http: SQL injection, traversal, SSRF, redirect, template.HTML XSS, TLS off, math/rand token | 7 / 7 |
| [polyglot/bug-patterns](polyglot/bug-patterns/README.md)        | Plain correctness bugs (NaN comparison, async forEach, mutable default, …), reported as advisory `bug` findings | 9 / 9 |
| [js-ts/logic-bugs](js-ts/logic-bugs/README.md)                  | Business-logic errors no rule can see (wrong percent scale, inverted refund check, …): the test set for any review beyond patterns | 8 / 8 |

Every fixture folder has an `expected.json` answer key (`schemas/fixture-expectations.schema.json`):
the seeded vulnerabilities with their exact location, CWE, requirement, and the lowest coverage tier
expected to find them (dependency entries also name their advisory, e.g. `CVE-2021-23337`, so one
CVE can't stand in for another on the same line); look-alike safe code that must not be flagged;
and the scan metadata expected today. `apps/cli/test/fixtures.test.ts` checks every key and scans
every fixture. From M1 it also compares findings with the keys (recall from `vulnerabilities`,
precision from `safe`). An entry marked `analysis: review` (the logic-bugs fixture) needs a reader
who knows what the code should do: scans are not expected to report it, but must stay quiet on its
safe twin. The fixtures also check reachability: the NestJS controller-to-service chain, the Flask
handler, and the Express route that reaches the vulnerable `lodash.template`.

Planned: GitHub webhook payloads (M6a) and the red-team suite in `attacks/` (SECURITY.md §5).
