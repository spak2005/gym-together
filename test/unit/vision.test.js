// Vision adapter: disabled by default; when configured, the model only
// identifies foods and amounts, and the server calculates energy/protein from
// cited USDA values (or the model's flagged guess). Every provider failure
// mode becomes a clear error. Uses an in-process fake fetch (a test double).
// The real local provider is exercised in test/live/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createVision, validateEstimate, VisionError, ESTIMATE_SCHEMA, SYSTEM_PROMPT } from '../../server/vision.js';
import { FOODS, findFood } from '../../server/foods.js';

const cfg = (vision) => ({ vision: { provider: 'openai-compatible', baseUrl: 'https://vision.invalid/v1', model: 'test-model', apiKeyFile: '', timeoutMs: 200, label: '', ...vision } });
const reply = (content, status = 200) => async () => new Response(JSON.stringify({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }), { status });
const jpeg = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: '#a06030' } }).jpeg().toBuffer();
const item = (o) => ({ name: 'banana', match: 'banana', grams: 118, grams_from_person: true, kcal_per_100g: 50, protein_per_100g: 1, ...o });
const food = { visible: 'a banana on a white background', is_food: true, added_fat_or_sauce_likely: false, items: [item()] };

test('reference table: cited, plausible, strict name matching', () => {
  assert.ok(FOODS.length >= 25);
  assert.equal(findFood('fried_egg', 'omelette').key, 'omelette', 'a wrong key falls back to the exact name');
  for (const f of FOODS) {
    assert.ok(Number.isInteger(f.fdcId) && f.fdcId > 100000, f.key);
    assert.ok(f.kcal > 0 && f.kcal <= 900 && f.protein >= 0 && f.protein * 4 <= f.kcal * 1.05 + 5, f.key);
  }
  assert.equal(findFood('other', 'White Rice').key, 'white_rice');
  assert.equal(findFood('other', 'jollof rice'), null, 'no fuzzy borrowing for mixed dishes');
  assert.equal(findFood('other', 'chicken'), null, 'ambiguous generic names are not matched');
});

