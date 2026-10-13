// Today (or a past day): capture action first, then target range and protein,
// buddy status, and the editable meal list. Refreshes live while visible.
import { api } from '../api.js';
import { add, h, icon, replace, toast } from '../dom.js';
import { STATUS_LABEL, addDays, grams, kcal, longDate, phoneTimeZone, shortDate, timeIn } from '../format.js';

// File inputs are created only on tap, so the camera (and its permission
// prompt) never opens on its own. With onPick/onManual the caller handles the
// result in place (the Log screen); otherwise it opens the Log screen.
export function photoPickers(app, date, { onPick, onManual } = {}) {
  const target = date ? `#/log/${date}` : '#/log';
  const pick = (capture) => {
    const fileInput = h('input', { type: 'file', accept: 'image/*', class: 'file-input', tabindex: '-1', 'aria-hidden': 'true' });
    if (capture) fileInput.setAttribute('capture', 'environment');
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInput.remove();
      if (!file) return;
      if (onPick) return onPick(file);
      app.pending.photo = file;
      app.go(target);
    });
    document.body.append(fileInput);
    fileInput.click();
  };
  return h('div', null,
    h('button', { type: 'button', class: 'capture', onclick: () => pick(true) }, icon('camera'), 'Photograph food'),
    h('div', { class: 'capture-alt' },
      h('button', { type: 'button', class: 'btn', onclick: () => pick(false) }, 'Choose photo'),
      onManual
        ? h('button', { type: 'button', class: 'btn', onclick: onManual }, 'Enter manually')
        : h('a', { class: 'btn', href: target }, 'Enter manually'),
    ),
  );
}

const NO_CARB_GOAL = {
  protein_exceeds_budget: 'No automatic carb goal: your protein target already uses most of your calorie range.',
  invalid_budget: 'No automatic carb goal: your calorie and protein targets don’t form a usable budget.',
};
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Carbohydrate: known subtotal, how many meals lack a carb value, and a
// remaining figure that is exact only when every meal has one.
export function carbsBlock(day) {
  const c = day.carbs;
  if (!c) return null; // an older server
  const goal = day.target?.carbs;
  const logged = day.totals.count > 0;
  const missing = c.mealsWithoutCarbs;
  const r = c.remaining;
  let line = null;
  if (goal?.g != null && r) {
    if (r.nothingLogged) line = `Goal ${grams(goal.g)} g · nothing logged yet`;
    else if (r.exact) line = r.g >= 0 ? `${grams(r.g)} g left` : `${grams(-r.g)} g over the goal`;
    else line = r.g >= 0
      ? `At most ${grams(r.g)} g left — ${plural(missing, 'meal has', 'meals have')} no carb value`
      : `At least ${grams(-r.g)} g over the goal, even without ${plural(missing, 'meal', 'meals')} lacking a carb value`;
  } else if (goal && goal.g == null) line = NO_CARB_GOAL[goal.reason] || 'No carb goal for this day.';
  const pct = goal?.g ? Math.min(100, (c.knownG / goal.g) * 100) : 0;
  return h('div', null,
    h('div', { class: 'row between' },
      h('p', { class: 'metric-label' }, 'Carbs'),
      logged && missing ? h('span', { class: 'chip' }, `${missing} without carbs`) : null),
    h('p', { class: 'medium num' },
      logged && c.mealsWithCarbs ? grams(c.knownG) : h('span', { class: 'none' }, '—'),
      h('span', { class: 'u' }, goal?.g != null ? `/ ${grams(goal.g)} g` : 'g')),
    goal?.g ? h('div', { class: 'bar-track', role: 'img', 'aria-label': `Carbs ${logged ? `${grams(c.knownG)} grams known` : 'not logged'} of a ${grams(goal.g)} gram goal${missing ? `, ${plural(missing, 'meal', 'meals')} without a carb value` : ''}` },
      h('div', { class: 'bar-fill', style: { width: `${logged ? pct.toFixed(1) : 0}%` } })) : null,
    line ? h('p', { class: 'small muted' }, line) : null,
    goal?.flag === 'exceeds_calories'
      ? h('p', { class: 'small' }, 'Your carb goal plus protein now exceed your calorie range. ', h('a', { href: '#/settings/targets' }, 'Review it'))
      : null,
    h('details', { class: 'disclosure tiny' }, h('summary', null, 'How the carb goal works'),
      h('p', { class: 'small muted' }, goal?.mode === 'manual'
        ? 'You set this number yourself. You can change it, or go back to the automatic goal, in Settings.'
        : 'Worked out from your own targets: about 30% of the middle of your calorie range is left for fat, your protein target is taken out, and the rest is carbs (4 kcal per gram). It doesn’t know your training load. Change it in Settings.'),
      h('a', { class: 'small', href: '#/settings/targets' }, 'Carb goal settings')),
  );
}

