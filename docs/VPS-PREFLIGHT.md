# VPS preflight — 2026-10-11

Read-only inspection; no builder or inference request, installation, account change, service change or public publishing occurred.

| Capability | Observed |
|---|---|
| Claude Code | `/usr/bin/claude`, 2.1.281 |
| Auth | Logged in, `claude.ai`, firstParty, Max (read-only `claude auth status`) |
| Session controls | CLI help supports model, effort high, session-id, resume and print/stream-json; no build session launched |
| API fallback preflight | Anthropic API key/auth token/base URL and Bedrock/Vertex/Foundry override env vars absent; apiKeyHelper absent in inspected user settings |
| Runtime billing | Not verified for this build: authenticate alone does not prove isUsingOverage=false; inspect after model gate |
| Node/npm | 24.21.0 / 11.19.0 |
| SQLite | Node built-in in-memory query succeeded, SQLite 3.53.4 |
| Python/Git | 3.12.3 / 2.43.0 |
| Infrastructure | Tailscale installed; Caddy, nginx, Docker not in PATH |
| Existing private HTTPS | 443 (OpenClaw), 8443 (desktop), 8444 (mobile browser), 8445 (handoff) already configured; never replace/reset |
| Photo provider | No local Ollama executable; no authorized runtime image adapter verified; existing assistant inference access is not automatically app backend authority |
| Browser test dependencies | No workspace top-level Node Playwright package or Python Playwright detected; image tooling PIL exists. Builder may add project-local test dependency |
| Project/archive | New workspace gym-together directory for reviewed prep only; existing workspace work-artifacts git repo clean before copies |

Candidate architecture is documented in IMPLEMENTATION-BRIEF.md, not deployed. Loopback port and isolated private HTTPS port must be checked immediately before binding. Private Tailscale route uses an unused port, keeps existing mappings unchanged, and requires both people's permitted network access. the second user's access is not known. Do not switch to public Funnel as a fallback.

## Build launch requirements after clarification

1. Resolve q_6acb201e919b7693a8 or receive explicit parent model tell; if a different model is named, honor that exact choice and verify available access rather than silently substitute.
2. Recheck first-party Max auth and sanitized provider override state. Avoid `--bare` (CLI help says it excludes OAuth). Do not read/copy raw credential stores.
3. Choose project-scoped persistent session ID; record requested model, exact command arguments, served model, effort and nonsecret billing evidence. Protect full logs outside deliverable commits. No fallback flag or API key path. Do not make account settings changes.
4. Supply implementation brief, nutrition method and acceptance checklist to genuine Claude CLI. Scope permissions/tools to project operations; no broad outside mutations, publication, spending or runtime provider enrollment.
5. Stream status and save session for continuation. Respect explicit quota reset; no rapid retry or paid fallback. Same session continues tested fixes.

## Evidence levels to maintain

Preparation and source review are complete when documents are checked, not when implementation passes. Model/auth preflight is not served-model proof. Unit/mock Web Push proves outbox logic, not real phone receipt. Private URL availability does not prove the second user can access it. Manual food logging is useful but does not satisfy a claim of working photo AI. Report each distinction directly.

## Technical primary sources checked

- [WebKit: Web Push for iOS/iPadOS Home Screen web apps](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/): iOS/iPadOS 16.4+ Home Screen apps can request Web Push permission after direct user interaction; installation and permission remain separate steps.
- [MDN: PushSubscription](https://developer.mozilla.org/en-US/docs/Web/API/PushSubscription): Push subscriptions require a secure context and carry endpoint/encryption information; never expose stored subscription secrets as public assets.
- [Google web.dev: Web Push protocol](https://web.dev/articles/push-notifications-web-push-protocol): 410 indicates expired subscription; distinguish terminal cleanup from retryable push failures.
- [Tailscale Serve reference](https://tailscale.com/docs/reference/tailscale-cli/serve): Serve shares a local service privately within the tailnet and supports an explicit HTTPS port. Private network availability is not permission for another person to access the tailnet. Never substitute public Funnel without authorization.

These establish implementation requirements, not tests of this not-yet-built product.
