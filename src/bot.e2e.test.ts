/**
 * Bot-level end-to-end tests: the real createBot() wiring — real MimoClient
 * + MimoServer over HTTP/SSE to a protocol-faithful serve stand-in, real
 * Grammy routing — driven through bot.handleUpdate() with only the Telegram
 * API transport intercepted. Every test exercises a user-visible path the
 * way a real Telegram update would arrive.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import { createBot } from "./bot.js";
import type { Config } from "./config.js";
import { MimoClient, MimoServer, resolveRealPath } from "./mimo.js";
import { FakeMimoServe } from "./testing/fake-mimo-serve.js";

const WORKDIR = "/tmp/mimo-bot-e2e";
const ALLOWED = 111;

const config: Config = {
  telegramToken: "123456789:AAE2ETestTokenForGrammyValidation00000",
  allowedUserIds: [String(ALLOWED)],
  mimoWorkDir: WORKDIR,
  workdirRoot: WORKDIR,
  workdirBrowseEnabled: true,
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

/** A syntactically valid Telegram update: one text message. */
function textUpdate(text: string, fromId = ALLOWED, chatId = 555) {
  // Real Telegram attaches a bot_command entity to "/cmd@botname" texts;
  // grammy's command() router requires it.
  const entities = text.startsWith("/")
    ? [
        {
          type: "bot_command" as const,
          offset: 0,
          length: /^\/\w+/.exec(text)?.[0].length ?? 1,
        },
      ]
    : undefined;
  return {
    update_id: Math.floor(Math.random() * 1e9),
    message: {
      message_id: Math.floor(Math.random() * 1e6),
      date: Math.floor(Date.now() / 1000),
      text,
      ...(entities ? { entities } : {}),
      from: { id: fromId, is_bot: false, first_name: "E2E" },
      chat: { id: chatId, type: "private" as const, first_name: "E2E" },
    },
  };
}

function callbackUpdate(data: string, fromId = ALLOWED, chatId = 555) {
  return {
    update_id: Math.floor(Math.random() * 1e9),
    callback_query: {
      id: `cbq-${Math.random()}`,
      from: { id: fromId, is_bot: false, first_name: "E2E" },
      data,
      chat_instance: "ci",
      message: {
        message_id: 42,
        date: Math.floor(Date.now() / 1000),
        text: "x",
        chat: { id: chatId, type: "private" as const, first_name: "E2E" },
      },
    },
  };
}

type ApiCall = { method: string; payload: Record<string, unknown> };

/**
 * Intercept every Telegram API call before the network: record it and answer
 * with the shapes the bot code actually reads (Messages, booleans, getMe).
 */
function interceptTelegramApi(bot: Bot): Array<ApiCall> {
  const calls: Array<ApiCall> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const body = payload as Record<string, unknown>;
    calls.push({ method, payload: body });
    let result: unknown;
    if (method === "getMe") {
      result = {
        id: 42,
        is_bot: true,
        first_name: "E2E",
        username: "e2e_bot",
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
      };
    } else if (method === "sendMessage") {
      result = {
        message_id: calls.length + 1000,
        date: Math.floor(Date.now() / 1000),
        text: typeof body.text === "string" ? body.text : "",
        chat: {
          id: Number(body.chat_id ?? 0),
          type: "private",
          first_name: "E2E",
        },
      };
    } else {
      result = true;
    }
    // The transformer contract erases the per-method result type.
    // biome-ignore lint/suspicious/noExplicitAny: grammy transformer typing
    return { ok: true, result } as any;
  });
  return calls;
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 2500,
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
let bot: Bot;
let api: Array<ApiCall>;

beforeEach(async () => {
  const expectedDir = resolveRealPath(WORKDIR);
  fake = new FakeMimoServe(expectedDir);
  const port = await fake.listen();
  fake.port = port;
  server = new MimoServer({ ...config, servePort: port });
  client = new MimoClient({ ...config, servePort: port }, server);
  const created = createBot(config, { server, client });
  bot = created.bot;
  sweepExpired = created.sweepExpiredPermissions;
  api = interceptTelegramApi(bot);
  // bot.init() resolves via the intercepted getMe — the real init path.
  await bot.init();
  fake.responseParts = [{ type: "text", text: "model answer" }];
});

afterEach(async () => {
  await client.stopEvents();
  await fake.close();
});

/** Reply texts sent to the chat (sendMessage without parse_mode HTML etc.). */
function sentTexts(): string[] {
  return api
    .filter((c) => c.method === "sendMessage")
    .map((c) => String(c.payload.text ?? ""));
}

async function handleText(text: string, fromId = ALLOWED): Promise<void> {
  await bot.handleUpdate(textUpdate(text, fromId) as never);
}

let sweepExpired: (now: number) => number;

