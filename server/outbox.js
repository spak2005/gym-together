// Outbox dispatcher. Jobs are claimed atomically (safe with several
// dispatchers or after a crash), every consent/validity rule is rechecked just
// before sending, and transient failures retry with bounded backoff. Delivery
// is at-least-once to the push service: a crash after the service accepts a
// message but before we record it can resend once. Acceptance by the push
// service is not proof the phone displayed the notification.
import crypto from 'node:crypto';
import { classify } from './push.js';
import { dayTotals, goalHolds, targetFor } from './ledger.js';
import { inQuietHours, localDateOf, quietHoursEnd } from './time.js';

export const MAX_ATTEMPTS = 5;
const CLAIM_MS = 60_000;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 30 * 60_000;

export function backoffMs(attempts, retryAfterHeader) {
  let ms = Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
  const ra = Number(retryAfterHeader);
  if (Number.isFinite(ra) && ra > 0) ms = Math.min(Math.max(ms, ra * 1000), MAX_BACKOFF_MS);
  return ms;
}

export function claimJobs(db, now, limit = 20) {
  const token = crypto.randomUUID();
  return db
    .prepare(
      `UPDATE outbox SET status = 'sending', claim_token = ?, claimed_until = ?, updated_at = ?
       WHERE id IN (
         SELECT id FROM outbox
         WHERE (status = 'pending' AND next_attempt_at <= ?)
            OR (status = 'sending' AND claimed_until <= ?)
         ORDER BY next_attempt_at LIMIT ?)
       RETURNING *`,
    )
    .all(token, now + CLAIM_MS, now, now, now, limit);
}

function finish(db, job, fields, now) {
  const sets = Object.keys(fields).map((k) => `${k} = ?`);
  return db
    .prepare(`UPDATE outbox SET ${sets.join(', ')}, claim_token = NULL, claimed_until = NULL, updated_at = ? WHERE id = ? AND claim_token = ?`)
    .run(...Object.values(fields), now, job.id, job.claim_token).changes === 1;
}

