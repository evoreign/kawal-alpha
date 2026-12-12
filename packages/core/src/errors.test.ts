import { describe, expect, it } from 'vitest';

import { fixedClock } from './clock.ts';
import { isKawalError, KawalError } from './errors.ts';
import { silentLogger } from './logger.ts';
import { err, ok } from './result.ts';
import type { Result } from './result.ts';

describe('NFR-08: expected failures are values; bugs are typed errors', () => {
  it('carries a stable code and the wrapped cause', () => {
    const cause = new Error('disk full');
    const error = new KawalError('CACHE_WRITE_FAILED', 'Could not write the cache entry.', {
      cause,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('CACHE_WRITE_FAILED');
    expect(error.cause).toBe(cause);
    expect(isKawalError(error, 'CACHE_WRITE_FAILED')).toBe(true);
    expect(isKawalError(error, 'OTHER')).toBe(false);
    expect(isKawalError(cause)).toBe(false);
  });

  it('rejects codes that are not UPPER_SNAKE_CASE', () => {
    expect(() => new KawalError('cacheFailed', 'x')).toThrow(TypeError);
  });

  it('narrows results by the ok flag', () => {
    const parse = (text: string): Result<number, string> =>
      /^\d+$/.test(text) ? ok(Number(text)) : err(`not a number: ${text}`);
    const good = parse('42');
    const bad = parse('x');
    expect(good.ok && good.value).toBe(42);
    expect(!bad.ok && bad.error).toBe('not a number: x');
  });
});

describe('NFR-01: injected clock and logger', () => {
  it('returns a fixed instant and rejects non-integers', () => {
    expect(fixedClock(1_700_000_000_000).now()).toBe(1_700_000_000_000);
    expect(() => fixedClock(1.5)).toThrow(RangeError);
  });

  it('provides a silent logger whose children are silent too', () => {
    expect(() => {
      silentLogger.child({ scanId: 's1' }).info('scan started', { files: 3 });
    }).not.toThrow();
  });
});
