// Target estimation per docs/NUTRITION-METHOD.md. Everything here is an editable
// starting point, not a prescription. Display rounding happens only at the end.

export const FORMULA_VERSION = 'msj1990+pal-points+gt1';
export const LB_TO_KG = 0.45359237;
export const IN_TO_CM = 2.54;

export const PAL = { low: 1.4, moderate: 1.7, high: 2.0 };
export const COEFFICIENTS = new Set([5, -161]);
const GAIN_KCAL = 300;
const RANGE_HALF_WIDTH = 100;
const AUTO_FLOOR_KCAL = 1200;
const PROTEIN_G_PER_KG = 1.6;

export const LIMITS = {
  ageYears: [18, 100],
  heightCm: [120, 230],
  weightKg: [35, 300],
  kcal: [800, 6000],
  rangeWidth: [0, 1500],
  proteinG: [20, 400],
};

export class InputError extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

function finiteIn(value, [lo, hi], field, label) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new InputError(field, `${label} must be a number.`);
  if (n < lo || n > hi) throw new InputError(field, `${label} must be between ${lo} and ${hi}.`);
  return n;
}

// Exact unit normalization; no intermediate rounding.
export function toKg(value, units) {
  return units === 'imperial' ? value * LB_TO_KG : value;
}
export function toCm(value, units) {
  return units === 'imperial' ? value * IN_TO_CM : value;
}

export function restingEnergy({ weightKg, heightCm, ageYears, coefficient }) {
  return 10 * weightKg + 6.25 * heightCm - 5 * ageYears + coefficient;
}

const roundTo = (n, step) => Math.round(n / step) * step;

/**
 * Builds a suggestion from formula inputs. Input measurements are in the
 * user's units; `units` is 'metric' (kg, cm) or 'imperial' (lb, in).
 * Returns { ok: true, ... } or { ok: false, reason } when no automatic
 * suggestion is appropriate (manual entry is then offered).
 */
export function suggestTargets(input) {
  const units = input.units === 'imperial' ? 'imperial' : 'metric';
  const objective = ['gain', 'lose', 'maintain'].includes(input.objective) ? input.objective : null;
  if (!objective) throw new InputError('objective', 'Choose gain, lose or maintain.');
  if (!(input.activity in PAL)) throw new InputError('activity', 'Choose an activity description.');
  const coefficient = Number(input.coefficient);
  if (!COEFFICIENTS.has(coefficient)) {
    return { ok: false, reason: 'no_coefficient', message: 'Automatic estimates need the formula coefficient. You can enter targets yourself instead.' };
  }
  const weightKg = finiteIn(toKg(Number(input.weight), units), LIMITS.weightKg, 'weight', 'Weight');
  const heightCm = finiteIn(toCm(Number(input.height), units), LIMITS.heightCm, 'height', 'Height');
  const ageYears = finiteIn(Number(input.ageYears), LIMITS.ageYears, 'ageYears', 'Age');

  const ree = restingEnergy({ weightKg, heightCm, ageYears, coefficient });
  const pal = PAL[input.activity];
  const maintenance = ree * pal;
  let adjustment = 0;
  if (objective === 'gain') adjustment = GAIN_KCAL;
  if (objective === 'lose') adjustment = -Math.min(300, maintenance * 0.1);
  const center = maintenance + adjustment;
  const low = center - RANGE_HALF_WIDTH;
  const high = center + RANGE_HALF_WIDTH;
  const proteinExact = PROTEIN_G_PER_KG * weightKg;

  const base = {
    exact: { ree, maintenance, adjustment, center, low, high, proteinG: proteinExact, weightKg, heightCm, ageYears, pal },
    formulaVersion: FORMULA_VERSION,
    assumptions: assumptionsFor(objective, pal),
  };

  const floor = Math.max(ree, AUTO_FLOOR_KCAL);
  if (low < floor) {
    return {
      ok: false,
      reason: 'below_floor',
      message: 'An automatic range here would fall below the app’s cautious floor, so no suggestion is made. Enter targets you have agreed with a professional, or track without a target.',
      ...base,
    };
  }

  return {
    ok: true,
    ...base,
    display: {
      ree: roundTo(ree, 10),
      maintenance: roundTo(maintenance, 10),
      kcalLow: roundTo(low, 10),
      kcalHigh: roundTo(high, 10),
      proteinG: Math.round(proteinExact),
    },
  };
}

