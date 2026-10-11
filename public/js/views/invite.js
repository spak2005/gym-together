// Accept a buddy invite. Requires sign-in (the router sends signed-out users
// to sign in first and brings them back here).
import { api } from '../api.js';
import { add, h } from '../dom.js';

export function render({ root, params, app }) {
  const page = h('div', { class: 'page no-nav stack' });
  root.append(page);
  const err = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const accept = h('button', { class: 'btn primary block', type: 'button' }, 'Accept invite');
  accept.addEventListener('click', async () => {
    accept.disabled = true;
    err.hidden = true;
    try {
      await api('/api/invites/redeem', { method: 'POST', body: { token: params.token } });
      // Drop the token from history once used.
      app.go('#/settings/buddies', { replace: true });
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      accept.disabled = false;
    }
  });
  add(page, 
    h('h1', null, 'Buddy invite'),
    h('p', { class: 'lead' }, 'Link up as gym buddies?'),
    h('ul', { class: 'plain' },
      h('li', null, 'Linking shares nothing by default.'),
      h('li', null, 'You each choose what the other can see — totals, targets or meal details — and can change it any time.'),
      h('li', null, 'Weight and measurements always stay private.')),
    err,
    accept,
    h('a', { class: 'btn ghost block', href: '#/today' }, 'Not now'),
  );
}
