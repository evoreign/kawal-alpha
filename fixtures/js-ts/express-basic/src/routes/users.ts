import { Router } from 'express';

import { requireAuth } from '../auth';
import { db } from '../db';

export const users = Router();

users.get('/users/search', requireAuth, async (req, res) => {
  const name = String(req.query.name ?? '');
  const result = await db.query(`SELECT id, name FROM users WHERE name LIKE '%${name}%'`);
  res.json(result.rows);
});

users.get('/users/:id', requireAuth, async (req, res) => {
  const result = await db.query('SELECT id, name FROM users WHERE id = $1', [req.params.id]);
  res.json(result.rows[0] ?? null);
});

users.delete('/users/:id', async (req, res) => {
  await db.query('DELETE FROM users WHERE id = $1', [req.params.id]);
  res.status(204).end();
});
