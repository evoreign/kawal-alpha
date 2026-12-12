// Tests for xss.yaml (`opengrep scan --test`). Not compiled or run.
import escapeHtml from 'escape-html';

app.get('/hello', (req, res) => {
  // ruleid: js-ts.xss.response-body-from-request-input
  res.send(`<h1>Hello ${req.query.name}</h1>`);
});

app.get('/echo', (req, res) => {
  // ruleid: js-ts.xss.response-body-from-request-input
  res.send(req.query.text);
});

app.get('/page', (req, res) => {
  const name = String(req.query.name);
  // ruleid: js-ts.xss.response-body-from-request-input
  res.end('<p>' + name + '</p>');
});

app.get('/escaped', (req, res) => {
  // ok: js-ts.xss.response-body-from-request-input
  res.send(`<h1>Hello ${escapeHtml(String(req.query.name))}</h1>`);
});

app.get('/count', (req, res) => {
  // ok: js-ts.xss.response-body-from-request-input
  res.send(`<p>${Number(req.query.count)} items</p>`);
});

app.get('/json', (req, res) => {
  // ok: js-ts.xss.response-body-from-request-input
  res.json({ name: req.query.name });
});

app.get('/static', (req, res) => {
  // ok: js-ts.xss.response-body-from-request-input
  res.send('<h1>Welcome</h1>');
});
