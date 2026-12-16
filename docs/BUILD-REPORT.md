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
| Builder | Claude Code CLI, persistent session `ff56edba-8225-4adb-8477-5d645ace4523`. Round 1 started it; rounds 2–5 resumed the **same** session (`--resume`, runtime session id unchanged) |
| Model | requested `claude-opus-5-5`, served `claude-opus-5-5` in every round (launcher `state.json`, rounds 3–5 included), `--effort high` |
| Billing | `api_key_source: none`, `isUsingOverage: false` (first-party subscription; no API-key fallback) |

## Stack and layout

- **Server:** Node 24 `node:http` and `node:sqlite` (WAL, foreign keys, STRICT tables). Dependencies are pinned: `sharp 0.35.5`, `web-push 3.6.7`, and dev-only `playwright 1.64.0`, `@axe-core/playwright 4.13.0`. There is no front-end build and no external assets.
- **Code:** `server/` (API, ledger, outbox, push, vision adapter, `foods.js` USDA reference table), `public/` (PWA), `test/` (unit, api, e2e, live incl. `vision-eval.js`), `ops/` (env and unit templates), `scripts/run.sh`, `scripts/fetch-eval-photos.js`.
- **Private runtime:** `runtime/` (mode 700, git-ignored) holds the DB, photos, `secrets/vapid.json` (600), `gym-together.env` (600) and `vision/` (coordinator-provided model and key file). Tests use throwaway `runtime/test/t-*` stores.

## Commits (local only, nothing pushed)

- **Round 1–2:** `4856c6e` backend · `ed36c79` PWA + e2e · `972ce36` unit/API suites + dispatcher fix · `498e373` local vision integration + ops · `65419a1` estimate text tidy, restart/push e2e, screenshots · `bd41bc4` README, report, offline check.
- **Round 3:** `f3126ad` shell-safe env example and verified sourced startup · `980d7d7` itemized, USDA-backed estimate redesign · `cb1f545` card wording · `823a39e` evaluation harness and docs.
- **Round 4:** `0c82b70` ask instead of inventing numbers for prepared or ambiguous estimates, plus the production debug guard · `c99e245` Vercel front-end bundle with `/api` proxy, proxy test, quick-tunnel helper, `docs/DEPLOYMENT.md` · `f13966d` round-4 docs.
- **Round 5:** `0f2f589` added a toolbar flag that later proved ineffective (removed in round 7) · `3e843d2` docs hygiene (README, DEPLOYMENT, INSTALL, this report).
- **Round 7:** the test isolation fix: tests can no longer overwrite the real `dist/vercel`, enforced by a byte-equality regression test. The ineffective toolbar flag is removed and the docs corrected. A flaky buddy-leak assertion (a substring search that could match digits inside a millisecond timestamp) became a structural key/value check.
- **Round 8:** `09ea844` the `/api`-only HTTPS front (`ops/tls-proxy.js`), env example, unit template and tests · `4dd2af6` `docs/STABLE-BACKEND.md`. These are prepared only: no DNS records, no certificate, and the project's public listener is not activated.
- **Round 9:** docs accuracy. The access gate and renewal wording is corrected, with the Let's Encrypt 64-day announcement cited, and the asset/cache proof file is referenced.
- **Round 10:** `0706ba3` fixed the photo-estimate crash when a draft is logged or discarded during inference (it was a 500 in production; reproduced, then fixed). It adds one job per draft, async start with polling, and cancellation that frees the model slot · `91e9c30` estimate UI: polling, stop cancels, typed numbers never overwritten. The backend fix is deployed via a restart of the app unit, with public synthetic checks passing; the new UI needs a front-end deployment at the existing URL (pending). See `docs/PHOTO-ESTIMATION-REPAIR.md`.
- **Round 11:** `e837e7c` adds an exact, additive `GT_ADDITIONAL_PUBLIC_ORIGINS` allowlist so a newer review deployment can work alongside the original (no wildcards or reflection; an invalid value refuses to start) · `e3ea62b` adds a prepared GPT-4o mini adapter, **off** in production, with an SQLite app budget ($/day plus estimates per account per day). That budget is an app limit, not a provider-account cap. The bounded paid evaluation (≤6 requests, ≤$0.05, public photos) has not been run yet. See `docs/HOSTED-VISION.md` · `71e2fe0` makes signed-in people land on **Log**: explicit-tap photo buttons first, then one short confirmation form. Tests: 125/125 unit+API, 34/34 browser. The new front end needs a deployment; the backend is unchanged and running.

