// Photo-estimate races: the provider can take about a minute, during which the
// person may log the meal, discard the draft, tap Estimate again or stop
// waiting. Uses a controllable in-process fake provider (a test double).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { rid, signUp, startServer } from '../helpers.js';
import { VisionError } from '../../server/vision.js';

const OK = { status: 'ok', method: 'itemized-v2', name: 'banana', serving: '118 g banana', kcal: 105, kcalLow: 90, kcalHigh: 120, proteinG: 1,
  items: [{ name: 'banana', grams: 118, gramsFrom: 'count', basis: 'fdc:173944', kcal: 105, proteinG: 1.3 }], notes: [], assumptions: [], seen: 'a banana', provider: 'fake' };

// Each estimate() call waits until the test settles it; honours the abort signal.
function fakeVision() {
  const calls = [];
  return {
    calls,
    status: () => ({ available: true, label: 'fake' }),
    estimate({ signal } = {}) {
      return new Promise((resolve, reject) => {
        const call = { resolve, reject, aborted: false };
        calls.push(call);
        signal?.addEventListener('abort', () => {
          call.aborted = true;
          reject(new VisionError('cancelled', 'The estimate was cancelled.'));
        });
      });
    },
  };
}

const waitFor = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function draftWithPhoto(c) {
  const f = new FormData();
  f.append('photo', new Blob([await sharp({ create: { width: 64, height: 64, channels: 3, background: '#d0b040' } }).jpeg().toBuffer()], { type: 'image/jpeg' }), 'p.jpg');
  const d = await c.req('POST', '/api/drafts', f);
  assert.equal(d.status, 201);
  return d.body.draft.id;
}

test('reproducer: meal confirmed while the estimate runs → no 500, single meal, late result discarded', async () => {
  const vision = fakeVision();
  const srv = await startServer({ vision });
  try {
    const c = await signUp(srv.origin, 'race1');
    const id = await draftWithPhoto(c);
    const pending = c.post(`/api/drafts/${id}/estimate`, { portion: 'one banana' }); // old synchronous client path
    await waitFor(() => vision.calls.length === 1);
    const meal = await c.post('/api/meals', { requestId: rid(), draftId: id, name: 'Synthetic banana', kcal: 100, proteinG: 1 });
    assert.equal(meal.status, 201);
    vision.calls[0].resolve(OK);
    const r = await pending;
    assert.notEqual(r.status, 500, 'must not crash after the draft was consumed');
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'draft_gone');
    const day = (await c.get('/api/day')).body;
    assert.equal(day.totals.count, 1);
    assert.equal(day.meals[0].kcal, 100, 'the late estimate does not touch the logged meal');
  } finally {
    await srv.close();
  }
});

test('draft discarded while the estimate runs → provider call cancelled, no crash', async () => {
  const vision = fakeVision();
  const srv = await startServer({ vision });
  try {
    const c = await signUp(srv.origin, 'race2');
    const id = await draftWithPhoto(c);
    const pending = c.post(`/api/drafts/${id}/estimate`, {});
    await waitFor(() => vision.calls.length === 1);
    assert.equal((await c.del(`/api/drafts/${id}`)).status, 200);
    const r = await pending;
    assert.equal(r.status, 409);
    assert.ok(vision.calls[0].aborted, 'the running provider request was aborted, freeing the single slot');
  } finally {
    await srv.close();
  }
});

test('async flow: 202 pending → poll → ok; repeated taps never start a second inference', async () => {
  const vision = fakeVision();
  const srv = await startServer({ vision });
  try {
    const c = await signUp(srv.origin, 'async1');
    const id = await draftWithPhoto(c);
    const a = await c.post(`/api/drafts/${id}/estimate`, { portion: 'one banana', async: true });
    assert.equal(a.status, 202);
    assert.equal(a.body.draft.estimateStatus, 'pending');
    const again = await c.post(`/api/drafts/${id}/estimate`, { portion: 'one banana', async: true });
    assert.equal(again.status, 202);
    await waitFor(() => vision.calls.length >= 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(vision.calls.length, 1, 'joined, not duplicated');
    assert.equal((await c.get(`/api/drafts/${id}`)).body.draft.estimateStatus, 'pending');
    vision.calls[0].resolve(OK);
    let d;
    for (let i = 0; i < 50; i++) {
      d = (await c.get(`/api/drafts/${id}`)).body.draft;
      if (d.estimateStatus !== 'pending') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(d.estimateStatus, 'ok');
    assert.equal(d.estimate.kcal, 105);
    assert.equal((await c.get('/api/day')).body.totals.count, 0, 'an estimate is still only a draft');
  } finally {
    await srv.close();
  }
});

test('stop waiting cancels the job; the draft stays usable for manual entry', async () => {
  const vision = fakeVision();
  const srv = await startServer({ vision });
  try {
    const c = await signUp(srv.origin, 'cancel1');
    const id = await draftWithPhoto(c);
    await c.post(`/api/drafts/${id}/estimate`, { async: true });
    await waitFor(() => vision.calls.length === 1);
    assert.equal((await c.del(`/api/drafts/${id}/estimate`)).status, 200);
    await waitFor(() => vision.calls[0].aborted);
    const d = (await c.get(`/api/drafts/${id}`)).body.draft;
    assert.notEqual(d.estimateStatus, 'pending');
    const m = await c.post('/api/meals', { requestId: rid(), draftId: id, name: 'Synthetic manual', kcal: 250, proteinG: 10 });
    assert.equal(m.status, 201);
    assert.equal(m.body.meal.source, 'manual');
  } finally {
    await srv.close();
  }
});

test('provider timeout/error keeps the draft and reports failure; manual confirm still works', async () => {
  const vision = fakeVision();
  const srv = await startServer({ vision });
  try {
    const c = await signUp(srv.origin, 'timeout1');
    const id = await draftWithPhoto(c);
    const pending = c.post(`/api/drafts/${id}/estimate`, {});
    await waitFor(() => vision.calls.length === 1);
    vision.calls[0].reject(new VisionError('timeout', 'The estimate took too long. Try again or enter the numbers yourself.'));
    const r = await pending;
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'vision_timeout');
    const d = (await c.get(`/api/drafts/${id}`)).body.draft;
    assert.equal(d.estimateStatus, 'failed');
    assert.equal((await c.post('/api/meals', { requestId: rid(), draftId: id, name: 'Synthetic manual', kcal: 300, proteinG: 12 })).status, 201);
  } finally {
    await srv.close();
  }
});

test('another account cannot read, estimate or cancel a draft', async () => {
  const vision = fakeVision();
  const srv = await startServer({ vision });
  try {
    const a = await signUp(srv.origin, 'ownerE');
    const b = await signUp(srv.origin, 'otherE');
    const id = await draftWithPhoto(a);
    assert.equal((await b.get(`/api/drafts/${id}`)).status, 404);
    assert.equal((await b.post(`/api/drafts/${id}/estimate`, { async: true })).status, 404);
    await a.post(`/api/drafts/${id}/estimate`, { async: true });
    await waitFor(() => vision.calls.length === 1);
    assert.equal((await b.del(`/api/drafts/${id}/estimate`)).status, 404);
    assert.equal(vision.calls[0].aborted, false);
    vision.calls[0].resolve(OK);
  } finally {
    await srv.close();
  }
});
