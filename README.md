# Kawal: deterministic-first security review for pull requests

> Working name. "Kawal" (Indonesian: _to guard, to escort_).

Kawal is a pull-request security reviewer with a **language-agnostic core**. Languages plug in as
adapters; v1 ships the JavaScript/TypeScript adapter, with Java/Kotlin next. It runs as a
**GitHub App**, either on Kawal's servers or inside your own network, so there's nothing to set up
in CI and no runner minutes to pay for. It analyzes only what a PR changes and reports
vulnerabilities that are **actually reachable and exploitable**. Chains of findings that are only
dangerous together are planned, not built.

Unlike LLM-first reviewers, Kawal's facts come from deterministic static analysis. A decision
model (TypeSafe **Jev**) is planned for bounded judgment calls (triage, classification,
routing), and only when an org enables it. Today no product path calls Jev; the AI review uses
Claude Haiku 5.5 through OpenRouter. Every decision is logged next to the evidence it was
based on. The result is reproducible, auditable, and cheap to run on every push. It is also
self-hostable, with no code leaving your network as long as the AI review stays off (the
default; when it is on, the diff and changed files go to the configured model provider), which is
the bar for regulated customers such as banks.

**Status (2026-11-05):** the deterministic pipeline runs end to end as a GitHub App and as a CLI
(ROADMAP has the detail). Static analysis is closed for now. Today it:

- finds vulnerable dependencies (npm, PyPI, Go; OSV with EPSS and KEV), says which version fixes
  them and why each package is installed (and whether only development uses it), and finds secrets;
- runs Kawal-written code rules for JavaScript/TypeScript, Python, Go, and Terraform (injection,
  traversal, SSRF, redirects, XSS, unsafe deserialization, TLS, weak hashes and tokens, web
  configuration, and plain correctness bugs as advisory findings);
- follows taint across files, through up to two forwarding functions, in JavaScript/TypeScript,
  Python, and Go (ADR-015);
- reads Express, NestJS, Fastify, Koa, Flask, FastAPI, and Go routes and flags a route that lacks
  the guard its siblings have, or a change that removes a guard;
- builds a call graph (without types) and scores findings by whether a route can reach them, also
  for a vulnerable dependency function the application calls (a small curated catalog);
- reports on the pull request: a check, inline comments, a summary with one-click ignores, and
  `/kawal` commands, on Railway with a fresh sandbox VM per scan;
- for a change (a pull request), also works out facts for the developer's own AI assistant, all
  computed by code with no model involved: what changed in the structure (`facts.diff`, package
  `@kawal/facts-diff`), which changed functions to look at first (`facts.risk`, `@kawal/risk`), and a
  short map of the code (`facts.repoMap`, `@kawal/repo-map`);
