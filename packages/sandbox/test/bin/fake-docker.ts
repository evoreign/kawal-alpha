// A fake Docker CLI for testing the runtime's timeout escalation and cleanup without Docker.
// Usage: node fake-docker.ts <log-file> <kill-behavior> <rm-behavior> <docker args...>
//   run: never exits and ignores SIGTERM.
//   kill: "fail" exits 1; "hang" never exits.
//   rm / ps: "ok" removes (rm exits 0); "gone" rm fails but ps lists nothing; "stuck" rm fails
//   and ps still lists the container; "hang" rm and ps never exit.
// Every call is appended to <log-file> as "<command> <last argument>".
import { appendFileSync } from 'node:fs';

const [logFile = '', kill = 'fail', rm = 'ok', command = '', ...rest] = process.argv.slice(2);
appendFileSync(logFile, `${[command, ...rest.slice(-1)].join(' ')}\n`);

const hang = (): void => {
  process.on('SIGTERM', () => undefined);
  setInterval(() => undefined, 1000);
};

if (command === 'run') {
  hang();
} else if (command === 'kill') {
  if (kill === 'hang') {
    hang();
  } else {
    process.exit(1);
  }
} else if (command === 'rm' || command === 'ps') {
  if (rm === 'hang') {
    hang();
  } else if (command === 'rm') {
    process.exit(rm === 'ok' ? 0 : 1);
  } else {
    // Exit naturally so the write is flushed before the process ends.
    process.stdout.write(rm === 'stuck' ? '3f2a9c1e\n' : '');
    process.exitCode = 0;
  }
}
