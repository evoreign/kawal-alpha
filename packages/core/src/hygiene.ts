/** Path words that mark files nobody ships or that a tool wrote; no language is named. */
const HYGIENE_SEGMENTS = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  '__mocks__',
  'fixtures',
  'generated',
]);
const HYGIENE_INFIXES = ['.test.', '.spec.', '_test.', '.min.', '.generated.'];
const HYGIENE_PREFIXES = ['test_'];

/**
 * Why a file is not shipped code (a test, a mock, a fixture, a generated or minified file), judged
 * by its path alone, or undefined when it looks like ordinary code. Used to keep such files from
 * making production code look busier or riskier than it is.
 */
export function hygieneReason(file: string): string | undefined {
  const parts = file.split('/');
  const base = parts[parts.length - 1] ?? '';
  const dir = parts.slice(0, -1).find((part) => HYGIENE_SEGMENTS.has(part));
  if (dir !== undefined) {
    return `${dir}/ is not shipped code`;
  }
  const marked =
    HYGIENE_INFIXES.some((infix) => base.includes(infix)) ||
    HYGIENE_PREFIXES.some((prefix) => base.startsWith(prefix));
  return marked ? `${file} looks like a test or generated file` : undefined;
}

export function isHygienePath(file: string): boolean {
  return hygieneReason(file) !== undefined;
}

/**
 * Who calls each function, counting only callers in shipped code: a call from a test, a mock or a
 * fixture says how well something is tested, not how many places depend on it. A function calling
 * itself does not count. Callers are function IDs; `functions` says which file each is in.
 */
export function shippedCallers(
  functions: readonly { readonly id: string; readonly file: string }[],
  calls: readonly { readonly from: string; readonly to: string }[],
): Map<string, Set<string>> {
  const fileOf = new Map(functions.map((fn) => [fn.id, fn.file] as const));
  const callers = new Map<string, Set<string>>();
  for (const call of calls) {
    const file = fileOf.get(call.from);
    if (call.from !== call.to && (file === undefined || !isHygienePath(file))) {
      callers.set(call.to, (callers.get(call.to) ?? new Set()).add(call.from));
    }
  }
  return callers;
}
