// Trends: logged totals per day against that day's own targets. Days without
// entries are gaps (unknown), never zero; averages use logged days only.
// Weight is private to you.
import { api } from '../api.js';
import { add, confirmButton, field, h, replace, segmented, toast, unitInput } from '../dom.js';
import { STATUS_LABEL, dayOfMonth, grams, kcal, one, shortDate, weekdayLetter, weightDisplay } from '../format.js';

function niceMax(v) {
  if (v <= 0) return 100;
  const step = v > 2000 ? 1000 : v > 400 ? 200 : v > 100 ? 50 : 20;
  return Math.ceil((v * 1.08) / step) * step;
}

// One measure per chart (no dual axes). `pick` returns { value, low, high } per day.
function columnChart({ days, pick, unitLabel, title, format, describe, readout, compact }) {
  const vals = days.map(pick);
  const max = niceMax(Math.max(...vals.map((v) => Math.max(v.value ?? 0, v.high ?? 0, v.low ?? 0))));
  const cols = `repeat(${days.length}, minmax(0, 1fr))`;
  const plot = h('div', { class: 'chart-plot', style: { gridTemplateColumns: cols, height: compact ? '120px' : '180px' } });
  const grid = h('div', { class: 'chart-grid', 'aria-hidden': 'true' },
    [0.5, 1].map((f) => h('div', { class: 'gl', style: { bottom: `${f * 100}%` } }, h('span', null, format(max * f)))));
  plot.append(grid);
  const pct = (n) => `${Math.max(0, Math.min(100, (n / max) * 100)).toFixed(2)}%`;

  days.forEach((d, i) => {
    const v = vals[i];
    const btn = h('button', { type: 'button', class: 'col', 'aria-pressed': 'false', 'aria-label': describe(d) });
    if (v.low != null && v.high != null) {
      btn.append(h('span', { class: 'band', style: { bottom: pct(v.low), height: `calc(${pct(v.high)} - ${pct(v.low)})` }, 'aria-hidden': 'true' }));
    } else if (v.low != null) {
      btn.append(h('span', { class: 'tline', style: { bottom: pct(v.low) }, 'aria-hidden': 'true' }));
    }
    if (v.value == null) btn.append(h('span', { class: 'gap', 'aria-hidden': 'true' }));
    else if (v.value === 0) btn.append(h('span', { class: 'zero', 'aria-hidden': 'true' }));
    else btn.append(h('span', { class: 'bar', style: { height: pct(v.value) }, 'aria-hidden': 'true' }));
    btn.addEventListener('click', () => {
      for (const c of plot.querySelectorAll('.col')) c.setAttribute('aria-pressed', String(c === btn));
      readout.textContent = describe(d);
    });
    plot.append(btn);
  });

  const labelEvery = days.length > 7 ? 7 : 1;
  const x = h('div', { class: 'chart-x', style: { gridTemplateColumns: cols }, 'aria-hidden': 'true' },
    days.map((d, i) => h('span', null, days.length > 7 ? (i % labelEvery === 0 || i === days.length - 1 ? dayOfMonth(d.date) : '') : weekdayLetter(d.date))));

  return h('figure', { class: 'chart' },
    h('figcaption', { class: 'row between', style: { marginBottom: '22px' } }, h('h3', null, title), h('span', { class: 'tiny muted' }, unitLabel)),
    plot, x);
}

