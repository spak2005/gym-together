// Accounts and sessions. Passwords use Node's scrypt (memory-hard KDF from
// OpenSSL); sessions are opaque random tokens stored only as SHA-256 hashes.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './http.js';

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32 };

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [alg, n, r, p, saltB64, keyB64] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scrypt(password.normalize('NFKC'), Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024,
  });
  return crypto.timingSafeEqual(key, expected);
}

// A fixed dummy hash keeps login timing similar for unknown handles.
let dummyHash;
export async function dummyVerify(password) {
  dummyHash ??= await hashPassword('not-a-real-password-placeholder');
  await verifyPassword(password, dummyHash);
}

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

export function validateHandle(handle) {
  if (typeof handle !== 'string') throw new HttpError(400, 'invalid', 'Choose a username.', { field: 'handle' });
  const h = handle.trim();
  if (!/^[a-zA-Z0-9_.-]{3,24}$/.test(h)) {
    throw new HttpError(400, 'invalid', 'Username: 3–24 letters, numbers, dot, dash or underscore.', { field: 'handle' });
  }
  return h;
}

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10 || pw.length > 200) {
    throw new HttpError(400, 'invalid', 'Password must be 10–200 characters.', { field: 'password' });
  }
  return pw;
}

// In-memory sliding-window limiter. Single-process server, so this is enough;
// it resets on restart, which only ever loosens limits briefly.
export class RateLimiter {
  constructor({ windowMs, max }) {
    this.windowMs = windowMs;
    this.max = max;
    this.hits = new Map();
  }
  _recent(key, now) {
    const list = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    this.hits.set(key, list);
    return list;
  }
  check(key, now = Date.now()) {
    const list = this._recent(key, now);
    if (list.length >= this.max) {
      const retryMs = this.windowMs - (now - list[0]);
      return { ok: false, retryAfter: Math.ceil(retryMs / 1000) };
    }
    return { ok: true };
  }
  hit(key, now = Date.now()) {
    this._recent(key, now).push(now);
  }
  reset(key) {
    this.hits.delete(key);
  }
  sweep(now = Date.now()) {
    for (const [k, list] of this.hits) {
      if (!list.some((t) => now - t < this.windowMs)) this.hits.delete(k);
    }
  }
}

export function createSession(db, userId, ttlMs, now = Date.now()) {
  const token = randomToken(32);
  const info = db
    .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha256(token), userId, now, now + ttlMs);
  return { token, id: Number(info.lastInsertRowid), expiresAt: now + ttlMs };
}

export function lookupSession(db, token, ttlMs, now = Date.now()) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const row = db
    .prepare(
      `SELECT s.id, s.user_id, s.expires_at, u.handle FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(sha256(token));
  if (!row) return null;
  if (row.expires_at <= now) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.id);
    return null;
  }
  // Sliding renewal once half the lifetime has passed.
  let renewed = false;
  if (row.expires_at - now < ttlMs / 2) {
    db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(now + ttlMs, row.id);
    renewed = true;
  }
  return { sessionId: row.id, userId: row.user_id, handle: row.handle, renewed };
}

export function sessionCookie(config, token, maxAgeMs) {
  const parts = [`${config.cookieName}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
  if (config.secureCookies) parts.push('Secure');
  return parts.join('; ');
}

export function clearCookie(config) {
  const parts = [`${config.cookieName}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (config.secureCookies) parts.push('Secure');
  return parts.join('; ');
}
