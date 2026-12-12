import type { Node } from '@vscode/tree-sitter-wasm';
import { compareStrings, normalizeLineEndings } from '@kawal/core';
import type { CallGraph, EntryPoint, ExternalCall, FunctionFact, Route } from '@kawal/adapter-sdk';

import type { GoParser } from './go-parser.ts';

/** A file this big is not read: tree-sitter would spend its time on generated code. */
const MAX_SOURCE_BYTES = 1_000_000;
/** What the graph holds at most; a repository beyond it gets a graph of its first files. */
const MAX_FUNCTIONS = 50_000;

interface PendingCall {
  readonly from: string;
  /** The receiver's name and type when the caller is a method: `s` and `Server` for `(s *Server)`. */
  readonly receiver?: { readonly name: string; readonly type: string };
  /** `foo` for `foo()`, `x.foo` for `x.foo()`; calls through anything longer are not recorded. */
  readonly operand: string | undefined;
  readonly name: string;
}

interface FileInfo {
  readonly file: string;
  /** The folder, which is the Go package. `.` stands for the repository root. */
  readonly dir: string;
  readonly functions: FunctionFact[];
  /** Import paths by the name the file uses for them. */
  readonly imports: Map<string, string>;
  readonly pending: PendingCall[];
}

/** Functions by package folder, then by name (`name`, or `Type.Method`). */
type Index = Map<string, Map<string, string[]>>;

/**
 * The call graph of a Go repository (FR-REACH-01, Tier 3): its functions and methods, the calls
 * between them that can be resolved without types, and the calls into other packages. Resolved:
 * `f()` to a function of the same package (folder), `pkg.F()` to a function of another package of
 * the repository (found through the module paths of its `go.mod` files), and `r.m()` inside a
 * method whose receiver is `r` to the method of that type. `pkg.F()` of a package outside the
 * repository is an external call. Everything else (calls through variables, interfaces, fields,
 * and functions passed as values) is left out: a missing edge means unknown, not "no call". A
 * call inside a closure counts for the function around it. Test files are not part of the
 * application and are skipped.
 *
 * A package imported under a name other than its folder's last element, without an alias in the
 * import, is not recognized, so its calls stay unknown. A local variable that shadows an import's
 * name would be read as the package; that is rare enough to accept.
 */
export function buildGoCallGraph(
  parser: GoParser,
  sources: ReadonlyMap<string, string>,
  modules: ReadonlyMap<string, string>,
  routes: readonly Route[] = [],
): CallGraph {
  const infos: FileInfo[] = [];
  let total = 0;
  for (const [file, source] of [...sources].toSorted((a, b) => compareStrings(a[0], b[0]))) {
    if (total >= MAX_FUNCTIONS) {
      break;
    }
    const info = describeGoSource(parser, file, source);
    if (info !== undefined) {
      total += info.functions.length;
      infos.push(info);
    }
  }
  return linkGoCallGraph(infos, modules, routes);
}

/** What the call graph keeps of one Go file, to be combined with the others' (cacheable). */
export type GoFileInfo = FileInfo;

/** The most functions the graph takes; the caller stops asking for files once it is reached. */
export const GO_FUNCTION_LIMIT = MAX_FUNCTIONS;

/** What one file contributes to the call graph, or undefined when it is too big or does not parse. */
export function describeGoSource(
  parser: GoParser,
  file: string,
  source: string,
): GoFileInfo | undefined {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
    return undefined;
  }
  const tree = parser.parse(normalizeLineEndings(source));
  if (tree === undefined) {
    return undefined;
  }
  try {
    return describeFile(file, tree.rootNode);
  } finally {
    tree.delete();
  }
}

