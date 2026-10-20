// Daily carbohydrate goal through the API with synthetic accounts only:
// migration of existing data, nullable meal carbs (unknown ≠ 0) on create,
// edit, reuse and photo confirm, day coverage, automatic vs explicit goals
// and their target-date semantics, persistence across a restart, older
// clients' payloads, privacy towards buddies, and no carb goal events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import sharp from 'sharp';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, openDatabase } from '../../server/db.js';
import { validateEstimate } from '../../server/vision.js';
import { link, signUp, startServer, testDir } from '../helpers.js';

const rid = () => crypto.randomBytes(9).toString('base64url');
const day = async (c, date) => (await c.get(`/api/day${date ? `?date=${date}` : ''}`)).body;
const versions = (srv, userId) => srv.app.db.prepare('SELECT * FROM target_versions WHERE user_id = ? ORDER BY id').all(userId);
const meal = (c, extra) => c.post('/api/meals', { requestId: rid(), name: 'Synthetic meal', kcal: 500, proteinG: 20, ...extra });

test('migration 3 is additive: existing meals become "carbs unknown", existing targets automatic, nothing rewritten', () => {
  const file = path.join(testDir(), 'legacy.sqlite');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT');
  old.exec(MIGRATIONS[0]);
  old.exec(MIGRATIONS[1]);
  old.exec('INSERT INTO schema_migrations VALUES (1, 0), (2, 0)');
  old.exec("INSERT INTO users (id, handle, password_hash, created_at) VALUES (1, 'synthetic_legacy', 'x', 0)");
  old.exec("INSERT INTO target_versions (user_id, effective_date, kcal_low, kcal_high, protein_g, method, inputs_json, assumptions_json, created_at) VALUES (1, '2026-01-01', 1900, 2100, 120, 'manual', '{}', '[]', 0)");
  old.exec("INSERT INTO meals (user_id, request_id, name, kcal, protein_g, source, consumed_at, timezone, local_date, created_at, updated_at) VALUES (1, 'legacy-req-1', 'Synthetic old meal', 640, 31.5, 'manual', 0, 'UTC', '2026-01-02', 0, 0)");
  old.close();
  const db = openDatabase(file);
  assert.equal(db.prepare('SELECT MAX(version) v FROM schema_migrations').get().v, 3);
  assert.deepEqual({ ...db.prepare('SELECT kcal, protein_g, carbs_g FROM meals').get() }, { kcal: 640, protein_g: 31.5, carbs_g: null });
  assert.deepEqual({ ...db.prepare('SELECT kcal_low, kcal_high, protein_g, carbs_mode, carbs_g FROM target_versions').get() },
    { kcal_low: 1900, kcal_high: 2100, protein_g: 120, carbs_mode: null, carbs_g: null });
  assert.throws(() => db.exec("UPDATE meals SET carbs_g = -1"), /CHECK/);
  assert.throws(() => db.exec("UPDATE target_versions SET carbs_mode = 'guess'"), /CHECK/);
  db.close();
});

test('existing user: automatic goal from the saved targets, no forced onboarding and no new target version', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'carbexist', { targets: { kcalLow: 1900, kcalHigh: 2100, proteinG: 120 } });
    // Make the stored version look like it predates the feature.
    srv.app.db.prepare('UPDATE target_versions SET carbs_mode = NULL, carbs_g = NULL WHERE user_id = ?').run(c.userId);
    const before = versions(srv, c.userId).length;
    const me = (await c.get('/api/me')).body;
    // (0.7 × 2000 − 480) / 4 = 230.
    assert.deepEqual(me.target.carbs, { g: 230, mode: 'auto', method: 'carb-remainder-v1', reason: null, flag: null, gPerKg: null });
    assert.equal(me.target.kcalLow, 1900, 'calorie/protein targets unchanged');
    assert.equal(versions(srv, c.userId).length, before);
    assert.equal((await day(c)).target.carbs.g, 230);
  } finally {
    await srv.close();
  }
});

