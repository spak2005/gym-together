// Bounded PAID evaluation of the hosted GPT-4o mini adapter, through the real
// app API with a throwaway runtime directory and one synthetic account.
// Run ONLY by the operator/coordinator in an environment where a secure
// mechanism supplies the provider key in the variable NAMED by
// GT_VISION_API_KEY_ENV. This script never reads, prints or stores the key.
//
// Hard limits (all enforced here, independently of the provider account):
// - at most 6 requests, no retries, stops at the first failed estimate;
// - an app budget of $0.05 for the run (worst case per request ~$0.0017, so
//   6 requests reserve at most ~$0.0103);
// - PUBLIC Wikimedia Commons photos only (scripts/fetch-eval-photos.js),
//   no personal photos. Mixed meals included.
//
//   GT_HOSTED_EVAL_CONFIRM=1 GT_VISION_API_KEY_ENV=<VAR_NAME> node test/live/hosted-eval.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signUp, startServer } from '../helpers.js';
import { CASES, reference } from './vision-eval.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIR = path.join(ROOT, 'runtime/test/vision-eval');
export const MAX_REQUESTS = 6;
export const MAX_USD = 0.05;
// Single foods, then mixed plates (egg + fries, breaded chicken + zucchini, spaghetti).
export const PLAN = ['banana', 'rice', 'pizza', 'egg_fries', 'chicken_zucchini', 'spaghetti'];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.GT_HOSTED_EVAL_CONFIRM !== '1') {
    console.error('Refusing: this makes up to 6 paid requests. Set GT_HOSTED_EVAL_CONFIRM=1 to proceed.');
    process.exit(2);
  }
  const keyEnv = process.env.GT_VISION_API_KEY_ENV || '';
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(keyEnv) || !process.env[keyEnv]) {
    console.error('Refusing: GT_VISION_API_KEY_ENV must name a variable that the secure environment has set.');
    process.exit(2);
  }
  const missing = PLAN.filter((k) => !fs.existsSync(path.join(DIR, `${k}.jpg`)));
  if (missing.length) {
    console.error(`Refusing: public fixtures missing (${missing.join(', ')}). Run node scripts/fetch-eval-photos.js first.`);
    process.exit(2);
  }
  const srv = await startServer({ env: {
    GT_VISION_PROVIDER: 'openai',
    GT_VISION_BASE_URL: process.env.GT_VISION_BASE_URL || 'https://api.openai.com/v1',
    GT_VISION_MODEL: process.env.GT_VISION_MODEL || 'gpt-4o-mini',
    GT_VISION_API_KEY_ENV: keyEnv,
    GT_VISION_TIMEOUT_MS: '20000',
    GT_VISION_LABEL: 'OpenAI gpt-4o-mini',
    GT_VISION_DAILY_BUDGET_USD: String(MAX_USD),
    GT_VISION_PER_USER_DAILY: String(MAX_REQUESTS),
  } });
  const rows = [];
  let stopped = null;
  try {
    const c = await signUp(srv.origin, 'hostedeval');
    for (const key of PLAN.slice(0, MAX_REQUESTS)) {
      const cs = CASES.find((x) => x.key === key);
      const f = new FormData();
      f.append('photo', new Blob([fs.readFileSync(path.join(DIR, `${key}.jpg`))], { type: 'image/jpeg' }), 'p.jpg');
      const d = await c.req('POST', '/api/drafts', f);
      const t = Date.now();
      const r = await c.post(`/api/drafts/${d.body.draft.id}/estimate`, { portion: cs.portion });
      const draft = r.body.draft;
      const spend = srv.app.db.prepare('SELECT status, reserved_micro, actual_micro FROM vision_spend ORDER BY id DESC LIMIT 1').get();
      const ref = reference(cs);
      const est = draft?.estimate;
      const row = {
        case: key, portion: cs.portion, seconds: Math.round((Date.now() - t) / 100) / 10, httpStatus: r.status,
        estimateStatus: draft?.estimateStatus ?? null, error: draft?.estimateError ?? r.body.error?.code ?? null,
        kcal: est?.kcal ?? null, proteinG: est?.proteinG ?? null, question: est?.question ?? null,
        items: (est?.items || []).map((i) => ({ name: i.name, grams: i.grams, basis: i.basis, gramsFrom: i.gramsFrom })),
        reference: ref, spend: spend ? { ...spend } : null,
      };
      rows.push(row);
      console.log(JSON.stringify(row));
      await c.del(`/api/drafts/${d.body.draft.id}`);
      if (!draft || draft.estimateStatus === 'failed' || !srv.app.ctx.vision.status().available) {
        stopped = `stopped after ${key}: ${row.error || 'provider unavailable'}`;
        break;
      }
    }
  } finally {
    const total = srv.app.ctx.vision.budget.today();
    const summary = { at: new Date().toISOString(), model: process.env.GT_VISION_MODEL || 'gpt-4o-mini', requests: rows.length, stopped,
      countedMicroUsd: total.micro, countedUsd: total.micro / 1e6, limits: { maxRequests: MAX_REQUESTS, maxUsd: MAX_USD }, rows };
    await srv.close();
    const out = path.join(DIR, `hosted-results-${Date.now()}.json`);
    fs.writeFileSync(out, JSON.stringify(summary, null, 2));
    console.log(`requests=${rows.length} counted=$${(total.micro / 1e6).toFixed(6)} ${stopped || ''}\nwrote ${out}`);
  }
}
