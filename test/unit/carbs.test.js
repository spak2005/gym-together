// Daily carbohydrate goal: the app heuristic, its edge cases and rounding,
// override validation, and reference-only carbohydrate in photo estimates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoCarbs, carbBudgetFlag, suggestTargets, validateCarbOverride, InputError } from '../../server/nutrition.js';
import { carbTarget, carbsConsumed, carbsRemaining } from '../../server/ledger.js';
import { FOODS } from '../../server/foods.js';
import { ESTIMATE_SCHEMA, validateEstimate } from '../../server/vision.js';

test('automatic goal = (70% of the calorie midpoint − 4 × protein) / 4, rounded only at the end', () => {
  // 2540–2740 kcal, 112 g protein: (0.7 × 2640 − 448) / 4 = 350.
  const r = autoCarbs({ kcalLow: 2540, kcalHigh: 2740, proteinG: 112 });
  assert.deepEqual([r.ok, r.carbsG], [true, 350]);
  assert.ok(Math.abs(r.exact - 350) < 1e-9);
  // 1870–2070, 133 g: (1379 − 532) / 4 = 211.75 → 212 (not 211 from rounding the midpoint first).
  const a = autoCarbs({ kcalLow: 1870, kcalHigh: 2070, proteinG: 133 });
  assert.equal(a.carbsG, 212);
  assert.ok(Math.abs(a.exact - 211.75) < 1e-9);
  // A single-number "range" works too.
  assert.equal(autoCarbs({ kcalLow: 2000, kcalHigh: 2000, proteinG: 100 }).carbsG, 250);
});

test('no fabricated 0, NaN or negative target: inconsistent or unusable budgets give a reason', () => {
  assert.deepEqual(autoCarbs({ kcalLow: 800, kcalHigh: 900, proteinG: 400 }), { ok: false, reason: 'protein_exceeds_budget' });
  // Exactly at the edge: under half a gram is not a target.
  assert.equal(autoCarbs({ kcalLow: 1000, kcalHigh: 1000, proteinG: 175 }).reason, 'protein_exceeds_budget');
  for (const bad of [
    { kcalLow: NaN, kcalHigh: 2000, proteinG: 100 }, { kcalLow: 0, kcalHigh: 0, proteinG: 100 },
    { kcalLow: 2200, kcalHigh: 2000, proteinG: 100 }, { kcalLow: 2000, kcalHigh: 2200, proteinG: -1 },
    { kcalLow: '2000', kcalHigh: 2200, proteinG: 100 }, {},
  ]) assert.deepEqual(autoCarbs(bad), { ok: false, reason: 'invalid_budget' }, JSON.stringify(bad));
});

test('estimated targets for gain / lose / maintain and both unit systems give coherent carb goals', () => {
  const base = { activity: 'moderate', coefficient: 5, ageYears: 30 };
  const metric = { ...base, units: 'metric', height: 180, weight: 80 };
  const imperial = { ...base, units: 'imperial', height: 180 / 2.54, weight: 80 / 0.45359237 };
  for (const objective of ['gain', 'lose', 'maintain']) {
    const m = suggestTargets({ ...metric, objective });
    const i = suggestTargets({ ...imperial, objective });
    assert.deepEqual(m.display, i.display, objective);
    const c = autoCarbs(m.display);
    assert.equal(c.ok, true);
    assert.equal(c.carbsG, autoCarbs(i.display).carbsG);
    // Energy check: protein + carbs + 30% fat ≈ the midpoint.
    const mid = (m.display.kcalLow + m.display.kcalHigh) / 2;
    assert.ok(Math.abs(4 * m.display.proteinG + 4 * c.carbsG + 0.3 * mid - mid) <= 2, objective);
    assert.equal(carbBudgetFlag(m.display, c.carbsG), null, 'automatic goal sits at a 30% fat share');
  }
  // Without the coefficient there is no estimate, hence nothing to derive from.
  assert.equal(suggestTargets({ ...metric, objective: 'maintain', coefficient: null }).ok, false);
});

