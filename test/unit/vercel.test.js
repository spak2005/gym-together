// Vercel bundle: static shell + /api rewrite to the durable backend, no
// caching of private responses, same security headers as the Node server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { backendOrigin, vercelConfig } from '../../scripts/build-vercel.js';
import { CSP } from '../../server/http.js';

test('backend origin must be a bare https origin', () => {
  assert.equal(backendOrigin('https://backend.example.com'), 'https://backend.example.com');
  assert.equal(backendOrigin('https://backend.example.com/'), 'https://backend.example.com');
  for (const bad of ['http://backend.example.com', 'https://backend.example.com/api', 'https://u:p@backend.example.com', 'https://b.example.com/?x=1', '', 'not a url']) {
    assert.throws(() => backendOrigin(bad), undefined, bad);
  }
});

test('vercel.json proxies /api without caching and serves the shell with the server’s security headers', () => {
  const c = vercelConfig('https://backend.example.com');
  assert.deepEqual(c.rewrites, [{ source: '/api/:path*', destination: 'https://backend.example.com/api/:path*' }]);
  const api = c.headers.find((h) => h.source === '/api/(.*)').headers;
  const get = (list, k) => list.find((h) => h.key === k)?.value;
  assert.equal(get(api, 'x-vercel-enable-rewrite-caching'), '0');
  for (const k of ['Cache-Control', 'CDN-Cache-Control', 'Vercel-CDN-Cache-Control']) assert.equal(get(api, k), 'no-store', k);
  const shell = c.headers.find((h) => h.source === '/((?!api/).*)').headers;
  assert.equal(get(shell, 'Content-Security-Policy'), CSP);
  assert.equal(get(shell, 'X-Frame-Options'), 'DENY');
  assert.equal(get(shell, 'Cache-Control'), 'no-cache');
  assert.ok(!new RegExp(`^${'/((?!api/).*)'}$`).test('/api/me'), 'shell rule does not touch /api');
  assert.equal(c.framework, null);
  // Preview feedback toolbar off (its injected vercel.live script would be blocked by the CSP).
  assert.deepEqual(c.env, { VERCEL_PREVIEW_FEEDBACK_ENABLED: '0' });
  assert.deepEqual(c.build, { env: { VERCEL_PREVIEW_FEEDBACK_ENABLED: '0' } });
  assert.ok(!/vercel\.live/.test(CSP), 'CSP is not weakened for the toolbar');
  assert.equal(c.outputDirectory, 'public');
});

test('build writes a bundle with the public shell only, and no runtime secrets', () => {
  const r = spawnSync(process.execPath, ['scripts/build-vercel.js'], { env: { ...process.env, GT_BACKEND_ORIGIN: 'https://backend.example.com' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = path.resolve('dist/vercel');
  const cfg = JSON.parse(fs.readFileSync(path.join(out, 'vercel.json'), 'utf8'));
  assert.equal(cfg.rewrites[0].destination, 'https://backend.example.com/api/:path*');
  assert.equal(cfg.env.VERCEL_PREVIEW_FEEDBACK_ENABLED, '0');
  assert.equal(cfg.build.env.VERCEL_PREVIEW_FEEDBACK_ENABLED, '0');
  const envValues = JSON.stringify([cfg.env, cfg.build.env]);
  assert.ok(!/key|secret|token|password/i.test(envValues), 'only the non-secret toolbar flag is in env');
  for (const f of ['index.html', 'sw.js', 'manifest.webmanifest', 'app.css', 'js/app.js', 'icons/icon-192.png']) {
    assert.ok(fs.existsSync(path.join(out, 'public', f)), f);
  }
  const files = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))));
  walk(out);
  assert.ok(!files.some((f) => /runtime|\.sqlite|vapid|api-key|\.env/.test(path.relative(out, f))), 'no runtime files');
  const secrets = ['runtime/vision/api-key', 'runtime/secrets/vapid.json'].filter((p) => fs.existsSync(p)).map((p) => fs.readFileSync(p, 'utf8').trim()).filter((s) => s.length > 16);
  for (const f of files) {
    const text = fs.readFileSync(f).toString('latin1');
    for (const s of secrets) assert.ok(!text.includes(s), `secret material in ${f}`);
  }
  const insecure = spawnSync(process.execPath, ['scripts/build-vercel.js'], { env: { ...process.env, GT_BACKEND_ORIGIN: 'http://insecure.example.com' } });
  assert.equal(insecure.status, 1, 'an http:// backend is refused');
});
