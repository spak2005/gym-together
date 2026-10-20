// Hosted photo-estimate adapter for OpenAI models (chat/completions with
// strict structured output): release target gpt-6.1-sol, gpt-4o-mini still
// supported. OFF by default (GT_VISION_PROVIDER must be "openai" with an app
// budget). Model specifics (prices, reasoning, sampling, image bound) come
// from server/vision-models.js.
// - The exact model is checked on every answer (no silent substitute) and
//   reported with the estimate.
// - The person's notes are sent as a separate JSON data block (contextText).
//
// - The key comes from server config only: a file path or the NAME of an
//   environment variable supplied by the operator's secure mechanism. It is
//   read per request and never logged or returned.
// - Image downscaled to <= 512 px; compact JSON schema; modest output cap;
//   no tools, no retries, store:false. Timeout ~20 s.
// - Bounded parallelism (no single global CPU queue): up to MAX_ACTIVE
//   requests at once, a short waiting list, then "busy".
// - Every paid request first reserves worst-case cost in the app budget
//   (vision-budget.js); settled with reported usage, released when the
//   provider surely did not charge, kept counted when the outcome is unknown.
// Pricing/limits: https://developers.openai.com/api/docs/models/gpt-4o-mini ,
// https://developers.openai.com/api/docs/guides/images-vision (checked 2026-10-11).
import fs from 'node:fs';
import sharp from 'sharp';
import { ESTIMATE_SCHEMA, NOTE_FIELDS, SYSTEM_PROMPT, VisionError, contextText, validateEstimate } from './vision.js';
import { loadKeyFromDotenv } from './key-source.js';
import { modelMatches, resolveHostedModel } from './vision-models.js';

const MAX_ACTIVE = 3;
const MAX_WAITING = 6;
const SEND_EDGE = 512;
const AUTH_PAUSE_MS = 10 * 60_000;
// No provider credit: paused until the service is restarted after an operator
// restores credit (a timer would just send more declined requests).
const BILLING_PAUSE_MS = Infinity;
// Provider error code/type values that mean the account has no usable credit.
const BILLING_RE = /insufficient_quota|credit_balance_exhausted|billing|credit/i;
const MAX_RESPONSE_BYTES = 256 * 1024;

// OpenAI strict mode: every object closed and fully required; length/range
// keywords are dropped here and enforced again by validateEstimate.
export function strictSchema(schema = ESTIMATE_SCHEMA) {
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (['maxLength', 'minLength', 'minimum', 'maximum', 'maxItems', 'minItems'].includes(k)) continue;
      out[k] = walk(v);
    }
    if (out.type === 'object') {
      out.additionalProperties = false;
      out.required = Object.keys(out.properties || {});
    }
    return out;
  };
  return walk(schema);
}

// Reads a response body as text, stopping on abort (even if the body stream
// itself ignores the signal) and refusing oversized answers.
async function readBounded(res, signal) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw Object.assign(new Error('response too large'), { code: 'too_large' });
      chunks.push(value);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Note length limits (characters) enforced by the routes before any request.
export const NOTE_LIMITS = { description: 500, portion: 200, preparation: 200, ingredients: 300, answer: 200 };
const MESSAGE_OVERHEAD_TOKENS = 200;

// Conservative input-token bound for one request. Byte-level BPE never makes
// more tokens than UTF-8 bytes, so text is bounded by its byte length; the
// image by the model profile's (or operator's) image bound.
export function inputTokenBound(r, userText) {
  return Buffer.byteLength(SYSTEM_PROMPT) + Buffer.byteLength(JSON.stringify(strictSchema())) + Buffer.byteLength(userText) + r.imageTokensMax + MESSAGE_OVERHEAD_TOKENS;
}

// Worst-case cost (micro-USD) of one request with this text: every input
// token plus the full output cap (reasoning included), at the model's prices.
export function reservationMicro(r, userText) {
  return Math.ceil(inputTokenBound(r, userText) * r.priceInputPerM + r.maxOutputTokens * r.priceOutputPerM);
}

// The largest possible reservation: every note at its length limit in 4-byte
// characters. Used to check that at least one estimate fits the daily cap.
export function worstCaseMicro(v) {
  const r = resolveHostedModel(v);
  const ctx = Object.fromEntries(Object.entries(NOTE_LIMITS).map(([k, n]) => [k, '\u{1F600}'.repeat(n)]));
  return reservationMicro(r, contextText(ctx));
}

