# multi-push/sqli-lifecycle

One pull request replayed push by push: `push-1/`, `push-2/`, and `push-3/` are full snapshots of
the same small repository. Written for Kawal. **Never install, build, or run it.**

| Push     | Change                                                              | Expected threads (FR-PR-06)                                   |
| -------- | ------------------------------------------------------------------- | ------------------------------------------------------------- |
| `push-1` | Adds `GET /orders` with a SQL injection (`src/orders.ts:9`)         | new: `sqli-orders-status`                                     |
| `push-2` | Adds a header comment and an import above it, so the SQL injection moves to line 14; adds `GET /orders/export` with a command injection (line 19) | new: `command-injection-export`; still open: `sqli-orders-status` |
| `push-3` | Fixes the SQL injection with a bound parameter                       | resolved: `sqli-orders-status`; still open: `command-injection-export` |

Seeded vulnerabilities:

| ID                         | Kind  | CWE    | Requirement | Where                                     |
| -------------------------- | ----- | ------ | ----------- | ----------------------------------------- |
| `sqli-orders-status`       | taint | CWE-89 | FR-TAINT-01 | `src/orders.ts:9` (push 1), `:14` (push 2) |
| `command-injection-export` | taint | CWE-78 | FR-TAINT-01 | `src/orders.ts:19` (pushes 2 and 3)       |

`scenario.json` holds the expected states; each push has its own `expected.json`. The line shift in
push 2 is the point: the finding must keep its fingerprint (FR-COST-03), so it is "still open" with
no new comment, not a new finding. Tests already check that the normalized sink slice, which feeds
the fingerprint, is identical in push 1 and push 2 and different in push 3.
