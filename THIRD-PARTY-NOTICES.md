# Third-party notices

Kawal itself is licensed under the Apache License 2.0 with the Commons Clause (see `LICENSE.md`). The
third-party software and data below are not covered by that license; each keeps its own terms.
Sources and licenses were read on 2026-12-12 from the projects' own pages.

## Downloaded and run by Kawal (not part of this repository's files)

| Component                                                | License                                               | Source                               | How Kawal uses it                                                                                                                |
| -------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Opengrep v1.30.2                                         | LGPL 2.1 (engine)                                     | https://github.com/opengrep/opengrep | Downloaded as a release binary (checksum-checked) when you build the images in `deploy/`; run as a separate program, not linked. |
| Gitleaks v8.30.1                                         | MIT                                                   | https://github.com/gitleaks/gitleaks | Downloaded as a release binary (checksum-checked) when you build the images; run as a separate program.                          |
| Node.js (official `node` Docker image, pinned by digest) | MIT, plus bundled components under their own licenses | https://github.com/nodejs/node       | Base image for the images in `deploy/`.                                                                                          |

## Data

| Data                                                                                          | License                         | Source                                                       | Obligation                                                                                   |
| --------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| OSV.dev records (GitHub Advisory Database, PyPI Advisory Database, Go Vulnerability Database) | CC BY 4.0 per source            | https://google.github.io/osv.dev/data/                       | Attribution: Kawal links each advisory at osv.dev. Other sources in OSV have other licenses. |
| CISA Known Exploited Vulnerabilities catalog                                                  | US government work              | https://www.cisa.gov/known-exploited-vulnerabilities-catalog | None.                                                                                        |
| FIRST EPSS scores                                                                             | Published free to the community | https://www.first.org/epss/                                  | FIRST asks for citation; exact terms not re-verified.                                        |

## Checklists (ideas only, no code copied)

Kawal's own rules were written against the lists of checks in Bandit
(https://github.com/PyCQA/bandit) and gosec (https://github.com/securego/gosec), both Apache License
2.0. Kawal does not use the Semgrep, Opengrep or CodeQL rule sets.

## npm packages

Kawal depends on npm packages installed by `pnpm install` (versions pinned in `pnpm-workspace.yaml`
and `pnpm-lock.yaml`). They are not copied into this repository. The runtime ones are
`ajv` (MIT), `yaml` (ISC), `@vscode/tree-sitter-wasm` (MIT) and `railway` (MIT, only for the
Railway sandbox option). Development tools (TypeScript, ESLint, Prettier, Vitest, Vite,
dependency-cruiser and others) are MIT or Apache-2.0 licensed; run `pnpm licenses list` for the full list.
