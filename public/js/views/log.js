// Log a meal (photo or manual) or edit one. A draft never counts; the meal is
// logged only when "Log meal" succeeds on the server. Retries reuse the same
// request id, so a double tap or flaky network can't log it twice.
import { api, ApiError, newRequestId } from '../api.js';
import { add, clear, confirmButton, field, h, icon, input, showFieldErrors, toast, unitInput } from '../dom.js';
import { addDays, grams, kcal, shortDate } from '../format.js';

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
  const backTo = presetDate ? `#/day/${presetDate}` : '#/today';

  const page = h('div', { class: 'page no-nav' });
  root.append(page);

  // ----- Fields -----
  const name = input({ name: 'name', maxlength: 80, autocomplete: 'off', value: editing?.name ?? '', placeholder: 'e.g. Chicken, rice and greens' });
  const serving = input({ name: 'serving', maxlength: 160, autocomplete: 'off', value: editing?.serving ?? '', placeholder: 'e.g. 1 bowl, about half the plate' });
  const kcalIn = unitInput({ name: 'kcal', inputmode: 'numeric', value: editing ? String(editing.kcal) : '', required: true }, 'kcal');
  const proteinIn = unitInput({ name: 'proteinG', inputmode: 'decimal', value: editing ? String(editing.proteinG) : '', required: true }, 'g');
  const dateIn = input({ name: 'localDate', type: 'date', max: today, min: addDays(today, -60), value: presetDate ?? today });
  const timeIn = input({ name: 'time', type: 'time', value: '' });
  const formErr = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { class: 'btn primary block', type: 'submit' }, editing ? 'Save changes' : 'Log meal');

  const whenSummary = presetDate ? `For ${shortDate(presetDate)}` : 'Now';
  const when = h('details', { class: 'disclosure', open: !!presetDate && !editing },
    h('summary', null, editing ? 'Change day or time' : `When: ${whenSummary} · change`),
    h('div', { class: 'grid-2', style: { marginTop: '12px' } },
      field('Day', dateIn),
      field('Time (optional)', timeIn)),
    h('p', { class: 'hint small muted', style: { marginTop: '6px' } }, 'Earlier days can be filled in up to 60 days back.'),
  );

  // ----- Photo + estimate area -----
  const photoBox = h('div', { class: 'stack' });
  const estimateBox = h('div');

  function fill(values) {
    if (values.name != null) name.value = values.name;
    if (values.serving != null) serving.value = values.serving;
    if (values.kcal != null) kcalIn.input.value = String(values.kcal);
    if (values.proteinG != null) proteinIn.input.value = String(values.proteinG);
  }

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
    const portion = input({ name: 'portion', maxlength: 200, value: ctx.portion || '', placeholder: 'e.g. 2 eggs, about 200 g of rice' });
    const prep = input({ name: 'preparation', maxlength: 200, value: ctx.preparation || '', placeholder: 'e.g. fried in oil, grilled' });
    const ingr = input({ name: 'ingredients', maxlength: 300, value: ctx.ingredients || '', placeholder: 'e.g. sauce has cream' });
    const answer = input({ name: 'answer', maxlength: 200 });
    const status = h('p', { class: 'small muted', role: 'status' });
    const go = h('button', { type: 'button', class: 'btn block' }, draft.estimate ? 'Estimate again' : 'Estimate from photo');
    const stop = h('button', { type: 'button', class: 'btn ghost block', hidden: true }, 'Stop waiting \u2014 I\u2019ll enter it myself');
    let controller = null;
    let ticker = null;
    const finishWaiting = () => {
      clearInterval(ticker);
      controller = null;
      stop.hidden = true;
      go.disabled = false;
    };
    stop.addEventListener('click', () => {
      controller?.abort();
      finishWaiting();
      status.textContent = 'Stopped waiting. Enter the numbers below.';
      kcalIn.input.focus();
    });
    go.addEventListener('click', async () => {
      go.disabled = true;
      stop.hidden = false;
      controller = new AbortController();
      const started = Date.now();
      const typical = vision.typicalSeconds ? ` Usually about ${vision.typicalSeconds} s on this server.` : '';
      const tick = () => (status.textContent = `Estimating\u2026 ${Math.round((Date.now() - started) / 1000)} s.${typical}`);
      tick();
      ticker = setInterval(tick, 1000);
      try {
        const res = await api(`/api/drafts/${draft.id}/estimate`, {
          method: 'POST',
          signal: controller.signal,
          body: { portion: portion.value, preparation: prep.value, ingredients: ingr.value, answer: answer.value },
        });
        finishWaiting();
        draft = res.draft;
        if (draft.estimate?.status === 'ok') fill(draft.estimate);
        renderEstimate();
      } catch (e) {
        if (e.name === 'AbortError') return;
        finishWaiting();
        status.textContent = e.message;
      }
    });
    const est = draft.estimate;
    add(estimateBox, h('div', { class: 'stack' },
      est?.status === 'ok'
        ? h('div', { class: 'estimate stack-sm', role: 'status' },
          h('p', { class: 'eyebrow' }, `Rough estimate — check before logging`),
          h('p', null, h('strong', null, est.name), est.serving ? ` · ${est.serving}` : ''),
          h('p', { class: 'num' }, `About ${kcal(est.kcal)} kcal (could be ${kcal(est.kcalLow)}–${kcal(est.kcalHigh)}) · ${grams(est.proteinG)} g protein`),
          est.seen ? h('p', { class: 'small ink2' }, `It saw: ${est.seen}`) : null,
          est.items?.length
            ? h('ul', { class: 'est-items' }, est.items.map((i) => h('li', null,
              h('span', { class: 'grow' }, h('strong', null, i.name), ` \u00b7 ${i.grams} g `,
                h('span', { class: 'muted' }, { you: '(your amount)', count: '(your count \u00d7 USDA portion)', description: '(your description, converted)', photo: '(guessed from photo)' }[i.gramsFrom] || '')),
              h('span', { class: 'num' }, `${kcal(i.kcal)} kcal`),
              h('span', { class: `tag${i.basis === 'model' ? ' guess' : ''}` }, i.basis === 'model' ? 'model guess' : `USDA #${i.basis.slice(4)}`))))
            : null,
          (est.items?.length ? est.notes : est.assumptions)?.length
            ? h('ul', { class: 'plain' }, (est.items?.length ? est.notes : est.assumptions).map((a) => h('li', null, a)))
            : null,
          h('p', { class: 'small muted' }, `Food identified by ${est.provider || 'the model'} (experimental); amounts come from what you typed where you gave them. Calories use USDA reference values for common foods, otherwise the model\u2019s own guess, which can be well off. The numbers are filled in below \u2014 change them to match what you actually ate.`))
        : null,
      est?.status === 'needs_clarification'
        ? h('div', { class: 'notice stack-sm' }, h('p', null, est.question),
          est.seen ? h('p', { class: 'small muted' }, `It saw: ${est.seen}`) : null,
          field('Describe what you ate', answer))
        : null,
      draft.estimateStatus === 'failed' && draft.estimateError ? h('div', { class: 'form-error' }, draft.estimateError) : null,
      field('How much did you eat?', portion, { hint: 'Counts or grams make the estimate far more reliable \u2014 plate size alone can\u2019t tell the amount.' }),
      h('details', { class: 'disclosure', open: !est && !!(ctx.preparation || ctx.ingredients) },
        h('summary', null, 'More details (optional)'),
        h('div', { class: 'stack', style: { marginTop: '12px' } },
          field('How was it cooked?', prep),
          field('Anything hidden?', ingr, { hint: 'Oils, butter, sauces or dressings aren’t visible in photos.' }))),
      go,
      stop,
      status,
    ));
  }

  async function upload(blob) {
    clear(photoBox);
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
            fill(r);
            reuse = !draft;
            kcalIn.input.focus();
            toast('Filled in from a recent meal. Check the amount, then log it.');
          },
        }, h('strong', null, r.name), h('span', null, `${kcal(r.kcal)} kcal · ${grams(r.proteinG)} g`)))),
      );
    }).catch(() => {});
  }

  // ----- Form -----
  const form = h('form', { class: 'stack', novalidate: true },
    photoBox,
    estimateBox,
    recentBox,
    field('What did you eat?', name),
    field('Amount you ate', serving),
    h('div', { class: 'grid-2' }, field('Calories', kcalIn), field('Protein', proteinIn)),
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

  add(page, 
    h('div', { class: 'topbar' },
      h('button', { class: 'back', type: 'button', 'aria-label': editing ? 'Back without saving' : 'Discard and go back', onclick: discard }, icon('back')),
      h('h1', { class: 'grow' }, editing ? 'Edit meal' : photoFile ? 'Your meal' : 'Log a meal'),
    ),
    editing?.photoUrl ? h('div', { class: 'photo-preview', style: { marginBottom: '16px' } }, h('img', { src: editing.photoUrl, alt: 'Meal photo' })) : null,
    editing?.estimate ? h('p', { class: 'small muted', style: { marginBottom: '12px' } },
      `Originally estimated from the photo at about ${kcal(editing.estimate.kcal)} kcal and ${grams(editing.estimate.proteinG)} g protein.`) : null,
    form,
    editing ? null : h('button', { type: 'button', class: 'btn ghost block', onclick: discard }, 'Discard'),
  );

  if (photoFile) upload(await prepareImage(photoFile));
  else if (!editing) name.focus();
}
