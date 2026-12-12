import type { Node } from '@vscode/tree-sitter-wasm';
import { compareStrings, normalizeLineEndings } from '@kawal/core';
import type { Route } from '@kawal/adapter-sdk';

import type { PythonParser } from './python-parser.ts';

/** HTTP verbs Flask 2+ and FastAPI have a decorator for. */
const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

/** Names of decorators and dependencies that check who the caller is or what they may do. */
const GUARD_LIKE =
  /auth|guard|permission|role|admin|protect|jwt|token|session|login|acl|policy|ensure|current_user/i;
/** Decorators that open a route to everyone on purpose. */
const PUBLIC_DECORATOR = /^(public|no_auth|noauth|allow_anonymous|allow_any|skip_auth|exempt)$/i;

/** A file this big is not read: tree-sitter would spend its time on generated code. */
const MAX_SOURCE_BYTES = 1_000_000;

/**
 * The routes of the Flask and FastAPI apps in one file (FR-AUTH-01), in source order: a function
 * decorated `@<name>.route("/path", methods=[...])` or `@<name>.get("/path")` (also post, put,
 * patch, delete) where `<name>` is bound in the file to `Flask(...)`, `Blueprint(...)`, `FastAPI(...)`
 * or `APIRouter(...)`. The guards are the function's other decorators that look like an access
 * check (`@login_required`, `@jwt_required()`), `dependencies=[Depends(...)]` on the route
 * decorator, and `Depends(...)` parameter defaults, when the name looks like one. Not covered:
 * Django, class-based views, `add_url_rule`, and routers mounted elsewhere.
 */
export function extractPythonRoutes(parser: PythonParser, file: string, source: string): Route[] {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
    return [];
  }
  const tree = parser.parse(normalizeLineEndings(source));
  if (tree === undefined) {
    return [];
  }
  try {
    const apps = appNames(tree.rootNode);
    if (apps.size === 0) {
      return [];
    }
    const routes: Route[] = [];
    for (const decorated of tree.rootNode.descendantsOfType('decorated_definition')) {
      const definition = decorated?.childForFieldName('definition');
      if (decorated === null || definition?.type !== 'function_definition') {
        continue;
      }
      const decorators = decorated.namedChildren.filter((n): n is Node => n?.type === 'decorator');
      const others = decorators.map(describe);
      const guards = new Set<string>();
      for (const other of others) {
        if (other.object === undefined && GUARD_LIKE.test(other.name)) {
          guards.add(other.text);
        } else if (
          other.object !== undefined &&
          !apps.has(other.object) &&
          GUARD_LIKE.test(other.name)
        ) {
          guards.add(other.text);
        }
      }
      for (const dependency of dependenciesOf(definition)) {
        guards.add(dependency);
      }
      const isPublic = others.some((d) => PUBLIC_DECORATOR.test(d.name));
      for (const decorator of decorators) {
        const route = describe(decorator);
        if (route.object === undefined || !apps.has(route.object)) {
          continue;
        }
        const methods =
          route.name === 'route'
            ? route.methods
            : VERBS.has(route.name)
              ? [route.name.toUpperCase()]
              : [];
        if (route.path === undefined || methods.length === 0) {
          continue;
        }
        const own = route.dependencies;
        for (const method of methods) {
          routes.push({
            framework: 'python-web',
            method,
            path: route.path,
            file,
            startLine: decorator.startPosition.row + 1,
            endLine: decorator.endPosition.row + 1,
            group: `${file}#${route.object}`,
            guards: uniqueSorted([...guards, ...own]),
            public: isPublic,
          });
        }
      }
    }
    return routes.toSorted(
      (a, b) => a.startLine - b.startLine || compareStrings(a.method, b.method),
    );
  } finally {
    tree.delete();
  }
}

