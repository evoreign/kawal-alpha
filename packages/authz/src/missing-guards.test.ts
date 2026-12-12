import { describe, expect, it } from 'vitest';

import type { Route } from '@kawal/adapter-sdk';
import { validateFinding } from '@kawal/core';

import { findMissingGuards, findMissingRoleChecks, routeFindings } from './missing-guards.ts';
import { findRemovedGuards } from './removed-guards.ts';

const route = (path: string, guards: string[], extra: Partial<Route> = {}): Route => ({
  framework: 'web',
  method: 'GET',
  path,
  file: 'src/users.ts',
  startLine: 1,
  endLine: 1,
  group: 'src/users.ts#users',
  guards,
  public: false,
  ...extra,
});

const guarded = (path: string, startLine: number) =>
  route(path, ['requireAuth'], { startLine, endLine: startLine });

describe('FR-AUTH-04: a route missing the guard its siblings share', () => {
  it('flags the one route without it', () => {
    const open = route('/users/:id', [], { method: 'DELETE', startLine: 9, endLine: 9 });
    const found = findMissingGuards([guarded('/users', 1), guarded('/users/:id', 5), open]);
    expect(found.map((f) => [f.route.startLine, f.missing, f.siblings])).toEqual([
      [9, ['requireAuth'], 2],
    ]);
  });

  it('needs two siblings to compare with', () => {
    expect(findMissingGuards([guarded('/a', 1), route('/b', [])])).toEqual([]);
  });

  it('needs every sibling to share the guard', () => {
    expect(
      findMissingGuards([
        guarded('/a', 1),
        route('/b', ['other']),
        route('/c', [], { startLine: 3 }),
      ]),
    ).toEqual([]);
  });

  it('leaves out OPTIONS and HEAD routes, as flagged and as siblings', () => {
    const routes = [
      guarded('/a', 1),
      guarded('/b', 2),
      route('*', [], { method: 'OPTIONS', startLine: 5, endLine: 5 }),
      route('/c', [], { method: 'HEAD', startLine: 6, endLine: 6 }),
    ];
    expect(findMissingGuards(routes)).toEqual([]);
  });

  it('compares routes of one router or controller only', () => {
    const elsewhere = route('/z', [], { group: 'src/other.ts#other' });
    expect(findMissingGuards([guarded('/a', 1), guarded('/b', 2), elsewhere])).toEqual([]);
  });

  it('leaves out public routes and open-looking paths, as flagged and as siblings', () => {
    const routes = [
      guarded('/a', 1),
      guarded('/b', 2),
      route('/login', []),
      route('/health', []),
      route('/', []),

      route('/things', [], { public: true }),
    ];
    expect(findMissingGuards(routes)).toEqual([]);
    // An open path doesn't count as a sibling that lacks the guard either.
    expect(
      findMissingGuards([...routes, route('/c', [], { startLine: 7 })]).map((f) => f.route.path),
    ).toEqual(['/c']);
  });

  it('does not flag a route that has a different guard of its own', () => {
    expect(
      findMissingGuards([guarded('/a', 1), guarded('/b', 2), route('/c', ['requireAdmin'])]),
    ).toEqual([]);
  });
});

