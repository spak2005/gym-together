// Drafts (never counted), confirmed meals (the ledger), photos, weights, trends.
import fs from 'node:fs';
import { HttpError, Reply, readBody, readJson } from '../http.js';
import { randomToken } from '../auth.js';
import { transaction } from '../db.js';
import { deletePhotoFile, parseMultipart, photoPath, storePhoto } from '../photos.js';
import { VisionError } from '../vision.js';
import { calorieStatus, carbsConsumed, carbsRemaining, dayTotals, ledgerChange, mealView, snapshot, targetFor } from '../ledger.js';
import { addDays, isValidClock, isValidLocalDate, localDateOf, zonedTimeToUtc } from '../time.js';
import { targetView } from './account.js';
import { bad, freeText, idParam, limit, num, optNum, text } from '../validate.js';
import { NOTE_LIMITS } from '../vision-hosted.js';
import { toKg } from '../nutrition.js';

const BACKDATE_DAYS = 60;

function requireProfile(db, user) {
  const p = db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(user);
  if (!p) throw new HttpError(409, 'onboarding_required', 'Finish setting up your profile first.');
  return p;
}

// The person's notes for an estimate. All optional; normalized and bounded
// here so stored drafts, the model request and its cost reservation all see
// the same text. `description` is the free food description shown with the
// photo; the other fields remain for older clients.
const NOTE_LABELS = { description: 'Description', portion: 'Portion', preparation: 'Preparation', ingredients: 'Ingredients', answer: 'Answer' };
function readContext(src, fields = ['description', 'portion', 'preparation', 'ingredients']) {
  const out = {};
  for (const k of fields) out[k] = freeText(src[k], NOTE_LIMITS[k], k, NOTE_LABELS[k]);
  return out;
}
const sameContext = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function draftView(d, pending = false) {
  return {
    id: d.id,
    photoUrl: d.photo_id ? `/api/photos/${d.photo_id}` : null,
    context: JSON.parse(d.context_json),
    estimateStatus: pending ? 'pending' : d.estimate_status,
    estimate: d.estimate_json ? JSON.parse(d.estimate_json) : null,
    estimateError: d.estimate_error,
  };
}

// Works out which local day/instant a meal belongs to. Without an explicit
// date it is "now" in the profile timezone; an explicit date is a deliberate
// backdate/correction and keeps that date.
function resolveWhen(b, tz, now) {
  const today = localDateOf(now, tz);
  let date = today;
  if (b.localDate !== undefined && b.localDate !== null && b.localDate !== '') {
    if (!isValidLocalDate(b.localDate)) throw bad('localDate', 'Invalid date.');
    if (b.localDate > today) throw bad('localDate', 'Meals can’t be logged for a future day.');
    if (b.localDate < addDays(today, -BACKDATE_DAYS)) throw bad('localDate', `Meals can be backdated up to ${BACKDATE_DAYS} days.`);
    date = b.localDate;
  }
  if (b.time !== undefined && b.time !== null && b.time !== '') {
    if (!isValidClock(b.time)) throw bad('time', 'Invalid time.');
    const at = zonedTimeToUtc(date, b.time, tz);
    if (at > now + 5 * 60_000) throw bad('time', 'That time is in the future.');
    return { date, at };
  }
  return { date, at: date === today ? now : zonedTimeToUtc(date, '12:00', tz) };
}

function readMealFields(b, partial) {
  const out = {};
  if (!partial || b.name !== undefined) out.name = text(b.name, 80, 'name', 'Meal name') || 'Meal';
  if (!partial || b.serving !== undefined) out.serving = text(b.serving, 160, 'serving', 'Serving');
  if (!partial || b.kcal !== undefined) out.kcal = Math.round(num(b.kcal, 0, 5000, 'kcal', 'Calories'));
  if (!partial || b.proteinG !== undefined) out.proteinG = Math.round(num(b.proteinG, 0, 400, 'proteinG', 'Protein') * 10) / 10;
  // Carbohydrate is optional: absent (older clients) leaves it undecided here,
  // null or '' means unknown, and 0 is a real, known zero.
  if (b.carbsG !== undefined) {
    const c = optNum(b.carbsG, 0, 1000, 'carbsG', 'Carbohydrate');
    out.carbsG = c === null ? null : Math.round(c * 10) / 10;
  }
  return out;
}

