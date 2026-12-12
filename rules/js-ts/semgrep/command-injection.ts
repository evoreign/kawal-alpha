// Tests for command-injection.yaml (`opengrep scan --test`). Not compiled or run.
import { exec, execFile, execSync } from 'node:child_process';
import { exec as run, execFile as runFile } from 'node:child_process';
import cp from 'child_process';
import * as childProcess from 'node:child_process';

const GIT = '/usr/bin/git';

function aliased(name: string) {
  // ruleid: js-ts.command-injection.string-built-shell-command
  run(`du -sh ${name}`);
  // ok: js-ts.command-injection.string-built-shell-command
  runFile(`du -sh ${name}`);
}

function constant() {
  // A constant pasted in can't carry input.
  // ok: js-ts.command-injection.string-built-shell-command
  exec(`${GIT} rev-parse HEAD`);
}

function ping(host: string) {
  // ruleid: js-ts.command-injection.string-built-shell-command
  exec(`ping -c 1 ${host}`, () => {});
}

function render(file: string) {
  // ruleid: js-ts.command-injection.string-built-shell-command
  execSync('wkhtmltopdf /reports/' + file + ' /tmp/out.pdf');
}

function namespaced(name: string) {
  // ruleid: js-ts.command-injection.string-built-shell-command
  cp.exec(`export-orders --out /exports/${name}.csv`);
  // ruleid: js-ts.command-injection.string-built-shell-command
  childProcess.execSync(`tar -czf ${name}.tgz .`);
}

function builtFirst(name: string) {
  const command = `convert ${name} out.png`;
  // ruleid: js-ts.command-injection.string-built-shell-command
  exec(command);
}

function safe(host: string, pattern: RegExp, text: string) {
  // No shell: arguments are passed as an array.
  // ok: js-ts.command-injection.string-built-shell-command
  execFile('ping', ['-c', '1', host], () => {});
  // A constant command.
  // ok: js-ts.command-injection.string-built-shell-command
  exec('git rev-parse HEAD');
  // RegExp.prototype.exec is not a shell.
  // ok: js-ts.command-injection.string-built-shell-command
  pattern.exec(`${text}!`);
  // ok: js-ts.command-injection.string-built-shell-command
  /a(b)/.exec(`x${text}`);
}
