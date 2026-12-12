// Creates a new workspace package from templates/ so every package starts with the same shape.
// Usage: pnpm scaffold <package|adapter|app> <name> --description "<one sentence>"
// Conventions: docs/conventions/project-structure.md
import { cp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Package kinds: where they live, how they are named, which template they use. */
export const KINDS = {
  package: { area: 'packages', prefix: '', template: 'package' },
  adapter: { area: 'adapters', prefix: 'adapter-', template: 'package' },
  app: { area: 'apps', prefix: 'app-', template: 'app' },
};

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 40;

/**
 * Parses CLI arguments.
 * @param {string[]} argv arguments after the script path
 * @returns {{ kind: string, name: string, description: string }}
 */
export function parseArgs(argv) {
  const positional = [];
  let description;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--description') {
      description = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--description=')) {
      description = arg.slice('--description='.length);
    } else {
      positional.push(arg);
    }
  }
  const [kind, name] = positional;
  if (positional.length !== 2 || !kind || !name) {
    throw new UsageError('Expected exactly two arguments: <package|adapter|app> <name>.');
  }
  if (!Object.hasOwn(KINDS, kind)) {
    throw new UsageError(`Unknown kind "${kind}". Use one of: ${Object.keys(KINDS).join(', ')}.`);
  }
  if (!NAME_PATTERN.test(name) || name.length > MAX_NAME_LENGTH) {
    throw new UsageError(
      `Invalid name "${name}". Use lowercase kebab-case (e.g. "supply-chain"), at most ${MAX_NAME_LENGTH} characters.`,
    );
  }
  if (!description || description.trim().length === 0) {
    throw new UsageError('Missing --description "<one sentence describing the package>".');
  }
  return { kind, name, description: description.trim() };
}

/**
 * Copies the template for `kind` into its area and fills in the placeholders.
 * @param {{ repoRoot: string, kind: string, name: string, description: string }} options
 * @returns {Promise<{ directory: string, packageName: string, files: string[] }>}
 */
export async function scaffold({ repoRoot, kind, name, description }) {
  const spec = KINDS[kind];
  const directory = `${spec.area}/${name}`;
  const packageName = `@kawal/${spec.prefix}${name}`;
  const target = path.join(repoRoot, spec.area, name);

  if (await exists(target)) {
    throw new UsageError(`${directory} already exists.`);
  }

  await cp(path.join(repoRoot, 'templates', spec.template), target, { recursive: true });

  const tokens = {
    '{{PACKAGE_NAME}}': packageName,
    '{{DIRECTORY}}': directory,
    '{{KIND}}': kind,
    '{{DESCRIPTION}}': description,
  };
  const prettier = await loadPrettier();
  const files = await listFiles(target);
  for (const file of files) {
    const original = await readFile(file, 'utf8');
    let next = fillTokens(original, tokens, file.endsWith('.json'));
    if (prettier) {
      // Filled-in values change table widths and line lengths, so format before `pnpm check` sees it.
      const options = (await prettier.resolveConfig(file)) ?? {};
      next = await prettier.format(next, { ...options, filepath: file });
    }
    if (next !== original) {
      await writeFile(file, next);
    }
  }

  return {
    directory,
    packageName,
    files: files.map((file) => path.relative(repoRoot, file).split(path.sep).join('/')).sort(),
  };
}

/**
 * Replaces every `{{TOKEN}}` occurrence. In JSON files values are escaped for string literals.
 * @param {string} text
 * @param {Record<string, string>} tokens
 * @param {boolean} json
 */
export function fillTokens(text, tokens, json) {
  let result = text;
  for (const [token, value] of Object.entries(tokens)) {
    const safe = json ? JSON.stringify(value).slice(1, -1) : value;
    result = result.split(token).join(safe);
  }
  return result;
}

export class UsageError extends Error {
  name = 'UsageError';
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/** Prettier is a devDependency; scaffolding still works (unformatted) before `pnpm install`. */
async function loadPrettier() {
  try {
    return await import('prettier');
  } catch {
    return undefined;
  }
}

async function listFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

async function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = await scaffold({ repoRoot, ...options });
    console.log(`Created ${result.packageName} in ${result.directory}/:`);
    for (const file of result.files) {
      console.log(`  ${file}`);
    }
    console.log('\nNext steps:');
    console.log('  1. pnpm install');
    console.log(`  2. Fill in ${result.directory}/README.md (milestone, requirement IDs).`);
    console.log(`  3. Add a row for it to ${result.directory.split('/')[0]}/README.md.`);
    console.log('  4. pnpm check');
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`scaffold: ${error.message}`);
      console.error('Usage: pnpm scaffold <package|adapter|app> <name> --description "<sentence>"');
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

if (import.meta.main) {
  await main();
}
