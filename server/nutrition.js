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

// Validates targets the user confirms (edited or fully manual).
export function validateTargets(t) {
  const kcalLow = Math.round(finiteIn(Number(t.kcalLow), LIMITS.kcal, 'kcalLow', 'Lower calorie target'));
  const kcalHigh = Math.round(finiteIn(Number(t.kcalHigh), LIMITS.kcal, 'kcalHigh', 'Upper calorie target'));
  if (kcalHigh < kcalLow) throw new InputError('kcalHigh', 'Upper calorie target must be at least the lower one.');
  if (kcalHigh - kcalLow > LIMITS.rangeWidth[1]) throw new InputError('kcalHigh', 'Calorie range can be at most 1500 kcal wide.');
  const proteinG = Math.round(finiteIn(Number(t.proteinG), LIMITS.proteinG, 'proteinG', 'Protein target'));
  return { kcalLow, kcalHigh, proteinG };
}
