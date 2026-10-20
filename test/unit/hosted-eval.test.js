// The bounded hosted-evaluation harness, offline only: a fake provider,
// synthetic images and a temporary ledger. No network, no paid calls.
// Covers the round-11 gateway fault (loopback fetch captured by an
// environment proxy), the --direct mode, the 6-request/$0.05 total ceiling
// across runs, stop-on-failure, truncation reporting and key-free output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { PLAN, MAX_REQUESTS, loopbackProxied, preflight, runApi, runDirect, ledgerTotals } from '../live/hosted-eval.js';
import { openDatabase } from '../../server/db.js';
import { signUp, startServer } from '../helpers.js';

const FAKE_KEY = 'sk-test-not-real-0000000000';
const KEY_VAR = 'GT_TEST_HOSTED_EVAL_KEY';
process.env[KEY_VAR] = FAKE_KEY;

async function fixtures() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-heval-'));
  const jpg = await sharp({ create: { width: 900, height: 700, channels: 3, background: '#c08040' } }).jpeg().toBuffer();
  for (const k of PLAN) fs.writeFileSync(path.join(dir, `${k}.jpg`), jpg);
  return dir;
}
const content = { visible: 'a plate of food', is_food: true, added_fat_or_sauce_likely: false, items: [{ name: 'banana', match: 'banana', count: 1, grams: 118, grams_from_person: true, kcal_per_100g: 89, protein_per_100g: 1 }] };
function provider({ status = 200, finish = 'stop', calls = [] } = {}) {
  const fn = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization });
    const body = status === 200
      ? { model: 'gpt-4o-mini-2024-07-18', choices: [{ finish_reason: finish, message: { content: finish === 'length' ? '{"visible":"a pl' : JSON.stringify(content) } }], usage: { prompt_tokens: 8800, completion_tokens: 110 } }
      : { error: { code: 'server_error', message: `boom ${FAKE_KEY}` } };
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  fn.calls = calls;
  return fn;
}
const quiet = () => {};

test('loopback proxy detection: names only, NO_PROXY for 127.0.0.1 or * clears it', () => {
  const base = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://user:secret@127.0.0.1:42739' };
  const hit = loopbackProxied(base, []);
  assert.deepEqual(hit, { proxyVar: 'HTTP_PROXY', noProxyVar: null, switch: 'NODE_USE_ENV_PROXY' });
  assert.ok(!JSON.stringify(hit).includes('secret'), 'never the proxy value');
  assert.ok(loopbackProxied({ HTTP_PROXY: 'http://p:1', NODE_OPTIONS: '--use-env-proxy' }, []));
  assert.ok(loopbackProxied({ http_proxy: 'http://p:1' }, ['--use-env-proxy']));
  assert.ok(loopbackProxied({ ...base, NO_PROXY: 'localhost,.internal' }, []), 'localhost alone does not cover 127.0.0.1');
  assert.equal(loopbackProxied({ ...base, NO_PROXY: 'localhost, 127.0.0.1' }, []), null);
  assert.equal(loopbackProxied({ ...base, no_proxy: '*' }, []), null);
  assert.equal(loopbackProxied({ HTTP_PROXY: 'http://p:1' }, []), null, 'Node fetch ignores proxy env unless switched on');
});