test('explicit overrides: finite, non-negative, bounded; impossible budgets refused; tight or loose ones flagged', () => {
  const t = { kcalLow: 1800, kcalHigh: 2000, proteinG: 150 };
  assert.equal(validateCarbOverride('180', t), 180);
  assert.equal(validateCarbOverride(180.4, t), 180);
  assert.equal(validateCarbOverride(0, t), 0, 'zero is allowed as an explicit choice');
  for (const bad of [-1, 1001, 'abc', NaN, Infinity, null, '']) assert.throws(() => validateCarbOverride(bad, t), InputError, String(bad));
  // 150 g protein = 600 kcal; 360 g carbs = 1440 → 2040 > 2000 even with no fat.
  assert.throws(() => validateCarbOverride(360, t), /exceed your upper calorie target/);
  assert.equal(carbBudgetFlag(t, 300), 'little_room_for_fat');
  assert.equal(carbBudgetFlag(t, 50), 'much_room_for_fat');
  assert.equal(carbBudgetFlag(t, 190), null);
});

test('carb goal of a target version: legacy rows are automatic; manual stays manual; g/kg only with a weight', () => {
  const legacy = { kcal_low: 2540, kcal_high: 2740, protein_g: 112, carbs_mode: null, carbs_g: null };
  assert.deepEqual(carbTarget(legacy), { g: 350, mode: 'auto', method: 'carb-remainder-v1', reason: null, flag: null, gPerKg: null });
  assert.equal(carbTarget(legacy, 70).gPerKg, 5);
  const manual = carbTarget({ ...legacy, carbs_mode: 'manual', carbs_g: 420 });
  assert.deepEqual([manual.g, manual.mode, manual.method], [420, 'manual', 'manual']);
  const none = carbTarget({ kcal_low: 800, kcal_high: 900, protein_g: 400, carbs_mode: 'auto', carbs_g: null }, 70);
  assert.deepEqual([none.g, none.reason, none.gPerKg, none.flag], [null, 'protein_exceeds_budget', null, null]);
  assert.equal(carbTarget(null), null);
});

test('coverage and remaining: exact only when every meal has carbs; "at most" otherwise; nothing logged is not zero', () => {
  const goal = { g: 300 };
  const none = carbsConsumed({ count: 0, carbs: 0, carbsKnown: 0 });
  assert.deepEqual(none, { knownG: 0, mealsWithCarbs: 0, mealsWithoutCarbs: 0, complete: false });
  assert.deepEqual(carbsRemaining(goal, none), { g: 300, exact: false, nothingLogged: true });
  const all = carbsConsumed({ count: 2, carbs: 120.04, carbsKnown: 2 });
  assert.deepEqual(carbsRemaining(goal, all), { g: 180, exact: true, atMost: false, nothingLogged: false });
  const some = carbsConsumed({ count: 3, carbs: 120, carbsKnown: 2 });
  assert.equal(some.mealsWithoutCarbs, 1);
  assert.deepEqual(carbsRemaining(goal, some), { g: 180, exact: false, atMost: true, nothingLogged: false });
  assert.equal(carbsRemaining(goal, carbsConsumed({ count: 1, carbs: 340, carbsKnown: 1 })).g, -40, 'over the goal');
  assert.equal(carbsRemaining({ g: null }, all), null, 'no goal → no remaining');
  // A known zero is known.
  assert.equal(carbsConsumed({ count: 1, carbs: 0, carbsKnown: 1 }).complete, true);
});

test('USDA reference rows carry carbohydrate from the same cited records', () => {
  assert.equal(FOODS.length, 40, '34 foods + 6 stated fats/sweeteners (round 16)');
  for (const f of FOODS) {
    assert.ok(Number.isFinite(f.carbs) && f.carbs >= 0 && f.carbs + f.protein <= 100, f.key);
  }
  const by = Object.fromEntries(FOODS.map((f) => [f.key, f]));
  assert.equal(by.banana.carbs, 22.84);
  assert.equal(by.chicken_breast.carbs, 0, 'a real zero, not unknown');
  assert.equal(by.white_rice.carbs, 28.17);
});

