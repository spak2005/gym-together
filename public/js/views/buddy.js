// A buddy's day, showing only what they currently share with you. Labels use
// the buddy's own local day. Refreshes about every 10 seconds while visible.
import { api } from '../api.js';
import { add, h, icon, replace } from '../dom.js';
import { STATUS_LABEL, ago, grams, kcal, longDate } from '../format.js';

export async function render({ root, params, app, isCurrent }) {
  const page = h('div', { class: 'page' });
  root.append(page);
  const body = h('div', { class: 'stack' });
  const updated = h('p', { class: 'tiny muted', role: 'status' });
  const title = h('h1', { class: 'grow' }, 'Buddy');
  add(page, 
    h('div', { class: 'topbar' },
      h('a', { class: 'back', href: '#/today', 'aria-label': 'Back to Today' }, icon('back')),
      title),
    body,
    h('div', { style: { marginTop: '16px' } }, updated),
  );

  let lastAsOf = Date.now();
  const tick = setInterval(() => (updated.textContent = `Updated ${ago(lastAsOf)} · refreshes automatically`), 1000);
  app.cleanup.push(() => clearInterval(tick));

  async function refresh() {
    let res;
    try {
      res = await api(`/api/buddies/${params.linkId}`);
    } catch (e) {
      if (e.status === 404) {
        replace(body, h('div', { class: 'notice' }, 'You’re no longer linked with this buddy.'));
        return;
      }
      throw e;
    }
    if (!isCurrent()) return;
    const d = res.day;
    lastAsOf = d.asOf;
    title.textContent = d.displayName;
    const s = d.sharing;
    const parts = [];
    if (!s.progress && !s.targets && !s.meals) {
      parts.push(h('div', { class: 'notice' }, `${d.displayName} hasn’t shared anything with you yet. Each of you chooses what to share in Settings.`));
    } else {
      parts.push(h('p', { class: 'eyebrow' }, `Their day · ${longDate(d.localDate)}`));
      if (d.progress) {
        const logged = d.progress.mealCount > 0;
        parts.push(h('div', { class: 'card totals' },
          h('div', null,
            h('div', { class: 'row between' },
              h('p', { class: 'metric-label' }, 'Calories'),
              logged && d.status ? h('span', { class: `chip${d.status === 'in_range' ? ' in' : ''}` }, STATUS_LABEL[d.status]) : !logged ? h('span', { class: 'chip' }, 'Nothing logged yet') : null),
            h('p', { class: 'big num' }, logged ? kcal(d.progress.kcal) : h('span', { class: 'none' }, '—'), h('span', { class: 'u' }, 'kcal')),
            d.target ? h('p', { class: 'small muted' }, `Target range ${kcal(d.target.kcalLow)}–${kcal(d.target.kcalHigh)} kcal`) : null),
          h('div', null,
            h('p', { class: 'metric-label' }, 'Protein'),
            h('p', { class: 'medium num' }, logged ? grams(d.progress.proteinG) : h('span', { class: 'none' }, '—'),
              h('span', { class: 'u' }, d.target ? `/ ${grams(d.target.proteinG)} g` : 'g'))),
          // Carbs: consumed (progress), goal (targets), remaining only with both.
          d.progress.carbsKnownG !== undefined ? h('div', null,
            h('p', { class: 'metric-label' }, 'Carbs'),
            h('p', { class: 'medium num' }, logged && d.progress.mealsWithoutCarbs < d.progress.mealCount ? grams(d.progress.carbsKnownG) : h('span', { class: 'none' }, '—'),
              h('span', { class: 'u' }, d.target?.carbsG != null ? `/ ${grams(d.target.carbsG)} g` : 'g')),
            logged && d.progress.mealsWithoutCarbs
              ? h('p', { class: 'small muted' }, `${d.progress.mealsWithoutCarbs} of ${d.progress.mealCount} meals have no carb value, so this is a lower bound.`)
              : null,
            d.carbsRemaining && !d.carbsRemaining.nothingLogged
              ? h('p', { class: 'small muted' }, d.carbsRemaining.g >= 0
                ? `${d.carbsRemaining.exact ? '' : 'At most '}${grams(d.carbsRemaining.g)} g left`
                : `${d.carbsRemaining.exact ? '' : 'At least '}${grams(-d.carbsRemaining.g)} g over their goal`)
              : null) : null,
          d.goalsReached?.length
            ? h('p', { class: 'small', style: { color: 'var(--accent-text)', fontWeight: 600 } },
              d.goalsReached.map((g) => (g === 'protein' ? 'Protein target reached' : 'Within calorie range')).join(' · '))
            : null,
        ));
        if (!logged) parts.push(h('p', { class: 'small muted' }, 'No entries yet doesn’t mean no meals — they may just not have logged.'));
      } else if (d.target) {
        parts.push(h('div', { class: 'card' },
          h('p', { class: 'metric-label' }, 'Targets'),
          h('p', { class: 'medium num' }, `${kcal(d.target.kcalLow)}–${kcal(d.target.kcalHigh)}`, h('span', { class: 'u' }, 'kcal')),
          h('p', { class: 'small muted' }, `${grams(d.target.proteinG)} g protein${d.target.carbsG != null ? ` · ${grams(d.target.carbsG)} g carbs` : ''}`)));
      }
      if (d.meals) {
        parts.push(h('div', { class: 'section-title' }, h('h2', null, 'Meals')));
        parts.push(d.meals.length
          ? h('ul', { class: 'meal-list card', style: { padding: '4px 16px' } }, d.meals.map((m) => h('li', null, h('div', { class: 'meal' },
            m.photoUrl ? h('img', { class: 'thumb', src: m.photoUrl, alt: '' }) : h('span', { class: 'thumb' }, icon('plate')),
            h('span', { class: 'grow' }, h('span', { class: 'name', style: { display: 'block' } }, m.name),
              m.serving ? h('span', { class: 'meta', style: { display: 'block' } }, m.serving) : null),
            h('span', { class: 'kcal num' }, h('strong', null, `${kcal(m.kcal)} kcal`), h('span', null, `${grams(m.proteinG)} g protein${m.carbsG != null ? ` · ${grams(m.carbsG)} g carbs` : ''}`))))))
          : h('p', { class: 'empty' }, 'No meals logged yet today.'));
      }
    }
    replace(body, ...parts);
  }

  await refresh();
  app.live(refresh, 10_000);
}