describe("access control", () => {
  it("denies a text message from a disallowed user without touching mimo", async () => {
    await handleText("hello", 999);
    expect(sentTexts()).toEqual(["Access denied."]);
    expect(
      fake.requestLog.filter((r) => r.pathname !== "/global/health"),
    ).toEqual([]);
  });

  it("denies /start from a disallowed user", async () => {
    await bot.handleUpdate(textUpdate("/start", 999) as never);
    expect(sentTexts()).toEqual(["Access denied."]);
  });

  it("rejects a callback query from a disallowed user with an alert", async () => {
    await bot.handleUpdate(callbackUpdate("perm:xx:once", 999) as never);
    const answer = api.find((c) => c.method === "answerCallbackQuery");
    expect(answer?.payload.text).toBe("Access denied.");
    expect(answer?.payload.show_alert).toBe(true);
    expect(fake.permissionReplies).toEqual([]);
  });
});

describe("chat flow", () => {
  it("creates a session, prompts, replies, and binds the session to the chat", async () => {
    await handleText("hello there");
    await waitFor(() => sentTexts().includes("model answer"));

    expect(fake.sessionCreates).toBe(1);
    const [sessionTitle] = [...fake.sessions.values()].map((s) => s.title);
    expect(sessionTitle).toBe("hello there");
    expect(fake.promptBodies[0].parts).toEqual([
      { type: "text", text: "hello there" },
    ]);
    expect(client.getSessionId("555")).toMatch(/^sess-\d+$/);
    expect(sentTexts()).toContain("model answer");
    // The typing indicator is refreshed while the run is in flight.
    expect(api.some((c) => c.method === "sendChatAction")).toBe(true);
  });

  it("reuses the bound session for the next message", async () => {
    await handleText("first");
    await waitFor(() => fake.promptBodies.length > 0);
    expect(fake.sessionCreates).toBe(1); // the first message created it
    await handleText("second");
    await waitFor(() => fake.promptBodies.length > 1);
    expect(fake.sessionCreates).toBe(1); // no second creation
    expect(fake.promptBodies[1].parts).toEqual([
      { type: "text", text: "second" },
    ]);
  });

  it("refuses a second message while one is running", async () => {
    const first = handleText("long running");
    await waitFor(() => fake.promptBodies.length > 0);
    await handleText("me too");
    expect(sentTexts()).toContain("Task running. Wait or /cancel.");
    await first;
  });

  it("protects an active session from a second Telegram chat", async () => {
    fake.promptResponseDelayMs = 700;
    const first = handleText("first chat");
    await waitFor(() => fake.promptBodies.length === 1);
    const sessionId = client.getSessionId("555") ?? "";
    client.setSession("556", sessionId);
    await bot.handleUpdate(textUpdate("second chat", ALLOWED, 556) as never);
    expect(fake.promptBodies).toHaveLength(1);
    expect(client.getChatIdForSession(sessionId)).toBe("555");
    expect(sentTexts()).toContain(
      "Error: That session is already running a task from Telegram.",
    );
    await first;
  });

  it("acknowledges a queued prompt before delivering its assistant reply", async () => {
    fake.messageBehavior = "queued";
    await handleText("queued user input");
    expect(sentTexts()).toEqual([
      "MiMo Code queued your message. Use /cancel to stop the session.",
    ]);

    fake.queuedDelivery = {
      parts: [{ type: "text", text: "queued assistant reply" }],
    };
    fake.queuedReceipt = {
      state: "settled",
      outcome: "success",
      deliveryMessageID: "msg_queued_reply",
    };
    await waitFor(() => sentTexts().includes("queued assistant reply"));
    expect(sentTexts()).not.toContain("queued user input");
    expect(fake.promptBodies).toHaveLength(1);
  });

  it("reports queue completion when there is no attributable final text", async () => {
    fake.messageBehavior = "queued";
    fake.queuedReceipt = { state: "settled", outcome: "success" };
    await handleText("queued user input");
    await waitFor(() => sentTexts().length === 2);
    expect(sentTexts()[1]).toBe(
      "The queued task completed. Open the session in MiMo Code to view the result.",
    );
  });

  it("handles a later /cancel while the first update's receipt is pending", async () => {
    fake.messageBehavior = "queued";
    await handleText("queued user input");
    await handleText("/cancel");
    expect(sentTexts()).toEqual([
      "MiMo Code queued your message. Use /cancel to stop the session.",
      "Task cancelled.",
    ]);
    expect(
      fake.requestLog.filter((request) => request.pathname.endsWith("/abort")),
    ).toHaveLength(1);
  });

  for (const acknowledgementDelay of [0, 400]) {
    it(`protects a timed-out session with an acknowledgement delay of ${acknowledgementDelay}ms`, async () => {
      const timeoutConfig = { ...config, runTimeoutMs: 150 };
      const timeoutClient = new MimoClient(timeoutConfig, server);
      const created = createBot(timeoutConfig, {
        server,
        client: timeoutClient,
      });
      const calls = interceptTelegramApi(created.bot);
      const update = (text: string) =>
        created.bot.handleUpdate(textUpdate(text) as never);
      const replies = () =>
        calls.filter((call) => call.method === "sendMessage");
      await created.bot.init();
      fake.sessions.set("sess-original", { title: "Original" });
      fake.sessions.set("sess-other", { title: "Other" });
      timeoutClient.setSession("555", "sess-original");
      fake.messageBehavior = "queued";
      fake.queueAcknowledgementDelayMs = acknowledgementDelay;

      await update("queued work");
      await waitFor(() =>
        replies().some((call) =>
          String(call.payload.text).startsWith("Error:"),
        ),
      );
      const protection = acknowledgementDelay
        ? "MiMo may still run it"
        : "A queued task may still be running";
      await update("/sessions");
      for (const command of [
        "2",
        "/new",
        "/delete sess-original",
        "another task",
      ]) {
        const before = replies().length;
        await update(command);
        await waitFor(() => replies().length > before);
        expect(String(replies().at(-1)?.payload.text)).toContain(protection);
      }
      expect(timeoutClient.getSessionId("555")).toBe("sess-original");
      expect(fake.promptBodies).toHaveLength(1);
      expect(
        fake.requestLog.some((request) => request.method === "DELETE"),
      ).toBe(false);

      // /cancel is the only way out of an unconfirmed turn, so it must abort
      // the session and clear the lock for BOTH outcomes.
      await update("/cancel");
      expect(String(replies().at(-1)?.payload.text)).toBe("Task cancelled.");
      expect(fake.aborted).toEqual(["sess-original"]);
      await update("/new");
      expect(fake.sessions.has("sess-original")).toBe(false);
    });
  }

  it("does not report a live session as deleted when its receipt is gone", async () => {
    const timeoutConfig = { ...config, runTimeoutMs: 150 };
    const timeoutClient = new MimoClient(timeoutConfig, server);
    const created = createBot(timeoutConfig, { server, client: timeoutClient });
    const calls = interceptTelegramApi(created.bot);
    const update = (text: string) =>
      created.bot.handleUpdate(textUpdate(text) as never);
    const replies = () => calls.filter((call) => call.method === "sendMessage");
    await created.bot.init();
    fake.sessions.set("sess-live", { title: "Live" });
    timeoutClient.setSession("555", "sess-live");
    fake.messageBehavior = "queued";
    fake.queuedReceipt = { state: "accepted" };

    await update("queued work");
    await waitFor(() =>
      replies().some((call) => String(call.payload.text).startsWith("Error:")),
    );

    // The queue entry vanished while the session lives on: neither /delete nor
    // /new may claim the session is gone.
    fake.queuedReceipt = null;
    for (const command of ["/delete sess-live", "/new"]) {
      const before = replies().length;
      await update(command);
      await waitFor(() => replies().length > before);
      const reply = String(replies().at(-1)?.payload.text);
      expect(reply).not.toContain("Session deleted");
      expect(reply).not.toContain("Session cleared");
      expect(reply).toContain("receipt is unavailable");
    }
    expect(fake.sessions.has("sess-live")).toBe(true);
    expect(fake.requestLog.some((request) => request.method === "DELETE")).toBe(
      false,
    );
    expect(timeoutClient.getSessionId("555")).toBe("sess-live");

    await update("/cancel");
    expect(String(replies().at(-1)?.payload.text)).toBe("Task cancelled.");
    expect(fake.aborted).toEqual(["sess-live"]);
    expect(timeoutClient.hasUnconfirmedTurns()).toBe(false);
  });

  it("allows a workdir switch after a detached receipt has settled", async () => {
    const timeoutConfig = {
      ...config,
      runTimeoutMs: 150,
      mimoApiUrl: `http://127.0.0.1:${fake.port}`,
    };
    const externalServer = new MimoServer(timeoutConfig);
    const timeoutClient = new MimoClient(timeoutConfig, externalServer);
    const created = createBot(timeoutConfig, {
      server: externalServer,
      client: timeoutClient,
    });
    const calls = interceptTelegramApi(created.bot);
    const update = (text: string) =>
      created.bot.handleUpdate(textUpdate(text) as never);
    const replies = () => calls.filter((call) => call.method === "sendMessage");
    await created.bot.init();
    fake.sessions.set("sess-settled", { title: "Settled" });
    timeoutClient.setSession("555", "sess-settled");
    fake.messageBehavior = "queued";
    fake.queuedReceipt = { state: "accepted" };

    await update("queued work");
    await waitFor(() =>
      replies().some((call) => String(call.payload.text).startsWith("Error:")),
    );
    fake.queuedReceipt = { state: "settled", outcome: "success" };

    await created.bot.handleUpdate(callbackUpdate("wd:sel") as never);
    expect(timeoutClient.hasUnconfirmedTurns()).toBe(false);
    expect(
      calls.some(
        (call) =>
          call.method === "editMessageText" &&
          String(call.payload.text).includes("Working directory updated"),
      ),
    ).toBe(true);
  });

  it("recovers when a detached session is deleted on the server", async () => {
    const timeoutConfig = { ...config, runTimeoutMs: 500 };
    const timeoutClient = new MimoClient(timeoutConfig, server);
    const created = createBot(timeoutConfig, { server, client: timeoutClient });
    const calls = interceptTelegramApi(created.bot);
    const update = (text: string) =>
      created.bot.handleUpdate(textUpdate(text) as never);
    const replies = () => calls.filter((call) => call.method === "sendMessage");
    await created.bot.init();
    fake.sessions.set("sess-deleted", { title: "Deleted" });
    timeoutClient.setSession("555", "sess-deleted");
    fake.messageBehavior = "queued";
    fake.queuedReceipt = { state: "accepted" };

    await update("queued work");
    await waitFor(() =>
      replies().some((call) => String(call.payload.text).startsWith("Error:")),
    );
    fake.sessions.delete("sess-deleted");

    await update("/new");
    expect(String(replies().at(-1)?.payload.text)).toBe(
      "Session cleared. Send a new message to start fresh.",
    );
    expect(timeoutClient.hasUnconfirmedTurns()).toBe(false);
    expect(timeoutClient.getSessionId("555")).toBeUndefined();

    fake.messageBehavior = "resolve";
    await update("new input");
    await waitFor(() =>
      replies().some((call) => String(call.payload.text) === "model answer"),
    );
    expect(timeoutClient.getSessionId("555")).toBeDefined();
  });

  it("surfaces a mimo failure as a sanitized Error reply", async () => {
    fake.messageBehavior = "model-error";
    await handleText("hello");
    await waitFor(() => sentTexts().some((t) => t.startsWith("Error:")));
    expect(sentTexts().find((t) => t.startsWith("Error:"))).toContain(
      "Unsupported model",
    );
    // No model answer is sent on failure.
    expect(sentTexts()).not.toContain("model answer");
  });

  it("surfaces a whitespace-only 200 failure via the SSE error path", async () => {
    client.startEvents().catch(() => {});
    fake.messageBehavior = "whitespace-only";
    const run = handleText("hello");
    await waitFor(() => fake.promptBodies.length > 0);
    const sessionId = fake.sessions.keys().next().value as string;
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
    await run;
    const errorText = sentTexts().find((t) => t.startsWith("Error:"));
    expect(errorText).toContain("Model not found");
  });

  it("replies with a diagnostic when a run completes totally silent", async () => {
    // serve 0.1.15 can finish a run with no parts, no info.error and no
    // session.error at all (observed when the MiMo free API sunset). The
    // user must not be left with typing, then silence.
    fake.messageBehavior = "whitespace-only";
    await handleText("hello");
    const diagnostic = sentTexts().find((t) =>
      t.includes("mimo returned an empty response"),
    );
    expect(diagnostic).toContain("model/provider may be unavailable");
  });

  it("stays quiet after a silent run when events were already surfaced", async () => {
    client.startEvents().catch(() => {});
    fake.messageBehavior = "whitespace-only";
    const run = handleText("hello");
    await waitFor(() => fake.promptBodies.length > 0);
    const sessionId = fake.sessions.keys().next().value as string;
    // The run visibly did something (a tool ran) — the diagnostic must not
    // duplicate that.
    fake.pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "tool",
          tool: "bash",
          state: { status: "completed", output: "ok" },
        },
      },
    });
    await run;
    expect(
      sentTexts().some((t) => t.includes("mimo returned an empty response")),
    ).toBe(false);
  });

  it("times out a hung run and replies with the timeout error", async () => {
    const timeoutConfig: Config = { ...config, runTimeoutMs: 120 };
    const timeoutServer = new MimoServer({
      ...timeoutConfig,
      servePort: fake.port,
    });
    const timeoutClient = new MimoClient(timeoutConfig, timeoutServer);
    const created = createBot(timeoutConfig, {
      server: timeoutServer,
      client: timeoutClient,
    });
    const timeoutApi = interceptTelegramApi(created.bot);
    await created.bot.init();
    fake.messageBehavior = "hang";
    await created.bot.handleUpdate(textUpdate("stall") as never);
    await waitFor(() =>
      timeoutApi.some(
        (c) =>
          c.method === "sendMessage" &&
          String(c.payload.text).startsWith("Error:"),
      ),
    );
    const errorText = timeoutApi.find(
      (c) =>
        c.method === "sendMessage" &&
        String(c.payload.text).startsWith("Error:"),
    );
    expect(String(errorText?.payload.text)).toContain("timed out");
    // The stuck runner was told to abort.
    await waitFor(() => fake.aborted.length > 0);
    await timeoutClient.stopEvents();
  });
});

