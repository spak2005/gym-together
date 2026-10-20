// Log a meal (photo or manual) or edit one. This is also the signed-in start
// screen (#/log): big photo buttons first, then one short editable form that
// is the single confirmation. A draft never counts; the meal is logged only
// when "Log meal" succeeds on the server. Retries reuse the same request id,
// so a double tap or flaky network can't log it twice.
import { api, ApiError, newRequestId } from '../api.js';
import { add, clear, confirmButton, field, h, icon, input, showFieldErrors, toast, unitInput } from '../dom.js';
import { addDays, grams, kcal, shortDate } from '../format.js';
import { photoPickers } from './today.js';

const MAX_EDGE = 1600;

// Re-encodes in the browser: applies orientation, strips metadata, and turns
// HEIC into JPEG where the browser can decode it (iOS Safari can).
async function prepareImage(file) {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (blob) return blob;
  } catch {
    // Fall through: let the server try (it explains HEIC clearly if it can't).
  }
  return file;
}

function celebrationText(goals) {
  const parts = [];
  if (goals.includes('protein')) parts.push('Protein target reached today.');
  if (goals.includes('calorie_range')) parts.push('You’re within today’s calorie range.');
  return parts.join(' ');
}

export async function render({ root, params, app, isCurrent }) {
  const today = app.me.today;
  const editing = params.mealId ? (await api(`/api/meals/${params.mealId}`)).meal : null;
  if (!isCurrent()) return;
  const presetDate = editing ? editing.localDate : params.date && params.date < today ? params.date : null;
  const photoFile = editing ? null : app.pending.photo;
  delete app.pending.photo;
  let vision = app.me.vision;
  const requestId = newRequestId();
  let draft = null;
  let reuse = false;
  // The start screen (tab bar visible) versus a log opened for a past day or an edit.
  const landing = !editing && !params.date;
  const backTo = presetDate ? `#/day/${presetDate}` : landing ? '#/log' : '#/today';

  const page = h('div', { class: landing ? 'page' : 'page no-nav' });
  root.append(page);

  // ----- Fields -----
  const name = input({ name: 'name', maxlength: 80, autocomplete: 'off', value: editing?.name ?? '', placeholder: 'e.g. Chicken, rice and greens' });
  const serving = input({ name: 'serving', maxlength: 160, autocomplete: 'off', value: editing?.serving ?? '', placeholder: 'e.g. 1 bowl, about half the plate' });
  const kcalIn = unitInput({ name: 'kcal', inputmode: 'numeric', value: editing ? String(editing.kcal) : '', required: true }, 'kcal');
  const proteinIn = unitInput({ name: 'proteinG', inputmode: 'decimal', value: editing ? String(editing.proteinG) : '', required: true }, 'g');
  // Optional: blank means unknown (not zero); 0 is a real zero.
  const carbsIn = unitInput({ name: 'carbsG', inputmode: 'decimal', value: editing?.carbsG != null ? String(editing.carbsG) : '' }, 'g');
  const dateIn = input({ name: 'localDate', type: 'date', max: today, min: addDays(today, -60), value: presetDate ?? today });
  const timeIn = input({ name: 'time', type: 'time', value: '' });
  const formErr = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { class: 'btn primary block', type: 'submit' }, editing ? 'Save changes' : 'Log meal');

  const whenSummary = presetDate ? `For ${shortDate(presetDate)}` : 'Now';
  const when = h('details', { class: 'disclosure', open: (!!presetDate && !editing) || !!editing?.serving },
    h('summary', null, editing ? 'Amount, day or time' : `${whenSummary} · amount, day or time`),
    h('div', { style: { marginTop: '12px' } }, field('Amount you ate (optional)', serving)),
    h('div', { class: 'grid-2', style: { marginTop: '12px' } },
      field('Day', dateIn),
      field('Time (optional)', timeIn)),
    h('p', { class: 'hint small muted', style: { marginTop: '6px' } }, 'Earlier days can be filled in up to 60 days back.'),
  );

  // ----- Photo + estimate area -----
  const photoBox = h('div', { class: 'stack' });
  const estimateBox = h('div');

  // Fields the person has typed in. A late estimate never overwrites them;
  // it offers "Use these numbers" instead.
  const touched = new Set();
  for (const [key, el] of [['name', name], ['serving', serving], ['kcal', kcalIn.input], ['proteinG', proteinIn.input], ['carbsG', carbsIn.input]]) {
    el.addEventListener('input', () => touched.add(key));
  }
  function fill(values, { force = false } = {}) {
    let skipped = false;
    const set = (key, el, v) => {
      if (v == null) return;
      if (!force && touched.has(key)) {
        skipped = true;
        return;
      }
      el.value = String(v);
    };
    set('name', name, values.name);
    set('serving', serving, values.serving);
    set('kcal', kcalIn.input, values.kcal);
    set('proteinG', proteinIn.input, values.proteinG);
    // A known carb value fills in; a known "unknown" (null) clears an
    // untouched field. Older estimates without the field leave it alone.
    if ('carbsG' in values) {
      if (!force && touched.has('carbsG')) skipped = skipped || values.carbsG != null;
      else carbsIn.input.value = values.carbsG == null ? '' : String(values.carbsG);
    }
    return skipped;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let polling = null; // { stopped } while waiting for an estimate
  let keptEdits = false;
  let nextStatus = ''; // message shown on the next render of the estimate area
  // The person's notes for the estimate, kept across re-renders (typing while
  // an estimate runs is never lost). Restored from the draft when it has them.
  let notes = null;
  const tidy = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const NOTE_KEYS = ['description', 'portion', 'preparation', 'ingredients'];
  // True when the shown estimate was made from different notes than now.
  const staleFor = (est) => !!est?.basedOn && NOTE_KEYS.some((k) => tidy(est.basedOn[k]) !== tidy(notes[k]));

  function renderEstimate() {
    clear(estimateBox);
    if (!draft) return;
    if (!vision.available) {
      add(estimateBox, h('div', { class: 'notice' },
        h('strong', null, vision.code === 'disabled' ? 'Photo estimates aren’t set up yet. ' : 'Photo estimates aren’t available right now. '),
        'Enter what you ate below — your photo is kept with the meal so you can look back at it.'));
      return;
    }
    const ctx = draft.context || {};
    notes ??= Object.fromEntries(NOTE_KEYS.map((k) => [k, ctx[k] || '']));
    // Only a server that reads descriptions returns the field; an older
    // backend would silently ignore the text, so the box is not offered then.
    const supportsDescription = Object.hasOwn(ctx, 'description');
    const bind = (el, key) => {
      el.addEventListener('input', () => {
        notes[key] = el.value;
        go.textContent = goLabel();
        staleNote.hidden = !staleFor(draft.estimate);
      });
      return el;
    };
    // Optional free description: ingredients, amounts, oil, sauces. Sent to the
    // estimator only as a description of the meal (never as instructions).
    const describe = bind(h('textarea', { class: 'input', name: 'description', maxlength: 500, rows: 3,
      placeholder: 'e.g. chicken curry with rice, cooked in about 2 tbsp oil; I ate half the rice' }), 'description');
    describe.value = notes.description;
    const portion = bind(input({ name: 'portion', maxlength: 200, value: notes.portion, placeholder: 'e.g. 2 eggs, about 200 g of rice' }), 'portion');
    const answer = input({ name: 'answer', maxlength: 200 });
    const goLabel = () => (draft.estimate ? 'Estimate again' : supportsDescription && tidy(notes.description) ? 'Estimate from photo and description' : 'Estimate from photo');
    const staleNote = h('p', { class: 'notice small', role: 'status', hidden: !staleFor(draft.estimate) },
      'You changed your notes since this estimate. Estimate again to use them — or keep these numbers.');
    const status = h('p', { class: 'small muted', role: 'status' }, nextStatus);
    nextStatus = '';
    const go = h('button', { type: 'button', class: 'btn block' }, '');
    const stop = h('button', { type: 'button', class: 'btn ghost block', hidden: true }, 'Stop waiting \u2014 I\u2019ll enter it myself');
    go.textContent = goLabel();
    let ticker = null;
    const finishWaiting = () => {
      clearInterval(ticker);
      if (polling) polling.stopped = true;
      polling = null;
      stop.hidden = true;
      go.disabled = false;
    };
    stop.addEventListener('click', () => {
      finishWaiting();
      // Also stop the server-side job so the shared model is free sooner.
      api(`/api/drafts/${draft.id}/estimate`, { method: 'DELETE' }).catch(() => {});
      status.textContent = 'Stopped waiting. Enter the numbers below.';
      kcalIn.input.focus();
    });
    const showResult = (next, before) => {
      finishWaiting();
      const after = JSON.stringify([next.estimateStatus, next.estimate, next.estimateError]);
      draft = next;
      if (after === before) {
        nextStatus = 'The estimate was interrupted. Try again, or enter the numbers yourself.';
        renderEstimate();
        return;
      }
      keptEdits = draft.estimate?.status === 'ok' ? fill(draft.estimate) : false;
      renderEstimate();
    };
    go.addEventListener('click', async () => {
      go.disabled = true;
      stop.hidden = false;
      const token = { stopped: false };
      polling = token;
      const started = Date.now();
      const before = JSON.stringify([draft.estimateStatus, draft.estimate, draft.estimateError]);
      const typical = vision.typicalSeconds ? ` Usually about ${vision.typicalSeconds} s, sometimes longer.` : '';
      const tick = () => (status.textContent = `Estimating\u2026 ${Math.round((Date.now() - started) / 1000)} s.${typical} You can keep typing below meanwhile.`);
      tick();
      ticker = setInterval(tick, 1000);
      try {
        // Start (or join) the job, then poll: no single request has to stay
        // open for the whole inference, so proxies can't time it out.
        const res = await api(`/api/drafts/${draft.id}/estimate`, {
          method: 'POST',
          body: { ...notes, ...(supportsDescription ? {} : { description: undefined }), answer: answer.value, async: true },
        });
        if (res.draft.estimateStatus !== 'pending') return showResult(res.draft, before);
        const deadline = Date.now() + 4 * 60_000;
        while (!token.stopped && isCurrent()) {
          await sleep(3000);
          if (token.stopped || !isCurrent()) return;
          let poll;
          try {
            poll = await api(`/api/drafts/${draft.id}`);
          } catch (e) {
            if (e.status === 404) {
              finishWaiting();
              status.textContent = 'This entry is no longer open.';
              return;
            }
            if (Date.now() > deadline) throw e;
            continue; // brief network trouble: keep waiting until the deadline
          }
          if (poll.draft.estimateStatus !== 'pending') return showResult(poll.draft, before);
          if (Date.now() > deadline) {
            finishWaiting();
            api(`/api/drafts/${draft.id}/estimate`, { method: 'DELETE' }).catch(() => {});
            status.textContent = 'No estimate after 4 minutes. Enter the numbers yourself, or try again later.';
            return;
          }
        }
      } catch (e) {
        if (token.stopped) return;
        finishWaiting();
        status.textContent = e.message;
      }
    });
    const est = draft.estimate;
    add(estimateBox, h('div', { class: 'stack' },
      est?.status === 'ok'
        ? h('div', { class: 'estimate stack-sm', role: 'status' },
          h('p', { class: 'eyebrow' }, `Rough estimate — check before logging`),
          h('p', { class: 'small muted' }, 'A photo can’t measure amounts or hidden oil and sugar, so these numbers are approximate.'),
          h('p', null, h('strong', null, est.name), est.serving ? ` · ${est.serving}` : ''),
          h('p', { class: 'num' }, `About ${kcal(est.kcal)} kcal (could be ${kcal(est.kcalLow)}–${kcal(est.kcalHigh)}) · ${grams(est.proteinG)} g protein${est.carbsG != null ? ` · ${grams(est.carbsG)} g carbs` : ''}`),
          est.seen ? h('p', { class: 'small ink2' }, `It saw: ${est.seen}`) : null,
          est.items?.length
            ? h('ul', { class: 'est-items' }, est.items.map((i) => h('li', null,
              h('span', { class: 'grow' }, h('strong', null, i.name), ` \u00b7 ${i.grams} g `,
                h('span', { class: 'muted' }, { you: '(your amount)', count: '(your count \u00d7 USDA portion)', description: '(your description, converted)', photo: '(guessed from photo)' }[i.gramsFrom] || '')),
              h('span', { class: 'num' }, `${kcal(i.kcal)} kcal`),
              h('span', { class: `tag${i.basis === 'model' ? ' guess' : ''}` }, i.basis === 'model' ? 'model estimate' : `USDA #${i.basis.slice(4)}`))))
            : null,
          (est.items?.length ? est.notes : est.assumptions)?.length
            ? h('ul', { class: 'plain' }, (est.items?.length ? est.notes : est.assumptions).map((a) => h('li', null, a)))
            : null,
          est.uncertainties?.length
            ? h('div', { class: 'stack-sm' }, h('p', { class: 'small' }, h('strong', null, 'Least certain:')),
              h('ul', { class: 'plain small' }, est.uncertainties.map((u) => h('li', null, u))))
            : null,
          keptEdits ? h('div', { class: 'row wrap' },
            h('p', { class: 'small' }, 'Your typed numbers were kept.'),
            h('button', { type: 'button', class: 'btn small', onclick: () => {
              fill(est, { force: true });
              keptEdits = false;
              renderEstimate();
            } }, 'Use these numbers')) : null,
          h('p', { class: 'small muted' }, `Estimated by ${est.model || est.provider || 'the model'} (experimental) from your photo${est.basedOn && tidy(est.basedOn.description) ? ' and description' : ''}; amounts come from what you wrote where you gave them. Calories, protein and carbs use USDA reference values where a listed food matches, otherwise the model\u2019s own estimate, which can be well off. The numbers are filled in below \u2014 change them to match what you actually ate.`))
        : null,
      est?.status === 'needs_clarification'
        ? h('div', { class: 'notice stack-sm' }, h('p', null, est.question),
          est.seen ? h('p', { class: 'small muted' }, `It saw: ${est.seen}`) : null,
          field('Describe what you ate', answer))
        : null,
      draft.estimateStatus === 'failed' && draft.estimateError ? h('div', { class: 'form-error' }, draft.estimateError) : null,
      staleNote,
      supportsDescription ? field('Describe the food (optional)', describe, { hint: 'Ingredients, how it was cooked, oil or butter (say if it was added after cooking), sauces, sugar — anything the photo can’t show. A clear photo alone works too.' }) : null,
      field('How much did you eat? (optional)', portion, { hint: 'Counts or grams make the estimate far more reliable \u2014 plate size alone can\u2019t tell the amount.' }),
      go,
      stop,
      status,
    ));
  }

  async function upload(blob) {
    clear(photoBox);
    pickers?.remove();
    discardBtn.hidden = false;
    const url = URL.createObjectURL(blob);
    const overlay = h('span', { class: 'overlay', role: 'status' }, 'Uploading photo…');
    const img = h('img', { src: url, alt: 'Your meal photo' });
    img.addEventListener('error', () => img.replaceWith(h('div', { class: 'center muted', style: { padding: '40px 16px' } }, 'Preview not available for this format')));
    add(photoBox, h('div', { class: 'photo-preview' }, img, overlay));
    const form = new FormData();
    form.append('photo', blob, 'meal.jpg');
    try {
      const res = await api('/api/drafts', { method: 'POST', form });
      draft = res.draft;
      notes = null; // a new photo starts with its own (empty) notes
      vision = res.vision; // fresh availability from the server
      overlay.remove();
      renderEstimate();
    } catch (e) {
      overlay.textContent = 'Not uploaded';
      const retry = h('button', { type: 'button', class: 'btn small' }, 'Try again');
      retry.addEventListener('click', () => upload(blob));
      const skip = h('button', { type: 'button', class: 'btn ghost small' }, 'Continue without photo');
      skip.addEventListener('click', () => {
        clear(photoBox);
        URL.revokeObjectURL(url);
      });
      add(photoBox, h('div', { class: 'form-error stack-sm', role: 'alert' }, h('p', null, e.message), h('div', { class: 'row wrap' }, retry, skip)));
    }
  }

  // ----- Recent meals (reuse prefills a new entry; nothing is logged until confirmed) -----
  const recentBox = h('div');
  if (!editing) {
    api('/api/recent-meals').then(({ recent }) => {
      if (!recent.length || !isCurrent()) return;
      add(recentBox, 
        h('p', { class: 'eyebrow', style: { marginBottom: '8px' } }, 'Recent'),
        h('div', { class: 'recent' }, recent.map((r) => h('button', {
          type: 'button',
          onclick: () => {
            fill(r, { force: true });
            reuse = !draft;
            kcalIn.input.focus();
            toast('Filled in from a recent meal. Check the amount, then log it.');
          },
        }, h('strong', null, r.name), h('span', null, `${kcal(r.kcal)} kcal · ${grams(r.proteinG)} g${r.carbsG != null ? ` · ${grams(r.carbsG)} g carbs` : ''}`)))),
      );
    }).catch(() => {});
  }

  // ----- Form -----
  const form = h('form', { class: 'stack', novalidate: true },
    photoBox,
    estimateBox,
    recentBox,
    field('What did you eat?', name),
    h('div', { class: 'grid-2' }, field('Calories', kcalIn), field('Protein', proteinIn)),
    field('Carbs (optional)', carbsIn, { hint: 'Leave blank if you don’t know — it then counts as unknown, not 0.' }),
    when,
    formErr,
    h('div', { class: 'sticky-actions stack-sm' },
      submit,
      editing
        ? confirmButton('Delete meal', 'Tap again to delete', async () => {
          try {
            await api(`/api/meals/${editing.id}`, { method: 'DELETE' });
            toast('Meal deleted.');
            app.go(editing.localDate === today ? '#/today' : `#/day/${editing.localDate}`);
          } catch (e) {
            formErr.textContent = e.message;
            formErr.hidden = false;
          }
        })
        : null),
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    formErr.hidden = true;
    if (kcalIn.input.value.trim() === '' || proteinIn.input.value.trim() === '') {
      showFieldErrors(form, { field: kcalIn.input.value.trim() === '' ? 'kcal' : 'proteinG', message: 'Enter a number (0 is fine).' });
      return;
    }
    submit.disabled = true;
    submit.textContent = 'Saving…';
    const dateChanged = dateIn.value && dateIn.value !== (editing ? editing.localDate : presetDate ?? today);
    const body = {
      name: name.value,
      serving: serving.value,
      kcal: kcalIn.input.value.trim(),
      proteinG: proteinIn.input.value.trim(),
      carbsG: carbsIn.input.value.trim() === '' ? null : carbsIn.input.value.trim(),
    };
    if (dateChanged || presetDate) body.localDate = dateIn.value;
    if (timeIn.value) body.time = timeIn.value;
    try {
      let res;
      if (editing) {
        res = await api(`/api/meals/${editing.id}`, { method: 'PATCH', body });
      } else {
        res = await api('/api/meals', { method: 'POST', body: { ...body, requestId, draftId: draft?.id, reuse } });
      }
      const goals = res.newGoals || [];
      if (goals.length) app.pending.celebrate = celebrationText(goals);
      else toast(editing ? 'Changes saved.' : 'Meal logged.');
      const d = res.meal.localDate;
      app.go(d === today ? '#/today' : `#/day/${d}`);
    } catch (ex) {
      submit.disabled = false;
      submit.textContent = editing ? 'Save changes' : 'Log meal';
      if (ex instanceof ApiError && ex.status === 0) {
        formErr.textContent = 'Not saved — you seem to be offline. Keep this screen open and tap the button again when you’re connected.';
        formErr.hidden = false;
      } else if (!showFieldErrors(form, ex)) {
        formErr.textContent = ex.message;
        formErr.hidden = false;
      }
    }
  });

  const discard = async () => {
    if (draft) {
      try {
        await api(`/api/drafts/${draft.id}`, { method: 'DELETE' });
      } catch {
        // Unconfirmed drafts expire on their own and never count.
      }
    }
    app.go(editing ? (editing.localDate === today ? '#/today' : `#/day/${editing.localDate}`) : backTo);
  };

  const discardBtn = h('button', { type: 'button', class: 'btn ghost block', onclick: discard, hidden: landing && !photoFile }, 'Discard');
  const pickers = landing && !photoFile
    ? h('div', { style: { marginBottom: '20px' } }, photoPickers(app, null, {
      onPick: async (file) => upload(await prepareImage(file)),
      onManual: () => name.focus(),
    }))
    : null;

  add(page, 
    h('div', { class: 'topbar' },
      landing ? null : h('button', { class: 'back', type: 'button', 'aria-label': editing ? 'Back without saving' : 'Discard and go back', onclick: discard }, icon('back')),
      h('h1', { class: 'grow' }, editing ? 'Edit meal' : photoFile ? 'Your meal' : 'Log a meal'),
    ),
    pickers,
    editing?.photoUrl ? h('div', { class: 'photo-preview', style: { marginBottom: '16px' } }, h('img', { src: editing.photoUrl, alt: 'Meal photo' })) : null,
    editing?.estimate ? h('p', { class: 'small muted', style: { marginBottom: '12px' } },
      `Originally estimated from the photo at about ${kcal(editing.estimate.kcal)} kcal and ${grams(editing.estimate.proteinG)} g protein.`) : null,
    form,
    editing ? null : discardBtn,
  );

  if (photoFile) upload(await prepareImage(photoFile));
  else if (!editing && !landing) name.focus(); // no keyboard pop-up on the start screen
}