export async function render({ root, app, isCurrent }) {
  let span = 7;
  const page = h('div', { class: 'page' });
  root.append(page);
  const body = h('div');
  add(page, 
    h('div', { class: 'row between', style: { marginBottom: '18px' } }, h('h1', null, 'Trends')),
    segmented([['7', 'Last 7 days'], ['28', 'Last 28 days']], '7', (v) => {
      span = Number(v);
      load();
    }, 'Period'),
    body,
  );

  async function load() {
    const t = await api(`/api/trends?days=${span}`);
    if (!isCurrent()) return;
    const readout = h('div', { class: 'readout', role: 'status', 'aria-live': 'polite' }, 'Tap a day to see its numbers.');
    const describe = (d) => d.logged
      ? `${shortDate(d.date)}: ${kcal(d.kcal)} kcal, ${grams(d.proteinG)} g protein${d.status ? `, ${STATUS_LABEL[d.status].toLowerCase()}` : ''} (${d.mealCount} meal${d.mealCount === 1 ? '' : 's'})`
      : `${shortDate(d.date)}: no entries — unknown, not zero`;

    const kcalChart = columnChart({
      days: t.days, title: 'Calories', unitLabel: 'kcal per day', format: kcal, describe, readout,
      pick: (d) => ({ value: d.kcal, low: d.target?.kcalLow ?? null, high: d.target?.kcalHigh ?? null }),
    });
    const proteinChart = columnChart({
      days: t.days, title: 'Protein', unitLabel: 'g per day', format: grams, describe, readout, compact: true,
      pick: (d) => ({ value: d.proteinG, low: d.target?.proteinG ?? null, high: null }),
    });

    const summary = t.loggedDays
      ? h('p', null, `Average on ${t.loggedDays} logged day${t.loggedDays === 1 ? '' : 's'} of ${span}: `,
        h('strong', { class: 'num' }, `${kcal(t.averages.kcal)} kcal`), ' · ',
        h('strong', { class: 'num' }, `${grams(t.averages.proteinG)} g protein`))
      : h('p', null, 'No meals logged in this period yet.');

    const table = h('table', { class: 'day-table' },
      h('caption', { class: 'sr-only' }, 'Daily totals'),
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Day'), h('th', { scope: 'col', class: 'r' }, 'kcal'), h('th', { scope: 'col', class: 'r' }, 'Protein'), h('th', { scope: 'col', class: 'r' }, 'Range'))),
      h('tbody', null, [...t.days].reverse().map((d) => {
        const href = d.date === t.today ? '#/today' : `#/day/${d.date}`;
        const cell = (content, cls = '') => h('td', { class: cls }, h('a', { href, tabindex: cls ? '-1' : null }, content));
        return h('tr', null,
          cell(shortDate(d.date)),
          cell(d.logged ? kcal(d.kcal) : 'No entries', 'r'),
          cell(d.logged ? `${grams(d.proteinG)} g` : '—', 'r'),
          cell(d.logged && d.status ? STATUS_LABEL[d.status] : '—', 'r'));
      })));

    replace(body, 
      h('div', { class: 'card stack', style: { marginTop: '16px' } },
        summary,
        h('p', { class: 'small muted' }, 'Days without entries are left out of averages — they’re unknown, not zero.'),
        kcalChart,
        h('div', { class: 'legend' },
          h('span', null, h('i', { class: 'k-bar' }), 'Logged'),
          h('span', null, h('i', { class: 'k-band' }), 'Target range'),
          h('span', null, h('i', { class: 'k-gap' }), 'No entries')),
        proteinChart,
        h('div', { class: 'legend' },
          h('span', null, h('i', { class: 'k-bar' }), 'Logged'),
          h('span', null, h('i', { class: 'k-line' }), 'Protein target')),
        readout,
      ),
      h('div', { class: 'section-title' }, h('h2', null, 'Day by day')),
      h('div', { class: 'card', style: { padding: '8px 16px' } }, table),
      weightSection(t, app, load),
    );
  }

  await load();
}

function weightSection(t, app, reload) {
  const units = t.units;
  const value = unitInput({ name: 'value', inputmode: 'decimal', required: true }, units === 'imperial' ? 'lb' : 'kg');
  const save = h('button', { class: 'btn', type: 'submit' }, 'Save');
  const form = h('form', { class: 'row', novalidate: true, style: { alignItems: 'flex-end' } },
    h('div', { class: 'grow' }, field('Today’s weight', value)), save);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!value.input.value.trim()) return;
    save.disabled = true;
    try {
      await api('/api/weights', { method: 'POST', body: { value: value.input.value.trim(), units } });
      toast('Weight saved. Your targets don’t change automatically.');
      reload();
    } catch (ex) {
      toast(ex.message);
      save.disabled = false;
    }
  });
  const w = t.weights;
  const first = w[w.length - 1];
  const latest = w[0];
  return h('section', { 'aria-label': 'Weight' },
    h('div', { class: 'section-title' }, h('h2', null, 'Weight'), h('span', { class: 'tiny muted' }, 'Only you can see this')),
    h('div', { class: 'card stack' },
      form,
      w.length >= 2
        ? h('p', { class: 'small ink2' }, `${weightDisplay(latest.weightKg, units)} on ${shortDate(latest.date)} · ${one(Math.abs((latest.weightKg - first.weightKg) * (units === 'imperial' ? 1 / 0.45359237 : 1)))} ${units === 'imperial' ? 'lb' : 'kg'} ${latest.weightKg >= first.weightKg ? 'up' : 'down'} since ${shortDate(first.date)}. Weigh-ins you skip are simply unknown.`)
        : h('p', { class: 'small muted' }, 'Optional. Log a weigh-in whenever you like; gaps are fine.'),
      w.length ? h('ul', { class: 'meal-list' }, w.slice(0, 10).map((x) => h('li', { class: 'row between', style: { minHeight: '52px' } },
        h('span', null, shortDate(x.date)),
        h('span', { class: 'row' }, h('strong', { class: 'num' }, weightDisplay(x.weightKg, units)),
          confirmButton('Remove', 'Confirm', async () => {
            await api(`/api/weights/${x.id}`, { method: 'DELETE' });
            reload();
          }, 'btn ghost small'))))) : null,
    ),
  );
}
