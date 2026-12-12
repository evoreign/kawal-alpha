import { KawalError } from '@kawal/core';
import { DEFAULT_CAPS, PASS_KINDS } from '@kawal/decision';
import type { Caps, CoreLane, PassKind, Price } from '@kawal/decision';
import { CONTEXT_KINDS } from '@kawal/review-input';
import type { ContextKind } from '@kawal/review-input';

/**
 * The AI review lane's settings (ADR-016, FR-AI-01): off unless an administrator turns it on and
 * names the repositories. The provider key is read here and goes nowhere but the transport.
 */
export interface AiReviewConfig {
  /** `owner/name` in lower case, or every repository the App is installed on (`*`). */
  readonly repositories: '*' | ReadonlySet<string>;
  readonly apiKey: string;
  readonly baseUrl: string;
  /** The pinned model (FR-DEC-10). */
  readonly model: string;
  readonly price: Price;
  readonly maxReplyTokens: number;
  /** Room for the model's thinking per call, on top of the reply (`KAWAL_AI_REASONING_TOKENS`). */
  readonly reasoningTokens?: number;
  /** Fuses against a runaway, not budgets to spend (ADR-016, "Cost"). */
  readonly caps: Caps;
  readonly lanes: readonly CoreLane[];
  /**
   * The prompt template set (`KAWAL_AI_TEMPLATE`, FR-AI-05): `v1` unless set to `v2`.
   * `templateRepositories` (`KAWAL_AI_TEMPLATE_REPOS`) limits v2 to those repositories.
   */
  readonly template?: 'v1' | 'v2';
  readonly templateRepositories?: '*' | ReadonlySet<string>;
  /**
   * The context blocks put in the shared prompt prefix (`KAWAL_AI_CONTEXT`, FR-AI-15): none unless
   * set, and only with the v2 template, in the repositories `templateRepositories` names.
   */
  readonly context?: readonly ContextKind[];
  /**
   * The one extra pass after the core lanes (`KAWAL_AI_PASS`, FR-AI-16): `off` unless set, and only
   * with the v2 template, in the repositories `templateRepositories` names. The depth gate decides
   * per pull request whether it runs.
   */
  readonly pass?: 'off' | PassKind;
  /**
   * The pull request title and body as stated intent (`KAWAL_AI_INTENT`, FR-AI-17): off unless set,
   * and only with the v2 template, in the repositories `templateRepositories` names.
   */
  readonly intent?: boolean;
  /**
   * Review memory (`KAWAL_AI_MEMORY`, FR-AI-18): earlier items of the pull request told to the next
   * review. Off unless set; v2 only, in the repositories `templateRepositories` names.
   */
  readonly memory?: boolean;
  readonly timeoutMs: number;
  /**
   * The decision layer (`KAWAL_DECISIONS`, FR-DEC-11): `off` unless set to `shadow`, in the
   * repositories `templateRepositories` names. Shadow mode asks Jev and logs its answers next to
   * the rules'; it changes nothing in the review.
   */
  readonly decisions?: {
    /** `order` (FR-DEC-15): as shadow, and the comment lists the AI items in Jev's order. */
    readonly mode: 'off' | 'shadow' | 'order';
    /** `https://openrouter.ai/api/alpha` unless `KAWAL_DECISIONS_BASE_URL` says otherwise. */
    readonly baseUrl: string;
    readonly timeoutMs: number;
    readonly maxCostUsdPerPr: number;
    /** `KAWAL_DECISIONS_FACTS=on` (FR-DEC-14): Clairic reads docs facts for a second, logged ordering. */
    readonly facts: boolean;
  };
}

/**
 * What `KAWAL_AI_CONTEXT=on` means: the blocks that gained a problem in docs/EVALUATION.md ("Context
 * blocks"). The removed-checks block gained nothing alone and adds nothing to these two, so it is
 * on only when named.
 */
const MEASURED_CONTEXT: readonly ContextKind[] = ['callers', 'docs'];

const LANES: readonly CoreLane[] = ['security', 'logic', 'combined'];

/**
 * Reads the AI settings from the environment; undefined when the lane is off. `KAWAL_AI_REVIEW=on`
 * needs `OPENROUTER_API_KEY` (or `_FILE`) and `KAWAL_AI_REPOS` (`owner/name,owner/name` or `*`).
 */
