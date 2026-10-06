// End-to-end tests against a REAL `mimo serve` (0.1.15 protocol).
//
//   # with a running serve (recommended):
//   MIMO_API_URL=http://127.0.0.1:4599 bun tests/e2e-real.ts
//
//   # or let the script spawn the CLI itself:
//   MIMO_CLI_PATH=/path/to/mimo bun tests/e2e-real.ts
//
// Skips cleanly when no server is reachable. Most checks need no LLM
// credentials; the optional real-prompt check classifies auth/quota
// rejections as environment skips instead of failures.
//
// The checks encode the wire behaviours verified against live 0.1.15:
// - /global/health answers { healthy: true, version }
// - instance routes reject a ?directory outside the server cwd with 403
//   directory_not_allowed
// - a failed prompt answers 200 with an empty/whitespace body while the
//   cause arrives via SSE session.error and/or info.error — the client must
//   surface the cause, never a JSON parse error
// - sessions are created listed and deleted server-side
import fs from "node:fs";
import type { Config } from "../src/config.js";
import {
  MimoClient,
  MimoServer,
  parseSse,
  SessionNotFoundError,
} from "../src/mimo.js";

const WORKDIR = process.env.MIMO_E2E_WORKDIR ?? "/tmp/mimo-e2e-workdir";
fs.mkdirSync(WORKDIR, { recursive: true });

const config: Config = {
  telegramToken: "test-token",
  allowedUserIds: ["111"],
  mimoWorkDir: WORKDIR,
  workdirRoot: WORKDIR,
  workdirBrowseEnabled: false,
  skipPermissions: true,
  servePort: Number(process.env.MIMO_SERVE_PORT ?? 4599),
  mimoCliPath: process.env.MIMO_CLI_PATH ?? "mimo",
  mimoApiUrl: process.env.MIMO_API_URL,
  runTimeoutMs: 90_000,
  permissionAskTimeoutMs: 0,
  questionNeverAsk: false,
  showText: "full",
  showReasoning: "off",
  showToolUse: "off",
  showStepStart: "off",
  showStepFinish: "off",
};

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.error(`  ✗ ${name}: ${(e as Error).message}`);
    failed++;
  }
}

/** Environment problems (expired credentials etc.) are skips, not failures. */
function isEnvironmentProblem(message: string): boolean {
  return /quota|billing|api key|unauthorized|invalid api|not found model|model not found|unsupported model|sign in|authenticat/i.test(
    message,
  );
}

console.log("Connecting to real mimo serve...");
const server = new MimoServer(config);
let client: MimoClient;
try {
  await server.start();
  client = new MimoClient(config, server);
} catch (err) {
  console.log(
    `\nSKIP: no mimo serve available (${(err as Error).message}).\n` +
      `Start one: MIMO_API_URL=http://127.0.0.1:4096 bun tests/e2e-real.ts\n` +
      `or install: npm i -g @mimo-ai/cli`,
  );
  process.exit(0);
}

const health = await server.health();
console.log(`    server version: ${health.version ?? "unknown"}`);
console.log(`    resolved workdir: ${server.workdir}`);

// Production topology: index.ts opens the event stream right after boot,
// and prompt failures (200 + empty/whitespace body) report their cause only
// through SSE session.error — without it, failures look like successes.
client.startEvents().catch(() => {});

const semverAtLeast = (version: string, want: [number, number, number]) => {
  const got = version.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((got[i] ?? 0) !== want[i]) return (got[i] ?? 0) > want[i];
  }
  return true;
};

await check("health reports ok with a sane version", async () => {
  if (!health.ok) throw new Error("health not ok");
  if (!health.version || !/^\d+\.\d+\.\d+/.test(health.version)) {
    throw new Error(`unexpected version shape: ${health.version}`);
  }
  if (!semverAtLeast(health.version, [0, 1, 10])) {
    throw new Error(`serve too old: ${health.version}`);
  }
});

await check("workdir is resolved to its real path (symlink-safe)", () => {
  if (
    server.workdir.includes("/tmp/") &&
    !server.workdir.startsWith("/private/")
  ) {
    // On macOS /tmp is a symlink; the real server resolves it. If our
    // client still sends the symlink form, listings come back empty.
    throw new Error(`workdir not resolved: ${server.workdir}`);
  }
});

