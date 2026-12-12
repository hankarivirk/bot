import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { webcrypto } from "node:crypto";
import type { NeonQueryFunction } from "@neondatabase/serverless";
import { ensureNeonSchema, type AppSettingRow } from "../db/neon.js";
import {
  encryptKeyForStorage,
  generateRandomLicenseKey,
  logAuditEvent,
  sha256Hex,
} from "./security.js";
import { normalizeBotUrl } from "./botUrl.js";
import {
  DEFAULT_GATEWAY_API_KEY,
  DEFAULT_GATEWAY_API_URL,
  createGatewayOrderQr,
  fetchGatewayOrderStatus,
  formatIstTimeShort,
  verifyGatewayConnection,
  type GatewayConfig,
} from "./gateway.js";

// ============================================================================
// Configuration (read dynamically from process.env)
// ============================================================================
const BULK_PRESETS = [10, 25, 50, 100];

let cachedBotUsername = "";

export type BotConfig = {
  botToken: string;
  ownerIds: Set<string>;
  sudoIds: Set<string>;
  adminIds: Set<string>;
  logsGroupId: string;
  logsGroupTitle: string;
  logsTopicId: number | null;
  logsAlsoDm: boolean;
  gatewayApiUrl: string;
  gatewayApiKey: string;
  gatewayPrefillAmount: boolean;
  websiteUrl: string;
  pollIntervalSec: number;
  orderCooldownSec: number;
  checkCooldownSec: number;
  maxUnpaidPerDay: number;
  publicBaseUrl: string;
  localPort: number;
  shopName: string;
  productName: string;
  singlePrice: number;
  bulkPrice: number;
  bulkMin: number;
  bulkMax: number;
  keyDays: number;
  orderTimeoutMin: number;
  supportUrlEnv: string;
};

function resolvePublicBaseUrl(): string {
  const explicit = (
    process.env["WEBHOOK_BASE_URL"] ??
    process.env["PUBLIC_URL"] ??
    process.env["BOT_PUBLIC_URL"] ??
    ""
  ).trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }
  const railwayDomain = (process.env["RAILWAY_PUBLIC_DOMAIN"] ?? "").trim();
  if (railwayDomain) {
    return /^https?:\/\//i.test(railwayDomain)
      ? railwayDomain.replace(/\/+$/, "")
      : `https://${railwayDomain.replace(/\/+$/, "")}`;
  }
  return "";
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v) return fallback;
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

export function getBotConfig(): BotConfig {
  const rawAdmins = (process.env["ADMIN_ID"] ?? "").replace(/\s+/g, "");
  const adminIds = new Set(
    rawAdmins
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s)),
  );

  const singlePrice = Number(process.env["SINGLE_PRICE"] ?? "99");
  const bulkPrice = Number(process.env["BULK_PRICE"] ?? "59");
  const bulkMin = Math.max(2, Math.floor(Number(process.env["BULK_MIN"] ?? "10") || 10));
  const bulkMax = Math.max(bulkMin, Math.floor(Number(process.env["BULK_MAX"] ?? "500") || 500));
  const keyDays = Math.max(0, Math.floor(Number(process.env["KEY_DAYS"] ?? "0") || 0));
  const orderTimeoutMin = Math.max(
    2,
    Math.min(
      60,
      Math.floor(
        Number(process.env["ORDER_TIMEOUT_MIN"] ?? process.env["QR_EXPIRY_MINUTES"] ?? "5") || 5,
      ),
    ),
  );
  const pollIntervalSec = Math.max(
    4,
    Math.min(
      60,
      Math.floor(
        Number(process.env["POLL_INTERVAL_SEC"] ?? process.env["POLL_SECONDS"] ?? "5") || 5,
      ),
    ),
  );
  const orderCooldownSec = Math.max(
    5,
    Math.min(600, Math.floor(Number(process.env["ORDER_COOLDOWN_SEC"] ?? "20") || 20)),
  );
  const checkCooldownSec = Math.max(
    3,
    Math.min(60, Math.floor(Number(process.env["CHECK_COOLDOWN_SEC"] ?? "10") || 10)),
  );
  const maxUnpaidPerDay = Math.max(
    3,
    Math.min(100, Math.floor(Number(process.env["MAX_UNPAID_PER_DAY"] ?? "12") || 12)),
  );
  const localPort = Number(process.env["PORT"] ?? "3000") || 3000;
  const shopName = (process.env["SHOP_NAME"] ?? "ZimbolaClux Store").trim() || "ZimbolaClux Store";

  return {
    botToken: (process.env["BOT_TOKEN"] ?? "").trim(),
    ownerIds: new Set(adminIds),
    sudoIds: new Set<string>(),
    adminIds: new Set(adminIds),
    logsGroupId: "",
    logsGroupTitle: "",
    logsTopicId: null,
    logsAlsoDm: false,
    gatewayApiUrl: (
      process.env["GATEWAY_API_URL"] ??
      process.env["PAYMENT_API_URL"] ??
      DEFAULT_GATEWAY_API_URL
    ).trim() || DEFAULT_GATEWAY_API_URL,
    gatewayApiKey: (
      process.env["GATEWAY_API_KEY"] ??
      process.env["ANUJ_API_KEY"] ??
      process.env["PAYMENT_API_KEY"] ??
      DEFAULT_GATEWAY_API_KEY
    ).trim() || DEFAULT_GATEWAY_API_KEY,
    gatewayPrefillAmount: parseBoolEnv(process.env["GATEWAY_PREFILL_AMOUNT"], true),
    websiteUrl: (process.env["WEBSITE_URL"] ?? "https://zimbolaclux.shop").trim().replace(/\/+$/, ""),
    pollIntervalSec,
    orderCooldownSec,
    checkCooldownSec,
    maxUnpaidPerDay,
    publicBaseUrl: resolvePublicBaseUrl(),
    localPort,
    shopName,
    productName:
      (process.env["PRODUCT_NAME"] ?? "Access Key").trim() || "Access Key",
    singlePrice: Number.isFinite(singlePrice) && singlePrice > 0 ? singlePrice : 99,
    bulkPrice: Number.isFinite(bulkPrice) && bulkPrice > 0 ? bulkPrice : 59,
    bulkMin,
    bulkMax,
    keyDays,
    orderTimeoutMin,
    supportUrlEnv: (
      process.env["SUPPORT_URL"] ??
      process.env["TELEGRAM_SUPPORT_URL"] ??
      ""
    ).trim(),
  };
}

function toGatewayConfig(cfg: BotConfig): GatewayConfig {
  return {
    apiUrl: cfg.gatewayApiUrl,
    apiKey: cfg.gatewayApiKey,
    prefillAmount: cfg.gatewayPrefillAmount,
  };
}

function parseLivePrice(raw: string | null | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 100000 ? Math.round(n) : fallback;
}

function parseSudoIds(raw: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!raw) return out;
  const trimmed = raw.trim();
  if (!trimmed) return out;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const s = String(item ?? "").trim();
        if (/^\d+$/.test(s)) out.add(s);
      }
      return out;
    }
  } catch {
    // Fallback to comma-separated list
  }
  for (const part of trimmed.split(/[\s,]+/)) {
    const s = part.trim();
    if (/^\d+$/.test(s)) out.add(s);
  }
  return out;
}

export async function getEffectiveBotConfig(
  sql: NeonQueryFunction<false, false>,
): Promise<BotConfig> {
  const base = getBotConfig();
  try {
    const rows = (await sql`
      SELECT key, value FROM public.app_settings
      WHERE key IN (
        'single_price',
        'bulk_price',
        'bot_logs_group_id',
        'bot_logs_group_title',
        'bot_logs_topic_id',
        'bot_logs_also_dm',
        'bot_sudo_ids'
      )
    `) as Pick<AppSettingRow, "key" | "value">[];
    let singlePrice = base.singlePrice;
    let bulkPrice = base.bulkPrice;
    let logsGroupId = "";
    let logsGroupTitle = "";
    let logsTopicId: number | null = null;
    let logsAlsoDm = false;
    let sudoIds = new Set<string>();

    for (const row of rows) {
      const val = (row.value ?? "").trim();
      if (row.key === "single_price" && val) {
        singlePrice = parseLivePrice(val, singlePrice);
      } else if (row.key === "bulk_price" && val) {
        bulkPrice = parseLivePrice(val, bulkPrice);
      } else if (row.key === "bot_logs_group_id" && /^-\d+$/.test(val)) {
        logsGroupId = val;
      } else if (row.key === "bot_logs_group_title" && val) {
        logsGroupTitle = val.slice(0, 120);
      } else if (row.key === "bot_logs_topic_id" && /^\d+$/.test(val)) {
        const tid = Number(val);
        logsTopicId = Number.isFinite(tid) && tid > 0 ? tid : null;
      } else if (row.key === "bot_logs_also_dm") {
        logsAlsoDm = val === "1" || val.toLowerCase() === "true";
      } else if (row.key === "bot_sudo_ids" && val) {
        sudoIds = parseSudoIds(val);
      }
    }

    const adminIds = new Set<string>([...base.ownerIds, ...sudoIds]);
    return {
      ...base,
      sudoIds,
      adminIds,
      logsGroupId,
      logsGroupTitle,
      logsTopicId,
      logsAlsoDm,
      singlePrice,
      bulkPrice,
    };
  } catch {
    return base;
  }
}

async function saveAppSetting(
  sql: NeonQueryFunction<false, false>,
  key: string,
  value: string,
): Promise<void> {
  await sql`
    INSERT INTO public.app_settings (key, value, updated_at)
    VALUES (${key}, ${value}, now())
    ON CONFLICT (key)
    DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `;
}

async function saveLogsGroupConfig(
  sql: NeonQueryFunction<false, false>,
  chatId: string,
  title: string,
  topicId: number | null,
): Promise<void> {
  await Promise.all([
    saveAppSetting(sql, "bot_logs_group_id", chatId.trim()),
    saveAppSetting(sql, "bot_logs_group_title", (title || "Logs Group").trim().slice(0, 120)),
    saveAppSetting(sql, "bot_logs_topic_id", topicId && topicId > 0 ? String(topicId) : ""),
  ]);
}

async function clearLogsGroupConfig(sql: NeonQueryFunction<false, false>): Promise<void> {
  await Promise.all([
    saveAppSetting(sql, "bot_logs_group_id", ""),
    saveAppSetting(sql, "bot_logs_group_title", ""),
    saveAppSetting(sql, "bot_logs_topic_id", ""),
  ]);
}

async function saveSudoIds(
  sql: NeonQueryFunction<false, false>,
  sudoIds: Set<string>,
): Promise<void> {
  const arr = Array.from(sudoIds).filter((id) => /^\d+$/.test(id));
  await saveAppSetting(sql, "bot_sudo_ids", JSON.stringify(arr));
}

export async function getWebhookSecretToken(): Promise<string> {
  const explicit = (process.env["TELEGRAM_WEBHOOK_SECRET"] ?? "").trim();
  if (explicit.length >= 16) return explicit.slice(0, 128);
  const cfg = getBotConfig();
  const salt = (process.env["ACCESS_SESSION_SECRET"] ?? "zimbola-webhook").trim();
  const hash = await sha256Hex(`tg-webhook:v1:${cfg.botToken}:${salt}`);
  return hash.slice(0, 48);
}

function isOwnerUser(userId: string | number, cfg: BotConfig): boolean {
  return cfg.ownerIds.has(String(userId));
}

function isAdminUser(userId: string | number, cfg: BotConfig): boolean {
  return cfg.adminIds.has(String(userId));
}

// ============================================================================
// Formatting & Telegram Bot API 9.4+ Helpers (Colored Buttons + Copy + Articles)
// ============================================================================
type ButtonStyle = "primary" | "danger" | "success";

type InlineButton = {
  text: string;
  style?: ButtonStyle;
  callback_data?: string;
  url?: string;
  copy_text?: { text: string };
};

type InlineKeyboard = { inline_keyboard: InlineButton[][] };

const btnGreen = (text: string, callback_data: string): InlineButton => ({
  text,
  callback_data,
  style: "success",
});

const btnBlue = (text: string, callback_data: string): InlineButton => ({
  text,
  callback_data,
  style: "primary",
});

const btnRed = (text: string, callback_data: string): InlineButton => ({
  text,
  callback_data,
  style: "danger",
});

const btnCopyBlue = (text: string, copyValue: string): InlineButton => ({
  text,
  copy_text: { text: copyValue.slice(0, 256) },
  style: "primary",
});

const btnNeutral = (text: string, callback_data: string): InlineButton => ({
  text,
  callback_data,
});

const btnUrl = (text: string, url: string, style?: ButtonStyle): InlineButton => ({
  text,
  url,
  ...(style ? { style } : {}),
});

type TgUser = {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
};

type TgMessage = {
  message_id: number;
  from?: TgUser;
  chat: { id: number; type: string; title?: string };
  message_thread_id?: number;
  forward_from_chat?: { id: number; type: string; title?: string };
  forward_origin?: {
    type: string;
    chat?: { id: number; type: string; title?: string };
    sender_chat?: { id: number; type: string; title?: string };
  };
  text?: string;
  caption?: string;
  video?: {
    file_id: string;
    file_unique_id?: string;
    width?: number;
    height?: number;
    duration?: number;
  };
  document?: {
    file_id: string;
    file_name?: string;
    mime_type?: string;
  };
  photo?: Array<{ file_id: string }>;
  animation?: { file_id: string };
};

type TgCallbackQuery = {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
};

export type TelegramUpdate = {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
};

function esc(val: unknown): string {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function fmtInr(amount: number): string {
  const n = Number(amount) || 0;
  if (Math.abs(n - Math.round(n)) < 0.001) {
    return `₹${Math.round(n).toLocaleString("en-IN")}`;
  }
  return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDate(isoOrDate: string | Date | null | undefined): string {
  if (!isoOrDate) return "—";
  const d = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Asia/Kolkata",
  });
}

