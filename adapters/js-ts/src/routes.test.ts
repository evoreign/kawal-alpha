import { readFileSync } from 'node:fs';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { createJsTsParsers } from './parsers.ts';
import type { JsTsParsers } from './parsers.ts';
import { extractRoutes } from './routes.ts';

let parsers: JsTsParsers;
beforeAll(async () => {
  parsers = await createJsTsParsers();
});

const fixture = (file: string) =>
  readFileSync(path.resolve(import.meta.dirname, '../../../fixtures/js-ts', file), 'utf8');
const summary = (file: string, source: string) =>
  extractRoutes(parsers, file, source).map((r) => [
    r.method,
    r.path,
    r.startLine,
    r.guards,
    r.public,
  ]);

describe('FR-AUTH-01: Express routes', () => {
  it('maps the routes of the Express fixture with their middleware', () => {
    expect(summary('src/routes/users.ts', fixture('express-basic/src/routes/users.ts'))).toEqual([
      ['GET', '/users/search', 8, ['requireAuth'], false],
      ['GET', '/users/:id', 14, ['requireAuth'], false],
      ['DELETE', '/users/:id', 19, [], false],
    ]);
  });

  it('applies router.use(guard) to the routes after it, and a path prefix only to its own', () => {
    const source = [
      'const r = express.Router();',
      "r.get('/open', (req, res) => res.end());",
      'r.use(requireAuth);',
      "r.get('/a', (req, res) => res.end());",
      "r.use('/admin', requireAdmin);",
      "r.get('/admin/x', (req, res) => res.end());",
      "r.get('/b', (req, res) => res.end());",
    ].join('\n');
    expect(summary('r.ts', source)).toEqual([
      ['GET', '/open', 2, [], false],
      ['GET', '/a', 4, ['requireAuth'], false],
      ['GET', '/admin/x', 6, ['requireAdmin', 'requireAuth'], false],
      ['GET', '/b', 7, ['requireAuth'], false],
    ]);
  });

  it('keeps calls with arguments, drops other middleware, and ignores things that are not routes', () => {
    const source = [
      'const app = express();',
      "app.get('/x', express.json(), requireRole('admin'), [validate, ensureLoggedIn], handler);",
      'const cache = new Map();',
      "cache.get('/x', fallback);",
      "axios.get('/x', config);",
      "app.get('/y');",
      "app.get('y', handler);",
      'app.get(`/z/${id}`, handler);',
    ].join('\n');
    expect(summary('a.js', source)).toEqual([
      ['GET', '/x', 2, ['ensureLoggedIn', "requireRole('admin')"], false],
    ]);
  });

  it('reads a router passed in as a parameter', () => {
    const source =
      "export function register(router: Router) { router.post('/p', requireAuth, h); }";
    expect(summary('p.ts', source)).toEqual([['POST', '/p', 1, ['requireAuth'], false]]);
  });
});

describe('FR-AUTH-01: NestJS controllers', () => {
  it('maps the controller whose guard is per method', () => {
    expect(
      summary(
        'src/reports/reports.controller.ts',
        fixture('nestjs-basic/src/reports/reports.controller.ts'),
      ),
    ).toEqual([
      ['GET', '/reports/:id', 10, ['AuthGuard'], false],
      ['POST', '/reports', 16, ['AuthGuard'], false],
      ['POST', '/reports/render', 22, ['AuthGuard'], false],
      ['DELETE', '/reports/:id', 29, [], false],
    ]);
  });

  it('counts a guard on the class for every method', () => {
    expect(
      summary('u.ts', fixture('nestjs-basic/src/users/users.controller.ts')).map((r) => r[3]),
    ).toEqual([['AuthGuard'], ['AuthGuard']]);
  });

  it('reads @Public and @Roles, and joins the controller prefix to the path', () => {
    const source = [
      "@Controller('/items/')",
      'export class Items {',
      '  @Public()',
      "  @Get('/health')",
      '  health() {}',
      '',
      "  @Roles('admin')",
      '  @Delete()',
      '  remove() {}',
      '}',
    ].join('\n');
    expect(summary('i.ts', source)).toEqual([
      ['GET', '/items/health', 4, [], true],
      ['DELETE', '/items', 8, ["Roles('admin')"], false],
    ]);
  });

  it('ignores a class that is not a controller', () => {
    expect(summary('s.ts', "class Svc { @Get('/x') f() {} }")).toEqual([]);
  });
});

describe('FR-AUTH-01: Fastify and Koa routes', () => {
  it('reads Fastify routes, with guards in the route options and in addHook', () => {
    const source = [
      'const fastify = Fastify();',
      "fastify.get('/open', async () => 'ok');",
      "fastify.get('/me', { preHandler: [authenticate] }, async (req) => req.user);",
      "fastify.post('/items', { onRequest: requireAuth, schema: {} }, createItem);",
      "fastify.addHook('onRequest', checkSession);",
      "fastify.get('/after', listItems);",
    ].join('\n');
    expect(summary('app.ts', source)).toEqual([
      ['GET', '/open', 2, [], false],
      ['GET', '/me', 3, ['authenticate'], false],
      ['POST', '/items', 4, ['requireAuth'], false],
      ['GET', '/after', 6, ['checkSession'], false],
    ]);
  });

  it('reads the routes of a Fastify plugin, where the instance is a parameter', () => {
    const source = [
      'export default async function routes(fastify, options) {',
      "  fastify.get('/ping', async () => 'pong');",
      '}',
    ].join('\n');
    expect(summary('plugin.ts', source)).toEqual([['GET', '/ping', 2, [], false]]);
  });

  it('does not take an unrelated hook or a non-guard option for a guard', () => {
    const source = [
      'const fastify = Fastify();',
      "fastify.addHook('onResponse', authLog);",
      "fastify.addHook('onRequest', logRequests);",
      "fastify.get('/a', { preHandler: [parseBody], schema: { auth: true } }, a);",
      "fastify.get('/b', { config: requireAuth }, b);",
    ].join('\n');
    expect(summary('app.ts', source)).toEqual([
      ['GET', '/a', 4, [], false],
      ['GET', '/b', 5, [], false],
    ]);
  });

  it('reads Koa router routes the way Express ones are read', () => {
    const source = [
      "const Router = require('koa-router');",
      'const router = new Router();',
      "router.get('/open', ctx => { ctx.body = 'ok'; });",
      "router.post('/items', requireAuth, ctx => { ctx.body = 'ok'; });",
    ].join('\n');
    expect(summary('koa.ts', source)).toEqual([
      ['GET', '/open', 3, [], false],
      ['POST', '/items', 4, ['requireAuth'], false],
    ]);
  });
});

describe('FR-AUTH-01: how an Express route names its handler', () => {
  const handlers = (source: string) =>
    extractRoutes(parsers, 'app.ts', source).map((r) => r.handler);

  it('records a name, a member, a factory call, and a wrapped handler; nothing for an inline function', () => {
    expect(
      handlers(
        [
          'const app = express();',
          "app.get('/a', list);",
          "app.get('/b', users.list);",
          "app.get('/c', search());",
          "app.get('/d', utils.asyncHandler(search()));",
          "app.get('/e', wrap(list));",
          "app.get('/f', asyncHandler((req, res) => res.end()));",
          "app.get('/g', (req, res) => res.end());",
          "app.get('/h', limit(5));",
        ].join('\n'),
      ),
    ).toEqual([
      'list',
      'users.list',
      'search()',
      'search()',
      'list',
      undefined,
      undefined,
      undefined,
    ]);
  });
});
