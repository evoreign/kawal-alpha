import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fillTokens, parseArgs, scaffold, UsageError } from './scaffold.mjs';

const REAL_TEMPLATES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'templates',
);

describe('scaffold: argument parsing', () => {
  it('accepts kind, name, and description', () => {
    expect(parseArgs(['package', 'supply-chain', '--description', 'Registry signals.'])).toEqual({
      kind: 'package',
      name: 'supply-chain',
      description: 'Registry signals.',
    });
    expect(parseArgs(['app', 'gateway', '--description=Webhook ingestion.']).kind).toBe('app');
  });

  it.each([
    [['package'], /exactly two arguments/],
    [['library', 'x', '--description', 'd'], /Unknown kind/],
    [['package', 'Core', '--description', 'd'], /Invalid name/],
    [['package', 'core_utils', '--description', 'd'], /Invalid name/],
    [['package', 'core'], /Missing --description/],
    [['package', 'core', '--description', '   '], /Missing --description/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe('scaffold: token filling', () => {
  it('escapes values inside JSON string literals', () => {
    const json = fillTokens('{"description": "{{D}}"}', { '{{D}}': 'Says "hi" \\ bye' }, true);
    expect(JSON.parse(json).description).toBe('Says "hi" \\ bye');
  });

  it('inserts values verbatim outside JSON', () => {
    expect(fillTokens('# {{N}}', { '{{N}}': '@kawal/core' }, false)).toBe('# @kawal/core');
  });
});

describe('scaffold: creating packages from the real templates', () => {
  let repoRoot;

  beforeEach(async () => {
    repoRoot = await mkdtemp(path.join(tmpdir(), 'kawal-scaffold-'));
    await cp(REAL_TEMPLATES, path.join(repoRoot, 'templates'), { recursive: true });
  });

  afterEach(async () => {
    await rm(repoRoot, { recursive: true, force: true });
  });

  it.each([
    ['package', 'graph', 'packages/graph', '@kawal/graph', 'src/index.ts'],
    ['adapter', 'js-ts', 'adapters/js-ts', '@kawal/adapter-js-ts', 'src/index.ts'],
    ['app', 'gateway', 'apps/gateway', '@kawal/app-gateway', 'src/main.ts'],
  ])('%s %s', async (kind, name, directory, packageName, entry) => {
    const result = await scaffold({ repoRoot, kind, name, description: 'Does one thing well.' });

    expect(result.directory).toBe(directory);
    expect(result.packageName).toBe(packageName);
    expect(result.files).toContain(`${directory}/package.json`);
    expect(result.files).toContain(`${directory}/README.md`);
    expect(result.files).toContain(`${directory}/${entry}`);

    const manifest = JSON.parse(
      await readFile(path.join(repoRoot, directory, 'package.json'), 'utf8'),
    );
    expect(manifest).toMatchObject({ name: packageName, private: true, type: 'module' });
    expect(manifest.description).toBe('Does one thing well.');

    for (const file of result.files) {
      const text = await readFile(path.join(repoRoot, file), 'utf8');
      expect(text, `${file} still contains a placeholder`).not.toMatch(/\{\{[A-Z_]+\}\}/);
    }
  });

  it('refuses to overwrite an existing package', async () => {
    await scaffold({ repoRoot, kind: 'package', name: 'graph', description: 'First.' });
    await expect(
      scaffold({ repoRoot, kind: 'package', name: 'graph', description: 'Second.' }),
    ).rejects.toThrow(/already exists/);
    expect((await stat(path.join(repoRoot, 'packages', 'graph'))).isDirectory()).toBe(true);
  });
});
