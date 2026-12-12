# @kawal/app-cli

The kawal command-line tool: runs the same staged scan as the service against a local checkout.

|           |                                                                                                     |
| --------- | --------------------------------------------------------------------------------------------------- |
| Location  | `apps/cli`                                                                                          |
| Kind      | app (deployable unit)                                                                               |
| Status    | In progress (M1): sandboxed scans with dependency, secret, and code findings, and the review report |
| Milestone | M0 (skeleton), M1 (findings); FR-CLI-01..03 in M6a                                                  |

## Usage

```
kawal advisories update [--advisories-dir <dir>]   # download OSV, KEV, and EPSS data into a local snapshot (once, then to refresh)
kawal scan [directory]                  # scan in the hardened-Docker sandbox, print the result as JSON
kawal scan --no-sandbox [directory]     # same scan in this process
kawal scan --sandbox-image <tag-or-id> [directory]
kawal scan --advisories-dir <dir> [directory]
kawal scan --ignored <file> [directory]  # findings marked as false positives (a JSON list of fingerprints) never block
kawal scan --disposable-vm [directory]  # this machine is a throwaway sandbox VM (ADR-013): every analyzer runs here
kawal scan --list-scope --base <rev>   # print the files a scan would check (changed files in scope) as JSON, and stop
kawal scan --no-sandbox --skip-tools <reason>  # skip secrets and code rules because this scan needs none, saying why
kawal scan --base <rev> [directory]     # scan only what changed since the merge base with <rev>, as a pull request would
kawal scan --base <rev> --scope repository [--structure-cache <file>]   # also read every file in scope for structure (ADR-019): scores the change with the whole map (reachability, missing guard); records facts.structure
kawal scan --base <rev> --review-input <file> [--review-context]   # also write the model's input for the change (diff and changed files, in chunks) for the AI review lane
kawal report <scan-result.json> [--verbose] [--out <file>]   # the review report (Markdown) for a scan result, to paste into your own AI assistant
kawal report <scan-result.json> --label <text> --max-chars <n>   # what was reviewed (default: the working tree); size limit (default 60000, at least 1000)
kawal --help
kawal --version
```

During development: `node apps/cli/src/main.ts scan <directory>`. The default (sandboxed) scan needs
Docker and the analyze image, built once with `pnpm images:build`; without them it fails with
`SANDBOX_IMAGE_MISSING` and `--no-sandbox` runs it in-process. Without an advisory snapshot the scan
still runs but warns that vulnerable dependencies are not checked (`advisorySnapshotId` is null).
Secrets and code rules are checked only in the sandbox, because gitleaks and Opengrep are in the
analyze image; a `--no-sandbox` scan says on stderr that `secrets` and `taint` were not checked.
The checks that need no tool run in both modes: `dependencies`, `injection` (text in the repository that tries to steer an AI reader, `@kawal/injection`), `authz` (routes and the guards on
them: a route missing the guard its siblings share, a guard removed in a change) and
`reachability` (the call graph, with code findings and dependency advisories scored by whether a
route handler can reach them). The result also keeps what these learned in `facts` (the routes, the
call graph, the packages, a map of the code, and in a change scan the ranked risk and the diff of
these facts), so a reader of the result, such as an AI review later, doesn't have to re-derive
it. The result's `analyzers` list says what was checked; if an analyzer fails, the scan still
completes, and stderr says which findings may be missing. A result from an analyze image older
than the CLI is pointed out, with the command that rebuilds it.

| Exit code | Meaning                                                                             |
| --------- | ----------------------------------------------------------------------------------- |
| 0         | The scan completed                                                                  |
| 1         | Internal error, including sandbox failures (message on stderr)                      |
| 2         | Usage error                                                                         |
| 3         | `.kawal.yml` is invalid, or both config files exist                                 |
| 4         | The gate failed: a finding is `block` after the policy in `.kawal.yml` (FR-PRIO-02) |

## What this app wires together

Notes on stderr: `notAnalyzedNotes` prints one note per reason in `notAnalyzed` (at most 5 paths each, control characters shown as `?`). A `too-large` note says the scan is incomplete: a changed source file over 1,000,000 bytes was not read by the code rules (a lockfile, JSON file or image over the limit is not listed). With `--base`, only the change's side counts; a file too large at the merge base but readable now has its findings counted as new, and a note says so. Exit codes do not change.

