import { execFile } from 'node:child_process';

import { parseConfig } from '@kawal/core';

/** The config file names the CLI accepts (`apps/cli/src/cli.ts`, CONFIG_FILES). */
const CONFIG_FILES = ['.kawal.yml', '.kawal.yaml'] as const;

/**
 * Whether the base branch's config file (`.kawal.yml` or `.kawal.yaml`, as the CLI reads it)
 * switches the AI review off for this repository (`ai: { enabled: false }`, FR-AI-14). The base
 * branch decides, as for the rest of the policy, so a pull request cannot edit its own review
 * settings. A missing or unreadable file, or both names present (the CLI rejects that), means "not
 * opted out": a broken config already fails the scan, and the default is the server's setting.
 */
export async function aiOptedOut(
  dir: string,
  baseSha: string,
  env: Record<string, string>,
): Promise<boolean> {
  const texts = await Promise.all(CONFIG_FILES.map((name) => showAt(dir, baseSha, name, env)));
  const found = texts.filter((text): text is string => text !== undefined);
  if (found.length !== 1) {
    return false;
  }
  const parsed = parseConfig(found[0] ?? '');
  return parsed.ok && parsed.value.ai?.enabled === false;
}

function showAt(
  dir: string,
  sha: string,
  name: string,
  env: Record<string, string>,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.fsmonitor=false', '-C', dir, 'show', `${sha}:${name}`],
      { env, maxBuffer: 1024 * 1024, timeout: 30_000 },
      (error, stdout) => {
        resolve(error === null ? stdout : undefined);
      },
    );
  });
}
