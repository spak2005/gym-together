// Short, revisitable setup: about you → optional estimate inputs → confirm
// editable targets. Nothing is prefilled with invented measurements.
import { api } from '../api.js';
import { field, h, icon, input, replace, segmented, showFieldErrors, unitInput } from '../dom.js';
import { CM_PER_IN, LB_PER_KG, kcal, phoneTimeZone } from '../format.js';

const ACTIVITY = [
  ['low', 'Mostly sitting or light activity', 'Desk work, some walking, a few light workouts.'],
  ['moderate', 'Moderately active', 'On your feet a lot or regular training most days.'],
  ['high', 'Very active', 'Physical job or hard training most days.'],
];

function fromProfile(p, fallbackTz) {
  const s = {
    displayName: '', units: 'metric', timezone: fallbackTz, objective: null,
    ageYears: '', heightCm: '', heightFt: '', heightIn: '', weight: '', targetWeight: '',
    activity: null, coefficient: null,
  };
  if (!p) return s;
  const imperial = p.units === 'imperial';
  const w = (kg) => (kg == null ? '' : String(Math.round((imperial ? kg * LB_PER_KG : kg) * 10) / 10));
  Object.assign(s, {
    displayName: p.displayName, units: p.units, timezone: p.timezone, objective: p.objective,
    ageYears: p.ageYears ?? '', weight: w(p.weightKg), targetWeight: w(p.targetWeightKg),
    activity: p.activity, coefficient: p.coefficient,
  });
  if (p.heightCm != null) {
    if (imperial) {
      const inches = p.heightCm / CM_PER_IN;
      s.heightFt = String(Math.floor(inches / 12));
      s.heightIn = String(Math.round((inches % 12) * 10) / 10);
    } else s.heightCm = String(Math.round(p.heightCm * 10) / 10);
  }
  return s;
}

