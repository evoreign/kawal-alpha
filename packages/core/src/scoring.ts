import type { Finding } from './generated/finding.ts';

type Scores = Finding['scores'];
type Tier = Finding['tier'];

// Maps, not object literals: a vector comes from advisory data, and an object lookup of a value
// like "constructor" or "__proto__" would return an inherited member instead of undefined.
const AV: ReadonlyMap<string, number> = new Map([
  ['N', 0.85],
  ['A', 0.62],
  ['L', 0.55],
  ['P', 0.2],
]);
const AC: ReadonlyMap<string, number> = new Map([
  ['L', 0.77],
  ['H', 0.44],
]);
const UI: ReadonlyMap<string, number> = new Map([
  ['N', 0.85],
  ['R', 0.62],
]);
const CIA: ReadonlyMap<string, number> = new Map([
  ['H', 0.56],
  ['L', 0.22],
  ['N', 0],
]);
const METRICS = ['AV', 'AC', 'PR', 'UI', 'S', 'C', 'I', 'A'] as const;

/**
 * The CVSS v3.1 base score of a vector such as `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H`,
 * computed with the formulas of the FIRST specification (section 7.1), including its "Roundup".
 * Returns undefined for a malformed vector; extra temporal or environmental metrics are ignored.
 */
export function cvss31BaseScore(vector: string): number | undefined {
  const parts = vector.split('/');
  if (parts[0] !== 'CVSS:3.1' && parts[0] !== 'CVSS:3.0') {
    return undefined;
  }
  const metrics = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const [key, value] = part.split(':');
    if (key === undefined || value === undefined || metrics.has(key)) {
      return undefined;
    }
    metrics.set(key, value);
  }
  if (!METRICS.every((metric) => metrics.has(metric))) {
    return undefined;
  }
  const scope = metrics.get('S');
  const changed = scope === 'C';
  const av = AV.get(metrics.get('AV') ?? '');
  const ac = AC.get(metrics.get('AC') ?? '');
  const ui = UI.get(metrics.get('UI') ?? '');
  const pr = privileges(metrics.get('PR') ?? '', changed);
  const [c, i, a] = (['C', 'I', 'A'] as const).map((m) => CIA.get(metrics.get(m) ?? ''));
  if (
    (scope !== 'U' && scope !== 'C') ||
    [av, ac, ui, pr, c, i, a].some((value) => value === undefined)
  ) {
    return undefined;
  }
  const iss = 1 - (1 - (c ?? 0)) * (1 - (i ?? 0)) * (1 - (a ?? 0));
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  const exploitability = 8.22 * (av ?? 0) * (ac ?? 0) * (pr ?? 0) * (ui ?? 0);
  if (impact <= 0) {
    return 0;
  }
  const score = roundup(Math.min((changed ? 1.08 : 1) * (impact + exploitability), 10));
  // Every input is a known constant, so this always holds; it keeps a NaN out of any score.
  return Number.isFinite(score) ? score : undefined;
}

function privileges(value: string, scopeChanged: boolean): number | undefined {
  switch (value) {
    case 'N':
      return 0.85;
    case 'L':
      return scopeChanged ? 0.68 : 0.62;
    case 'H':
      return scopeChanged ? 0.5 : 0.27;
    default:
      return undefined;
  }
}

/** CVSS v3.1 Roundup (Appendix A): the smallest one-decimal number >= x, without float drift. */
function roundup(x: number): number {
  const scaled = Math.round(x * 100_000);
  return scaled % 10_000 === 0 ? scaled / 100_000 : (Math.floor(scaled / 10_000) + 1) / 10;
}

/** What the risk formula takes (ARCHITECTURE §6). Unknown inputs count as "unknown". */
export interface RiskInputs {
  /** Severity on CVSS's 0–10 scale: a CVSS base score, or a stand-in when only a rating exists. */
  readonly base: number;
  readonly kev?: boolean;
  readonly epss?: number;
  /**
   * Whether vulnerable code can be reached. `not_applicable` is for findings where reachability
   * doesn't matter, such as a leaked secret, which is dangerous whether or not the code runs.
   */
  readonly reachability?: NonNullable<Scores['reachability']> | 'not_applicable';
  readonly exposure?: NonNullable<Scores['exposure']>;
  readonly chainFromUnauthenticated?: boolean;
  /** Exploit points already worked out (from KEV and EPSS), used instead of `kev` and `epss`. */
  readonly exploitPoints?: number;
}

