import type { Node } from '@vscode/tree-sitter-wasm';
import { compareStrings, normalizeLineEndings } from '@kawal/core';
import type { CallGraph, EntryPoint, ExternalCall, FunctionFact, Route } from '@kawal/adapter-sdk';

import type { PythonParser } from './python-parser.ts';

/** A file this big is not read: tree-sitter would spend its time on generated code. */
const MAX_SOURCE_BYTES = 1_000_000;
/** What the graph holds at most; a repository beyond it gets a graph of its first files. */
const MAX_FUNCTIONS = 50_000;

interface ClassInfo {
  readonly methods: Map<string, string>;
  /** `self.attr = ClassName(...)` in a method: attribute to class name. */
  readonly props: Map<string, string>;
}

interface ImportInfo {
  readonly file: string;
  /** `*` for a module, else the name imported from it. */
  readonly name: string;
}

interface FileInfo {
  readonly file: string;
  readonly functions: FunctionFact[];
  /** Module-level functions by name. */
  readonly byName: Map<string, string[]>;
  readonly classes: Map<string, ClassInfo>;
  readonly imports: Map<string, ImportInfo>;
  /** Imports of packages that are not files of the repository: local name to module and name. */
  readonly packages: Map<string, { readonly module: string; readonly name: string }>;
  readonly pending: { from: string; parts: readonly string[]; className?: string }[];
  readonly nested: { from: string; to: string }[];
}

/**
 * The call graph of a Python repository (FR-REACH-01, Tier 3): its functions and methods, the
 * calls between them that can be resolved without types, and the route handlers. Resolved: calls
 * to a function of the same file or imported from another file of the repository (`from .x import
 * f`, `from pkg.mod import f`, `import pkg.mod as m` then `m.f()`), `self.method()`,
 * `self.attr.method()` where `self.attr = ClassName(...)` is assigned in the class, and
 * `ClassName(...)` as a call of its `__init__`. A function also gets an edge to the functions
 * defined inside it. Everything else (calls through variables, decorators, dynamic names,
 * packages) is left out: a missing edge means unknown, not "no call".
 */
export function buildPythonCallGraph(
  parser: PythonParser,
  sources: ReadonlyMap<string, string>,
  routes: readonly Route[],
): CallGraph {
  const repoFiles = new Set(sources.keys());
  const infos = new Map<string, FileInfo>();
  let total = 0;
  for (const [file, source] of [...sources].toSorted((a, b) => compareStrings(a[0], b[0]))) {
    if (total >= MAX_FUNCTIONS) {
      break;
    }
    const info = describePythonSource(parser, file, source, repoFiles);
    if (info !== undefined) {
      total += info.functions.length;
      infos.set(file, info);
    }
  }
  return linkPythonCallGraph(infos, routes);
}

/** What the call graph keeps of one Python file, to be combined with the others' (cacheable). */
export type PythonFileInfo = FileInfo;

/** The most functions the graph takes; the caller stops asking for files once it is reached. */
export const PYTHON_FUNCTION_LIMIT = MAX_FUNCTIONS;

/**
 * What one file contributes to the call graph, or undefined when it is too big or does not parse.
 * It depends only on the file and on which of `repoFiles` exist (to resolve its imports).
 */
export function describePythonSource(
  parser: PythonParser,
  file: string,
  source: string,
  repoFiles: { has(path: string): boolean },
): PythonFileInfo | undefined {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
    return undefined;
  }
  const tree = parser.parse(normalizeLineEndings(source));
  if (tree === undefined) {
    return undefined;
  }
  try {
    return describeFile(file, tree.rootNode, repoFiles);
  } finally {
    tree.delete();
  }
}