/** Combines the per-file parts (in file order) into the repository's Go call graph. */
export function linkGoCallGraph(
  infos: readonly FileInfo[],
  modules: ReadonlyMap<string, string>,
  routes: readonly Route[] = [],
): CallGraph {
  const index: Index = new Map();
  for (const info of infos) {
    const names = index.get(info.dir) ?? new Map<string, string[]>();
    index.set(info.dir, names);
    for (const fn of info.functions) {
      names.set(fn.name, [...(names.get(fn.name) ?? []), fn.id]);
    }
  }
  const edges = new Set<string>();
  const calls: { from: string; to: string }[] = [];
  const externals = new Map<string, ExternalCall>();
  for (const info of infos) {
    for (const call of info.pending) {
      const target = resolve(info, call, index, modules);
      for (const to of target.functions) {
        const key = `${call.from} ${to}`;
        if (call.from !== to && !edges.has(key)) {
          edges.add(key);
          calls.push({ from: call.from, to });
        }
      }
      if (target.external !== undefined) {
        externals.set(`${call.from} ${target.external.module} ${target.external.symbol}`, {
          from: call.from,
          ...target.external,
        });
      }
    }
  }
  calls.sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  return {
    functions: infos
      .flatMap((info) => info.functions)
      .toSorted((a, b) => compareStrings(a.id, b.id)),
    calls,
    entries: entryPoints(infos, index, modules, routes),
    externals: [...externals.values()].toSorted(
      (a, b) =>
        compareStrings(a.from, b.from) ||
        compareStrings(a.module, b.module) ||
        compareStrings(a.symbol, b.symbol),
    ),
  };
}

/**
 * The route handlers: a route that names its handler (`h`, `s.h`, `pkg.H`) is an entry at the
 * function it names, found like a call would be. An inline handler has no function of its own, so
 * its route gets no entry (unknown). A method name shared by several types gives an entry for each.
 */
