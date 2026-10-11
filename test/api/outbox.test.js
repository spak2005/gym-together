// Goal events and the push outbox: atomicity, de-duplication, send-time
// revalidation, quiet hours, retries, crash recovery and concurrent claims.
// Push transport is a mock here; this proves server logic, not phone receipt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { FAKE_SUB, link, mockTransport, rid, signUp, startServer } from '../helpers.js';
import { MAX_ATTEMPTS } from '../../server/outbox.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const T0 = Date.parse('2026-10-11T12:00:00Z'); // 13:00 London, 21:00 Tokyo

// Actor A (targets 2000–2200 kcal, 100 g) shares progress with recipient B,
// who opted in to milestone alerts on one device.
async function pair(srv, { recipientTz = 'Europe/London', quiet = false } = {}) {
  const a = await signUp(srv.origin, 'actor', { timezone: 'Europe/London' });
  const b = await signUp(srv.origin, 'recipient', { timezone: recipientTz });
  const linkId = await link(a, b);
  await a.put(`/api/buddies/${linkId}/sharing`, { progress: true, targets: false, meals: false });
  await b.put('/api/notifications', { buddyMilestones: true, muted: false, quietEnabled: quiet, quietStart: '22:00', quietEnd: '07:30' });
  const sub = FAKE_SUB(1);
  assert.equal((await b.post('/api/push/subscriptions', { subscription: sub })).status, 201);
  return { a, b, linkId, sub };
}

const meal = (c, kcal, proteinG, extra = {}) => c.post('/api/meals', { requestId: rid(), name: 'Synthetic meal', kcal, proteinG, ...extra });
const count = (db, sql, ...args) => db.prepare(sql).get(...args).n;

test('protein and calorie-range entry each create one event and one outbox job, atomically with the meal', async () => {
  let now = T0;
  const srv = await startServer({ clock: () => now });
  try {
    const { a } = await pair(srv);
    const db = srv.app.db;
    const r1 = await meal(a, 500, 100);
    assert.deepEqual(r1.body.newGoals, ['protein']);
    const r2 = await meal(a, 1600, 10);
    assert.deepEqual(r2.body.newGoals, ['calorie_range']);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM goal_events'), 2);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM outbox WHERE status = 'pending'"), 2);

    // Edit down then back up, delete and re-add, duplicate confirm: no new events or jobs.
    await a.patch(`/api/meals/${r2.body.meal.id}`, { kcal: 100 });
    await a.patch(`/api/meals/${r2.body.meal.id}`, { kcal: 1600 });
    await a.del(`/api/meals/${r1.body.meal.id}`);
    const again = await meal(a, 500, 100);
    assert.deepEqual(again.body.newGoals, []);
    await a.post('/api/meals', { requestId: 'dup-request-0001', name: 'x', kcal: 1, proteinG: 1 });
    await a.post('/api/meals', { requestId: 'dup-request-0001', name: 'x', kcal: 1, proteinG: 1 });
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM goal_events'), 2);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM outbox'), 2);
  } finally {
    await srv.close();
  }
});

test('calorie events need entry from below: skipping past the range or coming down from above is not an achievement', async () => {
  const srv = await startServer({ clock: () => T0 });
  try {
    const c = await signUp(srv.origin, 'over');
    const big = await meal(c, 3000, 20);
    assert.deepEqual(big.body.newGoals, []);
    await c.patch(`/api/meals/${big.body.meal.id}`, { kcal: 2100 }); // down into range from above
    assert.equal(count(srv.app.db, "SELECT COUNT(*) AS n FROM goal_events WHERE goal = 'calorie_range'"), 0);
    // Both goals in one meal are distinct events.
    const d = await signUp(srv.origin, 'both');
    assert.deepEqual((await meal(d, 2100, 120)).body.newGoals.sort(), ['calorie_range', 'protein']);
  } finally {
    await srv.close();
  }
});

