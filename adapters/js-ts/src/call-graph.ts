import type { Node } from '@vscode/tree-sitter-wasm';
import { compareStrings, normalizeLineEndings } from '@kawal/core';
import type { CallGraph, EntryPoint, ExternalCall, FunctionFact, Route } from '@kawal/adapter-sdk';

import type { JsTsParsers } from './parsers.ts';
import { createAliasResolver } from './tsconfig.ts';
import type { TsconfigInfo } from './tsconfig.ts';
import { createWorkspace } from './workspace.ts';
import type { PackageInfo, Workspace, WorkspaceDeclaration } from './workspace.ts';

const FUNCTION_TYPES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
]);

/** Extensions tried, in order, when an import names a file without one. */
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

/** A file this big is not read: tree-sitter would spend its time on generated or bundled code. */
const MAX_SOURCE_BYTES = 1_000_000;

/** What the graph holds at most; a repository beyond it gets a graph of its first files. */
const MAX_FUNCTIONS = 50_000;

interface ClassInfo {
  /** Method name to the function ID. */
  readonly methods: Map<string, string>;
  /** Property name to the name of its declared type (constructor parameter properties, fields). */
  readonly props: Map<string, string>;
  /** Two top-level classes of the file have this name: nothing is known about either. */
  ambiguous?: boolean;
  /** Methods that are `static` or have a getter or setter: not called on an instance by name. */
  notInstance?: string[];
  /** The name after `extends`. */
  extends?: string;
}

/** How many hops through re-export files one name is followed (a cycle or more is no answer). */
const MAX_EXPORT_HOPS = 8;

/** How many type hops one call chain is followed: property steps and type alias follows. */
const MAX_TYPE_HOPS = 8;

/** The most work (files looked at) one name lookup through re-exports may do. */
const MAX_EXPORT_WORK = 256;

interface ImportInfo {
  /** The imported file, when it is one of the repository's. */
  readonly file: string;
  /** `*` for a namespace, `default`, or the exported name. */
  readonly name: string;
}

/** A module a file imports or re-exports from: a repository file, or a bare specifier. */
type ModuleRef = { readonly file: string } | { readonly spec: string };

/** A declared type, as far as it can be followed: `Name`, or `ReturnType<typeof f>`. */
type TypeRef = { readonly name: string } | { readonly returns: string };

/** What a top-level `class`, `interface` or `type` declares. */
interface TypeDecl {
  readonly kind: 'class' | 'shape' | 'alias' | 'ambiguous';
  /** `shape`: property name to declared type. */
  readonly props?: Map<string, TypeRef>;
  /** `alias`: the type it stands for. */
  readonly alias?: TypeRef;
}

/** A property of an object literal a function returns. */
type ValueRef = { readonly type: TypeRef } | { readonly ref: string } | { readonly fn: string };

/**
 * What a name inside a function is bound to: a declared type, then a path of properties
 * (a destructured parameter `{ core }: AppContext` is `AppContext` then `core`). Null: bound
 * to something without a usable type, which hides an outer binding of the same name.
 */
type Binding = {
  readonly base: TypeRef;
  readonly path: readonly string[];
  /** Bound by `const x = new C()`: used for a returned object's properties, not to resolve `x.m()`. */
  readonly made?: true;
} | null;

interface FileInfo {
  readonly file: string;
  readonly functions: FunctionFact[];
  /** Top-level named functions (declarations and `const f = () => ...`) by name. */
  readonly byName: Map<string, string[]>;
  readonly classes: Map<string, ClassInfo>;
  readonly imports: Map<string, ImportInfo>;
  /** Package imports: local name to the package and the name taken from it. */
  readonly packages: Map<string, { readonly module: string; readonly name: string }>;
  /** Exported name (`default` included) to the local name it stands for. */
  readonly exports: Map<string, string>;
  /** `const x = new C(...)`: the variable to the class or constructor it makes; `''` if two differ. */
  readonly instances: Map<string, string>;
  /** Where each call happens: the calling function's ID and the callee as the file writes it. */
  readonly pending: {
    readonly from: string;
    readonly parts: readonly string[];
    readonly className?: string;
  }[];
  /** Functions defined inside another function (callbacks, inner functions), parent to child. */
  readonly nested: { readonly from: string; readonly to: string }[];
  /** Bare imports (`@scope/pkg`, `pkg/sub`): local name to the specifier and the name taken. */
  readonly bare: Map<string, { readonly spec: string; readonly name: string }>;
  /** `export … from`: exported name to its source and the name there; `export *` sources. */
  readonly reexports: {
    readonly named: Map<string, { readonly from: ModuleRef; readonly name: string }>;
    readonly star: ModuleRef[];
  };
  /** Top-level classes, interfaces and type aliases by name. */
  readonly types: Map<string, TypeDecl>;
  /** Top-level function name to the object literal it returns, property to value. */
  readonly returns: Map<string, Map<string, ValueRef>>;
  /** Function ID to what its parameters and local variables are bound to. */
  readonly scopes: Map<string, Map<string, Binding>>;
}

/**
 * The call graph of a JavaScript or TypeScript repository (FR-REACH-01, Tier 3): its functions,
 * the calls between them that can be resolved without types, and the route handlers (entry
 * points). Resolved: calls to a function declared in the same file or imported from another file
 * of the repository (ES imports and `require` of relative paths), `this.method()`, and
 * `this.property.method()` where the property's type is declared on the class (a constructor
 * parameter property, as in NestJS) and names a class of the repository. CommonJS works like ES
 * modules (`module.exports = F`, `exports.f = ...`, `require('./x')`), `const x = new C()` lets
 * `x.method()` resolve to the method of `C`, and a constructor function (`function C() {
 * this.m = ... }`, `C.prototype.m = ...`) is a class. Everything else
 * (calls through variables, callbacks, dynamic names, packages) is left out, so an edge in the
 * graph is a call that does happen, and a missing edge means "unknown", not "no call".
 */
export function buildCallGraph(
  parsers: JsTsParsers,
  sources: ReadonlyMap<string, string>,
  routes: readonly Route[],
  packages: readonly PackageInfo[] = [],
  declarations: readonly WorkspaceDeclaration[] = [],
  tsconfigs: readonly TsconfigInfo[] = [],
): CallGraph {
  const repoFiles = new Set(sources.keys());
  const infos = new Map<string, FileInfo>();
  let total = 0;
  for (const [file, source] of [...sources].toSorted((a, b) => compareStrings(a[0], b[0]))) {
    if (total >= MAX_FUNCTIONS) {
      break;
    }
    const info = describeSource(parsers, file, source, repoFiles);
    if (info !== undefined) {
      total += info.functions.length;
      infos.set(file, info);
    }
  }
  return linkCallGraph(infos, routes, packages, declarations, tsconfigs, repoFiles);
}

/** What the call graph keeps of one file, to be combined with the other files' (cacheable). */
export type JsFileInfo = FileInfo;

/** The most functions the graph takes; the caller stops asking for files once it is reached. */
export const GRAPH_FUNCTION_LIMIT = MAX_FUNCTIONS;

/**
 * What one file contributes to the call graph, or undefined when it is too big or does not parse.
 * It depends only on the file and on which of `repoFiles` exist (to resolve its imports).
 */
export function describeSource(
  parsers: JsTsParsers,
  file: string,
  source: string,
  repoFiles: { has(path: string): boolean },
): JsFileInfo | undefined {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
    return undefined;
  }
  const tree = parsers.parse(file, normalizeLineEndings(source));
  if (tree === undefined) {
    return undefined;
  }
  try {
    return describeFile(file, tree.rootNode, repoFiles);
  } finally {
    tree.delete();
  }
}

/**
 * Combines the per-file parts into the repository's call graph. `packages` are the repository's
 * package.json files (workspace packages) and `tsconfigs` its tsconfig.json files (`paths`, `baseUrl`),
 * to follow a bare import into the repository.
 */
export function linkCallGraph(
  infos: ReadonlyMap<string, FileInfo>,
  routes: readonly Route[],
  packages: readonly PackageInfo[] = [],
  declarations: readonly WorkspaceDeclaration[] = [],
  tsconfigs: readonly TsconfigInfo[] = [],
  repoFiles: { has(path: string): boolean } = infos,
  tsconfigsOverCap = false,
): CallGraph {
  // Existence of an alias target is judged on every repository file, not on the described ones.
  const aliases = createAliasResolver(tsconfigs, repoFiles, tsconfigsOverCap);
  const ctx = linkContext(infos, createWorkspace(packages, infos, declarations, aliases));
  const functions = [...infos.values()].flatMap((info) => info.functions);
  const edges = new Set<string>();
  const calls: { from: string; to: string }[] = [];
  for (const info of infos.values()) {
    for (const { from, to } of info.nested) {
      const key = `${from} ${to}`;
      if (!edges.has(key)) {
        edges.add(key);
        calls.push({ from, to });
      }
    }
    for (const call of info.pending) {
      for (const to of resolve(ctx, info, call.parts, call.className, call.from)) {
        const key = `${call.from} ${to}`;
        if (to !== call.from && !edges.has(key)) {
          edges.add(key);
          calls.push({ from: call.from, to });
        }
      }
    }
  }
  calls.sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  return {
    functions: functions.toSorted((a, b) => compareStrings(a.id, b.id)),
    calls,
    entries: entryPoints(ctx, routes),
    externals: externalCalls(infos),
  };
}

