# @kawal/taint

The taint engine: runs Kawal-written rules with Opengrep on the files in scope and turns matches into code findings.

|           |                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------- |
| Location  | `packages/taint`                                                                                      |
| Kind      | package                                                                                               |
| Status    | In progress (M1): Tier 3 engine and rules for JS/TS, Python, Go, Terraform, and cross-file flows done |
| Milestone | M1 (Tier 3 rules); cross-file flows added by ADR-015; Tier 1 post-processing in M3 (ADR-003)          |

Why a language-neutral analyzer and not each adapter's `taint` provider: ADR-012. How values are followed between files: ADR-015.

## Requirements covered

| ID          | Status  | Tests                                                                                                                                                                                                               |
| ----------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-TAINT-01 | Partial | `src/findings.test.ts`, `src/opengrep.test.ts`, `src/rules.test.ts`, `src/interfile.test.ts` (cross-file); `apps/cli/test/rules.test.ts` (Opengrep test mode); `apps/cli/test/fixtures.test.ts` (recall, precision) |
| FR-UX-11    | Partial | `src/opengrep.test.ts` (rule-set version), `src/findings.test.ts` (in every finding)                                                                                                                                |

FR-TAINT-01 is partial: Tier 3 rules exist for JavaScript, TypeScript, Python, Go, and Terraform, and
values are followed across files where the call graph resolves the call (below); sanitizer catalogs and
Tier 1 post-processing come later. The rule classes today:
JavaScript/TypeScript (SQL, command, code, NoSQL and template injection, path traversal, SSRF,
open redirect, XSS, prototype pollution, disabled TLS checks, CORS with credentials, weak password
hashes, predictable tokens), Python (shell command, code and template injection, path traversal,
SSRF, open redirect, pickle, YAML, SQL, TLS, Flask debug, weak hashes, tokens, Jinja autoescape), Go
(shell command, SQL, path traversal, SSRF, open redirect, `template.HTML`, TLS, tokens), and
Terraform (public S3 buckets, IMDSv1). Rules with `metadata.kind: bug` report advisory correctness
bugs (`kind: bug`, tier info, FR-BUG-01). The scores of their CWEs are in `@kawal/core`.

## Public API

