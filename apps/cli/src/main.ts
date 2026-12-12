// Entry point of @kawal/app-cli (composition root): read configuration, build dependencies, start.
// Logic belongs in packages; this file only wires them together.
import { runCli } from './cli.ts';

process.exitCode = await runCli(process.argv.slice(2), {
  stdout: process.stdout,
  stderr: process.stderr,
  cwd: process.cwd(),
});
