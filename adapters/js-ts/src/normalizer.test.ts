import { beforeAll, describe, expect, it } from 'vitest';

import { computeFingerprint, isKawalError } from '@kawal/core';
import type { CodeNormalizer } from '@kawal/core';

import { createJsTsNormalizer } from './normalizer.ts';

let normalizer: CodeNormalizer;
beforeAll(async () => {
  normalizer = await createJsTsNormalizer();
});

const ROUTE = [
  "import { Router } from 'express';",
  'const router = Router();',
  "router.get('/user', async (req, res) => {",
  '  const rows = await db.query(`SELECT * FROM users WHERE id = ${req.query.id}`);',
  '  res.json(rows);',
  '});',
].join('\n');

const slice = (source: string, line: number, path = 'src/routes/user.ts'): string =>
  normalizer.normalizeSlice({ path, source, range: { startLine: line, endLine: line } });

describe('FR-COST-03: JS/TS normalizer keeps fingerprints stable across unrelated edits', () => {
  it('produces the code tokens of the line, keeping template text verbatim', () => {
    expect(slice(ROUTE, 4)).toBe(
      'const rows = await db . query ( ` SELECT * FROM users WHERE id =  ${ req . query . id } ` ) ;',
    );
  });

  it('is unchanged when lines are inserted above', () => {
    const shifted = `// Copyright header\n/** docs */\n\n${ROUTE}`;
    expect(slice(shifted, 7)).toBe(slice(ROUTE, 4));
  });

  it('ignores comments, indentation, and spacing', () => {
    const reformatted = ROUTE.replace(
      '  const rows = await db.query(',
      '        const rows=await db.query( /* inline note */ ',
    ).replace('`);', '` ) ; // trailing comment');
    expect(slice(reformatted, 4)).toBe(slice(ROUTE, 4));
  });

  it('ignores Windows line endings', () => {
    expect(slice(ROUTE.replace(/\n/g, '\r\n'), 4)).toBe(slice(ROUTE, 4));
  });

  it('changes when the code changes (the fix adds a parameter)', () => {
    const fixed = ROUTE.replace(
      'db.query(`SELECT * FROM users WHERE id = ${req.query.id}`)',
      "db.query('SELECT * FROM users WHERE id = $1', [req.query.id])",
    );
    expect(slice(fixed, 4)).not.toBe(slice(ROUTE, 4));
  });

  it('drives a taint fingerprint that survives a line shift', () => {
    const fingerprint = (source: string, sourceLine: number, sinkLine: number): string =>
      computeFingerprint({
        kind: 'taint',
        ruleId: 'js-ts.sql.template-query',
        normalizedSource: slice(source, sourceLine),
        normalizedSink: slice(source, sinkLine),
        sinkSymbol: 'npm:pg@8.11.0/lib/client.js#Client.query',
      });
    expect(fingerprint(`\n\n${ROUTE}`, 5, 6)).toBe(fingerprint(ROUTE, 3, 4));
  });

  it('parses JavaScript and TSX files with their own grammars', () => {
    expect(slice("const a = require('x');", 1, 'src/a.cjs')).toBe("const a = require ( 'x' ) ;");
    expect(slice('const el = <Button onClick={go} />;', 1, 'src/app.tsx')).toContain('Button');
  });

  it('ignores legacy HTML-style comments', () => {
    expect(slice('const a = 1; <!-- legacy note\nconst b = 2;', 1, 'src/a.js')).toBe(
      'const a = 1 ;',
    );
  });

  it('ignores comments and spacing inside template substitutions', () => {
    const plain = 'f(`a ${x+y} b`);';
    expect(slice('f(`a ${ x /* note */ + y } b`);', 1)).toBe(slice(plain, 1));
    expect(slice('f(`a ${x-y} b`);', 1)).not.toBe(slice(plain, 1));
  });

  it('includes the in-range lines of a token that starts on an earlier line', () => {
    const template = 'const q = `SELECT *\nFROM users\nWHERE id = 1`;';
    const jsx = 'const el = <p>\n  hello\n  world\n</p>;';
    expect(slice(template, 2)).toBe('FROM users');
    expect(slice(template.replace('users', 'admins'), 2)).not.toBe(slice(template, 2));
    expect(slice(jsx, 3, 'src/app.tsx')).toContain('world');
    expect(slice(jsx.replace('world', 'there'), 3, 'src/app.tsx')).not.toBe(
      slice(jsx, 3, 'src/app.tsx'),
    );
  });

  it('keeps line breaks that end a statement through automatic semicolon insertion', () => {
    const range = (source: string, startLine: number, endLine: number): string =>
      normalizer.normalizeSlice({ path: 'src/a.ts', source, range: { startLine, endLine } });
    const split = range('function f() {\n  return\n  x;\n}', 2, 3);
    const joined = range('function f() {\n  return x;\n}', 2, 2);
    expect(split).toBe('return ; x ;');
    expect(joined).toBe('return x ;');
    const sink = (normalizedSink: string): string =>
      computeFingerprint({
        kind: 'taint',
        ruleId: 'r',
        normalizedSource: 's',
        normalizedSink,
        sinkSymbol: 'sym',
      });
    expect(sink(split)).not.toBe(sink(joined));
  });

  it('treats written and inserted semicolons alike', () => {
    expect(slice('const a = 1', 1)).toBe(slice('const a = 1;', 1));
    expect(slice('export const a = 1', 1)).toBe(slice('export const a = 1;', 1));
    const field = (source: string): string => slice(source, 2);
    expect(field('class C {\n  x = 1\n}')).toBe(field('class C {\n  x = 1;\n}'));
    // A written `;` on a line outside the range doesn't count.
    expect(field('class C {\n  x = 1\n  ;\n}')).toBe(field('class C {\n  x = 1;\n}'));
    const member = (source: string): string => slice(source, 2);
    expect(member('interface I {\n  a: string\n}')).toBe(member('interface I {\n  a: string;\n}'));
    expect(member('interface I {\n  a: string,\n}')).toBe('a : string ,');
    expect(slice('using r = get()', 1, 'src/a.js')).toBe(slice('using r = get();', 1, 'src/a.js'));
    expect(slice('using r = get()', 1, 'src/a.js')).toBe('using r = get ( ) ;');
  });

  it('rejects a range that starts past the end of the file', () => {
    expect(() => slice('const a = 1;', 2)).toThrow(RangeError);
  });

  it('rejects files it has no grammar for', () => {
    expect(() => slice('x = 1', 1, 'main.py')).toThrow(
      expect.toSatisfy((error: unknown) => isKawalError(error, 'NORMALIZER_UNSUPPORTED_FILE')),
    );
  });
});

describe('NFR-01: JS/TS normalization is deterministic', () => {
  it('returns identical output across runs and normalizer instances', async () => {
    const other = await createJsTsNormalizer();
    expect(
      other.normalizeSlice({ path: 'a.ts', source: ROUTE, range: { startLine: 1, endLine: 6 } }),
    ).toBe(
      normalizer.normalizeSlice({
        path: 'a.ts',
        source: ROUTE,
        range: { startLine: 1, endLine: 6 },
      }),
    );
  });
});
