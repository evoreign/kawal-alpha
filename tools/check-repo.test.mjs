import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkFileNames,
  checkIdReferences,
  checkInstructionFiles,
  checkMarkdownLinks,
  checkRepo,
  checkWorkspacePackages,
  extractLinkTargets,
  listRepoFiles,
  MAX_INSTRUCTION_LINES,
  stripCode,
} from './check-repo.mjs';

// IDs are assembled at runtime so this file does not itself reference undefined IDs
// when the real repository is checked.
const id = (...parts) => parts.join('-');
const DEFINED_FR = id('FR', 'DEMO', '01');
const DEFINED_FR_2 = id('FR', 'DEMO', '02');
const UNDEFINED_FR = id('FR', 'DEMO', '09');
const DEFINED_SEC = id('SEC', '90');
const DEFINED_ADR = id('ADR', '901');

let repoRoot;

async function put(relative, content) {
  const file = path.join(repoRoot, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function writeIdDefinitions() {
  await put(
    'docs/PRD.md',
    `| ID | P |\n|---|---|\n| ${DEFINED_FR} | P0 |\n| ${DEFINED_FR_2} | P1 |\n`,
  );
  await put('docs/SECURITY.md', `| ID | Threat |\n|---|---|\n| ${DEFINED_SEC} | x |\n`);
  await put('docs/adr/README.md', `| ADR | Title |\n|---|---|\n| ${DEFINED_ADR} | x |\n`);
}

beforeEach(async () => {
  repoRoot = await mkdtemp(path.join(tmpdir(), 'kawal-check-repo-'));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

describe('check-repo: instruction files', () => {
  it('accepts AGENTS.md with a CLAUDE.md that imports it', async () => {
    await put('AGENTS.md', '# Rules\n');
    await put('CLAUDE.md', '@AGENTS.md\n\n## Claude Code\n');
    await put('packages/AGENTS.md', '# Package rules\n');
    await put('packages/CLAUDE.md', '@AGENTS.md\n');
    const files = await listRepoFiles(repoRoot);
    expect(await checkInstructionFiles(repoRoot, files)).toEqual([]);
  });

  it('reports a missing or wrong CLAUDE.md and overly long files', async () => {
    await put('AGENTS.md', '# Rules\n');
    await put('docs/AGENTS.md', `${'line\n'.repeat(MAX_INSTRUCTION_LINES + 1)}`);
    await put('docs/CLAUDE.md', 'Read AGENTS.md please\n');
    const problems = await checkInstructionFiles(repoRoot, await listRepoFiles(repoRoot));
    expect(problems).toContainEqual(
      expect.stringMatching(/^AGENTS\.md: missing sibling CLAUDE\.md/),
    );
    expect(problems).toContainEqual(expect.stringMatching(/^docs\/AGENTS\.md: 201 lines/));
    expect(problems).toContainEqual(expect.stringMatching(/^docs\/CLAUDE\.md: first line must be/));
  });
});

describe('check-repo: workspace packages', () => {
  async function writePackage(area, name, manifest, files = {}) {
    await put(`${area}/${name}/package.json`, JSON.stringify(manifest));
    for (const [file, content] of Object.entries(files)) {
      await put(`${area}/${name}/${file}`, content);
    }
  }

  it('accepts packages that follow the conventions', async () => {
    await writePackage(
      'packages',
      'graph',
      {
        name: '@kawal/graph',
        private: true,
        type: 'module',
        exports: { '.': './src/index.ts' },
        dependencies: { '@kawal/core': 'workspace:*', ajv: 'catalog:' },
      },
      { 'README.md': '# graph\n', 'src/index.ts': 'export {};\n' },
    );
    await writePackage(
      'apps',
      'gateway',
      { name: '@kawal/app-gateway', private: true, type: 'module' },
      { 'README.md': '# gateway\n', 'src/main.ts': 'export {};\n' },
    );
    expect(await checkWorkspacePackages(repoRoot)).toEqual([]);
  });

  it('reports naming, entry point, README, and version problems', async () => {
    await writePackage('adapters', 'js-ts', {
      name: '@kawal/js-ts',
      type: 'commonjs',
      exports: './index.js',
      dependencies: { lodash: '^4.17.21' },
    });
    await mkdir(path.join(repoRoot, 'packages', 'stray'), { recursive: true });
    const problems = await checkWorkspacePackages(repoRoot);
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /adapters\/js-ts\/package\.json: name must be "@kawal\/adapter-js-ts"/,
        ),
        expect.stringMatching(/adapters\/js-ts\/package\.json: must set "private": true/),
        expect.stringMatching(/adapters\/js-ts\/package\.json: must set "type": "module"/),
        expect.stringMatching(/adapters\/js-ts\/package\.json: "exports" must map/),
        expect.stringMatching(/adapters\/js-ts: missing entry point src\/index\.ts/),
        expect.stringMatching(/adapters\/js-ts: missing README\.md/),
        expect.stringMatching(/dependencies\.lodash is "\^4\.17\.21"; use "catalog:"/),
        expect.stringMatching(/packages\/stray: directory has no package\.json/),
      ]),
    );
  });
});

