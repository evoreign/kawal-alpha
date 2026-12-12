# polyglot/shop

One repository with four languages: a TypeScript web app (`web/`), a Python Flask API (`api/`), a
Go worker (`worker/`), and Terraform (`infra/`). Written for Kawal; no third-party code. **Never
install, build, or run it.** The answer key is [expected.json](expected.json).

It is M1's exit test (ROADMAP: "Polyglot fixture (TS + Python + Go + Terraform) gets Tier 3 results
in one scan") and FR-LANG-03's acceptance test. Today only the js-ts adapter exists, so a scan owns
`web/` only; `expected.json` records that, and grows as the generic adapter lands.

| ID                               | Language  | Kind    | CWE      | Where                  | Safe look-alike           |
| -------------------------------- | --------- | ------- | -------- | ---------------------- | ------------------------- |
| `ts-ssrf-preview`                | TS        | taint   | CWE-918  | `web/src/server.ts:6`  | `server.ts:12`            |
| `py-unsafe-yaml-load`            | Python    | taint   | CWE-502  | `api/app.py:11`        | `app.py:17` (safe_load)   |
| `py-sqli-fstring`                | Python    | taint   | CWE-89   | `api/app.py:25`        | `app.py:32` (bound)       |
| `py-dep-pyyaml`                  | Python    | dep_cve | CWE-20   | `api/requirements.txt:2` | —                       |
| `go-command-injection-thumbnail` | Go        | taint   | CWE-78   | `worker/main.go:15`    | `main.go:29` (no shell)   |
| `go-dep-x-text`                  | Go        | dep_cve | CWE-125  | `worker/go.mod:5`      | —                         |
| `tf-public-bucket-acl`           | Terraform | iac     | CWE-284  | `infra/main.tf:11`     | `main.tf:20` (blocked)    |
| `tf-imdsv1-enabled`              | Terraform | iac     | CWE-1188 | `infra/main.tf:32`     | —                         |

The SSRF and the IMDSv1 instance are a natural chain candidate for M4
(`chain.ssrf_to_cloud_credentials`), but nothing here says the web app runs on that instance, so
no chain is expected yet. `go.sum` is omitted on purpose: the worker is never built.
