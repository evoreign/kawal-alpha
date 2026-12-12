# apps/

Deployable units: one per folder, named `@kawal/app-<folder>`, with the entry point at
`src/main.ts`. Rules: AGENTS.md. Design:
ARCHITECTURE §16.

| App         | Purpose                                                                         | Plane           | First needed | Status      |
| ----------- | ------------------------------------------------------------------------------- | --------------- | ------------ | ----------- |
| `cli`       | `kawal scan`: runs the staged pipeline locally; `kawal report` renders a result | local           | M0           | In progress |
| `gateway`   | Webhook ingestion: verify, dedupe, enqueue                                      | control         | M6a          | Planned     |
| `control`   | Scheduler, trigger policy, decisions, gate, diff, GitHub reporting, reconciler  | control         | M6a          | In progress |
| `runner`    | Runs job stages in sandboxes                                                    | data            | M6a          | Planned     |
| `api`       | Dashboard API                                                                   | control         | Later (P2)   | Planned     |
| `dashboard` | React + Vite single-page app                                                    | control         | Later (P2)   | Planned     |
| `action`    | Optional GitHub Action wrapper                                                  | customer runner | Later (P2)   | Planned     |
