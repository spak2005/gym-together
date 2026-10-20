// Builds the HTTP server: session lookup, CSRF checks, routing, JSON errors,
// static shell, plus the outbox dispatcher and periodic cleanup.
import http from 'node:http';
import { openDatabase } from './db.js';
import { ensurePrivateDirs } from './config.js';
import { HttpError, Reply, Router, baseHeaders, checkSameOrigin, parseCookies, readJson, sendJson, serveStatic } from './http.js';
import { RateLimiter, lookupSession, sessionCookie } from './auth.js';
import { contextText, createVision } from './vision.js';
import { reservationMicro, worstCaseMicro } from './vision-hosted.js';
import { resolveHostedModel } from './vision-models.js';
import { createBudget } from './vision-budget.js';
import { createWebPushTransport, loadOrCreateVapid } from './push.js';
import { createDispatcher } from './outbox.js';
import { runCleanup } from './cleanup.js';
import * as account from './routes/account.js';
import * as meals from './routes/meals.js';
import * as social from './routes/social.js';
import * as notify from './routes/notify.js';

// Worst-case cost of one hosted estimate (see server/vision-hosted.js: every
// input byte, the image bound and the whole output cap, at the model's prices).
export { worstCaseMicro };

// The hosted provider's app budget, exactly as the app builds it (also used
// by the evaluation harnesses). Prices come from the resolved model profile,
// never from stale defaults. Refuses a cap that cannot cover even one
// photo-only estimate, instead of running a feature that can never work.
export function hostedBudget(db, v, clock = Date.now) {
  const r = resolveHostedModel(v);
  const photoOnly = reservationMicro(r, contextText({}));
  if (v.dailyBudgetUsd > 0 && photoOnly > v.dailyBudgetUsd * 1e6) {
    throw new Error(`GT_VISION_DAILY_BUDGET_USD=${v.dailyBudgetUsd} cannot cover one ${v.model} estimate (worst case $${(photoOnly / 1e6).toFixed(4)}).`);
  }
  return createBudget(db, {
    dailyUsd: v.dailyBudgetUsd,
    perUserDaily: v.perUserDaily,
    reserveMicro: worstCaseMicro(v),
    prices: { inputPerM: r.priceInputPerM, outputPerM: r.priceOutputPerM },
    clock,
  });
}

export function createApp(config, deps = {}) {
  ensurePrivateDirs(config);
  const db = deps.db ?? openDatabase(config.dbPath);
  const clock = deps.clock ?? Date.now;
  const log = deps.log ?? ((msg) => console.log(`[gym-together] ${msg}`));
  const vapid = loadOrCreateVapid(config);
  const transport = deps.transport ?? createWebPushTransport(config, vapid);
  const vision = deps.vision ?? createVision(config, { budget: config.vision.provider === 'openai' ? hostedBudget(db, config.vision, clock) : null });
  const dispatcher = createDispatcher({ db, transport, clock, log });

  const ctx = {
    db, config, clock, log, vapid, transport, vision, dispatcher,
    limiters: {
      loginIp: new RateLimiter({ windowMs: 15 * 60_000, max: 30 }),
      loginHandle: new RateLimiter({ windowMs: 15 * 60_000, max: 8 }),
      register: new RateLimiter({ windowMs: 60 * 60_000, max: 10 }),
      upload: new RateLimiter({ windowMs: 60 * 60_000, max: 60 }),
      estimate: new RateLimiter({ windowMs: 60 * 60_000, max: 30 }),
      invite: new RateLimiter({ windowMs: 24 * 60 * 60_000, max: 20 }),
      redeem: new RateLimiter({ windowMs: 60 * 60_000, max: 20 }),
      testPush: new RateLimiter({ windowMs: 10 * 60_000, max: 3 }),
      subscribe: new RateLimiter({ windowMs: 60 * 60_000, max: 30 }),
    },
  };
  // After a mutation that enqueued jobs, ask the running dispatcher to look
  // again once the undo grace period has passed.
  let background = false;
  ctx.afterLedger = (result) => {
    if (background && result.newGoals?.length) dispatcher.nudge(config.pushGraceMs + 250);
  };

  const router = new Router();
  for (const mod of [account, meals, social, notify]) mod.register(router, ctx);

  function clientIp(req) {
    if (config.trustProxy && typeof req.headers['x-forwarded-for'] === 'string') {
      return req.headers['x-forwarded-for'].split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }

  async function handle(req, res) {
    baseHeaders(res, config.secureCookies);
    const url = new URL(req.url, 'http://local');
    const { pathname } = url;
    if (!pathname.startsWith('/api/')) {
      if ((req.method === 'GET' || req.method === 'HEAD') && serveStatic(req, res, config.publicDir, pathname)) return;
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not found');
      return;
    }
    const found = router.match(req.method, pathname);
    if (!found) throw new HttpError(404, 'not_found', 'Not found.');
    if (found.methodNotAllowed) throw new HttpError(405, 'method', 'Method not allowed.');
    const { route, params } = found;
    if (req.method !== 'GET' && req.method !== 'HEAD') checkSameOrigin(req, config.allowedOrigins);

    const token = parseCookies(req.headers.cookie)[config.cookieName];
    const session = lookupSession(db, token, config.sessionTtlMs, clock());
    if (session?.renewed) res.setHeader('Set-Cookie', sessionCookie(config, token, config.sessionTtlMs));
    if (route.opts.auth !== false && !session) throw new HttpError(401, 'unauthenticated', 'Please sign in.');

    const result = await route.handler({
      req, res, params, query: url.searchParams, session, user: session?.userId ?? null, ip: clientIp(req),
      json: () => readJson(req, config.maxJsonBytes),
    });
    if (res.headersSent || res.writableEnded) return;
    if (result instanceof Reply) {
      for (const [k, v] of Object.entries(result.headers)) res.setHeader(k, v);
      sendJson(res, result.status, result.body);
    } else {
      sendJson(res, 200, result ?? { ok: true });
    }
  }

  const server = http.createServer((req, res) => {
    const started = Date.now();
    handle(req, res)
      .catch((err) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (err instanceof HttpError) {
          if (err.extra.retryAfter) res.setHeader('Retry-After', String(err.extra.retryAfter));
          sendJson(res, err.status, { error: { code: err.code, message: err.message, ...err.extra } });
        } else {
          log(`error ${req.method} ${req.url?.split('?')[0]}: ${err.stack || err.message}`);
          sendJson(res, 500, { error: { code: 'server_error', message: 'Something went wrong on the server. Nothing was saved.' } });
        }
      })
      .finally(() => {
        if (deps.accessLog) log(`${req.method} ${req.url?.split('?')[0]} ${res.statusCode} ${Date.now() - started}ms`);
      });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 20_000;

  let cleanupTimer;
  return {
    server,
    ctx,
    db,
    async listen(port = config.port, host = config.host) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      if (deps.startBackground !== false) {
        background = true;
        dispatcher.start(config.dispatchIntervalMs);
        dispatcher.nudge(0);
        runCleanup(ctx);
        cleanupTimer = setInterval(() => runCleanup(ctx), 15 * 60_000);
        cleanupTimer.unref();
      }
      return server.address();
    },
    async close() {
      background = false;
      dispatcher.stop();
      clearInterval(cleanupTimer);
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      if (!deps.db) db.close();
    },
  };
}
