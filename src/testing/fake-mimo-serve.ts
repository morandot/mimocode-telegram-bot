import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

/**
 * A protocol-faithful stand-in for `mimo serve` 0.1.15, modelled on captured
 * traffic from a real server (see tests/e2e-real.ts):
 *
 * - `/global/health` answers `{ healthy: true, version }` (real shape).
 * - Every instance route requires `?directory=` to match the expected work
 *   directory and answers 403 `{ code: "directory_not_allowed", ... }`
 *   otherwise (real InstanceMiddleware behaviour).
 * - The prompt endpoint streams keep-alive whitespace before the final JSON
 *   envelope `{ info, parts }` (real heartbeat behaviour), and a failed run
 *   yields whitespace-only or empty bodies — the error then travels via the
 *   SSE `session.error` event.
 * - Busy sessions answer 409 `{ data: { name: "BusyError", ... } }`.
 * - Permission replies accept only "once" | "always" | "reject".
 *
 * Tests drive it through the same MimoServer/MimoClient pair the bot uses.
 */
export class FakeMimoServe {
  server: Server;
  port = 0;
  /** sessionID → title, mirroring the server-owned session store. */
  sessions = new Map<string, { title: string }>();
  /** Bodies received by the prompt endpoint, in order. */
  promptBodies: Array<Record<string, unknown>> = [];
  permissionReplies: Array<{ id: string; reply: unknown }> = [];
  aborted: string[] = [];
  deleted: string[] = [];
  sseConnections = 0;
  /** Parts returned by a successful message response. */
  responseParts: Array<Record<string, unknown>> = [];
  messageBehavior:
    | "resolve"
    | "hang"
    | "404"
    | "409"
    | "409-then-resolve"
    | "queued"
    | "204"
    | "model-error"
    | "stale-200"
    | "202-then-drop"
    | "drop"
    | "whitespace-only" = "resolve";
  queueAcknowledgementDelayMs = 0;
  promptResponseDelayMs = 10;
  queuedReceipt: Record<string, unknown> | null = { state: "accepted" };
  temporaryReceiptFailures = 0;
  queuedDelivery: Record<string, unknown> | null = null;
  abortResponseDelayMs = 0;
  /**
   * GET /session/{id} answers for known ids and 404s for unknown ones —
   * real serve always knows its sessions. Flip to false to simulate a
   * legacy server where the endpoint 404s unconditionally.
   */
  strictSessionGet = true;
  /** Artificial delay (ms) before a POST /session responds. */
  createDelayMs = 0;
  sessionCreates = 0;
  /** When false, ?directory is not validated (simulates an old server). */
  enforceDirectory = true;
  /** Every instance-scoped request: { method, pathname, directory|null }. */
  requestLog: Array<{
    method: string;
    pathname: string;
    directory: string | null;
  }> = [];
  /** Requests whose client disconnected before completion. */
  disconnected = 0;
  version = "0.1.15";
  unavailableHealthChecks = 0;
  agentResponseDelayMs = 0;
  agents: Array<{ name: string; mode: string }> | undefined = [
    { name: "build", mode: "primary" },
    { name: "plan", mode: "primary" },
    { name: "compose", mode: "primary" },
    { name: "explorer", mode: "subagent" },
    { name: "general", mode: "all" },
  ];
  /** POST /permission/ask-timeout bodies (policy probe). */
  askTimeouts: Array<number | null> = [];
  /** POST /question/never-ask bodies (policy probe). */
  neverAsk: Array<Record<string, unknown>> = [];
  /** When false, the policy endpoints answer 404 (pre-0.1.15 servers). */
  supportsPolicyEndpoints = true;

  private sseResponses: ServerResponse[] = [];
  private seq = 0;
  private readonly expectedDirectory: string;

