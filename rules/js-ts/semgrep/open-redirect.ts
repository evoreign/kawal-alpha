// Tests for open-redirect.yaml (`opengrep scan --test`). Not compiled or run.
const ALLOWED_HOSTS = new Set(['example.com']);

app.get('/go', (req, res) => {
  // ruleid: js-ts.open-redirect.redirect-to-request-input
  res.redirect(String(req.query.next));
});

app.get('/go-status', (req, res) => {
  // ruleid: js-ts.open-redirect.redirect-to-request-input
  res.redirect(302, req.query.next as string);
});

app.get('/go-location', (req, res) => {
  // ruleid: js-ts.open-redirect.redirect-to-request-input
  res.location(req.headers.referer as string);
});

app.get('/go-template', (req, res) => {
  // ruleid: js-ts.open-redirect.redirect-to-request-input
  res.redirect(`${req.query.base}/done`);
});

app.get('/back', (req, res) => {
  // ok: js-ts.open-redirect.redirect-to-request-input
  res.redirect('/dashboard');
});

app.get('/section', (req, res) => {
  // ok: js-ts.open-redirect.redirect-to-request-input
  res.redirect(`/sections/${req.query.id}`);
});

app.get('/concatenated', (req, res) => {
  // ok: js-ts.open-redirect.redirect-to-request-input
  res.redirect('/sections/' + req.query.id);
});

app.get('/checked', (req, res) => {
  const target = new URL(String(req.query.next));
  if (!ALLOWED_HOSTS.has(target.hostname)) {
    return res.status(400).end();
  }
  // ok: js-ts.open-redirect.redirect-to-request-input
  res.redirect(target.href);
});
