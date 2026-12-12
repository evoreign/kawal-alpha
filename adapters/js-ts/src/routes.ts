import type { Node } from '@vscode/tree-sitter-wasm';
import { compareStrings, normalizeLineEndings } from '@kawal/core';
import type { Route } from '@kawal/adapter-sdk';

import type { JsTsParsers } from './parsers.ts';

/** HTTP verbs an Express router has a method for, upper-cased on the route. */
const EXPRESS_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'all',
  'options',
  'head',
]);

const NEST_METHODS: ReadonlyMap<string, string> = new Map([
  ['Get', 'GET'],
  ['Post', 'POST'],
  ['Put', 'PUT'],
  ['Patch', 'PATCH'],
  ['Delete', 'DELETE'],
  ['All', 'ALL'],
  ['Options', 'OPTIONS'],
  ['Head', 'HEAD'],
]);

/** Names of middleware, guards, and decorators that check who the caller is or what they may do. */
const GUARD_LIKE =
  /auth|guard|permission|role|admin|protect|jwt|token|session|login|logged|acl|policy|ensure/i;
/** NestJS decorators that name a guard's requirement without `@UseGuards`. */
const NEST_ACCESS_DECORATORS = new Set([
  'Roles',
  'Permissions',
  'RequirePermissions',
  'Scopes',
  'Auth',
  'Authorized',
]);
/** Decorators that open a route to everyone on purpose. */
const PUBLIC_DECORATOR = /^(public|skipauth|allowanonymous|noauth|ispublic|anonymous)$/i;

/** A file this big is not read: tree-sitter would spend its time on generated or bundled code. */
const MAX_SOURCE_BYTES = 1_000_000;

/**
 * The routes of an Express app and the NestJS controllers in one file (FR-AUTH-01), in source
 * order. Express: a call `<name>.<verb>(path, ...middleware, handler)` where `<name>` is bound in
 * the file to `express()` or `Router()` (or is a parameter called `app`, `router`, `server`, or
 * `api`) and `path` is a string starting with `/`; `<name>.use(...)` of an access check covers the
 * routes registered after it. NestJS: methods of a class decorated `@Controller`, with `@UseGuards`
 * and `@Roles`-style decorators on the class or the method. Not covered: `router.route(path)`
 * chains, routers defined in another file, global guards (`APP_GUARD`), and guards applied where
 * the router is mounted.
 */
export function extractRoutes(parsers: JsTsParsers, file: string, source: string): Route[] {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
    return [];
  }
  const tree = parsers.parse(file, normalizeLineEndings(source));
  if (tree === undefined) {
    return [];
  }
  try {
    return [...expressRoutes(tree.rootNode, file), ...nestRoutes(tree.rootNode, file)].toSorted(
      (a, b) => a.startLine - b.startLine || compareStrings(a.method, b.method),
    );
  } finally {
    tree.delete();
  }
}

// ---------------------------------------------------------------------------------- Express

const ROUTER_FACTORY = /^(?:express|Router|express\.Router|fastify|Fastify)$/;
const ROUTER_PARAMETER = /^(?:app|router|server|api|fastify)$/i;
/** Fastify's options that run before the handler: a guard there covers the route. */
const FASTIFY_HOOKS = new Set([
  'onRequest',
  'preParsing',
  'preValidation',
  'preHandler',
  'beforeHandler',
]);

