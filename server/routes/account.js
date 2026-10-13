// Registration, login/logout, profile, targets and timezone.
import { HttpError, Reply } from '../http.js';
import { transaction } from '../db.js';
import {
  clearCookie, createSession, dummyVerify, hashPassword, sessionCookie, validateHandle, validatePassword, verifyPassword,
} from '../auth.js';
import { InputError, LIMITS, autoCarbs, suggestTargets, toCm, toKg, validateCarbOverride, validateTargets, FORMULA_VERSION } from '../nutrition.js';
import { isValidTimeZone, localDateOf } from '../time.js';
import { carbTarget, targetFor } from '../ledger.js';
import { bad, limit, optNum, text } from '../validate.js';

export function profileView(row) {
  if (!row) return null;
  return {
    displayName: row.display_name,
    units: row.units,
    timezone: row.timezone,
    objective: row.objective,
    activity: row.activity,
    ageYears: row.age_years,
    heightCm: row.height_cm,
    weightKg: row.weight_kg,
    targetWeightKg: row.target_weight_kg,
    coefficient: row.coefficient,
  };
}

export function targetView(t, weightKg = null) {
  if (!t) return null;
  return {
    id: t.id,
    kcalLow: t.kcal_low,
    kcalHigh: t.kcal_high,
    proteinG: t.protein_g,
    method: t.method,
    effectiveDate: t.effective_date,
    assumptions: JSON.parse(t.assumptions_json),
    carbs: carbTarget(t, weightKg), // additive; older clients ignore it
  };
}