// ------------------------------------------------------------------------- per file

function describeFile(
  file: string,
  root: Node,
  repoFiles: { has(path: string): boolean },
): FileInfo {
  const info: FileInfo = {
    file,
    functions: [],
    byName: new Map(),
    classes: new Map(),
    imports: new Map(),
    packages: new Map(),
    exports: new Map(),
    instances: new Map(),
    pending: [],
    nested: [],
    bare: new Map(),
    reexports: { named: new Map(), star: [] },
    types: new Map(),
    returns: new Map(),
    scopes: new Map(),
  };
  readImports(info, root, repoFiles);
  const idOf = new Map<number, string>();
  for (const node of root.descendantsOfType([...FUNCTION_TYPES])) {
    if (node === null) {
      continue;
    }
    const className = classOf(node);
    const name = functionName(node, className);
    const id = `${file}:${String(node.startPosition.row + 1)}:${String(node.startPosition.column + 1)}`;
    idOf.set(node.id, id);
    info.functions.push({
      id,
      file,
      name,
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      params: parameterNames(node),
    });
    registerName(info, node, id, registeredClassOf(node));
  }
  // A function defined inside another runs from it (a callback, an inner function): an edge from
  // the outer one. Methods of a class defined inside a function are not followed.
  for (const node of root.descendantsOfType([...FUNCTION_TYPES])) {
    // A constructor function does not run its methods either, only defines them.
    const outer =
      node === null || node.type === 'method_definition' || legacyMethod(node) !== undefined
        ? undefined
        : enclosingFunction(node);
    const from = outer === undefined ? undefined : idOf.get(outer.id);
    const to = node === null ? undefined : idOf.get(node.id);
    if (from !== undefined && to !== undefined) {
      info.nested.push({ from, to });
    }
  }
  readClassProps(info, root);
  readExports(info, root);
  readReexports(info, root, repoFiles);
  readTypes(info, root);
  readScopes(info, root, idOf);
  readReturns(info, root, idOf);
  readCommonJsExports(info, root);
  readInstances(info, root);
  // `const self = this`: calls on `self` are calls on the instance.
  const selves = new Set(
    root
      .descendantsOfType('variable_declarator')
      .filter((d) => d?.childForFieldName('value')?.type === 'this')
      .flatMap((d) => d?.childForFieldName('name')?.text ?? []),
  );
  for (const call of root.descendantsOfType('call_expression')) {
    const callee = call?.childForFieldName('function');
    const owner = call === null ? undefined : enclosingFunction(call);
    const from = owner === undefined ? undefined : idOf.get(owner.id);
    if (callee !== null && callee !== undefined && from !== undefined && owner !== undefined) {
      info.pending.push({
        from,
        parts: calleeParts(callee).map((part, index) =>
          index === 0 && selves.has(part) ? 'this' : part,
        ),
        ...optional('className', registeredClassOf(owner)),
      });
    }
  }
  return info;
}

/** The parameter names of a function in order; `''` for a destructuring pattern or a rest. */
function parameterNames(node: Node): string[] {
  // `x => x`: a single parameter without parentheses.
  const single = node.childForFieldName('parameter');
  if (single !== null) {
    return [single.text];
  }
  const parameters = node.childForFieldName('parameters');
  return (parameters?.namedChildren ?? []).flatMap((parameter) => {
    if (parameter === null || parameter.type === 'comment') {
      return [];
    }
    // TypeScript wraps a parameter (with its type) in required_parameter or optional_parameter.
    const pattern =
      parameter.type === 'required_parameter' || parameter.type === 'optional_parameter'
        ? parameter.childForFieldName('pattern')
        : parameter.type === 'assignment_pattern'
          ? parameter.childForFieldName('left')
          : parameter;
    return [pattern?.type === 'identifier' ? pattern.text : ''];
  });
}

/** `[f]` for `f()`, `[a, b]` for `a.b()`, `[this, p, m]` for `this.p.m()`; empty for anything else. */
function calleeParts(callee: Node): string[] {
  const parts: string[] = [];
  let node: Node | null = callee;
  while (node !== null) {
    if (node.type === 'member_expression') {
      parts.unshift(node.childForFieldName('property')?.text ?? '');
      node = node.childForFieldName('object');
    } else if (node.type === 'identifier' || node.type === 'this') {
      parts.unshift(node.text);
      return parts;
    } else if (node.type === 'non_null_expression' || node.type === 'parenthesized_expression') {
      node = node.namedChildren[0] ?? null;
    } else {
      return [];
    }
  }
  return [];
}

function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Partial<Record<K, V>>);
}

/** The nearest function around a node, not counting the node itself. */
function enclosingFunction(node: Node): Node | undefined {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (FUNCTION_TYPES.has(current.type)) {
      return current;
    }
  }
  return undefined;
}

/**
 * A constructor function's method: the function in `this.m = function () {}` written inside
 * `function C() {}` (or `const C = function`, `const C = () =>`), or in `C.prototype.m = ...`.
 */
function legacyMethod(node: Node): { className: string; method: string } | undefined {
  const assignment = node.parent;
  if (assignment?.type !== 'assignment_expression') {
    return undefined;
  }
  const left = assignment.childForFieldName('left');
  if (assignment.childForFieldName('right')?.id !== node.id || left?.type !== 'member_expression') {
    return undefined;
  }
  const method = left.childForFieldName('property')?.text;
  const object = left.childForFieldName('object');
  if (method === undefined) {
    return undefined;
  }
  if (
    object?.type === 'member_expression' &&
    object.childForFieldName('property')?.text === 'prototype'
  ) {
    const owner = object.childForFieldName('object');
    return owner?.type === 'identifier' ? { className: owner.text, method } : undefined;
  }
  if (object?.type !== 'this') {
    return undefined;
  }
  const outer = enclosingFunction(assignment);
  const name =
    outer?.type === 'function_declaration'
      ? outer.childForFieldName('name')?.text
      : outer?.parent?.type === 'variable_declarator'
        ? outer.parent.childForFieldName('name')?.text
        : undefined;
  return name === undefined ? undefined : { className: name, method };
}

/** The class a method belongs to; for any other function, the class around it if there is one. */
function classOf(node: Node): string | undefined {
  const legacy = legacyMethod(node);
  if (legacy !== undefined) {
    return legacy.className;
  }
  for (let current: Node | null = node.parent; current !== null; current = current.parent) {
    if (current.type === 'class_declaration' || current.type === 'class') {
      return current.childForFieldName('name')?.text;
    }
  }
  return undefined;
}

/** A class declared at the top level of the file (also `export class`), not in a function or namespace. */
function isTopLevelClass(klass: Node): boolean {
  const parent = klass.parent;
  return (
    klass.type === 'class_declaration' &&
    (parent?.type === 'program' ||
      (parent?.type === 'export_statement' && parent.parent?.type === 'program'))
  );
}

/** Like {@link classOf}, but only for a class the file declares at the top level. */
function registeredClassOf(node: Node): string | undefined {
  const legacy = legacyMethod(node);
  if (legacy !== undefined) {
    return legacy.className;
  }
  for (let current: Node | null = node.parent; current !== null; current = current.parent) {
    if (current.type === 'class_declaration' || current.type === 'class') {
      return isTopLevelClass(current) ? current.childForFieldName('name')?.text : undefined;
    }
  }
  return undefined;
}

function functionName(node: Node, className: string | undefined): string {
  const legacy = legacyMethod(node);
  if (legacy !== undefined) {
    return `${legacy.className}.${legacy.method}`;
  }
  const own = node.childForFieldName('name')?.text;
  if (node.type === 'method_definition') {
    return `${className ?? 'class'}.${own ?? 'method'}`;
  }
  if (own !== undefined) {
    return own;
  }
  const parent = node.parent;
  if (parent?.type === 'variable_declarator') {
    return parent.childForFieldName('name')?.text ?? '(anonymous)';
  }
  // `exports.save = function () {}`, `handlers.list = () => {}`: named by the property.
  if (parent?.type === 'assignment_expression') {
    const left = parent.childForFieldName('left');
    if (left?.type === 'member_expression') {
      return left.childForFieldName('property')?.text ?? '(anonymous)';
    }
  }
  if (parent?.type === 'pair' || parent?.type === 'public_field_definition') {
    return (
      (parent.childForFieldName('key') ?? parent.childForFieldName('name'))?.text ?? '(anonymous)'
    );
  }
  return '(anonymous)';
}

