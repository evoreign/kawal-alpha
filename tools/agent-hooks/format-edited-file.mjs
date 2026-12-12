// Claude Code PostToolUse hook (.claude/settings.json): formats the file Claude just wrote or
// edited with the repository's Prettier config, so AI output is formatted the same way as human
// output. Reads the hook payload from stdin; `tool_input.file_path` is absolute.
// Exit codes: 0 = done or nothing to do; 2 = Prettier could not parse the file (Claude sees why).
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Formats `filePath` in place when it is inside `repoRoot` and Prettier handles its type.
 * @param {{ repoRoot: string, filePath: string, prettier: typeof import('prettier') }} options
 * @returns {Promise<{ status: 'formatted' | 'unchanged' | 'skipped' } | { status: 'error', message: string }>}
 */
export async function formatEditedFile({ repoRoot, filePath, prettier }) {
  const relative = path.relative(repoRoot, filePath);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return { status: 'skipped' };
  }

  const info = await prettier.getFileInfo(filePath, {
    ignorePath: [path.join(repoRoot, '.gitignore'), path.join(repoRoot, '.prettierignore')],
  });
  if (info.ignored || info.inferredParser === null) {
    return { status: 'skipped' };
  }

  let source;
  try {
    source = await readFile(filePath, 'utf8');
  } catch {
    return { status: 'skipped' }; // deleted or unreadable: nothing to format
  }

  const options = (await prettier.resolveConfig(filePath)) ?? {};
  try {
    const formatted = await prettier.format(source, { ...options, filepath: filePath });
    if (formatted === source) {
      return { status: 'unchanged' };
    }
    await writeFile(filePath, formatted);
    return { status: 'formatted' };
  } catch (error) {
    const firstLine = String(error instanceof Error ? error.message : error).split('\n')[0];
    return { status: 'error', message: `Prettier could not parse ${relative}: ${firstLine}` };
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  let filePath;
  try {
    filePath = JSON.parse(await readStdin())?.tool_input?.file_path;
  } catch {
    return; // not a hook payload: nothing to do
  }
  if (typeof filePath !== 'string') {
    return;
  }

  let prettier;
  try {
    prettier = await import('prettier');
  } catch {
    return; // dependencies not installed yet
  }

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const result = await formatEditedFile({ repoRoot, filePath, prettier });
  if (result.status === 'error') {
    process.stderr.write(`${result.message}\n`);
    process.exitCode = 2;
  }
}

if (import.meta.main) {
  await main();
}
