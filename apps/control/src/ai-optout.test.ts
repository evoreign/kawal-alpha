import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { aiOptedOut } from './ai-optout.ts';

let dir: string;
const git = (...args: string[]): string =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const env = { ...process.env } as Record<string, string>;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-optout-'));
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function commit(config: string | undefined, name = '.kawal.yml'): Promise<string> {
  if (config !== undefined) {
    await writeFile(path.join(dir, name), config);
    git('add', name);
  }
  git('commit', '-q', '--allow-empty', '-m', 'c');
  return git('rev-parse', 'HEAD');
}

describe('FR-AI-14: a repository can switch the automatic AI review off', () => {
  it('is opted out only by `ai.enabled: false` in the base branch file', async () => {
    expect(await aiOptedOut(dir, await commit('version: 1\nai:\n  enabled: false\n'), env)).toBe(
      true,
    );
    expect(await aiOptedOut(dir, await commit('version: 1\nai:\n  enabled: true\n'), env)).toBe(
      false,
    );
    expect(await aiOptedOut(dir, await commit('version: 1\n'), env)).toBe(false);
  });

  it('is not opted out when there is no file, or it is unreadable', async () => {
    expect(await aiOptedOut(dir, await commit(undefined), env)).toBe(false);
    expect(await aiOptedOut(dir, await commit('version: [\n'), env)).toBe(false);
    expect(await aiOptedOut(dir, 'no-such-commit', env)).toBe(false);
  });

  it('reads `.kawal.yaml` too, as the CLI does', async () => {
    const off = 'version: 1\nai:\n  enabled: false\n';
    expect(await aiOptedOut(dir, await commit(off, '.kawal.yaml'), env)).toBe(true);
  });

  it('is not opted out when both names exist (the CLI rejects that config)', async () => {
    const off = 'version: 1\nai:\n  enabled: false\n';
    await commit(off, '.kawal.yaml');
    expect(await aiOptedOut(dir, await commit(off, '.kawal.yml'), env)).toBe(false);
  });
});