describe('FR-AUTH-04: an action route without the role check its sibling actions have', () => {
  const action = (path: string, startLine: number, guards: string[], method = 'POST') =>
    route(path, guards, { method, startLine, endLine: startLine });
  const admin = ['requireAuth', "requireRole('admin')"];

  it('flags the action that only needs a login', () => {
    const routes = [
      action('/:id/cancel', 1, admin),
      action('/sellers/:sellerId/run', 5, admin),
      action('/:id/retry', 9, ['requireAuth']),
    ];
    expect(
      findMissingRoleChecks(routes).map((f) => [f.route.startLine, f.missing, f.siblings]),
    ).toEqual([[9, ["requireRole('admin')"], 2]]);
  });

  it('needs two sibling actions, and every one of them with a role check', () => {
    expect(
      findMissingRoleChecks([action('/:id/a', 1, admin), action('/:id/b', 2, ['requireAuth'])]),
    ).toEqual([]);
    expect(
      findMissingRoleChecks([
        action('/:id/a', 1, admin),
        action('/:id/b', 2, ['requireAuth']),
        action('/:id/c', 3, ['requireAuth']),
      ]),
    ).toEqual([]);
  });

  it('does not flag a route with a role of its own, a read, a plain collection route, or an open path', () => {
    const siblings = [action('/:id/a', 1, admin), action('/:id/b', 2, admin)];
    const own = action('/:id/c', 3, ['requireAuth', "requireRole('seller')"]);
    const read = action('/:id/d', 4, ['requireAuth'], 'GET');
    const collection = action('/', 5, ['requireAuth']);
    const open = action('/:id/login', 6, []);
    expect(findMissingRoleChecks([...siblings, own, read, collection, open])).toEqual([]);
  });

  it('compares actions of one router only', () => {
    const elsewhere = { ...action('/:id/c', 3, ['requireAuth']), group: 'src/other.ts#other' };
    expect(
      findMissingRoleChecks([action('/:id/a', 1, admin), action('/:id/b', 2, admin), elsewhere]),
    ).toEqual([]);
  });

  it('reports it as a warn-tier authz finding, titled for the missing role check', async () => {
    const routes = [
      action('/:id/a', 1, admin),
      action('/:id/b', 5, admin),
      action('/:id/c', 9, ['requireAuth']),
    ];
    const found = await routeFindings({
      routes,
      files: new Set(['src/users.ts']),
      analyzer: 'authz@0.0.0',
      normalize: (_file, range) => Promise.resolve('line ' + String(range.startLine)),
      ownerOf: () => ({ adapterId: 'js-ts', coverageTier: 3 as const }),
    });
    expect(
      found.map((f) => [f.evidence[0].ruleId, f.location.startLine, f.tier, f.scores.exposure]),
    ).toEqual([['authz.missing-role-check', 9, 'warn', 'authenticated']]);
    expect(validateFinding(found[0]).ok).toBe(true);
  });
});

describe('FR-AUTH-04: the finding', () => {
  const routes = [
    guarded('/users', 1),
    guarded('/users/:id', 5),
    route('/users/:id', [], { method: 'DELETE', startLine: 9, endLine: 9 }),
  ];
  const input = {
    routes,
    files: new Set(['src/users.ts']),
    analyzer: 'authz@0.0.0',
    normalize: (_file: string, range: { startLine: number }) =>
      Promise.resolve(`line ${String(range.startLine)} text`),
    ownerOf: () => ({ adapterId: 'js-ts', coverageTier: 3 as const }),
  };

  it('is a valid warn-tier authz finding on the registration line', async () => {
    const [finding, ...rest] = await routeFindings(input);
    expect(rest).toEqual([]);
    expect(validateFinding(finding).ok).toBe(true);
    expect(finding).toMatchObject({
      kind: 'authz',
      cwe: ['CWE-862'],
      tier: 'warn',
      location: { file: 'src/users.ts', startLine: 9, endLine: 9 },
      scores: { reachability: 'possibly_reachable', exposure: 'unauthenticated', risk: 85 },
      language: 'js-ts',
    });
    expect(JSON.stringify(finding?.evidence)).toContain('requireAuth');
  });

  it('keeps its fingerprint when the route moves, and changes it when the route is edited', async () => {
    const [before] = await routeFindings(input);
    const moved = routes.map((r) =>
      r.guards.length === 0 ? { ...r, startLine: 40, endLine: 40 } : r,
    );
    const same = await routeFindings({
      ...input,
      routes: moved,
      // The text of the registration line is the same wherever it is.
      normalize: () => Promise.resolve('line 9 text'),
    });
    expect(same[0]?.fingerprint).toBe(before?.fingerprint);
    const edited = await routeFindings({
      ...input,
      normalize: () => Promise.resolve('other text'),
    });
    expect(edited[0]?.fingerprint).not.toBe(before?.fingerprint);
  });

  it('drops routes in files outside the scope', async () => {
    expect(await routeFindings({ ...input, files: new Set() })).toEqual([]);
  });
});

