// The whole app with the hosted adapter and a FAKE provider (no network, no
// paid calls), as configured for release ($0.10/day, 10 estimates/person/day):
// the browser's async start + polling, a clarification, a provider error with
// manual logging still working, cancellation, both caps, and the caps and
// counts surviving a restart on the same database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../../server/config.js';
import { openDatabase } from '../../server/db.js';
import { hostedBudget } from '../../server/app.js';
import { createVision } from '../../server/vision.js';
import { signUp, startServer, testDir } from '../helpers.js';

process.env.GT_TEST_APP_FAKE_KEY = 'sk-fake-app-key-0000000000';
const ENV = {
  GT_VISION_PROVIDER: 'openai', GT_VISION_BASE_URL: 'https://api.example.invalid/v1', GT_VISION_MODEL: 'gpt-4o-mini',
  GT_VISION_API_KEY_ENV: 'GT_TEST_APP_FAKE_KEY', GT_VISION_TIMEOUT_MS: '2000', GT_VISION_LABEL: 'OpenAI gpt-4o-mini',
  GT_VISION_DAILY_BUDGET_USD: '0.10', GT_VISION_PER_USER_DAILY: '10',
};
const rid = () => crypto.randomBytes(9).toString('base64url');
const photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#d0a060' } }).jpeg().toBuffer();
const items = {
  eggFries: [
    { name: 'fried egg', match: 'fried_egg', count: 1, grams: 46, grams_from_person: true, kcal_per_100g: 196, protein_per_100g: 14 },
    { name: 'french fries', match: 'french_fries', count: 0, grams: 120, grams_from_person: true, kcal_per_100g: 312, protein_per_100g: 3 },
  ],
  noAmount: [{ name: 'pasta with sauce', match: 'other', count: 0, grams: 0, grams_from_person: false, kcal_per_100g: 150, protein_per_100g: 5 }],
};

// Fake provider: behaviour per call from a queue ('ok:<items>', 'error', 'hang').
function fakeProvider() {
  const plan = [];
  const fn = async (url, init) => {
    fn.calls++;
    const step = plan.shift() || 'ok:eggFries';
    if (step === 'hang') {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }
    if (step === 'error') return new Response('{"error":{"code":"server_error"}}', { status: 500 });
    const content = { visible: 'a plate', is_food: true, added_fat_or_sauce_likely: false, items: items[step.slice(3)] };
    return new Response(JSON.stringify({ model: 'gpt-4o-mini-2024-07-18', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 8900, completion_tokens: 140 } }), { status: 200 });
  };
  fn.calls = 0;
  fn.plan = plan;
  return fn;
}

async function boot(dbFile, provider, dir = testDir()) {
  const db = openDatabase(dbFile);
  const v = loadConfig(ENV).vision;
  const vision = createVision({ vision: v }, { budget: hostedBudget(db, v), fetchImpl: provider });
  const srv = await startServer({ env: ENV, db, vision, dir });
  return { srv, db, async close() { await srv.close(); db.close(); } };
}