test('meal carbs: unknown vs known zero; validation; edit keeps or clears; reuse carries it; older clients never wipe it', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'carbmeal');
    const omitted = (await meal(c)).body.meal;
    assert.equal(omitted.carbsG, null, 'an older client sends no carbs: unknown');
    assert.equal((await meal(c, { carbsG: null })).body.meal.carbsG, null);
    assert.equal((await meal(c, { carbsG: '' })).body.meal.carbsG, null);
    const zero = (await meal(c, { carbsG: 0 })).body.meal;
    assert.equal(zero.carbsG, 0, 'zero is a known value');
    assert.equal((await meal(c, { carbsG: '42.36' })).body.meal.carbsG, 42.4);
    for (const bad of [-1, 1001, 'lots', true]) {
      const r = await meal(c, { carbsG: bad });
      assert.equal(r.status, 400, String(bad));
      assert.equal(r.body.error.field, 'carbsG');
    }
    // Edit: an older client's PATCH (no carbsG) keeps the value; null clears it.
    const m = (await meal(c, { carbsG: 55 })).body.meal;
    assert.equal((await c.patch(`/api/meals/${m.id}`, { kcal: 510 })).body.meal.carbsG, 55);
    assert.equal((await c.patch(`/api/meals/${m.id}`, { carbsG: 60 })).body.meal.carbsG, 60);
    assert.equal((await c.patch(`/api/meals/${m.id}`, { carbsG: null })).body.meal.carbsG, null);
    assert.equal((await c.patch(`/api/meals/${m.id}`, { carbsG: -5 })).status, 400);
    // Recent meals carry carbs (known or unknown) for reuse.
    await c.post('/api/meals', { requestId: rid(), name: 'Synthetic oats', serving: '1 bowl', kcal: 350, proteinG: 12, carbsG: 54 });
    const recent = (await c.get('/api/recent-meals')).body.recent;
    assert.deepEqual(recent.find((r) => r.name === 'Synthetic oats'), { name: 'Synthetic oats', serving: '1 bowl', kcal: 350, proteinG: 12, carbsG: 54 });
    const reused = (await c.post('/api/meals', { requestId: rid(), name: 'Synthetic oats', serving: '1 bowl', kcal: 350, proteinG: 12, carbsG: 54, reuse: true })).body.meal;
    assert.deepEqual([reused.source, reused.carbsG], ['reuse', 54]);
  } finally {
    await srv.close();
  }
});

test('photo confirm: new clients send carbs explicitly; an older client keeps the estimate’s reference carbs only if calories are unchanged', async () => {
  const raw = { visible: 'egg and fries', is_food: true, added_fat_or_sauce_likely: false, items: [
    { name: 'fried egg', match: 'fried_egg', count: 1, grams: 46, grams_from_person: true, kcal_per_100g: 196, protein_per_100g: 14 },
    { name: 'french fries', match: 'french_fries', count: 0, grams: 120, grams_from_person: true, kcal_per_100g: 312, protein_per_100g: 3 }] };
  const vision = { status: () => ({ available: true, label: 'synthetic' }), estimate: async ({ context }) => validateEstimate(raw, context) };
  const srv = await startServer({ vision });
  const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#aa7733' } }).jpeg().toBuffer();
  try {
    const c = await signUp(srv.origin, 'carbphoto');
    const estimated = async () => {
      const f = new FormData();
      f.append('photo', new Blob([photo], { type: 'image/jpeg' }), 'p.jpg');
      const id = (await c.req('POST', '/api/drafts', f)).body.draft.id;
      const d = (await c.post(`/api/drafts/${id}/estimate`, { portion: 'one fried egg (about 46 g) and about 120 g of fries' })).body.draft;
      return { id, est: d.estimate };
    };
    let { id, est } = await estimated();
    assert.equal(est.carbsG, 45);
    // Older client: no carbsG, calories as estimated → the reference carbs are kept.
    let m = (await c.post('/api/meals', { requestId: rid(), draftId: id, name: est.name, kcal: est.kcal, proteinG: est.proteinG })).body.meal;
    assert.deepEqual([m.source, m.carbsG], ['photo_estimate', 45]);
    // Older client that changed the calories → unknown (no scaling, no guessing).
    ({ id, est } = await estimated());
    m = (await c.post('/api/meals', { requestId: rid(), draftId: id, name: est.name, kcal: est.kcal + 100, proteinG: est.proteinG })).body.meal;
    assert.equal(m.carbsG, null);
    // New client that cleared the field → unknown, even with unchanged calories.
    ({ id, est } = await estimated());
    m = (await c.post('/api/meals', { requestId: rid(), draftId: id, name: est.name, kcal: est.kcal, proteinG: est.proteinG, carbsG: null })).body.meal;
    assert.equal(m.carbsG, null);
  } finally {
    await srv.close();
  }
});

