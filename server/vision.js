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
import { FOOD_KEYS, FOOD_SOURCE, findFood } from './foods.js';

export class VisionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const SEND_EDGE = 768;
const MAX_QUEUE = 3;
const UNHEALTHY_MS = 60_000;

// The model only identifies foods and amounts (what a small vision model does
// reasonably well). Energy and protein are calculated here: from cited USDA
// reference values when a common food is recognised, otherwise from the
// model's own per-100 g guess, which is flagged as such.
export const ESTIMATE_SCHEMA = {
  type: 'object',
  properties: {
    visible: { type: 'string', maxLength: 200 },
    is_food: { type: 'boolean' },
    items: {
      type: 'array',
      maxItems: 4,
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', maxLength: 40 },
          match: { type: 'string', enum: [...FOOD_KEYS, 'other'] },
          count: { type: 'integer', minimum: 0, maximum: 20 },
          grams: { type: 'integer', minimum: 0, maximum: 2000 },
          grams_from_person: { type: 'boolean' },
          kcal_per_100g: { type: 'integer', minimum: 0, maximum: 900 },
          protein_per_100g: { type: 'integer', minimum: 0, maximum: 90 },
        },
        required: ['name', 'match', 'count', 'grams', 'grams_from_person', 'kcal_per_100g', 'protein_per_100g'],
      },
    },
    added_fat_or_sauce_likely: { type: 'boolean' },
  },
  required: ['visible', 'is_food', 'items', 'added_fat_or_sauce_likely'],
};

const SYSTEM_PROMPT = `You identify food in a photo for a personal food diary. Do not calculate totals.
Describe what is visible in "visible". Set "is_food" true if anything edible is shown.
List each distinct food in "items" (at most 4). For each item:
- "name": short name of the food as prepared.
- "match": the matching entry from this list only if it is clearly that food prepared that way, otherwise "other": ${FOOD_KEYS.join(', ')}.
- "count": how many whole pieces the person said they ate (e.g. "two eggs" gives 2, "one slice" gives 1); 0 if they gave a weight, no number, or nothing.
- "grams": if the person stated an amount for this item, convert it to grams and set "grams_from_person" true (never 0 when they stated an amount). Otherwise estimate the eaten weight in grams from the photo and set it false. Use 0 only if you cannot judge it at all.
- "kcal_per_100g" and "protein_per_100g": typical values for this food as prepared.
If the person gave one amount for a whole plate or dish, list that dish as ONE item with that amount.
Set "added_fat_or_sauce_likely" true if oil, butter, dressing or sauce probably adds energy.`;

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
          max_tokens: 420,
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
    const result = { ...validateEstimate(raw, context), provider: label };
    if (v.debugRaw) result.raw = raw; // evaluation only (GT_VISION_DEBUG_RAW=1)
    return result;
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

const NOT_FOOD = 'This photo doesn\u2019t look like food to the estimator. Describe what you ate below and try again, use another photo, or enter the numbers yourself.';
const NEED_AMOUNT = 'How much did you eat? Add an amount such as \u201c2 eggs\u201d or \u201cabout 200 g of rice\u201d under \u201cHow much did you eat?\u201d and estimate again, or enter the numbers yourself.';

// Rough allowance per item, by where the amount and the energy values came
// from. A product heuristic shown to the user as such, not a measured error.
const AMOUNT_ALLOWANCE = { weight: 0.1, count: 0.2, described: 0.25, photo: 0.35 };
function allowance(amountSource, referenced) {
  return AMOUNT_ALLOWANCE[amountSource] + (referenced ? 0.05 : 0.2);
}
const UNIT_GRAMS = { g: 1, gram: 1, grams: 1, kg: 1000, kilogram: 1000, kilograms: 1000, oz: 28.35, ounce: 28.35, ounces: 28.35, lb: 453.6, lbs: 453.6, pound: 453.6, pounds: 453.6, ml: 1 };
const WEIGHT_RE = /(\d+(?:[.,]\d+)?)\s*(g|grams?|kg|kilograms?|oz|ounces?|lbs?|pounds?|ml)\b/gi;
const COUNT_RE = /\b(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|half)\b/i;

// Weights the person actually typed, in grams.
function statedWeights(text) {
  return [...text.matchAll(WEIGHT_RE)].map((m) => Number(m[1].replace(',', '.')) * UNIT_GRAMS[m[2].toLowerCase()]);
}

