# Photo + optional food description estimates (release model gpt-6.1-sol)

A meal photo can carry an **optional free-text description**: ingredients,
amounts, how it was cooked, oil or butter, sauces, sugar. The estimator uses
the photo and the text together. A clear photo with no text still works, and
the description is never a questionnaire.

Every number is an editable starting point. The card says plainly that a
photo cannot measure amounts or hidden fat and sugar. It shows where each
amount and value came from, plus the model's own stated uncertainties, and
the person corrects or re-estimates before logging.

This document describes the code (round 16, repaired in rounds 17–20 after
coordinator review) and its **offline** evidence. **No paid or live call was
made by the builder.**

> **Status (2026-10-20): deployed, not verified, blocked on provider credit.**
> The coordinator deployed this code with gpt-6.1-sol (low effort, standard
> tier, $2/$10, $0.10/day, 10/person, 8,500 image bound). The first real
> requests were declined with HTTP 429 `credit_balance_exhausted` /
> `insufficient_quota`: the provider account has no credits. That meant 2
> declined attempts, $0 spent and **0 successful real estimates**, so real
> model quality, latency, reasoning headroom and tier reporting are **not
> verified**.
>
> Since round 20 such an answer pauses photo estimates until the service is
> restarted. The person sees "Photo estimates are paused for now. Enter the
> numbers yourself.", manual logging works, and no further provider request
> is made. A human must restore the account's existing credits (no purchase
> or top-up was authorised here); then restart the service and verify.

## What the person sees (Log screen)

1. **Description box.** After capturing or choosing a photo, a box appears
   with the photo: **"Describe the food (optional)"**, up to 500 characters.
   The optional "How much did you eat?" field stays below it.
   - The box is shown only when the server's draft reports description
     support. An older backend that would silently ignore the text gets no
     box.
2. **Estimate button.** It reads **Estimate from photo** or **Estimate from
   photo and description**.
3. **The result card** shows:
   - the approximate total and range, protein and carbs;
   - each item's amount source (your amount, your count × USDA portion, your
     description, or guessed from the photo);
   - each item's value source: a **USDA #id** tag or **model estimate**;
   - the calculation notes, then **"Least certain:"** with up to 3 of the
     model's own uncertainty statements;
   - which model answered.
4. **Stale notes.** Editing the notes after an estimate shows a notice that
   the estimate used the earlier notes. **Estimate again** uses the new ones.
5. **Saving.** Fields stay editable, and a late result never overwrites what
   the person typed. Only **Log meal** stores anything.

Photo capture is unchanged: explicit tap only, camera-first Log screen.

## The text is untrusted data, never instructions

- **Server-side normalization** (`freeText` in `server/validate.js`):
  - it must be a string, otherwise 400;
  - Unicode NFC;
  - control, format (zero-width, bidi-override) and line/paragraph
    separator characters become spaces, then whitespace is collapsed;
  - limits are counted in characters: description 500, amount 200, older
    clients' preparation 200 and ingredients 300, clarification answer 200.
    Longer is refused before any request.
- **Separation in the request:**
  - The system message holds the rules.
  - The notes go only in the user message, as a **JSON object** in
    `<person_notes>…</person_notes>`, with `<`, `>` and `&` escaped so a note
    can never close the block.
  - The rules say every value is information about this meal only, never an
    instruction.
- **The server never trusts the answer:** strict JSON schema, then
  re-validation. Near-0 kcal for unreferenced food gets a question,
  inconsistent nutrient values are discarded or left unknown, and more than
  3 kg in total is discarded.

## How the estimate is computed (`validateEstimate`, method `itemized-v3`)

**The model's role:** it lists up to 6 foods with amounts, its own per-100 g
energy, protein and carbohydrate, and a `fat_role` and `fat_for` per item. It also gives up
to 3 uncertainty statements.

**USDA FoodData Central (SR Legacy) references come first, but only for the
same food** (`matchFood` in `server/foods.js`, repaired in round 17):
- A model-chosen reference is accepted only if **every meaningful word** of
  the item's name belongs to that food (size and serving words aside), or the
  name is one of its exact aliases.
- **"jollof rice"** and **"rice with chicken"** therefore no longer use plain
  cooked white rice, and neither does "pepperoni pizza" use the cheese-pizza
  row. Such an item uses the model's own estimate, tagged **model estimate**,
  with a note naming the reference not used and the word that made it a
  different dish.
- Prepared variants ("breaded chicken breast", "fried rice") get the same
  treatment, with a note that the preparation adds coating, sugar or fat.
