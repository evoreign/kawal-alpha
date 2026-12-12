import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';

import { JWT_SIGNING_SECRET } from './config';

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.header('authorization')?.replace(/^Bearer /, '');
  if (!token) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  try {
    res.locals.user = jwt.verify(token, JWT_SIGNING_SECRET);
    return next();
  } catch {
    return res.status(401).json({ error: 'unauthorized' });
  }
}
