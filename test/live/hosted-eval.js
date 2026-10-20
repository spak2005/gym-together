// Bounded PAID evaluation of the hosted GPT-4o mini adapter. Run ONLY by the
// operator/coordinator in an environment where a secure mechanism supplies
// the provider key in the variable NAMED by GT_VISION_API_KEY_ENV. This
// script never reads, prints or stores the key.
//
// Two modes:
// - API mode (default): the real app over local HTTP (upload, estimate,
//   synthetic account). Latency includes the app.
// - --direct: the same hosted adapter (createVision, as the app builds it)
//   and the same app budget, called in-process. There is no local HTTP hop,
//   which matters where the environment routes Node's fetch through an
//   egress proxy that (rightly) will not reach this process's loopback port.
//   Provider traffic still goes through the environment's normal egress path.
//   Latency covers adapter work (resize, request, response) only, not the
//   app's HTTP handling.
//
// Hard limits, independent of the provider account:
// - at most 6 requests IN TOTAL across all runs and both modes, counted in a
//   persistent, isolated SQLite ledger (runtime/test/vision-eval/hosted-eval.db,
//   synthetic, never the production database), plus $0.05 in total;
// - no retries; stops at the first failed request;
// - PUBLIC Wikimedia Commons photos only (scripts/fetch-eval-photos.js).
//
//   GT_HOSTED_EVAL_CONFIRM=1 GT_VISION_API_KEY_ENV=<VAR_NAME> node test/live/hosted-eval.js [--direct]
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { signUp, startServer } from '../helpers.js';
import { CASES, reference } from './vision-eval.js';
import { loadConfig } from '../../server/config.js';
import { openDatabase } from '../../server/db.js';
import { hostedBudget } from '../../server/app.js';
import { contextText, createVision } from '../../server/vision.js';
import { reservationMicro } from '../../server/vision-hosted.js';
import { processPhoto } from '../../server/photos.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const FIXTURES = path.join(ROOT, 'runtime/test/vision-eval');
export const LEDGER = path.join(FIXTURES, 'hosted-eval.db');
export const MAX_REQUESTS = 6;
export const MAX_USD = 0.05;
// Single foods, then mixed plates (egg + fries, breaded chicken + zucchini, spaghetti).
export const PLAN = ['banana', 'rice', 'pizza', 'egg_fries', 'chicken_zucchini', 'spaghetti'];
const EVAL_USER = 1; // direct mode: one synthetic user id in the isolated ledger

// The app's hosted-provider settings for this run (the key stays in the env var).
export function evalEnv(keyEnv, env = process.env, limits = { maxRequests: MAX_REQUESTS, maxUsd: MAX_USD }, model = env.GT_VISION_MODEL || 'gpt-4o-mini') {
  return {
    GT_VISION_PROVIDER: 'openai',
    GT_VISION_BASE_URL: env.GT_VISION_BASE_URL || 'https://api.openai.com/v1',
    GT_VISION_MODEL: model,
    GT_VISION_API_KEY_ENV: keyEnv,
    GT_VISION_TIMEOUT_MS: env.GT_VISION_TIMEOUT_MS || '20000',
    GT_VISION_LABEL: `OpenAI ${model}`,
    GT_VISION_DAILY_BUDGET_USD: String(limits.maxUsd),
    GT_VISION_PER_USER_DAILY: String(limits.maxRequests),
    // Optional operator settings, passed through unchanged (validated by the model profile).
    ...Object.fromEntries(['GT_VISION_IMAGE_TOKENS_MAX', 'GT_VISION_MAX_OUTPUT_TOKENS', 'GT_VISION_REASONING_EFFORT', 'GT_VISION_API_KEY_DOTENV'].filter((k) => env[k]).map((k) => [k, env[k]])),
  };
}

// True when Node's fetch would send requests for http://127.0.0.1 through an
// environment proxy (NODE_USE_ENV_PROXY / --use-env-proxy with HTTP_PROXY and
// no NO_PROXY entry for 127.0.0.1). Reports variable NAMES only, never values.
export function loopbackProxied(env = process.env, execArgv = process.execArgv) {
  const on = env.NODE_USE_ENV_PROXY === '1' || /--use-env-proxy\b/.test(env.NODE_OPTIONS || '') || execArgv.includes('--use-env-proxy');
  const proxyVar = ['HTTP_PROXY', 'http_proxy'].find((k) => env[k]);
  if (!on || !proxyVar) return null;
  const noProxyVar = ['NO_PROXY', 'no_proxy'].find((k) => env[k] !== undefined);
  const entries = (noProxyVar ? env[noProxyVar] : '').split(/[,\s]+/).map((s) => s.trim().toLowerCase().replace(/:\d+$/, '')).filter(Boolean);
  if (entries.includes('*') || entries.includes('127.0.0.1')) return null;
  return { proxyVar, noProxyVar: noProxyVar || null, switch: env.NODE_USE_ENV_PROXY === '1' ? 'NODE_USE_ENV_PROXY' : '--use-env-proxy' };
}

