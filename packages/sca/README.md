# @kawal/sca

Language-neutral dependency vulnerability matching: resolved packages against the advisory
snapshot, as scored findings.

|           |                                                              |
| --------- | ------------------------------------------------------------ |
| Location  | `packages/sca`                                               |
| Kind      | package                                                      |
| Status    | In progress (M1): matching, alias merging, scoring done      |
| Milestone | M1 (version matching, EPSS/KEV); reachability (Tier 2) in M2 |

## Requirements covered

| ID         | Status  | Tests                                                                  |
| ---------- | ------- | ---------------------------------------------------------------------- |
| FR-SCA-02  | Partial | `src/match.test.ts`; `apps/cli/test/fixtures.test.ts` (fixture recall) |
| FR-PRIO-01 | Partial | `src/match.test.ts` (CVSS v3.1 base, unknown reachability)             |
| FR-PRIO-04 | Done    | `src/match.test.ts` (KEV and EPSS raise the risk of a finding)         |

## Public API

- `findDependencyVulnerabilities(input)`, `DependencyScanInput`: for each resolved dependency, the
  advisories whose ranges include its version (OSV rules, with the adapter's version order for
  `ECOSYSTEM` ranges), as findings sorted by fingerprint:
  - **One finding per issue.** Advisories sharing an ID or alias (a GHSA and a PYSEC entry for one
    CVE) are merged; the finding lists every ID. The CVE, when there is one, names the issue.
  - **One finding per package and issue.** A package found at several places (two lockfile
    entries) is reported once, with the other places in the evidence (`otherLocations`). The
    reported place is a direct declaration if there is one, then the smallest file and line, so
    the result doesn't depend on the order of the input.
  - **Fingerprint** from ecosystem, package, and issue ID (ARCHITECTURE §4.4), never the version or
    line, so a version bump that is still vulnerable keeps its thread.
  - **Score** (ARCHITECTURE §6) from the highest CVSS v3.x base score in the group; without one,
    the source's rating stands in (low 3, moderate 5, high 7.5, critical 9.5), else 5. Reachability
    is `unknown` (−10) here; `@kawal/reachability` re-scores it later in the scan when a call graph
    shows a route reaching the vulnerable function. Exposure is `unknown`, or `internal` (−20) for a
    dependency that only development dependencies lead to (`scope: dev`), since it is never shipped. The score inputs record which source was used. KEV and EPSS
    (FR-PRIO-04) come from the snapshot for every CVE among the issue's IDs: in KEV if any CVE is,
    with the highest EPSS score. They add the exploit term (KEV +25, EPSS ≥ 0.1 +15, ≥ 0.01 +5) and
    appear as `scores.kev` and `scores.epss`, which gate rules read as `sca.kev` and `sca.epss`.
    With an older snapshot that has no exploit data, neither field is set.
  - **Evidence**: package, version, ecosystem, direct or not, how it is pulled in (`scope`, and `via`,
    the chain of package names from the declared dependency, when the adapter knows them), versions
    that fix it, and the advisory snapshot ID.
  - Status `baseline` and `introducedBy: base`: a local full scan has no pull request.

## Dependencies

- `@kawal/adapter-sdk`: the `ResolvedDependency` and `VersionOrder` types.
- `@kawal/advisories`: the advisory index and OSV range evaluation.
- `@kawal/core`: fingerprints, CVSS and risk scoring, the Finding type.
