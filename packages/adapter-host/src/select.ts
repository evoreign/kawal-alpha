import type { LanguageAdapter, RepoView } from '@kawal/adapter-sdk';
import { compareStrings, KawalError } from '@kawal/core';
import type { Detection } from '@kawal/core';

import { checkDetection } from './detection.ts';

/** An adapter that owns at least one file of the snapshot, with what it detected. */
export interface SelectedAdapter {
  readonly adapter: LanguageAdapter;
  readonly detection: Detection;
}

/**
 * Runs `detect` on every adapter and keeps those that own files (FR-LANG-03), sorted by ID. Works
 * the same for in-process and out-of-process adapters; every detection is validated. Two adapters
 * may own the same file: polyglot and generic coverage overlap by design.
 */
export async function selectAdapters(
  adapters: readonly LanguageAdapter[],
  repo: RepoView,
): Promise<readonly SelectedAdapter[]> {
  const sorted = adapters.toSorted((a, b) => compareStrings(a.id, b.id));
  for (const [i, adapter] of sorted.entries()) {
    if (i > 0 && sorted[i - 1]?.id === adapter.id) {
      throw new KawalError('ADAPTER_ID_CONFLICT', `Two adapters have the ID "${adapter.id}".`);
    }
  }
  const files = [...repo.files];
  const selected: SelectedAdapter[] = [];
  for (const adapter of sorted) {
    const detection = checkDetection(adapter.id, await adapter.detect({ files }), files);
    if (detection.files.length > 0) {
      selected.push({ adapter, detection });
    }
  }
  return selected;
}
