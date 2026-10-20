# Hosted photo estimates

> **Round 16:** the release target is now **gpt-6.1-sol** with photo + optional
> food description. Its settings, spend bounds, capacity under the $0.10/day
> cap and release steps are in `docs/PHOTO-TEXT-ESTIMATION.md`. The
> gpt-4o-mini notes below remain accurate for that (still supported) model.

Status (round 13, gpt-4o-mini):
- **Release authorised.** The owner authorised a live release (round 13).
  The operator restarted the production service with
  `GT_VISION_PROVIDER=openai` on 2026-10-11 at 20:42:56 UTC. The startup log
  reads: "hosted provider gpt-4o-mini: key from dotenv (OPENAI_API_KEY), app
  budget $0.1/day, 10 estimates/person/day".
- **App limits:** $0.10 per day in total and 10 estimates per person per
  day. These are this app's own limits, not a provider-account cap; the
  account's balance and cap have not been verified.
- **Rollback:** see below.

## Why

The on-server model takes 36–79 s per photo on this CPU-only server and can
handle only one photo at a time. A hosted model is expected to be faster, and
several people can get estimates at once. Its latency has **not been measured
yet**; the evaluation below records it.

## What the adapter does (`server/vision-hosted.js`)

- It calls the official Chat Completions API with strict JSON output: a closed
  schema, the same compact itemized format as the local model, and
  `store: false`. It sends no tools and no web search, and it never retries.
- The photo is shrunk to at most 512 px. At `detail: high` this costs 8,500
  image tokens (the 2,833 base plus one 5,667 tile); at `low` it is 2,833.
  Output is capped by `max_completion_tokens` (350 by default).
- **Timeout:** 20 s covers the whole exchange: connecting, the response
  headers **and reading the body**.
  - A provider that sends headers and then stalls still ends as `timeout`
    (counted, since it may be charged).
  - Bodies over 256 KB are refused.
  - The body read stops on cancel or timeout even if the stream ignores the
    abort signal. Before round 13 only the headers were bounded.
  - Is 350 enough? The schema allows at most 4 items. The largest real
    answer from the local model (36 saved outputs, 4 items, a 200-character
    description) is about 297 pre-tokens. A schema-bounded worst case is
    about 313. That fits under 350 but with little room, and strict mode
    does not enforce the length limits. Nothing has been cut off so far (no
    hosted answer exists yet), so the cap stays at 350.
  - If the output is cut off (`finish_reason: "length"`), the adapter now
    reports `truncated` instead of "unreadable", and the evaluation records
    `finishReason` and `completion_tokens`. If that happens, raise
    `GT_VISION_MAX_OUTPUT_TOKENS` (to 500, for example: about $0.00009 more
    per worst case). That is a config change, not a code change.
- Calories still come from the server's USDA table (`server/foods.js`). The
  model only identifies the foods. The same clarification questions are asked
  as with the local model.
- **Bounded parallelism:** up to 3 requests run at once and 6 more can wait.
  After that the person sees "busy". There is no single global CPU queue.
- **Account and billing errors are never retried:**
  - 401/403 pauses estimates for 10 minutes.
  - A 429 whose error `code` **or** `type` says the account has no usable
    credit (`credit_balance_exhausted`, `insufficient_quota`, billing) pauses
    them **until the service is restarted**, after an operator restores
    credit (round 20). Classifying on `code` alone had turned the live
    `{code: credit_balance_exhausted, type: insufficient_quota}` into "busy,
    try again".
  - Other 429s show "busy".
  - Throughout, the app shows "enter the numbers yourself", and manual logging
    always works.
- **Key handling:** the key is never in config files, source, the frontend or
  logs. It is read per request and never logged or returned. There are three
  ways to supply it; exactly one may be used:
  - **Named variable:** `GT_VISION_API_KEY_ENV` holds only the *name* of an
    environment variable that the operator's environment sets.
  - **Existing dotenv file (`server/key-source.js`):**
    `GT_VISION_API_KEY_DOTENV` holds the absolute path of an existing,
    operator-managed dotenv file.
    - At startup the file must be a regular file (not a symlink), owned by
      the service user, with no group or other permissions, in a private
      directory.
    - It is parsed with Node's built-in dotenv parser (`util.parseEnv`, the
      one behind `--env-file`). **Only** the named variable is put into the
      process environment.
    - Nothing is copied or written, and the file is never changed.
    - Errors name the path and the variable, never contents.
    - If the variable is already set in the environment, the file is not
      read.
  - **Key file:** a path in `GT_VISION_API_KEY_FILE`.
  - **Exclusivity:** setting a key file together with a variable name stops
    startup. This keeps the local model's key from ever being sent to the
    provider.

