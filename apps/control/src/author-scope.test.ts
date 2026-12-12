import { describe, expect, it } from 'vitest';

import { inAuthorScope, loadAuthorScope } from './author-scope.ts';

describe('FR-APP-15: Kawal reviews only the authors an administrator names', () => {
  it('reviews every author when nothing, or *, is set', () => {
    expect(loadAuthorScope({})).toBe('*');
    expect(loadAuthorScope({ KAWAL_AUTHORS: '' })).toBe('*');
    expect(loadAuthorScope({ KAWAL_AUTHORS: '  ' })).toBe('*');
    expect(loadAuthorScope({ KAWAL_AUTHORS: '*' })).toBe('*');
    expect(inAuthorScope('*', 'anyone')).toBe(true);
    expect(inAuthorScope('*', '')).toBe(true);
  });

  it('reviews only the logins listed, ignoring case, spaces and empty entries', () => {
    const scope = loadAuthorScope({ KAWAL_AUTHORS: 'Alice, bob ,,Carol.Smith' });
    expect(inAuthorScope(scope, 'alice')).toBe(true);
    expect(inAuthorScope(scope, 'BOB')).toBe(true);
    expect(inAuthorScope(scope, 'carol.smith')).toBe(true);
    expect(inAuthorScope(scope, 'mallory')).toBe(false);
    expect(inAuthorScope(scope, 'alice2')).toBe(false);
    expect(inAuthorScope(scope, '')).toBe(false);
  });

  it('keeps the [bot] of a bot account, so a bot has to be named in full', () => {
    const scope = loadAuthorScope({ KAWAL_AUTHORS: 'dependabot[bot]' });
    expect(inAuthorScope(scope, 'dependabot[bot]')).toBe(true);
    expect(inAuthorScope(scope, 'dependabot')).toBe(false);
  });

  it('refuses a list that is not logins, rather than reviewing nobody or everybody by mistake', () => {
    for (const bad of [',', 'alice;bob', 'alice bob', '*,alice', 'owner/name', '@alice']) {
      expect(() => loadAuthorScope({ KAWAL_AUTHORS: bad })).toThrow(/KAWAL_AUTHORS/u);
    }
  });
});