// Inserts a new target version effective `today`. Earlier days keep theirs.
function insertTargetVersion(db, user, today, v, now) {
  db.prepare(
    `INSERT INTO target_versions (user_id, effective_date, kcal_low, kcal_high, protein_g, method, formula_version, inputs_json, assumptions_json, carbs_mode, carbs_g, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(user, today, v.kcalLow, v.kcalHigh, v.proteinG, v.method, v.formulaVersion, v.inputsJson, v.assumptionsJson, v.carbsMode, v.carbsG, now);
}

function wrapInput(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof InputError) throw bad(err.field, err.message);
    throw err;
  }
}

export function register(router, ctx) {
  const { db, config, clock, limiters } = ctx;

  function startSession(res, userId) {
    const s = createSession(db, userId, config.sessionTtlMs, clock());
    res.setHeader('Set-Cookie', sessionCookie(config, s.token, config.sessionTtlMs));
  }

  router.add('GET', '/api/health', () => ({ ok: true }), { auth: false });

  router.add('POST', '/api/auth/register', async ({ res, json, ip }) => {
    limit(limiters.register, ip);
    const body = await json();
    const handle = validateHandle(body.handle);
    const password = validatePassword(body.password);
    if (db.prepare('SELECT 1 FROM users WHERE handle = ?').get(handle)) {
      throw new HttpError(409, 'handle_taken', 'That username is taken.', { field: 'handle' });
    }
    const hash = await hashPassword(password);
    const now = clock();
    const userId = transaction(db, () => {
      if (db.prepare('SELECT 1 FROM users WHERE handle = ?').get(handle)) {
        throw new HttpError(409, 'handle_taken', 'That username is taken.', { field: 'handle' });
      }
      const id = Number(db.prepare('INSERT INTO users (handle, password_hash, created_at) VALUES (?, ?, ?)').run(handle, hash, now).lastInsertRowid);
      db.prepare('INSERT INTO notification_prefs (user_id, updated_at) VALUES (?, ?)').run(id, now);
      return id;
    });
    startSession(res, userId);
    return new Reply(201, { user: { id: userId, handle } });
  }, { auth: false });

  router.add('POST', '/api/auth/login', async ({ res, json, ip }) => {
    const body = await json();
    const handle = typeof body.handle === 'string' ? body.handle.trim().toLowerCase().slice(0, 64) : '';
    const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    for (const [l, key] of [[limiters.loginIp, ip], [limiters.loginHandle, handle]]) {
      const r = l.check(key);
      if (!r.ok) throw new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Please wait and try again.', { retryAfter: r.retryAfter });
    }
    limiters.loginIp.hit(ip);
    const user = db.prepare('SELECT id, handle, password_hash FROM users WHERE handle = ?').get(handle);
    let ok = false;
    if (user) ok = await verifyPassword(password, user.password_hash);
    else await dummyVerify(password);
    if (!ok) {
      limiters.loginHandle.hit(handle);
      throw new HttpError(401, 'bad_credentials', 'Username or password is incorrect.');
    }
    limiters.loginHandle.reset(handle);
    startSession(res, user.id);
    return { user: { id: user.id, handle: user.handle } };
  }, { auth: false });

  router.add('POST', '/api/auth/logout', ({ res, session }) => {
    // Deleting the session cascades to push subscriptions created under it.
    if (session) db.prepare('DELETE FROM sessions WHERE id = ?').run(session.sessionId);
    res.setHeader('Set-Cookie', clearCookie(config));
    return { ok: true };
  }, { auth: false });

  router.add('GET', '/api/me', ({ user, session }) => {
    const profile = db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(user);
    const today = profile ? localDateOf(clock(), profile.timezone) : null;
    return {
      user: { id: user, handle: session.handle },
      profile: profileView(profile),
      today,
      target: profile ? targetView(targetFor(db, user, today), profile.weight_kg) : null,
      vision: ctx.vision.budget
        ? { ...ctx.vision.status(), estimatesLeftToday: ctx.vision.budget.leftFor(user) }
        : ctx.vision.status(),
    };
  });

  router.add('POST', '/api/targets/preview', async ({ json }) => {
    const body = await json();
    const s = wrapInput(() => suggestTargets(body));
    return {
      ok: s.ok,
      reason: s.reason ?? null,
      message: s.message ?? null,
      display: s.display ?? null,
      reeKcal: s.exact ? Math.round(s.exact.ree) : null,
      maintenanceKcal: s.exact ? Math.round(s.exact.maintenance) : null,
      assumptions: s.assumptions ?? [],
      // The automatic carbohydrate goal these suggested numbers would give.
      carbsG: s.display ? (autoCarbs(s.display).carbsG ?? null) : null,
    };
  });

  router.add('PUT', '/api/profile', async ({ json, user }) => {
    const b = await json();
    const displayName = text(b.displayName, 40, 'displayName', 'Display name', { required: true });
    const units = b.units === 'imperial' ? 'imperial' : b.units === 'metric' ? 'metric' : null;
    if (!units) throw bad('units', 'Choose units.');
    if (!isValidTimeZone(b.timezone)) throw bad('timezone', 'Unknown time zone.');
    if (!['gain', 'lose', 'maintain'].includes(b.objective)) throw bad('objective', 'Choose gain, lose or maintain.');
    const activity = b.activity == null || b.activity === '' ? null : b.activity;
    if (activity !== null && !['low', 'moderate', 'high'].includes(activity)) throw bad('activity', 'Choose an activity description.');
    const ageYears = optNum(b.ageYears, LIMITS.ageYears[0], LIMITS.ageYears[1], 'ageYears', 'Age');
    const rawH = optNum(b.height, 1, 1000, 'height', 'Height');
    const rawW = optNum(b.weight, 1, 1000, 'weight', 'Weight');
    const rawTW = optNum(b.targetWeight, 1, 1000, 'targetWeight', 'Target weight');
    const heightCm = rawH === null ? null : toCm(rawH, units);
    const weightKg = rawW === null ? null : toKg(rawW, units);
    const targetWeightKg = rawTW === null ? null : toKg(rawTW, units);
    if (heightCm !== null && (heightCm < LIMITS.heightCm[0] || heightCm > LIMITS.heightCm[1])) throw bad('height', 'Height looks out of range.');
    if (weightKg !== null && (weightKg < LIMITS.weightKg[0] || weightKg > LIMITS.weightKg[1])) throw bad('weight', 'Weight looks out of range.');
    if (targetWeightKg !== null && (targetWeightKg < LIMITS.weightKg[0] || targetWeightKg > LIMITS.weightKg[1])) throw bad('targetWeight', 'Target weight looks out of range.');
    const coefficient = b.coefficient === 5 || b.coefficient === -161 ? b.coefficient : null;

    const targets = wrapInput(() => validateTargets(b.targets ?? {}));
    let method = 'manual';
    let inputs = { units };
    let assumptions = ['Targets entered by you.'];
    if (b.method === 'estimate') {
      const s = wrapInput(() => suggestTargets({ units, objective: b.objective, activity, ageYears, height: rawH, weight: rawW, coefficient }));
      if (!s.ok) throw bad('method', s.message);
      const same = s.display.kcalLow === targets.kcalLow && s.display.kcalHigh === targets.kcalHigh && s.display.proteinG === targets.proteinG;
      method = same ? 'estimate' : 'estimate_edited';
      inputs = { units, objective: b.objective, activity, ageYears, heightCm, weightKg, coefficient, suggested: s.display, ree: s.exact.ree, maintenance: s.exact.maintenance };
      assumptions = same ? s.assumptions : [...s.assumptions, 'You adjusted the suggested numbers.'];
    }

    const now = clock();
    const today = localDateOf(now, b.timezone);
    transaction(db, () => {
      const existing = db.prepare('SELECT onboarded_at FROM profiles WHERE user_id = ?').get(user);
      db.prepare(
        `INSERT INTO profiles (user_id, display_name, units, timezone, objective, activity, age_years, height_cm, weight_kg, target_weight_kg, coefficient, onboarded_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET display_name = excluded.display_name, units = excluded.units, timezone = excluded.timezone,
           objective = excluded.objective, activity = excluded.activity, age_years = excluded.age_years, height_cm = excluded.height_cm,
           weight_kg = excluded.weight_kg, target_weight_kg = excluded.target_weight_kg, coefficient = excluded.coefficient, updated_at = excluded.updated_at`,
      ).run(user, displayName, units, b.timezone, b.objective, activity, ageYears, heightCm, weightKg, targetWeightKg, coefficient, existing?.onboarded_at ?? now, now);
      const current = targetFor(db, user, today);
      const changed = !current || current.kcal_low !== targets.kcalLow || current.kcal_high !== targets.kcalHigh ||
        current.protein_g !== targets.proteinG || current.method !== method;
      // A new version applies from today onward; earlier days keep their targets.
      // Changing targets never creates goal events or notifications by itself.
      // An explicit carbohydrate override stays in force (visibly manual,
      // re-checked against the new budget) until the person resets it; an
      // automatic one simply follows the new calories and protein.
      if (changed) {
        const keepManual = current?.carbs_mode === 'manual' && current.carbs_g != null;
        insertTargetVersion(db, user, today, {
          kcalLow: targets.kcalLow, kcalHigh: targets.kcalHigh, proteinG: targets.proteinG, method,
          formulaVersion: method === 'manual' ? null : FORMULA_VERSION, inputsJson: JSON.stringify(inputs), assumptionsJson: JSON.stringify(assumptions),
          carbsMode: keepManual ? 'manual' : 'auto', carbsG: keepManual ? current.carbs_g : null,
        }, now);
      }
    });
    const profile = db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(user);
    return { profile: profileView(profile), target: targetView(targetFor(db, user, today), profile.weight_kg), today };
  });

  // Carbohydrate goal: set explicit grams, or go back to automatic. Either
  // way a new target version from today carries the unchanged calorie and
  // protein targets; nothing earlier is rewritten and no goal event results.
  router.add('PUT', '/api/targets/carbs', async ({ json, user }) => {
    const b = await json();
    const profile = db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(user);
    if (!profile) throw new HttpError(409, 'onboarding_required', 'Finish setting up your profile first.');
    if (b.mode !== 'auto' && b.mode !== 'manual') throw bad('mode', 'Choose automatic or your own number.');
    const now = clock();
    const today = localDateOf(now, profile.timezone);
    transaction(db, () => {
      const current = targetFor(db, user, today);
      if (!current) throw new HttpError(409, 'no_targets', 'Set your calorie and protein targets first.');
      const budget = { kcalLow: current.kcal_low, kcalHigh: current.kcal_high, proteinG: current.protein_g };
      const carbsG = b.mode === 'manual' ? wrapInput(() => validateCarbOverride(b.carbsG, budget)) : null;
      const sameMode = (current.carbs_mode === 'manual' ? 'manual' : 'auto') === b.mode;
      if (sameMode && (b.mode === 'auto' || current.carbs_g === carbsG)) return;
      insertTargetVersion(db, user, today, {
        kcalLow: current.kcal_low, kcalHigh: current.kcal_high, proteinG: current.protein_g, method: current.method,
        formulaVersion: current.formula_version, inputsJson: current.inputs_json, assumptionsJson: current.assumptions_json,
        carbsMode: b.mode, carbsG,
      }, now);
    });
    return { target: targetView(targetFor(db, user, today), profile.weight_kg), today };
  });

  // Explicit, user-confirmed timezone change. Past meals keep their stored day.
  router.add('PUT', '/api/profile/timezone', async ({ json, user }) => {
    const b = await json();
    if (!isValidTimeZone(b.timezone)) throw bad('timezone', 'Unknown time zone.');
    const r = db.prepare('UPDATE profiles SET timezone = ?, updated_at = ? WHERE user_id = ?').run(b.timezone, clock(), user);
    if (r.changes !== 1) throw new HttpError(409, 'onboarding_required', 'Finish setting up your profile first.');
    return { timezone: b.timezone, today: localDateOf(clock(), b.timezone) };
  });
}
