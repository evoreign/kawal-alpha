// Entry point of @kawal/app-control (composition root): read configuration, build dependencies, start.
// Logic belongs in packages; this file only wires them together.
import { AiQueue } from './ai-queue.ts';
import { completeInterruptedAiReviews } from './ai-review.ts';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

import {
  createClairicExtractor,
  createJevProvider,
  createOpenRouterProvider,
  JEV_MODEL,
} from '@kawal/decision';
import { isKawalError } from '@kawal/core';
import { GitHubApp } from '@kawal/github';
import { ServiceState } from '@kawal/state';

import { createAdvisoryRefresher, updateAdvisorySnapshot } from './advisory-updates.ts';
import { createFetchTransport } from './ai-transport.ts';
import { childEnv, loadServerConfig } from './config.ts';
import { acquireLock, pruneState, removeLeftovers } from './housekeeping.ts';
import { STRUCTURE_CACHE_FOLDER } from './scan.ts';
import { railwayVmProvider } from './railway-vm.ts';
import { createStopSignal, shutdown } from './shutdown.ts';
import { trackVms } from './vm.ts';
import { reconcile } from './reconcile.ts';
import { createAcknowledger } from './acknowledge.ts';
import { createWebhookServer } from './server.ts';
import { drainInbox } from './worker.ts';

const log = (line: string): void => {
  process.stderr.write(`${new Date().toISOString()} ${line}\n`);
};

/**
 * Takes the data folder's lock. A server killed hard leaves its lease, which stops beating and goes
 * stale within 30 s: wait for that instead of exiting, so Railway's restarts and its 60 s health
 * check don't give up first. A lease that keeps beating is a live server: after about 45 s this one
 * refuses to start.
 */