test('recognised food + stated grams: energy comes from the cited USDA value, not the model', async () => {
  let seen;
  const v = createVision(cfg({ label: 'Local test model' }), {
    fetchImpl: async (url, init) => {
      seen = { url, init, body: JSON.parse(init.body) };
      return reply(food)();
    },
  });
  const e = await v.estimate({ jpeg, context: { portion: 'one medium banana, about 118 g' } });
  assert.equal(e.status, 'ok');
  assert.equal(e.kcal, 105); // 118 g × 89 kcal/100 g (fdc 173944), not the model's 50
  assert.equal(e.proteinG, 1);
  assert.deepEqual(e.items, [{ name: 'banana', grams: 118, gramsFrom: 'you', basis: 'fdc:173944', kcal: 105, proteinG: 1.3, carbsG: 27 }]);
  assert.equal(e.carbsG, 27, '118 g × 22.84 g/100 g (USDA #173944), rounded at the end');
  assert.ok(e.kcalLow < 105 && e.kcalHigh > 105 && e.kcalHigh - e.kcalLow <= 40);
  assert.match(e.assumptions[0], /118 g \(your amount\).*#173944/);
  assert.equal(e.provider, 'Local test model');
  assert.equal(seen.url, 'https://vision.invalid/v1/chat/completions');
  assert.equal(seen.init.redirect, 'error');
  assert.deepEqual(seen.body.response_format.json_schema.schema, ESTIMATE_SCHEMA);
  // Notes travel as a JSON data block, never spliced into instructions.
  assert.match(seen.body.messages[1].content[0].text, /<person_notes>\{"portion":"one medium banana, about 118 g"\}<\/person_notes>$/);
  const sent = Buffer.from(seen.body.messages[1].content[1].image_url.url.split(',')[1], 'base64');
  assert.equal(Math.max((await sharp(sent).metadata()).width, (await sharp(sent).metadata()).height), 768);
});

test('unrecognised food or guessed grams: flagged as the model’s guess with a wider range', () => {
  const e = validateEstimate({ ...food, added_fat_or_sauce_likely: true, items: [item({ name: 'jollof rice', match: 'other', grams: 300, grams_from_person: false, kcal_per_100g: 160, protein_per_100g: 3 })] });
  assert.equal(e.kcal, 480);
  assert.equal(e.items[0].basis, 'model');
  assert.match(e.assumptions[0], /guessed from the photo.*model’s own estimate.*not from a reference/);
  assert.ok(e.kcalHigh - e.kcalLow > 400, 'guessed grams + model density → wide range');
  assert.ok(e.assumptions.some((a) => /Oil, butter or sauce/.test(a)));
});

// Exact raw outputs observed in the round-3 live recheck (coordinator rejection).
const PORTION_CZ = { portion: 'one breaded chicken breast, about 150 g, and a few slices of zucchini' };

test('regression: one weight copied onto chicken AND zucchini asks per component (no merge, no average, no "whole dish")', () => {
  const run2 = validateEstimate({ ...food, added_fat_or_sauce_likely: true, items: [
    item({ name: 'breaded chicken breast', match: 'other', count: 1, grams: 150, kcal_per_100g: 240, protein_per_100g: 25 }),
    item({ name: 'zucchini', match: 'zucchini', count: 2, grams: 150, kcal_per_100g: 18, protein_per_100g: 2 }),
  ] }, PORTION_CZ);
  assert.equal(run2.status, 'needs_clarification');
  assert.match(run2.question, /You gave 150 g once, but the estimate lists breaded chicken breast and zucchini\. How much of each/);
  assert.equal(run2.kcal, undefined, 'no 179/194 kcal averaged number');
  assert.equal(run2.proteinG, undefined);
  // The same weight typed twice is two real amounts, not a copy.
  const two = validateEstimate({ ...food, items: [
    item({ name: 'white rice', match: 'white_rice', grams: 150 }),
    item({ name: 'chicken breast', match: 'chicken_breast', grams: 150 }),
  ] }, { portion: '150 g rice and 150 g chicken breast' });
  assert.equal(two.items.length, 2);
  assert.equal(two.kcal, Math.round(150 * 1.3 + 150 * 1.65));
  assert.equal(two.proteinG, Math.round((150 * 2.69 + 150 * 31.02) / 100)); // USDA protein, not the model's
});

test('regression: breaded chicken never borrows the plain roasted-breast reference (its own estimate is used, flagged)', () => {
  const run1 = validateEstimate({ ...food, added_fat_or_sauce_likely: true, items: [
    item({ name: 'breaded chicken breast', match: 'chicken_breast', count: 1, grams: 150, kcal_per_100g: 250, protein_per_100g: 30 }),
    item({ name: 'zucchini', match: 'zucchini', count: 0, grams: 100, grams_from_person: false, kcal_per_100g: 20, protein_per_100g: 1 }),
  ] }, PORTION_CZ);
  assert.equal(run1.status, 'ok');
  const chicken = run1.items[0];
  assert.deepEqual([chicken.basis, chicken.kcal], ['model', 375], '150 g × the model’s 250 kcal/100 g — never 248 kcal from the plain breast (165/100 g)');
  assert.ok(run1.notes.some((n) => /breaded chicken breast: the reference for chicken breast, roasted, no skin was not used \(breaded adds/.test(n)));
  assert.equal(run1.items[1].basis, 'fdc:169292', 'the plain zucchini still uses its reference');
  // Other prepared variants too; matching preparations still work.
  for (const [name, match, grams] of [['fried chicken breast', 'chicken_breast', 150], ['fried rice', 'white_rice', 200]]) {
    const e = validateEstimate({ ...food, items: [item({ name, match, grams })] }, { portion: `${grams} g` });
    assert.deepEqual([e.status, e.items[0].basis], ['ok', 'model'], name);
  }
  const egg = validateEstimate({ ...food, items: [item({ name: 'fried egg', match: 'fried_egg', count: 2, grams: 0 })] }, { portion: 'two fried eggs' });
  assert.deepEqual([egg.status, egg.items[0].basis, egg.items[0].grams], ['ok', 'fdc:173423', 92]);
});

test('missing amounts ask for clarification; partial amounts are reported, not invented', () => {
  const none = validateEstimate({ ...food, items: [item({ grams: 0, grams_from_person: false })] });
  assert.equal(none.status, 'needs_clarification');
  assert.match(none.question, /How much did you eat/);
  const part = validateEstimate({ ...food, items: [item(), item({ name: 'lettuce', match: 'other', grams: 0, grams_from_person: false, kcal_per_100g: 15, protein_per_100g: 1 })] });
  assert.equal(part.status, 'ok');
  assert.ok(part.assumptions.some((a) => /Not counted \(amount unclear, low in energy\): lettuce\.$/.test(a)));
  const placeholder = validateEstimate({ ...food, items: [item(), item({ name: 'other', match: 'other', grams: 0, grams_from_person: false, kcal_per_100g: 0, protein_per_100g: 0 })] });
  assert.ok(!placeholder.assumptions.some((a) => /Not counted/.test(a)), 'placeholder names are not listed');
  // An energy-dense item without an amount is asked about, never silently dropped.
  const fries = validateEstimate({ ...food, items: [item({ name: 'fried_egg', match: 'fried_egg', count: 1, grams: 0 }), item({ name: 'fries', match: 'french_fries', grams: 0, grams_from_person: false })] }, { portion: 'one fried egg and a medium serving of fries' });
  assert.equal(fries.status, 'needs_clarification');
  assert.match(fries.question, /How much fries did you eat/);
});

test('non-food photos ask for clarification instead of guessing', () => {
  const r = validateEstimate({ visible: 'a blue wall', is_food: false, items: [], added_fat_or_sauce_likely: false });
  assert.equal(r.status, 'needs_clarification');
  assert.match(r.question, /doesn’t look like food/);
  assert.equal(r.seen, 'a blue wall');
});

test('malformed, nonsensical, error, timeout and unreachable responses are rejected clearly', async () => {
  const cases = [
    [reply('not json at all'), 'malformed'],
    [reply({ status: 'ok' }), 'malformed'],
    [reply({ ...food, items: [item({ grams: 'lots' })] }), 'malformed'],
    [reply({ ...food, items: [item({ match: 'other', name: 'mystery', kcal_per_100g: 100, protein_per_100g: 60 })] }), 'nonsense'], // protein energy > total
    [reply({ ...food, items: [item({ grams: 2000 }), item({ name: 'more', grams: 1500 })] }), 'nonsense'], // > 3 kg
    [reply({ ...food, items: [item({ grams: -5 })] }), 'malformed'],
    [async () => new Response('busy', { status: 503 }), 'provider_error'],
    [(url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))), 'timeout'],
    [async () => { throw new TypeError('fetch failed'); }, 'unreachable'],
  ];
  for (const [fetchImpl, code] of cases) {
    const v = createVision(cfg(), { fetchImpl });
    await assert.rejects(v.estimate({ jpeg, context: {} }), (e) => e instanceof VisionError && e.code === code, code);
  }
});