interface DecoratorInfo {
  /** `app` in `@app.get(...)`; undefined for `@login_required`. */
  readonly object: string | undefined;
  /** `get` in `@app.get(...)`, `login_required` in `@login_required`. */
  readonly name: string;
  /** The decorator as written, without spaces, for a guard name. */
  readonly text: string;
  readonly path: string | undefined;
  readonly methods: string[];
  /** Guards named in `dependencies=[Depends(x)]`. */
  readonly dependencies: string[];
}

function describe(decorator: Node): DecoratorInfo {
  const expression =
    decorator.namedChildren.find((n) => n !== null && n.type !== 'comment') ?? null;
  const call = expression?.type === 'call' ? expression : undefined;
  const callee = call?.childForFieldName('function') ?? expression;
  const args = (call?.childForFieldName('arguments')?.namedChildren ?? []).filter(
    (n): n is Node => n !== null && n.type !== 'comment',
  );
  let object: string | undefined;
  let name = callee?.text ?? '';
  if (callee?.type === 'attribute') {
    object = callee.childForFieldName('object')?.text;
    name = callee.childForFieldName('attribute')?.text ?? name;
  }
  const first = args[0];
  const path = first?.type === 'string' ? stringValue(first) : undefined;
  const methods: string[] = [];
  const dependencies: string[] = [];
  let sawMethods = false;
  for (const arg of args) {
    if (arg.type !== 'keyword_argument') {
      continue;
    }
    const key = arg.childForFieldName('name')?.text;
    const value = arg.childForFieldName('value');
    if (key === 'methods' && value?.type === 'list') {
      sawMethods = true;
      for (const item of value.namedChildren) {
        if (item?.type === 'string') {
          methods.push(stringValue(item).toUpperCase());
        }
      }
    } else if (key === 'dependencies' && value?.type === 'list') {
      for (const item of value.namedChildren) {
        const guard = item === null ? undefined : dependsOn(item);
        if (guard !== undefined) {
          dependencies.push(guard);
        }
      }
    }
  }
  return {
    object,
    name,
    text: (expression?.text ?? '').replace(/\s+/g, ''),
    path,
    methods: sawMethods ? methods : ['GET'],
    dependencies,
  };
}

/** `Depends(get_user)` when the dependency's name looks like an access check. */
function dependsOn(node: Node): string | undefined {
  if (node.type !== 'call' || node.childForFieldName('function')?.text !== 'Depends') {
    return undefined;
  }
  const target = node.childForFieldName('arguments')?.namedChildren[0];
  return target !== null && target !== undefined && GUARD_LIKE.test(target.text)
    ? `Depends(${target.text.replace(/\s+/g, '')})`
    : undefined;
}

/** Guards in `def f(user=Depends(get_current_user))`. */
function dependenciesOf(definition: Node): string[] {
  const found: string[] = [];
  for (const parameter of definition.childForFieldName('parameters')?.namedChildren ?? []) {
    const value = parameter?.childForFieldName('value');
    const guard = value === null || value === undefined ? undefined : dependsOn(value);
    if (guard !== undefined) {
      found.push(guard);
    }
  }
  return found;
}

/** Names bound to a Flask or FastAPI app or router: `app = Flask(__name__)`. */
function appNames(root: Node): Set<string> {
  const names = new Set<string>();
  for (const assignment of root.descendantsOfType('assignment')) {
    const left = assignment?.childForFieldName('left');
    const right = assignment?.childForFieldName('right');
    const factory = right?.type === 'call' ? right.childForFieldName('function') : null;
    const last = factory?.text.split('.').at(-1);
    if (
      left?.type === 'identifier' &&
      last !== undefined &&
      ['Flask', 'Blueprint', 'FastAPI', 'APIRouter', 'Sanic', 'Quart'].includes(last)
    ) {
      names.add(left.text);
    }
  }
  return names;
}

/** The text of a plain Python string literal (no f-string pieces). */
function stringValue(node: Node): string {
  return node.namedChildren
    .filter((n) => n?.type === 'string_content')
    .map((n) => n?.text ?? '')
    .join('');
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].toSorted(compareStrings);
}