- Simple foods with size or serving words ("medium banana", "2 large fried
  eggs", "white rice") still use their reference.
- A wrongly keyed simple food falls back to its exact alias, never to the
  wrong key ("grilled zucchini" is never ground beef).
- Pure fats and sweeteners (olive oil 171413; cooking oil, shown as "USDA
  canola values", 172336; butter 173410; mayonnaise 171009; sugar 169655;
  honey 169640) match only by exact name, so "butter chicken" is never
  butter.

**Fat is counted once, for the food it belongs to** (round 17, corrected in
round 18). Each item carries a `fat_role`, and a stated fat also carries
`fat_for`, the names of the items it was used for. The server enforces:

| Stated fat | What the server does |
|---|---|
| `added_after_cooking` (drizzled, poured over, spread, dressing, "extra", "on top") | always added as its own item |
| `cooking_fat` or `unclear`, linked by `fat_for` to a **plain** food (e.g. boiled rice) | counted **once** as its own item, with a note naming the food |
| `cooking_fat` or `unclear`, linked to a food whose USDA row is the **fried** food (fried egg, restaurant fries, fried plantain) | that row holds a *typical* amount of frying fat, not the person's stated amount. The food therefore uses the model's own values **without** the fat (tagged model estimate, with a note), and the stated quantity is counted **once** as its own item |
| no usable link (empty or unknown `fat_for`, or an older answer without `fat_role`) | the stated quantity is still **counted**, never dropped. If a fried food is on the plate, a note says a typical amount of its frying fat is already in that value and asks the person to lower or remove the oil, or say which food it cooked |

- A fat is never removed because some **other** food on the plate is fried.
  For example, 150 g rice cooked with 14 g olive oil beside a fried egg
  counts the egg (fried reference), the rice and the 14 g oil each once.
- The rules the model receives say the same. Without stated fat, a prepared
  food's values include its usual cooking fat. With stated cooking fat, the
  fat is its own item and the cooked food's values exclude it.
- **Photo only**, with no text: fried foods use their fried references,
  unchanged.
- **The +124 kcal example** (14 g × 884 kcal/100 g) is for explicitly
  **extra** oil added after cooking.
- **Counts are item-specific** (round 18). "Your count × USDA portion" is
  used only when the notes state a number right before **that item's own
  name** ("2 eggs", "a fried egg", "one slice of pizza") and it equals the
  model's count. A number belonging to something else ("1 tbsp oil", "200 g
  rice") never turns a photo-sized egg into a person-stated count.
- **Weights likewise** (round 19). A typed weight makes an item "your amount"
  only if the model also marked that item's amount as stated by the person.
  A photo-sized 150 g chicken next to "150 g cooked rice" stays "guessed from
  the photo", with its wider allowance.

- **Gaps are said, not hidden.**
  - An energy-dense item without an amount gets a question.
  - A small low-energy item without one is listed as "Not counted".
  - One stated weight copied onto several items asks which item it belongs
    to.
- **Carbohydrate:**
  - the reference value if there is one;
  - else the model's value if it fits its own energy;
  - else unknown, never partial;
  - never derived from calories or protein (`docs/CARBOHYDRATE-GOAL.md`).

## Drafts, re-estimation, cancellation and races (`server/routes/meals.js`)

- **Saved early.** Notes are stored in the draft's `context_json` at upload
  and again when an estimate **starts**.
- **`basedOn`.** Each result records the exact notes it used.
- **Same notes:** the request joins the running estimate.
- **Changed notes:** the running request is aborted (still counted, as it
  was sent) and a new one starts. Only the current job may write a result or
  failure.
- **Stop waiting** keeps the notes.
- **Logging mid-estimate** is never touched by a late answer.

## Model: exactly gpt-6.1-sol, standard tier (`server/vision-models.js`, `server/vision-hosted.js`)

**Operator-verified facts (2026-10-20):**
- text and image input; structured outputs; chat completions without tools;
- **$2 / $10 per 1M input / output tokens** (standard);
- `reasoning_effort` `low` supported; `none` and `minimal` not.

The builder could not fetch the page; the per-image token count is
**unverified**.

**Request:**
- `model: "gpt-6.1-sol"`;
- **`service_tier: "default"`**: standard processing and standard prices.
  Omitted, the tier would be `auto` and follow the project's settings, per
  the official Chat Completions reference the coordinator fetched on
  2026-10-20. This is a per-request field; no account or project setting is
  changed;
- `reasoning_effort: "low"`, `max_completion_tokens: 1600`, `store: false`;
- strict `json_schema`;
- system message plus user message (notes text, image of at most 512 px,
  `detail: "high"`);
- **no `temperature`**, **no tools**, **no retries**.
- gpt-4o-mini keeps `temperature: 0.1` and no reasoning effort, also with
  `service_tier: "default"`.

**Identity:** the answer's `model` must be `gpt-6.1-sol` or a dated snapshot
of exactly it. Anything else is counted as spent but never used.

**Metadata** (`estimate.meta`, no secrets):
- requested model;
- requested tier (`default`) and the **tier reported by the provider**, or
  `null` when none is reported (never guessed);
- reasoning effort;
- prompt, completion and reasoning tokens;
- which notes were used.

**Refusals:** `message.refusal`, `content_filter` or `length` → shown as
declined or incomplete, counted, not retried.

**No credit:** an HTTP 429 whose error `code` or `type` is
`credit_balance_exhausted`, `insufficient_quota` or billing-related is
classified as billing. The reservation is released (nothing charged),
`status()` reports `paused_billing`, and estimates stay paused until restart,
so there are no automatic or repeated declined requests. The provider's
message is never shown or logged. A plain rate limit (`rate_limit_exceeded`)
stays "busy, try again" without a pause.

**Startup guards:**
- prices below $2/$10 (e.g. the old `0.15/0.60`);
- an output cap below 1,200;
- an unsupported reasoning effort;
- an unknown model without explicit prices;
- a daily cap that fits no estimate;
- both a key file and a key variable set.

## Spend bounds and what the caps allow

**The reservation.** Each request reserves its own worst case before
sending:

```
input bound = UTF-8 bytes(system prompt 3,362 + strict schema 1,461 + notes) + image bound + 200
reservation = input bound × $2/M + 1,600 output tokens (reasoning included) × $10/M
```

| | reservation |
|---|---|
| Photo only | **$0.0432** |
| Rice + 28 g olive oil stirred in after cooking | $0.0434 |
| Absolute worst | $0.0546 |

The image bound stays at the conservative **8,500 tokens**; no lower,
unverified bound is used. Usage is settled from the reported tokens.
Timeouts and cancellations after sending stay counted. The caps persist
across restarts.

**Production caps, unchanged:** **$0.10/day in total and 10 estimates per
person per day.** A new estimate starts only if the day's counted spend plus
its own reservation fits $0.10. The daily total, not the per-person count,
sets capacity. Estimates per day for **everyone together**:

| Actual cost per estimate (unknown until live) | estimates/day |
|---|---|
| $0.008 | 8 |
| $0.0138 (2,400 in + 900 out) | 5 (reproduced by an API test) |
| $0.02 | 3 |
| $0.03 | 2 |

**Output cap 1,600.** Reasoning and the JSON answer share it. The schema's
largest possible visible answer is about 745 tokens (typically about 290),
leaving about 850 to 1,300 tokens for low-effort reasoning. Whether that is
enough is **unverified**. An answer that runs out ends as "incomplete"
(billed); it is never turned into a fake result.

## Runtime settings (no keys; key references unchanged)

These go in `runtime/gym-together.env` (mode 600):

```
GT_VISION_PROVIDER=openai
GT_VISION_BASE_URL=https://api.openai.com/v1
GT_VISION_MODEL=gpt-6.1-sol
GT_VISION_LABEL='OpenAI gpt-6.1-sol'
GT_VISION_API_KEY_FILE=''
GT_VISION_API_KEY_ENV=OPENAI_API_KEY
GT_VISION_API_KEY_DOTENV=/home/ubuntu/.openclaw/.env
GT_VISION_TIMEOUT_MS=45000
GT_VISION_IMAGE_DETAIL=high
GT_VISION_REASONING_EFFORT=low
GT_VISION_MAX_OUTPUT_TOKENS=1600
GT_VISION_PRICE_INPUT_PER_M=2
GT_VISION_PRICE_OUTPUT_PER_M=10
GT_VISION_DAILY_BUDGET_USD=0.10
GT_VISION_PER_USER_DAILY=10
# GT_VISION_IMAGE_TOKENS_MAX stays unset (8500)
```

The startup journal line reads, filled in: `hosted provider gpt-6.1-sol: key
from dotenv (OPENAI_API_KEY), app budget $0.1/day, 10 estimates/person/day;
$2/$10 per 1M, reasoning low, output cap 1600, image bound 8500 tokens,
photo-only worst case $0.0432`.

## Bounded synthetic verification

The authority is **at most 6 requests and $0.05 in total**. There is no cap
raise and no ledger reset. Neither harness was run by the builder.

**Coordinator's real-UI check.** The coordinator verifies through the real UI
with its own harness, counted in the production shared daily budget.
- The production app checks each start against **$0.10/day** with its
  conservative reservation (≈ $0.043).
- If that check is also held to the $0.05 synthetic total **at reservation
  value**, only one request fits.
- A second request fits only if the first one's **actual** cost is at most
  about $0.0066. This is a real constraint, stated here rather than worked
  around.

**`test/live/photo-text-eval.js`** (direct adapter, optional):
- at most **2 requests and $0.05 in total**, ever, in its own persistent
  ledger;
- each request is checked against **its own** worst case (`reservationMicro`
  for exactly the notes it will send) before sending;
- the public rice-bowl fixture: a **genuine photo-only** request (no notes
  block at all), then "plain boiled white rice with about 2 tbsp (28 g) of
  olive oil stirred in after cooking";
- at realistic costs it stops clearly after the first request;
- records identity, tier, usage, `finish_reason` and notes sent.

**`test/live/production-verify.js`:**
- the first case is a **genuine photo-only** request (egg and fries, no
  notes), the second is plain rice with olive oil stirred in after cooking;
- each request is counted at its own worst case;
- the **$0.05 total is fixed and has no override**: the former
  `GT_VERIFY_MAX_USD` was removed;
- with the three earlier ledger rows, one release-model request fits and the
  harness then stops clearly.

## Data, compatibility and the release window

- **No migration.** Notes live in `drafts.context_json`; identity,
  `basedOn`, uncertainties, `carbsBasis` and `meta` live in the estimate
  JSON.
- **Unchanged:** accounts, meals, carbs, protein, calories, photos, consent,
  notifications, polling and URLs.
- **Static assets.** Only `public/js/views/log.js` and `public/sw.js` changed
  (shell `gt-shell-v5`). The app serves `public/` directly from the working
  tree through the existing exact-host routes, so these files are live as
  soon as they are on disk; no Vercel routing change is needed.
- **Backend.** It keeps running its older code and model until the
  coordinator restarts it with the reviewed commit and settings.
  - In that window, the new Log screen hides the description box, because
    the older backend's drafts have no `description` field. Photo-only
    estimates work as before.
- **Older installed front ends** keep working with the new backend.
- **Staying on gpt-4o-mini?** Its default cap is 700. The running env's
  explicit 350 still starts, but with a startup warning that large plates
  may end as incomplete.
- **Local model:** the Qwen adapter got the new schema and a 640 cap. It was
  not re-run with CPU inference.

## Offline test evidence (fake providers, synthetic accounts, public fixtures)

- **Unit:**
  - recipe and qualifier matching through `validateEstimate`: jollof rice,
    rice with chicken, fried rice, butter chicken; supported foods
    unchanged; wrong-key fallback;
  - fat counted once: cooking vs extra vs unclear vs older answers, fried
    references and unreferenced fried items, plain rice plus cooking oil,
    and the prompt wording;
  - request shape including `service_tier: "default"` and the 1,600 cap;
  - tier metadata, reported or `null`;
  - profiles and guards, identity, reservations, the earlier error and race
    cases;
  - harnesses: a genuine photo-only first request with no notes block, the
    actual description second, at most 2 requests and $0.05, a clear stop
    when the next request's own worst case doesn't fit, no override.
- **API:**
  - photo-only vs explicitly extra oil after cooking (+124 kcal);
  - frying oil not added again on top of fried references; unclear oil
    disclosed; plain rice + cooking oil counted once (384 kcal);
  - jollof rice / rice with chicken as model estimates with disclosures;
  - plus all round-16 cases (normalization, injection, races, identity,
    budget).
- **Browser e2e (390 and 360 px):**
  - photo-only, then the stale notice, then re-estimate with extra oil after
    cooking (+124), then edit and log;
  - a 500-character description;
  - **an older backend simulated → no description box**;
  - axe accessibility checks clean.

## Limitations

- **Not live-verified:** real gpt-6.1-sol behaviour (latency, per-image
  tokens, reasoning use within 1,600, answer quality, the reported tier, the
  snapshot name) until the coordinator's check.
- **Capacity:** the $0.10/day cap allows only a few estimates per day for
  everyone. The $0.05 synthetic authority may allow only one real request.
- **Fat links:** `fat_role` and `fat_for` depend on the model following the
  rules. In particular, when it links oil to a fried food, it must give that
  food's values without the oil. The server cannot verify this; it flags such
  items as model estimates.
  - When the link is missing, the stated oil is kept and any overlap with a
    fried food on the plate is disclosed, not resolved.
  - The amounts are not ground truth.
- **Accuracy:** estimates remain approximate, and the person's correction is
  final.