test('preflight: confirmation, key variable present (value unread), fixtures; API mode refused behind a loopback-capturing proxy, --direct allowed', async () => {
  const dir = await fixtures();
  const env = { GT_HOSTED_EVAL_CONFIRM: '1', GT_VISION_API_KEY_ENV: KEY_VAR, [KEY_VAR]: 'x' };
  assert.match(preflight({ env: { ...env, GT_HOSTED_EVAL_CONFIRM: '' }, dir }), /GT_HOSTED_EVAL_CONFIRM/);
  assert.match(preflight({ env: { GT_HOSTED_EVAL_CONFIRM: '1', GT_VISION_API_KEY_ENV: 'NOT_SET_ANYWHERE' }, dir }), /must name a variable/);
  assert.match(preflight({ env: { ...env, GT_VISION_API_KEY_ENV: 'lower; rm' }, dir }), /must name a variable/);
  assert.match(preflight({ env, dir: os.tmpdir() }), /fixtures missing/);
  assert.equal(preflight({ env, dir, execArgv: [] }), null);
  const proxied = { ...env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9' };
  assert.match(preflight({ env: proxied, dir, execArgv: [] }), /Refusing API mode.*--direct/);
  assert.equal(preflight({ env: proxied, dir, direct: true, execArgv: [] }), null);
});

test('--direct: the app\'s hosted adapter and budget in-process; usage, latency and finish reason recorded; no key in output', async () => {
  const dir = await fixtures();
  const dbFile = path.join(dir, 'ledger.db');
  const fetchImpl = provider();
  const s = await runDirect({ keyEnv: KEY_VAR, dir, dbFile, fetchImpl, log: quiet });
  assert.equal(s.mode, 'direct-adapter');
  assert.equal(s.requestsThisRun, 6);
  assert.equal(fetchImpl.calls.length, 6, 'one request per fixture, no retries');
  assert.equal(fetchImpl.calls[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(fetchImpl.calls[0].auth, `Bearer ${FAKE_KEY}`, 'adapter reads the named variable itself');
  assert.equal(s.stopped, null);
  const r = s.rows[0];
  assert.equal(r.estimateStatus, 'ok');
  assert.equal(r.httpStatus, 200);
  assert.equal(r.finishReason, 'stop');
  assert.deepEqual(r.usage, { prompt_tokens: 8800, completion_tokens: 110, reasoning_tokens: null });
  assert.ok(Number.isInteger(r.adapterMs) && Number.isInteger(r.headersMs));
  assert.equal(r.spend.status, 'settled');
  assert.equal(r.spend.actual_micro, Math.ceil(8800 * 0.15 + 110 * 0.6));
  assert.equal(s.limits.maxOutputTokens, 700, 'gpt-4o-mini default since the round-16 schema');
  const written = fs.readFileSync(s.file, 'utf8');
  assert.ok(!written.includes(FAKE_KEY) && !written.includes('Bearer') && !written.includes('base64'), 'no key, auth header or image in the report');
  assert.deepEqual(JSON.parse(written).rows.length, 6);
});

test('the 6-request ceiling is TOTAL across runs and modes; a later run sends nothing', async () => {
  const dir = await fixtures();
  const dbFile = path.join(dir, 'ledger.db');
  const first = provider();
  await runDirect({ keyEnv: KEY_VAR, dir, dbFile, fetchImpl: provider({ calls: first.calls }), log: quiet });
  const second = provider();
  const s = await runDirect({ keyEnv: KEY_VAR, dir, dbFile, fetchImpl: second, log: quiet });
  assert.equal(second.calls.length, 0);
  assert.equal(s.requestsThisRun, 0);
  assert.match(s.stopped, /limit reached: 6\/6/);
  // A partly used ledger allows only what remains.
  const dir2 = await fixtures();
  const db2 = path.join(dir2, 'ledger.db');
  const db = openDatabase(db2);
  const ins = db.prepare("INSERT INTO vision_spend (day, user_id, reserved_micro, actual_micro, status, created_at, updated_at) VALUES ('2026-10-10', 1, 1710, 1400, 'settled', 0, 0)");
  for (let i = 0; i < 4; i++) ins.run();
  db.close();
  const third = provider();
  const s3 = await runDirect({ keyEnv: KEY_VAR, dir: dir2, dbFile: db2, fetchImpl: third, log: quiet });
  assert.equal(third.calls.length, MAX_REQUESTS - 4, 'earlier days count toward the total');
  assert.equal(s3.ledgerTotal.requests, 6);
});

test('stops at the first failure without retrying; provider error text (which can echo key fragments) is not kept', async () => {
  const dir = await fixtures();
  const fetchImpl = provider({ status: 500 });
  const s = await runDirect({ keyEnv: KEY_VAR, dir, dbFile: path.join(dir, 'l.db'), fetchImpl, log: quiet });
  assert.equal(fetchImpl.calls.length, 1);
  assert.match(s.stopped, /stopped after banana: provider_error/);
  assert.equal(s.rows[0].providerErrorCode, 'server_error');
  assert.equal(s.rows[0].spend.status, 'unknown', 'outcome unknown: stays counted');
  assert.ok(!fs.readFileSync(s.file, 'utf8').includes(FAKE_KEY));
});

test('an output-cap cut-off is reported as truncated (finish_reason length), not as unreadable', async () => {
  const dir = await fixtures();
  const s = await runDirect({ keyEnv: KEY_VAR, dir, dbFile: path.join(dir, 'l.db'), fetchImpl: provider({ finish: 'length' }), log: quiet });
  assert.equal(s.rows[0].finishReason, 'length');
  assert.equal(s.rows[0].error.code, 'truncated');
  assert.equal(s.rows[0].spend.status, 'settled', 'a truncated answer was still billed');
});

test('test servers ignore an inherited GT_PUBLIC_ORIGIN (ruled out as the gateway cause)', async () => {
  const saved = process.env.GT_PUBLIC_ORIGIN;
  process.env.GT_PUBLIC_ORIGIN = 'https://inherited.example';
  const srv = await startServer();
  try {
    assert.equal(srv.config.publicOrigin, srv.origin);
    assert.equal(srv.config.secureCookies, false);
    const c = await signUp(srv.origin, 'inherit');
    assert.ok(c.userId);
  } finally {
    if (saved === undefined) delete process.env.GT_PUBLIC_ORIGIN;
    else process.env.GT_PUBLIC_ORIGIN = saved;
    await srv.close();
  }
});

// The exact round-11 gateway signature: an env proxy accepts CONNECT to the
// loopback app port ("HTTP/1.1 200 Connection established", 39 bytes), then
// closes; fetch fails with UND_ERR_SOCKET. API mode now records that before
// any paid request (it used to leave "stopped": null).
test('API mode behind a loopback-capturing proxy: recorded as a local transport failure, nothing sent to the provider', async () => {
  const dir = await fixtures();
  const seen = [];
  const proxy = net.createServer((s) => {
    let g = '';
    const onData = (d) => {
      g += d;
      if (!g.includes('\r\n\r\n')) return;
      s.off('data', onData);
      seen.push(g.split('\r\n')[0]);
      s.write('HTTP/1.1 200 Connection established\r\n\r\n');
      s.once('data', () => s.destroy());
    };
    s.on('data', onData);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const script = `
    import { runApi } from ${JSON.stringify(new URL('../live/hosted-eval.js', import.meta.url).href)};
    const s = await runApi({ keyEnv: ${JSON.stringify(KEY_VAR)}, dir: ${JSON.stringify(dir)}, dbFile: ${JSON.stringify(path.join(dir, 'l.db'))}, log: () => {} });
    process.stdout.write(JSON.stringify(s));`;
  const out = await new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { PATH: process.env.PATH, [KEY_VAR]: FAKE_KEY, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`, HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}` },
    });
    let buf = '';
    c.stdout.on('data', (d) => (buf += d));
    c.on('exit', () => resolve(buf));
  });
  proxy.close();
  const s = JSON.parse(out);
  assert.equal(s.mode, 'app-api');
  assert.equal(s.requestsThisRun, 0);
  assert.match(s.stopped, /local loopback HTTP unavailable.*Use --direct/);
  assert.match(s.stopped, /UND_ERR_SOCKET/);
  assert.match(s.stopped, /"bytesRead":39/);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^CONNECT 127\.0\.0\.1:\d+ HTTP\/1\.1$/, 'only the local preflight reached the proxy');
  assert.ok(!out.includes(FAKE_KEY));
  const db = openDatabase(path.join(dir, 'l.db'));
  assert.deepEqual({ ...ledgerTotals(db) }, { attempts: 0, micro: 0 });
  db.close();
});

// Round 17: API mode reserves each request's own worst case (regression for a
// removed helper that would have thrown before the first request).
test('API mode: each request is checked against its own reservation; a full ledger stops before any request', async () => {
  const dir = await fixtures();
  const dbFile = path.join(dir, 'l.db');
  const db = openDatabase(dbFile);
  for (let i = 0; i < MAX_REQUESTS; i++) db.prepare("INSERT INTO vision_spend (day, user_id, reserved_micro, status, created_at, updated_at) VALUES ('2026-01-01', 1, 1, 'released', 0, 0)").run();
  db.close();
  const s = await runApi({ keyEnv: KEY_VAR, dir, dbFile, log: quiet });
  assert.equal(s.requestsThisRun, 0);
  assert.match(s.stopped, /^limit reached: 6\/6 requests, \$0\.000000 of \$0\.05 counted; the next needs up to \$0\.00\d+$/);
});
