import { copyFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { createBot } from "./bot.js";
import { loadConfig } from "./config.js";

const root = resolve(import.meta.dirname ?? process.cwd(), "..");

// First-run: create .env from template
if (!existsSync(resolve(root, ".env"))) {
  if (existsSync(resolve(root, ".env.example"))) {
    copyFileSync(resolve(root, ".env.example"), resolve(root, ".env"));
    console.log("Created .env from .env.example — edit it with your tokens.");
  }
}

const config = loadConfig();
const { bot, client, server } = createBot(config);

console.log(`
  ██╗  ██╗██╗███╗   ██╗ ██████╗ ██████╗ ███████╗██████╗
  ██║  ██║██║████╗  ██║██╔════╝ ██╔══██╗██╔════╝██╔══██╗
  ███████║██║██╔██╗ ██║██║  ███╗██████╔╝█████╗  ██║  ██║
  ██╔══██║██║██║╚██╗██║██║   ██║██╔══██╗██╔══╝  ██║  ██║
  ██║  ██║██║██║ ╚████║╚██████╔╝██║  ██║███████╗██████╔╝
  ╚═╝  ╚═╝╚═╝╚═╝  ╚═══╝ ╚═════╝ ╚═╝  ╚═╝╚══════╝╚═════╝
`);

// Start (or connect to) the mimo serve process.
console.log(
  `  Server:    ${server.url}${server.isManaged ? " (managed)" : " (external)"}`,
);
let shuttingDown = false;
let shutdownTask: Promise<void> | undefined;
function shutdown(): Promise<void> {
  shutdownTask ??= (async () => {
    console.log("\n  Shutting down...");
    await client.stopEvents();
    await server.stop();
    await bot.stop();
  })();
  return shutdownTask;
}

const stopOnSignal = () => {
  shuttingDown = true;
  void shutdown().then(
    () => process.exit(0),
    (err) => {
      console.error("Shutdown failed:", err);
      process.exit(1);
    },
  );
};
process.once("SIGTERM", stopOnSignal);
process.once("SIGINT", stopOnSignal);

async function main() {
  try {
    await server.start();
  } catch (err) {
    if (shuttingDown) return;
    console.error(
      `  MiMoCode server: FAILED — ${err instanceof Error ? err.message : err}\n` +
        `  Install MiMo Code: https://mimo.xiaomi.com/mimocode/install\n` +
        `  Or set MIMO_CLI_PATH to the full path of the mimo executable\n` +
        `  Or set MIMO_API_URL to an already-running mimo serve instance`,
    );
    process.exitCode = 1;
    return;
  }

  if (shuttingDown) return;
  const version = await client.getVersion();
  if (shuttingDown) return;
  console.log(`  MiMoCode:  ${version || "OK"}`);

  // Open the SSE event stream (reconnects automatically).
  client.startEvents().catch((err) => {
    console.error(`  Event stream: FAILED — ${err.message}`);
  });

  console.log(`  Allowed users: ${config.allowedUserIds.join(", ")}`);
  console.log(
    `  Permissions: ${config.skipPermissions ? "auto-approve (dangerous)" : "interactive buttons"}`,
  );
  if (!config.skipPermissions) {
    console.log(
      `  Ask timeout: ${
        config.permissionAskTimeoutMs > 0
          ? `${Math.round(config.permissionAskTimeoutMs / 1000)}s (unanswered asks auto-reject)`
          : "disabled (unanswered asks wait indefinitely)"
      }`,
    );
  }

  console.log("\n  Registering bot commands...");
  const cmdResult = await bot.api.setMyCommands([
    { command: "start", description: "Show help & quick actions" },
    { command: "help", description: "Show all commands" },
    { command: "workdir", description: "Browse & change workspace directory" },
    { command: "new", description: "Start a new session" },
    { command: "cancel", description: "Stop running task" },
    { command: "status", description: "Connection & session info" },
    { command: "sessions", description: "List all sessions" },
    { command: "model", description: "Switch model" },
    { command: "use", description: "List and switch available agents" },
    {
      command: "compose",
      description: "Run the legacy Compose agent if available",
    },
    { command: "max", description: "Run with max parallel sampling" },
    { command: "think", description: "Run with reasoning shown" },
    { command: "delete", description: "Delete a session" },
    { command: "version", description: "MimoCode version" },
  ]);
  console.log(`  Commands registered: ${cmdResult ? "OK" : "FAILED"}`);

  console.log("\n  Bot started. Send /start in Telegram.\n");
  if (!shuttingDown) await bot.start();
}

try {
  await main();
} finally {
  await shutdown();
}
