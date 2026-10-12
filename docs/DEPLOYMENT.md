# Deployment — Vercel front end, durable backend on the existing VPS

## Shape

```
phone ──HTTPS──▶ Vercel (static PWA shell from dist/vercel/public)
                   │  /api/*  external rewrite, never cached
                   ▼
               backend HTTPS origin (today: Cloudflare quick tunnel — temporary)
                   ▼
               VPS 127.0.0.1:3017  Node app: SQLite, photos, VAPID keys,
                                   push outbox dispatcher, sessions
                   ▼
               VPS 127.0.0.1:3018  local vision server (loopback only)
```

- **Vercel runs no app code and holds no app database.** It serves static files and proxies `/api/*`. There are no Vercel functions and no SQLite on Vercel.
- **Providers carry the traffic:** every authenticated API request — sign-in, session cookies, meals and photo uploads — passes through Vercel's proxy and Cloudflare's tunnel over TLS before reaching the VPS. That is subject to those providers' infrastructure and logs, and no privacy guarantee is made about it.
- **Photo estimates use only the VPS's loopback model;** no hosted AI service is involved.
- **The backend stays the single durable store:** database, photos, VAPID keys, the push outbox dispatcher and the vision model.
- **The browser only ever sees the Vercel origin.** Cookies (`__Host-gt_session`, Secure, HttpOnly, SameSite=Lax), the CSRF Origin check, the service worker scope and push subscriptions all bind to it.

## Build the bundle (no secrets in it)

```bash
GT_BACKEND_ORIGIN=https://<backend-https-origin> node scripts/build-vercel.js
# → dist/vercel/{vercel.json, public/…}   (dist/ is git-ignored)
node -e "console.log(require('./dist/vercel/vercel.json').rewrites[0].destination)"   # ALWAYS check before deploying
```

Build the real bundle **after** running tests, and check the printed destination before deploying.
- **Round 7 fix:** before round 7, `npm test` rebuilt `dist/vercel` with a placeholder origin (`backend.example.com`). A preview deployed from that bundle answered `/api` with 502; the coordinator caught it before any user saw it.
- Tests now build only into OS temp directories (`GT_VERCEL_OUT`, restricted to `dist/` or the temp dir), and a regression test asserts the real `dist/vercel` is byte-for-byte unchanged by the suite.

`vercel.json` sets:
- **`/api/:path*` →** `<backend>/api/:path*`, with `x-vercel-enable-rewrite-caching: 0` and `Cache-Control`, `CDN-Cache-Control` and `Vercel-CDN-Cache-Control` all `no-store`. The backend already sends `no-store` (and `private, no-store` for photos).
- **The app shell:** the same CSP and security headers as the Node server, plus `no-cache` so updates arrive.
- **Build settings:** `framework: null`, empty install and build commands, `outputDirectory: public`. These override the host project's framework settings for this deployment; the review preview served all 23 static files.
- **Vercel preview toolbar (not disabled):** on preview deployments, Vercel injects a `vercel.live` feedback-toolbar script into `index.html` (observed 1648 instead of 1485 bytes).
  - **The strict CSP blocks it,** so no external code executes. The CSP is deliberately not weakened.
  - **The flag didn't work:** round 5 added `VERCEL_PREVIEW_FEEDBACK_ENABLED: "0"` via legacy `env`/`build.env` in `vercel.json`. The coordinator's redeploy showed it **did not** stop the injection, so round 7 removed it.
  - **Rejected alternatives:** turning the toolbar off globally for the portfolio project, and setting branch-scoped project env vars, which failed with HTTP 400 because the branch is not in the connected repository.

## After each deployment (backend side)

1. Set `GT_PUBLIC_ORIGIN=https://<the-deployment-url>` in `runtime/gym-together.env`, then restart the app service.
   - Writes from any other origin are refused, including the tunnel URL used directly.
   - Each Vercel *preview* has its own URL, so this must be updated per preview. A stable production alias avoids that.
   - To keep an existing review URL working while a newer deployment is tried, leave `GT_PUBLIC_ORIGIN` on the original and add the new URL to `GT_ADDITIONAL_PUBLIC_ORIGINS` (exact origins only, comma-separated, then restart). Each URL gets its own `__Host-` cookie, so people sign in once per URL. Remove the entry when that deployment is retired.
2. Keep `NODE_ENV=production` and `GT_VISION_DEBUG_RAW=0`. Raw model output is ignored in production anyway.
3. Keep `GT_TRUST_PROXY=0`.
   - Behind Vercel plus the tunnel, every request arrives from loopback. The per-IP sign-in and registration limits are therefore shared by everyone; the per-username lockout still applies. That's acceptable for two users.
   - Trusting `x-forwarded-for` would let anyone who reaches the tunnel directly spoof it. Restricting the origin to Vercel traffic needs a secret request header set by a Vercel `routes` transform from a project environment variable. That is a project settings change, so it's left for the stable setup.

