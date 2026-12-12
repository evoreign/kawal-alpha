import { describe, expect, it } from 'vitest';

import { prTimings } from './pr-timings.ts';

describe('NFR-09: one timings line per pull request', () => {
  it('laps each step, renames the VM steps, and nests the stage', () => {
    let at = 1000;
    const timings = prTimings(() => at);
    at += 200;
    timings.lap('checkRun');
    at += 3000;
    timings.lap('fetch');
    timings.addScan({
      vm: { create: 4000, upload: 500, scan: 90_000, download: 300, destroy: 10 },
      stage: { structure: 60_000, taint: 20_000 },
    });
    timings.set('aiWarm', 1234.4);
    expect(JSON.parse(timings.json())).toEqual({
      checkRun: 200,
      fetch: 3000,
      vmCreate: 4000,
      upload: 500,
      analyze: 90_000,
      download: 300,
      aiWarm: 1234,
      total: 3200,
      stage: { structure: 60_000, taint: 20_000 },
    });
  });
});
