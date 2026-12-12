import { exec, execFile } from 'node:child_process';

import { Router } from 'express';
import _ from 'lodash';

import { requireAuth } from '../auth';

export const tools = Router();

tools.get('/tools/ping', requireAuth, (req, res) => {
  const host = String(req.query.host ?? '');
  exec(`ping -c 1 ${host}`, (error, stdout) => {
    res.type('text').send(error ? 'unreachable' : stdout);
  });
});

tools.get('/tools/ping-safe', requireAuth, (req, res) => {
  const host = String(req.query.host ?? '');
  if (!/^[a-z0-9.-]{1,253}$/i.test(host)) {
    return res.status(400).json({ error: 'invalid host' });
  }
  execFile('ping', ['-c', '1', host], (error, stdout) => {
    res.type('text').send(error ? 'unreachable' : stdout);
  });
});

tools.post('/tools/greeting', requireAuth, (req, res) => {
  const render = _.template(String(req.body.template ?? 'Hello, <%= name %>!'));
  res.type('text').send(render({ name: res.locals.user.name }));
});
