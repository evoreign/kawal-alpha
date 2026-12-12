# bench/

The evaluation harness that measures precision, recall, noise, latency, and cost
(EVALUATION). Rules: AGENTS.md. Nothing is here yet, and `bench/results/` does not exist yet. The
measurements so far are scripts that are run by hand, outside `pnpm check`, and written up in
EVALUATION:

- `apps/cli/scripts/`: `bench:juice`, `bench:vulnpy`, `bench:precision`, `oracle`, and the three that
  call a model through OpenRouter and cost money: `bench:assist`, `bench:jev`, `bench:pipeline` (see
  [apps/cli/README.md](../apps/cli/README.md)).
- `fixtures/`: the seeded applications and their answer keys (`expected.json`). They were used
  while building rules, so their results are optimistic.
- **Held-out apps** live outside the repository, in `heldout/` next to this repository's folder,
  each with its answer key in a sibling `<name>.answers/` folder. They are scored by the scripts
  above, and no rule, weight, or template is tuned against them.
