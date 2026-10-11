// Local-day and quiet-hours rules across zones, midnight and DST transitions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, inQuietHours, isValidLocalDate, isValidTimeZone, localDateOf, localTimeOf, quietHoursEnd, zonedTimeToUtc } from '../../server/time.js';

const T = (iso) => Date.parse(iso);

test('local date rolls over at each zone’s own midnight', () => {
  // Same instant, different local days.
  assert.equal(localDateOf(T('2026-10-11T23:30:00Z'), 'Europe/London'), '2026-10-12'); // BST 00:30
  assert.equal(localDateOf(T('2026-10-11T23:30:00Z'), 'America/New_York'), '2026-10-11'); // EDT 19:30
  assert.equal(localDateOf(T('2026-10-11T14:59:59Z'), 'Asia/Tokyo'), '2026-10-11');
  assert.equal(localDateOf(T('2026-10-11T15:00:00Z'), 'Asia/Tokyo'), '2026-10-12');
  assert.equal(localDateOf(T('2026-10-12T03:59:59Z'), 'America/New_York'), '2026-10-11');
  assert.equal(localDateOf(T('2026-10-12T04:00:00Z'), 'America/New_York'), '2026-10-12');
});

test('DST spring-forward: 23-hour day, skipped wall time moves forward', () => {
  // New York 2026-03-08: 02:00 EST -> 03:00 EDT.
  const t = zonedTimeToUtc('2026-03-08', '02:30', 'America/New_York');
  assert.equal(localTimeOf(t, 'America/New_York'), '03:30');
  const start = zonedTimeToUtc('2026-03-08', '00:00', 'America/New_York');
  const next = zonedTimeToUtc('2026-03-09', '00:00', 'America/New_York');
  assert.equal((next - start) / 3600_000, 23);
  assert.equal(localDateOf(next - 1, 'America/New_York'), '2026-03-08');
});

test('DST fall-back: 25-hour day, repeated wall time resolves to the earlier instant', () => {
  const t = zonedTimeToUtc('2026-11-01', '01:30', 'America/New_York');
  assert.equal(t, T('2026-11-01T05:30:00Z')); // EDT (UTC-4)
  const start = zonedTimeToUtc('2026-11-01', '00:00', 'America/New_York');
  const next = zonedTimeToUtc('2026-11-02', '00:00', 'America/New_York');
  assert.equal((next - start) / 3600_000, 25);
  assert.equal(zonedTimeToUtc('2026-10-25', '01:30', 'Europe/London'), T('2026-10-25T00:30:00Z')); // BST
});

test('quiet hours crossing midnight use the recipient’s zone', () => {
  const tz = 'Asia/Tokyo';
  const at = T('2026-10-11T14:00:00Z'); // 23:00 JST
  assert.equal(inQuietHours(at, tz, '22:00', '07:30'), true);
  assert.equal(quietHoursEnd(at, tz, '22:00', '07:30'), T('2026-10-11T22:30:00Z')); // 07:30 JST next day
  const early = T('2026-10-11T20:00:00Z'); // 05:00 JST on the 12th
  assert.equal(inQuietHours(early, tz, '22:00', '07:30'), true);
  assert.equal(quietHoursEnd(early, tz, '22:00', '07:30'), T('2026-10-11T22:30:00Z'));
  assert.equal(inQuietHours(T('2026-10-11T03:00:00Z'), tz, '22:00', '07:30'), false); // 12:00 JST
  // Same instant is quiet in Tokyo but not in London.
  assert.equal(inQuietHours(at, 'Europe/London', '22:00', '07:30'), false); // 15:00 BST
  // Daytime window not crossing midnight; equal start/end means disabled.
  assert.equal(inQuietHours(T('2026-10-11T12:30:00Z'), 'UTC', '12:00', '14:00'), true);
  assert.equal(inQuietHours(T('2026-10-11T12:30:00Z'), 'UTC', '09:00', '09:00'), false);
});

test('quiet-hours end across DST transitions', () => {
  // Night of spring-forward in New York: 07:30 EDT = 11:30Z (not 12:30Z).
  assert.equal(quietHoursEnd(T('2026-03-08T06:00:00Z'), 'America/New_York', '22:00', '07:30'), T('2026-03-08T11:30:00Z'));
  // Night of fall-back: 07:30 EST = 12:30Z.
  assert.equal(quietHoursEnd(T('2026-11-01T05:00:00Z'), 'America/New_York', '22:00', '07:30'), T('2026-11-01T12:30:00Z'));
});

test('validation helpers', () => {
  assert.equal(isValidTimeZone('Europe/London'), true);
  assert.equal(isValidTimeZone('Mars/Base'), false);
  assert.equal(isValidTimeZone('../../etc'), false);
  assert.equal(isValidLocalDate('2026-02-29'), false);
  assert.equal(isValidLocalDate('2028-02-29'), true);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});
