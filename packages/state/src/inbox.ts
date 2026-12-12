import { DatabaseSync } from 'node:sqlite';

import { KawalError } from '@kawal/core';

import { classifyAiItems, classifyStaticFindings, type PullOutcome } from './outcomes.ts';

/** One accepted webhook delivery. */
export interface Delivery {
  /** GitHub's `X-GitHub-Delivery` ID. */
  readonly id: string;
  /** The `X-GitHub-Event` name, e.g. `pull_request`. */
  readonly event: string;
  /** The raw JSON body, as GitHub sent it. */
  readonly payload: string;
  /** How many times work on it has started, this one included. */
  readonly attempts: number;
  /** H4: its repository was purged while it waited; the worker drops it without acting. */
  readonly dropped?: boolean;
}

/** A pull request, by GitHub's numeric repository ID (stable across renames) and its number. */
export interface PullRef {
  readonly repositoryId: number;
  readonly pullNumber: number;
}

/** An AI check run that was started and not yet completed (L3). */
/** An AI item a review showed (FR-AI-18), kept so the next review of the pull request can be told about it. */
export interface AiRememberedItem {
  readonly key: string;
  readonly file: string;
  readonly line: number;
  readonly quote: string;
  readonly problem: string;
}

export interface OpenAiCheck {
  readonly repositoryId: number;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly checkRunId: number;
}

/** How Kawal reported a finding on a pull request. */
export interface ReportedFinding {
  /** The inline review comment; unset when the finding was listed in the summary only. */
  readonly commentId?: number;
  /**
   * I5: for a finding with no comment of its own that another finding's comment speaks for (the
   * advisories of one package at one line share a comment), that comment.
   */
  readonly groupCommentId?: number;
  /** The comment's text, so it can be marked fixed later without fetching it. */
  readonly body: string;
}

/**
 * A claimed analysis. `checkRunId` is set when the analysis is resumed after the process stopped:
 * the check run it already created.
 */
export interface AnalysisClaim {
  readonly checkRunId?: number;
}

/** One ignore, as kept for audit (FR-PR-10). Times are the injected clock's milliseconds. */
export interface IgnoreRecord {
  readonly fingerprint: string;
  readonly author: string;
  readonly reason: string;
  readonly pullNumber: number;
  /** The tier the finding had when it was ignored (B7); unset for ignores made before it was kept. */
  readonly tier?: string;
  readonly createdAt: number;
  readonly revokedBy?: string;
  readonly revokedAt?: number;
}

/**
 * The service's durable state in one SQLite file (small Self-Hosted installs; PostgreSQL comes with
 * Kawal Cloud, ARCHITECTURE §16): the webhook inbox, deduplicated by delivery ID (FR-APP-01), and
 * the analyses already done, so a redelivered event never runs twice (FR-APP-05). The clock is
 * injected (milliseconds since the epoch).
 */
