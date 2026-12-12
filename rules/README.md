# rules/

Rule catalogs, Kawal-written taint rules, framework models, shared vocabularies, and chain
templates. These are data, not code. Rules and layout: AGENTS.md.

| Folder               | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                        | Since |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| `js-ts/semgrep/`     | Tier 3 code rules for JavaScript and TypeScript: SQL, command, code, NoSQL and template injection, path traversal (including "../" removed only once), SQL assembled from quoted values or a parameter pasted into ORDER BY, webhook signatures checked only when present, SSRF, open redirect, XSS, prototype pollution, disabled TLS checks, CORS with credentials, weak password hashes, predictable tokens, and correctness bugs | M1    |
| `python/semgrep/`    | Python (Flask and Django request input): shell command, code and template injection, path traversal, SSRF, open redirect, pickle, unsafe YAML loading, SQL built from strings, disabled TLS checks, Flask debug mode, weak password hashes, predictable tokens, Jinja autoescape off, and correctness bugs                                                                                                                           | M1    |
| `go/semgrep/`        | Go (net/http, chi, gin request input): shell commands, SQL injection, path traversal, SSRF, open redirect, XSS through template.HTML, disabled TLS checks, predictable tokens                                                                                                                                                                                                                                                        | M1    |
| `terraform/semgrep/` | Terraform (AWS): S3 buckets readable by anyone, instances allowing IMDSv1 (`kind: iac`)                                                                                                                                                                                                                                                                                                                                              | M1    |

`<language>/vuln-symbols.yaml` lists which functions of a package an advisory is about (FR-REACH-02); an advisory that is not listed stays "unknown" for reachability. It is written by hand, for npm and PyPI, because their databases (checked 2026-11-03 against OSV's full PyPI and Go dumps) carry no function lists. Go's does: the advisory snapshot keeps each Go advisory's vulnerable functions (`ecosystem_specific.imports`, FR-VDB-01), so Go needs no file here. About one Go advisory in twelve lists functions, and a third of those list only methods, which the call graph can't match without types.

Two files hold catalog rules: weaknesses from the test catalogs of [Bandit](https://github.com/PyCQA/bandit) and [gosec](https://github.com/securego/gosec) (both Apache License 2.0) that Kawal's own rules did not cover, with patterns written by Kawal. Each rule's `metadata.source` names the Bandit test or gosec rule it comes from. See the licenses note.

| File                                 | Rules | What it looks for                                                                                                                                                                                                                           |
| ------------------------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `python/semgrep/catalog-bandit.yaml` | 8     | Shell commands built from non-fixed text, archive extraction without a filter, SSH host keys accepted unchecked, Django raw SQL built from strings, built text marked safe, short RSA keys, obsolete SSL/TLS versions, world-writable modes |
| `go/semgrep/catalog-gosec.yaml`      | 5     | pprof exposed on the default mux, file modes open to others, broken ciphers (DES, RC4), short RSA keys, TLS minimum version below 1.2                                                                                                       |

The shared vocabularies (`common/capabilities.yaml`) and the sink and sanitizer catalogs arrive in
M3; chain templates in M4 (ROADMAP).

## Code rules (`<language>/semgrep/`)

Semgrep-syntax rules that `@kawal/taint` runs with Opengrep in the analyze image (ADR-012). Every
rule file `<name>.yaml` sits next to its examples, `<name>.<ext>`, sample code with comments on
the line above each place the rule must report (`// ruleid: <id>`) and must not report
(`// ok: <id>`).

- Check the examples: `pnpm exec vitest run apps/cli/test/rules.test.ts` runs Opengrep's test
  mode in the analyze image (build it first with `pnpm images:build`).
- `packages/taint/src/rules.test.ts` checks the conventions: an id that starts with the language
  folder, a title and CWE in `metadata`, no `$` in the message (Opengrep would paste the matched
  code there, and findings never quote code), and at least one `ruleid` and one `ok` example.
- The fixtures' answer keys must still pass: `pnpm exec vitest run apps/cli/test/fixtures.test.ts`.
- The examples are deliberately vulnerable code: ESLint and Prettier skip them, and nothing
  compiles or runs them.
- A rule with `metadata.kind: iac` reports infrastructure findings (`kind: iac`); `metadata.kind: bug` reports an advisory correctness bug (`kind: bug`, tier info); others report `taint`.
- Bug rules (`bugs.yaml`) carry a CWE and a plain message, which the PR explanation shows as is.
- Any change to a rule changes the rule-set version recorded in every result and finding
  (FR-UX-11).
- A rule may carry `fix-regex:` (or `fix:`) for a change that is mechanical, local, and safe (FR-UX-12): flipping a security flag back on, a drop-in safe function. Opengrep gives the fix for the matched range only; Kawal builds the whole line and offers it as a one-click suggested change. Quote a `replacement:` that has `: `. Put the expected result next to the examples as `<name>.fixed.<ext>` (Opengrep test mode checks it). Skip any fix that could change behavior in a way that needs judgment, and any rule whose match can include parentheses of its context (such as `NaN` comparisons in `if (...)`).