test('day coverage: known subtotal, meals without carbs, exact vs "at most" remaining, nothing logged ≠ zero', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'carbday'); // 2000–2200 kcal, 100 g protein → (1470 − 400) / 4 = 267.5 → 268
    let d = await day(c);
    assert.equal(d.target.carbs.g, 268);
    assert.deepEqual(d.carbs, { knownG: 0, mealsWithCarbs: 0, mealsWithoutCarbs: 0, complete: false, remaining: { g: 268, exact: false, nothingLogged: true } });
    await meal(c, { carbsG: 100 });
    d = await day(c);
    assert.deepEqual(d.carbs.remaining, { g: 168, exact: true, atMost: false, nothingLogged: false });
    await meal(c); // unknown carbs
    d = await day(c);
    assert.deepEqual([d.carbs.knownG, d.carbs.mealsWithCarbs, d.carbs.mealsWithoutCarbs, d.carbs.complete], [100, 1, 1, false]);
    assert.deepEqual(d.carbs.remaining, { g: 168, exact: false, atMost: true, nothingLogged: false });
    await meal(c, { carbsG: 200 });
    assert.equal((await day(c)).carbs.remaining.g, -32, 'over the goal even before the unknown meal');
  } finally {
    await srv.close();
  }
});

test('explicit goal: new version from today, earlier days untouched, validated, kept through calorie edits until reset, survives restart', async () => {
  let now = Date.parse('2026-10-10T12:00:00Z');
  const dir = testDir();
  let srv = await startServer({ clock: () => now, dir });
  let c;
  try {
    c = await signUp(srv.origin, 'carbgoal'); // effective 2026-10-10, automatic 268 g
    now = Date.parse('2026-10-12T12:00:00Z');
    const yesterday = '2026-10-11';
    const startVersions = versions(srv, c.userId).length;

    for (const [body, field] of [[{ mode: 'manual', carbsG: '' }, 'carbsG'], [{ mode: 'manual', carbsG: -3 }, 'carbsG'], [{ mode: 'manual', carbsG: 1001 }, 'carbsG'],
      [{ mode: 'manual', carbsG: 'abc' }, 'carbsG'], [{ mode: 'manual', carbsG: 500 }, 'carbsG'], [{ mode: 'sometimes' }, 'mode']]) {
      const r = await c.put('/api/targets/carbs', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.field, field);
    }
    // 500 g + 100 g protein = 2400 kcal > 2200 upper target, even with no fat: refused above.
    assert.equal(versions(srv, c.userId).length, startVersions, 'refusals create nothing');

    // 330 g + 100 g protein = 1720 kcal of a 2100 midpoint: 18% left for fat → flagged, not refused.
    const set = await c.put('/api/targets/carbs', { mode: 'manual', carbsG: 330 });
    assert.equal(set.status, 200);
    assert.deepEqual([set.body.target.carbs.g, set.body.target.carbs.mode, set.body.target.carbs.flag, set.body.target.effectiveDate], [330, 'manual', 'little_room_for_fat', '2026-10-12']);
    assert.deepEqual([set.body.target.kcalLow, set.body.target.kcalHigh, set.body.target.proteinG, set.body.target.method], [2000, 2200, 100, 'manual']);
    assert.equal((await day(c, yesterday)).target.carbs.g, 268, 'earlier days keep the automatic goal they had');
    const first = versions(srv, c.userId)[0];
    assert.deepEqual([first.kcal_low, first.kcal_high, first.protein_g, first.carbs_mode, first.carbs_g], [2000, 2200, 100, 'auto', null], 'history not rewritten');
    // Same value again: no new version.
    const n = versions(srv, c.userId).length;
    await c.put('/api/targets/carbs', { mode: 'manual', carbsG: 330 });
    assert.equal(versions(srv, c.userId).length, n);

    // An older client's profile save (no carb fields) changing calories keeps the explicit goal, re-checked.
    const prof = { displayName: 'Synthetic carbgoal', units: 'metric', timezone: 'UTC', objective: 'maintain', method: 'manual' };
    const edit = await c.put('/api/profile', { ...prof, targets: { kcalLow: 2400, kcalHigh: 2600, proteinG: 100 } });
    assert.deepEqual([edit.body.target.carbs.g, edit.body.target.carbs.mode, edit.body.target.carbs.flag], [330, 'manual', null]);
    // A save that fails validation changes nothing (transaction).
    const v = versions(srv, c.userId).length;
    assert.equal((await c.put('/api/profile', { ...prof, targets: { kcalLow: 2400, kcalHigh: 2300, proteinG: 100 } })).status, 400);
    assert.equal(versions(srv, c.userId).length, v);
    // Logging a weight never touches targets.
    await c.post('/api/weights', { value: 81.5 });
    assert.equal(versions(srv, c.userId).length, v);
    assert.equal((await c.get('/api/me')).body.target.carbs.g, 330);
  } finally {
    await srv.close({ keep: true });
  }
  // Restart on the same database: the explicit goal and its mode persist.
  srv = await startServer({ clock: () => now, dir });
  try {
    c.origin = srv.origin;
    assert.deepEqual([(await c.get('/api/me')).body.target.carbs.g, (await c.get('/api/me')).body.target.carbs.mode], [330, 'manual']);
    // Reset to automatic: follows the current 2400–2600 / 100 g targets → (1750 − 400) / 4 = 337.5 → 338.
    const reset = await c.put('/api/targets/carbs', { mode: 'auto' });
    assert.deepEqual([reset.body.target.carbs.g, reset.body.target.carbs.mode], [338, 'auto']);
    // Automatic follows later calorie/protein edits.
    const prof = { displayName: 'Synthetic carbgoal', units: 'metric', timezone: 'UTC', objective: 'maintain', method: 'manual' };
    const edit = await c.put('/api/profile', { ...prof, targets: { kcalLow: 1800, kcalHigh: 2000, proteinG: 150 } });
    assert.deepEqual([edit.body.target.carbs.g, edit.body.target.carbs.mode], [183, 'auto']); // (1330 − 600) / 4 = 182.5 → 183
  } finally {
    await srv.close();
  }
});

