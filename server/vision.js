// Photo-estimate provider adapter. Disabled unless an operator configures an
// authorized provider. The endpoint and credential come only from server
// config (never from app users), and output is schema-validated before a user
// ever sees it as an editable draft. There is no fallback that invents numbers.
import fs from 'node:fs';

export class VisionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function createVision(config, { fetchImpl = fetch } = {}) {
  const v = config.vision;
  if (v.provider === 'disabled' || !v.provider) {
    return {
      status: () => ({ available: false, reason: 'No photo-estimate provider is configured on this server yet. Log meals by entering calories and protein yourself.' }),
      estimate: async () => {
        throw new VisionError('disabled', 'Photo estimates are not available.');
      },
    };
  }
  if (v.provider !== 'openai-compatible') throw new Error(`Unknown GT_VISION_PROVIDER: ${v.provider}`);
  if (!/^https?:\/\//.test(v.baseUrl) || !v.model) throw new Error('GT_VISION_BASE_URL and GT_VISION_MODEL are required.');
  let apiKey = '';
  if (v.apiKeyFile) apiKey = fs.readFileSync(v.apiKeyFile, 'utf8').trim();
  const label = v.label || v.model;

  return {
    status: () => ({ available: true, label }),
    async estimate({ jpeg, context }) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), v.timeoutMs);
      let res;
      try {
        res = await fetchImpl(v.baseUrl.replace(/\/$/, '') + '/chat/completions', {
          method: 'POST',
          redirect: 'error',
          signal: controller.signal,
          headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({
            model: v.model,
            temperature: 0.2,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              {
                role: 'user',
                content: [
                  { type: 'text', text: contextText(context) },
                  { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` } },
                ],
              },
            ],
          }),
        });
      } catch (err) {
        if (err.name === 'AbortError') throw new VisionError('timeout', 'The estimate took too long. Try again or enter the numbers yourself.');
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
    },
  };
}

const SYSTEM_PROMPT = `You estimate the nutrition of a meal photo for a personal food log.
Reply with JSON only:
{"status":"ok"|"needs_clarification"|"not_food",
 "name": short meal name,
 "serving": what portion appears to be shown,
 "kcal": number, "kcal_low": number, "kcal_high": number,
 "protein_g": number,
 "assumptions": [short strings, e.g. hidden oil or sauce assumed],
 "question": one short clarification question when status is needs_clarification}
Plate size is not a measured mass; say so in assumptions when it matters. Never invent precision.`;

function contextText(ctx = {}) {
  const lines = ['Estimate this meal.'];
  if (ctx.portion) lines.push(`Portion eaten (user): ${ctx.portion}`);
  if (ctx.preparation) lines.push(`Preparation (user): ${ctx.preparation}`);
  if (ctx.ingredients) lines.push(`Ingredients (user): ${ctx.ingredients}`);
  if (ctx.answer) lines.push(`Answer to your earlier question: ${ctx.answer}`);
  return lines.join('\n');
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function validateEstimate(raw) {
  if (!raw || typeof raw !== 'object') throw new VisionError('malformed', 'The estimate came back unreadable. Enter the numbers yourself.');
  if (raw.status === 'not_food') {
    return { status: 'needs_clarification', question: 'This photo doesn’t look like food. Try another photo or enter the meal yourself.' };
  }
  if (raw.status === 'needs_clarification') {
    const q = str(raw.question, 200);
    return { status: 'needs_clarification', question: q || 'Could you describe what and how much you ate?' };
  }
  if (raw.status !== 'ok') throw new VisionError('malformed', 'The estimate came back unreadable. Enter the numbers yourself.');
  const nums = ['kcal', 'kcal_low', 'kcal_high', 'protein_g'].map((k) => raw[k]);
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) {
    throw new VisionError('nonsense', 'The estimate had missing or invalid numbers. Enter the numbers yourself.');
  }
  const [kcal, low, high, protein] = nums;
  const plausible = kcal <= 5000 && protein <= 300 && low <= kcal && kcal <= high && high <= 6000 && protein * 4 <= kcal * 1.05 + 20;
  if (!plausible) throw new VisionError('nonsense', 'The estimate didn’t add up, so it was discarded. Enter the numbers yourself.');
  const assumptions = Array.isArray(raw.assumptions) ? raw.assumptions.map((a) => str(a, 160)).filter(Boolean).slice(0, 6) : [];
  return {
    status: 'ok',
    name: str(raw.name, 80) || 'Meal',
    serving: str(raw.serving, 160),
    kcal: Math.round(kcal),
    kcalLow: Math.round(low),
    kcalHigh: Math.round(high),
    proteinG: Math.round(protein),
    assumptions,
  };
}
