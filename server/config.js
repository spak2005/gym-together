// Runtime configuration. Everything private (database, photos, secrets) lives
// under GT_RUNTIME_DIR, which is git-ignored and never served over HTTP.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function int(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function posNum(value, integer = false) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return integer ? Math.round(n) : n;
}

export function exactOrigin(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`Invalid extra origin: ${JSON.stringify(value)}`);
  }
  const loopback = u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname);
  if ((u.protocol !== 'https:' && !loopback) || u.username || u.password || value.includes('*') ||
      `${u.origin}` !== value.replace(/\/$/, '') || (u.pathname !== '/' && u.pathname !== '')) {
    throw new Error(`Extra origins must be exact https origins (no wildcard/path): ${JSON.stringify(value)}`);
  }
  return u.origin;
}

export function loadConfig(env = process.env, overrides = {}) {
  const host = env.GT_HOST || '127.0.0.1';
  const port = int(env.GT_PORT, 3017);
  const runtimeDir = path.resolve(env.GT_RUNTIME_DIR || path.join(ROOT, 'runtime'));
  // Public origin is what browsers see (e.g. a private HTTPS tailnet URL).
  const publicOrigin = (env.GT_PUBLIC_ORIGIN || `http://${host}:${port}`).replace(/\/$/, '');
  // Extra front-end origins allowed to make same-origin API writes, e.g. an
  // updated Vercel review deployment that coexists with the original one.
  // Exact origins only: no wildcards, paths or credentials; invalid values
  // refuse to start rather than silently widening access.
  const extraOrigins = [env.GT_ADDITIONAL_PUBLIC_ORIGINS, env.GT_ALLOWED_ORIGINS]
    .flatMap((v) => (v || '').split(','))
    .map((s) => s.trim())
    .filter(Boolean)
    .map(exactOrigin);
  const allowedOrigins = new Set([publicOrigin, ...extraOrigins]);
  if (host === '127.0.0.1') {
    allowedOrigins.add(`http://127.0.0.1:${port}`);
    allowedOrigins.add(`http://localhost:${port}`);
  }
  const secure = publicOrigin.startsWith('https://');

  const visionKeyFile = env.GT_VISION_API_KEY_FILE ? path.resolve(ROOT, env.GT_VISION_API_KEY_FILE) : '';

  return {
    root: ROOT,
    host,
    port,
    runtimeDir,
    dbPath: path.join(runtimeDir, 'gym-together.sqlite'),
    photoDir: path.join(runtimeDir, 'photos'),
    secretDir: path.join(runtimeDir, 'secrets'),
    publicDir: path.join(ROOT, 'public'),
    publicOrigin,
    allowedOrigins,
    secureCookies: secure,
    cookieName: secure ? '__Host-gt_session' : 'gt_session',
    sessionTtlMs: int(env.GT_SESSION_TTL_HOURS, 24 * 30) * 3600_000,
    maxUploadBytes: int(env.GT_MAX_UPLOAD_MB, 12) * 1024 * 1024,
    maxJsonBytes: 64 * 1024,
    draftTtlMs: 48 * 3600_000,
    // Delay before a buddy milestone is sent, so a quick undo can cancel it.
    pushGraceMs: int(env.GT_PUSH_GRACE_SECONDS, 20) * 1000,
    dispatchIntervalMs: int(env.GT_DISPATCH_INTERVAL_MS, 5000),
    vapidSubject: env.GT_VAPID_SUBJECT || (secure ? publicOrigin : 'mailto:push-contact@gym-together.invalid'),
    vision: {
      provider: env.GT_VISION_PROVIDER || 'disabled',
      baseUrl: env.GT_VISION_BASE_URL || '',
      model: env.GT_VISION_MODEL || '',
      apiKeyFile: visionKeyFile,
      timeoutMs: int(env.GT_VISION_TIMEOUT_MS, 45000),
      label: env.GT_VISION_LABEL || '',
      typicalSeconds: int(env.GT_VISION_TYPICAL_SECONDS, 0),
      // Raw model output is for local evaluation only and never in production.
      debugRaw: env.GT_VISION_DEBUG_RAW === '1' && env.NODE_ENV !== 'production',
      // Hosted provider (GT_VISION_PROVIDER=openai) only. The key is never in
      // config: a file path, or the NAME of an env var set by a secure mechanism.
      apiKeyEnv: (env.GT_VISION_API_KEY_ENV || '').trim(), // validated by the hosted adapter
      // Optional: absolute path of an EXISTING operator-managed dotenv file from
      // which only GT_VISION_API_KEY_ENV is loaded at startup (server/key-source.js).
      apiKeyDotenv: (env.GT_VISION_API_KEY_DOTENV || '').trim(),
      imageDetail: env.GT_VISION_IMAGE_DETAIL === 'low' ? 'low' : 'high',
      // Explicit operator values only (null = use the model's profile in
      // server/vision-models.js, which also refuses unsafe combinations).
      maxOutputTokens: posNum(env.GT_VISION_MAX_OUTPUT_TOKENS, true),
      reasoningEffort: (env.GT_VISION_REASONING_EFFORT || '').trim() || null,
      imageTokensMax: posNum(env.GT_VISION_IMAGE_TOKENS_MAX, true),
      dailyBudgetUsd: Number(env.GT_VISION_DAILY_BUDGET_USD) > 0 ? Number(env.GT_VISION_DAILY_BUDGET_USD) : 0,
      perUserDaily: int(env.GT_VISION_PER_USER_DAILY, 20),
      // USD per million tokens; null = the model profile's documented price.
      priceInputPerM: posNum(env.GT_VISION_PRICE_INPUT_PER_M),
      priceOutputPerM: posNum(env.GT_VISION_PRICE_OUTPUT_PER_M),
    },
    trustProxy: env.GT_TRUST_PROXY === '1',
    ...overrides,
  };
}

export function ensurePrivateDirs(config) {
  for (const dir of [config.runtimeDir, config.photoDir, config.secretDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
}