export function ledgerTotals(db) {
  const r = db.prepare("SELECT COUNT(*) AS attempts, COALESCE(SUM(CASE WHEN status != 'released' THEN COALESCE(actual_micro, reserved_micro) END), 0) AS micro FROM vision_spend").get();
  return { attempts: r.attempts, micro: r.micro };
}

// Every row ever reserved counts as an attempt (conservative: even ones the
// provider did not charge). Spend counts reserved, settled and unknown rows.
function allowance(db, reserveMicro, limits = { maxRequests: MAX_REQUESTS, maxUsd: MAX_USD }) {
  const t = ledgerTotals(db);
  return { ...t, ok: t.attempts < limits.maxRequests && t.micro + reserveMicro <= limits.maxUsd * 1e6 };
}

// Error details safe to keep: codes and names only; anything key-like removed.
function safeError(err) {
  const c = err?.cause || {};
  const out = { name: err?.name || 'Error', code: err?.code || c.code || null, message: String(err?.message || '').replace(/sk-[A-Za-z0-9_-]{6,}/g, '[redacted]').slice(0, 200) };
  if (c.socket) out.socket = { localAddress: c.socket.localAddress, remotePort: c.socket.remotePort, bytesWritten: c.socket.bytesWritten, bytesRead: c.socket.bytesRead };
  return out;
}

function grade(est, ref) {
  if (!ref || est?.status !== 'ok') return null;
  return { kcalRatio: Math.round((est.kcal / ref.kcal) * 100) / 100, refInsideRange: est.kcalLow <= ref.kcal && ref.kcal <= est.kcalHigh, bound: ref.bound };
}

