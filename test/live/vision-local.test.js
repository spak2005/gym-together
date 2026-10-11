// LIVE integration check against the project-local llama.cpp vision server
// (loopback, real inference; no mocks). Run: npm run test:live-vision
// Needs the server on GT_VISION_BASE_URL (default http://127.0.0.1:3018/v1) and
// the key file runtime/vision/api-key. Uses only a public sample image
// (runtime/vision/sample-candy.jpg, placed by the coordinator) and a generated
// non-food image; never a user's photo. Each inference takes ~30–60 s on CPU.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { Client, rid, signUp, startServer } from '../helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = path.join(ROOT, 'runtime/vision/api-key');
// Public Commons banana photo from scripts/fetch-eval-photos.js (a tabled food,
// so the numbers must come from the cited USDA value); candy sample for timeouts.
const FOOD = path.join(ROOT, 'runtime/test/vision-eval/banana.jpg');
const SAMPLE = path.join(ROOT, 'runtime/vision/sample-candy.jpg');
const BASE = process.env.GT_VISION_BASE_URL || 'http://127.0.0.1:3018/v1';
const env = (extra = {}) => ({
  GT_VISION_PROVIDER: 'openai-compatible',
  GT_VISION_BASE_URL: BASE,
  GT_VISION_MODEL: 'gym-local-vision',
  GT_VISION_API_KEY_FILE: KEY,
  GT_VISION_TIMEOUT_MS: '180000',
  GT_VISION_LABEL: 'on-server Qwen3-VL 2B',
  ...extra,
});
const ready = fs.existsSync(KEY) && fs.existsSync(SAMPLE) && fs.existsSync(FOOD);
const results = [];

function form(buf) {
  const f = new FormData();
  f.append('photo', new Blob([buf], { type: 'image/jpeg' }), 'photo.jpg');
  return f;
}

async function timed(fn) {
  const t = Date.now();
  const r = await fn();
  return [r, (Date.now() - t) / 1000];
}

test('live: banana photo + stated weight → USDA-backed editable estimate → confirmed meal persists across restart', { skip: !ready && 'local vision runtime not present', timeout: 600_000 }, async () => {
  const srv = await startServer({ env: env() });
  let dir = srv.dir;
  let cookie;
  let mealId;
  try {
    const c = await signUp(srv.origin, 'livevision');
    cookie = c.cookie;
    const d = await c.req('POST', '/api/drafts', form(fs.readFileSync(FOOD)));
    assert.equal(d.status, 201);
    assert.equal(d.body.vision.available, true);
    const [est, secs] = await timed(() => c.post(`/api/drafts/${d.body.draft.id}/estimate`, { portion: 'one banana, about 120 g', preparation: '', ingredients: '' }));
    assert.equal(est.status, 200, JSON.stringify(est.body));
    const e = est.body.draft.estimate;
    results.push({ case: 'food (public Commons banana photo, "about 120 g")', seconds: secs, estimate: e });
    assert.equal(e.status, 'ok', `expected a food estimate, got ${JSON.stringify(e)}`);
    assert.ok(e.name.length > 0);
    for (const k of ['kcal', 'kcalLow', 'kcalHigh', 'proteinG']) assert.ok(Number.isInteger(e[k]) && e[k] >= 0, k);
    assert.ok(e.kcalLow <= e.kcal && e.kcal <= e.kcalHigh);
    assert.ok(Array.isArray(e.assumptions) && e.assumptions.length > 0);
    assert.ok(Array.isArray(e.items) && e.items.length > 0, 'itemized estimate');
    assert.ok(e.items.every((i) => i.grams > 0 && ['fdc', 'model'].includes(i.basis.split(':')[0])));
    assert.ok(e.items.some((i) => i.gramsFrom === 'you' && i.grams === 120 && i.basis === 'fdc:173944'), 'stated grams × cited USDA banana');
    assert.equal(e.kcal, Math.round(120 * 0.89));
    assert.ok(e.kcal > 0 && e.kcalLow > 0);
    assert.equal(e.provider, 'on-server Qwen3-VL 2B');
    assert.equal((await c.get('/api/day')).body.totals.count, 0, 'an estimate is only a draft');

    // The user corrects the numbers and confirms once.
    const m = await c.post('/api/meals', { requestId: rid(), draftId: d.body.draft.id, name: e.name, serving: e.serving, kcal: e.kcal + 10, proteinG: e.proteinG });
    assert.equal(m.status, 201);
    assert.equal(m.body.meal.source, 'photo_estimate');
    assert.equal(m.body.meal.estimate.kcal, e.kcal);
    mealId = m.body.meal.id;
  } finally {
    await srv.close({ keep: true });
  }
  const again = await startServer({ dir, env: env() });
  try {
    const c = new Client(again.origin);
    c.cookie = cookie;
    const meal = (await c.get(`/api/meals/${mealId}`)).body.meal;
    assert.equal(meal.source, 'photo_estimate');
    assert.ok(meal.estimate && meal.photoUrl);
    assert.equal((await c.get(meal.photoUrl, { raw: true })).status, 200);
    assert.equal((await c.get('/api/day')).body.totals.count, 1);
  } finally {
    await again.close();
  }
});