/** Combines the per-file parts into the repository's Python call graph. */
export function linkPythonCallGraph(
  infos: ReadonlyMap<string, FileInfo>,
  routes: readonly Route[],
): CallGraph {
  const edges = new Set<string>();
  const calls: { from: string; to: string }[] = [];
  const add = (from: string, to: string) => {
    const key = `${from} ${to}`;
    if (from !== to && !edges.has(key)) {
      edges.add(key);
      calls.push({ from, to });
    }
  };
  for (const info of infos.values()) {
    for (const { from, to } of info.nested) {
      add(from, to);
    }
    for (const call of info.pending) {
      for (const to of resolve(info, call.parts, call.className, infos)) {
        add(call.from, to);
      }
    }
  }
  calls.sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  const functions = [...infos.values()].flatMap((info) => info.functions);
  return {
    functions: functions.toSorted((a, b) => compareStrings(a.id, b.id)),
    calls,
    entries: entryPoints(infos, routes),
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
    pending: [],
    nested: [],
  };
  readImports(info, root, repoFiles);
  const ids = new Map<number, string>();
  const definitions = root
    .descendantsOfType('function_definition')
    .filter((n): n is Node => n !== null);
  for (const node of definitions) {
    const id = `${file}:${String(node.startPosition.row + 1)}:${String(node.startPosition.column + 1)}`;
    ids.set(node.id, id);
    const className = classOf(node);
    const own = node.childForFieldName('name')?.text ?? '(anonymous)';
    info.functions.push({
      id,
      file,
      name: className === undefined ? own : `${className}.${own}`,
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      params: parameterNames(node, className !== undefined),
    });
    const outer = enclosingFunction(node);
    if (outer !== undefined) {
      const from = ids.get(outer.id);
      if (from !== undefined) {
        info.nested.push({ from, to: id });
      }
    } else if (className === undefined) {
      info.byName.set(own, [...(info.byName.get(own) ?? []), id]);
    } else if (directClassMethod(node)) {
      const entry = classEntry(info, className);
      entry.methods.set(own, id);
    }
  }
  readClassProps(info, root);
  for (const call of root.descendantsOfType('call')) {
    const callee = call?.childForFieldName('function');
    const owner = call === null ? undefined : enclosingFunction(call);
    const from = owner === undefined ? undefined : ids.get(owner.id);
    if (callee !== null && callee !== undefined && owner !== undefined && from !== undefined) {
      const className = classOf(owner);
      info.pending.push({
        from,
        parts: calleeParts(callee),
        ...(className === undefined ? {} : { className }),
      });
    }
  }
  return info;
}

/**
 * The names of a function's parameters in order, `''` for one that is not a plain name (`*args`).
 * A method's `self` or `cls` is left out, so a position matches the arguments of a call.
 */
function parameterNames(node: Node, isMethod: boolean): string[] {
  const names = (node.childForFieldName('parameters')?.namedChildren ?? []).flatMap((parameter) => {
    if (parameter === null) {
      return [];
    }
    switch (parameter.type) {
      case 'identifier':
        return [parameter.text];
      case 'default_parameter':
      case 'typed_default_parameter':
        return [parameter.childForFieldName('name')?.text ?? ''];
      case 'typed_parameter': {
        const first = parameter.namedChildren[0];
        return [first?.type === 'identifier' ? first.text : ''];
      }
      case 'list_splat_pattern':
      case 'dictionary_splat_pattern':
        return [''];
      default:
        return [];
    }
  });
  return isMethod && (names[0] === 'self' || names[0] === 'cls') ? names.slice(1) : names;
}

function classEntry(info: FileInfo, name: string): ClassInfo {
  const entry = info.classes.get(name) ?? { methods: new Map(), props: new Map() };
  info.classes.set(name, entry);
  return entry;
}

/** The nearest function around a node, not counting the node itself. */
function enclosingFunction(node: Node): Node | undefined {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current.type === 'function_definition') {
      return current;
    }
  }
  return undefined;
}

/** The class directly around a method (not around a function nested in the method). */
function classOf(node: Node): string | undefined {
  for (let current: Node | null = node.parent; current !== null; current = current.parent) {
    if (current.type === 'class_definition') {
      return current.childForFieldName('name')?.text;
    }
    if (current.type === 'function_definition') {
      return undefined;
    }
  }
  return undefined;
}

/** A method written straight in the class body (possibly decorated). */
function directClassMethod(node: Node): boolean {
  const body = node.parent?.type === 'decorated_definition' ? node.parent.parent : node.parent;
  return body?.type === 'block' && body.parent?.type === 'class_definition';
}