describe('check-repo: markdown links', () => {
  it('ignores external links, anchors, and code; reports missing files', async () => {
    await put('docs/PRD.md', '# PRD\n');
    await put(
      'README.md',
      [
        '[ok](docs/PRD.md#goals) [dir](docs/) [web](https://example.com) [anchor](#top)',
        '[broken](docs/MISSING.md)',
        '`[in code](nowhere.md)`',
        '```md',
        '[in fence](nowhere-either.md)',
        '```',
      ].join('\n'),
    );
    const problems = await checkMarkdownLinks(repoRoot, await listRepoFiles(repoRoot));
    expect(problems).toEqual(['README.md: broken link "docs/MISSING.md".']);
  });

  it('extracts plain, titled, angle-bracket, and image targets', () => {
    expect(extractLinkTargets('[a](x.md) [b](y.md "T") [c](<z z.md>) ![i](img.png)')).toEqual([
      'x.md',
      'y.md',
      'z z.md',
      'img.png',
    ]);
    expect(stripCode('keep `drop` keep')).toBe('keep  keep');
  });

  it('ignores links inside code blocks indented in a list item', () => {
    const markdown = ['- item', '', '  ```md', '  [x](nowhere.md)', '  ```', '[y](kept.md)'].join(
      '\n',
    );
    expect(extractLinkTargets(stripCode(markdown))).toEqual(['kept.md']);
  });

  it('requires the exact letter case, as GitHub and Linux do', async () => {
    await put('docs/Real.md', '# Real\n');
    await put('README.md', '[good](docs/Real.md) [wrong case](docs/real.md) [dir](Docs/)\n');
    const problems = await checkMarkdownLinks(repoRoot, await listRepoFiles(repoRoot));
    expect(problems).toEqual([
      'README.md: broken link "docs/real.md".',
      'README.md: broken link "Docs/".',
    ]);
  });
});

describe('check-repo: file names', () => {
  it('accepts kebab-case code files and snapshot folders', () => {
    expect(
      checkFileNames([
        'packages/supply-chain/src/risk-score.ts',
        'packages/supply-chain/src/risk-score.test.ts',
        'packages/supply-chain/src/types.d.ts',
        'packages/supply-chain/src/__snapshots__/report.test.ts',
        'tools/agent-hooks/format-edited-file.mjs',
        'apps/cli/src/main.ts',
      ]),
    ).toEqual([]);
  });

  it('ignores non-code files and files outside the code areas', () => {
    expect(
      checkFileNames([
        'packages/core/README.md',
        'packages/core/test/data/Main.java',
        'docs/ADR-Thing.md',
        'vitest.config.ts',
      ]),
    ).toEqual([]);
  });

  it('reports non-kebab-case files and folders', () => {
    expect(
      checkFileNames([
        'packages/core/src/RiskScore.ts',
        'packages/core/src/My_Dir/helper.ts',
        'tools/checkRepo.mjs',
      ]),
    ).toEqual([
      'packages/core/src/RiskScore.ts: file name must be kebab-case (e.g. risk-score.ts).',
      'packages/core/src/My_Dir/helper.ts: folder "My_Dir" must be kebab-case.',
      'tools/checkRepo.mjs: file name must be kebab-case (e.g. risk-score.ts).',
    ]);
  });
});

