import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { buildCallGraph } from './call-graph.ts';
import { describePackage, parsePnpmWorkspace } from './workspace.ts';
import type { PackageInfo } from './workspace.ts';
import { createJsTsParsers } from './parsers.ts';
import type { JsTsParsers } from './parsers.ts';
import { extractRoutes } from './routes.ts';

let parsers: JsTsParsers;
beforeAll(async () => {
  parsers = await createJsTsParsers();
});

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures/js-ts');

/** The .ts files of a fixture, by path inside it. */
function fixtureSources(name: string): Map<string, string> {
  const root = path.join(FIXTURES, name);
  const sources = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.ts')) {
        sources.set(
          path.relative(root, full).split(path.sep).join('/'),
          readFileSync(full, 'utf8'),
        );
      }
    }
  };
  walk(root);
  return sources;
}

function graphOf(sources: Map<string, string>) {
  const routes = [...sources].flatMap(([file, source]) => extractRoutes(parsers, file, source));
  return buildCallGraph(parsers, sources, routes);
}

/** `caller -> callee` by function name, for readable expectations. */
function edges(graph: ReturnType<typeof graphOf>): string[] {
  const names = new Map(graph.functions.map((f) => [f.id, f.name]));
  return graph.calls.map((c) => `${names.get(c.from)} -> ${names.get(c.to)}`).toSorted();
}

describe('FR-REACH-01: the js-ts call graph', () => {
  it('follows a NestJS controller into the service it holds, and finds the route handlers', () => {
    const graph = graphOf(fixtureSources('nestjs-basic'));
    expect(edges(graph)).toContain('UsersController.search -> UsersService.searchByName');
    expect(edges(graph)).toContain('UsersController.findOne -> UsersService.findById');
    const search = graph.entries.find((e) => e.path === '/users/search');
    const handler = graph.functions.find((f) => f.id === search?.function);
    expect(handler?.name).toBe('UsersController.search');
    expect(search?.guards).toEqual(['AuthGuard']);
    // A handler whose body calls nothing in the repository has no outgoing edge.
    const remove = graph.entries.find((e) => e.method === 'DELETE');
    expect(graph.functions.find((f) => f.id === remove?.function)?.name).toBe(
      'ReportsController.remove',
    );
  });

  it('finds the inline handlers of an Express router', () => {
    const graph = graphOf(fixtureSources('express-basic'));
    const entry = graph.entries.find((e) => e.method === 'DELETE' && e.path === '/users/:id');
    expect(entry?.guards).toEqual([]);
    expect(graph.functions.find((f) => f.id === entry?.function)?.file).toBe('src/routes/users.ts');
  });

  it('resolves named, default, aliased, namespace and required imports, across folders', () => {
    const graph = graphOf(
      new Map([
        [
          'src/a.ts',
          [
            "import def, { named, other as renamed } from './lib/b';",
            "import * as ns from './lib/b.js';",
            "const { viaRequire } = require('./lib/c');",
            'export function main() {',
            '  def();',
            '  named();',
            '  renamed();',
            '  ns.named();',
            '  viaRequire();',
            '}',
          ].join('\n'),
        ],
        [
          'src/lib/b.ts',
          [
            'export default function theDefault() {}',
            'export function named() {}',
            'function otherLocal() {}',
            'export { otherLocal as other };',
          ].join('\n'),
        ],
        [
          'src/lib/c.js',
          'function viaRequire() {}\nmodule.exports = { viaRequire };\nexport { viaRequire };',
        ],
      ]),
    );
    expect(edges(graph)).toEqual([
      'main -> named',
      'main -> otherLocal',
      'main -> theDefault',
      'main -> viaRequire',
    ]);
  });

  it('resolves this.method, links a function to the callbacks defined in it, and attributes calls to the inner function', () => {
    const graph = graphOf(
      new Map([
        [
          'a.ts',
          [
            'class A {',
            '  run() {',
            '    this.step();',
            '    items.map((x) => helper(x));',
            '  }',
            '  step() {}',
            '}',
            'function helper(x) {}',
          ].join('\n'),
        ],
      ]),
    );
    expect(edges(graph)).toEqual([
      '(anonymous) -> helper',
      'A.run -> (anonymous)',
      'A.run -> A.step',
    ]);
  });

  it('leaves out calls it cannot resolve, including packages and unknown receivers', () => {
    const graph = graphOf(
      new Map([
        [
          'a.ts',
          [
            "import { thing } from 'some-package';",
            "import { gone } from './missing';",
            'function f(obj) {',
            '  thing();',
            '  gone();',
            '  obj.method();',
            '  unknown();',
            '  console.log(1);',
            '}',
          ].join('\n'),
        ],
      ]),
    );
    expect(graph.calls).toEqual([]);
  });

  it('is the same for the same files in any order', () => {
    const files: [string, string][] = [
      ['x.ts', "import { y } from './y';\nexport function x() { y(); }"],
      ['y.ts', 'export function y() {}'],
    ];
    expect(graphOf(new Map(files))).toEqual(graphOf(new Map(files.toReversed())));
  });

  it('records the calls into packages: default, namespace, named, subpath, scoped, require', () => {
    const graph = graphOf(
      new Map([
        [
          'a.ts',
          [
            "import _ from 'lodash';",
            "import * as ns from 'pkg-ns';",
            "import { merge as m } from 'lodash';",
            "import template from 'lodash/template';",
            "import { go } from '@scope/tool/sub';",
            "const yaml = require('js-yaml');",
            "import local from './local';",
            'export function f() {',
            '  _.template(1);',
            '  ns.run();',
            '  m();',
            '  template();',
            '  go();',
            '  yaml.load();',
            '  local();',
            '  console.log(1);',
            '}',
          ].join('\n'),
        ],
        ['local.ts', 'export default function local() {}'],
      ]),
    );
    expect(graph.externals?.map((e) => `${e.module}.${e.symbol}`)).toEqual([
      '@scope/tool.go',
      'js-yaml.load',
      'lodash.merge',
      'lodash.template',
      'pkg-ns.run',
    ]);
  });
});

