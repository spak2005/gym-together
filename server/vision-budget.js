// App-side daily budget for a hosted photo-estimate provider. This is the
// app's own limit, NOT a provider-account spending cap: it bounds what this
// app may send, persisted in SQLite so it survives restarts and serializes
// concurrent requests (BEGIN IMMEDIATE). Amounts are micro-USD.
import { transaction } from './db.js';

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// Cost of a completed request from the provider's reported usage.
export function usageMicro(usage, prices) {
  const inTok = Number(usage?.prompt_tokens) || 0;
  const outTok = Number(usage?.completion_tokens) || 0;
  return Math.ceil(inTok * prices.inputPerM + outTok * prices.outputPerM); // $/M tokens == micro-USD/token
}

export function createBudget(db, { dailyUsd, perUserDaily, reserveMicro, prices, clock = Date.now }) {
  if (!(dailyUsd > 0) || !(perUserDaily > 0) || !(reserveMicro > 0)) throw new Error('A positive daily budget, per-user limit and reservation are required for a hosted provider.');
  const capMicro = Math.round(dailyUsd * 1_000_000);
  const counted = "COALESCE(actual_micro, reserved_micro)";

  return {
    capMicro,
    reserveMicro,
    // Returns a reservation id, or null when today's app budget or the
    // person's daily estimate count would be exceeded.
    // `amount` is this request's own worst case (defaults to the configured one).
    reserve(userId, amount = reserveMicro) {
      if (!(amount > 0)) throw new Error('A positive reservation is required.');
      const now = clock();
      const day = utcDay(now);
      return transaction(db, () => {
        const spent = db.prepare(`SELECT COALESCE(SUM(${counted}), 0) AS m FROM vision_spend WHERE day = ? AND status != 'released'`).get(day).m;
        if (spent + amount > capMicro) return null;
        const mine = db.prepare("SELECT COUNT(*) AS n FROM vision_spend WHERE day = ? AND user_id = ? AND status != 'released'").get(day, userId).n;
        if (mine >= perUserDaily) return null;
        return Number(db.prepare("INSERT INTO vision_spend (day, user_id, reserved_micro, status, created_at, updated_at) VALUES (?, ?, ?, 'reserved', ?, ?)")
          .run(day, userId, Math.ceil(amount), now, now).lastInsertRowid);
      });
    },
    // Without reported usage the worst-case reservation stays as the amount.
    settle(id, usage) {
      const actual = usage && Number.isFinite(Number(usage.prompt_tokens)) ? usageMicro(usage, prices) : null;
      db.prepare("UPDATE vision_spend SET status = 'settled', actual_micro = COALESCE(?, reserved_micro), updated_at = ? WHERE id = ? AND status = 'reserved'").run(actual, clock(), id);
    },
    // The provider certainly did not run the request (never sent, or refused before work).
    release(id) {
      db.prepare("UPDATE vision_spend SET status = 'released', actual_micro = 0, updated_at = ? WHERE id = ? AND status = 'reserved'").run(clock(), id);
    },
    // Outcome unknown (timeout, network, 5xx): keep the full reservation counted.
    unknown(id) {
      db.prepare("UPDATE vision_spend SET status = 'unknown', updated_at = ? WHERE id = ? AND status = 'reserved'").run(clock(), id);
    },
    // Estimates this person may still start today (persisted, so it survives restarts).
    leftFor(userId) {
      const day = utcDay(clock());
      const mine = db.prepare("SELECT COUNT(*) AS n FROM vision_spend WHERE day = ? AND user_id = ? AND status != 'released'").get(day, userId).n;
      return Math.max(0, perUserDaily - mine);
    },
    today() {
      const day = utcDay(clock());
      return db.prepare(`SELECT COUNT(*) AS requests, COALESCE(SUM(${counted}), 0) AS micro FROM vision_spend WHERE day = ? AND status != 'released'`).get(day);
    },
  };
}
