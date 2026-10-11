// Local-day and IANA time-zone helpers built on Intl (no external tz data).

const formatters = new Map();

function formatter(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(tz)) return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

export function localParts(utcMs, tz) {
  const parts = {};
  for (const p of formatter(tz).formatToParts(new Date(utcMs))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return parts; // { year, month, day, hour, minute, second }
}

const pad = (n) => String(n).padStart(2, '0');

export function localDateOf(utcMs, tz) {
  const p = localParts(utcMs, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function localTimeOf(utcMs, tz) {
  const p = localParts(utcMs, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export function isValidLocalDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d && y >= 2000 && y <= 2100;
}

export function isValidClock(s) {
  return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

function offsetAt(utcMs, tz) {
  const p = localParts(utcMs, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// Converts a wall-clock time in tz to a UTC instant. Ambiguous (repeated) times
// resolve to the earlier instant; nonexistent (skipped) times move forward by the gap.
export function zonedTimeToUtc(dateStr, clock, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = clock.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm, 0);
  const offsets = new Set([offsetAt(wall - 12 * 3600_000, tz), offsetAt(wall + 12 * 3600_000, tz), offsetAt(wall, tz)]);
  const matches = [];
  for (const o of offsets) {
    const t = wall - o;
    const p = localParts(t, tz);
    if (p.year === y && p.month === m && p.day === d && p.hour === hh && p.minute === mm) matches.push(t);
  }
  if (matches.length) return Math.min(...matches);
  // Gap: use the offset in force before the transition, which lands after the gap.
  return wall - offsetAt(wall - 12 * 3600_000, tz);
}

function minutesOf(clock) {
  const [h, m] = clock.split(':').map(Number);
  return h * 60 + m;
}

// True when the recipient's local wall time falls inside [start, end). Windows may cross midnight.
export function inQuietHours(utcMs, tz, start, end) {
  if (start === end) return false;
  const p = localParts(utcMs, tz);
  const now = p.hour * 60 + p.minute;
  const s = minutesOf(start);
  const e = minutesOf(end);
  return s < e ? now >= s && now < e : now >= s || now < e;
}

// Next UTC instant at which quiet hours end (call only when inQuietHours is true).
export function quietHoursEnd(utcMs, tz, start, end) {
  const today = localDateOf(utcMs, tz);
  const p = localParts(utcMs, tz);
  const now = p.hour * 60 + p.minute;
  const endDate = now < minutesOf(end) ? today : addDays(today, 1);
  return zonedTimeToUtc(endDate, end, tz);
}
