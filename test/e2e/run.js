// Browser end-to-end check with project-local Playwright Chromium against an
// isolated test server (synthetic accounts, throwaway runtime/test store, mock
// push transport). Writes phone-width screenshots to docs/screenshots/.
//   PLAYWRIGHT_BROWSERS_PATH=.cache/ms-playwright npm run test:e2e
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import { startServer, testDir } from '../helpers.js';
import { loadConfig } from '../../server/config.js';
import { openDatabase } from '../../server/db.js';
import { hostedBudget } from '../../server/app.js';
import { createVision } from '../../server/vision.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = path.join(ROOT, 'docs', 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
function check(name, fn) {
  return fn().then(
    (detail) => results.push({ name, ok: true, detail: detail ?? '' }),
    (err) => results.push({ name, ok: false, detail: err.message.split('\n')[0] }),
  );
}

// GT_E2E_LIVE_VISION=1 also drives a real estimate through the project-local
// vision server (public sample image only); otherwise vision is disabled.
const LIVE = process.env.GT_E2E_LIVE_VISION === '1';
const SAMPLE = path.join(ROOT, 'runtime/test/vision-eval/banana.jpg'); // public Commons photo (scripts/fetch-eval-photos.js)
const visionEnv = LIVE ? {
  GT_VISION_PROVIDER: 'openai-compatible', GT_VISION_BASE_URL: 'http://127.0.0.1:3018/v1', GT_VISION_MODEL: 'gym-local-vision',
  GT_VISION_API_KEY_FILE: 'runtime/vision/api-key', GT_VISION_TIMEOUT_MS: '180000', GT_VISION_TYPICAL_SECONDS: '40', GT_VISION_LABEL: 'on-server Qwen3-VL 2B',
} : {};
let srv = await startServer({ env: { GT_TRUST_PROXY: '0', ...visionEnv }, startBackground: true });
const base = srv.origin;
const localOrigins = new Set([base]);
const browser = await chromium.launch();
const externalRequests = [];
const consoleErrors = [];

async function phone(width, height = 844) {
  const ctx = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36',
    timezoneId: 'Europe/London',
  });
  // Count permission prompts so we can prove none happen without a tap.
  await ctx.addInitScript(() => {
    window.__permissionRequests = 0;
    if (window.Notification) {
      const orig = Notification.requestPermission.bind(Notification);
      Notification.requestPermission = (...a) => {
        window.__permissionRequests++;
        return orig(...a);
      };
    }
    // Camera access: only a tapped file input may open it; getUserMedia is never used.
    window.__cameraRequests = 0;
    if (navigator.mediaDevices?.getUserMedia) {
      const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (...a) => {
        window.__cameraRequests++;
        return gum(...a);
      };
    }
  });
  const page = await ctx.newPage();
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (!['http:', 'https:'].includes(u.protocol)) return;
    if (!localOrigins.has(u.origin)) externalRequests.push(r.url());
  });
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`${width}px: ${m.text()}`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`${width}px pageerror: ${e.message}`));
  return { ctx, page };
}

async function shot(page, name) {
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false });
}

async function noOverflow(page) {
  const { sw, iw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  assert.ok(sw <= iw, `horizontal overflow: scrollWidth ${sw} > ${iw}`);
}

async function axe(page, label) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serious = r.violations.filter((v) => ['serious', 'critical'].includes(v.impact));
  assert.equal(serious.length, 0, `${label}: ${serious.map((v) => `${v.id} (${v.nodes.length})`).join(', ')}`);
  return `${label}: ${r.violations.length} minor/moderate, 0 serious/critical`;
}

