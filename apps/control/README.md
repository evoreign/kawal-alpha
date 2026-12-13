# @kawal/app-control

kawal-server: receives GitHub webhooks, runs scans of pull requests in the sandbox, and reports them as check runs.

|           |                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------- |
| Location  | `apps/control`                                                                                     |
| Kind      | app (deployable unit)                                                                              |
| Status    | In progress: pull request checks for small Self-Hosted installs (gateway + control in one process) |
| Milestone | M6a (started early: GitHub App first)                                                              |

## What this app wires together

`src/main.ts` starts two things in one process, as ARCHITECTURE §16 allows for small Self-Hosted
installs (`kawal-server`):

- **Webhook endpoint** (`src/server.ts`): `POST /webhook` checks `X-Hub-Signature-256`, ignores
  delivery IDs it has seen, stores the event in the SQLite inbox (`@kawal/state`), and answers 202
  at once (FR-APP-01). No analysis and no GitHub calls happen in the request. `GET /healthz`.
- **Worker** (`src/worker.ts`), one delivery at a time, for `pull_request` events (opened,
  synchronize, reopened, ready_for_review; drafts are skipped):
  1. Claims the analysis for (repository, PR, head commit), so a redelivered or repeated event never
     runs twice (FR-APP-05).
  2. Creates the **Kawal** check as `queued` with a token limited to the one repository that can write checks and pull requests (`checks: write`, `pull_requests: write`; FR-APP-03).
  3. Fork PRs by first-time contributors (`FIRST_TIME_CONTRIBUTOR`, `FIRST_TIMER`, `NONE`) are not
     scanned: the check completes as `action_required`, "Waiting for a maintainer" (FR-APP-09), which
     does not satisfy a required check. Approving
     them with `/kawal scan` comes with PR commands.
  4. Sets `in_progress`, then fetches the PR head and base commits into a fresh repository
     (`src/checkout.ts`) with a second token: `contents: read`, this repository only, passed to git
     as an HTTP header through the environment, and revoked right after the fetch.
  5. Runs `kawal scan <checkout> --base <base commit>` as a child process (`src/scan.ts`): the same
     scan as the CLI, in the same sandbox, judged by the base branch's `.kawal.yml` (FR-APP-08).
  6. Completes the check: `failure` when the gate blocks; else, when an analyzer failed or a changed source file was too large to analyze (findings
     may be missing: `notAnalyzed.counts['too-large']`), the `KAWAL_ON_ERROR` conclusion with the title "Scan incomplete" naming the
     failed checks and the number of files, and a warning callout naming at most 5 of them (the summary comment says the same); else `success`. The summary
     that
     starts with the status line (FR-RPT-04: "Static analysis complete (AI review is off for this
     repository)" for now), then the counts and the findings, new ones first (`src/report.ts`;
     truncated at GitHub's limit, FR-APP-07). If GitHub
     refuses that full report, the check still completes with the same conclusion and a short
     fixed summary, so a known verdict is never replaced by `KAWAL_ON_ERROR`. If the scan can't
     finish, a delivery that is tried again (push, Re-run button) leaves the check in progress
     and the retry finishes it; the check completes with `KAWAL_ON_ERROR` and the reason only
     once the tries run out, or at once for an error a retry can't fix (`REPO_TOO_LARGE`) and for
     a scan started by a command (not retried).

7. Reports on the pull request (`src/reporting.ts`, `src/comments.ts`), after the check is
   complete, so a failure here never changes the check's verdict:
   - **Inline comments** for findings the push introduced (`new`), all in **one review** per push
     (FR-APP-06): on the finding's line when it is in the diff, else on the file. At most 50 per
     push; the rest are listed in the summary. Findings already on the base branch get no inline
     comment.
   - **Tracking across pushes** by fingerprint (FR-PR-06): a finding that is still there gets no new
     comment; one that is gone has its comment edited to "✅ Fixed in `abc1234`"; one that is now
     also on the base branch is closed quietly. A finding that comes back gets its old comment
     restored, not a second one (I4). A comment that speaks for several advisories of one package
     is edited to list the advisories still open, and marked fixed or ignored only when all are
     gone (I5). Dependency fingerprints include the manifest (version 2); what was recorded under
     the version-1 fingerprint, or under a file's old path after a rename, moves to the new one
     on first sight (I2, I3; the migration can be removed 90 days after release).
   - **One summary comment**, edited in place on every push (FR-PR-07): the same status line, then
     blocking or not, how many findings the PR introduces, how many the latest push fixed, and how
     many were already on the base branch. At its end, a folded **"Copy full report for your AI
     assistant"** block holds the review report (FR-RPT-01, `renderReview` from `@kawal/report`,
     the same as `kawal report`, capped at 50,000 characters) in a code fence, to paste into the
     developer's own assistant. A clean pull request gets no summary until there is something to report. If
     someone deletes it, the next push posts a new one.
   - Comments name a finding's tier, risk, rule, and place; for a secret, its type and place only,
     never the line (FR-SEC-02). Text from the repository or advisories is escaped.

### Using Kawal from GitHub's own UI (`src/github-ui.ts`)

Everyday actions need no commands: they are GitHub's own buttons and replies.

| To…                                  | Do this on the pull request                                                                          | What Kawal does                                                                                                                                                                            |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run the check again                  | Click **Re-run** on the Kawal check, or **Re-run all checks**                                        | Scans the pull request's current head (FR-APP-11)                                                                                                                                          |
| Let a fork PR be scanned             | Click **Approve scan** on the waiting check                                                          | Scans it (FR-APP-09)                                                                                                                                                                       |
| Mark a finding as not a real problem | Reply in its thread: `false positive: <reason>`, `won't fix: <reason>`, or `used in tests: <reason>` | Ignores it in the repository, answers in the thread, re-checks, and resolves the thread (FR-PR-10)                                                                                         |
| …with one click                      | Tick its box in Kawal's summary comment (untick to undo)                                             | Same as a reply; the reason recorded is "marked as not a real problem in Kawal's summary"                                                                                                  |
| Undo that                            | **Unresolve** the conversation (on the pull request where it was ignored), or `/kawal unignore <id>` | Stops ignoring it, restores its comment, and re-checks                                                                                                                                     |
| Ask why it was flagged               | Reply `why?` (or any question starting with "why", or `explain`)                                     | Answers with the advisory or rule, the weakness, the route that reaches the code and the call chain (when the call graph found one), and how the risk was scored; a secret is never quoted |
| Fix it                               | Push the fix                                                                                         | Marks its comment "✅ Fixed" and resolves the thread                                                                                                                                       |

- The buttons and ignore replies need **write access**, checked with GitHub each time (FR-APP-12),
  and nobody who contributed to a pull request can ignore a blocking finding in it. Asking "why?" is open to anyone.
- **Resolving a conversation only acknowledges the finding.** GitHub lets the pull request's author
  resolve threads and asks for no reason, so resolving doesn't ignore anything. When the finding
  still blocks, Kawal reopens the thread and says how to fix or ignore it; a push does the same for
  a blocking finding whose thread was resolved by hand. Resolving a thread whose finding doesn't
  block is fine and stays resolved.
