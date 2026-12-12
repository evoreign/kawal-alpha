import { describe, expect, it } from 'vitest';

import { hygieneReason, isHygienePath, shippedCallers } from './hygiene.ts';

describe('FR-RISK-02: files nobody ships are recognised by path alone', () => {
  it.each([
    'packages/core/src/a.test.ts',
    'src/a.spec.js',
    'pkg/parser_test.go',
    'tests/test_parser.py',
    'app/test_models.py',
    'src/__mocks__/db.ts',
    'apps/cli/test/delta.test.ts',
    'fixtures/js-ts/app.ts',
    'web/vendor.min.js',
    'src/api.generated.ts',
  ])('%s is not shipped code', (file) => {
    expect(isHygienePath(file)).toBe(true);
    expect(hygieneReason(file)).toBeDefined();
  });

  it.each([
    'packages/core/src/a.ts',
    'src/contest.ts',
    'src/attestation.ts',
    'src/latest/handler.ts',
    'cmd/server/main.go',
    'app/models.py',
  ])('%s is ordinary code', (file) => {
    expect(isHygienePath(file)).toBe(false);
    expect(hygieneReason(file)).toBeUndefined();
  });

  it('says why in words a reader can use', () => {
    expect(hygieneReason('tests/a.ts')).toBe('tests/ is not shipped code');
    expect(hygieneReason('src/a.test.ts')).toBe(
      'src/a.test.ts looks like a test or generated file',
    );
  });
});

describe('FR-RISK-02: callers are counted in shipped code only', () => {
  const functions = [
    { id: 'lib#1', file: 'src/lib.ts' },
    { id: 'app#1', file: 'src/app.ts' },
    { id: 'other#1', file: 'src/other.ts' },
    { id: 'test#1', file: 'src/lib.test.ts' },
    { id: 'test#2', file: 'tests/helpers.ts' },
  ];

  it('ignores calls from tests, from itself, and keeps real callers', () => {
    const callers = shippedCallers(functions, [
      { from: 'app#1', to: 'lib#1' },
      { from: 'other#1', to: 'lib#1' },
      { from: 'test#1', to: 'lib#1' },
      { from: 'test#2', to: 'lib#1' },
      { from: 'lib#1', to: 'lib#1' },
    ]);
    expect([...(callers.get('lib#1') ?? [])].sort()).toEqual(['app#1', 'other#1']);
  });

  it('counts a function called only from tests as having no callers', () => {
    const callers = shippedCallers(functions, [{ from: 'test#1', to: 'app#1' }]);
    expect(callers.get('app#1')).toBeUndefined();
  });

  it('keeps a caller whose file is unknown rather than guessing it away', () => {
    const callers = shippedCallers(functions, [{ from: 'ghost#1', to: 'lib#1' }]);
    expect([...(callers.get('lib#1') ?? [])]).toEqual(['ghost#1']);
  });
});
