import { sha256Hex } from '@kawal/core';

import type { ModelFailure } from './provider.ts';

/**
 * The decision layer (ARCHITECTURE §11, FR-DEC-07): small, typed questions answered with
 * probabilities. Two providers answer them: Jev through OpenRouter's decisions endpoint (`jev.ts`)
 * and a deterministic rule table (`createRuleProvider`). A decision may order items, or add spend
 * (an extra pass); nothing here can remove a finding, change a tier, a status or the gate. The
 * combinators `orderBy` and `gateOr` are the only ways a caller turns an answer into an effect, and
 * by their shape they can do neither.
 */

/** One question. `box` is left out on purpose: it needs an image and invents one without (docs/notes). */
export type DecisionAsk =
  | {
      readonly kind: 'noul';
      readonly id: string;
      readonly instructions: string;
      /** What counts as true and as false; sent as Jev's `criteria{true,false}` (docs, 2026-12-10). */
      readonly criteria?: { readonly true: string; readonly false: string };
    }
  | {
      readonly kind: 'choice';
      readonly id: string;
      readonly instructions: string;
      /** Label to guidance, e.g. `{ light: 'a typo', deep: 'money moves' }`. */
      readonly options: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'score';
      readonly id: string;
      readonly instructions: string;
      /** Ordered from lowest to highest. */
      readonly scale: readonly string[];
    };

export type DecisionAnswer =
  | { readonly kind: 'noul'; readonly p: number }
  | {
      readonly kind: 'choice';
      readonly choice: string;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly confidence?: number;
    }
  | {
      readonly kind: 'score';
      readonly score: number;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly confidence?: number;
    }
  | { readonly kind: 'refused' };

export type DecisionPurpose =
  | 'depth'
  | 'description_rule'
  | 'item_order'
  | 'chunk_order'
  | 'route'
  | 'injection_label'
  | 'context';

/** Questions asked together share one bill for the state; keep batches small and dissimilar. */
export const MAX_ASKS = 8;

export interface DecisionRequest {
  readonly purpose: DecisionPurpose;
  /** Redacted text built by code, capped at `MAX_STATE_CHARS`. Text from the pull request is fenced. */
  readonly state: string;
  readonly asks: readonly DecisionAsk[];
}

export const MAX_STATE_CHARS = 16_000;

/** Why Jev did not answer and the rule did. */
export type DecisionFallback =
  ModelFailure | 'model_mismatch' | 'malformed' | 'over_budget' | 'invalid_request';

export interface DecisionResult {
  readonly provider: 'jev' | 'rule';
  /** `typesafe/jev-1.14-20261014`, or `rule@<version>`. */
  readonly modelVersion: string;
  /** One answer per ask id, always all of them. */
  readonly answers: Readonly<Record<string, DecisionAnswer>>;
  readonly costUsd: number;
  readonly latencyMs: number;
  /** Set when Jev failed and the rule answered instead. */
  readonly fellBack?: DecisionFallback;
}

export interface DecisionProvider {
  readonly name: 'jev' | 'rule';
  /** Never throws and never rejects: a failure is a rule answer with `fellBack` set. */
  decide(request: DecisionRequest): Promise<DecisionResult>;
}

/** Whether a request may be sent at all: 1 to `MAX_ASKS` asks with distinct ids, a bounded state. */
export function validRequest(request: DecisionRequest): boolean {
  const ids = new Set(request.asks.map((a) => a.id));
  return (
    request.asks.length > 0 &&
    request.asks.length <= MAX_ASKS &&
    ids.size === request.asks.length &&
    request.state.length <= MAX_STATE_CHARS &&
    request.asks.every(
      (a) =>
        /^[a-z][\w-]{0,39}$/u.test(a.id) &&
        (a.kind !== 'choice' || Object.keys(a.options).length >= 2) &&
        (a.kind !== 'score' || a.scale.length >= 2),
    )
  );
}

/** The rule's answer to one ask, or undefined for the neutral default of its kind. */
export type Rule = (ask: DecisionAsk, request: DecisionRequest) => DecisionAnswer | undefined;

/** Rules by purpose. A purpose without a rule gets the neutral default for every ask. */
export type RuleTable = Partial<Readonly<Record<DecisionPurpose, Rule>>>;

/** Bumped when a rule's meaning changes, so cached rule answers and logs tell versions apart. */
export const RULE_VERSION = 'rule@1';

/** The neutral answer: no, the first option, the lowest score. It orders nothing and adds nothing. */
export function neutralAnswer(ask: DecisionAsk): DecisionAnswer {
  switch (ask.kind) {
    case 'noul':
      return { kind: 'noul', p: 0 };
    case 'choice': {
      const first = Object.keys(ask.options)[0] ?? '';
      return { kind: 'choice', choice: first, probabilities: { [first]: 1 } };
    }
    case 'score':
      return { kind: 'score', score: 0, probabilities: { [ask.scale[0] ?? '']: 1 } };
  }
}

/** The answers the rule table gives, always one per ask. Pure. */
export function ruleAnswers(
  rules: RuleTable,
  request: DecisionRequest,
): Record<string, DecisionAnswer> {
  const rule = rules[request.purpose];
  return Object.fromEntries(
    request.asks.map((ask) => [ask.id, rule?.(ask, request) ?? neutralAnswer(ask)]),
  );
}

/** The deterministic provider (FR-DEC-07): the default everywhere, and every Jev call's fallback. */
export function createRuleProvider(rules: RuleTable): DecisionProvider {
  return {
    name: 'rule',
    decide(request) {
      return Promise.resolve({
        provider: 'rule',
        modelVersion: RULE_VERSION,
        answers: ruleAnswers(rules, request),
        costUsd: 0,
        latencyMs: 0,
      });
    },
  };
}

/** FR-DEC-08: decisions are cached by purpose, questions, state and model version. */
export function decisionCacheKey(request: DecisionRequest, modelVersion: string): string {
  return sha256Hex(JSON.stringify([modelVersion, request.purpose, request.asks, request.state]));
}

/**
 * The items in a new order, highest score first; equal scores keep their order. Always a
 * permutation of every item: an answer can change what is read first, never what is shown. A
 * missing or non-finite score counts as 0.
 */
export function orderBy<T>(items: readonly T[], scores: readonly number[]): T[] {
  const score = (i: number): number => {
    const s = scores[i];
    return s !== undefined && Number.isFinite(s) ? s : 0;
  };
  return items
    .map((item, i) => ({ item, i }))
    .toSorted((a, b) => score(b.i) - score(a.i) || a.i - b.i)
    .map((e) => e.item);
}

/** Whether extra spend runs: the rule's yes always stands; Jev can only add a yes, never take one away. */
export function gateOr(rule: boolean, jev: boolean | undefined): boolean {
  return rule || jev === true;
}