Every commit used named-path staging. Before each one, the diff was scanned for private keys and tokens and checked against the vision key's contents (0 matches). No DB, photos, keys, env files or raw logs are committed.

## Commands run and results (round 4 code; round 5 changes only the Vercel config and docs)

| Command | Result |
|---|---|
| `npm test` (unit + API) | **104/104 pass** in round 8: 95 from round 7, plus 8 TLS-proxy integration tests on loopback with a temporary self-signed cert, plus 1 env-example check. Not rerun in round 9, which changed docs only |
| `npm run test:e2e` (vision disabled) | **30/30 pass** |
| `GT_E2E_LIVE_VISION=1 npm run test:e2e` | **31/31 pass**. A real in-browser estimate for "one banana" prefilled 105 kcal (1 × the USDA 118 g piece × 89 kcal/100 g); the estimate appeared after 41.3 s in the round-4 run (41.4 s and 65.0 s in round 3). Axe is clean on the new per-item basis tags |
| `npm run test:live-vision` | **4/4 pass** in round 3 (estimate path unchanged for that single-food case) |
| Targeted round-4 live recheck (`vision-eval.js`, affected cases only) | Breaded chicken + zucchini asks (3/3, no numbers); spaghetti plate with listed side foods asks (2/2); "one banana" → 105 kcal. See `docs/VISION-EVALUATION.md` §6 |
| `GT_BACKEND_ORIGIN=… node scripts/build-vercel.js` | Bundle (23 static files) built by the builder. The **coordinator** deployed it as an isolated Vercel preview (see public review evidence below). Round 7: tests build only into temp dirs, and the real bundle is rebuilt **after** tests with its destination asserted. A round-5 placeholder clobber caused a 502 preview that the coordinator caught before user delivery |
| `node test/live/vision-eval.js` (natural wording, grams wording, no amount; rechecks) | Results in `docs/VISION-EVALUATION.md` |
| Env-example startup | The unmodified `ops/gym-together.env.example` (with appended port/store overrides) starts via `GT_ENV_FILE=… scripts/run.sh` and reports the label "on-server Qwen3-VL 2B". The old unquoted line fails in bash with `Qwen3-VL: command not found` |
| VPS services (coordinator) | `gym-together.service` and `gym-together-vision.service` are supervised systemd user units on loopback 3017 / 3018; the quick tunnel runs as a separate process. The store now holds controlled synthetic acceptance accounts. The builder never restarted or modified services, and read no user data |

### Public review evidence (run by the coordinator, synthetic accounts, headless; no physical phone)

| Check | Result |
|---|---|
| HTTPS API through `https://my-site-aiesoaie5-…vercel.app` → quick tunnel → VPS | **7/7**: unauthenticated access denied; two registrations with Secure HttpOnly SameSite cookies; JPEG upload and an idempotent meal confirm; cross-account meal/photo 404; directional buddy consent; hostile Origin 403 |
| Actual app-service restart | **1/1**: meals and cookie-authorised isolation persisted |
| Public mobile render (headless) | **5/5**: sign-in at 360/390/430 px; authorised meal at 390 px; same-origin manifest (3 icons), active service worker, no private API or photo cache entries, no automatic permission request |
| Live photo estimate through Vercel | Public banana sample, "120 g" → 107 kcal, 1 g protein (USDA FDC 173944) in 32.3 s; no raw debug output |
| Not shown | A real phone, camera capture, HEIC, push receipt, or a stable URL |

Screenshots use synthetic accounts only; the live estimate screen uses the public Commons banana photo. They are in `docs/screenshots/` at 360, 390 and 430 px, including dark mode, estimate, offline and buddy views.

## Live vision (project-local, real inference) — **experimental**

The coordinator provisioned the runtime:
- **Software:** official llama.cpp b11429 and Qwen3-VL-2B-Instruct Q4_K_M with the Q8 projector, checksums verified.
- **Server:** loopback `127.0.0.1:3018`; key file mode 600, never printed or committed; 2 CPU threads, 1 slot.

**Round 3 usefulness evaluation** (full tables and method in `docs/VISION-EVALUATION.md`):
- **Photos:** 8 public Wikimedia Commons food photos with stated portions.
- **References:** USDA FoodData Central composition × the stated portion. These are consistency references, **not measured ground truth**.