describe('check-repo: ID references', () => {
  it('accepts defined IDs and expands ranges', async () => {
    await writeIdDefinitions();
    await put(
      'docs/ROADMAP.md',
      `Build ${DEFINED_FR}..02, see ${DEFINED_SEC} and ${DEFINED_ADR}.\n`,
    );
    expect(await checkIdReferences(repoRoot, await listRepoFiles(repoRoot))).toEqual([]);
  });

  it('reports IDs that are not defined, including inside ranges', async () => {
    await writeIdDefinitions();
    await put(
      'packages/x/src/thing.test.ts',
      `describe('${UNDEFINED_FR}: does a thing', () => {});\n`,
    );
    await put('docs/ROADMAP.md', `Build ${DEFINED_FR}..03.\n`);
    const problems = await checkIdReferences(repoRoot, await listRepoFiles(repoRoot));
    expect(problems).toEqual(
      [
        `packages/x/src/thing.test.ts: references ${UNDEFINED_FR}, which is not defined (docs/PRD.md requirement tables).`,
        `docs/ROADMAP.md: references ${id('FR', 'DEMO', '03')}, which is not defined (docs/PRD.md requirement tables).`,
      ].sort(),
    );
  });

  it('reads IDs from Prettier-aligned tables, where short IDs are padded', async () => {
    const short = id('FR', 'CI', '01');
    const long = id('FR', 'SEC', '01');
    await put(
      'docs/PRD.md',
      [
        '| ID         | P   |',
        '| ---------- | --- |',
        `| ${long}  | P0  |`,
        `| ${short}   | P1  |`,
        '',
      ].join('\n'),
    );
    await put('docs/SECURITY.md', `|   ${DEFINED_SEC}   | x |\n`);
    await put('docs/adr/README.md', `| ${DEFINED_ADR}    | x |\n`);
    await put('docs/ROADMAP.md', `Build ${short}, ${long}; see ${DEFINED_SEC}, ${DEFINED_ADR}.\n`);
    expect(await checkIdReferences(repoRoot, await listRepoFiles(repoRoot))).toEqual([]);
  });

  it('does not scan the lockfile', async () => {
    await writeIdDefinitions();
    await put('pnpm-lock.yaml', `# ${UNDEFINED_FR}\n`);
    expect(await checkIdReferences(repoRoot, await listRepoFiles(repoRoot))).toEqual([]);
  });

  it('requires the defining documents', async () => {
    expect(await checkIdReferences(repoRoot, [])).toEqual([
      'docs/PRD.md, docs/SECURITY.md, and docs/adr/README.md must exist (they define the IDs).',
    ]);
  });
});

describe('check-repo: whole repository', () => {
  it('skips fixture code and node_modules and returns sorted problems', async () => {
    await writeIdDefinitions();
    await put('fixtures/app/README.md', '[hostile](does-not-exist.md)\n');
    await put('node_modules/x/README.md', '[vendored](missing.md)\n');
    await put('b.md', '[x](missing-b.md)\n');
    await put('a.md', '[x](missing-a.md)\n');
    expect(await checkRepo(repoRoot)).toEqual([
      'a.md: broken link "missing-a.md".',
      'b.md: broken link "missing-b.md".',
    ]);
  });

  it('still checks the top-level files of fixtures/', async () => {
    await writeIdDefinitions();
    await put('fixtures/AGENTS.md', '# Fixture rules\n');
    const problems = await checkRepo(repoRoot);
    expect(problems).toEqual([
      'fixtures/AGENTS.md: missing sibling fixtures/CLAUDE.md containing "@AGENTS.md".',
    ]);
  });
});