export function createHostedVision(config, { fetchImpl = fetch, clock = Date.now, budget = null, env = process.env } = {}) {
  const v = config.vision;
  if (!/^https:\/\//.test(v.baseUrl) || !v.model) throw new Error('Hosted vision needs an https GT_VISION_BASE_URL and GT_VISION_MODEL.');
  if (!budget) throw new Error('Hosted vision is refused without an app budget (GT_VISION_DAILY_BUDGET_USD, GT_VISION_PER_USER_DAILY).');
  if (!v.apiKeyFile && !v.apiKeyEnv) throw new Error('Hosted vision needs GT_VISION_API_KEY_FILE or GT_VISION_API_KEY_ENV (a variable name).');
  if (v.apiKeyEnv && !/^[A-Z][A-Z0-9_]{0,63}$/.test(v.apiKeyEnv)) throw new Error('GT_VISION_API_KEY_ENV must be a variable name like OPENAI_API_KEY.');
  if (v.apiKeyDotenv && !v.apiKeyEnv) throw new Error('GT_VISION_API_KEY_DOTENV needs GT_VISION_API_KEY_ENV (which variable to load).');
  // One key source only, so a leftover local-model key file is never sent to the provider.
  if (v.apiKeyFile && (v.apiKeyEnv || v.apiKeyDotenv)) throw new Error('Hosted vision: set GT_VISION_API_KEY_FILE or GT_VISION_API_KEY_ENV, not both (remove the local model\'s key file setting).');
  // Startup-time resolution of an existing dotenv reference: only the named key, never logged.
  const keySource = v.apiKeyFile ? 'file' : v.apiKeyDotenv ? loadKeyFromDotenv({ file: v.apiKeyDotenv, name: v.apiKeyEnv, env }).source : 'environment';
  const endpoint = v.baseUrl.replace(/\/$/, '') + '/chat/completions';
  const label = v.label || v.model;
  const apiKey = () => (v.apiKeyFile ? fs.readFileSync(v.apiKeyFile, 'utf8').trim() : String(env[v.apiKeyEnv] || '').trim());
  const schema = strictSchema();
  const r = resolveHostedModel(v); // refuses unsafe prices / output caps / efforts

  let pausedUntil = 0;
  let pauseReason = '';
  let pauseCode = 'unreachable';
  let active = 0;
  const waiting = [];

  const acquire = (signal) => new Promise((resolve, reject) => {
    if (active < MAX_ACTIVE) {
      active++;
      return resolve();
    }
    if (waiting.length >= MAX_WAITING) return reject(new VisionError('busy', 'The estimate service is busy. Try again in a moment, or enter the numbers yourself.'));
    const entry = { resolve, reject };
    waiting.push(entry);
    signal?.addEventListener('abort', () => {
      const i = waiting.indexOf(entry);
      if (i >= 0) {
        waiting.splice(i, 1);
        reject(new VisionError('cancelled', 'The estimate was cancelled.'));
      }
    }, { once: true });
  });
  const releaseSlot = () => {
    const next = waiting.shift();
    if (next) next.resolve();
    else active--;
  };

  // No tools, no retries, store:false. Sampling parameters only where the
  // model supports them; reasoning effort only for reasoning models.
  // service_tier "default" pins standard processing and standard prices
  // (the $2/$10 the budget uses). Omitted, it would be "auto" and follow the
  // project's settings, which could select a premium tier the budget does
  // not price. A per-request field, not an account setting.
  function requestBody(context, image) {
    const body = {
      model: v.model,
      service_tier: 'default',
      max_completion_tokens: r.maxOutputTokens,
      store: false,
      response_format: { type: 'json_schema', json_schema: { name: 'meal_estimate', strict: true, schema } },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: [
          { type: 'text', text: contextText(context) },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}`, detail: v.imageDetail } },
        ] },
      ],
    };
    if (r.temperature !== null) body.temperature = r.temperature;
    if (r.reasoningEffort) body.reasoning_effort = r.reasoningEffort;
    return body;
  }

  async function call(jpeg, context, signal, reservation) {
    if (signal?.aborted) {
      budget.release(reservation);
      throw new VisionError('cancelled', 'The estimate was cancelled.');
    }
    const key = apiKey();
    if (!key) {
      budget.release(reservation);
      pause(AUTH_PAUSE_MS, 'Photo estimates are unavailable right now. Enter the numbers yourself.');
      throw new VisionError('provider_auth', 'Photo estimates are unavailable right now. Enter the numbers yourself.');
    }
    let image;
    try {
      image = await sharp(jpeg).resize({ width: SEND_EDGE, height: SEND_EDGE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    } catch {
      budget.release(reservation); // nothing was sent
      throw new VisionError('malformed', 'That photo could not be prepared for an estimate. Enter the numbers yourself.');
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, v.timeoutMs);
    const onCancel = () => controller.abort();
    signal?.addEventListener('abort', onCancel, { once: true });
    if (signal?.aborted) onCancel();
    // One timer bounds the whole exchange: connecting, headers AND reading
    // the body. A provider that sends headers and then stalls still times out.
    let res = null;
    let text = null;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(requestBody(context, image)),
      });
      text = await readBounded(res, controller.signal);
    } catch (err) {
      const why = err.name === 'AbortError' ? (timedOut ? 'timeout' : 'cancelled') : err.code === 'too_large' ? 'too_large' : 'unreachable';
      if (!res || res.ok) {
        // Sent and possibly charged without a usable answer: keep it counted.
        if (why === 'too_large') budget.settle(reservation, undefined);
        else budget.unknown(reservation);
        if (why === 'cancelled') throw new VisionError('cancelled', 'The estimate was cancelled.');
        if (why === 'timeout') throw new VisionError('timeout', 'The estimate took too long. Try again or enter the numbers yourself.');
        if (why === 'too_large') throw new VisionError('malformed', 'The estimate came back unreadable. Enter the numbers yourself.');
        throw new VisionError('unreachable', 'The estimate service could not be reached. Enter the numbers yourself.');
      }
      text = null; // an error status: classified by status below
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCancel);
    }

    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      // Classify on BOTH code and type: e.g. {code:'credit_balance_exhausted',
      // type:'insufficient_quota'}. Only these categories are used; the
      // provider's message is never logged or shown.
      const kinds = [body?.error?.code, body?.error?.type].filter((x) => typeof x === 'string').join(' ');
      if (res.status === 401 || res.status === 403) {
        budget.release(reservation);
        pause(AUTH_PAUSE_MS, 'Photo estimates are unavailable right now. Enter the numbers yourself.');
        throw new VisionError('provider_auth', 'Photo estimates are unavailable right now. Enter the numbers yourself.');
      }
      if (res.status === 429 && BILLING_RE.test(kinds)) {
        budget.release(reservation); // declined: nothing was charged
        pause(BILLING_PAUSE_MS, 'Photo estimates are paused for now. Enter the numbers yourself.', 'paused_billing');
        throw new VisionError('billing', 'Photo estimates are paused for now. Enter the numbers yourself.');
      }
      if (res.status === 429) {
        budget.release(reservation);
        throw new VisionError('busy', 'The estimate service is busy. Try again in a moment, or enter the numbers yourself.');
      }
      if (res.status >= 500) budget.unknown(reservation);
      else budget.release(reservation);
      throw new VisionError('provider_error', `The estimate service returned an error (${res.status}). Enter the numbers yourself.`);
    }

    budget.settle(reservation, body?.usage);
    // Every answer must come from the configured model (or a dated snapshot
    // of exactly it). A substitute's answer is billed but never used.
    if (!modelMatches(v.model, body?.model)) {
      throw new VisionError('model_mismatch', 'The estimate came from an unexpected model, so it was not used. Enter the numbers yourself.');
    }
    const choice = body?.choices?.[0];
    if (choice?.message?.refusal || choice?.finish_reason === 'content_filter') {
      throw new VisionError('refused', 'The estimator declined this photo or description. Enter the numbers yourself.');
    }
    // Output cap reached: the JSON is cut off. Say so plainly (and visibly in
    // evaluations) rather than reporting it as unreadable.
    if (choice?.finish_reason === 'length') {
      throw new VisionError('truncated', 'The estimate came back incomplete. Try again or enter the numbers yourself.');
    }
    let raw;
    try {
      raw = JSON.parse(choice.message.content);
    } catch {
      throw new VisionError('malformed', 'The estimate came back unreadable. Enter the numbers yourself.');
    }
    const u = body.usage || {};
    return {
      ...validateEstimate(raw, context),
      provider: label,
      model: body.model, // the identity actually reported by the provider
      meta: {
        requestedModel: v.model,
        requestedServiceTier: 'default',
        serviceTier: typeof body.service_tier === 'string' ? body.service_tier : null, // as reported by the provider
        reasoningEffort: r.reasoningEffort,
        usage: { promptTokens: u.prompt_tokens ?? null, completionTokens: u.completion_tokens ?? null, reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? null },
        notesUsed: NOTE_FIELDS.filter((k) => context?.[k]),
      },
    };
  }

  function pause(ms, reason, code = 'unreachable') {
    pausedUntil = clock() + ms;
    pauseReason = reason;
    pauseCode = code;
  }

  return {
    hosted: true,
    keySource, // 'file' | 'dotenv' | 'environment' (never the value)
    model: r, // resolved request/pricing profile (no secrets)
    budget,
    status: () => (clock() < pausedUntil
      ? { available: false, code: pauseCode, reason: pauseReason } // code is a category only (e.g. paused_billing)
      : { available: true, label, typicalSeconds: v.typicalSeconds || null }),
    async estimate({ jpeg, context, signal, userId }) {
      if (clock() < pausedUntil) throw new VisionError('unreachable', pauseReason);
      // Reserve this request's own worst case (its notes, the image bound and
      // the full output cap) before anything is queued or sent.
      const reservation = budget.reserve(userId, reservationMicro(r, contextText(context)));
      if (!reservation) throw new VisionError('budget', 'Photo estimates have reached today’s limit. Enter the numbers yourself.');
      try {
        await acquire(signal);
      } catch (err) {
        budget.release(reservation);
        throw err;
      }
      try {
        return await call(jpeg, context, signal, reservation);
      } finally {
        releaseSlot();
      }
    },
  };
}
