// Notification preferences, push subscriptions (owner-bound) and test push.
import { HttpError, Reply } from '../http.js';
import { transaction } from '../db.js';
import { classify, validateSubscription } from '../push.js';
import { isValidClock } from '../time.js';
import { bad, bool, limit } from '../validate.js';

const MAX_SUBSCRIPTIONS = 10;

function prefsView(p) {
  return {
    buddyMilestones: !!p.buddy_milestones,
    muted: !!p.muted,
    quietEnabled: !!p.quiet_enabled,
    quietStart: p.quiet_start,
    quietEnd: p.quiet_end,
  };
}

export function register(router, ctx) {
  const { db, clock, limiters, vapid, transport } = ctx;

  router.add('GET', '/api/push/config', () => ({ vapidPublicKey: vapid.publicKey }));

  router.add('GET', '/api/notifications', ({ user }) => {
    const p = db.prepare('SELECT * FROM notification_prefs WHERE user_id = ?').get(user);
    const devices = db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?').get(user).n;
    return { prefs: prefsView(p), devices };
  });

  router.add('PUT', '/api/notifications', async ({ json, user }) => {
    const b = await json();
    const buddyMilestones = bool(b.buddyMilestones, 'buddyMilestones');
    const muted = bool(b.muted, 'muted');
    const quietEnabled = bool(b.quietEnabled, 'quietEnabled');
    if (!isValidClock(b.quietStart)) throw bad('quietStart', 'Invalid quiet-hours start.');
    if (!isValidClock(b.quietEnd)) throw bad('quietEnd', 'Invalid quiet-hours end.');
    const now = clock();
    transaction(db, () => {
      db.prepare('UPDATE notification_prefs SET buddy_milestones = ?, muted = ?, quiet_enabled = ?, quiet_start = ?, quiet_end = ?, updated_at = ? WHERE user_id = ?')
        .run(+buddyMilestones, +muted, +quietEnabled, b.quietStart, b.quietEnd, now, user);
      if (!buddyMilestones || muted) {
        db.prepare(`UPDATE outbox SET status = 'cancelled', last_result = ?, claim_token = NULL, updated_at = ?
                    WHERE recipient_id = ? AND status IN ('pending','sending')`).run(muted ? 'muted' : 'recipient_opted_out', now, user);
      }
    });
    return { prefs: prefsView(db.prepare('SELECT * FROM notification_prefs WHERE user_id = ?').get(user)) };
  });

  // Registers this browser for the signed-in account and binds it to the
  // current session. An endpoint already owned by another account is refused.
  router.add('POST', '/api/push/subscriptions', async ({ json, user, session }) => {
    limit(limiters.subscribe, user);
    const sub = validateSubscription((await json()).subscription);
    const now = clock();
    transaction(db, () => {
      const existing = db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(sub.endpoint);
      if (existing && existing.user_id !== user) {
        throw new HttpError(409, 'subscription_conflict', 'This device is still registered to another account. Sign that account out on this device first.');
      }
      if (existing) {
        db.prepare('UPDATE push_subscriptions SET p256dh = ?, auth = ?, session_id = ? WHERE id = ?').run(sub.p256dh, sub.auth, session.sessionId, existing.id);
      } else {
        db.prepare('INSERT INTO push_subscriptions (user_id, session_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(user, session.sessionId, sub.endpoint, sub.p256dh, sub.auth, now);
        db.prepare(`DELETE FROM push_subscriptions WHERE user_id = ? AND id NOT IN
                    (SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)`).run(user, user, MAX_SUBSCRIPTIONS);
      }
    });
    return new Reply(201, { registered: true });
  });

  router.add('POST', '/api/push/subscriptions/check', async ({ json, user }) => {
    const b = await json();
    if (typeof b.endpoint !== 'string') return { registered: false };
    return { registered: !!db.prepare('SELECT 1 FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').get(b.endpoint, user) };
  });

  router.add('POST', '/api/push/subscriptions/delete', async ({ json, user }) => {
    const b = await json();
    if (typeof b.endpoint === 'string') {
      db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(b.endpoint, user);
    }
    return { ok: true };
  });

  // Sends only to the caller's own devices. Reports the push service's answer,
  // which means "accepted for delivery", not "seen on the phone".
  router.add('POST', '/api/push/test', async ({ user }) => {
    limit(limiters.testPush, user);
    const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(user);
    if (!subs.length) throw new HttpError(409, 'no_device', 'Turn on notifications on this device first.');
    const results = [];
    for (const sub of subs) {
      const r = await transport(sub, { title: 'Gym Together', body: 'Test notification. Notifications are working on this device.', tag: 'gt-test', url: '/#/settings' });
      const kind = classify(r);
      if (kind === 'gone') db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
      else if (kind === 'accepted') db.prepare('UPDATE push_subscriptions SET last_success_at = ?, last_status = ? WHERE id = ?').run(clock(), r.status, sub.id);
      results.push({ status: r.status, outcome: kind });
    }
    return { results };
  });
}