await check(
  "listAgents returns primary agents and hides subagents",
  async () => {
    const agents = await client.listAgents();
    if (!agents.includes("build")) {
      throw new Error(`build missing, got: ${agents.join(", ")}`);
    }
    if (agents.includes("explorer")) {
      throw new Error("subagent leaked into primary list");
    }
  },
);

await check("session create → listed → deleted → gone", async () => {
  const id = await client.createSession("e2e-real lifecycle");
  if (!id.startsWith("ses_")) throw new Error(`unexpected id shape: ${id}`);
  let list = await client.listSessions();
  if (!list.some((s) => s.id === id)) throw new Error("session not listed");
  await client.deleteSession(id);
  list = await client.listSessions();
  if (list.some((s) => s.id === id)) throw new Error("session still listed");
});

await check(
  "deleting a missing session surfaces SessionNotFoundError",
  async () => {
    try {
      await client.deleteSession("ses_definitely_missing_zzz");
    } catch (err) {
      if (err instanceof SessionNotFoundError) return;
      throw new Error(`wrong error type: ${(err as Error).message}`);
    }
    throw new Error("expected SessionNotFoundError");
  },
);

await check(
  "403 directory guard rejects a foreign workdir with a clear error",
  async () => {
    const foreignServer = new MimoServer({
      ...config,
      mimoWorkDir: "/definitely/outside/serve/cwd",
      mimoApiUrl: server.url,
    });
    const foreignClient = new MimoClient(config, foreignServer);
    try {
      await foreignClient.listSessions();
    } catch (err) {
      const message = (err as Error).message;
      if (
        message.includes("Unexpected end of JSON input") ||
        message.includes("JSON")
      ) {
        throw new Error(`JSON parse error leaked to the surface: ${message}`);
      }
      if (!/403/.test(message)) {
        throw new Error(`expected a 403-derived error, got: ${message}`);
      }
      return;
    }
    throw new Error("expected the foreign directory to be rejected");
  },
);

await check(
  "a prompt for an unknown model fails with the server's cause (no JSON parse errors)",
  async () => {
    try {
      await client.sendMessage("e2e-real-bad-model", "hi", {
        model: "definitely/not-a-model",
      });
      throw new Error("prompt unexpectedly succeeded");
    } catch (err) {
      const message = (err as Error).message;
      if (/JSON|Unexpected end/i.test(message)) {
        throw new Error(`JSON parse error leaked to the surface: ${message}`);
      }
      if (!isEnvironmentProblem(message) && !/model/i.test(message)) {
        throw new Error(`unclear failure: ${message}`);
      }
      console.log(`    cause surfaced: ${message.slice(0, 80)}`);
    }
  },
);

await check(
  "permission ask-timeout round-trips the exact body shape",
  async () => {
    // The bot POSTs {ms: number|null}; the route validator is
    // z.number().int().positive().nullable(). A shape drift would 400 here.
    const set = await fetch(
      `${server.url}/permission/ask-timeout?directory=${encodeURIComponent(WORKDIR)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ms: 240_000 }),
      },
    );
    if (!set.ok) {
      throw new Error(
        `POST ask-timeout ${set.status}: ${(await set.text()).slice(0, 120)}`,
      );
    }
    if ((await set.json()) !== 240_000) {
      throw new Error("POST did not echo the updated value");
    }
    const get = await fetch(
      `${server.url}/permission/ask-timeout?directory=${encodeURIComponent(WORKDIR)}`,
    );
    if ((await get.json()) !== 240_000) {
      throw new Error("GET did not read back the POSTed value");
    }
    // null disables the timeout — the path MIMO_PERMISSION_ASK_TIMEOUT_MS=0
    // takes. Must be accepted, not coerced.
    const disable = await fetch(
      `${server.url}/permission/ask-timeout?directory=${encodeURIComponent(WORKDIR)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ms: null }),
      },
    );
    if (!disable.ok) {
      throw new Error(`POST null rejected: ${disable.status}`);
    }
    if ((await disable.json()) !== null) {
      throw new Error("disabling did not return null");
    }
  },
);

