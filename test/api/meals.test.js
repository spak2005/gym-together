// Drafts, the consumed-meal ledger, photos, vision states and persistence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { Client, rid, signUp, startServer } from '../helpers.js';

const day = (c) => c.get('/api/day').then((r) => r.body);

async function jpegWithOrientation() {
  // 300x200 landscape pixels tagged "rotate 90° CW" (orientation 6) + GPS-like metadata.
  return sharp({ create: { width: 300, height: 200, channels: 3, background: '#c08040' } })
    .jpeg()
    .withMetadata({ orientation: 6, exif: { IFD0: { Copyright: 'synthetic-exif-marker', Artist: 'synthetic' } } })
    .toBuffer();
}

function photoForm(buf, name = 'meal.jpg', type = 'image/jpeg') {
  const f = new FormData();
  f.append('photo', new Blob([buf], { type }), name);
  return f;
}

test('drafts never count toward totals; cancelling a draft removes it and its photo', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'draft');
    const d = await c.req('POST', '/api/drafts', photoForm(await jpegWithOrientation()));
    assert.equal(d.status, 201);
    assert.equal(d.body.vision.available, false);
    assert.equal((await day(c)).totals.count, 0);
    const photoId = d.body.draft.photoUrl.split('/').pop();
    const file = `${srv.config.photoDir}/${c.userId}/${photoId}.jpg`;
    assert.ok(fs.existsSync(file));
    assert.equal((await c.del(`/api/drafts/${d.body.draft.id}`)).status, 200);
    assert.ok(!fs.existsSync(file), 'photo file removed with cancelled draft');
    assert.equal((await c.get(d.body.draft.photoUrl, { raw: true })).status, 404);
    assert.equal((await day(c)).totals.count, 0);
  } finally {
    await srv.close();
  }
});

test('confirm is idempotent: concurrent double-taps with one request id log exactly one meal', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'idem');
    const body = { requestId: rid(), name: 'Synthetic toast', kcal: 300, proteinG: 12 };
    const results = await Promise.all(Array.from({ length: 10 }, () => c.post('/api/meals', body)));
    const ids = new Set(results.map((r) => r.body.meal.id));
    assert.equal(ids.size, 1);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
    const d = await day(c);
    assert.equal(d.totals.count, 1);
    assert.equal(d.totals.kcal, 300);
    // A different request id is a different meal.
    await c.post('/api/meals', { ...body, requestId: rid() });
    assert.equal((await day(c)).totals.kcal, 600);
  } finally {
    await srv.close();
  }
});

test('a late retry of a deleted meal does not resurrect it', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'late');
    const body = { requestId: rid(), name: 'Synthetic soup', kcal: 250, proteinG: 10 };
    const m = await c.post('/api/meals', body);
    await c.del(`/api/meals/${m.body.meal.id}`);
    const retry = await c.post('/api/meals', body);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.created, false);
    assert.equal((await day(c)).totals.count, 0);
  } finally {
    await srv.close();
  }
});

test('edit and delete update totals; edits can move a meal to another day', async () => {
  let now = Date.parse('2026-10-11T12:00:00Z');
  const srv = await startServer({ clock: () => now });
  try {
    const c = await signUp(srv.origin, 'edit');
    const a = await c.post('/api/meals', { requestId: rid(), name: 'A', kcal: 500, proteinG: 20 });
    const b = await c.post('/api/meals', { requestId: rid(), name: 'B', kcal: 700, proteinG: 30 });
    assert.equal((await day(c)).totals.kcal, 1200);
    const e = await c.patch(`/api/meals/${a.body.meal.id}`, { kcal: 550, serving: 'two bowls' });
    assert.equal(e.status, 200);
    assert.equal(e.body.meal.serving, 'two bowls');
    assert.equal((await day(c)).totals.kcal, 1250);
    const moved = await c.patch(`/api/meals/${b.body.meal.id}`, { localDate: '2026-10-10' });
    assert.equal(moved.body.meal.localDate, '2026-10-10');
    assert.equal((await day(c)).totals.kcal, 550);
    assert.equal((await c.get('/api/day?date=2026-10-10')).body.totals.kcal, 700);
    await c.del(`/api/meals/${a.body.meal.id}`);
    assert.equal((await day(c)).totals.count, 0);
    assert.equal((await c.del(`/api/meals/${a.body.meal.id}`)).status, 404);
  } finally {
    await srv.close();
  }
});