  constructor(expectedDirectory = "/tmp") {
    this.expectedDirectory = expectedDirectory;
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async listen(): Promise<number> {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    if (address === null || typeof address === "string") return 4096;
    return address.port;
  }

  async close(): Promise<void> {
    for (const res of this.sseResponses) res.end();
    this.sseResponses = [];
    this.server.close();
  }

  /** requestId → sessionID, learned from pushed permission.asked events so
   *  relayed replies can be echoed like the real server does. */
  private askedSessions = new Map<string, string>();

  /** Push an event to every connected /event stream. */
  pushEvent(event: Record<string, unknown>): void {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    if (event.type === "permission.asked") {
      const p = event.properties as Record<string, unknown> | undefined;
      if (p) this.askedSessions.set(String(p.id), String(p.sessionID));
    }
    for (const res of this.sseResponses) res.write(frame);
  }

  /** Interleave an SSE comment frame; parsers must skip it silently. */
  pushSseComment(comment: string): void {
    for (const res of this.sseResponses) res.write(`: ${comment}\n\n`);
  }

  /** Forcibly close every /event stream to test reconnect behaviour. */
  dropSseConnections(): void {
    for (const res of [...this.sseResponses]) res.destroy();
  }

  private checkDirectory(url: URL): boolean {
    return (
      !this.enforceDirectory ||
      url.searchParams.get("directory") === this.expectedDirectory
    );
  }

  private denyDirectory(res: ServerResponse, url: URL): void {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        code: "directory_not_allowed",
        error:
          "Access denied: directory must be within the server's working directory",
        directory: url.searchParams.get("directory") ?? "",
      }),
    );
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    this.requestLog.push({
      method,
      pathname: url.pathname,
      directory: url.searchParams.get("directory"),
    });

    if (method === "GET" && url.pathname === "/global/health") {
      if (this.unavailableHealthChecks > 0) {
        this.unavailableHealthChecks--;
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ healthy: true, version: this.version }));
      return;
    }

    // Instance routes are directory-guarded (health above is global-scoped).
    if (!this.checkDirectory(url)) {
      this.denyDirectory(res, url);
      return;
    }

    if (method === "GET" && url.pathname === "/event") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      // Real serve flushes the stream immediately with server.connected;
      // without a first write the client's fetch never sees response heads.
      res.write(`data: {"type":"server.connected","properties":{}}\n\n`);
      this.sseConnections++;
      this.sseResponses.push(res);
      req.on("close", () => {
        this.sseResponses = this.sseResponses.filter((r) => r !== res);
      });
      return;
    }

    if (method === "POST" && url.pathname === "/session") {
      this.sessionCreates++;
      if (this.createDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.createDelayMs));
      }
      const body = await readJson(req);
      const id = `sess-${++this.seq}`;
      this.sessions.set(id, { title: String(body.title ?? "") });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id }));
      return;
    }

    if (method === "GET" && url.pathname === "/session") {
      const list = [...this.sessions.entries()].map(([id, s]) => ({
        id,
        title: s.title,
        time: { created: 1, updated: 2 },
      }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(list));
      return;
    }

    const receiptRoute = /^\/session\/([^/]+)\/receipt\/receipt-fixture$/.exec(
      url.pathname,
    );
    if (
      method === "GET" &&
      receiptRoute &&
      this.queuedReceipt &&
      this.sessions.has(receiptRoute[1])
    ) {
      if (this.temporaryReceiptFailures > 0) {
        this.temporaryReceiptFailures--;
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "receipt-fixture",
          lane: { sessionID: receiptRoute[1], agentID: "main" },
          inputMessageID: "msg_queued_input",
          ...this.queuedReceipt,
        }),
      );
      return;
    }

    const deliveryRoute =
      /^\/session\/([^/]+)\/message\/msg_queued_reply$/.exec(url.pathname);
    if (method === "GET" && deliveryRoute && this.queuedDelivery) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          info: {
            id: "msg_queued_reply",
            parentID: "msg_queued_input",
            sessionID: deliveryRoute[1],
            role: "assistant",
            finish: "stop",
          },
          ...this.queuedDelivery,
        }),
      );
      return;
    }

    if (
      method === "GET" &&
      url.pathname.startsWith("/session/") &&
      this.strictSessionGet
    ) {
      const id = url.pathname.slice("/session/".length);
      if (!this.sessions.has(id)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Session not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ id, title: this.sessions.get(id)?.title ?? "" }),
      );
      return;
    }

    if (method === "DELETE" && url.pathname.startsWith("/session/")) {
      const id = url.pathname.slice("/session/".length);
      this.deleted.push(id);
      this.sessions.delete(id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }

    if (
      method === "POST" &&
      url.pathname.startsWith("/session/") &&
      url.pathname.endsWith("/message")
    ) {
      const body = await readJson(req);
      this.promptBodies.push(body);
      if (this.messageBehavior === "204") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (this.messageBehavior === "queued") {
        const sessionID = url.pathname.slice(
          "/session/".length,
          -"/message".length,
        );
        if (this.queueAcknowledgementDelayMs > 0) {
          await sleep(this.queueAcknowledgementDelayMs);
        }
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            info: { id: "msg_queued_input", sessionID, role: "user" },
            parts: body.parts,
            receiptId: "receipt-fixture",
          }),
        );
        return;
      }
      if (this.messageBehavior === "202-then-drop") {
        // Admitted, then the connection dies before the acknowledgement is
        // readable. The client must keep the task tracked.
        res.writeHead(202, { "Content-Type": "application/json" });
        res.write('{"receiptId":');
        await sleep(20);
        req.socket.destroy();
        return;
      }
      if (this.messageBehavior === "drop") {
        // The connection dies after the request was accepted but before any
        // status was sent, so admission is unknown to the client.
        await sleep(20);
        req.socket.destroy();
        return;
      }
      if (this.messageBehavior === "404") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Session not found" }));
        return;
      }
      if (
        this.messageBehavior === "409" ||
        this.messageBehavior === "409-then-resolve"
      ) {
        if (this.messageBehavior === "409-then-resolve") {
          this.messageBehavior = "resolve";
        }
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: { name: "BusyError", data: { message: "session busy" } },
          }),
        );
        return;
      }
      if (this.messageBehavior === "hang") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write(" ");
        res.on("close", () => {
          if (!res.writableEnded) this.disconnected++;
        });
        return;
      }
      if (this.messageBehavior === "whitespace-only") {
        // Real 0.1.15 failure shape: keep-alive spaces, no JSON, run failed
        // and the actual cause only travels over session.error.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write("  ");
        await sleep(30);
        res.end("  \n");
        return;
      }
      if (this.messageBehavior === "stale-200") {
        // serve < v0.1.10 answers 200 + empty body for missing sessions.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (this.messageBehavior === "model-error") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            info: {
              error: {
                name: "APIError",
                data: { message: "Unsupported model mimo-auto" },
              },
            },
            parts: [],
          }),
        );
        return;
      }
      // resolve: stream keep-alive whitespace like the real server, then the
      // JSON envelope. Whitespace around JSON is legal and must parse.
      res.writeHead(200, { "Content-Type": "application/json" });
      res.on("close", () => {
        if (!res.writableEnded) this.disconnected++;
      });
      res.write(" ");
      await sleep(this.promptResponseDelayMs);
      res.end(` ${JSON.stringify({ parts: this.responseParts })} `);
      return;
    }

    if (
      method === "POST" &&
      url.pathname.startsWith("/session/") &&
      url.pathname.endsWith("/abort")
    ) {
      const id = url.pathname.slice("/session/".length, -"/abort".length);
      this.aborted.push(id);
      if (this.abortResponseDelayMs > 0) await sleep(this.abortResponseDelayMs);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(true));
      return;
    }

    if (
      method === "POST" &&
      url.pathname.startsWith("/permission/") &&
      url.pathname.endsWith("/reply")
    ) {
      const id = url.pathname.slice("/permission/".length, -"/reply".length);
      const body = await readJson(req);
      // Real server validates the reply literal.
      if (!["once", "always", "reject"].includes(String(body.reply))) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid reply" }));
        return;
      }
      this.permissionReplies.push({ id, reply: body.reply });
      // Upstream Permission.reply publishes Event.Replied for EVERY processed
      // reply (bus.publish before the Deferred resolution), so the stream
      // echoes relayed replies too. A reply for an unknown request is a
      // silent no-op — no echo.
      const sessionID = this.askedSessions.get(id);
      if (sessionID !== undefined) {
        this.askedSessions.delete(id);
        this.pushEvent({
          type: "permission.replied",
          properties: { sessionID, requestID: id, reply: body.reply },
        });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }

    if (method === "GET" && url.pathname === "/agent") {
      if (this.agentResponseDelayMs > 0) await sleep(this.agentResponseDelayMs);
      if (this.agents === undefined) {
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(this.agents));
      return;
    }

    // Instance-scoped runtime policy (serve >= 0.1.15). Real serve answers
    // bare JSON scalars: GET → current value, POST → the value it settled on.
    if (
      this.supportsPolicyEndpoints &&
      url.pathname === "/permission/ask-timeout"
    ) {
      if (method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(this.askTimeouts.at(-1) ?? null));
        return;
      }
      if (method === "POST") {
        const body = await readJson(req);
        const ms = body.ms;
        // Real validator: z.number().int().positive().nullable().
        if (
          ms !== null &&
          !(typeof ms === "number" && Number.isInteger(ms) && ms > 0)
        ) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid ms" }));
          return;
        }
        this.askTimeouts.push(ms as number | null);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(ms));
        return;
      }
    }

    if (
      this.supportsPolicyEndpoints &&
      url.pathname === "/question/never-ask"
    ) {
      if (method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(this.neverAsk.at(-1)?.enabled === true));
        return;
      }
      if (method === "POST") {
        const body = await readJson(req);
        if (typeof body.enabled !== "boolean") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid enabled" }));
          return;
        }
        this.neverAsk.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body.enabled));
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  }
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      try {
        resolve(body ? (JSON.parse(body) as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
