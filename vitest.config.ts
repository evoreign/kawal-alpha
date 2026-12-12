import { defineConfig } from 'vitest/config';

// One Vitest run for the whole repository. Conventions: docs/conventions/testing.md.
//
// Two projects share the same files layout. Test files that start Docker containers run in the
// `docker` project one file at a time: Docker Desktop on Windows is slow per file operation, and
// many containers starting at once push scans past their timeouts. Everything else runs in
// parallel in the `unit` project, at the same time.
const DOCKER_TESTS = [
  'apps/cli/test/delta.test.ts',
  'apps/cli/test/disposable-vm.test.ts',
  'apps/cli/test/fixtures.test.ts',
  'apps/cli/test/rules.test.ts',
  'apps/cli/test/sandboxed-scan.test.ts',
  'apps/cli/test/structure.test.ts',
  'apps/control/src/structure-scope.test.ts',
  'packages/sandbox/src/docker.test.ts',
  'packages/sandbox/test/docker-isolation.test.ts',
  'packages/sandbox/test/timeout-escalation.test.ts',
];
const INCLUDE = ['{packages,apps,adapters}/*/{src,test}/**/*.test.ts', 'tools/**/*.test.mjs'];
const shared = {
  setupFiles: ['./vitest.setup.ts'],
  // Vitest 5 clears mocks between tests by default; also restore spied originals.
  restoreMocks: true,
};

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: { ...shared, name: 'unit', include: INCLUDE, exclude: DOCKER_TESTS },
      },
      {
        extends: true,
        test: { ...shared, name: 'docker', include: DOCKER_TESTS, fileParallelism: false },
      },
    ],
  },
});
