# deploy/

Container images, Helm charts, Docker Compose files, and the offline-bundle builder for Kawal
Cloud and Kawal Self-Hosted. Rules: AGENTS.md. Design:
ARCHITECTURE §16.

| Image                       | What it is                                                                                                                                                                                                                 | Build                                                                                       |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `images/analyze/Dockerfile` | Analyze stage: the Kawal CLI with production dependencies only, gitleaks, Opengrep and Kawal's rules (`kawal scan --sandbox`)                                                                                              | `pnpm images:build`                                                                         |
| `images/server/Dockerfile`  | `kawal-server` for hosts without Docker, such as Railway: the server and the CLI, scanning without the sandbox (dependency checks only). Guide: [railway.md](railway.md)                                                   | `docker build -f deploy/images/server/Dockerfile .` (Railway builds it from `railway.json`) |
| `images/vm/setup.sh`        | Prepares a Railway Sandbox VM as the analyze machine (ADR-013): Node, gitleaks, the manylinux Opengrep build, Kawal, its rules, and the advisory snapshot, at the analyze image's paths; every download pinned and checked | Run by kawal-server in a new VM, then saved as a checkpoint                                 |

The analyze image keeps the workspace layout (`apps/`, `packages/`, `adapters/`) because Node.js strips
TypeScript types only outside `node_modules`, and workspace packages are consumed as TypeScript
source. Its base is the digest-pinned `node:24-alpine`; dependencies come from the lockfile
(`--frozen-lockfile --prod`).

Third-party tools are downloaded from their GitHub releases at build time and checked against a
SHA-256 before use (amd64 and arm64). To update one, change its version and both checksums
together.

- **gitleaks 8.30.1**, checked against the release's own checksums. Kawal's config for it is
  `images/analyze/gitleaks.toml`.
- **Opengrep 1.30.2**, the Alpine (musl) build, checked against the SHA-256 GitHub records for
  each release asset (Opengrep publishes signatures, not a checksum file). Its launcher unpacks
  itself into `$HOME` on every run, which the read-only sandbox forbids, so the build unpacks it
  once into `/opt/opengrep` and the CLI runs `opengrep.bin` from there. This adds about 240 MB
  (Opengrep bundles Python).
- **Kawal's rules** go to `/opt/kawal/rules`, without the example files next to them.

They are built locally for now; signed, reproducible release builds come with M6a. The service
deployment arrives in M6a (Kawal Cloud) and M6b (Self-Hosted); `railway.json` at the repository
root deploys `kawal-server` to Railway today.