export function register(router, ctx) {
  const { db, config, clock, limiters, vision } = ctx;

  router.add('GET', '/api/vision/status', () => vision.status());

  router.add('GET', '/api/day', ({ user, query }) => {
    const p = requireProfile(db, user);
    const today = localDateOf(clock(), p.timezone);
    const date = query.get('date') || today;
    if (!isValidLocalDate(date)) throw bad('date', 'Invalid date.');
    const target = targetFor(db, user, date);
    const totals = dayTotals(db, user, date);
    const tView = targetView(target, p.weight_kg);
    const consumed = carbsConsumed(totals);
    const meals = db
      .prepare('SELECT * FROM meals WHERE user_id = ? AND local_date = ? AND deleted_at IS NULL ORDER BY consumed_at, id')
      .all(user, date)
      .map(mealView);
    const goals = db.prepare('SELECT goal FROM goal_events WHERE user_id = ? AND local_date = ?').all(user, date).map((r) => r.goal);
    return {
      localDate: date,
      today,
      timezone: p.timezone,
      target: tView,
      totals: { count: totals.count, kcal: totals.kcal, proteinG: totals.protein },
      // Additive: known carbohydrate subtotal, coverage, and remaining (exact
      // only when every meal has a carb value; otherwise "at most").
      carbs: { ...consumed, remaining: carbsRemaining(tView?.carbs, consumed) },
      status: calorieStatus(totals, target),
      goalsReached: goals,
      meals,
    };
  });

  // ----- Drafts -----
  router.add('POST', '/api/drafts', async ({ req, user }) => {
    requireProfile(db, user);
    const type = req.headers['content-type'] || '';
    let context = {};
    let photo = null;
    if (type.startsWith('multipart/form-data')) {
      limit(limiters.upload, user);
      const buf = await readBody(req, config.maxUploadBytes + 64 * 1024);
      const form = parseMultipart(buf, type);
      context = readContext(form.fields);
      if (form.files.photo && form.files.photo.length) {
        if (form.files.photo.length > config.maxUploadBytes) throw new HttpError(413, 'too_large', 'That photo is too large.');
        photo = await storePhoto(db, config, user, form.files.photo, clock());
      }
    } else {
      context = readContext(await readJson(req, config.maxJsonBytes));
    }
    const now = clock();
    const id = randomToken(18);
    db.prepare('INSERT INTO drafts (id, user_id, photo_id, context_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, user, photo?.id ?? null, JSON.stringify(context), now, now + config.draftTtlMs);
    return new Reply(201, { draft: draftView(db.prepare('SELECT * FROM drafts WHERE id = ?').get(id)), vision: vision.status() });
  });

  function ownDraft(user, id) {
    const d = db.prepare("SELECT * FROM drafts WHERE id = ? AND user_id = ? AND status = 'open'").get(id, user);
    if (!d) throw new HttpError(404, 'not_found', 'That draft is gone. Start a new entry.');
    return d;
  }

  // Estimate jobs, one per draft (single process). Inference can take about a
  // minute, during which the person may log the meal, discard the draft or
  // stop waiting. Results are written only if the draft is still open and
  // theirs; a consumed draft's late result is dropped. Repeated taps join the
  // running job instead of queueing another expensive inference.
  const jobs = new Map(); // draftId -> { user, controller, promise }
  const DRAFT_GONE = 'This entry was already logged or discarded while the estimate was running. Nothing was changed.';

  function startEstimate(d, user, context, jpeg) {
    const controller = new AbortController();
    const job = { user, controller, context, promise: null };
    // The notes are kept with the draft as soon as an estimate starts, so they
    // survive a stop, a failure or a reload.
    db.prepare("UPDATE drafts SET context_json = ? WHERE id = ? AND user_id = ? AND status = 'open'").run(JSON.stringify(context), d.id, user);
    job.promise = (async () => {
      try {
        const estimate = await vision.estimate({ jpeg, context, signal: controller.signal, userId: user });
        // Replaced by a newer estimate (different notes): this result is stale.
        if (jobs.get(d.id) !== job) return { stale: true };
        // basedOn: the notes this estimate used, so the app can tell when the
        // person has changed them since.
        const r = db.prepare("UPDATE drafts SET estimate_status = ?, estimate_json = ?, estimate_error = NULL WHERE id = ? AND user_id = ? AND status = 'open'")
          .run(estimate.status, JSON.stringify({ ...estimate, basedOn: context }), d.id, user);
        return { written: r.changes === 1 };
      } catch (err) {
        let e = err;
        if (!(e instanceof VisionError)) {
          ctx.log(`estimate failed unexpectedly: ${err?.name || 'Error'}`);
          e = new VisionError('provider_error', 'The estimate failed. Enter the numbers yourself.');
        }
        if (e.code !== 'cancelled' && jobs.get(d.id) === job) {
          db.prepare("UPDATE drafts SET estimate_status = 'failed', estimate_error = ?, estimate_json = NULL WHERE id = ? AND user_id = ? AND status = 'open'")
            .run(e.message, d.id, user);
        }
        return { error: e };
      } finally {
        if (jobs.get(d.id) === job) jobs.delete(d.id);
      }
    })();
    jobs.set(d.id, job);
    return job;
  }

  function cancelEstimate(draftId, user) {
    const job = jobs.get(draftId);
    if (job && job.user === user) job.controller.abort();
  }

  router.add('GET', '/api/drafts/:id', ({ params, user }) => {
    const d = ownDraft(user, params.id);
    return { draft: draftView(d, jobs.has(d.id)) };
  });

  router.add('POST', '/api/drafts/:id/estimate', async ({ params, user, json, res }) => {
    const d = ownDraft(user, params.id);
    const b = await json();
    const context = readContext(b, ['description', 'portion', 'preparation', 'ingredients', 'answer']);
    if (!vision.status().available) {
      throw new HttpError(503, 'vision_unavailable', vision.status().reason);
    }
    if (!d.photo_id) throw bad('photo', 'Add a photo to get an estimate.');
    let job = jobs.get(d.id);
    // Same notes: join the running estimate. Changed notes: the running one
    // would answer an old question, so stop it and start afresh.
    if (job && !sameContext(job.context, context)) {
      job.controller.abort();
      jobs.delete(d.id);
      job = null;
    }
    const created = !job;
    if (!job) {
      limit(limiters.estimate, user);
      const photo = db.prepare('SELECT * FROM photos WHERE id = ? AND user_id = ?').get(d.photo_id, user);
      const jpeg = fs.readFileSync(photoPath(config, photo));
      job = startEstimate(d, user, context, jpeg);
    }
    // New clients: return at once and poll GET /api/drafts/:id (no long-held
    // request for proxies to time out).
    if (b.async === true) return new Reply(202, { draft: draftView(d, true) });

    // Older clients wait for the result. If they disconnect, cancel the job they started.
    if (created) res.on('close', () => !res.writableFinished && job.controller.abort());
    const result = await job.promise;
    const now = db.prepare("SELECT * FROM drafts WHERE id = ? AND user_id = ? AND status = 'open'").get(d.id, user);
    if (!now) throw new HttpError(409, 'draft_gone', DRAFT_GONE);
    if (result.error) {
      if (result.error.code === 'cancelled') throw new HttpError(409, 'estimate_cancelled', 'The estimate was cancelled. Try again or enter the numbers yourself.');
      throw new HttpError(result.error.code === 'budget' ? 429 : 502, `vision_${result.error.code}`, result.error.message);
    }
    return { draft: draftView(now, jobs.has(now.id)) };
  });

  // "Stop waiting": cancel this person's running estimate; the draft stays.
  router.add('DELETE', '/api/drafts/:id/estimate', ({ params, user }) => {
    const d = ownDraft(user, params.id);
    cancelEstimate(d.id, user);
    return { ok: true };
  });

  router.add('DELETE', '/api/drafts/:id', ({ params, user }) => {
    const d = db.prepare("SELECT * FROM drafts WHERE id = ? AND user_id = ? AND status = 'open'").get(params.id, user);
    if (!d) return { ok: true };
    cancelEstimate(d.id, user);
    let photo = null;
    transaction(db, () => {
      db.prepare('DELETE FROM drafts WHERE id = ?').run(d.id);
      if (d.photo_id && !db.prepare('SELECT 1 FROM meals WHERE photo_id = ?').get(d.photo_id)) {
        photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(d.photo_id);
        db.prepare('DELETE FROM photos WHERE id = ?').run(d.photo_id);
      }
    });
    if (photo) deletePhotoFile(config, photo);
    return { ok: true };
  });

  // ----- Meals (the consumed ledger) -----
  router.add('POST', '/api/meals', async ({ json, user }) => {
    const p = requireProfile(db, user);
    const b = await json();
    const requestId = typeof b.requestId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(b.requestId) ? b.requestId : null;
    if (!requestId) throw bad('requestId', 'Missing request id.');
    const fields = readMealFields(b, false);
    const now = clock();
    const when = resolveWhen(b, p.timezone, now);
    const draftId = typeof b.draftId === 'string' ? b.draftId : null;
    const reuse = b.reuse === true;

    const result = ledgerChange(db, config, user, now, () => {
      const existing = db.prepare('SELECT * FROM meals WHERE user_id = ? AND request_id = ?').get(user, requestId);
      if (existing) return { value: { meal: mealView(existing), created: false }, dates: [], before: new Map() };
      let photoId = null;
      let estimateJson = null;
      let source = reuse ? 'reuse' : 'manual';
      let carbsG = fields.carbsG ?? null;
      if (draftId) {
        const d = ownDraft(user, draftId);
        photoId = d.photo_id;
        if (d.estimate_status === 'ok') {
          estimateJson = d.estimate_json;
          source = 'photo_estimate';
          // An older client that cannot show carbs confirms the estimate as
          // is: keep its reference-based carbs only if the calories were not
          // changed (no scaling or guessing from other numbers).
          const est = JSON.parse(d.estimate_json);
          if (fields.carbsG === undefined && Number.isFinite(est.carbsG) && est.kcal === fields.kcal) carbsG = est.carbsG;
        }
        db.prepare('DELETE FROM drafts WHERE id = ?').run(d.id);
      }
      const before = snapshot(db, user, [when.date]);
      const id = Number(
        db.prepare(
          `INSERT INTO meals (user_id, request_id, name, serving, kcal, protein_g, carbs_g, source, photo_id, estimate_json, consumed_at, timezone, local_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(user, requestId, fields.name, fields.serving, fields.kcal, fields.proteinG, carbsG, source, photoId, estimateJson, when.at, p.timezone, when.date, now, now).lastInsertRowid,
      );
      return { value: { meal: mealView(db.prepare('SELECT * FROM meals WHERE id = ?').get(id)), created: true }, dates: [when.date], before };
    });
    // The draft is consumed: stop any estimate still running for it.
    if (draftId) cancelEstimate(draftId, user);
    ctx.afterLedger(result);
    return new Reply(result.created ? 201 : 200, result);
  });

  function ownMeal(user, id) {
    const m = db.prepare('SELECT * FROM meals WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(idParam(id), user);
    if (!m) throw new HttpError(404, 'not_found', 'That meal no longer exists.');
    return m;
  }

  router.add('GET', '/api/meals/:id', ({ params, user }) => ({ meal: mealView(ownMeal(user, params.id)) }));

  router.add('PATCH', '/api/meals/:id', async ({ params, json, user }) => {
    const p = requireProfile(db, user);
    const b = await json();
    const fields = readMealFields(b, true);
    const now = clock();
    const result = ledgerChange(db, config, user, now, () => {
      const m = ownMeal(user, params.id);
      let date = m.local_date;
      let at = m.consumed_at;
      // An explicit date/time change is a correction in the current profile timezone.
      if (b.localDate !== undefined || b.time !== undefined) {
        const when = resolveWhen({ localDate: b.localDate ?? m.local_date, time: b.time }, p.timezone, now);
        date = when.date;
        at = when.at;
      }
      const before = snapshot(db, user, [m.local_date, date]);
      db.prepare(
        `UPDATE meals SET name = ?, serving = ?, kcal = ?, protein_g = ?, carbs_g = ?, local_date = ?, consumed_at = ?,
           timezone = CASE WHEN ? THEN ? ELSE timezone END, updated_at = ? WHERE id = ?`,
      ).run(fields.name ?? m.name, fields.serving ?? m.serving, fields.kcal ?? m.kcal, fields.proteinG ?? m.protein_g,
        fields.carbsG !== undefined ? fields.carbsG : m.carbs_g, date, at,
        date !== m.local_date || at !== m.consumed_at ? 1 : 0, p.timezone, now, m.id);
      return { value: { meal: mealView(db.prepare('SELECT * FROM meals WHERE id = ?').get(m.id)) }, dates: [m.local_date, date], before };
    });
    ctx.afterLedger(result);
    return result;
  });

  router.add('DELETE', '/api/meals/:id', ({ params, user }) => {
    const now = clock();
    let photo = null;
    const result = ledgerChange(db, config, user, now, () => {
      const m = ownMeal(user, params.id);
      const before = snapshot(db, user, [m.local_date]);
      // Soft delete keeps the request id reserved so a late retry can't resurrect it.
      db.prepare('UPDATE meals SET deleted_at = ?, updated_at = ?, photo_id = NULL WHERE id = ?').run(now, now, m.id);
      if (m.photo_id) {
        photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(m.photo_id);
        db.prepare('DELETE FROM photos WHERE id = ?').run(m.photo_id);
      }
      return { value: { deleted: true }, dates: [m.local_date], before };
    });
    if (photo) deletePhotoFile(config, photo);
    return result;
  });

  // Recent meals offered for reuse. Reuse makes a new draft on the client; it never logs anything by itself.
  router.add('GET', '/api/recent-meals', ({ user }) => {
    const rows = db
      .prepare(
        `SELECT name, serving, kcal, protein_g, carbs_g, MAX(consumed_at) AS last FROM meals
         WHERE user_id = ? AND deleted_at IS NULL AND consumed_at >= ?
         GROUP BY name, serving, kcal, protein_g, carbs_g ORDER BY last DESC LIMIT 12`,
      )
      .all(user, clock() - 60 * 86400_000);
    return { recent: rows.map((r) => ({ name: r.name, serving: r.serving, kcal: r.kcal, proteinG: r.protein_g, carbsG: r.carbs_g ?? null })) };
  });

  // ----- Photos: owner, or a linked buddy the owner currently shares meal details with -----
  router.add('GET', '/api/photos/:id', ({ params, user, res }) => {
    const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(params.id);
    let allowed = false;
    if (photo && photo.user_id === user) allowed = true;
    else if (photo) {
      allowed = !!db
        .prepare(
          `SELECT 1 FROM meals m JOIN share_grants g ON g.owner_id = m.user_id AND g.viewer_id = ? AND g.share_meals = 1
           WHERE m.photo_id = ? AND m.user_id = ? AND m.deleted_at IS NULL`,
        )
        .get(user, photo.id, photo.user_id);
    }
    if (!allowed) throw new HttpError(404, 'not_found', 'Not found.');
    let data;
    try {
      data = fs.readFileSync(photoPath(config, photo));
    } catch {
      throw new HttpError(404, 'not_found', 'Not found.');
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Length', data.length);
    res.end(data);
  });

  // ----- Weights (always private) -----
  router.add('POST', '/api/weights', async ({ json, user }) => {
    const p = requireProfile(db, user);
    const b = await json();
    const units = b.units === 'imperial' ? 'imperial' : 'metric';
    const kg = toKg(num(b.value, 1, 1000, 'value', 'Weight'), units);
    if (kg < 35 || kg > 300) throw bad('value', 'Weight looks out of range.');
    const today = localDateOf(clock(), p.timezone);
    const date = b.localDate || today;
    if (!isValidLocalDate(date) || date > today) throw bad('localDate', 'Invalid date.');
    // Logging weight never recalculates targets.
    db.prepare(
      `INSERT INTO weights (user_id, local_date, weight_kg, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, local_date) DO UPDATE SET weight_kg = excluded.weight_kg, created_at = excluded.created_at`,
    ).run(user, date, kg, clock());
    return new Reply(201, { ok: true });
  });

  router.add('DELETE', '/api/weights/:id', ({ params, user }) => {
    const r = db.prepare('DELETE FROM weights WHERE id = ? AND user_id = ?').run(idParam(params.id), user);
    if (r.changes !== 1) throw new HttpError(404, 'not_found', 'Not found.');
    return { ok: true };
  });

  router.add('GET', '/api/trends', ({ user, query }) => {
    const p = requireProfile(db, user);
    const span = query.get('days') === '28' ? 28 : 7;
    const today = localDateOf(clock(), p.timezone);
    const start = addDays(today, -(span - 1));
    const rows = db
      .prepare(
        `SELECT local_date, COUNT(*) AS count, SUM(kcal) AS kcal, SUM(protein_g) AS protein FROM meals
         WHERE user_id = ? AND deleted_at IS NULL AND local_date BETWEEN ? AND ? GROUP BY local_date`,
      )
      .all(user, start, today);
    const byDate = new Map(rows.map((r) => [r.local_date, r]));
    const days = [];
    for (let i = 0; i < span; i++) {
      const date = addDays(start, i);
      const r = byDate.get(date);
      const target = targetFor(db, user, date);
      const totals = r ? { count: r.count, kcal: r.kcal, protein: r.protein } : { count: 0, kcal: 0, protein: 0 };
      days.push({
        date,
        logged: !!r,
        kcal: r ? r.kcal : null,
        proteinG: r ? r.protein : null,
        mealCount: r ? r.count : 0,
        target: target ? { kcalLow: target.kcal_low, kcalHigh: target.kcal_high, proteinG: target.protein_g } : null,
        status: calorieStatus(totals, target),
      });
    }
    const logged = days.filter((d) => d.logged);
    const avg = (k) => (logged.length ? logged.reduce((s, d) => s + d[k], 0) / logged.length : null);
    const weights = db
      .prepare('SELECT id, local_date, weight_kg FROM weights WHERE user_id = ? ORDER BY local_date DESC LIMIT 60')
      .all(user)
      .map((w) => ({ id: w.id, date: w.local_date, weightKg: w.weight_kg }));
    return {
      today,
      days,
      loggedDays: logged.length,
      averages: { kcal: avg('kcal'), proteinG: avg('proteinG') },
      weights,
      units: p.units,
    };
  });
}
