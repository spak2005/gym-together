# Photo estimation — what went wrong and what changed (2026-10-11)

## What happened
- **Speed:** estimating a meal photo takes **about 35–80 seconds** on this server. A small vision model runs on two CPU cores and handles one photo at a time. Observed this evening: 76 s, 55 s, 72 s and 79 s for real requests, and 36–58 s for test photos.
- **The crash:** if the meal was **logged or discarded while the estimate was still running**, the server crashed when the result came back (an error at 18:46 UTC). The meal itself was saved correctly, but the person saw "Something went wrong on the server" after waiting a minute.
  - This was reproduced in a test: log the meal during an estimate → server error 500.
  - We can't tell from the logs exactly what the person tapped; the crash only happens when the draft is gone at the end.
- **Long single wait:** the whole minute was one web request travelling through two proxies (Vercel and a temporary tunnel). A queued second attempt could push it past the proxies' time limits, so it could fail even though the server finished the work.
- **Wasted slot:** stopping or retrying didn't free the model; abandoned estimates kept running and delayed the next one.

## What changed (live on the server now)
- **No crash:**
  - A result that arrives after the meal was logged or discarded is simply ignored. It never changes a logged meal.
  - The app reports "This entry was already logged or discarded… nothing was changed" instead of an error.
- **No duplicates:** tapping *Estimate* again joins the estimate already running instead of starting another.
- **Cancellation frees the model:** *Stop waiting*, discarding the photo, or logging the meal cancels the running estimate on the server. The model slot is released within seconds, as seen in the server logs.
- **Errors are honest:** a timeout or model failure says so, keeps the photo and draft, and you can still enter the numbers yourself.

## Needs a front-end update (prepared, not yet live)
The updated screen:
- **starts the estimate and checks back every 3 seconds,** so no single request has to survive a whole minute through the proxies;
- **never overwrites numbers you typed** while waiting; it offers *Use these numbers* instead;
- **says plainly if an estimate was interrupted.**

It's built and tested, but the review app's address is tied to a fixed Vercel deployment. Publishing the new screen at the **same** address needs an alias or a project setting change that hasn't been done yet. Until then, the current screen keeps working with the fixed server.

## What to expect
- Allow up to about a minute per photo. You can keep typing while it works, and **Enter manually** always works.
- Estimates remain **experimental**:
  - common foods with an amount (e.g. "one banana", "about 200 g of rice") get USDA-based numbers;
  - mixed, fried or sauced dishes get a short question instead of a guess.
- Nothing here makes the model itself faster. A test change to its output format gave no measurable speed-up, so it was not kept.
