// Production full-app verification of hosted photo estimates, through the
// public camera-first URL exactly as a browser uses it: a NEW synthetic
// account, public Wikimedia Commons fixtures only, async start + polling
// every 3 s, then logging (and deleting) the meal. Run by the coordinator
// after the hosted provider is enabled in production. Never reads or uses
// real accounts or personal photos; never claims phone push.
//
// Limits (separate from the direct-adapter ledger, which is left untouched):
// - at most 6 provider requests IN TOTAL across runs (ledger:
//   runtime/test/vision-eval/production-verify.db), 3 per run by default,
//   counted at worst case ($0.00171 each) against $0.05;
// - the production app's own $0.10/day and 10/person/day still apply;
// - no retries; stops at the first failure.
//
//   GT_VERIFY_CONFIRM=1 GT_VERIFY_ORIGIN=https://<camera-first URL> node test/live/production-verify.js [--max=3]
//   ... after the coordinator restarts the service:
//   GT_VERIFY_CONFIRM=1 node test/live/production-verify.js --after-restart
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '../helpers.js';
import { CASES } from './vision-eval.js';
import { contextText } from '../../server/vision.js';
import { reservationMicro } from '../../server/vision-hosted.js';
import { resolveHostedModel } from '../../server/vision-models.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const FIXTURES = path.join(ROOT, 'runtime/test/vision-eval');
export const MAX_TOTAL = 6;
// The harness's own total: the bounded synthetic verification authority of
// at most 6 requests and $0.05 across all runs. There is no override; with
// gpt-6.1-sol's conservative per-request worst case (~$0.043) and the rows
// already in the ledger it may stop before or after one request, which is
// the intended conservative outcome.
export const MAX_USD = 0.05;
export const LEGACY_ROW_MICRO = 1710; // rows recorded before per-request worst cases (gpt-4o-mini)
export const MODEL = 'gpt-6.1-sol';
// The mixed plate as a genuine photo-only request (no notes at all), then
// plain rice with a description of olive oil stirred in AFTER cooking, then
// the earlier cases with their stated portions.
export const PLAN = [
  { key: 'egg_fries', notes: {} },
  { key: 'rice', notes: { description: 'Plain boiled white rice with about 2 tbsp (28 g) of olive oil stirred in after cooking.' } },
  { key: 'banana' }, { key: 'chicken_zucchini' }, { key: 'pizza' }, { key: 'spaghetti' },
];

// Worst case of one request as the server computes it (default profile for
// the model, image bound included), for exactly the notes this harness sends.
export function requestWorstMicro(model, notes) {
  const r = resolveHostedModel({ model, imageDetail: 'high', priceInputPerM: null, priceOutputPerM: null, maxOutputTokens: null, reasoningEffort: null, imageTokensMax: null });
  return reservationMicro(r, contextText(notes));
}

