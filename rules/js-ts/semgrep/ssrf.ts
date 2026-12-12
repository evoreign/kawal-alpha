// Tests for ssrf.yaml (`opengrep scan --test`). Not compiled or run.
import https from 'node:https';

import axios from 'axios';

const ALLOWED_HOSTS = new Set(['api.github.com']);

proxy.get('/proxy', async (req, res) => {
  // ruleid: js-ts.ssrf.request-to-outbound-url
  const response = await fetch(String(req.query.url));
  res.send(await response.text());
});

proxy.get('/proxy/allowed', async (req, res) => {
  const target = new URL(String(req.query.url));
  if (target.protocol !== 'https:' || !ALLOWED_HOSTS.has(target.hostname)) {
    return res.status(400).json({ error: 'host not allowed' });
  }
  // ok: js-ts.ssrf.request-to-outbound-url
  const response = await fetch(target, { redirect: 'error' });
  res.send(await response.text());
});

proxy.get('/proxy/throws', async (req, res) => {
  const target = new URL(String(req.query.url));
  if (!ALLOWED_HOSTS.has(target.hostname)) throw new Error('host not allowed');
  // ok: js-ts.ssrf.request-to-outbound-url
  res.send(await (await fetch(target, { redirect: 'error' })).text());
});

proxy.get('/proxy/listed', async (req, res) => {
  const target = new URL(String(req.query.url));
  if (!['api.github.com'].includes(target.host)) {
    res.status(400).end();
    return;
  }
  // ok: js-ts.ssrf.request-to-outbound-url
  res.send(await (await fetch(target.href, { redirect: 'manual' })).text());
});

proxy.get('/proxy/follows', async (req, res) => {
  const target = new URL(String(req.query.url));
  if (!ALLOWED_HOSTS.has(target.hostname)) {
    return res.status(400).end();
  }
  // The host is checked, but redirects are followed: the allowed host can send the request on
  // to an internal address.
  // ruleid: js-ts.ssrf.request-to-outbound-url
  res.send(await (await fetch(target)).text());
});

proxy.get('/proxy/clients', async (req, res) => {
  const target = new URL(String(req.query.url));
  if (!ALLOWED_HOSTS.has(target.hostname)) {
    return res.status(400).end();
  }
  // ok: js-ts.ssrf.request-to-outbound-url
  await axios.get(target.href, { maxRedirects: 0 });
  // ruleid: js-ts.ssrf.request-to-outbound-url
  await axios.get(target.href);
  // Node's https never follows redirects.
  // ok: js-ts.ssrf.request-to-outbound-url
  https.get(target, (response) => response.pipe(res));
});

proxy.get('/proxy/logged', async (req, res) => {
  const target = new URL(String(req.query.url));
  if (!ALLOWED_HOSTS.has(target.hostname)) {
    console.warn('unknown host', target.hostname);
  }
  // Only logged: the request goes out anyway.
  // ruleid: js-ts.ssrf.request-to-outbound-url
  res.send(await (await fetch(target)).text());
});

proxy.get('/proxy/positive', async (req, res) => {
  const target = new URL(String(req.query.url));
  if (ALLOWED_HOSTS.has(target.hostname)) {
    console.info('known host');
  }
  // ruleid: js-ts.ssrf.request-to-outbound-url
  res.send(await (await fetch(target)).text());
});

proxy.get('/proxy/sometimes', async (req, res) => {
  const target = new URL(String(req.query.url));
  if (req.query.strict && !ALLOWED_HOSTS.has(target.hostname)) return res.status(400).end();
  // Leaves only in strict mode: other hosts still get through.
  // ruleid: js-ts.ssrf.request-to-outbound-url
  res.send(await (await fetch(target)).text());
});

app.post('/webhook-test', async (request, response) => {
  const hook = request.body.callbackUrl;
  // ruleid: js-ts.ssrf.request-to-outbound-url
  await axios.post(hook, { ping: true });
  response.end();
});

app.get('/users/:id', async (req, res) => {
  // The host is fixed; the input only changes the path.
  // ok: js-ts.ssrf.request-to-outbound-url
  const profile = await fetch(`https://api.example.com/users/${req.params.id}`);
  // ok: js-ts.ssrf.request-to-outbound-url
  const avatar = await fetch('https://cdn.example.com:8443/avatars/' + req.params.id);
  res.send({ profile: await profile.json(), avatar: avatar.status });
});

app.get('/relay', async (req, res) => {
  // ruleid: js-ts.ssrf.request-to-outbound-url
  await fetch(`https://${req.query.host}/status`);
  // ruleid: js-ts.ssrf.request-to-outbound-url
  await fetch(`${req.query.base}/health`);
  // No slash after the host: "@evil.example" would make it the host.
  // ruleid: js-ts.ssrf.request-to-outbound-url
  await fetch('https://api.example.com' + req.query.path);
  res.end();
});

app.get('/health', async (_req, res) => {
  // ok: js-ts.ssrf.request-to-outbound-url
  const response = await fetch('http://api:8000/health');
  res.status(response.status).end();
});

class PreviewController {
  @Get('preview')
  preview(@Query('url') url: string) {
    // ruleid: js-ts.ssrf.request-to-outbound-url
    return fetch(url);
  }
}
