// Web Push on this device: capability detection, explicit opt-in (always from
// a button tap), unsubscribe and platform-aware guidance. Nothing here asks
// for permission automatically.
import { api } from './api.js';

// Android/desktop Chrome offer an install prompt we can show from a button.
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
});
export const installPrompt = () => deferredInstall;

export function platform() {
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const android = /Android/i.test(ua);
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
  return { ios, android, standalone, supported, secure: window.isSecureContext };
}

export function guidance() {
  const p = platform();
  if (!p.secure) return { canEnable: false, text: 'Notifications need the app to be opened over HTTPS.' };
  if (p.ios && !p.standalone) {
    return {
      canEnable: false,
      text: 'On iPhone, notifications work only from the Home Screen app (iOS 16.4 or later). In Safari tap Share, then “Add to Home Screen”, open Gym Together from your Home Screen and come back here.',
    };
  }
  if (!p.supported) return { canEnable: false, text: 'This browser doesn’t support web notifications.' };
  if (Notification.permission === 'denied') {
    return { canEnable: false, text: 'Notifications are blocked for this site. Allow them in your browser or phone settings, then return here.' };
  }
  if (p.android && !p.standalone) {
    return { canEnable: true, text: 'Tip: install the app first — in Chrome open the ⋮ menu and choose “Install app” or “Add to Home screen”.' };
  }
  return { canEnable: true, text: '' };
}

function keyToBytes(base64url) {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function currentSubscription() {
  if (!platform().supported) return null;
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg ? reg.pushManager.getSubscription() : null;
}

// 'on' | 'off' | 'unsupported'
export async function deviceStatus() {
  if (!platform().supported) return 'unsupported';
  if (Notification.permission !== 'granted') return 'off';
  const sub = await currentSubscription();
  if (!sub) return 'off';
  const { registered } = await api('/api/push/subscriptions/check', { method: 'POST', body: { endpoint: sub.endpoint } });
  return registered ? 'on' : 'off';
}

// Must be called from a user gesture (button tap).
export async function enableOnThisDevice() {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notifications weren’t allowed. You can change this in your browser or phone settings.');
  const reg = await navigator.serviceWorker.ready;
  const { vapidPublicKey } = await api('/api/push/config');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(vapidPublicKey) });
  await api('/api/push/subscriptions', { method: 'POST', body: { subscription: sub.toJSON() } });
}

export async function unsubscribeThisDevice() {
  const sub = await currentSubscription();
  if (!sub) return;
  try {
    await api('/api/push/subscriptions/delete', { method: 'POST', body: { endpoint: sub.endpoint } });
  } finally {
    await sub.unsubscribe();
  }
}
