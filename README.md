# Gym Together

A quiet, private, mobile-first food log for two friends with different goals. Each person logs meals (by photo or by hand), sees today's calorie **range** and protein target, and can choose exactly what — if anything — their buddy may see. Installable as a PWA, with opt-in buddy milestone notifications.

- One Node 24 process (API + static app + push outbox dispatcher), SQLite via the built-in `node:sqlite`.
- Plain ES-module front end with no build step, no framework and no external assets or CDNs.
- Optional, **experimental** photo estimates. A project-local vision model (llama.cpp + Qwen3-VL 2B on loopback) recognises the food; calories and protein come from cited USDA values for 34 common foods, and are otherwise flagged as the model's guess. Manual entry always works. See `docs/VISION-EVALUATION.md`.

## Install

Requires Node ≥ 24 (built with 24.21.0). Everything installs inside this folder.

```bash
npm ci                     # sharp, web-push (+ dev: playwright, axe)
# optional, for browser tests only (project-local Chromium):
PLAYWRIGHT_BROWSERS_PATH=.cache/ms-playwright npx playwright install chromium
```

## Run

```bash
npm start                  # http://127.0.0.1:3017, vision disabled, manual entry only
```

For a real deployment, copy the env template and start through the launcher:

```bash
cp ops/gym-together.env.example runtime/gym-together.env && chmod 600 runtime/gym-together.env
# edit runtime/gym-together.env (public origin, vision settings)
scripts/run.sh             # or: npm run start:env
```

The first start creates `runtime/` (mode 700) with the SQLite database, `photos/`, and `secrets/vapid.json` (push keys, mode 600). A fresh database starts **empty**, with no seed users. The current review deployment now holds controlled synthetic accounts created during acceptance testing. `runtime/` is git-ignored and is never served over HTTP.

Key settings (all optional; see `ops/gym-together.env.example`). The env file is **sourced by bash**, so quote any value containing spaces, e.g. `GT_VISION_LABEL='on-server Qwen3-VL 2B'`. `GT_ENV_FILE` points `scripts/run.sh` at a different file.

| Variable | Default | Meaning |
|---|---|---|
| `GT_HOST` / `GT_PORT` | `127.0.0.1` / `3017` | Bind address (keep loopback) |
| `GT_PUBLIC_ORIGIN` | `http://127.0.0.1:3017` | URL browsers use. An `https://` origin switches to `__Host-` Secure cookies + HSTS and is the origin accepted for writes |
| `GT_ADDITIONAL_PUBLIC_ORIGINS` | — | Comma-separated **exact** extra front-end origins also accepted for writes (e.g. a newer review deployment alongside the original). `https://` only, no wildcards or paths; an invalid value stops the app from starting. `GT_PUBLIC_ORIGIN` stays the main origin |
| `GT_VISION_PROVIDER` | `disabled` | `openai-compatible` to enable photo estimates (local model). `openai` selects the hosted GPT-4o mini adapter, which needs an app budget (`GT_VISION_DAILY_BUDGET_USD`, `GT_VISION_PER_USER_DAILY`) and one key source: a variable name (`GT_VISION_API_KEY_ENV`), optionally loaded from an existing private dotenv file (`GT_VISION_API_KEY_DOTENV`). See [docs/HOSTED-VISION.md](docs/HOSTED-VISION.md) |
| `GT_VISION_BASE_URL`, `GT_VISION_MODEL`, `GT_VISION_API_KEY_FILE` | — | Provider endpoint (config-owned only), model alias, path to the key file (the key itself never goes in env or git) |
| `GT_VISION_TIMEOUT_MS` / `GT_VISION_TYPICAL_SECONDS` / `GT_VISION_LABEL` | 45000 / – / model | Timeout, the wait hint shown to users, and the label shown with estimates |
| `GT_PUSH_GRACE_SECONDS` | 20 | Delay before a buddy milestone is sent, so a quick undo cancels it |
| `GT_SESSION_TTL_HOURS` | 720 | Session lifetime (sliding) |

### Supervision

Example systemd **user** units are in `ops/`:
- `gym-together.service.example` (the app, via `scripts/run.sh`);
- `gym-together-vision.service.example` (the loopback llama.cpp server; 2 threads, 1 slot, key read from a file).

On the review server, the coordinator runs both as user units (`gym-together.service`, `gym-together-vision.service`). The temporary Cloudflare quick tunnel runs as its own supervised user unit, `gym-together-tunnel.service` (`ops/gym-together-tunnel.service.example`, `ops/quick-tunnel.sh`). It restarts on exit with bounded backoff and no longer depends on the shell that started it. **Its trycloudflare.com hostname still changes whenever cloudflared really restarts** (crash, reboot, unit restart); the current one is in `runtime/quick-tunnel-url` and the journal. Health check: `curl -s http://127.0.0.1:3017/api/health` → `{"ok":true}`.