function registerName(info: FileInfo, node: Node, id: string, className: string | undefined): void {
  const legacy = legacyMethod(node);
  if (legacy !== undefined) {
    const entry: ClassInfo = info.classes.get(legacy.className) ?? {
      methods: new Map(),
      props: new Map(),
    };
    entry.methods.set(legacy.method, id);
    info.classes.set(legacy.className, entry);
    return;
  }
  // `exports.f = function () {}` and `module.exports.f = () => {}`: exported under that name.
  const exported = commonJsTarget(node.parent);
  if (exported !== undefined && node.parent?.childForFieldName('right')?.id === node.id) {
    info.byName.set(exported, [...(info.byName.get(exported) ?? []), id]);
    info.exports.set(exported, exported);
    return;
  }
  if (node.type === 'method_definition') {
    const method = node.childForFieldName('name')?.text;
    if (className !== undefined && method !== undefined) {
      const entry: ClassInfo = info.classes.get(className) ?? {
        methods: new Map(),
        props: new Map(),
      };
      const accessor = node.children.some((n) => n?.type === 'get' || n?.type === 'set');
      if (!accessor) {
        entry.methods.set(method, id);
      }
      if (accessor || node.children.some((n) => n?.type === 'static')) {
        entry.notInstance = [...(entry.notInstance ?? []), method];
      }
      info.classes.set(className, entry);
    }
    return;
  }
  // `function f() {}` or `const f = () => {}` directly in the file (not inside another function).
  if (enclosingFunction(node) !== undefined) {
    return;
  }
  const parent = node.parent;
  const name =
    node.type === 'function_declaration' || node.type === 'generator_function_declaration'
      ? node.childForFieldName('name')?.text
      : parent?.type === 'variable_declarator'
        ? parent.childForFieldName('name')?.text
        : undefined;
  if (name !== undefined) {
    info.byName.set(name, [...(info.byName.get(name) ?? []), id]);
  }
}

/** Property types: constructor parameter properties and typed class fields. */
function readClassProps(info: FileInfo, root: Node): void {
  const seen = new Set<string>();
  for (const klass of root.descendantsOfType(['class_declaration'])) {
    const name = klass?.childForFieldName('name')?.text;
    const body = klass?.childForFieldName('body');
    if (
      klass === null ||
      !isTopLevelClass(klass) ||
      name === undefined ||
      body === null ||
      body === undefined
    ) {
      continue;
    }
    const entry: ClassInfo = info.classes.get(name) ?? { methods: new Map(), props: new Map() };
    info.classes.set(name, entry);
    if (seen.has(name)) {
      entry.ambiguous = true;
    }
    seen.add(name);
    const heritage = klass.namedChildren.find((n) => n?.type === 'class_heritage');
    const base = heritage?.namedChildren[0];
    const parent =
      base?.type === 'extends_clause'
        ? (base.childForFieldName('value') ?? base.namedChildren[0])
        : base;
    if (parent?.type === 'identifier') {
      entry.extends = parent.text;
    }
    for (const member of body.namedChildren) {
      if (member?.type === 'public_field_definition') {
        if (member.children.some((n) => n?.type === 'static')) {
          continue;
        }
        const prop = member.childForFieldName('name')?.text;
        const type = typeName(
          member.namedChildren.find((n) => n?.type === 'type_annotation') ?? null,
        );
        if (prop !== undefined && type !== undefined) {
          entry.props.set(prop, type);
        }
      } else if (
        member?.type === 'method_definition' &&
        member.childForFieldName('name')?.text === 'constructor'
      ) {
        for (const param of member.childForFieldName('parameters')?.namedChildren ?? []) {
          if (param?.type !== 'required_parameter' && param?.type !== 'optional_parameter') {
            continue;
          }
          const isProperty = param.namedChildren.some((n) => n?.type === 'accessibility_modifier');
          const prop = param.childForFieldName('pattern')?.text;
          const type = typeName(
            param.namedChildren.find((n) => n?.type === 'type_annotation') ?? null,
          );
          if (isProperty && prop !== undefined && type !== undefined) {
            entry.props.set(prop, type);
          }
        }
      }
    }
  }
}

function typeName(annotation: Node | null): string | undefined {
  const type = annotation?.namedChildren.find((n) => n !== null && n.type !== 'comment');
  return type?.type === 'type_identifier' ? type.text : undefined;
}

// ------------------------------------------------------------------ imports and exports

function readImports(info: FileInfo, root: Node, repoFiles: { has(path: string): boolean }): void {
  for (const statement of root.namedChildren) {
    if (statement?.type === 'import_statement') {
      const sourceNode = statement.childForFieldName('source');
      const file = resolveModule(info.file, sourceNode, repoFiles);
      const clause = statement.namedChildren.find((n) => n?.type === 'import_clause');
      const pkg = packageOf(sourceNode);
      if (pkg !== undefined && clause !== undefined && clause !== null) {
        recordPackage(info, pkg, clause);
        recordBare(info, specifierText(sourceNode) ?? '', clause);
      }
      if (file === undefined || clause === undefined || clause === null) {
        continue;
      }
      for (const part of clause.namedChildren) {
        if (part?.type === 'identifier') {
          info.imports.set(part.text, { file, name: 'default' });
        } else if (part?.type === 'namespace_import') {
          const alias = part.namedChildren.find((n) => n?.type === 'identifier');
          if (alias !== undefined && alias !== null) {
            info.imports.set(alias.text, { file, name: '*' });
          }
        } else if (part?.type === 'named_imports') {
          for (const specifier of part.namedChildren) {
            const imported = specifier?.childForFieldName('name')?.text;
            const local = specifier?.childForFieldName('alias')?.text ?? imported;
            if (imported !== undefined && local !== undefined) {
              info.imports.set(local, { file, name: imported });
            }
          }
        }
      }
    }
  }
  // `const A = require('./x').A`: the module's export `A` under the same or another name.
  for (const declarator of root.descendantsOfType('variable_declarator')) {
    const value = declarator?.childForFieldName('value');
    const object = value?.type === 'member_expression' ? value.childForFieldName('object') : null;
    const name = declarator?.childForFieldName('name');
    if (
      object?.type === 'call_expression' &&
      object.childForFieldName('function')?.text === 'require' &&
      name?.type === 'identifier'
    ) {
      const file = resolveModule(
        info.file,
        object.childForFieldName('arguments')?.namedChildren[0] ?? null,
        repoFiles,
      );
      const exported = value?.childForFieldName('property')?.text;
      if (file !== undefined && exported !== undefined) {
        info.imports.set(name.text, { file, name: exported });
      }
    }
  }
  // `const a = require('./x')` and `const { b, c: d } = require('./x')`
  for (const declarator of root.descendantsOfType('variable_declarator')) {
    const value = declarator?.childForFieldName('value');
    const callee = value?.childForFieldName('function');
    if (value?.type !== 'call_expression' || callee?.text !== 'require') {
      continue;
    }
    const argument = value.childForFieldName('arguments')?.namedChildren[0] ?? null;
    const file = resolveModule(info.file, argument, repoFiles);
    const target = declarator?.childForFieldName('name');
    const required = packageOf(argument);
    if (required !== undefined && target !== null && target !== undefined) {
      if (target.type === 'identifier') {
        info.packages.set(target.text, {
          module: required.module,
          name: required.symbol ?? 'default',
        });
      } else if (target.type === 'object_pattern') {
        for (const property of target.namedChildren) {
          if (property?.type === 'shorthand_property_identifier_pattern') {
            info.packages.set(property.text, { module: required.module, name: property.text });
          } else if (property?.type === 'pair_pattern') {
            const imported = property.childForFieldName('key')?.text;
            const local = property.childForFieldName('value')?.text;
            if (imported !== undefined && local !== undefined) {
              info.packages.set(local, { module: required.module, name: imported });
            }
          }
        }
      }
    }
    if (file === undefined || target === null || target === undefined) {
      continue;
    }
    if (target.type === 'identifier') {
      info.imports.set(target.text, { file, name: '*' });
    } else if (target.type === 'object_pattern') {
      for (const property of target.namedChildren) {
        if (property?.type === 'shorthand_property_identifier_pattern') {
          info.imports.set(property.text, { file, name: property.text });
        } else if (property?.type === 'pair_pattern') {
          const imported = property.childForFieldName('key')?.text;
          const local = property.childForFieldName('value')?.text;
          if (imported !== undefined && local !== undefined) {
            info.imports.set(local, { file, name: imported });
          }
        }
      }
    }
  }
}

