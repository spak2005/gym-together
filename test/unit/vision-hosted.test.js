// Hosted GPT-4o mini adapter with a fake fetch only (no network, no paid
// calls): request shape, strict schema, usage settlement, no retries,
// auth/billing pauses, timeouts counted as unknown, bounded parallelism.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createHostedVision, strictSchema } from '../../server/vision-hosted.js';
import { createBudget } from '../../server/vision-budget.js';
import { worstCaseMicro } from '../../server/app.js';
import { openDatabase } from '../../server/db.js';
import { VisionError } from '../../server/vision.js';

const FAKE_KEY = 'test-key-not-real-000';
process.env.GT_TEST_FAKE_OPENAI_KEY = FAKE_KEY;
const jpeg = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: '#a06030' } }).jpeg().toBuffer();
const ok = { visible: 'a banana', is_food: true, added_fat_or_sauce_likely: false, items: [{ name: 'banana', match: 'banana', count: 1, grams: 118, grams_from_person: true, kcal_per_100g: 89, protein_per_100g: 1 }] };
const usage = { prompt_tokens: 9100, completion_tokens: 120 };

function cfg(extra = {}) {
  return { vision: { provider: 'openai', baseUrl: 'https://api.example.invalid/v1', model: 'gpt-4o-mini', apiKeyFile: '', apiKeyEnv: 'GT_TEST_FAKE_OPENAI_KEY',
    timeoutMs: 300, label: 'OpenAI gpt-4o-mini', imageDetail: 'high', maxOutputTokens: 350, priceInputPerM: 0.15, priceOutputPerM: 0.6, ...extra } };
}
function budgetFor(db, extra = {}) {
  return createBudget(db, { dailyUsd: 0.5, perUserDaily: 20, reserveMicro: worstCaseMicro(cfg().vision), prices: { inputPerM: 0.15, outputPerM: 0.6 }, ...extra });
}
const memDb = () => openDatabase(':memory:');
const reply = (status, body) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const rows = (db) => db.prepare('SELECT status, reserved_micro, actual_micro FROM vision_spend ORDER BY id').all().map((r) => ({ ...r }));

test('refuses to start without an app budget or a key source; worst case is about $0.0017', () => {
  assert.throws(() => createHostedVision(cfg(), {}), /without an app budget/);
  assert.throws(() => createHostedVision(cfg({ apiKeyEnv: '' }), { budget: budgetFor(memDb()) }), /API_KEY/);
  assert.equal(worstCaseMicro(cfg().vision), Math.ceil((8500 + 1500) * 0.15 + 350 * 0.6)); // 1710 micro-USD
  assert.equal(worstCaseMicro({ ...cfg().vision, imageDetail: 'low' }), Math.ceil((2833 + 1500) * 0.15 + 350 * 0.6));
});

test('request shape: strict schema, store:false, small image, modest output cap, no tools; usage settles the budget', async () => {
  const db = memDb();
  let seen;
  const v = createHostedVision(cfg(), { budget: budgetFor(db), fetchImpl: async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) };
    return reply(200, { choices: [{ message: { content: JSON.stringify(ok) } }], usage })();
  } });
  const e = await v.estimate({ jpeg, context: { portion: 'one banana, about 118 g' }, userId: 1 });
  assert.equal(e.status, 'ok');
  assert.equal(e.kcal, 105);
  assert.equal(seen.url, 'https://api.example.invalid/v1/chat/completions');
  assert.equal(seen.init.redirect, 'error');
  assert.equal(seen.init.headers.authorization, `Bearer ${FAKE_KEY}`);
  const b = seen.body;
  assert.equal(b.model, 'gpt-4o-mini');
  assert.equal(b.store, false);
  assert.equal(b.max_completion_tokens, 350);
  assert.equal(b.tools, undefined);
  assert.equal(b.response_format.json_schema.strict, true);
  assert.deepEqual(b.response_format.json_schema.schema, strictSchema());
  assert.equal(b.response_format.json_schema.schema.additionalProperties, false);
  assert.equal(b.response_format.json_schema.schema.properties.items.items.additionalProperties, false);
  const img = b.messages[1].content[1].image_url;
  assert.equal(img.detail, 'high');
  const meta = await sharp(Buffer.from(img.url.split(',')[1], 'base64')).metadata();
  assert.ok(Math.max(meta.width, meta.height) <= 512);
  assert.deepEqual(rows(db), [{ status: 'settled', reserved_micro: 1710, actual_micro: Math.ceil(9100 * 0.15 + 120 * 0.6) }]);
});