## Current review deployment (review only, not permanent hosting)

| Part | State |
|---|---|
| Front end | Vercel **preview** in the existing `my-site` project: `https://my-site-aiesoaie5-israel-s-projects-906521c1.vercel.app/` — no production alias, no project settings changed; deployment protection overridden to public for this preview only |
| Backend origin | Cloudflare **quick tunnel** (`*.trycloudflare.com`, no account), supervised by the user unit `gym-together-tunnel.service` (`Restart=always`, 10 s → 5 min backoff, at most 6 starts per 15 min, journal logging). Supervision keeps it running; it does **not** keep the hostname. Every real restart gets a new URL (in `runtime/quick-tunnel-url` and the journal), and the front end's `/api` routing must then be pointed at it. A stable hostname needs a named tunnel with a domain, which is deliberately not set up |
| App + vision | systemd user units `gym-together.service` and `gym-together-vision.service` on the VPS (loopback 3017 / 3018); data in the private `runtime/` |
| Data | Controlled **synthetic** test accounts created during acceptance exist. It is not an empty store |

Evidence from the coordinator's runs against the public review URL (synthetic accounts, headless browser; no physical phone):
- **7/7 HTTPS API checks:**
  - unauthenticated access denied;
  - two registrations with Secure HttpOnly SameSite session cookies;
  - JPEG upload and an idempotent meal confirm;
  - the second account gets 404 on the first account's meals and photos;
  - invite plus directional buddy consent;
  - a hostile Origin gets 403.
- **1/1 persistence check:** the data and cookie-authorised isolation survived an actual restart of the app service.
- **5/5 public mobile checks:**
  - sign-in at 360, 390 and 430 px;
  - an authorised meal visible at 390 px;
  - a same-origin manifest with 3 icons, an active service worker, no private API or photo cache entries, and no automatic permission request.
- **1/1 live photo estimate through Vercel:** public banana sample, "120 g" → 107 kcal, 1 g protein (USDA FDC 173944) in 32.3 s, with no raw debug output.

**Asset and cache check (coordinator, 2026-10-11 08:53 UTC):** recorded in the git-ignored operational file `.build-control/assets-cache-reviewed.json`, summarised in the coordinator's task artifact `PUBLIC-REVIEW-ACCEPTANCE.md`.
- **Assets:** 21 unmodified static assets were byte-equal to the source.
- **HTML:** `index.html` was **not** byte-equal, because Vercel injects its feedback script. The strict self-only script CSP stays in place and blocks it.
- **Private responses:** 3 checks (`/api/me`, `/api/day`, a photo) were `no-store`, and public `/api/health` returned 200.
- **Not covered:** no physical device and no push receipt.

**Not shown:**
- a real phone, camera capture or HEIC photo;
- a push notification actually received;
- a stable URL.

## What a stable deployment needs (user decision; no purchase made)

| Need | Options |
|---|---|
| Stable backend HTTPS origin | (a) a named Cloudflare Tunnel: free account plus a domain on Cloudflare, stable hostname, no open ports. (b) TLS on a high port of the VPS public IP: needs a domain and DNS-01 certificates, since ports 80/443 are not available without sudo. (c) Move the backend to a managed host: needs a persistent volume and enough RAM for the vision model, i.e. new monthly cost |
| Stable front-end URL | A dedicated Vercel project or production alias (team permission), or `my-site` production — not touched |
| Real phone push | Test on the user's device after both of the above (iOS needs the Home Screen app, 16.4+) |
| Candidate options assessed, **not authorized and not implemented** | (1) A narrowly approved subdomain such as `gym-backend.israelogbonna.com` (that domain uses Vercel DNS) could allow a DNS-01 certificate and HTTPS on a VPS high port without a new account; it needs explicit approval for the DNS record and a new public listener. The HTTPS proxy, env example, unit template and activation steps are **prepared and tested locally only**; see `docs/STABLE-BACKEND.md`. (2) Porting the API to Vercel functions + a new free Neon project: about 4–6 builder days, with degraded push timing on the free tier. It is blocked on secret env-var delivery (a dedicated project returned 403, branch-scoped env vars returned 400). See the round-6 feasibility notes |
| Deployment tooling | The local Vercel CLI is logged out and the Macs where it was authenticated are offline. Review deployments currently go through the coordinator's connector into the existing project only |

## Not verified here

- **Vercel's documented proxy limits for external rewrites** (timeout and request-body size). One live estimate took 32.3 s through Vercel and succeeded, but no limit was measured.
  - Photos are re-encoded in the browser to about 1600 px JPEG (typically well under 1 MB) before upload, so they're likely fine.
  - An estimate can take 35–150 s. If Vercel ends the proxied request first, the app shows an error and manual entry still works.
  - Consider `GT_VISION_TIMEOUT_MS=100000` behind Vercel.
- **Push delivery** through the public deployment: the server side is tested only with a mock transport. A real send needs a phone that has enabled notifications, and it may fail.