describe('FR-REACH-01: CommonJS apps, constructor functions and named handlers', () => {
  // The shape of OWASP NodeGoat: handler objects built with `new`, routes naming their handlers.
  const app = new Map([
    [
      'routes/index.js',
      [
        'const Contributions = require("./contributions");',
        'const util = require("./util");',
        'module.exports = (app, db) => {',
        '  const contributions = new Contributions(db);',
        '  app.get("/contributions", requireAuth, contributions.display);',
        '  app.post("/contributions", contributions.update);',
        '  app.get("/ping", ping);',
        '  app.get("/inline", requireAuth, (req, res) => res.send(util.format(req)));',
        '  app.get("/missing", nowhere.handler);',
        '};',
        'function ping(req, res) { res.send("pong"); }',
      ].join('\n'),
    ],
    [
      'routes/contributions.js',
      [
        'const dao = require("../data/dao");',
        'function Contributions(db) {',
        '  const self = this;',
        '  this.display = (req, res) => { self.load(); this.render(res); };',
        '  this.update = function (req, res) { dao.save(req.body); };',
        '  this.render = (res) => res.send("ok");',
        '}',
        'Contributions.prototype.load = function () { dao.read(); };',
        'module.exports = Contributions;',
      ].join('\n'),
    ],
    [
      'data/dao.js',
      [
        'exports.save = function (body) { eval(body.x); };',
        'exports.read = () => 1;',
        'module.exports.unused = () => 2;',
      ].join('\n'),
    ],
    ['routes/util.js', 'function format(x) { return x; }\nmodule.exports = { format };\n'],
  ]);

  it('finds a named handler through new, require and module.exports', () => {
    const graph = graphOf(app);
    const names = new Map(graph.functions.map((f) => [f.id, f.name]));
    expect(
      graph.entries.map(
        (e) => `${e.method} ${e.path} -> ${names.get(e.function)} ${e.guards.join()}`,
      ),
    ).toEqual([
      'GET /contributions -> Contributions.display requireAuth',
      'POST /contributions -> Contributions.update ',
      'GET /ping -> ping ',
      'GET /inline -> (anonymous) requireAuth',
    ]);
  });

  it('follows this.method(), prototype methods and CommonJS exports through the handlers', () => {
    const graph = graphOf(app);
    expect(edges(graph)).toEqual(
      expect.arrayContaining([
        'Contributions.display -> Contributions.load',
        'Contributions.display -> Contributions.render',
        'Contributions.update -> save',
        'Contributions.load -> read',
      ]),
    );
    // Defining the methods is not running them.
    expect(edges(graph).filter((e) => e.startsWith('Contributions ->'))).toEqual([]);
  });

  it('calls a module that exports a function directly', () => {
    const graph = graphOf(
      new Map([
        ['f.js', 'function format(x) { return x; } module.exports = format;'],
        ['g.js', 'const fmt = require("./f"); function g() { fmt(1); }'],
      ]),
    );
    expect(edges(graph)).toEqual(['g -> format']);
  });

  it('follows require("./x").Name, as NodeGoat imports its data access classes', () => {
    const graph = graphOf(
      new Map([
        ['dao.js', 'function Dao() { this.find = (q) => q; } module.exports.Dao = Dao;'],
        [
          'h.js',
          'const D = require("./dao").Dao; function h() { const dao = new D(); dao.find(1); }',
        ],
      ]),
    );
    expect(edges(graph)).toEqual(['h -> Dao.find']);
  });

  it('does not guess when two different classes share a variable name', () => {
    const graph = graphOf(
      new Map([
        [
          'a.js',
          [
            'class A { go() {} }',
            'class B { go() {} }',
            'function f() { const x = new A(); x.go(); }',
            'function g() { const x = new B(); x.go(); }',
          ].join('\n'),
        ],
      ]),
    );
    expect(edges(graph)).toEqual([]);
  });
});

