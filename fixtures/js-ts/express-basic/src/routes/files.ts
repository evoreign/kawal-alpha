import path from 'node:path';

import { Router } from 'express';

import { requireAuth } from '../auth';
import { config } from '../config';

export const files = Router();

files.get('/files/raw/:name', requireAuth, (req, res) => {
  res.sendFile(path.join(config.uploadDir, req.params.name));
});

files.get('/files/:name', requireAuth, (req, res) => {
  const name = path.basename(req.params.name);
  res.sendFile(name, { root: config.uploadDir });
});
