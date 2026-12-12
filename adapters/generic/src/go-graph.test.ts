import { beforeAll, describe, expect, it } from 'vitest';

import { buildGoCallGraph, defaultName, readGoModules } from './go-call-graph.ts';
import { createGoParser } from './go-parser.ts';
import type { GoParser } from './go-parser.ts';

let parser: GoParser;
beforeAll(async () => {
  parser = await createGoParser();
});

function graphOf(files: Record<string, string>, goMods: Record<string, string> = {}) {
  return buildGoCallGraph(
    parser,
    new Map(Object.entries(files)),
    readGoModules(new Map(Object.entries(goMods))),
  );
}
function edges(graph: ReturnType<typeof graphOf>): string[] {
  const names = new Map(graph.functions.map((f) => [f.id, f.name]));
  return graph.calls.map((c) => `${names.get(c.from)} -> ${names.get(c.to)}`).toSorted();
}
function externals(graph: ReturnType<typeof graphOf>): string[] {
  const names = new Map(graph.functions.map((f) => [f.id, f.name]));
  return (graph.externals ?? []).map((e) => `${names.get(e.from)} -> ${e.module}.${e.symbol}`);
}

describe('FR-REACH-01: the Go call graph', () => {
  it('links functions of one package across its files, and not those of another folder', () => {
    const graph = graphOf({
      'app/a.go': 'package app\nfunc Run() { helper() }\n',
      'app/b.go': 'package app\nfunc helper() { other() }\nfunc other() {}\n',
      'lib/c.go': 'package lib\nfunc other() {}\nfunc Run() { other() }\n',
    });
    expect(edges(graph)).toEqual(['Run -> helper', 'Run -> other', 'helper -> other']);
    // lib's Run calls lib's other, not app's.
    expect(graph.calls.filter((c) => c.from.startsWith('lib/')).map((c) => c.to)).toEqual([
      expect.stringMatching(/^lib\/c\.go:2:/),
    ]);
  });

  it('follows a call into another package of the repository through the module path', () => {
    const graph = graphOf(
      {
        'main.go':
          'package main\nimport "example.com/shop/internal/db"\nfunc main() { db.Open() }\n',
        'internal/db/db.go': 'package db\nfunc Open() {}\n',
        'cmd/x/x.go':
          'package x\nimport store "example.com/shop/internal/db"\nfunc F() { store.Open() }\n',
      },
      { 'go.mod': 'module example.com/shop\n\ngo 1.22\n' },
    );
    expect(edges(graph)).toEqual(['F -> Open', 'main -> Open']);
    expect(externals(graph)).toEqual([]);
  });

  it('resolves a method call through the receiver, and a closure counts for its function', () => {
    const graph = graphOf({
      's.go': [
        'package app',
        'type Server struct{}',
        'type Other struct{}',
        'func (s *Server) Handle() { s.load(); go func() { s.save() }() }',
        'func (s *Server) load() {}',
        'func (s Server) save() {}',
        'func (o Other) load() {}',
        'func (Server) anon() { load() }',
        'func load() {}',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual([
      'Server.Handle -> Server.load',
      'Server.Handle -> Server.save',
      'Server.anon -> load',
    ]);
  });

  it('records calls into packages outside the repository, by import path and alias', () => {
    const graph = graphOf({
      'a.go': [
        'package app',
        'import (',
        '\t"fmt"',
        '\tyaml "gopkg.in/yaml.v3"',
        '\t"github.com/gin-gonic/gin"',
        '\t"github.com/go-redis/redis/v8"',
        '\t_ "github.com/lib/pq"',
        ')',
        'func Run() { fmt.Println(); yaml.Unmarshal(nil, nil); gin.Default(); redis.NewClient(nil) }',
      ].join('\n'),
    });
    expect(externals(graph)).toEqual([
      'Run -> fmt.Println',
      'Run -> github.com/gin-gonic/gin.Default',
      'Run -> github.com/go-redis/redis/v8.NewClient',
      'Run -> gopkg.in/yaml.v3.Unmarshal',
    ]);
  });

  it('leaves out what it cannot resolve without types, and skips unparseable calls', () => {
    const graph = graphOf({
      'a.go': [
        'package app',
        'func Run(h Handler, f func()) {',
        '\th.Serve()',
        '\tf()',
        '\ta.b.c()',
        '\tmissing()',
        '\tfunc() { inner() }()',
        '}',
        'func inner() {}',
      ].join('\n'),
    });
    expect(edges(graph)).toEqual(['Run -> inner']);
    expect(externals(graph)).toEqual([]);
  });

  it('is deterministic whatever order the files come in', () => {
    const files = {
      'b.go': 'package app\nfunc B() { A() }\n',
      'a.go': 'package app\nfunc A() {}\n',
    };
    const reversed = Object.fromEntries(Object.entries(files).reverse());
    expect(graphOf(reversed)).toEqual(graphOf(files));
  });
});

describe('the names a Go package is imported under', () => {
  it('drops a version suffix and a go- prefix', () => {
    expect(defaultName('github.com/go-redis/redis/v8')).toBe('redis');
    expect(defaultName('gopkg.in/yaml.v3')).toBe('yaml');
    expect(defaultName('github.com/foo/go-bar')).toBe('bar');
    expect(defaultName('net/http')).toBe('http');
  });

  it('reads module paths, with the longest matching module winning', () => {
    expect(
      readGoModules(
        new Map([
          ['go.mod', 'module example.com/a\n'],
          ['svc/go.mod', 'module "example.com/a/svc"\n'],
          ['broken/go.mod', 'go 1.22\n'],
        ]),
      ),
    ).toEqual(
      new Map([
        ['.', 'example.com/a'],
        ['svc', 'example.com/a/svc'],
      ]),
    );
  });
});

describe('FR-REACH-01: parameter names of Go and Python functions', () => {
  it('lists Go parameters in order, grouped names one by one, with a placeholder for no name', () => {
    const graph = buildGoCallGraph(
      parser,
      new Map([
        [
          'a.go',
          'package a\nfunc F(a, b string, n int, opts ...string) {}\nfunc (s *S) M(x string) {}\nfunc G(int, string) {}\n',
        ],
      ]),
      new Map(),
    );
    expect(graph.functions.map((f) => [f.name, f.params])).toEqual([
      ['F', ['a', 'b', 'n', 'opts']],
      ['S.M', ['x']],
      ['G', ['', '']],
    ]);
  });
});