function readExports(info: FileInfo, root: Node): void {
  for (const statement of root.namedChildren) {
    if (statement?.type !== 'export_statement') {
      continue;
    }
    if (statement.childForFieldName('source') !== null) {
      continue;
    }
    const isDefault = statement.children.some((n) => n?.type === 'default');
    const declaration = statement.childForFieldName('declaration');
    const exportClause = statement.namedChildren.find((n) => n?.type === 'export_clause');
    if (declaration !== null) {
      const names =
        declaration.type === 'lexical_declaration' || declaration.type === 'variable_declaration'
          ? declaration.namedChildren.flatMap((d) => {
              const n = d?.childForFieldName('name')?.text;
              return n === undefined ? [] : [n];
            })
          : [declaration.childForFieldName('name')?.text].flatMap((n) =>
              n === undefined ? [] : [n],
            );
      for (const name of names) {
        info.exports.set(isDefault ? 'default' : name, name);
      }
    } else if (isDefault) {
      const value = statement.childForFieldName('value');
      if (value?.type === 'identifier') {
        info.exports.set('default', value.text);
      }
    }
    if (exportClause !== undefined && exportClause !== null) {
      for (const specifier of exportClause.namedChildren) {
        const local = specifier?.childForFieldName('name')?.text;
        const exported = specifier?.childForFieldName('alias')?.text ?? local;
        if (local !== undefined && exported !== undefined) {
          info.exports.set(exported, local);
        }
      }
    }
  }
}

/** `f` for the left side `exports.f` or `module.exports.f` of an assignment; else undefined. */
function commonJsTarget(assignment: Node | null | undefined): string | undefined {
  if (assignment?.type !== 'assignment_expression') {
    return undefined;
  }
  const left = assignment.childForFieldName('left');
  const object = left?.childForFieldName('object')?.text;
  const property = left?.childForFieldName('property')?.text;
  return left?.type === 'member_expression' && (object === 'exports' || object === 'module.exports')
    ? property
    : undefined;
}

/**
 * CommonJS exports at the top level: `module.exports = F` and `module.exports = { a, b: c }`, and
 * `exports.a = f` / `module.exports.a = f` where the value is a name.
 */
function readCommonJsExports(info: FileInfo, root: Node): void {
  for (const statement of root.namedChildren) {
    const assignment =
      statement?.type === 'expression_statement' ? statement.namedChildren[0] : null;
    if (assignment?.type !== 'assignment_expression') {
      continue;
    }
    const left = assignment.childForFieldName('left');
    const right = assignment.childForFieldName('right');
    if (left?.text === 'module.exports') {
      if (right?.type === 'identifier') {
        info.exports.set('default', right.text);
      } else if (right?.type === 'object') {
        for (const property of right.namedChildren) {
          if (property?.type === 'shorthand_property_identifier') {
            info.exports.set(property.text, property.text);
          } else if (property?.type === 'pair') {
            const key = property.childForFieldName('key')?.text;
            const value = property.childForFieldName('value');
            if (key !== undefined && value?.type === 'identifier') {
              info.exports.set(key, value.text);
            }
          }
        }
      }
      continue;
    }
    const name = commonJsTarget(assignment);
    if (name !== undefined && right?.type === 'identifier') {
      info.exports.set(name, right.text);
    }
  }
}

/** `const x = new C(...)` anywhere in the file: which class or constructor `x` is an instance of. */
function readInstances(info: FileInfo, root: Node): void {
  for (const declarator of root.descendantsOfType('variable_declarator')) {
    const name = declarator?.childForFieldName('name');
    const value = declarator?.childForFieldName('value');
    const made = value?.type === 'new_expression' ? value.childForFieldName('constructor') : null;
    if (name?.type !== 'identifier' || made?.type !== 'identifier') {
      continue;
    }
    const known = info.instances.get(name.text);
    info.instances.set(name.text, known === undefined || known === made.text ? made.text : '');
  }
}

// ------------------------------------------------------ re-exports, types and scopes

/** Records what an import clause binds from a bare specifier, keeping the whole specifier. */
function recordBare(info: FileInfo, spec: string, clause: Node): void {
  if (!isBare(spec)) {
    return;
  }
  for (const part of clause.namedChildren) {
    if (part?.type === 'identifier') {
      info.bare.set(part.text, { spec, name: 'default' });
    } else if (part?.type === 'namespace_import') {
      const alias = part.namedChildren.find((n) => n?.type === 'identifier');
      if (alias !== undefined && alias !== null) {
        info.bare.set(alias.text, { spec, name: '*' });
      }
    } else if (part?.type === 'named_imports') {
      for (const specifier of part.namedChildren) {
        const imported = specifier?.childForFieldName('name')?.text;
        const local = specifier?.childForFieldName('alias')?.text ?? imported;
        if (imported !== undefined && local !== undefined) {
          info.bare.set(local, { spec, name: imported });
        }
      }
    }
  }
}

/** A specifier that names a package: not a path, not a Node built-in, not a `#` subpath import. */
function isBare(text: string): boolean {
  return (
    text !== '' &&
    !text.startsWith('.') &&
    !text.startsWith('/') &&
    !text.startsWith('#') &&
    !text.startsWith('node:')
  );
}

function moduleRef(
  from: string,
  text: string,
  repoFiles: { has(path: string): boolean },
): ModuleRef | undefined {
  if (text.startsWith('.')) {
    const file = resolveRelative(from, text, repoFiles);
    return file === undefined ? undefined : { file };
  }
  return isBare(text) ? { spec: text } : undefined;
}

/**
 * `export * from './x'`, `export { f } from './x'`, `export { f as g }`, `export { default as f }`:
 * kept with their source, so a barrel file leads on to the file that defines the name.
 */
function readReexports(
  info: FileInfo,
  root: Node,
  repoFiles: { has(path: string): boolean },
): void {
  for (const statement of root.namedChildren) {
    if (statement?.type !== 'export_statement') {
      continue;
    }
    const text = specifierText(statement.childForFieldName('source'));
    const from = text === undefined ? undefined : moduleRef(info.file, text, repoFiles);
    if (from === undefined) {
      continue;
    }
    const clause = statement.namedChildren.find((n) => n?.type === 'export_clause');
    if (clause !== undefined && clause !== null) {
      for (const specifier of clause.namedChildren) {
        const name = specifier?.childForFieldName('name')?.text;
        const exported = specifier?.childForFieldName('alias')?.text ?? name;
        if (name !== undefined && exported !== undefined) {
          info.reexports.named.set(exported, { from, name });
        }
      }
    } else if (!statement.namedChildren.some((n) => n?.type === 'namespace_export')) {
      info.reexports.star.push(from);
    }
  }
}

/** The names a node declares or binds: `a`, `{ a, b: c }`, `[a, ...b]`, `a = 1`. */
function patternNames(node: Node | null | undefined): string[] {
  if (node === null || node === undefined) {
    return [];
  }
  switch (node.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      return [node.text];
    case 'pair_pattern':
      return patternNames(node.childForFieldName('value'));
    case 'assignment_pattern':
      return patternNames(node.childForFieldName('left'));
    case 'object_assignment_pattern':
      return patternNames(node.namedChildren[0]);
    case 'object_pattern':
    case 'array_pattern':
    case 'rest_pattern':
      return node.namedChildren.flatMap(patternNames);
    default:
      return [];
  }
}

/**
 * Whether `name` is not what a type annotation at `node` says it is: a type parameter of a function,
 * class or interface around it, or a type declared inside a function or block around it. `cache`
 * holds what each ancestor declares, so a file's annotations cost one look per ancestor.
 */
function hidesType(
  node: Node,
  name: string,
  cache: Map<number, readonly string[]>,
  local: ReadonlyMap<number, ReadonlySet<string>>,
): boolean {
  for (
    let current: Node | null = node;
    current !== null && current.type !== 'program';
    current = current.parent
  ) {
    let names = cache.get(current.id);
    if (names === undefined) {
      names =
        current.childForFieldName('type_parameters')?.namedChildren.flatMap((parameter) => {
          const own = parameter?.childForFieldName('name')?.text;
          return own === undefined ? [] : [own];
        }) ?? [];
      cache.set(current.id, names);
    }
    if (names.includes(name) || local.get(current.id)?.has(name) === true) {
      return true;
    }
  }
  return false;
}

/** The type names declared in a block or function body (not at the top level), by that container's node. */
function localTypeNames(root: Node): Map<number, Set<string>> {
  const found = new Map<number, Set<string>>();
  for (const declaration of root.descendantsOfType([
    'interface_declaration',
    'type_alias_declaration',
    'class_declaration',
    'abstract_class_declaration',
    'enum_declaration',
  ])) {
    const name = declaration?.childForFieldName('name')?.text;
    let container = declaration?.parent ?? null;
    if (container?.type === 'export_statement') {
      container = container.parent;
    }
    if (
      declaration === null ||
      name === undefined ||
      container === null ||
      container.type === 'program'
    ) {
      continue;
    }
    const names = found.get(container.id) ?? new Set<string>();
    names.add(name);
    found.set(container.id, names);
  }
  return found;
}

/**
 * The declared type of an annotation or a type node, when it can be followed: `Name`, or
 * `ReturnType<typeof f>`. A union, a generic, an array, `any`, `unknown`, an import type: nothing.
 */