const round = (n, step = 1) => Math.round(n / step) * step;
const g1 = (n) => Math.round(n * 10) / 10;

// Re-validates provider output and calculates the estimate server-side.
export function validateEstimate(raw, context = {}) {
  const said = `${context.portion || ''} ${context.answer || ''}`;
  const weights = statedWeights(said);
  const saidCount = COUNT_RE.test(said);
  if (!raw || typeof raw !== 'object' || typeof raw.is_food !== 'boolean' || !Array.isArray(raw.items)) {
    throw new VisionError('malformed', 'The estimate came back unreadable. Enter the numbers yourself.');
  }
  const seen = tidy(str(raw.visible, 200), 200);
  if (!raw.is_food || raw.items.length === 0) return { status: 'needs_clarification', question: NOT_FOOD, seen };

  let items = [];
  for (const it of raw.items.slice(0, 4)) {
    const nums = [it?.grams, it?.kcal_per_100g, it?.protein_per_100g];
    if (!it || typeof it !== 'object' || !nums.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) {
      throw new VisionError('malformed', 'The estimate came back unreadable. Enter the numbers yourself.');
    }
    items.push({
      name: str(it.name, 40) || 'food',
      match: it.match,
      count: Number.isInteger(it.count) && it.count > 0 && it.count <= 20 ? it.count : 0,
      grams: Math.round(it.grams),
      fromPerson: it.grams_from_person === true,
      kcal100: it.kcal_per_100g,
      protein100: it.protein_per_100g,
    });
  }

  const notes = [];
  // One stated amount copied onto several parts of a dish would multiply it:
  // count it once as the main (first) item, keeping that item's identity.
  const stated = items.filter((i) => i.fromPerson && i.grams > 0);
  const typedTimes = (g) => weights.filter((w) => Math.abs(w - g) <= Math.max(2, w * 0.02)).length;
  if (stated.length > 1 && new Set(stated.map((i) => i.grams)).size === 1 && typedTimes(stated[0].grams) < stated.length) {
    const main = stated[0];
    const parts = stated.slice(1).map((i) => i.name.replace(/_/g, ' '));
    items = [main, ...items.filter((i) => !stated.includes(i))];
    notes.push(`Your amount (${main.grams} g) was applied once, to ${main.name.replace(/_/g, ' ')}; ${parts.join(', ')} ${parts.length === 1 ? 'was' : 'were'} not added on top.`);
  }

  // One weight for the whole plate and no amount on any item: it belongs to
  // the main (first) item as the whole dish; extra listed items are not added.
  if (weights.length === 1 && items.every((i) => i.grams === 0)) {
    const extras = items.slice(1).map((i) => i.name.replace(/_/g, ' ')).filter((n) => !['other', 'food', 'item', ''].includes(n.toLowerCase()));
    items = [{ ...items[0], grams: Math.round(weights[0]), fromPerson: true, count: 0 }];
    if (extras.length) notes.push(`You gave one amount for the whole plate, so it is counted as ${items[0].name.replace(/_/g, ' ')}; other things the model listed (${extras.join(', ')}) were not added separately.`);
  }
  for (const i of items) {
    i.ref = findFood(i.match, i.name);
    const typed = weights.some((w) => Math.abs(w - i.grams) <= Math.max(2, w * 0.02));
    if (i.grams > 0 && typed) i.source = 'weight';
    else if (i.count > 0 && saidCount && i.ref?.piece) {
      i.grams = i.count * i.ref.piece.g;
      i.source = 'count';
    } else i.source = i.fromPerson ? 'described' : 'photo';
  }
  const unsized = items.filter((i) => i.grams === 0);
  items = items.filter((i) => i.grams > 0);
  if (!items.length) return { status: 'needs_clarification', question: NEED_AMOUNT, seen };
  // A partial total would silently undercount; ask about energy-dense items
  // that have no amount instead of dropping them.
  const missing = unsized.filter((i) => (i.ref ? i.ref.kcal : i.kcal100) >= 50);
  if (missing.length) {
    const names = missing.map((i) => i.name.replace(/_/g, ' ')).join(' and ');
    return { status: 'needs_clarification', question: `How much ${names} did you eat? Add an amount (e.g. \u201cabout 150 g of ${missing[0].name.replace(/_/g, ' ')}\u201d) and estimate again, or enter the numbers yourself.`, seen };
  }
  // A small model sometimes rates a food at ~0 kcal (e.g. "sweets"). An
  // unreferenced near-zero value is not shown as a number; ask instead.
  const unknownEnergy = items.filter((i) => !i.ref && i.kcal100 < 10);
  if (unknownEnergy.length) {
    const names = unknownEnergy.map((i) => i.name.replace(/_/g, ' ')).join(' and ');
    return { status: 'needs_clarification', question: `The estimator couldn\u2019t judge the calories in ${names}. Enter the numbers yourself, or describe it more precisely (e.g. \u201cgummy sweets\u201d) and estimate again.`, seen };
  }
  if (items.reduce((t, i) => t + i.grams, 0) > 3000) {
    throw new VisionError('nonsense', 'The estimate didn\u2019t add up, so it was discarded. Enter the numbers yourself.');
  }

  let kcal = 0;
  let low = 0;
  let high = 0;
  let protein = 0;
  const lines = [];
  const out = [];
  for (const i of items) {
    const { ref, source } = i;
    const k100 = ref ? ref.kcal : i.kcal100;
    const p100 = ref ? ref.protein : i.protein100;
    if (!ref && (k100 > 900 || p100 * 4 > k100 * 1.05 + 5)) {
      throw new VisionError('nonsense', 'The estimate didn\u2019t add up, so it was discarded. Enter the numbers yourself.');
    }
    const ik = (i.grams * k100) / 100;
    const ip = (i.grams * p100) / 100;
    const f = allowance(source, !!ref);
    kcal += ik;
    protein += ip;
    low += ik * (1 - f);
    high += ik * (1 + f);
    const amount = {
      weight: `${i.grams} g (your amount)`,
      count: `${i.count} \u00d7 ${ref?.piece?.g} g = ${i.grams} g (your count \u00d7 USDA standard portion \u201c${ref?.piece?.label}\u201d; real pieces vary)`,
      described: `about ${i.grams} g (your description, converted to grams by the model)`,
      photo: `about ${i.grams} g, guessed from the photo`,
    }[source];
    const basis = ref
      ? `${FOOD_SOURCE} #${ref.fdcId} \u201c${ref.label}\u201d: ${ref.kcal} kcal, ${g1(ref.protein)} g protein per 100 g`
      : `the model\u2019s own guess of ${Math.round(k100)} kcal, ${g1(p100)} g protein per 100 g (not from a reference)`;
    lines.push(`${i.name.replace(/_/g, ' ')}: ${amount} \u00d7 ${basis}.`);
    out.push({ name: i.name.replace(/_/g, ' '), grams: i.grams, gramsFrom: { weight: 'you', count: 'count', described: 'description', photo: 'photo' }[source], basis: ref ? `fdc:${ref.fdcId}` : 'model', kcal: Math.round(ik), proteinG: g1(ip) });
  }
  if (raw.added_fat_or_sauce_likely) {
    high *= 1.15;
    notes.push('Oil, butter or sauce probably adds energy the photo can\u2019t show; the upper end allows for some.');
  }
  const unnamed = new Set(['other', 'food', 'item', '']);
  const smallNames = [...new Set(unsized.map((i) => i.name.replace(/_/g, ' ')).filter((n) => !unnamed.has(n.toLowerCase())))];
  if (smallNames.length) notes.push(`Not counted (amount unclear, low in energy): ${smallNames.join(', ')}.`);
  notes.push('The range is a rough allowance (narrower when you give amounts and the food matches a reference), not a measured error.');

  const k = Math.round(kcal);
  return {
    status: 'ok',
    method: 'itemized-v2',
    name: items.map((i) => i.name.replace(/_/g, ' ')).join(' + ').slice(0, 80),
    serving: items.map((i) => `${i.grams} g ${i.name.replace(/_/g, ' ')}`).join(', ').slice(0, 160),
    kcal: k,
    kcalLow: Math.min(k, round(low, 5)),
    kcalHigh: Math.max(k, round(high, 5)),
    proteinG: Math.round(protein),
    items: out,
    assumptions: [...lines, ...notes],
    seen,
  };
}
