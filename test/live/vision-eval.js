// Usefulness evaluation of photo estimates through the real app API and the
// project-local vision server. Photos: public Wikimedia Commons images fetched
// by scripts/fetch-eval-photos.js into runtime/test/vision-eval/ (not
// committed). Each case states the portion explicitly, as a user would type
// it. The reference is USDA FoodData Central composition (per 100 g, fdcId
// cited) × that stated portion — a consistency check against an
// authoritative source, NOT measured ground truth for the photo.
//   node test/live/vision-eval.js [runs=1]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signUp, startServer } from '../helpers.js';
import { FOODS } from '../../server/foods.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIR = path.join(ROOT, 'runtime/test/vision-eval');
const RUNS = Number(process.argv[2] || 1);

// Reference composition comes from the same cited USDA table the app uses.
const FDC = Object.fromEntries(FOODS.map((f) => [f.key, f]));

// parts: [food, grams stated in the context]. bound: 'lower' when the
// reference omits something visible (e.g. breading), so it is a floor only.
export const CASES = [
  { key: 'banana', portion: 'one medium banana, about 118 g', parts: [['banana', 118]] },
  { key: 'apple', portion: 'one medium apple, about 180 g', parts: [['apple', 180]] },
  { key: 'rice', portion: 'the whole bowl, about 190 g of cooked white rice', parts: [['white_rice', 190]] },
  { key: 'pizza', portion: 'one slice, about 110 g', parts: [['cheese_pizza', 110]] },
  { key: 'egg_fries', portion: 'one fried egg (about 46 g) and about 120 g of fries', parts: [['fried_egg', 46], ['french_fries', 120]] },
  { key: 'chicken_zucchini', portion: 'one breaded chicken breast, about 150 g, and a few slices of zucchini', parts: [['chicken_breast', 150]], bound: 'lower' },
  { key: 'spaghetti', portion: 'the whole plate, about 350 g', parts: [] },
  { key: 'fried_egg', portion: 'all of it', parts: [] },
];

// Natural wording without grams. References use USDA standard piece weights
// for counted pieces; vague amounts get no reference ('comparator' marks a
// USDA typical serving shown for orientation only, never graded).
export const NATURAL = [
  { key: 'banana', portion: 'one banana', parts: [['banana', 118]] },
  { key: 'apple', portion: 'one apple', parts: [['apple', 182]] },
  { key: 'rice', portion: 'the whole bowl', parts: [['white_rice', 158]], bound: 'comparator' },
  { key: 'pizza', portion: 'one slice', parts: [['cheese_pizza', 107]] },
  { key: 'egg_fries', portion: 'one fried egg and a medium serving of fries', parts: [['fried_egg', 46], ['french_fries', 170]], bound: 'comparator' },
  { key: 'chicken_zucchini', portion: 'one breaded chicken breast and some zucchini', parts: [['chicken_breast', 172]], bound: 'lower' },
  { key: 'spaghetti', portion: 'the whole plate', parts: [] },
  { key: 'fried_egg', portion: 'a two-egg omelette', parts: [] },
];

export function reference(c) {
  if (!c.parts.length) return null;
  let kcal = 0;
  let protein = 0;
  for (const [food, g] of c.parts) {
    kcal += (FDC[food].kcal * g) / 100;
    protein += (FDC[food].protein * g) / 100;
  }
  // Note: when the app recognises these foods and the person states grams,
  // its estimate equals this reference by construction. Agreement then shows
  // correct identification, mapping and amount handling, not independent accuracy.
  return { kcal: Math.round(kcal), proteinG: Math.round(protein * 10) / 10, bound: c.bound || 'point', sources: c.parts.map(([f]) => FDC[f].fdcId) };
}

function grade(est, ref, cs) {
  if (!ref || est?.status !== 'ok') return null;
  if (ref.bound === 'comparator') return { kcalRatioToTypicalServing: Math.round((est.kcal / ref.kcal) * 100) / 100, graded: false };
  const ratio = est.kcal / ref.kcal;
  const used = new Set((est.items || []).filter((i) => i.basis.startsWith('fdc:')).map((i) => Number(i.basis.slice(4))));
  return {
    kcalRatio: Math.round(ratio * 100) / 100,
    proteinRatio: ref.proteinG ? Math.round((est.proteinG / ref.proteinG) * 100) / 100 : null,
    refInsideRange: est.kcalLow <= ref.kcal && ref.kcal <= est.kcalHigh,
    within25pct: ref.bound === 'lower' ? est.kcal >= ref.kcal * 0.75 : Math.abs(ratio - 1) <= 0.25,
    referenceFoodsUsed: ref.sources.every((id) => used.has(id)),
    statedAmountUsed: cs.parts.every(([f, g]) => (est.items || []).some((i) => i.basis === `fdc:${FDC[f].fdcId}` && i.grams === g && ['you', 'count'].includes(i.gramsFrom))),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = {
    GT_VISION_PROVIDER: 'openai-compatible', GT_VISION_BASE_URL: 'http://127.0.0.1:3018/v1', GT_VISION_MODEL: 'gym-local-vision',
    GT_VISION_API_KEY_FILE: 'runtime/vision/api-key', GT_VISION_TIMEOUT_MS: '240000', GT_VISION_LABEL: 'on-server Qwen3-VL 2B', GT_VISION_DEBUG_RAW: '1',
  };
  const srv = await startServer({ env });
  const rows = [];
  try {
    const c = await signUp(srv.origin, 'visioneval');
    for (let run = 1; run <= RUNS; run++) {
      for (const cs of process.env.GT_EVAL_WORDING === 'natural' ? NATURAL : CASES) {
        if (process.env.GT_EVAL_ONLY && !process.env.GT_EVAL_ONLY.split(',').includes(cs.key)) continue;
        const file = path.join(DIR, `${cs.key}.jpg`);
        if (!fs.existsSync(file)) {
          console.log(`skip ${cs.key}: photo missing (run scripts/fetch-eval-photos.js)`);
          continue;
        }
        const f = new FormData();
        f.append('photo', new Blob([fs.readFileSync(file)], { type: 'image/jpeg' }), 'p.jpg');
        const d = await c.req('POST', '/api/drafts', f);
        const t = Date.now();
        const portion = process.env.GT_EVAL_NOPORTION ? '' : cs.portion;
        const r = await c.post(`/api/drafts/${d.body.draft.id}/estimate`, { portion });
        const secs = (Date.now() - t) / 1000;
        const est = r.body.draft?.estimate ?? { error: r.body.error };
        const ref = reference(cs);
        const row = { run, case: cs.key, portion, seconds: Math.round(secs * 10) / 10, estimate: est, reference: ref, grade: portion ? grade(est, ref, cs) : null };
        rows.push(row);
        console.log(JSON.stringify(row));
        await c.del(`/api/drafts/${d.body.draft.id}`);
      }
    }
  } finally {
    await srv.close();
  }
  const out = path.join(DIR, `results-${process.env.GT_EVAL_TAG || 'run'}.json`);
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), rows }, null, 2));
  console.log(`wrote ${out}`);
}
