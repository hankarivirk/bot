import http from "node:http";
import { ensureNeonSchema } from "./db/neon.js";
import { closePayuBrowser } from "./lib/payu.js";
import {
  clearTelegramWebhook,
  fetchTelegramUpdates,
  getBotConfig,
  getOrderCheckoutUrl,
  handlePayuWebhookOrder,
  pollPendingBotOrders,
  processTelegramUpdate,
} from "./lib/telegram-bot.js";

const PORT = Number(process.env["PORT"] ?? "3000") || 3000;
const LIFECYCLE_TICK_MS = 4_000;

let shuttingDown = false;
let pollBusy = false;
let lastPollSummary = { checked: 0, delivered: 0, expired: 0, at: "" };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readRawBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseWebhookBody(rawBody: string, contentType: string): Record<string, unknown> {
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(rawBody);
    const obj: Record<string, unknown> = {};
    params.forEach((v, k) => {
      obj[k] = v;
    });
    return obj;
  }
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractPayuWebhookFields(payload: Record<string, unknown>): {
  invoiceId: string;
  txnId: string | null;
} {
  const result =
    payload["result"] && typeof payload["result"] === "object"
      ? (payload["result"] as Record<string, unknown>)
      : null;
  const data =
    payload["data"] && typeof payload["data"] === "object"
      ? (payload["data"] as Record<string, unknown>)
      : null;

  const rawId =
    payload["invoiceNumber"] ??
    payload["invoice_number"] ??
    payload["udf1"] ??
    payload["merchantTransactionId"] ??
    payload["txnid"] ??
    result?.["invoiceNumber"] ??
    data?.["invoiceNumber"] ??
    "";

  const rawTxn =
    payload["mihpayid"] ??
    payload["bank_ref_num"] ??
    payload["bankRefNum"] ??
    payload["txnid"] ??
    result?.["mihpayid"] ??
    data?.["mihpayid"] ??
    null;

  return {
    invoiceId: typeof rawId === "string" ? rawId.trim() : String(rawId || "").trim(),
    txnId: rawTxn ? String(rawTxn).trim() : null,
  };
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
        gateway: "payu-oneapi",
        payuEnv: cfg.payuEnv,
        qrExpiryMinutes: cfg.orderTimeoutMin,
        qrExtractorEnabled: cfg.enableQrExtractor,
        pollIntervalSec: cfg.pollIntervalSec,
        lastPoll: lastPollSummary,
      }),
    );
    return;
  }

  if (pathname.startsWith("/pay/") && method === "GET") {
    const orderId = decodeURIComponent(pathname.slice(5)).trim();
    const info = await getOrderCheckoutUrl(orderId);
    if (!info) {
      res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
      res.end("<h3>Order not found or expired. Please create a new order in Telegram.</h3>");
      return;
    }
    if (info.status === "paid") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<h3>Payment already received! Return to Telegram for your access key.</h3>");
      return;
    }
    if (info.status !== "pending") {
      res.writeHead(410, { "content-type": "text/html; charset=utf-8" });
      res.end("<h3>This order has expired. Return to Telegram to generate a fresh QR.</h3>");
      return;
    }
    res.writeHead(302, { Location: info.payuLink, "cache-control": "no-store" });
    res.end();
    return;
  }

  // Optional PayU Webhook endpoint (not required — automatic poller works 100% without it!)
  if (pathname === "/webhook/payu" || pathname === "/payu-webhook") {
    if (method === "GET") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, endpoint: "payu-webhook" }));
      return;
    }
    if (method === "POST") {
      const rawBody = await readRawBody(req);
      const ct = String(req.headers["content-type"] ?? "").toLowerCase();
      const payload = parseWebhookBody(rawBody, ct);
      const { invoiceId, txnId } = extractPayuWebhookFields(payload);

      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, received: true }));

      if (invoiceId) {
        void handlePayuWebhookOrder(invoiceId, txnId)
          .then((r) => {
            if (r.delivered) {
              console.log(`[webhook] Delivered order ${invoiceId} via PayU webhook`);
            }
          })
          .catch((err) => {
            console.error(
              "[webhook] PayU processing error:",
              err instanceof Error ? err.message : String(err),
            );
          });
      }
      return;
    }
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
    `[poller] Started PayU auto-verification & expiry loop (tick=4s, PayU poll=${cfg.pollIntervalSec}s, expiry=${cfg.orderTimeoutMin}m, webhook=optional)`,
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
  if (!process.env["DATABASE_URL"]?.trim()) {
    console.error("[fatal] DATABASE_URL environment variable is missing!");
    process.exit(1);
  }
  if (!process.env["ACCESS_SESSION_SECRET"]?.trim()) {
    console.error(
      "[fatal] ACCESS_SESSION_SECRET environment variable is missing (must match Website env)!",
    );
    process.exit(1);
  }
  if (!cfg.payuClientId || !cfg.payuClientSecret || !cfg.payuMid) {
    console.warn(
      "[warn] PAYU_CLIENT_ID, PAYU_CLIENT_SECRET or PAYU_MID is missing. Set them in Railway Variables.",
    );
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(
      `[http] Server listening on port ${PORT} (PayU ${cfg.payuEnv}, QR expiry=${cfg.orderTimeoutMin}m, extractor=${cfg.enableQrExtractor})`,
    );
  });

  await ensureNeonSchema();
  console.log("[db] Neon PostgreSQL schema verified.");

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
  void closePayuBrowser().finally(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

main().catch((err) => {
  console.error("[fatal] Startup failed:", err);
  process.exit(1);
});
