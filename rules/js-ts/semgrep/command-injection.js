// Tests for command-injection.yaml with CommonJS require (`opengrep scan --test`). Not run.
const { exec } = require('child_process');
const cp = require('node:child_process');

function run(name) {
  // ruleid: js-ts.command-injection.string-built-shell-command
  exec(`ls ${name}`);
  // ruleid: js-ts.command-injection.string-built-shell-command
  cp.exec('cat ' + name);
  // ok: js-ts.command-injection.string-built-shell-command
  cp.execFile('cat', [name]);
}
