# Agent Instructions: mimocode-telegram-bot

## Critical Gotchas

* **Bun sub-shell PATH:** Commands spawned by `bun run` do not inherit `~/.bun/bin` in PATH. Any script that calls `bun` internally fails with "bun: command not found".
  * **Affected:** `bun run test`, `bun run typecheck` (they spawn `bun` subprocesses).
  * **Safe:** `bun run lint`, `bun run lint:fix`, `bun run format` (call `biome` directly, no PATH workaround needed).
  * **Fix:** `export PATH="$HOME/.bun/bin:$PATH"` before affected commands.

* **Required env vars (bot refuses to start without them):**
  * `TELEGRAM_BOT_TOKEN` — from @BotFather.
  * `TELEGRAM_ALLOWED_USER_ID` — comma-separated numeric Telegram user IDs. Empty value is rejected at startup (security: prevents open proxy).
  * `MIMO_SKIP_PERMISSIONS` — defaults `false` (permission requests surface as Telegram inline buttons). `true`/`1` auto-approves everything (equivalent to `--dangerously-skip-permissions`). Dangerous on shared hosts.

* **Server model:** the bot spawns a managed `mimo serve` (port `MIMO_SERVE_PORT`, default 4096) and talks to it over HTTP + SSE. `MIMO_API_URL` switches to an externally managed server (no spawn). `/workdir` changes restart the managed server.

* **serve 0.1.15 protocol facts** (verified against a live server; encoded in the E2E suites):
  * A busy session runner answers 409 BusyError instead of queueing — `MimoClient` aborts and retries once.
  * A failed run can answer 200 with whitespace/empty body; the cause travels via SSE `session.error` or `info.error`. Never surface JSON parse errors.
  * `?directory=` outside the server cwd answers 403 `directory_not_allowed`.
  * The server resolves `?directory=` to its real path (`/tmp` → `/private/tmp` on macOS); `MimoServer` therefore sends `resolveRealPath(workdir)` — keep it that way or session listings silently come back empty.
  * Prompt responses stream keep-alive whitespace before the final JSON envelope; JSON.parse must tolerate surrounding whitespace.
  * `MimoClient` (re-)asserts instance-scoped runtime policy — `POST /permission/ask-timeout {ms}` and `POST /question/never-ask {enabled}` — once per server instance (deduped by url+workdir+generation), so it runs on first connect, after a managed crash restart, and on `/workdir` switch. Transient SSE reconnects to the SAME instance must NOT re-POST (that would silently revert ask-timeout changes made by another client, e.g. the TUI). The ask-timeout POST is skipped when `MIMO_SKIP_PERMISSIONS=true`; never-ask applies regardless (headless-safe: with no human in the loop the model should decide questions itself). Both are best-effort — warn, never throw; the bot must still start against servers without these endpoints.
  * Unanswered asks the bot forwarded are tracked (`pendingAsks`); `permission.replied` for a tracked ask means the SERVER resolved it (ask timeout or another client) → `onPermissionResolved` expires the Telegram buttons. Aborts/cancels drop asks WITHOUT publishing `permission.replied`, so `forgetPendingAsks` fires the same hook with `reply: "dropped"`. The notice must never claim "timed out" specifically — `permission.replied` carries no reason discriminator (an explicit reject from another client looks identical).
  * The prompt path stays on the synchronous `POST /session/:id/message`, **not** `prompt_async`. Completion over SSE is not dependable: `session.idle` is deprecated, and the idle/busy status is published for the main agent only (`run-state.ts`: actors do not emit it) — a run that hands off to a subagent never signals the end. The sync response parts are the authoritative content source, which also avoids `prompt_async`'s 20/min rate limit.

* **serve 0.1.16+ queue protocol:** The same synchronous prompt route can return HTTP 202 and a `receiptId` when the session is busy. Its `parts` can be the user's input. Check the outcome at `GET /session/:id/receipt/:receiptId`. `deliveryMessageID` identifies an assistant step that consumed the input and can precede the final answer. Disconnecting the HTTP request leaves admitted work running. The abort endpoint stops the whole session.

