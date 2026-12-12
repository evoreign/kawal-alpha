import { describe, expect, it } from 'vitest';

import { parseCommand } from './commands.ts';

describe('FR-PR-09: reading /kawal commands', () => {
  it.each([
    ['/kawal scan', { name: 'scan' }],
    ['  /kawal rescan  \nthanks!', { name: 'rescan' }],
    ['/kawal review', { name: 'review' }],
    [
      '/kawal ignore dep-3f9a0c1d2e4b5a6f only used in tests',
      { name: 'ignore', id: 'dep-3f9a0c1d2e4b5a6f', reason: 'only used in tests' },
    ],
    [
      '/kawal unignore secret-0123456789abcdef',
      { name: 'unignore', id: 'secret-0123456789abcdef' },
    ],
  ])('reads %j', (body, command) => {
    expect(parseCommand(body)).toEqual(command);
  });

  it.each([
    ['plain discussion'],
    ['Please run\n/kawal rescan'],
    ['/kawalscan'],
    ['> /kawal ignore dep-3f9a0c1d2e4b5a6f quoted'],
  ])('finds no command in %j', (body) => {
    expect(parseCommand(body)).toBeUndefined();
  });

  it.each([
    ['/kawal ignore dep-3f9a0c1d2e4b5a6f', 'needs a reason'],
    ['/kawal ignore dep-3f9a0c1d2e4b5a6f ok', 'needs a reason'],
    ['/kawal ignore DEP-3F9A ok then', 'is not a finding ID'],
    ['/kawal ignore [x](https://evil.example) because', 'is not a finding ID'],
    ['/kawal', 'Unknown command'],
    ['/kawal delete-everything', 'Unknown command'],
  ])('explains what is wrong with %j', (body, problem) => {
    const command = parseCommand(body);
    expect(command?.name).toBe('invalid');
    expect(command?.name === 'invalid' ? command.problem : '').toContain(problem);
  });

  it('escapes what it quotes back, and caps the reason', () => {
    const bad = parseCommand('/kawal ignore ![x](https://t.example/p.png) because');
    expect(bad?.name === 'invalid' ? bad.problem : '').not.toMatch(/(?<!\\)!\[/);
    const long = parseCommand(`/kawal ignore dep-3f9a0c1d2e4b5a6f ${'x'.repeat(900)}`);
    expect(long?.name === 'ignore' ? long.reason.length : 0).toBe(500);
  });
});
