import { compareStrings, KawalError, validateAdapterResult } from '@kawal/core';
import type { Detection } from '@kawal/core';

/**
 * Checks a detection before the host relies on it: schema-valid, sorted, free of duplicates, and
 * owning only files that are in the snapshot. Throws `ADAPTER_PROTOCOL_ERROR` naming the adapter.
 */
export function checkDetection(
  adapterId: string,
  detection: unknown,
  files: readonly string[],
): Detection {
  const result = validateAdapterResult('detect', detection);
  if (!result.ok) {
    throw invalid(adapterId, result.error.map((i) => `${i.path || '/'} ${i.message}`).join('; '));
  }
  const checked = result.value;
  for (const key of ['files', 'ecosystems'] as const) {
    const list = checked[key];
    if (list.some((value, i) => i > 0 && compareStrings(list[i - 1] ?? '', value) >= 0)) {
      throw invalid(adapterId, `${key} must be sorted and free of duplicates`);
    }
  }
  const known = new Set(files);
  const foreign = checked.files.filter((file) => !known.has(file));
  if (foreign.length > 0) {
    throw invalid(adapterId, `owns files outside the snapshot: ${foreign.slice(0, 5).join(', ')}`);
  }
  return checked;
}

function invalid(adapterId: string, reason: string): KawalError {
  return new KawalError(
    'ADAPTER_PROTOCOL_ERROR',
    `Adapter "${adapterId}" returned an invalid detection: ${reason}.`,
  );
}
