import { beforeAll, describe, expect, it } from 'vitest';

import { buildGoCallGraph } from './go-call-graph.ts';
import { createGoParser } from './go-parser.ts';
import type { GoParser } from './go-parser.ts';
import { extractGoRoutes } from './go-routes.ts';

let parser: GoParser;
beforeAll(async () => {
  parser = await createGoParser();
});

const routesOf = (source: string) =>
  extractGoRoutes(parser, 'api/main.go', source).map((r) => [
    r.method,
    r.path,
    r.guards,
    r.handler,
  ]);

describe('FR-AUTH-01: Go routes', () => {
  it('reads net/http registrations, with the Go 1.22 method in the pattern', () => {
    expect(
      routesOf(
        [
          'package main',
          'func main() {',
          '\thttp.HandleFunc("/a", a)',
          '\tmux.HandleFunc("GET /items/{id}", s.item)',
          '\tmux.Handle("/h", http.HandlerFunc(h))',
          '}',
        ].join('\n'),
      ),
    ).toEqual([
      ['ALL', '/a', [], 'a'],
      ['GET', '/items/{id}', [], 's.item'],
      ['ALL', '/h', [], undefined],
    ]);
  });

  it('reads gin, echo and chi verbs, with the middleware that looks like a guard', () => {
    expect(
      routesOf(
        [
          'package main',
          'func routes(r *gin.Engine) {',
          '\tr.GET("/open", list)',
          '\tr.POST("/items", requireAuth(), create)',
          '\tr.DELETE("/items/:id", logging, middleware.JWT(secret), remove)',
          '\tc.Get("/c", func(w http.ResponseWriter, r *http.Request) {})',
          '}',
        ].join('\n'),
      ),
    ).toEqual([
      ['GET', '/open', [], 'list'],
      ['POST', '/items', ['requireAuth()'], 'create'],
      ['DELETE', '/items/:id', ['middleware.JWT(secret)'], 'remove'],
      ['GET', '/c', [], undefined],
    ]);
  });

  it('applies an earlier Use of a guard on the same router, and not on another', () => {
    expect(
      routesOf(
        [
          'package main',
          'func routes() {',
          '\tr.GET("/before", a)',
          '\tr.Use(authRequired)',
          '\tr.Use(logger)',
          '\tr.GET("/after", b)',
          '\tother.GET("/other", c)',
          '}',
        ].join('\n'),
      ),
    ).toEqual([
      ['GET', '/before', [], 'a'],
      ['GET', '/after', ['authRequired'], 'b'],
      ['GET', '/other', [], 'c'],
    ]);
  });

  it('applies a guard that wraps the whole router, wherever the wrapping is written', () => {
    expect(
      routesOf(
        [
          'package main',
          'func (s *Server) serve() {',
          '\tmux := http.NewServeMux()',
          '\tmux.HandleFunc("GET /api/items", s.list)',
          '\tother.HandleFunc("GET /open", s.open)',
          '\tapi := cors(s.requireAuth(mux))',
          '\tlogged := withLogging(other)',
          '\thttp.ListenAndServe(":80", api)',
          '}',
        ].join('\n'),
      ),
    ).toEqual([
      ['GET', '/api/items', ['s.requireAuth(mux)'], 's.list'],
      ['GET', '/open', [], 's.open'],
    ]);
  });

  it('does not carry a wrapper to a router of the same name in another function', () => {
    expect(
      routesOf(
        [
          'package main',
          'func admin() {',
          '\tmux := http.NewServeMux()',
          '\tmux.HandleFunc("GET /admin", s.admin)',
          '\thttp.ListenAndServe(":81", mux)',
          '}',
          'func public() {',
          '\tmux := http.NewServeMux()',
          '\tmux.HandleFunc("GET /me", s.me)',
          '\thttp.ListenAndServe(":80", requireAuth(mux))',
          '}',
        ].join('\n'),
      ),
    ).toEqual([
      ['GET', '/admin', [], 's.admin'],
      ['GET', '/me', ['requireAuth(mux)'], 's.me'],
    ]);
  });

  it('ignores HTTP clients, caches and registrations without a handler', () => {
    expect(
      routesOf(
        [
          'package main',
          'func f() {',
          '\tclient.Get("/x")',
          '\tcache.Get("key", fallback)',
          '\thttp.Get("https://example.com/x")',
          '\tr.GET(path, handler)',
          '\tbus.Handle("user.created", onCreated)',
          '}',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

describe('FR-REACH-01: Go route handlers are entry points', () => {
  const entries = (files: Record<string, string>) => {
    const map = new Map(Object.entries(files));
    const routes = [...map].flatMap(([file, text]) => extractGoRoutes(parser, file, text));
    const graph = buildGoCallGraph(parser, map, new Map([['.', 'example.com/app']]), routes);
    const names = new Map(graph.functions.map((f) => [f.id, f.name]));
    return graph.entries.map((e) => `${e.method} ${e.path} -> ${names.get(e.function)}`);
  };

  it('finds a handler by name, by method, and in another package of the repository', () => {
    expect(
      entries({
        'main.go': [
          'package main',
          'import "example.com/app/api"',
          'func main() {',
          '\thttp.HandleFunc("/a", a)',
          '\tr.GET("/s", srv.list)',
          '\tr.GET("/p", api.List)',
          '\tr.GET("/inline", func() {})',
          '\tr.GET("/missing", nowhere)',
          '}',
          'func a() {}',
          'func (s *Server) list() {}',
        ].join('\n'),
        'api/api.go': 'package api\nfunc List() {}\n',
      }),
    ).toEqual(['GET /p -> List', 'ALL /a -> a', 'GET /s -> Server.list']);
  });
});