const raw = (items, extra = {}) => ({ visible: 'a plate', is_food: true, added_fat_or_sauce_likely: false, items, ...extra });
const it = (o) => ({ count: 0, grams_from_person: true, kcal_per_100g: 150, protein_per_100g: 5, ...o });

test('estimates: carbs from reference rows, else the model’s own consistent per-100 g value (flagged); never from calories/protein', () => {
  // Mixed plate, both referenced: 46 g fried egg (0.83/100 g) + 120 g fries (37.2/100 g) = 45 g.
  const e = validateEstimate(raw([it({ name: 'fried egg', match: 'fried_egg', grams: 46 }), it({ name: 'french fries', match: 'french_fries', grams: 120 })]),
    { portion: 'one fried egg (about 46 g) and about 120 g of fries' });
  assert.equal(e.carbsG, 45);
  assert.deepEqual(e.items.map((i) => i.carbsG), [0.4, 44.6]);
  assert.equal(e.carbsBasis, 'reference');
  // An unreferenced item with the model's own (energy-consistent) carbs: known, flagged as mixed.
  const mixed = validateEstimate(raw([it({ name: 'white rice', match: 'white_rice', grams: 200 }), it({ name: 'jollof sauce', match: 'other', grams: 100, carbs_per_100g: 12 })]),
    { portion: 'about 200 g of rice and 100 g of sauce' });
  assert.deepEqual([mixed.status, mixed.carbsG, mixed.carbsBasis], ['ok', 68, 'mixed']);
  assert.deepEqual(mixed.items.map((i) => i.carbsG), [56.3, 12]);
  assert.ok(mixed.notes.some((n) => /model’s estimates, not reference values/.test(n)));
  // Without a model value (older outputs), or with one that contradicts its own energy: unknown, not partial.
  const old = validateEstimate(raw([it({ name: 'white rice', match: 'white_rice', grams: 200 }), it({ name: 'jollof sauce', match: 'other', grams: 100 })]), { portion: 'about 200 g of rice and 100 g of sauce' });
  assert.deepEqual([old.carbsG, old.items[1].carbsG], [null, null]);
  assert.ok(old.notes.some((n) => /Carbohydrate not estimated/.test(n)));
  const odd = validateEstimate(raw([it({ name: 'jollof sauce', match: 'other', grams: 100, kcal_per_100g: 60, protein_per_100g: 2, carbs_per_100g: 60 })]), { portion: '100 g' });
  assert.equal(odd.carbsG, null, '60 g carbs + 2 g protein = 248 kcal per 100 g cannot fit 60 kcal');
  assert.ok(odd.notes.some((n) => /didn’t fit its own energy value/.test(n)));
  // Counts use the USDA piece weight: 2 bananas = 236 g × 22.84 % = 53.9 → 54.
  const count = validateEstimate(raw([it({ name: 'banana', match: 'banana', count: 2, grams: 200, grams_from_person: false })]), { portion: 'two bananas' });
  assert.equal(count.carbsG, 54);
  // Zero-carb reference food: a known zero.
  const chicken = validateEstimate(raw([it({ name: 'chicken breast', match: 'chicken_breast', grams: 150 })]), { portion: 'about 150 g' });
  assert.equal(chicken.carbsG, 0);
  // The model's carbohydrate field exists for unreferenced foods only; reference rows always win.
  assert.ok(ESTIMATE_SCHEMA.properties.items.items.required.includes('carbs_per_100g'));
  const refWins = validateEstimate(raw([it({ name: 'banana', match: 'banana', grams: 118, carbs_per_100g: 90 })]), { portion: '118 g' });
  assert.equal(refWins.carbsG, 27, 'USDA 22.84/100 g, not the model’s 90');
});
