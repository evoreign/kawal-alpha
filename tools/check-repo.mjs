// Repository consistency checks that ESLint, TypeScript, and dependency-cruiser cannot see:
// AI-instruction files, workspace package shape, documentation links, and ID references.
// Run with `pnpm check:repo` (part of `pnpm check`). Conventions: docs/conventions/documentation.md.
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Code file names: kebab-case, optionally `.test` or `.d`, e.g. `risk-score.test.ts`. */
const KEBAB_CODE_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.(?:test|d))?\.(?:ts|mjs|js|cjs)$/;
/** Folder names on the way to a code file. Vitest writes snapshots to `__snapshots__`. */
const KEBAB_DIRECTORY = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*|__snapshots__)$/;
const NAMED_AREAS = new Set(['packages', 'apps', 'adapters', 'tools']);

/** Directories never scanned. Third-party research scripts are kept as written. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', 'coverage', '.vitest']);
// The alpha overlay's links point at the alpha repo's root, not this one.
const SKIPPED_PATHS = new Set(['tools/research', 'tools/alpha-export/overlay']);
/** Only the top-level files (AGENTS.md, README.md) of these are scanned: their subfolders hold hostile sample code. */
const SHALLOW_DIRECTORIES = new Set(['fixtures']);

export const MAX_INSTRUCTION_LINES = 200;

const WORKSPACE_AREAS = {
  packages: { prefix: '', entry: 'src/index.ts', exportsEntry: true },
  adapters: { prefix: 'adapter-', entry: 'src/index.ts', exportsEntry: true },
  apps: { prefix: 'app-', entry: 'src/main.ts', exportsEntry: false },
};

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

/**
 * Runs every check and returns the problems found, sorted for stable output.
 * @param {string} repoRoot absolute path of the repository root
 * @returns {Promise<string[]>}
 */
export async function checkRepo(repoRoot) {
  const files = await listRepoFiles(repoRoot);
  const problems = [
    ...(await checkInstructionFiles(repoRoot, files)),
    ...(await checkWorkspacePackages(repoRoot)),
    ...checkFileNames(files),
    ...(await checkMarkdownLinks(repoRoot, files)),
    ...(await checkIdReferences(repoRoot, files)),
  ];
  return problems.sort(compareCodeUnits);
}

/**
 * Code files in packages/, apps/, adapters/, and tools/, and every folder on the way to them,
 * are kebab-case (docs/conventions/typescript.md).
 */
export function checkFileNames(files) {
  const problems = [];
  for (const file of files) {
    const segments = file.split('/');
    const name = segments.at(-1);
    if (!NAMED_AREAS.has(segments[0]) || !/\.(?:ts|mjs|js|cjs)$/.test(name)) {
      continue;
    }
    for (const folder of segments.slice(1, -1)) {
      if (!KEBAB_DIRECTORY.test(folder)) {
        problems.push(`${file}: folder "${folder}" must be kebab-case.`);
      }
    }
    if (!KEBAB_CODE_FILE.test(name)) {
      problems.push(`${file}: file name must be kebab-case (e.g. risk-score.ts).`);
    }
  }
  return problems;
}

/**
 * Every AGENTS.md needs a sibling CLAUDE.md whose first line imports it, so Claude Code and
 * other agents read the same rules. Instruction files stay short.
 */
export async function checkInstructionFiles(repoRoot, files) {
  const problems = [];
  for (const file of files) {
    const base = path.posix.basename(file);
    if (base !== 'AGENTS.md' && base !== 'CLAUDE.md') {
      continue;
    }
    const text = await readFile(path.join(repoRoot, file), 'utf8');
    const lineCount = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    if (lineCount > MAX_INSTRUCTION_LINES) {
      problems.push(
        `${file}: ${lineCount} lines; instruction files must stay at or under ${MAX_INSTRUCTION_LINES}. Move detail into docs/ and link to it.`,
      );
    }
    const siblingName = base === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
    const dir = path.posix.dirname(file);
    const sibling = dir === '.' ? siblingName : `${dir}/${siblingName}`;
    if (base === 'AGENTS.md' && !files.includes(sibling)) {
      problems.push(`${file}: missing sibling ${sibling} containing "@AGENTS.md".`);
    }
    if (base === 'CLAUDE.md') {
      const firstLine = text
        .split('\n')
        .find((line) => line.trim().length > 0)
        ?.trim();
      if (firstLine !== '@AGENTS.md') {
        problems.push(
          `${file}: first line must be "@AGENTS.md" so Claude Code loads the shared rules.`,
        );
      }
      if (!files.includes(sibling)) {
        problems.push(`${file}: imports @AGENTS.md but ${sibling} does not exist.`);
      }
    }
  }
  return problems;
}

