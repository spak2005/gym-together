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

- **Nothing user-related runs or is stored on Vercel.** It serves only static files and proxies `/api/*`. There are no Vercel functions, so there's no SQLite on Vercel, and no false persistence claims.
- **The backend stays the single durable store:** database, photos, VAPID keys, the push outbox dispatcher and the vision model.
- **The browser only ever sees the Vercel origin.** Cookies (`__Host-gt_session`, Secure, HttpOnly, SameSite=Lax), the CSRF Origin check, the service worker scope and push subscriptions all bind to it.

## Build the bundle (no secrets in it)

```bash
GT_BACKEND_ORIGIN=https://<backend-https-origin> node scripts/build-vercel.js
# → dist/vercel/{vercel.json, public/…}   (dist/ is git-ignored)
```

`vercel.json` sets:
- **`/api/:path*` →** `<backend>/api/:path*`, with `x-vercel-enable-rewrite-caching: 0` and `Cache-Control`, `CDN-Cache-Control` and `Vercel-CDN-Cache-Control` all `no-store`. The backend already sends `no-store` (and `private, no-store` for photos).
- **The app shell:** the same CSP and security headers as the Node server, plus `no-cache` so updates arrive.
- **Build settings:** `framework: null`, empty install and build commands, `outputDirectory: public`. These override a host project's framework settings for this deployment. Verify on the first preview.

## After each deployment (backend side)

1. Set `GT_PUBLIC_ORIGIN=https://<the-deployment-url>` in `runtime/gym-together.env`, then restart the app service.
   - Writes from any other origin are refused, including the tunnel URL used directly.
   - Each Vercel *preview* has its own URL, so this must be updated per preview. A stable production alias avoids that.
2. Keep `NODE_ENV=production` and `GT_VISION_DEBUG_RAW=0`. Raw model output is ignored in production anyway.
3. Keep `GT_TRUST_PROXY=0`.
   - Behind Vercel plus the tunnel, every request arrives from loopback. The per-IP sign-in and registration limits are therefore shared by everyone; the per-username lockout still applies. That's acceptable for two users.
   - Trusting `x-forwarded-for` would let anyone who reaches the tunnel directly spoof it. Restricting the origin to Vercel traffic needs a secret request header set by a Vercel `routes` transform from a project environment variable. That is a project settings change, so it's left for the stable setup.

## What is temporary today (review only)

- **Backend origin = Cloudflare quick tunnel** (`ops/quick-tunnel.sh` with a checksum-verified project-local cloudflared; no account).
  - The `*.trycloudflare.com` URL **changes on every restart**, and is not intended for production.
  - After a restart: rebuild the bundle with the new URL, redeploy, then update `GT_PUBLIC_ORIGIN`.
- **Vercel preview in the existing `my-site` project** (isolated preview only; no production alias, settings or source changes).
  - Preview deployments may have Vercel Deployment Protection enabled, which would require a Vercel login. Check before sharing.
  - Creating a separate `gym-together` project returned 403, so a team permission is needed.

## What a stable deployment needs (user decision; no purchase made)

| Need | Options |
|---|---|
| Stable backend HTTPS origin | (a) a named Cloudflare Tunnel: free account plus a domain on Cloudflare, stable hostname, no open ports. (b) TLS on a high port of the VPS public IP: needs a domain and DNS-01 certificates, since ports 80/443 are not available without sudo. (c) Move the backend to a managed host: needs a persistent volume and enough RAM for the vision model, i.e. new monthly cost |
| Stable front-end URL | A dedicated Vercel project or production alias (team permission), or `my-site` production — not touched |
| Real phone push | Test on the user's device after both of the above (iOS needs the Home Screen app, 16.4+) |

## Not verified here

- **Vercel's proxy limits for external rewrites** (timeout and request-body size).
  - Photos are re-encoded in the browser to about 1600 px JPEG (typically well under 1 MB) before upload, so they're likely fine.
  - An estimate can take 35–150 s. If Vercel ends the proxied request first, the app shows an error and manual entry still works.
  - Consider `GT_VISION_TIMEOUT_MS=100000` behind Vercel.
- **Cookie, Origin and caching behaviour through the real Vercel edge.** It was verified only with a local test using the same headers (`test/api/proxy.test.js`). Confirm on the first preview: sign up, log a meal, reload, then check that `/api/me` returns `no-store` and the session cookie is `__Host-gt_session` on the Vercel host.
