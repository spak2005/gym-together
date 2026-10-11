// App shell: session bootstrap, hash router, bottom navigation, live polling
// that pauses when hidden, offline/update banner and service worker.
// Signed-in people land on meal logging (#/log); the camera opens only when
// they tap a photo button.
import { api, ApiError } from './api.js';
import { clear, h, icon, toast } from './dom.js';
import { unsubscribeThisDevice } from './push.js';
import * as auth from './views/auth.js';
import * as onboarding from './views/onboarding.js';
import * as today from './views/today.js';
import * as log from './views/log.js';
import * as trends from './views/trends.js';
import * as settings from './views/settings.js';
import * as buddy from './views/buddy.js';
import * as invite from './views/invite.js';

const main = document.getElementById('main');
const nav = document.getElementById('nav');
const banner = document.getElementById('banner');

const ROUTES = [
  { re: /^#\/welcome$/, view: auth, public: true, nav: false },
  { re: /^#\/onboarding$/, view: onboarding, nav: false, setup: true },
  { re: /^#\/today$/, view: today, tab: 'today' },
  { re: /^#\/day\/(\d{4}-\d{2}-\d{2})$/, view: today, tab: 'today', keys: ['date'] },
  { re: /^#\/log$/, view: log, tab: 'log' },
  { re: /^#\/log\/(\d{4}-\d{2}-\d{2})$/, view: log, nav: false, keys: ['date'] },
  { re: /^#\/meal\/(\d+)$/, view: log, nav: false, keys: ['mealId'] },
  { re: /^#\/trends$/, view: trends, tab: 'trends' },
  { re: /^#\/settings(?:\/([a-z]+))?$/, view: settings, tab: 'settings', keys: ['section'] },
  { re: /^#\/buddy\/(\d+)$/, view: buddy, tab: 'today', keys: ['linkId'] },
  { re: /^#\/invite\/([A-Za-z0-9_-]{20,64})$/, view: invite, nav: false, keys: ['token'] },
];

// Only these in-app destinations may be restored after sign-in.
// Where a signed-in person starts: logging a meal.
const HOME = '#/log';

const SAFE_NEXT = /^#\/(log|today|trends|settings(\/[a-z]+)?|buddy\/\d+|day\/\d{4}-\d{2}-\d{2}|invite\/[A-Za-z0-9_-]{20,64})$/;

export const app = {
  me: null, // { user, profile, today, target, vision }
  pending: {}, // transient hand-offs between views (e.g. a picked photo file)
  cleanup: [],

  go(hash, { replace = false } = {}) {
    if (location.hash === hash) route();
    else if (replace) location.replace(hash);
    else location.hash = hash;
  },

  async refreshMe() {
    try {
      app.me = await api('/api/me');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) app.me = null;
      else throw err;
    }
    return app.me;
  },

  takeNext(fallback = HOME) {
    const next = sessionStorage.getItem('gt_next');
    sessionStorage.removeItem('gt_next');
    return next && SAFE_NEXT.test(next) ? next : fallback;
  },

  // Runs fn now and every intervalMs while the page is visible; pauses when hidden.
  live(fn, intervalMs = 10_000) {
    let timer = null;
    const tick = () => fn().catch(() => {});
    const start = () => {
      stop();
      timer = setInterval(tick, intervalMs);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        tick();
        start();
      } else stop();
    };
    document.addEventListener('visibilitychange', onVis);
    if (document.visibilityState === 'visible') start();
    app.cleanup.push(() => {
      stop();
      document.removeEventListener('visibilitychange', onVis);
    });
  },

  async logout() {
    try {
      await unsubscribeThisDevice();
    } catch {
      // Server-side logout still removes this session's subscriptions.
    }
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // Cookie is cleared on the next 401 regardless.
    }
    sessionStorage.clear();
    app.me = null;
    // Full reload drops every in-memory trace of the previous account.
    location.replace('/#/welcome');
    location.reload();
  },
};

function renderNav(tab) {
  clear(nav);
  const items = [
    ['log', '#/log', 'Log', 'camera'],
    ['today', '#/today', 'Today'],
    ['trends', '#/trends', 'Trends'],
    ['settings', '#/settings', 'Settings'],
  ];
  nav.append(
    h('ul', null, items.map(([key, href, label, iconName = key]) =>
      h('li', null, h('a', { href, 'aria-current': key === tab ? 'page' : null }, icon(iconName), h('span', null, label))),
    )),
  );
  nav.hidden = false;
}

let routeSeq = 0;
async function route() {
  const seq = ++routeSeq;
  for (const fn of app.cleanup.splice(0)) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
  if (!location.hash) return app.go(HOME, { replace: true });
  const hash = location.hash;
  const match = ROUTES.map((r) => ({ r, m: r.re.exec(hash) })).find((x) => x.m);
  if (!match) return app.go(HOME, { replace: true });
  const { r, m } = match;

  if (!app.me && !r.public) {
    if (SAFE_NEXT.test(hash)) sessionStorage.setItem('gt_next', hash);
    return app.go('#/welcome', { replace: true });
  }
  if (app.me && r.public) return app.go(app.takeNext(), { replace: true });
  if (app.me && !app.me.profile && !r.setup) {
    if (SAFE_NEXT.test(hash) && hash !== HOME) sessionStorage.setItem('gt_next', hash);
    return app.go('#/onboarding', { replace: true });
  }

  const params = {};
  (r.keys || []).forEach((k, i) => (params[k] = m[i + 1]));
  if (r.nav === false) nav.hidden = true;
  else renderNav(r.tab);

  clear(main);
  window.scrollTo(0, 0);
  try {
    await r.view.render({ root: main, params, app, isCurrent: () => seq === routeSeq });
  } catch (err) {
    if (seq !== routeSeq) return;
    clear(main).append(
      h('div', { class: 'page stack' },
        h('h1', null, 'Something went wrong'),
        h('p', { class: 'muted' }, err.message || 'Please try again.'),
        h('button', { class: 'btn', onclick: () => route() }, 'Try again'),
      ),
    );
  }
  if (seq === routeSeq) {
    const heading = main.querySelector('h1');
    if (heading) {
      heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
    }
  }
}

// ----- Banner: offline state and service-worker updates -----
let updateReady = null;
function renderBanner() {
  clear(banner);
  if (!navigator.onLine) {
    banner.append('You’re offline. You can look around, but nothing can be saved until you reconnect.');
    banner.hidden = false;
  } else if (updateReady) {
    banner.append('A new version is ready.', h('button', { type: 'button', onclick: () => updateReady.postMessage('skipWaiting') }, 'Reload'));
    banner.hidden = false;
  } else banner.hidden = true;
}
window.addEventListener('online', renderBanner);
window.addEventListener('offline', renderBanner);

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const watch = (worker) => {
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
          updateReady = worker;
          renderBanner();
        }
      });
    };
    if (reg.waiting && navigator.serviceWorker.controller) {
      updateReady = reg.waiting;
      renderBanner();
    }
    reg.addEventListener('updatefound', () => watch(reg.installing));
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (updateReady && !reloading) {
        reloading = true;
        location.reload();
      }
    });
    // Notification taps on an already-open window navigate here.
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'navigate' && typeof e.data.url === 'string' && SAFE_NEXT.test(e.data.url.replace(/^\//, ''))) {
        app.go(e.data.url.replace(/^\//, ''));
      }
    });
  } catch {
    // Service worker is an enhancement; the app works without it.
  }
}

window.addEventListener('gt:unauthenticated', () => {
  if (app.me) {
    app.me = null;
    toast('Your session ended. Please sign in again.');
    route();
  }
});
window.addEventListener('hashchange', route);

(async function boot() {
  renderBanner();
  registerServiceWorker();
  try {
    await app.refreshMe();
  } catch {
    clear(main).append(
      h('div', { class: 'page stack' },
        h('h1', null, 'Can’t reach Gym Together'),
        h('p', { class: 'muted' }, 'Check your connection and try again.'),
        h('button', { class: 'btn primary', onclick: () => location.reload() }, 'Retry'),
      ),
    );
    return;
  }
  route();
})();
