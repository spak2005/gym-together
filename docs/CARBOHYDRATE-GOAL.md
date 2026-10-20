# Daily carbohydrate goal

Each person gets a daily carbohydrate goal alongside their calorie range and
protein target. They can log carbohydrate per meal. Today and buddy views show
how much is known, how much may be left, and how complete the day's data is.
This document covers the method, its sources, the edge cases and the test
evidence. It describes the code; it makes no claim about live use.

## Method: an app heuristic

```
carbohydrate goal (g/day) = (0.70 × calorie-range midpoint − 4 × protein target) / 4
```

The result is rounded to whole grams only at the end. For example, a range of
1,870–2,070 kcal with 133 g protein gives (1379 − 532) / 4 = 211.75, so 212 g.

- **Fat share:** 30% of the midpoint of the calorie range is kept for fat.
  The app chose this point inside the general **20–35% of energy** for fat
  in the 2016 joint position statement below. The statement does not
  prescribe 30% or this split.
- **Protein:** the person's own confirmed target (4 kcal per gram).
- **Carbohydrate:** the rest, at 4 kcal per gram.
- **What drives it:** whatever already sets the calorie range and protein
  target — the estimate inputs (weight, height, age, whole-day activity,
  objective) or the person's own manual numbers.
- **What it does not do:**
  - It does not ask about, infer or assume training.
  - It is not a formula from any source.
  - It is not a medical minimum or a recommendation for any individual.
- The method is labelled `carb-remainder-v1` in the API.

**g/kg is shown for context only.** When a weight is known (it is stored only
when the person used the estimate), Settings shows the goal as ≈ g per kg of
that weight. It also explains, without picking one, that the position
statement's carbohydrate guidance depends on actual training load:

| Training | Carbohydrate |
|---|---|
| Light intensity or skill-based | about 3–5 g/kg/day |
| About 1 h a day of moderate exercise | about 5–7 g/kg/day |
| Endurance training, 1–3 h a day | about 6–10 g/kg/day |
| Extreme commitment, 4–5 h or more a day | about 8–12 g/kg/day |

The app does not know the person's training, and whole-day activity (PAL) is
not training load.

## Sources (checked 2026-10-13)

- **ACSM position stands index:**
  <https://acsm.org/education-resources/pronouncements-scientific-communications/position-stands/>
  still lists *Nutrition and Athletic Performance*.
- **The 2016 joint position statement** (Academy of Nutrition and Dietetics,
  Dietitians of Canada, American College of Sports Medicine), as published
  on the Dietitians of Canada site:
  <https://www.dietitians.ca/DietitiansOfCanada/media/Documents/Resources/noap-position-paper.pdf>
  - Table 1 (page 15 of the PDF): carbohydrate by training load (the table
    above, paraphrased).
  - Summary (page 36 of the PDF): fat generally 20–35% of energy.
- **PubMed record:** <https://pubmed.ncbi.nlm.nih.gov/26891166/>, DOI
  10.1249/MSS.0000000000000852. Settings links to it.
- **Meal and photo reference values:** the app's existing USDA FoodData
  Central SR Legacy 2018-04 table (`server/foods.js`). It now also carries
  "Carbohydrate, by difference" (nutrient 205). These were extracted from the
  official CSV download for the **same fdcId records** already cited for
  energy and protein; all 34 records' energy and protein matched the stored
  values exactly.

## Automatic and explicit goals

**Automatic (the default).** The goal is derived from each target version's
own calories and protein.
- Every target version from before this feature has `carbs_mode` NULL, which
  is treated as automatic.
- Existing members therefore get a goal immediately from their current saved
  targets. There is no forced onboarding, no new target version and no
  change to any stored calorie or protein target.
- When accepted calorie or protein targets change (Profile & targets), the
  automatic goal follows.

**Explicit (your own number).** Set in Settings with `PUT /api/targets/carbs
{ mode: 'manual', carbsG }`.
- It creates a new target version effective **today**, carrying the
  unchanged calorie and protein targets and their method. Earlier days keep
  what they had, and saving the same value again creates nothing.
- **Refused:**
  - blank or missing values (blank is not 0);
  - non-numbers, negative values and values over 1,000;
  - any value where 4 × protein + 4 × carbs exceeds the upper calorie target
    even with no fat.
- **Kept but flagged** in Settings:
  - under 20% of the midpoint left for fat;
  - over 35% left for fat.
- An explicit goal stays visibly **"Set by you"**, re-checked and re-flagged
  against the new budget, through later calorie or protein edits, including
  saves from older app versions that know nothing about carbs. It ends only
  when the person taps **Use the automatic goal** (`{ mode: 'auto' }`), which
  also creates a new version from today.

**Inconsistent budgets.** If protein alone uses more than the 70% left after
the fat share (for example 800–900 kcal with 400 g protein, which old manual
targets can have):
- there is no automatic goal and the API returns `reason:
  "protein_exceeds_budget"`;
- Today and Settings say so in words instead of showing 0, NaN or a negative
  number, and there is no "remaining";
- unusable inputs give `invalid_budget`.

**Weight.** Logging a weight never changes any target, including carbs.

**Events.** Changing carb goals creates no goal events and no notifications.

## Meals: unknown is not zero

- `meals.carbs_g` is nullable. NULL means **unknown**, and 0 is a real,
  known zero.
- All meals logged before this feature are unknown. They were **not**
  re-estimated.