### Public HTTPS: Vercel front end + this server as the backend

The phones use an ordinary HTTPS address; there's no VPN or tailnet.
- **Vercel** serves the static app and proxies `/api/*` to this server.
- **This server** keeps the database, photos, push outbox and the vision model. Vercel holds no app database.
- **Traffic still passes through providers:** every API request goes through Vercel and the Cloudflare tunnel over TLS, including sign-in, meals and photo uploads. That is subject to those providers' infrastructure and logging, so no privacy guarantee is made about it.

```bash
GT_BACKEND_ORIGIN=https://<backend-https-origin> node scripts/build-vercel.js   # → dist/vercel/
# deploy dist/vercel as a static project, then on this server:
#   GT_PUBLIC_ORIGIN=https://<vercel-deployment-url>  in runtime/gym-together.env, restart the app
```

**Current review deployment** (review only, not permanent hosting): a Vercel preview at `https://my-site-aiesoaie5-israel-s-projects-906521c1.vercel.app/`, with the backend reached through a **temporary** Cloudflare quick tunnel.
- The tunnel URL changes whenever the tunnel restarts; the bundle then has to be rebuilt and redeployed, and `GT_PUBLIC_ORIGIN` updated.
- Two things are unresolved: a stable backend address, and a dedicated Vercel project (creating one returned 403).

Details, limits, current evidence and the per-deploy checklist are in `docs/DEPLOYMENT.md`. The user-facing guide is `docs/INSTALL.md`.

## Using the app

1. **Create an account.** Pick a username and a password (10+ characters). No email address is needed.
2. **Set up** (about a minute, and you can change it later in Settings → Profile & targets):
   - Enter your name, your goal (gain / lose / maintain), your units and your time zone (detected from the phone).
   - *Optional estimate:* age, height, current weight, whole-day activity and the formula coefficient (+5 / −161, the two constants of the Mifflin–St Jeor equation). The app shows estimated maintenance and a suggested calorie **range** (±100 kcal) and protein target (1.6 g/kg) with the assumptions behind them. You can edit any number before saving.
   - *Or skip it* and enter targets you already use. No body measurements are stored in that case.
   - Automatic suggestions are for healthy adults. They are never set below max(resting energy, 1200 kcal), and there are no deadlines or physique predictions.