describe('FR-REACH-01: handlers made by a factory function', () => {
  // The shape of OWASP Juice Shop: `app.get(path, search())`, where `search` returns the handler.
  const app = new Map([
    [
      'server.ts',
      [
        'import { search } from "./routes/search";',
        'const app = express();',
        'app.get("/search", search());',
        'app.get("/plain", (req, res) => res.end());',
      ].join('\n'),
    ],
    [
      'routes/search.ts',
      [
        'export function search() {',
        '  const helper = (x) => x;',
        '  return (req, res, next) => { find(req.query.q); };',
        '}',
        'function find(q) {}',
      ].join('\n'),
    ],
  ]);

  it('makes the returned function the entry point, not the factory or its helpers', () => {
    const graph = graphOf(app);
    const names = new Map(graph.functions.map((f) => [f.id, `${f.name}@${f.startLine}`]));
    expect(graph.entries.map((e) => `${e.method} ${e.path} -> ${names.get(e.function)}`)).toEqual([
      'GET /search -> (anonymous)@3',
      'GET /plain -> (anonymous)@4',
    ]);
  });
});

/** A graph of `files`; entries named `package.json` are the repository's packages. */
function resolverGraph(files: Record<string, string>) {
  const sources = new Map<string, string>();
  const packages: PackageInfo[] = [];
  for (const [file, text] of Object.entries(files)) {
    if (file.endsWith('package.json')) {
      const info = describePackage(file, text);
      if (info !== undefined) {
        packages.push(info);
      }
    } else {
      sources.set(file, text);
    }
  }
  const routes = [...sources].flatMap(([file, source]) => extractRoutes(parsers, file, source));
  return buildCallGraph(parsers, sources, routes, packages);
}

const pkg = (value: object) => JSON.stringify(value);
/** The repository's workspace declaration: only the folders it lists are packages. */
const root = { 'package.json': pkg({ private: true, workspaces: ['packages/*'] }) };

