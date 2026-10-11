// Hosted photo-estimate adapter for OpenAI GPT-4o mini (chat/completions with
// strict structured output). PREPARED and OFF by default (GT_VISION_PROVIDER
// must be set to "openai" and an app budget configured).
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
import { ESTIMATE_SCHEMA, SYSTEM_PROMPT, VisionError, contextText, validateEstimate } from './vision.js';
import { loadKeyFromDotenv } from './key-source.js';

const MAX_ACTIVE = 3;
const MAX_WAITING = 6;
const SEND_EDGE = 512;
const AUTH_PAUSE_MS = 10 * 60_000;
const BILLING_PAUSE_MS = 30 * 60_000;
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

  let pausedUntil = 0;
  let pauseReason = '';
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
        body: JSON.stringify({
          model: v.model,
          temperature: 0.1,
          max_completion_tokens: v.maxOutputTokens,
          store: false,
          response_format: { type: 'json_schema', json_schema: { name: 'meal_estimate', strict: true, schema } },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: [
              { type: 'text', text: contextText(context) },
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}`, detail: v.imageDetail } },
            ] },
          ],
        }),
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
      const code = body?.error?.code || body?.error?.type || '';
      if (res.status === 401 || res.status === 403) {
        budget.release(reservation);
        pause(AUTH_PAUSE_MS, 'Photo estimates are unavailable right now. Enter the numbers yourself.');
        throw new VisionError('provider_auth', 'Photo estimates are unavailable right now. Enter the numbers yourself.');
      }
      if (res.status === 429 && /insufficient_quota|billing/i.test(code)) {
        budget.release(reservation);
        pause(BILLING_PAUSE_MS, 'Photo estimates are paused (provider credit). Enter the numbers yourself.');
        throw new VisionError('billing', 'Photo estimates are paused right now. Enter the numbers yourself.');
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
    // Output cap reached: the JSON is cut off. Say so plainly (and visibly in
    // evaluations) rather than reporting it as unreadable.
    if (body?.choices?.[0]?.finish_reason === 'length') {
      throw new VisionError('truncated', 'The estimate came back incomplete. Try again or enter the numbers yourself.');
    }
    let raw;
    try {
      raw = JSON.parse(body.choices[0].message.content);
    } catch {
      throw new VisionError('malformed', 'The estimate came back unreadable. Enter the numbers yourself.');
    }
    return { ...validateEstimate(raw, context), provider: label };
  }

  function pause(ms, reason) {
    pausedUntil = clock() + ms;
    pauseReason = reason;
  }

  return {
    hosted: true,
    keySource, // 'file' | 'dotenv' | 'environment' (never the value)
    budget,
    status: () => (clock() < pausedUntil
      ? { available: false, code: 'unreachable', reason: pauseReason }
      : { available: true, label, typicalSeconds: v.typicalSeconds || null }),
    async estimate({ jpeg, context, signal, userId }) {
      if (clock() < pausedUntil) throw new VisionError('unreachable', pauseReason);
      const reservation = budget.reserve(userId);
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
