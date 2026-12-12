import type { Transport } from '@kawal/decision';

import type { AiReviewConfig } from './ai-config.ts';

/** A provider reply larger than this is cut: the reply is capped by `max_tokens`, so this is a guard. */
const MAX_BODY_CHARS = 1_000_000;

/**
 * The only place the provider key is used: a transport that adds the `Authorization` header and the
 * base URL, and stops waiting after the configured time (ADR-016, SEC-12). `@kawal/decision` builds
 * the request and reads the reply but never sees the key or the network.
 */
export function createFetchTransport(
  config: Pick<AiReviewConfig, 'apiKey' | 'baseUrl' | 'timeoutMs'>,
  fetchFn: typeof fetch = fetch,
): Transport {
  return async ({ path, body }) => {
    const response = await fetchFn(`${config.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    const retryAfter = Number(response.headers.get('retry-after'));
    return {
      status: response.status,
      body: (await response.text()).slice(0, MAX_BODY_CHARS),
      ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
    };
  };
}
