// npm dependency resolution, on the seeded fixtures (read as files, never run) and on small
// in-memory repositories for the cases the fixtures don't cover.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { RepoReader } from '@kawal/adapter-sdk';

import { npmDependencies } from '../src/dependencies.ts';

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures');

function fixture(name: string): RepoReader {
  const root = path.join(FIXTURES, name);
  const walk = (dir: string): string[] =>
    readdirSync(path.join(root, dir)).flatMap((entry) => {
      const relative = dir === '' ? entry : `${dir}/${entry}`;
      return statSync(path.join(root, relative)).isDirectory() ? walk(relative) : [relative];
    });
  return {
    files: walk(''),
    readText: (file) => Promise.resolve(readFileSync(path.join(root, file), 'utf8')),
  };
}

function memory(files: Record<string, string>): RepoReader {
  return {
    files: Object.keys(files),
    readText: (file) => {
      const text = files[file];
      return text === undefined ? Promise.reject(new Error(`no ${file}`)) : Promise.resolve(text);
    },
  };
}

const summary = async (repo: RepoReader) =>
  (await npmDependencies.resolve(repo)).map(
    (d) =>
      `${d.name}@${d.version} ${d.direct ? 'direct' : 'transitive'} ${d.location.file}:${String(d.location.startLine)}`,
  );

describe('FR-SCA-01: npm dependencies from the seeded fixtures', () => {
  it('reads package-lock.json and points direct dependencies at package.json', async () => {
    expect(await summary(fixture('js-ts/express-basic'))).toEqual([
      'express@4.19.2 direct package.json:8',
      'jsonwebtoken@9.0.2 direct package.json:9',
      'lodash@4.17.15 direct package.json:10',
      'pg@8.11.3 direct package.json:11',
    ]);
  });

  it('reads pnpm-lock.yaml', async () => {
    expect(await summary(fixture('js-ts/nestjs-basic'))).toContain(
      'axios@0.21.1 direct package.json:9',
    );
  });

  it('uses exact pins when there is no lockfile, and skips ranges', async () => {
    expect(await summary(fixture('polyglot/shop'))).toEqual([
      'express@4.19.2 direct web/package.json:6',
    ]);
    expect(
      await summary(
        memory({
          'package.json': '{ "dependencies": { "a": "^1.0.0", "b": "1.2.3", "c": "latest" } }',
        }),
      ),
    ).toEqual(['b@1.2.3 direct package.json:1']);
  });
});