1. **Fetch stage (local).** Lists the checkout's files (`src/repo-files.ts`), without following
   symbolic links and without `.git/` or `node_modules/` (a full scan never lists installed
   dependencies; a change scan records its changed files under `node_modules/` as `vendoredFiles`
   on both sides, for `notAnalyzed` only: no check reads them), and loads `.kawal.yml` or `.kawal.yaml`
   with `parseConfig` from `@kawal/core`. The result is an `AnalyzeJob` (`src/job.ts`).
2. **Analyze stage.** `analyze(job, location)` creates the adapters (`@kawal/adapter-js-ts`,
   `@kawal/adapter-generic`), opens the advisory snapshot if the job has one, and runs `runScan`
   from `@kawal/pipeline` with the secrets analyzer (`@kawal/secrets`), the taint analyzer
   (`@kawal/taint`, Kawal's code rules), and the injection analyzer (`@kawal/injection`, which needs
   no tool from the image). Adapters read only files of the job (up to 32 MiB each).
   - Default (`src/sandboxed.ts`): in the analyze image (`deploy/images/analyze`) through
     `@kawal/sandbox`. The image tag is resolved to its content ID once and the run uses the ID. The
     checkout is mounted read-only at `/snapshot`, the advisory snapshot at `/data`, the job is
     written to `/inputs/job.json`, and the stage writes `/scratch/result.json`. Inside the image,
     `kawal __stage analyze` (internal, not in the usage text) checks the job and runs `analyze`,
     with gitleaks and Kawal's config for it, and Opengrep and Kawal's rules, at fixed paths in the
     image (`IMAGE_GITLEAKS`, `IMAGE_OPENGREP`); the copies the tools scan and their raw reports
     stay in the container's in-memory `/tmp`.
     When the CLI runs as root, the stage runs as nobody; if the snapshot folder keeps other users
     out, the stage gets a private copy owned by nobody (removed after the run), so the host
     snapshot's permissions never change.
   - `--no-sandbox`: in this process, with the same adapters and snapshot; secrets and code rules
     are recorded as `skipped`.
3. Applies the gate (`.kawal.yml` `gate`, else the risk-based default) and ends with a verdict on stderr, e.g. `kawal: gate failed: 1 block, 2 warn, 0 info.`
4. Prints the result with sorted keys, so the same checkout gives byte-identical output on every
   run. The two modes differ only in the secrets and code checks.

## Scanning a change (`--base`)

`kawal scan --base main` scans only what a pull request would change (FR-COST-01, FR-SCA-04,
FR-SEC-01), in `src/delta.ts`:

