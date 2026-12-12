// Kawal's rules match their examples: rules/<language>/semgrep/<name>.yaml against the files next
// to it with the same name, whose "ruleid:" and "ok:" comments mark the lines a rule must and must
// not report. Opengrep's own test mode checks them, in the analyze image and its sandbox settings.
// Needs Docker and the image (`pnpm images:build`); skips with a message otherwise.
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEFAULT_ANALYZE_IMAGE, IMAGE_OPENGREP } from '../src/sandboxed.ts';

const RULES = path.resolve(import.meta.dirname, '../../../rules');

const available =
  spawnSync('docker', ['image', 'inspect', DEFAULT_ANALYZE_IMAGE], { stdio: 'ignore' }).status ===
  0;
if (!available) {
  process.stderr.write(
    `Skipping rule tests: Docker or the ${DEFAULT_ANALYZE_IMAGE} image is missing. Run \`pnpm images:build\`.\n`,
  );
}

describe.skipIf(!available)('FR-TAINT-01: every Kawal rule matches its examples', () => {
  it('passes Opengrep test mode', () => {
    const run = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network=none',
        '--read-only',
        '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--user=65534:65534',
        `--mount=type=bind,source=${RULES},target=/rules,readonly`,
        '--entrypoint=sh',
        DEFAULT_ANALYZE_IMAGE,
        '-c',
        // As in a scan: an empty .semgrepignore in the working folder, a private HOME.
        `cd /tmp && : > .semgrepignore && HOME=/tmp exec ${IMAGE_OPENGREP.binary} scan --test --disable-version-check /rules`,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    const output = `${run.stdout}${run.stderr}`;
    expect(run.status, output).toBe(0);
    // Test mode exits 0 even when a rule file can't be loaded.
    expect(output).not.toContain('produced errors');
    expect(output).toMatch(/All tests passed/);
  }, 120_000);
});
