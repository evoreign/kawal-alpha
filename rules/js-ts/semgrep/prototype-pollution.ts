// Tests for prototype-pollution.yaml (`opengrep scan --test`). Not compiled or run.
import _ from 'lodash';

const defaults = { theme: 'light' };

app.post('/settings', (req, res) => {
  // ruleid: js-ts.prototype-pollution.merge-of-request-input
  const settings = _.merge({}, defaults, req.body);
  res.json(settings);
});

app.post('/profile', (req, res) => {
  const profile = {};
  // ruleid: js-ts.prototype-pollution.merge-of-request-input
  _.defaultsDeep(profile, req.body.profile);
  res.json(profile);
});

app.post('/field', (req, res) => {
  const doc = {};
  // ruleid: js-ts.prototype-pollution.merge-of-request-input
  _.set(doc, req.body.path, req.body.value);
  res.json(doc);
});

app.post('/picked', (req, res) => {
  // ok: js-ts.prototype-pollution.merge-of-request-input
  const settings = _.merge({}, defaults, _.pick(req.body, ['theme']));
  res.json(settings);
});

app.post('/fixed-path', (req, res) => {
  const doc = {};
  // ok: js-ts.prototype-pollution.merge-of-request-input
  _.set(doc, 'profile.name', String(req.body.name));
  res.json(doc);
});

app.get('/defaults', (req, res) => {
  // ok: js-ts.prototype-pollution.merge-of-request-input
  res.json(_.merge({}, defaults, { theme: 'dark' }));
});
