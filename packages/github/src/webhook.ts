import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Whether `signature` (the `X-Hub-Signature-256` header) is GitHub's HMAC-SHA256 of the raw
 * request body with the webhook secret (FR-APP-01). Compared in constant time; a missing or
 * malformed header is a mismatch.
 */
export function verifyWebhookSignature(
  secret: string,
  body: Buffer,
  signature: string | undefined,
): boolean {
  if (secret === '' || signature === undefined || !/^sha256=[0-9a-f]{64}$/.test(signature)) {
    return false;
  }
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
  return timingSafeEqual(expected, Buffer.from(signature));
}