- Other replies are conversation: Kawal stays out of them. Kawal's own resolving and reopening are
  ignored when they come back as events, so they never loop.
- **Findings already on the base branch** appear as **annotations** in the "Files changed" tab (up
  to 250, sent 50 per request): visible where they are, without comments or notifications. They
  have no thread, but they have a box in the summary comment.
- **The summary comment lists every finding with a checkbox**, in three groups: introduced by
  the pull request, already on the base branch (folded when long), and ignored (ticked). Ticking a
  box arrives as an edit of the comment: Kawal compares the ticks with what it has ignored, applies
  the same rules as a reply, and re-checks the pull request, which redraws the summary. A tick that
  isn't allowed is undone in the comment with a short answer. Only Kawal's own lines count (each
  carries a marker), only for findings of the latest scan, and Kawal's own edits are skipped. The
  report block holds text from the repository, so the checkbox readers stop at its marker
  (`<!-- kawal:report -->`): nothing in it can act as a checkbox.
  GitHub's docs don't say who may tick boxes in another's comment, so Kawal checks write access on
  every tick itself.
- **Inline comments show one line** (tier, risk, title, place) and fold "Why, and how to fix" and
  "Not a real problem?" underneath.
- **Suggested change** (FR-UX-12): a finding from a code rule with a mechanical `fix:` gets a ` ```suggestion ` block under its headline, labelled "Suggested change (check it before applying):", only when the comment sits on the finding's own one line in the diff. Its text is repository code, so the fence is longer than any backtick run in it and it is capped at 500 characters. Kawal never applies it.
- Threads are resolved and reopened through GitHub's GraphQL API. If GitHub refuses (the App needs
  **Pull requests: read and write**), the comments and the check still work, and the failure is
  logged.

### Commands (`src/commands.ts`), the fallback

A comment whose **first line** starts with `/kawal` is a command (FR-PR-09). Quoting one further
down a comment doesn't run it; edited comments and comments by bots are ignored. Commands are
accepted only from users with **write** access or higher, checked with GitHub when the command
arrives (FR-APP-12); others get a polite refusal. Kawal answers every command on the pull request.

**Acknowledgement.** When the webhook accepts a `/kawal` comment (a new comment on a pull request, from
a person, that reads as a command, even an invalid one), Kawal adds an 👀 reaction to it at once
(`src/acknowledge.ts`), before the worker reaches it. It runs after the answer is sent, is never
awaited, writes nothing to the database, and uses a token for that one repository with
`pull_requests: write` only. If GitHub refuses (it lists the endpoint under Issues write, which Kawal
never requests; see the note), one log line with
the status is written and the command still runs.

**Repeats.** A `/kawal scan` or `/kawal rescan` is skipped, with one log line and no reply, when a
scan of the pull request's current head commit that a command or a button started began after
Kawal received the comment: three rescans queued behind a busy worker run one scan. Both times are
the server's own clock, so GitHub's clock and its whole-second comment times play no part. The scan
a push starts does not count, because for a fork waiting for approval it is a placeholder and the
command is the approval. A scan that failed does not count either: commands are not retried, so the
waiting comment is the next try. `/kawal review` and the ignore and dismiss commands are never
skipped.

| Command                               | What it does                                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `/kawal ignore <finding-id> <reason>` | Marks the finding as a false positive in this repository (FR-PR-10), then re-checks the PR.                                    |
| `/kawal unignore <finding-id>`        | Undoes an ignore, then re-checks the PR.                                                                                       |
| `/kawal dismiss <ai-id> [reason]`     | Dismisses an AI review item (FR-AI-13), then re-checks the PR. See "Dismissing AI items" below.                                |
| `/kawal review`                       | Scans the current head again, then runs the AI review of it, even where `.kawal.yml` switched it off (FR-AI-14). Write access. |
| `/kawal undismiss <ai-id>`            | Brings a dismissed AI item back, then re-checks the PR.                                                                        |
| `/kawal ignores`                      | Lists every ignore in the repository (who, why, pull request, date, undone or active): the audit trail (FR-PR-10).             |
| `/kawal scan`                         | Starts the scan of a fork PR waiting for a maintainer (FR-APP-09).                                                             |
| `/kawal rescan`                       | Scans the PR's current head again (FR-APP-11).                                                                                 |

- **Finding IDs** (such as `dep-3f9a0c1d2e4b5a6f`) are shown in every inline comment, the summary
  comment, and the check. Any finding of the PR's latest scan can be ignored, including ones already
  on the base branch.
- **An ignore needs a reason** (at most 500 characters) and is kept with who, when, and on which pull
  request, also after it is undone (`ServiceState.ignoreHistory`). It applies to that finding's
  fingerprint in the whole repository, so it carries over to later pushes and other pull requests,
  and never hides a different issue.
- **An ignored finding still shows**, as `ignored` with tier `info`: it never blocks, its inline
  comment says "🙈 Ignored by @name: reason", and the summary counts it.
- **Nobody who contributed to a pull request can ignore a blocking finding in it**: someone else
  with write access has to. Contributors are the account that opened it, the accounts that pushed to
  it (the sender of its `opened`, `synchronize` and `reopened` events, kept per pull request even
  when the scan is held back or waits), and the GitHub accounts that are author or committer of a
  commit in it (`GET /pulls/{n}/commits`, note).
  Logins are compared without case. The rule applies to all three ways to ignore (command, reply,
  summary box) and again at scan time: an earlier ignore by a contributor does not clear a blocker
  of that pull request. It costs one more GitHub call per scan and per ignore, with no cache. A
  GitHub error in that call fails the command or the scan like any other. GitHub lists at most 250
  commits: past that, Kawal uses the commits it gets plus the opener and the recorded pushers.
  The rule is strict on purpose: a maintainer who updates the branch from the base, or who reopens
  the pull request, counts as a contributor too, because Kawal cannot tell a clean merge from one
  that changed code.
- **An ignore change re-checks the other pull requests that hold the finding.** An ignore applies to
  the whole repository, so after an ignore or un-ignore (command, reply, summary box, reopened
  thread) Kawal queues a `kawal_recheck` delivery for every other open, non-draft pull request, by an
  author in `KAWAL_AUTHORS`, whose latest scan holds that finding **and whose head is still the one
  that scan was made of**; a head nobody scanned is never scanned this way. At most 20 are queued
  (lowest numbers first); the reply names them ("Also re-checking #7 and #9.") and says how many
  were left. The ID is built from the command's delivery, so a redelivery queues nothing twice, and
  the webhook server refuses that event name and ID prefix from the network. The worker scans each
  like a rescan, outside the command. The AI review is not forced. A pull request is not skipped
  because its verdict "would not change". Alias fingerprints (I2, I3) are not followed.

### Reliability: order, crashes, and retries

- **One delivery at a time.** The worker handles deliveries in the order they arrived, so a push,
  a reply, and a ticked box can't race each other inside Kawal. To keep it that way, only one
  kawal-server may use a data folder: a second one stops at startup (`SERVER_ALREADY_RUNNING`). A
  lock left by a server that stopped without cleaning up is taken over.
- **Only the current head is reported.** GitHub can deliver events late or out of order. Before a
  scan, Kawal looks the pull request up: an event for a commit that is no longer the head, or for
  a closed pull request, is skipped (and released, so reopening the pull request later scans it).
  After the scan, it looks again: if the head moved meanwhile, the check of the scanned commit is
  completed (checks belong to commits), but no comments are posted; the newer commit's scan
  reports instead.
- **Crashes don't leave checks "in progress".** A delivery that was being handled when the process
  stopped is picked up again at the next start, and its analysis resumes with the check run it
  already created. Checkouts left by the stopped run are removed at startup.
- **No endless retries.** A delivery is tried at most 3 times; after that Kawal gives up, completes
  its check with `KAWAL_ON_ERROR` and "Kawal stopped retrying" plus the reason of the last
  failure (a Kawal error code and message, or "An internal error occurred."; never raw messages
  of other errors), and moves on. Until then an errored scan keeps its check in progress and the
  retry resumes the same check run, so a transient error doesn't leave a passing check. Re-running
  the check starts over.
- **A new target branch is a new scan.** Editing a pull request to target another branch checks it
  again; other edits (title, description) don't.
- **GitHub's limits and hiccups** (FR-APP-06): a rate limit (429, or 403 with `retry-after` or
  no requests left) is waited out as GitHub asks, up to a minute, and the request sent again. A
  brief outage (502, 503, 504) or network error is retried after 1 s and 2 s, but only for
  requests that are safe to repeat (reads, edits, tokens, GraphQL): a comment or check run that
  may have gone through is never posted twice. At most three tries per request.
- **Large repositories**: before fetching, Kawal asks GitHub for the repository's size and refuses
  one over `KAWAL_MAX_REPO_MB` (2 GB by default); the check says so (`REPO_TOO_LARGE`).
- **Installations** (FR-APP-13): suspending the App pauses its events until it is unsuspended.
  Removing the App from repositories, or uninstalling it, deletes everything Kawal kept about them:
  findings, comment state, summaries, ignores with their history, and analysis records.
- **Missed events** (FR-APP-04): GitHub doesn't redeliver a webhook that failed, for example while
  the server was off. So at startup and every `KAWAL_RECONCILE_MINUTES` (15 by default), Kawal lists
  each installation's open pull requests and queues every non-draft one whose current head and
  base were never analyzed, as an ordinary event: it goes through the same worker, in order, with
  the same checks. Running it again never queues a pull request twice, and fork pull requests by
  first-time contributors still wait for a maintainer. Comments, replies, and ticked boxes made
  while the server was off are not recovered: GitHub lists failed deliveries in the App's settings,
  where they can be redelivered.
- **Cheap and quick for frequent pushes** (ADR-013):
  - **A quiet period.** A pull request event waits `KAWAL_QUIET_SECONDS` (45 seconds) before it is
    scanned. A newer push in the meantime makes it stale and it is skipped for the price of one
    lookup, so a burst of pushes becomes one scan of the latest commit. Commands, replies, button
    clicks, and every other event don't wait.
  - **No VM when none is needed** (Railway sandbox mode). Kawal first asks the CLI which files the
    change touches in scope (`--list-scope`, as the base branch's `.kawal.yml` sees them). If it
    is nothing, or only dependency files (`package.json`, the npm and pnpm lockfiles,
    `yarn.lock`, `requirements*.txt`, `go.mod`, `go.sum`), no file needs gitleaks or Opengrep, so
    the scan runs in the server without a VM (the dependency check is Kawal's own code), and the
    check says why secrets and code rules were skipped. Markdown and other text still get the
    secrets check: a team that doesn't want them scanned adds them to `paths.exclude`.
  - **Only the history a pull request needs.** The checkout fetches 50 commits of history, then
    500, then everything, stopping when the base and head have a merge base in reach, so most
    pull requests download and upload a fraction of the repository's history.
- **Retention**: finished deliveries (the raw events) are deleted after 30 days.
- Events arriving at exactly the same millisecond are handled in the order they arrived.
- Deliveries are not handled in parallel yet: one slow scan delays the next. That is the price of
  the ordering above until per-pull-request queues are added.

### What each thing on a pull request means

Two families, told apart by an icon and a word wherever they appear:

|                        | 🛡️ Static analysis                                                                                                     | 🤖 AI review                                                                                             |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| What it is             | Deterministic rules and facts                                                                                          | A language model's suspicions                                                                            |
| Can it block a merge?  | Yes: the **Kawal** check fails on a blocking finding                                                                   | Never: the **Kawal AI review** check is always neutral                                                   |
| In the summary comment | The verdict (a red `[!CAUTION]` box when blocking, else "Nothing blocking from static analysis") and the finding lists | "🤖 N items to check" beside the verdict, then the items under a `[!NOTE]` box                           |
| Check run              | Title starts ❌ or ✅; annotations are `failure`, `warning` or `notice` by tier, titled "🛡️ static · …"                | Title starts 🤖; annotations are `notice`, titled "🤖 AI · lane [LLM]", with how to check in the details |
| Tag in lists           | none (static is the default)                                                                                           | `🤖 [LLM]`, or `🛡️🤖 [static + LLM confirmed]` when a static finding sits on the same line               |

GitHub renders a callout (`> [!CAUTION]`, `> [!NOTE]`) only at the top level of a comment, not inside `<details>` or a list, so the callouts stand alone and the folded parts hold plain text. Text from the model or the repository goes into inline code spans that keep it exactly as written (a backtick in the code stays a backtick) or through the escaping helpers; nothing in them can render as a link, image, tag or mention.

### The AI review (`src/ai-review.ts`, ADR-016)

Off unless an administrator sets `KAWAL_AI_REVIEW=on` and names the repositories in `KAWAL_AI_REPOS` (FR-AI-01). For a repository where it is on:

1. The scan is asked for the model's input (`--review-input`, in the VM or the local process): the diff and the changed files, in risk-ordered chunks. The server validates the file with `parseReviewInput`; a file that is wrong, or missing, means the AI review is unavailable and the scan is unaffected.
2. The Kawal check, the review and the summary comment are posted first, with the status line "AI review in progress". They never wait for the AI (FR-AI-03).
3. Then, for each chunk, the pull request is looked up (a newer push cancels the AI review of the old head), the spend is checked against the fuses, and one model call per lane is made through `@kawal/decision` (`reviewChunk`): answers are cached per prompt and pinned model, an unreadable reply is asked once more, and every call is recorded without its prompt.
   Each stored call record also keeps the chunk index; `@kawal/report` (`parseAiCallRecord`, `renderAiCalls`) turns the records into the audit report's "AI model calls" section (FR-AI-08). The control plane does not produce an audit report yet, so nothing renders it here (follow-up).
4. The replies are checked in code (`checkItems`): the quote must be in a changed file and decides the line, and an item at a static finding is `[static + LLM confirmed]`.
5. A second check, **Kawal AI review**, is completed `neutral` with the items (annotations on added lines only), and the summary comment is **edited in place**: the status line becomes "Static analysis + AI review complete" (or "unavailable (reason)"), the headline gains a "🤖 N items to check" line beside the static verdict, and the AI items are shown in the open, under a note box, above the copy-paste report. A pull request with no summary yet gets one only if the AI reported something.

6. Then `src/decision-shadow.ts` records the pull request's code size for its repository (`pr_sizes`, FR-DEC-13), and with `KAWAL_DECISIONS=shadow` asks Jev, in one call, how deep a review the change needs and (when the pull request has a title) whether its description states a rule; with two or more items it asks a second call which items are likely real. It logs one line and returns nothing, so it cannot change the review:

   `decisions: owner/repo#N at <sha12>: depth jev=<choice>(p=..) rule=<choice> size=<run|skip>(<reason>,<lines>/p75=<p|->,n=<history>) pass=<run|skip>; states_rule jev=<p|-> rule=<0|1>; order jev=[..] rule=[..]; provider=<jev|rule> cost=$<usd> latency=<ms>ms[ fell_back=<why>]`

   `rule=` is the depth gate as a choice (`deep` when it runs the extra pass, `light` with no code files, else `standard`), `size=` the size gate's verdict and why, `pass=` what the depth gate does today, `jev=-` that Jev did not answer (see `fell_back`). Answers are cached (FR-DEC-08) and their cost counts toward the AI fuses.

