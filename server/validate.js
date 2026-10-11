import { HttpError } from './http.js';

export function bad(field, message) {
  return new HttpError(400, 'invalid', message, { field });
}

export function num(value, min, max, field, label) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw bad(field, `${label} must be a number.`);
  if (n < min || n > max) throw bad(field, `${label} must be between ${min} and ${max}.`);
  return n;
}

export function optNum(value, min, max, field, label) {
  if (value === undefined || value === null || value === '') return null;
  return num(value, min, max, field, label);
}

export function text(value, max, field, label, { required = false } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw bad(field, `${label} must be text.`);
  // Strip control characters; keep it a single line.
  const v = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (required && !v) throw bad(field, `${label} is required.`);
  if (v.length > max) throw bad(field, `${label} must be at most ${max} characters.`);
  return v;
}

export function bool(value, field) {
  if (typeof value !== 'boolean') throw bad(field, `${field} must be true or false.`);
  return value;
}

export function idParam(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(404, 'not_found', 'Not found.');
  return n;
}

export function limit(limiter, key) {
  const r = limiter.check(key);
  if (!r.ok) throw new HttpError(429, 'rate_limited', 'Too many attempts. Please wait a little and try again.', { retryAfter: r.retryAfter });
  limiter.hit(key);
}
