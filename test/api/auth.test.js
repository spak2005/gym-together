// Accounts, sessions, throttling, cookies, CSRF and request limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, signUp, startServer } from '../helpers.js';

test('register sets an HttpOnly SameSite session cookie; password stored only as scrypt hash', async () => {
  const srv = await startServer();
  try {
    const c = new Client(srv.origin);
    const r = await c.req('POST', '/api/auth/register', { handle: 'synthetic_cookie', password: 'synthetic-password-1' }, { raw: true });
    assert.equal(r.status, 201);
    const cookie = r.headers.get('set-cookie');
    assert.match(cookie, /^gt_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
    const row = srv.app.db.prepare('SELECT password_hash FROM users WHERE handle = ?').get('synthetic_cookie');
    assert.match(row.password_hash, /^scrypt\$32768\$8\$1\$/);
    assert.ok(!row.password_hash.includes('synthetic-password-1'));
    const token = cookie.split(';')[0].split('=')[1];
    const sess = srv.app.db.prepare('SELECT token_hash FROM sessions').all();
    assert.ok(sess.every((s) => s.token_hash !== token && s.token_hash.length === 64), 'session token stored hashed');
  } finally {
    await srv.close();
  }
});

test('over HTTPS origin: __Host- cookie with Secure, plus HSTS', async () => {
  const srv = await startServer({ env: { GT_PUBLIC_ORIGIN: 'https://gym.synthetic.ts.net:8446' } });
  try {
    const r = await fetch(srv.origin + '/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gt-request': '1', origin: 'https://gym.synthetic.ts.net:8446' },
      body: JSON.stringify({ handle: 'synthetic_https', password: 'synthetic-password-1' }),
    });
    assert.equal(r.status, 201);
    assert.match(r.headers.get('set-cookie'), /^__Host-gt_session=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    assert.match(r.headers.get('strict-transport-security'), /max-age=/);
    // A foreign Origin is refused.
    const bad = await fetch(srv.origin + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gt-request': '1', origin: 'https://evil.example' },
      body: '{}',
    });
    assert.equal(bad.status, 403);
  } finally {
    await srv.close();
  }
});

test('handles are unique case-insensitively; weak passwords rejected', async () => {
  const srv = await startServer();
  try {
    const c = new Client(srv.origin);
    assert.equal((await c.post('/api/auth/register', { handle: 'Synthetic_Case', password: 'synthetic-password-1' })).status, 201);
    assert.equal((await new Client(srv.origin).post('/api/auth/register', { handle: 'synthetic_case', password: 'synthetic-password-1' })).status, 409);
    const weak = await new Client(srv.origin).post('/api/auth/register', { handle: 'synthetic_weak', password: 'short' });
    assert.equal(weak.status, 400);
    assert.equal(weak.body.error.field, 'password');
    assert.equal((await new Client(srv.origin).post('/api/auth/register', { handle: 'a b', password: 'synthetic-password-1' })).status, 400);
  } finally {
    await srv.close();
  }
});

test('login throttling locks a handle after repeated failures, even for the right password', async () => {
  const srv = await startServer();
  try {
    await signUp(srv.origin, 'throttle', null);
    const handle = (await srv.app.db.prepare('SELECT handle FROM users').get()).handle;
    const c = new Client(srv.origin);
    for (let i = 0; i < 8; i++) assert.equal((await c.post('/api/auth/login', { handle, password: 'wrong-password-123' })).status, 401);
    const locked = await c.post('/api/auth/login', { handle, password: 'synthetic-password-1' });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
    // Unknown handles get the same generic error.
    const unknown = await new Client(srv.origin).post('/api/auth/login', { handle: 'nobody_here', password: 'whatever-123' });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.error.message, 'Username or password is incorrect.');
  } finally {
    await srv.close();
  }
});

test('logout deletes the server session; old cookie stops working', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'logout');
    const stolen = c.cookie;
    assert.equal((await c.get('/api/me')).status, 200);
    const out = await c.post('/api/auth/logout');
    assert.equal(out.status, 200);
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
    const replay = new Client(srv.origin);
    replay.cookie = stolen;
    assert.equal((await replay.get('/api/me')).status, 401);
  } finally {
    await srv.close();
  }
});

test('sessions expire after their lifetime and slide when used', async () => {
  let now = Date.parse('2026-10-11T12:00:00Z');
  const srv = await startServer({ clock: () => now, env: { GT_SESSION_TTL_HOURS: '48' } });
  try {
    const c = await signUp(srv.origin, 'expiry');
    now += 30 * 3600_000; // past half-life: renewed on use
    const r = await c.get('/api/me');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('set-cookie') || '', /Max-Age=172800/);
    now += 47 * 3600_000; // within renewed window
    assert.equal((await c.get('/api/me')).status, 200);
    now += 49 * 3600_000; // idle beyond lifetime
    assert.equal((await c.get('/api/me')).status, 401);
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  } finally {
    await srv.close();
  }
});

test('mutations require the app header, a same-origin Origin and JSON', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'csrf');
    const url = srv.origin + '/api/weights';
    const base = { 'content-type': 'application/json', cookie: c.cookie };
    const body = JSON.stringify({ value: 70 });
    assert.equal((await fetch(url, { method: 'POST', headers: base, body })).status, 403, 'no custom header');
    assert.equal((await fetch(url, { method: 'POST', headers: { ...base, 'x-gt-request': '1', origin: 'https://evil.example' }, body })).status, 403, 'foreign origin');
    assert.equal((await fetch(url, { method: 'POST', headers: { ...base, 'x-gt-request': '1', 'sec-fetch-site': 'cross-site' }, body })).status, 403, 'cross-site fetch metadata');
    assert.equal((await fetch(url, { method: 'POST', headers: { cookie: c.cookie, 'x-gt-request': '1', 'content-type': 'application/x-www-form-urlencoded' }, body: 'value=70' })).status, 415, 'form post');
    assert.equal((await fetch(url, { method: 'POST', headers: { ...base, 'x-gt-request': '1', origin: srv.origin }, body })).status, 201, 'legit');
  } finally {
    await srv.close();
  }
});

test('oversized JSON bodies are refused', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'big');
    const r = await c.post('/api/meals', { requestId: 'req-oversized-1', name: 'x'.repeat(70 * 1024), kcal: 1, proteinG: 1 });
    assert.equal(r.status, 413);
  } finally {
    await srv.close();
  }
});