function savePct(cfg: BotConfig): number {
  if (cfg.singlePrice <= 0) return 0;
  return Math.max(0, Math.round((1 - cfg.bulkPrice / cfg.singlePrice) * 100));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tgApi<T = unknown>(
  botToken: string,
  method: string,
  body?: Record<string, unknown> | FormData,
): Promise<{
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}> {
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  const isForm = body instanceof FormData;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: isForm ? undefined : { "content-type": "application/json" },
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
      signal: controller.signal,
    });
    const data = (await resp
      .json()
      .catch(() => ({ ok: false, description: `HTTP ${resp.status}` }))) as {
      ok: boolean;
      result?: T;
      description?: string;
      error_code?: number;
      parameters?: { retry_after?: number };
    };
    return data;
  } catch (err) {
    return {
      ok: false,
      description: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function getBotUsername(botToken: string): Promise<string> {
  if (cachedBotUsername) return cachedBotUsername;
  const res = await tgApi<{ username?: string }>(botToken, "getMe");
  if (res.ok && res.result?.username) {
    cachedBotUsername = res.result.username;
    return cachedBotUsername;
  }
  return "";
}

// Official Telegram Bot API 🎉 Party Popper celebration message effect ID
const CELEBRATION_EFFECT_ID = "5046509860389126442";

async function sendText(
  botToken: string,
  chatId: number | string,
  text: string,
  replyMarkup?: InlineKeyboard,
  messageEffectId?: string,
  messageThreadId?: number | null,
): Promise<TgMessage | null> {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    ...(messageEffectId ? { message_effect_id: messageEffectId } : {}),
    ...(messageThreadId && messageThreadId > 0 ? { message_thread_id: messageThreadId } : {}),
  };
  const res = await tgApi<TgMessage>(botToken, "sendMessage", payload);
  if (res.ok) return res.result ?? null;

  // Fail-safe: retry cleanly without message_effect_id or deleted topic thread ID if rejected
  if (messageEffectId || (messageThreadId && messageThreadId > 0)) {
    delete payload["message_effect_id"];
    delete payload["message_thread_id"];
    const retry = await tgApi<TgMessage>(botToken, "sendMessage", payload);
    return retry.ok ? (retry.result ?? null) : null;
  }
  return null;
}

/**
 * Routes owner/sudo alerts (Payment Success, Underpayment, Key Gen Failures) to the
 * DB-configured Logs Group (set in /admin -> Logs & Sudo Settings or via /setlog in group).
 * Automatically falls back to Owner/Sudo DMs if Logs Group is unset or unreachable.
 */
async function sendAdminAlert(
  cfg: BotConfig,
  text: string,
  opts?: {
    dmKb?: InlineKeyboard;
    groupKb?: InlineKeyboard;
  },
): Promise<{ deliveredToGroup: boolean }> {
  let deliveredToGroup = false;

  if (cfg.logsGroupId) {
    const sent = await sendText(
      cfg.botToken,
      cfg.logsGroupId,
      text,
      opts?.groupKb,
      undefined,
      cfg.logsTopicId,
    );
    if (sent) {
      deliveredToGroup = true;
    } else {
      console.warn(
        `[logs-group] Failed to send alert to ${cfg.logsGroupId} (topic=${cfg.logsTopicId ?? "none"}); falling back to Owner/Sudo DMs.`,
      );
    }
  }

  // Send to Owner & Sudo DMs only if Logs Group is not set, failed to deliver, or "Group + DMs" mode is enabled
  if (!deliveredToGroup || cfg.logsAlsoDm) {
    const dmText =
      cfg.logsGroupId && !deliveredToGroup
        ? `${text}

<i>⚠️ Logs Group (<code>${esc(cfg.logsGroupId)}</code>) unreachable — make sure bot is still in the group with Send Messages permission.</i>`
        : text;
    for (const adminId of cfg.adminIds) {
      await sendText(cfg.botToken, adminId, dmText, opts?.dmKb);
    }
  }

  return { deliveredToGroup };
}

async function editOrSend(
  botToken: string,
  chatId: number | string,
  messageId: number | undefined,
  text: string,
  replyMarkup?: InlineKeyboard,
): Promise<void> {
  if (messageId) {
    const res = await tgApi(botToken, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    if (res.ok || (res.description ?? "").toLowerCase().includes("message is not modified")) {
      return;
    }
  }
  await sendText(botToken, chatId, text, replyMarkup);
}

async function deleteMsg(
  botToken: string,
  chatId: number | string | null | undefined,
  msgId: number | string | null | undefined,
): Promise<void> {
  if (!chatId || !msgId) return;
  await tgApi(botToken, "deleteMessage", { chat_id: chatId, message_id: Number(msgId) }).catch(
    () => {},
  );
}

async function answerCb(
  botToken: string,
  callbackQueryId: string,
  text?: string,
  showAlert = false,
): Promise<void> {
  await tgApi(botToken, "answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
    ...(showAlert ? { show_alert: true } : {}),
  }).catch(() => {});
}

async function sendPhotoBuffer(
  botToken: string,
  chatId: number | string,
  pngBytes: Uint8Array,
  filename: string,
  caption: string,
  replyMarkup?: InlineKeyboard,
): Promise<TgMessage | null> {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  if (replyMarkup) {
    form.append("reply_markup", JSON.stringify(replyMarkup));
  }
  const ab = pngBytes.buffer.slice(
    pngBytes.byteOffset,
    pngBytes.byteOffset + pngBytes.byteLength,
  ) as ArrayBuffer;
  form.append("photo", new Blob([ab], { type: "image/png" }), filename);
  const res = await tgApi<TgMessage>(botToken, "sendPhoto", form);
  return res.ok ? (res.result ?? null) : null;
}

const __botDir = path.dirname(fileURLToPath(import.meta.url));
const EXPIRED_BANNER_FILE = path.resolve(__botDir, "../../assets/qr-expired.png");
const PAID_BANNER_FILE = path.resolve(__botDir, "../../assets/qr-paid.png");
let cachedExpiredPng: Uint8Array | null | undefined;
let cachedPaidPng: Uint8Array | null | undefined;

function loadBannerBytes(kind: "expired" | "paid"): Uint8Array | null {
  if (kind === "expired") {
    if (cachedExpiredPng !== undefined) return cachedExpiredPng;
    try {
      const buf = fs.readFileSync(EXPIRED_BANNER_FILE);
      cachedExpiredPng = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch {
      cachedExpiredPng = null;
    }
    return cachedExpiredPng;
  }
  if (cachedPaidPng !== undefined) return cachedPaidPng;
  try {
    const buf = fs.readFileSync(PAID_BANNER_FILE);
    cachedPaidPng = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    cachedPaidPng = null;
  }
  return cachedPaidPng;
}

async function editPhotoCaption(
  botToken: string,
  chatId: number | string | null | undefined,
  messageId: number | string | null | undefined,
  caption: string,
  replyMarkup?: InlineKeyboard,
): Promise<boolean> {
  if (!chatId || !messageId) return false;
  const res = await tgApi(botToken, "editMessageCaption", {
    chat_id: chatId,
    message_id: Number(messageId),
    caption,
    parse_mode: "HTML",
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
  return res.ok;
}

async function editPhotoMediaBuffer(
  botToken: string,
  chatId: number | string | null | undefined,
  messageId: number | string | null | undefined,
  pngBytes: Uint8Array,
  filename: string,
  caption: string,
  replyMarkup?: InlineKeyboard,
): Promise<boolean> {
  if (!chatId || !messageId) return false;
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("message_id", String(Number(messageId)));
  form.append(
    "media",
    JSON.stringify({
      type: "photo",
      media: "attach://banner",
      caption,
      parse_mode: "HTML",
    }),
  );
  if (replyMarkup) {
    form.append("reply_markup", JSON.stringify(replyMarkup));
  }
  const ab = pngBytes.buffer.slice(
    pngBytes.byteOffset,
    pngBytes.byteOffset + pngBytes.byteLength,
  ) as ArrayBuffer;
  form.append("banner", new Blob([ab], { type: "image/png" }), filename);
  const res = await tgApi(botToken, "editMessageMedia", form);
  return res.ok;
}

async function swapQrMessageWithStatusBanner(
  botToken: string,
  order: BotOrderRow,
  kind: "expired" | "paid",
  caption: string,
  replyMarkup?: InlineKeyboard,
): Promise<void> {
  const banner = loadBannerBytes(kind);
  const filename = kind === "expired" ? "qr-expired.png" : "qr-paid.png";

  if (order.qr_chat_id && order.qr_msg_id && order.qr_is_photo !== false && banner) {
    const edited = await editPhotoMediaBuffer(
      botToken,
      order.qr_chat_id,
      order.qr_msg_id,
      banner,
      filename,
      caption,
      replyMarkup,
    );
    if (edited) return;
  }

  await deleteMsg(botToken, order.qr_chat_id, order.qr_msg_id);
  const targetChat = order.qr_chat_id || order.user_id;
  if (banner) {
    await sendPhotoBuffer(botToken, targetChat, banner, filename, caption, replyMarkup);
  } else {
    await sendText(botToken, targetChat, caption, replyMarkup);
  }
}

async function sendDocumentText(
  botToken: string,
  chatId: number | string,
  content: string,
  filename: string,
  caption: string,
): Promise<TgMessage | null> {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  form.append("document", new Blob([content], { type: "text/plain;charset=utf-8" }), filename);
  const res = await tgApi<TgMessage>(botToken, "sendDocument", form);
  return res.ok ? (res.result ?? null) : null;
}

// ============================================================================
// Tutorial Videos Engine (Telegram Channel Post Links via copyMessage + file_id)
// ============================================================================
type VideoSlot = "how_to_buy" | "after_key_android" | "after_key_ios";

type VideoSlotMeta = {
  dbKey: string;
  envKeys: string[];
  defaultRef: string;
  label: string;
};

const VIDEO_SLOTS: Record<VideoSlot, VideoSlotMeta> = {
  how_to_buy: {
    dbKey: "bot_video_how_to_buy",
    envKeys: ["HOW_TO_BUY_VIDEO_REF", "HOW_TO_BUY_VIDEO_ID"],
    defaultRef: "https://t.me/filesdatabasehaibkl/3",
    label: "How to Buy (/start)",
  },
  after_key_android: {
    dbKey: "bot_video_after_key_android",
    envKeys: ["AFTER_KEY_ANDROID_VIDEO_REF", "AFTER_KEY_ANDROID_VIDEO_ID"],
    defaultRef: "https://t.me/filesdatabasehaibkl/2",
    label: "After Key (For Android)",
  },
  after_key_ios: {
    dbKey: "bot_video_after_key_ios",
    envKeys: ["AFTER_KEY_IOS_VIDEO_REF", "AFTER_KEY_IOS_VIDEO_ID"],
    defaultRef: "",
    label: "After Key (For iOS)",
  },
};

type ParsedVideoRef =
  | { kind: "channel_post"; fromChatId: string; messageId: number; raw: string }
  | { kind: "file_id"; fileId: string; raw: string };

const videoRefCache = new Map<VideoSlot, string>();

function parseVideoRef(rawInput: string): ParsedVideoRef | null {
  const raw = rawInput.trim();
  if (!raw) return null;

  // Private channel link: https://t.me/c/1234567890/12
  const privMatch = raw.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/c\/(\d+)\/(\d+)(?:[/?#].*)?$/i);
  if (privMatch?.[1] && privMatch[2]) {
    return {
      kind: "channel_post",
      fromChatId: `-100${privMatch[1]}`,
      messageId: Number(privMatch[2]),
      raw,
    };
  }

  // Public channel link: https://t.me/filesdatabasehaibkl/3 (or @filesdatabasehaibkl/3)
  const pubMatch = raw.match(/^(?:(?:https?:\/\/)?(?:t\.me|telegram\.me)\/|@)([A-Za-z][A-Za-z0-9_]{3,})\/(\d+)(?:[/?#].*)?$/i);
  if (pubMatch?.[1] && pubMatch[2]) {
    return {
      kind: "channel_post",
      fromChatId: `@${pubMatch[1]}`,
      messageId: Number(pubMatch[2]),
      raw,
    };
  }

  // Fallback: direct Telegram video file_id (no whitespace, no URL scheme)
  if (!/\s/.test(raw) && !raw.includes("://") && raw.length >= 16) {
    return { kind: "file_id", fileId: raw, raw };
  }

  return null;
}

async function getVideoRef(
  sql: NeonQueryFunction<false, false>,
  slot: VideoSlot,
): Promise<string> {
  const cached = videoRefCache.get(slot);
  if (cached !== undefined) return cached;

  const meta = VIDEO_SLOTS[slot];
  try {
    const rows = (await sql`
      SELECT value FROM public.app_settings WHERE key = ${meta.dbKey} LIMIT 1
    `) as Pick<AppSettingRow, "value">[];
    const dbVal = (rows[0]?.value ?? "").trim();
    if (dbVal) {
      videoRefCache.set(slot, dbVal);
      return dbVal;
    }
  } catch {
    // ignore DB lookup error
  }

  for (const envKey of meta.envKeys) {
    const envVal = (process.env[envKey] ?? "").trim();
    if (envVal) {
      videoRefCache.set(slot, envVal);
      return envVal;
    }
  }

  return meta.defaultRef;
}

async function saveVideoRef(
  sql: NeonQueryFunction<false, false>,
  slot: VideoSlot,
  refValue: string,
): Promise<void> {
  const clean = refValue.trim();
  if (!clean) return;
  videoRefCache.set(slot, clean);
  const meta = VIDEO_SLOTS[slot];
  await sql`
    INSERT INTO public.app_settings (key, value, updated_at)
    VALUES (${meta.dbKey}, ${clean}, now())
    ON CONFLICT (key)
    DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
  `;
}

async function sendTutorialVideo(
  sql: NeonQueryFunction<false, false>,
  botToken: string,
  chatId: number | string,
  slot: VideoSlot,
  caption?: string,
  replyMarkup?: InlineKeyboard,
): Promise<boolean> {
  const rawRef = await getVideoRef(sql, slot);
  const parsed = parseVideoRef(rawRef);
  if (!parsed) return false;

  if (parsed.kind === "channel_post") {
    const res = await tgApi<{ message_id: number }>(botToken, "copyMessage", {
      chat_id: chatId,
      from_chat_id: parsed.fromChatId,
      message_id: parsed.messageId,
      ...(caption ? { caption, parse_mode: "HTML" } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    if (res.ok) return true;

    console.warn(
      `[video] copyMessage failed for ${slot} (${parsed.fromChatId}/${parsed.messageId}): ${res.description ?? "unknown"} — make sure bot is added as Admin in the channel.`,
    );
    return false;
  }

  const res = await tgApi<TgMessage>(botToken, "sendVideo", {
    chat_id: chatId,
    video: parsed.fileId,
    supports_streaming: true,
    ...(caption ? { caption, parse_mode: "HTML" } : {}),
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
  if (res.ok) return true;

  console.warn(`[video] sendVideo(file_id) failed for ${slot}: ${res.description ?? "unknown"}`);
  return false;
}

function formatWebsiteHost(websiteUrl: string): string {
  return (websiteUrl || "https://zimbolaclux.shop").replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function afterKeyAndroidCaption(websiteUrl = "https://zimbolaclux.shop"): string {
  const host = formatWebsiteHost(websiteUrl);
  return (
    `🤖 <b>Android Setup Guide</b>\n\n` +
    `<blockquote>` +
    `1. Open <a href="${esc(websiteUrl)}"><b>${esc(host)}</b></a> in Chrome\n` +
    `2. Tap ⋮ → <b>Add to Home Screen</b>\n` +
    `3. Open app, paste your key &amp; tap <b>Unlock</b>` +
    `</blockquote>`
  );
}

function afterKeyIosCaption(websiteUrl = "https://zimbolaclux.shop"): string {
  const host = formatWebsiteHost(websiteUrl);
  return (
    `📱 <b>iOS Setup Guide (iPhone)</b>\n\n` +
    `<blockquote>` +
    `1. Open <a href="${esc(websiteUrl)}"><b>${esc(host)}</b></a> in Safari\n` +
    `2. Tap Share (⬆️) → <b>Add to Home Screen</b>\n` +
    `3. Open app, paste your key &amp; tap <b>Unlock</b>` +
    `</blockquote>`
  );
}

async function sendAfterKeySetupVideos(
  sql: NeonQueryFunction<false, false>,
  botToken: string,
  chatId: number | string,
  websiteUrl = "https://zimbolaclux.shop",
): Promise<{ androidSent: boolean; iosSent: boolean }> {
  let androidSent = false;
  let iosSent = false;
  const openSiteKb: InlineKeyboard = {
    inline_keyboard: [[btnUrl("🌐 Open Website", websiteUrl, "primary")]],
  };
  try {
    const iosRef = await getVideoRef(sql, "after_key_ios");
    const hasIos = Boolean(parseVideoRef(iosRef));

    androidSent = await sendTutorialVideo(
      sql,
      botToken,
      chatId,
      "after_key_android",
      afterKeyAndroidCaption(websiteUrl),
      openSiteKb,
    );

    if (hasIos) {
      iosSent = await sendTutorialVideo(
        sql,
        botToken,
        chatId,
        "after_key_ios",
        afterKeyIosCaption(websiteUrl),
        openSiteKb,
      );
    }
  } catch (err) {
    console.error("[video] Failed sending after-key setup videos:", err);
  }
  return { androidSent, iosSent };
}

async function getSupportUrl(
  sql: NeonQueryFunction<false, false>,
  cfg: BotConfig,
): Promise<string> {
  try {
    const rows = (await sql`
      SELECT value FROM public.app_settings WHERE key = 'telegram_support_url' LIMIT 1
    `) as Pick<AppSettingRow, "value">[];
    if (rows[0]?.value) {
      return normalizeBotUrl(rows[0].value, "");
    }
  } catch {
    // Fallback to env
  }
  return cfg.supportUrlEnv ? normalizeBotUrl(cfg.supportUrlEnv, "") : "";
}

// ============================================================================
// AutoQR UPI Gateway Helpers (see ./gateway.ts)
// ============================================================================
function isGatewayConfigured(cfg: BotConfig): boolean {
  return Boolean(cfg.gatewayApiUrl && cfg.gatewayApiKey);
}

const lastGatewayOrderCheckMap = new Map<string, number>();
const underpaidNotifiedOrders = new Set<string>();

// ============================================================================
// Anti-Spam Locks, Cooldowns & API Load Protection
// ============================================================================
// 1. Per-user mutex: blocks simultaneous QR generation when user rapid-taps Buy buttons
const activeQrGenUsers = new Set<string>();
// 2. Per-order mutex: blocks double-tap on Cancel button
const activeCancelOrders = new Set<string>();
// 3. Per-order in-flight API check deduplication (user tap + background poller share 1 API call!)
type OrderCheckOutcome = {
  paid: boolean;
  underpaid: boolean;
  expired?: boolean;
  paidAmount: number;
  respMsg?: string;
  error?: string;
};
const inFlightOrderChecks = new Map<string, Promise<OrderCheckOutcome>>();
// 4. Per-user cooldown maps (prevent QR spam, Check Payment API spam, button flood & /start flood)
const userLastQrAtMap = new Map<string, number>();
const userLastManualCheckMap = new Map<string, number>();
const userLastCbAtMap = new Map<string, number>();
const userLastStartAtMap = new Map<string, number>();
const userLastActiveNoticeMap = new Map<string, number>();

const CALLBACK_DEBOUNCE_MS = 650;
const START_COOLDOWN_MS = 3_000;
let lastThrottlePruneMs = 0;

function pruneAntiSpamMaps(nowMs: number): void {
  if (nowMs - lastThrottlePruneMs < 300_000) return;
  lastThrottlePruneMs = nowMs;
  const maxAge = 3_600_000;
  for (const m of [
    userLastQrAtMap,
    userLastManualCheckMap,
    userLastCbAtMap,
    userLastStartAtMap,
    userLastActiveNoticeMap,
    lastGatewayOrderCheckMap,
  ]) {
    if (m.size > 500) {
      for (const [k, ts] of m) {
        if (nowMs - ts > maxAge) m.delete(k);
      }
    }
  }
}

// ============================================================================
// Neon DB Helpers for Bot Users, Seller Links & Orders
// ============================================================================
type BotUserRow = {
  user_id: string;
  username: string | null;
  first_name: string | null;
  ref_code: string | null;
  pending_state: string | null;
  state_data: Record<string, unknown> | null;
  is_blocked: boolean;
  first_seen: string;
  last_seen: string;
};

type BotOrderRow = {
  order_id: string;
  user_id: string;
  username: string | null;
  quantity: number;
  unit_price: string;
  amount: string;
  order_type: string;
  ref_code: string | null;
  status: string;
  txn_id: string | null;
  delivered_keys: string[] | null;
  created_at: string;
  paid_at: string | null;
  qr_chat_id: string | null;
  qr_msg_id: string | null;
  payment_session_id?: string | null;
  payu_invoice?: string | null;
  payu_link?: string | null;
  upi_uri?: string | null;
  expires_at?: string | null;
  warn_first_sent?: boolean | null;
  warn_1m_sent?: boolean | null;
  warn_msg_id?: string | null;
  qr_is_photo?: boolean | null;
};

function newOrderId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    String(now.getUTCFullYear()).slice(-2) +
    pad(now.getUTCMonth() + 1) +
    pad(now.getUTCDate()) +
    pad(now.getUTCHours()) +
    pad(now.getUTCMinutes()) +
    pad(now.getUTCSeconds());
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = webcrypto.getRandomValues(new Uint8Array(4));
  let suffix = "";
  for (let i = 0; i < 4; i += 1) {
    suffix += chars[(bytes[i] ?? 0) % chars.length];
  }
  return `ORD${stamp}${suffix}`;
}

function generateSellerCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = webcrypto.getRandomValues(new Uint8Array(6));
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += alphabet[(bytes[i] ?? 0) & 31];
  }
  return out;
}

function parseOrderKeys(order: BotOrderRow): string[] {
  if (!order.delivered_keys) return [];
  if (Array.isArray(order.delivered_keys)) return order.delivered_keys.map(String);
  return [];
}

async function upsertBotUser(
  sql: NeonQueryFunction<false, false>,
  user: TgUser,
  refCode?: string | null,
): Promise<BotUserRow> {
  const uid = String(user.id);
  const uname = user.username ?? null;
  const fname = user.first_name ?? null;

  let validRef: string | null = null;
  if (refCode) {
    const linkRows = (await sql`
      SELECT code FROM public.bot_seller_links
      WHERE UPPER(code) = UPPER(${refCode.trim()}) AND is_active = true
      LIMIT 1
    `) as { code: string }[];
    validRef = linkRows[0]?.code ?? null;
  }

  const existingRows = (await sql`
    SELECT * FROM public.bot_users WHERE user_id = ${uid}::bigint LIMIT 1
  `) as BotUserRow[];
  const existing = existingRows[0];

  if (!existing) {
    const inserted = (await sql`
      INSERT INTO public.bot_users (user_id, username, first_name, ref_code, is_blocked)
      VALUES (${uid}::bigint, ${uname}, ${fname}, ${validRef}, false)
      RETURNING *
    `) as BotUserRow[];
    return inserted[0]!;
  }

  let nextRef = existing.ref_code;
  if (validRef && !nextRef) {
    nextRef = validRef;
  } else if (validRef && nextRef !== validRef) {
    const paidRows = (await sql`
      SELECT 1 AS ok FROM public.bot_orders
      WHERE user_id = ${uid}::bigint AND status = 'paid'
      LIMIT 1
    `) as { ok: number }[];
    if (paidRows.length === 0) {
      nextRef = validRef;
    }
  }

  const updated = (await sql`
    UPDATE public.bot_users
    SET
      username = ${uname},
      first_name = ${fname},
      ref_code = ${nextRef},
      is_blocked = false,
      last_seen = now()
    WHERE user_id = ${uid}::bigint
    RETURNING *
  `) as BotUserRow[];
  return updated[0]!;
}

async function setBotUserState(
  sql: NeonQueryFunction<false, false>,
  userId: number | string,
  state: string | null,
  stateData: Record<string, unknown> | null = null,
): Promise<void> {
  const jsonStr = stateData ? JSON.stringify(stateData) : null;
  await sql`
    UPDATE public.bot_users
    SET pending_state = ${state}, state_data = ${jsonStr}::jsonb
    WHERE user_id = ${String(userId)}::bigint
  `;
}

async function getGlobalStats(sql: NeonQueryFunction<false, false>) {
  const uRows = (await sql`
    SELECT
      COUNT(*)::int AS total_users,
      COUNT(*) FILTER (WHERE is_blocked = true)::int AS blocked_users
    FROM public.bot_users
  `) as { total_users: number; blocked_users: number }[];

  const lRows = (await sql`
    SELECT COUNT(*)::int AS active_links
    FROM public.bot_seller_links
    WHERE is_active = true
  `) as { active_links: number }[];

  const oRows = (await sql`
    SELECT
      COUNT(*) FILTER (WHERE status = 'paid')::int AS paid_orders,
      COUNT(DISTINCT user_id) FILTER (WHERE status = 'paid')::int AS total_buyers,
      COUNT(*) FILTER (WHERE status = 'paid' AND order_type = 'single')::int AS single_orders,
      COUNT(*) FILTER (WHERE status = 'paid' AND order_type = 'bulk')::int AS bulk_orders,
      COALESCE(SUM(quantity) FILTER (WHERE status = 'paid'), 0)::int AS total_keys,
      COALESCE(SUM(amount) FILTER (WHERE status = 'paid'), 0)::float8 AS total_revenue,
      COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_orders,
      COUNT(*) FILTER (WHERE status = 'delivery_failed')::int AS failed_deliveries,
      COUNT(*) FILTER (WHERE status = 'paid' AND paid_at >= now() - interval '24 hours')::int AS orders_24h,
      COALESCE(SUM(quantity) FILTER (WHERE status = 'paid' AND paid_at >= now() - interval '24 hours'), 0)::int AS keys_24h,
      COALESCE(SUM(amount) FILTER (WHERE status = 'paid' AND paid_at >= now() - interval '24 hours'), 0)::float8 AS revenue_24h
    FROM public.bot_orders
  `) as {
    paid_orders: number;
    total_buyers: number;
    single_orders: number;
    bulk_orders: number;
    total_keys: number;
    total_revenue: number;
    pending_orders: number;
    failed_deliveries: number;
    orders_24h: number;
    keys_24h: number;
    revenue_24h: number;
  }[];

  const u = uRows[0] ?? { total_users: 0, blocked_users: 0 };
  const l = lRows[0] ?? { active_links: 0 };
  const o = oRows[0] ?? {
    paid_orders: 0,
    total_buyers: 0,
    single_orders: 0,
    bulk_orders: 0,
    total_keys: 0,
    total_revenue: 0,
    pending_orders: 0,
    failed_deliveries: 0,
    orders_24h: 0,
    keys_24h: 0,
    revenue_24h: 0,
  };

  return { ...u, ...l, ...o };
}

type SellerLinkStat = {
  code: string;
  name: string;
  created_at: string;
  total_users: number;
  total_buyers: number;
  paid_orders: number;
  single_orders: number;
  bulk_orders: number;
  total_keys: number;
  total_revenue: number;
};

async function listSellerLinksWithStats(
  sql: NeonQueryFunction<false, false>,
): Promise<SellerLinkStat[]> {
  const rows = (await sql`
    SELECT
      l.code,
      l.name,
      l.created_at,
      COALESCE(u.total_users, 0)::int AS total_users,
      COALESCE(o.total_buyers, 0)::int AS total_buyers,
      COALESCE(o.paid_orders, 0)::int AS paid_orders,
      COALESCE(o.single_orders, 0)::int AS single_orders,
      COALESCE(o.bulk_orders, 0)::int AS bulk_orders,
      COALESCE(o.total_keys, 0)::int AS total_keys,
      COALESCE(o.total_revenue, 0)::float8 AS total_revenue
    FROM public.bot_seller_links l
    LEFT JOIN (
      SELECT ref_code, COUNT(*)::int AS total_users
      FROM public.bot_users
      WHERE ref_code IS NOT NULL
      GROUP BY ref_code
    ) u ON u.ref_code = l.code
    LEFT JOIN (
      SELECT
        ref_code,
        COUNT(*)::int AS paid_orders,
        COUNT(DISTINCT user_id)::int AS total_buyers,
        COUNT(*) FILTER (WHERE order_type = 'single')::int AS single_orders,
        COUNT(*) FILTER (WHERE order_type = 'bulk')::int AS bulk_orders,
        COALESCE(SUM(quantity), 0)::int AS total_keys,
        COALESCE(SUM(amount), 0)::float8 AS total_revenue
      FROM public.bot_orders
      WHERE status = 'paid' AND ref_code IS NOT NULL
      GROUP BY ref_code
    ) o ON o.ref_code = l.code
    WHERE l.is_active = true
    ORDER BY l.created_at DESC
  `) as SellerLinkStat[];
  return rows;
}

async function getSellerLinkStats(
  sql: NeonQueryFunction<false, false>,
  code: string,
): Promise<SellerLinkStat | null> {
  const rows = (await sql`
    SELECT
      l.code,
      l.name,
      l.created_at,
      (SELECT COUNT(*)::int FROM public.bot_users WHERE ref_code = l.code) AS total_users,
      COALESCE(o.total_buyers, 0)::int AS total_buyers,
      COALESCE(o.paid_orders, 0)::int AS paid_orders,
      COALESCE(o.single_orders, 0)::int AS single_orders,
      COALESCE(o.bulk_orders, 0)::int AS bulk_orders,
      COALESCE(o.total_keys, 0)::int AS total_keys,
      COALESCE(o.total_revenue, 0)::float8 AS total_revenue
    FROM public.bot_seller_links l
    LEFT JOIN (
      SELECT
        ref_code,
        COUNT(*)::int AS paid_orders,
        COUNT(DISTINCT user_id)::int AS total_buyers,
        COUNT(*) FILTER (WHERE order_type = 'single')::int AS single_orders,
        COUNT(*) FILTER (WHERE order_type = 'bulk')::int AS bulk_orders,
        COALESCE(SUM(quantity), 0)::int AS total_keys,
        COALESCE(SUM(amount), 0)::float8 AS total_revenue
      FROM public.bot_orders
      WHERE status = 'paid' AND ref_code = ${code}
      GROUP BY ref_code
    ) o ON o.ref_code = l.code
    WHERE l.code = ${code}
    LIMIT 1
  `) as SellerLinkStat[];
  return rows[0] ?? null;
}

// ============================================================================
// Direct Neon Access Key Generation (shares public.access_keys directly!)
// ============================================================================
async function generateDirectNeonKeys(
  sql: NeonQueryFunction<false, false>,
  quantity: number,
  label: string,
  days: number,
  existingKeys: string[] = [],
): Promise<string[]> {
  const keys = [...existingKeys];
  const remaining = Math.max(0, quantity - keys.length);
  const expiresAt =
    days > 0 ? new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString() : null;

  for (let i = 0; i < remaining; i += 1) {
    const idx = keys.length + 1;
    const itemLabel = (quantity > 1 ? `${label} #${idx}` : label).slice(0, 80);

    let createdKey = "";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = generateRandomLicenseKey();
      const keyHash = await sha256Hex(candidate);
      const keyEnc = await encryptKeyForStorage(candidate);
      try {
        await sql`
          INSERT INTO public.access_keys (key_hash, key_enc, key_plain, key_label, is_custom, expires_at)
          VALUES (${keyHash}, ${keyEnc}, NULL, ${itemLabel}, false, ${expiresAt}::timestamptz)
        `;
        createdKey = candidate;
        break;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === "23505") continue;
        throw err;
      }
    }

    if (!createdKey) {
      throw new Error("Could not generate unique access key");
    }
    keys.push(createdKey);
  }

  await logAuditEvent(sql, {
    eventType: "bot_key_generated",
    actor: "bot",
    severity: "info",
    summary: `Bot sold & generated ${quantity} key${quantity > 1 ? "s" : ""} (${label})`,
  });

  return keys;
}

// ============================================================================
// UI Builders (Blue & Red Button Styles + Single Buy Menu + Telegram Article Blocks)
// ============================================================================
function mainMenuKb(userId: number | string, cfg: BotConfig, supportUrl: string): InlineKeyboard {
  const rows: InlineButton[][] = [
    [btnGreen(`🛍️ Buy Keys`, "menu:buy")],
    [btnNeutral("🔑 My Orders", "menu:orders"), btnNeutral("💡 Guide & FAQ", "menu:guide")],
  ];

  if (supportUrl) {
    rows.push([btnUrl("💬 Contact Support", supportUrl)]);
  }

  if (isAdminUser(userId, cfg)) {
    rows.push([btnBlue("👑 Admin Control Panel", "adm:home")]);
  }

  return { inline_keyboard: rows };
}

function welcomeText(firstName: string | null | undefined, cfg: BotConfig): string {
  const validity = cfg.keyDays === 0 ? "Lifetime" : `${cfg.keyDays} Days`;
  return (
    `💎 <b>${esc(cfg.shopName)}</b>\n\n` +
    `✨ Hi <b>${esc(firstName || "there")}</b>! Instant access keys via UPI.\n\n` +
    `<blockquote>` +
    `⚡ <b>Single Key:</b> ${fmtInr(cfg.singlePrice)} (1 device · ${validity})\n` +
    `💎 <b>Bulk Keys:</b> ${fmtInr(cfg.bulkPrice)}/key <i>(Min ${cfg.bulkMin} · Save ${savePct(cfg)}%)</i>` +
    `</blockquote>\n\n` +
    `Tap <b>🛍️ Buy Keys</b> below to order.`
  );
}

function buyChoiceUi(cfg: BotConfig, fromKey = false): { text: string; kb: InlineKeyboard } {
  const validity = cfg.keyDays === 0 ? "Lifetime" : `${cfg.keyDays} Days`;
  const text =
    `🛍️ <b>Buy Access Keys</b>\n\n` +
    `<blockquote>` +
    `⚡ <b>Single Key — ${fmtInr(cfg.singlePrice)}</b>\n` +
    `• 1 device · ${validity} · Instant auto-delivery\n\n` +
    `💎 <b>Bulk Keys — ${fmtInr(cfg.bulkPrice)}/key</b> <i>(Save ${savePct(cfg)}%)</i>\n` +
    `• Min ${cfg.bulkMin} keys · Copyable list + <code>.txt</code> file` +
    `</blockquote>\n\n` +
    `<blockquote expandable>` +
    `ℹ️ <b>HOW UPI PAYMENT WORKS (TAP TO EXPAND)</b>\n` +
    `• Pick Single or Bulk to get your unique Order ID UPI QR.\n` +
    (cfg.gatewayPrefillAmount
      ? `• Scan QR in any UPI app — the exact amount is <b>auto-filled</b>!\n`
      : `• Scan QR in any UPI app and <b>manually enter the exact amount</b> shown below the QR.\n`) +
    `• Your key unlocks and delivers automatically right after payment!` +
    `</blockquote>`;

  const kb: InlineKeyboard = {
    inline_keyboard: [
      [btnGreen(`⚡ Single Key — ${fmtInr(cfg.singlePrice)}`, "buy:1")],
      [btnGreen(`💎 Bulk Keys — ${fmtInr(cfg.bulkPrice)}/key`, fromKey ? "menu:bulk_k" : "menu:bulk")],
      [btnRed("❌ Back", fromKey ? "menu:close" : "menu:home")],
    ],
  };
  return { text, kb };
}

function bulkMenuUi(cfg: BotConfig, fromKey = false): { text: string; kb: InlineKeyboard } {
  const text =
    `💎 <b>Bulk Keys Packages</b>\n\n` +
    `<blockquote>` +
    `🏷️ <b>Rate:</b> <s>${fmtInr(cfg.singlePrice)}</s> <b>${fmtInr(cfg.bulkPrice)}/key</b> (${savePct(cfg)}% off)\n` +
    `📦 <b>Minimum:</b> ${cfg.bulkMin} keys · Copyable list + <code>.txt</code> file` +
    `</blockquote>\n\n` +
    `<blockquote expandable>` +
    `ℹ️ <b>BULK PAYMENT NOTE (TAP TO EXPAND)</b>\n` +
    (cfg.gatewayPrefillAmount
      ? `• Scan the UPI QR — the exact total amount is <b>auto-filled</b> on checkout.\n`
      : `• Scan the UPI QR and <b>manually enter the exact total amount</b> shown on checkout.\n`) +
    `• All unique keys deliver immediately after verification.` +
    `</blockquote>\n\n` +
    `Choose a pack or enter a custom quantity:`;

  const rows: InlineButton[][] = [];
  let row: InlineButton[] = [];
  for (const qty of BULK_PRESETS) {
    if (qty < cfg.bulkMin || qty > cfg.bulkMax) continue;
    row.push(btnGreen(`📦 ${qty} Keys · ${fmtInr(qty * cfg.bulkPrice)}`, `buy:${qty}`));
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length > 0) rows.push(row);

  rows.push([btnGreen("🔢 Enter Custom Quantity", fromKey ? "menu:bulk_custom_k" : "menu:bulk_custom")]);
  rows.push([btnRed("❌ Back", fromKey ? "menu:buy_k" : "menu:buy")]);
  return { text, kb: { inline_keyboard: rows } };
}

function guideArticleUi(cfg: BotConfig, supportUrl: string): { text: string; kb: InlineKeyboard } {
  const validity = cfg.keyDays === 0 ? "Lifetime" : `${cfg.keyDays} Days`;
  const text =
    `💡 <b>Quick Guide</b>\n\n` +
    `<blockquote>` +
    `<b>1. Buy:</b> Tap <b>Buy Keys</b> → scan UPI QR → pay before timer ends.\n` +
    `<b>2. Unlock:</b> Copy your key, paste on <b>zimbolaclux.shop</b> &amp; tap Unlock (${validity}).\n` +
    `<b>3. Device Lock:</b> 1 key = 1 device only. Do not share.\n` +
    `<b>4. Help:</b> Paid &amp; didn't receive key? Wait 10s, tap <b>Check Status</b>, or message Support with your Order ID.` +
    `</blockquote>`;

  const rows: InlineButton[][] = [
    [btnGreen("🛍️ Buy Keys Now", "menu:buy")],
    [btnNeutral("▶️ How to Buy Video", "menu:vid_buy")],
  ];
  if (supportUrl) {
    rows.push([btnUrl("💬 Contact Support", supportUrl)]);
  }
  rows.push([btnRed("❌ Back", "menu:home")]);
  return { text, kb: { inline_keyboard: rows } };
}

async function adminHomeUi(
  sql: NeonQueryFunction<false, false>,
): Promise<{ text: string; kb: InlineKeyboard }> {
  const st = await getGlobalStats(sql);
  const text =
    `👑 <b>ADMIN COMMAND CENTER</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `<blockquote>` +
    `👥 <b>Total Users:</b> ${st.total_users.toLocaleString("en-IN")}\n` +
    `🛍️ <b>Total Buyers:</b> ${st.total_buyers.toLocaleString("en-IN")}\n` +
    `🔑 <b>Keys Sold:</b> ${st.total_keys.toLocaleString("en-IN")}\n` +
    `💵 <b>Total Revenue:</b> ${fmtInr(st.total_revenue)}\n` +
    `📈 <b>Last 24h:</b> ${st.orders_24h} orders · ${fmtInr(st.revenue_24h)}\n` +
    `⏳ <b>Pending Orders:</b> ${st.pending_orders}` +
    `</blockquote>\n\n` +
    `Select a module below:`;

  const kb: InlineKeyboard = {
    inline_keyboard: [
      [btnBlue("📊 Detailed Stats", "adm:stats"), btnBlue("📢 Broadcast", "adm:bc")],
      [btnBlue("🔗 Seller Links & Team", "adm:links"), btnBlue("🧾 Orders", "adm:orders:all")],
      [btnBlue("💳 Update Prices", "adm:pricing"), btnBlue("▶️ Tutorial Videos", "adm:videos")],
      [btnBlue("📣 Logs & Sudo", "adm:settings"), btnNeutral("⚙️ System Health", "adm:health")],
      [btnNeutral("🔄 Refresh", "adm:home")],
      [btnRed("❌ Back to Store Menu", "menu:home")],
    ],
  };
  return { text, kb };
}

// ============================================================================
// Checkout & Order Delivery Engine
// ============================================================================
function parseStartArg(rawArg: string, cfg: BotConfig): { refCode: string | null; intent: string } {
  const arg = rawArg.trim();
  if (!arg) return { refCode: null, intent: "menu" };

  const low = arg.toLowerCase();
  if (low === "buy_1") return { refCode: null, intent: "buy_1" };

  const mBulk = /^bulk_(\d+)$/i.exec(low);
  if (mBulk?.[1]) {
    const qty = Math.max(cfg.bulkMin, Math.min(cfg.bulkMax, Number(mBulk[1])));
    return { refCode: null, intent: `bulk_${qty}` };
  }

  const mRefBuy = /^ref_([a-z0-9]+)_buy_1$/i.exec(arg);
  if (mRefBuy?.[1]) {
    return { refCode: mRefBuy[1].toUpperCase(), intent: "buy_1" };
  }

  const mRefBulk = /^ref_([a-z0-9]+)_bulk_(\d+)$/i.exec(arg);
  if (mRefBulk?.[1] && mRefBulk[2]) {
    const qty = Math.max(cfg.bulkMin, Math.min(cfg.bulkMax, Number(mRefBulk[2])));
    return { refCode: mRefBulk[1].toUpperCase(), intent: `bulk_${qty}` };
  }

  const mAdmOrd = /^adm_ord_([a-z0-9_-]+)$/i.exec(arg);
  if (mAdmOrd?.[1]) {
    return { refCode: null, intent: `adm_ord_${mAdmOrd[1]}` };
  }

  const mRef = /^ref_([a-z0-9]+)$/i.exec(arg);
  if (mRef?.[1]) {
    return { refCode: mRef[1].toUpperCase(), intent: "menu" };
  }

  return { refCode: null, intent: "menu" };
}

function buildCheckoutCaption(
  cfg: BotConfig,
  orderId: string,
  qty: number,
  unitPrice: number,
  amount: number,
  expiresAt: Date,
  remainingSec: number,
): string {
  const isBulk = qty > 1;
  const header = isBulk ? `💎 <b>Bulk Checkout (${qty} Keys)</b>` : `⚡ <b>Instant UPI Checkout</b>`;
  const amountLabel = cfg.gatewayPrefillAmount ? "Amount" : "Amount to Enter";
  const amountLine = isBulk
    ? `💳 <b>${amountLabel}:</b> <b>${fmtInr(amount)}</b> <i>(${qty} × ${fmtInr(unitPrice)})</i>`
    : `💳 <b>${amountLabel}:</b> <b>${fmtInr(amount)}</b>`;

  const mins = Math.max(1, Math.ceil(remainingSec / 60));
  const expClock = formatIstTimeShort(expiresAt);
  let timerLine = `⏳ <b>Valid For:</b> ${mins} min (until ${expClock})`;
  if (remainingSec <= 65) {
    timerLine = `🚨 <b>ONLY 1 MIN LEFT!</b> Pay before ${expClock}`;
  } else if (cfg.orderTimeoutMin <= 5 && remainingSec <= 125) {
    timerLine = `⚠️ <b>2 MIN LEFT!</b> Complete payment before ${expClock}`;
  } else if (cfg.orderTimeoutMin > 5 && remainingSec <= 305) {
    timerLine = `⚠️ <b>5 MIN LEFT!</b> Complete payment before ${expClock}`;
  }

  const amountNote = cfg.gatewayPrefillAmount
    ? `⚡ <b>Auto Amount:</b> Scan QR &amp; pay exact <b>${fmtInr(amount)}</b> (auto-filled).`
    : `⚠️ <b>MANUAL AMOUNT:</b> Scan QR &amp; khud exact <b>${fmtInr(amount)}</b> bharna hai!`;

  const step2Line = cfg.gatewayPrefillAmount
    ? `2. Exact amount <b>${fmtInr(amount)}</b> auto-fill ho jayega — bas UPI PIN daal kar pay karein.\n`
    : `2. Manually enter <b>${fmtInr(amount)}</b> (kam amount mat bharna — kam pay karne par key nahi milegi).\n`;

  return (
    `${header}\n\n` +
    `<blockquote>` +
    `🧾 <b>Order ID:</b> <code>${orderId}</code>\n` +
    `${amountLine}\n` +
    `${timerLine}\n` +
    `${amountNote}` +
    `</blockquote>\n\n` +
    `<blockquote expandable>` +
    `📱 <b>HOW TO PAY (TAP TO EXPAND)</b>\n` +
    `1. Scan this QR in <b>PhonePe, GPay, Paytm, FamPay</b>, or any UPI app.\n` +
    `${step2Line}` +
    `3. Order ID <code>${orderId}</code> auto-linked hai — payment hote hi key automatically aa jayegi.\n` +
    `4. Paid already? Tap <b>🔄 Check Payment</b> below. Do NOT pay after expiry!` +
    `</blockquote>`
  );
}

function buildActiveOrderKb(orderId: string): InlineKeyboard {
  return {
    inline_keyboard: [
      [btnBlue("🔄 Check Payment", `chk:${orderId}`)],
      [btnRed("❌ Cancel", `cancel:${orderId}`)],
    ],
  };
}

function buildExpiredCaption(order: BotOrderRow, reasonText: string): string {
  return (
    `❌ <b>QR Expired — Do Not Pay</b>\n\n` +
    `<blockquote>` +
    `🧾 <b>Order ID:</b> <code>${order.order_id}</code>\n` +
    `💳 <b>Amount:</b> ${fmtInr(Number(order.amount))}\n` +
    `ℹ️ <b>Status:</b> ${esc(reasonText)}` +
    `</blockquote>\n\n` +
    `Tap below to generate a fresh QR.`
  );
}

function buildExpiredKb(order: BotOrderRow): InlineKeyboard {
  const qty = Math.max(1, Number(order.quantity) || 1);
  return {
    inline_keyboard: [
      [btnBlue("🔄 Generate Fresh QR", `buy:${qty}`)],
      [btnNeutral("🏠 Main Menu", "menu:home")],
    ],
  };
}

async function sendPaymentQr(
  sql: NeonQueryFunction<false, false>,
  cfg: BotConfig,
  user: TgUser,
  requestedQty: number,
  callbackQueryId?: string,
): Promise<void> {
  const uid = String(user.id);
  const nowMs = Date.now();
  pruneAntiSpamMaps(nowMs);

  const notifyBusyOrBlocked = async (
    popupText: string,
    chatFallbackText?: string,
    replyToMsgId?: number | null,
    kb?: InlineKeyboard,
  ): Promise<void> => {
    if (callbackQueryId) {
      await answerCb(cfg.botToken, callbackQueryId, popupText, true);
      return;
    }
    const lastNotice = userLastActiveNoticeMap.get(uid) ?? 0;
    if (nowMs - lastNotice < 3_000) return;
    userLastActiveNoticeMap.set(uid, nowMs);
    await tgApi<TgMessage>(cfg.botToken, "sendMessage", {
      chat_id: user.id,
      text: chatFallbackText ?? popupText,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId } } : {}),
      ...(kb ? { reply_markup: kb } : {}),
    });
  };

  if (!isGatewayConfigured(cfg)) {
    await notifyBusyOrBlocked(
      "⚠️ Payment gateway is not configured yet. Contact admin.",
      "⚠️ Payment gateway is not configured yet. Please contact the administrator.",
    );
    return;
  }

  // 1. Atomic per-user lock: blocks rapid double-tap / spam BEFORE any async DB or API call!
  if (activeQrGenUsers.has(uid)) {
    if (callbackQueryId) {
      await answerCb(cfg.botToken, callbackQueryId, "⏳ Generating your QR, please wait...");
    }
    return;
  }
  activeQrGenUsers.add(uid);

  try {
    let qty = Math.max(1, Math.min(cfg.bulkMax, Math.floor(requestedQty)));
    const isBulk = qty > 1;
    if (isBulk && qty < cfg.bulkMin) qty = cfg.bulkMin;
    const admin = isAdminUser(user.id, cfg);

    // 2. Check if user ALREADY has an active non-expired pending QR — reuse it instead of spamming new QRs!
    const existingPending = (await sql`
      SELECT * FROM public.bot_orders
      WHERE user_id = ${uid}::bigint AND status = 'pending'
      ORDER BY created_at DESC
      LIMIT 5
    `) as BotOrderRow[];

    let liveOrder: BotOrderRow | null = null;
    const staleOrders: BotOrderRow[] = [];

    for (const ord of existingPending) {
      const fallbackExpMs = new Date(ord.created_at).getTime() + cfg.orderTimeoutMin * 60 * 1000;
      const expMs = ord.expires_at ? new Date(ord.expires_at).getTime() : fallbackExpMs;
      const remSec = Math.floor(((Number.isFinite(expMs) ? expMs : fallbackExpMs) - Date.now()) / 1000);
      if (!liveOrder && remSec > 15) {
        liveOrder = ord;
      } else {
        staleOrders.push(ord);
      }
    }

    if (liveOrder) {
      const expMs = liveOrder.expires_at
        ? new Date(liveOrder.expires_at).getTime()
        : new Date(liveOrder.created_at).getTime() + cfg.orderTimeoutMin * 60 * 1000;
      const remMin = Math.max(1, Math.ceil((expMs - Date.now()) / 60_000));
      const liveAmt = fmtInr(Number(liveOrder.amount));

      if (callbackQueryId) {
        await answerCb(
          cfg.botToken,
          callbackQueryId,
          `⏳ Active QR already open (${liveAmt} · ${remMin}m left). Pay on that QR or tap ❌ Cancel first.`,
          true,
        );
      } else {
        const lastNotice = userLastActiveNoticeMap.get(uid) ?? 0;
        if (Date.now() - lastNotice >= 3_000) {
          userLastActiveNoticeMap.set(uid, Date.now());
          await tgApi<TgMessage>(cfg.botToken, "sendMessage", {
            chat_id: user.id,
            text:
              `⏳ <b>Active QR Already Open</b>\n\n` +
              `<blockquote>` +
              `🧾 <b>Order ID:</b> <code>${liveOrder.order_id}</code>\n` +
              `💳 <b>Amount:</b> <b>${liveAmt}</b>\n` +
              `⏳ <b>Valid For:</b> ~${remMin} min` +
              `</blockquote>\n\n` +
              `Please pay on the QR above or tap <b>❌ Cancel Active QR</b> first.`,
            parse_mode: "HTML",
            ...(liveOrder.qr_msg_id
              ? { reply_parameters: { message_id: Number(liveOrder.qr_msg_id) } }
              : {}),
            reply_markup: {
              inline_keyboard: [[btnRed("❌ Cancel Active QR", `cancel:${liveOrder.order_id}`)]],
            },
          });
        }
      }
      return;
    }

    // 3. Anti-spam cooldown + daily unpaid cap (for non-admin users)
    if (!admin) {
      const lastQrMemMs = userLastQrAtMap.get(uid) ?? 0;
      const memElapsedSec = Math.floor((Date.now() - lastQrMemMs) / 1000);
      if (lastQrMemMs > 0 && memElapsedSec >= 0 && memElapsedSec < cfg.orderCooldownSec) {
        const waitSec = cfg.orderCooldownSec - memElapsedSec;
        await notifyBusyOrBlocked(
          `⏳ Please wait ${waitSec}s before generating a new QR.`,
          `⏳ Please wait <b>${waitSec}s</b> before generating a new QR code.`,
        );
        return;
      }

      const rateRows = (await sql`
        SELECT
          COUNT(*) FILTER (WHERE status IN ('expired', 'cancelled') AND created_at > now() - interval '24 hours')::int AS unpaid_24h,
          MAX(created_at) AS last_order_at
        FROM public.bot_orders
        WHERE user_id = ${uid}::bigint
      `) as { unpaid_24h: number; last_order_at: string | null }[];
      const r = rateRows[0];

      if (r && Number(r.unpaid_24h) >= cfg.maxUnpaidPerDay) {
        await notifyBusyOrBlocked(
          `⏳ Daily unpaid QR limit (${cfg.maxUnpaidPerDay}) reached. Try again tomorrow or contact Support.`,
          `⏳ Daily unpaid QR limit (${cfg.maxUnpaidPerDay}) reached. Please contact support or try again tomorrow.`,
        );
        return;
      }

      if (r?.last_order_at && cfg.orderCooldownSec > 0) {
        const elapsedSec = Math.floor((Date.now() - new Date(r.last_order_at).getTime()) / 1000);
        if (elapsedSec >= 0 && elapsedSec < cfg.orderCooldownSec) {
          const waitSec = cfg.orderCooldownSec - elapsedSec;
          userLastQrAtMap.set(uid, new Date(r.last_order_at).getTime());
          await notifyBusyOrBlocked(
            `⏳ Please wait ${waitSec}s before generating a new QR.`,
            `⏳ Please wait <b>${waitSec}s</b> before generating a new QR code.`,
          );
          return;
        }
      }
    }

    // Acknowledge button tap cleanly before generating QR
    if (callbackQueryId) {
      await answerCb(cfg.botToken, callbackQueryId, "⚡ Generating your QR...");
    }

    // Expire any stale (already past-expiry) pending rows cleanly before creating new QR
    for (const old of staleOrders) {
      const updated = (await sql`
        UPDATE public.bot_orders
        SET status = 'expired'
        WHERE order_id = ${old.order_id} AND status = 'pending'
        RETURNING order_id
      `) as { order_id: string }[];
      if (updated.length > 0) {
        lastGatewayOrderCheckMap.delete(old.order_id);
        underpaidNotifiedOrders.delete(old.order_id);
        await deleteMsg(cfg.botToken, old.qr_chat_id, old.warn_msg_id);
        await swapQrMessageWithStatusBanner(
          cfg.botToken,
          old,
          "expired",
          buildExpiredCaption(old, `${cfg.orderTimeoutMin}-Min Timer Ended`),
          buildExpiredKb(old),
        );
      }
    }

    const unitPrice = isBulk ? cfg.bulkPrice : cfg.singlePrice;
    const amount = Math.round(unitPrice * qty * 100) / 100;
    const orderType = isBulk ? "bulk" : "single";

    const userRows = (await sql`
      SELECT ref_code FROM public.bot_users WHERE user_id = ${uid}::bigint LIMIT 1
    `) as { ref_code: string | null }[];
    const refCode = userRows[0]?.ref_code ?? null;

    const gwCfg = toGatewayConfig(cfg);
    const qrRes = await createGatewayOrderQr(gwCfg, { amount, note: `u${uid}` });
    if (!qrRes.ok || !qrRes.orderId || !qrRes.qrPng || !qrRes.upiUri) {
      console.error("[bot] Gateway QR generation failed:", qrRes.error);
      await sendText(
        cfg.botToken,
        user.id,
        `⚠️ Could not generate payment QR right now. Please try again.\n<i>Ref: ${esc(qrRes.error || "QR Error")}</i>`,
      );
      return;
    }

    const orderId = qrRes.orderId;
    const effectiveAmount = qrRes.amount > 0 ? qrRes.amount : amount;
    const timeoutSec = qrRes.secondsLeft ?? cfg.orderTimeoutMin * 60;
    const expiresAt = new Date(Date.now() + timeoutSec * 1000);

    const remainingSec = Math.max(60, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
    const caption = buildCheckoutCaption(
      cfg,
      orderId,
      qty,
      unitPrice,
      effectiveAmount,
      expiresAt,
      remainingSec,
    );
    const qrKb = buildActiveOrderKb(orderId);

    const sent = await sendPhotoBuffer(
      cfg.botToken,
      user.id,
      qrRes.qrPng,
      `UPI_QR_${orderId}.png`,
      caption,
      qrKb,
    );

    if (!sent) {
      await sendText(
        cfg.botToken,
        user.id,
        "⚠️ Could not send QR image to Telegram. Please tap Buy Keys again.",
      );
      return;
    }

    // Record successful QR creation timestamp for instant in-memory cooldown enforcement
    userLastQrAtMap.set(uid, Date.now());

    await sql`
      INSERT INTO public.bot_orders (
        order_id, user_id, username, quantity, unit_price, amount,
        order_type, ref_code, status, qr_chat_id, qr_msg_id,
        upi_uri, expires_at, qr_is_photo
      )
      VALUES (
        ${orderId},
        ${uid}::bigint,
        ${user.username ?? null},
        ${qty},
        ${unitPrice},
        ${effectiveAmount},
        ${orderType},
        ${refCode},
        'pending',
        ${String(sent.chat.id)}::bigint,
        ${String(sent.message_id)}::bigint,
        ${qrRes.upiUri},
        ${expiresAt.toISOString()}::timestamptz,
        true
      )
    `;
  } finally {
    activeQrGenUsers.delete(uid);
  }
}

async function deliverOrder(
  sql: NeonQueryFunction<false, false>,
  cfg: BotConfig,
  order: BotOrderRow,
  txnId: string | null,
  verifiedBy: string,
  retryMode = false,
  actualPaidAmount?: number,
): Promise<boolean> {
  const orderId = order.order_id;

  if (!retryMode) {
    try {
      const claimed = (await sql`
        UPDATE public.bot_orders
        SET
          status = 'generating',
          txn_id = COALESCE(${txnId}, txn_id),
          paid_at = COALESCE(paid_at, now())
        WHERE order_id = ${orderId} AND status = 'pending'
        RETURNING order_id
      `) as { order_id: string }[];
      if (claimed.length === 0) return false;
    } catch {
      return false;
    }
  }

  const qty = Number(order.quantity) || 1;
  const orderAmount = Number(order.amount) || 0;
  const displayPaidAmount =
    typeof actualPaidAmount === "number" &&
    Number.isFinite(actualPaidAmount) &&
    actualPaidAmount > orderAmount + 0.001
      ? actualPaidAmount
      : orderAmount;
  const amount = orderAmount;
  const paidDisplay =
    displayPaidAmount > orderAmount + 0.001
      ? `${fmtInr(displayPaidAmount)} <i>(Order ${fmtInr(orderAmount)})</i>`
      : fmtInr(orderAmount);

  lastGatewayOrderCheckMap.delete(orderId);
  underpaidNotifiedOrders.delete(orderId);
  await deleteMsg(cfg.botToken, order.qr_chat_id, order.warn_msg_id);
  await swapQrMessageWithStatusBanner(
    cfg.botToken,
    order,
    "paid",
    `✅ <b>Payment Confirmed</b>\n\n` +
      `<blockquote>` +
      `🧾 <b>Order ID:</b> <code>${orderId}</code>\n` +
      `💳 <b>Paid:</b> <b>${paidDisplay}</b>\n` +
      `🏷️ <b>UTR / Ref:</b> <code>${esc(txnId || "Verified")}</code>` +
      `</blockquote>\n\n` +
      `🔑 <i>Your key has been delivered below — do not pay again.</i>`,
  );
  const userId = order.user_id;
  const buyerTag = order.username ? `@${order.username}` : `ID:${userId}`;

  let sellerName: string | null = null;
  if (order.ref_code) {
    const lkRows = (await sql`
      SELECT name FROM public.bot_seller_links WHERE code = ${order.ref_code} LIMIT 1
    `) as { name: string }[];
    sellerName = lkRows[0]?.name ?? null;
  }

  const keyLabel = sellerName ? `${sellerName} | ${buyerTag}` : `Bot ${buyerTag}`;
  const existingKeys = retryMode ? parseOrderKeys(order) : [];

  let keys: string[] = [];
  try {
    keys = await generateDirectNeonKeys(sql, qty, keyLabel, cfg.keyDays, existingKeys);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await sql`
      UPDATE public.bot_orders
      SET status = 'delivery_failed', delivered_keys = ${JSON.stringify(existingKeys)}::jsonb
      WHERE order_id = ${orderId}
    `;
    await sendText(
      cfg.botToken,
      userId,
      `✅ <b>Payment Received!</b>\n\n` +
        `🧾 Order: <code>${orderId}</code>\n` +
        `⚠️ Temporary key generation issue. Admin has been notified and will deliver your key shortly.`,
    );
    const botUser = await getBotUsername(cfg.botToken);
    const failAlertText =
      `🚨 <b>KEY GENERATION FAILED (PAID ORDER)</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `<blockquote>` +
      `🧾 <b>Order:</b> <code>${orderId}</code>\n` +
      `👤 <b>Buyer:</b> <code>${userId}</code> (${esc(buyerTag)})\n` +
      `💳 <b>Paid:</b> <b>${paidDisplay}</b>\n` +
      `❌ <b>Error:</b> <code>${esc(errMsg)}</code>` +
      `</blockquote>`;
    await sendAdminAlert(cfg, failAlertText, {
      dmKb: {
        inline_keyboard: [[btnBlue("🔁 Retry Key Delivery", `adm:retry:${orderId}`)]],
      },
      ...(botUser
        ? {
            groupKb: {
              inline_keyboard: [
                [btnUrl("🔁 Inspect / Retry in Bot DM", `https://t.me/${botUser}?start=adm_ord_${orderId}`, "primary")],
              ],
            },
          }
        : {}),
    });
    return false;
  }

  await sql`
    UPDATE public.bot_orders
    SET
      status = 'paid',
      delivered_keys = ${JSON.stringify(keys)}::jsonb,
      paid_at = COALESCE(paid_at, now())
    WHERE order_id = ${orderId}
  `;

  const siteUrl = cfg.websiteUrl;
  const siteHost = formatWebsiteHost(siteUrl);

  if (qty === 1) {
    const singleKey = keys[0] ?? "";
    const singleKb: InlineKeyboard = {
      inline_keyboard: [
        [btnCopyBlue("📑 Copy Access Key", singleKey)],
        [btnUrl("🌐 Open Website", siteUrl, "primary")],
        [btnGreen("🤖 Android Video", "menu:vid_android"), btnBlue("📱 iOS Video", "menu:vid_ios")],
        [btnGreen("🛍️ Buy More Keys", "menu:buy_from_key"), btnNeutral("🏠 Main Menu", "menu:home_new")],
      ],
    };

    await sendText(
      cfg.botToken,
      userId,
      `🎉 <b>Your Access Key</b>\n\n` +
        `<blockquote>` +
        `🔑 <code>${esc(singleKey)}</code>\n` +
        `🌐 <a href="${esc(siteUrl)}">${esc(siteHost)}</a>` +
        `</blockquote>\n\n` +
        `<blockquote expandable>` +
        `🛡️ <b>HOW TO ACTIVATE (TAP TO EXPAND)</b>\n` +
        `1. Tap <b>📑 Copy Access Key</b> below.\n` +
        `2. Tap <b>🌐 Open Website</b> (<a href="${esc(siteUrl)}">${esc(siteHost)}</a>) &amp; paste your key.\n` +
        `3. Tap <b>Unlock</b> — 1 key works on 1 device only.\n` +
        `4. Need setup help? Tap <b>🤖 Android Video</b> or <b>📱 iOS Video</b> below!` +
        `</blockquote>`,
      singleKb,
      CELEBRATION_EFFECT_ID,
    );
  } else {
    let preview = "";
    if (qty <= 30) {
      const numbered = keys.map((k, idx) => `${idx + 1}. <code>${esc(k)}</code>`).join("\n");
      preview =
        `\n\n<blockquote expandable>` +
        `🔑 <b>Keys (${qty}) — Tap to Expand</b>\n` +
        `${numbered}` +
        `</blockquote>`;
    }

    const bulkKb: InlineKeyboard = {
      inline_keyboard: [
        [btnBlue(`📄 Download ${qty} Keys (.txt)`, `dl:${orderId}`)],
        [btnUrl("🌐 Open Website", siteUrl, "primary")],
        [btnGreen("🤖 Android Video", "menu:vid_android"), btnBlue("📱 iOS Video", "menu:vid_ios")],
        [btnGreen("🛍️ Buy More Keys", "menu:buy_from_key"), btnNeutral("🏠 Main Menu", "menu:home_new")],
      ],
    };

    await sendText(
      cfg.botToken,
      userId,
      `🎉 <b>Your ${qty} Access Keys</b>\n\n` +
        `<blockquote>` +
        `📦 <b>Keys:</b> ${qty} Keys\n` +
        `🌐 <a href="${esc(siteUrl)}">${esc(siteHost)}</a>` +
        `</blockquote>` +
        `${preview}\n\n` +
        `<blockquote expandable>` +
        `🛡️ <b>HOW TO ACTIVATE (TAP TO EXPAND)</b>\n` +
        `1. Copy a key above or tap <b>📄 Download ${qty} Keys (.txt)</b> below.\n` +
        `2. Tap <b>🌐 Open Website</b> (<a href="${esc(siteUrl)}">${esc(siteHost)}</a>) &amp; paste your key.\n` +
        `3. Tap <b>Unlock</b> — 1 key works on 1 device only.\n` +
        `4. Need setup help? Tap <b>🤖 Android Video</b> or <b>📱 iOS Video</b> below!` +
        `</blockquote>`,
      bulkKb,
      CELEBRATION_EFFECT_ID,
    );

    const txtContent =
      `${cfg.shopName} — Bulk Access Keys\n` +
      `Website: ${siteUrl}\n` +
      `Order ID: ${orderId}\n` +
      `Quantity: ${qty} Keys\n` +
      `Generated: ${fmtDate(new Date())}\n` +
      `${"=".repeat(38)}\n\n` +
      keys.join("\n") +
      "\n";

    await sendDocumentText(
      cfg.botToken,
      userId,
      txtContent,
      `Bulk_Keys_${orderId}.txt`,
      `📦 <b>${qty} Access Keys</b>\n🌐 <a href="${esc(siteUrl)}">${esc(siteHost)}</a>`,
    );
  }

  const sellerLine = sellerName
    ? `\n🔗 <b>Seller Link:</b> ${esc(sellerName)} (<code>${esc(order.ref_code)}</code>)`
    : "";
  const saleAlertText =
    `💵 <b>NEW SALE COMPLETED</b> <i>(${esc(verifiedBy)})</i>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `<blockquote>` +
    `🧾 <b>Order:</b> <code>${orderId}</code>\n` +
    `👤 <b>Buyer:</b> <code>${userId}</code> (${esc(buyerTag)})\n` +
    `📦 <b>Type:</b> ${qty > 1 ? "Bulk" : "Single"} (${qty} key${qty > 1 ? "s" : ""})\n` +
    `💳 <b>Amount:</b> <b>${paidDisplay}</b>\n` +
    `🏷️ <b>Txn ID:</b> <code>${esc(txnId || "Manual")}</code>` +
    `${sellerLine}` +
    `</blockquote>`;
  await sendAdminAlert(cfg, saleAlertText);

  return true;
}

async function notifyUnderpaidOnce(
  sql: NeonQueryFunction<false, false>,
  cfg: BotConfig,
  order: BotOrderRow,
  paidAmount: number,
  txnId: string | null,
): Promise<void> {
  if (underpaidNotifiedOrders.has(order.order_id)) return;
  underpaidNotifiedOrders.add(order.order_id);

  // Close the order as `underpaid` atomically so ZERO key is delivered and poller stops hitting API!
  try {
    const closed = (await sql`
      UPDATE public.bot_orders
      SET
        status = 'underpaid',
        txn_id = COALESCE(${txnId}, txn_id)
      WHERE order_id = ${order.order_id} AND status = 'pending'
      RETURNING order_id
    `) as { order_id: string }[];
    if (closed.length === 0) return;
  } catch {
    return;
  }

  lastGatewayOrderCheckMap.delete(order.order_id);
  userLastManualCheckMap.delete(`${order.user_id}:${order.order_id}`);
  await deleteMsg(cfg.botToken, order.qr_chat_id, order.warn_msg_id);

  const expected = Number(order.amount) || 0;
  await swapQrMessageWithStatusBanner(
    cfg.botToken,
    order,
    "expired",
    buildExpiredCaption(
      order,
      `Underpaid (${fmtInr(paidAmount)} / ${fmtInr(expected)}) — No Key Issued`,
    ),
    buildExpiredKb(order),
  );

  const supportUrl = await getSupportUrl(sql, cfg);
  const userKb: InlineKeyboard | undefined = supportUrl
    ? { inline_keyboard: [[btnUrl("💬 Contact Support", supportUrl)]] }
    : undefined;

  await sendText(
    cfg.botToken,
    order.user_id,
    `⚠️ <b>Incomplete Amount — No Key Delivered</b>\n\n` +
      `<blockquote>` +
      `🧾 <b>Order ID:</b> <code>${order.order_id}</code>\n` +
      `💳 <b>Required Amount:</b> <b>${fmtInr(expected)}</b>\n` +
      `💵 <b>Received Amount:</b> <b>${fmtInr(paidAmount)}</b>\n` +
      `🏷️ <b>UTR / Ref:</b> <code>${esc(txnId || "—")}</code>` +
      `</blockquote>\n\n` +
      `Kam amount pay karne par key deliver nahi hoti (at least <b>${fmtInr(expected)}</b> required). Please contact Support with your Order ID.`,
    userKb,
  );

  const botUser = await getBotUsername(cfg.botToken);
  const underpaidAlertText =
    `⚠️ <b>UNDERPAID ORDER (NO KEY ISSUED)</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `<blockquote>` +
    `🧾 <b>Order:</b> <code>${order.order_id}</code>\n` +
    `👤 <b>Buyer:</b> <code>${order.user_id}</code> (${order.username ? `@${esc(order.username)}` : "No username"})\n` +
    `💳 <b>Expected:</b> ${fmtInr(expected)} · <b>Paid:</b> ${fmtInr(paidAmount)}\n` +
    `🏷️ <b>UTR:</b> <code>${esc(txnId || "—")}</code>` +
    `</blockquote>`;
  await sendAdminAlert(cfg, underpaidAlertText, {
    dmKb: { inline_keyboard: [[btnBlue("🔍 Inspect Order", `adm:ord:${order.order_id}`)]] },
    ...(botUser
      ? {
          groupKb: {
            inline_keyboard: [
              [btnUrl("🔍 Inspect Order in Bot DM", `https://t.me/${botUser}?start=adm_ord_${order.order_id}`, "primary")],
            ],
          },
        }
      : {}),
  });
}

async function expirePendingOrder(
  sql: NeonQueryFunction<false, false>,
  cfg: BotConfig,
  order: BotOrderRow,
  reasonText: string,
): Promise<boolean> {
  const expRows = (await sql`
    UPDATE public.bot_orders
    SET status = 'expired'
    WHERE order_id = ${order.order_id} AND status = 'pending'
    RETURNING order_id
  `) as { order_id: string }[];

  if (expRows.length === 0) return false;

  lastGatewayOrderCheckMap.delete(order.order_id);
  underpaidNotifiedOrders.delete(order.order_id);
  await deleteMsg(cfg.botToken, order.qr_chat_id, order.warn_msg_id);
  await swapQrMessageWithStatusBanner(
    cfg.botToken,
    order,
    "expired",
    buildExpiredCaption(order, reasonText),
    buildExpiredKb(order),
  );
  return true;
}

async function checkSingleOrder(
  sql: NeonQueryFunction<false, false>,
  cfg: BotConfig,
  order: BotOrderRow,
  source = "gateway-auto",
): Promise<OrderCheckOutcome> {
  if (!isGatewayConfigured(cfg)) {
    return { paid: false, underpaid: false, paidAmount: 0, error: "Gateway not configured" };
  }

  // Deduplicate concurrent checks for the same order (poller + user button tap share 1 API call!)
  const existing = inFlightOrderChecks.get(order.order_id);
  if (existing) {
    return existing;
  }

  const run = (async (): Promise<OrderCheckOutcome> => {
    lastGatewayOrderCheckMap.set(order.order_id, Date.now());
    const st = await fetchGatewayOrderStatus(
      toGatewayConfig(cfg),
      order.order_id,
      Number(order.amount),
    );
    if (st.paid) {
      const delivered = await deliverOrder(sql, cfg, order, st.txnId, source, false, st.paidAmount);
      return { paid: delivered, underpaid: false, paidAmount: st.paidAmount, respMsg: st.respMsg };
    }
    if (st.underpaid) {
      await notifyUnderpaidOnce(sql, cfg, order, st.paidAmount, st.txnId);
      return { paid: false, underpaid: true, paidAmount: st.paidAmount, respMsg: st.respMsg };
    }
    if (st.expired) {
      await expirePendingOrder(sql, cfg, order, "Gateway Timer Ended");
      return {
        paid: false,
        underpaid: false,
        expired: true,
        paidAmount: 0,
        respMsg: st.respMsg || "EXPIRED",
      };
    }
    return {
      paid: false,
      underpaid: false,
      paidAmount: st.paidAmount,
      ...(st.respMsg ? { respMsg: st.respMsg } : {}),
      ...(st.ok ? {} : { error: st.respMsg || st.status }),
    };
  })().finally(() => {
    inFlightOrderChecks.delete(order.order_id);
  });

  inFlightOrderChecks.set(order.order_id, run);
  return run;
}

async function sendExpiryCountdownWarning(
  sql: NeonQueryFunction<false, false>,
  cfg: BotConfig,
  order: BotOrderRow,
  stage: "first" | "1m",
  displayMins: number,
  expiresAt: Date,
): Promise<void> {
  const remSec = stage === "1m" ? 60 : displayMins * 60;
  const caption = buildCheckoutCaption(
    cfg,
    order.order_id,
    Number(order.quantity) || 1,
    Number(order.unit_price) || cfg.singlePrice,
    Number(order.amount) || 0,
    expiresAt,
    remSec,
  );
  const kb = buildActiveOrderKb(order.order_id);

  if (order.qr_is_photo !== false) {
    await editPhotoCaption(cfg.botToken, order.qr_chat_id, order.qr_msg_id, caption, kb);
  }

  const alertText =
    stage === "1m"
      ? `🚨 <b>1 min left!</b> Order <code>${order.order_id}</code> (<b>${fmtInr(Number(order.amount))}</b>) expires in 60s — do not pay after expiry.`
      : `⏳ <b>${displayMins} min left</b> — Order <code>${order.order_id}</code> (<b>${fmtInr(Number(order.amount))}</b>). Pay exact amount soon.`;

  let warnMsgId: number | null = order.warn_msg_id ? Number(order.warn_msg_id) : null;
  const chatId = order.qr_chat_id || order.user_id;

  if (warnMsgId) {
    const edited = await tgApi(cfg.botToken, "editMessageText", {
      chat_id: chatId,
      message_id: warnMsgId,
      text: alertText,
      parse_mode: "HTML",
    });
    if (!edited.ok) warnMsgId = null;
  }

  if (!warnMsgId) {
    const res = await tgApi<TgMessage>(cfg.botToken, "sendMessage", {
      chat_id: chatId,
      text: alertText,
      parse_mode: "HTML",
      ...(order.qr_msg_id ? { reply_parameters: { message_id: Number(order.qr_msg_id) } } : {}),
    });
    if (res.ok && res.result?.message_id) {
      warnMsgId = res.result.message_id;
    }
  }

  if (stage === "first") {
    await sql`
      UPDATE public.bot_orders
      SET warn_first_sent = true, warn_msg_id = COALESCE(${warnMsgId ? String(warnMsgId) : null}::bigint, warn_msg_id)
      WHERE order_id = ${order.order_id}
    `;
  } else {
    await sql`
      UPDATE public.bot_orders
      SET warn_1m_sent = true, warn_msg_id = COALESCE(${warnMsgId ? String(warnMsgId) : null}::bigint, warn_msg_id)
      WHERE order_id = ${order.order_id}
    `;
  }
}

export async function pollPendingBotOrders(forcePollNow = false): Promise<{
  checked: number;
  delivered: number;
  expired: number;
}> {
  const baseCfg = getBotConfig();
  if (!baseCfg.botToken || !isGatewayConfigured(baseCfg)) {
    return { checked: 0, delivered: 0, expired: 0 };
  }

  const sql = await ensureNeonSchema();
  const cfg = await getEffectiveBotConfig(sql);
  const pending = (await sql`
    SELECT * FROM public.bot_orders
    WHERE status = 'pending'
    ORDER BY created_at ASC
    LIMIT 40
  `) as BotOrderRow[];

  let delivered = 0;
  let expired = 0;
  const nowMs = Date.now();
  const minPollGapMs = cfg.pollIntervalSec * 1000;
  const firstWarnSec = cfg.orderTimeoutMin <= 5 ? 120 : 300;
  const firstWarnMins = cfg.orderTimeoutMin <= 5 ? 2 : 5;

  for (const order of pending) {
    const fallbackExpMs = new Date(order.created_at).getTime() + cfg.orderTimeoutMin * 60 * 1000;
    const expMs = order.expires_at ? new Date(order.expires_at).getTime() : fallbackExpMs;
    const expiresAt = new Date(Number.isFinite(expMs) ? expMs : fallbackExpMs);
    const remainingSec = Math.floor((expiresAt.getTime() - nowMs) / 1000);

    // 1. Expired -> final gateway status check first so last-second payments never get missed!
    if (remainingSec <= 0) {
      try {
        const res = await checkSingleOrder(sql, cfg, order, "gateway-poller-final");
        if (res.paid) {
          delivered += 1;
          continue;
        }
        if (res.expired) {
          expired += 1;
          continue;
        }
      } catch {
        // Proceed to expire
      }

      const didExpire = await expirePendingOrder(
        sql,
        cfg,
        order,
        `${cfg.orderTimeoutMin}-Min Timer Ended`,
      );
      if (didExpire) expired += 1;
      continue;
    }

    // 2. Automatic Gateway Order Status Polling (autoverify.php)
    const lastCheck = lastGatewayOrderCheckMap.get(order.order_id) ?? 0;
    if (forcePollNow || nowMs - lastCheck >= minPollGapMs) {
      lastGatewayOrderCheckMap.set(order.order_id, nowMs);
      try {
        const res = await checkSingleOrder(sql, cfg, order, "gateway-poller");
        if (res.paid) {
          delivered += 1;
          continue;
        }
        if (res.expired) {
          expired += 1;
          continue;
        }
      } catch {
        // Ignore transient network hiccup
      }
    }

    // 3. Fire 1-minute urgent warning before expiry
    if (remainingSec <= 65 && !order.warn_1m_sent) {
      await sendExpiryCountdownWarning(sql, cfg, order, "1m", 1, expiresAt);
      continue;
    }

    // 4. Fire 2-min (for <=5m QR) or 5-min (for >5m QR) warning before expiry
    if (remainingSec <= firstWarnSec && remainingSec > 70 && !order.warn_first_sent) {
      await sendExpiryCountdownWarning(sql, cfg, order, "first", firstWarnMins, expiresAt);
    }
  }

  return { checked: pending.length, delivered, expired };
}

// ============================================================================
// Admin Callback Handler (Blue & Red Button Hierarchy + Expandable Article Cards)
// ============================================================================
async function handleAdminCallback(
  sql: NeonQueryFunction<false, false>,
  cfg: BotConfig,
  q: TgCallbackQuery,
): Promise<void> {
  const userId = q.from.id;
  const chatId = q.message?.chat.id ?? userId;
  const isMediaMessage = Boolean(
    q.message?.video || q.message?.document || q.message?.photo || q.message?.animation,
  );
  const msgId = isMediaMessage ? undefined : q.message?.message_id;

  if (!isAdminUser(userId, cfg)) {
    await answerCb(cfg.botToken, q.id, "⛔ Admin access only.", true);
    return;
  }

  const parts = (q.data ?? "").split(":");
  const section = parts[1] ?? "home";

  if (section !== "bc_go") {
    await setBotUserState(sql, userId, null, null);
  }
  await answerCb(cfg.botToken, q.id);

  // ---------- HOME ----------
  if (section === "home") {
    const { text, kb } = await adminHomeUi(sql);
    await editOrSend(cfg.botToken, chatId, msgId, text, kb);
    return;
  }

  // ---------- DETAILED STATS ----------
  if (section === "stats") {
    const st = await getGlobalStats(sql);
    const conv = st.total_users > 0 ? (st.total_buyers / st.total_users) * 100 : 0;
    const links = await listSellerLinksWithStats(sql);
    const topLinks = [...links].sort((a, b) => b.total_revenue - a.total_revenue).slice(0, 5);

    const topLines =
      topLinks.length > 0
        ? `\n\n<blockquote expandable>` +
          `🏆 <b>TOP SELLER LINKS</b>\n` +
          topLinks
            .map(
              (l, i) =>
                `${i + 1}. <b>${esc(l.name)}</b> — ${l.total_buyers} buyers · ${l.total_keys} keys · <b>${fmtInr(l.total_revenue)}</b>`,
            )
            .join("\n") +
          `</blockquote>`
        : "";

    const text =
      `📊 <b>STORE ANALYTICS &amp; STATS</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `<blockquote>` +
      `👥 <b>Total Users:</b> ${st.total_users.toLocaleString("en-IN")} <i>(${st.blocked_users.toLocaleString("en-IN")} unreachable)</i>\n` +
      `🛍️ <b>Total Buyers:</b> ${st.total_buyers.toLocaleString("en-IN")} <i>(${conv.toFixed(1)}% conversion)</i>\n` +
      `🧾 <b>Paid Orders:</b> ${st.paid_orders.toLocaleString("en-IN")} <i>(${st.single_orders} single · ${st.bulk_orders} bulk)</i>\n` +
      `🔑 <b>Total Keys Delivered:</b> ${st.total_keys.toLocaleString("en-IN")}\n` +
      `💵 <b>All-Time Revenue:</b> <b>${fmtInr(st.total_revenue)}</b>` +
      `</blockquote>\n\n` +
      `⚡ <b>Last 24 Hours:</b>\n` +
      `• Orders: <b>${st.orders_24h}</b> · Keys: <b>${st.keys_24h}</b> · Revenue: <b>${fmtInr(st.revenue_24h)}</b>\n` +
      `• Pending Orders: <b>${st.pending_orders}</b> · Failed Deliveries: <b>${st.failed_deliveries}</b>\n` +
      `• Active Seller Links: <b>${st.active_links}</b>` +
      `${topLines}`;

    await editOrSend(cfg.botToken, chatId, msgId, text, {
      inline_keyboard: [
        [btnBlue("🔗 Seller Links", "adm:links"), btnNeutral("🔄 Refresh", "adm:stats")],
        [btnRed("❌ Back to Admin", "adm:home")],
      ],
    });
    return;
  }

  // ---------- BROADCAST ----------
  if (section === "bc") {
    const cntRows = (await sql`SELECT COUNT(*)::int AS cnt FROM public.bot_users`) as {
      cnt: number;
    }[];
    const total = cntRows[0]?.cnt ?? 0;
    await setBotUserState(sql, userId, "broadcast_content", null);

    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `📢 <b>ADMIN BROADCAST</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `👥 <b>Target Audience:</b> ${total.toLocaleString("en-IN")} total users\n\n` +
        `<blockquote>Send the message you want to broadcast now.\n` +
        `Supports text, photos, videos, captions, documents, and formatting.</blockquote>`,
      { inline_keyboard: [[btnRed("❌ Cancel", "adm:home")]] },
    );
    return;
  }

  if (section === "bc_go") {
    const uRows = (await sql`
      SELECT state_data FROM public.bot_users WHERE user_id = ${String(userId)}::bigint LIMIT 1
    `) as { state_data: Record<string, unknown> | null }[];
    const stateData = uRows[0]?.state_data ?? null;
    await setBotUserState(sql, userId, null, null);

    const srcChat = stateData?.["bc_chat_id"];
    const srcMsg = stateData?.["bc_message_id"];
    if (!srcChat || !srcMsg) {
      await editOrSend(cfg.botToken, chatId, msgId, "⚠️ Broadcast session expired. Start again.", {
        inline_keyboard: [[btnRed("❌ Back to Admin", "adm:home")]],
      });
      return;
    }

    const targets = (await sql`
      SELECT user_id FROM public.bot_users ORDER BY first_seen ASC
    `) as { user_id: string }[];
    const total = targets.length;
    let completed = 0;
    let failed = 0;
    const startedAt = Date.now();

    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `🚀 <b>BROADCAST IN PROGRESS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `👥 Total Users: <b>${total.toLocaleString("en-IN")}</b>\n` +
        `✅ Completed: <b>0</b>\n` +
        `❌ Failed: <b>0</b>`,
    );

    for (let i = 0; i < targets.length; i += 1) {
      const targetId = targets[i]!.user_id;
      const res = await tgApi(cfg.botToken, "copyMessage", {
        chat_id: targetId,
        from_chat_id: srcChat,
        message_id: Number(srcMsg),
      });

      if (res.ok) {
        completed += 1;
      } else if (res.error_code === 429 && res.parameters?.retry_after) {
        await delay((Number(res.parameters.retry_after) + 0.5) * 1000);
        const retry = await tgApi(cfg.botToken, "copyMessage", {
          chat_id: targetId,
          from_chat_id: srcChat,
          message_id: Number(srcMsg),
        });
        if (retry.ok) completed += 1;
        else failed += 1;
      } else {
        failed += 1;
        if (res.error_code === 403) {
          await sql`
            UPDATE public.bot_users SET is_blocked = true WHERE user_id = ${targetId}::bigint
          `.catch(() => {});
        }
      }

      await delay(35);
      if ((i + 1) % 25 === 0 && i + 1 < total) {
        await editOrSend(
          cfg.botToken,
          chatId,
          msgId,
          `🚀 <b>BROADCAST IN PROGRESS</b> (${i + 1}/${total})\n` +
            `━━━━━━━━━━━━━━━━━━━━\n\n` +
            `👥 Total Users: <b>${total.toLocaleString("en-IN")}</b>\n` +
            `✅ Completed: <b>${completed.toLocaleString("en-IN")}</b>\n` +
            `❌ Failed: <b>${failed.toLocaleString("en-IN")}</b>`,
        );
      }
    }

    const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000).toFixed(1);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `✅ <b>BROADCAST COMPLETED</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>` +
        `👥 <b>Total Broadcast Users:</b> ${total.toLocaleString("en-IN")}\n` +
        `✅ <b>Completed:</b> ${completed.toLocaleString("en-IN")}\n` +
        `❌ <b>Failed / Blocked:</b> ${failed.toLocaleString("en-IN")}\n` +
        `⏱️ <b>Time Taken:</b> ${elapsedSec}s` +
        `</blockquote>`,
      {
        inline_keyboard: [
          [btnBlue("📢 New Broadcast", "adm:bc")],
          [btnRed("❌ Back to Admin", "adm:home")],
        ],
      },
    );
    return;
  }

  // ---------- SELLER / TEAM LINKS ----------
  if (section === "links") {
    const links = await listSellerLinksWithStats(sql);
    const teamBuyers = links.reduce((acc, l) => acc + l.total_buyers, 0);
    const teamRev = links.reduce((acc, l) => acc + l.total_revenue, 0);

    const lines = [
      `🔗 <b>SELLER &amp; TEAM REFERRAL LINKS</b>`,
      `━━━━━━━━━━━━━━━━━━━━\n`,
      `<blockquote>` +
        `🏷️ <b>Active Links:</b> ${links.length}\n` +
        `🛍️ <b>Team Buyers:</b> ${teamBuyers.toLocaleString("en-IN")}\n` +
        `💵 <b>Team Revenue:</b> <b>${fmtInr(teamRev)}</b>` +
        `</blockquote>\n`,
      links.length === 0
        ? "No seller links created yet. Tap <b>➕ Create New Seller Link</b> to generate one for your team."
        : "👇 Tap any seller link below to view its individual stats:",
    ];

    const kbRows: InlineButton[][] = [
      [btnBlue("➕ Create New Seller Link", "adm:link_new")],
    ];
    for (const l of links.slice(0, 15)) {
      kbRows.push([
        btnNeutral(
          `👤 ${l.name} · ${l.total_buyers} buyers · ${fmtInr(l.total_revenue)}`,
          `adm:link_view:${l.code}`,
        ),
      ]);
    }
    if (links.length > 0) {
      kbRows.push([btnBlue("📈 All Links Summary Report", "adm:links_report")]);
    }
    kbRows.push([btnRed("❌ Back to Admin", "adm:home")]);

    await editOrSend(cfg.botToken, chatId, msgId, lines.join("\n"), { inline_keyboard: kbRows });
    return;
  }

  if (section === "link_new") {
    await setBotUserState(sql, userId, "seller_link_name", null);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `➕ <b>CREATE SELLER / TEAM LINK</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `✍️ Enter a <b>name</b> for this seller link\n` +
        `<i>(Example: Rahul Team, Instagram Ads, Reseller 1)</i>:`,
      { inline_keyboard: [[btnRed("❌ Cancel", "adm:links")]] },
    );
    return;
  }

  if (section === "links_report") {
    const links = await listSellerLinksWithStats(sql);
    if (links.length === 0) {
      await editOrSend(cfg.botToken, chatId, msgId, "📈 No active seller links yet.", {
        inline_keyboard: [[btnRed("❌ Back", "adm:links")]],
      });
      return;
    }
    const sorted = [...links].sort(
      (a, b) => b.total_revenue - a.total_revenue || b.total_buyers - a.total_buyers,
    );
    const body = sorted
      .map((l, idx) => {
        const conv = l.total_users > 0 ? Math.round((l.total_buyers / l.total_users) * 100) : 0;
        return (
          `<b>${idx + 1}. ${esc(l.name)}</b> (<code>${l.code}</code>)\n` +
          `   👥 Users: <b>${l.total_users}</b> · 🛍️ Buyers: <b>${l.total_buyers}</b> (${conv}%)\n` +
          `   🔑 Keys: <b>${l.total_keys}</b> · 💵 Revenue: <b>${fmtInr(l.total_revenue)}</b>`
        );
      })
      .join("\n\n");

    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `📈 <b>ALL SELLER LINKS REPORT</b>\n━━━━━━━━━━━━━━━━━━━━\n\n<blockquote expandable>${body}</blockquote>`.slice(
        0,
        4000,
      ),
      {
        inline_keyboard: [
          [btnNeutral("🔄 Refresh", "adm:links_report")],
          [btnRed("❌ Back to Seller Links", "adm:links")],
        ],
      },
    );
    return;
  }

  if (section === "link_view" && parts[2]) {
    const code = parts[2];
    const st = await getSellerLinkStats(sql, code);
    if (!st) {
      await editOrSend(cfg.botToken, chatId, msgId, "⚠️ Seller link not found.", {
        inline_keyboard: [[btnRed("❌ Back", "adm:links")]],
      });
      return;
    }

    const botUsername = await getBotUsername(cfg.botToken);
    const shareUrl = `https://t.me/${botUsername}?start=ref_${st.code}`;
    const conv = st.total_users > 0 ? (st.total_buyers / st.total_users) * 100 : 0;

    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `🔗 <b>SELLER LINK STATS</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `🏷️ <b>Name:</b> ${esc(st.name)}\n` +
        `📅 <b>Created:</b> ${fmtDate(st.created_at)}\n\n` +
        `🔗 <b>Shareable Link:</b>\n` +
        `<code>${esc(shareUrl)}</code>\n\n` +
        `<blockquote>` +
        `👥 <b>Total Users Started:</b> ${st.total_users.toLocaleString("en-IN")}\n` +
        `🛍️ <b>Total Buyers:</b> ${st.total_buyers.toLocaleString("en-IN")} <i>(${conv.toFixed(1)}% conversion)</i>\n` +
        `🧾 <b>Paid Orders:</b> ${st.paid_orders.toLocaleString("en-IN")} <i>(${st.single_orders} single · ${st.bulk_orders} bulk)</i>\n` +
        `🔑 <b>Total Keys Sold:</b> ${st.total_keys.toLocaleString("en-IN")}\n` +
        `💵 <b>Total Revenue:</b> <b>${fmtInr(st.total_revenue)}</b>` +
        `</blockquote>`,
      {
        inline_keyboard: [
          [btnCopyBlue("📑 Copy Seller Link", shareUrl)],
          [
            btnBlue("🛍️ Buyers List", `adm:link_buyers:${code}`),
            btnNeutral("🔄 Refresh", `adm:link_view:${code}`),
          ],
          [btnRed("🗑️ Delete Link", `adm:link_del:${code}`)],
          [btnRed("❌ Back to Seller Links", "adm:links")],
        ],
      },
    );
    return;
  }

  if (section === "link_buyers" && parts[2]) {
    const code = parts[2];
    const lkRows = (await sql`
      SELECT name FROM public.bot_seller_links WHERE code = ${code} LIMIT 1
    `) as { name: string }[];
    if (!lkRows[0]) {
      await editOrSend(cfg.botToken, chatId, msgId, "⚠️ Seller link not found.", {
        inline_keyboard: [[btnRed("❌ Back", "adm:links")]],
      });
      return;
    }

    const buyers = (await sql`
      SELECT order_id, user_id, username, quantity, amount, paid_at
      FROM public.bot_orders
      WHERE ref_code = ${code} AND status = 'paid'
      ORDER BY paid_at DESC
      LIMIT 15
    `) as {
      order_id: string;
      user_id: string;
      username: string | null;
      quantity: number;
      amount: string;
      paid_at: string | null;
    }[];

    const body =
      buyers.length === 0
        ? "No paid buyers from this link yet."
        : `<blockquote expandable>` +
          buyers
            .map(
              (b) =>
                `• <code>${b.order_id}</code> · <b>${fmtInr(Number(b.amount))}</b> (${b.quantity} key${b.quantity > 1 ? "s" : ""})\n` +
                `  👤 <code>${b.user_id}</code> (@${esc(b.username || "none")}) · <i>${fmtDate(b.paid_at)}</i>`,
            )
            .join("\n\n") +
          `</blockquote>`;

    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `🛍️ <b>BUYERS — ${esc(lkRows[0].name)}</b>\n━━━━━━━━━━━━━━━━━━━━\n\n${body}`,
      {
        inline_keyboard: [[btnRed("❌ Back to Link Stats", `adm:link_view:${code}`)]],
      },
    );
    return;
  }

  if (section === "link_del" && parts[2]) {
    const code = parts[2];
    await sql`UPDATE public.bot_seller_links SET is_active = false WHERE code = ${code}`;
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `🗑️ Seller link <code>${esc(code)}</code> has been deleted.`,
      { inline_keyboard: [[btnRed("❌ Back to Seller Links", "adm:links")]] },
    );
    return;
  }

  // ---------- ORDERS ----------
  if (section === "orders") {
    const filt = parts[2] ?? "all";
    const rows = (
      filt === "all"
        ? await sql`SELECT * FROM public.bot_orders ORDER BY created_at DESC LIMIT 10`
        : await sql`SELECT * FROM public.bot_orders WHERE status = ${filt} ORDER BY created_at DESC LIMIT 10`
    ) as BotOrderRow[];

    const titles: Record<string, string> = {
      all: "ALL RECENT ORDERS",
      pending: "PENDING ORDERS",
      paid: "PAID ORDERS",
    };
    const header = titles[filt] ?? "ORDERS";
    const lines = [`🧾 <b>${header}</b>\n━━━━━━━━━━━━━━━━━━━━\n`];
    const kbRows: InlineButton[][] = [
      [
        filt === "all" ? btnBlue("📑 All •", "adm:orders:all") : btnNeutral("📑 All", "adm:orders:all"),
        filt === "pending"
          ? btnBlue("⏳ Pending •", "adm:orders:pending")
          : btnNeutral("⏳ Pending", "adm:orders:pending"),
        filt === "paid" ? btnBlue("✅ Paid •", "adm:orders:paid") : btnNeutral("✅ Paid", "adm:orders:paid"),
      ],
    ];

    if (rows.length === 0) {
      lines.push("No orders found in this category.");
    } else {
      const emMap: Record<string, string> = {
        paid: "✅",
        pending: "⏳",
        expired: "⌛",
        cancelled: "❌",
        underpaid: "⚠️",
        delivery_failed: "🚨",
        generating: "⚡",
      };
      const orderSummaries: string[] = [];
      for (const r of rows) {
        const em = emMap[r.status] ?? "•";
        orderSummaries.push(
          `${em} <code>${r.order_id}</code> · <b>${fmtInr(Number(r.amount))}</b> (${r.quantity}k) · ${r.status}`,
        );
        kbRows.push([
          btnNeutral(
            `${em} ${r.order_id} · ${fmtInr(Number(r.amount))} (${r.quantity}k)`,
            `adm:ord:${r.order_id}`,
          ),
        ]);
      }
      lines.push(`<blockquote expandable>${orderSummaries.join("\n")}</blockquote>`);
    }

    kbRows.push([btnRed("❌ Back to Admin", "adm:home")]);
    await editOrSend(cfg.botToken, chatId, msgId, lines.join("\n"), { inline_keyboard: kbRows });
    return;
  }

  if (section === "ord" && parts[2]) {
    const orderId = parts[2];
    const rows = (await sql`
      SELECT * FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
    `) as BotOrderRow[];
    const o = rows[0];
    if (!o) {
      await editOrSend(cfg.botToken, chatId, msgId, "⚠️ Order not found.", {
        inline_keyboard: [[btnRed("❌ Back", "adm:orders:all")]],
      });
      return;
    }

    const keys = parseOrderKeys(o);
    let refStr = "Direct";
    if (o.ref_code) {
      const lk = (await sql`
        SELECT name FROM public.bot_seller_links WHERE code = ${o.ref_code} LIMIT 1
      `) as { name: string }[];
      refStr = lk[0] ? `${lk[0].name} (${o.ref_code})` : o.ref_code;
    }

    const text =
      `🧾 <b>ORDER INSPECTOR</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `<blockquote>` +
      `🆔 <b>Order ID:</b> <code>${o.order_id}</code>\n` +
      `ℹ️ <b>Status:</b> <b>${esc(o.status).toUpperCase()}</b>\n` +
      `👤 <b>User:</b> <code>${o.user_id}</code> (@${esc(o.username || "none")})\n` +
      `📦 <b>Quantity:</b> ${o.quantity} (${o.order_type})\n` +
      `💳 <b>Amount:</b> <b>${fmtInr(Number(o.amount))}</b>\n` +
      `🔗 <b>Source:</b> ${esc(refStr)}\n` +
      `🏷️ <b>Txn ID:</b> <code>${esc(o.txn_id || "—")}</code>\n` +
      `🔑 <b>Keys Generated:</b> ${keys.length}/${o.quantity}\n` +
      `🕒 <b>Created:</b> ${fmtDate(o.created_at)}\n` +
      `✅ <b>Paid At:</b> ${fmtDate(o.paid_at)}` +
      `</blockquote>`;

    const kbRows: InlineButton[][] = [];
    if (o.status === "pending" || o.status === "expired" || o.status === "cancelled") {
      kbRows.push([
        btnBlue("✅ Approve & Deliver", `adm:approve:${orderId}`),
        btnNeutral("🔍 Gateway Check", `adm:gw:${orderId}`),
      ]);
    } else if (o.status === "delivery_failed") {
      kbRows.push([btnBlue("🔁 Retry Key Delivery", `adm:retry:${orderId}`)]);
    } else if (o.status === "paid" && keys.length > 0) {
      kbRows.push([btnBlue("📄 Download Keys File", `dl:${orderId}`)]);
    }
    kbRows.push([btnRed("❌ Back to Orders", "adm:orders:all")]);
    await editOrSend(cfg.botToken, chatId, msgId, text, { inline_keyboard: kbRows });
    return;
  }

  if (section === "approve" && parts[2]) {
    const orderId = parts[2];
    const rows = (await sql`
      SELECT * FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
    `) as BotOrderRow[];
    const order = rows[0];
    if (!order) {
      await editOrSend(cfg.botToken, chatId, msgId, "⚠️ Order not found.");
      return;
    }
    if (order.status === "paid") {
      await editOrSend(
        cfg.botToken,
        chatId,
        msgId,
        `✅ Order <code>${orderId}</code> is already delivered.`,
        { inline_keyboard: [[btnRed("❌ Back", `adm:ord:${orderId}`)]] },
      );
      return;
    }
    await sql`UPDATE public.bot_orders SET status = 'pending' WHERE order_id = ${orderId}`;
    const refreshed = (await sql`
      SELECT * FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
    `) as BotOrderRow[];
    const ok = await deliverOrder(sql, cfg, refreshed[0]!, null, `manual by ${userId}`);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      ok
        ? `✅ Order <code>${orderId}</code> manually approved &amp; delivered!`
        : `⚠️ Order <code>${orderId}</code> key delivery failed.`,
      { inline_keyboard: [[btnRed("❌ Back to Order", `adm:ord:${orderId}`)]] },
    );
    return;
  }

  if (section === "retry" && parts[2]) {
    const orderId = parts[2];
    const rows = (await sql`
      SELECT * FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
    `) as BotOrderRow[];
    const order = rows[0];
    if (!order) {
      await editOrSend(cfg.botToken, chatId, msgId, "⚠️ Order not found.");
      return;
    }
    const ok = await deliverOrder(sql, cfg, order, order.txn_id, `retry by ${userId}`, true);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      ok
        ? `✅ Order <code>${orderId}</code> keys delivered successfully!`
        : `❌ Retry failed for <code>${orderId}</code>.`,
      { inline_keyboard: [[btnRed("❌ Back to Order", `adm:ord:${orderId}`)]] },
    );
    return;
  }

  if ((section === "gw" || section === "paytm" || section === "payu" || section === "cf") && parts[2]) {
    const orderId = parts[2];
    const rows = (await sql`
      SELECT amount FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
    `) as { amount: string }[];
    const expected = rows[0] ? Number(rows[0].amount) : cfg.singlePrice;
    const st = await fetchGatewayOrderStatus(toGatewayConfig(cfg), orderId, expected);
    const masked = cfg.gatewayApiKey ? st.raw.split(cfg.gatewayApiKey).join("***KEY***") : st.raw;
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `🔍 <b>GATEWAY STATUS CHECK</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>` +
        `🧾 <b>Order:</b> <code>${orderId}</code>\n` +
        `📡 <b>Status:</b> <b>${esc(st.status)}</b> · Paid: <b>${st.paid}</b>${st.underpaid ? ` (⚠️ Underpaid: ${fmtInr(st.paidAmount)})` : ""}\n` +
        `💳 <b>Expected:</b> ${fmtInr(expected)} · <b>Received:</b> ${fmtInr(st.paidAmount)}\n` +
        `🏷️ <b>UTR / Txn:</b> <code>${esc(st.txnId || "—")}</code>` +
        (st.payer ? `\n👤 <b>Payer:</b> ${esc(st.payer)}` : "") +
        `</blockquote>\n\n` +
        `<blockquote expandable><pre>${esc(masked.slice(0, 2200))}</pre></blockquote>`,
      { inline_keyboard: [[btnRed("❌ Back to Order", `adm:ord:${orderId}`)]] },
    );
    return;
  }

  // ---------- LIVE PRICING (SYNCED WITH WEBSITE & BOT) ----------
  if (section === "pricing") {
    const liveCfg = await getEffectiveBotConfig(sql);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `💳 <b>KEY PRICING MANAGER</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>` +
        `⚡ <b>Single Key Price:</b> <b>${fmtInr(liveCfg.singlePrice)}</b>\n` +
        `💎 <b>Bulk Key Price:</b> <b>${fmtInr(liveCfg.bulkPrice)} / key</b> <i>(Save ${savePct(liveCfg)}%)</i>\n` +
        `📦 <b>Bulk Min Order:</b> ${liveCfg.bulkMin} keys (${fmtInr(liveCfg.bulkMin * liveCfg.bulkPrice)})` +
        `</blockquote>\n\n` +
        `<i>Any price update here syncs instantly across both the Website and this Telegram Bot.</i>`,
      {
        inline_keyboard: [
          [
            btnBlue(`⚡ Edit Single (${fmtInr(liveCfg.singlePrice)})`, "adm:price_single"),
            btnBlue(`💎 Edit Bulk (${fmtInr(liveCfg.bulkPrice)})`, "adm:price_bulk"),
          ],
          [btnRed("❌ Back to Admin", "adm:home")],
        ],
      },
    );
    return;
  }

  if (section === "price_single") {
    await setBotUserState(sql, userId, "admin_price_single", null);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `⚡ <b>UPDATE SINGLE KEY PRICE</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `Current Single Price: <b>${fmtInr(cfg.singlePrice)}</b>\n\n` +
        `<blockquote>Send the new Single Key price in ₹ (numbers only, e.g. <code>99</code> or <code>149</code>):</blockquote>`,
      { inline_keyboard: [[btnRed("❌ Cancel", "adm:pricing")]] },
    );
    return;
  }

  if (section === "price_bulk") {
    await setBotUserState(sql, userId, "admin_price_bulk", null);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `💎 <b>UPDATE BULK KEY PRICE</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `Current Bulk Price: <b>${fmtInr(cfg.bulkPrice)} / key</b>\n\n` +
        `<blockquote>Send the new Bulk price per key in ₹ (numbers only, e.g. <code>49</code> or <code>59</code>):</blockquote>`,
      { inline_keyboard: [[btnRed("❌ Cancel", "adm:pricing")]] },
    );
    return;
  }

  // ---------- SYSTEM HEALTH ----------
  if (section === "health") {
    const wh = await tgApi<{ url?: string; pending_update_count?: number }>(
      cfg.botToken,
      "getWebhookInfo",
    );
    const whUrl = wh.ok && wh.result?.url ? wh.result.url : "Long-Polling (Active)";
    const pendingCnt = wh.ok ? (wh.result?.pending_update_count ?? 0) : 0;

    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `⚙️ <b>SYSTEM HEALTH &amp; CONFIG</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>` +
        `💾 <b>Database:</b> ✅ Neon PostgreSQL (Direct Key Sync)\n` +
        `📡 <b>Webhook:</b> <code>${esc(whUrl)}</code>\n` +
        `📥 <b>Pending Updates:</b> ${pendingCnt}\n` +
        `💳 <b>Gateway:</b> AutoQR UPI Gateway (${cfg.gatewayPrefillAmount ? "Auto Amount" : "Manual Amount"})\n` +
        `🔗 <b>Gateway URL:</b> <code>${esc(cfg.gatewayApiUrl)}</code>\n` +
        `🔑 <b>API Key:</b> <code>${esc(cfg.gatewayApiKey ? `${cfg.gatewayApiKey.slice(0, 8)}••••${cfg.gatewayApiKey.slice(-4)}` : "Not Set")}</code>\n` +
        `⏳ <b>QR Expiry:</b> ${cfg.orderTimeoutMin}m · <b>Auto-Poll:</b> every ${cfg.pollIntervalSec}s\n` +
        `🛡️ <b>Anti-Spam:</b> 1 Active QR · ${cfg.orderCooldownSec}s QR CD · ${cfg.checkCooldownSec}s Check CD\n` +
        `📣 <b>Logs Group:</b> ${cfg.logsGroupId ? `${esc(cfg.logsGroupTitle || "Set")} (<code>${esc(cfg.logsGroupId)}</code>${cfg.logsTopicId ? ` · Topic ${cfg.logsTopicId}` : ""})` : "Not Set (Owner/Sudo DMs)"}\n` +
        `👮 <b>Admins:</b> ${cfg.ownerIds.size} Owner · ${cfg.sudoIds.size} Sudo\n` +
        `⚡ <b>Single Price:</b> ${fmtInr(cfg.singlePrice)}\n` +
        `💎 <b>Bulk Price:</b> ${fmtInr(cfg.bulkPrice)} (Min ${cfg.bulkMin} · Max ${cfg.bulkMax})\n` +
        `🛡️ <b>Key Validity:</b> ${cfg.keyDays === 0 ? "Lifetime" : `${cfg.keyDays} days`}` +
        `</blockquote>`,
      {
        inline_keyboard: [
          [btnBlue("🔄 Sweep Pending Payments", "adm:sweep"), btnBlue("📡 Test Gateway API", "adm:test_gw")],
          [btnNeutral("🔄 Refresh", "adm:health"), btnRed("❌ Back to Admin", "adm:home")],
        ],
      },
    );
    return;
  }

  if (section === "test_gw" || section === "test_paytm") {
    const res = await verifyGatewayConnection(toGatewayConfig(cfg));
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      res.ok
        ? `✅ <b>GATEWAY API CONNECTED</b>\n━━━━━━━━━━━━━━━━━━━━\n\n` +
            `<blockquote>` +
            `• <b>Endpoint:</b> <code>${esc(res.endpointUsed)}</code>\n` +
            `• <b>Result:</b> ${esc(res.detail)}` +
            `</blockquote>`
        : `❌ <b>GATEWAY API CHECK FAILED</b>\n━━━━━━━━━━━━━━━━━━━━\n\n` +
            `<blockquote>` +
            `• <b>Endpoint:</b> <code>${esc(res.endpointUsed || "—")}</code>\n` +
            `• <b>Error:</b> ${esc(res.detail)}` +
            `</blockquote>`,
      { inline_keyboard: [[btnRed("❌ Back to System Health", "adm:health")]] },
    );
    return;
  }

  if (section === "sweep") {
    const res = await pollPendingBotOrders(true);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `🔄 <b>PAYMENT SWEEP COMPLETE</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>` +
        `🔍 <b>Checked:</b> ${res.checked}\n` +
        `✅ <b>Delivered:</b> ${res.delivered}\n` +
        `⌛ <b>Expired:</b> ${res.expired}` +
        `</blockquote>`,
      {
        inline_keyboard: [[btnRed("❌ Back to System Health", "adm:health")]],
      },
    );
    return;
  }

  if (section === "videos") {
    const [buyRef, andRef, iosRef] = await Promise.all([
      getVideoRef(sql, "how_to_buy"),
      getVideoRef(sql, "after_key_android"),
      getVideoRef(sql, "after_key_ios"),
    ]);

    const fmtRef = (ref: string) => {
      const p = parseVideoRef(ref);
      if (!p) return "⏳ Not Set Yet";
      if (p.kind === "channel_post") return `✅ <code>${esc(p.raw)}</code>`;
      return "✅ Saved Video (file_id)";
    };

    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `▶️ <b>TUTORIAL VIDEOS MANAGER</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>` +
        `▶️ <b>How to Buy (/start):</b>\n${fmtRef(buyRef)}\n\n` +
        `🤖 <b>After Key (Android):</b>\n${fmtRef(andRef)}\n\n` +
        `📱 <b>After Key (iOS):</b>\n${fmtRef(iosRef)}` +
        `</blockquote>\n\n` +
        `<i>Make sure this bot is added as Admin in your database channel so videos copy cleanly.</i>\n` +
        `Tap a button below to update any video with a channel link or direct video:`,
      {
        inline_keyboard: [
          [btnBlue("▶️ Update How to Buy", "adm:vid_set:how_to_buy")],
          [btnBlue("🤖 Update Android Video", "adm:vid_set:after_key_android")],
          [btnBlue("📱 Set / Update iOS Video", "adm:vid_set:after_key_ios")],
          [btnNeutral("▶️ Test / Preview Videos", "adm:vid_test")],
          [btnRed("❌ Back to Admin", "adm:home")],
        ],
      },
    );
    return;
  }

  if (section === "vid_set") {
    const rawSlot = parts[2] ?? "";
    if (
      rawSlot !== "how_to_buy" &&
      rawSlot !== "after_key_android" &&
      rawSlot !== "after_key_ios"
    ) {
      return;
    }
    const meta = VIDEO_SLOTS[rawSlot];
    await setBotUserState(sql, userId, `admin_video_${rawSlot}`, null);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `▶️ <b>UPDATE VIDEO — ${esc(meta.label).toUpperCase()}</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>Send either:\n` +
        `1. A Telegram channel post link (e.g. <code>https://t.me/filesdatabasehaibkl/4</code>)\n` +
        `2. Or send/forward the MP4 video directly here.\n\n` +
        `It goes live instantly for all users!</blockquote>`,
      { inline_keyboard: [[btnRed("❌ Cancel", "adm:videos")]] },
    );
    return;
  }

  if (section === "vid_test") {
    const buyOk = await sendTutorialVideo(
      sql,
      cfg.botToken,
      chatId,
      "how_to_buy",
      `▶️ <b>PREVIEW: How to Buy (/start Video)</b>`,
    );
    const { androidSent } = await sendAfterKeySetupVideos(sql, cfg.botToken, chatId, cfg.websiteUrl);
    if (!buyOk || !androidSent) {
      await sendText(
        cfg.botToken,
        chatId,
        `⚠️ <b>Could not copy one or more videos from channel.</b>\n\n` +
          `<blockquote>Add this bot as an <b>Admin</b> in <code>@filesdatabasehaibkl</code> and try Preview again.</blockquote>`,
        { inline_keyboard: [[btnRed("❌ Back to Tutorial Videos", "adm:videos")]] },
      );
    }
    return;
  }

  if (section === "settings") {
    const liveCfg = await getEffectiveBotConfig(sql);
    await renderLogsAndSudoSettings(cfg.botToken, chatId, msgId, userId, liveCfg);
    return;
  }

  if (section === "set_logs") {
    await setBotUserState(sql, userId, "admin_set_logs_group", null);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `📣 <b>SET PAYMENT LOGS GROUP</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>` +
        `<b>Option 1 (Fastest — Recommended):</b>\n` +
        `1. Add this bot to your Logs Group (give Send Messages permission / Admin).\n` +
        `2. Type <code>/setlog</code> directly inside that group (or inside a specific Forum Topic!).\n\n` +
        `<b>Option 2 (Paste Chat ID Here):</b>\n` +
        `Send the group Chat ID right here:\n` +
        `• Normal group/supergroup: <code>-1001234567890</code>\n` +
        `• Specific Forum Topic: <code>-1001234567890/12</code>\n` +
        `• Or forward any message from that group/channel here.` +
        `</blockquote>`,
      { inline_keyboard: [[btnRed("❌ Cancel", "adm:settings")]] },
    );
    return;
  }

  if (section === "toggle_logs_dm") {
    const liveCfg = await getEffectiveBotConfig(sql);
    const nextVal = !liveCfg.logsAlsoDm;
    await saveAppSetting(sql, "bot_logs_also_dm", nextVal ? "true" : "false");
    const updatedCfg = await getEffectiveBotConfig(sql);
    await renderLogsAndSudoSettings(cfg.botToken, chatId, msgId, userId, updatedCfg);
    return;
  }

  if (section === "clear_logs") {
    await clearLogsGroupConfig(sql);
    const updatedCfg = await getEffectiveBotConfig(sql);
    await renderLogsAndSudoSettings(cfg.botToken, chatId, msgId, userId, updatedCfg);
    return;
  }

  if (section === "test_logs") {
    const liveCfg = await getEffectiveBotConfig(sql);
    if (!liveCfg.logsGroupId) {
      await editOrSend(
        cfg.botToken,
        chatId,
        msgId,
        "⚠️ No Logs Group is configured yet. Tap <b>📣 Set Logs Group</b> or send <code>/setlog</code> inside your group.",
        { inline_keyboard: [[btnRed("❌ Back to Settings", "adm:settings")]] },
      );
      return;
    }
    const testSent = await sendText(
      cfg.botToken,
      liveCfg.logsGroupId,
      `✅ <b>LOGS GROUP CONNECTED</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<blockquote>` +
        `📣 Payment success, underpayment, and critical alerts will arrive here automatically.\n` +
        `👤 <b>Tested by:</b> <code>${userId}</code>` +
        `</blockquote>`,
      undefined,
      undefined,
      liveCfg.logsTopicId,
    );
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      testSent
        ? `✅ <b>Test Log Sent Successfully!</b>\n\nCheck <b>${esc(liveCfg.logsGroupTitle || liveCfg.logsGroupId)}</b> to confirm.`
        : `❌ <b>Failed to Send to Logs Group</b>\n\n` +
            `<blockquote>Could not deliver to <code>${esc(liveCfg.logsGroupId)}</code>. Make sure the bot is still in the group and has <b>Send Messages</b> permission (or re-run <code>/setlog</code> inside the group).</blockquote>`,
      { inline_keyboard: [[btnRed("❌ Back to Settings", "adm:settings")]] },
    );
    return;
  }

  if (section === "sudo") {
    const liveCfg = await getEffectiveBotConfig(sql);
    await renderSudoManager(cfg.botToken, chatId, msgId, userId, liveCfg);
    return;
  }

  if (section === "sudo_add") {
    if (!isOwnerUser(userId, cfg)) {
      await editOrSend(cfg.botToken, chatId, msgId, "⛔ Only the bot Owner can add Sudo admins.", {
        inline_keyboard: [[btnRed("❌ Back", "adm:sudo")]],
      });
      return;
    }
    await setBotUserState(sql, userId, "admin_sudo_add", null);
    await editOrSend(
      cfg.botToken,
      chatId,
      msgId,
      `➕ <b>ADD SUDO ADMIN</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>Send the numeric Telegram <b>User ID</b> of the person you want to grant Sudo access (e.g. <code>6831941531</code>).\n\n` +
        `Sudo admins can open <code>/admin</code>, inspect orders, and set the Logs Group.</blockquote>`,
      { inline_keyboard: [[btnRed("❌ Cancel", "adm:sudo")]] },
    );
    return;
  }

  if (section === "sudo_del" && parts[2]) {
    if (!isOwnerUser(userId, cfg)) {
      await editOrSend(cfg.botToken, chatId, msgId, "⛔ Only the bot Owner can remove Sudo admins.", {
        inline_keyboard: [[btnRed("❌ Back", "adm:sudo")]],
      });
      return;
    }
    const targetId = parts[2].trim();
    const liveCfg = await getEffectiveBotConfig(sql);
    liveCfg.sudoIds.delete(targetId);
    await saveSudoIds(sql, liveCfg.sudoIds);
    const updatedCfg = await getEffectiveBotConfig(sql);
    await renderSudoManager(cfg.botToken, chatId, msgId, userId, updatedCfg);
    return;
  }
}