/** Workspace packages follow one shape: name, privacy, ESM, entry point, README, catalog versions. */
export async function checkWorkspacePackages(repoRoot) {
  const problems = [];
  for (const [area, rule] of Object.entries(WORKSPACE_AREAS)) {
    let entries;
    try {
      entries = await readdir(path.join(repoRoot, area), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries
      .filter((e) => e.isDirectory())
      .sort((a, b) => compareCodeUnits(a.name, b.name))) {
      const dir = `${area}/${entry.name}`;
      const manifestPath = path.join(repoRoot, area, entry.name, 'package.json');
      if (!(await exists(manifestPath))) {
        problems.push(
          `${dir}: directory has no package.json. Create packages with \`pnpm scaffold\`.`,
        );
        continue;
      }
      let manifest;
      try {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      } catch (error) {
        problems.push(`${dir}/package.json: invalid JSON (${error.message}).`);
        continue;
      }
      const expectedName = `@kawal/${rule.prefix}${entry.name}`;
      if (manifest.name !== expectedName) {
        problems.push(
          `${dir}/package.json: name must be "${expectedName}" (found "${manifest.name}").`,
        );
      }
      if (manifest.private !== true) {
        problems.push(`${dir}/package.json: must set "private": true.`);
      }
      if (manifest.type !== 'module') {
        problems.push(`${dir}/package.json: must set "type": "module".`);
      }
      if (rule.exportsEntry) {
        const exportsEntry =
          typeof manifest.exports === 'object' && manifest.exports !== null
            ? manifest.exports['.']
            : undefined;
        if (exportsEntry !== `./${rule.entry}`) {
          problems.push(`${dir}/package.json: "exports" must map "." to "./${rule.entry}".`);
        }
      }
      if (!(await exists(path.join(repoRoot, area, entry.name, rule.entry)))) {
        problems.push(`${dir}: missing entry point ${rule.entry}.`);
      }
      if (!(await exists(path.join(repoRoot, area, entry.name, 'README.md')))) {
        problems.push(`${dir}: missing README.md (purpose, public API, requirement IDs).`);
      }
      for (const field of DEPENDENCY_FIELDS) {
        for (const [dependency, specifier] of Object.entries(manifest[field] ?? {})) {
          if (!/^(?:catalog:[\w-]*|workspace:\*)$/.test(String(specifier))) {
            problems.push(
              `${dir}/package.json: ${field}.${dependency} is "${specifier}"; use "catalog:" (versions live in pnpm-workspace.yaml) or "workspace:*".`,
            );
          }
        }
      }
    }
  }
  return problems;
}

/**
 * Relative links in Markdown must point to files that exist, with exactly matching letter case:
 * Windows and macOS ignore case, but GitHub and Linux CI don't.
 */
export async function checkMarkdownLinks(repoRoot, files) {
  const problems = [];
  const listings = new Map();
  for (const file of files.filter((f) => f.endsWith('.md'))) {
    const text = stripCode(await readFile(path.join(repoRoot, file), 'utf8'));
    for (const target of extractLinkTargets(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) {
        continue; // external URL, mailto:, or in-page anchor
      }
      const withoutAnchor = target.split('#')[0].split('?')[0];
      if (withoutAnchor.length === 0) {
        continue;
      }
      let decoded;
      try {
        decoded = decodeURIComponent(withoutAnchor);
      } catch {
        decoded = withoutAnchor;
      }
      const resolved = decoded.startsWith('/')
        ? path.join(repoRoot, decoded)
        : path.join(repoRoot, path.posix.dirname(file), decoded);
      if (!(await existsWithExactCase(repoRoot, resolved, listings))) {
        problems.push(`${file}: broken link "${target}".`);
      }
    }
  }
  return problems;
}

/** Like `exists`, but every path segment inside the repository must match the disk's letter case. */
async function existsWithExactCase(repoRoot, absolute, listings) {
  const relative = path.relative(repoRoot, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return exists(absolute);
  }
  let current = repoRoot;
  for (const segment of relative.split(path.sep).filter((s) => s.length > 0)) {
    let names = listings.get(current);
    if (names === undefined) {
      try {
        names = new Set(await readdir(current));
      } catch {
        names = new Set();
      }
      listings.set(current, names);
    }
    if (!names.has(segment)) {
      return false;
    }
    current = path.join(current, segment);
  }
  return true;
}

/**
 * Requirement (FR-*, NFR-*), threat (SEC-*), and decision (ADR-*) IDs mentioned anywhere must
 * exist: in docs/PRD.md, docs/SECURITY.md, and docs/adr/README.md respectively.
 */
export async function checkIdReferences(repoRoot, files) {
  const prd = await readOptional(path.join(repoRoot, 'docs', 'PRD.md'));
  const security = await readOptional(path.join(repoRoot, 'docs', 'SECURITY.md'));
  const adrIndex = await readOptional(path.join(repoRoot, 'docs', 'adr', 'README.md'));
  if (prd === undefined || security === undefined || adrIndex === undefined) {
    return [
      'docs/PRD.md, docs/SECURITY.md, and docs/adr/README.md must exist (they define the IDs).',
    ];
  }

  // An ID is defined by the first cell of a table row. Prettier pads cells, so allow any spacing.
  const defined = new Set([
    ...matchAll(prd, /^\|\s*((?:FR-[A-Z]+-\d+)|(?:NFR-\d+))\s*\|/gm),
    ...matchAll(security, /^\|\s*(SEC-\d+)\s*\|/gm),
    ...matchAll(adrIndex, /^\|\s*(ADR-\d{3})\s*\|/gm),
  ]);

  const problems = [];
  const scanned = files.filter(
    (f) => /\.(?:md|ts|mjs|js|cjs|ya?ml|json)$/.test(f) && f !== 'pnpm-lock.yaml',
  );
  for (const file of scanned) {
    const text = await readFile(path.join(repoRoot, file), 'utf8');
    const referenced = new Set();
    for (const match of text.matchAll(/\b(FR-[A-Z]+|NFR|SEC|ADR)-(\d+)(?:\.\.(\d+))?\b/g)) {
      const [, prefix, first, last] = match;
      const width = first.length;
      const from = Number(first);
      const to = last === undefined ? from : Number(last);
      for (let n = from; n <= to; n += 1) {
        referenced.add(`${prefix}-${String(n).padStart(width, '0')}`);
      }
    }
    for (const id of [...referenced].sort(compareCodeUnits)) {
      if (!defined.has(id)) {
        problems.push(`${file}: references ${id}, which is not defined (${definitionHome(id)}).`);
      }
    }
  }
  return problems;
}

/** Lists repository files as POSIX-style relative paths, skipping generated and hostile content. */
export async function listRepoFiles(repoRoot) {
  const result = [];
  async function walk(relativeDir) {
    const entries = await readdir(path.join(repoRoot, relativeDir), { withFileTypes: true });
    for (const entry of entries) {
      const relative = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        const skipped =
          SKIPPED_DIRECTORIES.has(entry.name) ||
          SKIPPED_PATHS.has(relative) ||
          SHALLOW_DIRECTORIES.has(relativeDir);
        if (!skipped) {
          await walk(relative);
        }
      } else if (entry.isFile()) {
        result.push(relative);
      }
    }
  }
  await walk('');
  return result.sort(compareCodeUnits);
}

/**
 * Removes fenced code blocks (including ones indented inside list items) and inline code spans,
 * so example links are ignored.
 */
export function stripCode(markdown) {
  return markdown
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm, '')
    .replace(/`[^`\n]*`/g, '');
}

/** Extracts link and image targets: [text](target "title") and [text](<target>). */
export function extractLinkTargets(markdown) {
  const targets = [];
  for (const match of markdown.matchAll(/!?\[[^\]]*\]\((<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const raw = match[1];
    targets.push(raw.startsWith('<') ? raw.slice(1, -1) : raw);
  }
  return targets;
}

function definitionHome(id) {
  if (id.startsWith('SEC-')) {
    return 'docs/SECURITY.md threat table';
  }
  if (id.startsWith('ADR-')) {
    return 'docs/adr/README.md index';
  }
  return 'docs/PRD.md requirement tables';
}

function matchAll(text, pattern) {
  return [...text.matchAll(pattern)].map((match) => match[1]);
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function readOptional(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const problems = await checkRepo(repoRoot);
  if (problems.length === 0) {
    console.log('check-repo: OK');
    return;
  }
  console.error(`check-repo: ${problems.length} problem(s)`);
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  process.exitCode = 1;
}

if (import.meta.main) {
  await main();
}
