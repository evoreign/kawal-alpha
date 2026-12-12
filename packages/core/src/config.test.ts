import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DEFAULT_CONFIG, hashConfig, parseConfig } from './config.ts';

describe('FR-CFG-01: .kawal.yml is parsed and validated', () => {
  it('accepts a valid file', () => {
    expect(parseConfig('version: 1\npaths:\n  exclude: ["test/**"]\n')).toEqual({
      ok: true,
      value: { version: 1, paths: { exclude: ['test/**'] } },
    });
  });

  it('treats an empty file as an empty config, which fails for the missing version', () => {
    const result = parseConfig('');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error[0]?.message).toMatch(/version/);
  });

  it('reports schema problems with their path', () => {
    const result = parseConfig('version: 1\nanalyzers:\n  nope: true\n');
    expect(!result.ok && result.error[0]?.path).toBe('/analyzers');
  });

  it('reports YAML syntax errors with a line number', () => {
    const result = parseConfig('version: 1\npaths: [unclosed\n');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error[0]?.message).toMatch(/^YAML \w+ at line \d+/);
  });
});

describe('SEC: untrusted YAML features are refused', () => {
  it.each([
    ['aliases (exponential expansion)', 'version: 1\nx: &a [1]\ny: *a\n'],
    ['duplicate keys', 'version: 1\nversion: 1\n'],
    ['custom tags', 'version: !!js/function "x"\n'],
    ['merge keys', 'version: 1\nbase: &b {a: 1}\nother:\n  <<: *b\n'],
  ])('rejects %s', (_label, text) => {
    expect(parseConfig(text).ok).toBe(false);
  });
});

describe('NFR-01: the config hash depends only on content', () => {
  it('ignores key order and formatting', () => {
    const a = parseConfig('version: 1\npaths: {exclude: [a], include: [b]}\n');
    const b = parseConfig('paths:\n  include: [b]\n  exclude: [a]\nversion: 1\n');
    expect(a.ok && b.ok && hashConfig(a.value)).toBe(b.ok && hashConfig(b.value));
    expect(hashConfig(DEFAULT_CONFIG)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("FR-CFG-01: Kawal's own .kawal.yml is valid", () => {
  it('parses, since an invalid base-branch config stops every review of this repository', () => {
    const text = readFileSync(new URL('../../../.kawal.yml', import.meta.url), 'utf8');
    const result = parseConfig(text);
    expect(result.ok ? [] : result.error).toEqual([]);
  });
});