## App budget (`server/vision-budget.js`)

This is **the app's own limit, not a provider-account spending cap.** Any cap
on the provider account has to be set and checked separately on that account.

- **Daily total:** `GT_VISION_DAILY_BUDGET_USD`, default 0, which means the
  hosted provider refuses to start. The template uses $0.50/day.
- **Per account:** `GT_VISION_PER_USER_DAILY`, 20 estimates per person per UTC
  day.
- **How spending is tracked:** each request first reserves its worst-case cost
  (about $0.0017 at high detail) in SQLite (`vision_spend`) inside a
  `BEGIN IMMEDIATE` transaction. This keeps the limits through restarts and
  when several requests arrive at once.
  - When the provider answers, the reservation is replaced by the reported
    usage.
  - It is released only when the provider certainly did not charge: never
    sent, cancelled while waiting, 401/403/429, or another 4xx.
  - Timeouts, network errors and 5xx stay **counted** at worst case, because
    the outcome is unknown.
- At $0.50/day the budget covers roughly 290 estimates at worst case. The real
  cost should be somewhat lower, but it has not been measured yet; the
  evaluation records it.

Pricing sources, checked 2026-10-11:
- <https://developers.openai.com/api/docs/models/gpt-4o-mini> lists $0.15 per
  million input tokens and $0.60 per million output tokens.
- <https://developers.openai.com/api/docs/guides/images-vision> gives the
  gpt-4o-mini image token table.

## Bounded evaluation (run by the coordinator, not part of `npm test`)

`test/live/hosted-eval.js` runs at most **6 requests** with no retries and
stops at the first failure. It has its own **$0.05** app budget; 6 requests
reserve at most about $0.0103. It uses only **public Wikimedia Commons photos**
fetched by `scripts/fetch-eval-photos.js`, never personal photos:

1. banana
2. rice
3. pizza
4. egg and fries (mixed)
5. breaded chicken with zucchini (mixed)
6. spaghetti (mixed)

The 6 requests and $0.05 are a **total across all runs and both modes**. They
are counted in a persistent, isolated SQLite ledger
(`runtime/test/vision-eval/hosted-eval.db`, synthetic, never the production
database). Every reserved request counts as an attempt; a later run sends only
what remains, and nothing once the total is used.

There are two modes:
- **App API (default):** the real app over local HTTP (upload, estimate, one
  synthetic account). Latency (`appMs`) includes the app.
  - Before anything paid, it checks that this process can reach its own
    loopback port.
  - If Node's fetch here is routed through an environment proxy that does not
    exempt 127.0.0.1, it refuses and suggests `--direct`.
