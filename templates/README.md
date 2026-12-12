# templates/

Starting points for new workspace packages, used by `pnpm scaffold` (`tools/scaffold.mjs`).

| Template   | Used for                                                          |
| ---------- | ----------------------------------------------------------------- |
| `package/` | `pnpm scaffold package <name>` and `pnpm scaffold adapter <lang>` |
| `app/`     | `pnpm scaffold app <name>`                                        |

Placeholders use double braces and are replaced when scaffolding: `{{PACKAGE_NAME}}`,
`{{DIRECTORY}}`, `{{KIND}}`, `{{DESCRIPTION}}`. Templates are excluded from type-checking and
linting; `tools/scaffold.test.mjs` checks that they scaffold correctly. Keep them minimal: they
define the shape every package starts with, so a change here changes every future package.
