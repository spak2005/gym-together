// Static shell, security headers, cache rules and runtime-directory privacy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { signUp, startServer } from '../helpers.js';

test('shell is served with strict security headers and revalidation', async () => {
  const srv = await startServer();
  try {
    const r = await fetch(srv.origin + '/');
    assert.equal(r.status, 200);
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.ok(!/unsafe-inline|unsafe-eval|https?:\/\//.test(csp), 'no inline/eval/external sources');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(r.headers.get('cache-control'), 'no-cache');
    const html = await r.text();
    assert.ok(!/https?:\/\/(?!www\.w3\.org)/.test(html), 'no external asset URLs in shell');
    const m = await fetch(srv.origin + '/manifest.webmanifest');
    assert.match(m.headers.get('content-type'), /application\/manifest\+json/);
    const manifest = await m.json();
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/#/today');
    assert.ok(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
    for (const icon of manifest.icons) assert.equal((await fetch(srv.origin + icon.src)).status, 200);
    const sw = await fetch(srv.origin + '/sw.js');
    assert.equal(sw.status, 200);
    assert.match(sw.headers.get('content-type'), /javascript/);
    assert.equal((await fetch(srv.origin + '/', { method: 'HEAD' })).status, 200);
  } finally {
    await srv.close();
  }
});

test('frontend sources reference no external origins', () => {
  const pub = path.resolve('public');
  const files = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))));
  walk(pub);
  for (const f of files.filter((x) => /\.(js|css|html|webmanifest)$/.test(x))) {
    const text = fs.readFileSync(f, 'utf8');
    // Only user-clickable citation links in settings are allowed (never fetched).
    const urls = [...text.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((m) => m[0]).filter((u) => !u.startsWith('http://www.w3.org/'));
    if (f.endsWith(path.join('views', 'settings.js'))) {
      assert.ok(urls.every((u) => /pubmed|fao\.org|nhs\.uk|springer/.test(u)), urls.join());
    } else assert.deepEqual(urls, [], f);
  }
});

test('runtime directory, database and traversal paths are never served', async () => {
  const srv = await startServer();
  try {
    await signUp(srv.origin, 'static');
    for (const p of ['/runtime/gym-together.sqlite', '/gym-together.sqlite', '/../runtime/gym-together.sqlite', '/%2e%2e/runtime/gym-together.sqlite',
      '/%2e%2e%2fserver%2fconfig.js', '/secrets/vapid.json', '/../server/app.js', '/js/../../server/app.js', '/package.json', '/.gitignore']) {
      const r = await fetch(srv.origin + p);
      assert.equal(r.status, 404, p);
    }
    // fetch() normalizes dot segments client-side, so also send raw request targets.
    for (const raw of ['/../runtime/gym-together.sqlite', '/..%2fruntime%2fgym-together.sqlite', '/js/..%2f..%2fserver%2fapp.js', '/%00/etc/passwd']) {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: srv.port, path: raw, method: 'GET' }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      });
      assert.ok(status === 404 || status === 400, `${raw} -> ${status}`);
    }
  } finally {
    await srv.close();
  }
});

test('API responses are no-store; unknown routes and wrong methods are JSON errors', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'nostore');
    for (const p of ['/api/me', '/api/day', '/api/trends', '/api/buddies', '/api/notifications']) {
      const r = await c.get(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get('cache-control'), 'no-store', p);
    }
    const unauth = await fetch(srv.origin + '/api/day');
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('cache-control'), 'no-store');
    assert.equal((await c.get('/api/nope')).status, 404);
    assert.equal((await c.req('PUT', '/api/day', {})).status, 405);
  } finally {
    await srv.close();
  }
});

test('runtime secrets are created with private file modes', async () => {
  const srv = await startServer();
  try {
    const mode = (p) => fs.statSync(p).mode & 0o777;
    assert.equal(mode(srv.config.runtimeDir), 0o700);
    assert.equal(mode(srv.config.secretDir), 0o700);
    assert.equal(mode(path.join(srv.config.secretDir, 'vapid.json')), 0o600);
  } finally {
    await srv.close();
  }
});
