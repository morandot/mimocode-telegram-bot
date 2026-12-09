import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Config } from "./config.js";
import {
  eventSessionId,
  MimoClient,
  MimoServer,
  parseModel,
  parseSse,
  resolveRealPath,
  SessionNotFoundError,
  toRunEvent,
} from "./mimo.js";
import { FakeMimoServe as FakeMimoServer } from "./testing/fake-mimo-serve.js";

const baseConfig: Config = {
  telegramToken: "test-token",
  allowedUserIds: ["111"],
  mimoWorkDir: "/tmp",
  workdirRoot: "/tmp",
  workdirBrowseEnabled: false,
  skipPermissions: false,
  servePort: 4096,
  mimoCliPath: "mimo",
  runTimeoutMs: 0,
  permissionAskTimeoutMs: 0,
  questionNeverAsk: false,
  showText: "full",
  showReasoning: "off",
  showToolUse: "off",
  showStepStart: "off",
  showStepFinish: "off",
};

async function waitFor(
  condition: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

let fake: FakeMimoServer | undefined;

function makeClient(
  config: Config,
  port: number,
): { server: MimoServer; client: MimoClient } {
  const server = new MimoServer({ ...config, servePort: port });
  const client = new MimoClient({ ...config, servePort: port }, server);
  return { server, client };
}

beforeEach(async () => {
  // The server resolves the workdir the same way, so the fake must expect
  // the resolved form (e.g. /tmp → /private/tmp on macOS).
  fake = new FakeMimoServer(resolveRealPath(baseConfig.mimoWorkDir));
  const port = await fake.listen();
  fake.port = port;
});

afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

/** Non-null accessor for the per-test fake server. */
function f(): FakeMimoServer {
  if (fake === undefined) throw new Error("fake server not initialized");
  return fake;
}

// ── parseModel ────────────────────────────────────────

describe("parseModel", () => {
  it("splits provider/model", () => {
    expect(parseModel("deepseek/deepseek-v4")).toEqual({
      providerID: "deepseek",
      modelID: "deepseek-v4",
    });
  });

  it("keeps the whole string when no slash", () => {
    expect(parseModel("mimo-auto")).toEqual({
      providerID: "mimo-auto",
      modelID: "mimo-auto",
    });
  });
});

// ── toRunEvent ────────────────────────────────────────

describe("toRunEvent", () => {
  const part = (overrides: Record<string, unknown>) => ({
    sessionID: "sess-1",
    ...overrides,
  });

  it("maps completed tool parts to tool_use", () => {
    const event = {
      type: "message.part.updated",
      properties: {
        part: part({
          type: "tool",
          tool: "bash",
          state: { status: "completed", output: "ok" },
        }),
      },
    };
    expect(toRunEvent(event)?.type).toBe("tool_use");
    expect(toRunEvent(event)?.part).toEqual(event.properties.part);
  });

  it("maps errored tool parts to tool_use with error", () => {
    const event = {
      type: "message.part.updated",
      properties: {
        part: part({
          type: "tool",
          tool: "bash",
          state: { status: "error", error: "boom" },
        }),
      },
    };
    expect(toRunEvent(event)?.type).toBe("tool_use");
  });

  it("ignores running tool parts", () => {
    const event = {
      type: "message.part.updated",
      properties: {
        part: part({
          type: "tool",
          tool: "bash",
          state: { status: "running" },
        }),
      },
    };
    expect(toRunEvent(event)).toBeUndefined();
  });

  it("maps step-start and step-finish", () => {
    expect(
      toRunEvent({
        type: "message.part.updated",
        properties: { part: part({ type: "step-start" }) },
      })?.type,
    ).toBe("step_start");
    expect(
      toRunEvent({
        type: "message.part.updated",
        properties: {
          part: part({ type: "step-finish", tokens: { total: 1 } }),
        },
      })?.type,
    ).toBe("step_finish");
  });

  it("maps finished text parts, ignores streaming ones", () => {
    const done = {
      type: "message.part.updated",
      properties: {
        part: part({ type: "text", text: "hi", time: { end: 5 } }),
      },
    };
    expect(toRunEvent(done)?.type).toBe("text");
    const streaming = {
      type: "message.part.updated",
      properties: { part: part({ type: "text", text: "hi" }) },
    };
    expect(toRunEvent(streaming)).toBeUndefined();
  });

  it("maps finished reasoning parts", () => {
    const event = {
      type: "message.part.updated",
      properties: {
        part: part({ type: "reasoning", text: "hmm", time: { end: 5 } }),
      },
    };
    expect(toRunEvent(event)?.type).toBe("reasoning");
  });

  it("maps session.error to error", () => {
    const event = {
      type: "session.error",
      properties: {
        sessionID: "sess-1",
        error: { name: "Error", data: { message: "provider 400" } },
      },
    };
    const converted = toRunEvent(event);
    expect(converted?.type).toBe("error");
    expect(converted?.sessionID).toBe("sess-1");
    expect(converted?.error).toEqual(event.properties.error);
  });

  it("returns undefined for unrelated events", () => {
    expect(
      toRunEvent({ type: "message.updated", properties: { info: {} } }),
    ).toBeUndefined();
    expect(
      toRunEvent({ type: "permission.asked", properties: {} }),
    ).toBeUndefined();
  });
});

// ── eventSessionId ────────────────────────────────────

describe("eventSessionId", () => {
  it("reads sessionID from properties", () => {
    expect(eventSessionId({ type: "x", properties: { sessionID: "s1" } })).toBe(
      "s1",
    );
  });

  it("reads sessionID from the part", () => {
    expect(
      eventSessionId({ type: "x", properties: { part: { sessionID: "s2" } } }),
    ).toBe("s2");
  });

  it("reads sessionID from info", () => {
    expect(
      eventSessionId({ type: "x", properties: { info: { sessionID: "s3" } } }),
    ).toBe("s3");
  });

  it("returns undefined when absent", () => {
    expect(eventSessionId({ type: "x", properties: {} })).toBeUndefined();
  });
});

// ── parseSse ──────────────────────────────────────────

describe("parseSse", () => {
  async function collect(
    chunks: string[],
  ): Promise<Array<Record<string, unknown>>> {
    const events: Array<Record<string, unknown>> = [];
    const stream = (async function* () {
      for (const chunk of chunks) yield new TextEncoder().encode(chunk);
    })();
    for await (const event of parseSse(stream)) events.push(event);
    return events;
  }

  it("parses data frames split across chunks", async () => {
    const events = await collect(['data: {"a":', '1}\n\ndata: {"b":2}\n\n']);
    expect(events).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("handles a trailing frame without newline", async () => {
    const events = await collect(['data: {"a":1}\n\ndata: {"b":2}']);
    expect(events).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("ignores non-JSON data lines", async () => {
    const events = await collect(['data: not-json\n\ndata: {"a":1}\n\n']);
    expect(events).toEqual([{ a: 1 }]);
  });

  it("joins multi-line data fields", async () => {
    const events = await collect(['data: {"a":1,\ndata: "b":2}\n\n']);
    expect(events).toEqual([{ a: 1, b: 2 }]);
  });
});

// ── MimoServer (no spawn) ─────────────────────────────

describe("MimoServer", () => {
  it("is managed and uses the configured port by default", () => {
    const server = new MimoServer(baseConfig);
    expect(server.isManaged).toBe(true);
    expect(server.url).toBe("http://127.0.0.1:4096");
  });

  it("connects to an external server when MIMO_API_URL is set", () => {
    const config: Config = {
      ...baseConfig,
      mimoApiUrl: "http://127.0.0.1:9999",
    };
    const server = new MimoServer(config);
    expect(server.isManaged).toBe(false);
    expect(server.url).toBe("http://127.0.0.1:9999");
  });

  it("does not claim ownership of a server already listening on the managed port", async () => {
    const server = new MimoServer({ ...baseConfig, servePort: f().port });
    await expect(server.start()).rejects.toThrow("Use MIMO_API_URL");
    expect(server.serverGeneration).toBe(0);
    expect((await server.health()).ok).toBe(true);
  });

  it("rejects another process's health response after the managed child exits", async () => {
    f().unavailableHealthChecks = 1;
    const server = new MimoServer({
      ...baseConfig,
      mimoCliPath: "false",
      mimoWorkDir: process.cwd(),
      servePort: f().port,
    });
    try {
      await expect(server.start()).rejects.toThrow(
        "exited before becoming ready",
      );
      expect((await server.health()).ok).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("exposes the work directory", () => {
    const server = new MimoServer(baseConfig);
    server.workdir = "/srv/project";
    expect(server.workdir).toBe("/srv/project");
  });

  it("health probes the server", async () => {
    const port = f().port;
    const server = new MimoServer({ ...baseConfig, servePort: port });
    const health = await server.health();
    expect(health.ok).toBe(true);
    expect(health.version).toBe("0.1.15");
  });
});

// ── MimoClient: session & command API ─────────────────

describe("MimoClient session API", () => {
  it("sets and gets per-chat sessions", () => {
    const { client } = makeClient(baseConfig, f().port);
    client.setSession("chat1", "sess-x");
    expect(client.getSessionId("chat1")).toBe("sess-x");
    expect(client.getChatIdForSession("sess-x")).toBe("chat1");
    client.clearSession("chat1");
    expect(client.getSessionId("chat1")).toBeUndefined();
    expect(client.getChatIdForSession("sess-x")).toBeUndefined();
  });

  it("lists sessions with resolved timestamps", async () => {
    const { client } = makeClient(baseConfig, f().port);
    f().sessions.set("sess-a", { title: "Alpha" });
    const sessions = await client.listSessions();
    expect(sessions).toEqual([{ id: "sess-a", title: "Alpha", updated: 2 }]);
  });

  it("deletes a session", async () => {
    const { client } = makeClient(baseConfig, f().port);
    await client.deleteSession("sess-a");
    expect(f().deleted).toContain("sess-a");
  });

  it("lists primary agents only", async () => {
    const { client } = makeClient(baseConfig, f().port);
    // build/plan/compose are "primary", general is "all", explorer is a
    // "subagent" — only the first group is user-selectable.
    expect(await client.listAgents()).toEqual([
      "build",
      "plan",
      "compose",
      "general",
    ]);
  });

  it("replies to a permission request", async () => {
    const { client } = makeClient(baseConfig, f().port);
    await client.replyPermission("perm-1", "always");
    expect(f().permissionReplies).toEqual([{ id: "perm-1", reply: "always" }]);
  });

  it("pings via health and caches the version", async () => {
    const { client } = makeClient(baseConfig, f().port);
    expect(await client.ping()).toBe(true);
    expect(await client.getVersion()).toBe("0.1.15");
  });
});

// ── MimoClient: sendMessage ───────────────────────────

describe("MimoClient.sendMessage", () => {
  it("creates a session, prompts, and returns content from the response parts", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.startEvents().catch(() => {});
    f().responseParts = [{ type: "text", text: "hello" }];
    const run = client.sendMessage("chat1", "hello there", {
      model: "deepseek/deepseek-v4",
      agent: "build",
    });

    await waitFor(() => f().promptBodies.length > 0);
    const body = f().promptBodies[0];
    expect(body.parts).toEqual([{ type: "text", text: "hello there" }]);
    expect(body.model).toEqual({
      providerID: "deepseek",
      modelID: "deepseek-v4",
    });
    expect(body.agent).toBe("build");

    const sessionId = f().sessions.keys().next().value as string;
    // SSE pushes the same text; the response parts must win and not be
    // double-counted.
    f().pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "text",
          text: "hello",
          time: { end: 1 },
        },
      },
    });

    const result = await run;
    expect(result.content).toBe("hello");
    expect(result.sessionId).toBe(sessionId);
    expect(client.getSessionId("chat1")).toBe(sessionId);
    await client.stopEvents();
  });

  it("falls back to SSE-accumulated text when the response omits parts", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.startEvents().catch(() => {});
    const run = client.sendMessage("chat1", "hi");
    await waitFor(() => f().promptBodies.length > 0);
    const sessionId = f().sessions.keys().next().value as string;
    f().pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "text",
          text: "hel",
          time: { end: 1 },
        },
      },
    });
    f().pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "text",
          text: "lo",
          time: { end: 2 },
        },
      },
    });

    const result = await run;
    expect(result.content).toBe("hello");
    await client.stopEvents();
  });

  it("reuses the bound session for subsequent messages", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.setSession("chat1", "sess-existing");
    const run = client.sendMessage("chat1", "again");
    await waitFor(() => f().promptBodies.length > 0);
    const created = f().sessions.size;
    expect(created).toBe(0);
    expect(f().promptBodies[0].parts).toEqual([
      { type: "text", text: "again" },
    ]);
    await client.stopEvents();
    // The prompt promise is still pending; abort so the test can exit.
    await client.abort("chat1");
    await run.catch(() => {});
  });

  it("forwards run events to opts.onEvent", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.startEvents().catch(() => {});
    const seen: Array<Record<string, unknown>> = [];
    const run = client.sendMessage("chat1", "hi", {
      onEvent: (event) => seen.push(event),
    });
    await waitFor(() => f().promptBodies.length > 0);
    const sessionId = f().sessions.keys().next().value as string;
    f().pushEvent({
      type: "message.part.updated",
      properties: { part: { sessionID: sessionId, type: "step-start" } },
    });
    f().pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "text",
          text: "ok",
          time: { end: 1 },
        },
      },
    });
    await run;
    expect(seen.map((e) => e.type)).toEqual(["step_start", "text"]);
    await client.stopEvents();
  });

  it("retries with a fresh session when the bound session 404s", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.setSession("chat1", "sess-stale");
    f().messageBehavior = "404";
    const run = client.sendMessage("chat1", "retry me").catch(() => undefined);
    await waitFor(() => f().promptBodies.length >= 2);
    const createdIds = [...f().sessions.keys()];
    expect(createdIds).toHaveLength(1);
    expect(client.getSessionId("chat1")).toBe(createdIds[0]);
    await run;
  });

  it("recovers a stale session that answers 200 with an empty body", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.setSession("chat1", "sess-stale");
    f().messageBehavior = "stale-200";
    const run = client.sendMessage("chat1", "retry me").catch(() => undefined);
    await waitFor(() => f().promptBodies.length >= 2);
    const createdIds = [...f().sessions.keys()];
    expect(createdIds).toHaveLength(1);
    expect(client.getSessionId("chat1")).toBe(createdIds[0]);
    await run;
  });

  it("aborts the stuck runner and retries when the session answers 409", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.setSession("chat1", "sess-busy");
    f().messageBehavior = "409-then-resolve";
    f().responseParts = [{ type: "text", text: "recovered" }];
    const run = client.sendMessage("chat1", "go");
    await waitFor(() => f().promptBodies.length >= 2);
    expect(f().aborted).toEqual(["sess-busy"]);
    expect(await run).toMatchObject({ content: "recovered" });
    // The busy session stays bound — the retry reused it instead of
    // creating a fresh one.
    expect(client.getSessionId("chat1")).toBe("sess-busy");
  });

  it("propagates SessionBusyError when the session stays busy", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.setSession("chat1", "sess-busy");
    f().messageBehavior = "409";
    await expect(client.sendMessage("chat1", "go")).rejects.toThrow(
      /Session busy/,
    );
    expect(f().aborted).toEqual(["sess-busy"]);
    expect(f().promptBodies.length).toBe(2);
  });

  it("throws the response info.error when the run yields no content", async () => {
    const { client } = makeClient(baseConfig, f().port);
    f().messageBehavior = "model-error";
    await expect(client.sendMessage("chat1", "hi")).rejects.toThrow(
      /Unsupported model mimo-auto/,
    );
  });

  it("throws the server error message when the run yields no content", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.startEvents().catch(() => {});
    const run = client.sendMessage("chat1", "hi");
    await waitFor(() => f().promptBodies.length > 0);
    const sessionId = f().sessions.keys().next().value as string;
    f().pushEvent({
      type: "session.error",
      properties: {
        sessionID: sessionId,
        error: {
          name: "Error",
          data: { message: "Unsupported model mimo-auto" },
        },
      },
    });
    await expect(run).rejects.toThrow(/Unsupported model mimo-auto/);
    await client.stopEvents();
  });

  it("returns content even when a session.error arrived", async () => {
    const { client } = makeClient(baseConfig, f().port);
    client.startEvents().catch(() => {});
    const run = client.sendMessage("chat1", "hi");
    await waitFor(() => f().promptBodies.length > 0);
    const sessionId = f().sessions.keys().next().value as string;
    f().pushEvent({
      type: "session.error",
      properties: {
        sessionID: sessionId,
        error: { name: "Error", data: { message: "partial failure" } },
      },
    });
    f().pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "text",
          text: "ok",
          time: { end: 1 },
        },
      },
    });
    const result = await run;
    expect(result.content).toBe("ok");
    await client.stopEvents();
  });

  it("rejects with a timeout and aborts the session", async () => {
    const config: Config = { ...baseConfig, runTimeoutMs: 150 };
    const { client } = makeClient(config, f().port);
    f().messageBehavior = "hang";
    await expect(client.sendMessage("chat1", "stall")).rejects.toThrow(
      /timed out after 150ms/,
    );
    await waitFor(() => f().aborted.length > 0);
    expect(f().aborted).toHaveLength(1);
    expect(await client.abort("chat1")).toBe(false);
  });

  it("honours a /cancel that lands before the run is registered", async () => {
    // Delays session creation so the cancel can slip in between the message
    // send and the run registration.
    f().createDelayMs = 100;
    const { client } = makeClient(baseConfig, f().port);
    const run = client.sendMessage("chat1", "hi").catch((err) => {
      if (err instanceof Error && err.message === "Task cancelled")
        return "cancelled";
      throw err;
    });
    await waitFor(() => f().sessionCreates > 0);
    expect(await client.abort("chat1")).toBe(true);
    await expect(run).resolves.toBe("cancelled");
  });
});