test('no retries; auth and billing errors pause the provider and are not counted; 5xx and timeouts stay counted', async () => {
  for (const [status, body, code, counted] of [
    [500, { error: { message: 'x' } }, 'provider_error', 'unknown'],
    [401, { error: { code: 'invalid_api_key' } }, 'provider_auth', 'released'],
    [429, { error: { code: 'insufficient_quota' } }, 'billing', 'released'],
    [429, { error: { code: 'rate_limit_exceeded' } }, 'busy', 'released'],
  ]) {
    const db = memDb();
    let calls = 0;
    const v = createHostedVision(cfg(), { budget: budgetFor(db), fetchImpl: async () => { calls++; return reply(status, body)(); } });
    await assert.rejects(v.estimate({ jpeg, context: {}, userId: 1 }), (e) => e instanceof VisionError && e.code === code && !e.message.includes(FAKE_KEY), `${status} ${code}`);
    assert.equal(calls, 1, 'exactly one request, no retry');
    assert.equal(rows(db)[0].status, counted, `${status} ${code}`);
    if (code === 'provider_auth' || code === 'billing') assert.equal(v.status().available, false, 'paused after account error');
  }
  const db = memDb();
  const slow = createHostedVision(cfg({ timeoutMs: 50 }), { budget: budgetFor(db), fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('a'), { name: 'AbortError' })))) });
  await assert.rejects(slow.estimate({ jpeg, context: {}, userId: 1 }), (e) => e.code === 'timeout');
  assert.equal(rows(db)[0].status, 'unknown', 'a timed-out request may have been charged: kept counted');
});

test('bounded parallelism: 3 at once, 6 waiting, then busy; a cancelled waiter is released unpaid', async () => {
  const db = memDb();
  let active = 0;
  let max = 0;
  const gates = [];
  const v = createHostedVision(cfg({ timeoutMs: 5000 }), { budget: budgetFor(db), fetchImpl: async () => {
    active++;
    max = Math.max(max, active);
    await new Promise((r) => gates.push(r));
    active--;
    return reply(200, { choices: [{ message: { content: JSON.stringify(ok) } }], usage })();
  } });
  const cancel = new AbortController();
  const runs = Array.from({ length: 10 }, (_, i) => v.estimate({ jpeg, context: {}, userId: 1, signal: i === 4 ? cancel.signal : undefined }).then(() => 'ok', (e) => e.code));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(max, 3, 'parallel, but bounded');
  cancel.abort();
  while (gates.length < 9 && (await new Promise((r) => setTimeout(r, 20)), true)) {
    for (const g of gates.splice(0)) g();
    if ((await Promise.race([Promise.all(runs).then(() => true), new Promise((r) => setTimeout(() => r(false), 30))]))) break;
  }
  for (const g of gates.splice(0)) g();
  const outcomes = await Promise.all(runs);
  assert.equal(outcomes.filter((o) => o === 'busy').length, 1, '10th request: busy');
  assert.equal(outcomes.filter((o) => o === 'cancelled').length, 1);
  assert.equal(outcomes.filter((o) => o === 'ok').length, 8);
  assert.equal(rows(db).filter((r) => r.status === 'released').length, 2, 'busy and cancelled-while-waiting are not counted');
});

