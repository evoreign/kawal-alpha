import type { ServiceState } from '@kawal/state';

import type { ScanOutcome } from './scan.ts';

/**
 * Scans a pull request with the repository's ignores, except that someone who contributed to a
 * pull request can't clear a blocker of it (B7, FR-PR-10).
 *
 * The rule: an ignore made by a contributor (the opener, a pusher, an author or committer of a
 * commit) applies on that pull request only while the finding is not `block`. Without it, a
 * contributor could ignore a finding while it was a warning and keep the ignore after it became a
 * blocker, or ignore it from another pull request where they were a maintainer.
 *
 * An ignored finding loses its tier (`info`), so the tier is only known from a scan without the
 * contributors' ignores. The common case, no contributor with ignores, costs one scan. Otherwise it
 * costs one scan, and a second only when some of those findings are not blocking and must be
 * ignored after all.
 */
export async function scanHonoringAuthorRule(input: {
  readonly state: ServiceState;
  readonly repositoryId: number;
  /** Everyone who contributed to the pull request, in lower case (`contributorsOf`). */
  readonly contributors: ReadonlySet<string>;
  /** Scans with exactly these fingerprints ignored. */
  readonly scan: (ignored: readonly string[]) => Promise<ScanOutcome>;
}): Promise<ScanOutcome> {
  const { state, repositoryId, contributors } = input;
  const all = state.ignoredFingerprints(repositoryId);
  // An explicit un-ignore wins over an older ignore that matches through an alias (I2, I3).
  const notIgnored = state
    .explicitlyUnignored(repositoryId)
    .map((fingerprint) => `!${fingerprint}`);
  const scan = (ignored: readonly string[]) => input.scan([...ignored, ...notIgnored]);
  const own = new Set(state.ignoredFingerprintsBy(repositoryId, [...contributors]));
  if (own.size === 0) {
    return scan(all);
  }
  const others = all.filter((fingerprint) => !own.has(fingerprint));
  const first = await scan(others);
  const apply = first.result.findings
    .filter((finding) => own.has(finding.fingerprint) && finding.tier !== 'block')
    .map((finding) => finding.fingerprint);
  return apply.length === 0 ? first : scan([...others, ...apply].toSorted());
}
