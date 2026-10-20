// Per-model request and pricing profiles for the hosted photo-estimate
// provider. A hosted model runs only with a profile here or with explicit
// prices; documented prices are a floor, so a stale cheaper price left in an
// env file can never make the app budget undercount.
//
// gpt-6.1-sol (release target): text + image input, structured outputs,
// chat completions without tools; $2 / 1M input and $10 / 1M output tokens;
// reasoning_effort "low" supported ("none"/"minimal" are not); sampling
// parameters such as temperature are not sent. Facts as verified by the
// operator on https://developers.openai.com/api/docs/models/gpt-6.1-sol
// (2026-10-20). Its per-image token count was NOT verified here, so the
// image bound defaults to 8,500 tokens — the largest per-image figure among
// OpenAI's documented accounting schemes for an image of at most 512 px
// (gpt-4o-mini at high detail) — and can be lowered by the operator
// (GT_VISION_IMAGE_TOKENS_MAX) once the real figure is known.
// Largest visible answer the schema allows (6 items with fat_role/fat_for, 3
// assumptions): about 745 tokens by pre-tokenisation (typical ~290);
// reasoning tokens come on top.
export const SCHEMA_OUTPUT_TOKENS = 750;

export const MODEL_PROFILES = {
  'gpt-6.1-sol': {
    priceInputPerM: 2,
    priceOutputPerM: 10,
    temperature: null, // not sent
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'low',
    // Visible JSON plus reasoning must fit in max_completion_tokens.
    minOutputTokens: 1200,
    defaultOutputTokens: 1600,
    imageTokensMax: { high: 8500, low: 8500 },
  },
  'gpt-4o-mini': {
    priceInputPerM: 0.15,
    priceOutputPerM: 0.6,
    temperature: 0.1,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    minOutputTokens: 300,
    // Explicit lower values still start (an existing env must not take the
    // service down) but are logged as able to cut off large plates.
    defaultOutputTokens: 700,
    // Documented: ≤512 px is one tile; high = 2833 base + 5667 tile, low = 2833.
    imageTokensMax: { high: 8500, low: 2833 },
  },
};

export class ModelConfigError extends Error {}

// Resolves the effective request/pricing settings for a hosted model and
// refuses unsafe combinations instead of silently "fixing" them. `v` holds
// the operator's explicit values (null when not set) from config.vision.
export function resolveHostedModel(v) {
  const p = MODEL_PROFILES[v.model];
  const explicitPrices = v.priceInputPerM != null && v.priceOutputPerM != null;
  if (!p && !explicitPrices) {
    throw new ModelConfigError(`No pricing profile for model "${v.model}": set GT_VISION_PRICE_INPUT_PER_M and GT_VISION_PRICE_OUTPUT_PER_M explicitly.`);
  }
  const priceInputPerM = v.priceInputPerM ?? p.priceInputPerM;
  const priceOutputPerM = v.priceOutputPerM ?? p.priceOutputPerM;
  if (p && (priceInputPerM < p.priceInputPerM || priceOutputPerM < p.priceOutputPerM)) {
    throw new ModelConfigError(`Configured prices ($${priceInputPerM}/$${priceOutputPerM} per 1M) are below the documented $${p.priceInputPerM}/$${p.priceOutputPerM} for ${v.model}; the app budget would undercount. Remove or correct GT_VISION_PRICE_*.`);
  }
  const maxOutputTokens = v.maxOutputTokens ?? p?.defaultOutputTokens ?? 350;
  if (p && maxOutputTokens < p.minOutputTokens) {
    throw new ModelConfigError(`GT_VISION_MAX_OUTPUT_TOKENS=${maxOutputTokens} is too small for ${v.model} (at least ${p.minOutputTokens}: reasoning and the JSON answer share this limit).`);
  }
  let reasoningEffort = v.reasoningEffort || p?.defaultReasoningEffort || null;
  if (reasoningEffort && !(p?.reasoningEfforts || []).includes(reasoningEffort)) {
    throw new ModelConfigError(`reasoning_effort "${reasoningEffort}" is not supported for ${v.model}.`);
  }
  const imageTokensMax = v.imageTokensMax ?? p?.imageTokensMax?.[v.imageDetail === 'low' ? 'low' : 'high'] ?? 8500;
  return {
    model: v.model,
    priceInputPerM,
    priceOutputPerM,
    temperature: p ? p.temperature : null,
    reasoningEffort,
    maxOutputTokens,
    imageTokensMax,
  };
}

// The provider answers with the model it used. Only the configured model or a
// dated snapshot of exactly that model (e.g. gpt-6.1-sol-2026-09-30) is
// accepted; anything else is a substitute and the result is discarded.
export function modelMatches(requested, returned) {
  if (typeof returned !== 'string') return false;
  if (returned === requested) return true;
  const esc = requested.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${esc}-\\d{4}-\\d{2}-\\d{2}$`).test(returned);
}
