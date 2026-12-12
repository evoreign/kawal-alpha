# @kawal/report

Pure rendering of a scan result into text for people and their AI assistants. No I/O, no clock (the caller passes the time), no model.

|           |                                                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Location  | `packages/report`                                                                                                                  |
| Kind      | package                                                                                                                            |
| Status    | In progress (level-2 review report, level-3 audit report, and status line; check and comment rendering is still in `apps/control`) |
| Milestone | AI-lane groundwork (Phase 1d, 1f); no roadmap milestone number                                                                     |

## Requirements covered

| ID        | Status                                                                      | Tests                                                                            |
| --------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| FR-RPT-01 | Done                                                                        | `review.test.ts`, `apps/cli/src/cli.test.ts`, `apps/control/src/summary.test.ts` |
| FR-RPT-02 | Done                                                                        | `review.test.ts`, `packages/core/src/hidden-text.test.ts`                        |
| FR-RPT-03 | Done                                                                        | `review.test.ts`                                                                 |
| FR-RPT-04 | Done                                                                        | `review.test.ts`, `apps/control/src/summary.test.ts`                             |
| FR-RPT-05 | Done                                                                        | `audit.test.ts`, `apps/cli/src/cli.test.ts` (`kawal report --verbose`)           |
| SEC-05    | `inline()` leaves no live link, image, reference, autolink, HTML or mention | `review.test.ts`, `apps/control/src/ai-attacks.test.ts`                          |
| FR-AI-08  | Done (renderer; no per-PR audit report is produced yet)                     | `ai-calls.test.ts`                                                               |

## Public API

- `renderReview(input)`, `ReviewInput`, `Review`: the copy-paste review report (`markdown`) and what was cut to fit (`cut`).
- `renderAiSection(input)`, `AiSectionInput`, `AiItemView`: the AI part of the review (ADR-016): every item tagged `[LLM]` or `[static + LLM confirmed]` with its line and quoted code, the items left out, and the files the AI did not read or read as a diff only. Model and repository text goes through `inline` (prose) or `code` (inline code spans that keep the text exactly, with a backtick fence longer than any run inside); the item list sits under a `[!NOTE]` callout; an empty list says the AI reported nothing, never that the code is clean (`ai-section.test.ts`, FR-AI-02, SEC-15).
- `renderAudit(input)`, `AuditInput`: the verbose audit report (level 3, FR-RPT-05). It lists what the scan result holds; the reasons maintainers gave for ignoring a finding live in the service state, not the scan result, so they are not in it yet, and per-stage timings are not recorded in the result.
- `statusLine(status)`, `ReviewStatus`: the fixed status text for a review state (`ReviewStatus`).
- `inline(text, max)`: makes repository text safe for one line of Markdown. `fenced(content)`: a code block whose fence outgrows any backtick run.
- `DEFAULT_MAX_CHARS` (60,000).

## Safety rules

Repository text (titles, paths, names, messages) is hostile. `inline` removes hidden characters (`stripHiddenChars` from `@kawal/core`), turns `<`, `>`, `&` into entities, turns backticks into quotes, and wraps `@mentions` in backticks. A secret finding is described by title and place only; nothing from its evidence is printed. The summary comment marks where the report starts (`<!-- kawal:report -->`) so the checkbox reader ignores everything after it.

## Dependencies

- `@kawal/core`: types, `compareStrings`, `stripHiddenChars`.
- `@kawal/facts-diff`: `reachedFrom`, to name the route that reaches a finding.
