import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { loadServerConfig } from './config.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-config-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const KEY = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';
const SECRET = 'a-webhook-secret-of-enough-length';
const base = () => ({ KAWAL_APP_ID: '1', KAWAL_DATA_DIR: dir });

describe('D4: the quiet period', () => {
  it('D4: the quiet default is 45 seconds', () => {
    expect(
      loadServerConfig({ ...base(), KAWAL_WEBHOOK_SECRET: SECRET, KAWAL_PRIVATE_KEY: KEY })
        .quietSeconds,
    ).toBe(45);
  });
});

const errorOf = (env: NodeJS.ProcessEnv): unknown => {
  try {
    loadServerConfig(env);
    return undefined;
  } catch (error) {
    return error;
  }
};

describe('kawal-server settings', () => {
  it('reads secrets from variables (Railway), with a one-line key using \\n', () => {
    const config = loadServerConfig({
      ...base(),
      KAWAL_PRIVATE_KEY: KEY.replace(/\n/g, String.raw`\n`),
      KAWAL_WEBHOOK_SECRET: SECRET,
    });
    expect([config.privateKey, config.webhookSecret]).toEqual([KEY, SECRET]);
  });

  it('reads secrets from files', async () => {
    await writeFile(path.join(dir, 'key.pem'), `${KEY}\n`);
    await writeFile(path.join(dir, 'secret.txt'), SECRET);
    const config = loadServerConfig({
      ...base(),
      KAWAL_PRIVATE_KEY_FILE: path.join(dir, 'key.pem'),
      KAWAL_WEBHOOK_SECRET_FILE: path.join(dir, 'secret.txt'),
    });
    expect([config.privateKey, config.webhookSecret]).toEqual([KEY, SECRET]);
  });

  it('refuses a secret given both ways, or missing', () => {
    const both = errorOf({
      ...base(),
      KAWAL_PRIVATE_KEY: KEY,
      KAWAL_PRIVATE_KEY_FILE: '/x',
      KAWAL_WEBHOOK_SECRET: SECRET,
    });
    expect(isKawalError(both, 'SERVER_CONFIG_INVALID')).toBe(true);
    expect((both as Error).message).toContain('not both');
    const missing = errorOf({ ...base(), KAWAL_PRIVATE_KEY: KEY });
    expect((missing as Error).message).toContain('KAWAL_WEBHOOK_SECRET_FILE is not set');
  });

  it("listens on the host's PORT on all interfaces, and locally on 127.0.0.1:3000", () => {
    const secrets = { KAWAL_PRIVATE_KEY: KEY, KAWAL_WEBHOOK_SECRET: SECRET };
    expect(loadServerConfig({ ...base(), ...secrets, PORT: '8080' })).toMatchObject({
      port: 8080,
      host: '0.0.0.0',
    });
    expect(loadServerConfig({ ...base(), ...secrets })).toMatchObject({
      port: 3000,
      host: '127.0.0.1',
    });
  });

  it('keeps advisory data in the data folder and refreshes it daily by default', () => {
    const config = loadServerConfig({
      ...base(),
      KAWAL_PRIVATE_KEY: KEY,
      KAWAL_WEBHOOK_SECRET: SECRET,
    });
    expect(config.advisoriesDir).toBe(path.join(dir, 'advisories'));
    expect(config.advisoriesUpdateHours).toBe(24);
  });
});

describe('FR-APP-15: whose pull requests are reviewed', () => {
  const secrets = { KAWAL_PRIVATE_KEY: KEY, KAWAL_WEBHOOK_SECRET: SECRET };

  it('reviews every author unless KAWAL_AUTHORS names some', () => {
    expect(loadServerConfig({ ...base(), ...secrets }).authors).toBe('*');
    expect(loadServerConfig({ ...base(), ...secrets, KAWAL_AUTHORS: '*' }).authors).toBe('*');
    expect(
      loadServerConfig({ ...base(), ...secrets, KAWAL_AUTHORS: 'Maya, dev2' }).authors,
    ).toEqual(new Set(['maya', 'dev2']));
  });

  it('stops the server at start when the list is not logins', () => {
    const error = errorOf({ ...base(), ...secrets, KAWAL_AUTHORS: 'owner/name' });
    expect(isKawalError(error, 'SERVER_CONFIG_INVALID')).toBe(true);
    expect((error as Error).message).toContain('KAWAL_AUTHORS');
  });
});

describe('ADR-013: where scans run', () => {
  const secrets = { KAWAL_PRIVATE_KEY: KEY, KAWAL_WEBHOOK_SECRET: SECRET };

  it('uses the Docker sandbox by default, none with KAWAL_UNSAFE_NO_SANDBOX=1, and KAWAL_SANDBOX over both', () => {
    expect(loadServerConfig({ ...base(), ...secrets }).sandbox).toBe('docker');
    expect(loadServerConfig({ ...base(), ...secrets, KAWAL_UNSAFE_NO_SANDBOX: '1' })).toMatchObject(
      {
        sandbox: 'none',
        unsafeNoSandbox: true,
      },
    );
    expect(
      loadServerConfig({
        ...base(),
        ...secrets,
        KAWAL_UNSAFE_NO_SANDBOX: '1',
        KAWAL_SANDBOX: 'railway',
        RAILWAY_API_TOKEN: 'token',
      }),
    ).toMatchObject({ sandbox: 'railway', unsafeNoSandbox: false, vm: { cpu: 2, memoryGB: 2 } });
  });

  it('needs an API token for Railway, and refuses a project token next to it', () => {
    const railway = { ...base(), ...secrets, KAWAL_SANDBOX: 'railway' };
    expect((errorOf(railway) as Error).message).toContain('needs RAILWAY_API_TOKEN');
    expect(
      (errorOf({ ...railway, RAILWAY_API_TOKEN: 'a', RAILWAY_TOKEN: 'b' }) as Error).message,
    ).toContain('Unset RAILWAY_TOKEN');
    expect(
      (errorOf({ ...base(), ...secrets, KAWAL_SANDBOX: 'gvisor' }) as Error).message,
    ).toContain('docker, railway, or none');
  });
});

describe('S-D4: timer settings stay within what Node timers hold', () => {
  const secrets = { KAWAL_PRIVATE_KEY: KEY, KAWAL_WEBHOOK_SECRET: SECRET };
  it.each([
    ['KAWAL_ADVISORIES_UPDATE_HOURS', '169', '168'],
    ['KAWAL_RECONCILE_MINUTES', '1441', '1440'],
  ])('rejects %s=%s and accepts %s', (name, tooBig, limit) => {
    const error = errorOf({ ...base(), ...secrets, [name]: tooBig });
    expect(isKawalError(error, 'SERVER_CONFIG_INVALID')).toBe(true);
    expect(String(error)).toContain(name);
    expect(errorOf({ ...base(), ...secrets, [name]: limit })).toBeUndefined();
  });
});