describe("session commands", () => {
  it("/new deletes the bound session and clears it", async () => {
    client.setSession("555", "sess-old");
    fake.sessions.set("sess-old", { title: "old" });
    await bot.handleUpdate(textUpdate("/new") as never);
    expect(fake.deleted).toEqual(["sess-old"]);
    expect(client.getSessionId("555")).toBeUndefined();
    expect(sentTexts()).toContain(
      "Session cleared. Send a new message to start fresh.",
    );
  });

  it("/new tolerates an already-deleted session", async () => {
    client.setSession("555", "sess-gone");
    await bot.handleUpdate(textUpdate("/new") as never);
    expect(fake.deleted).toEqual(["sess-gone"]);
    expect(client.getSessionId("555")).toBeUndefined();
    expect(sentTexts()).toContain(
      "Session cleared. Send a new message to start fresh.",
    );
  });

  it("/status reports server, version, sessions and model", async () => {
    await bot.handleUpdate(textUpdate("/status") as never);
    const text = sentTexts().find((t) => t.includes("Status"));
    expect(text).toContain(
      `Server: <code>http://127.0.0.1:${fake.port}</code>`,
    );
    expect(text).toContain("Version: 0.1.15");
    expect(text).toContain("Sessions: 0");
    expect(text).toContain("Agent: <code>build</code>");
  });

  it("/sessions lists sessions and a numeric reply switches to one", async () => {
    fake.sessions.set("sess-aaa", { title: "First topic" });
    fake.sessions.set("sess-bbb", { title: "Second topic" });
    await bot.handleUpdate(textUpdate("/sessions") as never);
    const list = sentTexts().find(
      (t) => t.includes("Sessions") && t.includes("1."),
    );
    expect(list).toContain("sess-aaa");
    expect(list).toContain("First topic");

    // Numeric reply switches to session #2.
    await handleText("2");
    const switchMsg = sentTexts().find((t) =>
      t.includes("Switched to session"),
    );
    expect(switchMsg).toContain("sess-bbb");
    expect(client.getSessionId("555")).toBe("sess-bbb");

    // The next prompt goes to the switched session (no new session created).
    await handleText("continue here");
    await waitFor(() => fake.promptBodies.length > 0);
    expect(fake.sessionCreates).toBe(0);
    expect(client.getSessionId("555")).toBe("sess-bbb");
  });

  it("treats ordinary text containing digits as chat, not a session switch", async () => {
    await handleText("use port 3000 please");
    await waitFor(() => fake.promptBodies.length > 0);
    expect(fake.promptBodies[0].parts).toEqual([
      { type: "text", text: "use port 3000 please" },
    ]);
  });

  it("/delete removes the current session", async () => {
    client.setSession("555", "sess-mine");
    fake.sessions.set("sess-mine", { title: "mine" });
    await bot.handleUpdate(textUpdate("/delete") as never);
    expect(fake.deleted).toEqual(["sess-mine"]);
    expect(client.getSessionId("555")).toBeUndefined();
    expect(sentTexts()).toContain("Session deleted.");
  });
});