* **Bare `mimo serve` no longer defaults to port 4096** (upstream removed that preference; it binds an OS-assigned ephemeral port). The bot always passes `--port MIMO_SERVE_PORT`, so it is unaffected — but docs telling users to start a server manually must include `--port`.

* **Workspace root:** `MIMO_WORKDIR_ROOT` (defaults to `MIMO_WORK_DIR` or cwd) is the hard boundary for `/workdir` navigation and folder creation. All filesystem paths must stay inside it.

## Commands

```bash
# Needed for commands that invoke `bun` internally:
export PATH="$HOME/.bun/bin:$PATH"

bun test                        # all tests (unit + in-process E2E)
bun test src/bot.e2e.test.ts    # bot-layer E2E only
bun test src/mimo.e2e.test.ts   # client-layer protocol E2E only
bun run lint                    # biome check src/
bun run lint:fix                # auto-fix safe issues
bun run format                  # biome format write
export PATH="$HOME/.bun/bin:$PATH" && bun run typecheck
export PATH="$HOME/.bun/bin:$PATH" && bun run build
bun run dev                     # watch mode
```

> `biome` may be unavailable as a global binary; `bunx @biomejs/biome check src/ tests/` is the equivalent (config covers both dirs).

## Verification Order

Run in order, all must pass:

1. `bun run lint` (or `bunx @biomejs/biome check src/ tests/`)
2. `export PATH="$HOME/.bun/bin:$PATH" && bun run typecheck`
3. `export PATH="$HOME/.bun/bin:$PATH" && bun test`

## Test Layers

* `src/*.test.ts` — unit tests against `src/testing/fake-mimo-serve.ts`, a protocol-faithful serve 0.1.15 stand-in (session CRUD, prompt params, SSE conversion, 409/403 recovery, timeouts, cancel races, permission routing).
* `src/mimo.e2e.test.ts` — client-layer E2E over real HTTP/SSE: directory propagation, whitespace-heartbeat responses, SSE reconnect, timeout disconnects, real captured 0.1.15 event shapes.
* `src/bot.e2e.test.ts` — bot-layer E2E: real `createBot()` + grammy `bot.handleUpdate()` with only the Telegram API transport intercepted. Covers every command, the permission button round-trip, document fallback, silent-failure diagnostics.
* `tests/e2e-real.ts` — checks against a LIVE serve (see below).
* `tests/helpers` style shared fixtures live in `src/testing/` (tsconfig rootDir is `src`; test-only code there is never bundled into `dist/`).

## Real-Server E2E

```bash
# against an already-running serve:
MIMO_API_URL=http://127.0.0.1:4599 bun tests/e2e-real.ts

# or let the script spawn the CLI itself:
MIMO_CLI_PATH=/path/to/mimo bun tests/e2e-real.ts

# optional real model round-trip (needs working credentials):
MIMO_API_URL=http://127.0.0.1:4599 MIMO_TEST_MODEL=xiaomi/mimo-v2.6-flash bun tests/e2e-real.ts
```

Skips cleanly when no server is reachable. Most checks need no LLM credentials; auth/quota failures on the optional prompt check classify as environment skips.

## Architecture

* Single ESM package, entry point `src/index.ts`. No monorepo.
* The bot spawns a managed `mimo serve` subprocess (`src/mimo.ts` `MimoServer`) and talks to it over HTTP + SSE (`MimoClient`: session CRUD, prompts, permission replies). Run events are converted from server SSE events (`toRunEvent`) into the same shape the old `mimo run --format json` protocol used, so `src/bot.ts` formatting logic is shared with the pre-serve architecture. Session/model/agent mapping is in-memory `Map`s — the server owns persistence (SQLite).
* `dist/` is gitignored. Build before publishing: `bun run build`.
* `work/` is gitignored scratch space.
* `docs/USAGE.md` has the command reference and flow diagrams. `plans/` has historical design specs.
