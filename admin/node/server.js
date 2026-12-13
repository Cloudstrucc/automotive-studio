/**
 * Autoline admin — Express + Passport.
 *
 *   GET  /            the workspace page (signed in only)
 *   GET  /login       the sign-in form
 *   POST /login       local strategy
 *   GET  /logout      ends the session
 *   GET  /healthz     liveness, unauthenticated
 *   GET  /api/me      who is signed in
 *   GET  /api/items   the catalogues and their items
 *   GET  /api/build   the state of the most recent deploy
 *   POST /api/plan    description -> validated plan (Anthropic)
 *   POST /write       commits files to allowlisted paths, in one commit
 *   POST /api/promote copies items between environments
 *
 * The repository is the datastore: nothing is kept here but the session. Both secrets
 * (GitHub, Anthropic) stay server-side — the page never sees either.
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';
import cookieSession from 'cookie-session';

import { configurePassport, requireAuth, loadRoster } from './lib/auth.js';
import { loginPage } from './lib/login-page.js';
import { handleItems, handleBuild, handlePlan, handleWrite, handlePromote } from './lib/api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const PROD = process.env.NODE_ENV === 'production';
const SESSION_HOURS = Number(process.env.SESSION_HOURS || 12);

// Render, Fly and friends terminate TLS at a proxy. Without this, secure cookies are
// never set and req.ip is the proxy's address, which would make the login throttle
// global rather than per-client.
app.set('trust proxy', 1);
app.disable('x-powered-by');

/* ---------- the workspace page ----------
   Read from the Worker's copy so there is one source of truth for the UI, with the two
   Cloudflare-specific lines rewritten for this app's own session handling. */
const UI_CANDIDATES = [
  path.join(here, '..', 'worker', 'workspace.html'),
  path.join(here, 'public', 'workspace.html'),
];

function loadWorkspaceHtml() {
  for (const p of UI_CANDIDATES) {
    if (!fs.existsSync(p)) continue;
    return fs.readFileSync(p, 'utf8')
      .replace('href="/cdn-cgi/access/logout"', 'href="/logout"')
      .replace("'Managed by Cloudflare Access'", "'Active'");
  }
  return null;
}

let WORKSPACE_HTML = loadWorkspaceHtml();
if (!WORKSPACE_HTML) {
  console.error('Could not find workspace.html in any of:\n  ' + UI_CANDIDATES.join('\n  '));
}

/* ---------- middleware ---------- */
app.use(express.json({ limit: '14mb' }));
app.use(express.urlencoded({ extended: false }));

if (!process.env.SESSION_SECRET) {
  console.error('SESSION_SECRET is not set. Set it before serving this anywhere real — '
              + 'without it sessions are signed with a value that changes on restart.');
}

app.use(cookieSession({
  name: 'autoline.sid',
  keys: [process.env.SESSION_SECRET || `dev-only-${Math.random()}`],
  maxAge: SESSION_HOURS * 60 * 60 * 1000,
  httpOnly: true,
  sameSite: 'lax',       // also what stops a cross-site POST carrying the session
  secure: PROD,
}));

// passport 0.6+ calls session.regenerate/save, which cookie-session does not implement.
// The cookie is rewritten on every response anyway, so these are no-ops here.
app.use((req, res, next) => {
  if (req.session && !req.session.regenerate) req.session.regenerate = cb => cb();
  if (req.session && !req.session.save) req.session.save = cb => cb();
  next();
});

const passport = configurePassport();
app.use(passport.initialize());
app.use(passport.session());

app.use((req, res, next) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-frame-options', 'DENY');
  next();
});

/* ---------- health ----------
   Unauthenticated on purpose: a free instance sleeps when idle, and this is what an
   uptime ping hits to keep it warm. It reveals nothing but whether the process is up. */
app.get('/healthz', (req, res) => res.json({ ok: true, uptime: process.uptime() }));

/* ---------- sign in ---------- */
const safeNext = n => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//')) ? n : '/';

app.get('/login', (req, res) => {
  if (req.isAuthenticated && req.isAuthenticated()) return res.redirect(safeNext(req.query.next));
  res.set('cache-control', 'no-store').send(loginPage({
    next: safeNext(req.query.next),
    error: typeof req.query.error === 'string' && req.query.error === '1'
      ? 'Those details were not recognised.' : '',
    empty: loadRoster().length === 0,
  }));
});

app.post('/login', (req, res, next) => {
  const dest = safeNext(req.body?.next);
  passport.authenticate('local', (err, user, info) => {
    if (err) return next(err);
    if (!user) {
      return res.status(401).set('cache-control', 'no-store').send(loginPage({
        next: dest,
        error: info?.message || 'Those details were not recognised.',
        empty: loadRoster().length === 0,
      }));
    }
    req.logIn(user, e => (e ? next(e) : res.redirect(dest)));
  })(req, res, next);
});

function signOut(req, res) {
  req.logout(() => {
    req.session = null;
    res.redirect('/login');
  });
}
app.get('/logout', signOut);
app.post('/logout', signOut);

/* ---------- the workspace ---------- */
app.get(['/', '/index.html'], requireAuth, (req, res) => {
  if (!WORKSPACE_HTML) {
    return res.status(500).type('text/plain')
      .send('workspace.html was not found on the server. See the logs.');
  }
  res.set({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  }).send(WORKSPACE_HTML);
});

/* ---------- api ---------- */
app.get('/api/me', requireAuth, (req, res) => {
  res.set('cache-control', 'no-store').json({
    ok: true,
    email: req.user.email,
    name: req.user.name,
    role: req.user.role,
    expires: new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString(),
    via: 'password',
  });
});

app.get('/api/items', requireAuth, handleItems);
app.get('/api/build', requireAuth, handleBuild);
app.post('/api/plan', requireAuth, handlePlan);
app.post('/write', requireAuth, handleWrite);
app.post('/api/promote', requireAuth, handlePromote);

/* ---------- fallbacks ---------- */
app.use((req, res) => {
  if (req.path.startsWith('/api/') || req.path === '/write') {
    return res.status(404).json({ error: 'not found' });
  }
  res.status(404).type('text/plain').send('Not found');
});

app.use((err, req, res, _next) => {
  console.error('unhandled:', err);
  const payload = { error: 'something went wrong on the server' };
  if (req.path.startsWith('/api/') || req.path === '/write') return res.status(500).json(payload);
  res.status(500).type('text/plain').send(payload.error);
});

app.listen(PORT, () => {
  const n = loadRoster().length;
  console.log(`Autoline admin on http://localhost:${PORT}`);
  console.log(`  repository   ${process.env.GITHUB_REPO || '(GITHUB_REPO not set)'}`);
  console.log(`  environment  ${process.env.TARGET_ENV || 'development'}`);
  console.log(`  accounts     ${n}${n ? '' : '  <-- set APP_USERS or nobody can sign in'}`);
  console.log(`  github token ${process.env.GITHUB_TOKEN ? 'set' : 'MISSING'}`);
  console.log(`  anthropic    ${process.env.ANTHROPIC_API_KEY ? 'set' : 'not set (assistant disabled)'}`);
});
