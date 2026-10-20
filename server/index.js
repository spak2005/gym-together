// Entry point: `npm start`. Binds loopback by default (GT_HOST/GT_PORT).
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { contextText } from './vision.js';
import { reservationMicro } from './vision-hosted.js';
import { SCHEMA_OUTPUT_TOKENS } from './vision-models.js';

const config = loadConfig();
const app = createApp(config, { accessLog: process.env.GT_ACCESS_LOG === '1' });
const addr = await app.listen();
console.log(`[gym-together] listening on http://${addr.address}:${addr.port} (public origin ${config.publicOrigin})`);
console.log(`[gym-together] photo estimates: ${app.ctx.vision.status().available ? 'enabled (experimental)' : 'disabled (manual entry only)'}`);
if (app.ctx.vision.hosted) {
  // Names and limits only; the key value is never logged.
  const v = config.vision;
  const m = app.ctx.vision.model;
  const worst = reservationMicro(m, contextText({})) / 1e6;
  console.log(`[gym-together] hosted provider ${v.model}: key from ${app.ctx.vision.keySource}${v.apiKeyEnv ? ` (${v.apiKeyEnv})` : ''}, app budget $${v.dailyBudgetUsd}/day, ${v.perUserDaily} estimates/person/day; `
    + `$${m.priceInputPerM}/$${m.priceOutputPerM} per 1M, reasoning ${m.reasoningEffort || 'n/a'}, output cap ${m.maxOutputTokens}, image bound ${m.imageTokensMax} tokens, photo-only worst case $${worst.toFixed(4)}`);
  if (!m.reasoningEffort && m.maxOutputTokens < SCHEMA_OUTPUT_TOKENS) {
    console.warn(`[gym-together] WARNING: output cap ${m.maxOutputTokens} is below the ${SCHEMA_OUTPUT_TOKENS} tokens a large plate can need; such answers end as "incomplete" (billed). Raise GT_VISION_MAX_OUTPUT_TOKENS.`);
  }
}
if (config.vision.debugRaw) console.warn('[gym-together] WARNING: GT_VISION_DEBUG_RAW is on — raw model output is stored with drafts. Evaluation use only.');

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[gym-together] ${signal} received, shutting down`);
  await app.close();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
