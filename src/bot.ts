import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Bot, type Context, InlineKeyboard, InputFile } from "grammy";
import { type Config, isAllowed, type Verbosity } from "./config.js";
import { escapeHtml, formatLong, stripSystemTags } from "./format.js";
import {
  MimoClient,
  MimoServer,
  type PermissionRequest,
  type SendMessageOpts,
  SessionNotFoundError,
  TaskCancelledError,
} from "./mimo.js";

export function checkAuth(
  ctx: { from?: { id: number } },
  config: Config,
): boolean {
  if (!ctx.from) return false;
  return isAllowed(String(ctx.from.id), config);
}

export function sanitizeError(raw: string): string {
  let clean = raw
    .replace(/\/[\w./-]+/g, "<path>")
    .replace(/[A-Z]:\\[\w\\.-]+/gi, "<path>");
  clean = clean.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "");
  if (clean.length > 100) clean = `${clean.slice(0, 100)}...`;
  return clean || "Unknown error";
}

/** True iff `candidate` is `root` or strictly inside it. */
export function isInsideRoot(candidate: string, root: string): boolean {
  const r = path.resolve(root);
  const c = path.resolve(candidate);
  return c === r || c.startsWith(r + path.sep);
}

const eventVerbosityKey: Record<string, keyof Config> = {
  text: "showText",
  reasoning: "showReasoning",
  tool_use: "showToolUse",
  tool_script: "showToolUse",
  step_start: "showStepStart",
  step_finish: "showStepFinish",
};

function getVerbosity(evType: string, cfg: Config): Verbosity {
  const key = eventVerbosityKey[evType];
  if (!key) return "off";
  return cfg[key] as Verbosity;
}

function hintIcon(evType: string): string {
  switch (evType) {
    case "reasoning":
      return "💭";
    case "tool_use":
    case "tool_script":
      return "🔧";
    case "step_start":
      return "⟳";
    case "step_finish":
      return "✓";
    default:
      return "⏳";
  }
}

export function formatEventHint(event: Record<string, unknown>): string {
  const type = event.type as string;
  const part = event.part as Record<string, unknown> | undefined;
  switch (type) {
    case "reasoning":
      return "💭 正在思考...";
    case "tool_use": {
      const tool = (part?.tool as string) ?? "";
      const state = part?.state as Record<string, unknown> | undefined;
      const title = (state?.title as string) ?? "";
      const inp = state?.input as Record<string, unknown> | undefined;
      const cmd =
        (inp?.command as string) ?? (inp?.description as string) ?? "";
      const error = (state?.error as string) ?? "";
      let hint = `🔧 ${tool}: ${(title || cmd).slice(0, 80)}`;
      if (error) hint += ` ❌ ${error.slice(0, 60)}`;
      return hint;
    }
    case "tool_script":
      return "⏳ 执行脚本...";
    case "step_start":
      return "⟳ 正在处理...";
    case "step_finish": {
      const tokens = part?.tokens as Record<string, number> | undefined;
      const reason = (part?.reason as string) ?? "";
      const cost = part?.cost as number | undefined;
      let extra = "";
      if (tokens) extra += ` ${tokens.total ?? 0}t`;
      if (cost != null) extra += ` $${cost.toFixed(4)}`;
      return `✓ 步骤完成 (${reason}${extra})`;
    }
    default:
      return "⏳ 处理中...";
  }
}

export function formatEventBrief(event: Record<string, unknown>): string {
  const type = event.type as string;
  const part = event.part as Record<string, unknown> | undefined;
  switch (type) {
    case "reasoning": {
      const text = (part?.text as string) ?? "";
      const firstLine = text.split("\n")[0] ?? "";
      return `💭 ${firstLine.slice(0, 200)}`;
    }
    case "tool_use": {
      const tool = (part?.tool as string) ?? "";
      const state = part?.state as Record<string, unknown> | undefined;
      const title = (state?.title as string) ?? "";
      const inp = state?.input as Record<string, unknown> | undefined;
      const cmd =
        (inp?.command as string) ?? (inp?.description as string) ?? "";
      const error = (state?.error as string) ?? "";
      let brief = `🔧 ${tool}: ${(title || cmd).slice(0, 200)}`;
      if (error) brief += ` ❌ ${error.slice(0, 100)}`;
      return brief;
    }
    case "tool_script": {
      const tool = (part?.tool as string) ?? "";
      return `🔧 tool_script${tool ? `: ${tool}` : ""}`;
    }
    case "step_start":
      return "⟳ step start";
    case "step_finish": {
      const tokens = part?.tokens as Record<string, number> | undefined;
      const reason = (part?.reason as string) ?? "";
      if (tokens)
        return `✓ step finish (${reason}, ${tokens.total ?? 0} tokens)`;
      return `✓ step finish (${reason})`;
    }
    default:
      return `${type}`;
  }
}

export function formatEventFull(event: Record<string, unknown>): string {
  const type = event.type as string;
  const part = event.part as Record<string, unknown> | undefined;
  switch (type) {
    case "reasoning": {
      const text = (part?.text as string) ?? "";
      return `💭 思考:\n${text}`;
    }
    case "tool_use": {
      const tool = (part?.tool as string) ?? "";
      const state = part?.state as Record<string, unknown> | undefined;
      const inp = state?.input as Record<string, unknown> | undefined;
      const output = (state?.output as string) ?? "";
      const error = (state?.error as string) ?? "";
      const lines = [`🔧 ${tool}`];
      const cmd = inp?.command as string | undefined;
      const desc = inp?.description as string | undefined;
      if (cmd) lines.push(`  command: ${cmd}`);
      if (desc && desc !== cmd) lines.push(`  description: ${desc}`);
      if (output) lines.push(`  output: ${output.slice(0, 500)}`);
      if (error) lines.push(`  ❌ error: ${error.slice(0, 500)}`);
      return lines.join("\n");
    }
    case "tool_script": {
      const tasks = part?.tasks as
        | Array<{ tool?: string; command?: string; description?: string }>
        | undefined;
      if (tasks && tasks.length > 0) {
        const lines = [`📋 编排 ${tasks.length} 个工具`];
        for (const t of tasks) {
          const label = t.command ?? t.description ?? "";
          lines.push(`  ${t.tool ?? "?"}${label ? `: ${label}` : ""}`);
        }
        return lines.join("\n");
      }
      const tool = (part?.tool as string) ?? "";
      return `📋 tool_script${tool ? `: ${tool}` : ""}`;
    }
    case "step_start":
      return "⟳ step start";
    case "step_finish": {
      const tokens = part?.tokens as Record<string, number> | undefined;
      const reason = (part?.reason as string) ?? "";
      const cost = part?.cost as number | undefined;
      if (tokens) {
        return `✓ step finish\n  reason: ${reason}\n  tokens: ${tokens.total ?? 0} (in:${tokens.input ?? 0} out:${tokens.output ?? 0})${cost != null ? ` cost:$${cost.toFixed(6)}` : ""}`;
      }
      return `✓ step finish (${reason})`;
    }
    default:
      return `${type}: ${JSON.stringify(event).slice(0, 500)}`;
  }
}

