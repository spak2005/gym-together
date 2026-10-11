// Startup key reference to an existing dotenv file, with FAKE files and keys
// only: just the named variable is loaded, unsafe files are refused, the
// file is never changed, and the value never reaches errors, logs or the API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadKeyFromDotenv } from '../../server/key-source.js';
import { freePort } from '../helpers.js';

const FAKE = 'sk-fake-dotenv-value-0123456789';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

function source({ mode = 0o600, dirMode = 0o700, body } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-keysrc-'));
  fs.chmodSync(dir, dirMode);
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, body ?? `# operator-managed\nOTHER_SECRET=do-not-load\nGT_FAKE_OPENAI_KEY="${FAKE}"\nEXPORTED=1\n`, { mode });
  fs.chmodSync(file, mode);
  return { dir, file, hash: () => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}
const leaks = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(!String(e.message).includes(FAKE) && !String(e.stack).includes(FAKE), 'value in error');
    return e.message;
  }
  return null;
};

test('loads ONLY the named key into the given env; the source file is unchanged', () => {
  const s = source();
  const before = s.hash();
  const env = {};
  const r = loadKeyFromDotenv({ file: s.file, name: 'GT_FAKE_OPENAI_KEY', env });
  assert.deepEqual(r, { source: 'dotenv', name: 'GT_FAKE_OPENAI_KEY', file: s.file });
  assert.deepEqual(Object.keys(env), ['GT_FAKE_OPENAI_KEY']);
  assert.equal(env.GT_FAKE_OPENAI_KEY, FAKE);
  assert.ok(!JSON.stringify(r).includes(FAKE));
  assert.equal(s.hash(), before);
  assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(s.dir), ['.env'], 'nothing copied next to it');
});

test('an environment that already has the variable wins; the file is not even opened', () => {
  const env = { GT_FAKE_OPENAI_KEY: 'from-env' };
  assert.deepEqual(loadKeyFromDotenv({ file: '/nonexistent/.env', name: 'GT_FAKE_OPENAI_KEY', env }), { source: 'environment', name: 'GT_FAKE_OPENAI_KEY' });
  assert.equal(env.GT_FAKE_OPENAI_KEY, 'from-env');
});

test('refuses unsafe or unusable sources without revealing contents', () => {
  const name = 'GT_FAKE_OPENAI_KEY';
  for (const [label, s, expect] of [
    ['group-readable', source({ mode: 0o640 }), /group\/others/],
    ['world-readable', source({ mode: 0o644 }), /group\/others/],
    ['group-writable dir', source({ dirMode: 0o770 }), /directory .* must be private/],
    ['key missing', source({ body: 'OTHER=1\n' }), /GT_FAKE_OPENAI_KEY is not set/],
    ['key empty', source({ body: 'GT_FAKE_OPENAI_KEY=\n' }), /is not set/],
  ]) {
    const env = {};
    const msg = leaks(() => loadKeyFromDotenv({ file: s.file, name, env }));
    assert.match(msg || '', expect, label);
    assert.deepEqual(env, {}, `${label}: nothing loaded`);
  }
  const s = source();
  const link = path.join(s.dir, 'link.env');
  fs.symlinkSync(s.file, link);
  assert.match(leaks(() => loadKeyFromDotenv({ file: link, name, env: {} })), /not a symlink/);
  assert.match(leaks(() => loadKeyFromDotenv({ file: s.dir, name, env: {} })), /regular file/);
  assert.match(leaks(() => loadKeyFromDotenv({ file: 'relative/.env', name, env: {} })), /absolute path/);
  assert.match(leaks(() => loadKeyFromDotenv({ file: s.file, name, env: {}, uid: 4242 })), /owned by the service user/);
  assert.match(leaks(() => loadKeyFromDotenv({ file: s.file, name: 'bad name', env: {} })), /variable name/);
  assert.match(leaks(() => loadKeyFromDotenv({ file: '/nonexistent/.env', name, env: {} })), /not accessible/);
});

// The real launcher (scripts/run.sh → server/index.js) with a private env
// file that holds only the PATH and NAME, as in production.
async function launch(extraEnv, keyFile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-launch-'));
  const port = await freePort();
  const envFile = path.join(dir, 'gym-together.env');
  fs.writeFileSync(envFile, [
    `GT_RUNTIME_DIR=${dir}/runtime`, `GT_PORT=${port}`, 'GT_VISION_PROVIDER=openai', 'GT_VISION_BASE_URL=https://api.example.invalid/v1',
    'GT_VISION_MODEL=gpt-4o-mini', 'GT_VISION_API_KEY_ENV=GT_FAKE_OPENAI_KEY', `GT_VISION_API_KEY_DOTENV=${keyFile}`,
    'GT_VISION_DAILY_BUDGET_USD=0.10', 'GT_VISION_PER_USER_DAILY=10', "GT_VISION_LABEL='OpenAI gpt-4o-mini'", ...extraEnv, '',
  ].join('\n'), { mode: 0o600 });
  const child = spawn('bash', [path.join(ROOT, 'scripts/run.sh')], { env: { PATH: process.env.PATH, HOME: process.env.HOME, GT_ENV_FILE: envFile, NODE_ENV: 'production' } });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  const ready = new Promise((r) => {
    const t = setInterval(() => out.includes('listening on') && (clearInterval(t), r('listening')), 50);
    exited.then(() => (clearInterval(t), r('exited')));
  });
  const state = await Promise.race([ready, new Promise((r) => setTimeout(() => r('timeout'), 15000))]);
  return { child, port, state, out: () => out, exited, dir };
}

test('launcher: starts from a dotenv reference, logs names only, never the value (logs, /api/me, runtime files)', async () => {
  const s = source();
  const before = s.hash();
  const app = await launch([], s.file);
  try {
    assert.equal(app.state, 'listening', app.out());
    const me = await fetch(`http://127.0.0.1:${app.port}/api/me`);
    assert.equal(me.status, 401);
    const health = await (await fetch(`http://127.0.0.1:${app.port}/api/health`)).text();
    assert.match(app.out(), /hosted provider gpt-4o-mini: key from dotenv \(GT_FAKE_OPENAI_KEY\), app budget \$0\.1\/day, 10 estimates\/person\/day/);
    assert.ok(!app.out().includes(FAKE) && !health.includes(FAKE));
  } finally {
    app.child.kill('SIGTERM');
    await app.exited;
  }
  const stored = fs.readdirSync(path.join(app.dir, 'runtime'), { recursive: true }).filter((f) => fs.statSync(path.join(app.dir, 'runtime', f)).isFile());
  for (const f of stored) assert.ok(!fs.readFileSync(path.join(app.dir, 'runtime', f)).includes(FAKE), `value persisted in ${f}`);
  assert.equal(s.hash(), before, 'source unchanged');
});

test('launcher: an unsafe source or a leftover local key file stops startup (supervisor sees a failure), without the value', async () => {
  const unsafe = source({ mode: 0o644 });
  const a = await launch([], unsafe.file);
  assert.equal(a.state, 'exited');
  assert.notEqual(await a.exited, 0);
  assert.match(a.out(), /must not be readable or writable by group\/others/);
  assert.ok(!a.out().includes(FAKE));
  const b = await launch(['GT_VISION_API_KEY_FILE=runtime/vision/api-key'], source().file);
  assert.equal(b.state, 'exited');
  assert.match(b.out(), /not both/);
  assert.ok(!b.out().includes(FAKE));
});