describe('FR-SCA-01: transitive and edge cases', () => {
  const lock = JSON.stringify(
    {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', dependencies: { a: '1.0.0' } },
        'node_modules/a': { version: '1.0.0' },
        'node_modules/b': { version: '2.0.0' },
        'node_modules/a/node_modules/b': { version: '1.5.0' },
        'node_modules/@scope/c': { version: '3.0.0' },
        'node_modules/local': { link: true, resolved: 'packages/local' },
        'node_modules/odd': { version: 'git+https://example.com/odd.git' },
      },
    },
    null,
    2,
  );
  const repo = memory({
    'package.json': '{\n  "name": "app",\n  "dependencies": {\n    "a": "1.0.0"\n  }\n}\n',
    'package-lock.json': lock,
    'node_modules/a/package.json': '{ "dependencies": { "b": "1.5.0" } }',
  });

  it('marks nested and undeclared packages transitive and points them at the lockfile', async () => {
    expect(await summary(repo)).toEqual([
      '@scope/c@3.0.0 transitive package-lock.json:19',
      'a@1.0.0 direct package.json:4',
      'b@1.5.0 transitive package-lock.json:16',
      'b@2.0.0 transitive package-lock.json:13',
    ]);
  });

  it('skips links, non-exact versions, node_modules manifests, and unreadable files', async () => {
    const all = await summary(repo);
    expect(all.some((line) => line.startsWith('local@') || line.startsWith('odd@'))).toBe(false);
    expect(await summary(memory({ 'package.json': '{not json' }))).toEqual([]);
    expect(
      await summary(
        memory({
          'package.json': '{ "dependencies": { "a": "1.0.0" } }',
          'package-lock.json': '[]',
        }),
      ),
    ).toEqual([]);
  });

  it('reads pnpm v6 keys and drops peer suffixes', async () => {
    const pnpm = [
      "lockfileVersion: '6.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      react-dom:',
      '        specifier: 18.2.0',
      '        version: 18.2.0(react@18.2.0)',
      'packages:',
      '  /react-dom@18.2.0(react@18.2.0):',
      '    resolution: {integrity: sha512-x}',
      '  /@scope/pkg/1.0.0:',
      '    resolution: {integrity: sha512-y}',
      '',
    ].join('\n');
    expect(
      await summary(
        memory({
          'package.json': '{ "dependencies": { "react-dom": "18.2.0" } }',
          'pnpm-lock.yaml': pnpm,
        }),
      ),
    ).toEqual([
      '@scope/pkg@1.0.0 transitive pnpm-lock.yaml:11',
      'react-dom@18.2.0 direct package.json:1',
    ]);
  });

  it('marks only the version the project resolved as direct when pnpm holds two', async () => {
    const pnpm = [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      lodash:',
      '        specifier: 4.17.21',
      '        version: 4.17.21',
      '      other:',
      '        specifier: 1.0.0',
      '        version: 1.0.0',
      'packages:',
      '  lodash@4.17.15:',
      '    resolution: {integrity: sha512-a}',
      '  lodash@4.17.21:',
      '    resolution: {integrity: sha512-b}',
      '  other@1.0.0:',
      '    resolution: {integrity: sha512-c}',
      '',
    ].join('\n');
    const manifest =
      '{\n  "dependencies": {\n    "lodash": "4.17.21",\n    "other": "1.0.0"\n  }\n}\n';
    expect(await summary(memory({ 'package.json': manifest, 'pnpm-lock.yaml': pnpm }))).toEqual([
      'lodash@4.17.15 transitive pnpm-lock.yaml:12',
      'lodash@4.17.21 direct package.json:3',
      'other@1.0.0 direct package.json:4',
    ]);
  });

  it('skips a project whose lockfile cannot be read, without guessing versions', async () => {
    const repo: RepoReader = {
      files: ['a/package.json', 'a/package-lock.json', 'b/package.json'],
      readText: (file) =>
        file === 'a/package-lock.json'
          ? Promise.reject(new Error('too large'))
          : Promise.resolve('{ "dependencies": { "x": "1.0.0" } }'),
    };
    expect(await summary(repo)).toEqual(['x@1.0.0 direct b/package.json:1']);
  });

  it('is deterministic', async () => {
    expect(JSON.stringify(await npmDependencies.resolve(repo))).toBe(
      JSON.stringify(await npmDependencies.resolve(repo)),
    );
  });
});

