// Consumed-meal ledger, day totals and milestone events. Every ledger change
// runs inside one transaction that also evaluates goals and enqueues outbox
// jobs, so a meal, its goal event and its push jobs commit or roll back together.
import { transaction } from './db.js';
import { localDateOf } from './time.js';
import { autoCarbs, carbBudgetFlag, CARB_METHOD } from './nutrition.js';

const OUTBOX_TTL_MS = 12 * 3600_000;

export function targetFor(db, userId, localDate) {
  return db
    .prepare(
      `SELECT * FROM target_versions WHERE user_id = ? AND effective_date <= ?
       ORDER BY effective_date DESC, id DESC LIMIT 1`,
    )
    .get(userId, localDate) ?? null;
}

export function dayTotals(db, userId, localDate) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(kcal), 0) AS kcal, COALESCE(SUM(protein_g), 0) AS protein,
         COALESCE(SUM(carbs_g), 0) AS carbs, COUNT(carbs_g) AS carbs_known
       FROM meals WHERE user_id = ? AND local_date = ? AND deleted_at IS NULL`,
    )
    .get(userId, localDate);
  return { count: row.count, kcal: row.kcal, protein: row.protein, carbs: row.carbs, carbsKnown: row.carbs_known };
}

// Carbohydrate consumed so far: the known subtotal and how many meals have no
// carb value. With unknown meals the true total is at least the subtotal.
export function carbsConsumed(totals) {
  return {
    knownG: Math.round(totals.carbs * 10) / 10,
    mealsWithCarbs: totals.carbsKnown,
    mealsWithoutCarbs: totals.count - totals.carbsKnown,
    complete: totals.count > 0 && totals.carbsKnown === totals.count,
  };
}

// The carbohydrate goal of a target version. Legacy versions (carbs_mode
// NULL) and 'auto' derive it from that version's own calories and protein,
// so no stored history is rewritten. g/kg only when a weight is known.
export function carbTarget(t, weightKg = null) {
  if (!t) return null;
  const budget = { kcalLow: t.kcal_low, kcalHigh: t.kcal_high, proteinG: t.protein_g };
  const manual = t.carbs_mode === 'manual' && t.carbs_g != null;
  let g = null;
  let reason = null;
  if (manual) g = t.carbs_g;
  else {
    const a = autoCarbs(budget);
    if (a.ok) g = a.carbsG;
    else reason = a.reason;
  }
  return {
    g,
    mode: manual ? 'manual' : 'auto',
    method: manual ? 'manual' : CARB_METHOD,
    reason, // why there is no automatic target (null when there is one)
    flag: g === null ? null : carbBudgetFlag(budget, g),
    gPerKg: g !== null && weightKg ? Math.round((g / weightKg) * 10) / 10 : null,
  };
}

// Remaining carbohydrate: exact only when every meal of the day has a value.
// With unknown meals it is an upper bound ("at most"); with nothing logged
// there is no consumed figure at all.
export function carbsRemaining(target, consumed) {
  if (!target || target.g === null) return null;
  if (consumed.mealsWithCarbs + consumed.mealsWithoutCarbs === 0) return { g: target.g, exact: false, nothingLogged: true };
  const left = Math.round((target.g - consumed.knownG) * 10) / 10;
  return { g: left, exact: consumed.complete, atMost: !consumed.complete, nothingLogged: false };
}

export function calorieStatus(totals, target) {
  if (!target || totals.count === 0) return null;
  if (totals.kcal < target.kcal_low) return 'below';
  if (totals.kcal > target.kcal_high) return 'above';
  return 'in_range';
}

export function goalHolds(goal, totals, target) {
  if (!target) return false;
  if (goal === 'protein') return totals.protein >= target.protein_g;
  return totals.kcal >= target.kcal_low && totals.kcal <= target.kcal_high;
}

export function profileTimezone(db, userId) {
  return db.prepare('SELECT timezone FROM profiles WHERE user_id = ?').get(userId)?.timezone ?? 'UTC';
}

/**
 * Runs `mutate` in a transaction and evaluates goals for every local date it
 * touched. A goal event is created only on a transition caused by this change:
 *  - protein: from below target to >= target;
 *  - calories: from below the range into it (jumping past it, or coming down
 *    from above, is not an achievement).
 * Events are unique per user/day/goal, so edit-down-and-back-up never repeats.
 * Only events for the user's current local day notify buddies (no backdated flood).
 */
export function ledgerChange(db, config, userId, now, mutate) {
  return transaction(db, () => {
    const result = mutate();
    const dates = [...new Set(result.dates)];
    const today = localDateOf(now, profileTimezone(db, userId));
    const newGoals = [];
    for (const date of dates) {
      const before = result.before.get(date) ?? { count: 0, kcal: 0, protein: 0 };
      const after = dayTotals(db, userId, date);
      const target = targetFor(db, userId, date);
      if (!target) continue;
      const checks = {
        protein: before.protein < target.protein_g && after.protein >= target.protein_g,
        calorie_range: before.kcal < target.kcal_low && goalHolds('calorie_range', after, target),
      };
      for (const [goal, reached] of Object.entries(checks)) {
        if (!reached) continue;
        const notify = date === today ? 1 : 0;
        const ins = db
          .prepare(
            `INSERT INTO goal_events (user_id, local_date, goal, target_version_id, notify, created_at)
             VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, local_date, goal) DO NOTHING RETURNING id`,
          )
          .get(userId, date, goal, target.id, notify, now);
        if (!ins) continue;
        if (date === today) newGoals.push(goal);
        if (notify) enqueueOutbox(db, config, userId, ins.id, now);
      }
    }
    return { ...result.value, newGoals };
  });
}

// Creates one job per eligible recipient subscription. Mute/quiet hours and all
// consent are rechecked again at send time.
function enqueueOutbox(db, config, actorId, eventId, now) {
  const subs = db
    .prepare(
      `SELECT ps.id AS subscription_id, g.viewer_id
       FROM share_grants g
       JOIN notification_prefs np ON np.user_id = g.viewer_id AND np.buddy_milestones = 1 AND np.muted = 0
       JOIN push_subscriptions ps ON ps.user_id = g.viewer_id
       WHERE g.owner_id = ? AND g.share_progress = 1`,
    )
    .all(actorId);
  const insert = db.prepare(
    `INSERT INTO outbox (event_id, recipient_id, subscription_id, status, next_attempt_at, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  for (const s of subs) {
    insert.run(eventId, s.viewer_id, s.subscription_id, now + config.pushGraceMs, now + OUTBOX_TTL_MS, now, now);
  }
}

export function snapshot(db, userId, dates) {
  const m = new Map();
  for (const d of dates) m.set(d, dayTotals(db, userId, d));
  return m;
}

export function mealView(row) {
  return {
    id: row.id,
    name: row.name,
    serving: row.serving,
    kcal: row.kcal,
    proteinG: row.protein_g,
    carbsG: row.carbs_g ?? null, // null = unknown, 0 = known zero
    source: row.source,
    localDate: row.local_date,
    timezone: row.timezone,
    consumedAt: row.consumed_at,
    photoUrl: row.photo_id ? `/api/photos/${row.photo_id}` : null,
    estimate: row.estimate_json ? JSON.parse(row.estimate_json) : null,
  };
}
