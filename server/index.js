// Entry point: `npm start`. Binds loopback by default (GT_HOST/GT_PORT).
import { loadConfig } from './config.js';
import { createApp } from './app.js';

const config = loadConfig();
const app = createApp(config, { accessLog: process.env.GT_ACCESS_LOG === '1' });
const addr = await app.listen();
console.log(`[gym-together] listening on http://${addr.address}:${addr.port} (public origin ${config.publicOrigin})`);
console.log(`[gym-together] photo estimates: ${app.ctx.vision.status().available ? 'enabled (experimental)' : 'disabled (manual entry only)'}`);
if (app.ctx.vision.hosted) {
  // Names and limits only; the key value is never logged.
  const v = config.vision;
  console.log(`[gym-together] hosted provider ${v.model}: key from ${app.ctx.vision.keySource}${v.apiKeyEnv ? ` (${v.apiKeyEnv})` : ''}, app budget $${v.dailyBudgetUsd}/day, ${v.perUserDaily} estimates/person/day`);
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
