// Push endpoint SSRF protection and outbox retry classification.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { classify, isPublicAddress, safeLookup, validateSubscription } from '../../server/push.js';
import { backoffMs, MAX_ATTEMPTS } from '../../server/outbox.js';

const keys = () => ({
  p256dh: Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]).toString('base64url'),
  auth: crypto.randomBytes(16).toString('base64url'),
});

test('accepts known push services over HTTPS', () => {
  for (const endpoint of [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/QGm',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
  ]) assert.equal(validateSubscription({ endpoint, keys: keys() }).endpoint, endpoint);
});

test('rejects arbitrary, private, non-HTTPS and lookalike endpoints', () => {
  for (const endpoint of [
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://127.0.0.1/push',
    'https://[::1]/push',
    'https://localhost/push',
    'https://169.254.169.254/latest/meta-data',
    'https://evil.example/push',
    'https://fcm.googleapis.com.evil.example/push',
    'https://evilfcm.googleapis.com.attacker.net/x',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://user:pass@fcm.googleapis.com/fcm/send/abc',
    'file:///etc/passwd',
    'not a url',
    `https://fcm.googleapis.com/${'a'.repeat(2100)}`,
  ]) assert.throws(() => validateSubscription({ endpoint, keys: keys() }), undefined, endpoint);
});

test('rejects malformed subscription keys', () => {
  const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
  assert.throws(() => validateSubscription({ endpoint, keys: { p256dh: 'short', auth: 'x' } }));
  assert.throws(() => validateSubscription({ endpoint, keys: { ...keys(), auth: crypto.randomBytes(8).toString('base64url') } }));
  assert.throws(() => validateSubscription({ endpoint }));
});

test('public-address check blocks private, loopback, link-local, CGNAT/tailnet and mapped addresses', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.5.4', '192.168.1.1', '100.72.129.68', '0.0.0.0', '::1', 'fd7a:115c:a1e0::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ['142.250.180.10', '17.253.144.10', '2a00:1450:4009:81f::200a']) assert.equal(isPublicAddress(ip), true, ip);
});

test('DNS lookup used by the push agent refuses names resolving to non-public addresses', async () => {
  const err = await new Promise((resolve) => safeLookup('localhost', {}, (e) => resolve(e)));
  assert.ok(err instanceof Error);
  assert.match(err.message, /non-public/);
});

test('transport results classify into accepted / gone / retry / rejected', () => {
  assert.equal(classify({ status: 201 }), 'accepted');
  assert.equal(classify({ status: 404 }), 'gone');
  assert.equal(classify({ status: 410 }), 'gone');
  for (const s of [0, 429, 500, 502, 503]) assert.equal(classify({ status: s }), 'retry', String(s));
  for (const s of [301, 302, 400, 401, 403, 413]) assert.equal(classify({ status: s }), 'rejected', String(s));
});

test('backoff grows, honours Retry-After and is capped', () => {
  const seq = [1, 2, 3, 4, 5, 6, 10].map((n) => backoffMs(n));
  for (let i = 1; i < seq.length; i++) assert.ok(seq[i] >= seq[i - 1]);
  assert.equal(backoffMs(1), 30_000);
  assert.equal(backoffMs(20), 30 * 60_000);
  assert.equal(backoffMs(1, '120'), 120_000);
  assert.equal(backoffMs(1, '999999'), 30 * 60_000);
  assert.ok(MAX_ATTEMPTS >= 3 && MAX_ATTEMPTS <= 10);
});