function typeRefOf(node: Node | null | undefined): TypeRef | undefined {
  const type =
    node?.type === 'type_annotation'
      ? node.namedChildren.find((n) => n !== null && n.type !== 'comment')
      : node;
  if (type === null || type === undefined) {
    return undefined;
  }
  if (type.type === 'type_identifier') {
    return { name: type.text };
  }
  if (type.type === 'generic_type') {
    const name = type.namedChildren.find((n) => n?.type === 'type_identifier');
    const args = type.namedChildren.find((n) => n?.type === 'type_arguments')?.namedChildren ?? [];
    const query = args.length === 1 ? args[0] : undefined;
    const target = query?.type === 'type_query' ? query.namedChildren[0] : undefined;
    if (name?.text === 'ReturnType' && target?.type === 'identifier') {
      return { returns: target.text };
    }
  }
  return undefined;
}

function annotationOf(node: Node): Node | null {
  return node.namedChildren.find((n) => n?.type === 'type_annotation') ?? null;
}

/** Top-level `class`, `interface` and `type` declarations: what they are and their property types. */
function readTypes(info: FileInfo, root: Node): void {
  for (const statement of root.namedChildren) {
    const declaration =
      statement?.type === 'export_statement'
        ? statement.childForFieldName('declaration')
        : statement;
    const name = declaration?.childForFieldName('name')?.text;
    if (declaration === null || name === undefined) {
      continue;
    }
    const generic = declaration.namedChildren.some((n) => n?.type === 'type_parameters');
    let decl: TypeDecl | undefined;
    if (declaration.type === 'class_declaration') {
      decl = { kind: 'class' };
    } else if (declaration.type === 'interface_declaration') {
      decl = generic
        ? { kind: 'ambiguous' }
        : { kind: 'shape', props: propertyTypes(declaration.childForFieldName('body')) };
    } else if (declaration.type === 'type_alias_declaration') {
      const value = declaration.childForFieldName('value');
      const alias = typeRefOf(value);
      decl = generic
        ? { kind: 'ambiguous' }
        : value?.type === 'object_type'
          ? { kind: 'shape', props: propertyTypes(value) }
          : alias === undefined
            ? undefined
            : { kind: 'alias', alias };
    }
    if (decl !== undefined) {
      info.types.set(name, info.types.has(name) ? { kind: 'ambiguous' } : decl);
    }
  }
}

/** The declared property types of an interface body or an object type; a repeated name is dropped. */
function propertyTypes(body: Node | null | undefined): Map<string, TypeRef> {
  const props = new Map<string, TypeRef>();
  const repeated = new Set<string>();
  for (const member of body?.namedChildren ?? []) {
    const key = member?.type === 'property_signature' ? member.childForFieldName('name') : null;
    if (member === null || key?.type !== 'property_identifier') {
      continue;
    }
    if (props.has(key.text) || repeated.has(key.text)) {
      props.delete(key.text);
      repeated.add(key.text);
      continue;
    }
    const ref = typeRefOf(annotationOf(member));
    if (ref === undefined) {
      repeated.add(key.text);
    } else {
      props.set(key.text, ref);
    }
  }
  return props;
}

/** The object literal that a top-level function returns on its only return, property by property. */
function readReturns(info: FileInfo, root: Node, idOf: ReadonlyMap<number, string>): void {
  const seen = new Set<string>();
  for (const node of root.descendantsOfType([
    'function_declaration',
    'arrow_function',
    'function_expression',
  ])) {
    if (node === null || enclosingFunction(node) !== undefined) {
      continue;
    }
    const name =
      node.type === 'function_declaration'
        ? node.childForFieldName('name')?.text
        : node.parent?.type === 'variable_declarator' &&
            node.parent.parent?.type === 'lexical_declaration' &&
            node.parent.parent.children[0]?.type === 'const'
          ? node.parent.childForFieldName('name')?.text
          : undefined;
    if (name === undefined) {
      continue;
    }
    if (seen.has(name)) {
      info.returns.delete(name);
      continue;
    }
    seen.add(name);
    const object = returnedObject(node);
    const values = object === undefined ? undefined : objectValues(info, node, object, idOf);
    if (values !== undefined) {
      info.returns.set(name, values);
    }
  }
}

function literalOf(node: Node | null | undefined): Node | undefined {
  let current = node ?? undefined;
  while (
    current !== undefined &&
    (current.type === 'parenthesized_expression' ||
      current.type === 'as_expression' ||
      current.type === 'satisfies_expression')
  ) {
    current = current.namedChildren[0] ?? undefined;
  }
  return current?.type === 'object' ? current : undefined;
}

function returnedObject(fn: Node): Node | undefined {
  const body = fn.childForFieldName('body');
  if (body === null) {
    return undefined;
  }
  if (body.type !== 'statement_block') {
    return literalOf(body);
  }
  const returns = body
    .descendantsOfType('return_statement')
    .filter((r) => r !== null && enclosingFunction(r)?.id === fn.id);
  return returns.length === 1
    ? literalOf(returns[0]?.namedChildren.find((n) => n?.type !== 'comment'))
    : undefined;
}

/** Property to value of an object literal; undefined if a spread or computed key hides names. */
function objectValues(
  info: FileInfo,
  fn: Node,
  object: Node,
  idOf: ReadonlyMap<number, string>,
): Map<string, ValueRef> | undefined {
  const values = new Map<string, ValueRef>();
  const repeated = new Set<string>();
  const fnId = idOf.get(fn.id);
  const nameValue = (name: string): ValueRef | undefined => {
    const scope = fnId === undefined ? undefined : info.scopes.get(fnId);
    if (scope?.has(name) !== true) {
      return { ref: name };
    }
    const own = scope.get(name);
    return own?.path.length === 0 ? { type: own.base } : undefined;
  };
  for (const member of object.namedChildren) {
    if (member === null || member.type === 'comment') {
      continue;
    }
    let key: string | undefined;
    let value: ValueRef | undefined;
    if (member.type === 'shorthand_property_identifier') {
      key = member.text;
      value = nameValue(member.text);
    } else if (member.type === 'pair') {
      const keyNode = member.childForFieldName('key');
      const valueNode = member.childForFieldName('value');
      if (keyNode?.type !== 'property_identifier') {
        // A computed or quoted key could be any name: no property of this object is certain.
        return undefined;
      }
      key = keyNode.text;
      if (valueNode?.type === 'new_expression') {
        const made = valueNode.childForFieldName('constructor');
        value = made?.type === 'identifier' ? { type: { name: made.text } } : undefined;
      } else if (valueNode?.type === 'identifier') {
        value = nameValue(valueNode.text);
      } else if (
        valueNode?.type === 'arrow_function' ||
        valueNode?.type === 'function_expression'
      ) {
        const id = idOf.get(valueNode.id);
        value = id === undefined ? undefined : { fn: id };
      }
    } else if (member.type === 'method_definition') {
      const keyNode = member.childForFieldName('name');
      if (keyNode?.type !== 'property_identifier') {
        return undefined;
      }
      key = keyNode.text;
      const accessor = member.children.some((n) => n?.type === 'get' || n?.type === 'set');
      const id = idOf.get(member.id);
      value = accessor || id === undefined ? undefined : { fn: id };
    } else {
      return undefined;
    }
    if (values.has(key) || repeated.has(key)) {
      values.delete(key);
      repeated.add(key);
    } else if (value === undefined) {
      repeated.add(key);
    } else {
      values.set(key, value);
    }
  }
  return values;
}

/**
 * What the names a function declares are bound to: parameters (with their declared types, plain or
 * destructured) and local variables (`const x: T`, `const x = new C()`; anything else hides an
 * outer name). A name bound twice differently is bound to nothing.
 */