Results:
- **Old design** (the model's own calories): identification 8/8, but calories were within ±25 % on only 3/6 referenced cases. The reference fell inside the model's range only once, and egg + fries came out at 0.27×. Assumption text was boilerplate or contradictory, like the round-2 candy result.
- **New design:**
  - the model only identifies items and reads the stated amount;
  - the server calculates from a cited USDA table (34 foods, 16 with standard piece weights) or shows a flagged model guess;
  - missing amounts, energy-dense unsized items and ~0 kcal guesses become questions.
  - With "one banana", "one apple", "one slice" or "a two-egg omelette", the numbers came from USDA piece weights × composition. With typed grams, all 6 referenced cases used the typed weight and the right USDA food (by construction this equals the reference, so it tests identification and amount handling, not independent accuracy). With no amount, all 8 asked "How much did you eat?".
- **Variability:** the same chicken photo mapped differently between runs before the main-item guard. Hallucinated extra items occur but are not added when one plate amount is given.
- **Latency on final code:** 22 estimates, 33.5–147.8 s, median 47.7 s.
- **Conclusion:** photo-first nutrition is **not** reliable on its own. The shipped path is an experimental "photo + your amount" assistant, with sourced numbers only for tabled foods.
  - **Recommended next step:** add the users' regular dishes to the table from an authoritative regional source (option B in the evaluation).
  - A hosted API (option D) would need a paid account and the user's decision.

**Live API test** (`test/live/vision-local.test.js`, final code):

| Case | Time | Outcome |
|---|---|---|
| Public Commons banana photo, "one banana, about 120 g" | 36.9 s | `ok`: 107 kcal (90–125) = 120 g × fdc 173944. Confirmed → `source=photo_estimate`, estimate stored, photo served after **server restart** |
| Generated blank blue image | 23.5 s | `needs_clarification`, no numbers offered |
| Timeout forced to 1.5 s | 1.5 s | 502 `vision_timeout`. The same draft then logged manually → `source=manual` |

The first round-3 run of this test, with "about 30 g of sweets", exposed a defect: the model rated sweets at 0 kcal/100 g and the app showed a 0 kcal estimate. Unreferenced foods rated under 10 kcal/100 g now get a question instead. The test now uses a tabled food, so it asserts cited values.

## Acceptance checklist (48 items)

### 1. Builder and setup
1. ✅ Clarified model `claude-opus-5-5` (the user's explicit clarification, passed by the orchestrator); genuine CLI with `--model claude-opus-5-5 --effort high`.
2. ✅ Served model and session recorded above; `api_key_source: none`, `isUsingOverage: false`. One coordinator launcher restart resumed the same session (no quota wait).
3. ✅ `npm ci` with lockfile and exact versions; `scripts/run.sh` plus a shell-safe env template (unit-tested by sourcing it in bash; the round-2 unquoted label defect is fixed); runtime ignored; atomic local commits.

### 2. Account isolation and sharing
1. ✅ Auto: a third account gets 404 on another account's meal (GET/PATCH/DELETE), photo, weight, invite, link and sharing. It can't take over or delete a push subscription, and body `userId` spoofing is ignored.
2. ✅ Auto: scrypt hashes, throttling lockout with Retry-After, session expiry and sliding renewal, logout invalidation. `__Host-` + Secure + HSTS verified with an HTTPS public-origin config. Through the public review deployment, the coordinator confirmed Secure HttpOnly SameSite session cookies (synthetic accounts).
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
3. ✅ Live-vision: real provider requests succeed and are integrated. Usefulness was evaluated on 8 public photos against USDA references; the model is labelled **experimental**, and its own calories are no longer used for tabled foods (see `docs/VISION-EVALUATION.md`). A photo meal saved without an estimate is `manual`.
4. ✅ Auto + Live: the portion field is always visible; counts and typed weights drive the amounts. Missing amounts, non-food photos, unsized energy-dense items, ~0 kcal guesses, malformed or nonsense output, 5xx, timeout, unreachable and busy each give a clear message or question, and the draft can still be logged manually. The range is a labelled heuristic allowance, not measured uncertainty.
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
1. ✅ Manifest (standalone, `start_url /#/today`, any and maskable icons), SW registered, shell-only network-first cache, update banner and offline banner — verified over loopback, and over public HTTPS through the Vercel review preview (same-origin manifest with 3 icons, active service worker, no private API or photo cache entries; coordinator, headless).
2. ✅/◑ Browser: no permission request without a tap (prompt counter = 0). The iOS (needs Home Screen 16.4+), Android install and blocked/unsupported guidance comes from capability detection. **Not checked on real iOS or Android devices.**
3. ✅ Auto: subscriptions and preferences survive restart; create, delete and test are owner-only; test push is limited to 3 per 10 min and goes only to the caller's devices.
4. ✅ Auto: http, IP literals, localhost, 169.254.x, lookalike hosts, non-443 ports and credentials are refused; DNS resolving to private, tailnet (100.64/10) or link-local addresses is refused; redirects are never followed.
5. ◑ The SW focuses or opens only same-origin `/#/…` routes. Browser: a signed-out deep link returns to its destination after sign-in. **An actual notification tap is unverified.**
6. ❌ **Unverified:** a controlled browser receiving a real push. Headless Chromium has no push service (permission is blocked and the app correctly shows guidance with no false "on"). This needs a real or managed browser on HTTPS.
7. ❌ **Unverified:** iPhone Home Screen closed-app receipt and tap. This needs the user's device.

### 8. Delivery
1. ✅ The app and vision run as supervised systemd user units (coordinator). Durable data is in the private `runtime/`; it now contains controlled synthetic acceptance accounts. Restart persistence is tested locally and through the public review deployment (1/1). The builder changed no service, route or Tailscale setting.
2. ◑ Public HTTPS **review** deployment works: a Vercel preview → temporary Cloudflare quick tunnel → VPS, verified by the coordinator with synthetic accounts (API 7/7, restart 1/1, mobile 5/5, a live estimate). It is **not** stable hosting: the tunnel URL changes on restart, a dedicated Vercel project returned 403, and a stable backend origin needs a user decision. Tailscale was rejected; nothing was purchased.
3. ◑ Both phones could reach the review URL over ordinary HTTPS, but it is review-only. Inviting the buddy is held for the user's review; no email, outreach or invite was sent.
4. ✅ `README.md`, `docs/DEPLOYMENT.md` and `docs/INSTALL.md` (user handoff for the review URL): install, run, supervision, the Vercel + backend deployment, a full use guide and limitations.
5. ✅ Named-path commits with secret checks; no push.

**Tally (builder's original 48-check plan, recounted in round 5 from the item lines above):** 40 ✅ · 6 ◑ (partly verified; the rest needs a real device, stable hosting or manual review) · 2 ❌ (device gates: real push receipt and iPhone closed-app tap).

## Defects found by the checks and fixed

- `replaceChildren` / `append` with `null` rendered the text "null" (onboarding and log). Fixed with null-safe helpers.
- Malformed SVG circle paths broke the camera, plate and settings icons.
- Chart y-axis labels collided with bars.
- Secondary capture buttons wrapped at 360 px.
- `[hidden]` lost to `.btn { display }`, so "Stop waiting" stayed visible after an estimate arrived.
- The schema length cap cut estimate text mid-word.
- Test servers got a hidden extra dispatcher via the post-commit nudge.
- Round 3: the env example's unquoted `GT_VISION_LABEL` broke bash-sourced startup.
- Round 3 estimate defects (count overriding a typed weight, zero-gram ordering, partial totals, a wrong reference key, a lost main-item match, a 0 kcal guess) are listed in `docs/VISION-EVALUATION.md` §2d.

## Remaining actions (owner)

1. **Coordinator:**
   - The known-working review URL remains `my-site-aiesoaie5…`. A redeploy is needed only if the backend origin changes. In that case: rebuild with the new `GT_BACKEND_ORIGIN` **after** tests, assert the destination in `dist/vercel/vercel.json`, redeploy, update `GT_PUBLIC_ORIGIN` and restart the app unit.
   - The injected Vercel toolbar script stays blocked by the strict CSP. There is no working flag, and the global or portfolio toolbar setting is deliberately not changed.
2. **User decisions (unresolved):**
   - a stable backend HTTPS origin (e.g. a named Cloudflare tunnel with a domain);
   - a dedicated Vercel project or production alias (creating a project returned 403; the local CLI is logged out and the Macs are offline);
   - the photo-estimate provider (`docs/VISION-EVALUATION.md` §5);
   - when to invite the second user (held).
3. **The owner, on a phone** (`docs/INSTALL.md`):
   - Install from the review URL. Try **Enable notifications → Send a test notification**; it may fail, and no receipt has been shown yet.
   - Photograph a real meal with an amount (items 4.1, 7.5, 7.6, 7.7).