describe('FR-SCA-01: yarn.lock, npm lockfile v1, and workspaces', () => {
  const manifest = (deps: Record<string, string>, extra = '') =>
    `{\n  "name": "demo",\n${extra}  "dependencies": {\n${Object.entries(deps)
      .map(([name, range]) => `    "${name}": "${range}"`)
      .join(',\n')}\n  }\n}\n`;

  const classic = [
    '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.',
    '# yarn lockfile v1',
    '',
    '',
    '"@scope/pkg@^1.0.0":',
    '  version "1.2.3"',
    '  resolved "https://registry.yarnpkg.com/@scope/pkg/-/pkg-1.2.3.tgz#abc"',
    '  integrity sha512-xxx',
    '  dependencies:',
    '    lodash "^4.17.0"',
    '',
    'lodash@^4.17.0, lodash@^4.17.15:',
    '  version "4.17.15"',
    '  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.15.tgz#def"',
    '',
    'left-pad@git+https://github.com/example/left-pad.git:',
    '  version "1.3.0"',
    '  resolved "git+https://github.com/example/left-pad.git#abc"',
    '',
  ].join('\n');

  it('reads a classic yarn.lock: direct by declared range, transitive otherwise, git sources skipped', async () => {
    const repo = memory({
      'package.json': manifest({ lodash: '^4.17.15', 'left-pad': 'github:example/left-pad' }),
      'yarn.lock': classic,
    });
    expect(await summary(repo)).toEqual([
      '@scope/pkg@1.2.3 transitive yarn.lock:5',
      'lodash@4.17.15 direct package.json:4',
    ]);
  });

  it('reads a Berry yarn.lock and skips workspaces, patches, and non-registry sources', async () => {
    const berry = [
      '__metadata:',
      '  version: 6',
      '  cacheKey: 8',
      '',
      '"lodash@npm:^4.17.15":',
      '  version: 4.17.15',
      '  resolution: "lodash@npm:4.17.15"',
      '  checksum: abc',
      '  languageName: node',
      '  linkType: hard',
      '',
      '"minimist@npm:^1.2.0, minimist@npm:^1.2.5":',
      '  version: 1.2.5',
      '  resolution: "minimist@npm:1.2.5"',
      '  languageName: node',
      '  linkType: hard',
      '',
      '"demo@workspace:.":',
      '  version: 0.0.0-use.local',
      '  resolution: "demo@workspace:."',
      '  languageName: unknown',
      '  linkType: soft',
      '',
      '"fsevents@patch:fsevents@npm:^2.3.2#~builtin<compat/fsevents>":',
      '  version: 2.3.2',
      '  resolution: "fsevents@patch:fsevents@npm:2.3.2#~builtin<compat/fsevents>::version=2.3.2"',
      '  linkType: hard',
      '',
    ].join('\n');
    const repo = memory({ 'package.json': manifest({ lodash: '^4.17.15' }), 'yarn.lock': berry });
    expect(await summary(repo)).toEqual([
      'lodash@4.17.15 direct package.json:4',
      'minimist@1.2.5 transitive yarn.lock:12',
    ]);
  });

  it('names a Berry npm alias by the package really installed', async () => {
    const berry = [
      '__metadata:',
      '  version: 6',
      '',
      '"esbuild@npm:esbuild-wasm@^0.23.0":',
      '  version: 0.23.0',
      '  resolution: "esbuild-wasm@npm:0.23.0"',
      '  linkType: hard',
      '',
    ].join('\n');
    const repo = memory({
      'package.json': manifest({ esbuild: 'npm:esbuild-wasm@^0.23.0' }),
      'yarn.lock': berry,
    });
    expect((await summary(repo)).map((line) => line.split(' ')[0])).toEqual([
      'esbuild-wasm@0.23.0',
    ]);
  });

  it('reads npm lockfile v1: top-level entries are direct, nested ones transitive', async () => {
    const lock = JSON.stringify(
      {
        lockfileVersion: 1,
        dependencies: {
          lodash: { version: '4.17.15' },
          express: {
            version: '4.17.1',
            dependencies: { qs: { version: '6.7.0' } },
          },
          local: { version: 'file:../local' },
        },
      },
      null,
      2,
    );
    const repo = memory({
      'package.json': manifest({ lodash: '^4.17.15', express: '^4.17.0' }),
      'package-lock.json': lock,
    });
    expect(await summary(repo)).toEqual([
      'express@4.17.1 direct package.json:5',
      'lodash@4.17.15 direct package.json:4',
      'qs@6.7.0 transitive package-lock.json:10',
    ]);
  });

  it('uses the lockfile at the workspace root for a member that has none', async () => {
    const repo = memory({
      'package.json': manifest({}, '  "workspaces": ["packages/*"],\n'),
      'packages/api/package.json': manifest({ lodash: '^4.17.15' }),
      'yarn.lock': classic,
    });
    expect(await summary(repo)).toContain('lodash@4.17.15 direct packages/api/package.json:4');
  });

  it('does not borrow the lockfile of a parent that is not a workspace root', async () => {
    const repo = memory({
      'package.json': manifest({ express: '4.19.2' }),
      'vendor/tool/package.json': manifest({ lodash: '^4.17.15' }),
      'yarn.lock': classic,
    });
    // The root reads its own yarn.lock; the vendored project, no workspace member, gets nothing.
    const found = await summary(repo);
    expect(found.filter((line) => line.includes('vendor/tool'))).toEqual([]);
    expect(found).toContain('lodash@4.17.15 transitive yarn.lock:12');
  });

  it('reads nothing from a damaged yarn.lock, rather than guessing versions', async () => {
    const repo = memory({
      'package.json': manifest({ lodash: '^4.17.15' }),
      'yarn.lock': '__metadata:\n  version: [unclosed',
    });
    expect(await summary(repo)).toEqual([]);
  });
});

