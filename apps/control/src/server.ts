import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';

import { verifyWebhookSignature } from '@kawal/github';
import type { ServiceState } from '@kawal/state';

import { recordPusher } from './contributors.ts';
import { RECHECK_EVENT, RECHECK_ID_PREFIX } from './internal-events.ts';

/** GitHub caps webhook payloads at 25 MB. */
const MAX_BODY_BYTES = 25 * 1024 * 1024;

/**
 * The webhook endpoint (FR-APP-01): `POST /webhook` checks the signature, ignores delivery IDs it
 * has seen, stores the event, and answers 202 at once. No analysis and no GitHub calls happen
 * here; the worker does them. `GET /healthz` answers 200.
 */
export function createWebhookServer(
  state: ServiceState,
  webhookSecret: string,
  onAccepted: () => void,
  log: (line: string) => void,
  /** Called after a delivery is accepted, never awaited; it must handle its own errors (acknowledge.ts). */
  afterAccepted: (event: string, payload: string) => void = () => undefined,
): Server {
  return createServer((request, response) => {
    const reply = (status: number, text: string) => {
      response.writeHead(status, { 'content-type': 'text/plain' }).end(`${text}\n`);
    };
    if (request.method === 'GET' && request.url === '/healthz') {
      reply(200, 'ok');
      return;
    }
    if (request.method !== 'POST' || request.url !== '/webhook') {
      reply(404, 'not found');
      return;
    }
    readBody(request)
      .then((body) => {
        if (body === undefined) {
          reply(413, 'payload too large');
          return;
        }
        if (!verifyWebhookSignature(webhookSecret, body, header(request, 'x-hub-signature-256'))) {
          log('webhook: rejected a delivery with a bad signature');
          reply(401, 'bad signature');
          return;
        }
        const id = header(request, 'x-github-delivery');
        const event = header(request, 'x-github-event');
        if (id === undefined || !/^[0-9a-zA-Z-]{1,100}$/.test(id) || event === undefined) {
          reply(400, 'missing delivery headers');
          return;
        }
        // Kawal's own re-checks are queued by the worker, never taken from the network.
        if (event === RECHECK_EVENT || id.startsWith(RECHECK_ID_PREFIX)) {
          log(`webhook: refused a reserved ${event} delivery`);
          reply(400, 'reserved delivery');
          return;
        }
        const payload = body.toString('utf8');
        if (state.accept(id, event, payload)) {
          log(`webhook: accepted ${event} ${id}`);
          try {
            // Who pushed counts for the rule that contributors can't clear their own blockers
            // (FR-PR-10), also when the scan is held back or waits, so it is kept here.
            recordPusher(state, event, payload);
          } catch (error) {
            log(
              `webhook: could not record the pusher: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          onAccepted();
          reply(202, 'accepted');
          try {
            afterAccepted(event, payload);
          } catch {
            // The delivery is queued and answered; nothing here may change that.
          }
        } else {
          reply(200, 'already seen');
        }
      })
      .catch((error: unknown) => {
        log(`webhook: ${error instanceof Error ? error.message : String(error)}`);
        reply(500, 'error');
      });
  });
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' ? value : undefined;
}

/** The request body, or undefined when it is over the limit. */
async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      return undefined;
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
