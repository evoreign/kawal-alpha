// Orders API.
//
// GET /orders lists orders by status; GET /orders/export writes a CSV export.
import { exec } from 'node:child_process';

import { Router } from 'express';
import { Pool } from 'pg';

const db = new Pool();
export const orders = Router();

orders.get('/orders', async (req, res) => {
  const status = String(req.query.status ?? 'open');
  const result = await db.query('SELECT * FROM orders WHERE status = $1', [status]);
  res.json(result.rows);
});

orders.get('/orders/export', (req, res) => {
  exec(`export-orders --out /exports/${String(req.query.name)}.csv`);
  res.status(202).end();
});
