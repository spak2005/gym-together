// Fetch wrapper. Every mutation carries the X-GT-Request header the server
// requires; errors surface as ApiError with a user-readable message.

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = extra.field;
    this.extra = extra;
  }
}

export const OFFLINE_MESSAGE = 'You appear to be offline. Nothing was saved — try again when you’re connected.';

export async function api(path, { method = 'GET', body, form, signal } = {}) {
  const headers = { 'x-gt-request': '1' };
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, { method, headers, body: payload, credentials: 'same-origin', cache: 'no-store', signal });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError(0, 'network', OFFLINE_MESSAGE);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // Non-JSON (e.g. a proxy error page).
  }
  if (!res.ok) {
    const e = data?.error;
    if (res.status === 401 && path !== '/api/auth/login') window.dispatchEvent(new CustomEvent('gt:unauthenticated'));
    throw new ApiError(res.status, e?.code || 'http_' + res.status, e?.message || `Request failed (${res.status}). Nothing was saved.`, e || {});
  }
  return data;
}

export const get = (p, o) => api(p, o);
export const post = (p, body) => api(p, { method: 'POST', body });
export const put = (p, body) => api(p, { method: 'PUT', body });
export const patch = (p, body) => api(p, { method: 'PATCH', body });
export const del = (p) => api(p, { method: 'DELETE' });

export function newRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