/**
 * Above this many chunks, sendLong ships the response as a single .txt
 * document instead of a flood of chat messages. High enough that ordinary
 * multi-part replies still arrive inline.
 */
export const DOCUMENT_FALLBACK_THRESHOLD = 5;

/** True when a response is long enough to prefer a document over N messages. */
export function shouldFallbackToDocument(chunkCount: number): boolean {
  return chunkCount > DOCUMENT_FALLBACK_THRESHOLD;
}

/** Pending permission prompt tracked by its callback token. */
export type PermissionTokenEntry = {
  requestId: string;
  ts: number;
  chatId: string;
  label: string;
  /** Set once the prompt message is actually sent; needed to strip the
   *  keyboard when the ask is resolved without the bot. */
  messageId?: number;
  /**
   * Expiry that fired before the prompt send completed. The entry stays in
   * the map so the buttons can still be stripped when the message finally
   * arrives — otherwise a dead prompt would stay tappable forever.
   */
  expireReason?: string;
};

/**
 * Which permission prompts the backstop sweeper considers expired at `now`
 * (10-minute TTL). A prompt whose ask vanished without any resolution event
 * (SSE gap, lost echo) is the only thing this catches — the server-side ask
 * timeout resolves tracked asks long before the TTL. Pure so the rule itself
 * can fail a test; deleting the sweep's expiry call would otherwise ship
 * silently.
 */
export function expiredPermissionTokens(
  tokens: Map<string, PermissionTokenEntry>,
  now: number,
  ttlMs = 10 * 60_000,
): string[] {
  const expired: string[] = [];
  for (const [token, entry] of tokens) {
    if (now - entry.ts > ttlMs) expired.push(token);
  }
  return expired;
}

/**
 * Build the plain-text body for the document fallback: strip Telegram HTML
 * tags from each chunk and rejoin with a blank line so paragraphs survive.
 *
 * Chunks come back from markdownToTelegramHtml with `escapeHtml` applied, so
 * `<`, `>`, `&` live as `&lt;`, `&gt;`, `&amp;`. Inline messages rely on
 * Telegram's HTML parser to render those back into characters; a .txt
 * document bypasses that parser, so we must unescape ourselves — otherwise
 * `if (a < b && c > d)` shows up as `if (a &lt; b &amp;&amp; c &gt; d)`.
 * `&amp;` is decoded last so a literal `&amp;lt;` is not double-decoded.
 */
