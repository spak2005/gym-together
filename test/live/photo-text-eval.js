// Bounded PAID evaluation of photo + optional text estimates with the release
// model, gpt-6.1-sol, through the same hosted adapter and app budget the app
// uses (direct mode: no local HTTP hop). Run ONLY by the operator/coordinator
// where the key is available through the existing secure route: a variable
// named by GT_VISION_API_KEY_ENV, optionally loaded by the app from the
// operator-managed dotenv file named in GT_VISION_API_KEY_DOTENV. This script
// never reads, prints or stores the key.
//
// Plan (PUBLIC Wikimedia Commons fixture only): the plain rice bowl twice —
// a genuine photo-only request (no notes at all), then with a description
// stating olive oil stirred in AFTER cooking (extra fat, so adding it on top
// of plain cooked rice is not a double count).
// Limits (bounded synthetic verification authority): at most 2 requests and
// $0.05 IN TOTAL across all runs in its own persistent ledger
// (runtime/test/vision-eval/photo-text-eval.db); each request is checked
// against its own worst case before sending, so with gpt-6.1-sol's
// conservative reservation (~$0.043) it may well stop after one request.
// No retries; stops at the first failure; the ledger is never reset. The
// earlier gpt-4o-mini ledger (hosted-eval.db) is not touched.
//
//   GT_PHOTO_TEXT_EVAL_CONFIRM=1 GT_VISION_MODEL=gpt-6.1-sol GT_VISION_API_KEY_ENV=OPENAI_API_KEY \
//     [GT_VISION_API_KEY_DOTENV=/abs/path/.env] node test/live/photo-text-eval.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURES, runDirect } from './hosted-eval.js';

export const MODEL = 'gpt-6.1-sol';
export const LIMITS = { maxRequests: 2, maxUsd: 0.05 };
export const PLAN = [
  { key: 'rice', context: {} },
  { key: 'rice', context: { description: 'Plain boiled white rice with about 2 tbsp (28 g) of olive oil stirred in after cooking.' } },
];

export function preflight(env = process.env, dir = FIXTURES) {
  if (env.GT_PHOTO_TEXT_EVAL_CONFIRM !== '1') return 'Refusing: this makes up to 2 paid requests in total. Set GT_PHOTO_TEXT_EVAL_CONFIRM=1.';
  if (env.GT_VISION_MODEL !== MODEL) return `Refusing: GT_VISION_MODEL must be exactly ${MODEL} (no substitute).`;
  const keyEnv = env.GT_VISION_API_KEY_ENV || '';
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(keyEnv)) return 'Refusing: GT_VISION_API_KEY_ENV must name the key variable.';
  // Presence only: the value is never read here (the adapter loads it).
  if (!Object.hasOwn(env, keyEnv) && !path.isAbsolute(env.GT_VISION_API_KEY_DOTENV || '')) {
    return 'Refusing: the key variable is not set and no GT_VISION_API_KEY_DOTENV reference is given.';
  }
  if (!fs.existsSync(path.join(dir, 'rice.jpg'))) return 'Refusing: public fixture missing. Run node scripts/fetch-eval-photos.js first.';
  return null;
}

export function run(opts = {}) {
  return runDirect({ ...opts, plan: PLAN, limits: LIMITS, model: MODEL, mode: 'photo-text-direct',
    dbFile: opts.dbFile ?? path.join(opts.dir ?? FIXTURES, 'photo-text-eval.db') });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const refusal = preflight();
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
  const s = await run({ keyEnv: process.env.GT_VISION_API_KEY_ENV });
  console.log(`requests=${s.requestsThisRun} counted=$${s.countedThisRunUsd.toFixed(6)} ledger=${s.ledgerTotal.requests}/${LIMITS.maxRequests} ${s.stopped || ''}\nwrote ${s.file}`);
  process.exitCode = s.stopped && !s.stopped.startsWith('limit reached') ? 1 : 0;
}
