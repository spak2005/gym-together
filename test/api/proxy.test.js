// The backend behind a front-end proxy (e.g. Vercel rewrites → tunnel → VPS):
// the browser's origin is the proxy URL, configured as GT_PUBLIC_ORIGIN.
// Requests carry that Origin; the raw backend/tunnel origin must not be able
// to write, and cookies must be __Host-/Secure for the HTTPS front origin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../helpers.js';

const FRONT = 'https://gym-together-preview.vercel.app';
const TUNNEL = 'https://example-tunnel.trycloudflare.com';

async function call(srv, method, p, { origin, cookie, body, site = 'same-origin' } = {}) {
  const headers = { 'x-gt-request': '1', 'sec-fetch-site': site, 'x-forwarded-host': new URL(FRONT).host, 'x-forwarded-proto': 'https' };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  if (body) headers['content-type'] = 'application/json';
  return fetch(srv.origin + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

test('behind a proxy: front origin can sign up and use the API; the tunnel origin cannot write', async () => {
  const srv = await startServer({ env: { GT_PUBLIC_ORIGIN: FRONT } });
  try {
    const reg = await call(srv, 'POST', '/api/auth/register', { origin: FRONT, body: { handle: 'synthetic_proxy', password: 'synthetic-password-1' } });
    assert.equal(reg.status, 201);
    const setCookie = reg.headers.get('set-cookie');
    assert.match(setCookie, /^__Host-gt_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    const cookie = setCookie.split(';')[0];
    const me = await call(srv, 'GET', '/api/me', { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.headers.get('cache-control'), 'no-store');
    // Direct use of the tunnel/backend origin is refused for writes.
    const direct = await call(srv, 'POST', '/api/weights', { origin: TUNNEL, cookie, body: { value: 70 } });
    assert.equal(direct.status, 403);
    const crossSite = await call(srv, 'POST', '/api/weights', { origin: FRONT, cookie, body: { value: 70 }, site: 'cross-site' });
    assert.equal(crossSite.status, 403);
  } finally {
    await srv.close();
  }
});