test('a later calorie cut that makes an explicit goal impossible keeps it, visibly flagged, until reset', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'carbcut'); // 2000–2200 kcal, 100 g protein
    assert.equal((await c.put('/api/targets/carbs', { mode: 'manual', carbsG: 330 })).status, 200);
    const prof = { displayName: 'Synthetic carbcut', units: 'metric', timezone: 'UTC', objective: 'lose', method: 'manual' };
    // 100 g protein + 330 g carbs = 1720 kcal > 1700 upper target.
    const r = await c.put('/api/profile', { ...prof, targets: { kcalLow: 1500, kcalHigh: 1700, proteinG: 100 } });
    assert.equal(r.status, 200, 'the calorie edit itself is accepted');
    assert.deepEqual([r.body.target.carbs.g, r.body.target.carbs.mode, r.body.target.carbs.flag], [330, 'manual', 'exceeds_calories']);
    assert.equal((await c.get('/api/day')).body.target.carbs.flag, 'exceeds_calories');
    const reset = (await c.put('/api/targets/carbs', { mode: 'auto' })).body.target.carbs;
    assert.deepEqual([reset.g, reset.mode, reset.flag], [180, 'auto', null]); // (0.7 × 1600 − 400) / 4
  } finally {
    await srv.close();
  }
});

test('estimated targets with a weight show g/kg; inconsistent manual budgets give a reason, not 0 or NaN', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'carbest', null);
    const prof = { displayName: 'Synthetic est', units: 'imperial', timezone: 'UTC', objective: 'gain', activity: 'moderate', ageYears: 30, height: 70, weight: 176, coefficient: 5 };
    const pre = (await c.post('/api/targets/preview', prof)).body;
    assert.equal(pre.ok, true);
    const save = (await c.put('/api/profile', { ...prof, method: 'estimate', targets: { kcalLow: pre.display.kcalLow, kcalHigh: pre.display.kcalHigh, proteinG: pre.display.proteinG } })).body;
    assert.equal(save.target.carbs.g, pre.carbsG, 'preview and saved goal agree');
    const kg = 176 * 0.45359237;
    assert.equal(save.target.carbs.gPerKg, Math.round((pre.carbsG / kg) * 10) / 10);
    // A manual budget where protein leaves no room: no automatic goal, a reason, and no remaining.
    const odd = await signUp(srv.origin, 'carbodd', { targets: { kcalLow: 800, kcalHigh: 900, proteinG: 400 } });
    const d = await day(odd);
    assert.deepEqual([d.target.carbs.g, d.target.carbs.reason, d.carbs.remaining], [null, 'protein_exceeds_budget', null]);
    assert.ok(!JSON.stringify(d).includes('NaN'));
    // An explicit goal is still possible if it fits: 0 g with 400 g protein = 1600 kcal > 900 → refused.
    assert.equal((await odd.put('/api/targets/carbs', { mode: 'manual', carbsG: 0 })).status, 400);
  } finally {
    await srv.close();
  }
});

