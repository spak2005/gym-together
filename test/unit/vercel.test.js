// Vercel bundle: static shell + /api rewrite to the durable backend, no
// caching of private responses, same security headers as the Node server.
// Tests build ONLY into temp directories: the real deploy bundle in
// dist/vercel must never be modified by a test run (round-7 regression).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { backendOrigin, outputDir, vercelConfig } from '../../scripts/build-vercel.js';
import { CSP } from '../../server/http.js';

const REAL = path.resolve('dist/vercel');

// Hash of every file (path + bytes) in a directory; null when absent.
function treeHash(dir) {
  if (!fs.existsSync(dir)) return null;
  const h = crypto.createHash('sha256');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).forEach((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else h.update(path.relative(dir, p)).update('\0').update(fs.readFileSync(p));
  });
  walk(dir);
  return h.digest('hex');
}

const realBefore = treeHash(REAL);
const temps = [];
function tempOut() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-vercel-test-'));
  temps.push(d);
  return path.join(d, 'bundle');
}
function build(origin, out) {
  return spawnSync(process.execPath, ['scripts/build-vercel.js'], { env: { ...process.env, GT_BACKEND_ORIGIN: origin, GT_VERCEL_OUT: out }, encoding: 'utf8' });
}

after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

test('backend origin must be a bare https origin', () => {
  assert.equal(backendOrigin('https://backend.example.com'), 'https://backend.example.com');
  assert.equal(backendOrigin('https://backend.example.com/'), 'https://backend.example.com');
  for (const bad of ['http://backend.example.com', 'https://backend.example.com/api', 'https://u:p@backend.example.com', 'https://b.example.com/?x=1', '', 'not a url']) {
    assert.throws(() => backendOrigin(bad), undefined, bad);
  }
});

test('output override is limited to dist/ or the OS temp dir (it is deleted before writing)', () => {
  assert.equal(outputDir({}), REAL);
  assert.equal(outputDir({ GT_VERCEL_OUT: path.join(os.tmpdir(), 'x', 'bundle') }), path.join(os.tmpdir(), 'x', 'bundle'));
  for (const bad of ['/', os.homedir(), path.resolve('.'), path.resolve('public'), path.resolve('runtime')]) {
    assert.throws(() => outputDir({ GT_VERCEL_OUT: bad }), /inside dist\/ or the OS temp/, bad);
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
  assert.equal(c.outputDirectory, 'public');
  // The legacy env/build.env toolbar flag was empirically ineffective and is removed;
  // the CSP stays strict (no vercel.live) so any injected toolbar script is blocked.
  assert.equal(c.env, undefined);
  assert.equal(c.build, undefined);
  assert.ok(!/vercel\.live/.test(CSP), 'CSP is not weakened for the toolbar');
});

test('build writes a bundle with the public shell only and no runtime secrets — into a temp dir', () => {
  const out = tempOut();
  const r = build('https://backend.example.com', out);
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(fs.readFileSync(path.join(out, 'vercel.json'), 'utf8'));
  assert.equal(cfg.rewrites[0].destination, 'https://backend.example.com/api/:path*');
  assert.equal(cfg.env, undefined);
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
  assert.equal(build('http://insecure.example.com', tempOut()).status, 1, 'an http:// backend is refused');
  assert.equal(build('https://backend.example.com', path.resolve('public')).status, 1, 'an unsafe output dir is refused');
});

test('regression: running these tests leaves the real dist/vercel bundle byte-for-byte unchanged', () => {
  assert.equal(treeHash(REAL), realBefore, 'dist/vercel was modified by a test');
});