async function renderLogsAndSudoSettings(
  botToken: string,
  chatId: number | string,
  msgId: number | undefined,
  viewerUserId: number | string,
  cfg: BotConfig,
): Promise<void> {
  const groupStatus = cfg.logsGroupId
    ? `✅ <b>${esc(cfg.logsGroupTitle || "Configured Group")}</b>\n` +
      `🆔 <b>Chat ID:</b> <code>${esc(cfg.logsGroupId)}</code>` +
      (cfg.logsTopicId ? ` · <b>Topic:</b> <code>${cfg.logsTopicId}</code>` : "")
    : `⏳ <b>Not Set</b> <i>(Alerts currently go to Owner/Sudo DMs)</i>`;

  const modeLabel = cfg.logsGroupId
    ? cfg.logsAlsoDm
      ? "Logs Group + Owner/Sudo DMs"
      : "Logs Group Only (Clean DMs)"
    : "Owner/Sudo DMs (Fallback)";

  const ownerList = Array.from(cfg.ownerIds).map((id) => `<code>${id}</code>`).join(", ") || "—";
  const sudoList =
    cfg.sudoIds.size > 0
      ? Array.from(cfg.sudoIds).map((id) => `<code>${id}</code>`).join(", ")
      : "None";

  const kbRows: InlineButton[][] = [
    [btnBlue("📣 Set Logs Group", "adm:set_logs")],
  ];

  if (cfg.logsGroupId) {
    kbRows.push([
      btnNeutral("▶️ Send Test Log", "adm:test_logs"),
      btnNeutral(
        cfg.logsAlsoDm ? "🔔 Mode: Group + DMs" : "🔕 Mode: Group Only",
        "adm:toggle_logs_dm",
      ),
    ]);
    kbRows.push([btnRed("🗑️ Clear Logs Group", "adm:clear_logs")]);
  }

  kbRows.push([
    btnBlue(
      isOwnerUser(viewerUserId, cfg)
        ? `👮 Manage Sudo Admins (${cfg.sudoIds.size})`
        : `👮 View Sudo Admins (${cfg.sudoIds.size})`,
      "adm:sudo",
    ),
  ]);
  kbRows.push([btnRed("❌ Back to Admin", "adm:home")]);

  await editOrSend(
    botToken,
    chatId,
    msgId,
    `📣 <b>LOGS GROUP &amp; SUDO SETTINGS</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `<blockquote>` +
      `📣 <b>Logs Group:</b> ${groupStatus}\n` +
      `🔔 <b>Alert Delivery:</b> ${modeLabel}\n` +
      `👑 <b>Owner(s):</b> ${ownerList}\n` +
      `👮 <b>Sudo Admins:</b> ${sudoList}` +
      `</blockquote>\n\n` +
      `<i>Tip: Owner or Sudo can also add this bot to any group and type <code>/setlog</code> there!</i>`,
    { inline_keyboard: kbRows },
  );
}

async function renderSudoManager(
  botToken: string,
  chatId: number | string,
  msgId: number | undefined,
  viewerUserId: number | string,
  cfg: BotConfig,
): Promise<void> {
  const isOwner = isOwnerUser(viewerUserId, cfg);
  const ownerList = Array.from(cfg.ownerIds).map((id) => `• <code>${id}</code> (Owner)`).join("\n");
  const sudoArr = Array.from(cfg.sudoIds);
  const sudoList =
    sudoArr.length > 0
      ? sudoArr.map((id) => `• <code>${id}</code> (Sudo)`).join("\n")
      : "• <i>No Sudo admins added yet.</i>";

  const kbRows: InlineButton[][] = [];
  if (isOwner) {
    kbRows.push([btnBlue("➕ Add Sudo Admin", "adm:sudo_add")]);
    for (const sid of sudoArr) {
      kbRows.push([btnRed(`🗑️ Remove Sudo ${sid}`, `adm:sudo_del:${sid}`)]);
    }
  }
  kbRows.push([btnRed("❌ Back to Logs & Sudo Settings", "adm:settings")]);

  await editOrSend(
    botToken,
    chatId,
    msgId,
    `👮 <b>SUDO ADMINS MANAGER</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━\n\n` +
      `<blockquote>` +
      `${ownerList}\n` +
      `${sudoList}` +
      `</blockquote>\n\n` +
      `<i>Sudo admins can access <code>/admin</code>, check/approve orders, and configure the Logs Group. Only Owners can add/remove Sudo admins.</i>`,
    { inline_keyboard: kbRows },
  );
}

async function sendOrderInspectorById(
  sql: NeonQueryFunction<false, false>,
  cfg: BotConfig,
  chatId: number | string,
  orderId: string,
): Promise<void> {
  const rows = (await sql`
    SELECT * FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
  `) as BotOrderRow[];
  const o = rows[0];
  if (!o) {
    await sendText(cfg.botToken, chatId, "⚠️ Order not found.", {
      inline_keyboard: [[btnRed("❌ Back to Orders", "adm:orders:all")]],
    });
    return;
  }

  const keys = parseOrderKeys(o);
  let refStr = "Direct";
  if (o.ref_code) {
    const lk = (await sql`
      SELECT name FROM public.bot_seller_links WHERE code = ${o.ref_code} LIMIT 1
    `) as { name: string }[];
    refStr = lk[0] ? `${lk[0].name} (${o.ref_code})` : o.ref_code;
  }

  const text =
    `🧾 <b>ORDER INSPECTOR</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `<blockquote>` +
    `🆔 <b>Order ID:</b> <code>${o.order_id}</code>\n` +
    `ℹ️ <b>Status:</b> <b>${esc(o.status).toUpperCase()}</b>\n` +
    `👤 <b>User:</b> <code>${o.user_id}</code> (@${esc(o.username || "none")})\n` +
    `📦 <b>Quantity:</b> ${o.quantity} (${o.order_type})\n` +
    `💳 <b>Amount:</b> <b>${fmtInr(Number(o.amount))}</b>\n` +
    `🔗 <b>Source:</b> ${esc(refStr)}\n` +
    `🏷️ <b>Txn ID:</b> <code>${esc(o.txn_id || "—")}</code>\n` +
    `🔑 <b>Keys Generated:</b> ${keys.length}/${o.quantity}\n` +
    `🕒 <b>Created:</b> ${fmtDate(o.created_at)}\n` +
    `✅ <b>Paid At:</b> ${fmtDate(o.paid_at)}` +
    `</blockquote>`;

  const kbRows: InlineButton[][] = [];
  if (o.status !== "paid") {
    kbRows.push([
      btnBlue("✅ Approve & Deliver", `adm:approve:${orderId}`),
      btnNeutral("🔍 Gateway Check", `adm:gw:${orderId}`),
    ]);
  }
  if (o.status === "delivery_failed") {
    kbRows.push([btnBlue("🔁 Retry Key Delivery", `adm:retry:${orderId}`)]);
  }
  if (o.status === "paid" && keys.length > 0) {
    kbRows.push([btnBlue("📄 Download Keys File", `dl:${orderId}`)]);
  }
  kbRows.push([btnRed("❌ Back to Orders", "adm:orders:all")]);

  await sendText(cfg.botToken, chatId, text, { inline_keyboard: kbRows });
}

// ============================================================================
// Main Telegram Update Router (invoked by POST /api/telegram/webhook)
// ============================================================================
export async function processTelegramUpdate(update: TelegramUpdate): Promise<void> {
  const baseCfg = getBotConfig();
  if (!baseCfg.botToken) return;

  const sql = await ensureNeonSchema();
  const cfg = await getEffectiveBotConfig(sql);

  // ---------------- CALLBACK QUERIES ----------------
  if (update.callback_query) {
    const q = update.callback_query;
    const data = q.data ?? "";
    const user = q.from;
    const chatId = q.message?.chat.id ?? user.id;
    const isMediaMessage = Boolean(
      q.message?.video || q.message?.document || q.message?.photo || q.message?.animation,
    );
    // Never overwrite delivered Access Key messages (including older ones already in user chats!)
    const rawMsgText = q.message?.text ?? "";
    const isProtectedKeyMsg =
      rawMsgText.includes("Your Access Key") ||
      rawMsgText.includes("Access Keys") && rawMsgText.includes("HOW TO ACTIVATE") ||
      rawMsgText.includes("PAYMENT CONFIRMED!") ||
      rawMsgText.includes("BULK ORDER DELIVERED!");
    const msgId = isMediaMessage || isProtectedKeyMsg ? undefined : q.message?.message_id;

    await upsertBotUser(sql, user);

    if (data.startsWith("adm:")) {
      await handleAdminCallback(sql, cfg, q);
      return;
    }

    // Per-user button flood debounce (ignores rapid mashing < 650ms on non-admin taps)
    if (!isAdminUser(user.id, cfg)) {
      const cbUid = String(user.id);
      const cbNow = Date.now();
      const prevCb = userLastCbAtMap.get(cbUid) ?? 0;
      if (cbNow - prevCb < CALLBACK_DEBOUNCE_MS) {
        await answerCb(cfg.botToken, q.id);
        return;
      }
      userLastCbAtMap.set(cbUid, cbNow);
    }

    await setBotUserState(sql, user.id, null, null);

    if (data.startsWith("menu:")) {
      const action = data.slice(5);
      await answerCb(cfg.botToken, q.id);

      if (action === "close") {
        // Closes temporary Buy menu opened from a Key message, returning user right back to their untouched key!
        await deleteMsg(cfg.botToken, chatId, q.message?.message_id);
        return;
      }

      if (action === "home_new") {
        const supportUrl = await getSupportUrl(sql, cfg);
        await sendText(
          cfg.botToken,
          chatId,
          welcomeText(user.first_name, cfg),
          mainMenuKb(user.id, cfg, supportUrl),
        );
        return;
      }

      if (action === "home") {
        const supportUrl = await getSupportUrl(sql, cfg);
        await editOrSend(
          cfg.botToken,
          chatId,
          msgId,
          welcomeText(user.first_name, cfg),
          mainMenuKb(user.id, cfg, supportUrl),
        );
        return;
      }

      if (action === "buy_from_key") {
        const { text, kb } = buyChoiceUi(cfg, true);
        await sendText(cfg.botToken, chatId, text, kb);
        return;
      }

      if (action === "buy_k") {
        const { text, kb } = buyChoiceUi(cfg, true);
        await editOrSend(cfg.botToken, chatId, msgId, text, kb);
        return;
      }

      if (action === "buy") {
        const { text, kb } = buyChoiceUi(cfg, isProtectedKeyMsg);
        await editOrSend(cfg.botToken, chatId, msgId, text, kb);
        return;
      }

      if (action === "guide") {
        const supportUrl = await getSupportUrl(sql, cfg);
        const { text, kb } = guideArticleUi(cfg, supportUrl);
        await editOrSend(cfg.botToken, chatId, msgId, text, kb);
        return;
      }

      if (action === "vid_buy") {
        const sent = await sendTutorialVideo(
          sql,
          cfg.botToken,
          chatId,
          "how_to_buy",
          `▶️ <b>How to Buy &amp; Unlock</b>\nWatch this quick guide to get started.`,
          { inline_keyboard: [[btnGreen("🛍️ Buy Keys Now", "menu:buy")]] },
        );
        if (!sent) {
          await sendText(cfg.botToken, chatId, "⚠️ How to Buy video is currently unavailable.");
        }
        return;
      }

      if (action === "vid_android") {
        const openSiteKb: InlineKeyboard = {
          inline_keyboard: [[btnUrl("🌐 Open Website", cfg.websiteUrl, "primary")]],
        };
        const sent = await sendTutorialVideo(
          sql,
          cfg.botToken,
          chatId,
          "after_key_android",
          afterKeyAndroidCaption(cfg.websiteUrl),
          openSiteKb,
        );
        if (!sent) {
          await sendText(
            cfg.botToken,
            chatId,
            `${afterKeyAndroidCaption(cfg.websiteUrl)}\n\n<i>⚠️ Android tutorial video is temporarily unavailable — follow the quick steps above.</i>`,
            openSiteKb,
          );
        }
        return;
      }

      if (action === "vid_ios") {
        const openSiteKb: InlineKeyboard = {
          inline_keyboard: [[btnUrl("🌐 Open Website", cfg.websiteUrl, "primary")]],
        };
        const sent = await sendTutorialVideo(
          sql,
          cfg.botToken,
          chatId,
          "after_key_ios",
          afterKeyIosCaption(cfg.websiteUrl),
          openSiteKb,
        );
        if (!sent) {
          await sendText(
            cfg.botToken,
            chatId,
            `${afterKeyIosCaption(cfg.websiteUrl)}\n\n<i>⏳ iOS setup video is coming soon — you can already use the Safari steps above!</i>`,
            openSiteKb,
          );
        }
        return;
      }

      if (action === "bulk" || action === "bulk_k") {
        const { text, kb } = bulkMenuUi(cfg, action === "bulk_k");
        await editOrSend(cfg.botToken, chatId, msgId, text, kb);
        return;
      }

      if (action === "bulk_custom" || action === "bulk_custom_k") {
        const backAction = action === "bulk_custom_k" ? "menu:bulk_k" : "menu:bulk";
        await setBotUserState(sql, user.id, "bulk_custom_qty", null);
        await editOrSend(
          cfg.botToken,
          chatId,
          msgId,
          `🔢 <b>Custom Quantity</b>\n\n` +
            `Send number of keys (<b>${cfg.bulkMin}–${cfg.bulkMax}</b>) · Rate: <b>${fmtInr(cfg.bulkPrice)}/key</b>`,
          { inline_keyboard: [[btnRed("❌ Cancel", backAction)]] },
        );
        return;
      }

      if (action === "orders") {
        const rows = (await sql`
          SELECT * FROM public.bot_orders
          WHERE user_id = ${String(user.id)}::bigint AND status = 'paid'
          ORDER BY paid_at DESC
          LIMIT 8
        `) as BotOrderRow[];

        if (rows.length === 0) {
          await editOrSend(
            cfg.botToken,
            chatId,
            msgId,
            `🔑 <b>My Orders</b>\n\nNo orders yet. Tap <b>Buy Keys</b> to get started.`,
            {
              inline_keyboard: [
                [btnGreen("🛍️ Buy Keys", "menu:buy")],
                [btnRed("❌ Back", "menu:home")],
              ],
            },
          );
          return;
        }

        const orderEntries: string[] = [];
        const kbRows: InlineButton[][] = [];
        for (const r of rows) {
          const keys = parseOrderKeys(r);
          if (r.quantity === 1 && keys[0]) {
            orderEntries.push(
              `• <code>${r.order_id}</code> · <b>${fmtInr(Number(r.amount))}</b>\n` +
                `  🔑 <code>${esc(keys[0])}</code>\n` +
                `  <i>${fmtDate(r.paid_at)}</i>`,
            );
          } else {
            orderEntries.push(
              `• <code>${r.order_id}</code> · <b>${r.quantity} Bulk Keys</b> · <b>${fmtInr(Number(r.amount))}</b>\n` +
                `  <i>${fmtDate(r.paid_at)}</i>`,
            );
            kbRows.push([
              btnBlue(
                `📄 Download ${r.quantity} Keys (${r.order_id.slice(-4)})`,
                `dl:${r.order_id}`,
              ),
            ]);
          }
        }
        const siteHost = formatWebsiteHost(cfg.websiteUrl);
        kbRows.push([btnUrl("🌐 Open Website", cfg.websiteUrl, "primary")]);
        kbRows.push([
          btnGreen("🤖 Android Video", "menu:vid_android"),
          btnBlue("📱 iOS Video", "menu:vid_ios"),
        ]);
        kbRows.push([btnRed("❌ Back", "menu:home")]);

        const body =
          rows.length > 2
            ? `<blockquote expandable>${orderEntries.join("\n\n")}</blockquote>`
            : `<blockquote>${orderEntries.join("\n\n")}</blockquote>`;

        await editOrSend(
          cfg.botToken,
          chatId,
          msgId,
          `🔑 <b>My Orders (${rows.length})</b>\n🌐 <a href="${esc(cfg.websiteUrl)}">${esc(siteHost)}</a>\n\n${body}`,
          { inline_keyboard: kbRows },
        );
        return;
      }
      return;
    }

    if (data.startsWith("buy:")) {
      const qty = Math.max(1, Number(data.slice(4)) || 1);
      await sendPaymentQr(sql, cfg, user, qty, q.id);
      return;
    }

    if (data.startsWith("dl:")) {
      const orderId = data.slice(3);
      const rows = (await sql`
        SELECT * FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
      `) as BotOrderRow[];
      const order = rows[0];
      if (!order || order.status !== "paid") {
        await answerCb(cfg.botToken, q.id, "Order not found.", true);
        return;
      }
      if (order.user_id !== String(user.id) && !isAdminUser(user.id, cfg)) {
        await answerCb(cfg.botToken, q.id, "Access denied.", true);
        return;
      }
      const keys = parseOrderKeys(order);
      if (keys.length === 0) {
        await answerCb(cfg.botToken, q.id, "No keys stored for this order.", true);
        return;
      }
      await answerCb(cfg.botToken, q.id, "📄 Sending key file...");
      const siteHost = formatWebsiteHost(cfg.websiteUrl);
      const txt =
        `${cfg.shopName} — Access Keys\n` +
        `Website: ${cfg.websiteUrl}\n` +
        `Order ID: ${orderId}\n` +
        `Quantity: ${keys.length}\n` +
        `${"=".repeat(38)}\n\n` +
        keys.join("\n") +
        "\n";
      await sendDocumentText(
        cfg.botToken,
        user.id,
        txt,
        `Keys_${orderId}.txt`,
        `🔑 <b>${keys.length} Access Keys</b> · Order <code>${orderId}</code>\n🌐 <a href="${esc(cfg.websiteUrl)}">${esc(siteHost)}</a>`,
      );
      return;
    }

    if (data.startsWith("chk:")) {
      const orderId = data.slice(4);
      const chkKey = `${user.id}:${orderId}`;
      const nowMs = Date.now();

      // Anti-spam cooldown on manual Check Payment button (stops Render API flooding!)
      if (!isAdminUser(user.id, cfg)) {
        const lastManual = userLastManualCheckMap.get(chkKey) ?? 0;
        const elapsedSec = Math.floor((nowMs - lastManual) / 1000);
        if (lastManual > 0 && elapsedSec >= 0 && elapsedSec < cfg.checkCooldownSec) {
          await answerCb(
            cfg.botToken,
            q.id,
            `⏳ Please wait ${cfg.checkCooldownSec - elapsedSec}s before checking again. Payments also verify automatically!`,
            true,
          );
          return;
        }
      }

      const rows = (await sql`
        SELECT * FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
      `) as BotOrderRow[];
      const order = rows[0];
      if (!order || order.user_id !== String(user.id)) {
        await answerCb(cfg.botToken, q.id, "Order not found.", true);
        return;
      }
      if (order.status !== "pending") {
        await answerCb(cfg.botToken, q.id, `Order status: ${order.status}`, true);
        return;
      }

      userLastManualCheckMap.set(chkKey, nowMs);
      const chk = await checkSingleOrder(sql, cfg, order, "gateway-user-check");
      if (chk.paid) {
        await answerCb(cfg.botToken, q.id, "✅ Payment verified! Delivering your key...");
      } else if (chk.underpaid) {
        await answerCb(
          cfg.botToken,
          q.id,
          `⚠️ Received ${fmtInr(chk.paidAmount)} (less than ${fmtInr(Number(order.amount))}). No key issued.`,
          true,
        );
      } else if (chk.expired) {
        await answerCb(
          cfg.botToken,
          q.id,
          "⌛ This QR has expired. Tap Generate Fresh QR to create a new one.",
          true,
        );
      } else {
        const hint = chk.respMsg ? ` (${chk.respMsg.slice(0, 80)})` : "";
        await answerCb(
          cfg.botToken,
          q.id,
          `⏳ Payment not detected yet${hint}. If you just paid the exact amount, wait 5–10 seconds and tap again.`,
          true,
        );
      }
      return;
    }

    if (data.startsWith("cancel:")) {
      const orderId = data.slice(7);
      if (activeCancelOrders.has(orderId)) {
        await answerCb(cfg.botToken, q.id, "Cancelling order...");
        return;
      }
      activeCancelOrders.add(orderId);
      try {
        const cancelled = (await sql`
          UPDATE public.bot_orders
          SET status = 'cancelled'
          WHERE order_id = ${orderId}
            AND user_id = ${String(user.id)}::bigint
            AND status = 'pending'
          RETURNING *
        `) as BotOrderRow[];
        await answerCb(
          cfg.botToken,
          q.id,
          cancelled.length > 0 ? "❌ Order cancelled" : "Order already closed",
        );
        const ord = cancelled[0];
        if (ord) {
          lastGatewayOrderCheckMap.delete(ord.order_id);
          underpaidNotifiedOrders.delete(ord.order_id);
          userLastManualCheckMap.delete(`${user.id}:${ord.order_id}`);
          await deleteMsg(cfg.botToken, ord.qr_chat_id, ord.warn_msg_id);
          await swapQrMessageWithStatusBanner(
            cfg.botToken,
            ord,
            "expired",
            buildExpiredCaption(ord, "Cancelled by User"),
            buildExpiredKb(ord),
          );
          if (msgId && String(msgId) !== String(ord.qr_msg_id ?? "")) {
            await deleteMsg(cfg.botToken, chatId, msgId);
          }
        } else {
          await deleteMsg(cfg.botToken, chatId, msgId ?? null);
        }
      } finally {
        activeCancelOrders.delete(orderId);
      }
      return;
    }

    await answerCb(cfg.botToken, q.id);
    return;
  }

  // ---------------- MESSAGES ----------------
  const msg = update.message;
  if (!msg || !msg.from) return;

  // Group / Supergroup support ONLY for Owner/Sudo `/setlog`, `/setloggroup`, and `/unsetlog` commands
  if (msg.chat.type === "group" || msg.chat.type === "supergroup") {
    const gText = (msg.text ?? "").trim();
    if (!gText.startsWith("/") || !isAdminUser(msg.from.id, cfg)) return;
    const gCmd = gText.split(/\s+/)[0]!.split("@")[0]!.toLowerCase();

    if (gCmd === "/setlog" || gCmd === "/setloggroup" || gCmd === "/setlogs") {
      const targetChatId = String(msg.chat.id);
      const targetTitle = (msg.chat.title ?? "Logs Group").trim();
      const targetTopicId =
        typeof msg.message_thread_id === "number" && msg.message_thread_id > 0
          ? msg.message_thread_id
          : null;

      await saveLogsGroupConfig(sql, targetChatId, targetTitle, targetTopicId);
      await sendText(
        cfg.botToken,
        msg.chat.id,
        `✅ <b>PAYMENT LOGS GROUP SAVED!</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `<blockquote>` +
          `📣 <b>Group:</b> ${esc(targetTitle)}\n` +
          `🆔 <b>Chat ID:</b> <code>${esc(targetChatId)}</code>` +
          (targetTopicId ? `\n🧵 <b>Topic ID:</b> <code>${targetTopicId}</code>` : "") +
          `\n👤 <b>Set by:</b> <code>${msg.from.id}</code>` +
          `</blockquote>\n\n` +
          `All payment success, underpayment, and critical alerts will now be sent here.`,
        undefined,
        undefined,
        targetTopicId,
      );
      return;
    }

    if (gCmd === "/unsetlog" || gCmd === "/unsetloggroup" || gCmd === "/clearlog") {
      await clearLogsGroupConfig(sql);
      await sendText(
        cfg.botToken,
        msg.chat.id,
        `🗑️ <b>Logs Group Cleared.</b> Payment alerts will go back to Owner &amp; Sudo DMs until a new group is set.`,
        undefined,
        undefined,
        msg.message_thread_id ?? null,
      );
      return;
    }

    return;
  }

  if (msg.chat.type !== "private") return;

  const user = msg.from;
  const text = (msg.text ?? "").trim();

  if (text.startsWith("/")) {
    const [rawCmd = "", ...args] = text.split(/\s+/);
    const cmd = rawCmd.split("@")[0]!.toLowerCase();

    if (cmd === "/start") {
      const startUid = String(user.id);
      const startNow = Date.now();
      if (!isAdminUser(user.id, cfg)) {
        const prevStart = userLastStartAtMap.get(startUid) ?? 0;
        if (startNow - prevStart < START_COOLDOWN_MS) {
          return;
        }
        userLastStartAtMap.set(startUid, startNow);
      }
      const { refCode, intent } = parseStartArg(args[0] ?? "", cfg);
      await upsertBotUser(sql, user, refCode);
      await setBotUserState(sql, user.id, null, null);

      if (intent.startsWith("adm_ord_") && isAdminUser(user.id, cfg)) {
        const targetOrderId = intent.slice(8);
        await sendOrderInspectorById(sql, cfg, user.id, targetOrderId);
        return;
      }

      if (intent === "buy_1") {
        await sendPaymentQr(sql, cfg, user, 1);
        return;
      }
      if (intent.startsWith("bulk_")) {
        const qty = Number(intent.slice(5)) || cfg.bulkMin;
        await sendPaymentQr(sql, cfg, user, qty);
        return;
      }

      const supportUrl = await getSupportUrl(sql, cfg);
      const wText = welcomeText(user.first_name, cfg);
      const wKb = mainMenuKb(user.id, cfg, supportUrl);
      const sentVideo = await sendTutorialVideo(
        sql,
        cfg.botToken,
        user.id,
        "how_to_buy",
        wText,
        wKb,
      );
      if (!sentVideo) {
        await sendText(cfg.botToken, user.id, wText, wKb);
      }
      return;
    }

    await upsertBotUser(sql, user);
    await setBotUserState(sql, user.id, null, null);

    if (cmd === "/admin" && isAdminUser(user.id, cfg)) {
      const { text: admText, kb } = await adminHomeUi(sql);
      await sendText(cfg.botToken, user.id, admText, kb);
      return;
    }

    if (cmd === "/orders" && isAdminUser(user.id, cfg)) {
      const rows = (await sql`
        SELECT * FROM public.bot_orders ORDER BY created_at DESC LIMIT 10
      `) as BotOrderRow[];
      if (rows.length === 0) {
        await sendText(cfg.botToken, user.id, "No orders yet.");
        return;
      }
      const list = rows
        .map(
          (r) =>
            `• <code>${r.order_id}</code> | ${r.status} | ${fmtInr(Number(r.amount))} (${r.quantity}k) | <code>${r.user_id}</code>`,
        )
        .join("\n");
      await sendText(
        cfg.botToken,
        user.id,
        `🧾 <b>Recent Orders:</b>\n\n<blockquote expandable>${list}</blockquote>`,
      );
      return;
    }

    if (cmd === "/approve" && isAdminUser(user.id, cfg)) {
      const orderId = (args[0] ?? "").trim();
      if (!orderId) {
        await sendText(cfg.botToken, user.id, "Usage: <code>/approve ORDER_ID</code>");
        return;
      }
      const rows = (await sql`
        SELECT * FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
      `) as BotOrderRow[];
      const order = rows[0];
      if (!order) {
        await sendText(cfg.botToken, user.id, "Order not found.");
        return;
      }
      if (order.status === "paid") {
        await sendText(cfg.botToken, user.id, "Already paid and delivered.");
        return;
      }
      await sql`UPDATE public.bot_orders SET status = 'pending' WHERE order_id = ${orderId}`;
      const refreshed = (await sql`
        SELECT * FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
      `) as BotOrderRow[];
      const ok = await deliverOrder(sql, cfg, refreshed[0]!, null, `manual by ${user.id}`);
      await sendText(cfg.botToken, user.id, ok ? "✅ Delivered." : "❌ Key delivery failed.");
      return;
    }

    if (cmd === "/check" && isAdminUser(user.id, cfg)) {
      const orderId = (args[0] ?? "").trim();
      if (!orderId) {
        await sendText(cfg.botToken, user.id, "Usage: <code>/check ORDER_ID</code>");
        return;
      }
      const rows = (await sql`
        SELECT amount FROM public.bot_orders WHERE order_id = ${orderId} LIMIT 1
      `) as { amount: string }[];
      const expected = rows[0] ? Number(rows[0].amount) : cfg.singlePrice;
      const st = await fetchGatewayOrderStatus(toGatewayConfig(cfg), orderId, expected);
      const masked = cfg.gatewayApiKey ? st.raw.split(cfg.gatewayApiKey).join("***KEY***") : st.raw;
      await sendText(
        cfg.botToken,
        user.id,
        `status=${esc(st.status)} paid=${st.paid} amount=${st.paidAmount}/${expected} txn=${esc(st.txnId ?? "none")}\n\n<blockquote expandable><pre>${esc(masked.slice(0, 3000))}</pre></blockquote>`,
      );
      return;
    }

    return;
  }

  // Interactive non-command input (custom bulk qty, seller link name, broadcast message)
  const uRow = await upsertBotUser(sql, user);
  const state = uRow.pending_state;
  if (!state) return;

  if (state === "bulk_custom_qty") {
    if (!/^\d+$/.test(text)) {
      await sendText(
        cfg.botToken,
        user.id,
        `⚠️ Please enter a valid number between <b>${cfg.bulkMin}</b> and <b>${cfg.bulkMax}</b>.`,
      );
      return;
    }
    const qty = Number(text);
    if (qty < cfg.bulkMin || qty > cfg.bulkMax) {
      await sendText(
        cfg.botToken,
        user.id,
        `⚠️ Quantity must be between <b>${cfg.bulkMin}</b> and <b>${cfg.bulkMax}</b> keys.`,
      );
      return;
    }
    await setBotUserState(sql, user.id, null, null);
    await sendPaymentQr(sql, cfg, user, qty);
    return;
  }

  if (!isAdminUser(user.id, cfg)) {
    await setBotUserState(sql, user.id, null, null);
    return;
  }

  if (state === "admin_price_single" || state === "admin_price_bulk") {
    if (!/^\d+$/.test(text)) {
      await sendText(
        cfg.botToken,
        user.id,
        "⚠️ Please send a valid whole number between <b>1</b> and <b>100000</b> (e.g. <code>99</code>).",
      );
      return;
    }
    const newVal = Math.round(Number(text));
    if (!Number.isFinite(newVal) || newVal < 1 || newVal > 100000) {
      await sendText(cfg.botToken, user.id, "⚠️ Price must be between ₹1 and ₹1,00,000.");
      return;
    }
    await setBotUserState(sql, user.id, null, null);
    const settingKey = state === "admin_price_single" ? "single_price" : "bulk_price";
    await sql`
      INSERT INTO public.app_settings (key, value, updated_at)
      VALUES (${settingKey}, ${String(newVal)}, now())
      ON CONFLICT (key)
      DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
    `;
    const updatedCfg = await getEffectiveBotConfig(sql);
    await logAuditEvent(sql, {
      eventType: "pricing_updated",
      actor: "admin",
      severity: "info",
      summary: `Bot admin updated ${settingKey} to ₹${newVal}`,
    });
    await sendText(
      cfg.botToken,
      user.id,
      `✅ <b>PRICING UPDATED INSTANTLY!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>` +
        `⚡ <b>Single Key:</b> <b>${fmtInr(updatedCfg.singlePrice)}</b>\n` +
        `💎 <b>Bulk Key:</b> <b>${fmtInr(updatedCfg.bulkPrice)} / key</b> <i>(Save ${savePct(updatedCfg)}%)</i>` +
        `</blockquote>\n\n` +
        `🌐 <i>Updated live on both the Website and Telegram Bot.</i>`,
      {
        inline_keyboard: [
          [
            btnBlue("⚡ Edit Single", "adm:price_single"),
            btnBlue("💎 Edit Bulk", "adm:price_bulk"),
          ],
          [btnRed("❌ Back to Admin", "adm:home")],
        ],
      },
    );
    return;
  }

  if (state === "seller_link_name") {
    const cleanName = text.trim();
    if (cleanName.length < 2 || cleanName.length > 48) {
      await sendText(
        cfg.botToken,
        user.id,
        "⚠️ Please enter a link name between 2 and 48 characters.",
      );
      return;
    }
    await setBotUserState(sql, user.id, null, null);

    let code = "";
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = generateSellerCode();
      try {
        await sql`
          INSERT INTO public.bot_seller_links (code, name, created_by, is_active)
          VALUES (${candidate}, ${cleanName}, ${String(user.id)}::bigint, true)
        `;
        code = candidate;
        break;
      } catch (err) {
        if ((err as { code?: string })?.code === "23505") continue;
        throw err;
      }
    }

    const botUsername = await getBotUsername(cfg.botToken);
    const shareUrl = `https://t.me/${botUsername}?start=ref_${code}`;
    await sendText(
      cfg.botToken,
      user.id,
      `✅ <b>SELLER LINK CREATED!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `🏷️ <b>Name:</b> ${esc(cleanName)}\n` +
        `🔑 <b>Code:</b> <code>${code}</code>\n\n` +
        `🔗 <b>Shareable Seller Link:</b>\n` +
        `<blockquote><code>${esc(shareUrl)}</code></blockquote>\n\n` +
        `<i>All users who join and purchase through this link are tracked automatically under <b>${esc(cleanName)}</b>.</i>`,
      {
        inline_keyboard: [
          [btnCopyBlue("📑 Copy Seller Link", shareUrl)],
          [
            btnBlue("📊 View Link Stats", `adm:link_view:${code}`),
            btnBlue("➕ Create Another", "adm:link_new"),
          ],
          [btnRed("❌ Seller Links Menu", "adm:links")],
        ],
      },
    );
    return;
  }

  if (
    state === "admin_video_how_to_buy" ||
    state === "admin_video_after_key_android" ||
    state === "admin_video_after_key_ios"
  ) {
    const slot = state.replace("admin_video_", "") as VideoSlot;
    const incomingVideoId =
      msg.video?.file_id ??
      (msg.document?.mime_type?.startsWith("video/") ? msg.document.file_id : "");

    let refToSave = "";
    if (incomingVideoId) {
      refToSave = incomingVideoId;
    } else if (text && parseVideoRef(text)) {
      refToSave = text;
    }

    if (!refToSave) {
      await sendText(
        cfg.botToken,
        user.id,
        "⚠️ Please send a valid Telegram channel link (e.g. <code>https://t.me/filesdatabasehaibkl/4</code>) or an MP4 video file.",
        { inline_keyboard: [[btnRed("❌ Cancel", "adm:videos")]] },
      );
      return;
    }

    await setBotUserState(sql, user.id, null, null);
    await saveVideoRef(sql, slot, refToSave);
    const meta = VIDEO_SLOTS[slot];

    await sendText(
      cfg.botToken,
      user.id,
      `✅ <b>VIDEO UPDATED LIVE!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>` +
        `▶️ <b>Slot:</b> ${esc(meta.label)}\n` +
        `🔗 <b>Source:</b> <code>${esc(refToSave.length > 60 ? `${refToSave.slice(0, 32)}...` : refToSave)}</code>\n` +
        `📡 <b>Status:</b> Saved to Neon DB &amp; active immediately` +
        `</blockquote>`,
      {
        inline_keyboard: [
          [btnNeutral("▶️ Test / Preview Videos", "adm:vid_test")],
          [btnBlue("▶️ Tutorial Videos", "adm:videos")],
          [btnRed("❌ Back to Admin", "adm:home")],
        ],
      },
    );
    return;
  }

  if (state === "admin_set_logs_group") {
    let parsedChatId = "";
    let parsedTopicId: number | null = null;
    let parsedTitle = "";

    // Support forwarding any message from the target group/channel
    const fwdChat =
      msg.forward_origin?.chat ??
      msg.forward_origin?.sender_chat ??
      msg.forward_from_chat;

    if (fwdChat && typeof fwdChat.id === "number" && fwdChat.id < 0) {
      parsedChatId = String(fwdChat.id);
      parsedTitle = (fwdChat.title ?? "").trim();
    } else {
      // Accept `-1001234567890` OR `-1001234567890/12` (group + topic ID)
      const mId = /^(-\d{5,20})(?:[\s:/]+(\d{1,12}))?$/.exec(text);
      if (mId?.[1]) {
        parsedChatId = mId[1];
        if (mId[2]) {
          const tid = Number(mId[2]);
          if (Number.isFinite(tid) && tid > 0) parsedTopicId = tid;
        }
      }
    }

    if (!parsedChatId) {
      await sendText(
        cfg.botToken,
        user.id,
        "⚠️ Please send a valid negative group/channel Chat ID (e.g. <code>-1001234567890</code> or <code>-1001234567890/5</code>), forward a message from the group, or run <code>/setlog</code> inside the group.",
        { inline_keyboard: [[btnRed("❌ Cancel", "adm:settings")]] },
      );
      return;
    }

    // Fetch group title via getChat & verify bot can actually send messages there
    const chatInfo = await tgApi<{ title?: string; type?: string }>(cfg.botToken, "getChat", {
      chat_id: parsedChatId,
    });
    if (chatInfo.ok && chatInfo.result?.title) {
      parsedTitle = chatInfo.result.title;
    }

    const verifyMsg = await sendText(
      cfg.botToken,
      parsedChatId,
      `✅ <b>PAYMENT LOGS GROUP CONNECTED!</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `<blockquote>Payment success, underpayment, and critical alerts will now be delivered here.</blockquote>`,
      undefined,
      undefined,
      parsedTopicId,
    );

    if (!verifyMsg) {
      await sendText(
        cfg.botToken,
        user.id,
        `❌ <b>Cannot Send to <code>${esc(parsedChatId)}</code></b>\n\n` +
          `<blockquote>Add this bot to that group first and give it <b>Send Messages</b> permission (Admin recommended), then try again or run <code>/setlog</code> inside the group.</blockquote>`,
        { inline_keyboard: [[btnRed("❌ Cancel", "adm:settings")]] },
      );
      return;
    }

    await setBotUserState(sql, user.id, null, null);
    await saveLogsGroupConfig(sql, parsedChatId, parsedTitle || "Logs Group", parsedTopicId);
    const updatedCfg = await getEffectiveBotConfig(sql);
    await renderLogsAndSudoSettings(cfg.botToken, user.id, undefined, user.id, updatedCfg);
    return;
  }

  if (state === "admin_sudo_add") {
    if (!isOwnerUser(user.id, cfg)) {
      await setBotUserState(sql, user.id, null, null);
      return;
    }
    const cleanId = text.replace(/[^\d]/g, "");
    if (!/^\d{5,15}$/.test(cleanId)) {
      await sendText(
        cfg.botToken,
        user.id,
        "⚠️ Please send a valid numeric Telegram User ID (e.g. <code>6831941531</code>).",
        { inline_keyboard: [[btnRed("❌ Cancel", "adm:sudo")]] },
      );
      return;
    }
    await setBotUserState(sql, user.id, null, null);
    const liveCfg = await getEffectiveBotConfig(sql);
    if (!liveCfg.ownerIds.has(cleanId)) {
      liveCfg.sudoIds.add(cleanId);
      await saveSudoIds(sql, liveCfg.sudoIds);
    }
    const updatedCfg = await getEffectiveBotConfig(sql);
    await renderSudoManager(cfg.botToken, user.id, undefined, user.id, updatedCfg);
    return;
  }

  if (state === "broadcast_content") {
    await setBotUserState(sql, user.id, "broadcast_confirm", {
      bc_chat_id: msg.chat.id,
      bc_message_id: msg.message_id,
    });
    const cntRows = (await sql`SELECT COUNT(*)::int AS cnt FROM public.bot_users`) as {
      cnt: number;
    }[];
    const total = cntRows[0]?.cnt ?? 0;

    await sendText(
      cfg.botToken,
      user.id,
      `📢 <b>CONFIRM BROADCAST</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━\n\n` +
        `<blockquote>The message above is ready to be sent to <b>${total.toLocaleString("en-IN")} users</b>.</blockquote>\n\n` +
        `Proceed now?`,
      {
        inline_keyboard: [
          [btnBlue(`🚀 Send to ${total.toLocaleString("en-IN")} Users`, "adm:bc_go")],
          [btnRed("❌ Cancel", "adm:home")],
        ],
      },
    );
  }
}

// ============================================================================
// Webhook Registration Helper (called from /zimadmin Settings!)
// ============================================================================
export async function registerTelegramWebhook(origin: string): Promise<{
  ok: boolean;
  webhookUrl: string;
  botUsername: string;
  error?: string;
}> {
  const cfg = getBotConfig();
  if (!cfg.botToken) {
    return {
      ok: false,
      webhookUrl: "",
      botUsername: "",
      error: "BOT_TOKEN is not set in Vercel environment variables.",
    };
  }

  const cleanOrigin = origin.replace(/\/+$/, "");
  if (!cleanOrigin.startsWith("https://")) {
    return {
      ok: false,
      webhookUrl: "",
      botUsername: "",
      error: "Telegram webhooks require an HTTPS URL (deploy on Vercel first).",
    };
  }

  const webhookUrl = `${cleanOrigin}/api/telegram/webhook`;
  const secretToken = await getWebhookSecretToken();

  const res = await tgApi(cfg.botToken, "setWebhook", {
    url: webhookUrl,
    secret_token: secretToken,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });

  if (!res.ok) {
    return {
      ok: false,
      webhookUrl,
      botUsername: "",
      error: res.description || "Telegram setWebhook failed.",
    };
  }

  const botUsername = await getBotUsername(cfg.botToken);
  if (botUsername) {
    try {
      const sql = await ensureNeonSchema();
      const botLink = `https://t.me/${botUsername}`;
      await sql`
        INSERT INTO public.app_settings (key, value, updated_at)
        VALUES ('buy_key_bot_url', ${botLink}, now())
        ON CONFLICT (key)
        DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
      `;
    } catch {
      // Non-fatal
    }
  }

  return { ok: true, webhookUrl, botUsername };
}

export async function getTelegramWebhookStatus(): Promise<{
  configured: boolean;
  gatewayConfigured: boolean;
  webhookUrl: string;
  botUsername: string;
  pendingUpdates: number;
}> {
  const cfg = getBotConfig();
  const configured = Boolean(cfg.botToken);
  const gatewayConfigured = isGatewayConfigured(cfg);
  if (!configured) {
    return { configured, gatewayConfigured, webhookUrl: "", botUsername: "", pendingUpdates: 0 };
  }

  const [wh, username] = await Promise.all([
    tgApi<{ url?: string; pending_update_count?: number }>(cfg.botToken, "getWebhookInfo"),
    getBotUsername(cfg.botToken),
  ]);

  return {
    configured,
    gatewayConfigured,
    webhookUrl: wh.ok && wh.result?.url ? wh.result.url : "",
    botUsername: username,
    pendingUpdates: wh.ok ? (wh.result?.pending_update_count ?? 0) : 0,
  };
}


// ============================================================================
// Standalone Long-Polling Helpers (for Railway / Render / VPS)
// ============================================================================
export async function clearTelegramWebhook(dropPendingUpdates = false): Promise<{
  ok: boolean;
  botUsername: string;
  error?: string;
}> {
  const cfg = getBotConfig();
  if (!cfg.botToken) {
    return { ok: false, botUsername: "", error: "BOT_TOKEN is missing." };
  }

  const me = await tgApi<{ username?: string }>(cfg.botToken, "getMe");
  const botUsername = me.ok ? (me.result?.username ?? "") : "";
  if (botUsername) {
    cachedBotUsername = botUsername;
  }

  const delRes = await tgApi<boolean>(cfg.botToken, "deleteWebhook", {
    drop_pending_updates: dropPendingUpdates,
  });

  await tgApi(cfg.botToken, "setMyCommands", {
    commands: [
      { command: "start", description: "Open Store Menu" },
      { command: "buy", description: "Buy Access Keys" },
      { command: "myorders", description: "View Purchased Keys" },
      { command: "help", description: "How to Buy & Activate" },
      { command: "admin", description: "Admin Command Center" },
    ],
  });

  return {
    ok: delRes.ok,
    botUsername,
    error: delRes.ok ? undefined : delRes.description,
  };
}

export async function fetchTelegramUpdates(
  offset: number,
  timeoutSec = 25,
): Promise<(TelegramUpdate & { update_id: number })[]> {
  const cfg = getBotConfig();
  if (!cfg.botToken) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (timeoutSec + 10) * 1000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${cfg.botToken}/getUpdates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        offset,
        timeout: timeoutSec,
        allowed_updates: ["message", "callback_query"],
      }),
      signal: controller.signal,
    });
    const json = (await res.json()) as {
      ok?: boolean;
      result?: (TelegramUpdate & { update_id: number })[];
      description?: string;
    };
    if (!json.ok) {
      console.error("[telegram] getUpdates failed:", json.description ?? res.status);
      if (res.status === 409) {
        await delay(4_000);
      }
      return [];
    }
    return Array.isArray(json.result) ? json.result : [];
  } finally {
    clearTimeout(timer);
  }
}
