// The production verification harness, run offline against a local app with
// a FAKE provider and synthetic images: exact request counting, the separate
// 6-request total, stop on failure, refusal when hosted is not active, the
// restart persistence check, and no secrets in its report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PLAN, afterRestart, checkOrigin, openLedger, requestWorstMicro, runVerify } from '../live/production-verify.js';
import { loadConfig } from '../../server/config.js';
import { openDatabase } from '../../server/db.js';
import { hostedBudget } from '../../server/app.js';
import { createVision } from '../../server/vision.js';
import { startServer, testDir } from '../helpers.js';

process.env.GT_TEST_VERIFY_FAKE_KEY = 'sk-fake-verify-key-000000000';
const ENV = {
  GT_VISION_PROVIDER: 'openai', GT_VISION_BASE_URL: 'https://api.example.invalid/v1', GT_VISION_MODEL: 'gpt-4o-mini',
  GT_VISION_API_KEY_ENV: 'GT_TEST_VERIFY_FAKE_KEY', GT_VISION_TIMEOUT_MS: '2000', GT_VISION_LABEL: 'OpenAI gpt-4o-mini',
  GT_VISION_DAILY_BUDGET_USD: '0.10', GT_VISION_PER_USER_DAILY: '10',
};
const content = { visible: 'egg and fries', is_food: true, added_fat_or_sauce_likely: false, items: [
  { name: 'fried egg', match: 'fried_egg', count: 1, grams: 46, grams_from_person: true, kcal_per_100g: 196, protein_per_100g: 14 },
  { name: 'french fries', match: 'french_fries', count: 0, grams: 120, grams_from_person: true, kcal_per_100g: 312, protein_per_100g: 3 }] };
function provider(model = 'gpt-4o-mini-2024-07-18') {
  const fn = async (url, init) => {
    fn.calls++;
    fn.notes.push(JSON.parse(init.body).messages[1].content[0].text);
    if (fn.fail) return new Response('{"error":{"code":"server_error"}}', { status: 500 });
    return new Response(JSON.stringify({ model, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 8900, completion_tokens: 150 } }), { status: 200 });
  };
  fn.calls = 0;
  fn.notes = [];
  return fn;
}
async function boot(dbFile, fake, dir, env = ENV) {
  const db = openDatabase(dbFile);
  const v = loadConfig(env).vision;
  const vision = env.GT_VISION_PROVIDER === 'openai' ? createVision({ vision: v }, { budget: hostedBudget(db, v), fetchImpl: fake }) : undefined;
  const srv = await startServer({ env, db, vision, dir });
  return { srv, db, async close() { await srv.close({ keep: true }); db.close(); } };
}
async function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pverify-'));
  const jpg = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#b07030' } }).jpeg().toBuffer();
  for (const { key } of PLAN) fs.writeFileSync(path.join(dir, `${key}.jpg`), jpg);
  // These offline runs use the gpt-4o-mini profile and the default $0.05 total.
  return { dir, dbFile: path.join(dir, 'verify.db'), stateFile: path.join(dir, 'state.json'), model: 'gpt-4o-mini' };
}
const quiet = () => {};

test('origin must be an exact https origin (loopback only for these offline tests)', () => {
  assert.equal(checkOrigin('https://gym.example.vercel.app/'), 'https://gym.example.vercel.app');
  for (const bad of ['http://gym.example', 'https://gym.example/path', 'https://u:p@gym.example', 'not a url', 'http://127.0.0.1:3017']) assert.equal(checkOrigin(bad), null, bad);
  assert.equal(checkOrigin('http://127.0.0.1:3017', { allowLoopback: true }), 'http://127.0.0.1:3017');
});

