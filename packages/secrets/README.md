# @kawal/secrets

Secrets scanning: runs gitleaks safely on the files in scope and turns its hits into redacted findings.

|           |                                                                         |
| --------- | ----------------------------------------------------------------------- |
| Location  | `packages/secrets`                                                      |
| Kind      | package                                                                 |
| Status    | In progress (M1): secrets in full and change scans, and redaction, done |
| Milestone | M1                                                                      |

## Requirements covered

| ID        | Status  | Tests                                                                                                                                                                    |
| --------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FR-SEC-01 | Partial | `src/findings.test.ts`, `src/gitleaks.test.ts`; `apps/cli/test/sandboxed-scan.test.ts` (secrets the repository hides); `apps/cli/test/fixtures.test.ts` (fixture recall) |
| FR-SEC-02 | Partial | `src/findings.test.ts`; `apps/cli/test/sandboxed-scan.test.ts` (no secret in the CLI's output)                                                                           |

FR-SEC-01 is partial because of the gaps below. In a change scan, the pipeline passes only the
changed files to `scanSecrets`, and marks a secret `new` or `baseline` by fingerprint
(`apps/cli/test/delta.test.ts`). FR-SEC-02 holds for every output that
exists today (the scan result and the CLI's messages); outputs still to come, such as PR comments
and SARIF, must never quote the source line a `secret` finding points at, since that line holds
the secret.

## Public API

- `scanSecrets(input)`, `SecretScanInput`, `SecretScan`: runs gitleaks on the files in scope and
  returns findings, sorted by fingerprint, plus the gitleaks version that ran. Only inside the
  analyze image, which has gitleaks (`apps/cli`, `deploy/images/analyze/Dockerfile`).
  - **The repository can't switch gitleaks off.** gitleaks scans private copies of exactly the
    files in scope, never the repository folder. A `.gitleaksignore` is never copied (gitleaks
    would load it from the scanned folder and drop what it lists). Kawal's config is forced with
    `--config`, so a repository's `.gitleaks.toml` is not used, and inline `gitleaks:allow`
    comments are not honored.
  - **Nothing outside the snapshot.** The copies come from `scanCopies` (`@kawal/sandbox`): only
    regular files reached through real folders, never anything behind a symbolic link, and
    gitleaks itself follows no links.
  - **Any amount of code.** Files are copied in runs of at most 96 MiB (the stage's `/tmp` holds
    256 MiB); more code means more gitleaks runs, and their results are merged. Each run has a
    5-minute limit (`runTool` from `@kawal/sandbox`: no shell, no environment).
  - **The secret never leaves the stage (FR-SEC-02).** A finding has the secret's type (the
    gitleaks rule), its location, a preview of at most its first 4 characters (`kawa…`), its
    length and entropy. Its fingerprint uses a SHA-256 hash of the value, so it survives the
    secret moving to another line. The copies and gitleaks' raw reports exist only in a private
    folder in the stage's in-memory `/tmp`; each run's copies and report are deleted once read,
    and the folder before `scanSecrets` returns. Error messages never quote gitleaks' output.
  - **One finding per secret per file.** The same secret found again in the same file (same rule)
    is listed in the evidence (`otherLocations`), not reported twice.
  - **Score** (ARCHITECTURE §6): a base of 8.0 (D1, owner decision 2026-11-14); reachability doesn't
    apply to a secret in the code, so the risk is 80 (`block`). In a change scan only a new secret
    blocks (D3): one already on the base branch is listed, not blocking.
  - Status `baseline` and `introducedBy: base`: a local full scan has no pull request. In a change
    scan the pipeline sets `new` or `baseline`.
- `GitleaksTool`: where gitleaks, Kawal's config, and an empty ignore file are.

## Error codes

| Code                     | Meaning                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| `SECRETS_SCAN_FAILED`    | gitleaks couldn't start, failed, ran past its time limit, or wrote no report |
| `SECRETS_OUTPUT_INVALID` | gitleaks' report breaks `schemas/gitleaks-report.schema.json`                |

`SANDBOX_COPY_FAILED` from `@kawal/sandbox` passes through. The pipeline records any of them as
the `secrets` analyzer `failed`; the scan goes on (NFR-08).

## What is read, and what is not

- The secrets analyzer reads every file in scope (`everyFile`), minified bundles (`*.min.js`)
  included: the code checks leave them out, but a key in a bundle is still a key. The result
  lists them in `notAnalyzed` as `generated`.
- Installed-dependency folders (`node_modules`) are not scanned for secrets, by design. gitleaks'
  built-in rules skip them on purpose (checked with 8.30.1): third-party packages ship test keys
  and example tokens that would block pull requests with false alarms, and Kawal does not work
  around it. A full scan lists no file there. A change scan lists the changed ones in
  `notAnalyzed` as `vendored` and prints that they were not checked; no check reads them.

## Known gaps

Each was checked against gitleaks 8.30.1 in the analyze image.

- gitleaks' built-in rules skip some paths, so a secret placed there isn't found: images (SVG
  included), fonts, office and binary files, lockfiles (`package-lock.json`, `yarn.lock`,
  `pnpm-lock.yaml`, …), minified copies of common libraries (`jquery-3.1.min.js` by name), Python
  virtual environments (`env/lib/…`), vendored Go modules, and any path containing
  `gitleaks.toml`.
- Files that aren't UTF-8 or ASCII text, such as UTF-16, are not matched.
- Files over 10 MiB are skipped.
- Generic rules need a secret-like name next to the value: `apiToken = '…'` is found,
  `greeting = '…'` with the same value is not.
- A short or simple secret could be guessed from its fingerprint (a SHA-256 hash of the value)
  by someone who has the scan result but not the code. Long random keys, the usual case, can't.
- On Docker Desktop (Windows, macOS) every file is read through its slow file sharing: about 7 s
  more per 5,000 files (measured on Windows). Linux hosts mount the code directly, so the cost
  should be far smaller there; not measured yet.

## Dependencies

- `@kawal/core`: fingerprints, scoring, the gitleaks report schema, the Finding type.
- `@kawal/sandbox`: private copies of the files in scope, and running a tool safely.
- gitleaks 8.30.1 (MIT), installed in the analyze image only, pinned by SHA-256.
