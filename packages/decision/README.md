# @kawal/decision

The AI review lane (ADR-016, accepted): prompt builder, reply parser, mechanical checks, budget, a provider interface with an OpenRouter provider and a fake one, and the runner that reviews one chunk. Also the decision layer (ARCHITECTURE §11): `DecisionProvider` with a rule and a Jev implementation, the size gate, and Jev's shadow questions. **No network I/O happens here and the package never sees the provider key.**

|           |                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------- |
| Location  | `packages/decision`                                                                               |
| Kind      | package                                                                                           |
| Status    | Built behind a switch: `apps/control` supplies the transport and runs the job (`src/ai-queue.ts`) |
| Milestone | AI lane (ADR-016); no roadmap milestone number                                                    |

## Requirements covered

| ID        | Status                                                                                                  | Tests                                                         |
| --------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| FR-AI-03  | Done (failures are values, never thrown)                                                                | `src/review.test.ts`                                          |
| FR-AI-05  | Done (prompt builder; opt-in `review-v2`: data first, cache marker)                                     | `src/decision.test.ts`                                        |
| FR-AI-06  | Done (budget check, cache key, cache use)                                                               | `src/decision.test.ts`, `src/review.test.ts`                  |
| FR-AI-07  | Done (reply parser, mechanical checks, one retry)                                                       | `src/decision.test.ts`, `src/review.test.ts`                  |
| FR-AI-08  | Done (a call record per call, no prompt kept)                                                           | `src/review.test.ts`                                          |
| FR-AI-09  | Done (provider interface, OpenRouter, fake)                                                             | `src/review.test.ts`                                          |
| FR-AI-16  | Done (extra pass `lens`/`rescue`, depth gate; off by default)                                           | `src/pass.test.ts`, `apps/control/src/ai-review.test.ts`      |
| FR-AI-17  | Done (stated intent block in the v2 prompt; off by default)                                             | `src/intent.test.ts`, `apps/control/src/ai-review.test.ts`    |
| FR-AI-19  | Done (`matchDismissed`, `claimSimilarity` in `similar.ts`; `checkItems` hides restated dismissed items) | `src/similar.test.ts`                                         |
| FR-AI-18  | Done (review memory: `selectMemory`, `memoryText`; off by default)                                      | `src/memory.test.ts`, `apps/control/src/ai-review.test.ts`    |
| FR-DEC-07 | Done (`DecisionProvider`, `createRuleProvider`, `createJevProvider`)                                    | `src/decide.test.ts`                                          |
| FR-DEC-08 | Done (`decisionCacheKey`; the cache itself is in `apps/control`)                                        | `src/decide.test.ts`                                          |
| FR-DEC-11 | Done (shadow request, rules, ordering, log line)                                                        | `src/decide.test.ts`                                          |
| FR-DEC-12 | Done (`orderBy`, `gateOr`)                                                                              | `src/decide.test.ts`                                          |
| FR-DEC-13 | Done (`codeLinesChanged`, `p75`, `sizeGate`)                                                            | `src/decide.test.ts`                                          |
| FR-DEC-14 | Done (`createClairicExtractor`, `parseFacts`, `buildOrderRequest(items, facts)`)                        | `src/clairic.test.ts`                                         |
| SEC-04    | Partly (text fenced as data in any case or spacing; red-team cases in `fixtures/attacks/ai-review/`)    | `src/decision.test.ts`, `apps/control/src/ai-attacks.test.ts` |

The requirements are in PRD §4.22. `createOpenRouterProvider` takes a `Transport` function, which `apps/control` supplies and which adds the key, the base URL and the timeout (SEC-12; the determinism rule bans `fetch` in `packages/`). The control-plane job that uses all this is in `apps/control` (see its README, "The AI review").

## Public API

