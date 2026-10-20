// The bounded gpt-6.1-sol photo + text harness, offline only (fake provider,
// synthetic image, temporary ledgers): refusals; a genuine photo-only first
// request (no notes block at all) and a second with the actual description;
// at most 2 requests and $0.05 in TOTAL, each checked against its own worst
// case before sending; identity, tier and usage recorded; no key output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { LIMITS, PLAN, preflight, run } from '../live/photo-text-eval.js';
import { ledgerTotals } from '../live/hosted-eval.js';
import { openDatabase } from '../../server/db.js';

const FAKE_KEY = 'sk-fake-pte-0000000000000000';
process.env.GT_TEST_PTE_KEY = FAKE_KEY;

async function fixtureDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pte-'));
  fs.writeFileSync(path.join(dir, 'rice.jpg'), await sharp({ create: { width: 640, height: 480, channels: 3, background: '#eeeeee' } }).jpeg().toBuffer());
  return dir;
}
function provider(usage) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const content = { visible: 'a bowl of rice', is_food: true, added_fat_or_sauce_likely: false, assumptions: ['portion judged from the bowl'], items: [
      { name: 'white rice', match: 'white_rice', count: 0, grams: 200, grams_from_person: false, kcal_per_100g: 130, protein_per_100g: 3, carbs_per_100g: 28, fat_role: 'not_fat' }] };
    return new Response(JSON.stringify({ model: 'gpt-6.1-sol', service_tier: 'default', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }], usage }), { status: 200 });
  };
  return { sent, fetchImpl };
}
const text = (body) => body.messages[1].content[0].text;

test('limits and plan: 2 requests and $0.05 in total; a genuine photo-only case, then plain rice with oil added after cooking', () => {
  assert.deepEqual(LIMITS, { maxRequests: 2, maxUsd: 0.05 });
  assert.deepEqual(PLAN[0], { key: 'rice', context: {} });
  assert.match(PLAN[1].context.description, /olive oil stirred in after cooking/);
});

test('preflight: confirmation, exact model, key reference by name or dotenv path, public fixture', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pte-'));
  const base = { GT_PHOTO_TEXT_EVAL_CONFIRM: '1', GT_VISION_MODEL: 'gpt-6.1-sol', GT_VISION_API_KEY_ENV: 'GT_TEST_PTE_KEY', GT_TEST_PTE_KEY: 'x' };
  assert.match(preflight({ ...base, GT_PHOTO_TEXT_EVAL_CONFIRM: '' }, dir), /CONFIRM/);
  for (const m of ['gpt-4o-mini', 'gpt-6.1-sol-mini', '']) assert.match(preflight({ ...base, GT_VISION_MODEL: m }, dir), /exactly gpt-6\.1-sol/);
  assert.match(preflight({ ...base, GT_TEST_PTE_KEY: undefined, GT_VISION_API_KEY_ENV: 'NOT_SET_HERE' }, dir), /not set/);
  assert.match(preflight(base, dir), /fixture missing/);
  fs.writeFileSync(path.join(dir, 'rice.jpg'), 'x');
  assert.equal(preflight(base, dir), null);
  assert.equal(preflight({ GT_PHOTO_TEXT_EVAL_CONFIRM: '1', GT_VISION_MODEL: 'gpt-6.1-sol', GT_VISION_API_KEY_ENV: 'OPENAI_API_KEY', GT_VISION_API_KEY_DOTENV: '/abs/.env' }, dir), null, 'the dotenv reference route');
});

test('at a realistic cost the second request cannot fit $0.05 with its own worst case: one request, then a clear stop', async () => {
  const dir = await fixtureDir();
  const p = provider({ prompt_tokens: 2500, completion_tokens: 800, completion_tokens_details: { reasoning_tokens: 500 } }); // $0.013
  const s = await run({ keyEnv: 'GT_TEST_PTE_KEY', dir, fetchImpl: p.fetchImpl, log: () => {} });
  assert.equal(p.sent.length, 1);
  assert.equal(text(p.sent[0]), 'Estimate this meal from the photo. The person added no notes.', 'genuine photo-only: no notes block at all');
  assert.match(s.stopped, /limit reached: 1\/2 requests, \$0\.013000 of \$0\.05 counted; the next needs up to \$0\.04\d+/);
  assert.deepEqual([s.rows[0].model, s.rows[0].serviceTier, s.rows[0].usage.reasoning_tokens, s.rows[0].notes], ['gpt-6.1-sol', 'default', 500, {}]);
  assert.ok(!fs.readFileSync(s.file, 'utf8').includes(FAKE_KEY));
  // The ledger is persistent: a later run sends nothing either.
  const again = await run({ keyEnv: 'GT_TEST_PTE_KEY', dir, fetchImpl: p.fetchImpl, log: () => {} });
  assert.equal(p.sent.length, 1);
  assert.match(again.stopped, /limit reached/);
});

test('when the first answer is cheap enough, the second request carries the actual description; never a third', async () => {
  const dir = await fixtureDir();
  const p = provider({ prompt_tokens: 1500, completion_tokens: 300 }); // $0.006
  const s = await run({ keyEnv: 'GT_TEST_PTE_KEY', dir, fetchImpl: p.fetchImpl, log: () => {} });
  assert.deepEqual([s.requestsThisRun, s.stopped, s.limits.maxRequestsTotal, s.limits.maxUsdTotal, s.limits.reasoningEffort, s.limits.maxOutputTokens], [2, null, 2, 0.05, 'low', 1600]);
  assert.ok(p.sent.every((b) => b.model === 'gpt-6.1-sol' && b.service_tier === 'default' && b.reasoning_effort === 'low' && b.temperature === undefined && b.store === false));
  assert.doesNotMatch(text(p.sent[0]), /person_notes/);
  const notes = JSON.parse(text(p.sent[1]).match(/<person_notes>(.*)<\/person_notes>/)[1]);
  assert.deepEqual(notes, { description: PLAN[1].context.description });
  const db = openDatabase(path.join(dir, 'photo-text-eval.db'));
  assert.ok(ledgerTotals(db).micro <= 50_000);
  db.close();
  await run({ keyEnv: 'GT_TEST_PTE_KEY', dir, fetchImpl: p.fetchImpl, log: () => {} });
  assert.equal(p.sent.length, 2, 'no third request, ever');
});
