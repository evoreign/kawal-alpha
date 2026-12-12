import { describe, expect, it } from 'vitest';

import {
  aiEnabledFor,
  contextFor,
  decisionsFor,
  intentFor,
  loadAiConfig,
  memoryFor,
  passFor,
  templateFor,
} from './ai-config.ts';
import { createFetchTransport } from './ai-transport.ts';

const secret = (name: string): string => `${name}-value`;

describe('FR-AI-01: the AI lane is off unless an administrator turns it on for named repositories', () => {
  it('is off by default and when set off', () => {
    expect(loadAiConfig({}, secret)).toBeUndefined();
    expect(loadAiConfig({ KAWAL_AI_REVIEW: 'off' }, secret)).toBeUndefined();
    expect(aiEnabledFor(undefined, { owner: 'a', name: 'b' })).toBe(false);
  });

  it('needs the repositories named when turned on, and refuses a typo in the switch', () => {
    expect(() => loadAiConfig({ KAWAL_AI_REVIEW: 'on' }, secret)).toThrow(/KAWAL_AI_REPOS/u);
    expect(() => loadAiConfig({ KAWAL_AI_REVIEW: 'yes' }, secret)).toThrow(/on or off/u);
    expect(() =>
      loadAiConfig({ KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: 'no-slash' }, secret),
    ).toThrow(/owner\/name/u);
  });

  it('turns the lane on only for the repositories listed, ignoring case', () => {
    const config = loadAiConfig(
      { KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: 'Acme/Shop, acme/api' },
      secret,
    );
    expect(aiEnabledFor(config, { owner: 'acme', name: 'shop' })).toBe(true);
    expect(aiEnabledFor(config, { owner: 'ACME', name: 'API' })).toBe(true);
    expect(aiEnabledFor(config, { owner: 'acme', name: 'other' })).toBe(false);
    expect(
      aiEnabledFor(loadAiConfig({ KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*' }, secret), {
        owner: 'x',
        name: 'y',
      }),
    ).toBe(true);
  });

  it('has the measured defaults: Haiku 5.5, two lanes, fuses of 0.10 and 5 USD', () => {
    const config = loadAiConfig({ KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*' }, secret);
    expect(config).toMatchObject({
      apiKey: 'OPENROUTER_API_KEY-value',
      model: 'anthropic/claude-haiku-5.5',
      lanes: ['security', 'logic'],
      caps: { perPullRequestUsd: 0.1, perMonthUsd: 5 },
      maxReplyTokens: 4000,
    });
  });

  it('refuses a lane it does not know and a number that is not positive', () => {
    const base = { KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*' };
    expect(() => loadAiConfig({ ...base, KAWAL_AI_LANES: 'security,style' }, secret)).toThrow(
      /lanes/u,
    );
    expect(() => loadAiConfig({ ...base, KAWAL_AI_PR_FUSE_USD: '0' }, secret)).toThrow(/positive/u);
    expect(() => loadAiConfig({ ...base, KAWAL_AI_PR_FUSE_USD: 'lots' }, secret)).toThrow(
      /positive/u,
    );
  });
});

describe('SEC-12: the provider key is used only by the transport', () => {
  it('sends the key in the Authorization header to the base URL, and nowhere in the body', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchFn = ((url: string, init: RequestInit) => {
      seen.push({ url, init });
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    }) as unknown as typeof fetch;
    const transport = createFetchTransport(
      { apiKey: 'sk-secret-key', baseUrl: 'https://provider.invalid/api/v1', timeoutMs: 5000 },
      fetchFn,
    );
    const result = await transport({ path: '/chat/completions', body: '{"model":"m"}' });
    expect(result).toEqual({ status: 200, body: '{"ok":true}' });
    expect(seen[0]?.url).toBe('https://provider.invalid/api/v1/chat/completions');
    expect((seen[0]?.init.headers as Record<string, string>).Authorization).toBe(
      'Bearer sk-secret-key',
    );
    expect(seen[0]?.init.body).toBe('{"model":"m"}');
    expect(seen[0]?.init.body as string).not.toContain('sk-secret-key');
    expect(seen[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('FR-AI-05: the template set is chosen by a setting, per repository', () => {
  const on = { KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*' };
  const repo = { owner: 'Acme', name: 'Kawal' };
  it('is v1 unless set, and rejects other values', () => {
    const config = loadAiConfig(on, secret);
    expect(config === undefined ? 'x' : templateFor(config, repo)).toBe('v1');
    expect(() => loadAiConfig({ ...on, KAWAL_AI_TEMPLATE: 'v3' }, secret)).toThrow(/v1 or v2/u);
  });
  it('applies v2 to every repository, or only to the listed ones', () => {
    const all = loadAiConfig({ ...on, KAWAL_AI_TEMPLATE: 'v2' }, secret);
    const some = loadAiConfig(
      { ...on, KAWAL_AI_TEMPLATE: 'v2', KAWAL_AI_TEMPLATE_REPOS: 'acme/kawal' },
      secret,
    );
    expect(all === undefined ? 'x' : templateFor(all, repo)).toBe('v2');
    expect(some === undefined ? 'x' : templateFor(some, repo)).toBe('v2');
    expect(some === undefined ? 'x' : templateFor(some, { owner: 'a', name: 'b' })).toBe('v1');
  });
});

describe('FR-AI-15: the context blocks are chosen by a setting, with the v2 template', () => {
  const on = { KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*', KAWAL_AI_TEMPLATE: 'v2' };
  const repo = { owner: 'acme', name: 'shop' };

  it('has no context by default', () => {
    expect(contextFor(loadAiConfig(on, secret)!, repo)).toEqual([]);
    expect(contextFor(loadAiConfig({ ...on, KAWAL_AI_CONTEXT: 'off' }, secret)!, repo)).toEqual([]);
  });

  it('takes on, or a list of blocks', () => {
    const all = loadAiConfig({ ...on, KAWAL_AI_CONTEXT: 'on' }, secret)!;
    // `on` is the measured blocks; the removed-checks block only when it is named.
    expect(contextFor(all, repo)).toEqual(['callers', 'docs']);
    const everything = loadAiConfig({ ...on, KAWAL_AI_CONTEXT: 'removed,docs,callers' }, secret);
    expect(contextFor(everything!, repo)).toEqual(['callers', 'docs', 'removed']);
    const some = loadAiConfig({ ...on, KAWAL_AI_CONTEXT: 'docs, removed' }, secret);
    expect(contextFor(some!, repo)).toEqual(['docs', 'removed']);
    expect(() => loadAiConfig({ ...on, KAWAL_AI_CONTEXT: 'docs,pizza' }, secret)).toThrow(
      /KAWAL_AI_CONTEXT/u,
    );
  });

  it('needs the v2 template, and follows its repositories', () => {
    expect(() =>
      loadAiConfig({ KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*', KAWAL_AI_CONTEXT: 'on' }, secret),
    ).toThrow(/KAWAL_AI_TEMPLATE=v2/u);
    const limited = loadAiConfig(
      { ...on, KAWAL_AI_CONTEXT: 'on', KAWAL_AI_TEMPLATE_REPOS: 'acme/shop' },
      secret,
    )!;
    expect(contextFor(limited, repo)).toHaveLength(2);
    expect(contextFor(limited, { owner: 'acme', name: 'other' })).toEqual([]);
  });
});

describe('FR-AI-16: the extra pass is chosen by a setting, off by default, with the v2 template', () => {
  const on = { KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*', KAWAL_AI_TEMPLATE: 'v2' };
  const repo = { owner: 'acme', name: 'shop' };

  it('is off by default and takes lens or rescue', () => {
    expect(passFor(loadAiConfig(on, secret)!, repo)).toBe('off');
    expect(passFor(loadAiConfig({ ...on, KAWAL_AI_PASS: 'lens' }, secret)!, repo)).toBe('lens');
    expect(passFor(loadAiConfig({ ...on, KAWAL_AI_PASS: 'rescue' }, secret)!, repo)).toBe('rescue');
    expect(() => loadAiConfig({ ...on, KAWAL_AI_PASS: 'both' }, secret)).toThrow(/KAWAL_AI_PASS/u);
  });

  it('needs the v2 template, and follows its repositories', () => {
    expect(() =>
      loadAiConfig({ KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*', KAWAL_AI_PASS: 'lens' }, secret),
    ).toThrow(/KAWAL_AI_TEMPLATE=v2/u);
    const limited = loadAiConfig(
      { ...on, KAWAL_AI_PASS: 'lens', KAWAL_AI_TEMPLATE_REPOS: 'acme/shop' },
      secret,
    )!;
    expect(passFor(limited, repo)).toBe('lens');
    expect(passFor(limited, { owner: 'acme', name: 'other' })).toBe('off');
  });
});

describe('FR-AI-17 and FR-AI-18: stated intent and review memory are each off unless set, v2 only', () => {
  const on = { KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*', KAWAL_AI_TEMPLATE: 'v2' };
  const repo = { owner: 'acme', name: 'shop' };

  it('is off by default and takes on or off', () => {
    const plain = loadAiConfig(on, secret)!;
    expect(intentFor(plain, repo)).toBe(false);
    expect(memoryFor(plain, repo)).toBe(false);
    const both = loadAiConfig({ ...on, KAWAL_AI_INTENT: 'on', KAWAL_AI_MEMORY: 'on' }, secret)!;
    expect(intentFor(both, repo)).toBe(true);
    expect(memoryFor(both, repo)).toBe(true);
    expect(() => loadAiConfig({ ...on, KAWAL_AI_INTENT: 'yes' }, secret)).toThrow(
      /KAWAL_AI_INTENT/u,
    );
    expect(() => loadAiConfig({ ...on, KAWAL_AI_MEMORY: '1' }, secret)).toThrow(/KAWAL_AI_MEMORY/u);
  });

  it('needs the v2 template, and follows its repositories', () => {
    expect(() =>
      loadAiConfig({ KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*', KAWAL_AI_INTENT: 'on' }, secret),
    ).toThrow(/KAWAL_AI_TEMPLATE=v2/u);
    const limited = loadAiConfig(
      { ...on, KAWAL_AI_INTENT: 'on', KAWAL_AI_MEMORY: 'on', KAWAL_AI_TEMPLATE_REPOS: 'acme/shop' },
      secret,
    )!;
    expect(intentFor(limited, { owner: 'acme', name: 'other' })).toBe(false);
    expect(memoryFor(limited, { owner: 'acme', name: 'other' })).toBe(false);
    expect(intentFor(limited, repo)).toBe(true);
  });
});

describe('FR-DEC-11: decisions run in shadow mode only when set, in the template repositories', () => {
  const on = { KAWAL_AI_REVIEW: 'on', KAWAL_AI_REPOS: '*' };
  const repo = { owner: 'acme', name: 'shop' };

  it('is off by default, takes shadow, and refuses anything else', () => {
    expect(decisionsFor(loadAiConfig(on, secret)!, repo)).toBe('off');
    expect(decisionsFor(loadAiConfig({ ...on, KAWAL_DECISIONS: 'shadow' }, secret)!, repo)).toBe(
      'shadow',
    );
    expect(() =>
      loadAiConfig(
        { ...on, KAWAL_DECISIONS: 'shadow', KAWAL_DECISIONS_BASE_URL: 'http://example.test' },
        secret,
      ),
    ).toThrow(/https/u);
    expect(() => loadAiConfig({ ...on, KAWAL_DECISIONS: 'on' }, secret)).toThrow(
      /KAWAL_DECISIONS/u,
    );
  });

  it('FR-DEC-14: KAWAL_DECISIONS_FACTS is off by default, needs shadow, and takes on or off', () => {
    expect(loadAiConfig({ ...on, KAWAL_DECISIONS: 'shadow' }, secret)!.decisions?.facts).toBe(
      false,
    );
    expect(
      loadAiConfig({ ...on, KAWAL_DECISIONS: 'shadow', KAWAL_DECISIONS_FACTS: 'on' }, secret)!
        .decisions?.facts,
    ).toBe(true);
    expect(() => loadAiConfig({ ...on, KAWAL_DECISIONS_FACTS: 'on' }, secret)).toThrow(/shadow/u);
    expect(() =>
      loadAiConfig({ ...on, KAWAL_DECISIONS: 'shadow', KAWAL_DECISIONS_FACTS: 'yes' }, secret),
    ).toThrow(/on or off/u);
  });

  it('needs the AI lane on, follows KAWAL_AI_TEMPLATE_REPOS, and reaches the alpha endpoint', () => {
    expect(loadAiConfig({ KAWAL_DECISIONS: 'shadow' }, secret)).toBeUndefined();
    const limited = loadAiConfig(
      { ...on, KAWAL_DECISIONS: 'shadow', KAWAL_AI_TEMPLATE_REPOS: 'acme/shop' },
      secret,
    )!;
    expect(decisionsFor(limited, repo)).toBe('shadow');
    expect(decisionsFor(limited, { owner: 'acme', name: 'other' })).toBe('off');
    expect(limited.decisions).toMatchObject({
      baseUrl: 'https://openrouter.ai/api/alpha',
      timeoutMs: 3000,
    });
  });
});