async function acquireLockPatiently(dataDir: string): Promise<() => void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return acquireLock(dataDir);
    } catch (error) {
      if (!isKawalError(error, 'SERVER_ALREADY_RUNNING') || attempt >= 10) {
        throw error;
      }
      log(`waiting for the data folder's lock (${String(attempt)}/9): ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

try {
  const config = loadServerConfig(process.env);
  mkdirSync(config.dataDir, { recursive: true });
  // One server per data folder, and nothing left over from a run that stopped mid-scan.
  const release = await acquireLockPatiently(config.dataDir);
  process.on('exit', release);
  const removed = removeLeftovers(config.dataDir);
  if (removed > 0) {
    log(`removed ${String(removed)} checkout(s) left by an earlier run`);
  }
  const state = new ServiceState(path.join(config.dataDir, 'kawal.db'), () => Date.now());
  // At startup and then daily (S-D3).
  const structureCaches = path.join(config.dataDir, STRUCTURE_CACHE_FOLDER);
  pruneState(state, structureCaches);
  setInterval(() => {
    pruneState(state, structureCaches);
  }, 24 * 3600_000).unref();
  const github = new GitHubApp({
    apiUrl: config.apiUrl,
    appId: config.appId,
    privateKey: config.privateKey,
    now: () => Date.now() / 1000,
  });
  log(
    `reviewing pull requests by: ${config.authors === '*' ? 'every author' : [...config.authors].join(', ')} (KAWAL_AUTHORS).`,
  );
  if (config.sandbox === 'railway') {
    log('scans run in a fresh Railway Sandbox VM each (KAWAL_SANDBOX=railway).');
  }
  if (config.ai !== undefined) {
    log(
      `AI review is on (${config.ai.model}; ${config.ai.lanes.join(' + ')}; repositories: ${config.ai.repositories === '*' ? 'all' : String(config.ai.repositories.size)}).`,
    );
  }
  if (config.unsafeNoSandbox) {
    log('WARNING: KAWAL_UNSAFE_NO_SANDBOX=1: scans run without the sandbox (development only).');
  }
  const stop = createStopSignal();
  const tracked =
    config.sandbox === 'railway'
      ? trackVms(railwayVmProvider({ ...config.vm, idleTimeoutMinutes: 15 }))
      : undefined;
  const deps = {
    state,
    stop,
    github,
    config,
    env: childEnv(process.env),
    log,
    ...(tracked === undefined ? {} : { vms: tracked.provider }),
    ...(config.ai === undefined
      ? {}
      : {
          ai: {
            config: config.ai,
            provider: createOpenRouterProvider(createFetchTransport(config.ai)),
            // FR-DEC-11: Jev in shadow mode only, through its own transport (the same key, a ~3 s timeout).
            ...(config.ai.decisions === undefined || config.ai.decisions.mode === 'off'
              ? {}
              : {
                  decisions: createJevProvider({
                    transport: createFetchTransport({
                      apiKey: config.ai.apiKey,
                      baseUrl: config.ai.decisions.baseUrl,
                      timeoutMs: config.ai.decisions.timeoutMs,
                    }),
                    model: JEV_MODEL,
                    // The shadow request's rules are built per pull request; the fallback here only fills answers.
                    fallback: {},
                    maxCostUsdPerPr: config.ai.decisions.maxCostUsdPerPr,
                    now: () => Date.now(),
                  }),
                  // FR-DEC-14: Clairic reads docs facts, the same key and transport shape as Jev.
                  ...(config.ai.decisions.facts
                    ? {
                        facts: createClairicExtractor({
                          transport: createFetchTransport({
                            apiKey: config.ai.apiKey,
                            baseUrl: config.ai.decisions.baseUrl,
                            // An extraction takes about 2.5 s (2026-12-07).
                            timeoutMs: Math.max(config.ai.decisions.timeoutMs, 8000),
                          }),
                          maxCostUsdPerPr: config.ai.decisions.maxCostUsdPerPr,
                          now: () => Date.now(),
                        }),
                      }
                    : {}),
                }),
            // Two reviews at a time; a scan worker never waits for the model (ADR-016, wave 2).
            queue: new AiQueue(2, (error) => {
              log(`ai queue: a review ended with an error: ${String(error)}`);
            }),
          },
        }),
  };

  // L3: AI checks a restart interrupted are completed, so none spins forever. Not awaited: a slow
  // GitHub must not hold up the worker.
  void completeInterruptedAiReviews({ state, github, log })
    .then((count) => {
      if (count > 0) {
        log(`completed ${String(count)} AI check(s) a restart had interrupted`);
      }
    })
    .catch((error: unknown) => {
      log(`ai: could not complete interrupted AI checks: ${String(error)}`);
    });

  // One worker: deliveries are handled in order. A new delivery wakes it; it also looks every
  // few seconds (below).
  let running: Promise<void> | undefined;
  let again = false;
  const wake = (): void => {
    if (running !== undefined) {
      again = true;
      return;
    }
    // B15: whatever the loop throws is logged here, never left as an unhandled rejection.
    running = drainInbox(deps)
      .catch((error: unknown) => {
        log(`worker: the loop stopped: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        running = undefined;
        if (again) {
          again = false;
          wake();
        }
      });
  };
  // Also looks every few seconds: pull request events held for the quiet period, and work left
  // from before a restart, start without waiting for the next webhook.
  setInterval(wake, 5_000).unref();
  wake();

  // Advisory data for dependency checks: downloaded at startup when there is none yet, then
  // refreshed regularly. Scans meanwhile run without it and say so.
  if (config.advisoriesUpdateHours > 0) {
    const check = createAdvisoryRefresher({
      dir: config.advisoriesDir,
      hours: config.advisoriesUpdateHours,
      now: () => Date.now(),
      update: async () => {
        log('advisories: downloading fresh advisory data…');
        try {
          const last = await updateAdvisorySnapshot({
            cliPath: config.cliPath,
            dir: config.advisoriesDir,
            env: deps.env,
          });
          log(`advisories: ${last.replace(/^kawal: /, '')}`);
        } catch (error) {
          log(`advisories: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    });
    // By age, not uptime: checked at startup and then hourly.
    void check();
    setInterval(() => void check(), 3600_000).unref();
  }

  // Missed events (FR-APP-04): at startup and then regularly, pull requests that changed while no
  // webhook arrived are queued for the worker. One sweep at a time.
  if (config.reconcileMinutes > 0) {
    let sweeping = false;
    const sweep = (): void => {
      if (sweeping) {
        return;
      }
      sweeping = true;
      reconcile(deps)
        .then(({ queued, checked }) => {
          if (queued > 0) {
            log(
              `reconcile: queued ${String(queued)} of ${String(checked)} open pull request(s) missed while no webhook arrived`,
            );
            wake();
          }
        })
        .catch((error: unknown) => {
          log(`reconcile: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          sweeping = false;
        });
    };
    sweep();
    setInterval(sweep, config.reconcileMinutes * 60_000).unref();
  }

  // SIGTERM (a redeploy): finish or hand back the current delivery, destroy its VM, then exit. A
  // second signal exits at once.
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (stopping) {
        release();
        process.exit(0);
      }
      stopping = true;
      log(
        `${signal}: shutting down (${String(config.shutdownGraceSeconds)} s for the current delivery)`,
      );
      void shutdown({
        stop,
        running: () => running,
        graceMs: config.shutdownGraceSeconds * 1000,
        sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
        handBack: (id) => {
          state.handBack(id);
        },
        destroyVms: () => tracked?.destroyAll() ?? Promise.resolve(),
        stopAiQueue: () => deps.ai?.queue.stop(),
        release,
        log,
      }).finally(() => process.exit(0));
    });
  }

  createWebhookServer(
    state,
    config.webhookSecret,
    wake,
    log,
    createAcknowledger({ github, state, log }),
  ).listen(config.port, config.host, () => {
    log(`kawal-server listening on http://${config.host}:${String(config.port)}/webhook`);
  });
} catch (error) {
  log(`kawal-server: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
