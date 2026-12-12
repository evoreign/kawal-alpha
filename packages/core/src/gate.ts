import type { KawalConfig } from './generated/config.ts';
import type { Finding } from './generated/finding.ts';
import { err, ok } from './result.ts';
import type { Result } from './result.ts';

type Value = string | number | boolean | null;

type Expr =
  | { readonly type: 'literal'; readonly value: Value }
  | { readonly type: 'name'; readonly scope: string | undefined; readonly field: string }
  | { readonly type: 'not'; readonly operand: Expr }
  | { readonly type: 'binary'; readonly op: BinaryOp; readonly left: Expr; readonly right: Expr };

type BinaryOp = '&&' | '||' | '==' | '!=' | '<' | '<=' | '>' | '>=';

/** A parsed gate expression. */
export interface GateExpression {
  readonly source: string;
  readonly expr: Expr;
}

/** Fields every finding has. */
const FIELDS: Readonly<Record<string, (f: Finding) => Value>> = {
  risk: (f) => f.scores.risk,
  kind: (f) => f.kind,
  exposure: (f) => f.scores.exposure ?? 'unknown',
  reachability: (f) => f.scores.reachability ?? 'unknown',
  status: (f) => f.status,
  new: (f) => f.status === 'new',
  coverage_tier: (f) => f.coverageTier,
};

/** Fields of one kind of finding, written `<scope>.<field>`; the scope also names the kind. */
const SCOPES: Readonly<
  Record<string, { kind: Finding['kind']; fields: Record<string, (f: Finding) => Value> }>
> = {
  sca: {
    kind: 'dep_cve',
    fields: {
      reachable: (f) => f.scores.reachability === 'reachable',
      kev: (f) => f.scores.kev ?? false,
      epss: (f) => f.scores.epss ?? 0,
    },
  },
  secret: { kind: 'secret', fields: {} },
  taint: {
    kind: 'taint',
    fields: {
      // The triage decision (FR-DEC-01), when one was made.
      verdict: (f) => f.decisions.find((d) => d.question === 'triage')?.answer ?? null,
    },
  },
  iac: { kind: 'iac', fields: {} },
  chain: {
    kind: 'chain',
    fields: {
      starts_unauthenticated: (f) => f.preconditions?.includes('unauthenticated') ?? false,
    },
  },
};

const TIER_ORDER = { info: 0, warn: 1, block: 2 } as const;

/**
 * Parses a gate expression from `.kawal.yml` (FR-PRIO-02) with Kawal's own small parser, never
 * `eval`: names (`risk`, `secret.new`, `sca.epss`, …), numbers, 'strings', true, false, null,
 * `! && || == != < <= > >=`, and parentheses. Unknown names are errors, so a typo can't
 * silently turn a rule off. A kind's field (`sca.kev`, …) is false for a finding of another kind,
 * and `!` of it is false too, so it constrains only its own term: `sca.kev || kind == 'secret'`
 * applies to both kinds.
 */
export function parseGateExpression(source: string): Result<GateExpression, string> {
  try {
    const parser = new Parser(source);
    const expr = parser.parse();
    return ok({ source, expr });
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
}

/** Every gate expression in a config that doesn't parse, with its config path. */
export function gateIssues(config: KawalConfig): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  for (const tier of ['block', 'warn'] as const) {
    (config.gate?.[tier] ?? []).forEach((source, i) => {
      const parsed = parseGateExpression(source);
      if (!parsed.ok) {
        issues.push({ path: `/gate/${tier}/${String(i)}`, message: parsed.error });
      }
    });
  }
  return issues;
}

/**
 * The tier of each finding under the gate policy (ARCHITECTURE §6): its risk-based tier, raised
 * to `block` or `warn` when a matching expression in `gate.block` or `gate.warn` holds. Rules
 * never lower a tier. Throws on an expression that doesn't parse: validate configs first
 * (`gateIssues`).
 */