test('a failure inside the transaction leaves no meal, event or job behind', async () => {
  const srv = await startServer({ clock: () => T0 });
  try {
    const { a } = await pair(srv);
    const db = srv.app.db;
    db.exec("CREATE TEMP TRIGGER fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
    const r = await meal(a, 2100, 120);
    assert.equal(r.status, 500);
    assert.match(r.body.error.message, /Nothing was saved/);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM meals'), 0);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM goal_events'), 0);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM outbox'), 0);
    db.exec('DROP TRIGGER fail_outbox');
    const ok = await meal(a, 2100, 120);
    assert.equal(ok.status, 201);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM outbox'), 2);
  } finally {
    await srv.close();
  }
});

test('dispatch sends minimal payloads once; undo before dispatch cancels the stale message', async () => {
  let now = T0;
  const transport = mockTransport();
  const srv = await startServer({ clock: () => now, transport });
  try {
    const { a, linkId } = await pair(srv);
    const db = srv.app.db;
    const p = await meal(a, 500, 100);
    await meal(a, 1600, 0);
    const out = await srv.app.ctx.dispatcher.runOnce();
    assert.deepEqual(out.sort(), ['sent', 'sent']);
    assert.equal(transport.calls.length, 2);
    for (const { payload } of transport.calls) {
      assert.deepEqual(Object.keys(payload).sort(), ['body', 'tag', 'title', 'url']);
      assert.equal(payload.url, `/#/buddy/${linkId}`);
      assert.match(payload.body, /^Synthetic actor (reached their protein target|is within their calorie range) today\.$/);
      assert.ok(!/\d/.test(payload.body), 'no numbers or measurements in the payload');
    }
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), [], 'nothing sent twice');

    // Next day: protein reached, then undone before the dispatcher runs.
    now += 24 * 3600_000;
    const m = await meal(a, 400, 110);
    assert.deepEqual(m.body.newGoals, ['protein']);
    await a.del(`/api/meals/${m.body.meal.id}`);
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), ['no_longer_true']);
    assert.equal(transport.calls.length, 2);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM outbox WHERE status = 'cancelled' AND last_result = 'no_longer_true'"), 1);
  } finally {
    await srv.close();
  }
});

test('consent is rechecked: revoking sharing, opting out, muting or unlinking cancels queued jobs', async () => {
  let now = T0;
  const transport = mockTransport();
  const srv = await startServer({ clock: () => now, transport });
  try {
    const { a, b, linkId } = await pair(srv);
    const db = srv.app.db;
    const status = () => ({ ...db.prepare('SELECT status, last_result FROM outbox ORDER BY id DESC').get() });

    await meal(a, 100, 100);
    await a.put(`/api/buddies/${linkId}/sharing`, { progress: false, targets: false, meals: false });
    assert.deepEqual(status(), { status: 'cancelled', last_result: 'sharing_off' });
    await a.put(`/api/buddies/${linkId}/sharing`, { progress: true, targets: false, meals: false });

    now += 24 * 3600_000;
    await meal(a, 100, 100);
    await b.put('/api/notifications', { buddyMilestones: true, muted: true, quietEnabled: false, quietStart: '22:00', quietEnd: '07:30' });
    assert.deepEqual(status(), { status: 'cancelled', last_result: 'muted' });
    await b.put('/api/notifications', { buddyMilestones: true, muted: false, quietEnabled: false, quietStart: '22:00', quietEnd: '07:30' });

    now += 24 * 3600_000;
    await meal(a, 100, 100);
    // Changed directly in the DB to prove the dispatcher itself rechecks at send time.
    db.prepare('UPDATE notification_prefs SET buddy_milestones = 0 WHERE user_id = ?').run(b.userId);
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), ['recipient_opted_out']);
    db.prepare('UPDATE notification_prefs SET buddy_milestones = 1 WHERE user_id = ?').run(b.userId);

    now += 24 * 3600_000;
    await meal(a, 100, 100);
    await b.del(`/api/buddies/${linkId}`);
    assert.deepEqual(status(), { status: 'cancelled', last_result: 'unlinked' });
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), []);
    assert.equal(transport.calls.length, 0);

    // With no link, new goals enqueue nothing.
    now += 24 * 3600_000;
    const before = count(db, 'SELECT COUNT(*) AS n FROM outbox');
    await meal(a, 100, 100);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM outbox'), before);
  } finally {
    await srv.close();
  }
});

