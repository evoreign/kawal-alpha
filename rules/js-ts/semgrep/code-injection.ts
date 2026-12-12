// Tests for code-injection.yaml (`opengrep scan --test`). Not compiled or run.
import vm from 'node:vm';

app.post('/calc', (req, res) => {
  // ruleid: js-ts.code-injection.eval-of-request-input
  const result = eval(req.body.expression);
  res.json({ result });
});

app.post('/formula', (req, res) => {
  // ruleid: js-ts.code-injection.eval-of-request-input
  const fn = new Function('x', `return ${req.body.formula}`);
  res.json({ result: fn(2) });
});

app.post('/sandboxed', (req, res) => {
  // ruleid: js-ts.code-injection.eval-of-request-input
  res.json({ result: vm.runInNewContext(String(req.body.code)) });
});

app.post('/data', (req, res) => {
  // ok: js-ts.code-injection.eval-of-request-input
  const data = eval('(' + JSON.stringify(JSON.parse(req.body.json)) + ')');
  res.json({ data });
});

app.post('/fixed', (req, res) => {
  // ok: js-ts.code-injection.eval-of-request-input
  const result = eval('1 + 1');
  res.json({ result, n: Number(req.body.n) });
});

app.post('/table', (req, res) => {
  const operations = { double: (x: number) => x * 2 };
  // ok: js-ts.code-injection.eval-of-request-input
  res.json({ result: operations.double(Number(req.body.n)) });
});
