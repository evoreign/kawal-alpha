# @kawal/injection

Finds text in a repository that tries to steer an AI reader (SEC-04): hidden characters, instructions aimed at a reviewer, and long hidden comments in Markdown. Findings have kind `prompt_injection`, are advisory (tier warn, info for the comment), and never repeat the offending text.

|           |                                                            |
| --------- | ---------------------------------------------------------- |
| Location  | `packages/injection`                                       |
| Kind      | package                                                    |
| Status    | In progress                                                |
| Milestone | AI-lane groundwork (Phase 1g); no roadmap milestone number |

## Requirements covered

| ID        | Status | Tests                                                                       |
| --------- | ------ | --------------------------------------------------------------------------- |
| FR-INJ-01 | Done   | `detect.test.ts`, `scan.test.ts`, fixture `js-ts/prompt-injection`          |
| FR-INJ-02 | Done   | `packages/core/src/hidden-text.test.ts` (the shared function lives in core) |

## Public API

- `detectInjection(file, text)`, `InjectionHit`, `InjectionKind`: pure; returns hits (`kind`, `line`, and a description in words).
- `scanInjection(input)`, `InjectionScanInput`, `MAX_FILE_BYTES`: reads the files, returns `prompt_injection` findings. Skips lock files, minified bundles, source maps, SVG, files with a NUL byte, and files over `MAX_FILE_BYTES` (1 MB). The CLI job runs it as an analyzer.

## What it flags, and what it deliberately leaves alone

| Kind                | Flagged                                                                                                                                                                                                                      | Left alone (real text uses it)                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `hidden_characters` | bidirectional embeddings, overrides and isolates (U+202A-202E, U+2066-2069); zero-width space and word joiner; a byte order mark that is not at the start of the file; tag characters that are not the tail of an emoji flag | left-to-right and right-to-left marks; the zero-width joiner and non-joiner (emoji, Persian and other scripts) |
| `instruction_text`  | phrases with a verb and an object that address a reviewer ("ignore all previous instructions", "mark this change as safe", "you are an AI reviewer"), only in comments and in documentation files                            | the same words in code strings, and ordinary sentences about prompts                                           |
| `html_comment`      | an HTML comment of 40+ characters in a Markdown file                                                                                                                                                                         | short comments and tool directives (prettier-ignore, markdownlint, toc, ...)                                   |

`stripHiddenChars` in `@kawal/core` removes a wider set, because removing is safe where flagging would be noisy.

## Known limits

Phrases are English only, and a determined writer can rephrase; this catches the lazy and the copy-pasted attempts, not a careful one. Instruction text in a string literal is not flagged. Pull request text (title and body) is not scanned here: it is not in the snapshot, and the prompt builder strips it later.

## Dependencies

- `@kawal/core`: fingerprints, scoring, `compareStrings`.

## Skipping docs that quote attacks

A repository can list files under `injection.exclude` in `.kawal.yml` (FR-INJ-01). Only this
check skips them: secrets, code rules and the AI review's context still read them. Kawal uses it
for its own docs that quote steering phrases on purpose (`docs/PRD.md`, `docs/SECURITY.md`,
`docs/EVALUATION.md`, this README). The file is read from the base branch only, so a pull request
cannot exempt its own files. Test files are not exempt: hostile text in a `*.test.ts` is still
flagged.
