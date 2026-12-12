import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { KawalError } from '@kawal/core';

import type { VmImageInputs } from './vm.ts';

/**
 * A gzipped tar of `entries` under `dir`, streamed as `tar` writes it. Each call runs a new `tar`,
 * so an interrupted upload can start over; a failing `tar` fails the upload.
 */
export function tarStream(
  dir: string,
  entries: readonly string[],
  env: Record<string, string>,
): () => AsyncIterable<Uint8Array> {
  return () =>
    (async function* () {
      const child = spawn('tar', ['-czf', '-', '-C', dir, ...entries], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString('utf8')}`.slice(-1000);
      });
      const closed = new Promise<number | null>((resolve) => {
        child.on('close', resolve);
        child.on('error', () => {
          resolve(-1);
        });
      });
      for await (const chunk of child.stdout) {
        yield chunk as Uint8Array;
      }
      const code = await closed;
      if (code !== 0) {
        throw new KawalError(
          'VM_UPLOAD_FAILED',
          `tar failed (exit ${String(code)}): ${stderr.trim()}`,
        );
      }
    })();
}

/** Identifies this server's Kawal code: the deployed commit on Railway, else this process. */
const CODE_ID = process.env.RAILWAY_GIT_COMMIT_SHA ?? `process-${randomUUID()}`;

/**
 * What Kawal's prepared VM image is built from: the workspace this server runs from (CLI, rules,
 * gitleaks config), the current advisory snapshot, and deploy/images/vm/setup.sh.
 */
export async function vmImageInputs(input: {
  /** The Kawal CLI entry point; the workspace root is four levels up. */
  readonly cliPath: string;
  readonly advisoriesDir: string;
  readonly env: Record<string, string>;
}): Promise<{ inputs: VmImageInputs; cleanup: () => Promise<void> }> {
  const root = path.resolve(input.cliPath, '../../../..');
  const setupScript = readFileSync(path.join(root, 'deploy/images/vm/setup.sh'), 'utf8');
  let snapshotId = '';
  try {
    const current = JSON.parse(
      await readFile(path.join(input.advisoriesDir, 'current.json'), 'utf8'),
    ) as { id?: unknown };
    if (typeof current.id === 'string' && /^[0-9a-f]{64}$/.test(current.id)) {
      snapshotId = current.id;
    }
  } catch {
    // No advisory data yet: the image is built without it, and dependency checks are skipped.
  }
  const empty = await mkdtemp(path.join(tmpdir(), 'kawal-empty-'));
  return {
    inputs: {
      codeId: CODE_ID,
      snapshotId,
      setupScript,
      bundle: tarStream(root, ['--exclude=./.git', '.'], input.env),
      advisories:
        snapshotId === ''
          ? tarStream(empty, ['.'], input.env)
          : tarStream(input.advisoriesDir, ['current.json', snapshotId], input.env),
    },
    cleanup: () => rm(empty, { recursive: true, force: true }),
  };
}
