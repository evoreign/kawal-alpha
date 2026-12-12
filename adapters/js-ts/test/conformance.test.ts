import { beforeAll, describe, expect, it } from 'vitest';

import { checkConformance, claimedTier } from '@kawal/adapter-sdk';
import type { LanguageAdapter } from '@kawal/adapter-sdk';

import { createJsTsAdapter } from '../src/adapter.ts';

let adapter: LanguageAdapter;
beforeAll(async () => {
  adapter = await createJsTsAdapter();
});

const ROUTE = [
  "import { Router } from 'express';",
  'const router = Router();',
  "router.get('/user', async (req, res) => {",
  '  const rows = await db.query(`SELECT * FROM users WHERE id = ${req.query.id}`);',
  '  res.json(rows);',
  '});',
  '',
].join('\n');

describe('FR-LANG-07: the js-ts adapter passes the conformance kit', () => {
  it('has no failed checks', async () => {
    const issues = await checkConformance(adapter, {
      files: [
        'src/routes/user.ts',
        'src/app.tsx',
        'scripts/build.mjs',
        'package.json',
        'pnpm-lock.yaml',
        'node_modules/express/index.js',
        'main.go',
        'README.md',
      ],
      expectedFiles: [
        'package.json',
        'pnpm-lock.yaml',
        'scripts/build.mjs',
        'src/app.tsx',
        'src/routes/user.ts',
      ],
      samples: [
        {
          path: 'src/routes/user.ts',
          source: ROUTE,
          range: { startLine: 4, endLine: 4 },
          changedSource: ROUTE.replace(
            'db.query(`SELECT * FROM users WHERE id = ${req.query.id}`)',
            "db.query('SELECT * FROM users WHERE id = $1', [req.query.id])",
          ),
        },
        {
          path: 'src/app.tsx',
          source: 'export const App = () => <Button onClick={go} />;\n',
          range: { startLine: 1, endLine: 1 },
          changedSource: 'export const App = () => <Button onClick={stop} />;\n',
          shiftPrefix: '// header\n/* more */\n',
        },
      ],
    });
    expect(issues).toEqual([]);
  });
});

describe('FR-LANG-03: the js-ts adapter detects its files and ecosystem', () => {
  it('reports npm only when a manifest or lockfile is present', async () => {
    expect(await adapter.detect({ files: ['src/a.ts'] })).toEqual({
      files: ['src/a.ts'],
      ecosystems: [],
    });
    expect((await adapter.detect({ files: ['web/package.json'] })).ecosystems).toEqual(['npm']);
  });

  it('claims tier 3 until dependencies and call graph exist', () => {
    expect(claimedTier(adapter.coverage())).toBe(3);
  });
});
