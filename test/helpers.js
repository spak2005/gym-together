// Test harness: every test server gets its own throwaway runtime directory
// under runtime/test/ (never the production database), synthetic users only,
// and a mock push transport unless a test supplies its own.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function testDir() {
  const dir = path.join(ROOT, 'runtime', 'test', `t-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

export function mockTransport(responder = () => ({ status: 201 })) {
  const calls = [];
  const fn = async (sub, payload) => {
    calls.push({ endpoint: sub.endpoint, payload });
    return responder(sub, payload, calls.length);
  };
  fn.calls = calls;
  return fn;
}

export async function startServer({ env = {}, dir = testDir(), port, ...deps } = {}) {
  port ??= await freePort();
  const config = loadConfig({ GT_RUNTIME_DIR: dir, GT_PORT: String(port), GT_PUSH_GRACE_SECONDS: '0', ...env });
  const transport = deps.transport ?? mockTransport();
  const app = createApp(config, { startBackground: false, log: () => {}, ...deps, transport });
  await app.listen(port, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  return {
    app, dir, port, origin, config, transport,
    async close({ keep = false } = {}) {
      await app.close();
      if (!keep) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Minimal cookie-aware client acting like one browser.
export class Client {
  constructor(origin) {
    this.origin = origin;
    this.cookie = '';
  }
  async req(method, p, body, { headers = {}, raw = false } = {}) {
    const h = { 'x-gt-request': '1', origin: this.origin, ...headers };
    if (this.cookie) h.cookie = this.cookie;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      h['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.origin + p, { method, headers: h, body: payload, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) {
      const [pair] = set.split(';');
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    if (raw) return res;
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  get(p, o) { return this.req('GET', p, undefined, o); }
  post(p, b, o) { return this.req('POST', p, b ?? {}, o); }
  put(p, b, o) { return this.req('PUT', p, b, o); }
  patch(p, b, o) { return this.req('PATCH', p, b, o); }
  del(p, o) { return this.req('DELETE', p, undefined, o); }
}

let seq = 0;
export async function signUp(origin, label = 'user', profile = {}) {
  const c = new Client(origin);
  const handle = `synthetic_${label}_${++seq}`.slice(0, 24);
  const r = await c.post('/api/auth/register', { handle, password: 'synthetic-password-1' });
  if (r.status !== 201) throw new Error(`register failed ${r.status} ${JSON.stringify(r.body)}`);
  c.handle = handle;
  c.userId = r.body.user.id;
  if (profile !== null) {
    const p = await c.put('/api/profile', {
      displayName: `Synthetic ${label}`,
      units: 'metric',
      timezone: 'UTC',
      objective: 'maintain',
      method: 'manual',
      targets: { kcalLow: 2000, kcalHigh: 2200, proteinG: 100 },
      ...profile,
    });
    if (p.status !== 200) throw new Error(`profile failed ${p.status} ${JSON.stringify(p.body)}`);
  }
  return c;
}

// Links two clients as buddies through a real invite.
export async function link(a, b) {
  const inv = await a.post('/api/invites');
  const r = await b.post('/api/invites/redeem', { token: inv.body.invite.token });
  if (r.status !== 201) throw new Error(`redeem failed ${r.status}`);
  return r.body.linkId;
}

export const FAKE_SUB = (n = 1, host = 'fcm.googleapis.com') => ({
  endpoint: `https://${host}/fcm/send/synthetic-endpoint-${n}-${crypto.randomBytes(6).toString('hex')}`,
  keys: {
    p256dh: Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]).toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url'),
  },
});

let reqSeq = 0;
export const rid = () => `req-${Date.now()}-${++reqSeq}`;