describe('FR-REACH-01: barrels (re-export files)', () => {
  const impl = { 'src/x.ts': 'export function f() {}\nexport default function d() {}' };

  it('follows export * from', () => {
    const graph = resolverGraph({
      ...impl,
      'src/index.ts': "export * from './x';",
      'src/app.ts': "import { f } from './index';\nexport function main() { f(); }",
    });
    expect(edges(graph)).toEqual(['main -> f']);
  });

  it('follows export { f } from, export { f as g } from and export { default as h } from', () => {
    const graph = resolverGraph({
      ...impl,
      'src/index.ts': "export { f as g, default as h } from './x';",
      'src/app.ts': "import { g, h } from './index';\nexport function main() { g(); h(); }",
    });
    expect(edges(graph)).toEqual(['main -> d', 'main -> f']);
  });

  it('follows a chain of barrels and a name imported then exported', () => {
    const graph = resolverGraph({
      ...impl,
      'src/a.ts': "export * from './x';",
      'src/b.ts': "export { f } from './a';",
      'src/c.ts': "import { f } from './b';\nexport { f };",
      'src/app.ts':
        "import { f } from './c';\nimport * as ns from './b';\nexport function main() { f(); ns.f(); }",
    });
    expect(edges(graph)).toEqual(['main -> f']);
  });

  it('gives no edge for a cycle, for two sources of one name, or for a chain that is too long', () => {
    const chain: Record<string, string> = { 'src/c0.ts': "export * from './x';" };
    for (let i = 1; i <= 10; i += 1) {
      chain[`src/c${String(i)}.ts`] = `export * from './c${String(i - 1)}';`;
    }
    const graph = resolverGraph({
      'src/a.ts': "export * from './b';",
      'src/b.ts': "export * from './a';\nexport * from './x';",
      'src/x.ts': 'export function f() {}',
      'src/y.ts': 'export function f() {}',
      'src/two.ts': "export * from './x';\nexport * from './y';",
      ...chain,
      'src/app.ts': [
        "import { f } from './a';",
        "import { f as g } from './two';",
        "import { f as h } from './c10';",
        'export function main() { f(); g(); h(); }',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual([]);
  });

  it('prefers an explicit export over a star one', () => {
    const graph = resolverGraph({
      'src/x.ts': 'export function f() {}',
      'src/y.ts': 'export function f() {}',
      'src/index.ts': "export * from './x';\nexport { f } from './y';",
      'src/app.ts': "import { f } from './index';\nexport function main() { f(); }",
    });
    const wanted = graph.functions.find((f) => f.file === 'src/y.ts')?.id;
    expect(wanted).toBeDefined();
    expect(graph.calls.map((c) => c.to)).toEqual([wanted]);
  });
});

describe('FR-REACH-01: workspace packages', () => {
  const core = {
    ...root,
    'packages/core/package.json': pkg({ name: '@shop/core', main: 'dist/index.js' }),
    'packages/core/src/index.ts': "export { price } from './price';",
    'packages/core/src/price.ts': 'export function price() {}',
    'packages/core/src/extra.ts': 'export function extra() {}',
  };
  const api = (dependencies: object = { '@shop/core': '1.0.0' }) => ({
    'packages/api/package.json': pkg({ name: '@shop/api', dependencies }),
  });
  const caller = {
    'packages/api/src/a.ts':
      "import { price } from '@shop/core';\nexport function a() { price(); }",
  };

  it('maps the package name to its folder and finds the entry through its source counterpart', () => {
    expect(edges(resolverGraph({ ...core, ...api(), ...caller }))).toEqual(['a -> price']);
  });

  it('follows a subpath, and an exports map when there is one', () => {
    const graph = resolverGraph({
      ...core,
      'packages/core/package.json': pkg({
        name: '@shop/core',
        exports: {
          '.': './dist/index.js',
          './extra': { types: './dist/extra.d.ts' },
        },
      }),
      ...api(),
      'packages/api/src/a.ts': [
        "import { extra } from '@shop/core/extra';",
        "import { price } from '@shop/core/src/price';",
        'export function a() { extra(); price(); }',
      ].join('\n'),
    });
    // `./src/price` is not in the exports map, so it cannot be imported.
    expect(edges(graph)).toEqual(['a -> extra']);
  });

  it('follows a subpath when the package has no exports map', () => {
    const graph = resolverGraph({
      ...core,
      ...api(),
      'packages/api/src/a.ts':
        "import { extra } from '@shop/core/extra';\nexport function a() { extra(); }",
    });
    expect(edges(graph)).toEqual(['a -> extra']);
  });

  it('uses src/index when the package names no usable entry', () => {
    const graph = resolverGraph({
      ...core,
      'packages/core/package.json': pkg({ name: '@shop/core' }),
      ...api(),
      ...caller,
    });
    expect(edges(graph)).toEqual(['a -> price']);
  });

  it('does not resolve a package the importing code does not depend on, or a name two packages claim', () => {
    expect(edges(resolverGraph({ ...core, ...api({}), ...caller }))).toEqual([]);
    const twice = resolverGraph({
      ...core,
      ...api(),
      'packages/copy/package.json': pkg({ name: '@shop/core' }),
      'packages/copy/src/index.ts': 'export function price() {}',
      ...caller,
    });
    expect(edges(twice)).toEqual([]);
  });

  it('leaves an ordinary package alone, and gives nothing without package.json files', () => {
    const files = {
      ...api({ lodash: '1.0.0' }),
      'packages/api/src/a.ts': "import { price } from 'lodash';\nexport function a() { price(); }",
      'packages/lodash/src/index.ts': 'export function price() {}',
    };
    expect(edges(resolverGraph(files))).toEqual([]);
    const changed = resolverGraph({
      'packages/core/src/price.ts': 'export function price() {}',
      ...caller,
    });
    expect(edges(changed)).toEqual([]);
  });
});

describe('FR-REACH-01: calls on objects whose type is declared', () => {
  // The shape of the marketplace app: an injected context, a `ReturnType` alias, a returned object.
  const app = {
    ...root,
    'packages/core/package.json': pkg({ name: '@shop/core', main: 'dist/index.js' }),
    'packages/core/src/orders.ts': 'export class OrderService {\n  find() {}\n  rename() {}\n}',
    'packages/core/src/index.ts': [
      "import { OrderService } from './orders';",
      "export * from './helpers';",
      "import { runHelper } from './helpers';",
      'export function createCore(deps: number) {',
      '  const orders = new OrderService();',
      '  const tools = { run() {}, helper: runHelper };',
      '  return { orders, audit: new Audit(), hello: () => 1, runHelper };',
      '}',
      'export type Core = ReturnType<typeof createCore>;',
      'class Audit { record() {} }',
    ].join('\n'),
    'packages/core/src/helpers.ts': 'export function runHelper() {}',
    'packages/api/package.json': pkg({ name: '@shop/api', dependencies: { '@shop/core': '1' } }),
    'packages/api/src/types.ts': [
      "import type { Core } from '@shop/core';",
      'export interface AppContext { core: Core; n: number }',
    ].join('\n'),
  };
  const withRoute = (route: string) =>
    resolverGraph({
      ...app,
      'packages/api/src/route.ts': ["import type { AppContext } from './types';", route].join('\n'),
    });

  it('follows a destructured parameter, an interface property, ReturnType and the returned object', () => {
    const graph = withRoute(
      'export function route({ core }: AppContext) { return () => { core.orders.find(); core.audit.record(); core.hello(); core.runHelper(); }; }',
    );
    expect(edges(graph)).toEqual(
      [
        'route -> (anonymous)',
        'createCore -> hello',
        '(anonymous) -> Audit.record',
        '(anonymous) -> OrderService.find',
        '(anonymous) -> hello',
        '(anonymous) -> runHelper',
      ].toSorted(),
    );
  });

  it('follows a plain parameter, a class, a type literal, and this.a.b.m()', () => {
    const graph = resolverGraph({
      'a.ts': [
        'class Svc { go() {} }',
        'type Box = { svc: Svc };',
        'interface Holder { box: Box }',
        'export function viaParam(s: Svc) { s.go(); }',
        'export function viaChain(h: Holder) { h.box.svc.go(); }',
        'export class Ctl {',
        '  private readonly h: Holder;',
        '  run() { this.h.box.svc.go(); }',
        '}',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual(['Ctl.run -> Svc.go', 'viaChain -> Svc.go', 'viaParam -> Svc.go']);
  });

  it('does not follow any, unknown, unions, generics, interface methods or name-only lookalikes', () => {
    const graph = resolverGraph({
      'a.ts': [
        'class Svc { find() {} }',
        'class Other { find() {} }',
        'interface Api { find(): void; svc?: Svc }',
        'interface Gen<T> { svc: Svc }',
        'export function f1(s: any) { s.find(); }',
        'export function f2(s: unknown) { s.find(); }',
        'export function f3(s: Svc | Other) { s.find(); }',
        'export function f4(s: Gen<number>) { s.svc.find(); }',
        'export function f5(s: Api) { s.find(); }',
        'export function f6(s) { s.find(); }',
        'export function f7<Svc>(s: Svc) { s.find(); }',
        'export function f8(s: Svc[]) { s.find(); }',
        'export function f9(s: Gen) { s.svc.find(); }',
      ].join('\n'),
    });
    // f5: an interface method has no body. f9: a generic interface.
    expect(edges(graph)).toEqual([]);
  });

  it('gives no edge for ambiguous names, spreads, several returns, shadowing, alias cycles or long chains', () => {
    const aliases = Array.from(
      { length: 12 },
      (_, i) => `type T${String(i)} = T${String(i + 1)};`,
    ).join('\n');
    const graph = resolverGraph({
      'a.ts': [
        'class Svc { go() {} }',
        'interface Twice { svc: Svc }',
        'interface Twice { svc: Svc }',
        'export function f1(t: Twice) { t.svc.go(); }',
        'function make() { return { ...extra, svc: new Svc() }; }',
        'type Made = ReturnType<typeof make>;',
        'export function f2(m: Made) { m.svc.go(); }',
        'function two(a: boolean) { if (a) { return { svc: new Svc() }; } return { svc: new Svc() }; }',
        'export function f3(m: ReturnType<typeof two>) { m.svc.go(); }',
        'export function f4(s: Svc) { return () => { const s = 5; s.go(); }; }',
        'type A = B; type B = A;',
        'export function f5(a: A) { a.go(); }',
        `${aliases}\ntype T12 = Svc;`,
        'export function f6(t: T0) { t.go(); }',
        'function dup() { return { go() {}, go() {} }; }',
        'export function f7(d: ReturnType<typeof dup>) { d.go(); }',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual(['f4 -> (anonymous)']);
  });

  it('is deterministic: the same files give the same graph, in any order', () => {
    const files = {
      ...app,
      'packages/api/src/route.ts':
        'import type { AppContext } from "./types";\nexport function route({ core }: AppContext) { core.orders.find(); }',
    };
    const first = JSON.stringify(resolverGraph(files));
    expect(JSON.stringify(resolverGraph(files))).toBe(first);
    expect(JSON.stringify(resolverGraph(Object.fromEntries(Object.entries(files).reverse())))).toBe(
      first,
    );
    expect(first).toContain('OrderService.find');
  });
});

/** `caller@line -> callee@line`, to tell apart functions that share a name. */
function edgesAt(graph: ReturnType<typeof resolverGraph>): string[] {
  const named = new Map(graph.functions.map((f) => [f.id, `${f.name}@${String(f.startLine)}`]));
  return graph.calls.map((c) => `${named.get(c.from)} -> ${named.get(c.to)}`).toSorted();
}

describe('FR-REACH-01: the resolver audit fixes', () => {
  it('H1: a file with thousands of typed parameters is described in linear time', () => {
    const source = [
      'interface Foo { a: number }',
      ...Array.from({ length: 5_000 }, (_, i) => `export function f${String(i)}(a: Foo) {}`),
    ].join('\n');
    const started = performance.now();
    const graph = resolverGraph({ 'big.ts': source });
    expect(graph.functions).toHaveLength(5_000);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  const pkgFiles = (exportsField: object, extra: Record<string, string> = {}) => ({
    ...root,
    'packages/core/package.json': pkg({ name: '@shop/core', exports: exportsField }),
    'packages/core/src/index.ts': 'export function main() {}',
    'packages/core/src/browser.ts': 'export function main() {}',
    'packages/core/src/utils.ts': 'export function utils() {}',
    'packages/core/src/generic/utils.ts': 'export function generic() {}',
    'packages/core/src/features/a.ts': 'export function featureA() {}',
    'packages/core/src/generic/features/a.ts': 'export function wrong() {}',
    'packages/api/package.json': pkg({ name: '@shop/api', dependencies: { '@shop/core': '1' } }),
    ...extra,
  });

  it('M1: an exact exports key beats a pattern, and the longest pattern prefix wins', () => {
    const graph = resolverGraph({
      ...pkgFiles({
        './*': './src/generic/*.ts',
        './features/*': './src/features/*.ts',
        './utils': './src/utils.ts',
      }),
      'packages/api/src/a.ts': [
        "import { utils } from '@shop/core/utils';",
        "import { featureA } from '@shop/core/features/a';",
        'export function a() { utils(); featureA(); }',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual(['a -> featureA', 'a -> utils']);
  });

  it('M2: only the node, import, require and types conditions are followed, default last', () => {
    const call = {
      'packages/api/src/a.ts':
        "import { main } from '@shop/core';\nexport function a() { main(); }",
    };
    const browser = resolverGraph({
      ...pkgFiles({ '.': { browser: './src/browser.ts', default: './src/index.ts' } }),
      ...call,
    });
    expect(browser.calls.map((c) => c.to)).toEqual([
      browser.functions.find((f) => f.file === 'packages/core/src/index.ts')?.id,
    ]);
    // With only a browser build, the entry falls back to the package's source index.
    const only = resolverGraph({ ...pkgFiles({ '.': { browser: './src/browser.ts' } }), ...call });
    expect(only.calls.map((c) => c.to)).toEqual([
      only.functions.find((f) => f.file === 'packages/core/src/index.ts')?.id,
    ]);
  });

  it('follows only what `exports` lists: `main` is not used, and no "." entry means no bare import', () => {
    const graph = resolverGraph({
      ...pkgFiles({ './utils': './src/utils.ts' }),
      'packages/core/package.json': pkg({
        name: '@shop/core',
        main: './src/index.ts',
        exports: { './utils': './src/utils.ts' },
      }),
      'packages/api/src/a.ts': [
        "import { main } from '@shop/core';",
        "import { utils } from '@shop/core/utils';",
        'export function a() { main(); utils(); }',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual(['a -> utils']);
  });

  it('M3: only packages a workspace declaration lists are packages of the repository', () => {
    const files = {
      'package.json': pkg({
        workspaces: ['packages/*', '!packages/legacy'],
        dependencies: { express: '4' },
      }),
      'examples/x/package.json': pkg({ name: 'express' }),
      'examples/x/src/index.ts': 'export function Router() {}',
      'packages/legacy/package.json': pkg({ name: 'legacy' }),
      'packages/legacy/src/index.ts': 'export function old() {}',
      'packages/app/package.json': pkg({
        name: 'app',
        dependencies: { legacy: '1', express: '4' },
      }),
      'packages/app/src/a.ts': [
        "import { Router } from 'express';",
        "import { old } from 'legacy';",
        'export function a() { Router(); old(); }',
      ].join('\n'),
    };
    expect(edges(resolverGraph(files))).toEqual([]);
    // Without a workspace declaration no folder is a package.
    const undeclared = { ...files, 'package.json': pkg({ dependencies: { express: '4' } }) };
    undeclared['packages/app/package.json'] = pkg({ name: 'app', dependencies: { legacy: '1' } });
    expect(edges(resolverGraph(undeclared))).toEqual([]);
  });

  it('M3: workspaces as { packages }, ** globs, and pnpm-workspace.yaml in its list form', () => {
    const lib = {
      'libs/deep/er/package.json': pkg({ name: '@shop/deep' }),
      'libs/deep/er/src/index.ts': 'export function deep() {}',
      'apps/web/package.json': pkg({ name: 'web', dependencies: { '@shop/deep': '1' } }),
      'apps/web/src/a.ts': "import { deep } from '@shop/deep';\nexport function a() { deep(); }",
    };
    const declared = { 'package.json': pkg({ workspaces: { packages: ['libs/**', 'apps/*'] } }) };
    expect(edges(resolverGraph({ ...declared, ...lib }))).toEqual(['a -> deep']);
    expect(
      parsePnpmWorkspace(
        'packages:\n  - \'libs/**\'\n  - apps/* # web\n  - "!apps/old"\nother: 1\n',
      ),
    ).toEqual(['libs/**', 'apps/*', '!apps/old']);
    expect(parsePnpmWorkspace('packages: [a, b]\n')).toBeUndefined();
    expect(parsePnpmWorkspace('catalog:\n  x: 1\n')).toBeUndefined();
    const graph = buildCallGraph(
      parsers,
      new Map(Object.entries(lib).filter(([file]) => file.endsWith('.ts'))),
      [],
      Object.entries(lib)
        .filter(([file]) => file.endsWith('package.json'))
        .flatMap(([file, text]) => describePackage(file, text) ?? []),
      [{ dir: '', patterns: ['libs/**', 'apps/*'] }],
    );
    expect(edges(graph)).toEqual(['a -> deep']);
  });

  it('M4: a package.json under node_modules is not a package of the repository', () => {
    const graph = resolverGraph({
      'package.json': pkg({ workspaces: ['**'] }),
      'packages/core/package.json': pkg({ name: '@shop/core' }),
      'packages/core/src/index.ts': 'export function price() {}',
      'packages/api/package.json': pkg({ name: '@shop/api', dependencies: { '@shop/core': '1' } }),
      'packages/api/node_modules/@shop/core/package.json': pkg({ name: '@shop/core' }),
      'packages/api/src/a.ts':
        "import { price } from '@shop/core';\nexport function a() { price(); }",
    });
    expect(edges(graph)).toEqual(['a -> price']);
  });

  it('M5: a class in a namespace or a function body is not the top-level class of that name', () => {
    const graph = resolverGraph({
      'a.ts': [
        'class Core { run() {} }',
        'namespace N { export class Core { run() {} } }',
        'function make() { class Core { run() {} } return Core; }',
        'export function f(c: Core) { c.run(); }',
      ].join('\n'),
    });
    expect(edgesAt(graph)).toEqual(['f@4 -> Core.run@1']);
    const twice = resolverGraph({
      'b.ts': [
        'class Core { run() {} }',
        'export class Other {}',
        'class Core { go() {} }',
        'export function f(c: Core) { c.run(); }',
      ].join('\n'),
    });
    expect(edges(twice)).toEqual([]);
  });

  it('a `this.p.m()` inside a class whose name is declared twice gives no edge', () => {
    const graph = resolverGraph({
      'c.ts': [
        'class Orders { req() {} }',
        'class Svc { constructor(private orders: Orders) {} run() { this.orders.req(); } }',
        'class Svc { go() {} }',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual([]);
  });

  it('keeps the root export of a package with more subpaths than it keeps', () => {
    const many: Record<string, string> = {};
    for (let i = 0; i < 501; i += 1) {
      many[`./s${String(i)}`] = `./src/s${String(i)}.ts`;
    }
    const graph = resolverGraph({
      ...pkgFiles({ ...many, '.': './src/index.ts' }),
      'packages/api/src/a.ts':
        "import { main } from '@shop/core';\nexport function a() { main(); }",
    });
    expect(edges(graph)).toEqual(['a -> main']);
  });

  it('M6: a type declared inside a function hides an imported type of that name', () => {
    const graph = resolverGraph({
      'core.ts': 'export interface Core { orders: Orders }\nexport class Orders { req() {} }',
      'a.ts': [
        "import type { Core } from './core';",
        'export function f() {',
        '  interface Core { orders: { req(): void } }',
        '  function g(c: Core) { c.orders.req(); }',
        '}',
        'export function h(c: Core) { c.orders.req(); }',
      ].join('\n'),
    });
    expect(edgesAt(graph)).toEqual(['f@2 -> g@4', 'h@6 -> Orders.req@2']);
  });

  it('L1: a static method or a setter is not an instance method', () => {
    const graph = resolverGraph({
      'a.ts': [
        'class K { static make() {} val2() {} }',
        'class S { set go(v: number) {} }',
        'export function f(x: K) { x.make(); x.val2(); }',
        'export function g(x: S) { x.go(); }',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual(['f -> K.val2']);
  });

  it('L2: no edge on a declared type when a class extending it overrides the method', () => {
    const graph = resolverGraph({
      'a.ts': [
        'export class Base { m() {} n() {} }',
        'export class Sub extends Base { m() {} }',
        'export function f(x: Base) { x.m(); x.n(); }',
      ].join('\n'),
    });
    expect(edgesAt(graph)).toEqual(['f@3 -> Base.n@1']);
  });

  it('L3: ReturnType of a reassigned let is not followed', () => {
    const graph = resolverGraph({
      'a.ts': [
        'class A { go() {} }',
        'let mk = () => ({ svc: new A() });',
        'mk = () => ({ svc: new B() });',
        'type T = ReturnType<typeof mk>;',
        'export function f(t: T) { t.svc.go(); }',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual([]);
  });

  it('L6: a parameter or local with the name of an import or function hides it', () => {
    const graph = resolverGraph({
      'a.ts': 'export function run() {}',
      'b.ts': [
        "import { run } from './a';",
        'function top() {}',
        'export function f(run) { run(); }',
        'export function g() { const run = () => {}; run(); }',
        'export function h() { function top() {} top(); }',
        'export function ok() { run(); top(); }',
      ].join('\n'),
    });
    // g and h call their own local functions (the edges from the outer function); f calls nothing.
    expect(edgesAt(graph)).toEqual([
      'g@4 -> run@4',
      'h@5 -> top@5',
      'ok@6 -> run@1',
      'ok@6 -> top@2',
    ]);
  });
});
