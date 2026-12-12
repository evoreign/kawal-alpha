// Kawal's rules (rules/<language>/semgrep/) meet what this package and rules/AGENTS.md rely on.
// Whether each rule matches its examples is checked by Opengrep itself, in the analyze image
// (apps/cli/test/rules.test.ts).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const RULES = path.resolve(import.meta.dirname, '../../../rules');

interface Rule {
  id?: unknown;
  languages?: unknown;
  message?: unknown;
  metadata?: { title?: unknown; cwe?: unknown };
}

/** Every rule file, by language. */
const RULE_FILES = readdirSync(RULES)
  .filter((language) => statSync(path.join(RULES, language)).isDirectory())
  .flatMap((language) => {
    const dir = path.join(RULES, language, 'semgrep');
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      return [];
    }
    return readdirSync(dir)
      .filter((name) => name.endsWith('.yaml'))
      .map((name) => ({ language, dir, name }))
      .toSorted((a, b) => (a.name < b.name ? -1 : 1));
  });

describe('FR-TAINT-01: Kawal rules are well-formed', () => {
  it('has rules', () => {
    expect(RULE_FILES.length).toBeGreaterThan(0);
  });

  it('gives every rule a unique id that starts with its language folder', () => {
    const ids = RULE_FILES.flatMap(({ language, dir, name }) => {
      const rules = (parse(readFileSync(path.join(dir, name), 'utf8')) as { rules: Rule[] }).rules;
      return rules.map((rule) => {
        expect(rule.id, name).toMatch(new RegExp(`^${language}\\.[a-z0-9-]+(\\.[a-z0-9-]+)+$`));
        return String(rule.id);
      });
    });
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(RULE_FILES)(
    '$language/semgrep/$name: metadata, message, and examples',
    ({ dir, name }) => {
      const rules = (parse(readFileSync(path.join(dir, name), 'utf8')) as { rules: Rule[] }).rules;
      const base = name.replace(/\.yaml$/, '');
      const examples = readdirSync(dir)
        .filter((file) => file.startsWith(`${base}.`) && !file.endsWith('.yaml'))
        .map((file) => readFileSync(path.join(dir, file), 'utf8'))
        .join('\n');
      for (const rule of rules) {
        const id = String(rule.id);
        expect(rule.languages, id).toEqual(expect.arrayContaining([expect.any(String)]));
        // Findings take their title and CWE from here (schemas/opengrep-report.schema.json).
        expect(rule.metadata?.title, id).toMatch(/^.{1,200}$/);
        expect(rule.metadata?.cwe, id).toEqual(
          expect.arrayContaining([expect.stringMatching(/^CWE-[1-9][0-9]{0,4}$/)]),
        );
        // Opengrep fills $NAME in a message with the matched code, which must never reach output.
        expect(rule.message, id).toEqual(expect.stringMatching(/^[^$]+$/));
        // At least one example the rule must report and one it must not (rules/AGENTS.md).
        expect(examples, `${id} needs a "ruleid:" example`).toContain(`ruleid: ${id}`);
        expect(examples, `${id} needs an "ok:" example`).toContain(`ok: ${id}`);
      }
    },
  );
});