test('full-app run: mixed meal first, exact request count, logged then deleted, 6-request total across runs, restart persistence', async () => {
  const w = await workspace();
  const appDir = testDir();
  const appDb = path.join(appDir, 'app.sqlite');
  const fake = provider();
  let app = await boot(appDb, fake, appDir);
  let afterR2;
  try {
    const r1 = await runVerify({ origin: app.srv.origin, ...w, max: 2, pollMs: 20, log: quiet });
    assert.equal(r1.stopped, null, r1.stopped);
    assert.equal(r1.checks.startUrl, '/#/log');
    assert.deepEqual([r1.checks.vision.available, r1.checks.vision.label], [true, 'OpenAI gpt-4o-mini']);
    assert.equal(fake.calls, 2);
    assert.equal(r1.requestsThisRun, 2);
    assert.equal(r1.checks.serverCountedThisRun, 2, 'the server counted exactly the requests the harness made');
    assert.equal(r1.rows[0].case, 'egg_fries');
    assert.equal(r1.rows[0].outcome, 'ok');
    assert.deepEqual(r1.rows[0].items.map((i) => i.grams), [46, 120]);
    assert.ok(r1.rows[0].logged && r1.rows[0].deleted);
    assert.ok(Number.isInteger(r1.rows[0].endToEndMs) && Number.isInteger(r1.rows[0].uploadMs) && r1.rows[0].polls >= 0);
    const state = JSON.parse(fs.readFileSync(w.stateFile, 'utf8'));
    assert.equal(fs.statSync(w.stateFile).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(r1).includes(state.cookie.split('=')[1]), 'no session cookie in the report');
    assert.ok(!JSON.stringify(r1).includes('sk-fake'));

    const r2 = await runVerify({ origin: app.srv.origin, ...w, max: 6, pollMs: 20, log: quiet });
    assert.equal(r2.requestsThisRun, 4, 'only what remains of the 6');
    assert.match(r2.stopped, /limit reached: 6\/6/);
    afterR2 = fs.readFileSync(w.stateFile, 'utf8'); // this account used 4 today
    const r3 = await runVerify({ origin: app.srv.origin, ...w, max: 3, pollMs: 20, log: quiet });
    assert.equal(r3.requestsThisRun, 0);
    assert.equal(fake.calls, 6);
  } finally {
    await app.close();
  }
  // Restart the app on the same database, then the persistence check.
  app = await boot(appDb, fake, appDir);
  try {
    const state = JSON.parse(afterR2);
    state.origin = app.srv.origin; // new port for this offline test only
    fs.writeFileSync(w.stateFile, JSON.stringify(state), { mode: 0o600 });
    const out = await afterRestart({ stateFile: w.stateFile });
    assert.equal(out.status, 200);
    assert.equal(out.persisted, true);
    assert.equal(out.estimatesLeftBefore, 6);
    assert.equal(out.estimatesLeftNow, 6, 'the run-2 account still has 10 - 4 left after the restart');
    assert.ok(!fs.existsSync(w.stateFile), 'session state removed afterwards');
  } finally {
    await app.close();
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('stops at the first failure; refuses before any request when the hosted provider is not active', async () => {
  const w = await workspace();
  const fake = provider();
  fake.fail = true;
  const appDir = testDir();
  let app = await boot(path.join(appDir, 'a.sqlite'), fake, appDir);
  try {
    const r = await runVerify({ origin: app.srv.origin, ...w, max: 3, pollMs: 20, log: quiet });
    assert.equal(fake.calls, 1);
    assert.equal(r.requestsThisRun, 1);
    assert.match(r.stopped, /stopped after egg_fries: failed/);
  } finally {
    await app.close();
  }
  const w2 = await workspace();
  app = await boot(path.join(appDir, 'b.sqlite'), fake, appDir, {});
  try {
    const r = await runVerify({ origin: app.srv.origin, ...w2, max: 3, pollMs: 20, log: quiet });
    assert.match(r.stopped, /refused: hosted provider gpt-4o-mini is not active/);
    assert.equal(r.requestsThisRun, 0);
    assert.equal(r.ledgerTotal, 0);
  } finally {
    await app.close();
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('release model: each request counted at its own gpt-6.1-sol worst case; the $0.05 default is not raised silently; the description case is sent as notes', async () => {
  const w = await workspace();
  const dir = testDir();
  const env = { ...ENV, GT_VISION_MODEL: 'gpt-6.1-sol', GT_VISION_LABEL: 'OpenAI gpt-6.1-sol', GT_VISION_DAILY_BUDGET_USD: '0.10' };
  const fake = provider('gpt-6.1-sol');
  // Three rows recorded before this round (gpt-4o-mini, no stored worst case).
  const l = openLedger(w.dbFile);
  for (let i = 0; i < 3; i++) l.prepare("INSERT INTO verify_requests (at, origin, case_key, outcome) VALUES ('2026-10-11', 'x', 'legacy', 'ok')").run();
  l.close();
  const app = await boot(path.join(dir, 'a.sqlite'), fake, dir, env);
  try {
    const worst = requestWorstMicro('gpt-6.1-sol', { description: '', portion: 'one fried egg (about 46 g) and about 120 g of fries' });
    assert.ok(worst > 40_000 && worst < 50_000, String(worst));
    const refused = await runVerify({ origin: app.srv.origin, ...w, model: 'gpt-6.1-sol', max: 2, pollMs: 20, log: quiet });
    assert.equal(fake.calls, 0);
    assert.match(refused.stopped, /limit reached: 3\/6 .* of \$0\.05/);
    // With an explicit $0.10 the two release cases fit: photo only, then photo + description.
    const r = await runVerify({ origin: app.srv.origin, ...w, model: 'gpt-6.1-sol', maxUsd: 0.1, max: 2, pollMs: 20, log: quiet });
    assert.equal(r.stopped, null, r.stopped);
    assert.equal(fake.calls, 2);
    assert.deepEqual(r.rows.map((x) => [x.case, x.description, x.model]), [['egg_fries', null, 'gpt-6.1-sol'], ['egg_fries', PLAN[1].description, 'gpt-6.1-sol']]);
    assert.match(fake.notes[1], /<person_notes>\{"description":"Fried egg and salted fries; both fried in about 1 tbsp of sunflower oil\.","portion":/);
    const rows = openLedger(w.dbFile).prepare('SELECT case_key, worst_micro FROM verify_requests ORDER BY id').all().map((x) => ({ ...x }));
    assert.deepEqual(rows.slice(3).map((x) => x.case_key), ['egg_fries', 'egg_fries+text']);
    assert.ok(rows.slice(3).every((x) => x.worst_micro > 40_000));
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
