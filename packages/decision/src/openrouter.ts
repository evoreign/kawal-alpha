import type { ModelFailure, ModelRequest, ModelResult, ReviewProvider } from './provider.ts';

/**
 * How the control plane reaches the provider. It owns the key, the base URL and the timeout: it adds
 * the `Authorization` header and posts `body` to `path`. This package never sees the key (ADR-016,
 * SEC-12) and does no network I/O of its own. A transport may reject; that is a failure value here.
 */
export type Transport = (request: { readonly path: string; readonly body: string }) => Promise<{
  readonly status: number;
  readonly body: string;
  /** The `Retry-After` header, in seconds, when the provider sent one. */
  readonly retryAfterSeconds?: number;
}>;

interface ChatResponse {
  readonly error?: { readonly message?: unknown; readonly code?: unknown };
  readonly model?: unknown;
  readonly choices?: readonly {
    readonly message?: { readonly content?: unknown };
    readonly finish_reason?: unknown;
  }[];
  readonly usage?: {
    readonly prompt_tokens?: unknown;
    readonly completion_tokens?: unknown;
    readonly prompt_tokens_details?: { readonly cached_tokens?: unknown };
    readonly cost?: unknown;
    readonly completion_tokens_details?: { readonly reasoning_tokens?: unknown };
  };
}

const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

/** Cuts a provider's error text so a log line or a status line stays short, and never holds a prompt. */
const brief = (text: string): string => text.replace(/\s+/gu, ' ').slice(0, 200);

/**
 * The message content. With a shared prefix it is two text blocks and the first carries an Anthropic
 * `cache_control` marker (OpenRouter passes it on; the other blocks are not cached, docs/notes
 * 2026-12-01 prompt-caching). Without one it is the plain string, as before.
 */
function contentOf(request: ModelRequest): string | readonly Record<string, unknown>[] {
  const prefix = request.sharedPrefix;
  if (prefix === undefined || prefix === '' || !request.prompt.startsWith(prefix)) {
    return request.prompt;
  }
  const rest = request.prompt.slice(prefix.length);
  return [
    { type: 'text', text: prefix, cache_control: { type: 'ephemeral' } },
    ...(rest === '' ? [] : [{ type: 'text', text: rest }]),
  ];
}

/** What an HTTP status means for the lane. */
function failureFor(status: number): ModelFailure {
  if (status === 429) {
    return 'rate_limited';
  }
  if (status === 402) {
    return 'out_of_credits';
  }
  return status === 401 || status === 403 ? 'unauthorized' : 'provider_error';
}

/** The provider's own words for an error, if its body has them: `{"error":{"message":"..."}}`. */
function providerMessage(body: string): string | undefined {
  try {
    const message = (JSON.parse(body) as ChatResponse).error?.message;
    return typeof message === 'string' && message !== '' ? brief(message) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The OpenRouter chat-completions provider: temperature 0, one user message, the longest reply
 * capped. It returns the reply text and the usage the provider reports. Anything unexpected (a bad
 * status, an error inside a 200 reply, a body that is not JSON, an empty reply) is a failure value
 * that says what went wrong, never an exception.
 */
export function createOpenRouterProvider(transport: Transport): ReviewProvider {
  return {
    async complete(request: ModelRequest): Promise<ModelResult> {
      let response: Awaited<ReturnType<Transport>>;
      try {
        response = await transport({
          path: '/chat/completions',
          body: JSON.stringify({
            model: request.model,
            temperature: 0,
            // Room for thinking comes on top of the answer's, so thinking can't use up the reply. No
            // thinking budget is sent: Claude Haiku 5.5 thinks adaptively and takes none, and
            // OpenRouter's `reasoning.max_tokens` did not limit it (docs/notes, 2026-11-14).
            max_tokens: request.maxReplyTokens + (request.reasoningTokens ?? 0),
            ...(request.reasoningTokens === 0 ? { reasoning: { enabled: false } } : {}),
            messages: [{ role: 'user', content: contentOf(request) }],
          }),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        return name === 'TimeoutError' || name === 'AbortError'
          ? { ok: false, kind: 'timeout', message: 'The provider took too long to answer.' }
          : { ok: false, kind: 'unreachable', message: 'The provider could not be reached.' };
      }
      const wait =
        response.retryAfterSeconds === undefined
          ? {}
          : { retryAfterSeconds: response.retryAfterSeconds };
      if (response.status < 200 || response.status >= 300) {
        return {
          ok: false,
          kind: failureFor(response.status),
          message:
            providerMessage(response.body) ?? `The provider answered ${String(response.status)}.`,
          status: response.status,
          ...wait,
        };
      }
      let data: ChatResponse;
      try {
        data = JSON.parse(response.body) as ChatResponse;
      } catch {
        return { ok: false, kind: 'provider_error', message: 'The provider reply is not JSON.' };
      }
      // OpenRouter reports an error from the model's own provider inside a 200 reply.
      if (data.error !== undefined) {
        const code = typeof data.error.code === 'number' ? data.error.code : undefined;
        return {
          ok: false,
          kind: code === undefined ? 'provider_error' : failureFor(code),
          message:
            typeof data.error.message === 'string' && data.error.message !== ''
              ? brief(data.error.message)
              : 'The provider reported an error.',
          ...(code === undefined ? {} : { status: code }),
          ...wait,
        };
      }
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content === '') {
        // Say why, so the log tells a full reply budget (often used up by thinking) from a refusal.
        const finish = data.choices?.[0]?.finish_reason;
        const thinking = num(data.usage?.completion_tokens_details?.reasoning_tokens);
        const why =
          finish === 'length'
            ? ` It stopped at the token limit${thinking > 0 ? ` after ${String(thinking)} tokens of thinking` : ''}.`
            : typeof finish === 'string' && finish !== ''
              ? ` It stopped with "${brief(finish)}".`
              : '';
        return {
          ok: false,
          kind: 'provider_error',
          message: `The provider reply has no text.${why}`,
          ...(finish === 'length' ? { cutOff: true as const } : {}),
          usage: {
            inputTokens: num(data.usage?.prompt_tokens),
            outputTokens: num(data.usage?.completion_tokens),
            ...(typeof data.usage?.cost === 'number' && Number.isFinite(data.usage.cost)
              ? { costUsd: data.usage.cost }
              : {}),
          },
        };
      }
      return {
        ok: true,
        reply: {
          text: content,
          modelVersion: typeof data.model === 'string' ? data.model : request.model,
          inputTokens: num(data.usage?.prompt_tokens),
          outputTokens: num(data.usage?.completion_tokens),
          ...(num(data.usage?.prompt_tokens_details?.cached_tokens) > 0
            ? { cachedTokens: num(data.usage?.prompt_tokens_details?.cached_tokens) }
            : {}),
          ...(typeof data.usage?.cost === 'number' && Number.isFinite(data.usage.cost)
            ? { costUsd: data.usage.cost }
            : {}),
        },
      };
    },
  };
}