function readScopes(info: FileInfo, root: Node, idOf: ReadonlyMap<number, string>): void {
  const bind = (fn: Node | undefined, name: string, binding: Binding): void => {
    const id = fn === undefined ? undefined : idOf.get(fn.id);
    if (id === undefined) {
      return;
    }
    const scope = info.scopes.get(id) ?? new Map<string, Binding>();
    info.scopes.set(id, scope);
    scope.set(
      name,
      scope.has(name) && JSON.stringify(scope.get(name)) !== JSON.stringify(binding)
        ? null
        : binding,
    );
  };
  const generics = new Map<number, readonly string[]>();
  const locals = localTypeNames(root);
  const usable = (ref: TypeRef | undefined, around: Node): TypeRef | undefined =>
    ref === undefined || ('name' in ref && hidesType(around, ref.name, generics, locals))
      ? undefined
      : ref;
  for (const node of root.descendantsOfType([...FUNCTION_TYPES])) {
    if (node === null) {
      continue;
    }
    const single = node.childForFieldName('parameter');
    if (single !== null) {
      bind(node, single.text, null);
    }
    for (const param of node.childForFieldName('parameters')?.namedChildren ?? []) {
      if (param === null || param.type === 'comment') {
        continue;
      }
      const typed = param.type === 'required_parameter' || param.type === 'optional_parameter';
      const pattern = typed ? param.childForFieldName('pattern') : param;
      const ref = typed ? usable(typeRefOf(annotationOf(param)), node) : undefined;
      if (pattern?.type === 'identifier') {
        bind(node, pattern.text, ref === undefined ? null : { base: ref, path: [] });
      } else if (pattern?.type === 'object_pattern' && ref !== undefined) {
        for (const property of pattern.namedChildren) {
          const key =
            property?.type === 'shorthand_property_identifier_pattern'
              ? property.text
              : property?.type === 'object_assignment_pattern'
                ? property.namedChildren[0]?.text
                : property?.type === 'pair_pattern' &&
                    property.childForFieldName('key')?.type === 'property_identifier' &&
                    property.childForFieldName('value')?.type === 'identifier'
                  ? property.childForFieldName('key')?.text
                  : undefined;
          const names = patternNames(property);
          const only = names.length === 1 ? names[0] : undefined;
          if (key !== undefined && only !== undefined) {
            bind(node, only, { base: ref, path: [key] });
          } else {
            for (const name of names) {
              bind(node, name, null);
            }
          }
        }
      } else {
        for (const name of patternNames(pattern)) {
          bind(node, name, null);
        }
      }
    }
  }
  for (const declarator of root.descendantsOfType('variable_declarator')) {
    const owner = declarator === null ? undefined : enclosingFunction(declarator);
    const name = declarator?.childForFieldName('name');
    if (declarator === null || owner === undefined || name === null || name === undefined) {
      continue;
    }
    if (name.type === 'identifier') {
      const value = declarator.childForFieldName('value');
      const made = value?.type === 'new_expression' ? value.childForFieldName('constructor') : null;
      const declared = typeRefOf(annotationOf(declarator));
      const ref = usable(
        declared ?? (made?.type === 'identifier' ? { name: made.text } : undefined),
        declarator,
      );
      bind(
        owner,
        name.text,
        ref === undefined
          ? null
          : { base: ref, path: [], ...(declared === undefined ? { made: true as const } : {}) },
      );
    } else {
      for (const hidden of patternNames(name)) {
        bind(owner, hidden, null);
      }
    }
  }
  for (const declaration of root.descendantsOfType(['function_declaration', 'class_declaration'])) {
    const owner = declaration === null ? undefined : enclosingFunction(declaration);
    const name = declaration?.childForFieldName('name')?.text;
    if (owner !== undefined && name !== undefined) {
      bind(owner, name, null);
    }
  }
  for (const node of root.descendantsOfType(['for_in_statement', 'catch_clause'])) {
    const owner = node === null ? undefined : enclosingFunction(node);
    const target = node?.childForFieldName(node.type === 'catch_clause' ? 'parameter' : 'left');
    for (const hidden of patternNames(target)) {
      bind(owner, hidden, null);
    }
  }
}

/** The repository file a relative module specifier names, or undefined. */
function resolveModule(
  from: string,
  specifier: Node | null | undefined,
  repoFiles: { has(path: string): boolean },
): string | undefined {
  const text = specifierText(specifier);
  return text === undefined ? undefined : resolveRelative(from, text, repoFiles);
}

/** The text of a string node that is a module specifier, without its quotes. */
function specifierText(specifier: Node | null | undefined): string | undefined {
  return specifier?.type === 'string' ? specifier.text.slice(1, -1) : undefined;
}

/** The repository file a relative module specifier names, or undefined. */
function resolveRelative(
  from: string,
  text: string,
  repoFiles: { has(path: string): boolean },
): string | undefined {
  if (!text.startsWith('.')) {
    return undefined;
  }
  const parts = from.split('/').slice(0, -1);
  for (const part of text.split('/')) {
    if (part === '..') {
      parts.pop();
    } else if (part !== '.' && part !== '') {
      parts.push(part);
    }
  }
  const base = parts.join('/');
  // TypeScript imports name the output file (./x.js) for the source (./x.ts).
  const stripped = base.replace(/\.(?:js|jsx|mjs|cjs)$/, '');
  const candidates = [base, stripped].flatMap((b) => [
    ...EXTENSIONS.map((ext) => `${b}${ext}`),
    ...EXTENSIONS.slice(1).map((ext) => `${b}/index${ext}`),
  ]);
  return candidates.find((candidate) => repoFiles.has(candidate));
}

// ------------------------------------------------------------------------- resolving

/** What linking needs besides the files: where bare imports lead, and what is already worked out. */
interface LinkContext {
  readonly infos: ReadonlyMap<string, FileInfo>;
  readonly workspace: Workspace;
  /** Function ID to the function it is defined in. */
  readonly parents: ReadonlyMap<string, string>;
  /** `file NUL name` to what that exported name stands for; null when nothing or not for sure. */
  readonly symbols: Map<string, Defined | null>;
  /** `file NUL class` to the method names that classes extending it define; built on first use. */
  overridden?: Map<string, Set<string>>;
}

/** A name as its defining file knows it. `indirect`: found through a re-export or a package. */
interface Defined {
  readonly file: string;
  readonly local: string;
  readonly indirect: boolean;
}

/** A value whose declared type is known: where its properties and methods come from. */
type Typed =
  | { readonly kind: 'class'; readonly file: string; readonly name: string }
  | {
      readonly kind: 'shape';
      readonly file: string;
      readonly props: ReadonlyMap<string, TypeRef>;
    }
  | { readonly kind: 'object'; readonly file: string; readonly fn: string };

function linkContext(infos: ReadonlyMap<string, FileInfo>, workspace: Workspace): LinkContext {
  const parents = new Map<string, string>();
  for (const info of infos.values()) {
    for (const { from, to } of info.nested) {
      parents.set(to, from);
    }
  }
  return { infos, workspace, parents, symbols: new Map() };
}

function resolve(
  ctx: LinkContext,
  info: FileInfo,
  parts: readonly string[],
  className: string | undefined,
  from?: string,
): string[] {
  const [first] = parts;
  const bound =
    first === undefined || first === 'this' || from === undefined
      ? undefined
      : localBinding(ctx, info, from, first);
  // A parameter or local with the name of an import or a top-level function hides it. A local
  // `const x = new C()` is the one binding the direct rules still read (`x.m()`).
  const direct =
    bound !== undefined && (parts.length === 1 || !bound.made)
      ? []
      : resolveDirect(ctx, info, parts, className);
  return direct.length > 0 || from === undefined || parts.length < 2
    ? direct
    : viaTypes(ctx, info, parts, className, from);
}

/** Whether a function, or one it is defined in, binds `name` (a parameter or a local). */
function localBinding(
  ctx: LinkContext,
  info: FileInfo,
  from: string,
  name: string,
): { readonly made: boolean } | undefined {
  for (let fn: string | undefined = from; fn !== undefined; fn = ctx.parents.get(fn)) {
    const scope = info.scopes.get(fn);
    if (scope?.has(name) === true) {
      return { made: scope.get(name)?.made === true };
    }
  }
  return undefined;
}

/**
 * The method of a class, for a call on an instance: not a `static` method, a getter or setter, or
 * a name two classes share. With `declared` (the type is what the code declares, not what `new`
 * made), not a method that a class extending it overrides: the call may run the override.
 */
function instanceMethod(
  ctx: LinkContext,
  file: string,
  name: string,
  method: string,
  declared: boolean,
): string[] {
  const klass = ctx.infos.get(file)?.classes.get(name);
  const id = klass?.methods.get(method);
  if (
    klass === undefined ||
    id === undefined ||
    klass.ambiguous === true ||
    klass.notInstance?.includes(method) === true
  ) {
    return [];
  }
  return declared && overriddenMethods(ctx).get(`${file}\0${name}`)?.has(method) === true
    ? []
    : [id];
}

/** For each class of the repository, the methods that the classes extending it (at any depth) define. */
function overriddenMethods(ctx: LinkContext): Map<string, Set<string>> {
  if (ctx.overridden !== undefined) {
    return ctx.overridden;
  }
  const overridden = new Map<string, Set<string>>();
  for (const info of ctx.infos.values()) {
    for (const klass of info.classes.values()) {
      let file = info.file;
      let current: ClassInfo | undefined = klass;
      for (let hop = 0; hop < MAX_EXPORT_HOPS && current?.extends !== undefined; hop += 1) {
        const base: Defined | undefined = symbolOfName(ctx, file, current.extends);
        if (base === undefined) {
          break;
        }
        const key = `${base.file}\0${base.local}`;
        const names = overridden.get(key) ?? new Set<string>();
        for (const method of klass.methods.keys()) {
          names.add(method);
        }
        overridden.set(key, names);
        file = base.file;
        current = ctx.infos.get(base.file)?.classes.get(base.local);
      }
    }
  }
  ctx.overridden = overridden;
  return overridden;
}