function dayPhrase(eventDate, actorToday) {
  if (eventDate === actorToday) return 'today';
  const [y, m, d] = eventDate.split('-').map(Number);
  return 'on ' + new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

export function buildPayload(actorName, goal, eventDate, actorToday, linkId) {
  const when = dayPhrase(eventDate, actorToday);
  const body = goal === 'protein'
    ? `${actorName} reached their protein target ${when}.`
    : `${actorName} is within their calorie range ${when}.`;
  return { title: 'Gym Together', body, tag: `gt-goal-${goal}-${eventDate}`, url: `/#/buddy/${linkId}` };
}

// Decides what to do with a claimed job right now. Pure DB reads.
export function evaluateJob(db, job, now) {
  if (job.expires_at <= now) return { action: 'expire', reason: 'stale' };
  const event = db.prepare('SELECT * FROM goal_events WHERE id = ?').get(job.event_id);
  const sub = db.prepare('SELECT * FROM push_subscriptions WHERE id = ? AND user_id = ?').get(job.subscription_id, job.recipient_id);
  if (!event || !sub) return { action: 'cancel', reason: 'gone' };
  const grant = db
    .prepare(
      `SELECT g.*, l.id AS link_id FROM share_grants g JOIN buddy_links l ON l.id = g.link_id
       WHERE g.owner_id = ? AND g.viewer_id = ?`,
    )
    .get(event.user_id, job.recipient_id);
  if (!grant) return { action: 'cancel', reason: 'unlinked' };
  if (!grant.share_progress) return { action: 'cancel', reason: 'sharing_off' };
  const prefs = db.prepare('SELECT * FROM notification_prefs WHERE user_id = ?').get(job.recipient_id);
  if (!prefs || !prefs.buddy_milestones) return { action: 'cancel', reason: 'recipient_opted_out' };
  if (prefs.muted) return { action: 'cancel', reason: 'muted' };
  const target = targetFor(db, event.user_id, event.local_date);
  if (!goalHolds(event.goal, dayTotals(db, event.user_id, event.local_date), target)) {
    return { action: 'cancel', reason: 'no_longer_true' };
  }
  const recipientTz = db.prepare('SELECT timezone FROM profiles WHERE user_id = ?').get(job.recipient_id)?.timezone ?? 'UTC';
  if (prefs.quiet_enabled && inQuietHours(now, recipientTz, prefs.quiet_start, prefs.quiet_end)) {
    const resume = quietHoursEnd(now, recipientTz, prefs.quiet_start, prefs.quiet_end);
    if (resume >= job.expires_at) return { action: 'expire', reason: 'quiet_hours_stale' };
    return { action: 'defer', until: resume };
  }
  const actor = db.prepare('SELECT display_name, timezone FROM profiles WHERE user_id = ?').get(event.user_id);
  const payload = buildPayload(actor?.display_name ?? 'Your buddy', event.goal, event.local_date, localDateOf(now, actor?.timezone ?? 'UTC'), grant.link_id);
  return { action: 'send', sub, payload };
}

export function createDispatcher({ db, transport, clock = Date.now, log = () => {} }) {
  let running = false;
  let timer = null;

  async function processJob(job) {
    const now = clock();
    const decision = evaluateJob(db, job, now);
    if (decision.action === 'cancel') return finish(db, job, { status: 'cancelled', last_result: decision.reason }, now), decision.reason;
    if (decision.action === 'expire') return finish(db, job, { status: 'expired', last_result: decision.reason }, now), decision.reason;
    if (decision.action === 'defer') return finish(db, job, { status: 'pending', next_attempt_at: decision.until, last_result: 'deferred_quiet_hours' }, now), 'deferred';

    const attempts = job.attempts + 1;
    const result = await transport(decision.sub, decision.payload);
    const kind = classify(result);
    const t = clock();
    if (kind === 'accepted') {
      finish(db, job, { status: 'sent', attempts, last_result: `accepted ${result.status}` }, t);
      db.prepare('UPDATE push_subscriptions SET last_success_at = ?, last_status = ? WHERE id = ?').run(t, result.status, decision.sub.id);
      return 'sent';
    }
    if (kind === 'gone') {
      // Terminal: the browser subscription no longer exists. Removing it also
      // removes its queued jobs (FK cascade), including this one.
      db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(decision.sub.id);
      log(`push subscription ${decision.sub.id} removed after ${result.status}`);
      return 'gone';
    }
    if (kind === 'retry' && attempts < MAX_ATTEMPTS) {
      const next = t + backoffMs(attempts, result.retryAfter);
      if (next >= job.expires_at) return finish(db, job, { status: 'expired', attempts, last_result: `retry_stale ${result.status}` }, t), 'expired';
      finish(db, job, { status: 'pending', attempts, next_attempt_at: next, last_result: `retry ${result.status}` }, t);
      return 'retry';
    }
    finish(db, job, { status: 'failed', attempts, last_result: `failed ${result.status}` }, t);
    return 'failed';
  }

  async function runOnce() {
    if (running) return [];
    running = true;
    try {
      const outcomes = [];
      for (;;) {
        const jobs = claimJobs(db, clock());
        if (!jobs.length) break;
        for (const job of jobs) {
          try {
            outcomes.push(await processJob(job));
          } catch (err) {
            log(`outbox job ${job.id} error: ${err.message}`);
            finish(db, job, { status: 'pending', next_attempt_at: clock() + BASE_BACKOFF_MS, last_result: 'internal_error' }, clock());
            outcomes.push('error');
          }
        }
      }
      return outcomes;
    } finally {
      running = false;
    }
  }

  return {
    runOnce,
    start(intervalMs) {
      timer = setInterval(() => runOnce().catch((e) => log(`dispatcher: ${e.message}`)), intervalMs);
      timer.unref();
    },
    nudge(delayMs = 0) {
      setTimeout(() => runOnce().catch((e) => log(`dispatcher: ${e.message}`)), delayMs).unref();
    },
    stop() {
      clearInterval(timer);
    },
  };
}
