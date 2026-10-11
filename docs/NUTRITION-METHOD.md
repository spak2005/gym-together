# Nutrition method and evidence

Research date: 2026-10-11. Adult fitness estimates, not personalized medical treatment. None of the examples below describe either friend.

## Resting energy

Use Mifflin–St Jeor for healthy adults when formula inputs are supplied:

`REE kcal/day = 10 * weight_kg + 6.25 * height_cm - 5 * age_years + coefficient`

The original published simplified coefficients are +5 for males and -161 for females. Describe these as the study's physiology coefficients, not a claim about identity; allow skipping and entering manual targets. REE is resting energy, **not** daily maintenance and not a guaranteed minimum intake. Formula originated in a sample of healthy normal-weight and obese adults and cannot measure this individual's metabolism. [Original paper, PubMed record including abstract](https://pubmed.ncbi.nlm.nih.gov/2305711/?format=pubmed).

Normalize imperial inputs exactly: lb × 0.45359237 = kg; inches × 2.54 = cm. Keep internal precision and round display, not successive conversions. Synthetic verification: 25y, 70kg, 175cm, +5 yields 1673.75 kcal/day; -161 yields 1507.75. The same measurements in imperial units must give the same result within display-rounding tolerance.

## Maintenance and objective adjustment

FAO/WHO/UNU expresses habitual physical activity as a multiplier of 24-hour basal energy, with sedentary/light 1.40–1.69, active/moderate 1.70–1.99, vigorous 2.00–2.40. [Human energy requirements, adult section](https://www.fao.org/4/y5686e/y5686e07.htm). Using these PAL bands with predicted REE instead of measured BMR is a **product approximation**, not a validated personal prescription. Explain whole-day activity rather than counting workouts alone; do not add exercise calories twice.

Suggested editable starting-point multipliers: 1.4 / 1.7 / 2.0 for the three descriptive bands. These selected points are product choices within published bands, not precise expenditure. Let users set an already-known maintenance/target directly. Show rough maintenance and a visibly approximate target range.

NHS describes gradual adult gain through adding around 300–500 kcal/day. [Healthy ways to gain weight](https://www.nhs.uk/live-well/healthy-weight/managing-your-weight/healthy-ways-to-gain-weight/). Use +300 kcal as an initial app suggestion only; no guaranteed gain rate or muscle outcome.

For loss, use a modest initial adjustment of `min(300 kcal, maintenance * 0.10)` downward; this is a conservative **product heuristic**, not a value established by the gain source or a clinical model. Maintain uses no objective adjustment. Suggested range is center ±100 kcal, editable; ±100 is UI/product tolerance, not measured uncertainty. Automatic suggestions should not set the lower bound below predicted REE or 1200 kcal; if that would happen, omit the automatic loss suggestion and offer manual/professional targets. This is a cautious app guardrail, not a universal nutritional threshold or an inference that every value above it is safe. Reject impossible/nonfinite/negative inputs. Never suggest extreme deficits or a fixed date to hit target weight.

NIDDK's Body Weight Planner is for adults, not pregnancy/breastfeeding; its planning considers changing activity/energy needs and warns against goals below 1000 kcal/day. That threshold is not a healthy recommended default or a suitable floor for everyone. [About the planner](https://www.niddk.nih.gov/health-information/weight-management/body-weight-planner), [planner](https://www.niddk.nih.gov/bwp). Keep scope plain in help, not an intrusive flow: automatic adult estimates are inappropriate for pregnancy/breastfeeding or a condition requiring prescribed nutrition. Manual tracking remains available; do not collect a medical history or diagnose.

## Protein

ISSN position statement describes 1.4–2.0 g/kg/day as sufficient for most healthy exercising people for muscle building/maintenance; specialized higher-intake evidence is not a universal default. [2017 ISSN position stand](https://link.springer.com/article/10.1186/s12970-017-0177-8).

Default editable protein target: 1.6 g/kg of current supplied body weight, rounded for display. This point is a product choice within that range, not a claim the society specifically prescribes 1.6 to each user. Show source/range in help. For synthetic 70kg this is 112g/day. Do not automatically scale protein to a guessed target weight, unknown lean mass or unprovided medical conditions.

## Revisions and logs

Store formula/version, inputs, calculation assumptions, selected activity approximation and manual override. Weight entry never silently recalculates targets. After multiple optional weigh-ins over a useful interval, allow a user-initiated review; missing weigh-ins are unknown. Historical targets stay associated with the original local day's history. No rewards for logging fewer calories, no judgment from incomplete logs, no guarantee of physique or time-to-result. Photo nutrition numbers are uncertain drafts until the user's explicit serving confirmation.
