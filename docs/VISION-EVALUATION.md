# Photo-estimate evaluation — project-local Qwen3-VL 2B

Run on 2026-10-11 through the real app API (`test/live/vision-eval.js`) against the coordinator's loopback llama.cpp server: Qwen3-VL-2B-Instruct Q4_K_M, 2 CPU threads, 1 slot. Photos are public Wikimedia Commons images fetched by `scripts/fetch-eval-photos.js`. They are not committed, and no user photos were used. Raw results are in the git-ignored `runtime/test/vision-eval/results-*.json` files.

**Verdict:** the local 2B model is **not reliable as a calorie estimator**. It is now used only to recognise foods and read the amount the person states. The app calculates the numbers from cited USDA values where it can, and otherwise asks a question or shows a clearly flagged model guess. Photo estimates stay labelled **experimental**. Manual entry remains the dependable path.

## Method and what the references mean

- Each photo is sent with an explicit portion, worded as a person would type it.
- **Reference** = USDA FoodData Central composition (SR Legacy 2018-04, per 100 g, fdcId cited) × the stated portion. For counted pieces, the USDA standard piece weight is used.
  - It is a consistency check against an authoritative composition source. **It is not measured ground truth for the photo**: nobody weighed these plates.
- **Circularity:** once a food is recognised and an amount is stated, the new design computes exactly this reference. Agreement after the redesign therefore shows that identification, mapping and amount handling worked. It is **not** independent accuracy.
- **Source of the values:** extracted from the official USDA SR Legacy 2018-04 CSV download; nothing was typed from memory. An initial cross-check used the public FoodData Central API with its documented no-account demo key. No paid service or account was used.
- "Lower" reference: the item has breading or other additions that the plain USDA entry omits, so the reference is a floor.

