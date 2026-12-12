// Tests for insecure-config.yaml (`opengrep scan --test`). Not compiled or run.
import crypto, { createHash } from 'node:crypto';
import https from 'node:https';

import cors from 'cors';

// ruleid: js-ts.tls.verification-disabled
const insecureAgent = new https.Agent({ rejectUnauthorized: false });

// ruleid: js-ts.tls.verification-disabled
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

// ok: js-ts.tls.verification-disabled
const strictAgent = new https.Agent({ rejectUnauthorized: true });

// ruleid: js-ts.cors.any-origin-with-credentials
app.use(cors({ origin: true, credentials: true }));

// ruleid: js-ts.cors.any-origin-with-credentials
app.use(cors({ credentials: true, origin: true }));

// ok: js-ts.cors.any-origin-with-credentials
app.use(cors({ origin: ['https://app.example.com'], credentials: true }));

// ok: js-ts.cors.any-origin-with-credentials
app.use(cors({ origin: true }));

function storePassword(password: string) {
  // ruleid: js-ts.crypto.weak-password-hash
  return crypto.createHash('md5').update(password).digest('hex');
}

function storeSecret(secret: string) {
  // ruleid: js-ts.crypto.weak-password-hash
  return createHash('sha1').update(secret).digest('hex');
}

function etag(body: string) {
  // ok: js-ts.crypto.weak-password-hash
  return crypto.createHash('md5').update(body).digest('hex');
}

function hashPassword(password: string) {
  // ok: js-ts.crypto.weak-password-hash
  return crypto.createHash('sha256').update(password).digest('hex');
}

// ruleid: js-ts.crypto.predictable-token
const resetToken = Math.random().toString(36).slice(2);

// ruleid: js-ts.crypto.predictable-token
const sessionId = Math.random().toString(16);

// ok: js-ts.crypto.predictable-token
const jitter = Math.random().toString(36).slice(2);

// ok: js-ts.crypto.predictable-token
const secureToken = crypto.randomBytes(32).toString('hex');
