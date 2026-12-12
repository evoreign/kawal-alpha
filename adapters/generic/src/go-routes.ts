import type { Node } from '@vscode/tree-sitter-wasm';
import { compareStrings, normalizeLineEndings } from '@kawal/core';
import type { Route } from '@kawal/adapter-sdk';

import type { GoParser } from './go-parser.ts';

/** Verbs gin and echo (`GET`) and chi, gorilla and fiber (`Get`) register routes with. */
const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
/** Registrations whose method is in the pattern (`"GET /items"`, Go 1.22) or absent (any). */
const GENERIC = new Set(['HandleFunc', 'Handle']);

/** Names of middleware that check who the caller is or what they may do. */
const GUARD_LIKE =
  /auth|guard|permission|role|admin|protect|jwt|token|session|login|acl|policy|ensure|require/i;

/** A file this big is not read: tree-sitter would spend its time on generated code. */
const MAX_SOURCE_BYTES = 1_000_000;

/**
 * The routes registered in one Go file (FR-AUTH-01), in source order: `x.GET("/p", h)` (gin, echo),
 * `x.Get("/p", h)` (chi, fiber), `x.HandleFunc("/p", h)` and `x.Handle("/p", h)` (net/http, gorilla;
 * a Go 1.22 pattern `"GET /p"` gives the method, otherwise it is `ALL`). A registration needs a
 * path literal starting with `/` and a handler argument, which keeps `client.Get("/x")` and
 * `cache.Get("key")` out. Guards are the arguments between the path and the handler whose names
 * look like an access check (`requireAuth`, `middleware.JWT(...)`), and a `x.Use(...)` of one
 * earlier in the file on the same router, and a guard-like call that wraps the whole router in the same
 * function (`cors(s.requireAuth(mux))`). The handler is recorded by name when it is one.
 * Not covered: router groups' prefixes (the path is as written), routes registered in loops or
 * through variables, `x.Use` inside functions called from elsewhere, and a router wrapped in
 * another file.
 */
export function extractGoRoutes(parser: GoParser, file: string, source: string): Route[] {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
    return [];
  }
  const tree = parser.parse(normalizeLineEndings(source));
  if (tree === undefined) {
    return [];
  }
  try {
    const calls = tree.rootNode
      .descendantsOfType('call_expression')
      .filter((n): n is Node => n !== null)
      .map(describe)
      .filter((c): c is Call => c !== undefined)
      .toSorted((a, b) => a.line - b.line);
    const wrappers = routerWrappers(tree.rootNode);
    const routes: Route[] = [];
    for (const call of calls) {
      const route = routeOf(call);
      if (route === undefined) {
        continue;
      }
      const scoped = calls
        .filter((c) => c.name === 'Use' && c.object === call.object && c.line < call.line)
        .flatMap((c) => c.args.map((a) => a.text))
        .filter((text) => GUARD_LIKE.test(text));
      const own = call.args
        .slice(1, -1)
        .map((a) => a.text)
        .filter((text) => GUARD_LIKE.test(text));
      const handler = call.args.at(-1);
      routes.push({
        framework: 'go-web',
        method: route.method,
        path: route.path,
        file,
        startLine: call.line,
        endLine: call.endLine,
        group: `${file}#${call.object}`,
        guards: [
          ...new Set(
            [...scoped, ...own, ...(wrappers.get(`${call.scope}:${call.object}`) ?? [])].map(
              compact,
            ),
          ),
        ].toSorted(compareStrings),
        public: false,
        ...(handler?.type === 'identifier' || handler?.type === 'selector_expression'
          ? { handler: handler.text }
          : {}),
      });
    }
    return routes;
  } finally {
    tree.delete();
  }
}

/**
 * Guard-like calls that take a whole router as an argument, by router name: `s.requireAuth(mux)`
 * in `api := cors(s.requireAuth(mux))`. net/http protects every route this way, once, usually when
 * the server starts, so the guard applies to all routes on that router in the same function. Only a bare identifier argument counts; the guard's own exemptions are not visible.
 */
function routerWrappers(root: Node): Map<string, string[]> {
  const wrappers = new Map<string, string[]>();
  for (const call of root.descendantsOfType('call_expression')) {
    const callee = call?.childForFieldName('function');
    if (call === null || callee === null || callee === undefined) {
      continue;
    }
    const name =
      callee.type === 'selector_expression'
        ? callee.childForFieldName('field')?.text
        : callee.type === 'identifier'
          ? callee.text
          : undefined;
    if (name === undefined || !GUARD_LIKE.test(name)) {
      continue;
    }
    for (const arg of call.childForFieldName('arguments')?.namedChildren ?? []) {
      if (arg?.type === 'identifier') {
        const key = `${scopeOf(call)}:${arg.text}`;
        wrappers.set(key, [...(wrappers.get(key) ?? []), call.text]);
      }
    }
  }
  return wrappers;
}

/** The start of the innermost function around a node (0 at file level). */
function scopeOf(node: Node): number {
  for (let n = node.parent; n !== null; n = n.parent) {
    if (
      n.type === 'function_declaration' ||
      n.type === 'method_declaration' ||
      n.type === 'func_literal'
    ) {
      return n.startIndex;
    }
  }
  return 0;
}

interface Call {
  readonly object: string;
  readonly name: string;
  readonly args: readonly Node[];
  readonly line: number;
  readonly endLine: number;
  /** The enclosing function, so a router name is matched only where it means the same router. */
  readonly scope: number;
}

function describe(call: Node): Call | undefined {
  const callee = call.childForFieldName('function');
  if (callee?.type !== 'selector_expression') {
    return undefined;
  }
  const object = callee.childForFieldName('operand')?.text;
  const name = callee.childForFieldName('field')?.text;
  if (object === undefined || name === undefined) {
    return undefined;
  }
  const args = (call.childForFieldName('arguments')?.namedChildren ?? []).filter(
    (n): n is Node => n !== null && n.type !== 'comment',
  );
  return {
    scope: scopeOf(call),
    object,
    name,
    args,
    line: call.startPosition.row + 1,
    endLine: call.endPosition.row + 1,
  };
}

function routeOf(call: Call): { method: string; path: string } | undefined {
  const [first, ...rest] = call.args;
  const literal = first === undefined ? undefined : stringValue(first);
  if (literal === undefined || rest.length === 0) {
    return undefined;
  }
  if (VERBS.has(call.name.toLowerCase()) && literal.startsWith('/')) {
    return { method: call.name.toUpperCase(), path: literal };
  }
  if (GENERIC.has(call.name)) {
    const pattern = /^([A-Z]+)\s+(\/.*)$/.exec(literal);
    if (pattern?.[1] !== undefined && pattern[2] !== undefined) {
      return { method: pattern[1], path: pattern[2] };
    }
    return literal.startsWith('/') ? { method: 'ALL', path: literal } : undefined;
  }
  return undefined;
}

function stringValue(node: Node): string | undefined {
  if (node.type !== 'interpreted_string_literal' && node.type !== 'raw_string_literal') {
    return undefined;
  }
  return node.text.slice(1, -1);
}

/** A guard as written, without spaces and line breaks. */
function compact(text: string): string {
  return text.replace(/\s+/g, '').slice(0, 120);
}
