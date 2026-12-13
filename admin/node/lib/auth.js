/**
 * Authentication — Passport, local strategy, invitation only.
 *
 * There is deliberately no signup route. The roster lives in the APP_USERS environment
 * variable, so the only way to get an account is for someone who can edit the
 * environment to put you there: invitation in the strongest sense the platform allows.
 *
 *   APP_USERS=[{"email":"you@example.com","name":"You","hash":"$2a$12$..."}]
 *
 * `npm run invite -- you@example.com` mints an entry, password included.
 *
 * Why not a database: the free hosting tier has no persistent disk, so a users table
 * would be wiped on every restart. For a roster of two or three people a signed roster
 * in the environment is both simpler and harder to get wrong. Adding a real store later
 * means replacing `loadRoster()` and nothing else.
 */

import passport from 'passport';
import { Strategy as LocalStrategy } from 'passport-local';
import bcrypt from 'bcryptjs';

// Compared against when the email is unknown, so a wrong address costs the same time as
// a wrong password and the login form cannot be used to enumerate the roster.
const DUMMY_HASH = '$2a$12$0000000000000000000000000000000000000000000000000000';

const MAX_ATTEMPTS = 8;
const LOCKOUT_MS = 15 * 60 * 1000;
const attempts = new Map();   // key -> { count, first }

/** Parses APP_USERS once per call so a restart is all it takes to change the roster. */
export function loadRoster() {
  const raw = (process.env.APP_USERS || '').trim();
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    console.error('APP_USERS is not valid JSON, so nobody can sign in:', e.message);
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.error('APP_USERS must be a JSON array of {email, name, hash}');
    return [];
  }
  return parsed
    .filter(u => u && typeof u.email === 'string' && typeof u.hash === 'string')
    .map(u => ({
      email: u.email.trim().toLowerCase(),
      name: String(u.name || u.email).trim(),
      hash: u.hash,
      role: u.role === 'admin' ? 'admin' : 'member',
    }));
}

export const findUser = email =>
  loadRoster().find(u => u.email === String(email || '').trim().toLowerCase()) || null;

function throttleKey(req, email) {
  return `${req.ip}|${String(email || '').toLowerCase()}`;
}

function throttled(key) {
  const rec = attempts.get(key);
  if (!rec) return false;
  if (Date.now() - rec.first > LOCKOUT_MS) { attempts.delete(key); return false; }
  return rec.count >= MAX_ATTEMPTS;
}

function noteFailure(key) {
  const rec = attempts.get(key);
  if (!rec || Date.now() - rec.first > LOCKOUT_MS) {
    attempts.set(key, { count: 1, first: Date.now() });
  } else {
    rec.count += 1;
  }
}

export function configurePassport() {
  passport.use(new LocalStrategy(
    { usernameField: 'email', passwordField: 'password', passReqToCallback: true },
    async (req, email, password, done) => {
      const key = throttleKey(req, email);
      if (throttled(key)) {
        return done(null, false, { message: 'Too many attempts. Try again in 15 minutes.' });
      }
      try {
        const user = findUser(email);
        // Always compare, so an unknown address takes the same time as a known one.
        const ok = await bcrypt.compare(String(password || ''), user ? user.hash : DUMMY_HASH);
        if (!user || !ok) {
          noteFailure(key);
          return done(null, false, { message: 'Those details were not recognised.' });
        }
        attempts.delete(key);
        return done(null, { email: user.email, name: user.name, role: user.role });
      } catch (e) {
        return done(e);
      }
    },
  ));

  // Only the email is kept in the cookie; everything else is read back from the roster,
  // so removing someone from APP_USERS ends their session at the next request.
  passport.serializeUser((user, done) => done(null, user.email));
  passport.deserializeUser((email, done) => {
    const user = findUser(email);
    if (!user) return done(null, false);
    done(null, { email: user.email, name: user.name, role: user.role });
  });

  return passport;
}

/** Pages redirect to the sign-in form; the API answers 401 so the page can say so. */
export function requireAuth(req, res, next) {
  if (req.isAuthenticated && req.isAuthenticated()) return next();
  if (req.path.startsWith('/api/') || req.path === '/write') {
    return res.status(401).json({
      error: 'unauthorized',
      hint: 'Your session has expired. Reload the page and sign in again.',
    });
  }
  const back = encodeURIComponent(req.originalUrl || '/');
  res.redirect(`/login?next=${back}`);
}
