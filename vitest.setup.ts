// Tests never touch the network (docs/conventions/testing.md). Inject a fake fetcher instead.
// A test that needs a specific fake can still replace it with `vi.stubGlobal('fetch', ...)`.
const blockedFetch: typeof fetch = (input) => {
  const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return Promise.reject(
    new Error(
      `Network access is not allowed in tests (attempted: ${target}). Inject a fake fetcher.`,
    ),
  );
};

globalThis.fetch = blockedFetch;