describe("model and agent commands", () => {
  it("/model sets the model for subsequent prompts", async () => {
    await bot.handleUpdate(textUpdate("/model deepseek/deepseek-v4") as never);
    expect(sentTexts()).toContain("Model → <code>deepseek/deepseek-v4</code>");
    await handleText("go");
    await waitFor(() => fake.promptBodies.length > 0);
    expect(fake.promptBodies[0].model).toEqual({
      providerID: "deepseek",
      modelID: "deepseek-v4",
    });
  });

  it("/use sets the agent and /use without args lists primary agents", async () => {
    await bot.handleUpdate(textUpdate("/use") as never);
    const list = sentTexts().find((t) => t.includes("Agent</b>"));
    expect(list).toContain("<code>build</code>");
    expect(list).toContain("<code>plan</code>");
    expect(list).toContain("<code>compose</code>");
    // subagents are not listed
    expect(list).not.toContain("explorer");

    await bot.handleUpdate(textUpdate("/use plan") as never);
    expect(sentTexts()).toContain("Agent → <code>plan</code>");
    await handleText("go");
    await waitFor(() => fake.promptBodies.length > 0);
    expect(fake.promptBodies[0].agent).toBe("plan");
  });

  it("/compose forces the compose agent", async () => {
    await handleText("/compose build a to-do app");
    await waitFor(() => fake.promptBodies.length > 0);
    expect(fake.promptBodies[0].agent).toBe("compose");
    expect(fake.promptBodies[0].parts).toEqual([
      { type: "text", text: "build a to-do app" },
    ]);
  });

  it("rejects unavailable Agent selections and guides /compose on current servers", async () => {
    fake.agents = [
      { name: "build", mode: "primary" },
      { name: "plan", mode: "primary" },
    ];
    await handleText("/use plan");
    await handleText("/use");
    const list = sentTexts().find((text) => text.includes("Agent</b>"));
    expect(list).toContain("<code>build</code>");
    expect(list).not.toContain("compose");

    await handleText("/use compose");
    expect(sentTexts().at(-1)).toContain("That agent is unavailable");
    expect(client.getAgent("555")).toBe("plan");

    await handleText("/compose build a to-do app");
    expect(sentTexts().at(-1)).toContain("/compose-next skill");
    expect(fake.promptBodies).toEqual([]);
    expect(client.getAgent("555")).toBe("plan");

    await handleText("/use build");
    const message = "Use the /compose-next skill to build a to-do app.";
    await handleText(message);
    expect(fake.promptBodies[0]).toMatchObject({
      agent: "build",
      parts: [{ type: "text", text: message }],
    });
  });

  it("keeps the current Agent when the server's Agent list cannot be loaded", async () => {
    await handleText("/use plan");
    fake.agents = undefined;

    for (const command of [
      "/use",
      "/use build",
      "/compose inspect the project",
    ]) {
      await handleText(command);
      expect(sentTexts().at(-1)).toContain("Could not load agents");
    }

    expect(client.getAgent("555")).toBe("plan");
    expect(fake.promptBodies).toEqual([]);
  });

  it("reports an empty Agent list without inventing available choices", async () => {
    fake.agents = [];
    await handleText("/use");
    expect(sentTexts()).toEqual(["MiMo Code returned no selectable agents."]);
  });

  it("/max sets variant=max on the prompt", async () => {
    await handleText("/max hard task");
    await waitFor(() => fake.promptBodies.length > 0);
    expect(fake.promptBodies[0].variant).toBe("max");
  });

  it("/think shows reasoning parts even when showReasoning is off", async () => {
    client.startEvents().catch(() => {});
    const run = handleText("/think why is the sky blue");
    await waitFor(() => fake.promptBodies.length > 0);
    const sessionId = fake.sessions.keys().next().value as string;
    fake.pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "reasoning",
          text: "because of rayleigh scattering",
          time: { end: 1 },
        },
      },
    });
    fake.pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "text",
          text: "ok",
          time: { end: 2 },
        },
      },
    });
    await run;
    await waitFor(() => sentTexts().some((t) => t.includes("rayleigh")), 3000);
    expect(sentTexts().some((t) => t.includes("💭 思考:"))).toBe(true);
  });

  it("hides reasoning parts when showReasoning is off and /think was not used", async () => {
    client.startEvents().catch(() => {});
    const run = handleText("plain question");
    await waitFor(() => fake.promptBodies.length > 0);
    const sessionId = fake.sessions.keys().next().value as string;
    fake.pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "reasoning",
          text: "hidden reasoning",
          time: { end: 1 },
        },
      },
    });
    fake.pushEvent({
      type: "message.part.updated",
      properties: {
        part: {
          sessionID: sessionId,
          type: "text",
          text: "done",
          time: { end: 2 },
        },
      },
    });
    await run;
    expect(sentTexts().some((t) => t.includes("hidden reasoning"))).toBe(false);
    expect(sentTexts().some((t) => t.includes("💭"))).toBe(false);
  });
});