export function loadAiConfig(
  env: NodeJS.ProcessEnv,
  secret: (name: string) => string,
): AiReviewConfig | undefined {
  const switchValue = env.KAWAL_AI_REVIEW ?? 'off';
  if (switchValue === 'off') {
    return undefined;
  }
  if (switchValue !== 'on') {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_AI_REVIEW must be on or off.');
  }
  const number = (name: string, fallback: number, positive = true): number => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isFinite(value) || (positive ? value <= 0 : value < 0)) {
      throw new KawalError('SERVER_CONFIG_INVALID', `${name} must be a positive number.`);
    }
    return value;
  };
  const repos = (env.KAWAL_AI_REPOS ?? '').trim();
  if (repos === '') {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_AI_REVIEW=on needs KAWAL_AI_REPOS: owner/name,owner/name or * for every repository.',
    );
  }
  const repositories =
    repos === '*'
      ? ('*' as const)
      : new Set(
          repos
            .split(',')
            .map((r) => r.trim().toLowerCase())
            .filter((r) => r !== ''),
        );
  if (repositories !== '*' && ![...repositories].every((r) => /^[\w.-]+\/[\w.-]+$/u.test(r))) {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_AI_REPOS lists owner/name pairs or *.');
  }
  const lanes = (env.KAWAL_AI_LANES ?? 'security,logic').split(',').map((l) => l.trim());
  if (lanes.length === 0 || !lanes.every((l): l is CoreLane => LANES.includes(l as CoreLane))) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      `KAWAL_AI_LANES lists lanes from ${LANES.join(', ')}.`,
    );
  }
  const template = env.KAWAL_AI_TEMPLATE ?? 'v1';
  if (template !== 'v1' && template !== 'v2') {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_AI_TEMPLATE must be v1 or v2.');
  }
  const templateRepos = (env.KAWAL_AI_TEMPLATE_REPOS ?? '*').trim();
  const templateRepositories =
    templateRepos === '*'
      ? ('*' as const)
      : new Set(
          templateRepos
            .split(',')
            .map((r) => r.trim().toLowerCase())
            .filter((r) => r !== ''),
        );
  if (
    templateRepositories !== '*' &&
    ![...templateRepositories].every((r) => /^[\w.-]+\/[\w.-]+$/u.test(r))
  ) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_AI_TEMPLATE_REPOS lists owner/name pairs or *.',
    );
  }
  const contextSetting = (env.KAWAL_AI_CONTEXT ?? 'off').trim();
  const context: ContextKind[] =
    contextSetting === 'off'
      ? []
      : contextSetting === 'on'
        ? [...MEASURED_CONTEXT]
        : contextSetting.split(',').map((k) => k.trim() as ContextKind);
  if (!context.every((k) => CONTEXT_KINDS.includes(k))) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      `KAWAL_AI_CONTEXT is off, on, or a list from ${CONTEXT_KINDS.join(', ')}.`,
    );
  }
  if (context.length > 0 && template !== 'v2') {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_AI_CONTEXT needs KAWAL_AI_TEMPLATE=v2.');
  }
  const pass = (env.KAWAL_AI_PASS ?? 'off').trim();
  if (pass !== 'off' && !PASS_KINDS.includes(pass as PassKind)) {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_AI_PASS must be off, lens or rescue.');
  }
  if (pass !== 'off' && template !== 'v2') {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_AI_PASS needs KAWAL_AI_TEMPLATE=v2.');
  }
  const decisions = (env.KAWAL_DECISIONS ?? 'off').trim();
  if (decisions !== 'off' && decisions !== 'shadow' && decisions !== 'order') {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_DECISIONS must be off, shadow or order.');
  }
  const baseUrl = (env.KAWAL_AI_BASE_URL ?? 'https://openrouter.ai/api/v1').replace(/\/+$/u, '');
  // The key travels to this URL, so it must be https.
  const decisionsUrl = (
    env.KAWAL_DECISIONS_BASE_URL ?? baseUrl.replace(/\/v1$/u, '/alpha')
  ).replace(/\/+$/u, '');
  if (decisions !== 'off' && !decisionsUrl.startsWith('https://')) {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_DECISIONS_BASE_URL must be an https URL.');
  }
  const onOff = (name: string): boolean => {
    const value = (env[name] ?? 'off').trim();
    if (value !== 'on' && value !== 'off') {
      throw new KawalError('SERVER_CONFIG_INVALID', `${name} must be on or off.`);
    }
    if (value === 'on' && template !== 'v2') {
      throw new KawalError('SERVER_CONFIG_INVALID', `${name} needs KAWAL_AI_TEMPLATE=v2.`);
    }
    return value === 'on';
  };
  const facts = (env.KAWAL_DECISIONS_FACTS ?? 'off').trim();
  if (facts !== 'on' && facts !== 'off') {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_DECISIONS_FACTS must be on or off.');
  }
  if (facts === 'on' && decisions === 'off') {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_DECISIONS_FACTS needs KAWAL_DECISIONS=shadow or order.',
    );
  }
  const intent = onOff('KAWAL_AI_INTENT');
  const memory = onOff('KAWAL_AI_MEMORY');
  return {
    repositories,
    apiKey: secret('OPENROUTER_API_KEY'),
    baseUrl,
    model: env.KAWAL_AI_MODEL ?? 'anthropic/claude-haiku-5.5',
    price: {
      inputPerToken: number('KAWAL_AI_INPUT_USD_PER_TOKEN', 0.0000001),
      outputPerToken: number('KAWAL_AI_OUTPUT_USD_PER_TOKEN', 0.0000005),
    },
    maxReplyTokens: Math.floor(number('KAWAL_AI_MAX_REPLY_TOKENS', 4000)),
    // Room for thinking on top of the reply: the model decides how much to think, and with 1,500 it
    // used all 5,500 tokens and left the reply empty (2026-11-14). The benchmark numbers were
    // measured with thinking on and no limit; 4,000 + 12,000 is the 16,000 a call may use.
    // 0 turns thinking off.
    reasoningTokens: Math.floor(number('KAWAL_AI_REASONING_TOKENS', 12_000, false)),
    caps: {
      perPullRequestUsd: number('KAWAL_AI_PR_FUSE_USD', DEFAULT_CAPS.perPullRequestUsd),
      perMonthUsd: number('KAWAL_AI_MONTH_FUSE_USD', DEFAULT_CAPS.perMonthUsd),
    },
    lanes,
    template,
    templateRepositories,
    context: context.toSorted(),
    pass: pass as 'off' | PassKind,
    intent,
    memory,
    timeoutMs: Math.floor(number('KAWAL_AI_TIMEOUT_SECONDS', 120)) * 1000,
    decisions: {
      mode: decisions,
      baseUrl: decisionsUrl,
      timeoutMs: Math.floor(number('KAWAL_DECISIONS_TIMEOUT_MS', 3000)),
      // About 50 times a shadow call's observed cost (2e-5 USD): a guard, not a budget.
      // Per call. Jev bills its input tokens (about 0.0001 USD for 8 items); Clairic about 0.004 at
      // its 12,000-character cap (measured 2026-12-10). The estimates are at or above the bill.
      maxCostUsdPerPr: number('KAWAL_DECISIONS_MAX_USD', 0.01),
      facts: facts === 'on',
    },
  };
}

