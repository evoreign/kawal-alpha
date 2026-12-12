import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as prettier from 'prettier';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatEditedFile } from './format-edited-file.mjs';

let repoRoot;

async function put(relative, content) {
  const file = path.join(repoRoot, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(tmpdir(), 'kawal-format-hook-'));
  await put('prettier.config.js', 'export default { singleQuote: true };\n');
  await put('.prettierignore', 'fixtures/\n');
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

describe('format-edited-file hook', () => {
  it('formats a TypeScript file with the repository config', async () => {
    const file = await put('packages/x/src/a.ts', 'export const  a = {b:"c"}\n');
    expect(await formatEditedFile({ repoRoot, filePath: file, prettier })).toEqual({
      status: 'formatted',
    });
    expect(await readFile(file, 'utf8')).toBe("export const a = { b: 'c' };\n");
  });

  it('leaves already formatted files untouched', async () => {
    const file = await put('docs/x.md', '# Title\n');
    expect(await formatEditedFile({ repoRoot, filePath: file, prettier })).toEqual({
      status: 'unchanged',
    });
  });

  it('skips ignored, unknown, missing, and outside files', async () => {
    const fixture = await put('fixtures/app/vuln.js', 'eval( input )\n');
    const unknown = await put('notes.unknownext', 'x');
    const outside = path.join(path.dirname(repoRoot), 'elsewhere.ts');
    for (const filePath of [fixture, unknown, outside, path.join(repoRoot, 'gone.ts')]) {
      expect(await formatEditedFile({ repoRoot, filePath, prettier })).toEqual({
        status: 'skipped',
      });
    }
    expect(await readFile(fixture, 'utf8')).toBe('eval( input )\n');
  });

  it('reports files Prettier cannot parse', async () => {
    const file = await put('packages/x/src/broken.ts', 'export const = ;\n');
    const result = await formatEditedFile({ repoRoot, filePath: file, prettier });
    expect(result.status).toBe('error');
    expect(result.message).toMatch(
      /^Prettier could not parse packages[\\/]x[\\/]src[\\/]broken\.ts: /,
    );
  });
});
