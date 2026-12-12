# syntax=docker/dockerfile:1
# kawal-server image for hosts without Docker, such as Railway (deploy/railway.md). It runs the
# GitHub App server, which scans pull requests with the Kawal CLI in this container.
#
# These hosts can't start Docker containers, so scans run WITHOUT the sandbox
# (KAWAL_UNSAFE_NO_SANDBOX=1, set below): dependency checks run; secrets and code rules, which need
# the analyze image, are skipped and the check says so. Install the App only on repositories you
# trust. Where Docker is available, run kawal-server next to the analyze image instead.
#
# The workspace layout is kept, as in the analyze image: Node.js strips TypeScript types only
# outside node_modules, and workspace packages are consumed as TypeScript source (ADR-011).

# Base image pinned by digest (node:24-alpine), the same one the analyze image uses.
FROM node@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS build
RUN npm install --global --ignore-scripts pnpm@12.12.1
WORKDIR /app
COPY . .
# Production dependencies of the server and the CLI it runs, from the lockfile.
RUN pnpm install --frozen-lockfile --prod --filter "@kawal/app-control..." --filter "@kawal/app-cli..."
# rules/ and deploy/ stay: kawal-server uploads them to Railway Sandbox VMs (deploy/images/vm).
RUN rm -rf docs tools templates bench fixtures schemas .github .claude .vscode

FROM node@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f
# git fetches pull requests; nothing else is added.
RUN apk add --no-cache git
WORKDIR /app
COPY --from=build /app /app
ENV NODE_ENV=production \
    KAWAL_UNSAFE_NO_SANDBOX=1 \
    KAWAL_DATA_DIR=/data
# Railway mounts volumes owned by root, so the server runs as root inside this container; it holds
# no other privileges, and the container is the boundary.
EXPOSE 3000
CMD ["node", "apps/control/src/main.ts"]