export function openLedger(file) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS verify_requests (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL, origin TEXT NOT NULL, case_key TEXT NOT NULL,
    outcome TEXT, ms INTEGER) STRICT`);
  // Per-request worst case (added in round 16; older rows count as LEGACY_ROW_MICRO).
  if (!db.prepare("SELECT 1 FROM pragma_table_info('verify_requests') WHERE name = 'worst_micro'").get()) {
    db.exec('ALTER TABLE verify_requests ADD COLUMN worst_micro INTEGER');
  }
  return db;
}
const used = (db) => db.prepare('SELECT COUNT(*) AS n FROM verify_requests').get().n;
const counted = (db) => db.prepare(`SELECT COALESCE(SUM(COALESCE(worst_micro, ${LEGACY_ROW_MICRO})), 0) AS m FROM verify_requests`).get().m;

export function checkOrigin(origin, { allowLoopback = false } = {}) {
  let u;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  const loop = allowLoopback && u.protocol === 'http:' && u.hostname === '127.0.0.1';
  if ((u.protocol !== 'https:' && !loop) || u.pathname !== '/' || u.search || u.username) return null;
  return u.origin;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => String(s ?? '').replace(/sk-[A-Za-z0-9_-]{6,}/g, '[redacted]').slice(0, 200);

export async function runVerify({ origin, dir = FIXTURES, dbFile = path.join(FIXTURES, 'production-verify.db'), stateFile = path.join(FIXTURES, 'production-verify-state.json'), max = 3, pollMs = 3000, deadlineMs = 90_000, log = console.log,
  model = MODEL, maxUsd = MAX_USD } = {}) {
  const ledger = openLedger(dbFile);
  const result = { at: new Date().toISOString(), mode: 'production-full-app', origin, checks: {}, rows: [], requestsThisRun: 0, stopped: null };
  const c = new Client(origin);
  try {
    // Free checks first: the camera-first front end and the API behind it.
    const manifest = await (await fetch(`${origin}/manifest.webmanifest`)).json();
    result.checks.startUrl = manifest.start_url;
    if (manifest.start_url !== '/#/log') throw Object.assign(new Error(`front end is not the camera-first build (start_url ${manifest.start_url})`), { stop: true });
    const handle = `synthetic_verify_${crypto.randomBytes(3).toString('hex')}`;
    const reg = await c.post('/api/auth/register', { handle, password: crypto.randomBytes(18).toString('base64url') });
    if (reg.status !== 201) throw Object.assign(new Error(`register ${reg.status} ${reg.body?.error?.code}`), { stop: true });
    await c.put('/api/profile', { displayName: 'Synthetic verify', units: 'metric', timezone: 'UTC', objective: 'maintain', method: 'manual', targets: { kcalLow: 2000, kcalHigh: 2200, proteinG: 100 } });
    result.checks.account = handle;
    const me = (await c.get('/api/me')).body.vision;
    result.checks.vision = { available: me.available, label: me.label, estimatesLeftBefore: me.estimatesLeftToday ?? null };
    if (!me.available || !(me.label || '').includes(model)) throw Object.assign(new Error(`hosted provider ${model} is not active (label ${me.label})`), { stop: true });

    for (const { key, notes: planned } of PLAN) {
      if (result.requestsThisRun >= max) break;
      const cs = CASES.find((x) => x.key === key);
      const notes = planned ?? { portion: cs.portion };
      const description = notes.description || '';
      const worst = requestWorstMicro(model, notes);
      if (used(ledger) >= MAX_TOTAL || counted(ledger) + worst > maxUsd * 1e6) {
        result.stopped = `limit reached: ${used(ledger)}/${MAX_TOTAL} verification requests, $${(counted(ledger) / 1e6).toFixed(4)} counted; the next needs up to $${(worst / 1e6).toFixed(4)} of $${maxUsd}`;
        break;
      }
      const f = new FormData();
      f.append('photo', new Blob([fs.readFileSync(path.join(dir, `${key}.jpg`))], { type: 'image/jpeg' }), 'p.jpg');
      let t = performance.now();
      const up = await c.req('POST', '/api/drafts', f);
      const uploadMs = Math.round(performance.now() - t);
      if (up.status !== 201) throw new Error(`upload ${up.status} ${up.body?.error?.code}`);
      const id = up.body.draft.id;
      // Counted BEFORE starting: once started, the server makes exactly one provider request.
      const row = ledger.prepare('INSERT INTO verify_requests (at, origin, case_key, worst_micro) VALUES (?, ?, ?, ?)').run(new Date().toISOString(), origin, description ? `${key}+text` : key, worst).lastInsertRowid;
      result.requestsThisRun++;
      t = performance.now();
      const start = await c.post(`/api/drafts/${id}/estimate`, { ...notes, async: true });
      let d = start.body?.draft;
      let polls = 0;
      while (start.status === 202 && d?.estimateStatus === 'pending' && performance.now() - t < deadlineMs) {
        await sleep(pollMs);
        polls++;
        d = (await c.get(`/api/drafts/${id}`)).body?.draft;
      }
      const ms = Math.round(performance.now() - t);
      const outcome = start.status !== 202 ? `http_${start.status}` : d?.estimateStatus === 'pending' ? 'no_result' : d?.estimateStatus || 'gone';
      ledger.prepare('UPDATE verify_requests SET outcome = ?, ms = ? WHERE id = ?').run(outcome, ms, row);
      const est = d?.estimate;
      const r = {
        case: key, notes, uploadMs, endToEndMs: ms, polls, outcome, model: est?.model ?? null, uncertainties: est?.uncertainties ?? null, carbsG: est?.carbsG ?? null,
        kcal: est?.kcal ?? null, proteinG: est?.proteinG ?? null, question: est?.question ?? null,
        items: (est?.items || []).map((i) => ({ name: i.name, grams: i.grams, basis: i.basis, gramsFrom: i.gramsFrom })),
        error: outcome === 'ok' || outcome === 'needs_clarification' ? null : clean(d?.estimateError || start.body?.error?.code),
      };
      if (outcome === 'ok') {
        // Confirm exactly as the app would, then remove it (and its photo) again.
        const m = await c.post('/api/meals', { requestId: crypto.randomBytes(9).toString('base64url'), draftId: id, name: est.name, kcal: est.kcal, proteinG: est.proteinG });
        r.logged = m.status === 201;
        if (m.body?.meal?.id) r.deleted = (await c.del(`/api/meals/${m.body.meal.id}`)).status === 200;
      } else {
        await c.del(`/api/drafts/${id}`);
      }
      result.rows.push(r);
      log(JSON.stringify(r));
      if (outcome !== 'ok' && outcome !== 'needs_clarification') {
        result.stopped = `stopped after ${key}: ${outcome}`;
        break;
      }
    }
    const after = (await c.get('/api/me')).body.vision;
    result.checks.estimatesLeftAfter = after.estimatesLeftToday ?? null;
    if (result.checks.vision.estimatesLeftBefore != null) {
      result.checks.serverCountedThisRun = result.checks.vision.estimatesLeftBefore - after.estimatesLeftToday;
    }
    // For the restart check: the synthetic session only, private to this user.
    fs.writeFileSync(stateFile, JSON.stringify({ origin, handle, cookie: c.cookie, estimatesLeftToday: after.estimatesLeftToday, day: new Date().toISOString().slice(0, 10) }), { mode: 0o600 });
  } catch (err) {
    result.stopped = `${err.stop ? 'refused' : 'harness error'}: ${clean(err.message)}`;
  } finally {
    result.ledgerTotal = used(ledger);
    ledger.close();
  }
  return result;
}

// After the coordinator restarts the service: same synthetic session, same
// UTC day → the per-person count must be unchanged. Then sign out.
export async function afterRestart({ stateFile = path.join(FIXTURES, 'production-verify-state.json') } = {}) {
  const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const c = new Client(s.origin);
  c.cookie = s.cookie;
  const me = await c.get('/api/me');
  const out = { mode: 'production-after-restart', origin: s.origin, account: s.handle, status: me.status };
  if (me.status === 200) {
    out.sameDay = s.day === new Date().toISOString().slice(0, 10);
    out.estimatesLeftBefore = s.estimatesLeftToday;
    out.estimatesLeftNow = me.body.vision.estimatesLeftToday;
    out.persisted = out.sameDay ? out.estimatesLeftNow === out.estimatesLeftBefore : null;
    await c.post('/api/auth/logout');
  }
  fs.rmSync(stateFile, { force: true });
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.GT_VERIFY_CONFIRM !== '1') {
    console.error('Refusing: this makes up to 3 paid requests through production (6 in total). Set GT_VERIFY_CONFIRM=1.');
    process.exit(2);
  }
  let out;
  if (process.argv.includes('--after-restart')) {
    out = await afterRestart();
  } else {
    const origin = checkOrigin(process.env.GT_VERIFY_ORIGIN || '');
    if (!origin) {
      console.error('Refusing: GT_VERIFY_ORIGIN must be the https origin of the camera-first deployment (no path).');
      process.exit(2);
    }
    const missing = [...new Set(PLAN.map((p) => p.key))].filter((k) => !fs.existsSync(path.join(FIXTURES, `${k}.jpg`)));
    if (missing.length) {
      console.error(`Refusing: public fixtures missing (${missing.join(', ')}). Run node scripts/fetch-eval-photos.js first.`);
      process.exit(2);
    }
    const arg = process.argv.find((a) => a.startsWith('--max='));
    const max = Math.max(1, Math.min(MAX_TOTAL, Number(arg?.slice(6)) || 3));
    // The $0.05 total is fixed (no override); the model label to expect may be set.
    out = await runVerify({ origin, max, model: process.env.GT_VERIFY_MODEL || MODEL });
  }
  const file = path.join(FIXTURES, `production-verify-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`${JSON.stringify({ ...out, rows: undefined })}\nwrote ${file}`);
  process.exitCode = out.stopped && !out.stopped.startsWith('limit reached') ? 1 : 0;
}
