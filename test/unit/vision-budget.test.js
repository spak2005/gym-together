// App-side hosted-vision budget: daily cap, per-account count, persistence
// across restarts, two connections racing on one file, settle/release/unknown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../server/db.js';
import { createBudget, usageMicro } from '../../server/vision-budget.js';

const prices = { inputPerM: 0.15, outputPerM: 0.6 };
const opts = (extra = {}) => ({ dailyUsd: 0.5, perUserDaily: 20, reserveMicro: 1710, prices, ...extra });
const tmpDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-budget-')), 'app.db');

test('refuses a zero or missing budget (hosted stays off unless configured)', () => {
  const db = openDatabase(':memory:');
  assert.throws(() => createBudget(db, opts({ dailyUsd: 0 })), /positive/);
  assert.throws(() => createBudget(db, opts({ perUserDaily: 0 })), /positive/);
  assert.throws(() => createBudget(db, opts({ dailyUsd: undefined })), /positive/);
});

test('usage pricing: $0.15/M input, $0.60/M output, rounded up to a micro-dollar', () => {
  assert.equal(usageMicro({ prompt_tokens: 9100, completion_tokens: 120 }, prices), 1437);
  assert.equal(usageMicro({ prompt_tokens: 1, completion_tokens: 0 }, prices), 1);
});

test('daily cap counts reserved, unknown and settled amounts; released ones are freed', () => {
  const b = createBudget(openDatabase(':memory:'), opts({ dailyUsd: 0.005, perUserDaily: 100 }));
  const a = b.reserve(1);
  const c = b.reserve(2);
  assert.ok(a && c);
  assert.equal(b.reserve(3), null, '3 x 1710 > 5000');
  b.release(a);
  const d = b.reserve(3);
  assert.ok(d, 'released reservation freed room');
  b.unknown(c);
  b.settle(d, { prompt_tokens: 1000, completion_tokens: 10 });
  assert.deepEqual({ ...b.today() }, { requests: 2, micro: 1710 + 156 });
  assert.ok(b.reserve(4), 'settled below worst case frees the difference');
  b.release(c); // only 'reserved' rows change state
  assert.equal(b.today().requests, 3);
});

test('settled without reported usage keeps the worst-case amount', () => {
  const b = createBudget(openDatabase(':memory:'), opts());
  b.settle(b.reserve(1), undefined);
  assert.equal(b.today().micro, 1710);
});

test('per-account daily count, independent of other accounts; resets on the next UTC day', () => {
  let now = Date.parse('2026-10-11T23:59:00Z');
  const b = createBudget(openDatabase(':memory:'), opts({ perUserDaily: 2, clock: () => now }));
  const first = b.reserve(1);
  b.reserve(1);
  assert.equal(b.reserve(1), null);
  assert.ok(b.reserve(2));
  b.release(first);
  assert.ok(b.reserve(1), 'a released (never charged) attempt does not use up the count');
  now = Date.parse('2026-10-12T00:00:01Z');
  assert.ok(b.reserve(1));
});

test('survives a restart and serializes two connections racing on one database file', () => {
  const file = tmpDb();
  const one = openDatabase(file);
  const two = openDatabase(file);
  const b1 = createBudget(one, opts({ dailyUsd: 0.01, perUserDaily: 100 }));
  const b2 = createBudget(two, opts({ dailyUsd: 0.01, perUserDaily: 100 }));
  const got = [];
  for (let i = 0; i < 10; i++) got.push((i % 2 ? b1 : b2).reserve(i));
  assert.equal(got.filter(Boolean).length, 5, '5 x 1710 <= 10000 < 6 x 1710, whichever connection asks');
  one.close();
  two.close();
  const again = createBudget(openDatabase(file), opts({ dailyUsd: 0.01, perUserDaily: 100 }));
  assert.equal(again.today().requests, 5, 'a crash mid-request leaves reservations counted');
  assert.equal(again.reserve(99), null);
});