function resolveDirect(
  ctx: LinkContext,
  info: FileInfo,
  parts: readonly string[],
  className: string | undefined,
): string[] {
  const [first, second, third] = parts;
  if (first === undefined) {
    return [];
  }
  if (parts.length === 1) {
    return named(ctx, info, first);
  }
  if (first === 'this' && className !== undefined) {
    const klass = info.classes.get(className);
    if (klass?.ambiguous === true) {
      return [];
    }
    if (parts.length === 2 && second !== undefined) {
      const method = klass?.methods.get(second);
      return method === undefined ? [] : [method];
    }
    if (parts.length === 3 && second !== undefined && third !== undefined) {
      const type = klass?.props.get(second);
      return type === undefined ? [] : methodOf(ctx, info, type, third, true);
    }
    return [];
  }
  const type = info.instances.get(first);
  if (parts.length === 2 && second !== undefined && type !== undefined && type !== '') {
    return methodOf(ctx, info, type, second, false);
  }
  const imported = importOf(ctx, info, first);
  if (parts.length === 2 && second !== undefined && imported?.name === '*') {
    const target = ctx.infos.get(imported.file);
    return target === undefined ? [] : named(ctx, target, second, true);
  }
  return [];
}

/** What a local name imported from a module stands for; the module may be a workspace package. */
function importOf(
  ctx: LinkContext,
  info: FileInfo,
  local: string,
): (ImportInfo & { readonly indirect: boolean }) | undefined {
  const own = info.imports.get(local);
  if (own !== undefined) {
    return { ...own, indirect: false };
  }
  const bare = info.bare.get(local);
  const file = bare === undefined ? undefined : ctx.workspace.resolve(info.file, bare.spec);
  return bare === undefined || file === undefined
    ? undefined
    : { file, name: bare.name, indirect: true };
}

function moduleFile(ctx: LinkContext, from: string, ref: ModuleRef): string | undefined {
  return 'file' in ref ? ref.file : ctx.workspace.resolve(from, ref.spec);
}

/** Whether the file itself declares `local` (a function, class, interface or type). */
function isDefined(info: FileInfo, local: string): boolean {
  return info.byName.has(local) || info.classes.has(local) || info.types.has(local);
}

/**
 * What `name` exported by `file` stands for, followed through re-exports (`export { f } from`,
 * `export * from`, `import { f }; export { f }`) at most {@link MAX_EXPORT_HOPS} files deep. Undefined when
 * the file does not export it, a cycle or the depth limit is hit, or two sources export it.
 */
function symbolOf(ctx: LinkContext, file: string, name: string): Defined | undefined {
  const key = `${file}\0${name}`;
  let found = ctx.symbols.get(key);
  if (found === undefined) {
    found = lookup(ctx, file, name, [], { work: 0 }) ?? null;
    ctx.symbols.set(key, found);
  }
  return found ?? undefined;
}

/** `undefined`: not exported here. `null`: cannot tell (a cycle, a limit, two sources). */
function lookup(
  ctx: LinkContext,
  file: string,
  name: string,
  path: readonly string[],
  budget: { work: number },
): Defined | null | undefined {
  const info = ctx.infos.get(file);
  if (info === undefined) {
    return undefined;
  }
  const key = `${file}\0${name}`;
  budget.work += 1;
  if (path.includes(key) || path.length >= MAX_EXPORT_HOPS || budget.work > MAX_EXPORT_WORK) {
    return null;
  }
  const next = [...path, key];
  const indirect = path.length > 0;
  const local = info.exports.get(name);
  if (local !== undefined) {
    if (isDefined(info, local)) {
      return { file, local, indirect };
    }
    // `import { f } from './y'; export { f };`
    const imported = importOf(ctx, info, local);
    if (imported !== undefined && imported.name !== '*') {
      const found = lookup(ctx, imported.file, imported.name, next, budget);
      return found === null || found === undefined ? found : { ...found, indirect: true };
    }
    return { file, local, indirect };
  }
  const reexport = info.reexports.named.get(name);
  if (reexport !== undefined) {
    const target = moduleFile(ctx, file, reexport.from);
    const found =
      target === undefined ? undefined : lookup(ctx, target, reexport.name, next, budget);
    return found === null || found === undefined ? found : { ...found, indirect: true };
  }
  if (name === 'default') {
    return undefined;
  }
  let found: Defined | undefined;
  for (const from of info.reexports.star) {
    const target = moduleFile(ctx, file, from);
    const candidate = target === undefined ? undefined : lookup(ctx, target, name, next, budget);
    if (candidate === null) {
      return null;
    }
    if (candidate !== undefined) {
      if (
        found !== undefined &&
        (found.file !== candidate.file || found.local !== candidate.local)
      ) {
        return null;
      }
      found = { ...candidate, indirect: true };
    }
  }
  return found;
}

/** What a name written in `file` stands for: declared there, or imported (even from a barrel). */
function symbolOfName(ctx: LinkContext, file: string, name: string): Defined | undefined {
  const info = ctx.infos.get(file);
  if (info === undefined) {
    return undefined;
  }
  if (isDefined(info, name)) {
    return { file, local: name, indirect: false };
  }
  const imported = importOf(ctx, info, name);
  const found =
    imported === undefined
      ? undefined
      : symbolOf(ctx, imported.file, imported.name === '*' ? 'default' : imported.name);
  return found === undefined
    ? undefined
    : { ...found, indirect: found.indirect || imported?.indirect === true };
}

/** The functions a symbol names; through a re-export or a package, only when there is exactly one. */
function functionsOf(ctx: LinkContext, symbol: Defined): string[] {
  const ids = ctx.infos.get(symbol.file)?.byName.get(symbol.local) ?? [];
  return symbol.indirect && ids.length !== 1 ? [] : ids;
}

/** A function called by name: declared in the file, or imported. */
function named(ctx: LinkContext, info: FileInfo, name: string, exportedOnly = false): string[] {
  if (exportedOnly) {
    const symbol = symbolOf(ctx, info.file, name);
    return symbol === undefined ? [] : functionsOf(ctx, symbol);
  }
  const own = info.byName.get(name);
  if (own !== undefined) {
    return own;
  }
  const imported = importOf(ctx, info, name);
  if (imported === undefined) {
    return [];
  }
  // `const f = require('./f')` binds the module's `module.exports`, its default export.
  const symbol = symbolOf(ctx, imported.file, imported.name === '*' ? 'default' : imported.name);
  return symbol === undefined
    ? []
    : functionsOf(ctx, imported.indirect ? { ...symbol, indirect: true } : symbol);
}

/** The method of a class that the file declares or imports. */
function methodOf(
  ctx: LinkContext,
  info: FileInfo,
  type: string,
  method: string,
  declared: boolean,
): string[] {
  if (info.classes.has(type)) {
    return instanceMethod(ctx, info.file, type, method, declared);
  }
  const imported = importOf(ctx, info, type);
  if (imported === undefined) {
    return [];
  }
  const symbol = symbolOf(ctx, imported.file, imported.name === '*' ? 'default' : imported.name);
  return instanceMethod(
    ctx,
    symbol?.file ?? imported.file,
    symbol?.local ?? imported.name,
    method,
    declared,
  );
}

// ----------------------------------------------------------------- calls through declared types

/**
 * `x.m()`, `x.p.m()`, `this.p.q.m()`: the call is followed through declared types only. `x` is a
 * parameter or local variable with a declared type (plain, or destructured from a typed
 * parameter); each property is a declared property type of an interface, a type literal, a class,
 * or the object a function returns (`ReturnType<typeof f>`); `m` must be a method of a class, or
 * a function in the returned object. Any step that is not certain (a union, a generic, `any`, an
 * ambiguous name, a spread, more than {@link MAX_TYPE_HOPS} hops) ends it with no edge.
 */
function viaTypes(
  ctx: LinkContext,
  info: FileInfo,
  parts: readonly string[],
  className: string | undefined,
  from: string,
): string[] {
  const [first] = parts;
  const method = parts.at(-1);
  if (first === undefined || method === undefined) {
    return [];
  }
  const props = parts.slice(1, -1);
  const hops = { left: MAX_TYPE_HOPS + 1 };
  let current: Typed | undefined;
  let path: readonly string[];
  if (first === 'this') {
    const klass = className === undefined ? undefined : info.classes.get(className);
    const [head, ...rest] = props;
    const type =
      head === undefined || klass?.ambiguous === true ? undefined : klass?.props.get(head);
    if (type === undefined) {
      return [];
    }
    current = typeOf(ctx, info.file, { name: type }, hops);
    path = rest;
  } else {
    const binding = bindingOf(ctx, info, from, first);
    if (binding === undefined) {
      return [];
    }
    current = typeOf(ctx, info.file, binding.base, hops);
    path = [...binding.path, ...props];
  }
  for (const prop of path) {
    current = current === undefined ? undefined : step(ctx, current, prop, hops);
  }
  return current === undefined ? [] : callOn(ctx, current, method);
}

