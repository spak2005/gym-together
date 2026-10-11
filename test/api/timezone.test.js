// Local-day rules end to end: rollover in two zones, DST, explicit timezone
// change, backdating, and stable historical targets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rid, signUp, startServer } from '../helpers.js';

const meal = (c, kcal, extra = {}) => c.post('/api/meals', { requestId: rid(), name: 'Synthetic', kcal, proteinG: 10, ...extra });

test('meals land on the actor’s local day around midnight, in two different zones', async () => {
  let now = Date.parse('2026-10-11T03:30:00Z'); // 23:30 New York (10th) = 12:30 Tokyo (11th)
  const srv = await startServer({ clock: () => now });
  try {
    const ny = await signUp(srv.origin, 'ny', { timezone: 'America/New_York' });
    const tk = await signUp(srv.origin, 'tokyo', { timezone: 'Asia/Tokyo' });
    assert.equal((await meal(ny, 100)).body.meal.localDate, '2026-10-10');
    assert.equal((await meal(tk, 100)).body.meal.localDate, '2026-10-11');
    now = Date.parse('2026-10-11T04:00:00Z'); // 00:00 New York
    assert.equal((await meal(ny, 200)).body.meal.localDate, '2026-10-11');
    assert.equal((await ny.get('/api/day')).body.localDate, '2026-10-11');
    assert.equal((await ny.get('/api/day')).body.totals.kcal, 200);
    assert.equal((await ny.get('/api/day?date=2026-10-10')).body.totals.kcal, 100);
    now = Date.parse('2026-10-11T15:00:00Z'); // 00:00 Tokyo (12th)
    assert.equal((await tk.get('/api/day')).body.localDate, '2026-10-12');
    assert.equal((await tk.get('/api/day')).body.totals.count, 0, 'new day starts empty (unknown, not zero)');
  } finally {
    await srv.close();
  }
});

test('DST transition days bucket correctly (New York spring-forward and fall-back)', async () => {
  let now = Date.parse('2026-03-08T04:59:00Z'); // 23:59 EST on the 7th
  // The clock jumps months ahead, so keep the session alive for the whole test.
  const srv = await startServer({ clock: () => now, env: { GT_SESSION_TTL_HOURS: String(24 * 400) } });
  try {
    const c = await signUp(srv.origin, 'dst', { timezone: 'America/New_York' });
    assert.equal((await meal(c, 1)).body.meal.localDate, '2026-03-07');
    now = Date.parse('2026-03-08T05:00:00Z'); // 00:00 EST on the 8th
    assert.equal((await meal(c, 1)).body.meal.localDate, '2026-03-08');
    now = Date.parse('2026-03-09T03:59:00Z'); // 23:59 EDT on the 8th (23-hour day)
    assert.equal((await meal(c, 1)).body.meal.localDate, '2026-03-08');
    // A backdated entry at a skipped wall time resolves forward, same day.
    const skipped = await meal(c, 1, { localDate: '2026-03-08', time: '02:30' });
    assert.equal(skipped.body.meal.localDate, '2026-03-08');
    assert.equal(skipped.body.meal.consumedAt, Date.parse('2026-03-08T07:30:00Z'));
    now = Date.parse('2026-11-02T04:59:00Z'); // 23:59 EST on Nov 1 (25-hour day)
    assert.equal((await meal(c, 1)).body.meal.localDate, '2026-11-01');
    now = Date.parse('2026-11-02T05:00:00Z');
    assert.equal((await meal(c, 1)).body.meal.localDate, '2026-11-02');
  } finally {
    await srv.close();
  }
});

test('changing timezone is explicit and never re-buckets history', async () => {
  let now = Date.parse('2026-10-11T22:30:00Z'); // 23:30 London (11th) = 07:30 Tokyo (12th)
  const srv = await startServer({ clock: () => now });
  try {
    const c = await signUp(srv.origin, 'traveller', { timezone: 'Europe/London' });
    const m = await meal(c, 500);
    assert.equal(m.body.meal.localDate, '2026-10-11');
    assert.equal(m.body.meal.timezone, 'Europe/London');
    assert.equal((await c.put('/api/profile/timezone', { timezone: 'Not/AZone' })).status, 400);
    const tz = await c.put('/api/profile/timezone', { timezone: 'Asia/Tokyo' });
    assert.equal(tz.body.today, '2026-10-12');
    const later = await meal(c, 300);
    assert.equal(later.body.meal.localDate, '2026-10-12');
    assert.equal(later.body.meal.timezone, 'Asia/Tokyo');
    const old = (await c.get('/api/day?date=2026-10-11')).body;
    assert.equal(old.totals.kcal, 500);
    assert.equal(old.meals[0].timezone, 'Europe/London', 'history keeps its captured zone');
    // An explicit correction moves a meal deliberately.
    const moved = await c.patch(`/api/meals/${m.body.meal.id}`, { localDate: '2026-10-12', time: '07:00' });
    assert.equal(moved.body.meal.localDate, '2026-10-12');
    assert.equal(moved.body.meal.timezone, 'Asia/Tokyo');
    assert.equal((await c.get('/api/day')).body.totals.kcal, 800);
  } finally {
    await srv.close();
  }
});