/** `[f]` for `f()`, `[a, b]` for `a.b()`, `[self, p, m]` for `self.p.m()`; empty for anything else. */
function calleeParts(callee: Node): string[] {
  const parts: string[] = [];
  let node: Node | null = callee;
  while (node !== null) {
    if (node.type === 'attribute') {
      parts.unshift(node.childForFieldName('attribute')?.text ?? '');
      node = node.childForFieldName('object');
    } else if (node.type === 'identifier') {
      parts.unshift(node.text);
      return parts;
    } else {
      return [];
    }
  }
  return [];
}

function readClassProps(info: FileInfo, root: Node): void {
  for (const assignment of root.descendantsOfType('assignment')) {
    const left = assignment?.childForFieldName('left');
    const right = assignment?.childForFieldName('right');
    if (
      assignment === null ||
      left?.type !== 'attribute' ||
      left.childForFieldName('object')?.text !== 'self' ||
      right?.type !== 'call'
    ) {
      continue;
    }
    const owner = enclosingFunction(assignment);
    const className = owner === undefined ? undefined : classOf(owner);
    const prop = left.childForFieldName('attribute')?.text;
    const type = right.childForFieldName('function');
    if (className !== undefined && prop !== undefined && type?.type === 'identifier') {
      classEntry(info, className).props.set(prop, type.text);
    }
  }
}

// ------------------------------------------------------------------------------ imports

function readImports(info: FileInfo, root: Node, repoFiles: { has(path: string): boolean }): void {
  for (const statement of root.namedChildren) {
    if (statement?.type === 'import_statement') {
      for (const name of statement.namedChildren) {
        const alias = name?.type === 'aliased_import';
        const dotted = alias ? name.childForFieldName('name') : name;
        const local = alias ? name.childForFieldName('alias')?.text : undefined;
        const file =
          dotted?.type === 'dotted_name'
            ? moduleFile(info.file, '', dotted.text, repoFiles)
            : undefined;
        if (file === undefined && dotted?.type === 'dotted_name') {
          // `import yaml`, `import yaml as y`, `import a.b` (binds `a`): a package, not a file here.
          const top = dotted.text.split('.')[0] ?? dotted.text;
          info.packages.set(local ?? top, {
            module: alias ? (dotted.text.split('.')[0] ?? top) : top,
            name: '*',
          });
        }
        // `import a.b` binds `a`; only `import a.b as m` and `import m` give a usable module name.
        if (file !== undefined && dotted !== null) {
          const bound = local ?? (dotted.text.includes('.') ? undefined : dotted.text);
          if (bound !== undefined) {
            info.imports.set(bound, { file, name: '*' });
          }
        }
      }
    } else if (statement?.type === 'import_from_statement') {
      const moduleNode = statement.childForFieldName('module_name');
      const module = moduleNode?.text ?? '';
      const file = moduleFile(info.file, module, '', repoFiles);
      for (const part of statement.namedChildren) {
        if (part === null || part.id === moduleNode?.id) {
          continue;
        }
        const alias = part.type === 'aliased_import';
        const imported = (alias ? part.childForFieldName('name') : part)?.text;
        const local = alias ? part.childForFieldName('alias')?.text : imported;
        if (imported === undefined || local === undefined || part.type === 'wildcard_import') {
          continue;
        }
        // `from pkg import mod` where pkg/mod.py exists binds a module.
        const submodule = moduleFile(info.file, module, imported, repoFiles);
        if (
          file === undefined &&
          submodule === undefined &&
          module !== '' &&
          !module.startsWith('.')
        ) {
          // `from yaml import load`: a package, not a file of the repository.
          info.packages.set(local, { module: module.split('.')[0] ?? module, name: imported });
        }
        if (submodule !== undefined) {
          info.imports.set(local, { file: submodule, name: '*' });
        } else if (file !== undefined) {
          info.imports.set(local, { file, name: imported });
        }
      }
    }
  }
}

/**
 * The repository file for `from <prefix><module> import <child>` or `import <module>`: relative
 * imports start at the file's folder; absolute ones are tried from the repository root, from
 * `src/`, and from each folder above the file (the usual layouts).
 */
