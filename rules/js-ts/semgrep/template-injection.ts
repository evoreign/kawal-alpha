// Tests for template-injection.yaml (`opengrep scan --test`). Not compiled or run.
import ejs from 'ejs';
import Handlebars from 'handlebars';
import _ from 'lodash';

app.post('/preview', (req, res) => {
  // ruleid: js-ts.template-injection.template-from-request-input
  res.send(ejs.render(req.body.template, { user: req.user }));
});

app.post('/greeting', (req, res) => {
  // ruleid: js-ts.template-injection.template-from-request-input
  const render = Handlebars.compile(String(req.body.text));
  res.send(render({ name: 'Ada' }));
});

app.get('/hello', (req, res) => {
  // ruleid: js-ts.template-injection.template-from-request-input
  const compiled = _.template(req.query.format as string);
  res.send(compiled({ name: 'Ada' }));
});

app.get('/fixed', (req, res) => {
  // ok: js-ts.template-injection.template-from-request-input
  res.send(ejs.render('<p><%= name %></p>', { name: req.query.name }));
});

app.get('/data', (req, res) => {
  const render = Handlebars.compile('Hello {{name}}');
  // ok: js-ts.template-injection.template-from-request-input
  res.send(render({ name: req.query.name }));
});