test('meal input validation: finite, bounded, no future days, limited backdating', async () => {
  const srv = await startServer({ clock: () => Date.parse('2026-10-11T12:00:00Z') });
  try {
    const c = await signUp(srv.origin, 'valid');
    const ok = { requestId: rid(), name: 'x', kcal: 100, proteinG: 5 };
    for (const bad of [{ kcal: -1 }, { kcal: 'NaN' }, { kcal: 1e9 }, { proteinG: -3 }, { proteinG: 1000 }, { kcal: null }, { requestId: 'short' }, { requestId: undefined },
      { localDate: '2026-10-12' }, { localDate: '2026-08-01' }, { localDate: '2026-02-30' }, { time: '25:00' }, { time: '23:00' }]) {
      const r = await c.post('/api/meals', { ...ok, requestId: rid(), ...bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal((await day(c)).totals.count, 0);
    const zero = await c.post('/api/meals', { ...ok, kcal: 0, proteinG: 0, name: 'Synthetic water' });
    assert.equal(zero.status, 201, 'a true recorded zero is allowed');
  } finally {
    await srv.close();
  }
});

test('photos: orientation applied, EXIF stripped, re-encoded JPEG; PNG accepted', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'photo');
    const src = await jpegWithOrientation();
    assert.ok(src.includes(Buffer.from('synthetic-exif-marker')));
    const d = await c.req('POST', '/api/drafts', photoForm(src));
    const res = await c.get(d.body.draft.photoUrl, { raw: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const out = Buffer.from(await res.arrayBuffer());
    const meta = await sharp(out).metadata();
    assert.equal(meta.width, 200);
    assert.equal(meta.height, 300);
    assert.equal(meta.exif, undefined);
    assert.equal(meta.orientation, undefined);
    assert.ok(!out.includes(Buffer.from('synthetic-exif-marker')));
    const png = await sharp({ create: { width: 3000, height: 2000, channels: 4, background: '#336699' } }).png().toBuffer();
    const p = await c.req('POST', '/api/drafts', photoForm(png, 'meal.png', 'image/png'));
    assert.equal(p.status, 201);
    const pmeta = await sharp(Buffer.from(await (await c.get(p.body.draft.photoUrl, { raw: true })).arrayBuffer())).metadata();
    assert.equal(pmeta.format, 'jpeg');
    assert.equal(Math.max(pmeta.width, pmeta.height), 1280);
  } finally {
    await srv.close();
  }
});

test('photos: malformed, unsupported, HEIC and oversized uploads are refused clearly', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'badphoto');
    const truncated = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(2000)]);
    const r1 = await c.req('POST', '/api/drafts', photoForm(truncated));
    assert.equal(r1.status, 422);
    const r2 = await c.req('POST', '/api/drafts', photoForm(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'x.svg', 'image/svg+xml'));
    assert.equal(r2.status, 415);
    const gif = Buffer.from('474946383961010001000000002c00000000010001000002', 'hex');
    assert.equal((await c.req('POST', '/api/drafts', photoForm(gif, 'x.gif', 'image/gif'))).status, 415);
    // Minimal ISO-BMFF header with an HEIC brand.
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(12), crypto.randomBytes(100)]);
    const r3 = await c.req('POST', '/api/drafts', photoForm(heic, 'IMG_0001.HEIC', 'image/heic'));
    assert.equal(r3.status, 415);
    assert.equal(r3.body.error.code, 'heic_unsupported');
    assert.match(r3.body.error.message, /Most Compatible|without a photo/);
    const huge = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(13 * 1024 * 1024)]);
    const r4 = await c.req('POST', '/api/drafts', photoForm(huge));
    assert.equal(r4.status, 413);
    // A decompression bomb (huge pixel count, tiny file) is rejected by the pixel limit.
    const bomb = await sharp({ create: { width: 8000, height: 6000, channels: 3, background: '#000' } }).png({ compressionLevel: 9 }).toBuffer();
    const r5 = await c.req('POST', '/api/drafts', photoForm(bomb, 'bomb.png', 'image/png'));
    assert.equal(r5.status, 422);
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM photos').get().n, 0);
  } finally {
    await srv.close();
  }
});

test('vision disabled: estimate is refused; a photo meal saved manually is never labelled as AI', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'novision');
    const d = await c.req('POST', '/api/drafts', photoForm(await jpegWithOrientation()));
    const est = await c.post(`/api/drafts/${d.body.draft.id}/estimate`, {});
    assert.equal(est.status, 503);
    assert.equal(est.body.error.code, 'vision_unavailable');
    const m = await c.post('/api/meals', { requestId: rid(), draftId: d.body.draft.id, name: 'Synthetic stew', kcal: 480, proteinG: 25 });
    assert.equal(m.status, 201);
    assert.equal(m.body.meal.source, 'manual');
    assert.equal(m.body.meal.estimate, null);
    assert.ok(m.body.meal.photoUrl);
    assert.equal((await c.get(m.body.meal.photoUrl, { raw: true })).status, 200);
    // Draft is consumed by the confirm.
    assert.equal((await c.post('/api/meals', { requestId: rid(), draftId: d.body.draft.id, name: 'again', kcal: 1, proteinG: 1 })).status, 404);
  } finally {
    await srv.close();
  }
});

