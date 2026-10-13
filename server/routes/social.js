// Invites, buddy links and directional sharing. A link alone discloses nothing;
// each person turns on what the other may see, and can turn it off at any time.
import { HttpError, Reply } from '../http.js';
import { transaction } from '../db.js';
import { randomToken, sha256 } from '../auth.js';
import { calorieStatus, carbTarget, carbsConsumed, carbsRemaining, dayTotals, goalHolds, mealView, targetFor } from '../ledger.js';
import { localDateOf } from '../time.js';
import { bool, idParam, limit } from '../validate.js';

const INVITE_TTL_MS = 72 * 3600_000;

// Cancels queued milestone pushes from `ownerId` to `viewerId` (both if `both`).
export function cancelJobsBetween(db, ownerId, viewerId, reason, now, both = false) {
  const sql = `UPDATE outbox SET status = 'cancelled', last_result = ?, claim_token = NULL, updated_at = ?
    WHERE status IN ('pending','sending') AND recipient_id = ? AND event_id IN (SELECT id FROM goal_events WHERE user_id = ?)`;
  db.prepare(sql).run(reason, now, viewerId, ownerId);
  if (both) db.prepare(sql).run(reason, now, ownerId, viewerId);
}

function grantView(g) {
  return { progress: !!g?.share_progress, targets: !!g?.share_targets, meals: !!g?.share_meals };
}

// Everything a viewer may currently see about the owner's local day. Hidden
// targets never appear, not even as a status, ratio or "remaining" — that
// includes the carbohydrate goal, which is part of the targets.
export function buddyDay(db, link, ownerId, viewerId, now) {
  const g = db.prepare('SELECT * FROM share_grants WHERE owner_id = ? AND viewer_id = ? AND link_id = ?').get(ownerId, viewerId, link.id);
  const owner = db
    .prepare('SELECT u.handle, p.display_name, p.timezone FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE u.id = ?')
    .get(ownerId);
  const out = {
    linkId: link.id,
    displayName: owner.display_name || owner.handle,
    asOf: now,
    sharing: grantView(g),
  };
  if (!g || !(g.share_progress || g.share_targets || g.share_meals) || !owner.timezone) return out;
  const date = localDateOf(now, owner.timezone);
  out.localDate = date; // the owner's local day, so labels follow their clock
  const totals = dayTotals(db, ownerId, date);
  const target = targetFor(db, ownerId, date);
  if (g.share_progress) {
    // Consumed carbohydrate is progress data: the known subtotal and coverage only.
    const c = carbsConsumed(totals);
    out.progress = { mealCount: totals.count, kcal: totals.kcal, proteinG: totals.protein, carbsKnownG: c.knownG, mealsWithoutCarbs: c.mealsWithoutCarbs };
    // Milestones say only that a goal holds now, never the target or a ratio.
    out.goalsReached = db.prepare('SELECT goal FROM goal_events WHERE user_id = ? AND local_date = ?').all(ownerId, date)
      .map((r) => r.goal)
      .filter((goal) => goalHolds(goal, totals, target));
  }
  if (g.share_targets && target) {
    // Weight is private, so no g/kg; the budget flag is the owner's own business.
    const carbs = carbTarget(target);
    out.target = { kcalLow: target.kcal_low, kcalHigh: target.kcal_high, proteinG: target.protein_g, carbsG: carbs.g };
    if (g.share_progress) {
      out.status = calorieStatus(totals, target);
      out.carbsRemaining = carbsRemaining(carbs, carbsConsumed(totals));
    }
  }
  if (g.share_meals) {
    out.meals = db
      .prepare('SELECT * FROM meals WHERE user_id = ? AND local_date = ? AND deleted_at IS NULL ORDER BY consumed_at, id')
      .all(ownerId, date)
      .map((m) => {
        const v = mealView(m);
        return { id: v.id, name: v.name, serving: v.serving, kcal: v.kcal, proteinG: v.proteinG, carbsG: v.carbsG, consumedAt: v.consumedAt, photoUrl: v.photoUrl };
      });
  }
  return out;
}

