# tools/

Repository scripts. Rules for writing them: AGENTS.md.

| Script                               | Run with                                                         | What it does                                                                                                                                                              |
| ------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scaffold.mjs`                       | `pnpm scaffold <package\|adapter\|app> <name> --description "…"` | Creates a workspace package from `templates/`, fills in names, formats the result                                                                                         |
| `check-repo.mjs`                     | `pnpm check:repo` (part of `pnpm check`)                         | Checks AGENTS.md/CLAUDE.md pairs and length, kebab-case code file names, package shape, catalog versions, doc links, and that every FR/NFR/SEC/ADR ID referenced exists   |
| `generate-types.mjs`                 | `pnpm generate`; `pnpm check:generated` (part of `pnpm check`)   | Generates TypeScript types in `packages/core/src/generated/` from `schemas/`; `--check` fails if they are stale                                                           |
| `pull-test-images.mjs`               | `pnpm test:images`                                               | Pulls the digest-pinned container images the sandbox tests use (`packages/sandbox/test/images.json`), so tests never touch the network; tests skip if an image is missing |
| `agent-hooks/format-edited-file.mjs` | Claude Code PostToolUse hook (`.claude/settings.json`)           | Formats each file Claude writes or edits with Prettier; reports parse errors to Claude                                                                                    |
| `research/coderabbit-export/`        | See the scripts' headers                                         | Exports CodeRabbit PR comments for competitor research (docs/COMPETITOR-CODERABBIT.md)                                                                                    |

| `export-alpha.mjs` | `pnpm export:alpha <outDir> [--ref] [--commit]` | Scrubbed snapshot for the invite-only alpha repo: excludes private files, scans for secrets and private names, adds license files. See docs/release-process.md |
