# {{PACKAGE_NAME}}

{{DESCRIPTION}}

|           |                                                       |
| --------- | ----------------------------------------------------- |
| Location  | `{{DIRECTORY}}`                                       |
| Kind      | {{KIND}} (deployable unit)                            |
| Status    | Scaffolded, not implemented                           |
| Milestone | Set from docs/ROADMAP.md when work on this app starts |

## What this app wires together

An app is a composition root: it reads configuration, builds the real implementations (clock, logger,
storage, GitHub client), and passes them into packages. Business logic lives in packages, not here.

## Configuration

Every environment variable this app reads, its meaning, and its default. Configuration is read and
validated once, at startup.

## Secrets and trust

Which secrets this app holds, if any, and which plane it runs in (ARCHITECTURE §16.1).

## Requirements covered

| ID  | Status | Tests |
| --- | ------ | ----- |
