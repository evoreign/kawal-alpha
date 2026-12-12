import { Router } from 'express';

import { requireAuth } from '../auth';

export const proxy = Router();

const ALLOWED_HOSTS = new Set(['api.github.com', 'status.example.com']);

proxy.get('/proxy', requireAuth, async (req, res) => {
  const response = await fetch(String(req.query.url));
  res.status(response.status).send(await response.text());
});

proxy.get('/proxy/allowed', requireAuth, async (req, res) => {
  const target = new URL(String(req.query.url));
  if (target.protocol !== 'https:' || !ALLOWED_HOSTS.has(target.hostname)) {
    return res.status(400).json({ error: 'host not allowed' });
  }
  const response = await fetch(target, { redirect: 'error' });
  res.status(response.status).send(await response.text());
});
