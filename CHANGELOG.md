# Changelog

## 0.3.2 - 2026-12-09

### Compatibility (serve 0.1.15 → 0.1.18)

- serve 0.1.16+ queue protocol: the synchronous prompt route can now return HTTP 202 with a `receiptId` when the session is busy, instead of rejecting the turn. The bot tracks the receipt at `GET /session/:id/receipt/:receiptId`, treats `deliveryMessageID` as the assistant step that consumed the input, and only forwards a final reply that can be attributed to that delivery. Disconnecting the HTTP request leaves admitted work running on the server, so a timeout while waiting stops waiting without aborting a session that other clients may be using.
- Legacy serve 0.1.15 behaviour is preserved: a 409 `SessionBusyError` still aborts the stuck runner and retries once, with the session reserved across the abort and retry so no overlapping turn is submitted.
- HTTP statuses are recorded before error mapping (`ServerResponseError`), so an external 403 directory rejection is no longer mistaken for unknown admission, and a prompt is never resubmitted after an ambiguous failure.

### Features

- **Queued prompts.** A message sent to a busy session is acknowledged as queued, the Telegram long-poll keeps answering `/cancel` and permission callbacks while the turn runs in the background, and the receipt is tracked until the server reports an outcome and its settled reply can be attributed. When no attributable final reply exists, the bot tells the user to open the session in MiMo Code instead of guessing.
- **Unconfirmed-work protection.** If a turn times out before admission is confirmed, or its receipt is malformed, unknown, or disappears while the session still exists, the bot keeps the session protected (`detachedTurns`): sending, switching, deleting, or changing workdir is refused until `/cancel` aborts the whole session. A confirmed server-side deletion clears the protection. `/cancel` on an unconfirmed or vanished receipt aborts the session rather than reporting the task as finished.
- **Agent catalog validation.** `/use` now lists the agents the server actually offers and rejects an unavailable selection; `/compose` explains when the legacy Compose agent is absent (removed upstream in 0.1.16) and points to the `compose-next` skill via `/use build`. `/status` and help text match the live catalog.
- **Lifecycle hardening.** Managed-server readiness is verified against the spawned process, SSE reconnects when the workspace changes, and SIGTERM/SIGINT during startup shut the spawned server down instead of leaving an orphan or exiting silently.

### Fixes

- Rejected and invalid queued receipts are recovered from without resubmitting the prompt or losing the ability to cancel: the admission state stays "unknown" and cancellable until the server confirms an outcome.
- Workdir selection rechecks settled receipts instead of blocking forever on stale local state.

### Documentation

- Test target corrected to MiMo Code v0.1.18 (v0.1.15 remains supported for the busy-retry path); new queue and cancellation semantics documented in `README.md` and `docs/USAGE.md`, and the 0.1.16+ queue protocol recorded in `AGENTS.md`.

### Tests

- 306 tests pass (`bun run lint`, `bun run typecheck`, `bun test`), including durable queued-prompt coverage: receipt tracking, admission timeouts without aborting shared sessions, unconfirmed and invalid receipts, receipt disappearance, workdir-switch refusal, and cancellation of queued work.
- `tests/e2e-real.ts` gained live 0.1.18 receipt checks (202 admission, receipt outcome, delivery attribution) alongside the existing 0.1.15 protocol checks; live 0.1.15 and 0.1.18 each passed 11 protocol checks in PR #13 (online model calls skipped).
- Added a non-mutating `make ci` target (lint, typecheck, tests, temporary-directory build).

## 0.3.1 - 2026-10-06

### Compatibility (serve 0.1.10 → 0.1.15, re-verified against upstream `main`)

- Verified against a live serve 0.1.15 and the current upstream source: all endpoints the bot uses are unchanged; new protocol behaviours are handled (see fixes).
- 409 BusyError: serve >= 0.1.15 rejects a prompt on a busy session runner instead of queueing. The bot now aborts the stuck runner and retries once before surfacing a clear error.
- 403 directory guard: serve >= 0.1.15 rejects `?directory=` targets outside the server's working directory. External-server (`MIMO_API_URL`) mismatches now produce an explanatory error instead of a bare status code.
- Whitespace-only prompt responses: a failed run can answer 200 with keep-alive spaces (or nothing) while the cause travels via SSE `session.error` / `info.error`. The client no longer dies with a JSON parse error and always surfaces the actual cause.
- Work directories are resolved to their real path (`/tmp` → `/private/tmp` on macOS). The server keys sessions under the resolved path, so a symlinked `MIMO_WORK_DIR` previously made `/sessions` and `/status` report zero sessions.

### Features