- Carbohydrate is **never** derived from calories or protein.
- **Log form:** the new optional field "Carbs (optional)" can be left blank,
  which records the meal as unknown.
- **Create:** a missing value (older app) or null/'' means unknown. Numbers
  from 0 to 1,000 are rounded to 0.1 g.
- **Edit:** a missing value (older app) keeps the stored carbs; null clears
  them.
- **Recent meals and reuse** carry the carb value, known or unknown.
- **Photo estimates** (updated in round 16; see
  `docs/PHOTO-TEXT-ESTIMATION.md`):
  - A food that matches a USDA row always uses the USDA value, as grams ×
    carbs per 100 g, rounded at the end.
  - Since round 16 the model also gives its own carbs per 100 g for every
    item. For a food with no USDA row, that value is used only if it fits
    the model's own energy value (4 × (carbs + protein) ≤ 1.2 × kcal + 10).
    Otherwise that item's carbs, and so the estimate's, are **unknown**,
    with a note.
  - When any carbs come from the model, the estimate says so
    (`carbsBasis: "mixed"`) and the card notes it.
  - Older outputs without the field leave unreferenced items unknown, as
    before. Carbs are still never derived from calories or protein.
  - Small unsized low-energy items are left out exactly as they are for
    calories.
  - Estimates saved before this change have no carb field and are treated
    as unknown.
- **Confirming from an older app:** it cannot show the carb field. The
  server keeps the estimate's reference carbs only if the confirmed calories
  equal the estimate's. If the calories were changed, carbs are unknown (no
  scaling).

## The day: honest coverage

`GET /api/day` adds a `carbs` object: the known subtotal, meals with and
without a carb value, whether the day is complete, and the remaining amount.

- **Nothing logged:** Today shows the goal and "nothing logged yet", and
  never "0 g eaten".
- **Every meal has a value:** the remaining amount is exact ("X g left" or
  "X g over the goal").
- **Some meals lack a value:** the remaining amount is only an upper bound:
  "At most X g left — N meals have no carb value". When the known meals
  already exceed the goal it says "At least X g over the goal, even without
  N meals lacking a carb value". A chip shows how many meals are without
  carbs.

## Buddies: each consent stays independent

| What is shared | What the buddy sees about carbs |
|---|---|
| **Daily totals** only | Known carbs eaten and how many meals lack a value. No goal, no remaining, no ratio. |
| **Targets** only | The carb goal in grams. No g/kg (weight stays private), no budget flag, no remaining. |
| **Both** | Also the remaining amount, with the same exact or "at most" semantics. |
| **Meal details** | Each meal's carbs (or nothing when unknown). |

Settings' sharing descriptions say this. There are no carb goal events or
pushes.

## Old clients and release order

Every API change is additive (`carbs` on targets and days, `carbsG` on
meals, recent meals and estimates), so an already-installed older front end
keeps working:
- its meal creates count as unknown;
- its edits never wipe stored carbs;
- its profile saves keep an explicit carb goal.

The front end only shows the carb parts when the server sends them. The
service-worker shell version is now `gt-shell-v3`; it never caches `/api/`.

## Migration

Migration 3 adds `meals.carbs_g` and `target_versions.carbs_mode` and
`carbs_g`. All three are nullable with CHECK constraints (no negatives; mode
`auto` or `manual`). It is applied automatically on the next start. No
existing row is changed.

## Test evidence (offline, synthetic accounts only)

- **`test/unit/carbs.test.js`:**
  - the formula and end-only rounding (211.75 → 212);
  - no 0, NaN or negative stand-ins;
  - gain/lose/maintain in metric and imperial;
  - override bounds, blank refusal, refusal of impossible budgets and the
    budget flags;
  - legacy versions treated as automatic, and g/kg only with a weight;
  - coverage and remaining semantics;
  - USDA carbohydrate rows;
  - estimate carbs: reference first (mixed plate 45 g, counts, a known
    zero), the model's own consistent value for unreferenced items (flagged
    as mixed), unknown when missing or inconsistent; the reference always
    wins over the model.
- **`test/api/carbs.test.js`:**
  - migration of a version-2 database with rows, which are left untouched;
  - an existing user getting an automatic goal with no new version;
  - unknown vs zero, validation, edit keep/clear, recent/reuse;
  - photo confirm from older and newer clients;
  - day coverage;
  - explicit goals: effective from today, earlier days untouched, refusals
    creating nothing, no-op saves, flags, carry-through of an older client's
    profile save, transactional failed saves, weight logging, persistence
    across a restart, reset, and automatic recalculation;
  - a later calorie cut that makes an explicit goal impossible: the goal is
    kept, flagged `exceeds_calories` on Today and in Settings, until reset;
  - estimated targets with g/kg;
  - inconsistent manual budgets;
  - buddy consent combinations, with no carb goal events;
  - unchanged protein-milestone dedupe.
- **Updated existing tests:** the buddy leak check now also proves the carb
  goal (212 g) never appears with totals-only sharing. Recent meals and
  estimate items carry `carbsG`.
- **Browser e2e:**
  - the carb field in the log form;
  - Today showing 80 / 350 g, "1 without carbs" and "At most 270 g left";
  - the meal list showing carbs;
  - Settings with the automatic goal, a blank value refused, an explicit
    300 g saved as "Set by you" and reflected on Today, and the reset back
    to automatic;
  - axe accessibility checks and no horizontal overflow at 390 px.
- **Screenshots:** `docs/screenshots/390-today-carbs.png` and
  `390-settings-carbs.png`.
