import type { Route } from '@kawal/adapter-sdk';
import { compareStrings } from '@kawal/core';

/** A route that had a guard at the merge base and no longer has it. */
export interface RemovedGuard {
  /** The route as it is now. */
  readonly route: Route;
  /** Guards the route had before and has lost, sorted. */
  readonly removed: readonly string[];
  /** The route was marked public in this change. */
  readonly madePublic: boolean;
}

/** Whether two routes are the same route across a change: same router, method, and path. */
export function sameRoute(a: Route, b: Route): boolean {
  return a.group === b.group && a.method === b.method && a.path === b.path;
}

/**
 * Routes of a change that lost a guard they had at the merge base (FR-AUTH-05): a guard that no
 * longer applies, or the route marked public. A route that is new, deleted, or moved to another
 * file is not followed (it has no counterpart). A renamed guard counts as lost: the change
 * replaced one check with another and a reviewer should look. Sorted by file and line.
 */
export function findRemovedGuards(base: readonly Route[], head: readonly Route[]): RemovedGuard[] {
  const found: RemovedGuard[] = [];
  for (const route of head) {
    const before = base.find((candidate) => sameRoute(candidate, route));
    if (before === undefined) {
      continue;
    }
    const removed = before.guards.filter((guard) => !route.guards.includes(guard));
    const madePublic = route.public && !before.public;
    if (removed.length > 0 || (madePublic && before.guards.length > 0)) {
      found.push({ route, removed: removed.toSorted(compareStrings), madePublic });
    }
  }
  return found.toSorted(
    (a, b) => compareStrings(a.route.file, b.route.file) || a.route.startLine - b.route.startLine,
  );
}