function writeSummary(dir, summary) {
  const out = path.join(dir, `hosted-results-${summary.mode}-${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify(summary, null, 2));
  return out;
}

// Direct-adapter mode. fetchImpl is injectable for offline tests only; the
// real run uses Node's fetch (and so the environment's egress path).
// `plan` items are { key, context? } (public fixture name + the exact notes
// to send). With `context`, exactly those notes are sent (`{}` = a genuine
// photo-only request: no description, amount or other notes). Without it,
// the earlier evaluations' default applies (the case's stated portion).
// `limits` are this harness's own totals across runs.
export async function runDirect({ keyEnv, env = process.env, dir = FIXTURES, dbFile = LEDGER, fetchImpl = fetch, log = console.log,
  plan = PLAN.map((key) => ({ key })), limits = { maxRequests: MAX_REQUESTS, maxUsd: MAX_USD }, model, mode = 'direct-adapter' } = {}) {
  const config = loadConfig({ ...evalEnv(keyEnv, env, limits, model), GT_RUNTIME_DIR: path.join(dir, 'unused-runtime') });
  const v = config.vision;
  const db = openDatabase(dbFile);
  const rows = [];
  let stopped = null;
  let obs = {};
  // Observe the provider exchange: timing, status, usage and finish reason.
  // Never the request headers or body (key and image), never error messages.
  // The copy of the body is read in the background, so observing can never
  // hold up or outlive the adapter's own timeout; it is collected afterwards
  // with a short bound.
  const observed = async (url, init) => {
    const t0 = performance.now();
    const res = await fetchImpl(url, init);
    obs.httpStatus = res.status;
    obs.headersMs = Math.round(performance.now() - t0);
    obs.pending = res.clone().text().then((t) => {
      const j = JSON.parse(t);
      obs.usage = j.usage ? { prompt_tokens: j.usage.prompt_tokens, completion_tokens: j.usage.completion_tokens, reasoning_tokens: j.usage.completion_tokens_details?.reasoning_tokens ?? null } : null;
      obs.finishReason = j.choices?.[0]?.finish_reason ?? null;
      obs.providerModel = typeof j.model === 'string' ? j.model : null;
      obs.providerErrorCode = j.error?.code || j.error?.type || null;
    }).catch(() => {
      obs.unreadableBody = true;
    });
    return res;
  };
  const collect = async () => {
    const { pending } = obs;
    delete obs.pending;
    if (pending) await Promise.race([pending, new Promise((r) => setTimeout(r, 1000).unref())]);
  };
  const before = ledgerTotals(db);
  let resolved = null;
  try {
    const vision = createVision(config, { budget: hostedBudget(db, v), fetchImpl: observed });
    resolved = vision.model;
    for (const { key, context } of plan) {
      const cs = CASES.find((x) => x.key === key);
      const ctx = { description: '', portion: '', preparation: '', ingredients: '', answer: '', ...(context ?? { portion: cs.portion }) };
      // This request's own worst case, exactly as the app reserves it.
      const reserve = reservationMicro(resolved, contextText(ctx));
      const room = allowance(db, reserve, limits);
      if (!room.ok) {
        stopped = `limit reached: ${room.attempts}/${limits.maxRequests} requests, $${(room.micro / 1e6).toFixed(6)} of $${limits.maxUsd} counted; the next needs up to $${(reserve / 1e6).toFixed(6)}`;
        break;
      }
      const { data } = await processPhoto(fs.readFileSync(path.join(dir, `${key}.jpg`))); // same re-encode as an upload
      obs = {};
      const t0 = performance.now();
      let est = null;
      let error = null;
      try {
        est = await vision.estimate({ jpeg: data, context: ctx, userId: EVAL_USER });
      } catch (err) {
        error = err.code ? { code: err.code, message: err.message } : safeError(err);
      }
      const adapterMs = Math.round(performance.now() - t0);
      await collect();
      const spend = db.prepare('SELECT status, reserved_micro, actual_micro FROM vision_spend ORDER BY id DESC LIMIT 1').get();
      const ref = reference(cs);
      const row = {
        case: key, notes: Object.fromEntries(Object.entries(ctx).filter(([, x]) => x)), adapterMs, ...obs, error,
        estimateStatus: est?.status ?? null, kcal: est?.kcal ?? null, kcalLow: est?.kcalLow ?? null, kcalHigh: est?.kcalHigh ?? null,
        proteinG: est?.proteinG ?? null, carbsG: est?.carbsG ?? null, question: est?.question ?? null, model: est?.model ?? null,
        uncertainties: est?.uncertainties ?? null, serviceTier: est?.meta?.serviceTier ?? null,
        items: (est?.items || []).map((i) => ({ name: i.name, grams: i.grams, basis: i.basis, gramsFrom: i.gramsFrom, kcal: i.kcal, carbsG: i.carbsG })),
        reference: ref, grade: grade(est, ref), spend: spend ? { ...spend } : null,
      };
      rows.push(row);
      log(JSON.stringify(row));
      if (error) {
        stopped = `stopped after ${key}: ${error.code || error.name}`;
        break;
      }
    }
  } catch (err) {
    stopped = `harness error: ${JSON.stringify(safeError(err))}`;
  } finally {
    const after = ledgerTotals(db);
    db.close();
    const summary = {
      at: new Date().toISOString(), mode,
      note: 'Same hosted adapter and app budget, called in-process; latency is adapter + provider only, not full-app HTTP.',
      model: v.model, requestsThisRun: after.attempts - before.attempts, stopped,
      countedThisRunUsd: (after.micro - before.micro) / 1e6, ledgerTotal: { requests: after.attempts, usd: after.micro / 1e6 },
      limits: { maxRequestsTotal: limits.maxRequests, maxUsdTotal: limits.maxUsd, maxOutputTokens: resolved?.maxOutputTokens ?? null, reasoningEffort: resolved?.reasoningEffort ?? null, imageTokensMax: resolved?.imageTokensMax ?? null, imageDetail: v.imageDetail, timeoutMs: v.timeoutMs },
      rows,
    };
    summary.file = writeSummary(dir, summary);
    return summary;
  }
}

// App-API mode: the real app over local HTTP, sharing the same ledger.
export async function runApi({ keyEnv, env = process.env, dir = FIXTURES, dbFile = LEDGER, log = console.log } = {}) {
  const db = openDatabase(dbFile);
  const rows = [];
  let stopped = null;
  let srv = null;
  const before = ledgerTotals(db);
  try {
    srv = await startServer({ env: evalEnv(keyEnv, env), db });
    // Free local check before anything paid: can this process reach its own
    // loopback port over HTTP here?
    try {
      const pre = await fetch(`${srv.origin}/api/me`);
      if (pre.status !== 401) throw new Error(`unexpected status ${pre.status}`);
    } catch (err) {
      stopped = `local loopback HTTP unavailable (app port ${srv.port}); no request was sent to the provider. Use --direct. ${JSON.stringify(safeError(err))}`;
      return;
    }
    const c = await signUp(srv.origin, `he${process.pid % 100000}`);
    for (const key of PLAN) {
      const cs = CASES.find((x) => x.key === key);
      // This request's own worst case, exactly as the app reserves it.
      const reserve = reservationMicro(srv.app.ctx.vision.model, contextText({ portion: cs.portion }));
      const room = allowance(db, reserve);
      if (!room.ok) {
        stopped = `limit reached: ${room.attempts}/${MAX_REQUESTS} requests, $${(room.micro / 1e6).toFixed(6)} of $${MAX_USD} counted; the next needs up to $${(reserve / 1e6).toFixed(6)}`;
        break;
      }
      const f = new FormData();
      f.append('photo', new Blob([fs.readFileSync(path.join(dir, `${key}.jpg`))], { type: 'image/jpeg' }), 'p.jpg');
      const d = await c.req('POST', '/api/drafts', f);
      const t = performance.now();
      const r = await c.post(`/api/drafts/${d.body.draft.id}/estimate`, { portion: cs.portion });
      const draft = r.body.draft;
      const spend = db.prepare('SELECT status, reserved_micro, actual_micro FROM vision_spend ORDER BY id DESC LIMIT 1').get();
      const ref = reference(cs);
      const est = draft?.estimate;
      const row = {
        case: key, portion: cs.portion, appMs: Math.round(performance.now() - t), httpStatus: r.status,
        estimateStatus: draft?.estimateStatus ?? null, error: draft?.estimateError ?? r.body.error?.code ?? null,
        kcal: est?.kcal ?? null, proteinG: est?.proteinG ?? null, question: est?.question ?? null,
        items: (est?.items || []).map((i) => ({ name: i.name, grams: i.grams, basis: i.basis, gramsFrom: i.gramsFrom })),
        reference: ref, grade: grade(est, ref), spend: spend ? { ...spend } : null,
      };
      rows.push(row);
      log(JSON.stringify(row));
      await c.del(`/api/drafts/${d.body.draft.id}`);
      if (!draft || draft.estimateStatus === 'failed' || !srv.app.ctx.vision.status().available) {
        stopped = `stopped after ${key}: ${row.error || 'provider unavailable'}`;
        break;
      }
    }
  } catch (err) {
    // Round 11 lost this: a failure before the first estimate left "stopped": null.
    stopped = `harness error: ${JSON.stringify(safeError(err))}`;
  } finally {
    if (srv) await srv.close();
    const after = ledgerTotals(db);
    db.close();
    const summary = {
      at: new Date().toISOString(), mode: 'app-api', model: env.GT_VISION_MODEL || 'gpt-4o-mini',
      requestsThisRun: after.attempts - before.attempts, stopped,
      countedThisRunUsd: (after.micro - before.micro) / 1e6, ledgerTotal: { requests: after.attempts, usd: after.micro / 1e6 },
      limits: { maxRequestsTotal: MAX_REQUESTS, maxUsdTotal: MAX_USD }, rows,
    };
    summary.file = writeSummary(dir, summary);
    return summary;
  }
}

// Checks shared by both modes; returns a refusal message or null.
export function preflight({ env = process.env, dir = FIXTURES, direct = false, execArgv = process.execArgv } = {}) {
  if (env.GT_HOSTED_EVAL_CONFIRM !== '1') return 'Refusing: this makes up to 6 paid requests in total. Set GT_HOSTED_EVAL_CONFIRM=1 to proceed.';
  const keyEnv = env.GT_VISION_API_KEY_ENV || '';
  // Presence only: the value is never read here.
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(keyEnv) || !Object.hasOwn(env, keyEnv)) {
    return 'Refusing: GT_VISION_API_KEY_ENV must name a variable that the secure environment has set.';
  }
  const missing = PLAN.filter((k) => !fs.existsSync(path.join(dir, `${k}.jpg`)));
  if (missing.length) return `Refusing: public fixtures missing (${missing.join(', ')}). Run node scripts/fetch-eval-photos.js first.`;
  const proxied = !direct && loopbackProxied(env, execArgv);
  if (proxied) {
    return `Refusing API mode: Node's fetch here sends loopback requests through the environment proxy (${proxied.switch} with ${proxied.proxyVar}, no NO_PROXY entry for 127.0.0.1), so the local app is unreachable. Nothing was sent. Use --direct (same adapter and budget, no local HTTP).`;
  }
  return null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const direct = process.argv.includes('--direct');
  const refusal = preflight({ direct });
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
  const keyEnv = process.env.GT_VISION_API_KEY_ENV;
  const summary = await (direct ? runDirect({ keyEnv }) : runApi({ keyEnv }));
  console.log(`mode=${summary.mode} requests=${summary.requestsThisRun} counted=$${summary.countedThisRunUsd.toFixed(6)} ledger=${summary.ledgerTotal.requests}/${MAX_REQUESTS} $${summary.ledgerTotal.usd.toFixed(6)}/${MAX_USD} ${summary.stopped || ''}\nwrote ${summary.file}`);
  process.exitCode = summary.stopped && !summary.stopped.startsWith('limit reached') ? 1 : 0;
}
