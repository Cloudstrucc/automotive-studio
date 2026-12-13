#!/usr/bin/env node
/**
 * Mints an account for the roster.
 *
 *   npm run invite -- omar@example.com "Omar Anwar"
 *
 * Prints the APP_USERS value to paste into the environment, and the one-time password to
 * hand to the person. The password is never stored anywhere — only its bcrypt hash goes
 * into the environment, so losing this output means minting a new one, not recovering it.
 *
 * Pass --password to set one yourself instead of generating it.
 */

import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';

const ROUNDS = 12;

// Unambiguous alphabet: no O/0, l/1/I. The password gets read aloud or retyped often
// enough that removing the look-alikes is worth the handful of bits.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

function generatePassword(len = 18) {
  const out = [];
  // Rejection sampling keeps every character equally likely, which a plain modulo would not.
  const limit = 256 - (256 % ALPHABET.length);
  while (out.length < len) {
    for (const byte of randomBytes(len)) {
      if (byte >= limit) continue;
      out.push(ALPHABET[byte % ALPHABET.length]);
      if (out.length === len) break;
    }
  }
  return out.join('');
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i] ?? true;
    else positional.push(argv[i]);
  }
  return { positional, flags };
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const [email, name] = positional;

if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('Usage: npm run invite -- <email> ["Full Name"] [--password <pw>] [--role admin]');
  process.exit(1);
}

const password = typeof flags.password === 'string' ? flags.password : generatePassword();
if (password.length < 12) {
  console.error('A password under 12 characters is not worth issuing. Pick a longer one.');
  process.exit(1);
}

const entry = {
  email: email.trim().toLowerCase(),
  name: (name || email.split('@')[0]).trim(),
  hash: bcrypt.hashSync(password, ROUNDS),
};
if (flags.role === 'admin') entry.role = 'admin';

// Merge with whatever roster this shell already knows about, so inviting a second person
// does not silently drop the first.
let roster = [];
try {
  const existing = JSON.parse(process.env.APP_USERS || '[]');
  if (Array.isArray(existing)) roster = existing.filter(u => u?.email !== entry.email);
} catch {
  console.error('! APP_USERS in the current environment is not valid JSON — it has been '
              + 'left out of the value below. Re-add the other accounts by hand.\n');
}
roster.push(entry);

const line = JSON.stringify(roster);

console.log('');
console.log('  Account           ' + entry.email);
console.log('  One-time password ' + password);
console.log('');
console.log('  Give the person those two. Then set this in the environment');
console.log('  (Render: Settings -> Environment; locally: admin/node/.env) and restart:');
console.log('');
console.log('APP_USERS=' + (line.includes("'") ? JSON.stringify(line) : `'${line}'`));
console.log('');
console.log('  The password is not recoverable from the hash. If it is lost, run this again.');
console.log('');