test('historical targets stay with their days; weight entries never change targets', async () => {
  let now = Date.parse('2026-10-05T12:00:00Z');
  const srv = await startServer({ clock: () => now });
  try {
    const c = await signUp(srv.origin, 'history', { targets: { kcalLow: 2000, kcalHigh: 2200, proteinG: 100 } });
    await meal(c, 2100);
    now = Date.parse('2026-10-11T12:00:00Z');
    await c.post('/api/weights', { value: 90 });
    assert.equal((await c.get('/api/me')).body.target.kcalLow, 2000, 'weight did not change targets');
    await c.put('/api/profile', { displayName: 'Synthetic history', units: 'metric', timezone: 'UTC', objective: 'lose', method: 'manual', targets: { kcalLow: 1700, kcalHigh: 1900, proteinG: 120 } });
    const old = (await c.get('/api/day?date=2026-10-05')).body;
    assert.deepEqual([old.target.kcalLow, old.target.kcalHigh, old.status], [2000, 2200, 'in_range']);
    assert.equal((await c.get('/api/day')).body.target.kcalLow, 1700);
    const trends = (await c.get('/api/trends')).body;
    const d5 = trends.days.find((d) => d.date === '2026-10-05');
    const d11 = trends.days.find((d) => d.date === '2026-10-11');
    assert.equal(d5.target.kcalLow, 2000);
    assert.equal(d11.target.kcalLow, 1700);
    // Gaps are not zeros: unlogged days have null totals and are excluded from averages.
    assert.equal(trends.loggedDays, 1);
    assert.equal(trends.averages.kcal, 2100);
    assert.ok(trends.days.filter((d) => !d.logged).every((d) => d.kcal === null && d.status === null));
    // A true recorded zero is different from a gap.
    await c.post('/api/meals', { requestId: rid(), name: 'Synthetic tea', kcal: 0, proteinG: 0 });
    const t2 = (await c.get('/api/trends')).body;
    assert.equal(t2.days.find((d) => d.date === '2026-10-11').kcal, 0);
    assert.equal(t2.loggedDays, 2);
    assert.equal(t2.averages.kcal, 1050);
  } finally {
    await srv.close();
  }
});

test('onboarding preview arithmetic matches the documented method; manual path needs no physiology', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'onboard', null);
    assert.equal((await c.get('/api/day')).status, 409, 'nothing works before onboarding');
    const metric = (await c.post('/api/targets/preview', { units: 'metric', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 175, weight: 70 })).body;
    assert.deepEqual(metric.display, { ree: 1670, maintenance: 2340, kcalLow: 2540, kcalHigh: 2740, proteinG: 112 });
    assert.equal(metric.reeKcal, 1674);
    const imperial = (await c.post('/api/targets/preview', { units: 'imperial', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 175 / 2.54, weight: 70 / 0.45359237 })).body;
    assert.deepEqual(imperial.display, metric.display);
    const bad = await c.post('/api/targets/preview', { units: 'metric', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 175, weight: -1 });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.field, 'weight');
    // Estimate path stores inputs and marks the method.
    const est = await c.put('/api/profile', { displayName: 'Synthetic onboard', units: 'imperial', timezone: 'UTC', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 175 / 2.54, weight: 70 / 0.45359237, method: 'estimate', targets: { kcalLow: 2540, kcalHigh: 2740, proteinG: 112 } });
    assert.equal(est.body.target.method, 'estimate');
    assert.ok(Math.abs(est.body.profile.weightKg - 70) < 1e-9);
    // Editing the suggestion is recorded as such.
    const edited = await c.put('/api/profile', { displayName: 'Synthetic onboard', units: 'metric', timezone: 'UTC', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 175, weight: 70, method: 'estimate', targets: { kcalLow: 2500, kcalHigh: 2700, proteinG: 120 } });
    assert.equal(edited.body.target.method, 'estimate_edited');
    // Manual path: no age/height/weight/coefficient stored.
    const man = await c.put('/api/profile', { displayName: 'Synthetic onboard', units: 'metric', timezone: 'UTC', objective: 'maintain', method: 'manual', targets: { kcalLow: 1800, kcalHigh: 2000, proteinG: 90 } });
    assert.equal(man.status, 200);
    assert.deepEqual([man.body.profile.ageYears, man.body.profile.heightCm, man.body.profile.weightKg, man.body.profile.coefficient], [null, null, null, null]);
    assert.equal(man.body.target.method, 'manual');
    // Estimate requested without the needed inputs is refused, not guessed.
    const missing = await c.put('/api/profile', { displayName: 'x', units: 'metric', timezone: 'UTC', objective: 'gain', method: 'estimate', targets: { kcalLow: 1800, kcalHigh: 2000, proteinG: 90 } });
    assert.equal(missing.status, 400);
  } finally {
    await srv.close();
  }
});
