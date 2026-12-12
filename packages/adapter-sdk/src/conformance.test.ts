import { describe, expect, it } from 'vitest';

import { compareStrings, whitespaceNormalizer } from '@kawal/core';

import { PROTOCOL_VERSION } from './adapter.ts';
import type { LanguageAdapter } from './adapter.ts';
import { checkConformance } from './conformance.ts';
import type { ConformanceFixture } from './conformance.ts';

/** A minimal, well-behaved adapter for `.txt` files, built on the fallback normalizer. */
const goodAdapter: LanguageAdapter = {
  id: 'plain-text',
  version: '0.0.0',
  protocolVersion: PROTOCOL_VERSION,
  coverage: () => ({ providers: ['normalizer'] }),
  detect: (repo) =>
    Promise.resolve({
      files: repo.files.filter((file) => file.endsWith('.txt')).toSorted(compareStrings),
      ecosystems: [],
    }),
  normalizeSlice: (input) => Promise.resolve(whitespaceNormalizer.normalizeSlice(input)),
};

const fixture: ConformanceFixture = {
  files: ['b.txt', 'a.txt', 'main.go'],
  expectedFiles: ['a.txt', 'b.txt'],
  samples: [
    {
      path: 'a.txt',
      source: 'one\ntwo  words\nthree\n',
      range: { startLine: 2, endLine: 2 },
      changedSource: 'one\ntwo other words\nthree\n',
    },
  ],
};

const checksFailed = async (adapter: LanguageAdapter, input = fixture): Promise<string[]> =>
  (await checkConformance(adapter, input)).map((issue) => issue.check);

describe('FR-LANG-07: the conformance kit', () => {
  it('passes a well-behaved adapter', async () => {
    expect(await checkConformance(goodAdapter, fixture)).toEqual([]);
  });

  it('flags a bad identity and an incompatible protocol', async () => {
    expect(
      await checksFailed({ ...goodAdapter, id: 'Plain Text', protocolVersion: '2.0' }),
    ).toEqual(['identity.schema', 'identity.protocol']);
    expect(
      await checksFailed({ ...goodAdapter, coverage: () => ({ providers: ['callGraph'] }) }),
    ).toEqual(['identity.schema']);
  });

  it('flags detection that is unsorted, foreign, order-dependent, or unexpected', async () => {
    expect(
      await checksFailed({
        ...goodAdapter,
        detect: (repo) => Promise.resolve({ files: [...repo.files, 'ghost.txt'], ecosystems: [] }),
      }),
    ).toEqual(['detect.subset', 'detect.sorted', 'detect.order-independent', 'detect.expected']);
  });

  it('flags detection output that breaks the schema', async () => {
    expect(
      await checksFailed({
        ...goodAdapter,
        detect: () => Promise.resolve({ files: ['../escape.txt'], ecosystems: [] }),
      }),
    ).toEqual(['detect.schema']);
  });

  it('flags nondeterministic detection', async () => {
    let calls = 0;
    expect(
      await checksFailed({
        ...goodAdapter,
        detect: () => Promise.resolve({ files: calls++ === 0 ? ['a.txt'] : [], ecosystems: [] }),
      }),
    ).toContain('detect.deterministic');
  });

  it('flags a normalizer that depends on line numbers, line endings, or nothing at all', async () => {
    expect(
      await checksFailed({
        ...goodAdapter,
        normalizeSlice: (input) =>
          Promise.resolve(`${String(input.range.startLine)}:${input.source}`),
      }),
    ).toEqual(['normalize[0].line-shift', 'normalize[0].crlf', 'normalize[0].range']);
    expect(
      await checksFailed({ ...goodAdapter, normalizeSlice: () => Promise.resolve('same') }),
    ).toEqual(['normalize[0].sensitive', 'normalize[0].range']);
  });

  it('flags a nondeterministic normalizer', async () => {
    let calls = 0;
    expect(
      await checksFailed({
        ...goodAdapter,
        normalizeSlice: (input) =>
          Promise.resolve(calls++ === 1 ? 'x' : whitespaceNormalizer.normalizeSlice(input)),
      }),
    ).toEqual(['normalize[0].deterministic']);
  });

  it('reports a throwing adapter instead of crashing', async () => {
    const issues = await checkConformance(
      { ...goodAdapter, detect: () => Promise.reject(new Error('boom')) },
      fixture,
    );
    expect(issues).toEqual([{ check: 'detect', message: 'threw: Error: boom' }]);
  });

  it('requires at least one sample', async () => {
    expect(await checksFailed(goodAdapter, { ...fixture, samples: [] })).toEqual(['fixture']);
  });
});
