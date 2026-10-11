// Service worker. Caches ONLY the public app shell (network-first so updates
// arrive promptly). Never caches /api/ responses, photos or any account data.
const VERSION = 'gt-shell-v2';
const SHELL = [
  '/',
  '/index.html',
  '/app.css',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/apple-touch-icon.png',
  '/js/app.js',
  '/js/api.js',
  '/js/dom.js',
  '/js/format.js',
  '/js/push.js',
  '/js/views/auth.js',
  '/js/views/buddy.js',
  '/js/views/invite.js',
  '/js/views/log.js',
  '/js/views/onboarding.js',
  '/js/views/settings.js',
  '/js/views/today.js',
  '/js/views/trends.js',
];
const SHELL_SET = new Set(SHELL);

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // always network, never cached
  const isNav = req.mode === 'navigate';
  if (!isNav && !SHELL_SET.has(url.pathname)) return;
  event.respondWith((async () => {
    try {
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok && res.type === 'basic') {
        const cache = await caches.open(VERSION);
        await cache.put(isNav ? '/index.html' : url.pathname, res.clone());
      }
      return res;
    } catch {
      const cached = await caches.match(isNav ? '/index.html' : url.pathname);
      if (cached) return cached;
      throw new Error('offline');
    }
  })());
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const url = typeof data.url === 'string' && data.url.startsWith('/') && !data.url.startsWith('//') ? data.url : '/#/today';
  event.waitUntil(self.registration.showNotification(String(data.title || 'Gym Together').slice(0, 60), {
    body: String(data.body || '').slice(0, 200),
    tag: typeof data.tag === 'string' ? data.tag.slice(0, 80) : undefined,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url },
  }));
});

// Opens or focuses the app at the notification's same-origin route. The app
// still requires sign-in, and returns there after signing in.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = event.notification.data?.url;
  const url = typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/#/today';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        client.postMessage({ type: 'navigate', url });
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