- `buildLanePrompt(lane, chunk)`: when the chunk carries `otherFiles`, the prompt also holds a fenced `<other_files>` block (paths only, sorted, at most 200 and "... and N more"; files shown by diff only or left out are marked) with a notice that these files belong to the same pull request and are reviewed separately, so the model must not report them as missing; the template set gets `+files`, and the prompt hash differs only for such chunks. The prompt for one lane (`security`, `logic` or `combined`) and one `ReviewChunk`, with its SHA-256 and the template set (`review-v1`). A pure function; repository text sits in fenced blocks that cannot be closed from inside, after a notice that it is data.
- `parseLaneReply(reply)`: reads the model's JSON array of `{file, line, quote, problem}`; counts elements that do not fit; an unreadable or oversized reply is `ok: false` with a message for one retry. `MAX_REPLY_CHARS`, `MAX_ITEMS_PER_CALL`.
- `checkItems(input)`: the mechanical checks: the file must be a changed file, the quote must be in it and decides the line, an invented quote is dropped, lanes are merged at the same place, an item at a static finding is `static_llm_confirmed`, inline comments only on changed lines, items ordered and limited with the rest counted. Returns `ReviewItem`s with a stable `AI-` id, the `dropped` items with reasons, and `omitted`.
- `estimateCostUsd`, `admit`, `DEFAULT_CAPS`: the spend check before a call (per pull request, per month; the figures are fuses against a runaway, not budgets); `cacheKey`: prompt hash, pinned model version and template set.
- `ModelFailure` (`rate_limited`, `out_of_credits`, `unauthorized`, `timeout`, `unreachable`, `provider_error`; a failed `ModelResult` also carries the HTTP `status`, the provider's short `message` and a `retryAfterSeconds` hint), `CallFailure`.
- `ReviewProvider` (one method, `complete`, which never throws: a failure is a value), `createOpenRouterProvider(transport)` (chat completions, temperature 0, one user message), `createFakeProvider(script)` and `fakeReply` for tests.
- `reviewChunk(options)`: reviews one chunk, one call per lane side by side. It admits each call against the budget (the lanes' estimates added together), answers from an `AnswerCache` when the same prompt was asked of the same pinned model, asks once more with the reason when a reply is unreadable (only if a second paid call still fits under the caps), retries a rate limit, a timeout, a network failure or a 5xx up to twice after a wait, each retry needing room under the caps (a call that timed out may still have been billed) (`sleep` is supplied by the caller; this package has no clock) and does not retry an empty account, a rejected key or another 4xx, and returns the lanes' items, a `CallRecord` per call (model, version, template, prompt hash, tokens, cost, outcome; never the prompt) and why it stopped.
- `reviewPass(options)`: the one extra pass (FR-AI-16, `lens` or `rescue`) on one chunk, after the core lanes: same shared prefix as `buildLanePrompt`'s v2 prompt (`buildPassPrompt`), planned at full price, at most `MAX_PASS_ITEMS` (3) items kept.
- `depthGate(chunks, context)`: the deterministic depth gate: runs when the summed risk score is at least `DEPTH_RISK` (40), or when checks were removed, at least `DEPTH_FILES` (3) code files changed and unchanged callers exist, all three.
- `PromptContext.intent` and `PromptContext.memory` (FR-AI-17, FR-AI-18): the pull request's title and body (from `statedIntent`) and the earlier items (from `memoryText`) go in the v2 shared prefix as `<stated_intent>` and `<review_memory>`, after the context blocks, with every block tag in them broken (`&lt;`). The template set gains `+intent` / `+memory`.
- `selectMemory(remembered, dismissalReasons, files)` and `memoryText(memory)`: which earlier items of the pull request the next review is told about, in code: open items whose quote is still in the chunk's files, dismissed items (with the reason) whose quote is still there; fixed items are forgotten. 10 + 10 items, 4 KB, one cleaned line each.
- `DecisionProvider` (`decide(request)`, never throws), `DecisionRequest` (`purpose`, `state` up to `MAX_STATE_CHARS`, 1 to `MAX_ASKS` (8) asks of kind `noul`, `choice` or `score`), `DecisionResult` (`provider`, `modelVersion`, `answers`, `costUsd`, `latencyMs`, `fellBack`). `createRuleProvider(rules)`: a table of rules by purpose, neutral answers otherwise, version `RULE_VERSION`. `createJevProvider({transport, model: JEV_MODEL, fallback, maxCostUsdPerPr, now})`: one call per request to `JEV_PATH`; another model in the reply, a bad status or answer, or an estimate over the guard gives the rule's answers with `fellBack`. Everything about the alpha API is in `src/jev.ts`. The timeout is the transport's.
- `orderBy(items, scores)` (a permutation of every item) and `gateOr(rule, jev)` (Jev only adds a yes): the only ways to turn an answer into an effect (FR-DEC-12). `decisionCacheKey(request, modelVersion)` (FR-DEC-08).
- `codeLinesChanged(chunks)`, `p75(values)`, `sizeGate(lines, history, depthVerdict)` with `SIZE_MIN_HISTORY` (20) (FR-DEC-13).
- `createClairicExtractor({ transport, maxCostUsdPerPr })`, `parseFacts(body)`, `factsText(facts)` and `factsTag(facts)` (FR-DEC-14). Clairic quotes facts from the docs and code context; `publicPaths` is a `list` field of text items; it never throws. `buildOrderRequest` gives every ordering question `criteria{true,false}` (`ORDER_CRITERIA`, FR-DEC-15).
- `buildShadowRequest`, `shadowRules`, `buildOrderRequest`, `shadowOrder`, `shadowLine` (FR-DEC-11): the shadow questions, with the pull request's description fenced as untrusted, and the one log line.
- Types `CoreLane`, `PassKind`, `ReportedItem`, `DepthVerdict`, `Lane`, `LanePrompt`, `RawItem`, `ParseResult`, `ReviewItem`, `Origin`, `Dropped`, `DropReason`, `StaticFinding`, `CheckInput`, `CheckResult`, `Caps`, `Spent`, `Price`, `Admission`, `Transport`, `ModelRequest`, `ModelReply`, `ModelResult`, `AnswerCache`, `CallRecord`, `ChunkReview`, `ReviewChunkOptions`.

## Dependencies

`@kawal/core` (hashing, comparators) and `@kawal/review-input` (the `ReviewChunk` type). No HTTP library: the transport is a parameter.