describe('FR-SCA-01: why a dependency is installed, and whether only development uses it', () => {
  const manifest = JSON.stringify({
    dependencies: { express: '4.18.2' },
    devDependencies: { webpack: '5.0.0' },
  });
  const why = async (files: Record<string, string>) =>
    Object.fromEntries(
      (await npmDependencies.resolve(memory({ 'package.json': manifest, ...files }))).map((d) => [
        `${d.name}@${d.version}`,
        `${d.scope ?? '?'}: ${(d.via ?? []).join(' > ')}`,
      ]),
    );
  const EXPECTED = {
    'express@4.18.2': 'prod: express',
    'qs@6.11.0': 'prod: express > qs',
    'webpack@5.0.0': 'dev: webpack',
    'ws@8.0.0': 'dev: webpack > ws',
  };

  it('follows package-lock.json v3, with nested copies resolved the way Node does', async () => {
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { express: '4.18.2' } },
        'node_modules/express': { version: '4.18.2', dependencies: { qs: '6.11.0' } },
        'node_modules/qs': { version: '6.11.0' },
        'node_modules/webpack': { version: '5.0.0', dependencies: { ws: '8.0.0', qs: '6.9.0' } },
        'node_modules/webpack/node_modules/qs': { version: '6.9.0' },
        'node_modules/ws': { version: '8.0.0' },
      },
    };
    expect(await why({ 'package-lock.json': JSON.stringify(lock) })).toEqual({
      ...EXPECTED,
      // webpack's own nested qs is dev only; the top-level qs stays production through express.
      'qs@6.9.0': 'dev: webpack > qs',
    });
  });

  it('follows package-lock.json v1 requires', async () => {
    const lock = {
      lockfileVersion: 1,
      dependencies: {
        express: { version: '4.18.2', requires: { qs: '6.11.0' } },
        qs: { version: '6.11.0' },
        webpack: { version: '5.0.0', requires: { ws: '8.0.0' } },
        ws: { version: '8.0.0' },
      },
    };
    expect(await why({ 'package-lock.json': JSON.stringify(lock) })).toEqual(EXPECTED);
  });

  it('follows pnpm snapshots (v9) and package dependencies (v6)', async () => {
    const v9 = [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      express:',
      '        specifier: 4.18.2',
      '        version: 4.18.2',
      '    devDependencies:',
      '      webpack:',
      '        specifier: 5.0.0',
      '        version: 5.0.0',
      'packages:',
      '  express@4.18.2: {}',
      '  qs@6.11.0: {}',
      '  webpack@5.0.0: {}',
      '  ws@8.0.0: {}',
      'snapshots:',
      '  express@4.18.2:',
      '    dependencies:',
      '      qs: 6.11.0',
      '  qs@6.11.0: {}',
      '  webpack@5.0.0:',
      '    dependencies:',
      '      ws: 8.0.0',
      '  ws@8.0.0: {}',
    ].join('\n');
    expect(await why({ 'pnpm-lock.yaml': v9 })).toEqual(EXPECTED);
    const v6 = [
      "lockfileVersion: '6.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      express:',
      '        specifier: 4.18.2',
      '        version: 4.18.2',
      '    devDependencies:',
      '      webpack:',
      '        specifier: 5.0.0',
      '        version: 5.0.0',
      'packages:',
      '  /express@4.18.2:',
      '    dependencies:',
      '      qs: 6.11.0',
      '  /qs@6.11.0: {}',
      '  /webpack@5.0.0:',
      '    dependencies:',
      '      ws: 8.0.0',
      '  /ws@8.0.0: {}',
    ].join('\n');
    expect(await why({ 'pnpm-lock.yaml': v6 })).toEqual(EXPECTED);
  });

  it('follows yarn.lock, classic and Berry', async () => {
    const classic = [
      '# yarn lockfile v1',
      '',
      'express@4.18.2:',
      '  version "4.18.2"',
      '  resolved "https://registry.yarnpkg.com/express/-/express-4.18.2.tgz#a"',
      '  dependencies:',
      '    qs "6.11.0"',
      '',
      'qs@6.11.0:',
      '  version "6.11.0"',
      '  resolved "https://registry.yarnpkg.com/qs/-/qs-6.11.0.tgz#b"',
      '',
      'webpack@5.0.0:',
      '  version "5.0.0"',
      '  resolved "https://registry.yarnpkg.com/webpack/-/webpack-5.0.0.tgz#c"',
      '  dependencies:',
      '    ws "8.0.0"',
      '',
      'ws@8.0.0:',
      '  version "8.0.0"',
      '  resolved "https://registry.yarnpkg.com/ws/-/ws-8.0.0.tgz#d"',
      '',
    ].join('\n');
    expect(await why({ 'yarn.lock': classic })).toEqual(EXPECTED);
    const berry = [
      '__metadata:',
      '  version: 6',
      '',
      '"express@npm:4.18.2":',
      '  version: 4.18.2',
      '  resolution: "express@npm:4.18.2"',
      '  dependencies:',
      '    qs: 6.11.0',
      '',
      '"qs@npm:6.11.0":',
      '  version: 6.11.0',
      '  resolution: "qs@npm:6.11.0"',
      '',
      '"webpack@npm:5.0.0":',
      '  version: 5.0.0',
      '  resolution: "webpack@npm:5.0.0"',
      '  dependencies:',
      '    ws: 8.0.0',
      '',
      '"ws@npm:8.0.0":',
      '  version: 8.0.0',
      '  resolution: "ws@npm:8.0.0"',
      '',
    ].join('\n');
    expect(await why({ 'yarn.lock': berry })).toEqual(EXPECTED);
  });

  it('says nothing about packages when there is no lockfile edge data', async () => {
    expect(await why({})).toEqual({
      'express@4.18.2': 'prod: express',
      'webpack@5.0.0': 'dev: webpack',
    });
  });
});