async function draft(c) {
  const f = new FormData();
  f.append('photo', new Blob([photo], { type: 'image/jpeg' }), 'p.jpg');
  return (await c.req('POST', '/api/drafts', f)).body.draft.id;
}
// What the browser does: async start, then poll every few ms here (3 s in the app).
async function estimate(c, id, portion) {
  const start = await c.post(`/api/drafts/${id}/estimate`, { portion, async: true });
  if (start.status !== 202) return { start };
  for (let i = 0; i < 200; i++) {
    const d = (await c.get(`/api/drafts/${id}`)).body.draft;
    if (d.estimateStatus !== 'pending') return d;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('estimate never finished');
}

test('release config end to end: mixed meal, clarification, error → manual entry, cancel, per-person cap, restart persistence', async () => {
  const dir = testDir();
  const dbFile = path.join(dir, 'app.sqlite');
  const provider = fakeProvider();
  let app = await boot(dbFile, provider, dir);
  let c;
  try {
    c = await signUp(app.srv.origin, 'hostedapp');
    const me = (await c.get('/api/me')).body.vision;
    assert.deepEqual([me.available, me.label, me.estimatesLeftToday], [true, 'OpenAI gpt-4o-mini', 10]);

    // Mixed meal (egg + fries): itemized from the USDA table with the stated amounts.
    const id1 = await draft(c);
    const d1 = await estimate(c, id1, 'one fried egg (about 46 g) and about 120 g of fries');
    assert.equal(d1.estimateStatus, 'ok');
    assert.deepEqual(d1.estimate.items.map((i) => [i.grams, i.basis.startsWith('fdc:')]), [[46, true], [120, true]]);
    const logged = await c.post('/api/meals', { requestId: rid(), draftId: id1, name: d1.estimate.name, kcal: d1.estimate.kcal, proteinG: d1.estimate.proteinG });
    assert.equal(logged.status, 201);

    // No amount → a question, not numbers.
    provider.plan.push('ok:noAmount');
    const d2 = await estimate(c, await draft(c), '');
    assert.equal(d2.estimateStatus, 'needs_clarification');

    // Provider error → failed estimate, but the meal can still be logged by hand.
    provider.plan.push('error');
    const id3 = await draft(c);
    const d3 = await estimate(c, id3, 'one plate');
    assert.equal(d3.estimateStatus, 'failed');
    assert.equal((await c.post('/api/meals', { requestId: rid(), draftId: id3, name: 'Synthetic manual', kcal: 500, proteinG: 20 })).status, 201);

    // Stop waiting: the in-flight request is cancelled (counted, as it was sent).
    provider.plan.push('hang');
    const id4 = await draft(c);
    assert.equal((await c.post(`/api/drafts/${id4}/estimate`, { portion: 'one banana', async: true })).status, 202);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await c.del(`/api/drafts/${id4}/estimate`)).status, 200);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await c.get(`/api/drafts/${id4}`)).body.draft.estimateStatus, 'none', 'cancelled job leaves the draft untouched');

    assert.equal(provider.calls, 4, 'exactly one provider request per estimate, no retries');
    assert.equal((await c.get('/api/me')).body.vision.estimatesLeftToday, 6);
  } finally {
    await app.srv.close({ keep: true });
    app.db.close();
  }

  // Restart on the same database: counts and caps persist.
  app = await boot(dbFile, provider, dir);
  try {
    c.origin = app.srv.origin;
    assert.equal((await c.get('/api/me')).body.vision.estimatesLeftToday, 6, 'per-person count survived the restart');
    for (let i = 0; i < 6; i++) assert.equal((await estimate(c, await draft(c), 'one banana')).estimateStatus, 'ok');
    const capped = await estimate(c, await draft(c), 'one banana');
    assert.equal(capped.estimateStatus, 'failed');
    assert.match(capped.estimateError, /today’s limit/);
    assert.equal(provider.calls, 10, 'the 11th estimate never reached the provider');
    assert.equal((await c.get('/api/me')).body.vision.estimatesLeftToday, 0);
    // Someone else still has their own allowance.
    const other = await signUp(app.srv.origin, 'hostedother');
    assert.equal((await estimate(other, await draft(other), 'one banana')).estimateStatus, 'ok');
    const spent = app.db.prepare("SELECT COUNT(*) AS n, SUM(COALESCE(actual_micro, reserved_micro)) AS m FROM vision_spend WHERE status != 'released'").get();
    assert.equal(spent.n, 11);
    assert.ok(spent.m < 100_000, 'well inside $0.10');
  } finally {
    await app.close();
  }
});

test('the $0.10/day app total stops everyone once reached, before sending', async () => {
  const dir = testDir();
  const dbFile = path.join(dir, 'app.sqlite');
  const db = openDatabase(dbFile);
  // Pre-fill today's ledger to just under the cap with synthetic rows.
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  db.prepare("INSERT INTO vision_spend (day, user_id, reserved_micro, actual_micro, status, created_at, updated_at) VALUES (?, 999, 1710, 99000, 'settled', ?, ?)").run(day, now, now);
  db.close();
  const provider = fakeProvider();
  const app = await boot(dbFile, provider, dir);
  try {
    const c = await signUp(app.srv.origin, 'hostedcap');
    const d = await estimate(c, await draft(c), 'one banana');
    assert.equal(d.estimateStatus, 'failed');
    assert.match(d.estimateError, /today’s limit/);
    assert.equal(provider.calls, 0);
    // Manual entry is unaffected.
    assert.equal((await c.post('/api/meals', { requestId: rid(), name: 'Synthetic manual', kcal: 300, proteinG: 10 })).status, 201);
  } finally {
    await app.close();
  }
});
