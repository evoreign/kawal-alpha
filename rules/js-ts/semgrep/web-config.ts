// Tests for web-config.yaml (`opengrep scan --test`). Not compiled or run.
import cookieSession from 'cookie-session';
import session from 'express-session';
import nunjucks from 'nunjucks';
import swig from 'swig';

app.use(
  // ruleid: js-ts.cookie.session-flag-disabled
  session({ secret: 'x', cookie: { httpOnly: false, maxAge: 60000 } }),
);

app.use(
  // ruleid: js-ts.cookie.session-flag-disabled
  session({ secret: 'x', cookie: { secure: false } }),
);

// ruleid: js-ts.cookie.session-flag-disabled
app.use(cookieSession({ name: 's', keys: ['k'], httpOnly: false }));

function login(res) {
  // ruleid: js-ts.cookie.session-flag-disabled
  res.cookie('token', 'abc', { httpOnly: false });
}

app.use(
  // ok: js-ts.cookie.session-flag-disabled
  session({ secret: 'x', cookie: { httpOnly: true, secure: true } }),
);

function lax(res) {
  // ok: js-ts.cookie.session-flag-disabled
  res.cookie('theme', 'dark', { maxAge: 1000 });
}

// ruleid: js-ts.template.autoescape-disabled
swig.setDefaults({ autoescape: false });

// ruleid: js-ts.template.autoescape-disabled
nunjucks.configure('views', { autoescape: false, express: app });

// ok: js-ts.template.autoescape-disabled
swig.setDefaults({ autoescape: true });

// ok: js-ts.template.autoescape-disabled
nunjucks.configure('views', { express: app });

// ruleid: js-ts.regex.catastrophic-backtracking
const nested = /([0-9]+)+#/;

// ruleid: js-ts.regex.catastrophic-backtracking
const star = /^(\w*)*$/;

// ruleid: js-ts.regex.catastrophic-backtracking
const counted = /^([a-z]+){2,}$/;

// ruleid: js-ts.regex.catastrophic-backtracking
const dynamic = new RegExp('(a+)+b');

// ok: js-ts.regex.catastrophic-backtracking
const plain = /^[a-z0-9]+$/;

// ok: js-ts.regex.catastrophic-backtracking
const grouped = /^(\d{3})-(\d{4})$/;

// ok: js-ts.regex.catastrophic-backtracking
const optionalGroup = /^(https?:\/\/)?[a-z]+$/;

// ruleid: js-ts.redirect.allowlist-by-substring
export const isRedirectAllowed = (url: string) => allowed.some((a) => url.includes(a));

export function isTrustedUrl(url: string): boolean {
  // ruleid: js-ts.redirect.allowlist-by-substring
  return url.startsWith('https://allowed.example');
}

export function isAllowedHost(host: string): boolean {
  // ok: js-ts.redirect.allowlist-by-substring
  return allowedHosts.has(new URL(host).hostname);
}

export function describe(text: string): boolean {
  // ok: js-ts.redirect.allowlist-by-substring
  return text.includes('error');
}

// ruleid: js-ts.directory.listing-enabled
app.use('/logs', serveIndex('logs', { icons: true }));

// ok: js-ts.directory.listing-enabled
app.use('/assets', express.static('assets'));

app.use(
  rateLimit({
    windowMs: 60000,
    // ruleid: js-ts.rate-limit.key-from-forwarded-header
    keyGenerator: ({ headers, ip }) => headers['X-Forwarded-For'] ?? ip,
  }),
);

app.use(
  rateLimit({
    windowMs: 60000,
    // ok: js-ts.rate-limit.key-from-forwarded-header
    keyGenerator: ({ ip }) => ip,
  }),
);

function elsewhere(headers) {
  // ok: js-ts.rate-limit.key-from-forwarded-header
  return headers['X-Forwarded-For'];
}

// ruleid: js-ts.route.guard-commented-out
// app.put('/api/Products/:id', security.isAuthorized())

// ruleid: js-ts.route.guard-commented-out
// router.delete('/users/:id', requireAdmin, remove);

// ok: js-ts.route.guard-commented-out
// app.get('/health', (req, res) => res.end());

// ok: js-ts.route.guard-commented-out
app.put('/api/Products/:id', security.isAuthorized());
