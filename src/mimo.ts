import { type ChildProcess, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "./config.js";

export type MimoResponse = {
  readonly content: string;
  readonly sessionId?: string;
  readonly queued?: true;
};

export type SendMessageOpts = {
  model?: string;
  agent?: string;
  /** Show reasoning parts for this run regardless of MIMO_SHOW_REASONING. */
  thinking?: boolean;
  variant?: string;
  onEvent?: (event: Record<string, unknown>) => void;
  onQueued?: () => void;
};

/** A permission request that needs an interactive decision from the user. */
export type PermissionRequest = {
  readonly requestId: string;
  readonly permission: string;
  readonly patterns: readonly string[];
  readonly sessionId: string;
};

/**
 * A previously-tracked permission ask that got answered without the bot
 * (ask timeout auto-reject, or a decision made in another client).
 */
export type PermissionResolved = {
  readonly requestId: string;
  readonly sessionId: string;
  readonly reply: string;
};

export type SessionInfo = {
  readonly id: string;
  readonly title: string;
  readonly updated: number;
};

/**
 * A run event in the same shape the old `mimo run --format json` protocol
 * used, so event rendering stays identical across the architecture change.
 */
export type RunEvent = {
  readonly type: string;
  readonly sessionID: string;
  readonly part?: Record<string, unknown>;
  readonly error?: Record<string, unknown>;
};

/** Thrown when the server answers 404 for a session-scoped request. */
export class SessionNotFoundError extends Error {
  constructor(path: string) {
    super(`Session not found: ${path}`);
    this.name = "SessionNotFoundError";
  }
}

/**
 * Thrown when the server answers 409 for a prompt. Serve 0.1.15 returns
 * 409 BusyError instead of queueing when the session's runner is still busy
 * with a previous (e.g. aborted-but-not-yet-idle) prompt.
 */
export class SessionBusyError extends Error {
  constructor(path: string) {
    super(`Session busy: ${path}`);
    this.name = "SessionBusyError";
  }
}

/**
 * Thrown when the receipt route answers 404 but the session itself still
 * exists. A vanished receipt means the queue entry is gone; it does NOT
 * prove the session was deleted, so callers must not treat it as such.
 */
export class ReceiptNotFoundError extends Error {
  constructor(receiptId: string) {
    super(`Queue receipt not found: ${receiptId}`);
    this.name = "ReceiptNotFoundError";
  }
}

class InvalidQueueReceiptError extends Error {
  constructor() {
    super("Invalid queue receipt");
    this.name = "InvalidQueueReceiptError";
  }
}

export class TaskCancelledError extends Error {
  constructor() {
    super("Task cancelled");
    this.name = "TaskCancelledError";
  }
}

class ServerResponseError extends Error {
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(`mimo server error ${status}: ${detail}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Upper bound for the optional server-policy calls. They run against servers
 * the bot may not fully control (external MIMO_API_URL), so they must never
 * hang the event stream or a command handler.
 */
const POLICY_REQUEST_TIMEOUT_MS = 10_000;
const PRE_RESPONSE_EVENT_LIMIT = 256;

/** "provider/model" → { providerID, modelID } for the session message API. */
export function parseModel(ref: string): {
  providerID: string;
  modelID: string;
} {
  const idx = ref.indexOf("/");
  if (idx === -1) return { providerID: ref, modelID: ref };
  return { providerID: ref.slice(0, idx), modelID: ref.slice(idx + 1) };
}

/**
 * Convert a server SSE event into the run-event shape consumed by the bot's
 * formatters. Only terminal part states are surfaced, mirroring the emit()
 * logic in MiMoCode's cli run command.
 */
export function toRunEvent(
  event: Record<string, unknown>,
): RunEvent | undefined {
  if (event.type === "message.part.updated") {
    const properties = event.properties as Record<string, unknown> | undefined;
    const part = properties?.part as Record<string, unknown> | undefined;
    if (!part) return undefined;
    const sessionID = typeof part.sessionID === "string" ? part.sessionID : "";
    const state = part.state as Record<string, unknown> | undefined;
    const time = part.time as { end?: unknown } | undefined;

    if (
      part.type === "tool" &&
      state &&
      (state.status === "completed" || state.status === "error")
    ) {
      return { type: "tool_use", sessionID, part };
    }
    if (part.type === "step-start")
      return { type: "step_start", sessionID, part };
    if (part.type === "step-finish")
      return { type: "step_finish", sessionID, part };
    if (part.type === "text" && time?.end)
      return { type: "text", sessionID, part };
    if (part.type === "reasoning" && time?.end) {
      return { type: "reasoning", sessionID, part };
    }
    return undefined;
  }
  if (event.type === "session.error") {
    const properties = event.properties as Record<string, unknown> | undefined;
    const error = properties?.error as Record<string, unknown> | undefined;
    if (!error) return undefined;
    return {
      type: "error",
      sessionID: String(properties?.sessionID ?? ""),
      error,
    };
  }
  return undefined;
}

/** Extract the session id a server event belongs to, if any. */
export function eventSessionId(
  event: Record<string, unknown>,
): string | undefined {
  const properties = event.properties as Record<string, unknown> | undefined;
  const candidates = [
    properties?.sessionID,
    (properties?.part as Record<string, unknown> | undefined)?.sessionID,
    (properties?.info as Record<string, unknown> | undefined)?.sessionID,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate) return candidate;
  }
  return undefined;
}

/**
 * Parse an SSE byte stream into JSON events. Handles `data:` frames, multi-
 * line data fields, and non-JSON payloads (ignored).
 */
export async function* parseSse(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const event = parseSseFrame(frame);
      if (event) yield event;
    }
  }
  if (buffer.trim()) {
    const event = parseSseFrame(buffer);
    if (event) yield event;
  }
}

function parseSseFrame(frame: string): Record<string, unknown> | undefined {
  let data = "";
  for (const line of frame.split("\n")) {
    if (line.startsWith("data:")) {
      data += `${line.slice(5).trimStart()}\n`;
    }
  }
  if (!data.trim()) return undefined;
  try {
    return JSON.parse(data.trim()) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a work directory to its true path. The server resolves ?directory
 * the same way before keying/filtering sessions, so a symlinked path (e.g.
 * /tmp → /private/tmp on macOS) would silently mismatch: sessions created
 * through the bot would never show up in /session listings. Falls back to
 * the raw path when the directory does not exist (yet).
 */
export function resolveRealPath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * Manages the `mimo serve` process the bot talks to.
 *
 * When MIMO_API_URL is set the server is external and nothing is spawned;
 * otherwise the bot spawns `mimo serve` on MIMO_SERVE_PORT with the work
 * directory as cwd, waits for it to become healthy, and restarts it if it
 * dies (or when the work directory changes).
 */
export class MimoServer {
  private proc: ChildProcess | null = null;
  private stoppingProcess?: Promise<void>;
  private stopping = false;
  private stopGeneration = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStderr = "";
  private readonly port: number;
  private readonly cliPath: string;
  private readonly externalUrl: string | undefined;
  private workDir: string;
  /**
   * Increments on every managed spawn (initial start, crash auto-restart,
   * /workdir restart). Identifies the server PROCESS instance: runtime
   * policy (ask timeout, never-ask) is instance-scoped, so a new generation
   * means it must be re-asserted. External servers keep a static generation
   * — the bot cannot observe their restarts.
   */
  private generation = 0;

  constructor(config: Config) {
    this.port = config.servePort;
    this.cliPath = config.mimoCliPath;
    this.workDir = resolveRealPath(config.mimoWorkDir);
    this.externalUrl = config.mimoApiUrl;
  }

  /** True when the bot owns the serve process. */
  get isManaged(): boolean {
    return this.externalUrl === undefined;
  }

  /** Current managed-server generation (see the field comment). */
  get serverGeneration(): number {
    return this.generation;
  }

  get url(): string {
    return this.externalUrl ?? `http://127.0.0.1:${this.port}`;
  }

  get workdir(): string {
    return this.workDir;
  }

  set workdir(dir: string) {
    this.workDir = resolveRealPath(dir);
  }

  /** Start (or connect to) the server and wait until it answers health. */
  async start(): Promise<void> {
    if (!this.isManaged) {
      await this.waitForHealth(20, 500);
      return;
    }
    this.stopping = false;
    await this.spawnAndWait();
  }

  /** Stop the managed server (no-op for external servers). */
  async stop(): Promise<void> {
    this.stopGeneration++;
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      this.stoppingProcess = (async () => {
        proc.kill("SIGTERM");
        await sleep(1000);
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      })().finally(() => {
        this.stoppingProcess = undefined;
      });
    }
    await this.stoppingProcess;
  }

  /** Stop and start again, picking up a new work directory. */
  async restart(): Promise<void> {
    if (!this.isManaged) return;
    const stopped = this.stop();
    const generation = this.stopGeneration;
    await stopped;
    if (generation !== this.stopGeneration)
      throw new Error("MiMo server stopped");
    this.stopping = false;
    await this.spawnAndWait();
  }

  /** Live health probe; resolves {ok, version}. */
  async health(): Promise<{ ok: boolean; version?: string }> {
    try {
      const res = await fetch(`${this.url}/global/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) return { ok: false };
      const data = (await res.json()) as { version?: string };
      return { ok: true, version: data.version };
    } catch {
      return { ok: false };
    }
  }

  private async spawnAndWait(): Promise<void> {
    if ((await this.health()).ok) {
      throw new Error(
        `A server is already running at ${this.url}. Use MIMO_API_URL to connect to it or choose another MIMO_SERVE_PORT.`,
      );
    }
    if (this.stopping) throw new Error("MiMo server stopped");
    this.lastStderr = "";
    const proc = spawn(this.cliPath, ["serve", "--port", String(this.port)], {
      cwd: this.workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });
    this.proc = proc;
    this.generation++;

    let listening = false;
    let ready = false;
    let startupError: Error | undefined;
    if (proc.stdout) {
      createInterface({ input: proc.stdout }).on("line", (line) => {
        if (line.trim()) console.log(`[mimo serve] ${line}`);
        if (line.trim() === `mimocode server listening on ${this.url}`) {
          listening = true;
        }
      });
    }
    proc.stderr?.on("data", (c: Buffer) => {
      this.lastStderr += c.toString();
      const lines = this.lastStderr.split("\n");
      this.lastStderr = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) console.error(`[mimo serve] ${line.trim()}`);
      }
    });
    proc.on("error", (err) => {
      startupError = err;
    });
    proc.on("exit", (code) => {
      if (this.proc === proc) this.proc = null;
      if (this.stopping || !ready) return;
      console.error(`[mimo serve] exited (code ${code}); restarting in 2s`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.stopping = false;
        this.spawnAndWait().catch((err) => {
          console.error(`[mimo serve] restart failed: ${err.message}`);
        });
      }, 2000);
    });

    try {
      await this.waitForHealth(60, 500, () => {
        if (startupError) throw startupError;
        if (this.stopping) throw new Error("MiMo server stopped");
        if (
          this.proc !== proc ||
          proc.exitCode !== null ||
          proc.signalCode !== null
        ) {
          throw new Error(
            `MiMo server exited before becoming ready${this.lastStderr.trim() ? `: ${this.lastStderr.trim().slice(0, 300)}` : ""}`,
          );
        }
        return listening;
      });
      ready = true;
    } catch (err) {
      if (this.proc === proc) await this.stop();
      throw err;
    }
  }

  private async waitForHealth(
    attempts: number,
    intervalMs: number,
    isListening = () => {
      if (this.stopping) throw new Error("MiMo server stopped");
      return true;
    },
  ): Promise<void> {
    for (let i = 0; i < attempts; i++) {
      if (isListening() && (await this.health()).ok && isListening()) return;
      await sleep(intervalMs);
    }
    const detail = this.lastStderr.trim()
      ? `: ${this.lastStderr.trim().slice(0, 300)}`
      : "";
    throw new Error(`mimo serve failed to become healthy${detail}`);
  }
}

type RunState = {
  sessionId: string;
  onEvent: (event: RunEvent) => void;
  target: RequestTarget;
  stop: (reason: Error) => void;
  abortRequest?: Promise<void>;
  status?: number;
  settled?: boolean;
};

type RequestTarget = { url: string; workdir: string };
type QueuedTurn = {
  kind: "queued";
  sessionId: string;
  receiptId: string;
  inputMessageId: string;
  target: RequestTarget;
  abortRequest?: Promise<void>;
};
type UnconfirmedTurn =
  | QueuedTurn
  | {
      kind: "unknown";
      sessionId: string;
      target: RequestTarget;
      abortRequest?: Promise<void>;
    };

const UNKNOWN_ADMISSION =
  "MiMo may still run it. Use /cancel to stop the session, or check it in MiMo Code.";

type PromptMessage = {
  info?: {
    id?: string;
    sessionID?: string;
    parentID?: string;
    role?: string;
    finish?: string;
    error?: { name?: string; message?: string; data?: { message?: string } };
  };
  parts?: Array<{ type?: string; text?: string }>;
  receiptId?: string;
};

type PromptReceipt = {
  id?: string;
  lane?: { sessionID?: string; agentID?: string };
  inputMessageID?: string;
  state?: string;
  outcome?: string;
  deliveryMessageID?: string;
  error?: string;
};

function messageText(message: PromptMessage | undefined): string | undefined {
  if (!Array.isArray(message?.parts)) return undefined;
  const parts = message.parts.filter(
    (part) => part?.type === "text" && typeof part.text === "string",
  );
  return parts.length ? parts.map((part) => part.text).join("") : undefined;
}

/**
 * HTTP client for a running `mimo serve` (or external MIMO_API_URL server).
 * Sessions map per chat, prompts are sent via the session message endpoint,
 * and a single SSE event stream feeds run rendering + permission prompts.
 */
export class MimoClient {
  private readonly server: MimoServer;
  private readonly skipPermissions: boolean;
  private readonly runTimeoutMs: number;
  private readonly permissionAskTimeoutMs?: number;
  private readonly questionNeverAsk?: boolean;
  private sessions = new Map<string, string>();
  private sessionChats = new Map<string, string>();
  private chatModels = new Map<string, string>();
  private chatAgents = new Map<string, string>();
  private runs = new Map<string, RunState>();
  private sessionReservations = new Map<string, string>();
  private chatRuns = new Map<string, RunState>();
  private detachedTurns = new Map<string, UnconfirmedTurn>();
  /** Chats currently inside sendMessage (including session creation). */
  private runningChats = new Set<string>();
  /** Chats whose /cancel landed before their run was registered. */
  private pendingCancels = new Set<string>();
  private eventController: AbortController | null = null;
  private cachedVersion: string | undefined;
  /** Identity of the server instance (url+workdir+generation) whose runtime
   *  policy state is known to match ours; see ensureServerPolicy(). */
  private policyKey: string | null = null;
  /**
   * Permission asks forwarded to the bot and not yet answered: requestId →
   * sessionId. Used to detect asks the server resolved on its own (the
   * ask-timeout auto-reject publishes permission.replied without a bot
   * reply) so the bot can expire the stale Telegram buttons.
   */
  private pendingAsks = new Map<string, string>();

  /** Called on every permission.asked event (unless skipPermissions). */
  onPermissionRequest?: (request: PermissionRequest) => void;

  /**
   * Called when a permission ask was answered server-side without the bot
   * (ask-timeout auto-reject, or a decision made in another client). Used to
   * expire the stale Telegram buttons.
   */
  onPermissionResolved?: (resolved: PermissionResolved) => void;

  constructor(config: Config, server: MimoServer) {
    this.server = server;
    this.skipPermissions = config.skipPermissions;
    this.runTimeoutMs = config.runTimeoutMs;
    this.permissionAskTimeoutMs = config.permissionAskTimeoutMs;
    this.questionNeverAsk = config.questionNeverAsk;
  }

  // ── per-chat state ──────────────────────────────────

  getWorkDir(): string {
    return this.server.workdir;
  }

  /**
   * Switch the work directory. Restarts a managed server so the new
   * directory takes effect; the event stream reconnects automatically.
   */
  async setWorkDir(workDir: string): Promise<void> {
    // A managed restart terminates running work, and an external server keeps
    // running it in the old directory. Either way the tracked receipts stop
    // describing reality, so refuse while any outcome is unconfirmed.
    await this.assertNoUnconfirmedTurns("switching the workspace");
    const reconnect = this.eventController !== null;
    await this.stopEvents();
    try {
      this.server.workdir = workDir;
      await this.server.restart();
      await this.ensureServerPolicy();
    } finally {
      if (reconnect) void this.startEvents();
    }
  }

  private async assertNoUnconfirmedTurns(action: string): Promise<void> {
    for (const [chatId, turn] of [...this.detachedTurns]) {
      if (turn.kind === "unknown") throw new Error(UNKNOWN_ADMISSION);
      let pending: boolean;
      try {
        pending = await this.isQueuedTurnPending(turn);
      } catch (err) {
        if (err instanceof SessionNotFoundError) {
          if (this.detachedTurns.get(chatId) === turn) {
            this.detachedTurns.delete(chatId);
            this.forgetPendingAsks(turn.sessionId);
          }
          continue;
        }
        if (
          !(err instanceof ReceiptNotFoundError) &&
          !(err instanceof InvalidQueueReceiptError)
        ) {
          throw err;
        }
        throw new Error(
          `A queued task's receipt is unavailable but its session still exists. Use /cancel before ${action}.`,
        );
      }
      if (this.detachedTurns.get(chatId) !== turn) continue;
      if (pending || turn.abortRequest) {
        throw new Error(
          `A queued task may still be running. Use /cancel before ${action}.`,
        );
      }
      this.detachedTurns.delete(chatId);
    }
  }

  clearSession(chatId: string): void {
    const sessionId = this.sessions.get(chatId);
    if (sessionId) {
      this.sessionChats.delete(sessionId);
      this.forgetPendingAsks(sessionId);
    }
    this.sessions.delete(chatId);
    this.chatModels.delete(chatId);
    this.chatAgents.delete(chatId);
    this.chatRuns.get(chatId)?.stop(new TaskCancelledError());
    this.chatRuns.delete(chatId);
    this.pendingCancels.delete(chatId);
  }

  /**
   * Drop tracked asks for a session the bot will no longer answer for (abort,
   * cancel, session delete). The server drops such asks WITHOUT publishing
   * permission.replied, so notify here — otherwise the Telegram buttons stay
   * live and a later tap would "approve" a dead ask.
   */
  private forgetPendingAsks(sessionId: string): void {
    for (const [requestId, sid] of this.pendingAsks) {
      if (sid !== sessionId) continue;
      this.pendingAsks.delete(requestId);
      this.onPermissionResolved?.({
        requestId,
        sessionId,
        reply: "dropped",
      });
    }
  }

  setSession(chatId: string, sessionId: string): void {
    this.sessions.set(chatId, sessionId);
    this.sessionChats.set(sessionId, chatId);
  }

  getSessionId(chatId: string): string | undefined {
    return this.sessions.get(chatId);
  }

  /** Chat that owns the given session, if any. */
  getChatIdForSession(sessionId: string): string | undefined {
    return (
      this.sessionReservations.get(sessionId) ??
      this.sessionChats.get(sessionId)
    );
  }

  isSessionRunning(sessionId: string): boolean {
    return this.sessionReservations.has(sessionId);
  }

  /** True while any chat holds work whose outcome is not confirmed. */
  hasUnconfirmedTurns(): boolean {
    return this.detachedTurns.size > 0;
  }

  /**
   * Refuse to proceed while queued work for a session may still be running.
   * Confirmed-finished turns are dropped here; anything the server cannot
   * vouch for is reported instead of silently discarded.
   */
  async requireConfirmedSession(sessionId: string): Promise<void> {
    for (const [chatId, turn] of this.detachedTurns) {
      if (turn.sessionId !== sessionId) continue;
      if (turn.kind === "unknown") throw new Error(UNKNOWN_ADMISSION);
      let pending: boolean;
      try {
        pending = await this.isQueuedTurnPending(turn);
      } catch (err) {
        if (err instanceof SessionNotFoundError) {
          if (this.detachedTurns.get(chatId) === turn) {
            this.detachedTurns.delete(chatId);
            this.forgetPendingAsks(turn.sessionId);
          }
          continue;
        }
        if (
          err instanceof ReceiptNotFoundError ||
          err instanceof InvalidQueueReceiptError
        ) {
          throw new Error(
            "The queued task's receipt is unavailable but the session still exists. Use /cancel or check it in MiMo Code first.",
          );
        }
        throw err;
      }
      if (this.detachedTurns.get(chatId) !== turn) continue;
      if (pending || turn.abortRequest) {
        throw new Error(
          "A queued task may still be running. Cancel it from the original chat.",
        );
      }
      this.detachedTurns.delete(chatId);
    }
  }

  getModel(chatId: string): string | undefined {
    return this.chatModels.get(chatId);
  }

  setModel(chatId: string, model: string): void {
    this.chatModels.set(chatId, model);
  }

  getAgent(chatId: string): string | undefined {
    return this.chatAgents.get(chatId);
  }

  setAgent(chatId: string, agent: string): void {
    this.chatAgents.set(chatId, agent);
  }

  // ── server info ─────────────────────────────────────

  async ping(): Promise<boolean> {
    return (await this.server.health()).ok;
  }

  /**
   * Apply the policy exactly once per server instance (url+workdir+
   * generation). Transient SSE reconnects to the SAME instance must not
   * re-POST: they would silently overwrite ask-timeout changes made by
   * another client (e.g. the TUI on an external serve). A managed crash
   * restart bumps the generation, so the next reconnect re-applies; a
   * /workdir switch changes the key, so setWorkDir re-applies immediately.
   */
  private async ensureServerPolicy(): Promise<void> {
    const key = `${this.server.url}#${this.server.workdir}#${this.server.serverGeneration}`;
    if (this.policyKey === key) return;
    this.policyKey = key;
    await this.applyServerPolicy();
  }

  /**
   * Push the bot's server-side policy (permission ask timeout, question
   * never-ask) to the connected serve (public for tooling/tests — runtime
   * callers go through ensureServerPolicy). Both are instance-scoped (per
   * directory) runtime state, so this must run again after every server
   * start/restart and workdir switch. Optional behaviour: on servers without
   * these endpoints the failures are logged and ignored — the bot must never
   * fail to start over them. The ask-timeout POST is skipped in
   * skipPermissions mode (no human in the loop to time out); never-ask
   * applies regardless — internal question paths are not gated by the
   * per-session deny rule.
   */
  async applyServerPolicy(): Promise<void> {
    if (!this.skipPermissions && this.permissionAskTimeoutMs != null) {
      const ms =
        this.permissionAskTimeoutMs > 0 ? this.permissionAskTimeoutMs : null;
      try {
        await this.request(
          "/permission/ask-timeout",
          "POST",
          { ms },
          {
            signal: AbortSignal.timeout(POLICY_REQUEST_TIMEOUT_MS),
          },
        );
      } catch (err) {
        console.warn(
          `[mimo] failed to set permission ask timeout: ${
            err instanceof Error ? err.message : err
          }`,
        );
      }
    }
    if (this.questionNeverAsk) {
      try {
        await this.request(
          "/question/never-ask",
          "POST",
          { enabled: true },
          {
            signal: AbortSignal.timeout(POLICY_REQUEST_TIMEOUT_MS),
          },
        );
      } catch (err) {
        console.warn(
          `[mimo] failed to enable question never-ask: ${
            err instanceof Error ? err.message : err
          }`,
        );
      }
    }
  }

  async getVersion(): Promise<string> {
    if (this.cachedVersion) return this.cachedVersion;
    const health = await this.server.health();
    if (health.version) this.cachedVersion = health.version;
    return health.version ?? "";
  }

  // ── session API ─────────────────────────────────────

  async listSessions(): Promise<SessionInfo[]> {
    const data = await this.request("/session", "GET");
    const list = Array.isArray(data) ? data : [];
    return list.map((entry: Record<string, unknown>) => {
      const time = entry.time as { updated?: unknown } | undefined;
      const rawUpdated =
        typeof time?.updated === "number"
          ? time.updated
          : typeof entry.updated === "number"
            ? entry.updated
            : 0;
      return {
        id: String(entry.id ?? ""),
        title: String(entry.title ?? ""),
        updated: rawUpdated,
      };
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.requireConfirmedSession(sessionId);
    this.forgetPendingAsks(sessionId);
    await this.request(`/session/${encodeURIComponent(sessionId)}`, "DELETE");
  }

  /** Create a new session server-side (public for tooling/tests). */
  async createSession(title?: string): Promise<string> {
    const body: Record<string, unknown> = {
      permission: [
        { permission: "question", action: "deny", pattern: "*" },
        { permission: "plan_exit", action: "deny", pattern: "*" },
      ],
    };
    if (title) body.title = title;
    const data = await this.request("/session", "POST", body);
    const id = (data as Record<string, unknown> | undefined)?.id;
    if (typeof id !== "string" || !id) {
      throw new Error("mimo server returned a session without an id");
    }
    return id;
  }

  async listAgents(): Promise<string[]> {
    const data = await this.request("/agent", "GET", undefined, {
      signal: AbortSignal.timeout(3000),
    });
    if (!Array.isArray(data)) return [];
    return data
      .filter((entry) => (entry as Record<string, unknown>).mode !== "subagent")
      .map((entry) => String((entry as Record<string, unknown>).name ?? ""))
      .filter(Boolean);
  }

  // ── permission API ──────────────────────────────────

  async replyPermission(
    requestId: string,
    reply: "once" | "always" | "reject",
  ): Promise<void> {
    // Untracked before the round-trip: the server echoes permission.replied
    // for bot-relayed replies too, and the handler must not see this ask as
    // "resolved without the bot".
    const tracked = this.pendingAsks.get(requestId);
    this.pendingAsks.delete(requestId);
    try {
      await this.request(
        `/permission/${encodeURIComponent(requestId)}/reply`,
        "POST",
        { reply },
      );
    } catch (err) {
      // A failed reply keeps the ask live on the server (the bot's callback
      // handler lets the user retry); resume tracking so a later server-side
      // resolution is still noticed.
      if (tracked !== undefined) {
        this.pendingAsks.set(requestId, tracked);
      }
      throw err;
    }
  }

  // ── run ─────────────────────────────────────────────

  async sendMessage(
    chatId: string,
    text: string,
    opts?: SendMessageOpts,
  ): Promise<MimoResponse> {
    const sessionId = this.sessions.get(chatId);
    const model = opts?.model ?? this.chatModels.get(chatId);
    const agent = opts?.agent ?? this.chatAgents.get(chatId);
    let reservedSession: string | undefined;

    const run = async (target: string | undefined): Promise<MimoResponse> => {
      // A /cancel may have landed while the session was being created and
      // before the run was registered; honour it instead of starting.
      if (this.pendingCancels.has(chatId)) {
        this.pendingCancels.delete(chatId);
        throw new TaskCancelledError();
      }
      const sid = target ?? (await this.createSession(text.slice(0, 50)));
      if (reservedSession !== sid && this.isSessionRunning(sid)) {
        throw new Error(
          "That session is already running a task from Telegram.",
        );
      }
      if (reservedSession !== sid) {
        if (reservedSession) this.sessionReservations.delete(reservedSession);
        this.sessionReservations.set(sid, chatId);
        reservedSession = sid;
      }
      this.setSession(chatId, sid);
      return this.promptRun(chatId, sid, text, {
        model,
        agent,
        variant: opts?.variant,
        onEvent: opts?.onEvent,
        onQueued: opts?.onQueued,
      });
    };

    // A stale bound session retries exactly once with a fresh session; a
    // second failure propagates to the caller. A legacy 409 BusyError is recovered
    // by aborting the stuck runner first, then retrying the same session.
    let retried = false;
    let busyRetried = false;
    this.runningChats.add(chatId);
    try {
      const unresolved = this.detachedTurns.get(chatId);
      if (unresolved && unresolved.sessionId !== sessionId) {
        await this.requireConfirmedSession(unresolved.sessionId);
      }
      if (sessionId) await this.requireConfirmedSession(sessionId);
      try {
        return await run(sessionId);
      } catch (err) {
        if (!busyRetried && sessionId && err instanceof SessionBusyError) {
          busyRetried = true;
          console.warn(
            `[mimo] session ${sessionId} busy; aborting the stuck runner and retrying`,
          );
          await this.abortSession(
            sessionId,
            undefined,
            AbortSignal.timeout(10_000),
          );
          await sleep(500);
          return run(sessionId);
        }
        if (!retried && sessionId && err instanceof SessionNotFoundError) {
          retried = true;
          console.warn(
            `[mimo] session ${sessionId} not found during run; retrying with a new session`,
          );
          this.sessions.delete(chatId);
          this.sessionChats.delete(sessionId);
          return run(undefined);
        }
        throw err;
      }
    } finally {
      if (reservedSession) this.sessionReservations.delete(reservedSession);
      this.runningChats.delete(chatId);
      this.pendingCancels.delete(chatId);
    }
  }

  private async promptRun(
    chatId: string,
    sessionId: string,
    text: string,
    opts: SendMessageOpts,
  ): Promise<MimoResponse> {
    // A /cancel may have landed between session creation and run
    // registration; honour it instead of starting.
    if (this.pendingCancels.has(chatId)) {
      this.pendingCancels.delete(chatId);
      throw new TaskCancelledError();
    }
    let sseText = "";
    let runError = "";
    const bufferedEvents: RunEvent[] = [];
    let status: number | undefined;
    let queuedTurn: QueuedTurn | undefined;
    let admissionTimedOut = false;
    const forwardEvent = (event: RunEvent) => {
      // SSE text events feed real-time rendering; the authoritative
      // content comes from the prompt response parts (they are identical,
      // and the response is available even without an SSE subscription).
      if (event.type === "text") {
        const part = event.part as { text?: string } | undefined;
        if (part?.text) sseText += part.text;
      } else if (event.type === "error") {
        // Surface model/server errors (e.g. unsupported model, provider
        // 400) to the caller when there is no content to show instead of
        // silently returning an empty reply.
        const err = event.error as
          | { name?: string; message?: string; data?: { message?: string } }
          | undefined;
        const msg = err?.data?.message ?? err?.message ?? err?.name ?? "";
        if (msg) runError = runError ? `${runError}\n${msg}` : msg;
      }
      opts.onEvent?.(event as Record<string, unknown>);
    };
    const controller = new AbortController();
    const signal = controller.signal;
    const state: RunState = {
      sessionId,
      target: { url: this.server.url, workdir: this.server.workdir },
      stop: (reason) => controller.abort(reason),
      onEvent(event) {
        if (status === undefined) {
          if (bufferedEvents.length === PRE_RESPONSE_EVENT_LIMIT) {
            bufferedEvents.shift();
          }
          bufferedEvents.push(event);
        } else if (status === 200) {
          forwardEvent(event);
        }
      },
    };
    this.runs.set(sessionId, state);
    this.chatRuns.set(chatId, state);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (this.runs.get(sessionId) === state) this.runs.delete(sessionId);
      if (this.chatRuns.get(chatId) === state) this.chatRuns.delete(chatId);
      if (timer) clearTimeout(timer);
    };

    if (this.runTimeoutMs > 0) {
      timer = setTimeout(async () => {
        if (state.abortRequest) await state.abortRequest.catch(() => {});
        if (signal.aborted || this.chatRuns.get(chatId) !== state) return;
        if (state.settled) {
          controller.abort(
            new Error(
              `Timed out reading the reply after ${this.runTimeoutMs}ms`,
            ),
          );
          return;
        }
        if (status !== 200) {
          admissionTimedOut = status === undefined || status === 202;
          controller.abort(
            new Error(
              status === 202
                ? `Timed out waiting for queued task after ${this.runTimeoutMs}ms. MiMo may still run it.`
                : `mimo run timed out after ${this.runTimeoutMs}ms. ${UNKNOWN_ADMISSION}`,
            ),
          );
          return;
        }
        controller.abort(
          new Error(`mimo run timed out after ${this.runTimeoutMs}ms`),
        );
        // Dropped asks never publish permission.replied; expire them.
        this.forgetPendingAsks(sessionId);
        state.abortRequest ??= this.abortSession(
          sessionId,
          state.target,
          AbortSignal.timeout(10_000),
        );
        void state.abortRequest.catch(() => {});
      }, this.runTimeoutMs);
    }

    try {
      const body: Record<string, unknown> = {
        parts: [{ type: "text", text }],
      };
      if (opts.model) body.model = parseModel(opts.model);
      if (opts.agent) body.agent = opts.agent;
      if (opts.variant) body.variant = opts.variant;
      const endpoint = `/session/${encodeURIComponent(sessionId)}`;
      let response: PromptMessage | undefined;
      try {
        response = (await this.request(`${endpoint}/message`, "POST", body, {
          signal,
          target: state.target,
          onStatus(code) {
            status = code;
            state.status = code;
            // Session-wide events from a previous turn can arrive before the
            // 202 acknowledgement. Only admit events for a synchronous run.
            if (code === 200) bufferedEvents.forEach(forwardEvent);
            bufferedEvents.length = 0;
          },
        })) as PromptMessage | undefined;
      } catch (err) {
        // An explicit HTTP status means the server decided: 409/404/5xx are
        // known non-admissions (or known failures). A transport failure or an
        // abort before any status arrived leaves admission unknown — the
        // request may already have been accepted, so keep it tracked.
        const decided =
          err instanceof ServerResponseError ||
          err instanceof SessionBusyError ||
          err instanceof SessionNotFoundError;
        if (!decided && (status === undefined || status === 202)) {
          admissionTimedOut = true;
        }
        throw err;
      }
      signal.throwIfAborted();
      if (status === 202) {
        if (
          typeof response?.receiptId !== "string" ||
          !response.receiptId ||
          response.info?.role !== "user" ||
          typeof response.info.id !== "string" ||
          !response.info.id ||
          response.info.sessionID !== sessionId
        ) {
          // The 202 proves admission even though the acknowledgement is
          // unusable: track it as unknown rather than losing the task.
          admissionTimedOut = true;
          throw new Error("MiMo returned an invalid queue acknowledgement");
        }
        queuedTurn = {
          kind: "queued",
          sessionId,
          receiptId: response.receiptId,
          inputMessageId: response.info.id,
          target: state.target,
        };
        opts.onQueued?.();
        const content = await this.waitForReceipt(
          queuedTurn,
          signal,
          () => {
            state.settled = true;
            queuedTurn = undefined;
          },
          () => {
            admissionTimedOut = true;
            queuedTurn = undefined;
          },
        );
        return { content, sessionId, queued: true };
      }
      if (status === 204 || response?.info?.role === "user") {
        throw new Error("MiMo did not produce a reply for this turn");
      }
      state.settled = true;
      // The server reports model/provider failures inside the response
      // message's info.error (HTTP 200) — surface them when there is no
      // content to show.
      const infoError = response?.info?.error;
      if (infoError) {
        const msg =
          infoError.data?.message ?? infoError.message ?? infoError.name ?? "";
        if (msg) runError = runError ? `${runError}\n${msg}` : msg;
      }
      // The response message carries the authoritative parts; use them for
      // the final content (falling back to SSE-accumulated text if a server
      // omits them).
      // The prompt response returns once the run completes; give the SSE
      // stream a moment to deliver the trailing parts.
      await delay(300, undefined, { signal });
      const fullContent = messageText(response) ?? sseText;
      if (!fullContent && runError) throw new Error(runError.slice(0, 500));
      if (!fullContent) {
        // Serve < 0.1.10 can answer 200 with an empty body for a missing session.
        const exists = await this.sessionExists(sessionId, {
          signal,
          target: state.target,
        });
        signal.throwIfAborted();
        if (!exists) throw new SessionNotFoundError(endpoint);
      }
      return { content: fullContent, sessionId };
    } finally {
      // Keep the session occupied until an in-flight abort finishes. A
      // newer prompt could otherwise be stopped by the previous run's abort.
      await state.abortRequest?.catch(() => {});
      if (queuedTurn && !(signal.reason instanceof TaskCancelledError)) {
        this.detachedTurns.set(chatId, queuedTurn);
      } else if (
        admissionTimedOut &&
        !state.settled &&
        !(signal.reason instanceof TaskCancelledError)
      ) {
        this.detachedTurns.set(chatId, {
          kind: "unknown",
          sessionId,
          target: state.target,
        });
      }
      finish();
      signal.throwIfAborted();
    }
  }

  private async readReceipt(
    turn: QueuedTurn,
    signal: AbortSignal,
  ): Promise<PromptReceipt> {
    const endpoint = `/session/${encodeURIComponent(turn.sessionId)}`;
    let receipt: PromptReceipt | undefined;
    try {
      receipt = (await this.readQueuedResult(
        `${endpoint}/receipt/${encodeURIComponent(turn.receiptId)}`,
        { signal, target: turn.target },
      )) as PromptReceipt | undefined;
    } catch (err) {
      if (!(err instanceof SessionNotFoundError)) throw err;
      // The receipt route 404s for two different reasons: the session was
      // deleted, or only the queue entry is gone while the session lives on.
      // Probe the session so callers never report a live session as deleted.
      const exists = await this.sessionExists(turn.sessionId, {
        signal,
        target: turn.target,
      });
      if (exists) throw new ReceiptNotFoundError(turn.receiptId);
      throw err;
    }
    if (
      receipt?.id !== turn.receiptId ||
      receipt.inputMessageID !== turn.inputMessageId ||
      receipt.lane?.sessionID !== turn.sessionId ||
      receipt.lane.agentID !== "main"
    ) {
      throw new InvalidQueueReceiptError();
    }
    return receipt;
  }

  private async isQueuedTurnPending(turn: QueuedTurn): Promise<boolean> {
    const receipt = await this.readReceipt(turn, AbortSignal.timeout(5000));
    if (receipt.state === "accepted" || receipt.state === "claimed")
      return true;
    if (
      receipt.state === "settled" ||
      receipt.state === "cancelled" ||
      receipt.state === "rejected"
    )
      return false;
    throw new InvalidQueueReceiptError();
  }

  private async waitForReceipt(
    turn: QueuedTurn,
    signal: AbortSignal,
    onSettled: () => void,
    onInvalid: () => void,
  ): Promise<string> {
    const { sessionId, inputMessageId, target } = turn;
    const endpoint = `/session/${encodeURIComponent(sessionId)}`;
    const init = { signal, target };
    try {
      for (;;) {
        const receipt = await this.readReceipt(turn, signal);
        if (receipt.state === "accepted" || receipt.state === "claimed") {
          await delay(500, undefined, { signal });
          continue;
        }
        if (
          receipt.state === "settled" ||
          receipt.state === "cancelled" ||
          receipt.state === "rejected"
        ) {
          onSettled();
        }
        if (receipt.state !== "settled" || receipt.outcome !== "success") {
          const detail =
            typeof receipt.error === "string" && receipt.error.trim()
              ? receipt.error.slice(0, 500)
              : (receipt.outcome ?? receipt.state ?? "unknown outcome");
          throw new Error(`Queued task did not complete: ${detail}`);
        }

        // The delivery ID is the first assistant step that saw the input.
        // Only a terminal reply to our exact user message can be forwarded.
        const id = receipt.deliveryMessageID;
        if (typeof id !== "string" || !id) return "";
        const message = (await this.readQueuedResult(
          `${endpoint}/message/${encodeURIComponent(id)}`,
          init,
        ).catch((err) => {
          if (err instanceof SessionNotFoundError) return undefined;
          throw err;
        })) as PromptMessage | undefined;
        if (
          message?.info?.id === id &&
          message.info.sessionID === sessionId &&
          message.info.role === "assistant" &&
          message.info.parentID === inputMessageId &&
          message.info.finish === "stop" &&
          !message.info.error
        ) {
          return messageText(message) ?? "";
        }
        return "";
      }
    } catch (err) {
      if (err instanceof InvalidQueueReceiptError) onInvalid();
      // Admission already succeeded. Never retry the message if a subsequent
      // read fails with the statuses used for legacy prompt retries.
      if (
        err instanceof SessionNotFoundError ||
        err instanceof SessionBusyError
      ) {
        throw new Error(`Could not get queued task result: ${err.message}`, {
          cause: err,
        });
      }
      throw err;
    }
  }

  private async readQueuedResult(
    path: string,
    init: { signal: AbortSignal; target: RequestTarget },
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request(path, "GET", undefined, init);
      } catch (err) {
        const retryable =
          err instanceof TypeError ||
          (err instanceof ServerResponseError &&
            [502, 503, 504].includes(err.status));
        if (!retryable || attempt === 3) throw err;
        await delay(500 * 2 ** attempt, undefined, { signal: init.signal });
      }
    }
  }

  private async sessionExists(
    sessionId: string,
    init: { signal: AbortSignal; target: RequestTarget },
  ): Promise<boolean> {
    try {
      await this.request(
        `/session/${encodeURIComponent(sessionId)}`,
        "GET",
        undefined,
        init,
      );
      return true;
    } catch (err) {
      if (err instanceof SessionNotFoundError) return false;
      // Any other failure (server hiccup) must not trigger a session reset.
      return true;
    }
  }

  /** Cancel the running task for a chat, if any. */
  async abort(chatId: string): Promise<boolean> {
    const state = this.chatRuns.get(chatId);
    if (!state) {
      const detached = this.detachedTurns.get(chatId);
      if (detached) {
        if (detached.kind === "unknown") {
          // Admission could not be confirmed, so there is no receipt to
          // cancel. Aborting the session is the only way to make the outcome
          // certain — and /cancel is the user's only way out of this state.
          if (this.detachedTurns.get(chatId) !== detached) return false;
          detached.abortRequest ??= this.abortSession(
            detached.sessionId,
            detached.target,
            AbortSignal.timeout(10_000),
          );
          try {
            await detached.abortRequest;
          } catch (err) {
            detached.abortRequest = undefined;
            if (err instanceof SessionNotFoundError) {
              this.detachedTurns.delete(chatId);
              this.forgetPendingAsks(detached.sessionId);
              return false;
            }
            throw err;
          }
          this.detachedTurns.delete(chatId);
          this.forgetPendingAsks(detached.sessionId);
          return true;
        }
        let pending: boolean;
        try {
          pending = await this.isQueuedTurnPending(detached);
        } catch (err) {
          if (err instanceof SessionNotFoundError) {
            // The session itself is gone, so nothing is left running.
            if (!detached.abortRequest) {
              this.detachedTurns.delete(chatId);
              this.forgetPendingAsks(detached.sessionId);
            }
            return false;
          }
          if (
            !(err instanceof ReceiptNotFoundError) &&
            !(err instanceof InvalidQueueReceiptError)
          ) {
            throw err;
          }
          // The queue entry vanished but the session lives on, so nothing
          // proves the task stopped. /cancel is the user's explicit request
          // to stop whatever is running: aborting the session is the only
          // way to make the outcome certain, and dropping the tracking
          // without it would report a cancellation that never happened.
          pending = true;
        }
        if (!pending) {
          if (!detached.abortRequest) this.detachedTurns.delete(chatId);
          return false;
        }
        if (this.detachedTurns.get(chatId) !== detached) return false;
        detached.abortRequest ??= this.abortSession(
          detached.sessionId,
          detached.target,
          AbortSignal.timeout(10_000),
        );
        try {
          await detached.abortRequest;
        } catch (err) {
          detached.abortRequest = undefined;
          if (err instanceof SessionNotFoundError) {
            this.detachedTurns.delete(chatId);
            this.forgetPendingAsks(detached.sessionId);
            return false;
          }
          throw err;
        }
        this.detachedTurns.delete(chatId);
        this.forgetPendingAsks(detached.sessionId);
        return true;
      }
      // The run may not be registered yet (session creation in flight); mark
      // the chat so sendMessage aborts before prompting instead of letting
      // the task start.
      if (this.runningChats.has(chatId)) {
        this.pendingCancels.add(chatId);
        return true;
      }
      return false;
    }
    if (state.settled) return false;
    if (state.status !== 200 && state.status !== 202) {
      throw new Error(
        "MiMo has not acknowledged this task yet. Try cancelling again once it responds.",
      );
    }
    const { sessionId } = state;
    state.abortRequest ??= this.abortSession(
      sessionId,
      state.target,
      AbortSignal.timeout(10_000),
    ).then(() => state.stop(new TaskCancelledError()));
    const request = state.abortRequest;
    try {
      await request;
    } catch (err) {
      if (state.abortRequest === request) state.abortRequest = undefined;
      throw err;
    }
    // An aborted run never answers its outstanding asks; the server drops
    // them without publishing permission.replied, so forget them here to
    // keep pendingAsks from growing.
    this.forgetPendingAsks(sessionId);
    return true;
  }

  private async abortSession(
    sessionId: string,
    target?: RequestTarget,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request(
      `/session/${encodeURIComponent(sessionId)}/abort`,
      "POST",
      undefined,
      { target, signal },
    );
  }

  // ── event stream ────────────────────────────────────

  /** Open the SSE event stream and keep it alive with backoff reconnect. */
  async startEvents(): Promise<void> {
    if (this.eventController) return;
    const controller = new AbortController();
    this.eventController = controller;
    const { signal } = controller;
    let attempt = 0;

    while (!signal.aborted) {
      try {
        const url = `${this.server.url}/event?directory=${encodeURIComponent(this.server.workdir)}`;
        const res = await fetch(url, { signal });
        if (!res.ok || !res.body) {
          throw new Error(`event stream status ${res.status}`);
        }
        attempt = 0;
        // The instance is up (first connect, or a reconnect after the
        // managed server crashed and restarted). Policy state is
        // instance-scoped, so (re-)assert it for this instance — once, not
        // on every transient reconnect. Detached: must never delay event
        // consumption.
        void this.ensureServerPolicy();
        for await (const event of parseSse(res.body)) {
          if (signal.aborted) break;
          this.routeEvent(event);
        }
      } catch (err) {
        if (signal.aborted) break;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[mimo] event stream error: ${message}; reconnecting`);
        const backoff = Math.min(30_000, 1000 * 2 ** attempt);
        attempt++;
        await delay(backoff, undefined, { signal }).catch(() => {});
      }
    }
  }

  async stopEvents(): Promise<void> {
    this.eventController?.abort();
    this.eventController = null;
  }

  private routeEvent(event: Record<string, unknown>): void {
    if (event.type === "permission.asked") {
      this.routePermission(event);
      return;
    }
    if (event.type === "permission.replied") {
      this.routePermissionReplied(event);
      return;
    }
    const runEvent = toRunEvent(event);
    if (!runEvent) return;
    const state = this.runs.get(runEvent.sessionID);
    if (!state) return;
    if (runEvent.type === "error") {
      state.onEvent(runEvent);
      return;
    }
    state.onEvent(runEvent);
  }

  /**
   * permission.replied carries {sessionID, requestID, reply}. It fires both
   * for replies relayed from Telegram and for server-side resolutions the bot
   * did not make (ask-timeout auto-reject, another client). Only the latter
   * still has an entry in pendingAsks.
   */
  private routePermissionReplied(event: Record<string, unknown>): void {
    const properties = event.properties as Record<string, unknown> | undefined;
    if (!properties) return;
    const requestId = String(properties.requestID ?? "");
    if (!requestId || !this.pendingAsks.has(requestId)) return;
    this.pendingAsks.delete(requestId);
    this.onPermissionResolved?.({
      requestId,
      sessionId: String(properties.sessionID ?? ""),
      reply: String(properties.reply ?? ""),
    });
  }

  private routePermission(event: Record<string, unknown>): void {
    const properties = event.properties as Record<string, unknown> | undefined;
    if (!properties) return;
    const request: PermissionRequest = {
      requestId: String(properties.id ?? ""),
      permission: String(properties.permission ?? ""),
      patterns: Array.isArray(properties.patterns)
        ? properties.patterns.map(String)
        : [],
      sessionId: String(properties.sessionID ?? ""),
    };
    if (!request.requestId) return;

    if (this.skipPermissions) {
      this.replyPermission(request.requestId, "once").catch((err) => {
        console.warn(
          `[mimo] failed to auto-approve permission: ${err.message}`,
        );
      });
      return;
    }
    this.pendingAsks.set(request.requestId, request.sessionId);
    this.onPermissionRequest?.(request);
  }

  // ── HTTP plumbing ───────────────────────────────────

  private async request(
    path: string,
    method: "GET" | "POST" | "DELETE",
    body?: unknown,
    init?: {
      signal?: AbortSignal;
      target?: RequestTarget;
      onStatus?: (status: number) => void;
    },
  ): Promise<unknown> {
    const target = init?.target ?? this.server;
    const url = `${target.url}${path}${
      path.includes("?") ? "&" : "?"
    }directory=${encodeURIComponent(target.workdir)}`;
    const res = await fetch(url, {
      method,
      headers:
        body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: init?.signal,
    });
    init?.onStatus?.(res.status);
    if (res.status === 404) throw new SessionNotFoundError(path);
    if (res.status === 409) throw new SessionBusyError(path);
    if (!res.ok) {
      // serve >= 0.1.15 rejects ?directory= targets outside the server's
      // working directory with 403 (unless MIMOCODE_SERVER_PASSWORD was set
      // by the server operator). Explain the usual cause for external servers.
      if (res.status === 403 && !this.server.isManaged) {
        throw new Error(
          `mimo server error 403: the directory "${target.workdir}" is outside the external server's working directory ` +
            `(set MIMO_WORK_DIR to match, or start the external server with the same cwd)`,
        );
      }
      const detail = (await res.text()).slice(0, 200);
      throw new ServerResponseError(res.status, detail);
    }
    // Whitespace-only bodies are real: serve 0.1.15 streams keep-alive
    // spaces while a run is in flight and writes nothing more when the run
    // fails before completing, so a failed prompt can answer 200 with " "
    // (or empty) instead of JSON. Trim before parsing and treat blank bodies
    // as absent so the SSE session.error path surfaces the actual cause.
    const text = (await res.text()).trim();
    return text ? JSON.parse(text) : undefined;
  }
}
