# Acceptance checklist

Status at preparation: **not run**. Every row needs evidence, not a green label copied from implementation. Distinguish real backend, browser/device and mock transport. Use controlled synthetic accounts only. Do not issue a live buddy push to the second user.

## 1. Builder and setup

- [ ] Clarified model evidenced by parent tell or question answer; genuine Claude CLI uses explicit model/high effort.
- [ ] Served model/session ID recorded; first-party subscription, no API fallback or overage in runtime; quota waits preserve session.
- [ ] Reproducible install/build/start, pinned dependencies, ignored runtime secrets/data, reviewed atomic commits.

## 2. Account isolation and sharing

- [ ] Separate two account sessions and third unauthorized account; no user ID spoofing reads/mutates another profile/meal/weight/photo/subscription.
- [ ] Authentication throttling, password hashes, session expiry/logout and secure cookies over HTTPS verified.
- [ ] Mutations reject cross-origin forgery; private routes/API/photo responses are no-store and not service-worker cached.
- [ ] Invite single-use, expiry/revoke/self-link checks, concurrent redemption races tested.
- [ ] New buddy link shares nothing by default; directional target/progress/meal switches enforced server-side.
- [ ] Revocation/unlink immediately removes reads and queued push permissions; hidden targets not leaked by progress ratios.
- [ ] User/account switching does not inherit cached profile, private data or push subscriptions.

## 3. Targets and date rules

- [ ] Metric/imperial conversions and both formula coefficients match documented synthetic calculations.
- [ ] Manual-target path works without physiology coefficient; inputs finite, valid and meaningful.
- [ ] Gain/lose/maintain produce documented editable ranges; no extreme automatic suggestions.
- [ ] Onboarding enters no invented real measurements; targets cited/marked estimated.
- [ ] Local day rollover tested around midnight for two distinct timezones and daylight-saving transition.
- [ ] Timezone change has defined historical behavior; explicitly backdated entry lands on intended local day without push flood.
- [ ] Historical target version stable; weight/target edit does not silently change prior targets or broadcast history.

## 4. Photo, estimate and ledger

- [ ] Mobile camera capture and file picker work; JPEG/PNG and orientation verified; HEIC handled or clear conversion/manual fallback.
- [ ] Upload limits/type validation, malformed file rejection, EXIF stripping, authorized photo route.
- [ ] Real provider request succeeds with evidence OR blocker explicitly shown; manual entry never called AI.
- [ ] Portion context/uncertainty editable; provider malformed response, timeout and insufficient-photo paths are usable.
- [ ] Draft/cancel has no effect on consumed totals; confirmation saves exactly one meal even double-tap/retry.
- [ ] Edit/delete/recent reuse correctly updates ledger/totals and serving amounts; totals persist across server restart.
- [ ] Offline/failure status truthful; no synthetic success, draft accidentally counted, or swallowed error.

## 5. Buddy dashboard and trends

- [ ] Two logged-in accounts see consented live totals within polling interval, including corrections/deletes.
- [ ] Actor timezone/local day label correct; no calorie race or congratulation for above-range consumption.
- [ ] Empty days are labeled incomplete/unknown; chart gaps differ from recorded zero; optional weights private.
- [ ] Main capture action remains dominant at 360, 390 and 430px widths; no horizontal overflow or cramped tap targets.
- [ ] Keyboard/focus/labels, contrast and reduced-motion behavior reviewed; empty/error/loading states comprehensible.

## 6. Transactional goals and outbox

- [ ] Protein goal and calorie-range entry each create one unique actor/day/goal event and intended outbox rows atomically.
- [ ] Duplicate confirmation/concurrent dispatch/edit-down-and-back-up does not create duplicate goal events/jobs.
- [ ] Database rollback/failure cannot leave meal/event/outbox inconsistent; crash/restart recovers pending jobs.
- [ ] Before sending, current validity/sharing/relationship/opt-in/mute rechecked; undo cancels stale achievement message.
- [ ] Quiet hours across midnight and DST use recipient zone; defer/expire rules avoid stale next-day spam.
- [ ] Mock push 404/410 disables stale subscription; 429/5xx bounded retry/backoff; restart and concurrency don't double-claim.
- [ ] Accepted-but-unconfirmed transport delivery described truthfully; not absolute exactly-once receipt guarantee.

## 7. PWA and real push

- [ ] HTTPS manifest/icons/scope/start URL/service worker valid; public shell-only cache, sensible updates and offline instructions.
- [ ] Explicit permission button only; iOS Home Screen and Android guidance capability-aware.
- [ ] Subscriptions/preferences survive restart; create/delete/test-push all owner-authorized and rate-limited.
- [ ] Push endpoint validation prevents arbitrary HTTP/private-address/redirect SSRF and unsupported destinations.
- [ ] Notification click opens/focuses proper same-origin authorized progress route; logged-out login flow preserves safe destination.
- [ ] Controlled browser subscription receives a real push; record whether app was closed, transport result and observed notification.
- [ ] Real iPhone Home Screen closed-app receipt and tap verified by user/device, or explicitly **unverified**, separate from browser/mocks.

## 8. Delivery

- [ ] Loopback app healthy, durable private data, isolated supervisor/restart plan; existing host services unchanged.
- [ ] Private HTTPS URL tested from allowed browser; Tailscale access prerequisites stated, no public exposure/extra spending.
- [ ] Both users' access is usable or concrete unresolved access decision routed through Operator; no automated outreach.
- [ ] Install/use guide with accounts, targets, capture/manual/confirm, invite/sharing, push, mute and exact limitations.
- [ ] Named diff/secret review and coherent local commit; exclude DB/photos/secrets/raw model logs; no project push.