describe('FR-SCA-04: the unchanged files a changed npm project needs', () => {
  const all = [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'apps/web/package.json',
    'apps/web/src/index.ts',
    'tools/lib/package.json',
    'tools/lib/package-lock.json',
    'node_modules/x/package.json',
  ];

  it('gives a changed lockfile every project below it, never installed packages', () => {
    expect(npmDependencies.companions?.(['pnpm-lock.yaml'], all)).toEqual([
      'apps/web/package.json',
      'package.json',
      'pnpm-workspace.yaml',
      'tools/lib/package-lock.json',
      'tools/lib/package.json',
    ]);
  });

  it('gives a nested lockfile only its own project', () => {
    expect(npmDependencies.companions?.(['tools/lib/package-lock.json'], all)).toEqual([
      'tools/lib/package.json',
    ]);
  });

  it('gives a changed package.json its lockfile and the workspace root above it', () => {
    expect(npmDependencies.companions?.(['apps/web/package.json'], all)).toEqual([
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ]);
  });

  it('names nothing for source files', () => {
    expect(npmDependencies.companions?.(['apps/web/src/index.ts'], all)).toEqual([]);
  });

  it('resolves a lockfile-only change once its companions are added', async () => {
    const files = {
      'package.json': JSON.stringify({ name: 'demo', dependencies: { axios: '^0.21.0' } }),
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: { '': {}, 'node_modules/axios': { version: '0.21.1' } },
      }),
    };
    const changed = ['package-lock.json'];
    const companions = npmDependencies.companions?.(changed, Object.keys(files)) ?? [];
    expect(await summary(memory(files))).toEqual(
      await summary({ ...memory(files), files: [...changed, ...companions] }),
    );
    expect(await summary({ ...memory(files), files: changed })).toEqual([]);
  });
});
