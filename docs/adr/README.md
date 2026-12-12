# Architecture Decision Records

An ADR records one significant decision: its context, the options considered (with evidence), the
choice, and its consequences. ARCHITECTURE.md describes the current design; ADRs explain why it
is that way.

## Index

Every ADR number referenced anywhere must appear in this table (`pnpm check:repo`).

| ADR     | Title                                                                                                                                                         | Source            | Status                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ----------------------------------------- |
| ADR-001 | Fact model and IR; canonical symbol IDs per language                                                                                                          | Research track R1 | Planned (before M2)                       |
| ADR-002 | Call-graph strategy per language; unresolved-call confidence                                                                                                  | Research track R2 | Planned (before M2)                       |
| ADR-003 | Taint engine and summary format                                                                                                                               | Research track R3 | Planned (before M3)                       |
| ADR-004 | Incremental strategy and cache invalidation                                                                                                                   | Research track R4 | Planned (before M2)                       |
| ADR-005 | Chaining engine, rule format, capability vocabulary v1                                                                                                        | Research track R5 | Planned (before M4)                       |
| ADR-006 | Vulnerable-symbol derivation and confidence model                                                                                                             | Research track R6 | Planned (before M5)                       |
| ADR-007 | Constraint facts and per-language extraction                                                                                                                  | Research track R7 | Planned (before M3)                       |
| ADR-008 | Evaluation protocol per tier and language                                                                                                                     | Research track R8 | Planned (before the first evaluation run) |
| ADR-009 | Sandbox runtime for Kawal Cloud (gVisor vs microVM)                                                                                                           | Engineering       | Planned (before M6a)                      |
| ADR-010 | Job queue (pg-boss vs graphile-worker)                                                                                                                        | Engineering       | Planned (before M6a)                      |
| ADR-011 | Repository structure, toolchain, and AI-agent instructions                                          | Engineering       | Accepted (2026-10-17)                     |
| ADR-012 | Tier 3 code rules run as a language-neutral analyzer in the analyze image                                      | Engineering       | Accepted (2026-10-17)                     |
| ADR-013 | Railway Sandboxes as the analyze-stage sandbox on Railway, with cost levers for frequent pushes         | Engineering       | Accepted (2026-10-18)                     |
| ADR-014 | A call graph built without types, where a missing edge means unknown                                  | Engineering       | Accepted (2026-11-03)                     |
| ADR-015 | Taint across files, by summarizing functions with Opengrep and joining them to the call graph        | Engineering       | Accepted (2026-11-03)                     |
| ADR-016 | The AI review lane: model calls in the control plane, over a context bundle built in the sandbox                             | Engineering       | Accepted (2026-11-05)                     |
| ADR-017 | Lines with a secret are redacted before the model sees a file; the rest of the file is still reviewed | Engineering       | Accepted (2026-11-05)                     |
| ADR-019 | A pull-request scan reads the whole repository's structure, and reports only on the change                   | Engineering       | Accepted (2026-11-14)                     |
| ADR-020 | A base-commit result cache that no pull request can write                                                             | Engineering       | Proposed, parked 2026-12-10               |

Research tracks are defined in RESEARCH.md; milestones in
ROADMAP.md.

## Process

1. Copy TEMPLATE.md to `ADR-NNN-<kebab-title>.md`, using the number from the
   index (or the next free number for a new decision), and add or update its row in the index.
2. Status starts as `Proposed`. Research ADRs need numbers from at least one prototype on Kawal's
   fixtures before they can be accepted (RESEARCH.md, "Research process").
3. Once accepted, update ARCHITECTURE.md (and any affected conventions or AGENTS.md) in the same
   change.
4. Never edit the decision of an accepted ADR. To change it, write a new ADR that supersedes it,
   and set the old one's status to `Superseded by ADR-NNN`.
5. Record rejected options and why. They are as valuable as the choice.
