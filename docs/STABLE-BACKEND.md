# Stable backend HTTPS — prepared, not activated

**Status:** source and templates only, tested **locally** on loopback with a throwaway self-signed certificate.
- **Not done:** no DNS record exists, no certificate has been issued, the project's own public listener has not been activated, and no unit is installed.
- **Unverified:** external reachability of port 3019 through the cloud firewall. The local tests used loopback only, which says nothing about public reachability.
- **Not verified:** public reachability, the certificate itself, whether a Vercel rewrite works to a non-standard port, and renewal.

## Goal and shape

```
phone ─HTTPS─▶ Vercel review app (static shell) ── /api/* rewrite ──▶
   https://gym-backend.israelogbonna.com:3019/api/*      (ops/tls-proxy.js, Node built-ins)
        └─▶ http://127.0.0.1:3017  existing app (unchanged: SQLite, photos, outbox, push)
             (vision server stays on 127.0.0.1:3018 and is NOT reachable through the proxy)
```

This replaces the temporary quick tunnel as the backend origin. The app keeps `GT_PUBLIC_ORIGIN` = the Vercel app URL and `GT_TRUST_PROXY=0`. There is no second app instance, database or dispatcher.

## What `ops/tls-proxy.js` does

- **Path and target:** serves **only** `/api/*`; anything else gets 404. Absolute-form targets, dot segments (raw or encoded), backslashes and NULs are rejected. The target is the **fixed** `127.0.0.1:<GT_PROXY_TARGET_PORT=3017>`, never derived from the request.
- **Request headers:** forwards an allow-list only (cookie, origin, content-type/length, x-gt-request, sec-fetch-*, accept…). It sets Host to the loopback target and drops X-Forwarded-*, Forwarded, X-Real-IP and Proxy-*.
- **Response headers:** passes them through unchanged, including multiple `Set-Cookie` values. It adds `no-store` if the app ever omitted Cache-Control.
- **Limits:**
  - 13 MB body, checked on declared and streamed length;
  - 120 s request timeout (estimates can take ~100 s);
  - 20 s header timeout;
  - 100 connections.
- **Errors:** generic `502`/`504` JSON with no internal details.
- **TLS:** minimum 1.2. `SIGHUP` (`systemctl --user reload …`) reloads the cert and key and keeps the old ones if the new files are invalid. `SIGTERM` drains and exits 0.

Local test (`test/api/tls-proxy.test.js`, loopback ephemeral ports, temp self-signed cert trusted via `ca` — never for production):
- the real isolated app through the proxy: register → `__Host-gt_session` Set-Cookie unchanged, cookie-authenticated `/api/me` with `no-store`, a foreign Origin → 403;
- non-API paths, vision-style paths and traversal → 404, with nothing reaching the backend;
- forged forwarding headers dropped, Host fixed;
- oversize → 413;
- backend down → 502, slow backend → 504;
- TLS 1.1 refused;
- the real entry point: SIGHUP reload, then a clean exit on SIGTERM.

## Exact proposed DNS additions (need the user's approval; nothing else changes)

| Name | Type | Value | Lifetime |
|---|---|---|---|
| `gym-backend.israelogbonna.com` | A | `203.0.113.10` | permanent while used |
| `_acme-challenge.gym-backend.israelogbonna.com` | TXT | the value printed by the ACME client at issuance | temporary; delete after issuance (and again at each renewal) |

- The root, `www`, wildcard and CAA records of `israelogbonna.com` must **not** change. The coordinator checked that the existing CAA already allows Let's Encrypt and that the hostname is currently absent.
- The domain uses Vercel DNS (`ns1/ns2.vercel-dns.com`), so the records are added in that DNS zone.
- **Access gate:**
  - **DNS tooling:** the available DNS tooling can inspect and update existing records, but cannot *create* records. The two records above are new, so they need someone with creation access.
  - **Credentials:** Vercel CLI authentication and a DNS credential for this zone have not been established.
  - **No workarounds:** never replace the zone or rename or repurpose an existing record to get around this.
  - **Tokens:** never paste DNS or API tokens into chat.

## Activation (after the exact DNS records are approved and DNS access is usable; operator, in this order)

1. **Issue the certificate** with a standard ACME DNS-01 client (free Let's Encrypt). Generate the private key on the VPS; it never leaves `runtime/tls/` (dir 700, files 600). No ACME client is selected or installed yet. Installing a verified, project-local, free ACME client is ordinary implementation work within the existing build/deploy scope; it needs no separate approval, because it's not a new paid account or purchase. Activation itself waits only for approval of the exact subdomain DNS records and usable DNS access.
2. **Add the records:** add the TXT value for issuance, then remove it afterwards. Add the A record.
3. **Configure:** `cp ops/tls-proxy.env.example runtime/tls-proxy.env && chmod 600 runtime/tls-proxy.env`, then set `GT_PROXY_HOST=0.0.0.0`. The port stays 3019; no root is needed.
4. **Open TCP 3019** inbound if the cloud firewall or security group blocks it. Its current state is unknown.
5. **Install** `ops/gym-together-tls-proxy.service.example` as a user unit and start it.
6. **Verify from outside:**
   - `curl -sS https://gym-backend.israelogbonna.com:3019/api/health` → `{"ok":true}`;
   - `/` → 404;
   - `openssl s_client -connect …:3019 -servername gym-backend.israelogbonna.com` shows the Let's Encrypt chain and TLS ≥ 1.2.
7. **Point the front end at it:** after `npm test`, run `GT_BACKEND_ORIGIN=https://gym-backend.israelogbonna.com:3019 node scripts/build-vercel.js`, assert the destination in `dist/vercel/vercel.json`, and deploy a preview. Then **verify that Vercel's external rewrite reaches a non-443 port.** If it doesn't, this design needs port 443, which isn't available without sudo, so stop and report.
8. **Run the public checks** through the new preview. Only then retire the quick tunnel.

**Rollback:** stop and disable the unit, remove the A record. The quick-tunnel preview is unaffected.

## Renewal — not automated or verified today

- **Certificate lifetime is changing.** As of October 2026, Let's Encrypt's default (classic) profile issues 90-day certificates. Let's Encrypt has announced this becomes **64 days from 10 February 2027**, with **45 days** planned for 2028 (<https://letsencrypt.org/2026/10/07/64-day-certs>). So don't plan around a fixed manual interval.
- **Recommended:** standard ACME renewal, ideally guided by ACME Renewal Information (ARI), running automatically with a DNS credential scoped to this record once one is authorized. Until then, check the actual certificate's `notAfter` and profile (`openssl x509 -noout -enddate -in runtime/tls/fullchain.pem`) and renew **before it expires**: re-run DNS-01 with a fresh TXT record, place the files, then `systemctl --user reload gym-together-tls-proxy`.
- **If renewal is missed,** the backend stops working when the certificate expires.
- **Not claimed:** automatic DNS-based renewal is neither implemented nor verified, and no renewal schedule or free-quota guarantee is given. (The user said the host itself needs no renewal; that says nothing about certificate renewal or DNS access.)

## Security notes

- The listener exposes only the app's `/api`, with the app's existing authentication, CSRF Origin checks, rate limits and no-store responses. The vision server and every other host service stay loopback-only.
- Direct requests that bypass Vercel are possible once public. Browsers on other sites are refused by the Origin check, and anything else still needs a valid session. Restricting the origin to Vercel traffic (a secret header from Vercel) needs a project env var, which is blocked today.
- The app sees every proxied request as coming from loopback, so the per-IP limits are shared across clients. The per-username lockout still applies.
