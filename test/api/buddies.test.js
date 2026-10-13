// Isolation between accounts, invites, directional consent and revocation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { Client, FAKE_SUB, link, rid, signUp, startServer } from '../helpers.js';

async function photoMeal(c, name = 'Synthetic photo meal') {
  const f = new FormData();
  f.append('photo', new Blob([await sharp({ create: { width: 64, height: 64, channels: 3, background: '#884422' } }).jpeg().toBuffer()], { type: 'image/jpeg' }), 'm.jpg');
  const d = await c.req('POST', '/api/drafts', f);
  return (await c.post('/api/meals', { requestId: rid(), draftId: d.body.draft.id, name, kcal: 600, proteinG: 30 })).body.meal;
}

test('a third account cannot read or change another account’s data, even by guessing ids', async () => {
  const srv = await startServer();
  try {
    const a = await signUp(srv.origin, 'owner');
    const b = await signUp(srv.origin, 'buddy');
    const c = await signUp(srv.origin, 'outsider');
    const linkId = await link(a, b);
    const meal = await photoMeal(a);
    await a.post('/api/weights', { value: 80 });
    const weightId = (await a.get('/api/trends')).body.weights[0].id;
    const inv = (await a.post('/api/invites')).body.invite;
    const sub = FAKE_SUB(1);
    assert.equal((await a.post('/api/push/subscriptions', { subscription: sub })).status, 201);

    assert.equal((await c.get(`/api/meals/${meal.id}`)).status, 404);
    assert.equal((await c.patch(`/api/meals/${meal.id}`, { kcal: 1 })).status, 404);
    assert.equal((await c.del(`/api/meals/${meal.id}`)).status, 404);
    assert.equal((await c.get(meal.photoUrl, { raw: true })).status, 404);
    assert.equal((await c.del(`/api/weights/${weightId}`)).status, 404);
    assert.equal((await c.del(`/api/invites/${inv.id}`)).status, 404);
    assert.equal((await c.get(`/api/buddies/${linkId}`)).status, 404);
    assert.equal((await c.put(`/api/buddies/${linkId}/sharing`, { progress: true, targets: true, meals: true })).status, 404);
    assert.equal((await c.del(`/api/buddies/${linkId}`)).status, 404);
    // Cannot take over or remove someone else's push subscription.
    assert.equal((await c.post('/api/push/subscriptions', { subscription: sub })).status, 409);
    await c.post('/api/push/subscriptions/delete', { endpoint: sub.endpoint });
    assert.equal((await a.post('/api/push/subscriptions/check', { endpoint: sub.endpoint })).body.registered, true);
    assert.equal((await c.post('/api/push/subscriptions/check', { endpoint: sub.endpoint })).body.registered, false);
    // Owner ids in request bodies are ignored; the session decides.
    const spoof = await c.post('/api/meals', { requestId: rid(), name: 'spoof', kcal: 1, proteinG: 1, userId: a.userId, user_id: a.userId });
    assert.equal(spoof.status, 201);
    assert.equal((await a.get('/api/day')).body.totals.count, 1);
    assert.equal((await c.get('/api/day')).body.totals.count, 1);
    // Owner's data intact.
    assert.equal((await a.get(`/api/meals/${meal.id}`)).body.meal.kcal, 600);
    assert.equal((await a.get('/api/trends')).body.weights.length, 1);
  } finally {
    await srv.close();
  }
});

