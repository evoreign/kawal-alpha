# Kawal documentation

| Document                                             | Answers                                                                            | Read when                                            |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------- |
| PRD.md                                     | What Kawal must do: requirements with IDs and acceptance criteria                  | Starting any task (find its requirement IDs)         |
| ARCHITECTURE.md                   | How Kawal is designed: pipeline, data model, adapters, GitHub, sandbox, deployment | Deciding where and how code fits                     |
| [adr/](adr/README.md)                                | Why each significant decision was made                                             | Before changing a decided design                     |
| ROADMAP.md                             | What to build now, in which order, and when a milestone is done                    | Choosing what to work on                             |
| [SECURITY.md](SECURITY.md)                           | Threat model and non-negotiable security requirements for Kawal itself             | Any change touching input, secrets, network, tenants |
| EVALUATION.md                       | How precision, recall, noise, latency, and cost are measured                       | Adding analysis behavior or metrics                  |
| RESEARCH.md                           | Research tracks and the ranked techniques to adopt                                 | Before writing a research ADR                        |
| COMPETITOR-CODERABBIT.md | What the main competitor does; what we adopt and do differently                    | Designing review UX                                  |
| [conventions/](conventions/README.md)                | How we write code, tests, docs, and commits                                        | Writing anything                                     |
| GLOSSARY.md                           | What each term means and its name in code                                          | Naming things                                        |
| [notes/](notes/README.md)                            | Verified facts about external tools and platforms, with sources                    | Relying on any external detail                       |

## Precedence

When documents disagree: SECURITY.md > PRD.md > accepted ADRs > ARCHITECTURE.md > conventions.
Don't resolve a conflict silently. Fix the documents in the same change, or raise it.

## Keeping documents correct

`pnpm check:repo` verifies that relative links resolve and that every requirement, threat, and ADR
ID referenced anywhere is defined. Writing rules: conventions/documentation.md.
