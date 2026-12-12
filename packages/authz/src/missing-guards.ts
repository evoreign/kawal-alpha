import type { Route } from '@kawal/adapter-sdk';
import { compareStrings, computeFingerprint, cweDefaultBase, scoreRisk } from '@kawal/core';
import type { Finding, LineRange } from '@kawal/core';

import { findRemovedGuards, sameRoute } from './removed-guards.ts';

/** The rules behind these findings, recorded in their evidence and fingerprints. */
const MISSING_GUARD = 'authz.missing-guard';
const GUARD_REMOVED = 'authz.guard-removed';
const MISSING_ROLE = 'authz.missing-role-check';
const CWE = 'CWE-862';

/** At least this many other routes must share a guard before its absence on one route is odd. */
const MIN_SIBLINGS = 2;

/**
 * Routes meant to be open: the root page, signing in, health probes, webhooks, API docs. A path
 * segment that names one of these exempts the route, and it does not count as a sibling either.
 */
const OPEN_PATH =
  /^\/$|(?:^|\/):?(?:login|logout|signin|signup|sign-in|sign-up|register|health|healthz|ping|status|ready|live|metrics|public|callback|webhooks?|oauth|auth|token|refresh|forgot|reset|verify|docs|swagger|openapi)(?:\/|$)/i;

/**
 * Guards that decide what a caller may do (a role, a permission), as opposed to who they are.
 * Matched on the text of the guard, e.g. `requireRole('admin')`.
 */