export function prepareDocumentContent(chunks: string[]): string {
  return chunks
    .map((c) => c.replace(/<[^>]+>/g, ""))
    .join("\n\n")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function createBot(
  config: Config,
  deps?: { server?: MimoServer; client?: MimoClient },
) {
  const server = deps?.server ?? new MimoServer(config);
  const mimo = deps?.client ?? new MimoClient(config, server);
  const bot = new Bot(config.telegramToken);
  const processing = new Set<string>();
  const lastSessions = new Map<
    string,
    { sessions: Array<{ id: string; title: string }>; ts: number }
  >();
  const browsingPaths = new Map<string, string>();
  const browsingSubdirs = new Map<string, string[]>();
  // F5: typed state for folder-name creation
  interface WaitEntry {
    parentPath: string;
    ts: number;
  }
  const waitingForFolderName = new Map<string, WaitEntry>();
  const pendingFolderName = new Map<string, string>();

  // ── Interactive permission approval ──────────────────
  // Telegram callback_data is limited to 64 bytes, so pending permission
  // request ids are mapped to short tokens. Entries live in memory; a bot
  // restart drops them (the server ask timeout eventually resolves them).
  const permissionTokens = new Map<string, PermissionTokenEntry>();

  /**
   * Remove the buttons from a prompt the user can no longer act on and say
   * why. Best-effort: the prompt message may be old (>48h) or already gone.
   */
  function expirePermissionPrompt(
    token: string,
    entry: PermissionTokenEntry,
    reason: string,
  ): void {
    if (entry.messageId === undefined) {
      // Message not sent yet — remember the expiry; the send callback strips
      // the keyboard (and notices) as soon as the message id exists.
      entry.expireReason = reason;
      return;
    }
    permissionTokens.delete(token);
    bot.api
      .editMessageReplyMarkup(entry.chatId, entry.messageId, {
        reply_markup: new InlineKeyboard(),
      })
      .catch(() => {});
    bot.api
      .sendMessage(
        entry.chatId,
        `🔐 权限请求已失效：<code>${escapeHtml(entry.label)}</code> — ${reason}`,
        { parse_mode: "HTML" },
      )
      .catch(() => {});
  }

  /**
   * Wording for a resolution the bot did not relay. permission.replied
   * carries no reason discriminator, and the ask timeout may be configured
   * elsewhere (external servers), so a reject is never claimed to be a
   * timeout — the model-side feedback (upstream's CorrectedError) already
   * tells the agent whether it was auto-rejected.
   */
  function resolutionReason(reply: string): string {
    if (reply === "dropped") {
      // The run was aborted or its session cleared; the server drops such
      // asks without publishing permission.replied.
      return "任务已结束，请求未被处理。";
    }
    if (reply === "reject") {
      return "已被拒绝（超时自动拒绝，或在其他客户端处理）。";
    }
    return `已在服务端处理（${escapeHtml(reply)}）。`;
  }

  function sendPermissionPrompt(request: PermissionRequest) {
    const chatId = mimo.getChatIdForSession(request.sessionId);
    if (!chatId) {
      // No chat is tracking this session; fall back to rejecting so the run
      // never hangs on an unanswerable prompt.
      mimo.replyPermission(request.requestId, "reject").catch(() => {});
      return;
    }
    // CSPRNG token (callback_data is limited to 64 bytes).
    const token = randomBytes(6).toString("base64url");
    const patternText = escapeHtml(request.patterns.join(", ") || "*");
    const permissionText = escapeHtml(request.permission);
    const entry: PermissionTokenEntry = {
      requestId: request.requestId,
      ts: Date.now(),
      chatId,
      label: `${request.permission} (${request.patterns.join(", ") || "*"})`,
    };
    permissionTokens.set(token, entry);
    const kb = new InlineKeyboard()
      .text("✅ 允许一次", `perm:${token}:once`)
      .text("⚡ 总是允许", `perm:${token}:always`)
      .row()
      .text("❌ 拒绝", `perm:${token}:reject`);
    bot.api
      .sendMessage(
        chatId,
        `🔐 权限请求: <code>${permissionText}</code> (<code>${patternText}</code>)`,
        {
          parse_mode: "HTML",
          reply_markup: kb,
        },
      )
      .then((sent) => {
        // The entry may have expired while the send was in flight (ask
        // timeout, /cancel, another client) — apply the pending expiry now
        // the message id exists so no dead keyboard survives.
        if (permissionTokens.get(token) === entry) {
          entry.messageId = sent.message_id;
          if (entry.expireReason !== undefined) {
            expirePermissionPrompt(token, entry, entry.expireReason);
          }
        }
      })
      .catch(() => {
        // Prompt never arrived; nothing to expire, drop the tracking.
        if (permissionTokens.get(token) === entry) {
          permissionTokens.delete(token);
        }
      });
  }

  // Backstop for prompts whose ask vanished without any resolution event
  // (SSE gaps, lost echoes). The server-side ask timeout normally resolves
  // things long before this. Exported through createBot's return value so
  // the wiring can be exercised without waiting a real 10 minutes.
  function sweepExpiredPermissions(now: number): number {
    const expired = expiredPermissionTokens(permissionTokens, now);
    for (const token of expired) {
      const entry = permissionTokens.get(token);
      if (!entry) continue;
      expirePermissionPrompt(token, entry, "长时间未处理，已过期。");
      permissionTokens.delete(token);
    }
    return expired.length;
  }
  const permissionSweeper = setInterval(
    () => sweepExpiredPermissions(Date.now()),
    60_000,
  );
  permissionSweeper.unref?.();

  // Asks resolved without the bot (ask timeout, another client, aborted run)
  // get their dead buttons stripped and an expiry notice. Asks the bot
  // already answered are untracked in replyPermission before the round trip,
  // so the server's permission.replied echo never lands here.
  mimo.onPermissionResolved = (resolved) => {
    for (const [token, entry] of permissionTokens) {
      if (entry.requestId !== resolved.requestId) continue;
      expirePermissionPrompt(token, entry, resolutionReason(resolved.reply));
      return;
    }
  };

  mimo.onPermissionRequest = sendPermissionPrompt;

  async function sendLong(chatId: string, text: string) {
    const chunks = formatLong(text);

    // Too many chunks → send as a single document instead of flooding the
    // chat. Fall back to inline messages if the document send fails.
    if (shouldFallbackToDocument(chunks.length)) {
      const body = prepareDocumentContent(chunks);
      try {
        await bot.api.sendDocument(
          chatId,
          new InputFile(Buffer.from(body, "utf-8"), "response.txt"),
        );
        return;
      } catch {
        // fall through to per-chunk sending below
      }
    }

    for (const chunk of chunks) {
      try {
        await bot.api.sendMessage(chatId, chunk, { parse_mode: "HTML" });
      } catch {
        await bot.api.sendMessage(chatId, chunk.replace(/<[^>]+>/g, ""));
      }
    }
  }

  type MimoRunOpts = {
    logPrefix: string;
    mimoOpts?: SendMessageOpts;
  };

  async function runMimoCommand(ctx: Context, text: string, opts: MimoRunOpts) {
    const chatId = String(ctx.chat?.id);
    if (processing.has(chatId)) {
      await ctx.reply("Task running. Wait or /cancel.");
      return;
    }
    processing.add(chatId);

    // Long polling processes updates serially. The task must run in the
    // background so /cancel and permission callbacks can reach the bot.
    let releaseUpdate = () => {};
    const queued = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    const task = finishMimoCommand(ctx, chatId, text, opts, releaseUpdate);
    if (bot.isRunning()) {
      void task.catch((err) => console.error("[bot] Task failed:", err));
      return;
    }
    await Promise.race([task, queued]);
  }

  async function finishMimoCommand(
    ctx: Context,
    chatId: string,
    text: string,
    opts: MimoRunOpts,
    releaseUpdate: () => void,
  ) {
    const startTime = Date.now();

    // Keep the "typing…" indicator alive while mimo is working.
    // Telegram expires the status after ~5 seconds, so refresh every 4s.
    const typingWarn = (e: unknown) =>
      console.warn(
        `[typing] chat=${chatId}:`,
        e instanceof Error ? e.message : e,
      );
    const typingInterval = setInterval(() => {
      bot.api.sendChatAction(chatId, "typing").catch(typingWarn);
    }, 4000);
    bot.api.sendChatAction(chatId, "typing").catch(typingWarn);

    let queueNotice: Promise<unknown> | undefined;
    try {
      const sawAnyEvent = { value: false };
      const onEvent = (event: Record<string, unknown>) => {
        sawAnyEvent.value = true;
        const evType = event.type as string | undefined;
        if (!evType) return;
        let v = getVerbosity(evType, config);
        // /think forces reasoning visibility for this run regardless of the
        // MIMO_SHOW_REASONING default (the serve protocol always delivers
        // reasoning parts; the CLI --thinking flag no longer applies).
        if (evType === "reasoning" && opts.mimoOpts?.thinking && v === "off") {
          v = "full";
        }
        if (v === "off") return;
        if (evType === "text") {
          if (v === "brief") {
            const part = event.part as { text?: string } | undefined;
            const firstLine = (part?.text ?? "").split("\n")[0] ?? "";
            if (firstLine) {
              bot.api
                .sendMessage(chatId, firstLine.slice(0, 500))
                .catch(() => {});
            }
          } else if (v === "hint") {
            bot.api
              .sendMessage(chatId, `${hintIcon(evType)} 回复中...`)
              .catch(() => {});
          }
          return;
        }
        if (v === "hint") {
          bot.api.sendMessage(chatId, formatEventHint(event)).catch(() => {});
        } else if (v === "brief") {
          bot.api.sendMessage(chatId, formatEventBrief(event)).catch(() => {});
        } else if (v === "full") {
          bot.api.sendMessage(chatId, formatEventFull(event)).catch(() => {});
        }
      };

      const mergedOpts: SendMessageOpts = {
        ...opts.mimoOpts,
        onEvent,
        onQueued: () => {
          queueNotice = ctx
            .reply(
              "MiMo Code queued your message. Use /cancel to stop the session.",
            )
            .catch(() => {})
            .finally(releaseUpdate);
        },
      };
      const result = await mimo.sendMessage(chatId, text, mergedOpts);
      await queueNotice;

      if (!result.content) {
        if (result.queued) {
          await ctx.reply(
            "The queued task completed. Open the session in MiMo Code to view the result.",
          );
          return;
        }
        // A run can complete with no parts, no info.error and no
        // session.error at all — observed on serve 0.1.15 when the
        // configured provider is dead (e.g. the MiMo free API sunset).
        // Without a reply the user sees typing, then nothing. When at least
        // one event arrived the run visibly did something (tool output
        // etc.), so stay quiet there.
        if (!sawAnyEvent.value) {
          await ctx
            .reply(
              "mimo returned an empty response. The model/provider may be unavailable — try /model, or check the server logs.",
            )
            .catch(() => {});
        }
        return;
      }
      if (config.showText === "off") {
        return;
      }
      if (config.showText === "full") {
        await sendLong(chatId, stripSystemTags(result.content));
      } else if (config.showText === "brief") {
        const firstLine = result.content.split("\n")[0] ?? result.content;
        await bot.api
          .sendMessage(chatId, firstLine.slice(0, 500))
          .catch(() => {});
      } else if (config.showText === "hint") {
        await bot.api.sendMessage(chatId, "✓ 已回复").catch(() => {});
      }
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(
        `[${new Date().toISOString()}] ${opts.logPrefix} chat=${chatId} time=${elapsed}s`,
      );
    } catch (err) {
      await queueNotice;
      if (err instanceof TaskCancelledError) return;
      const msg = err instanceof Error ? err.message : String(err);
      try {
        await ctx.reply(`Error: ${sanitizeError(msg)}`);
      } catch {}
    } finally {
      clearInterval(typingInterval);
      processing.delete(chatId);
    }
  }

  async function renderExplorer(ctx: Context, chatId: string, isEdit = false) {
    // F5: sweep stale folder-name wait entries (5 min TTL)
    const now = Date.now();
    for (const [key, entry] of waitingForFolderName) {
      if (now - entry.ts > 5 * 60_000) {
        waitingForFolderName.delete(key);
        pendingFolderName.delete(key);
      }
    }

    const rawCurrent = browsingPaths.get(chatId) ?? mimo.getWorkDir();
    const current = isInsideRoot(rawCurrent, config.workdirRoot)
      ? rawCurrent
      : config.workdirRoot;
    let subdirs: string[] = [];
    let errMessage = "";
    try {
      if (fs.existsSync(current)) {
        const entries = fs.readdirSync(current, { withFileTypes: true });
        subdirs = entries
          .filter((e) => e.isDirectory() && !e.name.startsWith("."))
          .map((e) => e.name)
          .sort();
      } else {
        errMessage = `Directory does not exist: <code>${current}</code>`;
      }
    } catch (err) {
      errMessage = `Error reading directory: ${(err as Error).message}`;
    }

    browsingSubdirs.set(chatId, subdirs);

    const kb = new InlineKeyboard();

    if (subdirs.length > 0) {
      for (let i = 0; i < subdirs.length; i++) {
        kb.text(`📁 ${subdirs[i]}`, `wd:nav:${i}`);
        if (i % 2 === 1) kb.row();
      }
      if (subdirs.length % 2 !== 0) kb.row();
    } else if (!errMessage) {
      errMessage = "<i>(No subdirectories found)</i>";
    }

    const isRoot = path.resolve(current) === path.resolve(config.workdirRoot);
    if (!isRoot) {
      kb.text("⬅️ Up", "wd:nav:up");
    }
    kb.text("➕ Create New Folder Here", "wd:newfolder").row();
    kb.text("✅ Select This", "wd:sel");
    kb.text("❌ Close", "wd:close");

    const messageText =
      `<b>📁 Workspace Explorer</b>\n\n` +
      `Current Path:\n<code>${current}</code>\n\n` +
      (errMessage ? `${errMessage}\n\n` : "") +
      `Select a folder below to navigate, then click <b>Select This</b> to confirm.`;

    if (isEdit) {
      try {
        await ctx.editMessageText(messageText, {
          parse_mode: "HTML",
          reply_markup: kb,
        });
      } catch (err) {
        console.error("Failed to edit explorer message:", err);
      }
    } else {
      await ctx.reply(messageText, {
        parse_mode: "HTML",
        reply_markup: kb,
      });
    }
  }

  // ── /workdir ─────────────────────────────────────────
  bot.command("workdir", async (ctx) => {
    if (!checkAuth(ctx, config)) {
      await ctx.reply("Access denied.");
      return;
    }
    if (!config.workdirBrowseEnabled) {
      await ctx.reply(
        "The /workdir feature is not enabled. Set <code>MIMO_WORKDIR_BROWSE=true</code> to enable.",
        { parse_mode: "HTML" },
      );
      return;
    }
    const chatId = String(ctx.chat.id);
    // F1: seed browsing from workdirRoot, not from mimo's workdir
    browsingPaths.set(chatId, config.workdirRoot);
    await renderExplorer(ctx, chatId);
  });

  function mainMenuKb(): InlineKeyboard {
    return new InlineKeyboard()
      .text("Status", "/status")
      .text("Sessions", "/sessions")
      .row()
      .text("Model", "/model")
      .text("New Session", "/new");
  }

  // ── /start ───────────────────────────────────────────
  bot.command("start", async (ctx) => {
    if (!checkAuth(ctx, config)) {
      await ctx.reply("Access denied.");
      return;
    }
    const version = await mimo.getVersion();

    await ctx.reply(
      `<b>MiMoCode Bot</b> v${version}\n\n` +
        `Send any message to chat with your MiMoCode agent.\n\n` +
        `<b>Quick Actions</b>`,
      { parse_mode: "HTML", reply_markup: mainMenuKb() },
    );
  });

  // ── /help ────────────────────────────────────────────
  bot.command("help", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    await ctx.reply(
      `<b>Commands</b>\n\n` +
        `<b>Chat</b>\n` +
        `Send any text to chat with MiMoCode\n\n` +
        `<b>Sessions</b>\n` +
        `/new — Start new session\n` +
        `/cancel — Stop running task\n` +
        `/sessions — List sessions (reply number to switch)\n` +
        `/delete — Delete a session\n\n` +
        `<b>Modes</b>\n` +
        `/use — List and switch available agents\n` +
        `/compose — Run the legacy Compose agent if available\n` +
        `/max — Max parallel sampling\n` +
        `/think — Run with thinking mode\n\n` +
        `<b>Info</b>\n` +
        `/model — Switch model\n` +
        `/status — Connection info\n` +
        `/version — Version info\n\n` +
        `🔐 Permission requests appear as inline buttons — approve or reject them right here.`,
      { parse_mode: "HTML", reply_markup: mainMenuKb() },
    );
  });

  // ── /version ─────────────────────────────────────────
  bot.command("version", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const v = await mimo.getVersion();
    await ctx.reply(`MiMoCode v${v}`);
  });

  // ── /new ─────────────────────────────────────────────
  bot.command("new", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const chatId = String(ctx.chat.id);
    if (processing.has(chatId)) {
      await ctx.reply(
        "Task running. Wait or /cancel before starting a new session.",
      );
      return;
    }

    const oldSession = mimo.getSessionId(chatId);
    if (oldSession) {
      if (mimo.isSessionRunning(oldSession)) {
        await ctx.reply("This session is running a Telegram task.");
        return;
      }
      try {
        await mimo.deleteSession(oldSession);
      } catch (err) {
        // An already-deleted (stale) session is not an error — just clear
        // local state and continue.
        if (!(err instanceof SessionNotFoundError)) {
          await ctx.reply(
            `Failed to clear old session: ${sanitizeError(err instanceof Error ? err.message : String(err))}`,
          );
          return;
        }
      }
    }
    mimo.clearSession(chatId);
    await ctx.reply("Session cleared. Send a new message to start fresh.");
  });

  // ── /status ──────────────────────────────────────────
  bot.command("status", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const chatId = String(ctx.chat.id);

    const [version, sessionList] = await Promise.all([
      mimo.getVersion(),
      mimo.listSessions(),
    ]);

    const currentSession = mimo.getSessionId(chatId);
    const current = sessionList.find((s) => s.id === currentSession);
    const model = mimo.getModel(chatId);
    const agent = mimo.getAgent(chatId) ?? "build";

    const lines = [
      `<b>Status</b>`,
      ``,
      `Server: <code>${server.url}</code>`,
      `Version: ${version}`,
      `Permissions: ${config.skipPermissions ? "auto-approve" : "interactive buttons"}`,
      ...(config.skipPermissions
        ? []
        : [
            `Ask timeout: ${
              config.permissionAskTimeoutMs > 0
                ? `${Math.round(config.permissionAskTimeoutMs / 1000)}s`
                : "off"
            }`,
          ]),
      `Sessions: ${sessionList.length}`,
      `Model: <code>${model ?? "default"}</code>`,
      `Agent: <code>${agent}</code>`,
    ];

    if (current) {
      const ago = Date.now() - current.updated;
      const mins = Math.floor(ago / 60000);
      lines.push(
        ``,
        `Current: <code>${current.id.slice(0, 16)}...</code>`,
        `Title: ${current.title}`,
        `Active: ${mins < 1 ? "just now" : `${mins}m ago`}`,
      );
    } else {
      lines.push(``, `No active session.`);
    }

    await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
  });

  // ── /sessions ────────────────────────────────────────
  bot.command("sessions", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const chatId = String(ctx.chat.id);

    const sessions = await mimo.listSessions();

    if (sessions.length === 0) {
      await ctx.reply("No sessions found.");
      return;
    }

    const currentSession = mimo.getSessionId(chatId);
    const lines = [`<b>Sessions</b> (${sessions.length})\n`];

    for (let i = 0; i < Math.min(sessions.length, 15); i++) {
      const s = sessions[i];
      const isCurrent = s.id === currentSession;
      const marker = isCurrent ? " *" : "";
      const ago = Date.now() - s.updated;
      const timeStr =
        ago < 60000
          ? "now"
          : ago < 3600000
            ? `${Math.floor(ago / 60000)}m`
            : ago < 86400000
              ? `${Math.floor(ago / 3600000)}h`
              : `${Math.floor(ago / 86400000)}d`;
      lines.push(
        `${i + 1}. <code>${s.id.slice(0, 16)}</code>${marker} ${timeStr}`,
        `   ${s.title}`,
        ``,
      );
    }

    if (sessions.length > 15) {
      lines.push(`... and ${sessions.length - 15} more`);
    }

    lines.push(`Reply a number to switch session`);

    const now = Date.now();
    for (const [key, val] of lastSessions) {
      if (now - val.ts > 5 * 60_000) lastSessions.delete(key);
    }
    lastSessions.set(chatId, {
      sessions: sessions.map((s) => ({ id: s.id, title: s.title })),
      ts: now,
    });
    await sendLong(chatId, lines.join("\n"));
  });

  // ── /model ──────────────────────────────────────────
  bot.command("model", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const chatId = String(ctx.chat.id);
    const target = ctx.match?.trim();

    if (!target) {
      const current = mimo.getModel(chatId);
      await ctx.reply(
        `<b>Model</b>: <code>${current ?? "default"}</code>\n\nUsage: /model &lt;provider/model&gt;`,
        { parse_mode: "HTML" },
      );
      return;
    }

    mimo.setModel(chatId, target);
    await ctx.reply(`Model → <code>${target}</code>`, { parse_mode: "HTML" });
  });

  async function loadSelectableAgents(
    ctx: Context,
  ): Promise<string[] | undefined> {
    try {
      return await mimo.listAgents();
    } catch (err) {
      console.warn(
        `[bot] failed to list agents: ${err instanceof Error ? err.message : err}`,
      );
      await ctx.reply(
        "Could not load agents from MiMo Code. Check /status and try again.",
      );
      return undefined;
    }
  }

  // ── /use ───────────────────────────────────────────
  bot.command("use", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const chatId = String(ctx.chat.id);
    const target = ctx.match?.trim();

    const agents = await loadSelectableAgents(ctx);
    if (!agents) return;

    if (agents.length === 0) {
      await ctx.reply("MiMo Code returned no selectable agents.");
      return;
    }

    if (!target) {
      const current = escapeHtml(mimo.getAgent(chatId) ?? "server default");
      const list = agents
        .map((agent) => `• <code>${escapeHtml(agent)}</code>`)
        .join("\n");
      await ctx.reply(
        `<b>Agent</b>: <code>${current}</code>\n\n${list}\n\nUsage: /use &lt;agent&gt;`,
        {
          parse_mode: "HTML",
        },
      );
      return;
    }

    if (!agents.includes(target)) {
      await ctx.reply(
        "That agent is unavailable. Send /use to list available agents.",
      );
      return;
    }

    mimo.setAgent(chatId, target);
    await ctx.reply(`Agent → <code>${escapeHtml(target)}</code>`, {
      parse_mode: "HTML",
    });
  });

  // ── /compose ─────────────────────────────────────────
  bot.command("compose", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const agents = await loadSelectableAgents(ctx);
    if (!agents) return;
    if (!agents.includes("compose")) {
      await ctx.reply(
        "This server does not provide the legacy Compose agent. If it has the compose-next skill, select /use build and send a message such as “Use the /compose-next skill to build a to-do app.”",
      );
      return;
    }

    const text = ctx.match?.trim();
    if (!text) {
      await ctx.reply("Usage: /compose <your idea>");
      return;
    }
    await runMimoCommand(ctx, text, {
      logPrefix: "compose",
      mimoOpts: { agent: "compose" },
    });
  });

  // ── /max ────────────────────────────────────────────
  bot.command("max", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const text = ctx.match?.trim();
    if (!text) {
      await ctx.reply("Usage: /max &lt;complex task&gt;");
      return;
    }
    await runMimoCommand(ctx, text, {
      logPrefix: "max",
      mimoOpts: { variant: "max" },
    });
  });

  // ── /think ───────────────────────────────────────────
  // Forces reasoning visibility for this run regardless of MIMO_SHOW_REASONING
  // (the serve protocol always delivers reasoning parts).
  bot.command("think", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const text = ctx.match?.trim();
    if (!text) {
      await ctx.reply(
        `Usage: /think &lt;your question&gt;\n\n` +
          `Runs with reasoning content shown (overrides MIMO_SHOW_REASONING for this run).`,
      );
      return;
    }
    await runMimoCommand(ctx, text, {
      logPrefix: "think",
      mimoOpts: { thinking: true },
    });
  });

  // ── /delete ──────────────────────────────────────────
  bot.command("delete", async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const chatId = String(ctx.chat.id);

    // ctx.match is "" (not undefined) for a bare /delete — treat it as
    // absent so the bound session is the default target.
    const sessionId = ctx.match?.trim();
    const target = sessionId ? sessionId : mimo.getSessionId(chatId);
    if (!target) {
      await ctx.reply("No active session to delete.");
      return;
    }
    if (
      mimo.isSessionRunning(target) ||
      (target === mimo.getSessionId(chatId) && processing.has(chatId))
    ) {
      await ctx.reply(
        "Task running. Wait or /cancel before deleting the session.",
      );
      return;
    }

    try {
      await mimo.deleteSession(target);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        // The session is already gone — treat as deleted.
        if (mimo.getSessionId(chatId) === target) {
          mimo.clearSession(chatId);
        }
        await ctx.reply("Session deleted.");
        return;
      }
      await ctx.reply(
        `Delete failed: ${sanitizeError(err instanceof Error ? err.message : String(err))}`,
      );
      return;
    }
    if (mimo.getSessionId(chatId) === target) {
      mimo.clearSession(chatId);
    }
    await ctx.reply("Session deleted.");
  });

  // ── /cancel, /stop ──────────────────────────────────
  bot.command(["cancel", "stop"], async (ctx) => {
    if (!checkAuth(ctx, config)) return;
    const chatId = String(ctx.chat.id);
    // F5: clean up folder-creation wait state on cancel
    const hadWaitEntry = waitingForFolderName.has(chatId);
    waitingForFolderName.delete(chatId);
    pendingFolderName.delete(chatId);
    let aborted: boolean;
    try {
      aborted = await mimo.abort(chatId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await ctx.reply(`Could not cancel the task: ${sanitizeError(message)}`);
      return;
    }
    if (aborted) {
      const parts = ["Task cancelled."];
      if (hadWaitEntry) parts.push("Folder creation also cancelled.");
      await ctx.reply(parts.join(" "));
    } else if (processing.has(chatId)) {
      await ctx.reply("The task is finishing.");
    } else if (hadWaitEntry) {
      await ctx.reply("Folder creation cancelled.");
    } else {
      await ctx.reply("No task running.");
    }
  });

  // ── Text messages → mimo run ─────────────────────────
  bot.on("message:text", async (ctx) => {
    if (!ctx.from) return;
    const userId = String(ctx.from.id);
    const chatId = String(ctx.chat.id);
    const text = ctx.message.text;

    if (!isAllowed(userId, config)) {
      await ctx.reply("Access denied.");
      return;
    }

    if (waitingForFolderName.has(chatId)) {
      // F5: typed access — extract parentPath from structured state
      const waitEntry = waitingForFolderName.get(chatId);
      if (!waitEntry) {
        waitingForFolderName.delete(chatId);
        await ctx.reply("Folder creation expired. Use /workdir to try again.");
        return;
      }
      const parentPath = waitEntry.parentPath;
      const folderName = text.trim();

      const isValid =
        folderName.length > 0 &&
        !/[/\\?%*:|"<>]/.test(folderName) &&
        folderName !== "." &&
        folderName !== "..";
      if (!isValid) {
        const cancelKb = new InlineKeyboard().text(
          "🔙 Cancel",
          "wd:mkdir:cancel",
        );
        await ctx.reply(
          `❌ <b>Invalid folder name!</b>\n\n` +
            `A folder name cannot contain slashes or special characters, and cannot be "." or "..".\n\n` +
            `Please try again, or click <b>Cancel</b>:`,
          { parse_mode: "HTML", reply_markup: cancelKb },
        );
        return;
      }

      pendingFolderName.set(chatId, folderName);

      const confirmText =
        `<b>❓ Confirm Directory Creation</b>\n\n` +
        `Do you want to create a new folder named <code>${folderName}</code> inside:\n<code>${parentPath}</code>?\n\n` +
        `Please click <b>Confirm</b> to create, <b>Don't Confirm</b> to enter a different name, or <b>Cancel</b> to abort.`;

      const confirmKb = new InlineKeyboard()
        .text("✅ Confirm", "wd:mkdir:yes")
        .text("❌ Don't Confirm", "wd:mkdir:no")
        .row()
        .text("🔙 Cancel", "wd:mkdir:cancel");

      await ctx.reply(confirmText, {
        parse_mode: "HTML",
        reply_markup: confirmKb,
      });
      return;
    }

    const num = Number.parseInt(text, 10);
    if (num >= 1 && text === String(num)) {
      const entry = lastSessions.get(chatId);
      if (entry && num <= entry.sessions.length) {
        if (processing.has(chatId)) {
          await ctx.reply(
            "Task running. Wait or /cancel before switching sessions.",
          );
          return;
        }
        const target = entry.sessions[num - 1];
        const current = mimo.getSessionId(chatId);
        try {
          if (current && current !== target.id) {
            await mimo.requireConfirmedSession(current);
          }
          await mimo.requireConfirmedSession(target.id);
        } catch (err) {
          await ctx.reply(
            sanitizeError(err instanceof Error ? err.message : String(err)),
          );
          return;
        }
        mimo.setSession(chatId, target.id);
        await ctx.reply(
          `Switched to session:\n<code>${target.id}</code>\n${target.title}`,
          { parse_mode: "HTML" },
        );
        lastSessions.delete(chatId);
        return;
      }
    }

    await runMimoCommand(ctx, text, { logPrefix: "chat" });
  });

  // ── callback_query handler ────────────────────────────
  bot.on("callback_query:data", async (ctx) => {
    if (!checkAuth(ctx, config)) {
      await ctx.answerCallbackQuery({
        text: "Access denied.",
        show_alert: true,
      });
      return;
    }

    const chatId = String(ctx.chat?.id);
    const data = ctx.callbackQuery.data;

    if (data.startsWith("perm:")) {
      const [, token, choice] = data.split(":");
      const entry = token ? permissionTokens.get(token) : undefined;
      if (!entry || !choice || !["once", "always", "reject"].includes(choice)) {
        await ctx.answerCallbackQuery({
          text: "Permission prompt expired or invalid.",
          show_alert: true,
        });
        return;
      }
      permissionTokens.delete(token);
      try {
        await mimo.replyPermission(
          entry.requestId,
          choice as "once" | "always" | "reject",
        );
        await ctx.answerCallbackQuery({
          text:
            choice === "reject"
              ? "Permission rejected."
              : choice === "always"
                ? "Permission approved (always)."
                : "Permission approved (once).",
        });
      } catch (err) {
        // Keep the button alive so the user can retry after a network blip.
        permissionTokens.set(token, entry);
        await ctx.answerCallbackQuery({
          text: `Reply failed: ${(err as Error).message.slice(0, 100)}`,
          show_alert: true,
        });
      }
      return;
    }

    if (data.startsWith("wd:")) {
      const parts = data.split(":");
      const action = parts[1];
      const current = browsingPaths.get(chatId) ?? mimo.getWorkDir();

      if (action === "close") {
        await ctx.answerCallbackQuery();
        browsingPaths.delete(chatId);
        browsingSubdirs.delete(chatId);
        try {
          await ctx.deleteMessage();
        } catch {
          await ctx.editMessageText("<i>Explorer closed.</i>", {
            parse_mode: "HTML",
          });
        }
        return;
      }

      if (action === "newfolder") {
        await ctx.answerCallbackQuery();
        waitingForFolderName.set(chatId, {
          parentPath: current,
          ts: Date.now(),
        });
        pendingFolderName.delete(chatId);

        const promptText =
          `<b>📝 Create New Folder Here</b>\n\n` +
          `Parent Path:\n<code>${current}</code>\n\n` +
          `Please reply with a valid folder name (e.g., <code>my-project</code>).`;

        const cancelKb = new InlineKeyboard().text(
          "🔙 Cancel",
          "wd:mkdir:cancel",
        );
        try {
          await ctx.editMessageText(promptText, {
            parse_mode: "HTML",
            reply_markup: cancelKb,
          });
        } catch {
          await ctx.reply(promptText, {
            parse_mode: "HTML",
            reply_markup: cancelKb,
          });
        }
        return;
      }

      if (action === "mkdir") {
        const arg = parts[2];
        const waitEntry = waitingForFolderName.get(chatId);
        const parentPath = waitEntry?.parentPath;
        const folderName = pendingFolderName.get(chatId);

        if (arg === "cancel") {
          await ctx.answerCallbackQuery();
          waitingForFolderName.delete(chatId);
          pendingFolderName.delete(chatId);
          await renderExplorer(ctx, chatId, true);
          return;
        }

        if (arg === "no") {
          await ctx.answerCallbackQuery();
          pendingFolderName.delete(chatId);
          // Re-prompt folder name input
          const promptText =
            `<b>📝 Create New Folder Here</b>\n\n` +
            `Parent Path:\n<code>${current}</code>\n\n` +
            `Please reply with a valid folder name (e.g., <code>my-project</code>).`;

          const cancelKb = new InlineKeyboard().text(
            "🔙 Cancel",
            "wd:mkdir:cancel",
          );
          try {
            await ctx.editMessageText(promptText, {
              parse_mode: "HTML",
              reply_markup: cancelKb,
            });
          } catch {
            await ctx.reply(promptText, {
              parse_mode: "HTML",
              reply_markup: cancelKb,
            });
          }
          return;
        }

        if (arg === "yes") {
          if (!parentPath || !folderName) {
            await ctx.answerCallbackQuery({
              text: "Session state missing.",
              show_alert: true,
            });
            return;
          }

          const targetPath = path.resolve(parentPath, folderName);

          try {
            // F3: guard mkdir target inside workspace root BEFORE writing
            if (!isInsideRoot(targetPath, config.workdirRoot)) {
              await ctx.answerCallbackQuery({
                text: "Cannot create a folder outside the workspace root.",
                show_alert: true,
              });
              waitingForFolderName.delete(chatId);
              pendingFolderName.delete(chatId);
              await renderExplorer(ctx, chatId, true);
              return;
            }

            // F3: re-validate at write time
            if (folderName === "." || folderName === "..") {
              await ctx.answerCallbackQuery({
                text: "Invalid folder name.",
                show_alert: true,
              });
              return;
            }

            fs.mkdirSync(targetPath, { recursive: true });
            await ctx.answerCallbackQuery({
              text: `Folder created: ${folderName}`,
            });

            waitingForFolderName.delete(chatId);
            pendingFolderName.delete(chatId);

            // Update active browsing path to the newly created folder
            const nextNav = isInsideRoot(targetPath, config.workdirRoot)
              ? targetPath
              : config.workdirRoot;
            browsingPaths.set(chatId, nextNav);
            await renderExplorer(ctx, chatId, true);
          } catch (err) {
            await ctx.answerCallbackQuery({
              text: `Failed to create folder: ${(err as Error).message}`,
              show_alert: true,
            });
          }
          return;
        }
      }

      if (action === "sel") {
        if (processing.size > 0 || mimo.hasUnconfirmedTurns()) {
          await ctx.answerCallbackQuery({
            text: "Wait for active tasks before switching the workspace.",
            show_alert: true,
          });
          return;
        }
        // F2: guard setWorkDir to stay inside workspace root. The callback is
        // answered exactly once — failure paths use reply() so the alert is
        // not swallowed by a second answerCallbackQuery.
        if (!isInsideRoot(current, config.workdirRoot)) {
          await ctx.answerCallbackQuery({
            text: "Cannot select a directory outside the workspace root.",
            show_alert: true,
          });
          return;
        }
        try {
          await mimo.setWorkDir(current);
        } catch (err) {
          await ctx.answerCallbackQuery({
            text: "Directory switch failed.",
            show_alert: true,
          });
          await ctx.reply(
            `Failed to switch directory: ${(err as Error).message}`,
          );
          return;
        }
        await ctx.answerCallbackQuery();
        browsingPaths.delete(chatId);
        browsingSubdirs.delete(chatId);

        const text = `✅ <b>Working directory updated to:</b>\n<code>${current}</code>`;
        try {
          await ctx.editMessageText(text, { parse_mode: "HTML" });
        } catch {
          await ctx.reply(text, { parse_mode: "HTML" });
        }
        return;
      }

      if (action === "nav") {
        const arg = parts[2];
        let nextPath = current;
        if (arg === "up") {
          nextPath = path.resolve(current, "..");
        } else {
          const index = Number.parseInt(arg, 10);
          const subdirs = browsingSubdirs.get(chatId) ?? [];
          const folder = subdirs[index];
          if (folder) {
            nextPath = path.resolve(current, folder);
          } else {
            await ctx.answerCallbackQuery({
              text: "Folder not found.",
              show_alert: true,
            });
            return;
          }
        }

        // F1: boundary check BEFORE filesystem access
        if (!isInsideRoot(nextPath, config.workdirRoot)) {
          await ctx.answerCallbackQuery({
            text: "Navigation outside workspace is not allowed.",
            show_alert: true,
          });
          return;
        }

        try {
          fs.accessSync(nextPath, fs.constants.R_OK);
          browsingPaths.set(chatId, nextPath);
          await ctx.answerCallbackQuery();
          await renderExplorer(ctx, chatId, true);
        } catch (err) {
          await ctx.answerCallbackQuery({
            text: `Cannot access folder: ${(err as Error).message}`,
            show_alert: true,
          });
        }
        return;
      }
    }
  });

  bot.catch((err) => {
    console.error("Bot error:", err);
  });

  // sweepExpiredPermissions is a test seam for the backstop sweeper interval
  // (index.ts ignores it); the interval itself calls the exact same function.
  return { bot, client: mimo, server, sweepExpiredPermissions };
}
