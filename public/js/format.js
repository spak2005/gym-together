// Display formatting and unit conversion (internal values are metric).

export const LB_PER_KG = 1 / 0.45359237;
export const CM_PER_IN = 2.54;

const nf0 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export const kcal = (n) => nf0.format(Math.round(n));
export const grams = (n) => nf0.format(Math.round(n));
export const one = (n) => nf1.format(n);

export function weightDisplay(kg, units) {
  return units === 'imperial' ? `${one(kg * LB_PER_KG)} lb` : `${one(kg)} kg`;
}
export function weightValue(kg, units) {
  if (kg == null) return '';
  return String(Math.round((units === 'imperial' ? kg * LB_PER_KG : kg) * 10) / 10);
}

function parseDate(d) {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day, 12));
}

export function longDate(d) {
  return parseDate(d).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}
export function shortDate(d) {
  return parseDate(d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
export function weekdayLetter(d) {
  return parseDate(d).toLocaleDateString(undefined, { weekday: 'narrow', timeZone: 'UTC' });
}
export function dayOfMonth(d) {
  return String(parseDate(d).getUTCDate());
}

export function addDays(d, n) {
  const dt = parseDate(d);
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

export function timeIn(ms, tz) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: tz });
}

export function phoneTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

export const STATUS_LABEL = { below: 'Below range', in_range: 'In range', above: 'Above range' };