export function register(router, ctx) {
  const { db, clock, limiters } = ctx;

  function myLink(user, linkId) {
    const link = db.prepare('SELECT * FROM buddy_links WHERE id = ? AND (user_low = ? OR user_high = ?)').get(idParam(linkId), user, user);
    if (!link) throw new HttpError(404, 'not_found', 'That buddy link no longer exists.');
    return { link, other: link.user_low === user ? link.user_high : link.user_low };
  }

  // ----- Invites -----
  router.add('POST', '/api/invites', ({ user }) => {
    limit(limiters.invite, user);
    const token = randomToken(24);
    const now = clock();
    const info = db.prepare('INSERT INTO invites (inviter_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(user, sha256(token), now, now + INVITE_TTL_MS);
    // The raw token is returned once and never stored.
    return new Reply(201, { invite: { id: Number(info.lastInsertRowid), token, expiresAt: now + INVITE_TTL_MS } });
  });

  router.add('GET', '/api/invites', ({ user }) => {
    const rows = db
      .prepare('SELECT id, created_at, expires_at FROM invites WHERE inviter_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY id DESC')
      .all(user, clock());
    return { invites: rows.map((r) => ({ id: r.id, createdAt: r.created_at, expiresAt: r.expires_at })) };
  });

  router.add('DELETE', '/api/invites/:id', ({ params, user }) => {
    const r = db.prepare('UPDATE invites SET revoked_at = ? WHERE id = ? AND inviter_id = ? AND revoked_at IS NULL AND redeemed_at IS NULL')
      .run(clock(), idParam(params.id), user);
    if (r.changes !== 1) throw new HttpError(404, 'not_found', 'That invite is no longer active.');
    return { ok: true };
  });

  router.add('POST', '/api/invites/redeem', async ({ json, user }) => {
    limit(limiters.redeem, user);
    const b = await json();
    if (typeof b.token !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(b.token)) {
      throw new HttpError(410, 'invite_invalid', 'This invite link isn’t valid any more. Ask for a new one.');
    }
    const now = clock();
    const linkId = transaction(db, () => {
      const inv = db.prepare('SELECT * FROM invites WHERE token_hash = ?').get(sha256(b.token));
      if (!inv || inv.revoked_at || inv.redeemed_at || inv.expires_at <= now) {
        throw new HttpError(410, 'invite_invalid', 'This invite link isn’t valid any more. Ask for a new one.');
      }
      if (inv.inviter_id === user) throw new HttpError(400, 'self_invite', 'That’s your own invite. Send it to your buddy instead.');
      const [lo, hi] = inv.inviter_id < user ? [inv.inviter_id, user] : [user, inv.inviter_id];
      if (db.prepare('SELECT 1 FROM buddy_links WHERE user_low = ? AND user_high = ?').get(lo, hi)) {
        throw new HttpError(409, 'already_linked', 'You’re already buddies.');
      }
      const claimed = db.prepare('UPDATE invites SET redeemed_at = ?, redeemed_by = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL')
        .run(now, user, inv.id);
      if (claimed.changes !== 1) throw new HttpError(410, 'invite_invalid', 'This invite link isn’t valid any more. Ask for a new one.');
      const id = Number(db.prepare('INSERT INTO buddy_links (user_low, user_high, created_at) VALUES (?, ?, ?)').run(lo, hi, now).lastInsertRowid);
      // Nothing is shared until each person chooses to share.
      const g = db.prepare('INSERT INTO share_grants (link_id, owner_id, viewer_id, updated_at) VALUES (?, ?, ?, ?)');
      g.run(id, lo, hi, now);
      g.run(id, hi, lo, now);
      return id;
    });
    return new Reply(201, { linkId });
  });

  // ----- Buddies -----
  router.add('GET', '/api/buddies', ({ user }) => {
    const now = clock();
    const links = db.prepare('SELECT * FROM buddy_links WHERE user_low = ? OR user_high = ? ORDER BY id').all(user, user);
    return {
      buddies: links.map((link) => {
        const other = link.user_low === user ? link.user_high : link.user_low;
        const mine = db.prepare('SELECT * FROM share_grants WHERE owner_id = ? AND viewer_id = ?').get(user, other);
        return { linkId: link.id, since: link.created_at, iShare: grantView(mine), day: buddyDay(db, link, other, user, now) };
      }),
    };
  });

  router.add('GET', '/api/buddies/:linkId', ({ params, user }) => {
    const { link, other } = myLink(user, params.linkId);
    const mine = db.prepare('SELECT * FROM share_grants WHERE owner_id = ? AND viewer_id = ?').get(user, other);
    return { linkId: link.id, since: link.created_at, iShare: grantView(mine), day: buddyDay(db, link, other, user, clock()) };
  });

  router.add('PUT', '/api/buddies/:linkId/sharing', async ({ params, user, json }) => {
    const { link, other } = myLink(user, params.linkId);
    const b = await json();
    const progress = bool(b.progress, 'progress');
    const targets = bool(b.targets, 'targets');
    const meals = bool(b.meals, 'meals');
    const now = clock();
    transaction(db, () => {
      db.prepare('UPDATE share_grants SET share_progress = ?, share_targets = ?, share_meals = ?, updated_at = ? WHERE owner_id = ? AND viewer_id = ? AND link_id = ?')
        .run(+progress, +targets, +meals, now, user, other, link.id);
      if (!progress) cancelJobsBetween(db, user, other, 'sharing_off', now);
    });
    return { iShare: { progress, targets, meals } };
  });

  router.add('DELETE', '/api/buddies/:linkId', ({ params, user }) => {
    const { link, other } = myLink(user, params.linkId);
    const now = clock();
    transaction(db, () => {
      cancelJobsBetween(db, user, other, 'unlinked', now, true);
      db.prepare('DELETE FROM buddy_links WHERE id = ?').run(link.id); // grants cascade
    });
    return { ok: true };
  });
}