function entryPoints(
  infos: readonly FileInfo[],
  index: Index,
  modules: ReadonlyMap<string, string>,
  routes: readonly Route[],
): EntryPoint[] {
  const byFile = new Map(infos.map((info) => [info.file, info]));
  const entries: EntryPoint[] = [];
  for (const route of routes) {
    const info = byFile.get(route.file);
    if (info === undefined || route.handler === undefined) {
      continue;
    }
    const [first, second] = route.handler.split('.');
    let found: readonly string[];
    if (second === undefined) {
      found = index.get(info.dir)?.get(first ?? '') ?? [];
    } else if (info.imports.has(first ?? '')) {
      const dir = repoFolder(info.imports.get(first ?? '') ?? '', modules);
      found = dir === undefined ? [] : (index.get(dir)?.get(second) ?? []);
    } else {
      found = [...(index.get(info.dir) ?? [])]
        .filter(([name]) => name.endsWith(`.${second}`))
        .flatMap(([, ids]) => ids);
    }
    for (const id of found) {
      entries.push({
        function: id,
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

/** The module path of each `go.mod` (its folder to the path), from the `module` line. */
export function readGoModules(files: ReadonlyMap<string, string>): Map<string, string> {
  const modules = new Map<string, string>();
  for (const [file, text] of files) {
    const path = /^\s*module\s+("?)([^\s"]+)\1/m.exec(text)?.[2];
    if (path !== undefined) {
      modules.set(folderOf(file), path);
    }
  }
  return modules;
}

// ------------------------------------------------------------------------- per file

function describeFile(file: string, root: Node): FileInfo {
  const info: FileInfo = {
    file,
    dir: folderOf(file),
    functions: [],
    imports: new Map(),
    pending: [],
  };
  readImports(info, root);
  const ids = new Map<number, { id: string; receiver?: { name: string; type: string } }>();
  for (const node of root.namedChildren) {
    if (node?.type !== 'function_declaration' && node?.type !== 'method_declaration') {
      continue;
    }
    const own = node.childForFieldName('name')?.text;
    if (own === undefined) {
      continue;
    }
    const receiver = node.type === 'method_declaration' ? receiverOf(node) : undefined;
    const id = `${file}:${String(node.startPosition.row + 1)}:${String(node.startPosition.column + 1)}`;
    ids.set(node.id, { id, ...(receiver?.name === undefined ? {} : { receiver }) });
    info.functions.push({
      id,
      file,
      name: receiver === undefined ? own : `${receiver.type}.${own}`,
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      params: parameterNames(node),
    });
  }
  for (const call of root.descendantsOfType('call_expression')) {
    const callee = call?.childForFieldName('function');
    const owner = call === null ? undefined : declarationAround(call);
    const from = owner === undefined ? undefined : ids.get(owner.id);
    if (callee === null || callee === undefined || from === undefined) {
      continue;
    }
    if (callee.type === 'identifier') {
      info.pending.push({ from: from.id, operand: undefined, name: callee.text });
    } else if (callee.type === 'selector_expression') {
      const operand = callee.childForFieldName('operand');
      const field = callee.childForFieldName('field');
      if (operand?.type === 'identifier' && field !== null) {
        info.pending.push({
          from: from.id,
          ...(from.receiver === undefined ? {} : { receiver: from.receiver }),
          operand: operand.text,
          name: field.text,
        });
      }
    }
  }
  return info;
}

/** The names of a function's parameters in order; `''` for one with no name. `a, b string` is two. */
function parameterNames(node: Node): string[] {
  const list = node.childForFieldName('parameters');
  return (list?.namedChildren ?? []).flatMap((parameter) => {
    if (
      parameter?.type !== 'parameter_declaration' &&
      parameter?.type !== 'variadic_parameter_declaration'
    ) {
      return [];
    }
    const names = parameter
      .childrenForFieldName('name')
      .flatMap((name) => (name === null ? [] : [name.text]));
    return names.length === 0 ? [''] : names;
  });
}

/** The top-level function or method a node is in; closures belong to the function around them. */
function declarationAround(node: Node): Node | undefined {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current.type === 'function_declaration' || current.type === 'method_declaration') {
      return current;
    }
  }
  return undefined;
}

/** `s` and `Server` for `func (s *Server) ...`; the name is empty for `func (*Server) ...`. */
function receiverOf(method: Node): { name: string; type: string } | undefined {
  const parameter = method.childForFieldName('receiver')?.namedChildren[0];
  let type = parameter?.childForFieldName('type') ?? null;
  if (type?.type === 'pointer_type') {
    type = type.namedChildren[0] ?? null;
  }
  // `Server[T]` is a generic_type around the type's name.
  if (type?.type === 'generic_type') {
    type = type.childForFieldName('type');
  }
  return type === null
    ? undefined
    : { name: parameter?.childForFieldName('name')?.text ?? '', type: type.text };
}

function readImports(info: FileInfo, root: Node): void {
  for (const spec of root.descendantsOfType('import_spec')) {
    const raw = spec?.childForFieldName('path')?.text;
    if (spec === null || raw === undefined) {
      continue;
    }
    const importPath = raw.slice(1, -1);
    const alias = spec.childForFieldName('name');
    if (alias?.type === 'blank_identifier' || alias?.type === 'dot') {
      continue;
    }
    info.imports.set(alias?.text ?? defaultName(importPath), importPath);
  }
}

/**
 * The name a package is imported under when the import has no alias: the last element of its path,
 * not counting a version (`/v2`, or `.v3` as in `gopkg.in/yaml.v3`), without a `go-` prefix.
 */
export function defaultName(importPath: string): string {
  const parts = importPath.split('/');
  while (parts.length > 1 && /^v\d+$/.test(parts.at(-1) ?? '')) {
    parts.pop();
  }
  return (parts.at(-1) ?? '').replace(/\.v\d+$/, '').replace(/^go-/, '');
}

// -------------------------------------------------------------------------- resolution

function resolve(
  info: FileInfo,
  call: PendingCall,
  index: Index,
  modules: ReadonlyMap<string, string>,
): { functions: readonly string[]; external?: { module: string; symbol: string } } {
  if (call.operand === undefined) {
    return { functions: index.get(info.dir)?.get(call.name) ?? [] };
  }
  const imported = info.imports.get(call.operand);
  if (imported !== undefined) {
    const dir = repoFolder(imported, modules);
    return dir === undefined
      ? { functions: [], external: { module: imported, symbol: call.name } }
      : { functions: index.get(dir)?.get(call.name) ?? [] };
  }
  if (call.receiver?.name === call.operand) {
    return { functions: index.get(info.dir)?.get(`${call.receiver.type}.${call.name}`) ?? [] };
  }
  return { functions: [] };
}

/** The folder of an import path that is inside one of the repository's modules. */
function repoFolder(importPath: string, modules: ReadonlyMap<string, string>): string | undefined {
  let best: { folder: string; length: number } | undefined;
  for (const [folder, modulePath] of modules) {
    if (
      (importPath === modulePath || importPath.startsWith(`${modulePath}/`)) &&
      modulePath.length > (best?.length ?? -1)
    ) {
      const rest = importPath.slice(modulePath.length + 1);
      best = {
        folder: [folder === '.' ? '' : folder, rest].filter((part) => part !== '').join('/') || '.',
        length: modulePath.length,
      };
    }
  }
  return best?.folder;
}

function folderOf(file: string): string {
  const slash = file.lastIndexOf('/');
  return slash < 0 ? '.' : file.slice(0, slash);
}
