# Conventions

How we write code, tests, docs, and commits, so that work from many humans and AI agents reads as
if one careful person wrote it. Most rules are enforced by tools; each document says which.

| Document                                       | Read before you…                                       |
| ---------------------------------------------- | ------------------------------------------------------ |
| project-structure.md   | Create a file or package, or wonder where code belongs |
| typescript.md                 | Write any TypeScript                                   |
| determinism.md               | Write analysis code, or anything that produces output  |
| testing.md                       | Write or change tests                                  |
| errors-and-logging.md | Throw, return, or log an error                         |
| dependencies.md             | Add or update a dependency                             |
| documentation.md           | Write docs, a README, an ADR, or an `AGENTS.md`        |
| git-workflow.md             | Commit, branch, or open a pull request                 |

**Docs explain, tools enforce.** When a rule can be checked mechanically, it lives in a tool
(`eslint.config.js`, `.dependency-cruiser.cjs`, `tsconfig.json`, `tools/check-repo.mjs`) and the
document explains why. If you change a rule, change the tool and the document together.

The tooling choices behind these conventions are recorded in
ADR-011.
