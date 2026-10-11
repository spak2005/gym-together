// GT_ADDITIONAL_PUBLIC_ORIGINS: an exact, additive allowlist so an updated
// review deployment can coexist with the original one. The canonical origin
// keeps working, cookies stay __Host-/Secure, and nothing else is accepted:
// no wildcards, no reflected origins, no look-alike hosts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, exactOrigin } from '../../server/config.js';
import { startServer } from '../helpers.js';

const CANONICAL = 'https://gym-original-synthetic.vercel.app';
const ADDED = 'https://gym-updated-synthetic.vercel.app';

async function call(srv, method, p, { origin, cookie, body, site = 'same-origin' } = {}) {
  const headers = { 'x-gt-request': '1', 'sec-fetch-site': site };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  if (body) headers['content-type'] = 'application/json';
  return fetch(srv.origin + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

test('exact origins only: wildcards, paths, credentials, plain http and junk refuse to start', () => {
  assert.equal(exactOrigin('https://a.example.com/'), 'https://a.example.com');
  for (const bad of ['https://*.vercel.app', '*', 'null', 'http://evil.example', 'https://a.example.com/path',
    'https://user:pw@a.example.com', 'https://a.example.com?x=1', 'https://A.example.com', 'javascript:alert(1)', 'a.example.com']) {
    assert.throws(() => exactOrigin(bad), /origin/i, bad);
    assert.throws(() => loadConfig({ GT_PUBLIC_ORIGIN: CANONICAL, GT_ADDITIONAL_PUBLIC_ORIGINS: `${ADDED},${bad}` }), /origin/i, bad);
  }
  const cfg = loadConfig({ GT_PUBLIC_ORIGIN: CANONICAL, GT_HOST: '127.0.0.1', GT_ADDITIONAL_PUBLIC_ORIGINS: ` ${ADDED} ` });
  assert.ok(cfg.allowedOrigins.has(CANONICAL), 'canonical origin preserved');
  assert.ok(cfg.allowedOrigins.has(ADDED));
  assert.equal(cfg.secureCookies, true);
  assert.equal(loadConfig({ GT_PUBLIC_ORIGIN: CANONICAL }).allowedOrigins.has(ADDED), false, 'off unless configured');
});

test('both review origins work with __Host- cookies; other origins and cross-site requests are refused', async () => {
  const srv = await startServer({ env: { GT_PUBLIC_ORIGIN: CANONICAL, GT_ADDITIONAL_PUBLIC_ORIGINS: ADDED } });
  try {
    const cookies = {};
    for (const [origin, handle] of [[CANONICAL, 'synthetic_orig'], [ADDED, 'synthetic_added']]) {
      const reg = await call(srv, 'POST', '/api/auth/register', { origin, body: { handle, password: 'synthetic-password-1' } });
      assert.equal(reg.status, 201, origin);
      const set = reg.headers.get('set-cookie');
      assert.match(set, /^__Host-gt_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
      cookies[origin] = set.split(';')[0];
      const write = await call(srv, 'POST', '/api/weights', { origin, cookie: cookies[origin], body: { value: 70 } });
      assert.notEqual(write.status, 403, `${origin} may write`);
    }
    // Each session only ever sees its own account.
    const me = await (await call(srv, 'GET', '/api/me', { cookie: cookies[ADDED] })).json();
    assert.equal(me.user.handle, 'synthetic_added');

    for (const origin of ['https://gym-other-synthetic.vercel.app', 'https://gym-updated-synthetic.vercel.app.evil.example',
      'https://evil.example', 'null', `${ADDED}:444`, ADDED.replace('https', 'http')]) {
      const res = await call(srv, 'POST', '/api/weights', { origin, cookie: cookies[ADDED], body: { value: 71 } });
      assert.equal(res.status, 403, origin);
      assert.equal(res.headers.get('access-control-allow-origin'), null, 'never reflected');
    }
    const crossSite = await call(srv, 'POST', '/api/weights', { origin: ADDED, cookie: cookies[ADDED], body: { value: 71 }, site: 'cross-site' });
    assert.equal(crossSite.status, 403);
    const noHeader = await fetch(srv.origin + '/api/weights', { method: 'POST', headers: { origin: ADDED, cookie: cookies[ADDED], 'content-type': 'application/json' }, body: '{"value":71}' });
    assert.equal(noHeader.status, 403, 'request header still required');
    const pre = await fetch(srv.origin + '/api/weights', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
  } finally {
    await srv.close();
  }
});