// ── MimoClient: permission routing ────────────────────

describe("MimoClient permission routing", () => {
  it("asks the user via onPermissionRequest when skipPermissions is false", async () => {
    const { client } = makeClient(baseConfig, f().port);
    const requests: unknown[] = [];
    client.onPermissionRequest = (request) => requests.push(request);
    client.startEvents().catch(() => {});
    await waitFor(() => f().sseConnections > 0);

    f().pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-9",
        permission: "bash",
        patterns: ["npm install"],
        sessionID: "sess-1",
      },
    });
    await waitFor(() => requests.length > 0);
    expect(requests[0]).toEqual({
      requestId: "perm-9",
      permission: "bash",
      patterns: ["npm install"],
      sessionId: "sess-1",
    });
    await client.stopEvents();
  });

  it("auto-approves when skipPermissions is true", async () => {
    const config: Config = { ...baseConfig, skipPermissions: true };
    const { client } = makeClient(config, f().port);
    client.startEvents().catch(() => {});
    await waitFor(() => f().sseConnections > 0);

    f().pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-9",
        permission: "bash",
        patterns: ["*"],
        sessionID: "sess-1",
      },
    });
    await waitFor(() => f().permissionReplies.length > 0);
    expect(f().permissionReplies).toEqual([{ id: "perm-9", reply: "once" }]);
    await client.stopEvents();
  });

  it("notifies onPermissionResolved when the server answers an ask the bot did not", async () => {
    const { client } = makeClient(baseConfig, f().port);
    const asked: unknown[] = [];
    client.onPermissionRequest = (r) => asked.push(r);
    const resolved: unknown[] = [];
    client.onPermissionResolved = (r) => resolved.push(r);
    client.startEvents().catch(() => {});
    await waitFor(() => f().sseConnections > 0);

    f().pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-10",
        permission: "bash",
        patterns: ["rm -rf"],
        sessionID: "sess-1",
      },
    });
    // The callback fires after the ask is registered, so it is the signal.
    await waitFor(() => asked.length > 0);

    // The ask-timeout auto-reject publishes permission.replied with no bot
    // involvement — the bot must learn so it can expire its buttons.
    f().pushEvent({
      type: "permission.replied",
      properties: {
        sessionID: "sess-1",
        requestID: "perm-10",
        reply: "reject",
      },
    });
    await waitFor(() => resolved.length > 0);
    expect(resolved[0]).toEqual({
      requestId: "perm-10",
      sessionId: "sess-1",
      reply: "reject",
    });

    // A replied event for an unknown request (bot already answered it, or a
    // decision about a session the bot never asked about) stays silent.
    f().pushEvent({
      type: "permission.replied",
      properties: {
        sessionID: "sess-1",
        requestID: "perm-unknown",
        reply: "once",
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(resolved.length).toBe(1);
    await client.stopEvents();
  });

  it("bot replies do not trigger onPermissionResolved", async () => {
    const { client } = makeClient(baseConfig, f().port);
    const asked: unknown[] = [];
    client.onPermissionRequest = (r) => asked.push(r);
    const resolved: unknown[] = [];
    client.onPermissionResolved = (r) => resolved.push(r);
    client.startEvents().catch(() => {});
    await waitFor(() => f().sseConnections > 0);

    f().pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-11",
        permission: "edit",
        patterns: ["*"],
        sessionID: "sess-1",
      },
    });
    await waitFor(() => asked.length > 0);
    await client.replyPermission("perm-11", "once");
    // Real serve echoes permission.replied for relayed replies too.
    f().pushEvent({
      type: "permission.replied",
      properties: { sessionID: "sess-1", requestID: "perm-11", reply: "once" },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(resolved).toEqual([]);
    await client.stopEvents();
  });

  it("keeps tracking the ask when the bot's reply call fails", async () => {
    const { client } = makeClient(baseConfig, f().port);
    const asked: unknown[] = [];
    client.onPermissionRequest = (r) => asked.push(r);
    const resolved: unknown[] = [];
    client.onPermissionResolved = (r) => resolved.push(r);
    client.startEvents().catch(() => {});
    await waitFor(() => f().sseConnections > 0);

    f().pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-12",
        permission: "bash",
        patterns: ["*"],
        sessionID: "sess-1",
      },
    });
    await waitFor(() => asked.length > 0);

    // The fake validates the reply literal and 400s an invalid one — a
    // transport-level failure must not silently drop the tracked ask.
    await expect(
      client.replyPermission("perm-12", "bogus" as never),
    ).rejects.toThrow();

    // A later server-side resolution is still noticed.
    f().pushEvent({
      type: "permission.replied",
      properties: {
        sessionID: "sess-1",
        requestID: "perm-12",
        reply: "reject",
      },
    });
    await waitFor(() => resolved.length > 0);
    expect(resolved[0]).toEqual({
      requestId: "perm-12",
      sessionId: "sess-1",
      reply: "reject",
    });
    await client.stopEvents();
  });
});

