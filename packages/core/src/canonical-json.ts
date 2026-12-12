import { KawalError } from './errors.ts';

/** JSON value accepted by {@link toCanonicalJson}. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined };

/**
 * Serializes a value to canonical JSON: object keys sorted by code unit, no whitespace, and
 * properties whose value is `undefined` omitted. The same value always yields the same bytes,
 * whatever order it was built in, so the output is safe to hash, cache, and compare (NFR-01).
 *
 * Throws `CANONICAL_JSON_INVALID` for values JSON can't represent exactly: non-finite numbers,
 * `-0`, `undefined` at the top level or in arrays, sparse arrays, cycles, and non-plain objects
 * (Date, Map, class instances). Convert those explicitly first. The same object may appear more
 * than once, as long as it doesn't contain itself.
 */
export function toCanonicalJson(value: JsonValue): string {
  return write(value, '$', new Set());
}

/** `active` holds the objects on the current recursion path, to detect cycles. */
function write(value: unknown, path: string, active: Set<object>): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value) || Object.is(value, -0)) {
        throw invalid(path, `number ${String(value)} has no exact JSON form`);
      }
      return JSON.stringify(value);
    case 'object': {
      if (active.has(value)) {
        throw invalid(path, 'the value contains itself (cycle)');
      }
      active.add(value);
      try {
        return Array.isArray(value)
          ? writeArray(value, path, active)
          : writeObject(value, path, active);
      } finally {
        active.delete(value);
      }
    }
    case 'undefined':
    case 'bigint':
    case 'function':
    case 'symbol':
      throw invalid(path, `${typeof value} is not a JSON value`);
  }
  // Unreachable: every `typeof` result is handled above. TypeScript can't prove it for `unknown`.
  throw invalid(path, 'unsupported value');
}

function writeArray(items: readonly unknown[], path: string, active: Set<object>): string {
  const parts: string[] = [];
  // An index loop, not .map: .map skips the holes of sparse arrays.
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = `${path}[${String(index)}]`;
    if (!Object.hasOwn(items, index)) {
      throw invalid(itemPath, 'missing array element (sparse array)');
    }
    parts.push(write(items[index], itemPath, active));
  }
  return `[${parts.join(',')}]`;
}

function writeObject(object: object, path: string, active: Set<object>): string {
  const prototype: unknown = Object.getPrototypeOf(object);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(path, 'only plain objects can be serialized');
  }
  const record = object as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const members: string[] = [];
  for (const key of keys) {
    const member = record[key];
    if (member !== undefined) {
      members.push(`${JSON.stringify(key)}:${write(member, `${path}.${key}`, active)}`);
    }
  }
  return `{${members.join(',')}}`;
}

function invalid(path: string, reason: string): KawalError {
  return new KawalError('CANONICAL_JSON_INVALID', `Cannot serialize ${path}: ${reason}`);
}