function totalsCard(day) {
  const t = day.target;
  const logged = day.totals.count > 0;
  if (!t) {
    return h('div', { class: 'card stack-sm' },
      h('p', { class: 'metric-label' }, 'Calories'),
      h('p', { class: 'big num' }, logged ? kcal(day.totals.kcal) : h('span', { class: 'none' }, '—'), h('span', { class: 'u' }, 'kcal')),
      h('p', { class: 'muted small' }, 'No targets set for this day. ', h('a', { href: '#/onboarding' }, 'Set targets')),
      day.carbs && logged ? h('p', { class: 'small muted' }, `Carbs: ${day.carbs.mealsWithCarbs ? `${grams(day.carbs.knownG)} g known` : 'unknown'}${day.carbs.mealsWithoutCarbs ? ` · ${plural(day.carbs.mealsWithoutCarbs, 'meal', 'meals')} without a value` : ''}`) : null,
    );
  }
  const max = Math.max(t.kcalHigh * 1.25, day.totals.kcal || 0);
  const pct = (n) => `${Math.min(100, (n / max) * 100).toFixed(2)}%`;
  const status = day.status;
  const proteinPct = Math.min(100, (day.totals.proteinG / t.proteinG) * 100);
  const proteinMet = day.totals.proteinG >= t.proteinG;

  return h('section', { class: 'card totals', 'aria-label': 'Daily totals' },
    h('div', null,
      h('div', { class: 'row between' },
        h('p', { class: 'metric-label' }, 'Calories'),
        logged
          ? h('span', { class: `chip${status === 'in_range' ? ' in' : ''}` }, status === 'in_range' ? icon('check') : null, STATUS_LABEL[status])
          : h('span', { class: 'chip' }, 'Nothing logged yet')),
      h('p', { class: 'big num' }, logged ? kcal(day.totals.kcal) : h('span', { class: 'none' }, '—'), h('span', { class: 'u' }, 'kcal')),
      h('div', { class: 'range-track', role: 'img', 'aria-label': `Target range ${kcal(t.kcalLow)} to ${kcal(t.kcalHigh)} kcal${logged ? `, logged ${kcal(day.totals.kcal)} kcal` : ''}` },
        h('div', { class: 'range-fill', style: { width: logged ? pct(day.totals.kcal) : '0%' } }),
        h('div', { class: 'range-band', style: { left: pct(t.kcalLow), width: `${(((t.kcalHigh - t.kcalLow) / max) * 100).toFixed(2)}%` } }),
      ),
      h('div', { class: 'range-legend' }, h('span', null, 'Target range'), h('span', { class: 'num' }, `${kcal(t.kcalLow)}–${kcal(t.kcalHigh)} kcal`)),
    ),
    h('div', null,
      h('div', { class: 'row between' },
        h('p', { class: 'metric-label' }, 'Protein'),
        proteinMet ? h('span', { class: 'chip in' }, icon('check'), 'Target reached') : null),
      h('p', { class: 'medium num' }, logged ? grams(day.totals.proteinG) : h('span', { class: 'none' }, '—'), h('span', { class: 'u' }, `/ ${grams(t.proteinG)} g`)),
      h('div', { class: 'bar-track', role: 'img', 'aria-label': `Protein ${grams(day.totals.proteinG)} of ${grams(t.proteinG)} grams` },
        h('div', { class: 'bar-fill', style: { width: `${logged ? proteinPct.toFixed(1) : 0}%` } })),
    ),
    carbsBlock(day),
    t.method !== 'manual' ? h('p', { class: 'tiny muted' }, 'Targets are estimates. ', h('a', { href: '#/settings/targets' }, 'How they were set')) : null,
  );
}

export function buddyLine(day) {
  const parts = [];
  if (day.progress) {
    if (day.progress.mealCount === 0) parts.push('Nothing logged yet');
    else parts.push(`${kcal(day.progress.kcal)} kcal · ${grams(day.progress.proteinG)} g protein`);
  }
  if (day.status && day.progress?.mealCount) parts.push(STATUS_LABEL[day.status]);
  if (!day.progress && day.target) parts.push(`Target ${kcal(day.target.kcalLow)}–${kcal(day.target.kcalHigh)} kcal`);
  if (!day.progress && !day.target && day.meals) parts.push(`${day.meals.length} meal${day.meals.length === 1 ? '' : 's'} today`);
  if (!parts.length) return 'Not sharing anything with you yet';
  return parts.join(' · ');
}

function buddySection(buddies, myToday) {
  if (!buddies.length) return null;
  return h('section', { 'aria-label': 'Buddies' },
    h('div', { class: 'section-title' }, h('h2', null, buddies.length > 1 ? 'Buddies' : 'Buddy')),
    h('div', { class: 'stack-sm' }, buddies.map((b) => {
      const d = b.day;
      const reached = (d.goalsReached || []).map((g) => (g === 'protein' ? 'Protein target reached' : 'Within calorie range'));
      return h('a', { class: 'card buddy-card', href: `#/buddy/${b.linkId}` },
        h('span', { class: 'avatar', 'aria-hidden': 'true' }, (d.displayName || '?').slice(0, 1).toUpperCase()),
        h('span', { class: 'grow' },
          h('strong', null, d.displayName),
          d.localDate && d.localDate !== myToday ? h('span', { class: 'tiny muted' }, ` · their ${shortDate(d.localDate)}`) : null,
          h('span', { class: 'small muted', style: { display: 'block' } }, buddyLine(d)),
          reached.length ? h('span', { class: 'tiny', style: { display: 'block', color: 'var(--accent-text)', fontWeight: 600 } }, reached.join(' · ')) : null,
        ),
        h('span', { class: 'chev' }, icon('right')),
      );
    })),
  );
}