- **Permission ask timeout.** Unanswered permission buttons no longer hang the run. The bot configures the server's `POST /permission/ask-timeout` endpoint (`MIMO_PERMISSION_ASK_TIMEOUT_MS`, default 120000ms; 0 disables), so an ask the user never taps is auto-rejected server-side and the model is told it was a safety timeout rather than an explicit denial. The policy is applied once per server instance and re-applied after a crash restart or `/workdir` switch (it is instance-scoped runtime state), without re-POSTing on transient reconnects that would clobber another client's setting. When the server resolves an ask the bot did not relay — or an abort drops it — the bot strips the dead Telegram buttons and sends an expiry notice. The ask-timeout configuration is skipped in `MIMO_SKIP_PERMISSIONS=true` mode.
- **Question-tool never-ask mode.** The bot also enables `POST /question/never-ask`, a defence-in-depth complement to the existing per-session `question: deny` rule: if the model still routes a decision through the question tool, the server resolves it headless with a directive telling the model to pick the best option itself. Applies regardless of the permission mode. Optional (`MIMO_QUESTION_NEVER_ASK`, default true).
- Both are best-effort: on a server without these endpoints the policy call warns and continues; the bot still starts and serves traffic.
- `/status` now reports the configured ask timeout alongside the permission mode.

### Documentation

- Version guidance corrected: 0.1.15 is the tested target. The bot's recovery paths (409 busy, whitespace-heartbeat responses, the directory guard) are 0.1.15 behaviours; on older servers the optional policy calls degrade with a warning instead of failing.
- A bare `mimo serve` no longer binds 4096 by default — the preference was removed upstream. Manual server instructions now require `--port`.
- New env vars documented in README, `.env.example`, and `docs/USAGE.md`.
- AGENTS.md records the verified facts and why the prompt path stays on the synchronous `/message` rather than switching to the new `prompt_async` (SSE completion is only published for the main agent, and `session.idle` is deprecated).

### Fixes

- `/delete` without arguments now falls back to the current session as documented (`ctx.match` is an empty string, not undefined, so the `??` fallback never fired).
- A run that completes totally silent (no content, no events — observed when a provider dies, e.g. the MiMo free-API sunset) now replies with a diagnostic instead of leaving the user with typing, then nothing.

### Tests

- 267 tests, including two end-to-end suites driven through the real createBot()/MimoClient stack against a protocol-faithful serve 0.1.15 stand-in (`src/testing/fake-mimo-serve.ts`): Telegram update → command routing → mimo call → reply for the session/chat/model/agent commands, permission button round-trips, server-side ask resolution (button-strip + expiry notice), abort/cancel dropping asks, policy application (ask timeout + never-ask) on connect, per-instance dedup, `/workdir` re-assertion against external servers, pre-0.1.15 degradation (missing endpoints), SSE reconnect, timeout disconnects, whitespace-heartbeat responses, real captured 0.1.15 event shapes.
- `bun tests/e2e-real.ts`: 12 checks against a live serve (health/semver, symlinked-workdir resolution, session lifecycle, 403 guard, 404 mapping, `POST/GET /permission/ask-timeout` body round-trip including `null`, `POST/GET /question/never-ask` round-trip, `applyServerPolicy` against the real server, SSE framing, prompt-failure surfacing; optional real-prompt check via `MIMO_TEST_MODEL`).

## 0.3.0 - 2026-08-07

### Breaking Changes

- Architecture migration: the bot no longer spawns a `mimo run` process per message. It now manages a persistent `mimo serve` subprocess and talks to it over HTTP + SSE. Sessions persist server-side (SQLite) and survive bot/server restarts.
- Removed CLI-only commands: `/models`, `/stats`, `/export`, `/providers` (no server API equivalent in the new architecture).
- `MIMO_API_URL` semantics changed: it now connects to an existing `mimo serve` instead of attaching `mimo run` to a remote server.

### Features

- Persistent `mimo serve` (managed subprocess): spawn, health-check, auto-restart on crash, graceful shutdown; `MIMO_SERVE_PORT` configures the port (default 4096).
- Interactive permission approval: permission requests arrive as Telegram inline buttons (✅ allow once / ⚡ always allow / ❌ reject) instead of being silently rejected or fully auto-approved; CSPRNG tokens with TTL cleanup.
- `/cancel` aborts via the server API with a race-window guard (a cancel landing during session creation is honoured instead of starting the task).
- `/workdir` switches restart the managed server; sessions persist across the switch.
- `/use` lists agents dynamically from the server; `/status` shows server URL, version, and permission mode.
- Model/provider errors (e.g. unsupported model, quota) are surfaced to the user instead of returning an empty reply.
- Stale session recovery handles both 404 responses and the serve < v0.1.10 200-with-empty-body response.
- `/new` and `/delete` tolerate already-deleted (stale) sessions.

### Fixes

- Prompt response parts are now the authoritative content source, with SSE-accumulated text as fallback — content is returned even without an SSE subscription.
- Fixed `/workdir` failure feedback (double callback answer swallowed the error alert).
- Permission tokens switched to CSPRNG; HTML-escaped permission strings; failed replies keep the button alive for retry.

### Tests

- 198 unit tests against a fake HTTP + SSE server (session CRUD, prompt params, SSE event conversion, stale-session recovery, timeouts, cancel races, permission routing).
- 13/13 integration tests against a real `mimo serve`, including a live model round-trip.
