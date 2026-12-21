import http from "node:http";
import { ensureMongoDb, getMongoUriFromEnv } from "./db/mongo.js";
import {
  clearTelegramWebhook,
  fetchTelegramUpdates,
  getBotConfig,
  pollPendingBotOrders,
  processTelegramUpdate,
} from "./lib/telegram-bot.js";

const PORT = Number(process.env["PORT"] ?? "3000") || 3000;
const LIFECYCLE_TICK_MS = 3_000;

let shuttingDown = false;
let pollBusy = false;
let lastPollSummary = { checked: 0, delivered: 0, expired: 0, at: "" };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const pathname = parsedUrl.pathname;

  if ((pathname === "/" || pathname === "/health") && method === "GET") {
    const cfg = getBotConfig();
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "zimbola-telegram-bot",
        mode: "long-polling",
        gateway: "anujbots-autoqr",
        manualAmountMode: !cfg.gatewayPrefillAmount,
        qrExpiryMinutes: cfg.orderTimeoutMin,
        pollIntervalSec: cfg.pollIntervalSec,
        lastPoll: lastPollSummary,
      }),
    );
    return;
  }

  res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: false, error: "Not Found" }));
}

const server = http.createServer((req, res) => {
  void handleHttpRequest(req, res).catch((err) => {
    console.error("[http] Request error:", err instanceof Error ? err.message : String(err));
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Internal Server Error" }));
    }
  });
});

async function runPaymentPollerLoop(): Promise<void> {
  const cfg = getBotConfig();
  console.log(
    `[poller] Started Gateway auto-verification & expiry loop (tick=3s, poll=${cfg.pollIntervalSec}s, expiry=${cfg.orderTimeoutMin}m, manualAmount=${!cfg.gatewayPrefillAmount})`,
  );
  while (!shuttingDown) {
    if (!pollBusy) {
      pollBusy = true;
      try {
        const res = await pollPendingBotOrders(false);
        lastPollSummary = { ...res, at: new Date().toISOString() };
        if (res.delivered > 0 || res.expired > 0) {
          console.log(
            `[poller] checked=${res.checked} delivered=${res.delivered} expired=${res.expired}`,
          );
        }
      } catch (err) {
        console.error("[poller] Error:", err instanceof Error ? err.message : String(err));
      } finally {
        pollBusy = false;
      }
    }
    await sleep(LIFECYCLE_TICK_MS);
  }
}

async function runTelegramUpdateLoop(): Promise<void> {
  let offset = 0;
  console.log("[bot] Listening for Telegram updates via long-polling...");

  while (!shuttingDown) {
    try {
      const updates = await fetchTelegramUpdates(offset, 25);
      for (const update of updates) {
        if (typeof update.update_id === "number" && update.update_id >= offset) {
          offset = update.update_id + 1;
        }
        void processTelegramUpdate(update).catch((err) => {
          console.error(
            "[bot] Update handler error:",
            err instanceof Error ? err.message : String(err),
          );
        });
      }
    } catch (err) {
      if (!shuttingDown) {
        console.error(
          "[bot] Polling loop error (retrying in 3s):",
          err instanceof Error ? err.message : String(err),
        );
        await sleep(3_000);
      }
    }
  }
}

async function main(): Promise<void> {
  const cfg = getBotConfig();
  if (!cfg.botToken) {
    console.error("[fatal] BOT_TOKEN environment variable is missing!");
    process.exit(1);
  }
  try {
    getMongoUriFromEnv();
  } catch (err) {
    console.error(`[fatal] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  if (!process.env["ACCESS_SESSION_SECRET"]?.trim()) {
    console.error(
      "[fatal] ACCESS_SESSION_SECRET environment variable is missing (must match Website env)!",
    );
    process.exit(1);
  }
  if (!cfg.gatewayApiKey) {
    console.warn(
      "[warn] GATEWAY_API_KEY is missing. Set it in Railway Variables to enable UPI payments.",
    );
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(
      `[http] Server listening on port ${PORT} (AutoQR Gateway, expiry=${cfg.orderTimeoutMin}m, manualAmount=${!cfg.gatewayPrefillAmount})`,
    );
  });

  await ensureMongoDb();
  console.log("[db] MongoDB Atlas connected & indexes verified.");

  const hook = await clearTelegramWebhook(false);
  console.log(
    `[bot] Connected as @${hook.botUsername || "unknown"} (old webhook cleared=${hook.ok})`,
  );

  void runPaymentPollerLoop();
  await runTelegramUpdateLoop();
}

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[bot] Received ${signal}, shutting down cleanly...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4_000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

main().catch((err) => {
  console.error("[fatal] Startup failed:", err);
  process.exit(1);
});