- renders a Markdown **review report** to paste into your own AI assistant (the `kawal report`
  command, and a folded block in the pull request's summary comment; package `@kawal/report`).
  The summary comment and the check summary start with a status line that says
  what is static and what is AI (it says the AI review is off while that lane is off);
- flags text in a repository that tries to steer an AI reader (hidden characters, instructions aimed
  at a reviewer, hidden comments) as `prompt_injection` findings (`@kawal/injection`).

Not yet: type-aware taint, Next.js/tRPC, chaining, Java/Kotlin, the vulnerable-function
database, and the AI review lane itself. The groundwork above is built; the lane itself is built behind a switch
(`KAWAL_AI_REVIEW=on`, off by default) and has run on the owner's own repositories, not on customers'. The lane is described in
ADR-016, which the owner accepted on 2026-11-05. It is meant to be cheap, fast, extra eyes:
the developer's own AI stays the final judge, and only deterministic facts can block a merge.
An opt-in second prompt (`KAWAL_AI_TEMPLATE=v2`, per repository with `KAWAL_AI_TEMPLATE_REPOS`) caches the shared code between the two
lanes: about half the cost per pull request, about 40% slower, recall the same within noise (docs/EVALUATION.md, "Prompt v2").
An opt-in third piece (`KAWAL_AI_CONTEXT`, with the v2 prompt) adds unchanged documentation paragraphs and the callers of changed functions to the shared prompt, each file scanned for secrets first: it finds rules that live in another file (0 of 6 to 6 of 6 on the weakest one), costs about 8% more, and is for Kawal's own repository first (docs/EVALUATION.md, "Context blocks").
The description below is the target design; the ROADMAP says what is built.

## Project direction

1. **Language-agnostic first.** The core never knows about a specific language; languages plug
   in as adapters.
2. **Deterministic depth.** Adopt the strongest static-analysis and vulnerability-chaining
   research, and build it so every finding is reproducible from facts alone.
3. **Jev last, as an accelerator (planned).** Once the deterministic pipeline is complete, Jev routes work
   and narrows ambiguous cases to make scans faster and cheaper. It is never the source of truth.

## Who it is for

- **Engineering teams** who want security feedback inside the PR, not in a separate dashboard
  weeks later.
- **AppSec teams** drowning in SCA/SAST noise, who need findings ranked by real exposure.
- **Regulated organizations** (banking, finance) that cannot send source code to third-party LLM
  services and must be able to audit why a merge was blocked.

## What it does

| Area                | Capability                                                                     | Based on (js-ts adapter in v1)                                                     |
| ------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Dependency security | Known CVEs in direct and transitive dependencies                               | Lockfile parsing + OSV / GitHub Advisory DB                                        |
|                     | Function-level reachability: is the vulnerable function actually called?       | Jelly call graph + Kawal's vulnerable-function DB                                  |
|                     | Risk-based prioritization                                                      | CVSS vector, EPSS, CISA KEV, reachability, route exposure                          |
|                     | Supply-chain signals                                                           | Install scripts, publish age, maintainer changes, typosquatting, OpenSSF Scorecard |
| First-party code    | Injection / taint findings with the full source→sink path                      | Kawal-written taint rules on the Opengrep/Semgrep engine + ts-morph type pruning   |
|                     | Type-based sanitizer inference (zod, class-validator, enums, numbers)          | TypeScript type checker via ts-morph                                               |
|                     | Entry-point and authorization map; missing-guard detection                     | Framework extractors (Express, NestJS, Next.js, tRPC)                              |
|                     | Secrets and IaC misconfiguration                                               | gitleaks, Checkov                                                                  |
| Chaining            | Multi-step exploit chains across code and infrastructure                       | Capability graph + chain templates evaluated as graph queries                      |
| Decisions           | Triage, unknown-API classification, severity rubric, fix verification, routing | Deterministic rules by default; Jev only if the org enables it                     |
| Delivery            | PR reviews and comments, Checks API annotations, merge gates, SARIF, local CLI | GitHub App on Kawal Cloud or Kawal Self-Hosted; CLI; optional Action later         |
| Cost control        | Incremental analysis, caching, fingerprints, debouncing, budgets               | Content-addressed cache + per-PR state                                             |

## What makes it different

1. **Code-level vulnerability chaining**, including code plus Terraform/Kubernetes context.
2. **An open vulnerable-function database for npm.** Very few npm advisories name the affected
   functions, which is why most SCA tools fall back to package-level noise. Kawal derives them
   from fix commits.
3. **Type-based sanitizer inference for TypeScript.** Validation via zod, class-validator, or
   narrow types prunes false positives that pattern-based tools cannot.
4. **Deterministic, auditable, self-hostable.** Same inputs produce the same findings. Every
   blocked merge can be explained from stored evidence.

## Non-goals (v1)

- General code-style or design review (naming, readability). That requires generative LLMs and is
  not the product's core.
- Dedicated adapters beyond JavaScript/TypeScript in v1. Other languages get baseline coverage
  (Tier 3) through the generic adapter; Java/Kotlin is the next full adapter.
- Discovering new kinds of exploit chains beyond the shipped templates.
- Auto-committing fixes or auto-merging. Kawal suggests; humans decide.

## Language support

The core never contains language-specific logic. Each language is an adapter that emits facts
into one shared security graph, so scoring, chaining, decisions, and reporting work the same for
every language. Coverage is explicit per language:

| Coverage tier    | What you get                                            |
| ---------------- | ------------------------------------------------------- |
| 1 — Full         | Reachability + type-aware taint + framework auth map    |
| 2 — Reachability | Function-level CVE reachability and call paths          |
| 3 — Baseline     | Version-matched CVEs, pattern/taint rules, secrets, IaC |

Today: JavaScript/TypeScript and the other languages are all at Tier 3 (the Tier 1 and Tier 2
certifications are not done; the js-ts adapter reports Tier 3). Next: Java/Kotlin, then Python and Go.

## How it runs

- **Kawal Cloud:** install the GitHub App; Kawal runs the analysis in isolated sandboxes on its
  own infrastructure. Repository code is not stored beyond the scan and is not logged. The AI
  review is off by default; when it is on, the diff and the changed files (lines with a detected
  secret redacted) are sent to the configured model provider (today OpenRouter), and the cache
  keeps the model's replies, which can quote code, for 30 days.
- **Kawal Self-Hosted:** the same images inside your network (Helm or Docker Compose), connected
  to github.com, GitHub Enterprise Cloud, or GitHub Enterprise Server. Helm, Compose and air-gapped
  installs are planned, not built; today Self-Hosted means running `kawal-server` yourself.

Design: ARCHITECTURE §12 (GitHub), §14 (sandbox), §16 (deployment).

## Development

This repository is built mostly by AI coding agents, with humans reviewing. Agents and humans
follow the same rules: start with AGENTS.md.

**Prerequisites:** Git, and pnpm 12 (`npm install -g pnpm@12.12.1`). You don't need to install
Node.js 26 yourself: `pnpm install` downloads the version pinned in `package.json`.

```sh
pnpm install   # dependencies + the pinned Node.js runtime
pnpm check     # the gate: repo checks, format, types, lint, architecture rules, tests
pnpm fix       # auto-format and auto-fix lint problems
pnpm scaffold package <name> --description "One sentence."   # new workspace package
```

**Editor:** open this folder as the workspace root in VS Code and install the recommended
extensions (`.vscode/extensions.json`). Claude Code picks up `CLAUDE.md` and `.claude/settings.json`
from this root.

## Repository map

| Path                              | Contents                                                                 |
| --------------------------------- | ------------------------------------------------------------------------ |
| [apps/](apps/README.md)           | Deployable units: CLI, gateway, control, runner                          |
| [packages/](packages/README.md)   | Language-agnostic core packages                                          |
| [adapters/](adapters/README.md)   | One adapter per language                                                 |
| [rules/](rules/README.md)         | Rule catalogs, shared vocabularies, chain templates                      |
| [schemas/](schemas/README.md)     | JSON Schemas: source of truth for data contracts                         |
| [fixtures/](fixtures/README.md)   | Hostile sample code and test inputs                                      |
| [bench/](bench/README.md)         | Evaluation harness                                                       |
| [deploy/](deploy/README.md)       | Images, Helm charts, Compose, offline bundles                            |
| [tools/](tools/README.md)         | Repository scripts                                                       |
| [templates/](templates/README.md) | Starting points for new packages                                         |
| [docs/](docs/README.md)           | PRD, architecture, roadmap, security, ADRs, conventions, glossary, notes |

## License

No license has been chosen yet. Until one is added, all rights are reserved.
