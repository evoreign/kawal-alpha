// PyPI and Go dependency resolution, on the polyglot fixture (read as files, never run) and on
// in-memory files for the edge cases.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { RepoReader } from '@kawal/adapter-sdk';

import { genericDependencies } from '../src/dependencies.ts';

const SHOP = path.resolve(import.meta.dirname, '../../../fixtures/polyglot/shop');

function memory(files: Record<string, string>): RepoReader {
  return {
    files: Object.keys(files),
    readText: (file) => Promise.resolve(files[file] ?? ''),
  };
}

const summary = async (repo: RepoReader) =>
  (await genericDependencies.resolve(repo)).map(
    (d) =>
      `${d.ecosystem} ${d.name}@${d.version} ${d.direct ? 'direct' : 'transitive'} ${d.location.file}:${String(d.location.startLine)}`,
  );

describe('FR-SCA-01: PyPI and Go dependencies', () => {
  it('reads the polyglot fixture', async () => {
    const files = ['api/requirements.txt', 'worker/go.mod', 'api/app.py'];
    const repo: RepoReader = {
      files,
      readText: (file) => Promise.resolve(readFileSync(path.join(SHOP, file), 'utf8')),
    };
    expect(await summary(repo)).toEqual([
      'go golang.org/x/text@0.3.5 direct worker/go.mod:5',
      'pypi Flask@3.0.3 direct api/requirements.txt:1',
      // Code-unit order: uppercase sorts before lowercase.
      'pypi PyYAML@5.3 direct api/requirements.txt:2',
      'pypi psycopg2-binary@2.9.9 direct api/requirements.txt:3',
    ]);
  });

  it('keeps only exact pins in requirements files', async () => {
    const requirements = [
      '# pinned tools',
      'Django==4.2.1  # web',
      'requests[security]==2.31.0 ; python_version >= "3.8"',
      'flask>=2.0',
      '-r base.txt',
      '-e git+https://example.com/x.git#egg=x',
      'https://example.com/pkg.whl#sha256=abc',
      'numpy===1.26.0',
      '',
    ].join('\r\n');
    expect(await summary(memory({ 'requirements-dev.txt': requirements }))).toEqual([
      'pypi Django@4.2.1 direct requirements-dev.txt:2',
      'pypi numpy@1.26.0 direct requirements-dev.txt:8',
      'pypi requests@2.31.0 direct requirements-dev.txt:3',
    ]);
  });

  it('reads go.mod require lines and blocks, marking indirect modules', async () => {
    const goMod = [
      'module example.com/app',
      '',
      'go 1.22',
      '',
      'require (',
      '\tgithub.com/gin-gonic/gin v1.9.1',
      '\tgolang.org/x/net v0.17.0 // indirect',
      ')',
      '',
      'require golang.org/x/text v0.3.5',
      'replace example.com/x => ../x',
    ].join('\n');
    expect(await summary(memory({ 'go.mod': goMod }))).toEqual([
      'go github.com/gin-gonic/gin@1.9.1 direct go.mod:6',
      'go golang.org/x/net@0.17.0 transitive go.mod:7',
      'go golang.org/x/text@0.3.5 direct go.mod:10',
    ]);
  });

  it('does not treat a wildcard version (a prefix match) as a pin', async () => {
    expect(
      await summary(memory({ 'requirements.txt': 'Django==4.2.*\nflask==3.0.3\nnumpy===1.*\n' })),
    ).toEqual(['pypi flask@3.0.3 direct requirements.txt:2']);
  });

  it('reads hash-pinned requirements, on one line or continued', async () => {
    const hashed = [
      'Django==4.2.1 --hash=sha256:aaaa --hash=sha256:bbbb',
      'requests==2.31.0 \\',
      '    --hash=sha256:cccc \\',
      '    --hash=sha256:dddd',
      'idna==3.6 ; python_version >= "3.8" --hash=sha256:eeee',
      'urllib3==2.1.0 --hash sha256:ffff',
      '',
    ].join('\n');
    expect(await summary(memory({ 'requirements.txt': hashed }))).toEqual([
      'pypi Django@4.2.1 direct requirements.txt:1',
      'pypi idna@3.6 direct requirements.txt:5',
      'pypi requests@2.31.0 direct requirements.txt:2',
      'pypi urllib3@2.1.0 direct requirements.txt:6',
    ]);
  });

  it('skips a file it cannot read instead of failing', async () => {
    const repo: RepoReader = {
      files: ['requirements.txt', 'go.mod'],
      readText: (file) =>
        file === 'go.mod'
          ? Promise.reject(new Error('too large'))
          : Promise.resolve('flask==3.0.3\n'),
    };
    expect(await summary(repo)).toEqual(['pypi flask@3.0.3 direct requirements.txt:1']);
  });

  it('uses PEP 440 order and PEP 503 names for PyPI, and only PyPI names are normalized', () => {
    expect(genericDependencies.versionOrder?.('pypi')?.('5.3', '5.3.1')).toBe(-1);
    expect(genericDependencies.normalizeName?.('pypi', 'PyYAML')).toBe('pyyaml');
    expect(genericDependencies.normalizeName?.('go', 'GitHub.com/X')).toBe('GitHub.com/X');
  });
});

describe('FR-SCA-02: the Go version order', () => {
  it('orders Go versions as SemVer, tolerating the leading zeros of versions like Docker 19.03.9', () => {
    const order = genericDependencies.versionOrder?.('go');
    expect(order?.('1.9.0', '19.03.9')).toBe(-1);
    expect(order?.('19.03.9', '19.3.9')).toBe(0);
    expect(order?.('1.6.0-rc3', '1.6.0')).toBe(-1);
    expect(order?.('v0.3.5', '0.3.7')).toBe(-1);
    // Not a version at all: no order, so the range is skipped rather than guessed at.
    expect(order?.('master', '1.0.0')).toBeUndefined();
  });

  it('matches the rule of the other ecosystems: PyPI keeps PEP 440, npm has none of its own', () => {
    expect(genericDependencies.versionOrder?.('pypi')?.('1.0rc1', '1.0')).toBe(-1);
    expect(genericDependencies.versionOrder?.('npm')).toBeUndefined();
  });
});

describe('FR-SCA-04: the unchanged files a changed PyPI or Go project needs', () => {
  const all = [
    'api/pyproject.toml',
    'api/poetry.lock',
    'legacy/Pipfile',
    'legacy/Pipfile.lock',
    'worker/go.mod',
    'worker/go.sum',
  ];

  it('pairs a lockfile with its manifest, and a manifest with its lockfile', () => {
    expect(genericDependencies.companions?.(['api/poetry.lock'], all)).toEqual([
      'api/pyproject.toml',
    ]);
    expect(genericDependencies.companions?.(['api/pyproject.toml'], all)).toEqual([
      'api/poetry.lock',
    ]);
    expect(genericDependencies.companions?.(['legacy/Pipfile.lock'], all)).toEqual([
      'legacy/Pipfile',
    ]);
  });

  it('checks a change to go.sum through go.mod', () => {
    expect(genericDependencies.companions?.(['worker/go.sum'], all)).toEqual(['worker/go.mod']);
  });

  it('names nothing already changed', () => {
    expect(
      genericDependencies.companions?.(['api/poetry.lock', 'api/pyproject.toml'], all),
    ).toEqual([]);
  });
});