| # | Photo (Wikimedia Commons) | Author | Licence |
|---|---|---|---|
| 1 | [Banana-Single.jpg](https://commons.wikimedia.org/wiki/File:Banana-Single.jpg) | Evan-Amos | CC BY-SA 3.0 |
| 2 | [Honeycrisp-Apple.jpg](https://commons.wikimedia.org/wiki/File:Honeycrisp-Apple.jpg) | Evan-Amos | CC0 |
| 3 | [Fried Egg1.jpg](https://commons.wikimedia.org/wiki/File:Fried_Egg1.jpg) (close-up, looks like an omelette) | Bajoga2021 | CC BY-SA 4.0 |
| 4 | [Bowl of white rice 01.jpg](https://commons.wikimedia.org/wiki/File:Bowl_of_white_rice_01.jpg) | Douglas Perkins | CC0 |
| 5 | [Giorgio's Pizzeria Cheese Pizza Slice](https://commons.wikimedia.org/wiki/File:Giorgio%27s_Pizzeria_Cheese_Pizza_Slice_(36869909556).jpg) | Willis Lam | CC BY-SA 2.0 |
| 6 | [Fried egg surrounded by French fries on a white plate](https://commons.wikimedia.org/wiki/File:Fried_egg_surrounded_by_French_fries_on_a_white_plate.jpg) | Horacio Cambeiro | CC BY-SA 3.0 |
| 7 | [Spaghetti bolognese at restaurant Persilja](https://commons.wikimedia.org/wiki/File:Spaghetti_bolognese_at_restaurant_Persilja.jpg) | JIP | CC BY-SA 3.0 |
| 8 | [Chicken and Zucchini dinner](https://commons.wikimedia.org/wiki/File:Chicken_and_Zucchini_dinner.jpg) | Infrogmation of New Orleans | CC BY-SA 4.0 |

## 1. Baseline — the model's own calories (design in round 2)

Same photos, with the stated portions including grams.

| Photo | Stated portion | Model kcal (its range) | Reference kcal | Ratio |
|---|---|---|---|---|
| banana | one medium banana, about 118 g | 50 (50–50) | 105 | 0.48 |
| apple | one medium apple, about 180 g | 70 (50–90) | 103 † | 0.68 |
| rice | whole bowl, about 190 g | 200 (180–220), 10 g protein | 247, 4.5 g | 0.81 |
| pizza | one slice, about 110 g | 270 (250–300) | 293 | 0.92 |
| egg + fries | 1 fried egg (46 g) + 120 g fries | 120 (100–140) | 437 | **0.27** |
| chicken + zucchini | breaded breast ~150 g | 300 (250–350) | ≥ 248 (lower) | ≥ 1.21 |
| spaghetti | whole plate, about 350 g | 350 (300–400) | — | — |
| omelette close-up | all of it | 300 (250–350) | — | — |

† The baseline used the golden-delicious entry (57 kcal/100 g); the final table uses the generic apple with skin (52).

**Findings:**
- Food identification was right on 8/8 photos.
- Calories were within ±25 % on only 3/6 referenced cases, and the reference fell inside the model's own range just once.
- Egg + fries was undercounted almost 4×.
- The model's "assumptions" were boilerplate and sometimes contradicted the photo ("plate not visible" when it is). The round-2 candy example said "no food" while returning an estimate.

**Conclusion:** the model's own numbers are not usable.

## 2. Redesign (what ships now)

The model returns structured items: name, a reference key or "other", stated count, grams, whether the amount came from the person, its own per-100 g guess, and a fat/sauce flag. The server then does everything else:

- **Energy and protein:** from `server/foods.js`, 34 common foods with per-100 g values and fdcIds extracted from the official USDA SR Legacy CSV; 16 of them carry a USDA standard piece weight. The model's per-100 g guess is used only for other foods, and is labelled *"the model's own guess … (not from a reference)"*.
- **Amounts, in order of precedence:**
  1. a weight the person typed;
  2. otherwise a stated count × the USDA piece weight;
  3. otherwise the person's description as converted by the model, or a guess from the photo, each labelled.
- **Wrong-reference guard:** a reference key is accepted only if the item's name shares a real word with that food (it caught "grilled zucchini" → ground beef). There is no fuzzy matching, so "jollof rice" never borrows plain-rice values.
- **Over- and under-count guards:**
  - one stated weight copied onto several parts **asks how much of each** (round 4; it previously merged or averaged, see §6);
  - a single whole-plate weight fills a single listed food; with several listed foods it **asks what the weight covers** (round 4);
  - a prepared variant (breaded, fried, creamy, in sauce…) never borrows a plain reference; it **asks** (round 4);
  - energy-dense items with no amount trigger a question ("How much french fries did you eat?") rather than a silently partial total.
- **Assumption text** is generated by the server from the structured data, with the source per item. No free-form model text is shown except "It saw: …".
- **Range:** a labelled heuristic allowance, ±10 % (typed grams) / 20 % (counts) / 25 % (description) / 35 % (photo guess), plus 5 % (USDA value) or 20 % (model value), and +15 % at the top when fat or sauce is likely. It is not a measured error.

### 2a. Natural wording, no grams (final code; `results-final-natural.json`)

| Photo | What the person typed | Outcome | kcal (range) | Basis |
|---|---|---|---|---|
| banana | one banana | estimate | 105 (80–130) | 1 × 118 g USDA medium banana × fdc 173944 |
| apple | one apple | estimate | 95 (70–120) | 1 × 182 g USDA medium apple × fdc 171688 |
| rice | the whole bowl | **asks for amount** | — | bowl size unknown |
| pizza | one slice | estimate | 285 (215–410) | 1 × 107 g USDA slice × fdc 173292 |
| egg + fries | one fried egg and a medium serving of fries | **asks "How much french fries did you eat?"** | — | avoids a 90 kcal partial total |
| chicken + zucchini | one breaded chicken breast and some zucchini | ~~estimate 284~~ → **round 4: asks** | — | plain-breast reference refused for a breaded breast (§6) |
| spaghetti | the whole plate | **asks for amount** | — | — |
| omelette | a two-egg omelette | estimate | 188 (140–270) | 2 × 61 g × fdc 172185 plain omelette (fillings and oil flagged) |

### 2b. Portions stated with grams (final code; `results-final-grams*.json`, `results-final-chicken.json`)

| Photo | Stated | kcal (range) | Reference | Basis used |
|---|---|---|---|---|
| banana | ~118 g | 105 (90–120) | 105 | typed weight × fdc 173944 |
| apple | ~180 g | 94 (80–110) | 94 | typed weight × fdc 171688 |
| rice | ~190 g | 247 (210–285) | 247 | typed weight × fdc 168878 |
| pizza | ~110 g | 293 (250–385) | 293 | typed weight × fdc 173292 |
| egg + fries | 46 g + 120 g | 437 (370–580) | 437 | typed weights × fdc 173423 + 169836 |
| chicken + zucchini | ~150 g | ~~248 (210–325)~~ — **rejected in round 4**: it used plain roasted breast for a *breaded* breast. Now asks 3/3 | ≥ 248 | see §6 |
| spaghetti | ~350 g | ~~315 (270–415)~~ — round 4: the model also listed side foods, so it now asks what the 350 g covers (2/2) | — | see §6 |
| omelette close-up | all of it | **asks for amount** | — | — |

**Run-to-run variability:** before the main-item fix, the same chicken photo and wording matched the USDA entry in one run but fell back to the model's guess in two others (194 and 179 kcal, about 20 g protein against 46.5 g). The final guard fixed that path in 2/2 runs. Expect other variability on unseen photos.

### 2c. No amount at all (`results-itemized-noportion.json`)

On 8/8 photos the model would not size the portion (0 g), so the app asked "How much did you eat?". Plate size is not a measurement, and the app no longer pretends otherwise.

### 2d. Defects found by these live runs and fixed

- A stated count overrode the person's typed weight ("one medium apple, about 180 g" became 182 g). The typed weight now wins per item.
- Zero-gram items were dropped before counts were applied, so "one banana" asked for an amount. Fixed by ordering.
- Partial totals: fries without an amount were dropped, leaving 90 kcal. This now asks about the fries.
- A wrong reference key from the model ("grilled zucchini" → ground beef) is now rejected by the name check.
- A copied whole-plate weight was averaged across parts and lost the main item's USDA match. It then applied once, to the main item. **Superseded in round 4:** it now asks per component (§6).
- **The live API test returned 0 kcal for "about 30 g of sweets"**: the model rated sweets at 0 kcal/100 g. An unreferenced food rated under 10 kcal/100 g now gets "enter the calories yourself" instead of a number. The live tests now use the public banana photo, so their assertions check cited values.

## 3. Latency

Measured per estimate from the results files:
- **On the final code** (sections 2a and 2b): 22 estimates, 33.5–147.8 s, median 47.7 s.
- **Across all 46 evaluation estimates:** median 39.5 s, 90th percentile 63.5 s.

A request waits behind any other estimate, because there is one slot. The UI shows an elapsed timer and a "Stop waiting" escape, and the server timeout is 150 s in the env template.

## 4. What this does and does not show

- **Shown:**
  - The model correctly recognised simple, well-lit, single foods and plates in this small public sample.
  - It copied stated amounts and counts.
  - With the redesign, the numbers for the 34 tabled foods come from an authoritative, cited source, and missing amounts lead to a question instead of a guess.
- **Not shown:**
  - Accuracy on the users' own meals. Mixed or local dishes (e.g. jollof rice, eba, egusi) are not in the table, so they get flagged model guesses.
  - Accuracy in poor light or with partly eaten plates.
  - Any measured ground truth.
  - Eight photos is a small sample.
- **Known model weaknesses kept in view:**
  - it hallucinates extra items (spaghetti came with "cheese pizza" and potatoes);
  - its own per-100 g values are poor (fries 100–250 kcal/100 g against USDA's 289);
  - it can't size portions from a photo.

## 5. Provider decision (for the user)

| Option | Cost / risk | Effect |
|---|---|---|
| **A. Keep the local 2B model, labelled experimental** (current default) | Free; loopback only; median about 40–50 s per photo, sometimes over 2 minutes | Recognition plus the user's amount gives sourced numbers for common foods. Everything else is flagged as a guess |
| **B. Add the foods they actually eat to the reference table** from an authoritative regional source (e.g. FAO/INFOODS West African Food Composition Table 2019) | Free; needs a list of their usual meals | Turns their regular meals from "model guess" into cited values. **Recommended next step** |
| C. Larger local vision model (e.g. a 7B VLM) | Roughly 6 GB of RAM for weights alone (this host had ~3 GB free), several times slower on 2 threads. This is an estimate; it was not tested | Not recommended on this host: likely to disrupt other services |
| D. Hosted vision API | Paid account and key, and photos leave the server; needs an explicit user decision. Not implemented | Probably better recognition of mixed dishes, but amounts are still needed |

## 6. Round 4 — coordinator-rejected defect and fix

**Rejected outputs**, on the same photo with "one breaded chicken breast, about 150 g, and a few slices of zucchini":
- **Run 2:** the model copied 150 g onto both chicken and zucchini. The server called it a whole dish and averaged the two per-100 g guesses, giving 179–194 kcal and about 20 g protein. That falsely attributed a whole-plate weight to the user.
- **Run 1:** the breaded breast used the *plain roasted* breast reference (248 kcal, 46.5 g protein), silently omitting the breading and the frying fat.

**Fix** (`server/vision.js`, `server/foods.js`):
- A weight copied onto several items → *"You gave 150 g once, but the estimate lists breaded chicken breast and zucchini. How much of each…?"* There is no merging or averaging, and no number.
- A plate weight with several listed foods → *"Is the 350 g all …? The estimate also lists …"*
- A reference is refused for prepared variants: words such as breaded, battered, fried, crispy, creamy, sauce, gravy, curry, glazed, oil or butter block it unless the reference itself is that preparation (fried egg, french fries, cheese pizza, spaghetti with meat sauce). The question names the reference and what it leaves out.
- Every question keeps the manual escape. The estimate card lists each item's grams, provenance and basis ("USDA #id" or "model guess").

**Regression tests:** the exact raw outputs of runs 1 and 2 are now unit tests and must produce questions with no kcal or protein. Matching preparations (two fried eggs → fdc 173423, 92 g) still calculate, and the zucchini → ground-beef key is still rejected.

**Targeted live recheck on the final code** (`results-r4-grams.json`, `results-r4-natural.json`; only the affected cases, not a full rerun):

| Case | Runs | Outcome |
|---|---|---|
| chicken + zucchini, "…breaded chicken breast, about 150 g, and a few slices of zucchini" | 2 | asks (breaded vs plain reference), no numbers — 2/2 |
| chicken + zucchini, "one breaded chicken breast and some zucchini" | 1 | asks (same reason), no numbers |
| spaghetti, "the whole plate, about 350 g" | 2 | asks what the 350 g covers (the model listed pizza and potatoes too), no numbers — 2/2 |
| banana, "one banana" | 1 | 105 kcal from 1 × 118 g × fdc 173944 (protein shown rounded to 1 g against the reference's 1.3 g) |

**Honest scope after round 4:** simple single foods with a count or weight produce cited numbers. Mixed plates, prepared dishes and anything the model over-lists produce a short question, and manual entry is the practical path for those. That is the truthful capability of this local 2B setup, not a defect being hidden.
