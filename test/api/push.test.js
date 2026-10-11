// Push subscriptions: validation, ownership, session binding, test push and
// preferences. Transport is a mock (server acceptance only, no phone receipt).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAKE_SUB, Client, mockTransport, signUp, startServer } from '../helpers.js';
import { runCleanup } from '../../server/cleanup.js';

test('subscription endpoints are validated against known HTTPS push services', async () => {
  const srv = await startServer();
  try {
    const c = await signUp(srv.origin, 'subval');
    const good = FAKE_SUB(1);
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://10.0.0.5/x', 'https://127.0.0.1:3017/api/meals', 'https://attacker.example/x', 'https://fcm.googleapis.com.attacker.example/x']) {
      const r = await c.post('/api/push/subscriptions', { subscription: { ...good, endpoint } });
      assert.equal(r.status, 400, endpoint);
    }
    assert.equal((await c.post('/api/push/subscriptions', { subscription: good })).status, 201);
    assert.equal((await c.post('/api/push/subscriptions', { subscription: good })).status, 201, 'idempotent for the owner');
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 1);
    const apple = FAKE_SUB(2, 'web.push.apple.com');
    assert.equal((await c.post('/api/push/subscriptions', { subscription: apple })).status, 201);
  } finally {
    await srv.close();
  }
});

test('logout and session expiry remove the session’s subscriptions, so the next account inherits nothing', async () => {
  let now = Date.parse('2026-10-11T12:00:00Z');
  const srv = await startServer({ clock: () => now });
  try {
    const a = await signUp(srv.origin, 'devA');
    const sub = FAKE_SUB(1);
    await a.post('/api/push/subscriptions', { subscription: sub });
    // Same phone, second account: refused while A is still signed in there.
    const b = await signUp(srv.origin, 'devB');
    assert.equal((await b.post('/api/push/subscriptions', { subscription: sub })).status, 409);
    await a.post('/api/auth/logout');
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 0);
    assert.equal((await b.post('/api/push/subscriptions', { subscription: sub })).status, 201);
    assert.equal(srv.app.db.prepare('SELECT user_id FROM push_subscriptions').get().user_id, b.userId);

    // Expired sessions are cleaned up together with their subscriptions.
    now += 31 * 24 * 3600_000;
    runCleanup(srv.app.ctx);
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
    assert.equal(srv.app.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 0);
  } finally {
    await srv.close();
  }
});

test('test push goes only to the caller’s own devices, is rate-limited and cleans up 410s', async () => {
  let reply = { status: 201 };
  const transport = mockTransport(() => reply);
  const srv = await startServer({ transport });
  try {
    const a = await signUp(srv.origin, 'testA');
    const b = await signUp(srv.origin, 'testB');
    assert.equal((await a.post('/api/push/test')).status, 409, 'no device yet');
    const subA = FAKE_SUB(1);
    const subB = FAKE_SUB(2);
    await a.post('/api/push/subscriptions', { subscription: subA });
    await b.post('/api/push/subscriptions', { subscription: subB });
    const r = await a.post('/api/push/test');
    assert.deepEqual(r.body.results, [{ status: 201, outcome: 'accepted' }]);
    assert.deepEqual(transport.calls.map((c) => c.endpoint), [subA.endpoint]);
    assert.equal(transport.calls[0].payload.url, '/#/settings');
    reply = { status: 410 };
    assert.deepEqual((await a.post('/api/push/test')).body.results, [{ status: 410, outcome: 'gone' }]);
    assert.equal((await a.post('/api/push/subscriptions/check', { endpoint: subA.endpoint })).body.registered, false);
    // Three attempts per 10 minutes, including the refused no-device one.
    await a.post('/api/push/subscriptions', { subscription: FAKE_SUB(3) });
    const limited = await a.post('/api/push/test');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.ok(!transport.calls.some((c) => c.endpoint === subB.endpoint));
  } finally {
    await srv.close();
  }
});

test('notification preferences validate and persist across restart', async () => {
  const first = await startServer();
  const c = await signUp(first.origin, 'prefs');
  const def = (await c.get('/api/notifications')).body;
  assert.deepEqual(def.prefs, { buddyMilestones: false, muted: false, quietEnabled: true, quietStart: '22:00', quietEnd: '07:30' }, 'buddy alerts are opt-in');
  assert.equal((await c.put('/api/notifications', { buddyMilestones: true, muted: false, quietEnabled: true, quietStart: '25:00', quietEnd: '07:00' })).status, 400);
  assert.equal((await c.put('/api/notifications', { buddyMilestones: 'yes', muted: false, quietEnabled: true, quietStart: '22:00', quietEnd: '07:00' })).status, 400);
  assert.equal((await c.put('/api/notifications', { buddyMilestones: true, muted: true, quietEnabled: true, quietStart: '23:15', quietEnd: '06:45' })).status, 200);
  await c.post('/api/push/subscriptions', { subscription: FAKE_SUB(1) });
  await first.close({ keep: true });
  const second = await startServer({ dir: first.dir });
  try {
    const again = new Client(second.origin);
    again.cookie = c.cookie;
    const r = (await again.get('/api/notifications')).body;
    assert.deepEqual(r.prefs, { buddyMilestones: true, muted: true, quietEnabled: true, quietStart: '23:15', quietEnd: '06:45' });
    assert.equal(r.devices, 1);
  } finally {
    await second.close();
  }
});
