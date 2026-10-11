// TLS proxy (ops/tls-proxy.js) on loopback ephemeral ports only, with a
// throwaway self-signed certificate created in the OS temp dir and trusted
// here via `ca` (local test only; never a production or public certificate).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { createProxy, proxyConfig, allowedPath } from '../../ops/tls-proxy.js';
import { freePort, startServer } from '../helpers.js';

const FRONT = 'https://gym-together-review.vercel.app';
const hasOpenssl = spawnSync('openssl', ['version']).status === 0;
let dir;
let cert;
let key;

before(() => {
  if (!hasOpenssl) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-tls-test-'));
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  cert = fs.readFileSync(path.join(dir, 'cert.pem'));
  key = fs.readFileSync(path.join(dir, 'key.pem'));
});
after(() => dir && fs.rmSync(dir, { recursive: true, force: true }));

function request(port, { method = 'GET', path: p, headers = {}, body, tlsOpts = {} }) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', servername: 'localhost', port, method, path: p, headers, ca: cert, ...tlsOpts }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function withProxy(targetPort, opts, fn) {
  const port = await freePort();
  const cfg = { ...proxyConfig({}), host: '127.0.0.1', port, targetPort, ...opts };
  const proxy = createProxy(cfg, { tls: { cert, key }, log: () => {} });
  await proxy.listen();
  try {
    return await fn(port, proxy);
  } finally {
    await proxy.close(1000);
  }
}