When the provider fails, the status says which kind of failure it was, because each asks for something different: **rate limited** (HTTP 429), **out of credit or over its limit** (402), **key rejected** (401/403), **took too long** (timeout), **could not be reached** (network), or **an error** from the provider (with its status). A rate limit, a timeout, a network failure and a 5xx are retried twice after a wait (as long as the provider's `Retry-After`, up to 30 s) if a further paid call still fits under the spending limits; a 402, a 401/403 and other 4xx are not, since waiting does not help. The provider's own short message is kept in the server log and in the call record in the state database (kind, status and message, never a prompt), and is **not** shown in the check: check output can be public, and an error text can carry account details such as a balance or a limit. If the review stops after finding some items, they are kept and the summary says so ("AI review stopped early ... the AI items below are partial"); with none found it says "unavailable (reason)".

**What leaves Kawal:** with the AI review on, the review input (the diff with 8 lines of context and the full text of changed files up to 80 KB, in at most 6 chunks) is sent to the configured provider, OpenRouter by default. Lines with a secret the scan found are replaced by `[secret redacted]`, files like `.env`, `*.pem` and `*.key` are never sent, and nothing is sent if the secrets scan did not run (ADR-017, SEC-12). The AI review is off unless the server turns it on (`KAWAL_AI_REVIEW`, `KAWAL_AI_REPOS`), and a repository can turn it off in its base `.kawal.yml`.

The AI review can never change the Kawal check, a finding's tier or the gate. If it fails for any reason, the static results stand and the status line says why. The provider key is used only by `createFetchTransport` (`src/ai-transport.ts`); `@kawal/decision` builds requests and reads replies but never sees it, and the scan and git run with the allowlisted environment, which has no `OPENROUTER_API_KEY`. Spend, cached answers and call records are kept in the state database per repository and are deleted when the App is removed (FR-APP-13). The caps are fuses against a runaway, not budgets: a typical pull request costs 1 to 3 cents. The AI step waits in its own queue (`src/ai-queue.ts`, see "The AI review queue" below), so it does not hold a scan worker. How long it takes is not measured end to end; the status line's "usually 2–4 min" is an estimate.

### Whose pull requests are reviewed (`KAWAL_AUTHORS`, FR-APP-15)

Kawal reviews every pull request of the repositories the App is installed on, whoever opened it. To start with one person's work, set `KAWAL_AUTHORS` to their login, or to several separated by commas (`maya, dev2`; case is ignored, and a bot's login keeps its `[bot]`, such as `dependabot[bot]`). `*`, or no setting, means every author. The setting is read at startup, so on Railway a changed variable takes effect with the redeploy it causes.