3. **Log food.** After signing in, the app opens on **Log** (also a tab, and the installed app's start screen):
   - The big **Photograph food** button comes first. The camera opens only when you tap it; the app never asks for camera permission by itself.
   - Below it is one short form (what, calories, protein) that is the single confirmation. Amount, day and time are folded away under one line.
   - The same buttons are also on Today.
   - **Photograph food** (camera) or **Choose photo** (library). The photo is re-encoded in the browser and again on the server, with location and other metadata removed.
   - If photo estimates are enabled (experimental), say **how much you ate** — a count ("2 eggs", "one slice") or grams ("about 200 g of rice") — then tap **Estimate from photo**. The model recognises the food, but it can't measure amounts from a photo, so without an amount it asks for one. Adding how it was cooked or anything hidden (oil, sauces) helps.
   - For 34 common foods (fruit, eggs, rice, bread, pizza, chicken, fries, beans and others), calories and protein come from cited **USDA FoodData Central** values × your amount. For a count, it uses USDA's standard piece weight (e.g. a medium banana is 118 g). Anything else is shown as *the model's own guess* and can be well off.
   - The estimate lists each item with its amount and source and gives a rough range, then fills in the fields for you to correct. Non-food photos, missing amounts, foods it can't judge, prepared versions of a tabled food (breaded, fried, creamy, in sauce…), and one amount that could belong to several foods all get a short question, not numbers. **Enter manually** is always available.
   - On this server an estimate takes about 35–60 s, sometimes over 2 minutes. You can tap **Stop waiting** at any time.
   - **Enter manually** works the same way without a photo. **Recent** fills the form from a past meal.
   - **Describe the food (optional)**: with a photo you can add a short description (ingredients, amounts, cooking oil, sauces, sugar). The estimate uses the photo and the description together; a clear photo alone also works. The card shows each item's amount source, USDA or model values, the model's own uncertainties and which model answered; if you change the description afterwards it tells you to estimate again. See [docs/PHOTO-TEXT-ESTIMATION.md](docs/PHOTO-TEXT-ESTIMATION.md).
   - **Carbs** are optional per meal. Leave the field blank if you don't know them: the meal then counts as *unknown*, not 0. Photo estimates use USDA reference values where a food matches, otherwise the model's own (flagged) value, or leave carbs unknown.
   - Nothing counts until you tap **Log meal** and the server confirms it. Double taps and retries never log twice.
   - Tap any meal to edit or delete it, or to move it to an earlier day.
4. **Today** shows calories against your range (*Below / In range / Above* — neutral wording, no shaming and no "eat more" race) and protein against your target, plus carbs against a daily carb goal. The goal is worked out from your own calorie and protein targets (30% of the range midpoint left for fat), or is a number you set in Settings. Remaining carbs are exact only when every meal has a carb value; otherwise the app says "at most". See [docs/CARBOHYDRATE-GOAL.md](docs/CARBOHYDRATE-GOAL.md). Reaching the protein target or entering your range from below shows a small, one-time note for that day.
5. **Trends** shows 7 or 28 days of calories and protein against each day's own targets:
   - Days with no entries are shown as gaps ("unknown"), not zero, and are left out of averages.
   - Weight logging is optional and visible only to you. It never changes targets by itself.
6. **Buddy:**
   - **Invite:** Settings → Buddies → **Create invite link**, then send it to your buddy yourself. Links work once and expire after 3 days, and you can revoke them.
   - **Accept:** your buddy opens the link, signs in and taps **Accept invite**.
   - **Sharing:** linking shares nothing. Each of you chooses *Daily totals & milestones*, *Targets* and *Meal details* separately. Changes apply immediately, and **Unlink** removes everything for both of you. Weight and measurements are never shared.
   - **Live view:** your buddy's card updates about every 10 seconds while the app is open, labelled with *their* day.
7. **Notifications** (Settings → Notifications):
   - Tap **Enable notifications**. The app never asks automatically.
   - On **iPhone/iPad (iOS 16.4+)**, first add the app to the Home Screen (Safari → Share → Add to Home Screen) and open it from there. On **Android**, install it from Chrome's ⋮ menu.
   - Turn on **Buddy milestones** to hear when a buddy who shares totals with you reaches a goal.
   - Use **Mute all** and **Quiet hours** (in your own time zone) to control when they arrive. Notifications held overnight that go stale are dropped rather than delivered late.
   - **Send a test notification** checks the device.
   - Signing out removes this device's subscription.

## Privacy and security summary

- Passwords are hashed with scrypt.
- Sessions are opaque, stored hashed, HttpOnly and SameSite=Lax (Secure/`__Host-` over HTTPS), with expiry and logout.
- Writes require a custom header plus a same-origin Origin. Sign-in is throttled, and request sizes are bounded.
- Every query is scoped to the signed-in user or to a currently valid buddy grant. Photos are checked again on every request and are `no-store`.
- The service worker caches only the public app shell, never API responses or photos.
- Push endpoints are restricted to known HTTPS push services and resolved only to public IPs. Redirects are never followed. Payloads contain only a display name and the milestone, never numbers or photos.
- Photo estimates run on this server's own model over loopback; no hosted AI service is used. In the public deployment, photos still travel to this server through Vercel and Cloudflare (TLS), as all API requests do.

## Tests

```bash
npm test                                  # unit + API (isolated runtime/test stores, synthetic users, mock push)
npm run test:e2e                          # browser: two accounts, 360/390/430 px, axe, offline, restart
GT_E2E_LIVE_VISION=1 npm run test:e2e     # + a real estimate through the local vision server
npm run test:live-vision                  # API-level live checks: food, non-food, timeout fallback, persistence
node scripts/fetch-eval-photos.js && node test/live/vision-eval.js   # estimate-quality evaluation (public photos, USDA references)
```

See `docs/BUILD-REPORT.md` for the actual results and what remains unverified (real push to a phone, a stable public deployment, and estimate usefulness on real meals).

## Known limitations

- **HEIC:** the server cannot decode HEIC (the prebuilt image library lacks HEVC). The browser converts photos to JPEG before upload. iOS Safari can do this, but browsers that can't decode HEIC get a clear message to pick the photo again, switch the camera to "Most Compatible", or log without a photo. HEIC conversion on a real iPhone has not been verified by the build.
- **Photo estimates are experimental.** A small 2B model on CPU recognised simple foods well in a public-photo evaluation, but its own calorie numbers were unreliable (within ±25 % on only 3 of 6 reference cases), so they are no longer used for tabled foods.
  - Results are only sourced when you state an amount and the food is one of the 34 tabled foods. Mixed or local dishes (e.g. jollof rice, egusi) are model guesses until they are added to the table from an authoritative source.
  - Estimates are slow, run one at a time, and carry no accuracy guarantee.
  - Details and the provider options are in `docs/VISION-EVALUATION.md`.
- **Push** has been verified only at the server level (mock transport). Through the public review URL, a headless browser confirmed push is *available* (`PushManager` present), but no real notification has been sent or received on any phone, including iPhone with the app closed.
- Targets are estimates for healthy adults, not medical advice. They are not suitable during pregnancy, while breastfeeding, or with conditions that need prescribed nutrition.
