// Standard VAPID Web Push. Subscription endpoints are restricted to known push
// services over HTTPS, resolved through a DNS lookup that refuses private or
// loopback addresses, and redirects are never followed.
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import webpush from 'web-push';
import { HttpError } from './http.js';

const PUSH_HOST_SUFFIXES = [
  'fcm.googleapis.com', // Chrome / Android / Edge on Android
  'push.services.mozilla.com', // Firefox
  'notify.windows.com', // Edge on Windows
  'push.apple.com', // Safari / iOS Home Screen apps
];

function hostAllowed(host) {
  return PUSH_HOST_SUFFIXES.some((s) => host === s || host.endsWith('.' + s));
}

export function validateSubscription(sub) {
  if (!sub || typeof sub !== 'object') throw new HttpError(400, 'invalid', 'Invalid subscription.');
  const { endpoint, keys } = sub;
  if (typeof endpoint !== 'string' || endpoint.length > 2048) throw new HttpError(400, 'invalid', 'Invalid subscription endpoint.');
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new HttpError(400, 'invalid', 'Invalid subscription endpoint.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || net.isIP(url.hostname)) {
    throw new HttpError(400, 'push_endpoint', 'Unsupported push endpoint.');
  }
  if (!hostAllowed(url.hostname.toLowerCase())) throw new HttpError(400, 'push_endpoint', 'Unsupported push service.');
  const b64url = /^[A-Za-z0-9_-]+={0,2}$/;
  if (!keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string' ||
      !b64url.test(keys.p256dh) || !b64url.test(keys.auth) || keys.p256dh.length > 200 || keys.auth.length > 100) {
    throw new HttpError(400, 'invalid', 'Invalid subscription keys.');
  }
  const p256 = Buffer.from(keys.p256dh, 'base64url');
  const auth = Buffer.from(keys.auth, 'base64url');
  if (p256.length !== 65 || p256[0] !== 0x04 || auth.length !== 16) throw new HttpError(400, 'invalid', 'Invalid subscription keys.');
  return { endpoint: url.toString(), p256dh: keys.p256dh, auth: keys.auth };
}

export function isPublicAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT incl. tailnet
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::') return false;
    if (v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb')) return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isPublicAddress(mapped[1]);
    return true;
  }
  return false;
}

export function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const ok = addresses.filter((a) => isPublicAddress(a.address));
    if (!ok.length) return callback(new Error('Push endpoint resolved to a non-public address'));
    if (options.all) return callback(null, ok);
    callback(null, ok[0].address, ok[0].family);
  });
}

export function loadOrCreateVapid(config) {
  const file = path.join(config.secretDir, 'vapid.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const keys = webpush.generateVAPIDKeys();
  fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600, flag: 'wx' });
  return keys;
}

// Real transport: returns { status } from the push service (no redirects).
export function createWebPushTransport(config, vapid) {
  const agent = new https.Agent({ lookup: safeLookup, keepAlive: false });
  return async function send(subscription, payload, { ttlSeconds = 6 * 3600 } = {}) {
    validateSubscription({ endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } });
    try {
      const res = await webpush.sendNotification(
        { endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } },
        JSON.stringify(payload),
        {
          vapidDetails: { subject: config.vapidSubject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
          TTL: ttlSeconds,
          urgency: 'normal',
          timeout: 15000,
          agent,
        },
      );
      return { status: res.statusCode };
    } catch (err) {
      if (err && typeof err.statusCode === 'number') return { status: err.statusCode, retryAfter: err.headers?.['retry-after'] };
      return { status: 0, error: 'network' };
    }
  };
}

// Classifies a transport result for the outbox.
export function classify(result) {
  const s = result.status;
  if (s >= 200 && s < 300) return 'accepted';
  if (s === 404 || s === 410) return 'gone';
  if (s === 0 || s === 429 || s >= 500) return 'retry';
  return 'rejected'; // 3xx (no redirects followed), 400, 401, 403, 413 ...
}
