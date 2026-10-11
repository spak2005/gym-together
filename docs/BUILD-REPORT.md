# Gym Together — build report

Build date 2026-10-11. This report covers only what was actually run. Evidence levels are kept separate:
- **Auto** — automated test against the real backend with an isolated store;
- **Browser** — project-local headless Chromium;
- **Live-vision** — real inference on the project-local model;
- **Mock push** — server logic only, with no real push service;
- **Unverified** — not tested here.

## Builder

| Item | Evidence |
|---|---|
| Builder | Claude Code CLI, persistent session `ff56edba-8225-4adb-8477-5d645ace4523`. Round 1 started it; round 2 resumed the **same** session after the coordinator's launcher restart |
| Model | requested `claude-opus-5-5`, served `claude-opus-5-5` (launcher `state.json`), `--effort high` |
| Billing | `api_key_source: none`, `isUsingOverage: false` (first-party subscription; no API-key fallback) |

## Stack and layout

- **Server:** Node 24 `node:http` and `node:sqlite` (WAL, foreign keys, STRICT tables). Dependencies are pinned: `sharp 0.35.5`, `web-push 3.6.7`, and dev-only `playwright 1.64.0`, `@axe-core/playwright 4.13.0`. There is no front-end build and no external assets.
- **Code:** `server/` (API, ledger, outbox, push, vision adapter), `public/` (PWA), `test/` (unit, api, e2e, live), `ops/` (env and unit templates), `scripts/run.sh`.
- **Private runtime:** `runtime/` (mode 700, git-ignored) holds the DB, photos, `secrets/vapid.json` (600), `gym-together.env` (600) and `vision/` (coordinator-provided model and key file). Tests use throwaway `runtime/test/t-*` stores.

## Commits (local only, nothing pushed)

`4856c6e` backend · `ed36c79` PWA + e2e · `972ce36` unit/API suites + dispatcher fix · `498e373` local vision integration + ops · `65419a1` estimate text tidy, restart/push e2e, screenshots · (this report, README and the offline check are in the final commit).

Every commit used named-path staging. Before each one, the diff was scanned for private keys and tokens and checked against the vision key's contents (0 matches). No DB, photos, keys, env files or raw logs are committed.

## Commands run and results (final runs)

