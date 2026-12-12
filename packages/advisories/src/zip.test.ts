import { describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { makeZip } from '../test/make-zip.ts';
import { readZip } from './zip.ts';

const withCode = (code: string): Error =>
  expect.toSatisfy((error: unknown) => isKawalError(error, code)) as Error;

const text = (entries: { name: string; data: Buffer }[]) =>
  entries.map((e) => [e.name, e.data.toString('utf8')]);

describe('FR-SCA-03: reading OSV archives', () => {
  it.each([
    ['deflated', { method: 8 as const }],
    ['stored', { method: 0 as const }],
    ['ZIP64', { zip64: true }],
  ])('reads %s entries in archive order, skipping directories', (_label, options) => {
    const archive = makeZip(
      { 'a.json': '{"id":"A"}', 'dir/': '', 'b.json': 'é'.repeat(500) },
      options,
    );
    expect(text([...readZip(archive)])).toEqual([
      ['a.json', '{"id":"A"}'],
      ['b.json', 'é'.repeat(500)],
    ]);
  });

  it('refuses an entry over the size limit', () => {
    const archive = makeZip({ 'big.json': 'x'.repeat(1000) });
    expect(() => [...readZip(archive, { maxEntryBytes: 100 })]).toThrow(withCode('ZIP_INVALID'));
  });

  it.each([
    ['not a ZIP', Buffer.from('definitely not a zip archive at all')],
    ['a truncated archive', makeZip({ 'a.json': '{}' }).subarray(10)],
  ])('refuses %s', (_label, archive) => {
    expect(() => [...readZip(archive)]).toThrow(withCode('ZIP_INVALID'));
  });

  it('refuses an archive whose offsets point outside it', () => {
    const archive = makeZip({ 'a.json': '{}' }, { method: 0 });
    // Corrupt the central directory's local-header offset.
    const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    archive.writeUInt32LE(0x7fffffff, central + 42);
    expect(() => [...readZip(archive)]).toThrow(withCode('ZIP_INVALID'));
  });

  it('yields entries one at a time, so a later corrupt entry fails only when reached', () => {
    const archive = makeZip({ 'a.json': '{"id":"A"}', 'b.json': '{"id":"B"}' }, { method: 0 });
    // Corrupt the second entry's local header signature.
    const second = archive.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), 1);
    archive.writeUInt32LE(0, second);
    const entries = readZip(archive);
    const first = entries.next();
    expect(first.done === true ? undefined : first.value.name).toBe('a.json');
    expect(() => entries.next()).toThrow(withCode('ZIP_INVALID'));
  });
});
