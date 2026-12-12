import { Sandbox } from 'railway';

import type { DisposableVm, VmProvider } from './vm.ts';

/**
 * Railway Sandboxes as Kawal's disposable VMs (ADR-013). The only module that uses the Railway
 * SDK (beta), so a breaking change touches this file alone.
 *
 * Every VM is `ISOLATED`: outbound internet, but no access to the project's private network, so a
 * VM can't reach kawal-server or its database. Its idle timeout destroys a VM Kawal failed to
 * destroy. The SDK reads `RAILWAY_API_TOKEN` (an account or workspace token) and
 * `RAILWAY_ENVIRONMENT_ID` (set by Railway) from the server's environment; neither reaches a VM,
 * git, or the CLI.
 */
export function railwayVmProvider(options: {
  readonly cpu: number;
  readonly memoryGB: number;
  readonly idleTimeoutMinutes: number;
}): VmProvider {
  const creation = {
    networkIsolation: 'ISOLATED' as const,
    idleTimeoutMinutes: options.idleTimeoutMinutes,
    resources: { cpu: options.cpu, memoryGB: options.memoryGB },
  };
  return {
    create: async (from) =>
      wrap(
        from === undefined ? await Sandbox.create(creation) : await Sandbox.create(from, creation),
      ),
    checkpoints: async () =>
      (await Sandbox.checkpoints()).map((checkpoint) => ({
        id: checkpoint.id,
        name: checkpoint.key,
      })),
    deleteCheckpoint: (id) => Sandbox.deleteCheckpoint(id),
  };
}

function wrap(sandbox: Sandbox): DisposableVm {
  return {
    exec: async (command, timeoutSec) => {
      const result = await sandbox.exec(command, {
        timeoutSec,
        maxOutputBytes: 1024 * 1024,
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
      };
    },
    write: (path, data) => sandbox.files.write(path, data),
    read: (path) => sandbox.files.read(path),
    checkpoint: async (name) => {
      await sandbox.checkpoint(name);
    },
    destroy: () => sandbox.destroy(),
  };
}
