// Vision adapter: disabled by default; when configured, every provider failure
// mode becomes a clear error and nothing invented reaches the user. Uses an
// in-process fake fetch (a test double, not a real provider). The real local
// provider is exercised separately in test/live/vision-local.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createVision, validateEstimate, VisionError, ESTIMATE_SCHEMA } from '../../server/vision.js';

const cfg = (vision) => ({ vision: { provider: 'openai-compatible', baseUrl: 'https://vision.invalid/v1', model: 'test-model', apiKeyFile: '', timeoutMs: 200, label: '', ...vision } });
const reply = (content, status = 200) => async () => new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }), { status });
const jpeg = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: '#a06030' } }).jpeg().toBuffer();
const food = { visible: 'rice and beans on a plate', is_food: true, name: 'Rice and beans', serving: 'one plate', kcal_low: 520, kcal: 640, kcal_high: 780, protein_g: 22, assumptions: ['Assumed 1 tbsp oil'] };

test('disabled by default: truthful status and no estimate', async () => {
  const v = createVision({ vision: { provider: 'disabled' } });
  assert.equal(v.status().available, false);
  assert.match(v.status().reason, /No photo-estimate provider/);
  await assert.rejects(v.estimate({ jpeg, context: {} }), (e) => e instanceof VisionError && e.code === 'disabled');
});

test('valid output becomes an editable estimate; request is schema-constrained, config-owned, downscaled', async () => {
  let seen;
  const v = createVision(cfg({ label: 'Local test model' }), {
    fetchImpl: async (url, init) => {
      seen = { url, init, body: JSON.parse(init.body) };
      return reply(food)();
    },
  });
  const e = await v.estimate({ jpeg, context: { portion: 'all of it', answer: 'cooked in butter' } });
  assert.deepEqual(e, { status: 'ok', name: 'Rice and beans', serving: 'one plate', kcal: 640, kcalLow: 520, kcalHigh: 780, proteinG: 22, assumptions: ['Assumed 1 tbsp oil'], seen: 'rice and beans on a plate', provider: 'Local test model' });
  assert.equal(seen.url, 'https://vision.invalid/v1/chat/completions');
  assert.equal(seen.init.redirect, 'error');
  assert.deepEqual(seen.body.response_format.json_schema.schema, ESTIMATE_SCHEMA);
  const text = seen.body.messages[1].content[0].text;
  assert.match(text, /Portion eaten \(user\): all of it/);
  assert.match(text, /More detail \(user\): cooked in butter/);
  const sent = Buffer.from(seen.body.messages[1].content[1].image_url.url.split(',')[1], 'base64');
  const meta = await sharp(sent).metadata();
  assert.equal(Math.max(meta.width, meta.height), 768);
});

test('malformed, nonsensical, error, timeout and unreachable responses are rejected clearly', async () => {
  const cases = [
    [reply('not json at all'), 'malformed'],
    [reply({ status: 'ok' }), 'malformed'],
    [reply({ ...food, kcal: 'lots' }), 'nonsense'],
    [reply({ ...food, kcal_low: 150, kcal: 200, kcal_high: 250, protein_g: 90 }), 'nonsense'], // protein kcal > total
    [reply({ ...food, kcal_low: 8000, kcal: 9000, kcal_high: 9500 }), 'nonsense'],
    [reply({ ...food, kcal_low: 600, kcal: 500, kcal_high: 700 }), 'nonsense'], // outside its own range
    [reply({ ...food, kcal: -5, kcal_low: 0 }), 'nonsense'],
    [async () => new Response('busy', { status: 503 }), 'provider_error'],
    [(url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))), 'timeout'],
    [async () => { throw new TypeError('fetch failed'); }, 'unreachable'],
  ];
  for (const [fetchImpl, code] of cases) {
    const v = createVision(cfg(), { fetchImpl });
    await assert.rejects(v.estimate({ jpeg, context: {} }), (e) => e instanceof VisionError && e.code === code, code);
  }
});

test('non-food photos ask for clarification instead of guessing', () => {
  const r = validateEstimate({ ...food, is_food: false, visible: 'a blue wall', kcal: 0, kcal_low: 0, kcal_high: 0, protein_g: 0 });
  assert.equal(r.status, 'needs_clarification');
  assert.match(r.question, /doesn’t look like food/);
  assert.equal(r.seen, 'a blue wall');
});

test('requests run one at a time; excess requests are refused as busy; outages pause availability', async () => {
  let now = 0;
  let active = 0;
  let maxActive = 0;
  const v = createVision(cfg(), {
    clock: () => now,
    fetchImpl: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return reply(food)();
    },
  });
  const runs = Array.from({ length: 5 }, () => v.estimate({ jpeg, context: {} }).then(() => 'ok', (e) => e.code));
  const outcomes = await Promise.all(runs);
  assert.equal(maxActive, 1);
  assert.deepEqual(outcomes, ['ok', 'ok', 'ok', 'busy', 'busy']);

  const down = createVision(cfg(), { clock: () => now, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(down.estimate({ jpeg, context: {} }));
  assert.equal(down.status().available, false);
  now += 61_000;
  assert.equal(down.status().available, true);
});

test('text cut off by the schema length cap ends cleanly', () => {
  const long = 'The photo does not show any other food, such as a plate, bowl, or sauce, so the serving size is estimated based on the visible amount of the '.padEnd(160, 'x').slice(0, 158) + " '";
  const r = validateEstimate({ ...food, assumptions: [long, 'Short and complete.'] });
  assert.ok(r.assumptions[0].endsWith('\u2026'));
  assert.ok(!/['"]\u2026$/.test(r.assumptions[0]));
  assert.equal(r.assumptions[1], 'Short and complete.');
});