- **What changed.** git (run by the CLI, outside the sandbox) finds the merge base of `main` and
  HEAD, and the files that differ from it on disk: committed, staged, unstaged, and untracked
  (gitignored files aren't included). Commits on `main` after the merge base are not part of the
  change. Deleted files aren't scanned. A base git can't find, or no common commit (a shallow
  clone without enough history), fails with `DELTA_BASE_UNKNOWN` rather than scanning less. A
  repository's own git config can't run programs: the file-system monitor, external diff, and text
  conversion are turned off, and the base can't be read as a git option.
- **New or already there.** The same files at the merge base are copied into a temporary folder
  and scanned the same way. A finding whose fingerprint is also found there is `baseline`
  (`introducedBy: base`); every other finding is `new` (`introducedBy: pr`). This happens before the
  gate, so a rule like `new && risk >= 50` blocks only what the change adds. Fingerprints survive
  line shifts, so code that only moved within a file stays `baseline`; code moved to another file,
  or a renamed file, counts as `new`.
- **Dependencies** are checked only when a manifest or lockfile changed; otherwise `dependencies`
  is `skipped` with the reason "no manifest or lockfile changed" (FR-SCA-04). A changed lockfile
  is resolved through its unchanged manifest (and a changed manifest through its lockfile), at
  HEAD and at the merge base, so a transitive bump in a lockfile alone is checked too.
- **What the change touched.** `git diff -U0` also gives the changed line ranges of each file
  (`changedLines`), and the base scan's call graph and packages go into the analyze job
  (`baseFacts`; packages cut at the limit are left out). The analyze stage uses them for the ranked
  risk and the diff of the facts in the result (`facts.risk`, `facts.diff`).
- The result records `delta.mergeBase`, and `files` counts only the changed files in scope.
- Cost: the analyze stage runs twice, once on the base files and once on the changed files (the
  base run is skipped when none of them existed at the base). With the sandbox, that is two
  container starts. Files affected through calls, not edits, aren't followed yet: that needs M2's
  call graph. The policy (`.kawal.yml`) is read from the base revision, not the checkout (FR-APP-08), so a
  change can't loosen the policy it is judged by; if it edits the policy, stderr says the edits
  apply after merge.

### The model input (`--review-input <file>`, FR-AI-04)

With `--base --scope repository` (ADR-019 step 1), the adapters also read **every** file in scope for routes, the call graph and imports, not only the changed ones, and the result gains `facts.structure = { scope, files, parsedFiles, cachedFiles, millis }`. The analyzers still run on the changed files only and findings are reported only there, but reachability and the missing-guard check use the whole repository's routes and call graphs (ADR-019 step 2; `AnalyzeJob.wholeRepository`, `AnalyzeLocation.structureStore`). With `--structure-cache <file>`, what each file yields is kept in that one pack file (gzip; at most 64 MB unpacked, least recently used entries dropped first), keyed by the file's git blob ID when `git diff-files` says it is unmodified (so a cache hit reads and hashes nothing) or by a hash of its content otherwise, together with its path, the adapter and its version and the cache format (`STRUCTURE_FORMAT` in `@kawal/adapter-sdk`; bump it when an adapter's per-file extraction changes). The pack is loaded once and written once, only if something changed. A changed file misses the cache; an import that now resolves to a new file is re-parsed too. Without the option there is no cache. The pass runs **inside the analyze stage** (`analyze` in `src/job.ts`, with `AnalyzeJob.wholeRepository`): in the process, in the Docker sandbox (the pack goes in through `/inputs`, the updated one comes back through `/scratch` and is checked for size and format before it replaces the file), or in a disposable VM. It uses WebAssembly tree-sitter and never executes repository code, and it fails soft: if it fails, the change is scanned alone and a note says so.

With `--base`, `--review-input` also writes what the AI review lane would show a model (ADR-016), built in `src/review-input-file.ts` with `@kawal/review-input` from the same checkout and the scan's own results: the diff of the change with 8 lines of context, and each changed file in scope in full with line numbers, in risk-ordered chunks. Lines with a secret finding are replaced by `[secret redacted]` in the file and the diff, and the rest of the file is still reviewed (ADR-017); `.env`-like names, lock files, generated and vendored code, minified bundles, source maps and snapshots are left out and listed (`notReviewed`); a file over 80 KB is shown by its diff only; hidden characters are removed. The scan result on standard output is unchanged. The control plane reads the file and validates it with `parseReviewInput` before building a prompt. No model is called by the CLI.

With `--review-context` (and `--scope repository` for the callers), the input also carries unchanged documentation paragraphs and the callers and callees of the changed functions (FR-AI-15, `src/review-context.ts`). The stage picks the text, runs the secrets scan on exactly those files, replaces their secret lines, and cuts the text again from the redacted files; if the secrets scan is not there, no text is returned and `context.skipped` says so. The text is kept out of the printed scan result (`facts.reviewContext` is removed before output).

### Speed of a change scan (NFR-04)

- **Overlap**: in-process, with more than one CPU, the change's run starts while the merge base's is still going; the change's scan awaits the delta only where it reads it (`ScanInput.deltaLater`), so the result is the one the sequential order gives. The Docker sandbox still runs them one after the other.
- **One advisory snapshot**: both runs share one opened snapshot, and its data files are read on the first lookup only (most changes touch no manifest).

### Step timings (`--timings`, NFR-09)

`--timings` adds one line to stderr after the result: `kawal: timings {"listFiles":40,"gitDelta":60,"structure":150000,"secrets":900,"callGraph":30000,"taint":20000,"scan":1500,...}`, in whole milliseconds. Each analyzer is timed under its ID (`secrets`, `taint`, `injection`), `callGraph` is the first build of the call graph an analyzer asked for (taken out of that analyzer's own time), `structure` is the whole-repository pass, `advisories` opening the snapshot, `scan` what `runScan` spends besides those (dependency matching, routes, reachability, the gate), `reviewContext` and `reviewInput` the AI lane's extras, and `blobIds`, `gitDelta`, `gitPatch`, `listFiles` the git work. Steps of the merge base's run start with `base.`. Steps that overlap are each timed in full, and each `scoped` timings (the base run's, the change's) keeps its own stack of running steps, so no duration is negative. Because the two runs overlap, the steps add up to more than the wall time, and the change's `scan` step includes any wait for the merge base's run to finish (it awaits the delta there). With the Docker sandbox the stage is one `sandbox` step. The clock is read here (`src/timings.ts`); the packages get none, and the scan result on stdout is byte-identical with or without the flag. The control plane always passes it and puts the line under `stage` in its own timings line.

## The report (`kawal report`)

`kawal report <scan-result.json>` reads a result that `kawal scan` printed, checks it against
`schemas/scan-result.schema.json`, and renders it with `@kawal/report` as Markdown on stdout (or to
`--out`): the review report to paste into the developer's own AI assistant. It starts with the
status line "Static analysis complete (AI review is off for this repository)", since no AI review
runs yet. `--verbose` renders the audit report instead. If the review report is cut to fit
`--max-chars`, stderr says which parts were left out. A file that isn't JSON or isn't a scan result
is a usage error (exit code 2).

## Benchmarks run by hand

Scripts in `scripts/` that measure Kawal (`docs/EVALUATION.md`). They are not tests and not part of
`pnpm check`.

| Script                                           | What it does                                                                                                          |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `bench:juice`, `bench:vulnpy`, `bench:precision` | Kawal's findings against OWASP Juice Shop's and vulnpy's own answer keys, and hand labels (see each script's header)  |
| `oracle`                                         | Kawal's advisory matching against OSV's own API                                                                       |
| `bench:assist`                                   | Does a model find more seeded problems with Kawal's review report than without it (needs `KAWAL_BENCH_MODEL`)         |
| `bench:jev`                                      | Can the Jev model tell the functions with planted problems from their look-alikes, from one fact card per function    |
| `bench:pipeline`                                 | The proposed AI lane end to end as an experiment (ADR-016), scored against the answer key (needs `KAWAL_BENCH_MODEL`) |

`bench:assist`, `bench:jev`, and `bench:pipeline` call OpenRouter, so they need `OPENROUTER_API_KEY`
(in the git-ignored `.env` at the repository root) and cost money. Run them by hand from the
repository root, for example
`node --env-file=.env apps/cli/scripts/bench-jev.ts ../heldout/inventory-api`.
`bench:assist` takes fixture folders relative to `fixtures/`. A held-out app lives outside the
repository (`heldout/`, next to this one) and keeps its answer key in a sibling `<name>.answers/`
folder, so the key is never in the scanned folder.

## Configuration

`src/config.ts` is the only module that reads the environment: in sandbox mode it passes the
environment to the Docker CLI (PATH, DOCKER_HOST, …), and it finds the advisory folder
(`KAWAL_ADVISORIES_DIR`, else `%LOCALAPPDATA%\kawal\advisories` on Windows or
`$XDG_CACHE_HOME/kawal/advisories` / `~/.cache/kawal/advisories` elsewhere). The sandboxed stage
receives none of it. Everything else comes from the arguments and the repository's `.kawal.yml`.

## Advisory snapshots

`kawal advisories update` (`src/advisories.ts`) is the only command that uses the network. It
downloads OSV's archives for npm, PyPI, and Go (about 270 MB; a download is aborted only after 60 s without data, and is size-capped; progress is shown), CISA's KEV catalog, and FIRST's EPSS scores (about 5 MB together), builds a snapshot with `@kawal/advisories`, writes it to `<dir>/<snapshot id>/` through a
staging folder, and then points `<dir>/current.json` at it through a temporary file unique to that update. Every download must succeed, so a snapshot never silently lacks exploit data. A failed update leaves the current snapshot in use and no temporary files behind. A snapshot is content-addressed, so if an intact folder with the same ID already exists it is reused rather than rewritten (a scan may be reading it); a folder that fails verification is swapped out and replaced. A missing `current.json` means "no snapshot yet"; an unreadable or malformed one is reported (`SNAPSHOT_INVALID`). Scans read the snapshot offline (next PR).

## Secrets and trust

Local plane: the CLI runs with the user's own environment and holds no Kawal secrets. It reads only
inside the given directory. Symbolic links and files whose names aren't valid repository paths are
skipped and listed on stderr.

In sandbox mode the analysis has no network, no environment, a read-only checkout, and runs as an
unprivileged user (`@kawal/sandbox`). Its result is untrusted: refused if over 64 MiB, and validated
against `schemas/scan-result.schema.json` before it is printed.

The job and scratch directories stay private to you (0700), so other local users can't read the
job or plant a result. To still let the stage use them: on Linux and macOS it runs as your own
unprivileged uid/gid (so it can also read a checkout that isn't world-readable); if the CLI runs as
root, the directories are given to `nobody` and the stage runs as `nobody`, never as root; on
Windows, Docker Desktop maps file access and the stage runs as `nobody`. `docker image inspect`
times out after 30 s (`SANDBOX_UNAVAILABLE`). `--sandbox-image` without `--sandbox` is a usage error.

## Error codes

| Code                       | Meaning                                                                                         |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| `SANDBOX_UNAVAILABLE`      | Docker didn't answer in time or couldn't be started                                             |
| `SANDBOX_IMAGE_MISSING`    | The analyze image isn't built (`pnpm images:build`)                                             |
| `STAGE_TIMEOUT`            | The analyze stage ran past its time limit                                                       |
| `STAGE_FAILED`             | The analyze stage exited non-zero (its stderr is shown)                                         |
| `STAGE_OUTPUT_INVALID`     | No result, too large, not JSON, or breaks its schema                                            |
| `STAGE_INPUT_INVALID`      | Inside the stage: the job file is malformed                                                     |
| `ADVISORY_DOWNLOAD_FAILED` | An OSV archive couldn't be downloaded, or is too large                                          |
| `SNAPSHOT_INVALID`         | `current.json` or a snapshot file is malformed or altered                                       |
| `DELTA_BASE_UNKNOWN`       | `--base`: git can't find the base or a merge base with HEAD, or the folder isn't a git checkout |
| `DELTA_GIT_FAILED`         | `--base`: git isn't installed or failed while reading files                                     |
| `SANDBOX_IMAGE_OUTDATED`   | `--base`: the analyze image is older than the CLI (`pnpm images:build`)                         |
| `IGNORED_INVALID`          | `--ignored`: the file isn't a JSON list of finding fingerprints                                 |

## Requirements covered

| ID          | Status  | Tests                                                                                                                                                                                                                                                                 |
| ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-CFG-01   | Partial | `src/cli.test.ts` (invalid config fails fast with its location)                                                                                                                                                                                                       |
| FR-SEC-01   | Done    | `test/sandboxed-scan.test.ts`, `test/fixtures.test.ts`, `src/cli.test.ts` (not checked without the sandbox), `test/delta.test.ts` (the PR delta)                                                                                                                      |
| FR-SEC-02   | Partial | `test/sandboxed-scan.test.ts` (no secret in stdout or stderr; see `packages/secrets` for what's left)                                                                                                                                                                 |
| FR-TAINT-01 | Partial | `test/rules.test.ts` (Opengrep test mode in the image), `test/fixtures.test.ts` (recall, precision), `test/sandboxed-scan.test.ts` (code the repository hides), `test/delta.test.ts` (a source file over 1,000,000 bytes is listed as `too-large`), `src/cli.test.ts` |
| FR-COST-01  | Partial | `test/delta.test.ts` (only changed files, from the merge base; call-graph impact set in M2)                                                                                                                                                                           |
| FR-SCA-04   | Done    | `test/delta.test.ts` (no dependency check when no manifest or lockfile changed; a lockfile-only change is checked)                                                                                                                                                    |
| FR-COST-03  | Partial | `test/fixtures.test.ts` (a code finding keeps its fingerprint across pushes)                                                                                                                                                                                          |
| NFR-01      | Partial | `src/cli.test.ts`, `test/sandboxed-scan.test.ts` (identical output)                                                                                                                                                                                                   |
| NFR-08      | Partial | `src/cli.test.ts` (says which checks failed, were skipped, or an outdated image didn't run)                                                                                                                                                                           |
| NFR-04      | Partial | `test/delta.test.ts` (the overlapping runs give the same bytes twice, no parser clash), `src/timings.test.ts` (overlapping steps)                                                                                                                                     |
| NFR-09      | Partial | `src/timings.test.ts`, `src/cli.test.ts` (`--timings` on stderr, result unchanged)                                                                                                                                                                                    |
| FR-RPT-01   | Partial | `src/cli.test.ts` (`kawal report`: label, status line, size limit, bad input)                                                                                                                                                                                         |
| FR-RPT-05   | Partial | `src/cli.test.ts` (`kawal report --verbose`)                                                                                                                                                                                                                          |
| SEC-02      | Partial | `test/sandboxed-scan.test.ts`, `src/job.test.ts` (sandboxed analysis)                                                                                                                                                                                                 |