/** Whether the lane is on for this repository (FR-AI-01). */
export function aiEnabledFor(
  config: AiReviewConfig | undefined,
  repo: { readonly owner: string; readonly name: string },
): boolean {
  if (config === undefined) {
    return false;
  }
  return (
    config.repositories === '*' ||
    config.repositories.has(`${repo.owner}/${repo.name}`.toLowerCase())
  );
}

/** The template set for this repository: v2 only when it is on and the repository is listed (or all are). */
export function templateFor(
  config: AiReviewConfig,
  repo: { readonly owner: string; readonly name: string },
): 'v1' | 'v2' {
  return config.template === 'v2' &&
    ((config.templateRepositories ?? '*') === '*' ||
      (config.templateRepositories as ReadonlySet<string>).has(
        `${repo.owner}/${repo.name}`.toLowerCase(),
      ))
    ? 'v2'
    : 'v1';
}

/** The context blocks for this repository: those set, where the v2 template is on; else none. */
export function contextFor(
  config: AiReviewConfig,
  repo: { readonly owner: string; readonly name: string },
): readonly ContextKind[] {
  return templateFor(config, repo) === 'v2' ? (config.context ?? []) : [];
}

/** The extra pass for this repository: the one set, where the v2 template is on; else off. */
export function passFor(
  config: AiReviewConfig,
  repo: { readonly owner: string; readonly name: string },
): 'off' | PassKind {
  return templateFor(config, repo) === 'v2' ? (config.pass ?? 'off') : 'off';
}

/** Whether the pull request title and body go in the prompt here (FR-AI-17): set, and v2 is on. */
export function intentFor(
  config: AiReviewConfig,
  repo: { readonly owner: string; readonly name: string },
): boolean {
  return templateFor(config, repo) === 'v2' && config.intent === true;
}

/** Whether earlier items of the pull request are told to the review here (FR-AI-18): set, and v2 is on. */
export function memoryFor(
  config: AiReviewConfig,
  repo: { readonly owner: string; readonly name: string },
): boolean {
  return templateFor(config, repo) === 'v2' && config.memory === true;
}

/** The decision mode for this repository: the one set, in the repositories the template list names; else off. */
export function decisionsFor(
  config: AiReviewConfig,
  repo: { readonly owner: string; readonly name: string },
): 'off' | 'shadow' | 'order' {
  const mode = config.decisions?.mode ?? 'off';
  const repos = config.templateRepositories ?? '*';
  return mode !== 'off' && (repos === '*' || repos.has(`${repo.owner}/${repo.name}`.toLowerCase()))
    ? mode
    : 'off';
}