export function render({ root, app }) {
  const revisit = !!app.me.profile;
  const s = fromProfile(app.me.profile, phoneTimeZone());
  let step = 1;
  let preview = null; // server suggestion
  let method = 'manual';
  let pendingErr = null; // server error to show after jumping back to its step
  let targets = app.me.target ? { kcalLow: app.me.target.kcalLow, kcalHigh: app.me.target.kcalHigh, proteinG: app.me.target.proteinG } : { kcalLow: '', kcalHigh: '', proteinG: '' };

  const page = h('div', { class: 'page no-nav' });
  root.append(page);

  const heightValue = () => (s.units === 'imperial'
    ? (s.heightFt === '' && s.heightIn === '' ? '' : Number(s.heightFt || 0) * 12 + Number(s.heightIn || 0))
    : s.heightCm);

  function header(title, sub) {
    return [
      h('div', { class: 'topbar' },
        step > 1 || revisit
          ? h('button', { class: 'back', type: 'button', 'aria-label': 'Back', onclick: () => (step > 1 ? go(step - 1) : app.go('#/settings')) }, icon('back'))
          : null),
      h('div', { class: 'steps', 'aria-hidden': 'true' }, [1, 2, 3].map((n) => h('span', { class: n <= step ? 'on' : '' }))),
      h('p', { class: 'eyebrow' }, `Step ${step} of 3`),
      h('h1', null, title),
      sub ? h('p', { class: 'muted', style: { marginTop: '8px' } }, sub) : null,
    ];
  }

  function go(n) {
    step = n;
    draw();
    page.querySelector('h1')?.focus();
    window.scrollTo(0, 0);
    if (pendingErr) {
      const form = page.querySelector('form');
      if (!showFieldErrors(form, pendingErr)) {
        const box = form.querySelector('.form-error');
        box.textContent = pendingErr.message;
        box.hidden = false;
      }
      pendingErr = null;
    }
  }

  function choiceList(options, value, onPick, label) {
    const list = h('div', { class: 'choice-list', role: 'group', 'aria-label': label });
    for (const [v, title, desc] of options) {
      const b = h('button', { type: 'button', class: 'choice', 'aria-pressed': String(v === value) },
        h('span', { class: 'dot', 'aria-hidden': 'true' }),
        h('span', null, h('strong', null, title), desc ? h('span', null, desc) : null));
      b.addEventListener('click', () => {
        for (const x of list.children) x.setAttribute('aria-pressed', String(x === b));
        onPick(v);
      });
      list.append(b);
    }
    return list;
  }

  function stepOne() {
    const name = input({ name: 'displayName', value: s.displayName, maxlength: 40, autocomplete: 'nickname', required: true, oninput: (e) => (s.displayName = e.target.value) });
    const tzOptions = (Intl.supportedValuesOf?.('timeZone') || [s.timezone]);
    if (!tzOptions.includes(s.timezone)) tzOptions.unshift(s.timezone);
    const tz = h('select', { class: 'input', name: 'timezone', onchange: (e) => (s.timezone = e.target.value) },
      tzOptions.map((z) => h('option', { value: z, selected: z === s.timezone }, z.replace(/_/g, ' '))));
    const tw = unitInput({ name: 'targetWeight', inputmode: 'decimal', value: s.targetWeight, oninput: (e) => (s.targetWeight = e.target.value) }, s.units === 'imperial' ? 'lb' : 'kg');
    const twField = field('Target weight (optional)', tw, { hint: 'For your own reference. The app makes no prediction about when you’ll reach it.' });
    twField.hidden = s.objective === 'maintain' || !s.objective;
    const err = h('div', { class: 'form-error', role: 'alert', hidden: true });

    const form = h('form', { class: 'stack', novalidate: true },
      field('What should we call you?', name, { hint: 'Shown to a buddy only if you link up.' }),
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Your goal'),
        choiceList([['gain', 'Gain weight / build muscle'], ['lose', 'Lose weight'], ['maintain', 'Maintain']], s.objective, (v) => {
          s.objective = v;
          twField.hidden = v === 'maintain';
        }, 'Your goal')),
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Units'),
        segmented([['metric', 'kg · cm'], ['imperial', 'lb · ft/in']], s.units, (v) => {
          s.units = v;
          draw();
        }, 'Units')),
      twField,
      field('Time zone', tz, { hint: `Your days start and end at midnight here. Detected from this phone: ${phoneTimeZone().replace(/_/g, ' ')}.` }),
      err,
      h('button', { class: 'btn primary block', type: 'submit' }, 'Continue'),
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      err.hidden = true;
      if (!s.displayName.trim()) return showFieldErrors(form, { field: 'displayName', message: 'Add a name.' });
      if (!s.objective) {
        err.textContent = 'Choose a goal.';
        err.hidden = false;
        return;
      }
      go(2);
    });
    return [
      ...header(revisit ? 'Profile' : 'Welcome', revisit ? null : 'A few basics. You can change any of this later.'),
      h('div', { style: { marginTop: '24px' } }, form),
      revisit ? null : h('p', { class: 'center small', style: { marginTop: '20px' } },
        h('button', { type: 'button', class: 'btn ghost small', onclick: () => app.logout() }, `Not ${app.me.user.handle}? Sign out`)),
    ];
  }

  function stepTwo() {
    const imperial = s.units === 'imperial';
    const age = unitInput({ name: 'ageYears', inputmode: 'numeric', value: s.ageYears, oninput: (e) => (s.ageYears = e.target.value) }, 'years');
    const height = imperial
      ? h('div', { class: 'grid-2' },
        unitInput({ name: 'height', inputmode: 'numeric', 'aria-label': 'Height, feet', value: s.heightFt, oninput: (e) => (s.heightFt = e.target.value) }, 'ft'),
        unitInput({ inputmode: 'decimal', 'aria-label': 'Height, inches', value: s.heightIn, oninput: (e) => (s.heightIn = e.target.value) }, 'in'))
      : unitInput({ name: 'height', inputmode: 'decimal', value: s.heightCm, oninput: (e) => (s.heightCm = e.target.value) }, 'cm');
    const weight = unitInput({ name: 'weight', inputmode: 'decimal', value: s.weight, oninput: (e) => (s.weight = e.target.value) }, imperial ? 'lb' : 'kg');
    const err = h('div', { class: 'form-error', role: 'alert', hidden: true });
    const calc = h('button', { class: 'btn primary block', type: 'submit' }, 'Calculate a starting range');

    const form = h('form', { class: 'stack', novalidate: true },
      h('div', { class: 'grid-2' }, field('Age', age), imperial ? h('div', { class: 'field' }, h('span', { class: 'label' }, 'Height'), height) : field('Height', height)),
      field('Current weight', weight),
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Activity across your whole day'),
        choiceList(ACTIVITY, s.activity, (v) => (s.activity = v), 'Activity')),
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Formula coefficient'),
        h('p', { class: 'hint', style: { marginTop: 0, marginBottom: '8px' } },
          'The Mifflin–St Jeor equation was published with two constants, from the study’s male and female groups. Pick the one to apply — or skip and set targets yourself.'),
        choiceList([[5, '+5', 'The study’s male equation'], [-161, '−161', 'The study’s female equation']], s.coefficient, (v) => (s.coefficient = v), 'Formula coefficient')),
      err,
      calc,
      h('button', { class: 'btn ghost block', type: 'button', onclick: () => {
        method = 'manual';
        preview = null;
        go(3);
      } }, 'Skip — I’ll enter my own targets'),
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.hidden = true;
      if (!s.activity || s.coefficient == null) {
        err.textContent = 'Choose an activity level and a formula coefficient, or skip to enter your own targets.';
        err.hidden = false;
        return;
      }
      calc.disabled = true;
      calc.textContent = 'Calculating…';
      try {
        preview = await api('/api/targets/preview', {
          method: 'POST',
          body: { units: s.units, objective: s.objective, activity: s.activity, coefficient: s.coefficient, ageYears: s.ageYears, height: heightValue(), weight: s.weight },
        });
        if (preview.ok) {
          method = 'estimate';
          targets = { ...preview.display };
        } else {
          method = 'manual';
        }
        go(3);
      } catch (ex) {
        if (!showFieldErrors(form, ex)) {
          err.textContent = ex.message;
          err.hidden = false;
        }
      } finally {
        calc.disabled = false;
        calc.textContent = 'Calculate a starting range';
      }
    });
    return [
      ...header('Estimate a starting point', 'Optional. Used only to calculate a starting calorie range and protein target, and kept private.'),
      h('div', { style: { marginTop: '24px' } }, form),
    ];
  }

  function stepThree() {
    const low = unitInput({ name: 'kcalLow', inputmode: 'numeric', value: targets.kcalLow, oninput: (e) => (targets.kcalLow = e.target.value) }, 'kcal');
    const high = unitInput({ name: 'kcalHigh', inputmode: 'numeric', value: targets.kcalHigh, oninput: (e) => (targets.kcalHigh = e.target.value) }, 'kcal');
    const protein = unitInput({ name: 'proteinG', inputmode: 'numeric', value: targets.proteinG, oninput: (e) => (targets.proteinG = e.target.value) }, 'g');
    const err = h('div', { class: 'form-error', role: 'alert', hidden: true });
    const save = h('button', { class: 'btn primary block', type: 'submit' }, revisit ? 'Save' : 'Save and start');

    const intro = [];
    if (preview?.ok) {
      intro.push(
        h('div', { class: 'card flat stack-sm' },
          h('p', { class: 'eyebrow' }, 'Estimated, approximate'),
          h('p', null, 'Maintenance ≈ ', h('strong', { class: 'num' }, `${kcal(preview.display.maintenance)} kcal/day`)),
          h('p', { class: 'small muted' }, `Resting energy ≈ ${kcal(preview.display.ree)} kcal/day — energy at complete rest, not a minimum to eat.`),
          h('details', { class: 'disclosure' }, h('summary', null, 'How this was estimated'),
            h('ul', { class: 'plain' }, preview.assumptions.map((a) => h('li', null, a)))),
        ),
        h('p', { class: 'muted small' }, 'These are a starting point. Adjust them if you already know what works for you.'),
      );
    } else if (preview && !preview.ok) {
      intro.push(h('div', { class: 'notice' }, preview.message));
    } else {
      intro.push(h('p', { class: 'muted' }, 'Enter a daily calorie range and a protein target you’re comfortable with — for example ones agreed with a coach or dietitian.'));
    }

    const form = h('form', { class: 'stack', novalidate: true },
      ...intro,
      h('div', { class: 'grid-2' }, field('Calories from', low), field('to', high)),
      field('Protein each day', protein),
      h('p', { class: 'small muted' }, preview?.ok && preview.carbsG != null
        ? `Carbs: a daily goal is worked out from these numbers — about ${preview.carbsG} g with the suggested ones (30% of calories left for fat). You can set your own in Settings.`
        : 'Carbs: a daily goal is worked out from these numbers (30% of calories left for fat, the rest after protein). You can set your own in Settings.'),
      err,
      save,
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.hidden = true;
      save.disabled = true;
      save.textContent = 'Saving…';
      const estimate = method === 'estimate';
      try {
        await api('/api/profile', {
          method: 'PUT',
          body: {
            displayName: s.displayName.trim(), units: s.units, timezone: s.timezone, objective: s.objective,
            targetWeight: s.objective === 'maintain' ? null : s.targetWeight,
            // Physiology inputs are stored only when they were used for an estimate.
            activity: estimate ? s.activity : null,
            ageYears: estimate ? s.ageYears : null,
            height: estimate ? heightValue() : null,
            weight: estimate ? s.weight : null,
            coefficient: estimate ? s.coefficient : null,
            method,
            targets: { kcalLow: targets.kcalLow, kcalHigh: targets.kcalHigh, proteinG: targets.proteinG },
          },
        });
        await app.refreshMe();
        app.go(revisit ? '#/settings' : app.takeNext(), { replace: true });
      } catch (ex) {
        if (['displayName', 'objective', 'units', 'timezone', 'targetWeight'].includes(ex.field)) {
          pendingErr = ex;
          go(1);
          return;
        }
        if (['ageYears', 'height', 'weight', 'activity', 'method'].includes(ex.field)) {
          pendingErr = ex;
          go(2);
          return;
        }
        if (!showFieldErrors(form, ex)) {
          err.textContent = ex.message;
          err.hidden = false;
        }
        save.disabled = false;
        save.textContent = revisit ? 'Save' : 'Save and start';
      }
    });
    return [...header('Your daily targets'), h('div', { style: { marginTop: '20px' } }, form)];
  }

  function draw() {
    replace(page, ...(step === 1 ? stepOne() : step === 2 ? stepTwo() : stepThree()));
  }
  draw();
}