export function applyGate(findings: readonly Finding[], config: KawalConfig): Finding[] {
  const compile = (sources: readonly string[] | undefined) =>
    (sources ?? []).map((source) => {
      const parsed = parseGateExpression(source);
      if (!parsed.ok) {
        throw new Error(`Invalid gate expression "${source}": ${parsed.error}`);
      }
      return parsed.value;
    });
  const block = compile(config.gate?.block);
  const warn = compile(config.gate?.warn);
  const holds = (expressions: readonly GateExpression[], finding: Finding) =>
    expressions.some((e) => truthy(evaluate(e.expr, finding)));
  return findings.map((finding) => {
    const ruled = holds(block, finding) ? 'block' : holds(warn, finding) ? 'warn' : 'info';
    const tier = TIER_ORDER[ruled] > TIER_ORDER[finding.tier] ? ruled : finding.tier;
    return tier === finding.tier ? finding : { ...finding, tier };
  });
}

/**
 * "Does not apply": the value of a field of another kind (`sca.kev` for a secret). It is neither
 * true nor false and carries through the expression (three-valued logic): `!`, `==`, `!=` and the
 * orderings of it don't apply either; `a || b` holds when either side holds and `a && b` fails when
 * either side fails, whatever the other side is. A rule blocks only when it holds, so a term about
 * another kind never makes a rule hold by itself: `sca.kev || kind == 'secret'` applies to both
 * kinds, while `!sca.kev` and `sca.ecosystem != 'npm'` are no rule for a secret.
 */
const NOT_APPLICABLE: unique symbol = Symbol('not applicable');
type Evaluated = Value | typeof NOT_APPLICABLE;

function evaluate(expr: Expr, finding: Finding): Evaluated {
  switch (expr.type) {
    case 'literal':
      return expr.value;
    case 'name': {
      if (expr.scope === undefined) {
        return FIELDS[expr.field]?.(finding) ?? null;
      }
      const scope = SCOPES[expr.scope];
      if (scope?.kind !== finding.kind) {
        return NOT_APPLICABLE;
      }
      return (scope.fields[expr.field] ?? FIELDS[expr.field])?.(finding) ?? null;
    }
    case 'not': {
      const operand = evaluate(expr.operand, finding);
      return operand === NOT_APPLICABLE ? NOT_APPLICABLE : !truthy(operand);
    }
    case 'binary': {
      if (expr.op === '&&' || expr.op === '||') {
        // The deciding value of the operator: a false side decides `&&`, a true side decides `||`.
        const decides = expr.op === '||';
        const left = evaluate(expr.left, finding);
        if (left !== NOT_APPLICABLE && truthy(left) === decides) {
          return decides;
        }
        const right = evaluate(expr.right, finding);
        if (right !== NOT_APPLICABLE && truthy(right) === decides) {
          return decides;
        }
        return left === NOT_APPLICABLE || right === NOT_APPLICABLE ? NOT_APPLICABLE : !decides;
      }
      const left = evaluate(expr.left, finding);
      const right = evaluate(expr.right, finding);
      if (left === NOT_APPLICABLE || right === NOT_APPLICABLE) {
        return NOT_APPLICABLE;
      }
      if (expr.op === '==') {
        return left === right;
      }
      if (expr.op === '!=') {
        return left !== right;
      }
      // Ordering compares numbers only; anything else is false.
      if (typeof left !== 'number' || typeof right !== 'number') {
        return false;
      }
      return expr.op === '<'
        ? left < right
        : expr.op === '<='
          ? left <= right
          : expr.op === '>'
            ? left > right
            : left >= right;
    }
  }
}

function truthy(value: Evaluated): boolean {
  return (
    value !== NOT_APPLICABLE && value !== null && value !== false && value !== 0 && value !== ''
  );
}

type Token =
  | { type: 'op'; value: string }
  | { type: 'name'; value: string }
  | { type: 'number'; value: number }
  | { type: 'string'; value: string };

const MAX_LENGTH = 500;
const MAX_DEPTH = 32;

/** Recursive descent: or → and → not → comparison → primary. */
class Parser {
  readonly #tokens: Token[];
  #at = 0;
  #depth = 0;

  constructor(source: string) {
    if (source.length > MAX_LENGTH) {
      throw new Error(`longer than ${String(MAX_LENGTH)} characters`);
    }
    this.#tokens = tokenize(source);
  }

  parse(): Expr {
    if (this.#tokens.length === 0) {
      throw new Error('empty expression');
    }
    const expr = this.#or();
    const extra = this.#tokens[this.#at];
    if (extra !== undefined) {
      throw new Error(`unexpected "${String(extra.value)}"`);
    }
    return expr;
  }

  #or(): Expr {
    let left = this.#and();
    while (this.#eat('||')) {
      left = { type: 'binary', op: '||', left, right: this.#and() };
    }
    return left;
  }

