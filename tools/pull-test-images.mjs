// Pulls the digest-pinned container images that tests use, so test runs never touch the network.
// Usage: pnpm test:images   (CI runs it before `pnpm check`; tests skip if an image is missing)
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const images = JSON.parse(
  await readFile(path.join(repoRoot, 'packages/sandbox/test/images.json'), 'utf8'),
);
for (const image of Object.values(images)) {
  console.log(`pulling ${image}`);
  const result = spawnSync('docker', ['pull', '--quiet', image], { stdio: 'inherit' });
  if (result.status !== 0) {
    process.exitCode = 1;
  }
}