test('quiet hours defer to the recipient’s morning; stale jobs expire instead of arriving late', async () => {
  let now = Date.parse('2026-10-11T14:00:00Z'); // 15:00 London (actor), 23:00 Tokyo (recipient)
  const transport = mockTransport();
  const srv = await startServer({ clock: () => now, transport });
  try {
    const { a, b } = await pair(srv, { recipientTz: 'Asia/Tokyo', quiet: true });
    const db = srv.app.db;
    await meal(a, 100, 100);
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), ['deferred']);
    const job = db.prepare('SELECT * FROM outbox').get();
    assert.equal(job.next_attempt_at, Date.parse('2026-10-11T22:30:00Z')); // 07:30 Tokyo
    now = Date.parse('2026-10-11T22:00:00Z');
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), []);
    now = Date.parse('2026-10-11T22:31:00Z');
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), ['sent']);
    assert.match(transport.calls[0].payload.body, /today/); // still the actor's same local day (London 23:31)

    // A quiet window that ends after the job's 12 h lifetime: expire, don't spam tomorrow.
    await b.put('/api/notifications', { buddyMilestones: true, muted: false, quietEnabled: true, quietStart: '08:00', quietEnd: '23:00' });
    now = Date.parse('2026-10-12T00:00:00Z'); // 01:00 London, 09:00 Tokyo
    await meal(a, 100, 100);
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), ['quiet_hours_stale']);

    // Jobs older than their lifetime expire regardless.
    now = Date.parse('2026-10-13T00:00:00Z');
    await b.put('/api/notifications', { buddyMilestones: true, muted: false, quietEnabled: false, quietStart: '22:00', quietEnd: '07:30' });
    await meal(a, 100, 100);
    now += 13 * 3600_000;
    await a.post('/api/meals', { requestId: rid(), name: 'keep valid', kcal: 0, proteinG: 0 });
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), ['stale']);
    assert.equal(transport.calls.length, 1);
  } finally {
    await srv.close();
  }
});

test('404/410 removes the subscription; 429/5xx retry with bounded backoff, then fail', async () => {
  let now = T0;
  let reply = { status: 410 };
  const transport = mockTransport(() => reply);
  const srv = await startServer({ clock: () => now, transport });
  try {
    const { a, b } = await pair(srv);
    const db = srv.app.db;
    await meal(a, 100, 100);
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), ['gone']);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', b.userId), 0);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM outbox'), 0);

    await b.post('/api/push/subscriptions', { subscription: FAKE_SUB(2) });
    now += 24 * 3600_000;
    await meal(a, 100, 100);
    reply = { status: 429, retryAfter: '120' };
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), ['retry']);
    let job = db.prepare('SELECT * FROM outbox').get();
    assert.equal(job.attempts, 1);
    assert.equal(job.next_attempt_at, now + 120_000);
    assert.deepEqual(await srv.app.ctx.dispatcher.runOnce(), [], 'not before backoff');
    reply = { status: 503 };
    const outcomes = [];
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
      now = db.prepare('SELECT next_attempt_at FROM outbox').get().next_attempt_at;
      outcomes.push(...(await srv.app.ctx.dispatcher.runOnce()));
    }
    job = db.prepare('SELECT * FROM outbox').get();
    assert.equal(job.status, 'failed');
    assert.equal(job.attempts, MAX_ATTEMPTS);
    assert.equal(outcomes.filter((o) => o === 'failed').length, 1);
    assert.equal(transport.calls.length, 1 + MAX_ATTEMPTS);
  } finally {
    await srv.close();
  }
});

