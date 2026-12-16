<div align="center">

<img src="public/icons/icon-192.png" width="88" alt="Gym Together icon">

# Gym Together

**A quiet, camera-first food log for two friends with different goals.**

Snap a meal, get an itemised estimate backed by USDA reference values, correct it, log it.
See today's calorie range, protein and carbs at a glance, and share exactly as much as you choose with one buddy.

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A524-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![PWA](https://img.shields.io/badge/PWA-installable-5A0FC8?logo=pwa&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps)
[![Front end](https://img.shields.io/badge/front%20end-vanilla%20JS%2C%20no%20build-F7DF1E?logo=javascript&logoColor=black)](public/js)
[![Runtime deps](https://img.shields.io/badge/runtime%20deps-2-informational)](package.json)
[![Tests](https://img.shields.io/badge/tests-node%3Atest%20%2B%20Playwright-2EAD33?logo=playwright&logoColor=white)](test)

</div>

## Features

**Logging that starts with the camera**
- The app opens on **Log**. The camera opens only when you tap **Photograph food** or **Choose photo**; it never asks for camera permission on its own.
- Photos are downscaled and re-encoded to JPEG in the browser, then sniffed, auto-rotated and re-encoded again on the server with all metadata (including location) stripped. Originals are never written to disk.
- **Enter manually** and **Recent** (refill from a past meal) always work, with or without photo estimates.
- Carbs are optional per meal. A blank value counts as *unknown*, not zero, and the app says so ("at most 270 g left").
- Meals can be edited, deleted or moved to an earlier day (up to 60 days back). A per-request ID means double taps and retries never log twice.

**Photo estimates you can check**
- Add an optional description ("2 fried eggs, cooked in a tablespoon of oil") and tap **Estimate from photo**. The vision model identifies foods and amounts (plus a per-100 g guess for foods outside the reference table) against a fixed JSON schema; the server does all the arithmetic and validation.
- 40 common foods (eggs, rice, bread, pizza, chicken, fries, beans, plantain, oils, butter, sugar and more) use cited **USDA FoodData Central** values per 100 g, multiplied by your amount or USDA's standard piece weight. Anything else is shown as the model's own guess and labelled as such.
- The result card lists every item with where its amount came from (*your amount*, *your count × USDA portion*, *your description*, *guessed from photo*), its source tag (`USDA #173944` or *model estimate*), a rough range and the model's own uncertainties.
- Cooking fat is linked to the food it cooked and counted once. Non-food photos, missing amounts and prepared variants of a tabled food get a short question instead of numbers.
- Estimates run asynchronously: the browser polls the draft, you can **Stop waiting** at any time, and a late result never overwrites what you typed. Nothing counts until you tap **Log meal**.

**Targets without the guilt**
- Optional estimate from age, height, weight and activity (Mifflin–St Jeor × activity level) gives a calorie **range** (±100 kcal) and a protein target (1.6 g/kg). You can edit every number or skip the estimate and type targets you already use.
- Automatic suggestions never go below max(resting energy, 1200 kcal) and have no deadlines or physique predictions.
- A daily carb goal is derived from your own calorie and protein targets (30 % of the range midpoint left for fat), or set by hand.
- Status wording is neutral (*Below / In range / Above*). Reaching a target shows one small note for the day.

**Trends**
- 7- or 28-day calories and protein against each day's own targets. Days with no entries are gaps, not zeros, and are left out of averages.
- Optional weight log, visible only to you; it never changes targets by itself.

**A buddy, on your terms**
- Invite with a single-use link that expires after 3 days and can be revoked.
- Linking shares nothing by default. Each person chooses *daily totals & milestones*, *targets* and *meal details* independently; **Unlink** removes everything for both. Weight is never shared.
- The buddy card refreshes about every 10 seconds while the app is open and is labelled with *their* local day.

**Notifications you control**
- Opt-in Web Push (VAPID) for buddy milestones, with **Mute all**, **Quiet hours** in your own time zone and a **test notification** button.
- Milestones wait a 20-second grace period so a quick undo cancels them. Notifications held overnight that go stale are dropped, not delivered late.
- Payloads carry only a display name and the milestone, never numbers or photos.

**Installable and private by default**
- Installable PWA (Android, and iOS 16.4+ from the Home Screen), light and dark themes, offline banner.
- The service worker caches only the public app shell, never API responses or photos.

## Getting started

**Requirements:** Node.js **24 or newer** (it uses the built-in `node:sqlite`). Nothing else is needed for manual logging. Everything installs inside the project folder.

```bash
git clone https://github.com/spak2005/gym-together.git
cd gym-together
npm ci
npm start
```

Open <http://127.0.0.1:3017>, create an account (a username and a password of 10+ characters, no email) and walk through the one-minute setup. Photo estimates are disabled by default, so this runs as a manual food log.

The first start creates `runtime/` (mode 700) with the SQLite database, a `photos/` folder and `secrets/vapid.json` (push keys, mode 600). A fresh database is empty: there are no seed users. Health check:

```bash
curl -s http://127.0.0.1:3017/api/health   # {"ok":true}
```

### With a settings file

`scripts/run.sh` (also `npm run start:env`) loads `runtime/gym-together.env` before starting, which is how the supervised service runs:

```bash
cp ops/gym-together.env.example runtime/gym-together.env
chmod 600 runtime/gym-together.env
# edit it: public origin, vision provider
npm run start:env
```

The file is sourced by bash, so quote values with spaces (`GT_VISION_LABEL='on-server Qwen3-VL 2B'`). Point `GT_ENV_FILE` at a different file if needed.

### Turning on photo estimates locally

Run any OpenAI-compatible vision server on loopback and point the app at it. The reference setup is llama.cpp's `llama-server` with Qwen3-VL-2B-Instruct (Q4_K_M weights plus the Q8_0 `mmproj` projector); the exact flags are in [`ops/gym-together-vision.service.example`](ops/gym-together-vision.service.example).

```bash
GT_VISION_PROVIDER=openai-compatible
GT_VISION_BASE_URL=http://127.0.0.1:3018/v1
GT_VISION_MODEL=gym-local-vision          # the server's --alias
GT_VISION_API_KEY_FILE=runtime/vision/api-key
```

On a 2-core CPU budget an estimate takes roughly 35–80 seconds. For the hosted provider see [docs/HOSTED-VISION.md](docs/HOSTED-VISION.md) and [`ops/hosted-vision.env.example`](ops/hosted-vision.env.example).

## Testing

```bash
npm test                 # unit + API suites (192 tests)
```

The API suites start the real server on an isolated `runtime/test` store with synthetic accounts and a mock push transport; nothing touches a real database, push service or model.

| Command | What it covers | Needs |
|---|---|---|
| `npm test` | Nutrition maths, estimate validation and regressions, budgets, time zones, auth, sessions, CSRF and origin rules, buddy consent, push outbox, proxy, static headers | Node only |
| `npm run test:e2e` | Two accounts in headless Chromium at 360, 390 and 430 px: onboarding, logging, estimates, buddy sharing, offline, restart, axe accessibility checks; regenerates `docs/screenshots/` | `PLAYWRIGHT_BROWSERS_PATH=.cache/ms-playwright npx playwright install chromium` |
| `GT_E2E_LIVE_VISION=1 npm run test:e2e` | The above plus one real estimate | A running local vision server |
| `npm run test:live-vision` | Food, non-food, timeout fallback and persistence through the real API | A running local vision server |
| `node scripts/fetch-eval-photos.js && node test/live/vision-eval.js` | Estimate quality on public Wikimedia Commons photos against USDA references | A running local vision server |

Results, evidence levels and what is still unverified are recorded in [docs/BUILD-REPORT.md](docs/BUILD-REPORT.md).

## Privacy and security

- **Accounts:** passwords hashed with scrypt (N = 2<sup>15</sup>); no email address collected.
- **Sessions:** random opaque tokens stored only as SHA-256 hashes; `HttpOnly`, `SameSite=Lax`, and `Secure` with the `__Host-` prefix over HTTPS; sliding expiry and logout.
- **Writes:** every non-GET request needs a custom `X-GT-Request` header, and its `Origin` and `Sec-Fetch-Site` (when sent) must match an exact allow-list. Sign-in, registration, uploads, estimates, invites and test pushes are rate-limited; request bodies are size-bounded.
- **Isolation:** every query is scoped to the signed-in person or to a currently valid buddy grant. Photos are re-checked on every request and served `private, no-store`.
- **Headers:** strict Content-Security-Policy (`'self'` only, no inline script), HSTS over HTTPS, and the same headers in the Vercel bundle.
- **Push:** endpoints are limited to known HTTPS push services, resolved only to public IP addresses, and redirects are never followed.
- **Model input:** descriptions are normalised, length-limited and passed as escaped data, never as instructions; model output is schema-checked again on the server, and hosted calls run with `store: false`.
- **What leaves the server:** behind Vercel and a Cloudflare tunnel, all API traffic (including sign-in and photo uploads) passes through those providers over TLS. With the hosted provider enabled, the downscaled photo and description go to OpenAI.

## Known limitations

- **Photo estimates are experimental.** They are only sourced when you give an amount and the food is in the reference table; mixed or local dishes are model guesses. On a small CPU they are slow and run one at a time.
- **HEIC** is not decoded on the server. Browsers that can convert it (iOS Safari) do so before upload; others get a clear message to pick another photo or log without one.
- **Push** delivery has been verified at the server level with a mock transport, not end to end on a phone.
- **Targets are estimates for healthy adults**, not medical advice, and are not suitable during pregnancy, while breastfeeding, or with conditions that need prescribed nutrition.