- **`--direct`:** the same hosted adapter (`createVision`, built the way the
  app builds it) and the same app budget, called in-process, with the same
  re-encoding as an upload.
  - There is no local HTTP hop. Provider traffic still uses the environment's
    normal egress path; nothing is bypassed.
  - Latency is `adapterMs` (resize, request, whole response) and `headersMs`
    (until the provider's response headers). This is **not** full-app latency.
  - Each row also records the HTTP status, `usage`, `finishReason` and the
    provider's model id.

```
node scripts/fetch-eval-photos.js          # once; public fixtures into runtime/test/vision-eval/
GT_HOSTED_EVAL_CONFIRM=1 GT_VISION_API_KEY_ENV=<VAR_SET_BY_GATEWAY> node test/live/hosted-eval.js --direct
```

**Round 11 gateway attempt.** It failed before any provider request
(`UND_ERR_SOCKET`, `bytesRead 39`, remote port ≠ app port). The ledger had 0
requests and $0 counted.
- That signature is reproduced exactly when Node's fetch uses an environment
  proxy (`NODE_USE_ENV_PROXY`/`--use-env-proxy` with `HTTP_PROXY`, without
  `NO_PROXY=127.0.0.1`). The proxy accepts `CONNECT 127.0.0.1:<app port>` with
  `HTTP/1.1 200 Connection established` (exactly 39 bytes), then closes the
  tunnel.
- It was not an origin or host mismatch. Test servers build their config from
  an explicit env and ignore an inherited `GT_PUBLIC_ORIGIN`, and an origin
  refusal would have been a complete 403 JSON response, not a closed socket.
- Whether the gateway sets these variables could not be checked from here.
  API mode now records the socket details and the app port, so a rerun
  confirms it without spending anything.
- The harness also lost that error (`"stopped": null`); it now records it.

The script refuses to run without the confirmation flag and the named
variable, and it never prints the key. It writes
`runtime/test/vision-eval/hosted-results-<mode>-*.json` (git-ignored). Each
result records latency, estimate items, the USDA reference and the counted
cost. It keeps only error codes: provider error messages can echo key
fragments. No key, auth header or image is written.

What to check before enabling:
- all 6 requests answered within the 20 s timeout (the latencies are whatever was measured; no figure is assumed);
- no `finishReason: "length"`, and `completion_tokens` comfortably under 350;
- foods identified and mapped to the USDA entries the stated amounts imply;
- mixed plates either itemized or answered with a clarification question;
- the counted total is below $0.05.

## Production full-app verification (coordinator, after enabling)

`test/live/production-verify.js` goes through the public camera-first URL the
way a browser does:
- it registers a **new synthetic account** with manual targets;
- it uses only the public Commons fixtures, **egg and fries (a mixed meal)
  first**, then banana, then breaded chicken;
- it starts each estimate asynchronously, polls every 3 s, logs the meal with
  the estimate's numbers, then deletes it (and its photo).

Before spending anything it checks, for free, that the front end is the
camera-first build (`start_url` `/#/log`) and that `/api/me` reports the
hosted provider.

Limits:
- **3 requests per run, at most 6 in total** across runs, in its own ledger
  (`runtime/test/vision-eval/production-verify.db`). The direct-adapter
  ledger (`hosted-eval.db`) is separate and is not touched.
- Each request is counted at worst case ($0.00171) against $0.05.
- The production $0.10/day and 10-per-person limits still apply.
- No retries; it stops at the first failure.

What it records for each request:
- upload time, end-to-end time (estimate start until the result is seen by
  polling) and the number of polls;
- the outcome and the itemized result;
- whether the meal was logged and deleted;
- `estimatesLeftToday` before and after, so the server's own count of this
  run's requests can be compared with the harness's.

It never touches real accounts or personal photos, and it never claims
anything about phone push.

```
GT_VERIFY_CONFIRM=1 GT_VERIFY_ORIGIN=https://<camera-first URL> node test/live/production-verify.js     # --max=1..3
# restart the gym-together service, then (free, same UTC day):
GT_VERIFY_CONFIRM=1 node test/live/production-verify.js --after-restart
```

The restart check reuses the synthetic session, which is saved privately at
mode 600. It confirms that the per-person count survived the restart, then
signs out and deletes the saved session.

## Enable

1. In the service env file (`runtime/gym-together.env`, mode 600), set:
   - `GT_VISION_PROVIDER=openai`
   - `GT_VISION_API_KEY_FILE=''`
   - `GT_VISION_API_KEY_ENV=OPENAI_API_KEY`
   - `GT_VISION_API_KEY_DOTENV=/home/ubuntu/.openclaw/.env`
   - `GT_VISION_DAILY_BUDGET_USD=0.10`
   - `GT_VISION_PER_USER_DAILY=10`
   - the rest as in `ops/hosted-vision.env.example`.
2. Restart: `systemctl --user restart gym-together`. With an unsafe key
   source, both key sources set, no budget, or a missing key, it refuses to
   start; systemd shows the failure.
3. Check the journal for `hosted provider gpt-4o-mini: key from dotenv
   (OPENAI_API_KEY), app budget $0.1/day, 10 estimates/person/day`, and that
   `GET /api/me` reports `vision.label` "OpenAI gpt-4o-mini" with
   `estimatesLeftToday`.
4. Run the production verification above.

## Roll back

In `runtime/gym-together.env`, restore the local model:
- `GT_VISION_PROVIDER=openai-compatible`
- `GT_VISION_BASE_URL=http://127.0.0.1:3018/v1`
- `GT_VISION_MODEL=gym-local-vision`
- `GT_VISION_API_KEY_FILE=runtime/vision/api-key`
- `GT_VISION_TIMEOUT_MS=150000`
- `GT_VISION_LABEL='on-server Qwen3-VL 2B'`
- `GT_VISION_TYPICAL_SECONDS=40`
- comment out `GT_VISION_API_KEY_ENV` and `GT_VISION_API_KEY_DOTENV`.

Then restart `gym-together`. The local `gym-together-vision` service is not
touched by any of this. `vision_spend` rows stay as an audit trail, and
nothing else changes.