/** What `name` is bound to where `from` runs: the nearest function around it that binds the name. */
function bindingOf(
  ctx: LinkContext,
  info: FileInfo,
  from: string,
  name: string,
): NonNullable<Binding> | undefined {
  for (let fn: string | undefined = from; fn !== undefined; fn = ctx.parents.get(fn)) {
    const scope = info.scopes.get(fn);
    if (scope?.has(name) === true) {
      const binding = scope.get(name);
      return binding?.made === true ? undefined : (binding ?? undefined);
    }
  }
  return undefined;
}

/** What a declared type, written in `file`, is. */
function typeOf(
  ctx: LinkContext,
  file: string,
  ref: TypeRef,
  hops: { left: number },
): Typed | undefined {
  hops.left -= 1;
  if (hops.left < 0) {
    return undefined;
  }
  if ('returns' in ref) {
    const symbol = symbolOfName(ctx, file, ref.returns);
    return symbol !== undefined && ctx.infos.get(symbol.file)?.returns.has(symbol.local) === true
      ? { kind: 'object', file: symbol.file, fn: symbol.local }
      : undefined;
  }
  const symbol = symbolOfName(ctx, file, ref.name);
  const decl =
    symbol === undefined ? undefined : ctx.infos.get(symbol.file)?.types.get(symbol.local);
  if (symbol === undefined || decl === undefined) {
    return undefined;
  }
  if (decl.kind === 'class') {
    return { kind: 'class', file: symbol.file, name: symbol.local };
  }
  if (decl.kind === 'shape' && decl.props !== undefined) {
    return { kind: 'shape', file: symbol.file, props: decl.props };
  }
  return decl.kind === 'alias' && decl.alias !== undefined
    ? typeOf(ctx, symbol.file, decl.alias, hops)
    : undefined;
}

/** The declared type of a property of a typed value. */
function step(
  ctx: LinkContext,
  typed: Typed,
  prop: string,
  hops: { left: number },
): Typed | undefined {
  const info = ctx.infos.get(typed.file);
  if (typed.kind === 'class') {
    const klass = info?.classes.get(typed.name);
    const type = klass?.ambiguous === true ? undefined : klass?.props.get(prop);
    return type === undefined ? undefined : typeOf(ctx, typed.file, { name: type }, hops);
  }
  if (typed.kind === 'shape') {
    const ref = typed.props.get(prop);
    return ref === undefined ? undefined : typeOf(ctx, typed.file, ref, hops);
  }
  const value = info?.returns.get(typed.fn)?.get(prop);
  return value !== undefined && 'type' in value
    ? typeOf(ctx, typed.file, value.type, hops)
    : undefined;
}

/** The function a method call on a typed value runs: a class's own method, or a returned function. */
function callOn(ctx: LinkContext, typed: Typed, method: string): string[] {
  const info = ctx.infos.get(typed.file);
  if (typed.kind === 'class') {
    return instanceMethod(ctx, typed.file, typed.name, method, true);
  }
  if (typed.kind === 'shape') {
    return [];
  }
  const value = info?.returns.get(typed.fn)?.get(method);
  if (value === undefined || 'type' in value) {
    return [];
  }
  if ('fn' in value) {
    return [value.fn];
  }
  const symbol = symbolOfName(ctx, typed.file, value.ref);
  return symbol === undefined ? [] : functionsOf(ctx, { ...symbol, indirect: true });
}

// ---------------------------------------------------------------------- entry points

/**
 * The function each route runs: for an inline handler, the first function that starts within the
 * route's call; for a NestJS method, the method right after the route decorator. A handler that is
 * a name is looked up in its file.
 */
function entryPoints(ctx: LinkContext, routes: readonly Route[]): EntryPoint[] {
  const infos = ctx.infos;
  const entries: EntryPoint[] = [];
  for (const route of routes) {
    const info = infos.get(route.file);
    if (info === undefined) {
      continue;
    }
    if (route.handler !== undefined) {
      // A handler written as a name is found like a call would be. One written as a call
      // (`search()`) is the function that call returns: a function defined inside the one named.
      const factory = route.handler.endsWith('()');
      const found = resolve(
        ctx,
        info,
        (factory ? route.handler.slice(0, -2) : route.handler).split('.'),
        undefined,
      );
      for (const id of factory ? returnedHandlers(found, infos) : found) {
        entries.push({
          function: id,
          method: route.method,
          path: route.path,
          guards: [...route.guards],
          public: route.public,
        });
      }
      continue;
    }
    const inside = info.functions
      .filter((f) => f.startLine >= route.startLine)
      .filter((f) => (route.framework === 'express' ? f.startLine <= route.endLine : true))
      .toSorted((a, b) => a.startLine - b.startLine || compareStrings(a.id, b.id));
    const handler =
      route.framework === 'nestjs'
        ? inside.find((f) => f.name.includes('.'))
        : (inside[0] ?? undefined);
    if (handler !== undefined) {
      entries.push({
        function: handler.id,
        method: route.method,
        path: route.path,
        guards: [...route.guards],
        public: route.public,
      });
    }
  }
  return entries.toSorted(
    (a, b) => compareStrings(a.function, b.function) || compareStrings(a.method, b.method),
  );
}

/**
 * The handlers a factory function returns: its inner functions that take the request (two or more
 * parameters, or a first one named like one), or its first inner function when none does.
 */
function returnedHandlers(
  factories: readonly string[],
  infos: ReadonlyMap<string, FileInfo>,
): string[] {
  const facts = new Map<string, FunctionFact>();
  const inner = new Map<string, string[]>();
  for (const info of infos.values()) {
    for (const fn of info.functions) {
      facts.set(fn.id, fn);
    }
    for (const { from, to } of info.nested) {
      inner.set(from, [...(inner.get(from) ?? []), to]);
    }
  }
  return factories.flatMap((factory) => {
    const children = inner.get(factory) ?? [];
    const handlers = children.filter((id) => {
      const params = facts.get(id)?.params ?? [];
      return params.length >= 2 || /^(?:req|request|ctx|context)$/.test(params[0] ?? '');
    });
    return handlers.length > 0 ? handlers : children.slice(0, 1);
  });
}

export type { FunctionFact };

// ------------------------------------------------------------------- calls into packages

/** The package a bare module specifier names (`lodash/template` is `lodash`, symbol `template`). */
function packageOf(
  specifier: Node | null | undefined,
): { module: string; symbol?: string } | undefined {
  if (specifier?.type !== 'string') {
    return undefined;
  }
  const text = specifier.text.slice(1, -1);
  if (text === '' || text.startsWith('.') || text.startsWith('/') || text.startsWith('node:')) {
    return undefined;
  }
  const parts = text.split('/');
  const scoped = text.startsWith('@');
  const module = parts.slice(0, scoped ? 2 : 1).join('/');
  const last = parts.slice(scoped ? 2 : 1).at(-1);
  return last === undefined
    ? { module }
    : { module, symbol: last.replace(/\.(?:js|cjs|mjs)$/, '') };
}

/** Records what an import clause binds from a package. */
function recordPackage(
  info: FileInfo,
  pkg: { module: string; symbol?: string },
  clause: Node,
): void {
  for (const part of clause.namedChildren) {
    if (part?.type === 'identifier') {
      info.packages.set(part.text, { module: pkg.module, name: pkg.symbol ?? 'default' });
    } else if (part?.type === 'namespace_import') {
      const alias = part.namedChildren.find((n) => n?.type === 'identifier');
      if (alias !== undefined && alias !== null) {
        info.packages.set(alias.text, { module: pkg.module, name: '*' });
      }
    } else if (part?.type === 'named_imports') {
      for (const specifier of part.namedChildren) {
        const imported = specifier?.childForFieldName('name')?.text;
        const local = specifier?.childForFieldName('alias')?.text ?? imported;
        if (imported !== undefined && local !== undefined) {
          info.packages.set(local, { module: pkg.module, name: imported });
        }
      }
    }
  }
}

/** Every call into a package, once per function, module and symbol. */
function externalCalls(infos: ReadonlyMap<string, FileInfo>): ExternalCall[] {
  const seen = new Set<string>();
  const found: ExternalCall[] = [];
  for (const info of infos.values()) {
    for (const call of info.pending) {
      const [first, second] = call.parts;
      const imported = first === undefined ? undefined : info.packages.get(first);
      if (imported === undefined) {
        continue;
      }
      // `f()` of a named import, or `ns.f()` / `_.f()` of a namespace or default import.
      const symbol =
        call.parts.length === 1
          ? imported.name
          : imported.name === 'default' || imported.name === '*'
            ? second
            : imported.name;
      if (symbol === undefined) {
        continue;
      }
      const key = `${call.from} ${imported.module} ${symbol}`;
      if (!seen.has(key)) {
        seen.add(key);
        found.push({ from: call.from, module: imported.module, symbol });
      }
    }
  }
  return found.toSorted(
    (a, b) =>
      compareStrings(a.from, b.from) ||
      compareStrings(a.module, b.module) ||
      compareStrings(a.symbol, b.symbol),
  );
}
