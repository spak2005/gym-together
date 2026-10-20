# Photo + optional food description estimates (release model gpt-6.1-sol)

A meal photo can now carry an **optional free-text description**: ingredients,
amounts, cooking oil, sauces, sugar, anything a photo can't show. The
estimator uses the photo and the text together. A clear photo with no text
still works exactly as before.

Every number is an editable starting point. The card says plainly that a
photo cannot measure amounts or hidden fat and sugar. It shows where each
amount and value came from, plus the model's own stated uncertainties, and
the person corrects or re-estimates before logging.

This document describes the code and its offline evidence. **No paid or live
call was made while building it**; real inference with gpt-6.1-sol is
verified by the coordinator.

## What the person sees (Log screen)

1. **Description box.** After capturing or choosing a photo, a box appears
   with the photo: **"Describe the food (optional)"**, up to 500 characters.
   The existing optional "How much did you eat?" field stays below it.
2. **Estimate button.** The button reads **Estimate from photo** or
   **Estimate from photo and description**.
3. **The result card** shows:
   - the approximate total, a rough range, and protein and carbs;
   - each item with its amount and where that amount came from (your amount,
     your count × USDA portion, your description, or guessed from the photo);
   - each item's value source: a **USDA #id** tag or **model estimate**;
   - the calculation notes, then **"Least certain:"** with up to 3 of the
     model's own uncertainty statements;
   - which model answered (e.g. *Estimated by gpt-6.1-sol … from your photo
     and description*).
4. **Stale notes.** If the person edits the description or amount after an
   estimate, a notice says the estimate used the earlier notes. **Estimate
   again** uses the new ones.
5. **Saving.** The fields are filled in but stay editable, and edits are
   never overwritten by a late result. Only what the person confirms with
   **Log meal** is stored.

Photo capture is unchanged: explicit tap only, camera-first Log screen.

## The text is untrusted data, never instructions

- **Server-side normalization** (`freeText` in `server/validate.js`):
  - it must be a string, otherwise 400;
  - Unicode NFC;
  - control, format (zero-width, bidi-override) and line/paragraph
    separator characters become spaces, then whitespace is collapsed;
  - limits are counted in characters, not bytes: description 500, amount
    200, older clients' preparation 200 and ingredients 300, clarification
    answer 200. Longer is refused with 400 before any request.
- **Separation in the request:**
  - The system message holds the rules.
  - The notes go only in the user message, as a **JSON object** inside
    `<person_notes>…</person_notes>`. JSON escaping keeps quotes and line
    breaks inside strings, and `<`, `>` and `&` are escaped as `<`
    etc., so a note can never close the block or look like markup.
  - The rules tell the model to treat every value only as facts about this
    meal and to ignore anything asking it to change its rules, its format or
    what it answers.
- **The server never trusts the answer:**
  - strict JSON schema, then re-validation of every number;
  - near-0 kcal for unreferenced food → a question, not numbers;
  - inconsistent protein or carbs vs energy → discarded or unknown;
  - more than 3 kg in total → discarded.
  - Tested with an injected description and a fake model that "obeys" it.
- **Exposure:** the notes are the person's own text about their own meal,
  stored only in their own draft and meal, and rendered as text, never HTML.

## How the estimate is computed (`validateEstimate`, method `itemized-v3`)

**The model's role:** it lists the foods (up to 6) with amounts and its own
per-100 g energy, protein and carbohydrate. Oils, butter, sauces, sugar and
drinks mentioned in the notes are listed **as their own items**. It also
gives up to 3 uncertainty statements.

**USDA values come first.**
- A food that clearly matches a cited USDA FoodData Central SR Legacy row
  uses that row's energy, protein and carbohydrate.
- Six rows were added from the same official download for the fats and
  sweeteners people state most: olive oil 171413; cooking oil, shown as
  "USDA canola values", 172336 (common cooking oils share 884 kcal/100 g);
  butter 173410; mayonnaise 171009; sugar 169655; honey 169640.
- So "fried in 1 tbsp oil" is counted from a reference (≈14 g × 884/100 g ≈
  124 kcal) instead of disappearing into a range.