| Command | Result |
|---|---|
| `npm test` (unit + API) | **77/77 pass** (28 unit, 49 API), 15 s |
| `npm run test:e2e` (vision disabled) | **30/30 pass** |
| `GT_E2E_LIVE_VISION=1 npm run test:e2e` | **31/31 pass**. The real estimate appeared in the browser after 23.1 s |
| `npm run test:live-vision` | **4/4 pass** (see the live vision section below) |
| Production loopback (coordinator's `gym-together.service`) | `GET /api/health` → 200 `{"ok":true}`. A foreign-Origin write → 403. The production DB has 0 users, sessions, meals, photos, subscriptions and outbox rows (empty start). File modes: runtime 700, secrets 700, vapid.json 600, env 600, sqlite 600 |

Screenshots (synthetic accounts only; the live estimate uses the public candy sample image) are in `docs/screenshots/` at 360, 390 and 430 px, including dark mode, estimate, offline and buddy views.

## Live vision (project-local, real inference)

The coordinator provisioned the runtime:
- **Software:** official llama.cpp b11429 and Qwen3-VL-2B-Instruct Q4_K_M with the Q8 projector, checksums verified.
- **Server:** loopback `127.0.0.1:3018`; key in `runtime/vision/api-key` (mode 600; never printed or committed); 2 CPU threads, 1 slot.

What I added on the app side:
- **Adapter:** sends a 768 px re-encode and requires schema-constrained JSON with a "describe first" prompt. The server validates the output again: finite, ordered range, protein kcal ≤ total. Requests run one at a time with a queue of at most 3; an unreachable server pauses estimates for 60 s.
- **UI:** shows an elapsed timer, a "Stop waiting" manual escape, what the model saw, the range and plain uncertainty wording.

Measured through the app API (`test/live/vision-local.test.js`, two runs on final code paths):

| Case | Time | Outcome |
|---|---|---|
| Public candy sample, "a small handful" | 38.5 s / 22.9 s | `ok`: "candies", 15 kcal (10–20), 0 g protein, three assumptions. Confirmed with an edited number → `source=photo_estimate`, estimate stored, photo served after **server restart** |
| Generated blank blue image | 32.7 s / 17.7 s | `needs_clarification`, no numbers offered |
| Timeout forced to 1.5 s | 1.5 s | 502 `vision_timeout`. The same draft then logged manually → `source=manual` (never labelled as AI) |
| Browser (e2e live) | 19–23 s | Estimate card shown, fields prefilled, axe clean, meal logged |

Limits:
- This proves the app is integrated with real image inference. It does **not** prove nutrition accuracy: a 2B CPU model is a rough guide, and numbers must be checked.
- It has not been tested with real meal photos; only a public sample image and synthetic images were used.
- Latency is about 18–40 s per estimate on this host, and longer if another estimate is queued (one slot).

## Acceptance checklist (48 items)

### 1. Builder and setup
1. ✅ Clarified model `claude-opus-5-5` (the user's explicit clarification, passed by the orchestrator); genuine CLI with `--model claude-opus-5-5 --effort high`.
2. ✅ Served model and session recorded above; `api_key_source: none`, `isUsingOverage: false`. One coordinator launcher restart resumed the same session (no quota wait).
3. ✅ `npm ci` with lockfile and exact versions; `scripts/run.sh` plus env template; runtime ignored; six atomic local commits.

### 2. Account isolation and sharing
1. ✅ Auto: a third account gets 404 on another account's meal (GET/PATCH/DELETE), photo, weight, invite, link and sharing. It can't take over or delete a push subscription, and body `userId` spoofing is ignored.
2. ✅/◑ Auto: scrypt hashes, throttling lockout with Retry-After, session expiry and sliding renewal, logout invalidation. `__Host-` + Secure + HSTS verified with an HTTPS public-origin config; **not yet exercised over the real tailnet HTTPS route.**
3. ✅ Auto: missing header, foreign Origin, cross-site fetch metadata and form posts are refused. API responses are `no-store` and photos `private, no-store`. Browser: the SW cache holds 20 shell entries and none under `/api/`.
4. ✅ Auto: token stored hashed; single use; self-link refused without consuming the token; expiry (72 h); revoke; already-linked. 8 concurrent redeemers → exactly one 201 and one link.
5. ✅ Auto + Browser: a new link exposes only name and sharing flags. Progress, targets and meals are enforced independently on the server.
6. ✅ Auto: revoking sharing or unlinking removes reads and the meal photo at once and cancels queued jobs. With totals shared and targets hidden, the responses contain no target numbers, status or ratios.
7. ✅ Browser: sign-out does a full reload; protected routes then need sign-in and no prior data stays in the DOM. Auto: subscriptions are bound to the session and removed on logout or expiry, and a second account on the same device is refused until the first signs out.

### 3. Targets and date rules
1. ✅ Auto: 25 y/70 kg/175 cm gives REE 1673.75 (+5) and 1507.75 (−161). Imperial inputs give the identical result.
2. ✅ Auto + Browser: the manual path stores no physiology. Inputs are finite and bounded; under-18 gets no automatic estimate.
3. ✅ Auto: gain = maintenance + 300, lose = −min(300, 10 %), maintain = 0, all ±100 and editable. No suggestion below max(REE, 1200).
4. ✅ No prefilled measurements and the production DB is empty. Targets are labelled estimated, estimated-then-edited or manual, with assumptions and sources.
5. ✅ Auto: midnight rollover in New York, Tokyo and London; DST spring-forward (23 h) and fall-back (25 h) days; skipped wall time resolves forward.
6. ✅ Auto: a time-zone change is explicit and history keeps its stored day and zone. Backdated entries land on the chosen day with `notify=0` and no outbox rows.
7. ✅ Auto: target versions are effective from their own day, so old days keep old targets. Weight entries and target edits create no events or broadcasts.

### 4. Photo, estimate and ledger
1. ◑ Browser: choose-photo flow works; a JPEG with EXIF orientation 6 is stored portrait; PNG is accepted. HEIC: the server returns 415 `heic_unsupported` with guidance, and the client converts to JPEG first where the browser can decode it. **Real phone camera capture and iOS HEIC→JPEG conversion are unverified.**
2. ✅ Auto: 12 MB limit (413), malformed JPEG (422), SVG/GIF (415), a 48 MP decompression bomb (422), EXIF stripped (marker absent), owner/consent-checked photo route.
3. ✅ Live-vision: real provider requests succeed (table above). A photo meal saved without an estimate is `manual`.
4. ✅ Auto + Live: portion/preparation/hidden-ingredient context is sent. Malformed, nonsense, 5xx, timeout, unreachable, busy and non-food outcomes each give a clear message, and the draft can still be logged manually.
5. ✅ Auto: drafts and cancelling never change totals, and cancelling deletes the photo file. 10 concurrent confirms with one request id → one meal (one 201, nine 200). A late retry after delete does not resurrect the meal.
6. ✅ Auto + Browser: edit, delete, move-day and reuse update totals; totals, sessions, photos, subscriptions and VAPID keys persist across restart (API and browser).
7. ✅ Browser: offline shows a banner; Save shows "Not saved — you seem to be offline…" and stays on the form. After reconnecting, the same request logs exactly once. Server errors say "Nothing was saved."

### 5. Buddy dashboard and trends
1. ✅ Browser, two accounts: shared totals appeared after 10.4 s; a new meal after 9.8 s; a delete correction after 9.3 s (10 s polling while visible, paused when hidden).
2. ✅ The buddy view is labelled "Their day · <their local date>". Calorie events require entry from below; above-range shows only a neutral chip with no celebration or comparison.
3. ✅ Auto + Browser: unlogged days are gaps (hollow marker), not zero; a recorded 0 kcal day is distinct; averages use logged days only; weight is private.
4. ✅ Browser: at 360, 390 and 430 px the capture button is 320–390 × 76 px at y = 94, with no horizontal overflow; tap targets ≥ 40 px (main ones ≥ 48).
5. ◑ Browser: axe (WCAG 2.1 A/AA) shows 0 violations on welcome, onboarding, today (light and dark), log, estimate, trends, settings and buddy. Reduced motion is honoured. Labels, focus-on-navigate and a skip link are present. **No manual screen-reader pass was done.**

### 6. Transactional goals and outbox
1. ✅ Auto: protein ≥ target and calorie entry into range each create one actor/day/goal event, with outbox rows in the same transaction.
2. ✅ Auto: edit down and back up, delete and re-add, and duplicate confirms → no new events or jobs. A 4-thread claim race over 301 jobs → each claimed exactly once.
3. ✅ Auto: an injected failure on outbox insert rolls back the meal and event too. An expired `sending` claim is recovered after restart, and a live claim is left alone.
4. ✅ Auto: just before sending, the dispatcher re-checks link, actor sharing, recipient opt-in, mute and current goal validity. An undo cancels the job as `no_longer_true`.
5. ✅ Auto: quiet hours in the recipient's zone (Tokyo, across midnight) defer to 07:30 local; jobs that would arrive after the 12 h lifetime expire. Unit tests cover DST quiet-hour ends.
6. ✅ Mock push: 404/410 deletes the subscription. 429 honours Retry-After; 5xx backs off exponentially (30 s → 30 min cap) up to 5 attempts, then fails.
7. ✅ Documented in `server/outbox.js` and here: delivery to the push service is at-least-once. A crash after the push service accepts a message can resend it once, and "accepted" does not mean the phone displayed it.

### 7. PWA and real push
1. ◑ Manifest (standalone, `start_url /#/today`, any and maskable icons), SW registered, shell-only network-first cache, update banner and offline banner — all verified over loopback HTTP (a secure context). **Not yet checked over the tailnet HTTPS route.**
2. ✅/◑ Browser: no permission request without a tap (prompt counter = 0). The iOS (needs Home Screen 16.4+), Android install and blocked/unsupported guidance comes from capability detection. **Not checked on real iOS or Android devices.**
3. ✅ Auto: subscriptions and preferences survive restart; create, delete and test are owner-only; test push is limited to 3 per 10 min and goes only to the caller's devices.
4. ✅ Auto: http, IP literals, localhost, 169.254.x, lookalike hosts, non-443 ports and credentials are refused; DNS resolving to private, tailnet (100.64/10) or link-local addresses is refused; redirects are never followed.
5. ◑ The SW focuses or opens only same-origin `/#/…` routes. Browser: a signed-out deep link returns to its destination after sign-in. **An actual notification tap is unverified.**
6. ❌ **Unverified:** a controlled browser receiving a real push. Headless Chromium has no push service (permission is blocked and the app correctly shows guidance with no false "on"). This needs a real or managed browser on HTTPS.
7. ❌ **Unverified:** iPhone Home Screen closed-app receipt and tap. This needs the user's device.

### 8. Delivery
1. ✅ The coordinator's `gym-together.service` serves loopback 3017 (health 200, empty DB). Restart persistence is tested. No other service, port or route was changed by the builder (`tailscale serve status` shows only the original 443/8443/8444/8445/5901 entries).
2. ❌ **Pending coordinator:** the private HTTPS route `tailscale serve --bg --https=8446 http://127.0.0.1:3017` is prepared, not applied; production env already sets `GT_PUBLIC_ORIGIN` to the :8446 URL.
3. ❌ **Pending decision:** the buddy's tailnet access is unknown, and no outreach or invite was made.
4. ✅ `README.md`: install, run, supervision, the 8446 route, a full use guide and limitations.
5. ✅ Named-path commits with secret checks; no push.

**Tally:** 38 ✅ · 6 ◑ (partly verified; the rest needs a device, HTTPS or manual review) · 4 ❌ (operational or device gates outside the builder’s scope).

## Defects found by the checks and fixed

- `replaceChildren` / `append` with `null` rendered the text "null" (onboarding and log). Fixed with null-safe helpers.
- Malformed SVG circle paths broke the camera, plate and settings icons.
- Chart y-axis labels collided with bars.
- Secondary capture buttons wrapped at 360 px.
- `[hidden]` lost to `.btn { display }`, so "Stop waiting" stayed visible after an estimate arrived.
- The schema length cap cut estimate text mid-word.
- Test servers got a hidden extra dispatcher via the post-commit nudge.

## Remaining actions (owner)

1. **Coordinator:** restart `gym-together.service` to load commit `65419a1`+, since the running instance predates the estimate-text fix. Then run `tailscale serve --bg --https=8446 http://127.0.0.1:3017` and open `https://<node>.ts.net:8446` in the managed browser. Check sign-in, the `__Host-` cookie, the manifest/SW, and a real **Enable notifications → Send a test notification** (this covers items 7.1, 7.6 and 8.2).
2. **Israel, on iPhone:** add the app to the Home Screen, enable notifications, close the app, and receive and tap a test notification. Photograph a real meal to confirm HEIC→JPEG conversion and judge estimate usefulness (items 4.1, 7.5, 7.7).
3. **Decision:** how the second user reaches the tailnet (item 8.3). The app's invite link works once access exists.