describe("long content document fallback", () => {
  it("sends a document when the response exceeds the chunk threshold", async () => {
    // formatLong chunks at 3500 chars; 8 blocks ≈ 27k chars → 8+ chunks,
    // past the DOCUMENT_FALLBACK_THRESHOLD of 5.
    const longText = Array.from(
      { length: 8 },
      (_, i) => `第 ${i} 段 ${"内容行\n".repeat(900)}`,
    ).join("\n\n");
    expect(longText.length).toBeGreaterThan(3500 * 6);
    fake.responseParts = [{ type: "text", text: longText }];
    await handleText("give me a long answer");
    await waitFor(() => api.some((c) => c.method === "sendDocument"), 3000);
    expect(api.some((c) => c.method === "sendDocument")).toBe(true);
    // The flood of inline messages did not happen.
    expect(
      api.filter((c) => c.method === "sendMessage").length,
    ).toBeLessThanOrEqual(1);
  });
});

describe("permission flow", () => {
  it("prompts as buttons and answers with the chosen reply once", async () => {
    client.startEvents().catch(() => {});
    client.setSession("555", "sess-perm");
    await waitFor(() => fake.sseConnections > 0);
    fake.pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-42",
        permission: "bash",
        patterns: ["npm install"],
        sessionID: "sess-perm",
      },
    });
    await waitFor(() => api.some((c) => c.method === "sendMessage"), 3000);
    const prompt = api.find((c) => c.method === "sendMessage");
    expect(String(prompt?.payload.text)).toContain("🔐 权限请求");
    expect(String(prompt?.payload.text)).toContain("bash");
    const kb = prompt?.payload.reply_markup as
      | {
          inline_keyboard: Array<
            Array<{ text: string; callback_data: string }>
          >;
        }
      | undefined;
    const buttons = (kb?.inline_keyboard ?? []).flat();
    expect(buttons.map((b) => b.callback_data.split(":")[2])).toEqual([
      "once",
      "always",
      "reject",
    ]);

    // Press "always".
    const alwaysButton = buttons.find((b) =>
      b.callback_data.endsWith(":always"),
    );
    expect(alwaysButton).toBeDefined();
    await bot.handleUpdate(
      callbackUpdate(alwaysButton?.callback_data ?? "") as never,
    );
    expect(fake.permissionReplies).toEqual([
      { id: "perm-42", reply: "always" },
    ]);
    expect(api.some((c) => c.method === "answerCallbackQuery")).toBe(true);

    // The fake echoes permission.replied for relayed replies exactly like
    // the real server does. The bot untracked the ask before the round
    // trip, so the echo must NOT expire the prompt or notify the user.
    await new Promise((r) => setTimeout(r, 100));
    expect(api.some((c) => c.method === "editMessageReplyMarkup")).toBe(false);
    expect(sentTexts().some((t) => t.includes("已失效"))).toBe(false);

    // The token is single-use: a replay must be reported as expired.
    const before = fake.permissionReplies.length;
    await bot.handleUpdate(
      callbackUpdate(alwaysButton?.callback_data ?? "") as never,
    );
    const answer = api.filter((c) => c.method === "answerCallbackQuery").pop();
    expect(String(answer?.payload.text)).toContain("expired or invalid");
    expect(fake.permissionReplies.length).toBe(before);
  });

  it("backstop sweep expires prompts whose ask vanished silently", async () => {
    // The sweeper is the only cleanup when NO resolution event arrives
    // (SSE gap during a disconnect, lost echo). Drive the same function
    // the interval calls, with a clock past the TTL.
    client.startEvents().catch(() => {});
    client.setSession("555", "sess-perm");
    await waitFor(() => fake.sseConnections > 0);
    fake.pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-sweep",
        permission: "bash",
        patterns: ["*"],
        sessionID: "sess-perm",
      },
    });
    await waitFor(
      () =>
        api.some((c) => c.method === "sendMessage" && c.payload.reply_markup),
      3000,
    );
    await new Promise((r) => setTimeout(r, 50)); // let the send .then record messageId

    const swept = sweepExpired(Date.now() + 11 * 60_000);
    expect(swept).toBe(1);
    const edit = api.find((c) => c.method === "editMessageReplyMarkup");
    expect(Number(edit?.payload.chat_id)).toBe(555);
    expect(
      sentTexts().some((t) => t.includes("已失效") && t.includes("已过期")),
    ).toBe(true);
    // Sweeping again must be a no-op — the entry is gone.
    expect(sweepExpired(Date.now() + 11 * 60_000)).toBe(0);
  });

  it("expires the buttons when the server resolves an unanswered ask", async () => {
    client.startEvents().catch(() => {});
    client.setSession("555", "sess-perm");
    await waitFor(() => fake.sseConnections > 0);
    fake.pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-77",
        permission: "bash",
        patterns: ["rm -rf /tmp/x"],
        sessionID: "sess-perm",
      },
    });
    await waitFor(() => api.some((c) => c.method === "sendMessage"), 3000);
    const prompt = api.find(
      (c) => c.method === "sendMessage" && c.payload.reply_markup,
    );
    expect(prompt).toBeDefined();
    const kb = prompt?.payload.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    const buttonData = kb.inline_keyboard.flat()[0]?.callback_data ?? "";

    // Another client (or the ask timeout) decides without the bot.
    fake.pushEvent({
      type: "permission.replied",
      properties: {
        sessionID: "sess-perm",
        requestID: "perm-77",
        reply: "reject",
      },
    });
    await waitFor(
      () => api.some((c) => c.method === "editMessageReplyMarkup"),
      3000,
    );
    const edit = api.find((c) => c.method === "editMessageReplyMarkup");
    expect(Number(edit?.payload.chat_id)).toBe(555);
    expect(typeof edit?.payload.message_id).toBe("number");
    // The markup must be replaced (with an empty keyboard), not omitted —
    // omitting it leaves the dead buttons visible.
    expect(edit?.payload.reply_markup).toBeDefined();

    const notices = api
      .filter((c) => c.method === "sendMessage")
      .map((c) => String(c.payload.text ?? ""));
    // permission.replied carries no reason discriminator, so the notice
    // must NOT claim a timeout — it hedges.
    expect(
      notices.some((t) => t.includes("已失效") && t.includes("已被拒绝")),
    ).toBe(true);
    expect(notices.some((t) => t.includes("120s") || t.includes("30s"))).toBe(
      false,
    );

    // The dead button now reports the prompt as expired.
    await bot.handleUpdate(callbackUpdate(buttonData) as never);
    const answer = api.filter((c) => c.method === "answerCallbackQuery").pop();
    expect(String(answer?.payload.text)).toContain("expired or invalid");
  });

  it("strips buttons and hedges the reason on a server-side reject", async () => {
    const timedConfig: Config = { ...config, permissionAskTimeoutMs: 30_000 };
    const timedServer = new MimoServer({
      ...timedConfig,
      servePort: fake.port,
    });
    const timedClient = new MimoClient(timedConfig, timedServer);
    const created = createBot(timedConfig, {
      server: timedServer,
      client: timedClient,
    });
    const localApi = interceptTelegramApi(created.bot);
    await created.bot.init();
    timedClient.setSession("555", "sess-perm2");
    timedClient.startEvents().catch(() => {});
    await waitFor(() => fake.sseConnections > 0);
    fake.pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-88",
        permission: "edit",
        patterns: ["src/x.ts"],
        sessionID: "sess-perm2",
      },
    });
    await waitFor(
      () =>
        localApi.some(
          (c) => c.method === "sendMessage" && c.payload.reply_markup,
        ),
      3000,
    );

    fake.pushEvent({
      type: "permission.replied",
      properties: {
        sessionID: "sess-perm2",
        requestID: "perm-88",
        reply: "reject",
      },
    });
    await waitFor(
      () => localApi.some((c) => c.method === "editMessageReplyMarkup"),
      3000,
    );
    const notice = localApi
      .filter((c) => c.method === "sendMessage")
      .map((c) => String(c.payload.text ?? ""))
      .find((t) => t.includes("已失效"));
    expect(notice).toBeDefined();
    expect(notice).toContain("超时自动拒绝，或在其他客户端处理");
    expect(notice).not.toContain("30s");
    await timedClient.stopEvents();
  });

  it("rejects a permission for a session no chat is tracking", async () => {
    client.startEvents().catch(() => {});
    await waitFor(() => fake.sseConnections > 0);
    fake.pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-orphan",
        permission: "bash",
        patterns: ["*"],
        sessionID: "sess-orphan",
      },
    });
    await waitFor(() => fake.permissionReplies.length > 0, 3000);
    expect(fake.permissionReplies).toEqual([
      { id: "perm-orphan", reply: "reject" },
    ]);
  });

  it("auto-approves when skipPermissions is enabled", async () => {
    const autoConfig: Config = { ...config, skipPermissions: true };
    const autoServer = new MimoServer({ ...autoConfig, servePort: fake.port });
    const autoClient = new MimoClient(autoConfig, autoServer);
    const created = createBot(autoConfig, {
      server: autoServer,
      client: autoClient,
    });
    interceptTelegramApi(created.bot);
    await created.bot.init();
    autoClient.startEvents().catch(() => {});
    await waitFor(() => fake.sseConnections > 0);
    fake.pushEvent({
      type: "permission.asked",
      properties: {
        id: "perm-auto",
        permission: "bash",
        patterns: ["*"],
        sessionID: "sess-1",
      },
    });
    await waitFor(() => fake.permissionReplies.length > 0, 3000);
    expect(fake.permissionReplies).toEqual([
      { id: "perm-auto", reply: "once" },
    ]);
    // No prompt message is sent to the user.
    expect(api.some((c) => c.method === "sendMessage")).toBe(false);
    await autoClient.stopEvents();
  });
});