// ── server policy (ask timeout + never-ask) ───────────

describe("MimoClient.applyServerPolicy", () => {
  it("sets the ask timeout and never-ask on the server", async () => {
    const config: Config = {
      ...baseConfig,
      permissionAskTimeoutMs: 60_000,
      questionNeverAsk: true,
    };
    const { client } = makeClient(config, f().port);
    await client.applyServerPolicy();
    expect(f().askTimeouts).toEqual([60_000]);
    expect(f().neverAsk).toEqual([{ enabled: true }]);
  });

  it("sends null to disable the ask timeout when configured 0", async () => {
    const config: Config = { ...baseConfig, permissionAskTimeoutMs: 0 };
    const { client } = makeClient(config, f().port);
    await client.applyServerPolicy();
    expect(f().askTimeouts).toEqual([null]);
  });

  it("skips the ask timeout in skipPermissions mode and never-ask when disabled", async () => {
    const config: Config = {
      ...baseConfig,
      skipPermissions: true,
      permissionAskTimeoutMs: 60_000,
      questionNeverAsk: false,
    };
    const { client } = makeClient(config, f().port);
    await client.applyServerPolicy();
    expect(f().askTimeouts).toEqual([]);
    expect(f().neverAsk).toEqual([]);
  });

  it("survives servers without the policy endpoints (pre 0.1.15)", async () => {
    // A server without the routes answers 404; request() maps 404 to
    // SessionNotFoundError — applyServerPolicy must swallow it and keep
    // going, never reject.
    f().supportsPolicyEndpoints = false;
    const { client } = makeClient(
      {
        ...baseConfig,
        permissionAskTimeoutMs: 60_000,
        questionNeverAsk: true,
      },
      f().port,
    );
    await expect(client.applyServerPolicy()).resolves.toBeUndefined();
    expect(f().askTimeouts).toEqual([]);
    expect(f().neverAsk).toEqual([]);
  });

  it("reconnects SSE and reasserts policy when switching an external workspace", async () => {
    const externalServer = new MimoServer({
      ...baseConfig,
      servePort: f().port,
      mimoApiUrl: `http://127.0.0.1:${f().port}`,
    });
    const config: Config = {
      ...baseConfig,
      permissionAskTimeoutMs: 45_000,
      questionNeverAsk: true,
    };
    const externalClient = new MimoClient(config, externalServer);
    // The fake enforces its expected directory; relax it so the switch to
    // an arbitrary workdir still records the policy POSTs.
    f().enforceDirectory = false;
    void externalClient.startEvents();
    try {
      await waitFor(() => f().neverAsk.length === 1);
      await externalClient.setWorkDir("/some/other/dir");
      await waitFor(() => f().sseConnections === 2);
      expect(
        f()
          .requestLog.filter((request) => request.pathname === "/event")
          .map((request) => request.directory),
      ).toEqual([resolveRealPath(baseConfig.mimoWorkDir), "/some/other/dir"]);
      expect(f().askTimeouts).toEqual([45_000, 45_000]);
      expect(f().neverAsk).toEqual([{ enabled: true }, { enabled: true }]);
    } finally {
      await externalClient.stopEvents();
    }
  });

  it("notifies onPermissionResolved with reply=dropped when /cancel forgets the ask", async () => {
    // Aborted runs drop pending asks WITHOUT publishing permission.replied;
    // forgetPendingAsks must still expire the dead Telegram buttons.
    const { client } = makeClient(baseConfig, f().port);
    const asked: unknown[] = [];
    client.onPermissionRequest = (r) => asked.push(r);
    const resolved: unknown[] = [];
    client.onPermissionResolved = (r) => resolved.push(r);
    client.startEvents().catch(() => {});
    await waitFor(() => f().sseConnections > 0);

    // A run must be registered for abort() to reach the forget path.
    f().messageBehavior = "hang";
    const run = client.sendMessage("chat-a", "go").catch((err) => err);
    await waitFor(() => f().promptBodies.length > 0);
    const sessionId = client.getSessionId("chat-a") ?? "";
    expect(sessionId).not.toBe("");

    f().pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-13",
        permission: "bash",
        patterns: ["*"],
        sessionID: sessionId,
      },
    });
    await waitFor(() => asked.length > 0);

    const aborted = await client.abort("chat-a");
    expect(aborted).toBe(true);
    await waitFor(() => resolved.length > 0);
    expect(resolved[0]).toEqual({
      requestId: "perm-13",
      sessionId,
      reply: "dropped",
    });
    expect(await run).toBeInstanceOf(Error);
    expect(await run).toHaveProperty("message", "Task cancelled");
    await waitFor(() => f().disconnected === 1);
    await client.stopEvents();
  });

  it("applies once on connect and does NOT re-POST on transient reconnects (same instance)", async () => {
    // Dedup protects another client's ask-timeout changes from being
    // silently reverted when the bot's stream blips. The managed-restart
    // case is covered by the generation part of the instance key.
    const config: Config = {
      ...baseConfig,
      permissionAskTimeoutMs: 30_000,
      questionNeverAsk: true,
    };
    const { client } = makeClient(config, f().port);
    client.startEvents().catch(() => {});
    await waitFor(() => f().sseConnections > 0);
    await waitFor(() => f().askTimeouts.length > 0);
    expect(f().askTimeouts).toEqual([30_000]);
    expect(f().neverAsk).toEqual([{ enabled: true }]);

    // Drop the stream; the client reconnects to the same instance.
    f().dropSseConnections();
    await waitFor(() => f().sseConnections >= 2, 5000);
    await new Promise((r) => setTimeout(r, 100));
    expect(f().askTimeouts.length).toBe(1);
    expect(f().neverAsk.length).toBe(1);
    await client.stopEvents();
  });
});

// ── error surface ─────────────────────────────────────

describe("SessionNotFoundError", () => {
  it("carries a descriptive message", () => {
    const err = new SessionNotFoundError("/session/x/message");
    expect(err.message).toContain("Session not found");
  });
});