export function mealList(meals, tz, { editable = true } = {}) {
  return h('ul', { class: 'meal-list' }, meals.map((m) => {
    const inner = [
      m.photoUrl ? h('img', { class: 'thumb', src: m.photoUrl, alt: '', loading: 'lazy' }) : h('span', { class: 'thumb' }, icon('plate')),
      h('span', { class: 'grow' },
        h('span', { class: 'name', style: { display: 'block' } }, m.name),
        h('span', { class: 'meta', style: { display: 'block' } }, [timeIn(m.consumedAt, tz), m.serving, m.carbsG != null ? `${grams(m.carbsG)} g carbs` : null].filter(Boolean).join(' · '))),
      h('span', { class: 'kcal num' }, h('strong', null, `${kcal(m.kcal)} kcal`), h('span', null, `${grams(m.proteinG)} g protein`)),
    ];
    return h('li', null, editable
      ? h('a', { class: 'meal', href: `#/meal/${m.id}`, 'aria-label': `${m.name}, ${kcal(m.kcal)} kcal, ${grams(m.proteinG)} g protein. Edit` }, inner)
      : h('div', { class: 'meal' }, inner));
  }));
}

export async function render({ root, params, app, isCurrent }) {
  const page = h('div', { class: 'page' });
  root.append(page);
  const myToday = app.me.today;
  const date = params.date && params.date !== myToday ? params.date : null;

  const totalsBox = h('div');
  const buddyBox = h('div');
  const mealsBox = h('div');
  const tzBox = h('div');

  const headTitle = date ? shortDate(date) : 'Today';
  const prev = addDays(date || myToday, -1);
  const next = date ? addDays(date, 1) : null;
  add(page, 
    h('header', { class: 'today-head' },
      h('div', null,
        h('p', { class: 'eyebrow' }, date ? 'Past day' : longDate(myToday)),
        h('h1', null, headTitle)),
      h('div', { class: 'day-nav' },
        h('a', { class: 'icon-btn', href: `#/day/${prev}`, 'aria-label': `Previous day, ${shortDate(prev)}` }, icon('left')),
        next
          ? h('a', { class: 'icon-btn', href: next >= myToday ? '#/today' : `#/day/${next}`, 'aria-label': `Next day, ${shortDate(next)}` }, icon('right'))
          : h('span', { class: 'icon-btn', 'aria-hidden': 'true', disabled: true, style: { opacity: 0.35 } }, icon('right'))),
    ),
    tzBox,
    photoPickers(app, date),
    h('div', { style: { marginTop: '20px' } }, totalsBox),
    buddyBox,
    h('section', { 'aria-label': 'Meals' },
      h('div', { class: 'section-title' }, h('h2', null, 'Meals')),
      mealsBox),
  );

  // Explicit, user-confirmed time zone change (history is never re-bucketed).
  const phoneTz = phoneTimeZone();
  if (!date && app.me.profile.timezone !== phoneTz) {
    const btn = h('button', { class: 'btn small', type: 'button' }, `Use ${phoneTz.replace(/_/g, ' ')}`);
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api('/api/profile/timezone', { method: 'PUT', body: { timezone: phoneTz } });
        await app.refreshMe();
        toast('Time zone updated. Earlier days keep their dates.');
        app.go('#/today');
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
      }
    });
    add(tzBox, h('div', { class: 'notice stack-sm', style: { marginBottom: '16px' } },
      h('p', null, `Your phone is on ${phoneTz.replace(/_/g, ' ')} time, but your log uses ${app.me.profile.timezone.replace(/_/g, ' ')}.`),
      h('p', { class: 'small muted' }, 'Switching changes where new days start. Meals already logged keep their dates.'),
      btn));
  }

  async function refresh() {
    const [day, buddies] = await Promise.all([
      api(`/api/day${date ? `?date=${date}` : ''}`),
      date ? Promise.resolve({ buddies: [] }) : api('/api/buddies'),
    ]);
    if (!isCurrent()) return;
    replace(totalsBox, totalsCard(day));
    replace(buddyBox, buddySection(buddies.buddies, myToday) || '');
    replace(mealsBox, day.meals.length
      ? mealList(day.meals, day.timezone)
      : h('p', { class: 'empty' }, date
        ? 'No meals logged for this day. Days without entries count as unknown, not zero.'
        : 'No meals logged yet today. Photograph or enter your first meal above.'));
  }

  await refresh();
  if (app.pending.celebrate) {
    toast(app.pending.celebrate, 4200);
    delete app.pending.celebrate;
  }
  if (!date) app.live(refresh, 10_000);
}