test('invites: single use, self-link refused without consuming, expiry, revoke, already linked', async () => {
  let now = Date.parse('2026-10-11T12:00:00Z');
  const srv = await startServer({ clock: () => now });
  try {
    const a = await signUp(srv.origin, 'inviter');
    const b = await signUp(srv.origin, 'invitee');
    const c = await signUp(srv.origin, 'late');
    const { token, id } = (await a.post('/api/invites')).body.invite;
    assert.ok(token.length >= 32);
    const stored = srv.app.db.prepare('SELECT token_hash FROM invites WHERE id = ?').get(id).token_hash;
    assert.notEqual(stored, token);
    assert.equal(stored.length, 64);

    const self = await a.post('/api/invites/redeem', { token });
    assert.equal(self.status, 400);
    assert.equal(self.body.error.code, 'self_invite');
    assert.equal((await b.post('/api/invites/redeem', { token })).status, 201);
    assert.equal((await c.post('/api/invites/redeem', { token })).status, 410, 'reused');

    const second = (await a.post('/api/invites')).body.invite;
    assert.equal((await b.post('/api/invites/redeem', { token: second.token })).status, 409, 'already linked');

    const revoked = (await a.post('/api/invites')).body.invite;
    assert.equal((await a.del(`/api/invites/${revoked.id}`)).status, 200);
    assert.equal((await c.post('/api/invites/redeem', { token: revoked.token })).status, 410);

    const expiring = (await a.post('/api/invites')).body.invite;
    now += 72 * 3600_000 + 1;
    assert.equal((await c.post('/api/invites/redeem', { token: expiring.token })).status, 410);
    assert.equal((await c.post('/api/invites/redeem', { token: 'x'.repeat(32) })).status, 410);
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM buddy_links').get().n, 1);
  } finally {
    await srv.close();
  }
});

test('concurrent redemption of one invite: exactly one account wins', async () => {
  const srv = await startServer();
  try {
    const a = await signUp(srv.origin, 'race');
    const racers = [];
    for (let i = 0; i < 8; i++) racers.push(await signUp(srv.origin, `racer${i}`));
    const { token } = (await a.post('/api/invites')).body.invite;
    const results = await Promise.all(racers.map((r) => r.post('/api/invites/redeem', { token })));
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 410, 410, 410, 410, 410, 410, 410]);
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM buddy_links').get().n, 1);
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM invites WHERE redeemed_at IS NOT NULL').get().n, 1);
  } finally {
    await srv.close();
  }
});

