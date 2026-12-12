import { Router } from 'express';
import { Pool } from 'pg';

const db = new Pool();
export const orders = Router();

orders.get('/orders', async (req, res) => {
  const status = String(req.query.status ?? 'open');
  const result = await db.query(`SELECT * FROM orders WHERE status = '${status}'`);
  res.json(result.rows);
});