test('vision configured (test double): estimate, clarification and failure paths stay usable', async () => {
  const replies = [];
  const vision = {
    status: () => ({ available: true, label: 'test-double' }),
    estimate: async ({ context }) => {
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return { ...next, contextSeen: context };
    },
  };
  const { VisionError } = await import('../../server/vision.js');
  const srv = await startServer({ vision });
  try {
    const c = await signUp(srv.origin, 'vision');
    const d = await c.req('POST', '/api/drafts', photoForm(await jpegWithOrientation()));
    const id = d.body.draft.id;
    replies.push({ status: 'needs_clarification', question: 'Was that a full or half portion?' });
    const q = await c.post(`/api/drafts/${id}/estimate`, { portion: '' });
    assert.equal(q.body.draft.estimate.status, 'needs_clarification');
    replies.push(new VisionError('timeout', 'The estimate took too long. Try again or enter the numbers yourself.'));
    const t = await c.post(`/api/drafts/${id}/estimate`, { answer: 'half' });
    assert.equal(t.status, 502);
    assert.equal(t.body.error.code, 'vision_timeout');
    replies.push({ status: 'ok', name: 'Pasta', serving: 'half plate', kcal: 450, kcalLow: 380, kcalHigh: 560, proteinG: 16, assumptions: ['Oil assumed'], provider: 'test-double' });
    const ok = await c.post(`/api/drafts/${id}/estimate`, { answer: 'half', portion: 'half' });
    assert.equal(ok.body.draft.estimateStatus, 'ok');
    assert.equal((await day(c)).totals.count, 0, 'estimate is still only a draft');
    // The user edits the numbers before confirming; the original estimate is kept for reference.
    const m = await c.post('/api/meals', { requestId: rid(), draftId: id, name: 'Pasta', kcal: 500, proteinG: 18 });
    assert.equal(m.body.meal.source, 'photo_estimate');
    assert.equal(m.body.meal.kcal, 500);
    assert.equal(m.body.meal.estimate.kcal, 450);
  } finally {
    await srv.close();
  }
});

test('recent meals are offered for reuse; reuse logs only when confirmed', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'recent');
    await c.post('/api/meals', { requestId: rid(), name: 'Synthetic porridge', serving: '1 bowl', kcal: 350, proteinG: 12 });
    const r = await c.get('/api/recent-meals');
    assert.deepEqual(r.body.recent, [{ name: 'Synthetic porridge', serving: '1 bowl', kcal: 350, proteinG: 12, carbsG: null }]);
    assert.equal((await day(c)).totals.count, 1, 'listing recent meals logs nothing');
    const again = await c.post('/api/meals', { requestId: rid(), name: 'Synthetic porridge', serving: '1 bowl', kcal: 350, proteinG: 12, reuse: true });
    assert.equal(again.body.meal.source, 'reuse');
    assert.equal((await day(c)).totals.count, 2);
  } finally {
    await srv.close();
  }
});

test('totals, sessions, photos and subscriptions persist across a server restart', async () => {
  const first = await startServer();
  const dir = first.dir;
  const c = await signUp(first.origin, 'restart');
  const d = await c.req('POST', '/api/drafts', photoForm(await jpegWithOrientation()));
  await c.post('/api/meals', { requestId: rid(), draftId: d.body.draft.id, name: 'Synthetic curry', kcal: 900, proteinG: 40 });
  await c.post('/api/weights', { value: 71.5 });
  const vapid = fs.readFileSync(`${dir}/secrets/vapid.json`, 'utf8');
  await first.close({ keep: true });

  const second = await startServer({ dir });
  try {
    const again = new Client(second.origin);
    again.cookie = c.cookie; // same browser after restart
    const t = (await again.get('/api/day')).body;
    assert.equal(t.totals.kcal, 900);
    assert.equal(t.meals[0].name, 'Synthetic curry');
    assert.equal((await again.get(t.meals[0].photoUrl, { raw: true })).status, 200);
    assert.equal((await again.get('/api/trends')).body.weights[0].weightKg, 71.5);
    assert.equal(fs.readFileSync(`${dir}/secrets/vapid.json`, 'utf8'), vapid, 'VAPID keys are stable across restarts');
  } finally {
    await second.close();
  }
});
