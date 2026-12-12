// Kawal's advisory matching against OSV's own API (FR-SCA-02). Not a test (tests never use the
// network); run it by hand after changing how advisories are matched, and after
// `kawal advisories update`:
//
//   pnpm --filter @kawal/app-cli oracle
//
// For every published version of a set of historically vulnerable npm, PyPI and Go packages, asks
// OSV which advisories affect it and requires the same answer from Kawal's matcher with the local
// snapshot: nothing missed, nothing extra. Exits 1 when they differ and prints samples.
//
// Found and fixed with it so far: versions an advisory lists with a `v` prefix or spelled
// differently under PEP 440 (`2015.09.06` for `2015.9.6`), Go versions such as `19.03.9`, and Go's
// missing version order (its ECOSYSTEM ranges were skipped).
import { createGenericAdapter } from '@kawal/adapter-generic';
import { isAffected } from '@kawal/advisories';

import { currentSnapshotDir, openSnapshot } from '../src/advisories.ts';
import { defaultAdvisoriesDir } from '../src/config.ts';

const NPM =
  'lodash minimist express axios moment jquery handlebars node-fetch qs tar ws marked underscore request semver glob-parent ejs jsonwebtoken serialize-javascript yargs-parser mongoose webpack socket.io body-parser path-to-regexp cookie js-yaml'.split(
    ' ',
  );
const PYPI =
  'django flask requests pyyaml pillow urllib3 jinja2 numpy cryptography sqlalchemy werkzeug celery paramiko lxml pip setuptools certifi tornado aiohttp fastapi starlette scrapy'.split(
    ' ',
  );
const GO =
  'golang.org/x/crypto golang.org/x/net golang.org/x/text golang.org/x/sys github.com/gin-gonic/gin github.com/gorilla/websocket github.com/dgrijalva/jwt-go github.com/golang-jwt/jwt gopkg.in/yaml.v2 gopkg.in/yaml.v3 github.com/docker/docker github.com/containerd/containerd github.com/prometheus/client_golang github.com/hashicorp/consul github.com/labstack/echo github.com/gofiber/fiber github.com/go-redis/redis github.com/jackc/pgx google.golang.org/grpc github.com/opencontainers/runc'.split(
    ' ',
  );

interface Target {
  readonly ecosystem: 'npm' | 'pypi' | 'go';
  readonly name: string;
  readonly version: string;
}

async function json<T>(url: string): Promise<T | undefined> {
  const response = await fetch(url);
  return response.ok ? ((await response.json()) as T) : undefined;
}

async function publishedVersions(): Promise<Target[]> {
  const out: Target[] = [];
  for (const name of NPM) {
    const found = await json<{ versions?: Record<string, unknown> }>(
      `https://registry.npmjs.org/${name}`,
    );
    for (const version of Object.keys(found?.versions ?? {})) {
      out.push({ ecosystem: 'npm', name, version });
    }
  }
  for (const name of PYPI) {
    const found = await json<{ releases?: Record<string, unknown> }>(
      `https://pypi.org/pypi/${name}/json`,
    );
    for (const version of Object.keys(found?.releases ?? {})) {
      out.push({ ecosystem: 'pypi', name, version });
    }
  }
  for (const name of GO) {
    const response = await fetch(`https://proxy.golang.org/${name}/@v/list`);
    if (response.ok) {
      for (const version of (await response.text()).split('\n').filter((v) => v !== '')) {
        out.push({ ecosystem: 'go', name, version: version.replace(/^v/, '') });
      }
    }
  }
  return out;
}

/** OSV's answer: the advisory IDs affecting each target. */
async function osvAnswers(targets: readonly Target[]): Promise<Map<Target, Set<string>>> {
  const answers = new Map<Target, Set<string>>();
  for (let i = 0; i < targets.length; i += 500) {
    const batch = targets.slice(i, i + 500);
    const response = await fetch('https://api.osv.dev/v1/querybatch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        queries: batch.map((t) => ({
          package: {
            name: t.name,
            ecosystem: t.ecosystem === 'npm' ? 'npm' : t.ecosystem === 'go' ? 'Go' : 'PyPI',
          },
          version: t.ecosystem === 'go' ? `v${t.version}` : t.version,
        })),
      }),
    });
    const body = (await response.json()) as { results: { vulns?: { id: string }[] }[] };
    for (const [j, result] of body.results.entries()) {
      const target = batch[j];
      if (target !== undefined) {
        answers.set(target, new Set((result.vulns ?? []).map((v) => v.id)));
      }
    }
  }
  return answers;
}

const provider = (await createGenericAdapter()).dependencies;
const dir = await currentSnapshotDir(defaultAdvisoriesDir());
if (dir === undefined) {
  process.stderr.write('No advisory snapshot: run `kawal advisories update` first.\n');
  process.exit(2);
}
const index = await openSnapshot(
  dir,
  (ecosystem, name) => provider?.normalizeName?.(ecosystem, name) ?? name,
);
const targets = await publishedVersions();
const answers = await osvAnswers(targets);

const missed: string[] = [];
const extra: string[] = [];
let hits = 0;
for (const target of targets) {
  const order = provider?.versionOrder?.(target.ecosystem);
  const ours = index
    .lookup(target.ecosystem, target.name)
    .filter((advisory) => isAffected(advisory, target.version, order));
  const theirs = answers.get(target) ?? new Set<string>();
  hits += theirs.size;
  const ourIds = new Set(ours.flatMap((a) => [a.id, ...a.aliases]));
  const label = `${target.ecosystem} ${target.name}@${target.version}`;
  missed.push(...[...theirs].filter((id) => !ourIds.has(id)).map((id) => `${label} ${id}`));
  extra.push(
    ...ours
      .filter((a) => ![a.id, ...a.aliases].some((id) => theirs.has(id)))
      .map((a) => `${label} ${a.id}`),
  );
}
process.stdout.write(
  `snapshot ${index.snapshotId.slice(0, 12)}: ${String(targets.length)} versions, ${String(hits)} advisory hits in OSV\n` +
    `missed: ${String(missed.length)}, extra: ${String(extra.length)}\n`,
);
for (const line of [
  ...missed.slice(0, 20).map((l) => `missed ${l}`),
  ...extra.slice(0, 20).map((l) => `extra ${l}`),
]) {
  process.stdout.write(`${line}\n`);
}
process.exit(missed.length + extra.length === 0 ? 0 : 1);
