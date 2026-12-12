# @kawal/state

Service state on SQLite: the webhook inbox with delivery dedupe and analysis records (control plane).

|           |                                                                              |
| --------- | ---------------------------------------------------------------------------- |
| Location  | `packages/state`                                                             |
| Kind      | package                                                                      |
| Status    | In progress: SQLite inbox and analysis claims for small Self-Hosted installs |
| Milestone | M6a (started early)                                                          |

## Requirements covered

| ID        | Status  | Tests                                                                                 |
| --------- | ------- | ------------------------------------------------------------------------------------- |
| FR-APP-01 | Partial | `src/inbox.test.ts` (durable, deduplicated inbox)                                     |
| FR-APP-05 | Partial | `src/inbox.test.ts` (an analysis key is claimed once)                                 |
| FR-APP-13 | Partial | `src/ui-state.test.ts` (installations paused, repositories purged, deliveries pruned) |

## Public API

- `ServiceState(file, now)`: opens (or creates) the SQLite database. The clock is injected.
  - `accept(id, event, payload)`: stores a webhook delivery; false, storing nothing, when the
    delivery ID was seen before.
  - `next(quietMs?)`, `Delivery`: the oldest pending delivery, marked as being worked on. With
    `quietMs`, a `pull_request` delivery waits until it has been pending that long (ADR-013), so a
    burst of pushes becomes one scan; other events don't wait. Work that was running when the
    process stopped is pending again after a restart.
  - `finish(id, error?)`: marks it done or failed.
  - `claimAnalysis(key, deliveryId)`, `AnalysisClaim`: claims an idempotency key such as
    `<repository>:<PR>:<head>:<base>`; undefined when it was claimed before. The same delivery
    claims it again while it is unfinished (the process stopped mid-way), with the check run it
    created (`setAnalysisCheckRun`). `completeAnalysis`, `releaseAnalysis` (a skipped analysis can
    run later), and `unfinishedCheckRun` (to close the check when Kawal gives up), and `setAnalysisError` /
    `analysisError` (the public reason of the last failed try, shown when Kawal gives up).
  - `openFindings(pr)`, `openFinding(pr, fingerprint, reported)`, `closeFinding(pr, fingerprint)`,
    `PullRef`, `ReportedFinding`: the findings Kawal reported as open on a pull request, with the
    inline comment and its text (FR-PR-06).
  - `carryOver(pr, moves)`, `closedFinding(pr, fingerprint)`, `commentGroup(pr, commentId)`,
    `setFindingBody(...)`: re-keying ignores, comments and scan findings from an old fingerprint to
    its new ones in one transaction (I2, I3), a closed finding's comment for a comeback (I4), and
    the findings one comment speaks for (I5).
  - `summaryComment(pr)`, `setSummaryComment(pr, id)`: the pull request's summary comment (FR-PR-07).
  - `setScanFindings(pr, findings, headSha?)`, `scanFinding(pr, id)`: the latest scan's findings by ID, so
    commands can name them, with the head commit the scan was made of (`scannedHead(pr)`).
    `pullsHoldingFinding(repo, fingerprints, exceptPull)` lists other pull requests whose latest scan
    holds a fingerprint, with that head (FR-PR-10).
  - `recordPusher(pr, login)`, `pushers(pr)`: accounts that pushed to a pull request (lower case),
    purged with the repository (FR-PR-10).
  - `ignore(repo, fingerprint, { author, reason, pullNumber })`, `unignore(repo, fingerprint, by)`,
    `ignoreOf(...)`, `ignoredFingerprints(repo)`, `ignoredFingerprintsBy(repo, authors)`, `ignoreHistory(repo)`, `IgnoreRecord`: false
    positives per repository (FR-PR-10). Revoked ignores stay in the history.
    `explicitlyUnignored(repo)` lists the fingerprints whose ignore was undone; the scan gets them
    as `!<fingerprint>`, so an older ignore that matches through an alias doesn't apply again.
  - `findingByComment(pr, commentId)`, `reopenFinding(pr, fingerprint)`: the finding behind a Kawal
    comment (replies and thread events act on it), and opening it again with its comment after an
    ignore is undone.
  - `scanFindingByFingerprint(pr, fingerprint)`: a finding of the latest scan with its tier and
    explanation (`setScanFindings` stores one per finding).
  - `recordHead(repo, sha, pull)`, `pullForHead(repo, sha)`: which pull request a head commit was
    scanned for (GitHub names none for fork branches in check suite events).
  - `latestAnalysisStart(baseKeys)`: when the latest analysis under any base key (the key, or the
    key, `:` and its delivery ID) started, leaving out analyses with a recorded error, for skipping
    a repeated scan command.
  - `deliveryReceivedAt(id)`: when a delivery was accepted, by this service's clock.
  - `analysisExists(key)`: whether an analysis was ever claimed (the reconciler skips those).
  - `setSuspended(installation, suspended)`, `isSuspended(installation)`: paused installations.
  - `purgeRepository(repo)`: deletes everything kept about a repository (App removed or
    uninstalled).
  - `pruneDeliveries(maxAgeMs)`: deletes finished deliveries older than that.
  - Deliveries are handed out oldest first, and in arrival order within the same millisecond.
  - `close()`.

ARCHITECTURE §16 plans PostgreSQL for Kawal Cloud. Small Self-Hosted installs use this one file
instead, so they need no database server.

## Error codes

| Code                | Meaning                                     |
| ------------------- | ------------------------------------------- |
| `STATE_UNAVAILABLE` | The database file can't be opened or set up |

## Dependencies

- `@kawal/core`: errors.
- `node:sqlite`: built into Node.js; no external database library.

## AI review state (ADR-016)

`aiSpent`/`addAiSpend` (spend per pull request and per installation per month, FR-AI-06), `aiCacheGet`/`aiCacheSet`/`pruneAiCache` (model answers by prompt hash, pinned model and template set), `recordAiCall`/`aiCalls` (the decision log of model calls without prompts, FR-AI-08). `purgeRepository` deletes all three with the repository's other data (FR-APP-13). Tests: `src/ai-state.test.ts`.

`recordPrSize`/`prSizes` (FR-DEC-13): the code size of each pull request's latest push, one row per pull request in `pr_sizes`, keyed by installation, repository and pull request, so a repository's p75 survives restarts and is never read across tenants; a size of 0 (docs or tests only) is not recorded. `purgeRepository` deletes the rows. Tests: `src/ai-state.test.ts`.
