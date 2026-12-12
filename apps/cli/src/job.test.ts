import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG, isKawalError, validateScanResult } from '@kawal/core';

import { analyze, parseAnalyzeJob } from './job.ts';
import { runAnalyzeStage } from './sandboxed.ts';

const withCode = (code: string): Error =>
  expect.toSatisfy((error: unknown) => isKawalError(error, code)) as Error;

describe('SEC-02: the analyze stage checks the job it is handed', () => {
  it('accepts a valid job', () => {
    const job = {
      files: ['src/a.ts'],
      config: DEFAULT_CONFIG,
      configSource: null,
      advisories: false,
    };
    expect(parseAnalyzeJob(job)).toEqual(job);
  });

  it.each([
    ['a non-object', 'nope'],
    [
      'a path escaping the snapshot',
      { files: ['../x.ts'], config: DEFAULT_CONFIG, configSource: null },
    ],
    ['an invalid config', { files: [], config: { version: 9 }, configSource: null }],
    [
      'a bad configSource',
      { files: [], config: DEFAULT_CONFIG, configSource: 3, advisories: false },
    ],
    ['a missing advisories flag', { files: [], config: DEFAULT_CONFIG, configSource: null }],
  ])('rejects %s', (_label, data) => {
    expect(() => parseAnalyzeJob(data)).toThrow(withCode('STAGE_INPUT_INVALID'));
  });
});

describe('FR-DIFF-01: the base side of the facts diff is checked like the rest of the job', () => {
  const MERGE_BASE = 'a'.repeat(40);
  const job = (baseFacts: unknown, baseRoutes: unknown[] = []) => ({
    files: ['src/a.ts'],
    config: DEFAULT_CONFIG,
    configSource: null,
    advisories: false,
    delta: { mergeBase: MERGE_BASE, baseline: [], baseRoutes, baseFacts },
  });
  const graph = {
    truncated: false,
    functions: [{ id: 'f', file: 'src/a.ts', name: 'a', startLine: 1, endLine: 2, params: ['x'] }],
    calls: [{ from: 'f', to: 'f' }],
    entries: [{ function: 'f', method: 'GET', path: '/', guards: [], public: false }],
  };
  const dependency = { ecosystem: 'npm', name: 'a', version: '1.0.0', direct: true, scope: 'dev' };

  it('accepts a call graph, packages, and a route that names its handler', () => {
    const route = {
      framework: 'gin',
      method: 'GET',
      path: '/',
      file: 'main.go',
      startLine: 1,
      endLine: 1,
      group: 'main.go',
      guards: [],
      public: false,
      handler: 'list',
    };
    const data = job({ callGraph: graph, dependencies: [dependency] }, [route]);
    expect(parseAnalyzeJob(data)).toEqual(data);
  });

  it.each([
    ['an unknown key', { other: 1 }],
    ['a call graph that is not an object', { callGraph: 'x' }],
    ['a function without a name', { callGraph: { ...graph, functions: [{ id: 'f' }] } }],
    ['calls that are not pairs', { callGraph: { ...graph, calls: [{ from: 1, to: 2 }] } }],
    [
      'a package without a version',
      { dependencies: [{ ecosystem: 'npm', name: 'a', direct: true }] },
    ],
    ['a package with an unknown scope', { dependencies: [{ ...dependency, scope: 'weird' }] }],
  ])('rejects %s', (_label, baseFacts) => {
    expect(() => parseAnalyzeJob(job(baseFacts))).toThrow(withCode('STAGE_INPUT_INVALID'));
  });
});

describe('M0: the analyze-stage entry reads /inputs and writes /scratch', () => {
  it('turns job.json into a schema-valid result.json', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kawal-stage-'));
    try {
      const job = {
        files: ['package.json', 'src/a.ts'],
        config: DEFAULT_CONFIG,
        configSource: null,
        advisories: false,
      };
      await writeFile(path.join(dir, 'job.json'), JSON.stringify(job));
      await runAnalyzeStage((data) => analyze(parseAnalyzeJob(data), { root: dir }), {
        inputs: dir,
        scratch: dir,
      });
      const result: unknown = JSON.parse(await readFile(path.join(dir, 'result.json'), 'utf8'));
      expect(validateScanResult(result).ok).toBe(true);
      expect(result).toMatchObject({ files: 2, adapters: [{ id: 'js-ts', files: 2 }] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