export class ServiceState {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(file: string, now: () => number) {
    this.#now = now;
    try {
      this.#db = new DatabaseSync(file);
      this.#db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS deliveries (
          id TEXT PRIMARY KEY,
          event TEXT NOT NULL,
          payload TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          not_before INTEGER NOT NULL DEFAULT 0,
          received_at INTEGER NOT NULL,
          finished_at INTEGER,
          error TEXT
        );
        CREATE TABLE IF NOT EXISTS repositories (
          repository_id INTEGER PRIMARY KEY,
          installation_id INTEGER NOT NULL,
          owner TEXT NOT NULL,
          name TEXT NOT NULL,
          last_seen INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries (state, received_at);
        CREATE TABLE IF NOT EXISTS analyses (
          key TEXT PRIMARY KEY,
          delivery_id TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          check_run_id INTEGER,
          completed_at INTEGER,
          error TEXT
        );
        CREATE TABLE IF NOT EXISTS pr_findings (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          fingerprint TEXT NOT NULL,
          comment_id INTEGER,
          body TEXT NOT NULL,
          state TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (repository_id, pull_number, fingerprint)
        );
        CREATE TABLE IF NOT EXISTS pr_scan_findings (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          finding_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          tier TEXT NOT NULL,
          explanation TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (repository_id, pull_number, finding_id)
        );
        CREATE TABLE IF NOT EXISTS pr_heads (
          repository_id INTEGER NOT NULL,
          head_sha TEXT NOT NULL,
          pull_number INTEGER NOT NULL,
          PRIMARY KEY (repository_id, head_sha)
        );
        CREATE TABLE IF NOT EXISTS ignores (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repository_id INTEGER NOT NULL,
          fingerprint TEXT NOT NULL,
          author TEXT NOT NULL,
          reason TEXT NOT NULL,
          pull_number INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          revoked_by TEXT,
          revoked_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS ignores_active ON ignores (repository_id, fingerprint, revoked_at);
        CREATE TABLE IF NOT EXISTS suspended_installations (
          installation_id INTEGER PRIMARY KEY,
          since INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pr_summaries (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          comment_id INTEGER NOT NULL,
          PRIMARY KEY (repository_id, pull_number)
        );
        CREATE TABLE IF NOT EXISTS pr_summary_versions (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          version INTEGER NOT NULL,
          PRIMARY KEY (repository_id, pull_number)
        );
        CREATE TABLE IF NOT EXISTS pr_head_verdicts (
          repository_id INTEGER NOT NULL,
          head_sha TEXT NOT NULL,
          pull_number INTEGER NOT NULL,
          blocked INTEGER NOT NULL,
          PRIMARY KEY (repository_id, head_sha, pull_number)
        );
        CREATE TABLE IF NOT EXISTS ai_spend (
          installation_id INTEGER NOT NULL,
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          month TEXT NOT NULL,
          usd REAL NOT NULL,
          PRIMARY KEY (installation_id, repository_id, pull_number, month)
        );
        CREATE TABLE IF NOT EXISTS ai_cache (
          repository_id INTEGER NOT NULL,
          key TEXT NOT NULL,
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (repository_id, key)
        );
        CREATE TABLE IF NOT EXISTS ai_calls (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          installation_id INTEGER NOT NULL,
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          head_sha TEXT NOT NULL,
          record TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ai_calls_pr ON ai_calls (repository_id, pull_number);
        CREATE TABLE IF NOT EXISTS ai_dismissals (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repository_id INTEGER NOT NULL,
          item_key TEXT NOT NULL,
          author TEXT NOT NULL,
          reason TEXT NOT NULL,
          pull_number INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          revoked_by TEXT,
          revoked_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS ai_dismissals_active ON ai_dismissals (repository_id, item_key, revoked_at);
        CREATE TABLE IF NOT EXISTS ai_items (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          item_key TEXT NOT NULL,
          PRIMARY KEY (repository_id, pull_number, item_key)
        );
        CREATE TABLE IF NOT EXISTS ai_items_seen (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          item_key TEXT NOT NULL,
          PRIMARY KEY (repository_id, pull_number, item_key)
        );
        CREATE TABLE IF NOT EXISTS pr_outcomes (
          installation_id INTEGER NOT NULL,
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          merged INTEGER NOT NULL,
          closed_at INTEGER NOT NULL,
          static_shown INTEGER NOT NULL,
          static_fixed INTEGER NOT NULL,
          static_rejected INTEGER NOT NULL,
          static_unresolved INTEGER NOT NULL,
          ai_shown INTEGER NOT NULL,
          ai_fixed INTEGER NOT NULL,
          ai_rejected INTEGER NOT NULL,
          ai_unresolved INTEGER NOT NULL,
          PRIMARY KEY (installation_id, repository_id, pull_number)
        );
        CREATE TABLE IF NOT EXISTS ai_item_memory (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          item_key TEXT NOT NULL,
          file TEXT NOT NULL,
          line INTEGER NOT NULL,
          quote TEXT NOT NULL,
          problem TEXT NOT NULL,
          PRIMARY KEY (repository_id, pull_number, item_key)
        );
        CREATE TABLE IF NOT EXISTS ai_open_checks (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          head_sha TEXT NOT NULL,
          installation_id INTEGER NOT NULL,
          owner TEXT NOT NULL,
          repo TEXT NOT NULL,
          check_run_id INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (repository_id, pull_number, head_sha)
        );
        CREATE TABLE IF NOT EXISTS ai_forced (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          head_sha TEXT NOT NULL,
          PRIMARY KEY (repository_id, pull_number, head_sha)
        );
        CREATE TABLE IF NOT EXISTS pr_sizes (
          installation_id INTEGER NOT NULL,
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          lines INTEGER NOT NULL,
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY (installation_id, repository_id, pull_number)
        );
        CREATE TABLE IF NOT EXISTS pr_scan_heads (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          head_sha TEXT NOT NULL,
          PRIMARY KEY (repository_id, pull_number)
        );
        CREATE TABLE IF NOT EXISTS pr_pushers (
          repository_id INTEGER NOT NULL,
          pull_number INTEGER NOT NULL,
          login TEXT NOT NULL,
          PRIMARY KEY (repository_id, pull_number, login)
        );
        CREATE TABLE IF NOT EXISTS purged_repositories (
          repository_id INTEGER PRIMARY KEY,
          purged_at INTEGER NOT NULL
        );
      `);
      // Work that was running when the process stopped is picked up again.
      // Columns added after a table was first created.
      const columns = this.#db.prepare('PRAGMA table_info(pr_scan_findings)').all() as {
        name: string;
      }[];
      if (!columns.some((column) => column.name === 'explanation')) {
        this.#db.exec(
          "ALTER TABLE pr_scan_findings ADD COLUMN explanation TEXT NOT NULL DEFAULT ''",
        );
      }
      const summaryColumns = this.#db.prepare('PRAGMA table_info(pr_summaries)').all() as {
        name: string;
      }[];
      if (!summaryColumns.some((column) => column.name === 'body')) {
        this.#db.exec('ALTER TABLE pr_summaries ADD COLUMN body TEXT');
      }
      // I5: the comment that speaks for a finding which has none of its own.
      const findingColumns = this.#db.prepare('PRAGMA table_info(pr_findings)').all() as {
        name: string;
      }[];
      if (!findingColumns.some((column) => column.name === 'group_comment_id')) {
        this.#db.exec('ALTER TABLE pr_findings ADD COLUMN group_comment_id INTEGER');
      }
      // FR-APP-16: why a finding was closed, so a finding now on the base branch is not counted
      // as fixed. NULL for rows closed before this column existed.
      if (!findingColumns.some((column) => column.name === 'closed_as')) {
        this.#db.exec('ALTER TABLE pr_findings ADD COLUMN closed_as TEXT');
      }
      const ignoreColumns = this.#db.prepare('PRAGMA table_info(ignores)').all() as {
        name: string;
      }[];
      if (!ignoreColumns.some((column) => column.name === 'tier')) {
        this.#db.exec('ALTER TABLE ignores ADD COLUMN tier TEXT');
      }
      const analysisColumns = this.#db.prepare('PRAGMA table_info(analyses)').all() as {
        name: string;
      }[];
      if (!analysisColumns.some((column) => column.name === 'check_run_id')) {
        this.#db.exec('ALTER TABLE analyses ADD COLUMN check_run_id INTEGER');
        this.#db.exec('ALTER TABLE analyses ADD COLUMN completed_at INTEGER');
      }
      // `error`: the public reason of the last failed try, shown when Kawal gives up on the scan.
      if (!analysisColumns.some((column) => column.name === 'error')) {
        this.#db.exec('ALTER TABLE analyses ADD COLUMN error TEXT');
      }
      // `not_before`: a failed delivery waits this long (milliseconds since the epoch) before its retry.
      const deliveryColumns = this.#db.prepare('PRAGMA table_info(deliveries)').all() as {
        name: string;
      }[];
      if (!deliveryColumns.some((column) => column.name === 'not_before')) {
        this.#db.exec('ALTER TABLE deliveries ADD COLUMN not_before INTEGER NOT NULL DEFAULT 0');
      }
      // H4: the repository a delivery is about (null when its payload names none), and whether a
      // purge marked it to be dropped. Old rows have neither and age out through the prune.
      if (!deliveryColumns.some((column) => column.name === 'repository_id')) {
        this.#db.exec('ALTER TABLE deliveries ADD COLUMN repository_id INTEGER');
        this.#db.exec('ALTER TABLE deliveries ADD COLUMN dropped INTEGER NOT NULL DEFAULT 0');
      }
      this.#db.exec(`UPDATE deliveries SET state = 'pending' WHERE state = 'working'`);
    } catch (error) {
      throw new KawalError('STATE_UNAVAILABLE', `Cannot open the state database ${file}.`, {
        cause: error,
      });
    }
  }

  /**
   * Stores a delivery for the worker. Returns false, storing nothing, when this delivery ID was
   * seen before (GitHub redeliveries and replays).
   */
  accept(id: string, event: string, payload: string): boolean {
    let repositoryId: number | null = null;
    try {
      const found = (JSON.parse(payload) as { repository?: { id?: unknown } } | null)?.repository
        ?.id;
      repositoryId = typeof found === 'number' ? found : null;
    } catch {
      // not JSON: stored as it came, with no repository
    }
    const result = this.#db
      .prepare(
        'INSERT OR IGNORE INTO deliveries (id, event, payload, received_at, repository_id) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, event, payload, this.#now(), repositoryId);
    return Number(result.changes) === 1;
  }

  /**
   * The oldest pending delivery that may start now, marked as being worked on; undefined when
   * there is none. With `quietMs`, a `pull_request` delivery waits until it has been pending that
   * long (ADR-013): by then a newer push has usually made it stale, and the worker skips it for
   * the price of one lookup, so a burst of pushes becomes one scan. Commands, replies, button
   * clicks, and every other event don't wait.
   */
  next(quietMs = 0): Delivery | undefined {
    const row = this.#db
      .prepare(
        `UPDATE deliveries SET state = 'working', attempts = attempts + 1
         WHERE id = (SELECT id FROM deliveries WHERE state = 'pending'
                     AND (event != 'pull_request' OR received_at <= ?)
                     AND not_before <= ?
                     ORDER BY received_at, rowid LIMIT 1)
         RETURNING id, event, payload, attempts, dropped`,
      )
      .get(this.#now() - quietMs, this.#now()) as
      { id: string; event: string; payload: string; attempts: number; dropped: number } | undefined;
    return row === undefined
      ? undefined
      : {
          id: row.id,
          event: row.event,
          payload: row.payload,
          attempts: row.attempts,
          ...(row.dropped === 1 ? { dropped: true } : {}),
        };
  }

  /** Marks a delivery done, or failed with a reason (no secrets or source in it). */
  finish(id: string, error?: string): void {
    this.#db
      .prepare(`UPDATE deliveries SET state = ?, finished_at = ?, error = ? WHERE id = ?`)
      .run(error === undefined ? 'done' : 'failed', this.#now(), error ?? null, id);
  }

  /**
   * Puts a failed delivery back as pending, to start again after `backoffMs`, keeping the reason
   * of the failure. The worker decides how often (`MAX_ATTEMPTS`) and for which events.
   */
  retry(id: string, error: string, backoffMs: number): void {
    this.#db
      .prepare(`UPDATE deliveries SET state = 'pending', not_before = ?, error = ? WHERE id = ?`)
      .run(this.#now() + backoffMs, error, id);
  }

  /**
   * Gives a delivery being worked on back to the inbox because the server is shutting down, not
   * because it failed: it is pending again at once and the attempt it used is not counted, so
   * redeploys in a row never add up to "gave up".
   */
  handBack(id: string): void {
    this.#db
      .prepare(
        `UPDATE deliveries SET state = 'pending', not_before = 0, attempts = MAX(attempts - 1, 0)
         WHERE id = ? AND state = 'working'`,
      )
      .run(id);
  }

  /** The injected clock, in milliseconds since the epoch. */
  now(): number {
    return this.#now();
  }

  /**
   * Claims an analysis by its idempotency key (repository, PR, head SHA, …). Returns false when it
   * was claimed before, so the same push is never analyzed or reported twice.
   */
  claimAnalysis(key: string, deliveryId: string): AnalysisClaim | undefined {
    const result = this.#db
      .prepare('INSERT OR IGNORE INTO analyses (key, delivery_id, started_at) VALUES (?, ?, ?)')
      .run(key, deliveryId, this.#now());
    if (Number(result.changes) === 1) {
      return {};
    }
    // The same delivery again, after the process stopped mid-way: the analysis is resumed, with the
    // check run it already created, so the check isn't left "in progress" forever.
    const row = this.#db
      .prepare('SELECT delivery_id, check_run_id, completed_at FROM analyses WHERE key = ?')
      .get(key) as
      { delivery_id: string; check_run_id: number | null; completed_at: number | null } | undefined;
    if (row?.delivery_id !== deliveryId || row.completed_at !== null) {
      return undefined;
    }
    return row.check_run_id === null ? {} : { checkRunId: row.check_run_id };
  }

  /**
   * When the latest analysis under any of `baseKeys` started (milliseconds), or undefined when
   * there is none. An analysis belongs to a base key when its key is that key, or that key, a
   * colon and the ID of the delivery that claimed it (a rescan). Compared as exact strings, so
   * `…:12` never matches `…:123` and no pattern characters matter. An analysis with a recorded
   * error (`setAnalysisError`) is left out: it failed, or needed another try.
   */
  latestAnalysisStart(baseKeys: readonly string[]): number | undefined {
    const statement = this.#db.prepare(
      `SELECT MAX(started_at) AS latest FROM analyses
       WHERE (key = ?1 OR key = ?1 || ':' || delivery_id) AND error IS NULL`,
    );
    let latest: number | undefined;
    for (const key of baseKeys) {
      const row = statement.get(key) as { latest: number | null };
      if (row.latest !== null && (latest === undefined || row.latest > latest)) {
        latest = row.latest;
      }
    }
    return latest;
  }

  /** When a delivery was accepted (milliseconds, this service's clock), or undefined when unknown. */
  deliveryReceivedAt(id: string): number | undefined {
    const row = this.#db.prepare('SELECT received_at FROM deliveries WHERE id = ?').get(id) as
      { received_at: number } | undefined;
    return row?.received_at;
  }

  /** Whether an analysis was ever claimed (finished or not): the reconciler leaves those alone. */
  analysisExists(key: string): boolean {
    return this.#db.prepare('SELECT 1 FROM analyses WHERE key = ?').get(key) !== undefined;
  }

  /**
   * When a claim is stuck without a check: claimed more than `staleMs` ago, never given a check run,
   * not completed, and no delivery is pending or working on it any more. Returns when it was
   * claimed, or undefined for any other claim. The reconciler releases such a claim and queues the
   * head again (it can be left by a crash between the claim and the check run).
   */
  staleClaim(key: string, staleMs: number): number | undefined {
    const row = this.#db
      .prepare(
        `SELECT started_at FROM analyses a
         WHERE key = ? AND check_run_id IS NULL AND completed_at IS NULL AND started_at <= ?
           AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.id = a.delivery_id
                           AND d.state IN ('pending', 'working'))`,
      )
      .get(key, this.#now() - staleMs) as { started_at: number } | undefined;
    return row?.started_at;
  }

  /**
   * The unfinished check runs of a repository's analyses that nothing is working on: claimed more
   * than `staleMs` ago, with a check run, not completed, and no delivery pending or working on
   * them. Kawal completes these itself, so no check stays "in progress". Sorted by key.
   */
  staleUnfinishedChecks(
    repositoryId: number,
    staleMs: number,
  ): { key: string; checkRunId: number }[] {
    const rows = this.#db
      .prepare(
        `SELECT key, check_run_id FROM analyses a
         WHERE key LIKE ? AND check_run_id IS NOT NULL AND completed_at IS NULL AND started_at <= ?
           AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.id = a.delivery_id
                           AND d.state IN ('pending', 'working'))
         ORDER BY key`,
      )
      .all(`${String(repositoryId)}:%`, this.#now() - staleMs) as {
      key: string;
      check_run_id: number;
    }[];
    return rows.map((row) => ({ key: row.key, checkRunId: row.check_run_id }));
  }

  /**
   * Whether a rescan (a command, a button, a UI action: its key ends with its delivery ID) of
   * this pull request's head already completed. The held `pull_request` delivery of a push then
   * has nothing left to scan. The base commit isn't part of a rescan's key.
   */
  completedRescanExists(repositoryId: number, pullNumber: number, headSha: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM analyses WHERE completed_at IS NOT NULL
           AND key = ? || ':' || delivery_id`,
        )
        .get(`${String(repositoryId)}:${String(pullNumber)}:${headSha}`) !== undefined
    );
  }