A pull request by anyone else is left alone: no check, no comments, no scan, no AI review, and no analysis recorded. The webhook event itself still arrives and is kept in the inbox like any other, until the 30-day clean-up. The author is checked in one place that every start of a scan goes through, so the webhook, the 15-minute catch-up, the check's Re-run buttons and `/kawal scan` and `/kawal rescan` all obey it; the commands answer "Kawal isn't reviewing pull requests by <login> on this server." The scope is the pull request's **author**, not whoever pushed: a colleague's push to your pull request is still scanned, and your push to theirs is not.

Two things to know. A pull request scanned before the list was narrowed keeps its last check and is not scanned again. And while the list is narrower than everyone, don't make the Kawal check a required status in branch protection, or other people's pull requests would wait for a check that never comes.

### The structure cache (`KAWAL_PR_SCOPE`, ADR-019 steps 1 and 1b)

A pull-request scan gives the adapters only the changed files, so routes and the call graph cover only those. With `KAWAL_PR_SCOPE=repository`, each scan also reads the whole repository's structure (routes and guards, the call graph, imports; `facts.structure` in the result says how many files were parsed and how many came from the cache). Step 1 changes **no finding, score or verdict** and adds no model cost (the AI input is unchanged, ADR-016): it only builds the map that step 2 will use. The default is `change`, which is exactly the old behaviour. The setting is read at startup.

Each file's structure is kept by the file's content (its git blob ID when git says the file is unmodified, else a hash of it), its path, the adapter and its version, so a push parses only what changed. All of one pull request's entries live in **one pack file**, `<KAWAL_DATA_DIR>/structure-cache/<repository id>-<pull number>.pack` (gzip, at most 64 MB unpacked; the least recently used entries go first). A pack is never shared with another pull request or repository (the first scan of a pull request starts cold), and it holds only per-file structure (function names, calls, routes), never file contents. The pass runs inside the analyze stage in every scan mode:

- **Docker sandbox (`KAWAL_SANDBOX=docker`):** the CLI gives the stage the pack read-only through `/inputs` and reads the updated pack back from `/scratch`. The stage has no network and no environment, as always.
- **Railway Sandbox VM (`KAWAL_SANDBOX=railway`):** the VM is new for every scan, so the server uploads the pack with the checkout and downloads the updated one (as base64, through the VM's file API) after the scan.
- **No sandbox (`KAWAL_SANDBOX=none`, development only):** the CLI reads and writes the pack in its own process.
- A change that needs no VM (nothing in scope, or only dependency files) is scanned in the server's process and **reads no structure**: the server process never parses repository files.

**The returned pack is untrusted.** It comes from a process that read hostile repository content. Before the server keeps it, it checks the size (at most 64 MB, compressed and unpacked; a compression bomb is not expanded) and the format (every entry well formed, no duplicate keys); anything else is dropped and the old pack stays. The write is to a temporary file, then renamed. Residual risk: a compromised sandbox or VM could return a well-formed pack with wrong entries, and a later scan of **that same pull request only** would serve them (wrong routes or calls in the map; since step 2 scores the change with the map, wrong entries could raise or lower the reachability score, and so the tier, of that pull request's findings). Forging an entry takes code running in the analyze stage (SEC-02), which could already rewrite that pull request's own scan result, so this adds nothing there; what keying by pull request prevents is a forgery reaching other pull requests. It cannot poison another pull request's scans, because each pull request has its own pack and the pack name is chosen by the server. The name carries the repository ID and pull number, not the installation ID, like the other per-repository files in the data folder. Two scans of one pull request at the same time each load the pack and the last to finish keeps its version; the other's new entries are parsed again next time.

The daily clean-up (`pruneState`) keeps all packs under 1 GB together by deleting the packs used longest ago first (a scan that uses a pack touches it), deletes a pack unused for 30 days (closed pull requests leave theirs), deletes any `.pack` not named `<repository id>-<pull number>.pack` (the old shared per-repository packs are not trusted), and removes what step 1 left (a folder per repository) and temporary files of interrupted writes. A pack that is missing, damaged or of another format is simply an empty cache.

### Where a pull request's time goes (`src/pr-timings.ts`, NFR-09)

When a pull request's work is done, the worker logs one line with how long each step took, in milliseconds:

```
worker: owner/repo#12 at 0123456789ab: timings {"checkRun":410,"fetch":2900,"optOut":35,"scan":235000,"vmCreate":4100,"upload":800,"analyze":228000,"download":900,"post":1700,"aiWait":0,"aiWarm":9000,"aiLanes":21000,"aiTotal":31500,"total":271800,"stage":{"listFiles":40,"gitDelta":60,"base.advisories":900,"base.secrets":800,"base.taint":7000,"base.scan":300,"advisories":900,"blobIds":200,"structure":150000,"secrets":900,"callGraph":30000,"taint":20000,"injection":5,"scan":1500,"reviewContext":4000,"gitPatch":30,"reviewInput":300}}
```

The top-level steps run one after another, each measured from the end of the one before (`Date.now()` in `pull-request.ts`):

- `checkRun`: minting the checks token, looking the pull request up, and creating the check run.
- `fetch`: marking the check in progress, the size check, the read token, and the git fetch.
- `optOut`: reading the base `.kawal.yml` for the AI opt-out (FR-AI-14).
- `scan`: the whole scan (twice when the author-ignores rule needs a second run), including preparing the VM image after a deploy (`vm: preparing Kawal's VM image …`, 30-65 s once per deploy), which the VM steps below do not show. In a Railway VM it splits into `vmCreate`, `upload`, `analyze` (the CLI in the VM) and `download` (from `vm.ts`, which also logs its own `vm: scan timings` line with `destroy`).
- `post`: completing the check, its annotations, and the comments and summary.
- With the AI review: `aiWait` (time in the AI queue), `aiWarm` and `aiLanes` (the warm-up lane, then the other lanes in parallel, summed over chunks, timed by `@kawal/decision` with the clock this app passes), and `aiTotal` (the whole AI step with the summary refresh). Without it, the line is logged after `post`.
- `total`: from the claim to the line.

`stage` is the CLI's own `--timings` line from inside the analyze stage (`apps/cli/README.md`): each analyzer by its ID, the call graph, the whole-repository structure pass, the review context and input. `base.` steps belong to the merge base's run. The line comes from a process that read hostile content, so only names and whole numbers are kept (`parseScanOutput`), and it never becomes a check note. No step carries paths, file contents, secrets or tokens. A scan that fails, or an AI review replaced by a newer one, logs no timings line.

## Hosting

- **On Railway** (or another host without Docker): [deploy/railway.md](../../deploy/railway.md),
  with the image `deploy/images/server/Dockerfile` and `railway.json`. With `KAWAL_SANDBOX=railway`,
  each scan runs in a fresh Railway Sandbox VM (`src/vm.ts`, `src/railway-vm.ts`, ADR-013): all
  three checks. Without it, scans run unsandboxed: dependency checks only.
- **On your own machine**: below.

## Setting it up on your own machine

1. **Create a GitHub App** (GitHub → Settings → Developer settings → GitHub Apps → New):
   - Webhook URL: where GitHub can reach `kawal-server`'s `/webhook` (see step 4).
   - Webhook secret: a long random string, e.g. from `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
   - Repository permissions: **Checks: read and write**, **Contents: read-only**, **Pull requests:
     read and write** (comments), **Issues: read-only**, Metadata: read-only (automatic). Without
     Issues GitHub never sends the **Issue comment** event, so no `/kawal` command and no ticked box
     reaches Kawal (note). The 👀 reaction on a
     command may still be refused (GitHub lists it under Issues write, which Kawal never requests);
     that is logged once and the command runs.
   - Subscribe to events: **Pull request**, **Issue comment** (`/kawal` commands), **Pull request
     review comment** (replies in Kawal's threads), and **Pull request review thread** (resolve and
     unresolve). Check run events (the Re-run and Approve scan buttons) come automatically with the
     Checks permission.
   - After creating it, note the **App ID** and generate a **private key** (a `.pem` file).
2. **Store the secrets as files** outside the repository, readable only by you, e.g.
   `C:\kawal\secrets\app.pem` and `C:\kawal\secrets\webhook-secret.txt`. Never paste them into a chat,
   an issue, or the repository.
3. **Install the App** on the repositories Kawal should check (the App's page → Install).
4. **Make the endpoint reachable.** GitHub must reach the webhook URL over HTTPS. On a laptop, a
   tunnel such as `cloudflared tunnel --url http://127.0.0.1:3000` gives a temporary public URL;
   put `<that URL>/webhook` in the App's settings. On a server, use a reverse proxy with TLS.
5. **Run it** (the analyze image and an advisory snapshot as for the CLI: `pnpm images:build`,
   `kawal advisories update`):

   ```
   set KAWAL_APP_ID=123456
   set KAWAL_PRIVATE_KEY_FILE=C:\kawal\secrets\app.pem
   set KAWAL_WEBHOOK_SECRET_FILE=C:\kawal\secrets\webhook-secret.txt
   set KAWAL_DATA_DIR=C:\kawal\data
   node apps/control/src/main.ts
   ```

   Open a pull request on an installed repository: the **Kawal** check appears on it.

## Configuration

| Variable                                                                                                                                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                            | Default                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `KAWAL_APP_ID`                                                                                                                                | The GitHub App's ID                                                                                                                                                                                                                                                                                                                                                                                                                | required                                                                       |
| `KAWAL_PRIVATE_KEY` or `KAWAL_PRIVATE_KEY_FILE`                                                                                               | The App's private key (PEM), as a variable or a file; one of the two                                                                                                                                                                                                                                                                                                                                                               | required                                                                       |
| `KAWAL_WEBHOOK_SECRET` or `KAWAL_WEBHOOK_SECRET_FILE`                                                                                         | The webhook secret (at least 20 characters), as a variable or a file                                                                                                                                                                                                                                                                                                                                                               | required                                                                       |
| `KAWAL_DATA_DIR`                                                                                                                              | Folder for the state database (`kawal.db`) and temporary checkouts                                                                                                                                                                                                                                                                                                                                                                 | required                                                                       |
| `KAWAL_ADVISORIES_DIR`                                                                                                                        | Advisory snapshots for dependency checks                                                                                                                                                                                                                                                                                                                                                                                           | `advisories` in the data folder                                                |
| `KAWAL_ADVISORIES_UPDATE_HOURS`                                                                                                               | How often fresh advisory data is downloaded (also at startup when there is none); `0` turns it off                                                                                                                                                                                                                                                                                                                                 | `24`                                                                           |
| `KAWAL_PORT`, `KAWAL_HOST`                                                                                                                    | Where the webhook endpoint listens                                                                                                                                                                                                                                                                                                                                                                                                 | `3000` and `127.0.0.1`; with a host's `PORT` (Railway), that port on `0.0.0.0` |
| `KAWAL_ON_ERROR`                                                                                                                              | Check conclusion when a scan can't finish, or finishes with a failed analyzer and nothing blocking: `neutral`, `failure`, or `action_required`                                                                                                                                                                                                                                                                                     | `neutral`                                                                      |
| `KAWAL_MAX_REPO_MB`                                                                                                                           | Repositories larger than this (as GitHub reports them) are not fetched                                                                                                                                                                                                                                                                                                                                                             | `2048`                                                                         |
| `KAWAL_RECONCILE_MINUTES`                                                                                                                     | How often missed pull request events are looked for, in minutes; `0` turns it off                                                                                                                                                                                                                                                                                                                                                  | `15`                                                                           |
| `KAWAL_SHUTDOWN_GRACE_SECONDS`                                                                                                                | On SIGTERM, how long the delivery being handled gets to finish before it is handed back unchanged (no attempt used)                                                                                                                                                                                                                                                                                                                | `8`                                                                            |
| `KAWAL_QUIET_SECONDS`                                                                                                                         | How long a pull request event waits for further pushes before it is scanned; `0` scans at once                                                                                                                                                                                                                                                                                                                                     | `45`                                                                           |
| `KAWAL_AUTHORS`                                                                                                                               | Whose pull requests are reviewed (FR-APP-15): logins separated by commas, ignoring case, or `*`; anyone else's get nothing                                                                                                                                                                                                                                                                                                         | every author                                                                   |
| `KAWAL_SANDBOX`                                                                                                                               | Where scans run: `docker` (the hardened Docker sandbox), `railway` (a fresh Railway Sandbox VM per scan, ADR-013), or `none`                                                                                                                                                                                                                                                                                                       | `docker`; `none` when `KAWAL_UNSAFE_NO_SANDBOX=1`                              |
| `RAILWAY_API_TOKEN`                                                                                                                           | An account or workspace API token, for `KAWAL_SANDBOX=railway` (read by the Railway SDK in the server only)                                                                                                                                                                                                                                                                                                                        | required for `railway`                                                         |
| `KAWAL_VM_CPU`, `KAWAL_VM_MEMORY_GB`                                                                                                          | Size of each scan VM in `railway` mode                                                                                                                                                                                                                                                                                                                                                                                             | `2`, `2`                                                                       |
| `KAWAL_VM_ALWAYS`                                                                                                                             | `1` uses a scan VM even for changes that need neither gitleaks nor Opengrep (only dependency files, or nothing in scope)                                                                                                                                                                                                                                                                                                           | off                                                                            |
| `KAWAL_VM_FETCH`                                                                                                                              | `on` lets the scan VM fetch the pull request from GitHub itself instead of the server uploading it, with a one-repository, read-only token revoked right after (SEC-26); any failure falls back to the upload                                                                                                                                                                                                                      | off                                                                            |
| `KAWAL_PR_SCOPE`                                                                                                                              | What a pull-request scan reads for structure (ADR-019 steps 1, 1b): `change` or `repository`. See "The structure cache" below                                                                                                                                                                                                                                                                                                      | `change`                                                                       |
| `KAWAL_AI_REVIEW`                                                                                                                             | `on` turns the AI review lane on (ADR-016); it also needs `KAWAL_AI_REPOS` and `OPENROUTER_API_KEY`                                                                                                                                                                                                                                                                                                                                | `off`                                                                          |
| `KAWAL_AI_REPOS`                                                                                                                              | The repositories it is on for: `owner/name,owner/name`, or `*`                                                                                                                                                                                                                                                                                                                                                                     | none (required when on)                                                        |
| `OPENROUTER_API_KEY` or `OPENROUTER_API_KEY_FILE`                                                                                             | The provider key, as a variable or a file. Used only by the transport; never given to git or the scan                                                                                                                                                                                                                                                                                                                              | required when on                                                               |
| `KAWAL_AI_MODEL`, `KAWAL_AI_LANES`                                                                                                            | The pinned model and the lanes (`security`, `logic`, `combined`)                                                                                                                                                                                                                                                                                                                                                                   | `anthropic/claude-haiku-5.5`, `security,logic`                                 |
| `KAWAL_AI_PR_FUSE_USD`, `KAWAL_AI_MONTH_FUSE_USD`                                                                                             | Spending fuses per pull request and per installation per month, in USD                                                                                                                                                                                                                                                                                                                                                             | `0.10`, `5`                                                                    |
| `KAWAL_AI_INPUT_USD_PER_TOKEN`, `KAWAL_AI_OUTPUT_USD_PER_TOKEN`, `KAWAL_AI_MAX_REPLY_TOKENS`, `KAWAL_AI_TIMEOUT_SECONDS`, `KAWAL_AI_BASE_URL` | Prices for the pre-call estimate, the longest reply, the wait per call, and the provider URL                                                                                                                                                                                                                                                                                                                                       | `0.0000001`, `0.0000005`, `4000`, `120`, `https://openrouter.ai/api/v1`        |
| `KAWAL_AI_REASONING_TOKENS`                                                                                                                   | Room for the model's thinking per call, on top of the reply; `0` turns thinking off. The model picks how much to think; a reply that thinking cut off is asked once more with thinking off.                                                                                                                                                                                                                                        | `12000`                                                                        |
| `KAWAL_AI_TEMPLATE`, `KAWAL_AI_TEMPLATE_REPOS`                                                                                                | Prompt template set: `v1` (default) or `v2` (data first, prompt-cached; about half the cost, slower). `KAWAL_AI_TEMPLATE_REPOS` (`owner/name,...` or `*`) limits v2 to those repositories; the others stay on v1. Needs a restart                                                                                                                                                                                                  | `v1`, `*`                                                                      |
| `KAWAL_AI_CONTEXT`                                                                                                                            | Context blocks in the v2 prompt (FR-AI-15): `off` (default), `on` (= `docs,callers`, the blocks that helped in the measurement), or a list from `removed`, `docs`, `callers`. Needs `KAWAL_AI_TEMPLATE=v2` and follows `KAWAL_AI_TEMPLATE_REPOS`. `docs` and `callers` ask the scan for unchanged files (scanned for secrets in the VM or the sandbox; the callers need `KAWAL_PR_SCOPE=repository`). Needs a restart              | `off`                                                                          |
| `KAWAL_AI_PASS`                                                                                                                               | One extra pass after the core lanes (FR-AI-16): `off` (default), `lens` (what the change dropped or stopped honouring) or `rescue` (concrete bugs the core lanes missed). Needs `KAWAL_AI_TEMPLATE=v2`, follows `KAWAL_AI_TEMPLATE_REPOS`; runs only when the depth gate says the change is deep enough. Measured in docs/EVALUATION.md ("Extra pass"). Needs a restart                                                            | `off`                                                                          |
| `KAWAL_AI_INTENT`                                                                                                                             | `on` puts the pull request title and description in the v2 prompt as untrusted stated intent (FR-AI-17): cleaned, secret lines redacted, capped at 2 KB, fenced. `off` (default). Needs `KAWAL_AI_TEMPLATE=v2`, follows `KAWAL_AI_TEMPLATE_REPOS`                                                                                                                                                                                  |
| `KAWAL_AI_MEMORY`                                                                                                                             | `on` tells each new review of a pull request about its earlier items (FR-AI-18): still-open ones whose code is unchanged, and dismissed ones with the reason. `off` (default). Needs `KAWAL_AI_TEMPLATE=v2`, follows `KAWAL_AI_TEMPLATE_REPOS`                                                                                                                                                                                     |
| `KAWAL_DECISIONS`                                                                                                                             | The decision layer (FR-DEC-11): `off` (default), `shadow`, or `order` (FR-DEC-15: as shadow, and the comment lists the AI items in Jev's order; nothing is added or removed). Needs the AI lane, follows `KAWAL_AI_TEMPLATE_REPOS`. Shadow mode asks Jev (`typesafe/jev-1.14-20261014`, with the same `OPENROUTER_API_KEY`) after each AI review and logs one `decisions:` line; it changes nothing in the review. Needs a restart | `off`                                                                          |
| `KAWAL_DECISIONS_BASE_URL`, `KAWAL_DECISIONS_TIMEOUT_MS`, `KAWAL_DECISIONS_MAX_USD`                                                           | The decisions endpoint (default: `KAWAL_AI_BASE_URL` with `/v1` replaced by `/alpha`), its timeout and a per-call cost guard: a call estimated above it is not sent                                                                                                                                                                                                                                                                | `https://openrouter.ai/api/alpha`, `3000`, `0.01`                              |
| `KAWAL_DECISIONS_FACTS`                                                                                                                       | FR-DEC-14: `on` adds Clairic (`cloudflare/clairic`). It reads facts from the docs paragraphs and unchanged code the review context found (not files the pull request changed; up to 12,000 characters; about $0.003 per call), and Jev orders the items a second time with them; the `decisions:` line gains `facts=<a                                                                                                             | p                                                                              | e   | -> jevf=[..]`. Log only. Needs `KAWAL_DECISIONS=shadow` | `off` |
| `KAWAL_GITHUB_API_URL`                                                                                                                        | REST API base; `https://<host>/api/v3` for GitHub Enterprise Server                                                                                                                                                                                                                                                                                                                                                                | `https://api.github.com`                                                       |
| `KAWAL_GITHUB_GIT_URL`                                                                                                                        | Where repositories are fetched from                                                                                                                                                                                                                                                                                                                                                                                                | `https://github.com`                                                           |
| `KAWAL_CLI`                                                                                                                                   | The Kawal CLI entry point                                                                                                                                                                                                                                                                                                                                                                                                          | `apps/cli/src/main.ts`                                                         |
| `KAWAL_UNSAFE_NO_SANDBOX`                                                                                                                     | `1` scans without the sandbox (development only; secrets and code rules are then not checked)                                                                                                                                                                                                                                                                                                                                      | off                                                                            |

Configuration is read and validated once, at startup.

## Secrets and trust

Control plane. This process holds the App private key and the webhook secret, in memory, read from
files. It never passes them on:

- Git and the CLI run with an allowlisted environment (`childEnv`): path, temporary folders,
  Docker settings, and locale only. Nothing else in the server's environment reaches them.
- Check runs and comments use a token limited to `checks: write` and `pull_requests: write` on
  the one repository; the fetch uses a separate
  `contents: read` token for that repository, revoked right after. Neither token is ever logged or
  put in a check summary, and git's error output is scrubbed of anything that looks like one.
- Repository content is analyzed only by the CLI, in the sandbox. The checkout is a fresh
  repository with no hooks or config from the repository; git runs no filters (no LFS smudge) and
  no submodules, and symbolic links are checked out as plain files.
- The policy comes from the base branch (FR-APP-08), so a pull request can't loosen its own check.

Not yet: GitHub Enterprise Cloud with data residency (FR-APP-14). A single worker handles deliveries in order. Anyone with write access can start as many re-scans as they like (Re-run, `/kawal rescan`),
anyone can ask "why?" as often as they like, and
ignores can be listed (`ignoreHistory`) but not yet exported. If the server stops between
completing a check and posting its comments,
that push's comments are skipped (the next push catches up), and if GitHub fails right after a
review is posted, the next push may repeat its comments.

## Error codes

| Code                     | Meaning                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `SERVER_CONFIG_INVALID`  | A required setting is missing or invalid, or a secret file can't be read                     |
| `FETCH_FAILED`           | git couldn't fetch or check out the pull request                                             |
| `FETCH_INPUT_INVALID`    | The event has an unexpected commit ID                                                        |
| `SCAN_FAILED`            | The CLI failed, printed no valid result, or its result breaks the schema                     |
| `SCAN_CONFIG_INVALID`    | The base branch's `.kawal.yml` is invalid                                                    |
| `DIFF_FAILED`            | git couldn't compute the pull request's diff for inline comments                             |
| `SERVER_ALREADY_RUNNING` | Another kawal-server uses the same data folder                                               |
| `SERVER_LOCK_FAILED`     | The data folder's lock file can't be created or taken over                                   |
| `REPO_TOO_LARGE`         | The repository is over `KAWAL_MAX_REPO_MB`                                                   |
| `VM_SETUP_FAILED`        | Preparing Kawal's Railway Sandbox image failed (for example, a tool's checksum didn't match) |
| `VM_UPLOAD_FAILED`       | Packing files for a scan VM failed                                                           |

### Production outcomes (FR-APP-16, `src/outcomes.ts`)

When a `pull_request` `closed` event arrives (merged or not; authors outside `KAWAL_AUTHORS` are skipped), the worker stores how the findings shown on it ended up and logs one line, counts only:

```
outcome: [installation 42] acme/shop#3 merged: static shown=3 fixed=1 rejected=1 unresolved=1; ai shown=0 dismissed=0 gone=0 still=0; 30d: static acted=50% n=1; ai dismissed=n/a of 0 n=0
```

Static: fixed = closed by a later push while the PR was open; rejected = ignored on that PR; unresolved = still open at close; a finding that turned out to be on the base branch is not counted. Acted-on rate = fixed / (fixed + rejected), over the repository's last 30 days. AI items: dismissed with `/kawal dismiss` on that PR, gone (not reported by the latest review, which may be a fix, the model not repeating it, or that review not running) or still reported; the 30-day AI number is the share dismissed. Caveats: "fixed" also covers deleted or rewritten code; an ignored finding may be a real problem the team accepted; numbers on a few PRs are noise.

### Dismissing AI items (FR-AI-13)

Static findings can be ignored; AI items can be **dismissed**, with the same kind of command. Each item in the AI section shows its key (`ai-` and 16 hex characters) and the command to dismiss it.

- **The key** is a hash of the file and the quoted code, with whitespace squashed. The line number and the lane are not part of it, so a push that moves the line, or a second lane reporting the same code, keeps the same key. If the quoted code changes, the key changes and the item comes back.
- **A dismissal covers the repository**, like an ignore, until the quoted code changes or someone runs `/kawal undismiss`. It is kept with who, when and why (`ai_dismissals`), also after it is undone, and is deleted with the repository's other data (FR-APP-13).
- **Dismissed items are hidden** from the AI section, the **Kawal AI review** check and its annotations, and counted: "2 dismissed". They never change the check's neutral conclusion, which no AI item can.
- **Who may:** anyone with write access, checked with GitHub when the command arrives. Unlike a blocking static finding, **the pull request's author may dismiss** AI items: they never block, so the rule that keeps an author from clearing their own blocker has nothing to protect. (This is a decision of this feature; ADR-016 has a follow-up note.)
- **Raised again another way (FR-AI-19).** The model often raises a dismissed concern again with another quote or other words, which would be a new key. On the same pull request, a new item is also hidden and counted when it has the same file, a line within 25 lines of the dismissed item's line, and a claim that shares at least 30% of its meaningful words with the dismissed claim (`matchDismissed` in `packages/decision`, pure code, no model call). The section says how many of the dismissed items are hidden this way; `/kawal undismiss <original id>` brings them back. This does not cross pull requests. The items of each review are now kept per pull request (`ai_item_memory`) even when `KAWAL_AI_MEMORY` is off; that setting only controls what the model is told.
- **Only items the latest AI review showed** can be dismissed (the keys of that review are kept per pull request), so a guessed ID is refused. A dismissal re-checks the pull request; the model's answers are cached, so this costs no new model call.
- **Not built yet:** a summary checkbox or a reply-in-thread for AI items (they are check annotations and summary entries, not review comments).
- **The 15-item limit** counts only items that are not dismissed: dismissed ones are taken out first, so dismissing an item can bring one that was past the limit into view (A6).

### The AI review queue and opting out (FR-AI-14)

- **Its own queue.** The static check and comments are posted first. The AI review then waits in an in-process queue (two at a time), so a slow or rate-limited model never holds a scan worker. A restart drops waiting reviews; the next push or `/kawal review` asks again, and until then the summary still says the review is running.
- **Opt out per repository.** The base branch's `.kawal.yml` can say `ai: { enabled: false }`: no automatic AI review for that repository. It can only narrow what the server allows (`KAWAL_AI_REVIEW`, `KAWAL_AI_REPOS`), never widen it, and the base branch decides, so a pull request cannot edit its own review settings.
- **On request.** `/kawal review` (write access) runs the review anyway, once, where the server allows the AI lane for the repository.

## Requirements covered

| ID         | Status  | Tests                                                                                                                                                           |
| ---------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-APP-01  | Partial | `test/server.test.ts` (signature, dedupe, 202); `packages/state` (durable inbox)                                                                                |
| FR-APP-03  | Partial | `test/server.test.ts` (queued → in_progress → completed, on_error, incomplete scan), `src/report.test.ts`, `src/summary.test.ts`                                |
| FR-APP-05  | Partial | `test/server.test.ts` (one analysis per head commit)                                                                                                            |
| FR-APP-07  | Partial | `packages/github/src/client.test.ts` (truncated summary)                                                                                                        |
| FR-PR-06   | Partial | `test/server.test.ts` (three pushes: commented once, quiet while open, marked fixed); `src/comments.test.ts`                                                    |
| FR-PR-07   | Partial | `test/server.test.ts` (one summary, edited in place; recreated if deleted; none on a clean PR)                                                                  |
| FR-PR-09   | Partial | `test/server.test.ts` (commands, refusals, bots, quoting); `src/commands.test.ts`                                                                               |
| FR-PR-10   | Partial | `test/server.test.ts` (reason, author, audit trail, re-check, comment marked, contributors, re-check of other pull requests); export to do                      |
| FR-APP-11  | Done    | `test/server.test.ts` (the check's Re-run and Re-run all checks buttons, `/kawal rescan`)                                                                       |
| FR-APP-12  | Done    | `test/server.test.ts` (read-only users refused, checked at command time); `src/acknowledge.test.ts` (👀 reaction), `src/ai-dismiss.test.ts` (skipped repeats)   |
| FR-APP-04  | Partial | `test/server.test.ts` (open pull requests missed while no webhook arrived are queued once); redelivering failed comment events to do                            |
| FR-APP-08  | Done    | `apps/cli/test/delta.test.ts` (the base branch's policy)                                                                                                        |
| FR-APP-09  | Partial | `test/server.test.ts` (fork PR by a first-time contributor waits; approval command later)                                                                       |
| FR-APP-16  | Done    | `src/outcomes.test.ts`, `packages/state/src/outcomes.test.ts`                                                                                                   |
| FR-APP-15  | Done    | `src/author-scope.test.ts`, `src/config.test.ts`, `test/server.test.ts` (webhook, sweep, command, Re-run)                                                       |
| FR-HOST-03 | Partial | `test/server.test.ts` (read-only fetch token, revoked; no secrets reach the scan)                                                                               |
| FR-RPT-01  | Partial | `src/summary.test.ts` (the summary carries the copy-paste report; checkboxes stop at its marker)                                                                |
| FR-RPT-04  | Partial | `src/report.test.ts`, `src/summary.test.ts` (the check summary and the comment start with the status line)                                                      |
| NFR-09     | Partial | `src/pr-timings.test.ts`, `src/scan.test.ts` (one timings line per pull request; the stage line is not a note)                                                  |
| FR-AI-19   | Done    | `packages/decision/src/similar.test.ts` (matches, near misses, order, undismiss), `src/ai-review.test.ts` (hidden, said, undismissed, not across pull requests) |
| FR-AI-13   | Done    | `src/ai-dismiss.test.ts` (key, commands, write access, unknown ID, author), `src/ai-review.test.ts` (hidden and counted, line shift), `packages/state`          |
| FR-DEC-11  | Partial | `src/decision-shadow.test.ts`, `src/ai-config.test.ts` (shadow line, cache replay, failure swallowed; off by default)                                           |
| FR-DEC-13  | Partial | `src/decision-shadow.test.ts` (size recorded with decisions off)                                                                                                |
| FR-DEC-14  | Partial | `src/decision-shadow.test.ts`, `src/ai-config.test.ts`                                                                                                          |
| FR-DEC-15  | Done    | `src/ai-review.test.ts`, `src/decision-shadow.test.ts`                                                                                                          |