describe("cancel semantics", () => {
  it("continues polling after an Agent lookup stops responding", async () => {
    fake.agentResponseDelayMs = 4000;
    const task = handleText("/use plan");
    await task;
    expect(sentTexts()).toContain(
      "Could not load agents from MiMo Code. Check /status and try again.",
    );
    expect(client.getAgent("555")).toBeUndefined();
    await handleText("/cancel");
    expect(sentTexts()).toContain("No task running.");
  });

  it("processes permission replies and /cancel behind a prompt in long polling", async () => {
    fake.promptResponseDelayMs = 1200;
    void client.startEvents();
    await waitFor(() => fake.sseConnections > 0);
    let polls = 0;
    const batch = (...updates: Update[]) =>
      ({ ok: true, result: updates }) as never;
    bot.api.config.use(async (prev, method, payload, signal) => {
      if (method !== "getUpdates") return prev(method, payload, signal);
      if (++polls === 1) {
        return batch({ ...textUpdate("stalled prompt"), update_id: 1 });
      }
      if (polls === 2) {
        await waitFor(() => fake.promptBodies.length === 1);
        fake.pushEvent({
          type: "permission.asked",
          properties: {
            id: "perm-polling",
            permission: "bash",
            patterns: ["echo fixture"],
            sessionID: client.getSessionId("555"),
          },
        });
        const getButton = () =>
          api.find(
            (call) =>
              call.method === "sendMessage" && call.payload.reply_markup,
          )?.payload.reply_markup as
            | { inline_keyboard: Array<Array<{ callback_data: string }>> }
            | undefined;
        await waitFor(() => !!getButton());
        const button = getButton()?.inline_keyboard[0][0].callback_data ?? "";
        return batch({ ...callbackUpdate(button), update_id: 2 });
      }
      if (polls === 3) {
        return batch({ ...textUpdate("/cancel"), update_id: 3 });
      }
      await Bun.sleep(10);
      return batch();
    });
    const polling = bot.start();
    try {
      await waitFor(() => sentTexts().includes("Task cancelled."), 800);
      await waitFor(() => fake.disconnected === 1, 800);
      expect(fake.aborted).toHaveLength(1);
      expect(fake.permissionReplies).toEqual([
        { id: "perm-polling", reply: "once" },
      ]);
      expect(sentTexts()).not.toContain("model answer");
    } finally {
      await bot.stop();
      await polling;
    }
  });

  it("/cancel aborts the running task", async () => {
    fake.promptResponseDelayMs = 600;
    const first = handleText("long task");
    await waitFor(() => fake.promptBodies.length > 0);
    await bot.handleUpdate(textUpdate("/cancel") as never);
    expect(sentTexts()).toContain("Task cancelled.");
    expect(fake.aborted).toHaveLength(1);
    await first;
  });

  it("reports uncertainty before admission and confirms only after retrying cancellation", async () => {
    fake.messageBehavior = "queued";
    fake.queueAcknowledgementDelayMs = 400;
    const task = handleText("wait for admission");
    await waitFor(() => fake.promptBodies.length === 1);
    await handleText("/cancel");
    expect(sentTexts()).toEqual([
      "Could not cancel the task: MiMo has not acknowledged this task yet. Try cancelling again once it responds.",
    ]);
    expect(fake.aborted).toEqual([]);
    await task;
    await handleText("/cancel");
    expect(sentTexts().at(-1)).toBe("Task cancelled.");
    expect(fake.aborted).toHaveLength(1);
  });

  it("/cancel with nothing running says so", async () => {
    await bot.handleUpdate(textUpdate("/cancel") as never);
    expect(sentTexts()).toContain("No task running.");
  });
});
