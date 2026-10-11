// Photo-estimate provider adapter. Disabled unless an operator configures an
// authorized provider. The endpoint and credential come only from server
// config (never from app users), output is constrained by a JSON schema and
// validated again here, and there is no fallback that invents numbers.
//
// Supported provider: 'openai-compatible' (e.g. the project-local llama.cpp
// server with Qwen3-VL on loopback). Requests run one at a time because the
// local server has a single slot.
import fs from 'node:fs';
import sharp from 'sharp';

export class VisionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const SEND_EDGE = 768;
const MAX_QUEUE = 3;
const UNHEALTHY_MS = 60_000;

export const ESTIMATE_SCHEMA = {
  type: 'object',
  properties: {
    visible: { type: 'string', maxLength: 200 },
    is_food: { type: 'boolean' },
    name: { type: 'string', maxLength: 60 },
    serving: { type: 'string', maxLength: 100 },
    kcal_low: { type: 'integer', minimum: 0, maximum: 5000 },
    kcal: { type: 'integer', minimum: 0, maximum: 5000 },
    kcal_high: { type: 'integer', minimum: 0, maximum: 6000 },
    protein_g: { type: 'integer', minimum: 0, maximum: 300 },
    assumptions: { type: 'array', items: { type: 'string', maxLength: 160 }, maxItems: 4 },
  },
  required: ['visible', 'is_food', 'name', 'serving', 'kcal_low', 'kcal', 'kcal_high', 'protein_g', 'assumptions'],
};

const SYSTEM_PROMPT = `You help log food for a personal food diary.
First describe what is visible in "visible". Set "is_food" true if the photo shows anything edible (meals, snacks, sweets, drinks).
If it is food, estimate the portion the person says they ate (or the whole portion shown): a short "name", the "serving" you assume, calories as a range ("kcal_low" to "kcal_high") with "kcal" as the middle, and "protein_g".
In "assumptions" list what you could not see, e.g. cooking oil, sauces, or the true amount. Plate size alone does not tell weight.
If it is not food, use 0 for all numbers.`;

const UNAVAILABLE = 'No photo-estimate provider is configured on this server yet. Log meals by entering calories and protein yourself.';