function expressRoutes(root: Node, file: string): Route[] {
  const names = routerNames(root);
  if (names.size === 0) {
    return [];
  }
  interface Use {
    name: string;
    position: number;
    prefix: string;
    guards: string[];
  }
  const uses: Use[] = [];
  const found: {
    node: Node;
    name: string;
    method: string;
    path: string;
    guards: string[];
    handler?: string;
  }[] = [];
  for (const call of descendants(root, 'call_expression')) {
    const callee = call.childForFieldName('function');
    const args = call.childForFieldName('arguments');
    if (callee?.type !== 'member_expression' || args === null) {
      continue;
    }
    const object = callee.childForFieldName('object');
    const property = callee.childForFieldName('property')?.text;
    if (object?.type !== 'identifier' || !names.has(object.text) || property === undefined) {
      continue;
    }
    const argNodes = args.namedChildren.filter(
      (n): n is Node => n !== null && n.type !== 'comment',
    );
    const path = literalPath(argNodes[0]);
    // Fastify's `addHook('onRequest', authenticate)` covers the routes registered after it.
    const hook =
      property === 'addHook' &&
      FASTIFY_HOOKS.has(argNodes[0]?.text.replace(/^['"]|['"]$/g, '') ?? '');
    if (property === 'use' || hook) {
      const middleware = (path === undefined || hook ? argNodes : argNodes.slice(1)).flatMap(
        guardsOf,
      );
      if (middleware.length > 0) {
        uses.push({
          name: object.text,
          position: call.startIndex,
          prefix: path ?? '/',
          guards: middleware,
        });
      }
    } else if (EXPRESS_METHODS.has(property) && path !== undefined && argNodes.length >= 2) {
      const handler = argNodes.at(-1);
      if (handler !== undefined && HANDLER_TYPES.has(handler.type)) {
        found.push({
          node: call,
          name: object.text,
          method: property.toUpperCase(),
          path,
          guards: argNodes.slice(1, -1).flatMap(guardsOf),
          // A handler written as a name (`list`, `users.list`), or as a call that returns it
          // (`list()`, written with the parentheses), found later in the call graph.
          ...handlerName(handler),
        });
      }
    }
  }
  return found.map((route) => {
    const inherited = uses
      .filter(
        (use) =>
          use.name === route.name &&
          use.position < route.node.startIndex &&
          (use.prefix === '/' || route.path.startsWith(use.prefix)),
      )
      .flatMap((use) => use.guards);
    return {
      framework: 'express',
      method: route.method,
      path: route.path,
      file,
      startLine: route.node.startPosition.row + 1,
      endLine: route.node.endPosition.row + 1,
      group: `${file}#${route.name}`,
      guards: uniqueSorted([...route.guards, ...inherited]),
      public: false,
      ...(route.handler === undefined ? {} : { handler: route.handler }),
    };
  });
}

/**
 * The handler argument as a name the call graph can look up: `list`, `users.list`, or a call that
 * returns it, written with the parentheses (`list()`). A call that wraps a handler
 * (`asyncHandler(list())`, `wrap(list)`) is the handler inside it. Nothing for an inline function.
 */
function handlerName(handler: Node): { handler?: string } {
  if (handler.type === 'identifier' || handler.type === 'member_expression') {
    return { handler: handler.text.replace(/\s+/g, '') };
  }
  if (handler.type !== 'call_expression') {
    return {};
  }
  const callee = handler.childForFieldName('function');
  const args = (handler.childForFieldName('arguments')?.namedChildren ?? []).filter(
    (n): n is Node => n !== null && n.type !== 'comment',
  );
  const first = args[0];
  if (
    first !== undefined &&
    ['identifier', 'member_expression', 'call_expression'].includes(first.type)
  ) {
    return handlerName(first);
  }
  return args.length === 0 &&
    (callee?.type === 'identifier' || callee?.type === 'member_expression')
    ? { handler: `${callee.text.replace(/\s+/g, '')}()` }
    : {};
}

/** Argument types that can be a route handler: a function, or a reference or call returning one. */
const HANDLER_TYPES = new Set([
  'arrow_function',
  'function_expression',
  'function',
  'identifier',
  'member_expression',
  'call_expression',
]);

/** Names bound to an Express app or router in the file, plus parameters that look like one. */
function routerNames(root: Node): Set<string> {
  const names = new Set<string>();
  for (const declarator of descendants(root, 'variable_declarator')) {
    const name = declarator.childForFieldName('name');
    const value = declarator.childForFieldName('value');
    const factory =
      value?.type === 'new_expression'
        ? value.childForFieldName('constructor')
        : value?.type === 'call_expression'
          ? value.childForFieldName('function')
          : null;
    if (name?.type === 'identifier' && factory !== null && ROUTER_FACTORY.test(factory.text)) {
      names.add(name.text);
    }
  }
  for (const parameters of descendants(root, 'formal_parameters')) {
    for (const parameter of parameters.namedChildren) {
      // JavaScript has bare identifiers; TypeScript wraps them (with a type) in required_parameter.
      const pattern =
        parameter?.type === 'required_parameter'
          ? parameter.childForFieldName('pattern')
          : parameter;
      if (pattern?.type === 'identifier' && ROUTER_PARAMETER.test(pattern.text)) {
        names.add(pattern.text);
      }
    }
  }
  return names;
}

/** The text of a plain string path that starts with `/` or is `*`; undefined for anything else. */
function literalPath(node: Node | undefined): string | undefined {
  if (node?.type !== 'string' && node?.type !== 'template_string') {
    return undefined;
  }
  if (
    node.type === 'template_string' &&
    node.namedChildren.some((n) => n?.type === 'template_substitution')
  ) {
    return undefined;
  }
  const text = node.text.slice(1, -1);
  return text.startsWith('/') || text === '*' ? text : undefined;
}

/** The access checks among a middleware argument (an array holds several). */
function guardsOf(node: Node): string[] {
  // Fastify route options: `{ preHandler: [authenticate] }`.
  if (node.type === 'object') {
    return node.namedChildren.flatMap((pair) => {
      const key = pair?.childForFieldName('key')?.text;
      const value = pair?.childForFieldName('value');
      return key !== undefined && FASTIFY_HOOKS.has(key) && value !== null && value !== undefined
        ? guardsOf(value)
        : [];
    });
  }
  if (node.type === 'array') {
    return node.namedChildren.flatMap((child) => (child === null ? [] : guardsOf(child)));
  }
  if (!['identifier', 'member_expression', 'call_expression'].includes(node.type)) {
    return [];
  }
  const callee = node.type === 'call_expression' ? node.childForFieldName('function') : node;
  return callee !== null && GUARD_LIKE.test(callee.text) ? [compact(node.text)] : [];
}

// ----------------------------------------------------------------------------------- NestJS

function nestRoutes(root: Node, file: string): Route[] {
  const routes: Route[] = [];
  for (const klass of descendants(root, 'class_declaration', 'class')) {
    const name = klass.childForFieldName('name')?.text ?? 'anonymous';
    const body = klass.childForFieldName('body');
    // Class decorators sit on the class, or before `export` on the export statement around it.
    const classDecorators = [
      ...klass.children.filter((n): n is Node => n?.type === 'decorator'),
      ...(klass.parent?.type === 'export_statement'
        ? klass.parent.children.filter((n): n is Node => n?.type === 'decorator')
        : []),
    ].map(decoratorOf);
    if (body === null || !classDecorators.some((d) => d.name === 'Controller')) {
      continue;
    }
    const prefix = classDecorators.find((d) => d.name === 'Controller')?.path ?? '';
    const classGuards = classDecorators.flatMap(nestGuards);
    const classPublic = classDecorators.some((d) => PUBLIC_DECORATOR.test(d.name));
    // A method's decorators are the siblings before it in the class body.
    let pending: ReturnType<typeof decoratorOf>[] = [];
    for (const member of body.children) {
      if (member === null) {
        continue;
      }
      if (member.type === 'decorator') {
        pending.push(decoratorOf(member));
        continue;
      }
      if (member.type === 'method_definition') {
        const verb = pending.find((d) => NEST_METHODS.has(d.name));
        if (verb !== undefined) {
          routes.push({
            framework: 'nestjs',
            method: NEST_METHODS.get(verb.name) ?? 'ALL',
            path: joinPaths(prefix, verb.path),
            file,
            startLine: verb.line,
            endLine: verb.line,
            group: `${file}#${name}`,
            guards: uniqueSorted([...classGuards, ...pending.flatMap(nestGuards)]),
            public: classPublic || pending.some((d) => PUBLIC_DECORATOR.test(d.name)),
          });
        }
      }
      if (member.type !== 'comment') {
        pending = [];
      }
    }
  }
  return routes;
}

interface Decorator {
  readonly name: string;
  /** The first argument when it is a plain string; `''` otherwise. */
  readonly path: string;
  readonly args: readonly Node[];
  readonly line: number;
}

function decoratorOf(node: Node): Decorator {
  const expression = node.namedChildren.find((n): n is Node => n !== null && n.type !== 'comment');
  const call = expression?.type === 'call_expression' ? expression : undefined;
  const callee = call?.childForFieldName('function') ?? expression;
  const args = (call?.childForFieldName('arguments')?.namedChildren ?? []).filter(
    (n): n is Node => n !== null && n.type !== 'comment',
  );
  const first = args[0];
  return {
    name: callee?.text ?? '',
    path: first?.type === 'string' ? first.text.slice(1, -1) : '',
    args,
    line: node.startPosition.row + 1,
  };
}

/** `@UseGuards(A, B)` names two guards; `@Roles('admin')` names itself. */
function nestGuards(decorator: Decorator): string[] {
  if (decorator.name === 'UseGuards') {
    return decorator.args.map((arg) => compact(arg.text));
  }
  return NEST_ACCESS_DECORATORS.has(decorator.name)
    ? [compact(`${decorator.name}(${decorator.args.map((arg) => arg.text).join(',')})`)]
    : [];
}

function joinPaths(prefix: string, own: string): string {
  const parts = [prefix, own]
    .map((part) => part.replace(/^\/+|\/+$/g, ''))
    .filter((part) => part !== '');
  return `/${parts.join('/')}`;
}

// ------------------------------------------------------------------------------------ shared

/** Every descendant of `root` with one of the node types, in source order. */
function descendants(root: Node, ...types: string[]): Node[] {
  return root.descendantsOfType(types).filter((n): n is Node => n !== null);
}

/** Whitespace-free, so `AuthGuard( 'jwt' )` and `AuthGuard('jwt')` are the same guard. */
function compact(text: string): string {
  return text.replace(/\s+/g, '');
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].toSorted(compareStrings);
}
