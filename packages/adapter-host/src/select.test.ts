import { describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from '@kawal/adapter-sdk';
import type { LanguageAdapter } from '@kawal/adapter-sdk';
import { isKawalError } from '@kawal/core';
import type { Detection } from '@kawal/core';

import { selectAdapters } from './select.ts';

const fake = (id: string, detect: (files: readonly string[]) => Detection): LanguageAdapter => ({
  id,
  version: '0.0.0',
  protocolVersion: PROTOCOL_VERSION,
  coverage: () => ({ providers: ['normalizer'] }),
  detect: ({ files }) => Promise.resolve(detect(files)),
  normalizeSlice: () => Promise.resolve(''),
});
const byExtension = (id: string, extension: string): LanguageAdapter =>
  fake(id, (files) => ({
    files: files.filter((f) => f.endsWith(extension)).toSorted(),
    ecosystems: [],
  }));

const withCode = (code: string): Error =>
  expect.toSatisfy((error: unknown) => isKawalError(error, code)) as Error;

describe('FR-LANG-03: every applicable adapter is selected for a polyglot repo', () => {
  it('keeps adapters that own files, sorted by ID', async () => {
    const selected = await selectAdapters(
      [byExtension('py', '.py'), byExtension('js-ts', '.ts'), byExtension('go', '.go')],
      { files: ['main.py', 'src/a.ts', 'README.md'] },
    );
    expect(selected.map((s) => [s.adapter.id, s.detection.files])).toEqual([
      ['js-ts', ['src/a.ts']],
      ['py', ['main.py']],
    ]);
  });

  it('rejects two adapters with the same ID', async () => {
    await expect(
      selectAdapters([byExtension('x', '.a'), byExtension('x', '.b')], { files: [] }),
    ).rejects.toThrow(withCode('ADAPTER_ID_CONFLICT'));
  });

  it.each<[string, Detection]>([
    ['a file outside the snapshot', { files: ['ghost.ts'], ecosystems: [] }],
    ['an unsorted list', { files: ['b.ts', 'a.ts'], ecosystems: [] }],
    ['a path escaping the repo', { files: ['../a.ts'], ecosystems: [] }],
  ])('rejects a detection with %s', async (_label, detection) => {
    await expect(
      selectAdapters([fake('bad', () => detection)], { files: ['a.ts', 'b.ts'] }),
    ).rejects.toThrow(withCode('ADAPTER_PROTOCOL_ERROR'));
  });
});