async function register(page, handle) {
  await page.goto(base + '/');
  await page.getByRole('button', { name: 'Create account' }).first().click();
  await page.getByLabel('Username').fill(handle);
  await page.getByLabel('Password').fill('synthetic-password-1');
  await page.locator('form button[type=submit]').click();
  await page.waitForURL(/#\/onboarding/);
}

const syntheticMeal = await sharp({ create: { width: 1200, height: 900, channels: 3, background: { r: 210, g: 170, b: 120 } } })
  .composite([{ input: Buffer.from('<svg width="1200" height="900"><circle cx="600" cy="450" r="300" fill="#f4efe6"/><circle cx="560" cy="420" r="120" fill="#c9893f"/><circle cx="680" cy="500" r="90" fill="#6b8f3a"/></svg>') }])
  .jpeg().withMetadata({ orientation: 6 }).toBuffer();
const mealFile = path.join(srv.dir, 'synthetic-meal.jpg');
fs.writeFileSync(mealFile, syntheticMeal);

const A = await phone(390);
const B = await phone(360, 780);
let inviteUrl;

try {
  // ---------- Account A: estimate path ----------
  await check('A registers and is sent to onboarding', async () => {
    await register(A.page, 'synthetic_ada');
    await shot(A.page, '390-onboarding-1');
    return axe(A.page, 'onboarding step 1');
  });

  await check('A onboarding estimate: 25y/175cm/70kg/low/+5/gain → 2540–2740 kcal, 112 g', async () => {
    const p = A.page;
    await p.getByLabel('What should we call you?').fill('Synthetic Ada');
    await p.getByRole('button', { name: 'Gain weight / build muscle' }).click();
    await p.getByRole('button', { name: 'Continue' }).click();
    await p.getByLabel('Age').fill('25');
    await p.getByLabel('Height').fill('175');
    await p.getByLabel('Current weight').fill('70');
    await p.getByRole('button', { name: /Mostly sitting/ }).click();
    await p.getByRole('button', { name: /^\+5/ }).click();
    await shot(p, '390-onboarding-2');
    await p.getByRole('button', { name: 'Calculate a starting range' }).click();
    await p.getByLabel('Calories from').waitFor();
    assert.equal(await p.getByLabel('Calories from').inputValue(), '2540');
    assert.equal(await p.getByLabel('to', { exact: true }).inputValue(), '2740');
    assert.equal(await p.getByLabel('Protein each day').inputValue(), '112');
    await shot(p, '390-onboarding-3');
    const a11y = await axe(p, 'onboarding targets');
    await p.getByRole('button', { name: 'Save and start' }).click();
    await p.waitForURL(/#\/log$/);
    return a11y;
  });

  for (const w of [360, 390, 430]) {
    await check(`Signed-in start at ${w}px is Log: photo action dominant, nothing opened without a tap`, async () => {
      await A.page.setViewportSize({ width: w, height: 844 });
      await A.page.goto(base + '/');
      await A.page.waitForURL(/#\/log$/);
      const cap = A.page.getByRole('button', { name: 'Photograph food' });
      await cap.waitFor();
      const box = await cap.boundingBox();
      assert.ok(box.height >= 64 && box.width >= w - 48 && box.y < 200, `capture ${box.width}×${box.height} at y=${box.y}`);
      await A.page.getByLabel('What did you eat?').waitFor();
      assert.equal(await A.page.getByLabel('Amount you ate (optional)').isVisible(), false, 'single short form: extras folded away');
      assert.equal(await A.page.locator('.nav a[aria-current="page"]').innerText(), 'Log');
      for (const tab of ['Today', 'Trends', 'Settings']) await A.page.locator('.nav').getByRole('link', { name: tab }).waitFor();
      const opened = await A.page.evaluate(() => ({ cam: window.__cameraRequests, perm: window.__permissionRequests, files: document.querySelectorAll('input[type=file]').length, focus: document.activeElement?.tagName }));
      assert.deepEqual(opened, { cam: 0, perm: 0, files: 0, focus: 'H1' }, 'no camera, file picker, permission prompt or keyboard on load');
      for (const b of await A.page.locator('button:visible, a.btn:visible, .nav a').all()) {
        const bb = await b.boundingBox();
        if (bb) assert.ok(bb.height >= 40, `small tap target ${await b.innerText()} ${bb.height}`);
      }
      await noOverflow(A.page);
      await shot(A.page, `${w}-log-start`);
      return `capture ${Math.round(box.width)}×${Math.round(box.height)} at y=${Math.round(box.y)}; ${JSON.stringify(opened)}`;
    });
  }
  await check('Log start a11y (axe)', () => axe(A.page, 'log start'));

  for (const w of [360, 390, 430]) {
    await check(`Today at ${w}px: capture action dominant, no horizontal overflow`, async () => {
      await A.page.setViewportSize({ width: w, height: 844 });
      await A.page.goto(base + '/#/today');
      const cap = A.page.getByRole('button', { name: 'Photograph food' });
      await cap.waitFor();
      const box = await cap.boundingBox();
      assert.ok(box.height >= 64, `capture height ${box.height}`);
      assert.ok(box.y + box.height < 400, `capture below fold region (${box.y})`);
      assert.ok(box.width >= w - 48, `capture width ${box.width}`);
      for (const b of await A.page.locator('button:visible, a.btn:visible, .nav a').all()) {
        const bb = await b.boundingBox();
        if (bb) assert.ok(bb.height >= 40, `small tap target ${await b.innerText()} ${bb.height}`);
      }
      await noOverflow(A.page);
      await shot(A.page, `${w}-today-empty`);
      return `capture ${Math.round(box.width)}×${Math.round(box.height)} at y=${Math.round(box.y)}`;
    });
  }
  await A.page.setViewportSize({ width: 390, height: 844 });

  await check('Today a11y (axe)', () => axe(A.page, 'today'));

  await check('A logs a manual meal; totals update only after server confirms', async () => {
    const p = A.page;
    await p.getByRole('link', { name: 'Enter manually' }).click();
    await p.waitForURL(/#\/log/);
    await p.getByLabel('What did you eat?').fill('Synthetic oats');
    await p.getByText(/amount, day or time/).click();
    await p.getByLabel('Amount you ate (optional)').fill('1 bowl');
    await p.getByLabel('Calories').fill('650');
    await p.getByLabel('Protein').fill('30');
    await p.getByLabel('Carbs (optional)').fill('80');
    await shot(p, '390-log-manual');
    const a11y = await axe(p, 'log manual');
    await p.getByRole('button', { name: 'Log meal' }).click();
    await p.waitForURL(/#\/today/);
    await p.getByText('Synthetic oats').waitFor();
    const big = await p.locator('.big').first().innerText();
    assert.match(big, /650/);
    return a11y;
  });

  await check(`A photo flow: EXIF-rotated JPEG uploads, ${LIVE ? 'estimate offered but not required' : 'vision disabled state shown'}, manual confirm`, async () => {
    const p = A.page;
    const chooser = p.waitForEvent('filechooser');
    await p.getByRole('button', { name: 'Choose photo' }).click();
    await (await chooser).setFiles(mealFile);
    await p.waitForURL(/#\/log/);
    if (LIVE) await p.getByRole('button', { name: 'Estimate from photo' }).waitFor();
    else await p.getByText('Photo estimates aren’t set up yet').waitFor();
    await p.getByLabel('What did you eat?').fill('Synthetic rice bowl');
    await p.getByLabel('Calories').fill('1950');
    await p.getByLabel('Protein').fill('90');
    await shot(p, '390-log-photo');
    await p.getByRole('button', { name: 'Log meal' }).click();
    await p.waitForURL(/#\/today/);
    await p.getByText('Synthetic rice bowl').waitFor();
    const toast = await p.locator('#toast').innerText();
    const src = await p.locator('.meal-list img.thumb').first().getAttribute('src');
    const dims = await p.evaluate(async (u) => {
      const r = await fetch(u);
      const b = await createImageBitmap(await r.blob());
      return { w: b.width, h: b.height, cc: r.headers.get('cache-control') };
    }, src);
    assert.ok(dims.h > dims.w, `orientation not applied: ${dims.w}x${dims.h}`);
    assert.match(dims.cc, /no-store/);
    await shot(p, '390-today-logged');
    return `celebration toast: "${toast}"; stored photo ${dims.w}×${dims.h} (portrait after EXIF rotate), ${dims.cc}`;
  });

  await check('Carbs on Today: known subtotal, the meal without carbs is unknown, remaining is only an upper bound', async () => {
    const p = A.page;
    // Goal from A's own targets: (0.7 × 2640 − 4 × 112) / 4 = 350 g. Oats 80 g known; the photo meal has none.
    const block = p.locator('.totals').getByText('Carbs', { exact: true }).locator('xpath=../..');
    await block.getByText('At most 270 g left — 1 meal has no carb value').waitFor();
    const text = await block.innerText();
    assert.match(text, /80\s*\/ 350 g/);
    assert.match(text, /1 without carbs/);
    assert.ok(!/NaN|undefined/.test(text));
    await p.getByText('Synthetic oats').locator('xpath=..').getByText(/80 g carbs/).waitFor();
    await block.scrollIntoViewIfNeeded();
    await shot(p, '390-today-carbs');
    return `"${text.replace(/\s+/g, ' ').slice(0, 120)}"; ${await axe(p, 'today carbs')}`;
  });

  if (LIVE) {
    await check('LIVE vision in browser: real on-server estimate fills editable fields; confirm logs it', async () => {
      const p = A.page;
      const chooser = p.waitForEvent('filechooser');
      await p.getByRole('button', { name: 'Choose photo' }).click();
      await (await chooser).setFiles(SAMPLE);
      await p.waitForURL(/#\/log/);
      await p.getByLabel('How much did you eat?').fill('one banana');
      const t = Date.now();
      await p.getByRole('button', { name: 'Estimate from photo' }).click();
      await p.getByText(/Estimating… \d+ s/).waitFor();
      await p.screenshot({ path: path.join(SHOTS, '390-log-estimating.png') });
      await p.locator('.estimate').waitFor({ timeout: 200_000 });
      const secs = ((Date.now() - t) / 1000).toFixed(1);
      assert.equal(await p.getByRole('button', { name: /Stop waiting/ }).count(), 0, 'stop button must hide once the estimate arrives');
      const kcalVal = await p.getByLabel('Calories').inputValue();
      assert.equal(kcalVal, '105', '1 × USDA medium banana (118 g) × 89 kcal/100 g');
      await p.locator('.estimate').scrollIntoViewIfNeeded();
      await shot(p, '390-log-estimate');
      const a11y = await axe(p, 'log estimate');
      await p.getByRole('button', { name: 'Log meal' }).click();
      await p.waitForURL(/#\/today/);
      return `estimate shown after ${secs}s, calories prefilled ${kcalVal}; ${a11y}`;
    });
  }

  await check('A edits a meal and totals follow', async () => {
    const p = A.page;
    const before = Number((await p.locator('.big').first().innerText()).replace(/[^0-9]/g, ''));
    await p.getByRole('link', { name: /Synthetic oats/ }).click();
    await p.waitForURL(/#\/meal\//);
    await p.getByLabel('Calories').fill('600');
    await shot(p, '390-edit-meal');
    await p.getByRole('button', { name: 'Save changes' }).click();
    await p.waitForURL(/#\/today/);
    const expected = (before - 50).toLocaleString('en-US');
    await p.waitForFunction((x) => document.querySelector('.big')?.textContent.includes(x), expected);
    return `total went from ${before.toLocaleString('en-US')} to ${expected} kcal after editing 650 → 600`;
  });

  await check('Trends: renders gaps vs logged, no overflow at 360px, axe', async () => {
    const p = A.page;
    await p.setViewportSize({ width: 360, height: 780 });
    await p.goto(base + '/#/trends');
    await p.getByRole('heading', { name: 'Calories' }).waitFor();
    const gaps = await p.locator('.chart-plot').first().locator('.gap').count();
    const bars = await p.locator('.chart-plot').first().locator('.bar').count();
    assert.equal(bars, 1);
    assert.equal(gaps, 6);
    await noOverflow(p);
    await shot(p, '360-trends');
    await p.getByRole('button', { name: 'Last 28 days' }).click();
    await p.waitForFunction(() => document.querySelectorAll('.chart-plot')[0]?.querySelectorAll('.col').length === 28);
    await noOverflow(p);
    const a11y = await axe(p, 'trends');
    await p.setViewportSize({ width: 390, height: 844 });
    return `7-day: ${bars} bar, ${gaps} gap markers; ${a11y}`;
  });

  await check('Settings renders, notification enable is button-only (no auto prompt), axe', async () => {
    const p = A.page;
    await p.goto(base + '/#/settings');
    await p.getByRole('heading', { name: 'Notifications' }).waitFor();
    assert.equal(await p.evaluate(() => window.__permissionRequests), 0, 'permission requested without a tap');
    await noOverflow(p);
    await shot(p, '390-settings');
    return axe(p, 'settings');
  });

  await check('Settings: automatic carb goal with basis; own number saved as manual, blank refused, reset to automatic', async () => {
    const p = A.page;
    await p.goto(base + '/#/settings/targets');
    await p.getByText('350 g/day').waitFor();
    await p.getByText(/^Automatic:/).waitFor();
    const goal = p.getByLabel('Your own carb goal (g/day)');
    await goal.fill('');
    await p.getByRole('button', { name: 'Save', exact: true }).click();
    await p.getByRole('alert').filter({ hasText: 'Enter a carbohydrate target in grams.' }).waitFor();
    await goal.fill('300');
    await p.getByRole('button', { name: 'Save', exact: true }).click();
    await p.getByText('300 g/day').waitFor();
    await p.getByText(/^Set by you\./).waitFor();
    await noOverflow(p);
    await shot(p, '390-settings-carbs');
    const a11y = await axe(p, 'settings carbs');
    await p.goto(base + '/#/today');
    await p.locator('.totals').getByText(/\/ 300 g/).waitFor();
    await p.goto(base + '/#/settings/targets');
    await p.getByRole('button', { name: 'Use the automatic goal' }).click();
    await p.getByText('350 g/day').waitFor();
    return a11y;
  });

  // ---------- Account B: manual-targets path, invite & live sharing ----------
  await check('B registers with manual targets (no physiology inputs)', async () => {
    const p = B.page;
    await register(p, 'synthetic_ben');
    await p.getByLabel('What should we call you?').fill('Synthetic Ben');
    await p.getByRole('button', { name: 'Lose weight' }).click();
    await p.getByRole('button', { name: 'Continue' }).click();
    await p.getByRole('button', { name: /Skip/ }).click();
    await p.getByLabel('Calories from').fill('1900');
    await p.getByLabel('to', { exact: true }).fill('2100');
    await p.getByLabel('Protein each day').fill('120');
    await shot(p, '360-onboarding-manual');
    await p.getByRole('button', { name: 'Save and start' }).click();
    await p.waitForURL(/#\/log$/);
  });

  await check('A creates an invite link; B redeems it', async () => {
    const p = A.page;
    await p.goto(base + '/#/settings/buddies');
    await p.getByRole('button', { name: 'Create invite link' }).click();
    inviteUrl = (await p.locator('.link-box').innerText()).trim();
    assert.match(inviteUrl, /#\/invite\/[A-Za-z0-9_-]{20,}/);
    await B.page.goto(inviteUrl);
    await B.page.getByRole('button', { name: 'Accept invite' }).click();
    await B.page.waitForURL(/#\/settings\/buddies/);
    await B.page.getByText('Synthetic Ada', { exact: true }).first().waitFor();
    return 'linked';
  });

  await check('Reusing the same invite fails cleanly', async () => {
    await B.page.goto(inviteUrl);
    await B.page.getByRole('button', { name: 'Accept invite' }).click();
    await B.page.getByRole('alert').filter({ hasText: /no longer|isn’t valid|already/ }).waitFor();
  });

  await check('New link shares nothing by default (A sees "not sharing")', async () => {
    await A.page.goto(base + '/#/today');
    await A.page.getByText('Not sharing anything with you yet').waitFor();
  });

  let t0;
  await check('B turns on totals; A sees them live within the polling interval', async () => {
    await B.page.goto(base + '/#/settings/buddies');
    await B.page.getByRole('switch', { name: 'Daily totals & milestones' }).click();
    t0 = Date.now();
    await A.page.getByText('Nothing logged yet', { exact: true }).waitFor({ timeout: 15000 });
    return `visible after ${((Date.now() - t0) / 1000).toFixed(1)}s`;
  });

  await check('B logs a meal; A sees new total live; then B deletes it and A sees the correction', async () => {
    const p = B.page;
    await p.goto(base + '/#/log');
    await p.getByLabel('What did you eat?').fill('Synthetic soup');
    await p.getByLabel('Calories').fill('420');
    await p.getByLabel('Protein').fill('25');
    await p.getByRole('button', { name: 'Log meal' }).click();
    await p.waitForURL(/#\/today/);
    let t = Date.now();
    await A.page.getByText('420 kcal · 25 g protein').waitFor({ timeout: 15000 });
    const add = (Date.now() - t) / 1000;
    await A.page.screenshot({ path: path.join(SHOTS, '390-today-buddy.png') });
    await p.getByRole('link', { name: /Synthetic soup/ }).click();
    await p.getByRole('button', { name: 'Delete meal' }).click();
    await p.getByRole('button', { name: 'Tap again to delete' }).click();
    await p.waitForURL(/#\/today/);
    t = Date.now();
    await A.page.getByText('Nothing logged yet', { exact: true }).waitFor({ timeout: 15000 });
    return `add seen after ${add.toFixed(1)}s, delete seen after ${((Date.now() - t) / 1000).toFixed(1)}s`;
  });

  await check('Buddy view at 360/430px shows only shared fields, no target leak', async () => {
    const link = await A.page.locator('a.buddy-card').getAttribute('href');
    await A.page.setViewportSize({ width: 430, height: 932 });
    await A.page.goto(base + '/' + link);
    await A.page.getByText('Their day').waitFor();
    const text = await A.page.locator('main').innerText();
    assert.ok(!/Target range|1,900|2,100|120 g/.test(text), 'target leaked');
    await noOverflow(A.page);
    await shot(A.page, '430-buddy');
    const a11y = await axe(A.page, 'buddy');
    await A.page.setViewportSize({ width: 390, height: 844 });
    return a11y;
  });

  await check('B revokes sharing; A loses access on next poll', async () => {
    await B.page.goto(base + '/#/settings/buddies');
    await B.page.getByRole('switch', { name: 'Daily totals & milestones' }).click();
    await A.page.goto(base + '/#/today');
    await A.page.getByText('Not sharing anything with you yet').waitFor({ timeout: 15000 });
  });

  await check('Offline: banner shown, save fails visibly, nothing logged, retry after reconnect logs once', async () => {
    const p = B.page;
    await p.goto(base + '/#/log');
    await p.getByLabel('What did you eat?').fill('Synthetic offline snack');
    await p.getByLabel('Calories').fill('150');
    await p.getByLabel('Protein').fill('5');
    await B.ctx.setOffline(true);
    await p.locator('#banner').filter({ hasText: 'offline' }).waitFor();
    await p.getByRole('button', { name: 'Log meal' }).click();
    const err = p.getByRole('alert').filter({ hasText: /Not saved/ });
    await err.waitFor();
    const msg = await err.innerText();
    assert.match(p.url(), /#\/log/, 'stays on the form');
    await shot(p, '360-offline-not-saved');
    await B.ctx.setOffline(false);
    await p.getByRole('button', { name: 'Log meal' }).click();
    await p.waitForURL(/#\/today/);
    await p.getByText('Synthetic offline snack').waitFor();
    const count = await p.evaluate(async () => (await (await fetch('/api/day')).json()).meals.filter((m) => m.name === 'Synthetic offline snack').length);
    assert.equal(count, 1);
    return `offline message: "${msg}"; after reconnect the same request logged exactly once`;
  });

  await check('Server restart: the open phone keeps its session and sees the same data', async () => {
    const { dir, port } = srv;
    await srv.close({ keep: true });
    srv = await startServer({ dir, port, env: { GT_TRUST_PROXY: '0', ...visionEnv }, startBackground: true });
    await A.page.goto(base + '/#/today');
    await A.page.reload();
    await A.page.getByText('Synthetic rice bowl').waitFor();
    const big = await A.page.locator('.big').first().innerText();
    await B.page.goto(base + '/#/today');
    await B.page.getByRole('button', { name: 'Photograph food' }).waitFor();
    return `same port ${port}, A total ${big.replace(/\s+/g, ' ')} after restart, B still signed in`;
  });

  await check('Enable notifications never claims success it did not get', async () => {
    const p = A.page;
    await A.ctx.grantPermissions(['notifications'], { origin: base });
    await p.goto(base + '/#/settings/notifications');
    await p.getByRole('heading', { name: 'Notifications' }).waitFor();
    await p.waitForTimeout(500);
    const section = p.locator('#notifications');
    const enable = p.getByRole('button', { name: 'Enable notifications' });
    let detail;
    if (await enable.count()) {
      await enable.click();
      await p.waitForFunction(() => document.getElementById('toast').classList.contains('show'), null, { timeout: 15000 });
      detail = `clicked Enable → "${await p.locator('#toast').innerText()}"`;
    } else {
      detail = `no Enable button; guidance shown: "${(await section.innerText()).split('\n').slice(1, 3).join(' ')}"`;
    }
    assert.equal(await p.getByText('On for this device.').count(), 0, 'must not claim notifications are on');
    const rows = await p.evaluate(async () => (await fetch('/api/notifications')).json());
    assert.equal(rows.devices, 0);
    await shot(p, '390-settings-notifications');
    return `headless Chromium: ${detail}; no subscription stored`;
  });

  await check('Service worker caches only the public shell (no /api/ or photos)', async () => {
    const p = A.page;
    await p.goto(base + '/#/today');
    await p.evaluate(() => navigator.serviceWorker.ready);
    await p.reload();
    await p.getByRole('button', { name: 'Photograph food' }).waitFor();
    const keys = await p.evaluate(async () => {
      const out = [];
      for (const name of await caches.keys()) for (const r of await (await caches.open(name)).keys()) out.push(new URL(r.url).pathname);
      return out;
    });
    assert.ok(keys.length > 5, 'shell not cached');
    assert.ok(!keys.some((k) => k.startsWith('/api/')), `api cached: ${keys}`);
    return `${keys.length} shell entries cached, none under /api/`;
  });

  await check('Sign out clears the account: protected routes need sign-in and no private data remains', async () => {
    const p = A.page;
    await p.goto(base + '/#/settings');
    await p.getByRole('button', { name: 'Sign out' }).click();
    await p.waitForURL(/#\/welcome/);
    await p.goto(base + '/#/trends');
    await p.waitForURL(/#\/welcome/);
    const text = await p.locator('body').innerText();
    assert.ok(!/Synthetic oats|Synthetic Ada|2,550/.test(text));
    const api = await p.evaluate(async () => (await fetch('/api/day')).status);
    assert.equal(api, 401);
  });

  await check('Signed-out notification/deep link returns to its destination after sign-in', async () => {
    const p = A.page;
    await p.goto(base + '/#/trends');
    await p.waitForURL(/#\/welcome/);
    await p.getByLabel('Username').fill('synthetic_ada');
    await p.getByLabel('Password').fill('synthetic-password-1');
    await p.locator('form button[type=submit]').click();
    await p.waitForURL(/#\/trends/);
  });

  await check('Sign-in page a11y and 360px layout', async () => {
    const ctx = await browser.newContext({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    await p.goto(base + '/');
    await p.getByRole('button', { name: 'Sign in' }).last().waitFor();
    await noOverflow(p);
    await shot(p, '360-welcome');
    const r = await axe(p, 'welcome');
    await ctx.close();
    return r;
  });

  await check('Dark mode render (prefers-color-scheme)', async () => {
    await A.page.emulateMedia({ colorScheme: 'dark' });
    await A.page.goto(base + '/#/today');
    await A.page.getByText('Synthetic rice bowl').waitFor();
    await shot(A.page, '390-today-dark');
    const r = await axe(A.page, 'today dark');
    await A.page.emulateMedia({ colorScheme: 'light' });
    return r;
  });

  await check('Reduced motion disables transitions', async () => {
    await A.page.emulateMedia({ reducedMotion: 'reduce' });
    const d = await A.page.evaluate(() => getComputedStyle(document.querySelector('.capture')).transitionDuration);
    assert.match(d, /^0s/);
  });

  // ---------- Photo + optional description (release model config, FAKE provider, offline) ----------
  // The real hosted adapter, app budget and routes; only the provider is faked
  // (it treats an oil mentioned in the description as its own item, as the
  // real model is asked to). No network and no paid call.
  process.env.GT_E2E_FAKE_KEY = 'sk-fake-e2e-photo-text-000000';
  const ptEnv = { GT_VISION_PROVIDER: 'openai', GT_VISION_BASE_URL: 'https://api.example.invalid/v1', GT_VISION_MODEL: 'gpt-6.1-sol',
    GT_VISION_API_KEY_ENV: 'GT_E2E_FAKE_KEY', GT_VISION_TIMEOUT_MS: '5000', GT_VISION_LABEL: 'OpenAI gpt-6.1-sol', GT_VISION_DAILY_BUDGET_USD: '1.00', GT_VISION_PER_USER_DAILY: '10' };
  const fakeModel = async (url, init) => {
    const body = JSON.parse(init.body);
    const m = body.messages[1].content[0].text.match(/<person_notes>(.*)<\/person_notes>/);
    const notes = m ? JSON.parse(m[1]) : {};
    await new Promise((r) => setTimeout(r, 400));
    const items = [
      { name: 'fried egg', match: 'fried_egg', count: 1, grams: 46, grams_from_person: false, kcal_per_100g: 196, protein_per_100g: 14, carbs_per_100g: 1, fat_role: 'not_fat' },
      { name: 'french fries', match: 'french_fries', count: 0, grams: 120, grams_from_person: false, kcal_per_100g: 312, protein_per_100g: 3, carbs_per_100g: 41, fat_role: 'not_fat' },
    ];
    const d = notes.description || '';
    const role = /after cooking|drizzl|on top|extra/i.test(d) ? 'added_after_cooking' : /fried in|cooked in|saut/i.test(d) ? 'cooking_fat' : 'unclear';
    if (/oil/i.test(d)) items.push({ name: 'sunflower oil', match: 'cooking_oil', count: 0, grams: 14, grams_from_person: true, kcal_per_100g: 884, protein_per_100g: 0, carbs_per_100g: 0, fat_role: role });
    const content = { visible: 'a fried egg with fries on a plate', is_food: true, added_fat_or_sauce_likely: !notes.description, items,
      assumptions: notes.description ? ['extra oil amount taken from your description'] : ['portion judged from plate size', 'cooking fat not visible'] };
    return new Response(JSON.stringify({ model: 'gpt-6.1-sol', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }],
      usage: { prompt_tokens: 2400, completion_tokens: 900 } }), { status: 200 });
  };
  const ptDir = testDir();
  const ptDb = openDatabase(path.join(ptDir, 'app.sqlite'));
  const ptVision = loadConfig(ptEnv).vision;
  const pt = await startServer({ env: ptEnv, dir: ptDir, db: ptDb, vision: createVision({ vision: ptVision }, { budget: hostedBudget(ptDb, ptVision), fetchImpl: fakeModel }) });
  localOrigins.add(pt.origin);
  const T = await phone(390);
  try {
    await check('Photo + description: optional text box with the photo, estimate uses it, stale notes flagged, re-estimate, edit, log', async () => {
      const p = T.page;
      await p.goto(pt.origin + '/');
      await p.getByRole('button', { name: 'Create account' }).first().click();
      await p.getByLabel('Username').fill('synthetic_textmeal');
      await p.getByLabel('Password').fill('synthetic-password-1');
      await p.locator('form button[type=submit]').click();
      await p.waitForURL(/#\/onboarding/);
      await p.getByLabel('What should we call you?').fill('Synthetic Text');
      await p.getByRole('button', { name: 'Maintain' }).click();
      await p.getByRole('button', { name: 'Continue' }).click();
      await p.getByRole('button', { name: /Skip/ }).click();
      await p.getByLabel('Calories from').fill('2000');
      await p.getByLabel('to', { exact: true }).fill('2200');
      await p.getByLabel('Protein each day').fill('110');
      await p.getByRole('button', { name: 'Save and start' }).click();
      await p.waitForURL(/#\/log$/);
      // Photo only first: the description is optional.
      const [chooser] = await Promise.all([p.waitForEvent('filechooser'), p.getByRole('button', { name: 'Choose photo' }).click()]);
      await chooser.setFiles(mealFile);
      const describe = p.getByLabel('Describe the food (optional)');
      await describe.waitFor();
      await p.getByRole('button', { name: 'Estimate from photo', exact: true }).click();
      await p.locator('.estimate').getByText('Least certain:').waitFor();
      const photoOnly = Number(await p.getByLabel('Calories').inputValue());
      assert.ok(photoOnly > 0);
      assert.match(await p.locator('.estimate').innerText(), /Estimated by gpt-6\.1-sol .*from your photo;/s);
      // Adding a description marks the shown estimate as stale until re-estimated.
      // Explicitly EXTRA oil after cooking (the fried references already include frying fat).
      await describe.fill('Fried egg and fries, plus about 1 tbsp of sunflower oil drizzled on top after cooking.');
      await p.getByText('You changed your notes since this estimate.').waitFor();
      await p.getByRole('button', { name: 'Estimate again' }).click();
      await p.locator('.est-items strong', { hasText: 'sunflower oil' }).waitFor();
      await p.getByText('You changed your notes since this estimate.').waitFor({ state: 'hidden' });
      const withText = Number(await p.getByLabel('Calories').inputValue());
      assert.equal(withText - photoOnly, 124, 'the extra tablespoon of oil added after cooking: 14 g × 884 kcal/100 g (USDA)');
      const card = await p.locator('.estimate').innerText();
      assert.match(card, /photo and description/);
      assert.match(card, /extra oil amount taken from your description/);
      assert.match(card, /can’t measure amounts or hidden oil/);
      await noOverflow(p);
      await p.locator('.estimate').scrollIntoViewIfNeeded();
      await shot(p, '390-log-photo-text');
      const a11y = await axe(p, 'log photo + text');
      // Correct before saving: the edited numbers are what gets logged.
      await p.getByLabel('Calories').fill(String(withText - 30));
      await p.getByLabel('Carbs (optional)').fill('52');
      await p.getByRole('button', { name: 'Log meal' }).click();
      await p.waitForURL(/#\/today/);
      const meal = await p.evaluate(async () => (await (await fetch('/api/day')).json()).meals[0]);
      assert.deepEqual([meal.kcal, meal.carbsG, meal.source, meal.estimate.model, meal.estimate.basedOn.description],
        [withText - 30, 52, 'photo_estimate', 'gpt-6.1-sol', 'Fried egg and fries, plus about 1 tbsp of sunflower oil drizzled on top after cooking.']);
      return `photo only ${photoOnly} kcal → with extra oil after cooking ${withText} kcal; logged edited ${withText - 30} kcal / 52 g carbs; ${a11y}`;
    });

    await check('Photo + description at 360 px: a 500-character description fits, is kept while estimating, no overflow', async () => {
      const p = T.page;
      await p.setViewportSize({ width: 360, height: 780 });
      await p.goto(pt.origin + '/#/today');
      await p.goto(pt.origin + '/#/log');
      await p.getByRole('button', { name: 'Choose photo' }).waitFor();
      const [chooser] = await Promise.all([p.waitForEvent('filechooser'), p.getByRole('button', { name: 'Choose photo' }).click()]);
      await chooser.setFiles(mealFile);
      const describe = p.getByLabel('Describe the food (optional)');
      await describe.waitFor();
      const long = 'Rice with stew and fried plantain, cooked in palm oil. '.repeat(10).slice(0, 500);
      await describe.fill(long + ' extra text beyond the limit');
      assert.equal((await describe.inputValue()).length, 500, 'the box itself stops at 500 characters');
      await p.getByRole('button', { name: 'Estimate from photo and description' }).click();
      await p.locator('.estimate').waitFor();
      assert.equal((await describe.inputValue()).length, 500, 'kept after the result arrived');
      await noOverflow(p);
      await shot(p, '360-log-photo-text');
      await p.getByRole('button', { name: 'Discard' }).click();
      return 'ok';
    });
    await check('Older backend still running (drafts without description support): the box is not offered, so typed text can’t be silently ignored', async () => {
      const p = T.page;
      await p.setViewportSize({ width: 390, height: 844 });
      await p.goto(pt.origin + '/#/today');
      await p.goto(pt.origin + '/#/log');
      await p.getByRole('button', { name: 'Choose photo' }).waitFor();
      // Simulate the pre-round-16 server: its draft context has no description field.
      await p.route('**/api/drafts', async (route) => {
        const res = await route.fetch();
        const j = await res.json();
        if (j?.draft?.context) delete j.draft.context.description;
        await route.fulfill({ response: res, json: j });
      });
      const [chooser] = await Promise.all([p.waitForEvent('filechooser'), p.getByRole('button', { name: 'Choose photo' }).click()]);
      await chooser.setFiles(mealFile);
      await p.getByRole('button', { name: 'Estimate from photo', exact: true }).waitFor();
      assert.equal(await p.getByLabel('Describe the food (optional)').count(), 0);
      await p.unroute('**/api/drafts');
      await p.getByRole('button', { name: 'Discard' }).click();
      return 'description box hidden; photo-only estimate offered';
    });
  } finally {
    await T.ctx.close();
    await pt.close();
    ptDb.close();
  }

  await check('No requests to any external origin', async () => {
    assert.deepEqual(externalRequests, []);
  });
  await check('No console errors or CSP violations', async () => {
    const relevant = consoleErrors.filter((e) => !/Failed to load resource: (the server responded with a status of (401|404|409|410)|net::ERR_INTERNET_DISCONNECTED)/.test(e));
    assert.equal(relevant.length, 0, relevant.join(' | '));
    return `${consoleErrors.length - relevant.length} expected 4xx/offline resource logs ignored`;
  });
} finally {
  await browser.close();
  await srv.close();
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
}
console.log(`\n${results.length - failed}/${results.length} browser checks passed`);
process.exit(failed ? 1 : 0);
