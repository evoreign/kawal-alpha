import crypto from 'node:crypto';
import https from 'node:https';

import cors from 'cors';
import escapeHtml from 'escape-html';
import express from 'express';
import _ from 'lodash';

import { Account, Note } from './models';

export const app = express();

const ALLOWED_HOSTS = new Set(['app.example.com']);
const defaults = { theme: 'light' };

app.use(cors({ origin: true, credentials: true }));
app.use(cors({ origin: ['https://app.example.com'], credentials: true }));

const agent = new https.Agent({ rejectUnauthorized: false });
const strictAgent = new https.Agent({ rejectUnauthorized: true });

app.get('/go', (req, res) => {
  res.redirect(String(req.query.next));
});

app.get('/back', (req, res) => {
  const target = new URL(String(req.query.next));
  if (!ALLOWED_HOSTS.has(target.hostname)) {
    return res.status(400).end();
  }
  res.redirect(target.href);
});

app.get('/hello', (req, res) => {
  res.send(`<h1>Hello ${req.query.name}</h1>`);
});

app.get('/hello-safe', (req, res) => {
  res.send(`<h1>Hello ${escapeHtml(String(req.query.name))}</h1>`);
});

app.post('/calc', (req, res) => {
  const result = eval(req.body.expression);
  res.json({ result });
});

app.post('/calc-safe', (req, res) => {
  const operations: Record<string, (n: number) => number> = { double: (n) => n * 2 };
  res.json({ result: operations.double?.(Number(req.body.n)) });
});

app.post('/login', async (req, res) => {
  const account = await Account.findOne({ name: req.body.name, password: req.body.password });
  res.json({ ok: account !== null });
});

app.post('/login-safe', async (req, res) => {
  const account = await Account.findOne({ name: String(req.body.name) });
  res.json({ ok: account !== null });
});

app.post('/settings', (req, res) => {
  res.json(_.merge({}, defaults, req.body));
});

app.post('/settings-safe', (req, res) => {
  res.json(_.merge({}, defaults, _.pick(req.body, ['theme'])));
});

app.post('/preview', (req, res) => {
  res.json({ preview: _.template(req.body.template)({ user: 'ada' }) });
});

app.post('/preview-safe', (req, res) => {
  res.json({ preview: _.template('Hello <%- user %>')({ user: req.body.user }) });
});

export function storePassword(password: string): string {
  return crypto.createHash('md5').update(password).digest('hex');
}

export function etag(body: string): string {
  return crypto.createHash('md5').update(body).digest('hex');
}

export function newResetToken(): string {
  const resetToken = Math.random().toString(36).slice(2);
  return resetToken;
}

export function newRequestId(): string {
  const jitter = Math.random().toString(36).slice(2);
  return jitter;
}

export async function listNotes(): Promise<unknown> {
  return Note.find({ archived: false });
}

export { agent, strictAgent };
