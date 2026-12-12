import { readFileSync } from 'node:fs';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { buildPythonCallGraph } from './python-call-graph.ts';
import { createPythonParser } from './python-parser.ts';
import type { PythonParser } from './python-parser.ts';
import { extractPythonRoutes } from './python-routes.ts';

let parser: PythonParser;
beforeAll(async () => {
  parser = await createPythonParser();
});

const shop = (file: string) =>
  readFileSync(path.resolve(import.meta.dirname, '../../../fixtures/polyglot/shop', file), 'utf8');
const routesOf = (file: string, source: string) =>
  extractPythonRoutes(parser, file, source).map((r) => [
    r.method,
    r.path,
    r.startLine,
    r.guards,
    r.public,
  ]);

function graphOf(sources: Map<string, string>) {
  const routes = [...sources].flatMap(([file, source]) =>
    extractPythonRoutes(parser, file, source),
  );
  return buildPythonCallGraph(parser, sources, routes);
}
function edges(graph: ReturnType<typeof graphOf>): string[] {
  const names = new Map(graph.functions.map((f) => [f.id, f.name]));
  return graph.calls.map((c) => `${names.get(c.from)} -> ${names.get(c.to)}`).toSorted();
}

describe('FR-AUTH-01: Flask and FastAPI routes', () => {
  it('maps the routes of the Flask fixture', () => {
    expect(routesOf('api/app.py', shop('api/app.py')).map((r) => [r[0], r[1]])).toEqual([
      ['POST', '/import'],
      ['POST', '/import/safe'],
      ['GET', '/products'],
      ['GET', '/products/<int:product_id>'],
      ['GET', '/health'],
    ]);
  });

  it('reads route(methods=...), decorator guards, public marks, and FastAPI dependencies', () => {
    const source = [
      'from flask import Flask',
      'from fastapi import APIRouter, Depends',
      'app = Flask(__name__)',
      'router = APIRouter()',
      '',
      '@app.route("/a", methods=["GET", "post"])',
      '@login_required',
      'def a(): pass',
      '',
      '@app.get("/open")',
      '@public',
      'def open_(): pass',
      '',
      '@router.get("/b", dependencies=[Depends(require_auth), Depends(get_db)])',
      'def b(user=Depends(get_current_user), db=Depends(get_db)): pass',
      '',
      '@other.get("/not-a-route")',
      'def c(): pass',
    ].join('\n');
    expect(routesOf('x.py', source)).toEqual([
      ['GET', '/a', 6, ['login_required'], false],
      ['POST', '/a', 6, ['login_required'], false],
      ['GET', '/open', 10, [], true],
      ['GET', '/b', 14, ['Depends(get_current_user)', 'Depends(require_auth)'], false],
    ]);
  });
});

describe('FR-REACH-01: the Python call graph', () => {
  it('resolves same-file, from-imports, aliases, modules, and relative imports across folders', () => {
    const graph = graphOf(
      new Map([
        [
          'app/views.py',
          [
            'from .util import helper as h',
            'from app.models import Repo',
            'from app import services',
            'import app.tools as tools',
            'def local(): pass',
            'def view():',
            '    local()',
            '    h()',
            '    services.run()',
            '    tools.go()',
            '    Repo()',
          ].join('\n'),
        ],
        ['app/util.py', 'def helper(): pass'],
        ['app/models.py', 'class Repo:\n    def __init__(self): pass'],
        ['app/services.py', 'def run(): pass'],
        ['app/tools.py', 'def go(): pass'],
        ['app/__init__.py', ''],
      ]),
    );
    expect(edges(graph)).toEqual([
      'view -> Repo.__init__',
      'view -> go',
      'view -> helper',
      'view -> local',
      'view -> run',
    ]);
  });

  it('follows self.method and self.attr.method, and from a function to the ones defined in it', () => {
    const graph = graphOf(
      new Map([
        [
          'a.py',
          [
            'class Repo:',
            '    def save(self): pass',
            'class Svc:',
            '    def __init__(self):',
            '        self.repo = Repo()',
            '    def run(self):',
            '        self.repo.save()',
            '        self.step()',
            '        def inner(): pass',
            '    def step(self): pass',
          ].join('\n'),
        ],
      ]),
    );
    expect(edges(graph)).toEqual([
      'Svc.run -> Repo.save',
      'Svc.run -> Svc.step',
      'Svc.run -> inner',
    ]);
  });

  it('finds the handler of each route, leaves out unresolved calls, and is order independent', () => {
    const files: [string, string][] = [
      [
        'x.py',
        'from flask import Flask\nfrom y import work\napp = Flask(__name__)\n@app.get("/x")\ndef x():\n    work()\n    requests.get(1)\n    obj.method()',
      ],
      ['y.py', 'def work(): pass'],
    ];
    const graph = graphOf(new Map(files));
    expect(edges(graph)).toEqual(['x -> work']);
    expect(
      graph.entries.map((e) => [
        e.method,
        e.path,
        graph.functions.find((f) => f.id === e.function)?.name,
      ]),
    ).toEqual([['GET', '/x', 'x']]);
    expect(graphOf(new Map(files.toReversed()))).toEqual(graph);
  });

  it('records the calls into packages once per function, and not into files of the repository', () => {
    const graph = graphOf(
      new Map([
        [
          'app.py',
          [
            'import yaml',
            'import requests as r',
            'from yaml import load as ld',
            'from pkg.mod import thing',
            'def f():',
            '    yaml.load(1)',
            '    r.get(1)',
            '    ld(1)',
            '    thing()',
            '    print(1)',
          ].join('\n'),
        ],
        ['pkg/mod.py', 'def thing(): pass'],
      ]),
    );
    expect(graph.externals?.map((e) => `${e.module}.${e.symbol}`)).toEqual([
      'requests.get',
      'yaml.load',
    ]);
  });
});

describe('FR-REACH-01: parameter names of Python functions', () => {
  it('lists names in order, without self and cls, with a placeholder for *args and **kwargs', () => {
    const graph = graphOf(
      new Map([
        [
          'a.py',
          [
            'def f(a, b: int, c=1, d: str = "x", *args, **kwargs): pass',
            'class K:',
            '    def m(self, x): pass',
            '    @classmethod',
            '    def c(cls, y): pass',
            '    @staticmethod',
            '    def s(z): pass',
          ].join('\n'),
        ],
      ]),
    );
    expect(graph.functions.map((f) => [f.name, f.params])).toEqual([
      ['f', ['a', 'b', 'c', 'd', '', '']],
      ['K.m', ['x']],
      ['K.c', ['y']],
      ['K.s', ['z']],
    ]);
  });
});
