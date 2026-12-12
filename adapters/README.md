# adapters/

Language adapters: one per folder, named `@kawal/adapter-<folder>`. Rules:
AGENTS.md. Design: ARCHITECTURE §7.

| Adapter   | Languages                                     | Target tier              | First needed | Status      |
| --------- | --------------------------------------------- | ------------------------ | ------------ | ----------- |
| `generic` | Any language the taint engine and OSV support | Tier 3 (baseline)        | M1           | In progress |
| `js-ts`   | JavaScript, TypeScript                        | Tier 2 (M2), Tier 1 (M3) | M2           | In progress |
| `java`    | Java, Kotlin                                  | Tier 2, then Tier 1      | M7           | Planned     |
| `python`  | Python                                        | Tier 1                   | Later        | Planned     |
| `go`      | Go                                            | Tier 1                   | Later        | Planned     |
| `csharp`  | C#                                            | Tier 1                   | Later        | Planned     |

Coverage tiers are defined in ARCHITECTURE §7.2. An adapter claims a
tier only after passing the conformance kit for it.