test('disabled by default: truthful status and no estimate', async () => {
  const v = createVision({ vision: { provider: 'disabled' } });
  assert.equal(v.status().available, false);
  assert.match(v.status().reason, /No photo-estimate provider/);
  await assert.rejects(v.estimate({ jpeg, context: {} }), (e) => e instanceof VisionError && e.code === 'disabled');
});

test('requests run one at a time; excess requests are refused as busy; outages pause availability', async () => {
  let now = 0;
  let active = 0;
  let maxActive = 0;
  const v = createVision(cfg(), {
    clock: () => now,
    fetchImpl: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return reply(food)();
    },
  });
  const outcomes = await Promise.all(Array.from({ length: 5 }, () => v.estimate({ jpeg, context: {} }).then(() => 'ok', (e) => e.code)));
  assert.equal(maxActive, 1);
  assert.deepEqual(outcomes, ['ok', 'ok', 'ok', 'busy', 'busy']);
  const down = createVision(cfg(), { clock: () => now, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(down.estimate({ jpeg, context: {} }));
  assert.equal(down.status().available, false);
  now += 61_000;
  assert.equal(down.status().available, true);
});

test('long model descriptions are cut cleanly', () => {
  const r = validateEstimate({ ...food, visible: 'A white plate with a fried egg and a pile of french fries. The egg is on the right, and the fries are on the left. A spoon and a napkin are on the right side of the plate. The plate is on a brown wooden table next to a glass of water and ' });
  assert.ok(r.seen.endsWith('…'));
  assert.ok(r.seen.length <= 201);
});

test('a stated count uses the USDA standard piece weight, not the model’s conversion', () => {
  const e = validateEstimate({ ...food, items: [item({ name: 'fried eggs', match: 'fried_egg', count: 2, grams: 200, kcal_per_100g: 130, protein_per_100g: 6 })] }, { portion: 'two fried eggs' });
  assert.equal(e.items[0].grams, 92); // 2 × 46 g (USDA "1 large egg"), not the model's 200 g
  assert.equal(e.items[0].gramsFrom, 'count');
  assert.equal(e.kcal, Math.round(92 * 1.96));
  assert.match(e.assumptions[0], /2 × 46 g = 92 g .*USDA standard portion “1 large egg”; real pieces vary/);
});

test('amount wording sets the allowance: grams < count < description < photo', () => {
  const width = (ctx, o) => {
    const e = validateEstimate({ ...food, items: [item(o)] }, ctx);
    return (e.kcalHigh - e.kcalLow) / e.kcal;
  };
  const grams = width({ portion: 'about 118 g' }, {});
  const count = width({ portion: 'one banana' }, { count: 1 });
  const described = width({ portion: 'a big one' }, {});
  const photo = width({}, { grams_from_person: false });
  assert.ok(grams < count && count < described && described < photo, JSON.stringify({ grams, count, described, photo }));
  const e = validateEstimate({ ...food, items: [item()] }, { portion: 'a big one' });
  assert.match(e.assumptions[0], /your description, converted to grams by the model/);
});

test('a wrong reference pick by the model is ignored when the name does not fit', () => {
  const e = validateEstimate({ ...food, items: [item({ name: 'grilled zucchini', match: 'ground_beef', grams: 80, kcal_per_100g: 20, protein_per_100g: 1 })] }, { portion: 'about 80 g' });
  assert.equal(e.items[0].basis, 'fdc:169292'); // zucchini by exact name, not ground beef 174033
  const f = validateEstimate({ ...food, items: [item({ name: 'plantain chips', match: 'banana', grams: 50, kcal_per_100g: 500, protein_per_100g: 2 })] }, { portion: '50 g' });
  assert.equal(f.items[0].basis, 'model');
});

test('amount resolution: typed weight beats count; count works even when the model gave 0 g; a lone weight fills a lone item, otherwise asks', () => {
  const both = validateEstimate({ ...food, items: [item({ name: 'apple', match: 'apple', count: 1, grams: 180 })] }, { portion: 'one medium apple, about 180 g' });
  assert.deepEqual([both.items[0].grams, both.items[0].gramsFrom], [180, 'you']);
  const countOnly = validateEstimate({ ...food, items: [item({ count: 1, grams: 0 })] }, { portion: 'one banana' });
  assert.deepEqual([countOnly.status, countOnly.items[0].grams, countOnly.items[0].gramsFrom], ['ok', 118, 'count']);
  const lone = validateEstimate({ ...food, items: [item({ name: 'spaghetti bolognese', match: 'other', grams: 0, kcal_per_100g: 150, protein_per_100g: 7 })] }, { portion: 'the whole plate, about 350 g' });
  assert.deepEqual([lone.status, lone.items[0].grams, lone.items[0].gramsFrom], ['ok', 350, 'you']);
  const plate = validateEstimate({ ...food, items: [
    item({ name: 'spaghetti_meat_sauce', match: 'spaghetti_meat_sauce', grams: 0, grams_from_person: false }),
    item({ name: 'cheese_pizza', match: 'cheese_pizza', grams: 0, grams_from_person: false }),
  ] }, { portion: 'the whole plate, about 350 g' });
  assert.equal(plate.status, 'needs_clarification', 'listed side foods are asked about, not silently dropped');
  assert.match(plate.question, /Is the 350 g all spaghetti meat sauce\? The estimate also lists cheese pizza/);
  const placeholderOnly = validateEstimate({ ...food, items: [
    item({ name: 'spaghetti_meat_sauce', match: 'spaghetti_meat_sauce', grams: 0, grams_from_person: false }),
    item({ name: 'other', match: 'other', grams: 0, grams_from_person: false, kcal_per_100g: 0, protein_per_100g: 0 }),
  ] }, { portion: 'the whole plate, about 350 g' });
  assert.deepEqual([placeholderOnly.status, placeholderOnly.items[0].grams, placeholderOnly.items[0].basis], ['ok', 350, 'fdc:172089']);
  const vague = validateEstimate({ ...food, items: [item({ name: 'rice', match: 'white_rice', count: 0, grams: 0 })] }, { portion: 'the whole bowl' });
  assert.equal(vague.status, 'needs_clarification');
});

test('an unreferenced food rated near 0 kcal is never shown as a 0 kcal estimate', () => {
  const e = validateEstimate({ ...food, items: [item({ name: 'sweets', match: 'other', grams: 30, kcal_per_100g: 0, protein_per_100g: 0 })] }, { portion: 'about 30 g of sweets' });
  assert.equal(e.status, 'needs_clarification');
  assert.match(e.question, /couldn’t judge the calories in sweets/);
});

test('cancellation: a queued job never reaches the provider; a running one is aborted (not reported as a timeout)', async () => {
  let started = 0;
  const v = createVision(cfg({ timeoutMs: 5000 }), {
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      started++;
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  const first = new AbortController();
  const second = new AbortController();
  const p1 = v.estimate({ jpeg, context: {}, signal: first.signal });
  const p2 = v.estimate({ jpeg, context: {}, signal: second.signal });
  second.abort(); // cancelled while waiting behind the first
  await new Promise((r) => setTimeout(r, 50));
  first.abort(); // cancelled while the provider is working
  await assert.rejects(p1, (e) => e instanceof VisionError && e.code === 'cancelled');
  await assert.rejects(p2, (e) => e instanceof VisionError && e.code === 'cancelled');
  assert.equal(started, 1, 'the queued job never called the provider');
  assert.equal(v.status().available, true, 'cancellation does not mark the provider unhealthy');
});

// Round 17 review repairs: recipe qualifiers and fat counted once.
const r17 = (items, notes = {}) => validateEstimate({ visible: 'x', is_food: true, added_fat_or_sauce_likely: false, assumptions: [], items }, notes);
const r17item = (o) => ({ count: 0, grams_from_person: true, kcal_per_100g: 150, protein_per_100g: 5, carbs_per_100g: 20, fat_role: 'not_fat', ...o });

test('regression: "jollof rice" and "rice with chicken" never use plain white rice; known foods and old guards still work', () => {
  for (const [name, k100] of [['jollof rice', 180], ['rice with chicken', 170]]) {
    const e = r17([r17item({ name, match: 'white_rice', grams: 300, kcal_per_100g: k100 })], { portion: 'about 300 g' });
    assert.deepEqual([e.status, e.items[0].basis, e.items[0].kcal], ['ok', 'model', 3 * k100], name);
    assert.ok(e.notes.some((n) => n.startsWith(`${name}: the reference for plain white rice, cooked was not used`)), name);
  }
  // Supported foods with size/serving words still use their reference.
  for (const [name, match, fdc] of [['white rice', 'white_rice', 'fdc:168878'], ['medium banana', 'banana', 'fdc:173944'], ['2 large fried eggs', 'fried_egg', 'fdc:173423'], ['spaghetti bolognese', 'spaghetti_meat_sauce', 'fdc:172089']]) {
    assert.equal(r17([r17item({ name, match, grams: 100 })], { portion: '100 g' }).items[0].basis, fdc, name);
  }
  // A wrongly keyed simple food falls back to its exact alias (never to the wrong key); pure fats only by exact name.
  assert.equal(r17([r17item({ name: 'grilled zucchini', match: 'ground_beef', grams: 100 })], { portion: '100 g' }).items[0].basis, 'fdc:169292');
  const bc = r17([r17item({ name: 'butter chicken', match: 'butter', grams: 300, kcal_per_100g: 160 })], { portion: '300 g' });
  assert.deepEqual([bc.items[0].basis, bc.items[0].kcal], ['model', 480]);
  // A prepared variant keeps its specific disclosure.
  const fr = r17([r17item({ name: 'fried rice', match: 'white_rice', grams: 200, kcal_per_100g: 170 })], { portion: '200 g' });
  assert.ok(fr.notes.some((n) => /fried rice: the reference for plain white rice, cooked was not used \(fried adds/.test(n)));
});

test('fat is counted once, for the food it belongs to; photo-only fried food unchanged; extra fat after cooking added', () => {
  const egg = r17item({ name: 'fried egg', match: 'fried_egg', grams: 46 });
  const oil = (fat_role, fat_for = []) => r17item({ name: 'sunflower oil', match: 'cooking_oil', grams: 14, kcal_per_100g: 884, protein_per_100g: 0, carbs_per_100g: 0, fat_role, fat_for });
  assert.equal(r17([egg], {}).kcal, 90, 'photo only: the USDA fried-egg row (typical frying fat included)');
  assert.equal(r17([egg, oil('added_after_cooking', ['fried egg'])], { description: 'plus 1 tbsp oil drizzled on top' }).kcal, 214, '90 + 14 g × 884/100 g');
  // Plain food + the oil it was cooked in: counted once, as its own item.
  const rice = r17item({ name: 'boiled white rice', match: 'white_rice', grams: 200, kcal_per_100g: 130 });
  const r = r17([rice, oil('cooking_fat', ['boiled white rice'])], { description: 'cooked in 1 tbsp oil' });
  assert.equal(r.kcal, 384);
  assert.ok(r.notes.includes('sunflower oil: counted once as its own item, for boiled white rice.'));
  // The rules the model is given.
  assert.match(SYSTEM_PROMPT, /Oil, butter or other fat: count it exactly once\./);
  assert.match(SYSTEM_PROMPT, /If the notes don't mention a fat, don't list cooking fat separately/);
  assert.match(SYSTEM_PROMPT, /put the exact names of the items it cooked in "fat_for", and give those items' values WITHOUT that fat/);
  assert.ok(ESTIMATE_SCHEMA.properties.items.items.required.includes('fat_for'));
});

// Round 18 (coordinator findings 9 and 10, reproduced with validateEstimate).
test('regression: a number for another component ("1 tbsp oil") never becomes the egg’s count; the egg keeps its photo amount', () => {
  const egg = (count, grams = 70) => r17item({ name: 'fried egg', match: 'fried_egg', count, grams, grams_from_person: false, kcal_per_100g: 196, protein_per_100g: 14, carbs_per_100g: 1 });
  const e = r17([egg(1)], { description: '1 tbsp oil' });
  assert.deepEqual([e.items[0].grams, e.items[0].gramsFrom], [70, 'photo'], 'not 46 g "your count × USDA portion"');
  // Counts the person actually stated for this item still work, with other numbers around.
  for (const [desc, count, grams] of [['2 eggs', 2, 92], ['two fried eggs', 2, 92], ['a fried egg and 1 tbsp oil', 1, 46], ['1 tbsp oil and two large eggs', 2, 92]]) {
    const x = r17([egg(count)], { description: desc });
    assert.deepEqual([x.items[0].grams, x.items[0].gramsFrom], [grams, 'count'], desc);
  }
  // A stated count that disagrees with the model's is not claimed as the person's count.
  assert.equal(r17([egg(2)], { description: '3 eggs' }).items[0].gramsFrom, 'photo');
  const banana = r17([r17item({ name: 'banana', match: 'banana', count: 2, grams: 210, grams_from_person: false, kcal_per_100g: 89 })], { portion: 'two bananas, 200 g of yogurt' });
  assert.deepEqual([banana.items[0].grams, banana.items[0].gramsFrom], [236, 'count']);
  const banana2 = r17([r17item({ name: 'banana', match: 'banana', count: 1, grams: 150, grams_from_person: false, kcal_per_100g: 89 })], { portion: '1 cup of milk' });
  assert.deepEqual([banana2.items[0].grams, banana2.items[0].gramsFrom], [150, 'photo']);
});

test('regression: mixed plate — the rice’s stated cooking oil is kept beside an unrelated fried egg (not dropped plate-wide)', () => {
  const egg = r17item({ name: 'fried egg', match: 'fried_egg', count: 0, grams: 70, grams_from_person: false, kcal_per_100g: 196, protein_per_100g: 14, carbs_per_100g: 1 });
  const rice = r17item({ name: 'plain cooked white rice', match: 'white_rice', grams: 150, grams_from_person: true, kcal_per_100g: 130, protein_per_100g: 3, carbs_per_100g: 28 });
  const oil = r17item({ name: 'olive oil', match: 'olive_oil', grams: 14, grams_from_person: true, kcal_per_100g: 884, protein_per_100g: 0, carbs_per_100g: 0, fat_role: 'cooking_fat', fat_for: ['plain cooked white rice'] });
  const e = r17([egg, rice, oil], { description: '150 g plain rice cooked with 14 g olive oil, beside a fried egg' });
  assert.deepEqual(e.items.map((i) => [i.name, i.basis, i.grams]), [['fried egg', 'fdc:173423', 70], ['plain cooked white rice', 'fdc:168878', 150], ['olive oil', 'fdc:171413', 14]]);
  assert.equal(e.kcal, Math.round(70 * 1.96 + 150 * 1.30 + 14 * 8.84), 'each component once: 137 + 195 + 124');
  assert.ok(e.notes.includes('olive oil: counted once as its own item, for plain cooked white rice.'));
  assert.ok(!e.notes.some((n) => /already|not added/.test(n)), 'no claim that the egg counted the rice’s oil');
});

test('regression: a known cooking-oil quantity for a fried food is used once; the generic fried reference is not stacked on it', () => {
  const oil = (fat_for) => r17item({ name: 'olive oil', match: 'olive_oil', grams: 14, kcal_per_100g: 884, protein_per_100g: 0, carbs_per_100g: 0, fat_role: 'cooking_fat', fat_for });
  // The model gives the egg without the oil, as its rules require: 150 kcal/100 g (an assumed model value, not a reference).
  const egg = r17item({ name: 'fried egg', match: 'fried_egg', grams: 70, grams_from_person: false, kcal_per_100g: 150, protein_per_100g: 13, carbs_per_100g: 1 });
  const e = r17([egg, oil(['fried egg'])], { description: 'fried egg cooked in 14 g olive oil' });
  assert.deepEqual(e.items.map((i) => [i.name, i.basis, i.kcal]), [['fried egg', 'model', 105], ['olive oil', 'fdc:171413', 124]], 'the stated 14 g once, egg without its frying fat (flagged)');
  assert.ok(e.notes.some((n) => /^fried egg: the reference for fried egg already holds a typical amount of frying fat, so the model’s values for it without that fat are used, and the olive oil you stated is counted once/.test(n)));
  // No usable link: the stated quantity is never dropped; the possible overlap is disclosed instead.
  for (const extra of [oil([]), { ...oil(['something else']) }, { ...oil([]), fat_role: 'unclear' }, { ...oil([]), fat_role: undefined, fat_for: undefined }]) {
    const u = r17([{ ...egg, kcal_per_100g: 196, protein_per_100g: 14 }, extra], { description: 'egg, 14 g olive oil' });
    assert.deepEqual(u.items.map((i) => i.basis), ['fdc:173423', 'fdc:171413'], JSON.stringify(extra.fat_role));
    assert.ok(u.notes.some((n) => /isn’t clear which food it was for\. If it was the frying fat of fried egg, a typical amount of that is already in its value/.test(n)));
  }
});

// Round 19 (coordinator finding 11): weight provenance follows the model's own flag.
test('regression: a photo-sized 150 g chicken is not "your amount" just because the person typed 150 g for the rice', () => {
  const chicken = r17item({ name: 'chicken breast', match: 'chicken_breast', grams: 150, grams_from_person: false, kcal_per_100g: 165, protein_per_100g: 31, carbs_per_100g: 0 });
  const rice = r17item({ name: 'cooked rice', match: 'white_rice', grams: 150, grams_from_person: true, kcal_per_100g: 130, protein_per_100g: 3, carbs_per_100g: 28 });
  const e = r17([chicken, rice], { description: '150 g cooked rice' });
  assert.equal(e.status, 'ok');
  assert.deepEqual(e.items.map((i) => [i.name, i.grams, i.gramsFrom]), [['chicken breast', 150, 'photo'], ['cooked rice', 150, 'you']]);
  assert.deepEqual(e.items.map((i) => i.kcal), [248, 195], 'amounts and nutrition unchanged; only the provenance label differs');
  assert.match(e.assumptions[0], /chicken breast: about 150 g, guessed from the photo/);
  // A single sizeless item still takes the one stated weight as the person's (existing fallback).
  const one = r17([r17item({ name: 'cooked rice', match: 'white_rice', grams: 0, grams_from_person: false, kcal_per_100g: 130 })], { portion: '150 g' });
  assert.deepEqual([one.items[0].grams, one.items[0].gramsFrom], [150, 'you']);
});