test('an answer cut off by the output cap is "truncated", still billed, and not retried', async () => {
  const db = memDb();
  let calls = 0;
  const v = createHostedVision(cfg(), { budget: budgetFor(db), fetchImpl: async () => {
    calls++;
    return reply(200, { choices: [{ finish_reason: 'length', message: { content: '{"visible":"a ban' } }], usage: { prompt_tokens: 9000, completion_tokens: 350 } })();
  } });
  await assert.rejects(v.estimate({ jpeg, context: {}, userId: 1 }), (e) => e.code === 'truncated');
  assert.equal(calls, 1);
  assert.deepEqual(rows(db), [{ status: 'settled', reserved_micro: 1710, actual_micro: Math.ceil(9000 * 0.15 + 350 * 0.6) }]);
});

// Headers arrive, then the body stalls (and this stream ignores abort signals).
const stalledBody = () => async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"choices":[')); } }), { status: 200, headers: { 'content-type': 'application/json' } });

test('the timeout covers reading the body: stalled after headers → timeout, counted, no retry', async () => {
  const db = memDb();
  let calls = 0;
  const v = createHostedVision(cfg({ timeoutMs: 150 }), { budget: budgetFor(db), fetchImpl: async (...a) => { calls++; return stalledBody()(...a); } });
  const t = Date.now();
  await assert.rejects(v.estimate({ jpeg, context: {}, userId: 1 }), (e) => e.code === 'timeout');
  assert.ok(Date.now() - t < 2000, `bounded (${Date.now() - t} ms)`);
  assert.equal(calls, 1);
  assert.equal(rows(db)[0].status, 'unknown');
});

test('cancel while the body is being read, and oversized answers, end cleanly', async () => {
  const db = memDb();
  const ctl = new AbortController();
  const v = createHostedVision(cfg({ timeoutMs: 5000 }), { budget: budgetFor(db), fetchImpl: async (...a) => {
    setTimeout(() => ctl.abort(), 50);
    return stalledBody()(...a);
  } });
  await assert.rejects(v.estimate({ jpeg, context: {}, userId: 1, signal: ctl.signal }), (e) => e.code === 'cancelled');
  assert.equal(rows(db)[0].status, 'unknown', 'already sent: may be charged');
  const big = createHostedVision(cfg(), { budget: budgetFor(db), fetchImpl: reply(200, { pad: 'x'.repeat(300 * 1024) }) });
  await assert.rejects(big.estimate({ jpeg, context: {}, userId: 2 }), (e) => e.code === 'malformed');
  assert.deepEqual(rows(db)[1], { status: 'settled', reserved_micro: 1710, actual_micro: 1710 });
});

test('key sources: one only (a leftover local key file is refused), names validated', () => {
  const b = budgetFor(memDb());
  assert.throws(() => createHostedVision(cfg({ apiKeyFile: '/tmp/local-model-key' }), { budget: b }), /not both/);
  assert.throws(() => createHostedVision(cfg({ apiKeyEnv: 'lower-case' }), { budget: b }), /variable name/);
  assert.throws(() => createHostedVision(cfg({ apiKeyEnv: '', apiKeyDotenv: '/x/.env' }), { budget: b }), /API_KEY/);
  assert.equal(createHostedVision(cfg(), { budget: b }).keySource, 'environment');
});

test('daily app budget and per-account limit are enforced before sending', async () => {
  const db = memDb();
  let calls = 0;
  const v = createHostedVision(cfg(), { budget: budgetFor(db, { perUserDaily: 2, dailyUsd: 0.004 }), fetchImpl: async () => { calls++; return reply(500, {})(); } });
  for (let i = 0; i < 2; i++) await assert.rejects(v.estimate({ jpeg, context: {}, userId: 7 }), (e) => e.code === 'provider_error');
  await assert.rejects(v.estimate({ jpeg, context: {}, userId: 7 }), (e) => e.code === 'budget', 'per-account limit');
  await assert.rejects(v.estimate({ jpeg, context: {}, userId: 8 }), (e) => e.code === 'budget', '$0.004 cap: two unknown $0.0017 reservations leave no room');
  assert.equal(calls, 2);
});
