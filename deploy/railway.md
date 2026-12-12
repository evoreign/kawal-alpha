# Running kawal-server on Railway

Railway hosts `kawal-server` (the GitHub App) with a public HTTPS address, so GitHub can reach it
without a tunnel.

> **Two ways to scan on Railway.** Railway services can't start Docker containers. By default,
> scans run in the server's container without a sandbox: dependency checks only (secrets and code
> rules are skipped, and each check says so); install the App only on repositories you trust.
> With **Railway Sandboxes** (step 7), each scan runs in a fresh VM instead, with all three checks.

## 1. Keep one service

Importing the repository makes Railway create a service for every workspace package with a start
command. Only one is a server:

- **Keep `@kawal/app-control`** (you can rename it `kawal-server`).
- **Delete** `@kawal/app-cli` (a command-line tool, not a server) and any other service Railway
  created for a library. Only `@kawal/app-cli` and `@kawal/app-control` have a start command.

In the kept service's **Settings**, make sure it looks like this. The import fills some of these
with values for a different kind of build, and `railway.json` alone didn't always override them, so
check each one:

| Setting              | Value                                                   |
| -------------------- | ------------------------------------------------------- |
| Builder              | **Dockerfile** (not Railpack, Railway's auto-detection) |
| Dockerfile Path      | `deploy/images/server/Dockerfile`                       |
| Root Directory       | empty: the server needs the whole workspace             |
| Custom Build Command | empty                                                   |
| Custom Start Command | empty                                                   |
| Watch Paths          | set by `railway.json` (code folders only, not docs)     |
| Healthcheck Path     | `/healthz`                                              |
| Replicas             | 1: Kawal handles events one at a time on purpose        |

What goes wrong otherwise, as seen on the first deploy:

- **A leftover start command** (`pnpm --filter @kawal/app-control start`) can't run in the server
  image, which has no pnpm: the container stops without a single log line.
- **A leftover watch path** (`/apps/control/**`) makes Railway skip deploys of changes elsewhere
  ("No changes to watched files"), such as fixes in shared packages. `railway.json` now sets
  the watch paths to every folder the server image is built from, which overrides the dashboard.
- **Railpack** builds the repository its own way and starts the server without the image's
  settings: it stops with `KAWAL_DATA_DIR is not set`.
- **"Redeploy"** in Railway re-runs an existing build. After changing these settings, deploy the
  latest commit instead.

## 2. Add a volume

Right-click the service → **Attach volume**, mount path **`/data`**. It keeps the state database
(findings, comments, ignores) and the advisory data across deploys. Without it, every deploy
starts empty.

## 3. Create the GitHub App

GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**:

- **Homepage URL**: any page, for example the repository.
- **Webhook URL**: leave for step 5. **Webhook secret**: a long random string, e.g. from
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
- **Repository permissions**: Checks: read and write · Contents: read-only · Pull requests: read
  and write · Issues: read-only · Metadata: read-only (automatic). Without Issues GitHub never sends
  the Issue comment event, so `/kawal` commands and ticked boxes never arrive
  (note). The 👀 reaction on a command may still
  be refused (it needs Issues write, which Kawal never requests); that is logged once.
- **Subscribe to events**: Pull request · Issue comment · Pull request review comment · Pull request
  review thread. (Check run and installation events come automatically.)
- After creating it, note the **App ID** and **generate a private key** (a `.pem` file).

## 4. Set the variables

In the service's **Variables** tab (never in a chat, an issue, or the repository):

| Variable               | Value                                                                   |
| ---------------------- | ----------------------------------------------------------------------- |
| `KAWAL_APP_ID`         | The App ID                                                              |
| `KAWAL_PRIVATE_KEY`    | The whole content of the `.pem` file, including the BEGIN and END lines |
| `KAWAL_WEBHOOK_SECRET` | The webhook secret from step 3                                          |

The image already sets `KAWAL_DATA_DIR=/data` and `KAWAL_UNSAFE_NO_SANDBOX=1`, and the server
listens on Railway's `PORT`. Optional settings are in `apps/control/README.md` (Configuration).

## 5. Give it an address

Service → **Settings → Networking → Generate Domain**. Put `https://<that domain>/webhook` in the
GitHub App's **Webhook URL** and save.

## 6. Deploy and try it

1. Deploy. The logs show `kawal-server listening on http://0.0.0.0:<port>/webhook`, then
   `advisories: downloading fresh advisory data…`: the first download takes a few minutes and
   about 300 MB of memory; scans before it finishes skip dependency checks and say so. It is
   refreshed every 24 hours.
2. Install the App (the App's page → **Install App**) on a test repository.
3. Open a pull request there that adds a vulnerable dependency, for example `"lodash": "4.17.15"`
   in `package.json`. After the 45-second quiet period (`KAWAL_QUIET_SECONDS`, which you can set to `0` while testing) the **Kawal** check appears, with a comment on the line.

If nothing happens, open the App's settings → **Advanced → Recent Deliveries**: each webhook shows
GitHub's request and the server's answer (401 means the webhook secret differs).

## 7. Full checks with Railway Sandboxes (recommended)

Each scan then runs in a fresh Railway Sandbox VM (ADR-013): dependencies, secrets, and code rules.
The VM boots from Kawal's prepared image, gets only the files to scan (no GitHub token, no App
key), is isolated from your project, and is destroyed after the scan.

1. Create an API token: Railway → **Account Settings → Tokens**. An account token, or a workspace
   token for the workspace this project is in. Not a project token.
2. In the service's **Variables**, add:

   | Variable            | Value                 |
   | ------------------- | --------------------- |
   | `RAILWAY_API_TOKEN` | The token from step 1 |
   | `KAWAL_SANDBOX`     | `railway`             |

   Leave `RAILWAY_TOKEN` unset: it is a project token and would take precedence. Saving redeploys
   the service.

3. The first scan after a deploy, or after the daily advisory refresh, prepares Kawal's VM image
   (installs Node, gitleaks, and Opengrep, each checked against its SHA-256, and Kawal itself) and
   saves it as a checkpoint: a few minutes, once. The logs show `vm: preparing Kawal's VM image …`
   and then `… is ready`. Later scans boot from it; each logs its timings
   (`vm: scan timings: create … ms, upload … ms, scan … ms, download … ms, destroy … ms`).

   When a pull request is done, the worker also logs one line with every step in milliseconds:
   `worker: owner/repo#12 at <sha>: timings {"checkRun":…,"fetch":…,"scan":…,"vmCreate":…,"upload":…,"analyze":…,"download":…,"post":…,"aiWarm":…,"aiLanes":…,"aiTotal":…,"total":…,"stage":{…}}`.
   Find it with `railway logs | grep timings`. The biggest number says where the time went; `stage`
   breaks `analyze` down by analyzer (`structure`, `callGraph`, `taint`, `secrets`, …). What each
   name means: `apps/control/README.md`, "Where a pull request's time goes".

   The image preparation is inside `scan` but not inside `vmCreate`/`upload`/`analyze`/`download`:
   a `scan` far above their sum on the first pull request after a deploy is that (30-65 s
   measured on 2026-11-30; see `docs/notes/2026-12-01-scan-speed.md`). In `stage`, the `base.*`
   steps overlap the change's own steps, so the numbers add up to more than `analyze`.

Changes that need no VM (only dependency files, or nothing in scope) are scanned in the server for
free, and a pull request event waits two minutes (`KAWAL_QUIET_SECONDS`) so a burst of pushes is
one scan; see `apps/control/README.md`. `KAWAL_VM_ALWAYS=1` turns the first off.

Optional: `KAWAL_VM_CPU` and `KAWAL_VM_MEMORY_GB` (2 and 2 by default) size the scan VMs. Each VM
destroys itself after 15 idle minutes if anything goes wrong. Cost: VMs are billed per second while
they run, about a third of a cent for a one-minute scan.

The VM can reach the internet (Railway has no offline mode for sandboxes), but it holds nothing
worth sending: no token, no key, only the files being scanned.

**If every scan ends with "Kawal could not finish this scan … An internal error occurred":** look
in the service logs (`railway logs`) for `worker: pull_request … failed: Not Authorized`. Railway is
rejecting `RAILWAY_API_TOKEN` (it was revoked, expired, or deleted; this happened once, and every
scan failed until the token was replaced). Create a new token as in step 1, replace the variable
(typed into Railway only, never into a chat or a file), let the service redeploy, and comment
`/kawal rescan` on a pull request. The check can only say "internal error" for this: the cause is in
the logs.

**Looking inside the running container:** `railway ssh --project <id> --environment <id> --service
<id>` (the IDs are in the dashboard URL). The first connection from a machine asks you to trust
Railway's SSH host key, so run it once in your own terminal and answer `yes`; scripts and agents
can't answer that prompt. The data folder is `/data` (`kawal.db`, advisory snapshots).

## 8. While GitHub Actions is not running

Railway deploys from this repository were gated on CI (wait for CI). GitHub Actions jobs are not
starting for this repository right now (an account billing problem), so a merge to `main` may not
deploy by itself. Check the Railway dashboard after a merge, and redeploy by hand if nothing
started. The gate in the meantime is `pnpm check` run locally.

**Old advisory snapshots pile up on the volume.** Every advisory refresh adds a snapshot folder
under `/data/advisories`, and nothing deletes the old ones yet (a pruning fix is planned). Until it
lands, clean them by hand:

1. List them: `railway ssh -- ls /data/advisories` (add the `--project`, `--environment` and
   `--service` flags from the section above if the CLI isn't linked).
2. Read `current.json` there; it names the snapshot in use. Keep that one and the previous one
   (the newest folder before it).
3. Delete the rest with `rm -r` on each old folder, one at a time. Never delete the one that
   `current.json` names: scans would fail with `SNAPSHOT_INVALID`.
