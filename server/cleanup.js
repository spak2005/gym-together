// Bounded housekeeping: expired sessions (and their push subscriptions),
// abandoned drafts and their photos, orphan photos, old finished outbox rows.
import { deletePhotoFile } from './photos.js';

const ORPHAN_PHOTO_MS = 48 * 3600_000;
const OUTBOX_KEEP_MS = 30 * 24 * 3600_000;

export function runCleanup(ctx) {
  const { db, config, clock, limiters } = ctx;
  const now = clock();
  try {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    db.prepare('DELETE FROM drafts WHERE expires_at <= ?').run(now);
    const orphans = db
      .prepare(
        `SELECT * FROM photos p WHERE p.created_at <= ?
         AND NOT EXISTS (SELECT 1 FROM meals m WHERE m.photo_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.photo_id = p.id) LIMIT 500`,
      )
      .all(now - ORPHAN_PHOTO_MS);
    for (const row of orphans) {
      db.prepare('DELETE FROM photos WHERE id = ?').run(row.id);
      deletePhotoFile(config, row);
    }
    db.prepare(`DELETE FROM outbox WHERE status IN ('sent','failed','cancelled','expired') AND updated_at <= ?`).run(now - OUTBOX_KEEP_MS);
    db.prepare('DELETE FROM invites WHERE expires_at <= ? AND redeemed_at IS NULL').run(now - OUTBOX_KEEP_MS);
    for (const l of Object.values(limiters)) l.sweep(now);
  } catch (err) {
    ctx.log(`cleanup failed: ${err.message}`);
  }
}
