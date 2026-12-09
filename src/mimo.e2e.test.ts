/**
 * Client-level end-to-end tests: MimoServer + MimoClient driven against a
 * protocol-faithful `mimo serve` 0.1.15 stand-in, exercising the wire
 * behaviours observed on a real server (see tests/e2e-real.ts):
 *
 * - every instance request carries ?directory=<workdir> (403 guard upstream)
 * - prompt responses stream keep-alive whitespace before the JSON envelope
 * - a failed run answers 200 with whitespace only; the cause arrives via
 *   the SSE session.error event
 * - SSE streams drop and must reconnect with events still routed
 * - a client abort must actually disconnect the in-flight prompt request
 *
 * Real captured event shapes from the 0.1.15 server are used verbatim.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.js";
import {
  eventSessionId,
  MimoClient,
  MimoServer,
  parseSse,
  ReceiptNotFoundError,
  resolveRealPath,
  SessionBusyError,
  TaskCancelledError,
  toRunEvent,
} from "./mimo.js";
import { FakeMimoServe } from "./testing/fake-mimo-serve.js";

const WORKDIR = "/tmp/mimo-e2e-fake";

const config: Config = {
  telegramToken: "123456789:AAE2ETestTokenForGrammyValidation00000",
  allowedUserIds: ["111"],
  mimoWorkDir: WORKDIR,
  workdirRoot: WORKDIR,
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

let fake: FakeMimoServe;
let server: MimoServer;
let client: MimoClient;

beforeEach(async () => {
  // Same resolution the server applies — the fake must expect the resolved
  // form even when the workdir happens to exist.
  const expectedDir = resolveRealPath(WORKDIR);
  fake = new FakeMimoServe(expectedDir);
  const port = await fake.listen();
  fake.port = port;
  server = new MimoServer({ ...config, servePort: port });
  client = new MimoClient({ ...config, servePort: port }, server);
});

afterEach(async () => {
  await client.stopEvents();
  await fake.close();
});

// ── directory propagation (0.1.15 instance middleware) ──

describe("directory guard", () => {
  it("sends ?directory=<workdir> on every instance-scoped request", async () => {
    client.setSession("chat1", "sess-existing");
    const run = client.sendMessage("chat1", "hi");
    await waitFor(() => fake.promptBodies.length > 0);
    // The abort may land before the server acknowledges the prompt, which is
    // a legitimate rejection; this test only cares about the request URLs.
    await client.abort("chat1").catch(() => {});
    await run.catch(() => {});
    await client.listSessions();
    await client.listAgents();

    const guarded = fake.requestLog.filter(
      (r) => r.pathname !== "/global/health",
    );
    expect(guarded.length).toBeGreaterThan(0);
    for (const entry of guarded) {
      expect(entry.directory).toBe(server.workdir);
    }
  });

  it("surfaces the real 403 shape when the directory does not match", async () => {
    // The fake enforces its directory (default); point the client elsewhere.
    server.workdir = "/somewhere/else";
    await expect(client.listSessions()).rejects.toThrow(
      /Access denied: directory must be within the server's working directory/,
    );
  });

  it("explains the 403 for an external server with a mismatched workdir", async () => {
    // MIMO_API_URL marks the server as external (not managed).
    const externalServer = new MimoServer({
      ...config,
      servePort: fake.port,
      mimoApiUrl: `http://127.0.0.1:${fake.port}`,
    });
    const externalClient = new MimoClient(config, externalServer);
    externalServer.workdir = "/outside/of/serve/cwd";
    let message = "";
    try {
      await externalClient.listSessions();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain(
      "outside the external server's working directory",
    );
  });

  it("does not track a prompt rejected by an external server's 403", async () => {
    const externalServer = new MimoServer({
      ...config,
      servePort: fake.port,
      mimoApiUrl: `http://127.0.0.1:${fake.port}`,
    });
    const externalClient = new MimoClient(config, externalServer);
    externalServer.workdir = "/outside/of/serve/cwd";
    externalClient.setSession("external-chat", "ses_external");

    await expect(
      externalClient.sendMessage("external-chat", "input"),
    ).rejects.toThrow("outside the external server's working directory");
    expect(externalClient.hasUnconfirmedTurns()).toBe(false);
    await expect(
      externalClient.requireConfirmedSession("ses_external"),
    ).resolves.toBeUndefined();
    await expect(externalClient.abort("external-chat")).resolves.toBe(false);
  });

  it("resolves a symlinked workdir to its real path (0.1.15 session filter)", () => {
    // The real server keys sessions under the resolved path, so a symlinked
    // MIMO_WORK_DIR (/tmp → /private/tmp on macOS) would silently list zero
    // sessions. The server must send the resolved form.
    const real = fs.mkdtempSync(path.join(os.tmpdir(), "mimo-real-"));
    const link = `${real}-link`;
    fs.symlinkSync(real, link, "dir");
    try {
      const symlinkedServer = new MimoServer({
        ...config,
        mimoWorkDir: link,
      });
      expect(symlinkedServer.workdir).toBe(fs.realpathSync(real));
      // Setter path (via /workdir navigation) resolves too.
      symlinkedServer.workdir = link;
      expect(symlinkedServer.workdir).toBe(fs.realpathSync(real));
      // Non-existent directories fall back to the raw form.
      expect(resolveRealPath("/definitely/not/here/zzz")).toBe(
        "/definitely/not/here/zzz",
      );
    } finally {
      fs.rmSync(link, { recursive: true, force: true });
      fs.rmSync(real, { recursive: true, force: true });
    }
  });
});

// ── prompt response streaming (real 0.1.15 behaviour) ──

describe("prompt response streaming", () => {
  it("parses the JSON envelope that arrives after keep-alive whitespace", async () => {
    fake.responseParts = [{ type: "text", text: "reply body" }];
    const result = await client.sendMessage("chat1", "hi");
    expect(result.content).toBe("reply body");
  });

  it("treats a whitespace-only 200 as a failed run and surfaces session.error", async () => {
    client.startEvents().catch(() => {});
    fake.messageBehavior = "whitespace-only";
    const run = client.sendMessage("chat1", "hi");
    await waitFor(() => fake.promptBodies.length > 0);
    const sessionId = fake.sessions.keys().next().value as string;
    // The real server reports the actual failure here:
    fake.pushEvent({
      type: "session.error",
      properties: {
        sessionID: sessionId,
        error: {
          name: "UnknownError",
          data: { message: "Model not found: echo/echo." },
        },
      },
    });
    // The whitespace body must NOT surface as a JSON parse error; the run
    // fails with the SSE-reported cause instead.
    await expect(run).rejects.toThrow(/Model not found: echo\/echo\./);
  });
});

// ── SSE stream lifecycle ────────────────────────────────

describe("SSE stream lifecycle", () => {
  it("reconnects when the server drops the stream and keeps routing events", async () => {
    client.startEvents().catch(() => {});
    await waitFor(() => fake.sseConnections > 0);

    fake.dropSseConnections();
    await waitFor(() => fake.sseConnections >= 2, 5000);

    // Events pushed after the reconnect must still reach the client.
    const requests: unknown[] = [];
    client.onPermissionRequest = (r) => requests.push(r);
    fake.pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-reconnect",
        permission: "bash",
        patterns: ["*"],
        sessionID: "sess-1",
      },
    });
    await waitFor(() => requests.length > 0, 5000);
    expect(requests[0]).toMatchObject({ requestId: "perm-reconnect" });
  });

  it("skips SSE comment frames between data events", async () => {
    const body = (async function* () {
      yield Buffer.from('data: {"type":"a"}\n\n');
      yield Buffer.from(": keepalive\n\n");
      yield Buffer.from('data: {"type":"b"}\n\n');
    })();
    const types: string[] = [];
    for await (const event of parseSse(body)) types.push(event.type as string);
    expect(types).toEqual(["a", "b"]);
  });

  it("disconnects the prompt request when the run timeout fires", async () => {
    // Real serve cancels the runner when the prompt HTTP client disconnects
    // (SessionRoutes.prompt.disconnect), so the timeout must abort the fetch
    // itself — not just call /abort.
    const timeoutConfig: Config = { ...config, runTimeoutMs: 150 };
    const timeoutServer = new MimoServer({
      ...timeoutConfig,
      servePort: fake.port,
    });
    const timeoutClient = new MimoClient(timeoutConfig, timeoutServer);
    fake.messageBehavior = "hang";
    await expect(timeoutClient.sendMessage("chat1", "stall")).rejects.toThrow(
      /timed out after 150ms/,
    );
    // The socket the prompt ran on must actually close server-side…
    await waitFor(() => fake.disconnected > 0, 5000);
    // …and the server-side runner is told to abort as well.
    await waitFor(() => fake.aborted.length > 0, 5000);
    await timeoutClient.stopEvents();
  });
});

describe("durable queued prompts", () => {
  beforeEach(() => {
    fake.version = "0.1.18";
    fake.messageBehavior = "queued";
    client.setSession("queued-chat", "ses_queued");
    fake.sessions.set("ses_queued", { title: "Shared session" });
  });

  it("waits for settlement and never forwards the input or another turn's SSE", async () => {
    fake.queueAcknowledgementDelayMs = 150;
    fake.queuedDelivery = { parts: [{ type: "text", text: "actual reply" }] };
    client.startEvents().catch(() => {});
    await waitFor(() => fake.sseConnections > 0);
    let queued = 0;
    const events: unknown[] = [];
    const result = client.sendMessage("queued-chat", "input only", {
      onQueued: () => {
        queued++;
      },
      onEvent: (event) => events.push(event),
    });
    const sendOtherTurn = () =>
      fake.pushEvent({
        type: "message.part.updated",
        properties: {
          part: {
            sessionID: "ses_queued",
            type: "text",
            text: "another turn",
            time: { end: 1 },
          },
        },
      });
    await waitFor(() => fake.promptBodies.length === 1);
    sendOtherTurn();
    await waitFor(() => queued === 1);
    sendOtherTurn();
    fake.queuedReceipt = {
      state: "settled",
      outcome: "success",
      deliveryMessageID: "msg_queued_reply",
    };
    await expect(result).resolves.toEqual({
      content: "actual reply",
      sessionId: "ses_queued",
      queued: true,
    });
    expect(events).toEqual([]);
    expect(queued).toBe(1);
    expect(fake.promptBodies).toHaveLength(1);
    expect(fake.aborted).toEqual([]);
  });

  it("reports completion without text for an intermediate assistant step", async () => {
    fake.queuedReceipt = {
      state: "settled",
      outcome: "success",
      deliveryMessageID: "msg_queued_reply",
    };
    fake.queuedDelivery = {
      info: {
        id: "msg_queued_reply",
        sessionID: "ses_queued",
        parentID: "msg_queued_input",
        role: "assistant",
        finish: "tool-calls",
      },
      parts: [{ type: "text", text: "intermediate text" }],
    };
    await expect(client.sendMessage("queued-chat", "input")).resolves.toEqual({
      content: "",
      sessionId: "ses_queued",
      queued: true,
    });
  });

  it("reports completion without text when the delivery message was removed", async () => {
    fake.queuedReceipt = {
      state: "settled",
      outcome: "success",
      deliveryMessageID: "msg_queued_reply",
    };
    await expect(client.sendMessage("queued-chat", "input")).resolves.toEqual({
      content: "",
      sessionId: "ses_queued",
      queued: true,
    });
  });

  it("surfaces a failed receipt without retrying the admitted message", async () => {
    fake.queuedReceipt = {
      state: "settled",
      outcome: "assistant_error",
      error: "Provider unavailable",
    };
    await expect(client.sendMessage("queued-chat", "input")).rejects.toThrow(
      "Provider unavailable",
    );
    expect(fake.promptBodies).toHaveLength(1);
  });

  it("does not resubmit when a receipt disappears", async () => {
    fake.queuedReceipt = null;
    await expect(client.sendMessage("queued-chat", "input")).rejects.toThrow(
      ReceiptNotFoundError,
    );
    expect(fake.promptBodies).toHaveLength(1);
    expect(fake.sessionCreates).toBe(0);
  });

  it("reports a missing session when the session itself is gone", async () => {
    const sessionId = await client.createSession("gone");
    fake.queuedReceipt = null;
    // The receipt 404 is ambiguous; only a missing session makes it a
    // SessionNotFoundError, so callers never report a live session as deleted.
    fake.sessions.delete(sessionId);
    client.setSession("queued-chat", sessionId);
    // The wait path wraps both cases; the point is that this one is NOT
    // classified as a missing receipt.
    await expect(client.sendMessage("queued-chat", "input")).rejects.toThrow(
      "Could not get queued task result",
    );
    await expect(
      client.requireConfirmedSession(sessionId),
    ).resolves.toBeUndefined();
    expect(client.hasUnconfirmedTurns()).toBe(false);
  });

  it("recovers a transient receipt error without resubmitting the prompt", async () => {
    fake.queuedReceipt = { state: "settled", outcome: "success" };
    fake.temporaryReceiptFailures = 1;
    await expect(
      client.sendMessage("queued-chat", "input"),
    ).resolves.toMatchObject({
      queued: true,
    });
    expect(fake.promptBodies).toHaveLength(1);
    expect(fake.temporaryReceiptFailures).toBe(0);
  });

  it("stops waiting on timeout without aborting a shared session", async () => {
    const timeoutConfig = { ...config, runTimeoutMs: 200 };
    const timeoutClient = new MimoClient(timeoutConfig, server);
    timeoutClient.setSession("queued-chat", "ses_queued");
    let queued = false;
    await expect(
      timeoutClient.sendMessage("queued-chat", "input", {
        onQueued: () => {
          queued = true;
        },
      }),
    ).rejects.toThrow("Timed out waiting for queued task");
    expect(queued).toBe(true);
    expect(fake.aborted).toEqual([]);
    expect(await timeoutClient.abort("queued-chat")).toBe(true);
    expect(fake.aborted).toEqual(["ses_queued"]);
    expect(await timeoutClient.abort("queued-chat")).toBe(false);
  });

  for (const behavior of ["drop", "202-then-drop"] as const) {
    it(`keeps tracking work whose admission was never confirmed (${behavior})`, async () => {
      client.setSession("queued-chat", "ses_queued");
      fake.messageBehavior = behavior;
      await expect(
        client.sendMessage("queued-chat", "input"),
      ).rejects.toThrow();
      // The prompt left the client but the server may have accepted it, so
      // the session must stay locked and /cancel must still reach it.
      expect(client.hasUnconfirmedTurns()).toBe(true);
      await expect(
        client.requireConfirmedSession("ses_queued"),
      ).rejects.toThrow("MiMo may still run it");
      expect(await client.abort("queued-chat")).toBe(true);
      expect(fake.aborted).toEqual(["ses_queued"]);
      expect(client.hasUnconfirmedTurns()).toBe(false);
    });
  }

  it("refuses a workdir switch while a queued task is unconfirmed", async () => {
    const timeoutClient = new MimoClient(
      { ...config, runTimeoutMs: 150 },
      server,
    );
    timeoutClient.setSession("queued-chat", "ses_queued");
    fake.queuedReceipt = { state: "accepted" };
    await expect(
      timeoutClient.sendMessage("queued-chat", "input"),
    ).rejects.toThrow("Timed out");

    await expect(timeoutClient.setWorkDir("/tmp/other-dir")).rejects.toThrow(
      "Use /cancel before switching the workspace",
    );
    // The guard runs before the managed restart, so nothing moved.
    expect(timeoutClient.getWorkDir()).toBe(resolveRealPath(WORKDIR));
    expect(timeoutClient.hasUnconfirmedTurns()).toBe(true);

    await timeoutClient.abort("queued-chat");
    expect(timeoutClient.hasUnconfirmedTurns()).toBe(false);
  });

  it("does not abort other work once a timed-out receipt has settled", async () => {
    const timeoutClient = new MimoClient(
      { ...config, runTimeoutMs: 150 },
      server,
    );
    timeoutClient.setSession("queued-chat", "ses_queued");
    await expect(
      timeoutClient.sendMessage("queued-chat", "input"),
    ).rejects.toThrow("Timed out");
    fake.queuedReceipt = { state: "settled", outcome: "success" };
    expect(await timeoutClient.abort("queued-chat")).toBe(false);
    expect(fake.aborted).toEqual([]);
  });

  it("aborts a live session when its queued receipt disappears", async () => {
    const timeoutClient = new MimoClient(
      { ...config, runTimeoutMs: 150 },
      server,
    );
    timeoutClient.setSession("queued-chat", "ses_queued");
    fake.sessions.set("ses_queued", { title: "Live" });
    await expect(
      timeoutClient.sendMessage("queued-chat", "input"),
    ).rejects.toThrow("Timed out");

    fake.queuedReceipt = null;
    expect(await timeoutClient.abort("queued-chat")).toBe(true);
    expect(fake.aborted).toEqual(["ses_queued"]);
    expect(timeoutClient.hasUnconfirmedTurns()).toBe(false);
    expect(fake.sessions.has("ses_queued")).toBe(true);
  });

  it("allows cancellation after a queued receipt fails validation", async () => {
    const timeoutClient = new MimoClient(
      { ...config, runTimeoutMs: 150 },
      server,
    );
    timeoutClient.setSession("queued-chat", "ses_queued");
    fake.sessions.set("ses_queued", { title: "Live" });
    await expect(
      timeoutClient.sendMessage("queued-chat", "input"),
    ).rejects.toThrow("Timed out");

    fake.queuedReceipt = { lane: { agentID: "other" } };
    await expect(
      timeoutClient.requireConfirmedSession("ses_queued"),
    ).rejects.toThrow("receipt is unavailable");
    await expect(timeoutClient.setWorkDir("/tmp/other-dir")).rejects.toThrow(
      "receipt is unavailable",
    );
    expect(await timeoutClient.abort("queued-chat")).toBe(true);
    expect(fake.aborted).toEqual(["ses_queued"]);
    expect(timeoutClient.hasUnconfirmedTurns()).toBe(false);
  });

  it("tracks an invalid receipt as unknown until cancellation", async () => {
    fake.messageBehavior = "queued";
    fake.queuedReceipt = { lane: { agentID: "other" } };
    client.setSession("queued-chat", "ses_queued");

    await expect(client.sendMessage("queued-chat", "input")).rejects.toThrow(
      "Invalid queue receipt",
    );
    expect(client.hasUnconfirmedTurns()).toBe(true);
    expect(await client.abort("queued-chat")).toBe(true);
    expect(fake.aborted).toEqual(["ses_queued"]);
    expect(client.hasUnconfirmedTurns()).toBe(false);
  });

  it("allows cancellation after a queued receipt has an unknown state", async () => {
    const timeoutClient = new MimoClient(
      { ...config, runTimeoutMs: 150 },
      server,
    );
    timeoutClient.setSession("queued-chat", "ses_queued");
    fake.sessions.set("ses_queued", { title: "Live" });
    await expect(
      timeoutClient.sendMessage("queued-chat", "input"),
    ).rejects.toThrow("Timed out");

    fake.queuedReceipt = { state: "unknown-state" };
    expect(await timeoutClient.abort("queued-chat")).toBe(true);
    expect(fake.aborted).toEqual(["ses_queued"]);
    expect(timeoutClient.hasUnconfirmedTurns()).toBe(false);
  });

  it("keeps waiting for admission when cancellation cannot yet be confirmed", async () => {
    fake.queueAcknowledgementDelayMs = 400;
    let queued = false;
    const result = client
      .sendMessage("queued-chat", "input", {
        onQueued: () => {
          queued = true;
        },
      })
      .catch((err) => err);
    await waitFor(() => fake.promptBodies.length === 1);
    await expect(client.abort("queued-chat")).rejects.toThrow(
      "has not acknowledged",
    );
    expect(fake.aborted).toEqual([]);
    await waitFor(() => queued);
    expect(await client.abort("queued-chat")).toBe(true);
    expect(await result).toBeInstanceOf(TaskCancelledError);
    expect(fake.aborted).toEqual(["ses_queued"]);
  });

  it("leaves a shared session running when the 202 only arrives after the timeout", async () => {
    fake.queueAcknowledgementDelayMs = 400;
    const timeoutClient = new MimoClient(
      { ...config, runTimeoutMs: 150 },
      server,
    );
    timeoutClient.setSession("queued-chat", "ses_queued");
    await expect(
      timeoutClient.sendMessage("queued-chat", "input"),
    ).rejects.toThrow("MiMo may still run it");
    expect(fake.promptBodies).toHaveLength(1);
    expect(fake.aborted).toEqual([]);
  });

  it("explicitly aborts the session and stops waiting when cancelled", async () => {
    fake.abortResponseDelayMs = 650;
    let queued = false;
    const result = client
      .sendMessage("queued-chat", "input", {
        onQueued: () => {
          queued = true;
        },
      })
      .catch((err) => err);
    await waitFor(() => queued);
    const cancelled = client.abort("queued-chat");
    await waitFor(() => fake.aborted.length > 0);
    // Receipt polling observes the server cancellation before the abort
    // acknowledgement. The command still owns the cancellation notice.
    fake.queuedReceipt = { state: "cancelled", outcome: "never_ran" };
    expect(await cancelled).toBe(true);
    expect(await result).toBeInstanceOf(TaskCancelledError);
    expect(fake.aborted).toEqual(["ses_queued"]);
    expect(await client.abort("queued-chat")).toBe(false);
  });

  it("does not retry or report a reply when MiMo admits no turn", async () => {
    fake.messageBehavior = "204";
    let queued = false;
    await expect(
      client.sendMessage("queued-chat", "input", {
        onQueued: () => {
          queued = true;
        },
      }),
    ).rejects.toThrow("MiMo did not produce a reply");
    expect(queued).toBe(false);
    expect(fake.promptBodies).toHaveLength(1);
  });
});

// ── real 0.1.15 event fixtures ──────────────────────────

describe("real 0.1.15 event fixtures", () => {
  // Captured verbatim from a live serve 0.1.15 (tests/e2e-real.ts records
  // fresh ones); only the ids are substituted.
  const sessionId = "ses_ffe5f191c1744ffeTvm2uey1wK";

  const realSessionError = {
    type: "session.error",
    properties: {
      sessionID: sessionId,
      error: {
        name: "APIError",
        data: {
          message: "Incorrect API key provided",
          statusCode: 401,
          isRetryable: false,
        },
      },
    },
  };

  const realPartUpdated = (part: Record<string, unknown>) => ({
    type: "message.part.updated",
    properties: { part: { sessionID: sessionId, ...part } },
  });

  it("converts the real session.error envelope", () => {
    const runEvent = toRunEvent(realSessionError);
    expect(runEvent?.type).toBe("error");
    expect(runEvent?.sessionID).toBe(sessionId);
    expect(
      (runEvent?.error as { data: { message: string } }).data.message,
    ).toBe("Incorrect API key provided");
  });

  it("converts a finished real text part and skips the streaming one", () => {
    const finished = toRunEvent(
      realPartUpdated({
        type: "text",
        text: "PONG",
        time: { start: 1, end: 2 },
      }),
    );
    expect(finished?.type).toBe("text");

    const streaming = toRunEvent(
      realPartUpdated({ type: "text", text: "PONG" }),
    );
    expect(streaming).toBeUndefined();
  });

  it("converts a completed real tool part with title and input", () => {
    const runEvent = toRunEvent(
      realPartUpdated({
        type: "tool",
        tool: "bash",
        state: {
          status: "completed",
          title: "Run version check",
          input: { command: "mimo --version", description: "version" },
          output: "0.1.15",
        },
      }),
    );
    expect(runEvent?.type).toBe("tool_use");
    expect((runEvent?.part as { state: { output: string } }).state.output).toBe(
      "0.1.15",
    );
  });

  it("ignores the newer message.part.delta event type", () => {
    expect(
      toRunEvent({
        type: "message.part.delta",
        properties: { partID: "p1", delta: "x" },
      }),
    ).toBeUndefined();
  });

  it("extracts the session id from real property layouts", () => {
    expect(eventSessionId(realSessionError)).toBe(sessionId);
    expect(eventSessionId(realPartUpdated({ type: "step-start" }))).toBe(
      sessionId,
    );
  });

  it("rejects a prompt with SessionBusyError on 409 and recovers once", async () => {
    client.setSession("chat1", "sess-busy");
    fake.messageBehavior = "409-then-resolve";
    fake.responseParts = [{ type: "text", text: "recovered" }];
    const result = await client.sendMessage("chat1", "go");
    expect(result.content).toBe("recovered");
    expect(fake.aborted).toEqual(["sess-busy"]);
  });

  it("reserves the session across the legacy abort and retry", async () => {
    client.setSession("chat1", "sess-busy");
    client.setSession("chat2", "sess-busy");
    fake.messageBehavior = "409-then-resolve";
    fake.abortResponseDelayMs = 300;
    fake.responseParts = [{ type: "text", text: "recovered" }];
    const first = client.sendMessage("chat1", "first chat");
    await waitFor(() => fake.aborted.length === 1);
    await expect(client.sendMessage("chat2", "second chat")).rejects.toThrow(
      "already running a task",
    );
    expect((await first).content).toBe("recovered");
    expect(fake.promptBodies).toHaveLength(2);
  });

  it("reports SessionBusyError when the second attempt also 409s", async () => {
    client.setSession("chat1", "sess-busy");
    fake.messageBehavior = "409";
    const run = client.sendMessage("chat1", "go");
    await expect(run).rejects.toBeInstanceOf(SessionBusyError);
    expect(fake.promptBodies.length).toBe(2);
  });
});
