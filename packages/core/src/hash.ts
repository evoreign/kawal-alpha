import { createHash } from 'node:crypto';

import { toCanonicalJson } from './canonical-json.ts';
import type { JsonValue } from './canonical-json.ts';

/** SHA-256 of the UTF-8 bytes of `text` (or of raw bytes), as lowercase hex. */
export function sha256Hex(data: string | Uint8Array): string {
  const hash = createHash('sha256');
  return (typeof data === 'string' ? hash.update(data, 'utf8') : hash.update(data)).digest('hex');
}

/**
 * SHA-256 of a value's canonical JSON. Use this for fingerprints and cache keys: equal values
 * hash equally regardless of key order (ARCHITECTURE §4.4, NFR-01).
 */
export function hashCanonical(value: JsonValue): string {
  return sha256Hex(toCanonicalJson(value));
}