function moduleFile(
  from: string,
  module: string,
  child: string,
  repoFiles: { has(path: string): boolean },
): string | undefined {
  const dots = /^\.*/.exec(module)?.[0].length ?? 0;
  const path = [...module.slice(dots).split('.'), ...(child === '' ? [] : child.split('.'))].filter(
    (part) => part !== '',
  );
  const folder = from.split('/').slice(0, -1);
  const roots: string[][] =
    dots > 0
      ? [folder.slice(0, Math.max(0, folder.length - (dots - 1)))]
      : [[], ['src'], ...folder.map((_, i) => folder.slice(0, i + 1))];
  for (const root of roots) {
    const base = [...root, ...path].join('/');
    for (const candidate of [`${base}.py`, `${base}/__init__.py`]) {
      if (base !== '' && repoFiles.has(candidate)) {
        return candidate;
      }
    }
    if (path.length === 0 && dots > 0 && repoFiles.has([...root, '__init__.py'].join('/'))) {
      return [...root, '__init__.py'].join('/');
    }
  }
  return undefined;
}

// --------------------------------------------------------------------------- resolving

function resolve(
  info: FileInfo,
  parts: readonly string[],
  className: string | undefined,
  infos: ReadonlyMap<string, FileInfo>,
): string[] {
  const [first, second, third] = parts;
  if (first === undefined) {
    return [];
  }
  if (parts.length === 1) {
    return named(info, first, infos);
  }
  if (first === 'self' && className !== undefined) {
    const klass = info.classes.get(className);
    if (parts.length === 2 && second !== undefined) {
      const method = klass?.methods.get(second);
      return method === undefined ? [] : [method];
    }
    if (parts.length === 3 && second !== undefined && third !== undefined) {
      const type = klass?.props.get(second);
      return type === undefined ? [] : methodOf(info, type, third, infos);
    }
    return [];
  }
  const imported = info.imports.get(first);
  if (parts.length === 2 && second !== undefined && imported?.name === '*') {
    const target = infos.get(imported.file);
    return target === undefined ? [] : (target.byName.get(second) ?? constructorOf(target, second));
  }
  return [];
}

/** A function called by name: declared in the file, a class of the file, or imported. */
function named(info: FileInfo, name: string, infos: ReadonlyMap<string, FileInfo>): string[] {
  const own = info.byName.get(name);
  if (own !== undefined) {
    return own;
  }
  const construct = constructorOf(info, name);
  if (construct.length > 0) {
    return construct;
  }
  const imported = info.imports.get(name);
  const target = imported === undefined ? undefined : infos.get(imported.file);
  if (imported === undefined || target === undefined || imported.name === '*') {
    return [];
  }
  return target.byName.get(imported.name) ?? constructorOf(target, imported.name);
}

/** `ClassName(...)` runs the class's `__init__`. */
function constructorOf(info: FileInfo, name: string): string[] {
  const init = info.classes.get(name)?.methods.get('__init__');
  return init === undefined ? [] : [init];
}

/** The method of a class that the file declares or imports. */
function methodOf(
  info: FileInfo,
  type: string,
  method: string,
  infos: ReadonlyMap<string, FileInfo>,
): string[] {
  const own = info.classes.get(type)?.methods.get(method);
  if (own !== undefined) {
    return [own];
  }
  const imported = info.imports.get(type);
  const target = imported === undefined ? undefined : infos.get(imported.file);
  const found = target?.classes.get(imported?.name ?? '')?.methods.get(method);
  return found === undefined ? [] : [found];
}

// ---------------------------------------------------------------------- entry points

/** The function each route decorates: the first function that starts at or after the decorator. */
function entryPoints(infos: ReadonlyMap<string, FileInfo>, routes: readonly Route[]): EntryPoint[] {
  const entries: EntryPoint[] = [];
  for (const route of routes) {
    const handler = infos
      .get(route.file)
      ?.functions.filter((f) => f.startLine >= route.startLine)
      .toSorted((a, b) => a.startLine - b.startLine || compareStrings(a.id, b.id))[0];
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

// ------------------------------------------------------------------- calls into packages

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
      // `f()` of a name imported from the package, or `module.f()` of the module itself.
      const symbol =
        call.parts.length === 1 ? imported.name : imported.name === '*' ? second : undefined;
      if (symbol === undefined || symbol === '*') {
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
