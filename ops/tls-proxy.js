// Minimal HTTPS front for the existing app (PREPARED, not deployed).
//
//   public HTTPS (future: gym-backend.<domain>:3019) ──▶ http://127.0.0.1:3017 (fixed)
//
// - Serves ONLY /api/* and forwards it to the fixed loopback app. The target
//   is not configurable per request (no SSRF); the vision server on 3018 is
//   never reachable through it.
// - Forwards an allow-list of request headers; drops Host and all
//   X-Forwarded-* / Forwarded / X-Real-IP headers a client could forge. The
//   app keeps GT_TRUST_PROXY=0.
// - Passes Origin, Cookie and the app's Set-Cookie through unchanged; forces
//   no-store if the app ever omitted Cache-Control.
// - Bounded body, header and request time (estimates can take ~100 s);
//   generic 502/504 bodies with no internal details.
// - TLS 1.2+ only. SIGHUP reloads the certificate files; SIGTERM/SIGINT
//   drain and exit.
// Uses Node built-ins only.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_HOST = '127.0.0.1';

const FORWARD_REQUEST_HEADERS = [
  'accept', 'accept-language', 'cache-control', 'content-length', 'content-type', 'cookie',
  'if-none-match', 'origin', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site',
  'user-agent', 'x-gt-request',
];
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

const int = (v, d) => (Number.isFinite(Number.parseInt(v, 10)) ? Number.parseInt(v, 10) : d);

export function proxyConfig(env = process.env) {
  return {
    host: env.GT_PROXY_HOST || '127.0.0.1',
    port: int(env.GT_PROXY_PORT, 3019),
    certFile: path.resolve(ROOT, env.GT_PROXY_CERT || 'runtime/tls/fullchain.pem'),
    keyFile: path.resolve(ROOT, env.GT_PROXY_KEY || 'runtime/tls/privkey.pem'),
    targetPort: int(env.GT_PROXY_TARGET_PORT, 3017), // loopback only; host is fixed
    maxBodyBytes: int(env.GT_PROXY_MAX_BODY_MB, 13) * 1024 * 1024,
    requestTimeoutMs: int(env.GT_PROXY_TIMEOUT_MS, 120_000),
    maxConnections: int(env.GT_PROXY_MAX_CONNECTIONS, 100),
  };
}

// Only plain origin-form paths under /api/. Rejects absolute-form URLs,
// dot segments (raw or encoded), backslashes and NULs.
export function allowedPath(url) {
  if (typeof url !== 'string' || !url.startsWith('/api/')) return false;
  if (url.length > 2048) return false;
  const pathname = url.split('?')[0];
  if (/\\|\0|%00|%2e|%2f|%5c/i.test(pathname)) return false;
  if (pathname.split('/').some((seg) => seg === '.' || seg === '..')) return false;
  return true;
}

function send(res, status, code, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error: { code, message } });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

export function loadTls(cfg) {
  return { cert: fs.readFileSync(cfg.certFile), key: fs.readFileSync(cfg.keyFile), minVersion: 'TLSv1.2' };
}

export function createProxy(cfg, { log = (m) => console.log(`[gym-tls-proxy] ${m}`), tls = loadTls(cfg) } = {}) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 50 });

  const server = https.createServer({ ...tls, minVersion: 'TLSv1.2' }, (req, res) => {
    if (!allowedPath(req.url)) return send(res, 404, 'not_found', 'Not found.');
    if (!METHODS.has(req.method)) return send(res, 405, 'method', 'Method not allowed.');
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > cfg.maxBodyBytes) {
      req.resume();
      return send(res, 413, 'too_large', 'Request is too large.');
    }

    const headers = { host: `${TARGET_HOST}:${cfg.targetPort}` };
    for (const h of FORWARD_REQUEST_HEADERS) if (req.headers[h] !== undefined) headers[h] = req.headers[h];
    if (req.headers['transfer-encoding'] && headers['content-length'] === undefined) headers['transfer-encoding'] = 'chunked';

    const upstream = http.request({ host: TARGET_HOST, port: cfg.targetPort, method: req.method, path: req.url, headers, agent }, (up) => {
      const out = {};
      for (const [k, v] of Object.entries(up.headers)) if (!HOP_BY_HOP.has(k)) out[k] = v; // set-cookie stays an array
      if (!/no-store/i.test(String(out['cache-control'] || ''))) out['cache-control'] = 'no-store';
      res.writeHead(up.statusCode, out);
      up.pipe(res);
      up.on('error', () => res.destroy());
    });
    upstream.setTimeout(cfg.requestTimeoutMs, () => upstream.destroy(Object.assign(new Error('timeout'), { code: 'GT_TIMEOUT' })));
    upstream.on('error', (err) => {
      if (err.code === 'GT_TIMEOUT') send(res, 504, 'backend_timeout', 'The service took too long to respond.');
      else if (err.code !== 'GT_TOO_LARGE') send(res, 502, 'backend_unavailable', 'The service is temporarily unavailable.');
    });

    let seen = 0;
    req.on('data', (chunk) => {
      seen += chunk.length;
      if (seen > cfg.maxBodyBytes) {
        upstream.destroy(Object.assign(new Error('too large'), { code: 'GT_TOO_LARGE' }));
        send(res, 413, 'too_large', 'Request is too large.');
        req.destroy();
      }
    });
    req.pipe(upstream);
    req.on('aborted', () => upstream.destroy());
  });

  server.maxConnections = cfg.maxConnections;
  server.headersTimeout = 20_000;
  server.requestTimeout = cfg.requestTimeoutMs + 10_000;
  server.keepAliveTimeout = 5_000;

  return {
    server,
    // Re-reads certificate files (e.g. after renewal); keeps the old context on failure.
    reload() {
      try {
        server.setSecureContext({ ...loadTls(cfg), minVersion: 'TLSv1.2' });
        log('certificate reloaded');
        return true;
      } catch (err) {
        log(`certificate reload failed, keeping the current one: ${err.code || err.message}`);
        return false;
      }
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(cfg.port, cfg.host, () => resolve(server.address()));
      });
    },
    close(graceMs = 10_000) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          server.closeAllConnections();
          resolve();
        }, graceMs);
        timer.unref();
        server.close(() => {
          clearTimeout(timer);
          agent.destroy();
          resolve();
        });
        server.closeIdleConnections();
      });
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = proxyConfig();
  const proxy = createProxy(cfg);
  const addr = await proxy.listen();
  console.log(`[gym-tls-proxy] https://${addr.address}:${addr.port}/api/* → http://${TARGET_HOST}:${cfg.targetPort} (TLS ≥ 1.2)`);
  process.on('SIGHUP', () => proxy.reload());
  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return;
    stopping = true;
    console.log(`[gym-tls-proxy] ${sig}: draining`);
    await proxy.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