  #and(): Expr {
    let left = this.#not();
    while (this.#eat('&&')) {
      left = { type: 'binary', op: '&&', left, right: this.#not() };
    }
    return left;
  }

  #not(): Expr {
    if (this.#eat('!')) {
      return this.#nested(() => ({ type: 'not', operand: this.#not() }));
    }
    return this.#comparison();
  }

  #comparison(): Expr {
    const left = this.#primary();
    for (const op of ['==', '!=', '<=', '>=', '<', '>'] as const) {
      if (this.#eat(op)) {
        return { type: 'binary', op, left, right: this.#primary() };
      }
    }
    return left;
  }

  #primary(): Expr {
    const token = this.#tokens[this.#at];
    if (token === undefined) {
      throw new Error('unexpected end');
    }
    this.#at += 1;
    if (token.type === 'op' && token.value === '(') {
      const inner = this.#nested(() => this.#or());
      if (!this.#eat(')')) {
        throw new Error('missing ")"');
      }
      return inner;
    }
    if (token.type === 'number' || token.type === 'string') {
      return { type: 'literal', value: token.value };
    }
    if (token.type === 'name') {
      if (token.value === 'true' || token.value === 'false') {
        return { type: 'literal', value: token.value === 'true' };
      }
      if (token.value === 'null') {
        return { type: 'literal', value: null };
      }
      return nameOf(token.value);
    }
    throw new Error(`unexpected "${token.value}"`);
  }

  #nested(parse: () => Expr): Expr {
    this.#depth += 1;
    if (this.#depth > MAX_DEPTH) {
      throw new Error('nested too deeply');
    }
    const expr = parse();
    this.#depth -= 1;
    return expr;
  }

  #eat(op: string): boolean {
    const token = this.#tokens[this.#at];
    if (token?.type === 'op' && token.value === op) {
      this.#at += 1;
      return true;
    }
    return false;
  }
}

function nameOf(text: string): Expr {
  const parts = text.split('.');
  if (parts.length === 1) {
    if (FIELDS[text] === undefined) {
      throw new Error(`unknown name "${text}" (known: ${Object.keys(FIELDS).join(', ')})`);
    }
    return { type: 'name', scope: undefined, field: text };
  }
  const [scope = '', field = ''] = parts;
  const known = SCOPES[scope];
  if (parts.length !== 2 || known === undefined) {
    throw new Error(`unknown name "${text}" (kinds: ${Object.keys(SCOPES).join(', ')})`);
  }
  if (known.fields[field] === undefined && FIELDS[field] === undefined) {
    const fields = [...Object.keys(known.fields), ...Object.keys(FIELDS)];
    throw new Error(`unknown name "${text}" (${scope} has: ${fields.join(', ')})`);
  }
  return { type: 'name', scope, field };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    const space = /^\s+/.exec(rest);
    if (space !== null) {
      i += space[0].length;
      continue;
    }
    const op = /^(?:&&|\|\||==|!=|<=|>=|[!<>()])/.exec(rest);
    if (op !== null) {
      tokens.push({ type: 'op', value: op[0] });
      i += op[0].length;
      continue;
    }
    const number = /^\d+(?:\.\d+)?/.exec(rest);
    if (number !== null) {
      tokens.push({ type: 'number', value: Number(number[0]) });
      i += number[0].length;
      continue;
    }
    const name = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*/.exec(rest);
    if (name !== null) {
      tokens.push({ type: 'name', value: name[0] });
      i += name[0].length;
      continue;
    }
    const string = /^'([^'\\]*)'|^"([^"\\]*)"/.exec(rest);
    if (string !== null) {
      tokens.push({ type: 'string', value: string[1] ?? string[2] ?? '' });
      i += string[0].length;
      continue;
    }
    throw new Error(`unexpected character "${rest.charAt(0)}" at ${String(i + 1)}`);
  }
  return tokens;
}

/**
 * Whether a finding blocks the pull request (D3): in a change scan only what the change
 * introduces (status `new`) can block; an existing finding is listed but never blocks. A full
 * scan has no base to compare with, so any `block` finding fails it.
 */
export function blocksScan(
  finding: Pick<Finding, 'tier' | 'status'>,
  changeScan: boolean,
): boolean {
  return finding.tier === 'block' && (!changeScan || finding.status === 'new');
}
