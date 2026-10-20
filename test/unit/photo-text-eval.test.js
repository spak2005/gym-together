// The bounded gpt-6.1-sol photo + text harness, offline only (fake provider,
// synthetic image, temporary ledger): refusals, exactly 2 requests in total,
// the description sent as notes, identity and usage recorded, no key output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { LIMITS, PLAN, preflight, run } from '../live/photo-text-eval.js';

const FAKE_KEY = 'sk-fake-pte-0000000000000000';
process.env.GT_TEST_PTE_KEY = FAKE_KEY;

test('preflight: confirmation, exact model, key reference by name or dotenv path, public fixture', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pte-'));
  const base = { GT_PHOTO_TEXT_EVAL_CONFIRM: '1', GT_VISION_MODEL: 'gpt-6.1-sol', GT_VISION_API_KEY_ENV: 'GT_TEST_PTE_KEY', GT_TEST_PTE_KEY: 'x' };
  assert.match(preflight({ ...base, GT_PHOTO_TEXT_EVAL_CONFIRM: '' }, dir), /CONFIRM/);
  for (const m of ['gpt-4o-mini', 'gpt-6.1-sol-mini', '']) assert.match(preflight({ ...base, GT_VISION_MODEL: m }, dir), /exactly gpt-6\.1-sol/);
  assert.match(preflight({ ...base, GT_TEST_PTE_KEY: undefined, GT_VISION_API_KEY_ENV: 'NOT_SET_HERE' }, dir), /not set/);
  assert.match(preflight(base, dir), /fixture missing/);
  fs.writeFileSync(path.join(dir, 'egg_fries.jpg'), 'x');
  assert.equal(preflight(base, dir), null);
  assert.equal(preflight({ GT_PHOTO_TEXT_EVAL_CONFIRM: '1', GT_VISION_MODEL: 'gpt-6.1-sol', GT_VISION_API_KEY_ENV: 'OPENAI_API_KEY', GT_VISION_API_KEY_DOTENV: '/abs/.env' }, dir), null, 'the dotenv reference route');
});

test('runs the photo-only and photo+text cases once each, then nothing more; records identity, usage and notes; no key in the report', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pte-'));
  fs.writeFileSync(path.join(dir, 'egg_fries.jpg'), await sharp({ create: { width: 640, height: 480, channels: 3, background: '#b07030' } }).jpeg().toBuffer());
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const content = { visible: 'egg and fries', is_food: true, added_fat_or_sauce_likely: false, assumptions: ['portion judged from the plate'], items: [
      { name: 'fried egg', match: 'fried_egg', count: 1, grams: 46, grams_from_person: false, kcal_per_100g: 196, protein_per_100g: 14, carbs_per_100g: 1 }] };
    return new Response(JSON.stringify({ model: 'gpt-6.1-sol', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }],
      usage: { prompt_tokens: 2500, completion_tokens: 800, completion_tokens_details: { reasoning_tokens: 500 } } }), { status: 200 });
  };
  const s = await run({ keyEnv: 'GT_TEST_PTE_KEY', dir, fetchImpl, log: () => {} });
  assert.deepEqual([s.mode, s.requestsThisRun, s.stopped, s.limits.maxRequestsTotal, s.limits.maxUsdTotal, s.limits.reasoningEffort, s.limits.maxOutputTokens], ['photo-text-direct', 2, null, 2, 0.1, 'low', 2000]);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((b) => b.model === 'gpt-6.1-sol' && b.reasoning_effort === 'low' && b.temperature === undefined && b.store === false));
  assert.doesNotMatch(sent[0].messages[1].content[0].text, /description/);
  assert.match(sent[1].messages[1].content[0].text, new RegExp(PLAN[1].description.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.deepEqual(s.rows.map((r) => [r.model, r.usage.reasoning_tokens]), [['gpt-6.1-sol', 500], ['gpt-6.1-sol', 500]]);
  assert.ok(!fs.readFileSync(s.file, 'utf8').includes(FAKE_KEY));
  const again = await run({ keyEnv: 'GT_TEST_PTE_KEY', dir, fetchImpl, log: () => {} });
  assert.equal(sent.length, 2, 'no third request, ever');
  assert.match(again.stopped, new RegExp(`limit reached: 2/${LIMITS.maxRequests}`));
});