describe('FR-AUTH-05: a route that lost a guard in a change', () => {
  // The registration line reads the same wherever it is.
  const fixed = (base: Route[], head: Route[]) => ({
    ...input(base, head),
    normalize: () => Promise.resolve('registration line'),
  });
  const was = route('/users/:id', ['requireAuth'], { method: 'DELETE', startLine: 9, endLine: 9 });
  const input = (base: Route[], head: Route[]) => ({
    routes: head,
    baseRoutes: base,
    files: new Set(['src/users.ts']),
    analyzer: 'authz@0.0.0',
    normalize: (_file: string, range: { startLine: number }) =>
      Promise.resolve(`line ${String(range.startLine)} text`),
    ownerOf: () => ({ adapterId: 'js-ts', coverageTier: 3 as const }),
  });

  it('flags the guard that is gone', () => {
    const now = { ...was, guards: [] };
    expect(
      findRemovedGuards([was], [now]).map((r) => [r.route.path, r.removed, r.madePublic]),
    ).toEqual([['/users/:id', ['requireAuth'], false]]);
  });

  it('flags a route made public, and a swapped guard, but not a new route or a kept guard', () => {
    const open = { ...was, guards: [], public: true };
    expect(findRemovedGuards([was], [open]).map((r) => r.madePublic)).toEqual([true]);
    expect(findRemovedGuards([was], [{ ...was, guards: ['requireAdmin'] }])).toHaveLength(1);
    expect(findRemovedGuards([], [{ ...was, guards: [] }])).toEqual([]);
    expect(findRemovedGuards([was], [{ ...was, startLine: 20, endLine: 20 }])).toEqual([]);
    expect(
      findRemovedGuards([{ ...was, guards: [] }], [{ ...was, public: true, guards: [] }]),
    ).toEqual([]);
  });

  it('reports it as a warn-tier finding, and not also as a missing guard', async () => {
    const siblings = [guarded('/users', 1), guarded('/users/:id', 5)];
    const now = { ...was, guards: [] };
    const found = await routeFindings(input([...siblings, was], [...siblings, now]));
    expect(
      found.map((f) => [f.evidence[0].ruleId, f.location.startLine, f.tier, f.scores.exposure]),
    ).toEqual([['authz.guard-removed', 9, 'warn', 'unauthenticated']]);
    expect(JSON.stringify(found[0]?.evidence)).toContain('requireAuth');
    expect(validateFinding(found[0]).ok).toBe(true);
  });

  it('scores a route that still has another guard as authenticated', async () => {
    const before = { ...was, guards: ['requireAdmin', 'requireAuth'] };
    const now = { ...was, guards: ['requireAuth'] };
    const [finding] = await routeFindings(input([before], [now]));
    expect(finding?.scores).toMatchObject({ exposure: 'authenticated', risk: 70 });
  });

  it('keeps the fingerprint when the route moves, and tells removed guards apart', async () => {
    const [a] = await routeFindings(fixed([was], [{ ...was, guards: [] }]));
    const [b] = await routeFindings(
      fixed([was], [{ ...was, guards: [], startLine: 30, endLine: 30 }]),
    );
    const [c] = await routeFindings(
      fixed([{ ...was, guards: ['other'] }], [{ ...was, guards: [] }]),
    );
    expect(b?.fingerprint).toBe(a?.fingerprint);
    expect(c?.fingerprint).not.toBe(a?.fingerprint);
  });
});