const ROLE_GUARD = /role|admin|permission|scope|polic|rbac|acl|abilit|\bcan[A-Z(]/i;
/** Methods that change something. */
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** A path that acts on one thing: `/:id/retry`, `/:id/kyc/review` (a parameter, then one or more fixed words). */
const ACTION_PATH = /:\w+(?:\/[\w-]+)+\/?$/;

/** A route without any guard, next to siblings that all share some. */
export interface MissingGuard {
  readonly route: Route;
  /** The guards every other route in its group has, sorted. */
  readonly missing: readonly string[];
  /** How many other routes were compared. */
  readonly siblings: number;
  /** Set when the route has a login check but lacks the role check its sibling actions all have. */
  readonly roleCheck?: boolean;
}

/**
 * Finds routes that have no guard at all while every other route in their router or controller
 * shares one (FR-AUTH-04). Deliberately narrow, so a flag is worth a look:
 * - a group needs at least {@link MIN_SIBLINGS} other routes to compare with;
 * - routes marked public, or with an open-looking path (`/login`, `/health`, ...), are neither
 *   flagged nor compared with;
 * - a route that has a guard of its own is never flagged, even if it differs from its siblings'.
 */
export function findMissingGuards(routes: readonly Route[]): MissingGuard[] {
  const groups = new Map<string, Route[]>();
  for (const route of routes) {
    // A preflight (OPTIONS) or HEAD route carries no data and is open by design.
    if (
      !route.public &&
      !OPEN_PATH.test(route.path) &&
      !['OPTIONS', 'HEAD'].includes(route.method)
    ) {
      groups.set(route.group, [...(groups.get(route.group) ?? []), route]);
    }
  }
  const found: MissingGuard[] = [];
  for (const group of groups.values()) {
    for (const route of group) {
      const others = group.filter((other) => other !== route);
      if (route.guards.length > 0 || others.length < MIN_SIBLINGS) {
        continue;
      }
      const shared = (others[0]?.guards ?? []).filter((guard) =>
        others.every((other) => other.guards.includes(guard)),
      );
      if (shared.length > 0) {
        found.push({ route, missing: shared.toSorted(compareStrings), siblings: others.length });
      }
    }
  }
  return found.toSorted(
    (a, b) => compareStrings(a.route.file, b.route.file) || a.route.startLine - b.route.startLine,
  );
}

/**
 * Action routes (a POST, PUT, PATCH or DELETE on `/:id/<verb>`) that have no role or permission
 * check, while at least {@link MIN_SIBLINGS} other action routes in their router all have one
 * (FR-AUTH-04). It catches the route that was copied from an owner-only action and lost the
 * `requireRole(...)` line, which {@link findMissingGuards} cannot see because the route still has a
 * login check. Narrow on purpose: only actions are compared with actions, and a route that
 * already has any role-like guard is never flagged.
 */
export function findMissingRoleChecks(routes: readonly Route[]): MissingGuard[] {
  const groups = new Map<string, Route[]>();
  for (const route of routes) {
    if (
      !route.public &&
      MUTATING.has(route.method) &&
      ACTION_PATH.test(route.path) &&
      !OPEN_PATH.test(route.path)
    ) {
      groups.set(route.group, [...(groups.get(route.group) ?? []), route]);
    }
  }
  const found: MissingGuard[] = [];
  for (const group of groups.values()) {
    for (const route of group) {
      const others = group.filter((other) => other !== route);
      if (others.length < MIN_SIBLINGS || route.guards.some((guard) => ROLE_GUARD.test(guard))) {
        continue;
      }
      const roleGuards = others.map((other) =>
        other.guards.filter((guard) => ROLE_GUARD.test(guard)),
      );
      if (roleGuards.some((guards) => guards.length === 0)) {
        continue;
      }
      found.push({
        route,
        missing: [...new Set(roleGuards.flat())].toSorted(compareStrings),
        siblings: others.length,
        roleCheck: true,
      });
    }
  }
  return found.toSorted(
    (a, b) => compareStrings(a.route.file, b.route.file) || a.route.startLine - b.route.startLine,
  );
}

/** Everything {@link routeFindings} needs. */
export interface RouteFindingsInput {
  /** The routes of the files in scope. */
  readonly routes: readonly Route[];
  /** In a change: the routes of the same files at the merge base. Without them nothing is compared. */
  readonly baseRoutes?: readonly Route[];
  /** The files in scope; routes anywhere else are not reported. */
  readonly files: ReadonlySet<string>;
  /** Recorded in each finding's evidence, e.g. `authz@0.1.0`. */
  readonly analyzer: string;
  /** Normalized code of lines of a file in scope (the owning adapter's normalizer). */
  readonly normalize: (file: string, range: LineRange) => Promise<string>;
  readonly ownerOf: (file: string) => { adapterId: string; coverageTier: 1 | 2 | 3 } | undefined;
}

/**
 * Access-control findings (`kind: authz`, CWE-862), sorted by fingerprint:
 * - **Missing guard** (FR-AUTH-04): a route without the guard its siblings share.
 * - **Guard removed** (FR-AUTH-05, only with `baseRoutes`): a route that lost a guard it had at the
 *   merge base. It is the more specific finding, so a route reported for it is not also reported
 *   as missing a guard.
 * - **Fingerprint** (ARCHITECTURE §4.4): the rule, the normalized registration line (the call or
 *   decorator, not the handler body), and the router or controller. No line numbers, and editing
 *   the handler keeps the finding's identity.
 * - **Score** (ARCHITECTURE §6): the CWE default; the route is open to callers (`unauthenticated`
 *   exposure, or `authenticated` when another guard remains), but Kawal doesn't know the route is
 *   mounted, so reachability is `possibly_reachable`. The tier is held at `warn` (D2).
 */
export async function routeFindings(input: RouteFindingsInput): Promise<Finding[]> {
  return (await routeFindingsWithOrigin(input)).findings;
}

/** The findings of {@link routeFindings}, and which of them the merge base already had. */
export interface RouteFindingsOrigin {
  readonly findings: Finding[];
  /**
   * Fingerprints of the missing-guard and missing-role-check findings whose route already lacked
   * the same guards at the merge base (same router, method, path, and rule). Computed only with
   * `baseRoutes`; the caller decides whether to use it. With whole-repository routes (ADR-019),
   * siblings in untouched files are visible now, and a route that was already open at the merge
   * base must not look introduced by the change.
   */
  readonly preexisting: string[];
}

/** As {@link routeFindings}, and says which missing-guard findings were already there at the base. */
export async function routeFindingsWithOrigin(
  input: RouteFindingsInput,
): Promise<RouteFindingsOrigin> {
  const removed =
    input.baseRoutes === undefined ? [] : findRemovedGuards(input.baseRoutes, input.routes);
  const noGuard = findMissingGuards(input.routes);
  const missing = [
    ...noGuard,
    ...findMissingRoleChecks(input.routes).filter(
      (candidate) => !noGuard.some((m) => sameRoute(m.route, candidate.route)),
    ),
  ].filter((candidate) => !removed.some((r) => sameRoute(r.route, candidate.route)));
  const baseMissing = new Set<string>();
  if (input.baseRoutes !== undefined) {
    const baseNoGuard = findMissingGuards(input.baseRoutes);
    for (const m of baseNoGuard) {
      baseMissing.add(originKey(MISSING_GUARD, m.route));
    }
    for (const m of findMissingRoleChecks(input.baseRoutes)) {
      if (!baseNoGuard.some((n) => sameRoute(n.route, m.route))) {
        baseMissing.add(originKey(MISSING_ROLE, m.route));
      }
    }
  }
  const preexisting: string[] = [];
  const findings: Finding[] = [];
  for (const { route, removed: lost, madePublic } of removed) {
    const was = lost.length > 0 ? lost.join(', ') : 'a guard';
    const now =
      route.guards.length === 0
        ? ', so nothing checks who calls it now'
        : `; it still uses ${route.guards.join(', ')}`;
    findings.push(
      ...(await build(input, route, {
        ruleId: GUARD_REMOVED,
        title: madePublic ? 'Route made public' : 'Route lost a guard',
        source: lost.join(','),
        exposure: route.guards.length === 0 ? 'unauthenticated' : 'authenticated',
        message:
          `This ${route.method} route used to use ${was} and this change ${madePublic ? 'marks it public' : 'removes it'}${now}. ` +
          'If that is intended, ignore this finding with the reason; otherwise put the guard back.',
        data: { removed: [...lost], madePublic },
      })),
    );
  }
  for (const { route, missing: shared, siblings, roleCheck } of missing) {
    const before = findings.length;
    findings.push(
      ...(await build(
        input,
        route,
        roleCheck === true
          ? {
              ruleId: MISSING_ROLE,
              title: 'Action route without the role check its siblings use',
              source: '',
              exposure: 'authenticated',
              message:
                `This ${route.method} route needs a login but no role check, while the ${String(siblings)} other action routes next to it all check a role (${shared.join(', ')}). ` +
                'If any logged-in user may call it, ignore this finding with the reason; otherwise add the role or ownership check.',
              data: { missing: [...shared], siblings },
            }
          : {
              ruleId: MISSING_GUARD,
              title: 'Route without the guard its siblings use',
              source: '',
              exposure: 'unauthenticated',
              message:
                `This ${route.method} route has no access check, while the ${String(siblings)} other routes next to it all use ${shared.join(', ')}. ` +
                'If it is meant to be open, mark it public or move it elsewhere; otherwise add the guard.',
              data: { missing: [...shared], siblings },
            },
      )),
    );
    if (baseMissing.has(originKey(roleCheck === true ? MISSING_ROLE : MISSING_GUARD, route))) {
      preexisting.push(...findings.slice(before).map((f) => f.fingerprint));
    }
  }
  return {
    findings: findings.toSorted((a, b) => compareStrings(a.fingerprint, b.fingerprint)),
    preexisting: preexisting.toSorted(compareStrings),
  };
}

function originKey(ruleId: string, route: Route): string {
  return [ruleId, route.group, route.method, route.path].join('|');
}

interface Described {
  readonly ruleId: string;
  readonly title: string;
  /** Goes into the fingerprint with the registration line. */
  readonly source: string;
  readonly exposure: 'unauthenticated' | 'authenticated';
  readonly message: string;
  readonly data: Record<string, string | number | boolean | string[]>;
}

async function build(
  input: RouteFindingsInput,
  route: Route,
  described: Described,
): Promise<Finding[]> {
  if (!input.files.has(route.file)) {
    return [];
  }
  const line = { startLine: route.startLine, endLine: route.startLine };
  const fingerprint = computeFingerprint({
    kind: 'authz',
    ruleId: described.ruleId,
    normalizedSource: described.source,
    normalizedSink: await input.normalize(route.file, line),
    sinkSymbol: route.group,
  });
  const scored = scoreRisk({
    base: cweDefaultBase([CWE]) ?? 5,
    reachability: 'possibly_reachable',
    exposure: described.exposure,
  });
  const { risk, terms } = scored;
  // D2 (owner decision): a missing login check stays a warning. B8 raised `possibly_reachable` to -5,
  // which would push an open route to 85, so the tier is held at `warn` here; the risk stays honest.
  const tier = scored.tier === 'block' ? 'warn' : scored.tier;
  const owner = input.ownerOf(route.file);
  return [
    {
      id: `authz-${fingerprint.slice(0, 16)}`,
      fingerprint,
      kind: 'authz',
      ...(owner === undefined ? {} : { language: owner.adapterId }),
      coverageTier: owner?.coverageTier ?? 3,
      title: described.title,
      cwe: [CWE],
      location: { file: route.file, ...line },
      evidence: [
        {
          analyzer: input.analyzer,
          ruleId: described.ruleId,
          data: {
            message: described.message.slice(0, 1000),
            method: route.method,
            path: route.path.slice(0, 200),
            ...described.data,
          },
        },
      ],
      scores: {
        reachability: 'possibly_reachable',
        exposure: described.exposure,
        risk,
        inputs: { ...terms, severitySource: `cwe:${CWE}` },
      },
      decisions: [],
      tier,
      // A local full scan has no pull request: everything found is already in the code.
      status: 'baseline',
      introducedBy: 'base',
    },
  ];
}
