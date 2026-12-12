import { beforeAll, describe, expect, it } from 'vitest';

import { checkConformance, claimedTier } from '@kawal/adapter-sdk';
import type { LanguageAdapter } from '@kawal/adapter-sdk';

import { createGenericAdapter } from '../src/adapter.ts';

let adapter: LanguageAdapter;
beforeAll(async () => {
  adapter = await createGenericAdapter();
});

describe('FR-LANG-07: the generic adapter passes the conformance kit', () => {
  it('has no failed checks', async () => {
    const issues = await checkConformance(adapter, {
      files: [
        'api/app.py',
        'api/requirements.txt',
        'worker/main.go',
        'worker/go.mod',
        'infra/main.tf',
        'web/src/server.ts',
        '.venv/lib/site.py',
        'worker/vendor/x/y.go',
        'README.md',
      ],
      expectedFiles: [
        'api/app.py',
        'api/requirements.txt',
        'infra/main.tf',
        'worker/go.mod',
        'worker/main.go',
      ],
      samples: [
        {
          path: 'api/app.py',
          source: 'def f(x):\n    return db.execute(x)\n',
          range: { startLine: 2, endLine: 2 },
          changedSource: 'def f(x):\n    return db.execute(x, ())\n',
          shiftPrefix: '# header\n\n',
        },
      ],
    });
    expect(issues).toEqual([]);
  });
});

describe('FR-LANG-05: the generic adapter claims tier 3 and reports ecosystems', () => {
  it('reports PyPI and Go from their manifests', async () => {
    const detection = await adapter.detect({
      files: ['api/requirements-dev.txt', 'worker/go.mod', 'x.py'],
    });
    expect(detection.ecosystems).toEqual(['go', 'pypi']);
    expect(claimedTier(adapter.coverage())).toBe(3);
  });
});
