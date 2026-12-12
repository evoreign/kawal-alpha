// Tests for ssrf.yaml with CommonJS clients (`opengrep scan --test`). Not run.
const { https } = require('follow-redirects');
const http = require('node:http');

const ALLOWED_HOSTS = new Set(['api.github.com']);

app.get('/relay', (req, res) => {
  const target = new URL(String(req.query.url));
  if (!ALLOWED_HOSTS.has(target.hostname)) {
    return res.status(400).end();
  }
  // follow-redirects' https follows redirects: the allowed host can send it anywhere.
  // ruleid: js-ts.ssrf.request-to-outbound-url
  https.get(target, (response) => response.pipe(res));
  // ok: js-ts.ssrf.request-to-outbound-url
  http.get(target, (response) => response.pipe(res));
});
