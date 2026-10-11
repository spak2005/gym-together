// Tiny DOM builder. Text is always set as text (never innerHTML) so user
// content can't inject markup; the strict CSP blocks inline script/style anyway.

const SVG_NS = 'http://www.w3.org/2000/svg';

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  applyProps(el, props);
  append(el, children);
  return el;
}

function applyProps(el, props) {
  if (!props) return;
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden') el[k] = v;
    else if (k === 'ref') v(el);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
}

export function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// Like el.append(), but skips null/false children.
export function add(el, ...children) {
  return append(el, children);
}

// Like el.replaceChildren(), but skips null/false (which would render as text).
export function replace(el, ...children) {
  clear(el);
  return append(el, children);
}

export function clear(el) {
  while (el.firstChild) el.firstChild.remove();
  return el;
}

// Icons are built as SVG elements (no innerHTML).
const PATHS = {
  camera: ['M4 8.5A2.5 2.5 0 0 1 6.5 6h1.6l1.2-1.8A1.5 1.5 0 0 1 10.6 3.5h2.8a1.5 1.5 0 0 1 1.3.7L15.9 6h1.6A2.5 2.5 0 0 1 20 8.5v8a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z', 'C 12 12.5 3.5'],
  image: ['M5 5h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z', 'M4 16l4.5-4.5 3.5 3.5 2.5-2.5L20 17', 'C 15.5 9 1.5'],
  pencil: ['M14.5 5.5l4 4L9 19H5v-4z', 'M12.5 7.5l4 4'],
  today: ['M5 6h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z', 'M4 10h16', 'M8 4v4', 'M16 4v4'],
  trends: ['M4 19h16', 'M7 16V11', 'M12 16V6', 'M17 16v-7'],
  settings: ['C 12 12 3', 'M12 2.5v3', 'M12 18.5v3', 'M2.5 12h3', 'M18.5 12h3', 'M5.3 5.3l2.1 2.1', 'M16.6 16.6l2.1 2.1', 'M5.3 18.7l2.1-2.1', 'M16.6 7.4l2.1-2.1'],
  back: ['M15 5l-7 7 7 7'],
  left: ['M14 6l-6 6 6 6'],
  right: ['M10 6l6 6-6 6'],
  plate: ['C 12 12 7.5', 'C 12 12 4'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  share: ['M12 15V4', 'M8 8l4-4 4 4', 'M5 12v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7'],
  copy: ['M9 9h10v10H9z', 'M5 15V5h10'],
  bell: ['M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z', 'M10 20.5a2 2 0 0 0 4 0'],
};

export function icon(name, label) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  if (label) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  } else svg.setAttribute('aria-hidden', 'true');
  for (const d of PATHS[name] || []) {
    if (d.startsWith('C ')) {
      const [, cx, cy, r] = d.split(' ');
      const c = document.createElementNS(SVG_NS, 'circle');
      c.setAttribute('cx', cx);
      c.setAttribute('cy', cy);
      c.setAttribute('r', r);
      svg.append(c);
    } else {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
  }
  return svg;
}

let toastTimer;
export function toast(message, ms = 3200) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// Field wrapper with label, optional hint and error slot. `control` may be an
// input or a unitInput() wrapper (whose .input gets the label association).
export function field(label, control, { hint, error } = {}) {
  const target = control.input || control;
  const fid = target.id || `f-${Math.random().toString(36).slice(2, 9)}`;
  target.id = fid;
  const hintId = hint ? `${fid}-hint` : null;
  const errId = `${fid}-err`;
  target.setAttribute('aria-describedby', [hintId, errId].filter(Boolean).join(' '));
  return h('div', { class: 'field' },
    h('label', { class: 'label', for: fid }, label),
    control,
    hint ? h('span', { class: 'hint', id: hintId }, hint) : null,
    h('span', { class: 'error', id: errId, hidden: !error }, error || ''),
  );
}

export function input(props) {
  return h('input', { class: 'input', ...props });
}

// Input with a unit suffix.
export function unitInput(props, unit) {
  const el = input(props);
  const wrap = h('div', { class: 'input-unit' }, el, h('span', { class: 'unit', 'aria-hidden': 'true' }, unit));
  wrap.input = el;
  return wrap;
}

// Shows per-field server validation errors next to the matching inputs.
export function showFieldErrors(form, err) {
  for (const e of form.querySelectorAll('.field .error')) e.hidden = true;
  for (const i of form.querySelectorAll('[aria-invalid]')) i.removeAttribute('aria-invalid');
  const f = err?.field && form.querySelector(`[name="${CSS.escape(err.field)}"]`);
  if (f) {
    f.setAttribute('aria-invalid', 'true');
    const box = f.closest('.field')?.querySelector('.error');
    if (box) {
      box.textContent = err.message;
      box.hidden = false;
    }
    f.focus();
    return true;
  }
  return false;
}

export function switchControl(checked, onChange, label) {
  const btn = h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(!!checked), 'aria-label': label });
  btn.addEventListener('click', async () => {
    const next = btn.getAttribute('aria-checked') !== 'true';
    btn.setAttribute('aria-checked', String(next));
    btn.disabled = true;
    try {
      const ok = await onChange(next);
      if (ok === false) btn.setAttribute('aria-checked', String(!next));
    } catch {
      btn.setAttribute('aria-checked', String(!next));
    } finally {
      btn.disabled = false;
    }
  });
  return btn;
}

export function segmented(options, value, onChange, label) {
  const group = h('div', { class: 'segmented', role: 'group', 'aria-label': label });
  for (const [v, text] of options) {
    const b = h('button', { type: 'button', 'aria-pressed': String(v === value), 'data-value': v }, text);
    b.addEventListener('click', () => {
      for (const x of group.children) x.setAttribute('aria-pressed', String(x === b));
      onChange(v);
    });
    group.append(b);
  }
  return group;
}

// Two-tap destructive confirmation without a modal.
export function confirmButton(label, confirmLabel, onConfirm, cls = 'btn danger block') {
  let armed = false;
  let timer;
  const b = h('button', { type: 'button', class: cls }, label);
  b.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      b.textContent = confirmLabel;
      b.classList.add('confirming');
      timer = setTimeout(() => {
        armed = false;
        b.textContent = label;
        b.classList.remove('confirming');
      }, 4000);
      return;
    }
    clearTimeout(timer);
    b.disabled = true;
    try {
      await onConfirm();
    } finally {
      b.disabled = false;
    }
  });
  return b;
}
