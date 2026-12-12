# @kawal/review-input

Builds the model's input for a pull request in the sandbox: the diff and the changed files, cleaned, numbered and split into risk-ordered chunks.

|           |                                                                           |
| --------- | ------------------------------------------------------------------------- |
| Location  | `packages/review-input`                                                   |
| Kind      | package                                                                   |
| Status    | In progress                                                               |
| Milestone | AI lane, model-free part (ADR-016, proposed); no roadmap milestone number |

## Requirements covered

| ID       | Status                                                                            | Tests                                                                                                   |
| -------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| FR-AI-04 | Done (builder, validator, CLI flag; each chunk lists the other changed files)     | `src/build.test.ts`, `apps/cli/test/review-input.test.ts`                                               |
| FR-AI-06 | Done (chunks and named gaps)                                                      | `src/build.test.ts`                                                                                     |
| FR-AI-15 | Done (context builder; on only with the v2 template and `KAWAL_AI_CONTEXT`)       | `src/context.test.ts`, `apps/cli/test/review-context.test.ts`, `packages/decision/src/decision.test.ts` |
| FR-AI-17 | Done (`statedIntent`: the pull request title and body, cleaned, redacted, capped) | `packages/decision/src/intent.test.ts`                                                                  |
| SEC-04   | Hidden characters and secret lines kept out of the model input (attack cases)     | `apps/control/src/ai-attacks.test.ts`                                                                   |

The requirements are proposed by ADR-016 (PRD §4.22) and the lane stays off until the owner accepts the ADR. This package calls no model and touches no network.

## Public API

- `buildReviewInput(options)` (options: `diff`, `files`, `risk`, `secrets`, `skip`, `limits`): turns a pull request (its diff, the changed files that exist at the head, a risk score per path, the places of secret findings) into `ReviewInput`: chunks of whole files, highest risk first, each file in full with line numbers next to its diff section; hidden characters removed; lines with a secret replaced by `[secret redacted]` in the file and the diff (the rest of the file is still reviewed, ADR-017), `.env`-like files left out; a large file shown by its diff only; files that did not fit named in `notReviewed` (never cut silently).
- `DEFAULT_LIMITS`: 80 KB per file, about 150,000 characters per chunk, at most 6 chunks. Configuration may lower them.
- `parseReviewInput(data, limits?)`: what the control plane runs on the file the sandbox wrote: the shape, the limits (chunk count, text size, whatever `chars` claims) and that no hidden character survived. Returns `undefined` when anything is wrong; the lane then ends with a reason.
- `addedLines(diff)`: the new-side line numbers of the lines a unified diff adds, per file. Inline comments and check annotations can only be placed on those lines (FR-AI-07).
- `splitDiff(diff)`: one section per file of a unified diff, named by the path after the change; binary sections are dropped.
- The context builder (FR-AI-15), all pure: `findRemovedChecks(diff)` (removed lines with a condition, a clamp, a `throw`, an access check or a validation call and no counterpart among the added lines), `changedIdentifiers(diff)`, `isDocPath`, `symbolsOf` and `selectDocs` (the paragraphs of documentation that name what changed, 6 KB), `changedFunctions`, `planCode` and `cutCode` (unchanged callers first, then callees that hold a rule, whole short functions or their first 40 lines, 8 KB), and `contextBlocks(kinds, diff, context)` (the typed blocks of the chosen kinds, 16 KB at most). The stage (`apps/cli/src/review-context.ts`) reads the files, scans exactly the files the choice uses for secrets, hides their secret lines and calls these again on the safe text; the result travels as `ReviewInput.context` and `parseReviewInput` checks it.
- `statedIntent(title, body)` (FR-AI-17): hidden characters and HTML comments removed, lines that look like a credential replaced by the placeholder (`redactSecretLines`, by pattern: the control plane has no secrets scanner), the title one line of 200 characters, the whole at most 2 KB. Still untrusted: the prompt builder fences it.
- `withOtherFiles(chunks, notReviewed, diffOnly)` and `MAX_OTHER_FILES` (200): the builder gives every chunk `otherFiles` (paths only, sorted, each marked `other_chunk`, `diff_only` or `not_reviewed`, never the chunk's own files) and `otherFilesMore` (how many were cut), so a chunk's prompt can say a file in another chunk is part of the same change. The validator checks the status, the limit and that no path holds a hidden character or line break.
- Types `ChangedFile`, `Limits`, `NotReviewedReason`, `OtherFile`, `OtherFileStatus`, `ReviewChunk`, `ReviewedFile`, `ReviewInput`, `ReviewInputOptions`, `DiffSection`.

## Dependencies

`@kawal/core` for the hidden-character stripper (also used by the validator), line-ending normalizer and sort comparators. The package never names a language: which paths to skip (lock files, generated code) is passed in by the caller.
