/** One question to a model: a pinned model, a prompt, and the longest reply allowed. */
export interface ModelRequest {
  /** The pinned model id, with its date where the provider has one (FR-DEC-10). */
  readonly model: string;
  readonly prompt: string;
  readonly maxReplyTokens: number;
  /**
   * Room for the model's thinking, added to `maxReplyTokens` to make the call's token limit; 0 turns
   * thinking off; unset leaves the provider's default. It is room, not a budget: the model decides
   * how much to think (Claude Haiku 5.5 takes no thinking budget, so a budget sent through OpenRouter
   * limited nothing). Too little room and thinking uses it all, leaving no answer (seen in
   * production: "the provider reply has no text", after 5,500 tokens of thinking).
   */
  readonly reasoningTokens?: number;
  /**
   * The start of `prompt` that other calls of the same chunk share. A provider that can cache a
   * prompt prefix marks it; one that cannot ignores it. `prompt` still holds the whole text.
   */
  readonly sharedPrefix?: string;
}

export interface ModelReply {
  readonly text: string;
  /** What the provider says it ran, which may be more exact than the id asked for. */
  readonly modelVersion: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Input tokens the provider read from its prompt cache (a part of `inputTokens`). */
  readonly cachedTokens?: number;
  /** What the provider charged, in USD; absent when it does not say (the caller then estimates from tokens). */
  readonly costUsd?: number;
}

/**
 * Why a call failed, told apart because each needs a different reaction: a rate limit and a timeout
 * pass with a little waiting, a server error may, and an account out of credit or a rejected key
 * will not until a person acts.
 */
export type ModelFailure =
  'rate_limited' | 'out_of_credits' | 'unauthorized' | 'timeout' | 'unreachable' | 'provider_error';

/**
 * The outcome of one call. A call never throws: any failure is a value, so a provider that is down
 * ends the lane with a reason and the static result stands (FR-AI-03).
 */
export type ModelResult =
  | { readonly ok: true; readonly reply: ModelReply }
  | {
      readonly ok: false;
      readonly kind: ModelFailure;
      /** The provider's own short explanation, or ours; never a prompt or repository text. */
      readonly message: string;
      /** The HTTP status, when the provider answered at all. */
      readonly status?: number;
      /** How long the provider asked callers to wait before trying again. */
      readonly retryAfterSeconds?: number;
      /**
       * The reply stopped at the token limit before any text: thinking used all the room (seen in
       * production on a large chunk, after 16,000 tokens of thinking). Asking again with thinking off
       * leaves the whole reply room for the answer.
       */
      readonly cutOff?: true;
      /** What the provider billed for a reply that still failed: a cut-off reply is paid for. */
      readonly usage?: {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly costUsd?: number;
      };
    };

/** What the review lane needs from a model provider (FR-AI-09). Swapping providers changes nothing else. */
export interface ReviewProvider {
  complete(request: ModelRequest): Promise<ModelResult>;
}

/**
 * A provider for tests: answers in order from a script, or from a function of the request, and
 * records every request it received.
 */
export function createFakeProvider(
  script: readonly ModelResult[] | ((request: ModelRequest, call: number) => ModelResult),
): ReviewProvider & { readonly requests: readonly ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    complete(request) {
      const call = requests.length;
      requests.push(request);
      if (typeof script === 'function') {
        return Promise.resolve(script(request, call));
      }
      const next = script[call];
      return Promise.resolve(
        next ?? {
          ok: false,
          kind: 'provider_error',
          message: 'The fake provider has no more replies.',
        },
      );
    },
  };
}

/** A successful fake reply carrying `text`, for scripts. */
export function fakeReply(text: string, costUsd = 0.005): ModelResult {
  return {
    ok: true,
    reply: { text, modelVersion: 'fake-model-1', inputTokens: 1000, outputTokens: 100, costUsd },
  };
}
