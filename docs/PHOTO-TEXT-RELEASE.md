# Photo + optional food description — implementation and verification

**2026-10-20 status: code deployed; overall release verification BLOCKED on existing OpenAI account credit.**

## Delivered code

- Optional “Describe the food” input with photo capture/upload; blank text preserves photo-only estimation. Ingredients, quantities, preparation, cooking fats and sauces are jointly supplied as escaped, bounded food data, never model instructions.
- Requested/configured runtime: **`gpt-6.1-sol`**, low reasoning, standard processing (`service_tier: default`), structured output, no automatic retries or model substitution. The actual model identity must match before a result is used.
- Approximate portions, ingredient-level reference/model provenance, uncertainty and editable nutrition values; changed-note warnings and safe re-estimation/cancellation. Recipes cannot borrow plain-food references just because one word matches. Cooking fat is linked to its component and quantities are counted once. An unrelated quantity cannot become another item's user-stated portion.
- Existing accounts, stored meals, calorie/protein/carbohydrate tracking, notifications, consent, private photos and both installed URLs retained. No database migration; no hosting, domain or provider-account changes.

## Verification completed

| Check | Result |
|---|---|
| Final unit/API suite | **192/192**, offline, synthetic accounts/fake providers |
| Browser suite | **39/39** on the ingredient repair; subsequent changes were backend provenance/error classification, covered by the final unit/API suite |
| Live mobile-width UI | Original URL: real upload, optional textarea, text-sensitive estimate button, clear-to-photo-only, 360/390/430 px without overflow or page errors; no model call in this check |
| Browser privacy | Task-owned VPS `host/openclaw` tab; shared cookies unchanged; actual shell cache `gt-shell-v5`, zero API paths cached; no physical-phone claim |
| Live draft | Photo plus food description stored/read back without inference |
| Manual fallback after declined estimate | Corrected **123 kcal / 9 g protein / 21 g carbs** saved exactly once, edited and tracked; explicitly a synthetic manual meal, **not** a model result |
| Restart persistence | Actual own-app restart preserves the controlled session and manual meal on both existing URLs |
| Isolation | Foreign-origin write refused; photo owner succeeds, anonymous access refused |
| Existing data | Hash comparison: all preexisting users, profiles, targets, meals, photos, notification preferences and push subscriptions unchanged |
| Notification activity | No new goal/outbox rows; no app test pushes or renewed phone-acceptance requests |
| Delivery | Both existing health endpoints HTTP 200; changed `log.js`/`sw.js` bytes match reviewed files across both URLs, no-cache; unrelated portfolio pages unchanged |
| Services | Only own app restarted; existing tunnel and other services untouched |

Existing URLs:

- [Camera-first app](https://my-site-5ztrqzz0a-israel-s-projects-906521c1.vercel.app/)
- [Original installed app](https://my-site-aiesoaie5-israel-s-projects-906521c1.vercel.app/)

## Actual model-integration blocker

Model metadata access returned HTTP 200 for `gpt-6.1-sol` through the existing secure credential reference. **That did not prove inference availability.**

The first real live UI estimate failed. One bounded diagnostic through the same adapter, credential path and shared app budget then confirmed:

- HTTP **429**;
- error code **`credit_balance_exhausted`**;
- error type **`insufficient_quota`**;
- the existing API account has no credits remaining.

**Two declined attempts, zero completed real estimates, zero charged/countable token usage.** No purchases, top-ups, account changes, credential copies or fallback models were used. Further model calls are stopped until credits are restored.

The original adapter misleadingly classified this as “busy”: `error.code` masked `error.type`. The reviewed fix checks both fields, recognizes credit exhaustion, releases the uncharged reservation and pauses further requests until an operator restarts the app after credits are restored. A regression uses the exact observed provider error; genuine rate limits remain distinct. This fix is loaded. No additional declined provider call was made merely to re-trigger the pause.

## Not verified; do not claim completion

- Successful real photo-only and photo-plus-description estimates, including a text-driven nutrition change.
- Provider-returned model identity/tier on a successful result.
- Representative real result quality, reasoning-token headroom and visible-result latency.
- Nutrition accuracy: no weighed-photo ground truth exists, and offline arithmetic tests are not an accuracy benchmark.

Offline simulated oil-addition examples verify software behavior, not real model quality. The declined diagnostic's sub-second failure time is **not** nutrition-estimation latency.

## Resume safely

A human must restore credits in the **existing** OpenAI API account. No agent purchase or auto-top-up is authorized. [Existing-account billing](https://platform.openai.com/settings/organization/billing/).

Then restart only the own app to clear any billing pause and complete actual photo-only plus photo/text verification. Verify access rather than assuming a confirmation establishes it. The persistent verification ledger currently records **2 of at most 6 attempts, $0 of a $0.05 total**; do not reset it, create a fresh spending allowance or silently change the model. Keep the app's existing **$0.10/day total and 10 estimates/person/day** limits.

Current release configuration uses 1,400 output tokens, low reasoning, standard prices of $2/M input and $10/M output, and the unchanged conservative 8,500-image-token reservation bound. The selected output headroom is not empirically verified yet. Credentials remain server-side through their unchanged secure reference. No raw logs, sessions, databases, private photos or credentials belong in this report or the repository.

Source implementation commits: `470e751`, `1cb4cb4`, `e81d5b7`, `f73df80`, `7f75ab4`. Local only; no push.

Model capabilities/pricing: [official requested-model documentation](https://developers.openai.com/api/docs/models/gpt-6.1-sol). Standard processing semantics: [official Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create).
