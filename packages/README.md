# packages/

The language-agnostic core: one workspace package per folder, named `@kawal/<folder>`. Rules for
working here: AGENTS.md. Design: ARCHITECTURE §3.

Packages are created with `pnpm scaffold package <name>` when their milestone starts. Until then
they appear here only as planned. The AI review lane's code follows
ADR-016 (accepted 2026-11-05): `review-input` and `decision`
exist; model calls live only in `decision`, and the key stays in the control plane.

| Package        | Purpose                                                                                                                                                                                                    | First needed | Status      |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----------- |
| `core`         | Types, Finding model, fingerprints, config, schema validation, scoring, gate                                                                                                                               | M0           | In progress |
| `cache`        | Content-addressed cache (filesystem + SQLite for the CLI; object storage for the service)                                                                                                                  | M0           | Planned     |
| `sandbox`      | `SandboxRuntime`: gVisor, microVM, hardened Docker (dev only)                                                                                                                                              | M0           | In progress |
| `fetch`        | Safe repository snapshot for the fetch stage                                                                                                                                                               | M0           | Planned     |
| `adapter-sdk`  | `LanguageAdapter` interface, protocol types, conformance kit                                                                                                                                               | M0           | In progress |
| `adapter-host` | Discovers, launches, and talks to adapters (in-process or JSON-RPC)                                                                                                                                        | M0           | In progress |
| `pipeline`     | The staged scan job (fetch, resolve, analyze) shared by the CLI and the runner                                                                                                                             | M0           | In progress |
| `decision`     | The AI review lane: prompt builder, reply parser, mechanical checks, budget, `ReviewProvider` with an OpenRouter provider (behind a control-plane transport) and a fake one, and the lane runner (ADR-016) | M0           | In progress |
| `report`       | Pure rendering: the copy-paste review report and status line now; SARIF, check-run output, comments later                                                                                                  | M0           | In progress |
| `advisories`   | OSV/GHSA/EPSS/KEV snapshot builder                                                                                                                                                                         | M1           | In progress |
| `facts-diff`   | What changed in the structure between a change's base and head (routes, guards, reachability, taint, packages)                                                                                             | AI lane P1   | In progress |
| `risk`         | Ranks a change's functions and files by where attention should go first, from the scan's facts                                                                                                             | AI lane P1   | In progress |
| `repo-map`     | A bounded map of the scanned code: modules, hub functions, sinks, main dependencies                                                                                                                        | AI lane P1   | In progress |
| `review-input` | The model's input for a pull request, built in the sandbox: diff and changed files, cleaned, numbered, in risk-ordered chunks (ADR-016, proposed)                                                          | AI lane P2   | In progress |
| `injection`    | Finds text in a repository that tries to steer an AI reader: hidden characters, reviewer-addressed text, hidden comments                                                                                   | AI lane P1   | In progress |
| `authz`        | Access-control checks over extracted routes (missing-guard anomaly)                                                                                                                                        | M3           | In progress |
| `reachability` | Language-neutral reachability over the call graph: routes that reach code findings and vulnerable dependency functions                                                                                     | M2           | In progress |
| `sca`          | Advisory matching over resolved dependency trees                                                                                                                                                           | M1           | In progress |
| `secrets`      | gitleaks wrapper with redaction                                                                                                                                                                            | M1           | In progress |
| `taint`        | Taint engine: Kawal-written rules on Opengrep (Tier 3 rules; values followed across files by summaries joined to the call graph)                                                                           | M1           | In progress |
| `vulndb`       | Vulnerable-symbol database: import (M1), derivation and review (M5)                                                                                                                                        | M1           | Planned     |
| `graph`        | Security graph: nodes, edges, query API                                                                                                                                                                    | M2           | Planned     |
| `chain`        | Chain templates and engine                                                                                                                                                                                 | M4           | Planned     |
| `iac`          | Checkov wrapper and IaC fact extraction                                                                                                                                                                    | M4           | Planned     |
| `supply-chain` | Registry metadata signals                                                                                                                                                                                  | M4           | Planned     |
| `github`       | GitHub API client: App auth, checks, reviews, comments, rate limits (control plane)                                                                                                                        | M6a          | In progress |
| `state`        | Service state: SQLite for small Self-Hosted installs; PostgreSQL for Cloud (control plane)                                                                                                                 | M6a          | In progress |
| `queue`        | Job queue and fair scheduler (control plane)                                                                                                                                                               | M6a          | Planned     |

When a package is created, change its status to "In progress", and to "Done" when its milestone's
exit criteria pass.