await check("question never-ask round-trips the exact body shape", async () => {
  const set = await fetch(
    `${server.url}/question/never-ask?directory=${encodeURIComponent(WORKDIR)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    },
  );
  if (!set.ok) {
    throw new Error(
      `POST never-ask ${set.status}: ${(await set.text()).slice(0, 120)}`,
    );
  }
  if ((await set.json()) !== true) throw new Error("POST did not echo true");
  const get = await fetch(
    `${server.url}/question/never-ask?directory=${encodeURIComponent(WORKDIR)}`,
  );
  if ((await get.json()) !== true) throw new Error("GET did not read true");
  // Leave it off — matches this bot's per-session `question: deny` posture;
  // the production call re-enables it at connect time.
  await fetch(
    `${server.url}/question/never-ask?directory=${encodeURIComponent(WORKDIR)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    },
  );
});

await check("applyServerPolicy runs against the live server", async () => {
  const policyClient = new MimoClient(
    {
      ...config,
      // The policy client must behave like the interactive bot: the
      // ask-timeout call is skipped when permissions are auto-approved.
      skipPermissions: false,
      permissionAskTimeoutMs: 90_000,
      questionNeverAsk: true,
    },
    server,
  );
  await policyClient.applyServerPolicy();
  const probe = await fetch(
    `${server.url}/permission/ask-timeout?directory=${encodeURIComponent(WORKDIR)}`,
  );
  if ((await probe.json()) !== 90_000) {
    throw new Error("applyServerPolicy did not set the ask timeout");
  }
  const never = await fetch(
    `${server.url}/question/never-ask?directory=${encodeURIComponent(WORKDIR)}`,
  );
  if ((await never.json()) !== true) {
    throw new Error("applyServerPolicy did not enable never-ask");
  }
  // Restore both to defaults for any later checks / shared dev servers.
  await fetch(
    `${server.url}/permission/ask-timeout?directory=${encodeURIComponent(WORKDIR)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ms: null }),
    },
  );
  await fetch(
    `${server.url}/question/never-ask?directory=${encodeURIComponent(WORKDIR)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    },
  );
});

await check("SSE frames arrive as parseable data: events", async () => {
  const controller = new AbortController();
  const res = await fetch(
    `${server.url}/event?directory=${encodeURIComponent(WORKDIR)}`,
    {
      signal: controller.signal,
    },
  );
  if (!res.ok || !res.body)
    throw new Error(`event stream status ${res.status}`);
  const types: string[] = [];
  const deadline = Date.now() + 5000;
  try {
    for await (const event of parseSse(res.body)) {
      types.push(String(event.type ?? ""));
      // Every data frame must be valid JSON — parseSse guarantees that; a
      // raw frame sanity check would be redundant. Stop early.
      if (types.length >= 3) break;
      if (Date.now() > deadline) break;
    }
  } finally {
    controller.abort();
  }
  if (types.length === 0) throw new Error("no events within 5s");
  console.log(`    first events: ${types.slice(0, 3).join(", ")}`);
});

// Real-prompt check — needs working provider credentials.
if (process.env.MIMO_SKIP_REAL_PROMPT !== "1") {
  const testModel = process.env.MIMO_TEST_MODEL ?? "";
  await check(
    "a real prompt returns content and binds the session",
    async () => {
      if (!testModel) {
        console.log(
          "    (skipped: set MIMO_TEST_MODEL=provider/model to enable)",
        );
        return;
      }
      const chat = "e2e-real-prompt";
      try {
        const result = await client.sendMessage(
          chat,
          "Reply with exactly: PONG",
          {
            model: testModel,
          },
        );
        if (!result.content) throw new Error("empty content");
        console.log(
          `    content: ${result.content.slice(0, 40).replace(/\n/g, " ")}`,
        );
        const list = await client.listSessions();
        if (result.sessionId && !list.some((s) => s.id === result.sessionId)) {
          throw new Error("run session missing from server store");
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (isEnvironmentProblem(message)) {
          console.log(`    (environment skip: ${message.slice(0, 80)})`);
          return;
        }
        throw err;
      }
    },
  );
}

await client.stopEvents();
await server.stop();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