export function createVision(config, { fetchImpl = fetch, clock = Date.now } = {}) {
  const v = config.vision;
  if (v.provider === 'disabled' || !v.provider) {
    return {
      status: () => ({ available: false, code: 'disabled', reason: UNAVAILABLE }),
      estimate: async () => {
        throw new VisionError('disabled', 'Photo estimates are not available.');
      },
    };
  }
  if (v.provider !== 'openai-compatible') throw new Error(`Unknown GT_VISION_PROVIDER: ${v.provider}`);
  if (!/^https?:\/\//.test(v.baseUrl) || !v.model) throw new Error('GT_VISION_BASE_URL and GT_VISION_MODEL are required.');
  const label = v.label || v.model;
  const endpoint = v.baseUrl.replace(/\/$/, '') + '/chat/completions';
  // Read per request so an operator can rotate the key file without a restart.
  const apiKey = () => (v.apiKeyFile ? fs.readFileSync(v.apiKeyFile, 'utf8').trim() : '');
  if (v.apiKeyFile) apiKey(); // fail fast at startup if the file is missing

  let unhealthyUntil = 0;
  let chain = Promise.resolve();
  let waiting = 0;

  async function callProvider(jpeg, context) {
    const image = await sharp(jpeg).resize({ width: SEND_EDGE, height: SEND_EDGE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), v.timeoutMs);
    let res;
    try {
      const key = apiKey();
      res = await fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({
          model: v.model,
          temperature: 0.1,
          max_tokens: 320,
          response_format: { type: 'json_schema', json_schema: { name: 'meal_estimate', schema: ESTIMATE_SCHEMA } },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: [
                { type: 'text', text: contextText(context) },
                { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` } },
              ],
            },
          ],
        }),
      });
    } catch (err) {
      if (err.name === 'AbortError') throw new VisionError('timeout', 'The estimate took too long. Try again or enter the numbers yourself.');
      unhealthyUntil = clock() + UNHEALTHY_MS;
      throw new VisionError('unreachable', 'The estimate service could not be reached. Enter the numbers yourself.');
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new VisionError('provider_error', `The estimate service returned an error (${res.status}). Enter the numbers yourself.`);
    let raw;
    try {
      const body = await res.json();
      raw = JSON.parse(body.choices[0].message.content);
    } catch {
      throw new VisionError('malformed', 'The estimate came back unreadable. Enter the numbers yourself.');
    }
    return { ...validateEstimate(raw), provider: label };
  }

  return {
    status: () => (clock() < unhealthyUntil
      ? { available: false, code: 'unreachable', reason: 'The photo-estimate service isn’t responding right now. Enter the numbers yourself, or try again in a minute.' }
      : { available: true, label, typicalSeconds: v.typicalSeconds || null }),
    estimate({ jpeg, context }) {
      if (waiting >= MAX_QUEUE) {
        return Promise.reject(new VisionError('busy', 'The estimate service is busy. Try again in a minute, or enter the numbers yourself.'));
      }
      waiting++;
      const run = chain.then(() => callProvider(jpeg, context));
      chain = run.catch(() => {}).finally(() => waiting--);
      return run;
    },
  };
}

function contextText(ctx = {}) {
  const lines = ['Estimate this meal.'];
  if (ctx.portion) lines.push(`Portion eaten (user): ${ctx.portion}`);
  if (ctx.preparation) lines.push(`Preparation (user): ${ctx.preparation}`);
  if (ctx.ingredients) lines.push(`Ingredients (user): ${ctx.ingredients}`);
  if (ctx.answer) lines.push(`More detail (user): ${ctx.answer}`);
  return lines.join('\n');
}

const str = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

// Schema length caps can cut generation mid-word; end such text cleanly.
function tidy(s, cap) {
  if (s.length < cap - 2 || /[.!?)]$/.test(s)) return s;
  const cut = s.slice(0, s.lastIndexOf(' ') > 0 ? s.lastIndexOf(' ') : s.length).replace(/[\s,;:'"(-]+$/, '');
  return `${cut}\u2026`;
}

// Re-validates provider output even when the provider claims schema support.
export function validateEstimate(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.is_food !== 'boolean') {
    throw new VisionError('malformed', 'The estimate came back unreadable. Enter the numbers yourself.');
  }
  if (!raw.is_food) {
    return {
      status: 'needs_clarification',
      question: 'This photo doesn’t look like food to the estimator. Describe what you ate below and try again, use another photo, or enter the numbers yourself.',
      seen: str(raw.visible, 200),
    };
  }
  const nums = ['kcal', 'kcal_low', 'kcal_high', 'protein_g'].map((k) => raw[k]);
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) {
    throw new VisionError('nonsense', 'The estimate had missing or invalid numbers. Enter the numbers yourself.');
  }
  const [kcal, low, high, protein] = nums;
  const plausible = kcal <= 5000 && protein <= 300 && low <= kcal && kcal <= high && high <= 6000 && protein * 4 <= kcal * 1.05 + 20;
  if (!plausible) throw new VisionError('nonsense', 'The estimate didn’t add up, so it was discarded. Enter the numbers yourself.');
  const assumptions = Array.isArray(raw.assumptions) ? raw.assumptions.map((a) => tidy(str(a, 160), 160)).filter(Boolean).slice(0, 5) : [];
  return {
    status: 'ok',
    name: str(raw.name, 80) || 'Meal',
    serving: str(raw.serving, 160),
    kcal: Math.round(kcal),
    kcalLow: Math.round(low),
    kcalHigh: Math.round(high),
    proteinG: Math.round(protein),
    assumptions,
    seen: tidy(str(raw.visible, 200), 200),
  };
}