function assumptionsFor(objective, pal) {
  const list = [
    'Resting energy uses the Mifflin–St Jeor equation (1990), which cannot measure your own metabolism.',
    `Whole-day activity is approximated with a multiplier of ${pal.toFixed(1)}, a point chosen within published FAO/WHO/UNU activity bands. Do not add workout calories on top.`,
  ];
  if (objective === 'gain') list.push('Gain adds about 300 kcal/day, a gradual approach described by the NHS. No rate of gain or muscle outcome is promised.');
  if (objective === 'lose') list.push('Lose subtracts the smaller of 300 kcal or 10% of estimated maintenance — a cautious app heuristic, not a clinical model.');
  if (objective === 'maintain') list.push('Maintain applies no adjustment.');
  list.push('The ±100 kcal range is a convenience tolerance, not measured uncertainty.');
  list.push('Protein defaults to 1.6 g per kg of your current weight, within the 1.4–2.0 g/kg range in the ISSN 2017 position stand.');
  list.push('Not for pregnancy, breastfeeding, under-18s or conditions needing prescribed nutrition — use your own targets instead.');
  return list;
}

// ----- Daily carbohydrate goal (docs/CARBOHYDRATE-GOAL.md) -----
// App heuristic, not a source formula and not a medical minimum: reserve 30%
// of the calorie-range midpoint for fat (an app-selected point inside the
// 20–35% of energy that the 2016 ACSM/AND/DC joint position statement gives
// as a general range), take the person's own protein target, and give the
// rest to carbohydrate at 4 kcal/g. Training workload is not asked, so the
// workload-based g/kg bands in that statement are shown only as context.
export const CARB_METHOD = 'carb-remainder-v1';
export const FAT_SHARE = 0.3;
export const KCAL_PER_G_CARB = 4;
export const KCAL_PER_G_PROTEIN = 4;
export const CARB_LIMITS = [0, 1000];

/**
 * Automatic carbohydrate grams for one target version. Returns
 * { ok: true, carbsG, exact } or { ok: false, reason } — never 0, NaN or a
 * negative number standing in for "no sensible target".
 */
export function autoCarbs({ kcalLow, kcalHigh, proteinG }) {
  const vals = [kcalLow, kcalHigh, proteinG];
  if (!vals.every((v) => typeof v === 'number' && Number.isFinite(v)) || kcalLow <= 0 || kcalHigh < kcalLow || proteinG < 0) {
    return { ok: false, reason: 'invalid_budget' };
  }
  const center = (kcalLow + kcalHigh) / 2;
  const exact = ((1 - FAT_SHARE) * center - KCAL_PER_G_PROTEIN * proteinG) / KCAL_PER_G_CARB;
  // Rounded only at the end; a result under 1 g is not a meaningful target.
  if (!(exact >= 0.5)) return { ok: false, reason: 'protein_exceeds_budget' };
  return { ok: true, carbsG: Math.round(exact), exact };
}

/**
 * How a carbohydrate target fits the calorie/protein budget. Energy left for
 * fat = midpoint − 4·protein − 4·carbs. Returns null when it fits the
 * 20–35% fat context, otherwise a flag the UI shows (never silently "fixed").
 */
export function carbBudgetFlag({ kcalLow, kcalHigh, proteinG }, carbsG) {
  const center = (kcalLow + kcalHigh) / 2;
  const used = KCAL_PER_G_PROTEIN * proteinG + KCAL_PER_G_CARB * carbsG;
  if (used > kcalHigh) return 'exceeds_calories';
  const fatShare = (center - used) / center;
  if (fatShare < 0.2) return 'little_room_for_fat';
  if (fatShare > 0.35) return 'much_room_for_fat';
  return null;
}

// Validates an explicit carbohydrate override against the target it joins.
// Impossible budgets (protein + carbs above the top of the calorie range even
// with no fat at all) are refused; tight or loose ones are kept and flagged.
export function validateCarbOverride(value, target) {
  // Blank is not zero: an empty or missing value is refused, never coerced.
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
    throw new InputError('carbsG', 'Enter a carbohydrate target in grams.');
  }
  const carbsG = Math.round(finiteIn(typeof value === 'string' ? Number(value.trim()) : value, CARB_LIMITS, 'carbsG', 'Carbohydrate target'));
  if (carbBudgetFlag(target, carbsG) === 'exceeds_calories') {
    throw new InputError('carbsG', `With ${target.proteinG} g protein, ${carbsG} g carbohydrate would exceed your upper calorie target of ${target.kcalHigh} kcal on its own. Lower it, or change your calorie or protein targets first.`);
  }
  return carbsG;
}

// Validates targets the user confirms (edited or fully manual).
export function validateTargets(t) {
  const kcalLow = Math.round(finiteIn(Number(t.kcalLow), LIMITS.kcal, 'kcalLow', 'Lower calorie target'));
  const kcalHigh = Math.round(finiteIn(Number(t.kcalHigh), LIMITS.kcal, 'kcalHigh', 'Upper calorie target'));
  if (kcalHigh < kcalLow) throw new InputError('kcalHigh', 'Upper calorie target must be at least the lower one.');
  if (kcalHigh - kcalLow > LIMITS.rangeWidth[1]) throw new InputError('kcalHigh', 'Calorie range can be at most 1500 kcal wide.');
  const proteinG = Math.round(finiteIn(Number(t.proteinG), LIMITS.proteinG, 'proteinG', 'Protein target'));
  return { kcalLow, kcalHigh, proteinG };
}
