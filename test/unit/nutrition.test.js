// Synthetic calculations from docs/NUTRITION-METHOD.md (no real person's data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputError, LB_TO_KG, IN_TO_CM, restingEnergy, suggestTargets, validateTargets } from '../../server/nutrition.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('Mifflin–St Jeor: documented synthetic values for both coefficients', () => {
  close(restingEnergy({ weightKg: 70, heightCm: 175, ageYears: 25, coefficient: 5 }), 1673.75);
  close(restingEnergy({ weightKg: 70, heightCm: 175, ageYears: 25, coefficient: -161 }), 1507.75);
});

test('imperial inputs give the same result as metric (exact conversions)', () => {
  const metric = suggestTargets({ units: 'metric', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 175, weight: 70 });
  const imperial = suggestTargets({ units: 'imperial', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 175 / IN_TO_CM, weight: 70 / LB_TO_KG });
  close(imperial.exact.ree, 1673.75, 1e-9);
  close(imperial.exact.ree, metric.exact.ree, 1e-9);
  assert.deepEqual(imperial.display, metric.display);
  // Rounded display values a person would type (154.3 lb, 68.9 in) stay within display tolerance.
  const typed = suggestTargets({ units: 'imperial', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 68.9, weight: 154.3 });
  assert.ok(Math.abs(typed.exact.ree - 1673.75) < 1);
});

test('gain: maintenance + 300, ±100 range, protein 1.6 g/kg', () => {
  const s = suggestTargets({ units: 'metric', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 175, weight: 70 });
  assert.equal(s.ok, true);
  close(s.exact.maintenance, 1673.75 * 1.4);
  close(s.exact.center, 1673.75 * 1.4 + 300);
  close(s.exact.low, 2543.25);
  close(s.exact.high, 2743.25);
  assert.deepEqual(s.display, { ree: 1670, maintenance: 2340, kcalLow: 2540, kcalHigh: 2740, proteinG: 112 });
});

test('lose: subtracts min(300, 10% maintenance)', () => {
  const s = suggestTargets({ units: 'metric', objective: 'lose', activity: 'low', coefficient: 5, ageYears: 25, height: 175, weight: 70 });
  close(s.exact.adjustment, -234.325);
  close(s.exact.low, 2343.25 - 234.325 - 100);
  assert.equal(s.display.kcalLow, 2010);
  assert.equal(s.display.kcalHigh, 2210);
  const big = suggestTargets({ units: 'metric', objective: 'lose', activity: 'high', coefficient: 5, ageYears: 25, height: 190, weight: 110 });
  close(big.exact.adjustment, -300);
});

test('maintain: no adjustment; activity multipliers 1.4 / 1.7 / 2.0', () => {
  for (const [activity, pal] of [['low', 1.4], ['moderate', 1.7], ['high', 2.0]]) {
    const s = suggestTargets({ units: 'metric', objective: 'maintain', activity, coefficient: -161, ageYears: 25, height: 175, weight: 70 });
    close(s.exact.maintenance, 1507.75 * pal);
    close(s.exact.center, 1507.75 * pal);
  }
});

test('no automatic loss suggestion below max(REE, 1200)', () => {
  const s = suggestTargets({ units: 'metric', objective: 'lose', activity: 'low', coefficient: -161, ageYears: 60, height: 150, weight: 45 });
  assert.equal(s.ok, false);
  assert.equal(s.reason, 'below_floor');
  assert.equal(s.display, undefined);
});

test('without a coefficient there is no estimate (manual path)', () => {
  const s = suggestTargets({ units: 'metric', objective: 'gain', activity: 'low', coefficient: null, ageYears: 25, height: 175, weight: 70 });
  assert.equal(s.ok, false);
  assert.equal(s.reason, 'no_coefficient');
});

test('rejects nonfinite, negative, out-of-range and under-18 inputs', () => {
  const base = { units: 'metric', objective: 'gain', activity: 'low', coefficient: 5, ageYears: 25, height: 175, weight: 70 };
  for (const bad of [{ weight: NaN }, { weight: Infinity }, { weight: -70 }, { height: 0 }, { ageYears: 17 }, { ageYears: 'abc' }, { weight: 1000 }]) {
    assert.throws(() => suggestTargets({ ...base, ...bad }), InputError, JSON.stringify(bad));
  }
  assert.throws(() => suggestTargets({ ...base, activity: 'extreme' }), InputError);
  assert.throws(() => suggestTargets({ ...base, objective: 'bulk' }), InputError);
});

test('confirmed targets are validated (finite, ordered, bounded)', () => {
  assert.deepEqual(validateTargets({ kcalLow: '1900', kcalHigh: 2100, proteinG: 120.4 }), { kcalLow: 1900, kcalHigh: 2100, proteinG: 120 });
  for (const bad of [
    { kcalLow: 2200, kcalHigh: 2000, proteinG: 100 },
    { kcalLow: 500, kcalHigh: 2000, proteinG: 100 },
    { kcalLow: 1000, kcalHigh: 3000, proteinG: 100 },
    { kcalLow: 2000, kcalHigh: 2200, proteinG: 0 },
    { kcalLow: 'x', kcalHigh: 2200, proteinG: 100 },
    { kcalLow: Infinity, kcalHigh: 2200, proteinG: 100 },
  ]) assert.throws(() => validateTargets(bad), InputError, JSON.stringify(bad));
});