test('live: non-food photo asks for clarification instead of inventing numbers', { skip: !ready && 'local vision runtime not present', timeout: 600_000 }, async () => {
  const srv = await startServer({ env: env() });
  try {
    const c = await signUp(srv.origin, 'livenonfood');
    const blank = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#3b6ea5' } }).jpeg().toBuffer();
    const d = await c.req('POST', '/api/drafts', form(blank));
    const [est, secs] = await timed(() => c.post(`/api/drafts/${d.body.draft.id}/estimate`, {}));
    results.push({ case: 'non-food (generated blue image)', seconds: secs, estimate: est.body.draft?.estimate ?? est.body });
    assert.equal(est.status, 200, JSON.stringify(est.body));
    assert.equal(est.body.draft.estimate.status, 'needs_clarification');
    assert.equal(est.body.draft.estimate.kcal, undefined, 'no numbers offered');
  } finally {
    await srv.close();
  }
});

test('live: provider timeout falls back to manual entry, which still logs truthfully', { skip: !ready && 'local vision runtime not present', timeout: 600_000 }, async () => {
  const srv = await startServer({ env: env({ GT_VISION_TIMEOUT_MS: '1500' }) });
  try {
    const c = await signUp(srv.origin, 'livetimeout');
    const d = await c.req('POST', '/api/drafts', form(fs.readFileSync(SAMPLE)));
    const [est, secs] = await timed(() => c.post(`/api/drafts/${d.body.draft.id}/estimate`, {}));
    results.push({ case: 'timeout (1.5 s limit)', seconds: secs, error: est.body.error });
    assert.equal(est.status, 502);
    assert.equal(est.body.error.code, 'vision_timeout');
    const m = await c.post('/api/meals', { requestId: rid(), draftId: d.body.draft.id, name: 'Synthetic sweets', kcal: 90, proteinG: 0 });
    assert.equal(m.status, 201);
    assert.equal(m.body.meal.source, 'manual', 'never labelled as AI when no estimate was produced');
  } finally {
    await srv.close();
    // Let the single-slot local server finish the abandoned request before anything else uses it.
    await new Promise((r) => setTimeout(r, 1000));
  }
});

test('live: results summary', { skip: !ready && 'local vision runtime not present' }, () => {
  const out = path.join(ROOT, 'runtime', 'test', 'live-vision-results.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), base: BASE, results }, null, 2));
  for (const r of results) console.log(`[live-vision] ${r.case}: ${r.seconds.toFixed(1)} s → ${JSON.stringify(r.estimate ?? r.error)}`);
});