test('a new link shares nothing; each switch is enforced server-side and independently', async () => {
  const srv = await startServer();
  try {
    const a = await signUp(srv.origin, 'sharer', { targets: { kcalLow: 1870, kcalHigh: 2070, proteinG: 133 } });
    const b = await signUp(srv.origin, 'viewer');
    const linkId = await link(a, b);
    await photoMeal(a, 'Synthetic lentils');
    await a.post('/api/weights', { value: 77.7 });

    const view = async () => (await b.get(`/api/buddies/${linkId}`)).body.day;
    let d = await view();
    assert.deepEqual(Object.keys(d).sort(), ['asOf', 'displayName', 'linkId', 'sharing']);
    assert.deepEqual(d.sharing, { progress: false, targets: false, meals: false });

    // Progress only: totals and milestones, never targets, status or ratios.
    await a.put(`/api/buddies/${linkId}/sharing`, { progress: true, targets: false, meals: false });
    d = await view();
    // The photo meal was logged without a carb value: known subtotal 0, one meal unknown.
    assert.deepEqual(d.progress, { mealCount: 1, kcal: 600, proteinG: 30, carbsKnownG: 0, mealsWithoutCarbs: 1 });
    assert.equal(d.target, undefined);
    assert.equal(d.status, undefined);
    assert.equal(d.meals, undefined);
    // Structural leak check over every key and value. (A substring search of the
    // raw JSON was flaky: millisecond timestamps such as asOf can contain "133".)
    const keys = [];
    const values = [];
    const walk = (v) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.push(k); walk(x); }
      else values.push(v);
    };
    walk([(await b.get('/api/buddies')).body, await view()]);
    for (const k of ['kcalLow', 'kcalHigh', 'status', 'target', 'weight', 'weightKg', 'carbsG', 'carbsRemaining', 'gPerKg']) assert.ok(!keys.includes(k), `leaked key ${k}`);
    // 212 g = the automatic carb goal for 1870–2070 kcal and 133 g protein.
    for (const n of [1870, 2070, 133, 77.7, 212]) assert.ok(!values.includes(n), `leaked value ${n}`);
    assert.ok(!values.some((x) => typeof x === 'string' && /Synthetic lentils/.test(x)), 'leaked meal name');

    // Targets only.
    await a.put(`/api/buddies/${linkId}/sharing`, { progress: false, targets: true, meals: false });
    d = await view();
    assert.deepEqual(d.target, { kcalLow: 1870, kcalHigh: 2070, proteinG: 133, carbsG: 212 });
    assert.equal(d.progress, undefined);
    assert.equal(d.status, undefined);
    assert.equal(d.carbsRemaining, undefined, 'no remaining without progress sharing');

    // Both: status appears.
    await a.put(`/api/buddies/${linkId}/sharing`, { progress: true, targets: true, meals: false });
    d = await view();
    assert.equal(d.status, 'below');
    assert.deepEqual(d.carbsRemaining, { g: 212, exact: false, atMost: true, nothingLogged: false }, 'with unknown meals: an upper bound only');

    // Meals: names and photos become visible, and the photo route allows it.
    await a.put(`/api/buddies/${linkId}/sharing`, { progress: false, targets: false, meals: true });
    d = await view();
    assert.equal(d.meals[0].name, 'Synthetic lentils');
    const photoUrl = d.meals[0].photoUrl;
    assert.equal((await b.get(photoUrl, { raw: true })).status, 200);

    // Revocation is immediate, including the photo.
    await a.put(`/api/buddies/${linkId}/sharing`, { progress: false, targets: false, meals: false });
    assert.equal((await view()).meals, undefined);
    assert.equal((await b.get(photoUrl, { raw: true })).status, 404);

    // Direction matters: B's own settings never reveal A's data and vice versa.
    await b.put(`/api/buddies/${linkId}/sharing`, { progress: true, targets: true, meals: true });
    assert.deepEqual((await view()).sharing, { progress: false, targets: false, meals: false });
    assert.equal((await b.put(`/api/buddies/${linkId}/sharing`, { progress: 'yes', targets: true, meals: true })).status, 400);
  } finally {
    await srv.close();
  }
});

test('unlink removes access for both people immediately', async () => {
  const srv = await startServer();
  try {
    const a = await signUp(srv.origin, 'unlinkA');
    const b = await signUp(srv.origin, 'unlinkB');
    const linkId = await link(a, b);
    const meal = await photoMeal(a);
    await a.put(`/api/buddies/${linkId}/sharing`, { progress: true, targets: true, meals: true });
    assert.equal((await b.get(meal.photoUrl, { raw: true })).status, 200);
    assert.equal((await b.del(`/api/buddies/${linkId}`)).status, 200);
    assert.equal((await a.get(`/api/buddies/${linkId}`)).status, 404);
    assert.equal((await b.get(`/api/buddies/${linkId}`)).status, 404);
    assert.equal((await b.get(meal.photoUrl, { raw: true })).status, 404);
    assert.deepEqual((await b.get('/api/buddies')).body.buddies, []);
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM share_grants').get().n, 0);
  } finally {
    await srv.close();
  }
});

test('signed-out clients cannot use any private endpoint', async () => {
  const srv = await startServer();
  try {
    const anon = new Client(srv.origin);
    for (const [m, p] of [['GET', '/api/me'], ['GET', '/api/day'], ['GET', '/api/buddies'], ['POST', '/api/invites/redeem'], ['POST', '/api/meals'], ['GET', '/api/photos/abc'], ['POST', '/api/push/test']]) {
      assert.equal((await anon.req(m, p, m === 'GET' ? undefined : {})).status, 401, `${m} ${p}`);
    }
  } finally {
    await srv.close();
  }
});