test('buddies see carbs only through the matching consent; carbs never create goal events or pushes', async () => {
  const srv = await startServer();
  try {
    const a = await signUp(srv.origin, 'carbsharer'); // goal 268 g
    const b = await signUp(srv.origin, 'carbviewer');
    const linkId = await link(a, b);
    await meal(a, { carbsG: 120, proteinG: 20 });
    await a.put('/api/targets/carbs', { mode: 'manual', carbsG: 250 });
    const view = async () => (await b.get(`/api/buddies/${linkId}`)).body.day;

    await a.put(`/api/buddies/${linkId}/sharing`, { progress: true, targets: false, meals: false });
    let d = await view();
    assert.deepEqual([d.progress.carbsKnownG, d.progress.mealsWithoutCarbs], [120, 0]);
    assert.equal(d.target, undefined);
    assert.equal(d.carbsRemaining, undefined, 'no remaining without the target');
    // Structural check (a substring search can match digits inside the asOf timestamp).
    const values = [];
    const keys = [];
    const walk = (x) => (Array.isArray(x) ? x.forEach(walk) : x && typeof x === 'object' ? Object.entries(x).forEach(([k, y]) => { keys.push(k); walk(y); }) : values.push(x));
    walk(d);
    assert.ok(!values.includes(250) && !keys.includes('carbsG') && !keys.includes('target'), 'goal not leaked');

    await a.put(`/api/buddies/${linkId}/sharing`, { progress: false, targets: true, meals: false });
    d = await view();
    assert.equal(d.target.carbsG, 250);
    assert.equal(d.target.gPerKg, undefined);
    assert.equal(d.target.flag, undefined);
    assert.equal(d.progress, undefined);
    assert.equal(d.carbsRemaining, undefined);

    await a.put(`/api/buddies/${linkId}/sharing`, { progress: true, targets: true, meals: false });
    assert.deepEqual((await view()).carbsRemaining, { g: 130, exact: true, atMost: false, nothingLogged: false });

    await a.put(`/api/buddies/${linkId}/sharing`, { progress: false, targets: false, meals: true });
    assert.equal((await view()).meals[0].carbsG, 120);

    // Going well over the carb goal, or editing only carbs, never creates a goal event.
    const big = (await meal(a, { carbsG: 900, kcal: 100, proteinG: 1 })).body.meal;
    await a.patch(`/api/meals/${big.id}`, { carbsG: 10 });
    const events = srv.app.db.prepare('SELECT goal FROM goal_events WHERE user_id = ?').all(a.userId).map((r) => r.goal);
    assert.ok(events.every((g) => g === 'protein' || g === 'calorie_range'));
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) n FROM goal_events WHERE user_id = ?').get(a.userId).n, 0, '620 kcal / 21 g protein: no milestone at all');
  } finally {
    await srv.close();
  }
});

test('protein milestone still fires once with carbs present (dedupe unchanged)', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'carbgoalevt'); // protein target 100 g
    const first = await meal(c, { proteinG: 100, carbsG: 30 });
    assert.deepEqual(first.body.newGoals, ['protein']);
    const m = first.body.meal;
    await c.patch(`/api/meals/${m.id}`, { proteinG: 10 });
    const again = await c.patch(`/api/meals/${m.id}`, { proteinG: 110, carbsG: 35 });
    assert.deepEqual(again.body.newGoals, [], 'edit-down-and-up does not repeat the event');
    assert.equal(srv.app.db.prepare("SELECT COUNT(*) n FROM goal_events WHERE user_id = ? AND goal = 'protein'").get(c.userId).n, 1);
  } finally {
    await srv.close();
  }
});