- `scanTaint(input)`, `TaintScanInput`, `TaintScan`: runs every rule in
  `rules/<language>/semgrep/` with Opengrep over the files in scope and returns code findings,
  sorted by fingerprint, with the Opengrep version and the rule-set version. Only inside the
  analyze image, which has Opengrep (`apps/cli`, `deploy/images/analyze/Dockerfile`).
  - **The repository can't switch it off.** Opengrep scans private copies of exactly the files in
    scope (`scanCopies` from `@kawal/sandbox`: only regular files inside the snapshot, in runs of
    at most 96 MiB), never the repository folder. It starts in a private folder holding Kawal's own
    empty `.semgrepignore`: Opengrep reads that file only from where it starts, and without one it
    silently skips folders such as `test/`, `dist/`, and `vendor/`. A repository's
    `.semgrepignore` is never copied, `.gitignore` files are ignored (`--no-git-ignore`),
    `nosemgrep`/`nosem`/`noopengrep` comments are ignored (`--disable-nosem`), and only Kawal's
    rules are loaded. Opengrep silently skips any file with a NUL byte, so in the copies NUL bytes
    become spaces (lines and columns don't move); a single NUL in a comment can't hide a file.
  - **Partly parsed files still count.** Opengrep warns about a file it can parse only in part and
    analyzes the parts it understands; the warning doesn't fail the run, which would drop every
    finding over one odd file.
  - **No shell, almost no environment.** Opengrep gets only `HOME`, a private folder for its log;
    each run has a 5-minute limit; reports are size-capped and deleted once read; error messages
    never quote Opengrep's output.
  - **Findings** (`kind: taint`): the rule's title and CWE, the matched lines (the sink), and for
    taint rules the line the untrusted value came from (`path`). The fingerprint (ARCHITECTURE
    §4.4) hashes the rule and the normalized code of the source and sink, never line numbers, so
    a finding keeps its identity when lines move; the sink's file stands in for its symbol until
    Tier 1. The same code matched twice in a file is one finding, with the other place in the
    evidence. Opengrep's report quotes the scanned code; none of it reaches a finding.
  - **Score** (ARCHITECTURE §6): the CWE default from `@kawal/core` (CVSS for a typical
    instance behind a login), reachability and exposure unknown. SQL and command injection score
    78, SSRF 67, path traversal 55: all `warn` until exposure is known (Tier 1).
  - A rule marked `metadata.kind: iac` (the Terraform rules) gives `kind: iac` findings, fingerprinted
    by rule, file, and the normalized matched lines (Opengrep doesn't name the resource).
  - Language and coverage tier come from the adapter that owns the file; status `baseline`.
  - **Across files (ADR-015).** When the caller gives `callGraph` (a function returning the call graph
    of the files in scope, or undefined), more Opengrep runs follow values between files with the same
    rules, in `interfile.ts`. Pass one turns each taint rule's sources into "any parameter of a
    function" and records which functions pass a parameter to a dangerous call (a summary). Pass two
    turns the sinks into a call of a summarized function with a value in that parameter's position.
    A match becomes a finding only when the call graph has a call from the function around it to
    that function, in another file: a name match alone is never enough, and a call the graph can't
    resolve is left out. A function that only forwards a parameter is summarized too, up to two
    hops. It covers JavaScript/TypeScript, Python, and Go, the languages whose call graph records
    parameter names. The finding is at the sink, carries the original rule's ID, title, and CWE, and
    has the source, the call, and the sink as its path. Work is bounded (300 summaries, 100
    distinct function names), only plain identifiers go into the generated patterns, and a failure
    of this pass costs only these findings.
- `OpengrepTool`: where Opengrep (`opengrep.bin`, already unpacked) and the rules are.
- `FileOwner`: the adapter that owns a file and its tier, as the pipeline reports it.

## Rules

Rules are data in `rules/<language>/semgrep/` ([rules/README.md](../../rules/README.md)). Every
rule has a title and CWE in its metadata, no `$` in its message (Opengrep would paste matched code
there), and examples it must and must not report; `src/rules.test.ts` checks these, and
`apps/cli/test/rules.test.ts` runs Opengrep's test mode on the examples in the analyze image.

## Error codes

| Code                   | Meaning                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `TAINT_SCAN_FAILED`    | No rules, or Opengrep couldn't start, failed, ran past its time limit, or wrote no report |
| `TAINT_OUTPUT_INVALID` | Opengrep's report breaks `schemas/opengrep-report.schema.json`                            |

`SANDBOX_COPY_FAILED` from `@kawal/sandbox` passes through. The pipeline records any of them as the
`taint` analyzer `failed`; the scan goes on (NFR-08).

## Known gaps

Checked with planted code in the analyze image.

- Opengrep follows a value inside one file only. Across files, a flow is found only where the call
  graph resolves the call (ADR-014: a missing edge means unknown), through at most two forwarding
  functions, and only for JavaScript/TypeScript, Python, and Go. In Go and Python that means
  package-qualified and imported functions, not a method called on a variable.
- Request input is recognized for Express-style handlers (`req`/`request`) and NestJS parameter
  decorators; other frameworks' inputs aren't sources yet.
- The command rule knows `exec` and `execSync` imported from `child_process` (named, renamed, as
  a namespace, or required). It misses `exec` taken from an object (`const { exec } = cp`) or
  called by name in brackets (`cp['exec']`).
- `.mts` and `.cts` files, which Opengrep 1.30.2 doesn't recognize, are scanned as `.ts` copies
  and reported at their real path, unless a file with the `.ts` name exists too.
- Files over 1 MB are not read (Opengrep's limit). For each, `copies` puts an empty placeholder at its path, and a placeholder that Opengrep lists in `paths.scanned` (so a source file its rules target, not a lockfile, JSON or image) is returned as `unread`. The pipeline records those as `too-large` in `notAnalyzed`, which makes the scan incomplete. No second Opengrep run. See `docs/notes/2026-12-04-opengrep-scanned-paths.md`.
- Known gaps: the adapters' routes and call graph have their own 1,000,000-byte limits, the secrets scan has its own 10 MiB limit, and the CLI reads at most 32 MiB of a file for them; files over those limits are not reported.
- On Docker Desktop (Windows), a sandboxed scan of 5,000 small files takes about 22 s, against 1
  s without the sandbox: each tool copies the files through Docker Desktop's slow file sharing
  (5–7 s each), and Opengrep takes about 6 s on the stage's one CPU (with one worker; more workers
  than CPUs made it 14 s). Not measured on Linux hosts yet.

## Dependencies

- `@kawal/core`: fingerprints, scoring, the Opengrep report schema, the Finding type.
- `@kawal/sandbox`: private copies of the files in scope, and running a tool safely.
- Opengrep 1.30.2 (LGPL-2.1), installed in the analyze image only, pinned by SHA-256 and run as a
  separate program.
- `yaml`: reading Kawal's rule files and writing the generated cross-file rules (`src/interfile.ts`); also read by `src/rules.test.ts`.