  /** Records the check run an analysis created. */
  setAnalysisCheckRun(key: string, checkRunId: number): void {
    this.#db.prepare('UPDATE analyses SET check_run_id = ? WHERE key = ?').run(checkRunId, key);
  }

  /** Records why the last try of an analysis failed (public text, for the give-up message). */
  setAnalysisError(key: string, reason: string): void {
    this.#db.prepare('UPDATE analyses SET error = ? WHERE key = ?').run(reason, key);
  }

  /** The reason recorded by `setAnalysisError`, if any. */
  analysisError(key: string): string | undefined {
    const row = this.#db.prepare('SELECT error FROM analyses WHERE key = ?').get(key) as
      { error: string | null } | undefined;
    return row?.error ?? undefined;
  }

  /** Marks an analysis finished (reported, skipped, or completed with an error). */
  completeAnalysis(key: string): void {
    this.#db
      .prepare('UPDATE analyses SET completed_at = ? WHERE key = ? AND completed_at IS NULL')
      .run(this.#now(), key);
  }

  /**
   * Releases an analysis that was skipped (the pull request moved on or was closed), so a later
   * event for the same commits, such as reopening the pull request, can run it.
   */
  releaseAnalysis(key: string): void {
    this.#db.prepare('DELETE FROM analyses WHERE key = ?').run(key);
  }

  /**
   * The analyses a delivery claimed that never finished, with their check runs (when created),
   * sorted by key. A delivery resumed after the process stopped uses this to finish or close them.
   */
  unfinishedAnalysesOf(deliveryId: string): { key: string; checkRunId?: number }[] {
    const rows = this.#db
      .prepare(
        'SELECT key, check_run_id FROM analyses WHERE delivery_id = ? AND completed_at IS NULL ORDER BY key',
      )
      .all(deliveryId) as { key: string; check_run_id: number | null }[];
    return rows.map((row) =>
      row.check_run_id === null ? { key: row.key } : { key: row.key, checkRunId: row.check_run_id },
    );
  }

  /** The check run of an analysis that never finished, so it can be closed when Kawal gives up. */
  unfinishedCheckRun(key: string): number | undefined {
    const row = this.#db
      .prepare('SELECT check_run_id FROM analyses WHERE key = ? AND completed_at IS NULL')
      .get(key) as { check_run_id: number | null } | undefined;
    return row?.check_run_id ?? undefined;
  }

  /**
   * The findings Kawal reported as open on a pull request (FR-PR-06), by fingerprint: the inline
   * comment that reported each (undefined when it was listed in the summary only) and its text.
   */
  openFindings(pr: PullRef): Map<string, ReportedFinding> {
    const rows = this.#db
      .prepare(
        `SELECT fingerprint, comment_id, group_comment_id, body FROM pr_findings
         WHERE repository_id = ? AND pull_number = ? AND state = 'open'`,
      )
      .all(pr.repositoryId, pr.pullNumber) as {
      fingerprint: string;
      comment_id: number | null;
      group_comment_id: number | null;
      body: string;
    }[];
    return new Map(
      rows.map((row) => [
        row.fingerprint,
        {
          ...(row.comment_id === null ? {} : { commentId: row.comment_id }),
          ...(row.group_comment_id === null ? {} : { groupCommentId: row.group_comment_id }),
          body: row.body,
        },
      ]),
    );
  }

  /**
   * I4: a finding that was closed (fixed, ignored, or no longer the pull request's) and still has
   * its comment, so a comeback can reuse it. Undefined when it was never reported with a comment,
   * or is open.
   */
  closedFinding(pr: PullRef, fingerprint: string): ReportedFinding | undefined {
    const row = this.#db
      .prepare(
        `SELECT comment_id, body FROM pr_findings
         WHERE repository_id = ? AND pull_number = ? AND fingerprint = ? AND state = 'closed'
           AND comment_id IS NOT NULL`,
      )
      .get(pr.repositoryId, pr.pullNumber, fingerprint) as
      { comment_id: number; body: string } | undefined;
    return row === undefined ? undefined : { commentId: row.comment_id, body: row.body };
  }

  /**
   * I5: the findings one comment speaks for, open or closed: the finding that owns the comment and
   * those grouped under it, the owner first.
   */
  commentGroup(
    pr: PullRef,
    commentId: number,
  ): { fingerprint: string; open: boolean; owner: boolean; body: string }[] {
    const rows = this.#db
      .prepare(
        `SELECT fingerprint, state, body, comment_id FROM pr_findings
         WHERE repository_id = ? AND pull_number = ? AND (comment_id = ? OR group_comment_id = ?)
         ORDER BY comment_id IS NULL, fingerprint`,
      )
      .all(pr.repositoryId, pr.pullNumber, commentId, commentId) as {
      fingerprint: string;
      state: string;
      body: string;
      comment_id: number | null;
    }[];
    return rows.map((row) => ({
      fingerprint: row.fingerprint,
      open: row.state === 'open',
      owner: row.comment_id !== null,
      body: row.body,
    }));
  }

  /** Replaces the stored text of a reported finding (its comment was edited). */
  setFindingBody(pr: PullRef, fingerprint: string, body: string): void {
    this.#db
      .prepare(
        'UPDATE pr_findings SET body = ?, updated_at = ? WHERE repository_id = ? AND pull_number = ? AND fingerprint = ?',
      )
      .run(body, this.#now(), pr.repositoryId, pr.pullNumber, fingerprint);
  }

  /**
   * I2, I3: carries what is recorded under older fingerprints of a finding over to its new ones,
   * in one transaction. `from` is a version-1 fingerprint, or the fingerprint before a rename; `to`
   * are the fingerprints now reported for it, in the order that decides who gets the comment.
   *
   * Only a fingerprint Kawal has not seen is touched, so an ignore that was undone, or a comment
   * already reported, is never overwritten:
   *  - the repository's ignore is copied to each new fingerprint, with its author, reason and tier
   *    (the old row stays, so a manifest first seen later inherits it too);
   *  - the pull request's comment moves to the first new fingerprint, and its scan finding with it.
   */
  carryOver(
    pr: PullRef,
    moves: readonly { readonly from: string; readonly to: readonly string[] }[],
  ): void {
    if (moves.length === 0) {
      return;
    }
    this.#db.exec('BEGIN');
    try {
      const knownIgnore = this.#db.prepare(
        'SELECT 1 FROM ignores WHERE repository_id = ? AND fingerprint = ? LIMIT 1',
      );
      const copyIgnore = this.#db.prepare(
        `INSERT INTO ignores (repository_id, fingerprint, author, reason, pull_number, created_at, tier)
         SELECT repository_id, ?, author, reason, pull_number, created_at, tier FROM ignores
         WHERE repository_id = ? AND fingerprint = ? AND revoked_at IS NULL
         ORDER BY id DESC LIMIT 1`,
      );
      const knownFinding = this.#db.prepare(
        'SELECT 1 FROM pr_findings WHERE repository_id = ? AND pull_number = ? AND fingerprint = ? LIMIT 1',
      );
      const moveFinding = this.#db.prepare(
        `UPDATE pr_findings SET fingerprint = ?, updated_at = ?
         WHERE repository_id = ? AND pull_number = ? AND fingerprint = ?`,
      );
      const moveScan = this.#db.prepare(
        `UPDATE OR IGNORE pr_scan_findings SET fingerprint = ?
         WHERE repository_id = ? AND pull_number = ? AND fingerprint = ?`,
      );
      for (const { from, to } of moves) {
        for (const fingerprint of to) {
          if (knownIgnore.get(pr.repositoryId, fingerprint) === undefined) {
            copyIgnore.run(fingerprint, pr.repositoryId, from);
          }
        }
        const unseen = to.filter(
          (fingerprint) =>
            knownFinding.get(pr.repositoryId, pr.pullNumber, fingerprint) === undefined,
        );
        // Only when none of the new fingerprints has a row yet: after that, the scan owns them.
        const [target] = unseen;
        if (target !== undefined && unseen.length === to.length) {
          moveFinding.run(target, this.#now(), pr.repositoryId, pr.pullNumber, from);
          moveScan.run(target, pr.repositoryId, pr.pullNumber, from);
        }
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Records a finding as open on the pull request, reported by `commentId` if it got one. */
  openFinding(pr: PullRef, fingerprint: string, finding: ReportedFinding): void {
    this.#db
      .prepare(
        `INSERT INTO pr_findings (repository_id, pull_number, fingerprint, comment_id, group_comment_id, body, state, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?)
         ON CONFLICT (repository_id, pull_number, fingerprint)
         DO UPDATE SET comment_id = excluded.comment_id, group_comment_id = excluded.group_comment_id, body = excluded.body, state = 'open', updated_at = excluded.updated_at`,
      )
      .run(
        pr.repositoryId,
        pr.pullNumber,
        fingerprint,
        finding.commentId ?? null,
        finding.groupCommentId ?? null,
        finding.body,
        this.#now(),
      );
  }

  /**
   * Opens a finding again on the pull request, keeping its comment (an ignore was undone), so the
   * next push reuses that comment instead of posting a new one. Returns its comment and text.
   */
  reopenFinding(pr: PullRef, fingerprint: string): ReportedFinding | undefined {
    const row = this.#db
      .prepare(
        `UPDATE pr_findings SET state = 'open', updated_at = ?
         WHERE repository_id = ? AND pull_number = ? AND fingerprint = ?
         RETURNING comment_id, body`,
      )
      .get(this.#now(), pr.repositoryId, pr.pullNumber, fingerprint) as
      { comment_id: number | null; body: string } | undefined;
    return row === undefined
      ? undefined
      : { ...(row.comment_id === null ? {} : { commentId: row.comment_id }), body: row.body };
  }

  /**
   * Records that a finding is no longer open on the pull request, and why (FR-APP-16): `fixed` (a
   * later push no longer has it), `ignored` (marked not a real problem), or `baseline` (it turned
   * out to be on the base branch, so it is no longer the pull request's and was not fixed).
   */
  closeFinding(
    pr: PullRef,
    fingerprint: string,
    how: 'fixed' | 'ignored' | 'baseline' = 'fixed',
  ): void {
    this.#db
      .prepare(
        `UPDATE pr_findings SET state = 'closed', closed_as = ?, updated_at = ?
         WHERE repository_id = ? AND pull_number = ? AND fingerprint = ?`,
      )
      .run(how, this.#now(), pr.repositoryId, pr.pullNumber, fingerprint);
  }

  /** The pull request's summary comment (FR-PR-07), if Kawal posted one. */
  /**
   * What the AI review has cost so far (FR-AI-06): on this pull request across all its pushes, and
   * across the installation in `month` (`YYYY-MM`). In USD, as the provider reported it.
   */
  aiSpent(
    installationId: number,
    pr: PullRef,
    month: string,
  ): { pullRequestUsd: number; monthUsd: number } {
    const pull = this.#db
      .prepare(
        'SELECT COALESCE(SUM(usd), 0) AS usd FROM ai_spend WHERE installation_id = ? AND repository_id = ? AND pull_number = ?',
      )
      .get(installationId, pr.repositoryId, pr.pullNumber) as { usd: number };
    const total = this.#db
      .prepare(
        'SELECT COALESCE(SUM(usd), 0) AS usd FROM ai_spend WHERE installation_id = ? AND month = ?',
      )
      .get(installationId, month) as { usd: number };
    return { pullRequestUsd: pull.usd, monthUsd: total.usd };
  }

  addAiSpend(installationId: number, pr: PullRef, month: string, usd: number): void {
    if (!(usd > 0)) {
      return;
    }
    this.#db
      .prepare(
        `INSERT INTO ai_spend (installation_id, repository_id, pull_number, month, usd)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (installation_id, repository_id, pull_number, month)
         DO UPDATE SET usd = usd + excluded.usd`,
      )
      .run(installationId, pr.repositoryId, pr.pullNumber, month, usd);
  }

  /**
   * FR-DEC-13: records the size of a pull request's latest push (added plus removed lines in code
   * files), one row per pull request, so a repository's p75 survives restarts. A size of 0 (a
   * docs- or tests-only change) is not recorded: it would pull the p75 down.
   */
  recordPrSize(installationId: number, pr: PullRef, lines: number): void {
    if (!(lines > 0) || !Number.isInteger(lines)) {
      return;
    }
    this.#db
      .prepare(
        `INSERT INTO pr_sizes (installation_id, repository_id, pull_number, lines, recorded_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (installation_id, repository_id, pull_number)
         DO UPDATE SET lines = excluded.lines, recorded_at = excluded.recorded_at`,
      )
      .run(installationId, pr.repositoryId, pr.pullNumber, lines, this.#now());
  }

  /**
   * The recorded sizes of a repository's pull requests other than `pr`, newest first, at most
   * `limit` (FR-DEC-13). Scoped to the installation: another tenant's rows are never read.
   */
  prSizes(installationId: number, pr: PullRef, limit = 500): number[] {
    const rows = this.#db
      .prepare(
        `SELECT lines FROM pr_sizes WHERE installation_id = ? AND repository_id = ? AND pull_number <> ?
         ORDER BY recorded_at DESC, pull_number DESC LIMIT ?`,
      )
      .all(installationId, pr.repositoryId, pr.pullNumber, limit) as { lines: number }[];
    return rows.map((r) => r.lines);
  }

  /** The keys of the AI items the latest review of a pull request reported, dismissed ones included (FR-AI-13). */
  setAiItemKeys(pr: PullRef, keys: readonly string[]): void {
    this.#db.exec('BEGIN');
    try {
      this.#db
        .prepare('DELETE FROM ai_items WHERE repository_id = ? AND pull_number = ?')
        .run(pr.repositoryId, pr.pullNumber);
      for (const key of keys) {
        this.#db
          .prepare(
            'INSERT OR IGNORE INTO ai_items (repository_id, pull_number, item_key) VALUES (?, ?, ?)',
          )
          .run(pr.repositoryId, pr.pullNumber, key);
        // FR-APP-16: every key ever shown on the pull request, so an item a later review drops is
        // still counted (as gone).
        this.#db
          .prepare(
            'INSERT OR IGNORE INTO ai_items_seen (repository_id, pull_number, item_key) VALUES (?, ?, ?)',
          )
          .run(pr.repositoryId, pr.pullNumber, key);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Whether the latest AI review of the pull request reported an item with this key. */
  hasAiItemKey(pr: PullRef, key: string): boolean {
    return (
      this.#db
        .prepare(
          'SELECT 1 FROM ai_items WHERE repository_id = ? AND pull_number = ? AND item_key = ?',
        )
        .get(pr.repositoryId, pr.pullNumber, key) !== undefined
    );
  }

  /**
   * FR-AI-18: what the latest AI review of a pull request showed, for the next review's memory. Rows
   * of items not shown now are removed, except those still dismissed in the repository, which stay
   * so the next review can be told about them.
   */
  setAiItemMemory(pr: PullRef, items: readonly AiRememberedItem[]): void {
    const dismissed = this.aiDismissedKeys(pr.repositoryId);
    const shown = new Set(items.map((i) => i.key));
    this.#db.exec('BEGIN');
    try {
      const rows = this.#db
        .prepare('SELECT item_key FROM ai_item_memory WHERE repository_id = ? AND pull_number = ?')
        .all(pr.repositoryId, pr.pullNumber) as { item_key: string }[];
      for (const row of rows) {
        if (!shown.has(row.item_key) && !dismissed.has(row.item_key)) {
          this.#db
            .prepare(
              'DELETE FROM ai_item_memory WHERE repository_id = ? AND pull_number = ? AND item_key = ?',
            )
            .run(pr.repositoryId, pr.pullNumber, row.item_key);
        }
      }
      for (const item of items) {
        this.#db
          .prepare(
            'INSERT OR REPLACE INTO ai_item_memory (repository_id, pull_number, item_key, file, line, quote, problem) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            pr.repositoryId,
            pr.pullNumber,
            item.key,
            item.file,
            item.line,
            item.quote.slice(0, 2000),
            item.problem.slice(0, 2000),
          );
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** FR-AI-18: the items earlier AI reviews of this pull request showed, by key order. */
  aiItemMemory(pr: PullRef): AiRememberedItem[] {
    const rows = this.#db
      .prepare(
        'SELECT item_key, file, line, quote, problem FROM ai_item_memory WHERE repository_id = ? AND pull_number = ? ORDER BY item_key',
      )
      .all(pr.repositoryId, pr.pullNumber) as {
      item_key: string;
      file: string;
      line: number;
      quote: string;
      problem: string;
    }[];
    return rows.map((r) => ({
      key: r.item_key,
      file: r.file,
      line: r.line,
      quote: r.quote,
      problem: r.problem,
    }));
  }

  /** The reason of each active dismissal in a repository, by item key (the latest one when there are several). */
  aiDismissalReasons(repositoryId: number): Map<string, string> {
    const rows = this.#db
      .prepare(
        'SELECT item_key, reason FROM ai_dismissals WHERE repository_id = ? AND revoked_at IS NULL ORDER BY id',
      )
      .all(repositoryId) as { item_key: string; reason: string }[];
    return new Map(rows.map((r) => [r.item_key, r.reason]));
  }

  /** Dismisses an AI item in a repository (FR-AI-13). False when it is already dismissed. */
  dismissAiItem(
    repositoryId: number,
    key: string,
    by: { author: string; reason: string; pullNumber: number },
  ): boolean {
    if (this.aiDismissedKeys(repositoryId).has(key)) {
      return false;
    }
    this.#db
      .prepare(
        'INSERT INTO ai_dismissals (repository_id, item_key, author, reason, pull_number, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(repositoryId, key, by.author, by.reason, by.pullNumber, this.#now());
    return true;
  }

  /** Brings a dismissed AI item back, recording who did it. False when it was not dismissed. */
  undismissAiItem(repositoryId: number, key: string, by: string): boolean {
    const result = this.#db
      .prepare(
        'UPDATE ai_dismissals SET revoked_by = ?, revoked_at = ? WHERE repository_id = ? AND item_key = ? AND revoked_at IS NULL',
      )
      .run(by, this.#now(), repositoryId, key);
    return Number(result.changes) > 0;
  }

  /** The keys of the AI items currently dismissed in a repository. */
  aiDismissedKeys(repositoryId: number): Set<string> {
    const rows = this.#db
      .prepare(
        'SELECT DISTINCT item_key FROM ai_dismissals WHERE repository_id = ? AND revoked_at IS NULL',
      )
      .all(repositoryId) as { item_key: string }[];
    return new Set(rows.map((row) => row.item_key));
  }

  /** A stored model answer, by the key of its prompt, pinned model and template set. */
  aiCacheGet(repositoryId: number, key: string): string | undefined {
    const row = this.#db
      .prepare('SELECT text FROM ai_cache WHERE repository_id = ? AND key = ?')
      .get(repositoryId, key) as { text: string } | undefined;
    return row?.text;
  }

  aiCacheSet(repositoryId: number, key: string, text: string): void {
    this.#db
      .prepare(
        `INSERT INTO ai_cache (repository_id, key, text, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (repository_id, key) DO UPDATE SET text = excluded.text, created_at = excluded.created_at`,
      )
      .run(repositoryId, key, text, this.#now());
  }

  /** Forgets cached answers older than `maxAgeMs`; returns how many. */
  pruneAiCache(maxAgeMs: number): number {
    return Number(
      this.#db.prepare('DELETE FROM ai_cache WHERE created_at < ?').run(this.#now() - maxAgeMs)
        .changes,
    );
  }

  /** The decision log of a model call (FR-AI-08): the record as JSON, never the prompt. */
  recordAiCall(installationId: number, pr: PullRef, headSha: string, record: string): void {
    this.#db
      .prepare(
        `INSERT INTO ai_calls (installation_id, repository_id, pull_number, head_sha, record, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(installationId, pr.repositoryId, pr.pullNumber, headSha, record, this.#now());
  }

  aiCalls(pr: PullRef): { headSha: string; record: string }[] {
    return (
      this.#db
        .prepare(
          'SELECT head_sha, record FROM ai_calls WHERE repository_id = ? AND pull_number = ? ORDER BY id',
        )
        .all(pr.repositoryId, pr.pullNumber) as { head_sha: string; record: string }[]
    ).map((row) => ({ headSha: row.head_sha, record: row.record }));
  }

  summaryComment(pr: PullRef): number | undefined {
    const row = this.#db
      .prepare('SELECT comment_id FROM pr_summaries WHERE repository_id = ? AND pull_number = ?')
      .get(pr.repositoryId, pr.pullNumber) as { comment_id: number } | undefined;
    return row?.comment_id;
  }

  /** The text Kawal last wrote to the summary comment, to put it back as it was (V6). */
  summaryText(pr: PullRef): string | undefined {
    const row = this.#db
      .prepare('SELECT body FROM pr_summaries WHERE repository_id = ? AND pull_number = ?')
      .get(pr.repositoryId, pr.pullNumber) as { body: string | null } | undefined;
    return row?.body ?? undefined;
  }

  setSummaryText(pr: PullRef, body: string): void {
    this.#db
      .prepare('UPDATE pr_summaries SET body = ? WHERE repository_id = ? AND pull_number = ?')
      .run(body, pr.repositoryId, pr.pullNumber);
  }

  setSummaryComment(pr: PullRef, commentId: number): void {
    this.#db
      .prepare(
        `INSERT INTO pr_summaries (repository_id, pull_number, comment_id) VALUES (?, ?, ?)
         ON CONFLICT (repository_id, pull_number) DO UPDATE SET comment_id = excluded.comment_id`,
      )
      .run(pr.repositoryId, pr.pullNumber, commentId);
  }

  /**
   * Starts a new full report of the pull request's summary and returns its version (V4): a counter
   * that goes up each time. A refresh that captured an older version no longer writes.
   */
  nextSummaryVersion(pr: PullRef): number {
    const row = this.#db
      .prepare(
        `INSERT INTO pr_summary_versions (repository_id, pull_number, version) VALUES (?, ?, 1)
         ON CONFLICT (repository_id, pull_number) DO UPDATE SET version = version + 1
         RETURNING version`,
      )
      .get(pr.repositoryId, pr.pullNumber) as { version: number };
    return row.version;
  }

  /** Whether `version` is still the latest full report of the pull request's summary (V4). */
  isLatestSummary(pr: PullRef, version: number): boolean {
    const row = this.#db
      .prepare(
        'SELECT version FROM pr_summary_versions WHERE repository_id = ? AND pull_number = ?',
      )
      .get(pr.repositoryId, pr.pullNumber) as { version: number } | undefined;
    return row === undefined || row.version === version;
  }

  /** Records whether a pull request's scan of a head commit blocked (V5). */
  recordVerdict(repositoryId: number, headSha: string, pullNumber: number, blocked: boolean): void {
    this.#db
      .prepare(
        'INSERT OR REPLACE INTO pr_head_verdicts (repository_id, head_sha, pull_number, blocked) VALUES (?, ?, ?, ?)',
      )
      .run(repositoryId, headSha, pullNumber, blocked ? 1 : 0);
  }

  /** The verdicts recorded for a head commit, per pull request, by pull request number (V5). */
  verdictsForHead(
    repositoryId: number,
    headSha: string,
  ): { pullNumber: number; blocked: boolean }[] {
    return (
      this.#db
        .prepare(
          'SELECT pull_number, blocked FROM pr_head_verdicts WHERE repository_id = ? AND head_sha = ? ORDER BY pull_number',
        )
        .all(repositoryId, headSha) as { pull_number: number; blocked: number }[]
    ).map((row) => ({ pullNumber: row.pull_number, blocked: row.blocked === 1 }));
  }

  /**
   * Replaces the findings of a pull request's latest scan, so commands can name them by ID.
   * `headSha` is the commit that scan was made of; without it the findings belong to no known
   * head, and `pullsHoldingFinding` never offers the pull request for a re-check.
   */
  setScanFindings(
    pr: PullRef,
    findings: readonly { id: string; fingerprint: string; tier: string; explanation?: string }[],
    headSha?: string,
  ): void {
    this.#db.exec('BEGIN');
    try {
      this.#db
        .prepare('DELETE FROM pr_scan_findings WHERE repository_id = ? AND pull_number = ?')
        .run(pr.repositoryId, pr.pullNumber);
      this.#db
        .prepare('DELETE FROM pr_scan_heads WHERE repository_id = ? AND pull_number = ?')
        .run(pr.repositoryId, pr.pullNumber);
      if (headSha !== undefined) {
        this.#db
          .prepare(
            'INSERT INTO pr_scan_heads (repository_id, pull_number, head_sha) VALUES (?, ?, ?)',
          )
          .run(pr.repositoryId, pr.pullNumber, headSha);
      }
      const insert = this.#db.prepare(
        'INSERT OR REPLACE INTO pr_scan_findings (repository_id, pull_number, finding_id, fingerprint, tier, explanation) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const finding of findings) {
        insert.run(
          pr.repositoryId,
          pr.pullNumber,
          finding.id,
          finding.fingerprint,
          finding.tier,
          finding.explanation ?? '',
        );
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** A finding of the pull request's latest scan, by its ID (e.g. `dep-3f9a0c1d2e4b5a6f`). */
  scanFinding(pr: PullRef, id: string): { fingerprint: string; tier: string } | undefined {
    return this.#db
      .prepare(
        'SELECT fingerprint, tier FROM pr_scan_findings WHERE repository_id = ? AND pull_number = ? AND finding_id = ?',
      )
      .get(pr.repositoryId, pr.pullNumber, id) as { fingerprint: string; tier: string } | undefined;
  }

  /**
   * The other pull requests of a repository whose latest stored scan holds one of `fingerprints`
   * (ignored or not: an ignored finding is stored too), each with the head commit that scan was
   * made of, by pull request number. A pull request whose scan has no recorded head is left out.
   */
  pullsHoldingFinding(
    repositoryId: number,
    fingerprints: readonly string[],
    exceptPull: number,
  ): { pullNumber: number; headSha: string }[] {
    const found = new Map<number, string>();
    const query = this.#db.prepare(
      `SELECT DISTINCT f.pull_number AS pull_number, h.head_sha AS head_sha
       FROM pr_scan_findings f JOIN pr_scan_heads h
         ON h.repository_id = f.repository_id AND h.pull_number = f.pull_number
       WHERE f.repository_id = ? AND f.fingerprint = ? AND f.pull_number <> ?`,
    );
    for (const fingerprint of fingerprints) {
      for (const row of query.all(repositoryId, fingerprint, exceptPull) as {
        pull_number: number;
        head_sha: string;
      }[]) {
        found.set(row.pull_number, row.head_sha);
      }
    }
    return [...found]
      .map(([pullNumber, headSha]) => ({ pullNumber, headSha }))
      .toSorted((a, b) => a.pullNumber - b.pullNumber);
  }

  /** The head commit a pull request's latest stored scan was made of, if recorded. */
  scannedHead(pr: PullRef): string | undefined {
    const row = this.#db
      .prepare('SELECT head_sha FROM pr_scan_heads WHERE repository_id = ? AND pull_number = ?')
      .get(pr.repositoryId, pr.pullNumber) as { head_sha: string } | undefined;
    return row?.head_sha;
  }

  /** A finding of the pull request's latest scan, by fingerprint. */
  scanFindingByFingerprint(
    pr: PullRef,
    fingerprint: string,
  ): { id: string; tier: string; explanation: string } | undefined {
    const row = this.#db
      .prepare(
        'SELECT finding_id, tier, explanation FROM pr_scan_findings WHERE repository_id = ? AND pull_number = ? AND fingerprint = ?',
      )
      .get(pr.repositoryId, pr.pullNumber, fingerprint) as
      { finding_id: string; tier: string; explanation: string } | undefined;
    return row === undefined
      ? undefined
      : { id: row.finding_id, tier: row.tier, explanation: row.explanation };
  }

  /**
   * The finding a Kawal inline comment reported on a pull request, open or not, by the comment's
   * ID: replies and thread events on that comment act on it.
   */
  findingByComment(
    pr: PullRef,
    commentId: number,
  ): { fingerprint: string; open: boolean; body: string } | undefined {
    const row = this.#db
      .prepare(
        'SELECT fingerprint, state, body FROM pr_findings WHERE repository_id = ? AND pull_number = ? AND comment_id = ?',
      )
      .get(pr.repositoryId, pr.pullNumber, commentId) as
      { fingerprint: string; state: string; body: string } | undefined;
    return row === undefined
      ? undefined
      : { fingerprint: row.fingerprint, open: row.state === 'open', body: row.body };
  }

  /**
   * Records an account that pushed to a pull request (the sender of its `opened`, `synchronize` or
   * `reopened` event), as Kawal saw it. Logins are kept in lower case. These accounts count as
   * contributors to the pull request (FR-PR-10).
   */
  recordPusher(pr: PullRef, login: string): void {
    this.#db
      .prepare(
        'INSERT OR IGNORE INTO pr_pushers (repository_id, pull_number, login) VALUES (?, ?, ?)',
      )
      .run(pr.repositoryId, pr.pullNumber, login.toLowerCase());
  }

  /** The accounts recorded as pushers of a pull request, in lower case, sorted. */
  pushers(pr: PullRef): string[] {
    return (
      this.#db
        .prepare(
          'SELECT login FROM pr_pushers WHERE repository_id = ? AND pull_number = ? ORDER BY login',
        )
        .all(pr.repositoryId, pr.pullNumber) as { login: string }[]
    ).map((row) => row.login);
  }

  /** Records which pull request a head commit belongs to (for "Re-run all checks" on forks). */
  recordHead(repositoryId: number, headSha: string, pullNumber: number): void {
    this.#db
      .prepare(
        'INSERT OR REPLACE INTO pr_heads (repository_id, head_sha, pull_number) VALUES (?, ?, ?)',
      )
      .run(repositoryId, headSha, pullNumber);
  }

  /** The pull request a head commit was scanned for, if Kawal saw it. */
  pullForHead(repositoryId: number, headSha: string): number | undefined {
    const row = this.#db
      .prepare('SELECT pull_number FROM pr_heads WHERE repository_id = ? AND head_sha = ?')
      .get(repositoryId, headSha) as { pull_number: number } | undefined;
    return row?.pull_number;
  }

  /**
   * Marks a finding as a false positive in a repository (FR-PR-10), with who, why, and where. The
   * record is kept for audit, also after it is revoked. Returns false when it is already ignored.
   */
  ignore(
    repositoryId: number,
    fingerprint: string,
    by: { author: string; reason: string; pullNumber: number; tier?: string },
  ): boolean {
    if (this.ignoreOf(repositoryId, fingerprint) !== undefined) {
      return false;
    }
    this.#db
      .prepare(
        'INSERT INTO ignores (repository_id, fingerprint, author, reason, pull_number, created_at, tier) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        repositoryId,
        fingerprint,
        by.author,
        by.reason,
        by.pullNumber,
        this.#now(),
        by.tier ?? null,
      );
    return true;
  }

  /** Revokes an ignore, recording who did it. Returns false when the finding wasn't ignored. */
  unignore(repositoryId: number, fingerprint: string, by: string): boolean {
    const result = this.#db
      .prepare(
        'UPDATE ignores SET revoked_by = ?, revoked_at = ? WHERE repository_id = ? AND fingerprint = ? AND revoked_at IS NULL',
      )
      .run(by, this.#now(), repositoryId, fingerprint);
    return Number(result.changes) > 0;
  }

  /** Who ignored a finding and why, when it is ignored. */
  ignoreOf(
    repositoryId: number,
    fingerprint: string,
  ): { author: string; reason: string; pullNumber: number; tier?: string } | undefined {
    const row = this.#db
      .prepare(
        'SELECT author, reason, pull_number, tier FROM ignores WHERE repository_id = ? AND fingerprint = ? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1',
      )
      .get(repositoryId, fingerprint) as
      { author: string; reason: string; pull_number: number; tier: string | null } | undefined;
    return row === undefined
      ? undefined
      : {
          author: row.author,
          reason: row.reason,
          pullNumber: row.pull_number,
          ...(row.tier === null ? {} : { tier: row.tier }),
        };
  }

  /**
   * The fingerprints currently ignored in a repository by any of `authors` (case-insensitive),
   * sorted: for the rule that someone who contributed to a pull request can't clear a blocker of
   * that pull request (B7, FR-PR-10).
   */
  ignoredFingerprintsBy(repositoryId: number, authors: readonly string[]): string[] {
    const wanted = new Set(authors.map((author) => author.toLowerCase()));
    if (wanted.size === 0) {
      return [];
    }
    const rows = this.#db
      .prepare(
        'SELECT DISTINCT fingerprint, author FROM ignores WHERE repository_id = ? AND revoked_at IS NULL ORDER BY fingerprint',
      )
      .all(repositoryId) as { fingerprint: string; author: string }[];
    return [
      ...new Set(
        rows.filter((row) => wanted.has(row.author.toLowerCase())).map((row) => row.fingerprint),
      ),
    ];
  }

  /** The fingerprints currently ignored in a repository, sorted. */
  ignoredFingerprints(repositoryId: number): string[] {
    const rows = this.#db
      .prepare(
        'SELECT DISTINCT fingerprint FROM ignores WHERE repository_id = ? AND revoked_at IS NULL ORDER BY fingerprint',
      )
      .all(repositoryId) as { fingerprint: string }[];
    return rows.map((row) => row.fingerprint);
  }

  /**
   * Fingerprints someone explicitly un-ignored: a revoked ignore and no active one. The scan is told
   * (`!<fingerprint>` in the ignore list), so an older ignore that still matches the finding through
   * an alias (a version-1 dependency fingerprint, or the fingerprint before a rename) doesn't
   * silently ignore it again.
   */
  explicitlyUnignored(repositoryId: number): string[] {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT fingerprint FROM ignores i WHERE repository_id = ? AND revoked_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM ignores a WHERE a.repository_id = i.repository_id
                         AND a.fingerprint = i.fingerprint AND a.revoked_at IS NULL)
         ORDER BY fingerprint`,
      )
      .all(repositoryId) as { fingerprint: string }[];
    return rows.map((row) => row.fingerprint);
  }

  /** Every ignore of a repository, revoked ones included, oldest first: the audit trail. */
  ignoreHistory(repositoryId: number): IgnoreRecord[] {
    const rows = this.#db
      .prepare(
        'SELECT fingerprint, author, reason, pull_number, tier, created_at, revoked_by, revoked_at FROM ignores WHERE repository_id = ? ORDER BY id',
      )
      .all(repositoryId) as {
      fingerprint: string;
      author: string;
      reason: string;
      pull_number: number;
      tier: string | null;
      created_at: number;
      revoked_by: string | null;
      revoked_at: number | null;
    }[];
    return rows.map((row) => ({
      fingerprint: row.fingerprint,
      author: row.author,
      reason: row.reason,
      pullNumber: row.pull_number,
      ...(row.tier === null ? {} : { tier: row.tier }),
      createdAt: row.created_at,
      ...(row.revoked_by === null || row.revoked_at === null
        ? {}
        : { revokedBy: row.revoked_by, revokedAt: row.revoked_at }),
    }));
  }

  /**
   * FR-APP-16: stores how the findings shown on a pull request ended up now that it closed, and
   * returns it. Static findings come from `pr_findings` and this pull request's active ignores; AI
   * items from every key a review showed on it (`ai_items_seen`, plus the older memory and keys),
   * the latest review's keys, and this pull request's active dismissals. Closing again (a reopened
   * pull request) replaces the row.
   */
  recordOutcome(installationId: number, pr: PullRef, merged: boolean): PullOutcome {
    const findings = (
      this.#db
        .prepare(
          'SELECT fingerprint, state, closed_as FROM pr_findings WHERE repository_id = ? AND pull_number = ?',
        )
        .all(pr.repositoryId, pr.pullNumber) as {
        fingerprint: string;
        state: string;
        closed_as: string | null;
      }[]
    )
      // A finding that turned out to be on the base branch was never this pull request's.
      .filter((row) => !(row.state !== 'open' && row.closed_as === 'baseline'))
      .map((row) => ({ fingerprint: row.fingerprint, open: row.state === 'open' }));
    const ignoredHere = new Set(
      (
        this.#db
          .prepare(
            'SELECT fingerprint FROM ignores WHERE repository_id = ? AND pull_number = ? AND revoked_at IS NULL',
          )
          .all(pr.repositoryId, pr.pullNumber) as { fingerprint: string }[]
      ).map((row) => row.fingerprint),
    );
    const keysOf = (table: string): string[] =>
      (
        this.#db
          .prepare(`SELECT item_key FROM ${table} WHERE repository_id = ? AND pull_number = ?`)
          .all(pr.repositoryId, pr.pullNumber) as { item_key: string }[]
      ).map((row) => row.item_key);
    const current = new Set(keysOf('ai_items'));
    const shown = [
      ...new Set([...keysOf('ai_items_seen'), ...keysOf('ai_item_memory'), ...current]),
    ];
    const dismissedHere = new Set(
      (
        this.#db
          .prepare(
            'SELECT item_key FROM ai_dismissals WHERE repository_id = ? AND pull_number = ? AND revoked_at IS NULL',
          )
          .all(pr.repositoryId, pr.pullNumber) as { item_key: string }[]
      ).map((row) => row.item_key),
    );
    const outcome: PullOutcome = {
      merged,
      closedAt: this.#now(),
      static: classifyStaticFindings(findings, ignoredHere),
      ai: classifyAiItems(shown, current, dismissedHere),
    };
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO pr_outcomes (installation_id, repository_id, pull_number, merged, closed_at,
           static_shown, static_fixed, static_rejected, static_unresolved,
           ai_shown, ai_fixed, ai_rejected, ai_unresolved)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        installationId,
        pr.repositoryId,
        pr.pullNumber,
        merged ? 1 : 0,
        outcome.closedAt,
        outcome.static.shown,
        outcome.static.fixed,
        outcome.static.rejected,
        outcome.static.unresolved,
        outcome.ai.shown,
        outcome.ai.fixed,
        outcome.ai.rejected,
        outcome.ai.unresolved,
      );
    return outcome;
  }

  /** FR-APP-16: the stored outcomes of one repository's closed pull requests, for one installation only. */
  pullOutcomes(installationId: number, repositoryId: number): PullOutcome[] {
    const rows = this.#db
      .prepare(
        'SELECT * FROM pr_outcomes WHERE installation_id = ? AND repository_id = ? ORDER BY pull_number',
      )
      .all(installationId, repositoryId) as Record<string, number>[];
    return rows.map((r) => ({
      merged: r.merged === 1,
      closedAt: r.closed_at ?? 0,
      static: {
        shown: r.static_shown ?? 0,
        fixed: r.static_fixed ?? 0,
        rejected: r.static_rejected ?? 0,
        unresolved: r.static_unresolved ?? 0,
      },
      ai: {
        shown: r.ai_shown ?? 0,
        fixed: r.ai_fixed ?? 0,
        rejected: r.ai_rejected ?? 0,
        unresolved: r.ai_unresolved ?? 0,
      },
    }));
  }

  /** An AI check run that is open (in progress) for a pull request and head (L3). */
  openAiCheck(check: OpenAiCheck): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO ai_open_checks
           (repository_id, pull_number, head_sha, installation_id, owner, repo, check_run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        check.repositoryId,
        check.pullNumber,
        check.headSha,
        check.installationId,
        check.owner,
        check.repo,
        check.checkRunId,
        this.#now(),
      );
  }

  /** The AI check finished (or was completed elsewhere): forget it. */
  closeAiCheck(pr: PullRef, headSha: string): void {
    this.#db
      .prepare(
        'DELETE FROM ai_open_checks WHERE repository_id = ? AND pull_number = ? AND head_sha = ?',
      )
      .run(pr.repositoryId, pr.pullNumber, headSha);
  }

  /** Every AI check still open, oldest first: at startup these were interrupted by a restart. */
  openAiChecks(): OpenAiCheck[] {
    const rows = this.#db
      .prepare('SELECT * FROM ai_open_checks ORDER BY created_at, check_run_id')
      .all() as {
      repository_id: number;
      pull_number: number;
      head_sha: string;
      installation_id: number;
      owner: string;
      repo: string;
      check_run_id: number;
    }[];
    return rows.map((r) => ({
      repositoryId: r.repository_id,
      pullNumber: r.pull_number,
      headSha: r.head_sha,
      installationId: r.installation_id,
      owner: r.owner,
      repo: r.repo,
      checkRunId: r.check_run_id,
    }));
  }

  /** `/kawal review` forced the AI review for this head: later scans of it keep it on (A5). */
  setAiForced(pr: PullRef, headSha: string): void {
    this.#db
      .prepare(
        'DELETE FROM ai_forced WHERE repository_id = ? AND pull_number = ? AND head_sha <> ?',
      )
      .run(pr.repositoryId, pr.pullNumber, headSha);
    this.#db
      .prepare(
        'INSERT OR IGNORE INTO ai_forced (repository_id, pull_number, head_sha) VALUES (?, ?, ?)',
      )
      .run(pr.repositoryId, pr.pullNumber, headSha);
  }

  aiForced(pr: PullRef, headSha: string): boolean {
    return (
      this.#db
        .prepare(
          'SELECT 1 FROM ai_forced WHERE repository_id = ? AND pull_number = ? AND head_sha = ?',
        )
        .get(pr.repositoryId, pr.pullNumber, headSha) !== undefined
    );
  }

  /**
   * H1/H5: records that a repository belongs to an installation, seen now. When it was recorded
   * under a different installation (a transfer), its old data is purged first, so the new tenant
   * starts clean; the previous installation's id is returned then, otherwise undefined.
   */
  recordRepository(repository: {
    repositoryId: number;
    installationId: number;
    owner: string;
    name: string;
  }): number | undefined {
    const known = this.#db
      .prepare('SELECT installation_id FROM repositories WHERE repository_id = ?')
      .get(repository.repositoryId) as { installation_id: number } | undefined;
    const moved =
      known !== undefined && known.installation_id !== repository.installationId
        ? known.installation_id
        : undefined;
    if (moved !== undefined) {
      this.purgeRepository(repository.repositoryId);
    }
    this.#db
      .prepare(
        'INSERT OR REPLACE INTO repositories (repository_id, installation_id, owner, name, last_seen) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        repository.repositoryId,
        repository.installationId,
        repository.owner,
        repository.name,
        this.#now(),
      );
    return moved;
  }

  /** H1: the recorded repositories, optionally only those of one installation, by id. */
  recordedRepositories(
    installationId?: number,
  ): { repositoryId: number; installationId: number; owner: string; name: string }[] {
    const rows = (
      installationId === undefined
        ? this.#db.prepare('SELECT * FROM repositories ORDER BY repository_id').all()
        : this.#db
            .prepare('SELECT * FROM repositories WHERE installation_id = ? ORDER BY repository_id')
            .all(installationId)
    ) as { repository_id: number; installation_id: number; owner: string; name: string }[];
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      installationId: row.installation_id,
      owner: row.owner,
      name: row.name,
    }));
  }

  /** When the repository's data was last purged, if ever (A7: a running AI job must not write after it). */
  purgedAt(repositoryId: number): number | undefined {
    const row = this.#db
      .prepare('SELECT purged_at FROM purged_repositories WHERE repository_id = ?')
      .get(repositoryId) as { purged_at: number } | undefined;
    return row?.purged_at;
  }

  /** Pauses or resumes an installation (FR-APP-13): a suspended one's events are not handled. */
  setSuspended(installationId: number, suspended: boolean): void {
    if (suspended) {
      this.#db
        .prepare(
          'INSERT OR REPLACE INTO suspended_installations (installation_id, since) VALUES (?, ?)',
        )
        .run(installationId, this.#now());
    } else {
      this.#db
        .prepare('DELETE FROM suspended_installations WHERE installation_id = ?')
        .run(installationId);
    }
  }

  isSuspended(installationId: number): boolean {
    return (
      this.#db
        .prepare('SELECT 1 FROM suspended_installations WHERE installation_id = ?')
        .get(installationId) !== undefined
    );
  }

  /**
   * Deletes everything kept about a repository (FR-APP-13, FR-HOST-06): findings, comments' state,
   * summaries, ignores with their history, and analysis records. AI spend stays: it holds only
   * numbers and feeds the monthly fuse (FR-AI-06). For when the App is removed
   * from it or uninstalled.
   */
  purgeRepository(repositoryId: number): void {
    this.#db.exec('BEGIN');
    try {
      for (const table of [
        'pr_findings',
        'pr_scan_findings',
        'pr_summaries',
        'pr_heads',
        'pr_summary_versions',
        'pr_head_verdicts',
        'ignores',
        'ai_cache',
        'ai_calls',
        'ai_dismissals',
        'ai_items',
        'ai_item_memory',
        'ai_items_seen',
        'pr_outcomes',
        'ai_open_checks',
        'ai_forced',
        'pr_sizes',
        'pr_pushers',
        'pr_scan_heads',
      ]) {
        this.#db.prepare(`DELETE FROM ${table} WHERE repository_id = ?`).run(repositoryId);
      }
      // S-D5: the repository's AI spend still counts toward its installation's monthly fuse, so it
      // is folded into an anonymous row per installation and month (repository 0, pull request 0)
      // before its own rows go: nothing about the repository is kept, and removing and re-adding
      // a repository cannot reset the month's spend.
      this.#db
        .prepare(
          `INSERT INTO ai_spend (installation_id, repository_id, pull_number, month, usd)
           SELECT installation_id, 0, 0, month, SUM(usd) FROM ai_spend
           WHERE repository_id = ? GROUP BY installation_id, month
           ON CONFLICT (installation_id, repository_id, pull_number, month)
           DO UPDATE SET usd = usd + excluded.usd`,
        )
        .run(repositoryId);
      this.#db.prepare('DELETE FROM ai_spend WHERE repository_id = ?').run(repositoryId);
      this.#db.prepare('DELETE FROM analyses WHERE key LIKE ?').run(`${String(repositoryId)}:%`);
      this.#db
        .prepare(
          'INSERT OR REPLACE INTO purged_repositories (repository_id, purged_at) VALUES (?, ?)',
        )
        .run(repositoryId, this.#now());
      // H4: raw payloads go too. A delivery still pending or working is kept but marked, so the
      // worker drops it without acting on a repository whose data is gone.
      this.#db
        .prepare("DELETE FROM deliveries WHERE repository_id = ? AND state IN ('done', 'failed')")
        .run(repositoryId);
      this.#db
        .prepare(
          "UPDATE deliveries SET dropped = 1 WHERE repository_id = ? AND state IN ('pending', 'working')",
        )
        .run(repositoryId);
      this.#db.prepare('DELETE FROM repositories WHERE repository_id = ?').run(repositoryId);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Deletes finished deliveries older than `maxAgeMs` (their payloads are no longer needed), so
   * the database doesn't grow without end. Returns how many were deleted.
   */
  pruneDeliveries(maxAgeMs: number): number {
    const result = this.#db
      .prepare("DELETE FROM deliveries WHERE state IN ('done', 'failed') AND finished_at < ?")
      .run(this.#now() - maxAgeMs);
    return Number(result.changes);
  }

  /**
   * Deletes finished analyses (`completed_at` set) older than `maxAgeMs`; an unfinished one is
   * never deleted. Returns how many were deleted.
   */
  pruneAnalyses(maxAgeMs: number): number {
    return Number(
      this.#db
        .prepare('DELETE FROM analyses WHERE completed_at IS NOT NULL AND completed_at < ?')
        .run(this.#now() - maxAgeMs).changes,
    );
  }

  /** Deletes model-call decision records older than `maxAgeMs`; returns how many. */
  pruneAiCalls(maxAgeMs: number): number {
    return Number(
      this.#db.prepare('DELETE FROM ai_calls WHERE created_at < ?').run(this.#now() - maxAgeMs)
        .changes,
    );
  }

  close(): void {
    this.#db.close();
  }
}
