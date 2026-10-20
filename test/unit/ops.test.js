// The env example is sourced by bash in scripts/run.sh, so it must be valid
// shell: every value with spaces quoted, no commands executed while loading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const EXAMPLE = 'ops/gym-together.env.example';

test('env example sources cleanly in bash with the intended values', () => {
  const r = spawnSync('bash', ['-euc', 'set -a; . "$1"; set +a; printf "%s\\n" "$GT_VISION_LABEL" "$GT_PORT" "$GT_VISION_PROVIDER"', '_', EXAMPLE], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.stdout.trim().split('\n'), ['on-server Qwen3-VL 2B', '3017', 'openai-compatible']);
});

test('every assignment in the env example is shell-safe', () => {
  for (const line of fs.readFileSync(EXAMPLE, 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    assert.ok(m, `not a plain assignment: ${line}`);
    const value = m[2];
    if (/[\s$`;&|<>()]/.test(value)) assert.match(value, /^'[^']*'$/, `unquoted special characters: ${line}`);
  }
  assert.doesNotThrow(() => execFileSync('bash', ['-n', 'scripts/run.sh']));
});

test('TLS proxy env example is plain KEY=VALUE, loopback by default, and has no secrets', () => {
  const lines = fs.readFileSync('ops/tls-proxy.env.example', 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
  const env = Object.fromEntries(lines.map((l) => {
    const m = /^([A-Z_][A-Z0-9_]*)=([^\s'"$`;&|<>()]*)$/.exec(l);
    assert.ok(m, `not a plain assignment: ${l}`);
    return [m[1], m[2]];
  }));
  assert.equal(env.GT_PROXY_HOST, '127.0.0.1', 'no public bind by default');
  assert.equal(env.GT_PROXY_TARGET_PORT, '3017');
  assert.match(env.GT_PROXY_KEY, /^runtime\/tls\//);
  assert.ok(!Object.keys(env).some((k) => /TOKEN|SECRET|PASSWORD|API_KEY/.test(k)));
});

test('hosted-vision env template: off, sources cleanly, release model gpt-6.1-sol with exact prices, names the key variable but holds no key', async () => {
  const file = 'ops/hosted-vision.env.example';
  const r = spawnSync('bash', ['-euc', 'set -a; . "$1"; set +a; printf "%s\\n" "${GT_VISION_PROVIDER-unset}" "$GT_VISION_LABEL" "$GT_VISION_API_KEY_ENV"', '_', file], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), ['unset', 'OpenAI gpt-6.1-sol', 'OPENAI_API_KEY']);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /sk-[A-Za-z0-9_-]{10,}|^OPENAI_API_KEY=|Bearer /m, 'no key material');
  const { loadConfig } = await import('../../server/config.js');
  const { resolveHostedModel } = await import('../../server/vision-models.js');
  const env = Object.fromEntries(text.split('\n').filter((l) => /^GT_/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)).map(([k, v]) => [k, v.replace(/^'|'$/g, '')]));
  const v = loadConfig({ ...env, GT_VISION_PROVIDER: 'openai' }).vision;
  assert.deepEqual([v.model, v.timeoutMs, v.dailyBudgetUsd, v.perUserDaily, v.apiKeyEnv, v.apiKeyFile, v.apiKeyDotenv], ['gpt-6.1-sol', 45000, 0.1, 10, 'OPENAI_API_KEY', '', '/home/ubuntu/.openclaw/.env']);
  assert.deepEqual(resolveHostedModel(v), { model: 'gpt-6.1-sol', priceInputPerM: 2, priceOutputPerM: 10, temperature: null, reasoningEffort: 'low', maxOutputTokens: 2000, imageTokensMax: 8500 });
  assert.equal(loadConfig(env).vision.provider !== 'openai', true, 'template alone leaves the hosted provider off');
});
