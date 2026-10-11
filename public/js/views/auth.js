// Sign in / create account. Local username + password only; no email.
import { api } from '../api.js';
import { add, clear, field, h, input, segmented, showFieldErrors } from '../dom.js';

export function render({ root, app }) {
  let mode = sessionStorage.getItem('gt_next')?.startsWith('#/invite/') ? 'register' : 'login';
  const page = h('div', { class: 'page no-nav' });
  root.append(page);

  function draw() {
    clear(page);
    const handle = input({ name: 'handle', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true, maxlength: 24 });
    const password = input({
      name: 'password', type: 'password', required: true, maxlength: 200,
      autocomplete: mode === 'login' ? 'current-password' : 'new-password',
    });
    const err = h('div', { class: 'form-error', role: 'alert', hidden: true });
    const submit = h('button', { class: 'btn primary block', type: 'submit' }, mode === 'login' ? 'Sign in' : 'Create account');

    const form = h('form', { class: 'stack', novalidate: true },
      field('Username', handle, { hint: mode === 'register' ? '3–24 letters, numbers, dot, dash or underscore.' : null }),
      field('Password', password, { hint: mode === 'register' ? 'At least 10 characters.' : null }),
      err,
      submit,
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.hidden = true;
      submit.disabled = true;
      submit.textContent = mode === 'login' ? 'Signing in…' : 'Creating account…';
      try {
        await api(mode === 'login' ? '/api/auth/login' : '/api/auth/register', {
          method: 'POST',
          body: { handle: handle.value.trim(), password: password.value },
        });
        await app.refreshMe();
        app.go(app.me?.profile ? app.takeNext() : '#/onboarding', { replace: true });
      } catch (ex) {
        if (!showFieldErrors(form, ex)) {
          err.textContent = ex.message;
          err.hidden = false;
        }
        submit.disabled = false;
        submit.textContent = mode === 'login' ? 'Sign in' : 'Create account';
      }
    });

    const invited = sessionStorage.getItem('gt_next')?.startsWith('#/invite/');
    add(page, 
      h('div', { class: 'brand' }, h('img', { src: '/icons/icon-192.png', alt: '' }), h('h1', null, 'Gym Together')),
      h('p', { class: 'lead' }, invited
        ? 'You’ve been invited to be gym buddies. Sign in or create an account to accept.'
        : 'A quiet shared food log for two friends with their own goals.'),
      h('div', { style: { margin: '24px 0 20px' } },
        segmented([['login', 'Sign in'], ['register', 'Create account']], mode, (v) => {
          mode = v;
          draw();
        }, 'Account'),
      ),
      form,
      h('p', { class: 'small muted', style: { marginTop: '24px' } },
        'Your log is private. Nothing is shared with a buddy until you choose to share it.'),
    );
  }
  draw();
}