test('crash recovery: an expired claim is reclaimed after restart; a live claim is left alone', async () => {
  let now = T0;
  const first = await startServer({ clock: () => now });
  const { a } = await pair(first);
  await meal(a, 2100, 120); // two jobs
  const db = first.app.db;
  const [j1, j2] = db.prepare('SELECT id FROM outbox ORDER BY id').all().map((r) => r.id);
  // Simulate a dispatcher that crashed mid-send (claim expired) and one still working.
  db.prepare("UPDATE outbox SET status = 'sending', claim_token = 'dead', claimed_until = ? WHERE id = ?").run(now - 1, j1);
  db.prepare("UPDATE outbox SET status = 'sending', claim_token = 'live', claimed_until = ? WHERE id = ?").run(now + 30_000, j2);
  await first.close({ keep: true });

  const transport = mockTransport();
  const second = await startServer({ dir: first.dir, clock: () => now, transport });
  try {
    assert.deepEqual(await second.app.ctx.dispatcher.runOnce(), ['sent']);
    const rows = second.app.db.prepare('SELECT id, status FROM outbox ORDER BY id').all();
    assert.deepEqual(rows.map((r) => r.status), ['sent', 'sending']);
    now += 61_000;
    assert.deepEqual(await second.app.ctx.dispatcher.runOnce(), ['sent']);
    assert.equal(transport.calls.length, 2);
  } finally {
    await second.close();
  }
});

test('concurrent dispatchers on separate connections and threads never double-claim', async () => {
  const srv = await startServer({ clock: () => T0 });
  try {
    const { a, b } = await pair(srv);
    await meal(a, 100, 100);
    const db = srv.app.db;
    const event = db.prepare('SELECT id FROM goal_events').get().id;
    const session = db.prepare('SELECT session_id FROM push_subscriptions').get().session_id;
    const insSub = db.prepare('INSERT INTO push_subscriptions (user_id, session_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const insJob = db.prepare("INSERT INTO outbox (event_id, recipient_id, subscription_id, status, next_attempt_at, expires_at, created_at, updated_at) VALUES (?, ?, ?, 'pending', 0, ?, 0, 0)");
    db.exec('BEGIN');
    for (let i = 0; i < 300; i++) {
      const sid = Number(insSub.run(b.userId, session, `https://fcm.googleapis.com/fcm/send/synthetic-load-${i}`, 'x', 'y', 0).lastInsertRowid);
      insJob.run(event, b.userId, sid, T0 + 3600_000);
    }
    db.exec('COMMIT');
    const total = count(db, "SELECT COUNT(*) AS n FROM outbox WHERE status = 'pending'");
    const workers = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
      const w = new Worker(path.join(HERE, 'claim-worker.js'), { workerData: { dbPath: srv.config.dbPath, now: T0 } });
      w.once('message', resolve);
      w.once('error', reject);
    }));
    const claimed = (await Promise.all(workers)).flat();
    assert.equal(claimed.length, total);
    assert.equal(new Set(claimed).size, total, 'a job was claimed twice');
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM outbox WHERE status = 'sent'"), total);
  } finally {
    await srv.close();
  }
});

test('backdated entries and target edits create no buddy notifications', async () => {
  let now = T0 - 3 * 86400_000; // targets set three days ago
  const srv = await startServer({ clock: () => now });
  try {
    const { a } = await pair(srv);
    now = T0;
    const db = srv.app.db;
    const back = await meal(a, 2100, 150, { localDate: '2026-10-09' });
    assert.equal(back.status, 201);
    assert.equal(back.body.meal.localDate, '2026-10-09');
    assert.deepEqual(back.body.newGoals, [], 'no celebration for a past day');
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM goal_events WHERE notify = 0'), 2);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM outbox'), 0);

    // Today 1500 kcal / 80 g, then lower the targets so they are "already met": no events.
    await meal(a, 1500, 80);
    await a.put('/api/profile', { displayName: 'Synthetic actor', units: 'metric', timezone: 'Europe/London', objective: 'maintain', method: 'manual', targets: { kcalLow: 1400, kcalHigh: 1600, proteinG: 60 } });
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM goal_events WHERE local_date = '2026-10-11'"), 0);
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM outbox'), 0);
  } finally {
    await srv.close();
  }
});