const REACH: Readonly<Record<NonNullable<RiskInputs['reachability']>, number>> = {
  not_applicable: 0,
  reachable: 0,
  possibly_reachable: -5, // B8: knowing the app calls the function must not score below "unknown" (-10)
  unknown: -10,
  unreachable: -60,
};
const EXPOSURE: Readonly<Record<NonNullable<Scores['exposure']>, number>> = {
  unauthenticated: 15,
  authenticated: 0,
  admin: -10,
  internal: -20,
  unknown: 0,
};

/**
 * The deterministic risk score (ARCHITECTURE §6) and the default gate tier: `block` from 80,
 * `warn` from 50, else `info`. Every term is recorded in `inputs` so a score can be explained.
 * Gate expressions from `.kawal.yml` come later; these are the documented defaults.
 */
export function scoreRisk(inputs: RiskInputs): {
  risk: number;
  tier: Tier;
  terms: Record<string, number>;
} {
  const reachability = inputs.reachability ?? 'unknown';
  const exposure = inputs.exposure ?? 'unknown';
  const epss = inputs.epss ?? 0;
  const terms = {
    base: Math.round(inputs.base * 10),
    exploit:
      inputs.exploitPoints ?? (inputs.kev === true ? 25 : epss >= 0.1 ? 15 : epss >= 0.01 ? 5 : 0),
    reach: REACH[reachability],
    exposure: EXPOSURE[exposure],
    chain: inputs.chainFromUnauthenticated === true ? 20 : 0,
  };
  const sum = terms.base + terms.exploit + terms.reach + terms.exposure + terms.chain;
  const risk = Math.min(100, Math.max(0, sum));
  return { risk, tier: risk >= 80 ? 'block' : risk >= 50 ? 'warn' : 'info', terms };
}

/**
 * Default severities on CVSS's 0–10 scale for findings that have no CVSS score of their own
 * (ARCHITECTURE §6, "non-CVE findings: CWE default table"). Grows with each analyzer.
 */
const CWE_DEFAULT_BASE: ReadonlyMap<string, number> = new Map([
  // Use of hard-coded credentials: a working secret in the code is usually high impact, but it is
  // unverified (Kawal doesn't test secrets against live services).
  ['CWE-798', 7.5],
  // Code weaknesses: CVSS v3.1 for a typical instance behind a login (PR:L). Whether an endpoint
  // is open to anyone isn't known before Tier 1, and the exposure term raises the risk when it is.
  // SQL injection: AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H.
  ['CWE-89', 8.8],
  // OS command injection: AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H.
  ['CWE-78', 8.8],
  // Path traversal, reading files: AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N.
  ['CWE-22', 6.5],
  // Server-side request forgery, reaching internal services: AV:N/AC:L/PR:L/UI:N/S:C/C:H/I:N/A:N.
  ['CWE-918', 7.7],
  // Unsafe deserialization, running code: AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H.
  ['CWE-502', 8.8],
  // Improper access control, data readable by anyone (a public bucket): AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N.
  ['CWE-284', 7.5],
  // Code injection (eval of request input) and template injection run attacker code:
  // AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H.
  ['CWE-95', 8.8],
  ['CWE-1336', 8.8],
  // NoSQL injection, reading or changing records: AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:N.
  ['CWE-943', 8.1],
  // Prototype pollution, changing every object in the process: AV:N/AC:L/PR:L/UI:N/S:U/C:L/I:H/A:L.
  ['CWE-1321', 7.3],
  // Reflected XSS and open redirect need the victim to follow a link: AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N.
  ['CWE-79', 6.1],
  ['CWE-601', 6.1],
  // Disabled certificate checks, a person-in-the-middle: AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:H/A:N.
  ['CWE-295', 7.4],
  // CORS that lets any site call with credentials: AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:L/A:N.
  ['CWE-942', 6.5],
  // Weak password hashing and predictable tokens help an attacker who already has something
  // (a leaked table, a few earlier tokens), so they score lower.
  ['CWE-328', 6.5],
  // The Flask debugger runs Python code for anyone who can reach it: AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H
  // when reachable; scored lower here because the debugger is often off or firewalled.
  ['CWE-489', 7],
  ['CWE-338', 5.9],
  // Missing authorization, a route anyone can call: AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N.
  ['CWE-862', 7.5],
]);

/** The highest default severity among `cwes`, or undefined if none has a default. */
export function cweDefaultBase(cwes: readonly string[]): number | undefined {
  const bases = cwes.flatMap((cwe) => {
    const base = CWE_DEFAULT_BASE.get(cwe);
    return base === undefined ? [] : [base];
  });
  return bases.length === 0 ? undefined : Math.max(...bases);
}