// Stub backend recording what reaches it.
async function stub(handler) {
  const seen = [];
  const port = await freePort();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, bytes: Buffer.concat(chunks).length });
      handler(req, res);
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { port, seen, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const skip = !hasOpenssl && 'openssl not available';

test('real isolated app through the proxy: register, cookie, Origin check, no-store', { skip }, async () => {
  const app = await startServer({ env: { GT_PUBLIC_ORIGIN: FRONT } });
  try {
    await withProxy(app.port, {}, async (port) => {
      const hdr = { 'content-type': 'application/json', 'x-gt-request': '1', origin: FRONT, 'sec-fetch-site': 'same-origin' };
      const reg = await request(port, { method: 'POST', path: '/api/auth/register', headers: hdr, body: JSON.stringify({ handle: 'synthetic_tls', password: 'synthetic-password-1' }) });
      assert.equal(reg.status, 201);
      const setCookie = reg.headers['set-cookie'];
      assert.equal(setCookie.length, 1);
      assert.match(setCookie[0], /^__Host-gt_session=[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/, 'Set-Cookie passed through unchanged');
      const cookie = setCookie[0].split(';')[0];
      const me = await request(port, { path: '/api/me', headers: { cookie } });
      assert.equal(me.status, 200);
      assert.equal(me.headers['cache-control'], 'no-store');
      assert.equal(JSON.parse(me.body).user.handle, 'synthetic_tls');
      const wrongOrigin = await request(port, { method: 'POST', path: '/api/weights', headers: { ...hdr, origin: 'https://evil.example', cookie }, body: '{"value":70}' });
      assert.equal(wrongOrigin.status, 403, 'Origin is preserved, so the app still refuses foreign origins');
      const anon = await request(port, { path: '/api/me' });
      assert.equal(anon.status, 401);
    });
  } finally {
    await app.close();
  }
});

test('only /api/* is served; other paths, raw vision and traversal never reach the backend', { skip }, async () => {
  const s = await stub((req, res) => res.end('ok'));
  try {
    await withProxy(s.port, {}, async (port) => {
      for (const p of ['/', '/index.html', '/sw.js', '/v1/chat/completions', '/v1/models', '/health', '/api', '/apix/me',
        '/api/../v1/models', '/api/%2e%2e/v1/models', '/api/..%2fv1/models', '/api/x%00', '/api/a\\b']) {
        const r = await request(port, { path: p });
        assert.equal(r.status, 404, p);
        assert.equal(r.headers['cache-control'], 'no-store');
      }
      // Absolute-form request target cannot redirect the proxy elsewhere.
      const abs = await request(port, { path: 'http://127.0.0.1:3018/v1/models' });
      assert.equal(abs.status, 404);
      assert.equal(s.seen.length, 0, 'nothing reached the backend');
      assert.equal(allowedPath('/api/day?date=2026-10-11'), true);
    });
  } finally {
    await s.close();
  }
});

test('fixed loopback target; Host and forged forwarding headers are not passed on', { skip }, async () => {
  const s = await stub((req, res) => res.end('{}'));
  try {
    await withProxy(s.port, {}, async (port) => {
      await request(port, { path: '/api/health', headers: {
        host: 'evil.example', 'x-forwarded-for': '6.6.6.6', 'x-real-ip': '6.6.6.6', forwarded: 'for=6.6.6.6', 'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'http', 'proxy-authorization': 'x', cookie: 'a=b', origin: FRONT, 'x-gt-request': '1',
      } });
      const h = s.seen[0].headers;
      assert.equal(h.host, `127.0.0.1:${s.port}`);
      for (const k of ['x-forwarded-for', 'x-real-ip', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'proxy-authorization']) assert.equal(h[k], undefined, k);
      assert.equal(h.cookie, 'a=b');
      assert.equal(h.origin, FRONT);
      assert.equal(h['x-gt-request'], '1');
    });
  } finally {
    await s.close();
  }
});

test('no-store forced when missing; set-cookie arrays preserved', { skip }, async () => {
  const s = await stub((req, res) => {
    res.setHeader('set-cookie', ['a=1; HttpOnly', 'b=2; Secure']);
    res.end('{}');
  });
  try {
    await withProxy(s.port, {}, async (port) => {
      const r = await request(port, { path: '/api/x' });
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.deepEqual(r.headers['set-cookie'], ['a=1; HttpOnly', 'b=2; Secure']);
    });
  } finally {
    await s.close();
  }
});

test('oversized bodies are refused (declared and streamed)', { skip }, async () => {
  const s = await stub((req, res) => res.end('{}'));
  try {
    await withProxy(s.port, { maxBodyBytes: 1024 }, async (port) => {
      const declared = await request(port, { method: 'POST', path: '/api/x', headers: { 'content-type': 'application/json', 'content-length': 5000 }, body: 'x'.repeat(5000) });
      assert.equal(declared.status, 413, 'declared oversize refused');
      assert.equal(s.seen.length, 0, 'declared oversize never forwarded');
      const streamed = await new Promise((resolve) => {
        const req = https.request({ host: '127.0.0.1', servername: 'localhost', port, method: 'POST', path: '/api/x', ca: cert, headers: { 'transfer-encoding': 'chunked' } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', () => resolve('reset'));
        for (let i = 0; i < 10; i++) req.write('y'.repeat(500));
        req.end();
      });
      assert.ok(streamed === 413 || streamed === 'reset', `streamed oversize refused (${streamed})`);
      assert.ok(s.seen.every((x) => x.bytes <= 1024), 'no more than the limit reached the backend');
    });
  } finally {
    await s.close();
  }
});

test('backend down → 502 and slow backend → 504, with generic bodies', { skip }, async () => {
  const deadPort = await freePort();
  await withProxy(deadPort, {}, async (port) => {
    const r = await request(port, { path: '/api/me' });
    assert.equal(r.status, 502);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.ok(!/ECONN|127\.0\.0\.1|\d{4,5}/.test(r.body), `no internals in body: ${r.body}`);
  });
  const slow = await stub((req, res) => setTimeout(() => res.end('{}'), 1500));
  try {
    await withProxy(slow.port, { requestTimeoutMs: 300 }, async (port) => {
      const r = await request(port, { path: '/api/slow' });
      assert.equal(r.status, 504);
    });
  } finally {
    await slow.close();
  }
});

test('TLS below 1.2 is refused', { skip }, async () => {
  const s = await stub((req, res) => res.end('{}'));
  try {
    await withProxy(s.port, {}, async (port) => {
      const outcome = await new Promise((resolve) => {
        const sock = tls.connect({ host: '127.0.0.1', port, servername: 'localhost', ca: cert, maxVersion: 'TLSv1.1', minVersion: 'TLSv1' }, () => {
          resolve(`connected ${sock.getProtocol()}`);
          sock.destroy();
        });
        sock.on('error', (e) => resolve(`refused ${e.code || e.message}`));
      });
      assert.match(outcome, /^refused/, outcome);
    });
  } finally {
    await s.close();
  }
});

test('the real entry point serves, reloads on SIGHUP and exits cleanly on SIGTERM', { skip }, async () => {
  const s = await stub((req, res) => res.end('{"ok":true}'));
  const port = await freePort();
  const child = spawn(process.execPath, ['ops/tls-proxy.js'], {
    env: { ...process.env, GT_PROXY_HOST: '127.0.0.1', GT_PROXY_PORT: String(port), GT_PROXY_TARGET_PORT: String(s.port),
      GT_PROXY_CERT: path.join(dir, 'cert.pem'), GT_PROXY_KEY: path.join(dir, 'key.pem') },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no start: ${out}`)), 5000);
      child.stdout.on('data', () => /https:\/\//.test(out) && (clearTimeout(t), resolve()));
    });
    assert.match(out, new RegExp(`https://127\\.0\\.0\\.1:${port}/api/\\* → http://127\\.0\\.0\\.1:${s.port}`));
    assert.equal((await request(port, { path: '/api/health' })).status, 200);
    child.kill('SIGHUP');
    await new Promise((r) => setTimeout(r, 300));
    assert.match(out, /certificate reloaded/);
    assert.equal((await request(port, { path: '/api/health' })).status, 200, 'still serving after reload');
    const code = await new Promise((resolve) => {
      child.on('exit', (c) => resolve(c));
      child.kill('SIGTERM');
    });
    assert.equal(code, 0);
    assert.match(out, /SIGTERM: draining/);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await s.close();
  }
});
