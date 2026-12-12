# syntax=docker/dockerfile:1
# Analyze-stage image (ARCHITECTURE §14.1): the Kawal CLI with production dependencies only. The
# sandbox runs it with no network and no secrets. Build with `pnpm images:build` from the repo root.
#
# The workspace layout is kept (apps/, packages/, adapters/ with pnpm's links between them):
# Node.js strips TypeScript types only outside node_modules, and workspace packages are consumed as
# TypeScript source (ADR-011), so they must not be copied into node_modules.

# Base image pinned by digest (node:24-alpine), the same one the sandbox tests use.
FROM node@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS build
# pnpm pinned to the repository's version; npm doesn't run install scripts for it.
RUN npm install --global --ignore-scripts pnpm@12.12.1
WORKDIR /app
COPY . .
# Production dependencies of the CLI and the workspace packages it uses, from the lockfile.
RUN pnpm install --frozen-lockfile --prod --filter "@kawal/app-cli..."
# Keep only what runs: no docs, tools, schemas sources, tests' fixtures, or CI files.
RUN rm -rf docs tools templates rules bench fixtures schemas .github .claude .vscode deploy

# gitleaks for secrets (FR-SEC-01): a pinned release, checked against its SHA-256 before use.
FROM node@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS tools
ARG TARGETARCH
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) arch=x64; sum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;; \
      arm64) arch=arm64; sum=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;; \
      *) echo "no pinned gitleaks for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    wget -q -O /tmp/gitleaks.tar.gz \
      "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_${arch}.tar.gz"; \
    echo "$sum  /tmp/gitleaks.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/gitleaks.tar.gz -C /tmp gitleaks; \
    install -m 0755 /tmp/gitleaks /usr/local/bin/gitleaks; \
    mkdir -p /opt/kawal; \
    : > /opt/kawal/empty.gitleaksignore
# Kawal's rules for Opengrep, without the example files next to them (rules/AGENTS.md).
COPY rules /opt/kawal/rules
RUN find /opt/kawal/rules -type f ! -name '*.yaml' -delete && chmod -R a+rX,go-w /opt/kawal/rules

# Opengrep for code rules (FR-TAINT-01): a pinned release, checked against the SHA-256 GitHub
# records for it, and unpacked once here. Its launcher unpacks itself into $HOME on every run,
# which the read-only sandbox doesn't allow, so the image runs the unpacked opengrep.bin directly.
FROM node@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS opengrep
ARG TARGETARCH
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) arch=x86; sum=f757557fa23c217e54c140a9e609a46397e668518ca1394436eb76d83ba560fe ;; \
      arm64) arch=aarch64; sum=564211ffe4e932f89a3b4d5e04c4a8c6dc4fb1c4e61e9a830f3afbd9ab2e5f97 ;; \
      *) echo "no pinned Opengrep for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    wget -q -O /tmp/opengrep \
      "https://github.com/opengrep/opengrep/releases/download/v1.30.2/opengrep_musllinux_${arch}"; \
    echo "$sum  /tmp/opengrep" | sha256sum -c -; \
    chmod 0755 /tmp/opengrep; \
    HOME=/tmp/unpack /tmp/opengrep --version; \
    mv /tmp/unpack/.cache/opengrep/v1.30.2 /opt/opengrep; \
    rm -rf /tmp/opengrep /tmp/unpack; \
    chmod -R a+rX,go-w /opt/opengrep

FROM node@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f
COPY --from=build /app /app
# Paths the CLI expects (IMAGE_GITLEAKS and IMAGE_OPENGREP in apps/cli/src/sandboxed.ts).
COPY --from=tools /usr/local/bin/gitleaks /usr/local/bin/gitleaks
COPY --from=tools /opt/kawal /opt/kawal
COPY --chmod=0644 deploy/images/analyze/gitleaks.toml /opt/kawal/gitleaks.toml
COPY --from=opengrep /opt/opengrep /opt/opengrep
USER 65534:65534
ENTRYPOINT ["node", "/app/apps/cli/src/main.ts"]