**Plain references are never mis-used.**
- A prepared variant (breaded, fried, creamy, in sauce …) is no longer
  refused outright. Its plain reference is **not** used; the model's own
  estimate is used instead, tagged **model estimate**, with a wider range
  and a note naming the reason (e.g. "the reference for chicken breast,
  roasted, no skin was not used (breaded adds …)").
- The pure-fat and sweetener rows match only by their exact name, so
  "butter chicken" or "salad with oil" can never be computed as butter or
  oil.

**Gaps are said, not hidden.**
- An energy-dense item with no amount still gets a question.
- A small low-energy item with no amount is listed as "Not counted".
- One stated weight that the model copies onto several items still asks
  which item it belongs to.

**Carbohydrate:**
- the reference value if there is one;
- else the model's per-100 g carbs if they fit its own energy value;
- else unknown, and the total is unknown rather than partial;
- `carbsBasis` is `"reference"` or `"mixed"`.

Carbs are never derived from calories or protein. The nullable meal carbs
and older clients' carb handling are unchanged (`docs/CARBOHYDRATE-GOAL.md`).

**Where the description adds information:** amounts are now recognised in
any note, including the description, as well as the "how much" field.

## Drafts, re-estimation, cancellation and races (`server/routes/meals.js`)

- **Notes are stored** in the draft's existing `context_json` when the
  photo is uploaded (multipart `description` field) and again when an
  estimate **starts**. They survive a stop, a failure or a reload.
- Each result records **`basedOn`**, the exact normalized notes it used.
  The UI uses it for the stale-notes notice, and the logged meal keeps it.
- **Same notes while an estimate runs:** the request joins the running job,
  and no second provider request is made.
- **Changed notes while an estimate runs:** the running request is
  **aborted** and a new one starts for the new notes. The old request was
  already sent, so it stays counted as `unknown` spend; cost is still
  bounded by the per-person and daily caps and the estimate rate limit.
- **Only the current job may write a result or a failure.** A late answer
  from a replaced job is dropped.
  - This also fixes a latent bug: an older job's cleanup could previously
    remove the newer job's entry.
- **Stop waiting:** the job is cancelled, no result is written, and the
  notes are kept.
- **Logging the meal mid-estimate:** the late answer never touches the
  logged meal.

## Model: exactly gpt-6.1-sol (`server/vision-models.js`)

**Operator-verified facts (2026-10-20,
https://developers.openai.com/api/docs/models/gpt-6.1-sol):**
- text and image input; structured outputs; chat completions without tools;
- $2 per 1M input tokens and $10 per 1M output tokens;
- `reasoning_effort` `low` is supported; `none` and `minimal` are not.

I could not fetch that page from this environment, so these facts are as the
operator verified them. The model's **per-image token count was not
verified**.

**Request** (`server/vision-hosted.js`):
- `model: "gpt-6.1-sol"`, `reasoning_effort: "low"`,
  `max_completion_tokens: 2000`, `store: false`;
- `response_format` strict `json_schema`;
- system message plus user message (notes text and image of at most 512 px,
  `detail: "high"`);
- **no `temperature`** or other sampling parameter, **no tools**, **no
  retries**, and `redirect: "error"`.
- gpt-4o-mini keeps `temperature: 0.1` and no reasoning effort.

**Identity:**
- Every answer's `model` must equal `gpt-6.1-sol` or a dated snapshot of
  exactly it (`gpt-6.1-sol-YYYY-MM-DD`). Anything else, or no model field,
  is a substitute: it is counted as spent but never used, and the person
  sees an error and can enter the numbers.
- The returned identity is stored with the estimate (`estimate.model`) and
  in `estimate.meta`: requested model, reasoning effort, prompt, completion
  and reasoning tokens, and which notes were used.

**Refusals:** `message.refusal` or `finish_reason: "content_filter"` →
"declined", counted, not retried. `finish_reason: "length"` → "incomplete",
counted, not retried.

**Startup guards** (refuse to start rather than run unsafely):
- prices below the documented $2/$10 (for example the round-13 env's
  `0.15/0.60` left in place);
- an output cap below 1,200 for this model (for example the old `350`);
- an unsupported reasoning effort;
- an unknown model without explicit prices;
- a daily cap that cannot cover even one photo-only estimate;
- both a key file and a key variable set.

## Spend bounds, and what $0.10/day really allows

**The reservation.** Each request first reserves its own worst case in the
persistent app budget, at the model's prices:

```
input bound = UTF-8 bytes(system prompt) + bytes(strict schema) + bytes(notes text) + image bound + 200
reservation = input bound × $2/M  +  2,000 output tokens (reasoning included) × $10/M
```

- **Why bytes.** Byte-level BPE never produces more tokens than bytes, so
  this bounds all text without a tokenizer. System prompt 2,529 bytes,
  schema 1,293 bytes, notes up to 1,400 characters.
- **The image bound** defaults to **8,500 tokens**, the largest per-image
  figure in OpenAI's documented schemes for an image of at most 512 px
  (gpt-4o-mini at high detail), because gpt-6.1-sol's own figure is
  unverified. It is configurable once known (`GT_VISION_IMAGE_TOKENS_MAX`).
- **Settlement.** After an answer, the reservation is replaced by the
  reported usage. Timeouts, network errors and cancelled-after-sending stay
  counted at the reservation. The caps persist in SQLite across restarts.

**Results with the shipped defaults:**

| | per request |
|---|---|
| Photo only | **$0.0452** reserved |
| Typical description | $0.0455 |
| Absolute worst (every note at its limit in 4-byte characters) | $0.0566 |

**Capacity.** The **$0.10/day cap, not the 10-per-person limit, sets
capacity.** A new estimate starts only if the day's counted spend plus its
reservation fits $0.10. The table shows estimates per day for **everyone
together**:

| Actual cost per estimate (unknown until real inference) | image bound 8,500 (default) | image bound 1,000 (if verified) |
|---|---|---|
| $0.008 | 7 | 9 |
| $0.0138 (2,400 in + 900 out incl. reasoning) | **4** | 6 |
| $0.02 | 3 | 4 |
| $0.03 | 2 | 3 |

- The API test `release budget` reproduces the $0.0138 row: 4 estimates,
  then the 5th and 6th are refused before any request is sent.
- **This is a real limitation, not a defect.** Raising the cap or lowering
  the image bound is the owner's or operator's decision. The code changes
  neither silently.
- **Output cap.** Reasoning tokens and the JSON answer share
  `max_completion_tokens`. 2,000 leaves room for low-effort reasoning plus
  the at most ~6-item JSON (the visible JSON is typically a few hundred
  tokens). If real answers end with `finish_reason: "length"`, they are
  billed and shown as incomplete. The coordinator's bounded run records
  `reasoning_tokens` and `finish_reason` to check this; a cut-off answer is
  never shown as a fake result.

## Runtime settings for the coordinator (no keys)

These go in `runtime/gym-together.env` (mode 600). Only the key variable's
**name** and the existing dotenv **path** appear; the app loads only that
variable from the file at startup (`server/key-source.js`).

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
GT_VISION_MAX_OUTPUT_TOKENS=2000
GT_VISION_PRICE_INPUT_PER_M=2
GT_VISION_PRICE_OUTPUT_PER_M=10
GT_VISION_DAILY_BUDGET_USD=0.10
GT_VISION_PER_USER_DAILY=10
# leave unset until the model's per-image token count is verified:
# GT_VISION_IMAGE_TOKENS_MAX=8500
```

The startup journal line then reads, with values filled in: `hosted provider
gpt-6.1-sol: key from dotenv (OPENAI_API_KEY), app budget $0.1/day, 10
estimates/person/day; $2/$10 per 1M, reasoning low, output cap 2000, image
bound 8500 tokens, photo-only worst case $0.0452`.

## Bounded real verification (coordinator only; not run here)

**Direct adapter** (`test/live/photo-text-eval.js`):
- the same adapter and budget as the app;
- **2 requests in total, ever** (own ledger
  `runtime/test/vision-eval/photo-text-eval.db`) and **$0.10** in total;
- the public egg-and-fries fixture, photo only, then with a description
  stating the frying oil;
- refuses unless `GT_VISION_MODEL=gpt-6.1-sol` exactly;
- records identity, latency, usage (including `reasoning_tokens`) and
  `finish_reason`;
- the earlier gpt-4o-mini ledger is untouched.

**Through production** (`test/live/production-verify.js`):
- now counts each request at its own gpt-6.1-sol worst case (≈ $0.045);
- its plan has egg and fries photo-only, then with the oil description;
- its default $0.05 total is **not** raised silently. With the 3 earlier
  rows it refuses until the operator explicitly sets
  `GT_VERIFY_MAX_USD=0.10` (then two requests fit).

## Data and compatibility

- **No migration.** Notes live in the existing `drafts.context_json`; the
  model identity, `basedOn`, `uncertainties`, `carbsBasis` and `meta` live
  in the existing estimate JSON.
- **Accounts, meals, carbs, protein, calories, photos, consent,
  notifications and polling are unchanged.**
- **Older installed front ends keep working:** they send the old portion,
  preparation and ingredients fields without a description, ignore the new
  estimate fields, and their carb and edit semantics are unchanged.
- **Staying on gpt-4o-mini for now?** The larger schema can need about 600
  visible tokens for a big plate (typically about 250). The gpt-4o-mini
  default cap is now 700. The running production env sets 350 explicitly;
  it still starts, but the startup log warns that large plates may end as
  "incomplete" (billed). Raise it to 700 if production stays on gpt-4o-mini.
- **Local model.** The local Qwen adapter receives the same notes block and
  schema. Its output cap was raised from 420 to 640 tokens for the larger
  schema. This was **not** re-verified with CPU inference this round.

## Offline test evidence (no network, no paid calls, synthetic data and public fixtures only)

- **Adapter** (`test/unit/vision-hosted.test.js`):
  - gpt-6.1-sol profile and guards (old 0.15/0.60 prices and the 350 cap
    refused, none/minimal refused);
  - identity matching (substitutes rejected);
  - the byte-based reservation;
  - exact request shape (no temperature, `reasoning_effort` low, strict
    schema, `store:false`, no tools, at most 512 px);
  - notes as an escaped JSON block that a note cannot close;
  - photo-only;
  - substitute, refusal, content-filter and malformed answers billed, never
    used, never retried;
  - gpt-4o-mini compatibility;
  - errors, pauses, timeouts including body stalls, parallelism, truncation;
  - the $0.10 and per-person caps.
- **Estimate logic** (`test/unit/vision.test.js`, `test/unit/carbs.test.js`):
  - prepared variants never use the plain reference;
  - model carbs only when consistent; the reference always wins.
- **API** (`test/api/photo-text.test.js`):
  - photo-only vs photo + description changing the result (stated oil
    counted from USDA #172336, +124 kcal);
  - `basedOn` and `model` stored;
  - editing before saving;
  - normalization (NFC, zero-width and bidi characters stripped) and limits
    (500 emoji = 500 characters accepted, 501 refused), wrong types refused
    with nothing sent, older clients' fields;
  - injection kept as data with the server re-checks;
  - changed notes cancel and replace a running estimate, same notes join;
  - stop keeps the notes; logging mid-estimate is safe;
  - wrong model identity never used;
  - the $0.10/day capacity.
- **Harnesses** (`test/unit/production-verify.test.js`,
  `test/unit/photo-text-eval.test.js`): per-request worst-case accounting,
  the default total not raised, exactly 2 requests ever, and no key in any
  report.
- **Browser e2e at 390 and 360 px**, on the real adapter with a fake
  provider:
  - photo-only estimate, then the stale-notes notice after adding a
    description, re-estimate (+124 kcal for the stated oil), edit, log;
  - the saved meal keeps the edited numbers and the model identity;
  - a 500-character description is kept and causes no overflow;
  - axe accessibility check clean.
  - Screenshots: `docs/screenshots/390-log-photo-text.png` and
    `360-log-photo-text.png`.

## Limitations

- **Not live-verified.** Real inference with gpt-6.1-sol (latency, actual
  per-image tokens, reasoning-token use, answer quality, snapshot naming) is
  unverified until the coordinator's bounded run.
- **Capacity.** At $0.10/day only a handful of estimates per day fit across
  all members (see the table).
- **Accuracy.** Estimates are approximate. Amounts guessed from a photo and
  model per-100 g values can be well off. The person's correction is the
  final word.
