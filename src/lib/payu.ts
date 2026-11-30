import { webcrypto } from "node:crypto";
import { createRequire } from "node:module";
import { toBuffer as qrToBuffer } from "qrcode";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Frame,
  type Page,
  type Response as PwResponse,
} from "playwright";

const cjsRequire = createRequire(import.meta.url);

type JsQrFn = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: { inversionAttempts?: "dontInvert" | "onlyInvert" | "attemptBoth" | "invertFirst" },
) => { data: string } | null;

type PngImage = {
  width: number;
  height: number;
  data: Buffer;
};

type PngConstructor = {
  new (opts: { width: number; height: number }): PngImage;
  sync: {
    read(buffer: Buffer): PngImage;
    write(png: PngImage): Buffer;
  };
};

const rawJsQr = cjsRequire("jsqr") as JsQrFn | { default?: JsQrFn };
const decodeJsQr: JsQrFn =
  typeof rawJsQr === "function" ? rawJsQr : (rawJsQr.default as JsQrFn);
const { PNG } = cjsRequire("pngjs") as { PNG: PngConstructor };

export type PayuEnv = "production" | "sandbox";

export type PayuConfig = {
  clientId: string;
  clientSecret: string;
  mid: string;
  env: PayuEnv;
  oauthScope: string;
  websiteUrl: string;
  productName: string;
  customerEmailDomain: string;
  enableQrExtractor: boolean;
  qrExtractTimeoutMs: number;
};

export type PayuCustomerProfile = {
  name: string;
  email: string;
  phone: string;
};

export type PayuOrderAndQrResult = {
  ok: boolean;
  invoiceNumber: string | null;
  paymentLink: string | null;
  upiUri: string | null;
  qrPng: Uint8Array | null;
  qrRemainingSec: number | null;
  method: "api_upi" | "playwright_upi" | "playwright_qr_shot" | "payu_link" | "failed";
  error?: string;
};

export type PayuStatusResult = {
  ok: boolean;
  paid: boolean;
  status: string;
  txnId: string | null;
  raw: string;
};

const RANDOM_HANDLE_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";

function getPayuAccountsBase(env: PayuEnv): string {
  return env === "sandbox" ? "https://uat-accounts.payu.in" : "https://accounts.payu.in";
}

function getPayuOneApiBase(env: PayuEnv): string {
  return env === "sandbox" ? "https://uatoneapi.payu.in" : "https://oneapi.payu.in";
}

export function formatIstDateTime(date: Date): string {
  const istMs = date.getTime() + 330 * 60 * 1000;
  const d = new Date(istMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

export function formatIstTimeShort(date: Date): string {
  const istMs = date.getTime() + 330 * 60 * 1000;
  const d = new Date(istMs);
  let hh = d.getUTCHours();
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ampm = hh >= 12 ? "PM" : "AM";
  hh = hh % 12 || 12;
  return `${hh}:${mm} ${ampm} IST`;
}

// ============================================================================
// 1. Auto Customer Profile (Phone from Telegram UserID, Email: Name -> Username -> Random)
// ============================================================================
function randomHandle(length = 6): string {
  const bytes = webcrypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += RANDOM_HANDLE_CHARS[(bytes[i] ?? 0) % RANDOM_HANDLE_CHARS.length];
  }
  return out;
}

function isPlainAsciiText(value: string | null | undefined): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  return !/[^\x20-\x7E]/.test(value.trim());
}

export function buildPhoneFromUserId(userId: string | number): string {
  const digits = String(userId ?? "").replace(/\D/g, "");
  if (/^[6-9]\d{9}$/.test(digits)) {
    return digits;
  }
  const nineDigits = digits.padStart(9, "0").slice(-9);
  return `9${nineDigits}`;
}

export function buildCustomerProfile(params: {
  userId: string | number;
  firstName?: string | null;
  username?: string | null;
  emailDomain?: string;
}): PayuCustomerProfile {
  const domain =
    (params.emailDomain || "gmail.com")
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/.*$/, "") || "gmail.com";

  let name = "";
  if (isPlainAsciiText(params.firstName)) {
    const clean = (params.firstName ?? "")
      .replace(/[^A-Za-z0-9 ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 40);
    if (clean.length >= 2) name = clean;
  }
  if (!name && params.username) {
    const cleanU = params.username.replace(/[^A-Za-z0-9]+/g, "").slice(0, 30);
    if (cleanU.length >= 2) name = cleanU;
  }
  if (!name) {
    name = `Customer ${String(params.userId).slice(-4)}`;
  }

  let localPart = "";
  if (isPlainAsciiText(params.firstName)) {
    const cleanName = (params.firstName ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .slice(0, 24);
    if (cleanName.length >= 2) {
      localPart = cleanName;
    }
  }
  if (!localPart && params.username) {
    const cleanUser = params.username
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "")
      .slice(0, 24);
    if (cleanUser.length >= 2) {
      localPart = cleanUser;
    }
  }
  if (!localPart) {
    localPart = `user${randomHandle(6)}`;
  }

  const email = `${localPart}@${domain}`;
  const phone = buildPhoneFromUserId(params.userId);
  return { name, email, phone };
}

// ============================================================================
// 2. PayU OneAPI OAuth2 Token Manager (Cached + Scope Auto-Negotiation)
// ============================================================================
let tokenCache: {
  cacheKey: string;
  accessToken: string;
  expiresAtMs: number;
  workingScope: string | null;
} = {
  cacheKey: "",
  accessToken: "",
  expiresAtMs: 0,
  workingScope: null,
};

function buildPayuHeaders(cfg: PayuConfig, accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    merchantId: cfg.mid,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

export async function getPayuAccessToken(
  cfg: PayuConfig,
  forceRefresh = false,
): Promise<string> {
  const key = `${cfg.env}:${cfg.mid}:${cfg.clientId}`;
  if (
    !forceRefresh &&
    tokenCache.cacheKey === key &&
    tokenCache.accessToken &&
    Date.now() < tokenCache.expiresAtMs - 180_000
  ) {
    return tokenCache.accessToken;
  }

  const scopesToTry: string[] = [];
  if (tokenCache.cacheKey === key && tokenCache.workingScope !== null) {
    scopesToTry.push(tokenCache.workingScope);
  }
  if (cfg.oauthScope && !scopesToTry.includes(cfg.oauthScope)) {
    scopesToTry.push(cfg.oauthScope);
  }
  for (const fb of [
    "create_payment_links read_payment_links",
    "create_payment_links read_payment_links update_payment_links",
    "",
  ]) {
    if (!scopesToTry.includes(fb)) scopesToTry.push(fb);
  }

  let lastErr = "PayU OAuth token request failed";
  const accountsBase = getPayuAccountsBase(cfg.env);

  for (const scope of scopesToTry) {
    const form = new URLSearchParams();
    form.set("grant_type", "client_credentials");
    form.set("client_id", cfg.clientId);
    form.set("client_secret", cfg.clientSecret);
    if (scope) form.set("scope", scope);

    const res = await fetch(`${accountsBase}/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });

    const rawText = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      json = null;
    }

    const token = typeof json?.["access_token"] === "string" ? json["access_token"] : "";
    if (res.ok && token) {
      const expiresIn = Number(json?.["expires_in"]) || 7200;
      tokenCache = {
        cacheKey: key,
        accessToken: token,
        expiresAtMs: Date.now() + expiresIn * 1000,
        workingScope: scope,
      };
      return token;
    }

    lastErr = `HTTP ${res.status}: ${rawText.slice(0, 240)}`;
    if (!/scope/i.test(rawText)) {
      break;
    }
  }

  throw new Error(`PayU OAuth failed — ${lastErr}`);
}

async function payuApiRequest(
  cfg: PayuConfig,
  method: "GET" | "POST" | "PUT",
  apiPath: string,
  bodyObj: Record<string, unknown> | null = null,
  retryAuth = true,
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null; rawText: string }> {
  const token = await getPayuAccessToken(cfg, false);
  const url = `${getPayuOneApiBase(cfg.env)}${apiPath}`;

  const res = await fetch(url, {
    method,
    headers: buildPayuHeaders(cfg, token),
    ...(bodyObj !== null ? { body: JSON.stringify(bodyObj) } : {}),
    signal: AbortSignal.timeout(18_000),
  });

  if (res.status === 401 && retryAuth) {
    await getPayuAccessToken(cfg, true);
    return payuApiRequest(cfg, method, apiPath, bodyObj, false);
  }

  const rawText = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    json = null;
  }

  return { ok: res.ok, status: res.status, json, rawText };
}

function deepFindString(
  obj: unknown,
  testFn: (s: string) => boolean,
  depth = 0,
): string | null {
  if (!obj || depth > 7) return null;
  if (typeof obj === "string") {
    return testFn(obj) ? obj : null;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const hit = deepFindString(item, testFn, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof obj === "object") {
    for (const val of Object.values(obj as Record<string, unknown>)) {
      const hit = deepFindString(val, testFn, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export async function verifyPayuConnection(
  cfg: PayuConfig,
): Promise<{ ok: boolean; env: PayuEnv; mid: string; error?: string }> {
  try {
    const tok = await getPayuAccessToken(cfg, true);
    return { ok: Boolean(tok), env: cfg.env, mid: cfg.mid };
  } catch (err) {
    return {
      ok: false,
      env: cfg.env,
      mid: cfg.mid,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ============================================================================
// 3. PayU Payment Link Creation, Status Verification & Expiry
// ============================================================================
function extractLinkFromPayuResponse(
  json: Record<string, unknown> | null,
  expectedAmount: number,
): {
  paymentLink: string | null;
  invoiceNumber: string | null;
  directUpiUri: string | null;
} {
  if (!json) return { paymentLink: null, invoiceNumber: null, directUpiUri: null };
  const result = (json["result"] ?? json["data"] ?? json) as Record<string, unknown>;
  const paymentLink =
    (typeof result?.["paymentLink"] === "string" ? result["paymentLink"] : null) ||
    (typeof result?.["payment_link"] === "string" ? result["payment_link"] : null) ||
    (typeof result?.["url"] === "string" ? result["url"] : null) ||
    deepFindString(result, (s) => /^https?:\/\/(pmny\.in|[^/\s]*payu\.in)/i.test(s));

  const invoiceNumber =
    typeof result?.["invoiceNumber"] === "string"
      ? result["invoiceNumber"].trim()
      : typeof result?.["invoice_number"] === "string"
        ? result["invoice_number"].trim()
        : null;

  const directUpiUri = findValidUpiUriInJson(result, expectedAmount);

  return {
    paymentLink: paymentLink ? paymentLink.trim() : null,
    invoiceNumber,
    directUpiUri,
  };
}

export async function createPayuPaymentLink(
  cfg: PayuConfig,
  params: {
    orderId: string;
    amount: number;
    quantity: number;
    customer: PayuCustomerProfile;
    expiresAt: Date;
    userId: string | number;
  },
): Promise<{
  ok: boolean;
  invoiceNumber: string | null;
  paymentLink: string | null;
  directUpiUri: string | null;
  error?: string;
}> {
  const cleanDesc = `${cfg.productName} (${params.quantity} ${params.quantity === 1 ? "Unit" : "Units"})`;
  const returnUrl = `${cfg.websiteUrl.replace(/\/+$/, "")}/login`;
  const numericAmount = Number.isInteger(params.amount)
    ? params.amount
    : Math.round(params.amount * 100) / 100;

  const baseBody: Record<string, unknown> = {
    subAmount: numericAmount,
    isPartialPaymentAllowed: false,
    description: cleanDesc.slice(0, 120),
    source: "API",
    currency: "INR",
    customer: {
      name: params.customer.name,
      email: params.customer.email,
      phone: params.customer.phone,
    },
    viaEmail: false,
    viaSms: false,
    successURL: returnUrl,
    failureURL: returnUrl,
    udf: {
      udf1: params.orderId,
      udf2: `u_${params.userId}`,
    },
  };

  const attempts: Record<string, unknown>[] = [
    {
      ...baseBody,
      invoiceNumber: params.orderId,
      expiryDate: formatIstDateTime(params.expiresAt),
    },
    {
      ...baseBody,
      invoiceNumber: params.orderId,
    },
    {
      subAmount: numericAmount,
      isPartialPaymentAllowed: false,
      description: cleanDesc.slice(0, 120),
      source: "API",
      viaEmail: false,
      viaSms: false,
      customer: {
        name: params.customer.name,
        email: params.customer.email,
        phone: params.customer.phone,
      },
    },
  ];

  let lastError = "PayU link creation failed";

  try {
    for (const payload of attempts) {
      const res = await payuApiRequest(cfg, "POST", "/payment-links/", payload);
      const parsed = extractLinkFromPayuResponse(res.json, numericAmount);
      if (res.ok && parsed.paymentLink) {
        return {
          ok: true,
          invoiceNumber: parsed.invoiceNumber || params.orderId,
          paymentLink: parsed.paymentLink,
          directUpiUri: parsed.directUpiUri,
        };
      }
      lastError = `PayU HTTP ${res.status}: ${res.rawText.slice(0, 240)}`;
      console.warn("[payu] Create link attempt failed, trying fallback:", lastError);
    }

    return {
      ok: false,
      invoiceNumber: null,
      paymentLink: null,
      directUpiUri: null,
      error: lastError,
    };
  } catch (err) {
    return {
      ok: false,
      invoiceNumber: null,
      paymentLink: null,
      directUpiUri: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function fetchPayuOrderStatus(
  cfg: PayuConfig,
  invoiceNumber: string,
  expectedAmount: number,
): Promise<PayuStatusResult> {
  const safeInv = encodeURIComponent(invoiceNumber);
  try {
    const res = await payuApiRequest(cfg, "GET", `/payment-links/${safeInv}`);
    if (!res.ok || !res.json) {
      return {
        ok: false,
        paid: false,
        status: `HTTP_${res.status}`,
        txnId: null,
        raw: res.rawText.slice(0, 2500),
      };
    }

    const result = (res.json["result"] ?? res.json["data"] ?? res.json) as Record<string, unknown>;
    const rawStatus = String(result?.["paymentStatus"] ?? result?.["status"] ?? "")
      .trim()
      .toLowerCase();
    const amountStatus = String(result?.["amountStatus"] ?? "")
      .trim()
      .toUpperCase();
    const totalCollected = Number(
      result?.["totalAmountCollected"] ??
        result?.["totalAmountPaid"] ??
        result?.["amountPaid"] ??
        result?.["paidAmount"] ??
        0,
    );

    let paid =
      ["paid", "completed", "captured", "success"].includes(rawStatus) ||
      amountStatus === "FULLY_PAID" ||
      (Number.isFinite(totalCollected) && totalCollected > 0 && totalCollected >= expectedAmount - 0.01);

    let txnId: string | null = (result?.["mihpayid"] ??
      result?.["transactionId"] ??
      result?.["txnId"] ??
      result?.["bankRefNum"] ??
      null) as string | null;

    let txRaw = "";
    if (!paid || !txnId) {
      try {
        const txRes = await payuApiRequest(cfg, "GET", `/payment-links/${safeInv}/txns`);
        if (txRes.ok && txRes.json) {
          txRaw = txRes.rawText;
          const txResult = (txRes.json["result"] ?? txRes.json["data"] ?? txRes.json) as
            | Record<string, unknown>
            | unknown[];
          const list: Record<string, unknown>[] = Array.isArray(txResult)
            ? (txResult as Record<string, unknown>[])
            : Array.isArray((txResult as Record<string, unknown>)?.["txns"])
              ? ((txResult as Record<string, unknown>)["txns"] as Record<string, unknown>[])
              : Array.isArray((txResult as Record<string, unknown>)?.["content"])
                ? ((txResult as Record<string, unknown>)["content"] as Record<string, unknown>[])
                : [];

          const successTx = list.find((t) => {
            const st = String(t?.["status"] ?? t?.["txnStatus"] ?? "").toLowerCase();
            const amt = Number(t?.["amount"] ?? t?.["netAmountDebit"] ?? expectedAmount);
            return (
              ["success", "captured", "completed", "paid"].includes(st) &&
              amt >= expectedAmount - 0.01
            );
          });

          if (successTx) {
            paid = true;
            const candidate =
              successTx["mihpayid"] ??
              successTx["payuId"] ??
              successTx["txnId"] ??
              successTx["bankRefNum"];
            if (candidate) txnId = String(candidate);
          }
        }
      } catch {
        // Non-fatal
      }
    }

    return {
      ok: true,
      paid,
      status: paid ? "paid" : rawStatus || amountStatus || "pending",
      txnId: txnId ? String(txnId) : null,
      raw: txRaw ? `${res.rawText}\n--- TXNS ---\n${txRaw}` : res.rawText,
    };
  } catch (err) {
    return {
      ok: false,
      paid: false,
      status: "error",
      txnId: null,
      raw: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function expirePayuPaymentLink(
  cfg: PayuConfig,
  invoiceNumber: string,
): Promise<boolean> {
  const safeInv = encodeURIComponent(invoiceNumber);
  try {
    const r1 = await payuApiRequest(cfg, "PUT", `/payment-links/${safeInv}/status`, {
      status: "inactive",
    });
    if (r1.ok) return true;
    const r2 = await payuApiRequest(cfg, "PUT", `/payment-links/${safeInv}/status`, {
      status: "expired",
    });
    return r2.ok;
  } catch {
    return false;
  }
}

// ============================================================================
// 4. Strict Verbatim UPI URI Validator (NEVER truncates spaces like "HARMEET KAUR"!)
// ============================================================================
function parseUpiQueryMap(uri: string): Map<string, string> {
  const map = new Map<string, string>();
  const qIdx = uri.indexOf("?");
  if (qIdx === -1) return map;
  const query = uri.slice(qIdx + 1);
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    const v = part.slice(eq + 1);
    if (k && !map.has(k)) {
      map.set(k, v);
    }
  }
  return map;
}

/**
 * Validates a FULL, UNTRUNCATED dynamic UPI payment URI:
 *  - Preserves spaces inside pn=/tn= (e.g. `pn=HARMEET KAUR`) 100% verbatim!
 *  - Rejects JS template placeholders (`${`, `{{`, `undefined`)
 *  - Requires valid VPA (`pa=` with `@`) AND exact autofill amount (`am=` matching expectedAmount)
 */
function validateDynamicUpiUri(raw: string, expectedAmount: number): string | null {
  if (!raw || typeof raw !== "string") return null;

  let candidate = raw.trim();
  if (!candidate) return null;

  // Decode URL-encoded full URI if PayU sent `upi%3A%2F%2Fpay%3F...`
  if (/^upi%3a%2f%2fpay%3f/i.test(candidate)) {
    try {
      candidate = decodeURIComponent(candidate).trim();
    } catch {
      return null;
    }
  }

  // Decode base64-encoded full URI if PayU sent `dXBpOi8vcGF5P...`
  if (/^dXBpOi8vcGF5P[A-Za-z0-9+/=_-]+$/.test(candidate)) {
    try {
      candidate = Buffer.from(candidate, "base64").toString("utf8").trim();
    } catch {
      return null;
    }
  }

  // Handle PayU's `intentURIData` format where `pa=...&pn=...&am=...&tr=...` lacks the `upi://pay?` prefix
  if (!/^upi:\/\/pay\?/i.test(candidate)) {
    if (/^pa=[^&]+@[^&]+&/i.test(candidate) && /(?:^|&)am=[\d.]+/i.test(candidate)) {
      candidate = `upi://pay?${candidate}`;
    } else {
      return null;
    }
  }

  // Unescape HTML/JSON entity encoding ONLY (never strip spaces!)
  candidate = candidate.replace(/&amp;/gi, "&").replace(/[\r\n\t]+/g, "").trim();

  // Reject any JS template/code garbage
  if (/[<>"`${}]/.test(candidate)) return null;

  const params = parseUpiQueryMap(candidate);
  const pa = (params.get("pa") ?? "").trim();
  const amRaw = (params.get("am") ?? "").trim();
  const tr = (params.get("tr") ?? "").trim();
  const mam = (params.get("mam") ?? "").trim();

  // Must have a real UPI VPA (e.g. payu@icici, merchant.payu@hdfcbank)
  if (!pa || !pa.includes("@") || pa.length < 5) return null;

  // Must have autofill amount `am=` matching our exact order amount (prevents broken/static QRs!)
  const parsedAm = Number(amRaw || mam);
  if (!Number.isFinite(parsedAm) || Math.abs(parsedAm - expectedAmount) > 0.02) {
    return null;
  }

  // Log safe summary for Railway debugging (no sensitive tokens exposed)
  const maskedPa = pa.replace(/^(.{2}).*(@.*)$/, "$1***$2");
  console.log(
    `[payu-qr] Validated full autofill UPI URI: pa=${maskedPa} am=${amRaw || mam} hasTr=${Boolean(tr)} hasSign=${params.has("sign")} len=${candidate.length}`,
  );

  return candidate;
}

/**
 * Recursively walks a parsed JSON object looking for a complete, valid dynamic UPI URI string.
 * Because JSON.parse already handles string boundaries, spaces inside `pn=HARMEET KAUR` are NEVER truncated!
 */
function findValidUpiUriInJson(obj: unknown, expectedAmount: number, depth = 0): string | null {
  if (!obj || depth > 8) return null;
  if (typeof obj === "string") {
    return validateDynamicUpiUri(obj, expectedAmount);
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const hit = findValidUpiUriInJson(item, expectedAmount, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof obj === "object") {
    for (const val of Object.values(obj as Record<string, unknown>)) {
      const hit = findValidUpiUriInJson(val, expectedAmount, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export async function renderUpiUriToPng(upiUri: string): Promise<Uint8Array> {
  const buf = await qrToBuffer(upiUri, {
    type: "png",
    width: 640,
    margin: 4,
    errorCorrectionLevel: "M",
    color: {
      dark: "#000000",
      light: "#FFFFFF",
    },
  });
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function padPngWithWhiteBorder(
  rawPng: Uint8Array,
  padPx = 48,
): { png: PngImage; bytes: Uint8Array } | null {
  try {
    const src = PNG.sync.read(Buffer.from(rawPng));
    const dst = new PNG({ width: src.width + padPx * 2, height: src.height + padPx * 2 });
    dst.data.fill(255);

    for (let y = 0; y < src.height; y += 1) {
      for (let x = 0; x < src.width; x += 1) {
        const si = (y * src.width + x) << 2;
        const di = ((y + padPx) * dst.width + (x + padPx)) << 2;
        const a = (src.data[si + 3] ?? 255) / 255;
        dst.data[di] = Math.round((src.data[si] ?? 0) * a + 255 * (1 - a));
        dst.data[di + 1] = Math.round((src.data[si + 1] ?? 0) * a + 255 * (1 - a));
        dst.data[di + 2] = Math.round((src.data[si + 2] ?? 0) * a + 255 * (1 - a));
        dst.data[di + 3] = 255;
      }
    }

    const buf = PNG.sync.write(dst);
    return {
      png: dst,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    };
  } catch {
    return null;
  }
}

/**
 * Decodes PayU's official QR PNG verbatim via jsQR + validates full autofill UPI payload.
 * Returns BOTH the verbatim UPI URI AND the white-padded official PayU QR image!
 */
function decodeOfficialQrPng(
  rawPng: Uint8Array,
  expectedAmount: number,
): { upiUri: string | null; paddedOfficialPng: Uint8Array | null } {
  const padded = padPngWithWhiteBorder(rawPng, 48);
  if (!padded) return { upiUri: null, paddedOfficialPng: null };

  try {
    const decoded = decodeJsQr(
      new Uint8ClampedArray(padded.png.data),
      padded.png.width,
      padded.png.height,
      { inversionAttempts: "attemptBoth" },
    );
    if (decoded?.data) {
      const validUpi = validateDynamicUpiUri(decoded.data, expectedAmount);
      if (validUpi) {
        return { upiUri: validUpi, paddedOfficialPng: padded.bytes };
      }
      console.warn(
        `[payu-qr] Decoded non-matching QR payload (ignored): ${decoded.data.slice(0, 90)}`,
      );
    }
  } catch {
    // ignore decode error
  }

  return { upiUri: null, paddedOfficialPng: null };
}

/**
 * Renders a razor-sharp 640x640 QR PNG from PayU's exact verbatim UPI string and
 * verifies via jsQR that it decodes back byte-for-byte identically!
 * If any mismatch occurs, falls back to PayU's white-padded official QR screenshot.
 */
async function buildVerifiedQrPng(
  upiUri: string,
  officialFallbackPng: Uint8Array | null,
): Promise<Uint8Array> {
  try {
    const crisp = await renderUpiUriToPng(upiUri);
    const parsed = PNG.sync.read(Buffer.from(crisp));
    const check = decodeJsQr(
      new Uint8ClampedArray(parsed.data),
      parsed.width,
      parsed.height,
      { inversionAttempts: "dontInvert" },
    );
    if (check?.data === upiUri) {
      return crisp;
    }
  } catch {
    // fallback below
  }
  return officialFallbackPng ?? (await renderUpiUriToPng(upiUri));
}

// ============================================================================
// 5. Playwright Persistent Browser Pool + Exact 3-Screen PayU Official UPI QR Capture
// ============================================================================
let browserInstance: Browser | null = null;
let browserLaunchPromise: Promise<Browser> | null = null;
let browserIdleTimer: ReturnType<typeof setTimeout> | null = null;
const MAX_CONCURRENT_CAPTURES = 2;
let activeCaptures = 0;
const captureWaiters: Array<() => void> = [];

function resetBrowserIdleTimer(): void {
  if (browserIdleTimer) clearTimeout(browserIdleTimer);
  browserIdleTimer = setTimeout(() => {
    if (activeCaptures === 0 && browserInstance) {
      void closePayuBrowser();
    }
  }, 180_000);
}

async function getPlaywrightBrowser(): Promise<Browser> {
  if (browserInstance && browserInstance.isConnected()) {
    return browserInstance;
  }
  if (!browserLaunchPromise) {
    browserLaunchPromise = chromium
      .launch({
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--disable-extensions",
          "--no-first-run",
          "--no-zygote",
        ],
      })
      .then((b) => {
        b.on("disconnected", () => {
          if (browserInstance === b) browserInstance = null;
        });
        browserInstance = b;
        return b;
      })
      .finally(() => {
        browserLaunchPromise = null;
      });
  }
  return browserLaunchPromise;
}

export async function closePayuBrowser(): Promise<void> {
  if (browserIdleTimer) {
    clearTimeout(browserIdleTimer);
    browserIdleTimer = null;
  }
  const b = browserInstance;
  browserInstance = null;
  if (b) {
    try {
      await b.close();
    } catch {
      // ignore
    }
  }
}

async function acquireCaptureSlot(): Promise<void> {
  if (activeCaptures < MAX_CONCURRENT_CAPTURES) {
    activeCaptures += 1;
    if (browserIdleTimer) {
      clearTimeout(browserIdleTimer);
      browserIdleTimer = null;
    }
    return;
  }
  await new Promise<void>((resolve) => captureWaiters.push(resolve));
  activeCaptures += 1;
  if (browserIdleTimer) {
    clearTimeout(browserIdleTimer);
    browserIdleTimer = null;
  }
}

function releaseCaptureSlot(): void {
  activeCaptures = Math.max(0, activeCaptures - 1);
  const next = captureWaiters.shift();
  if (next) {
    next();
  } else {
    resetBrowserIdleTimer();
  }
}

async function readCountdownFromFrames(frames: Frame[]): Promise<number | null> {
  for (const frame of frames) {
    try {
      const txt = await frame.evaluate(() => document.body?.innerText || "");
      const m = txt.match(/Scan\s+QR\s+Code\s+in\s+(\d{1,2}):(\d{2})/i);
      if (m?.[1] && m[2]) {
        const secs = Number.parseInt(m[1], 10) * 60 + Number.parseInt(m[2], 10);
        if (Number.isFinite(secs) && secs >= 30 && secs <= 600) {
          return secs;
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

async function isOnPayuQrScreen(frames: Frame[]): Promise<boolean> {
  for (const frame of frames) {
    try {
      const hit = await frame.evaluate(() => {
        const t = document.body?.innerText || "";
        return /Pay\s+through\s+UPI\s+QR\s+Code|Scan\s+QR\s+Code\s+in/i.test(t);
      });
      if (hit) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

async function tryCompleteScreen1Invoice(
  page: Page,
  frames: Frame[],
  customer: PayuCustomerProfile,
): Promise<boolean> {
  for (const frame of frames) {
    try {
      const makeBtn = frame
        .locator(
          'button:has-text("MAKE PAYMENT"), button:has-text("Make Payment"), button:has-text("Pay Now"), input[type="submit"][value*="Payment" i]',
        )
        .first();
      if (!(await makeBtn.isVisible({ timeout: 350 }).catch(() => false))) {
        continue;
      }

      const phoneInput = frame
        .locator('input[placeholder*="Phone" i], input[name*="phone" i], input[type="tel"]')
        .first();
      if (await phoneInput.isVisible({ timeout: 300 }).catch(() => false)) {
        const curPhone = (await phoneInput.inputValue().catch(() => "")).trim();
        if (!curPhone) {
          await phoneInput.fill(customer.phone).catch(() => {});
        }
      }

      const emailInput = frame
        .locator('input[placeholder*="email" i], input[name*="email" i], input[type="email"]')
        .first();
      if (await emailInput.isVisible({ timeout: 300 }).catch(() => false)) {
        const curEmail = (await emailInput.inputValue().catch(() => "")).trim();
        if (!curEmail) {
          await emailInput.fill(customer.email).catch(() => {});
        }
      }

      await page.waitForTimeout(250);
      const prevUrl = page.url();
      console.log(`[payu-qr] Screen 1 detected (${prevUrl}), clicking MAKE PAYMENT...`);
      await makeBtn.click({ timeout: 3000, force: true }).catch(() => {});

      await page
        .waitForURL((u) => u.href !== prevUrl, { timeout: 10_000 })
        .catch(() => {});
      await page.waitForLoadState("domcontentloaded", { timeout: 6_000 }).catch(() => {});
      await page.waitForTimeout(1200);
      console.log(`[payu-qr] After MAKE PAYMENT -> ${page.url()}`);
      return true;
    } catch {
      // ignore
    }
  }
  return false;
}

async function tryClickUpiOptionOnScreen2(frames: Frame[]): Promise<boolean> {
  for (const frame of frames) {
    try {
      const hasCheckoutOptions = await frame.evaluate(() => {
        const t = document.body?.innerText || "";
        return /ALL\s+PAYMENT\s+OPTIONS|Cards\s*\(Credit\/Debit\)|Net\s+Banking/i.test(t);
      });
      if (!hasCheckoutOptions) continue;

      const clickedByDom = await frame.evaluate(() => {
        const nodes = Array.from(
          document.querySelectorAll<HTMLElement>("button, div, li, a, span, p"),
        );
        const exactMatches = nodes.filter((el) => {
          const text = (el.innerText || el.textContent || "").trim();
          if (text !== "UPI") return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 12 && rect.height > 10 && rect.width < 900 && rect.height < 140;
        });

        for (const el of exactMatches) {
          const clickable =
            el.closest<HTMLElement>('button, [role="button"], li, a') || el.parentElement || el;
          clickable.click();
          return true;
        }
        return false;
      });

      if (clickedByDom) {
        console.log("[payu-qr] Screen 2: clicked UPI payment option (DOM exact)");
        return true;
      }

      for (const sel of [
        'div:has-text("UPI"):not(:has-text("Cards")):not(:has-text("Net Banking"))',
        'button:has-text("UPI")',
        'li:has-text("UPI")',
        'text=/^\\s*UPI\\s*$/',
      ]) {
        const loc = frame.locator(sel).first();
        if (await loc.isVisible({ timeout: 350 }).catch(() => false)) {
          await loc.click({ timeout: 2000, force: true }).catch(() => {});
          console.log(`[payu-qr] Screen 2: clicked UPI payment option (${sel})`);
          return true;
        }
      }
    } catch {
      // ignore
    }
  }
  return false;
}

async function extractOfficialQrFromScreen3(
  page: Page,
  frames: Frame[],
  expectedAmount: number,
): Promise<{ upiUri: string | null; officialPng: Uint8Array | null }> {
  for (const frame of frames) {
    try {
      const domData = await frame.evaluate(() => {
        const upiLinks: string[] = [];
        const dataUrls: string[] = [];

        document.querySelectorAll("a[href], [data-upi], [data-qr]").forEach((el) => {
          for (const attr of ["href", "data-upi", "data-qr"]) {
            const v = el.getAttribute(attr);
            if (v && /upi:\/\/pay\?/i.test(v)) upiLinks.push(v);
          }
        });

        document.querySelectorAll("img").forEach((img) => {
          const src = img.getAttribute("src") || "";
          const r = img.getBoundingClientRect();
          if (src.startsWith("data:image/png;base64,") && r.width >= 95 && r.height >= 95) {
            dataUrls.push(src);
          }
        });

        document.querySelectorAll("canvas").forEach((c) => {
          try {
            const r = c.getBoundingClientRect();
            if (r.width >= 95 && r.height >= 95 && r.width <= 600) {
              dataUrls.push(c.toDataURL("image/png"));
            }
          } catch {
            // ignore tainted canvas
          }
        });

        return { upiLinks, dataUrls };
      });

      for (const link of domData.upiLinks) {
        const upi = validateDynamicUpiUri(link, expectedAmount);
        if (upi) return { upiUri: upi, officialPng: null };
      }

      for (const dataUrl of domData.dataUrls) {
        const m = dataUrl.match(/^data:image\/png;base64,(.+)$/i);
        if (!m?.[1]) continue;
        const raw = new Uint8Array(Buffer.from(m[1], "base64"));
        const dec = decodeOfficialQrPng(raw, expectedAmount);
        if (dec.upiUri) {
          return { upiUri: dec.upiUri, officialPng: dec.paddedOfficialPng };
        }
      }

      // Screenshot every square <svg>, <canvas>, <img> element (>= 110px) and verify with jsQR + exact amount!
      const els = frame.locator("svg, canvas, img");
      const count = await els.count().catch(() => 0);

      for (let i = 0; i < Math.min(count, 45); i += 1) {
        try {
          const el = els.nth(i);
          const box = await el.boundingBox();
          if (!box) continue;
          const ratio = box.width / Math.max(1, box.height);
          if (box.width >= 110 && box.width <= 480 && ratio >= 0.8 && ratio <= 1.25) {
            const shotBuf = await el.screenshot({ type: "png" });
            const raw = new Uint8Array(shotBuf.buffer, shotBuf.byteOffset, shotBuf.byteLength);
            const dec = decodeOfficialQrPng(raw, expectedAmount);
            if (dec.upiUri) {
              return { upiUri: dec.upiUri, officialPng: dec.paddedOfficialPng };
            }
          }
        } catch {
          // try next element
        }
      }
    } catch {
      // ignore
    }
  }

  // Last resort on Screen 3: full visible page screenshot decoded via jsQR (catches shadow DOM / CSS QRs!)
  try {
    const fullShot = await page.screenshot({ type: "png" });
    const raw = new Uint8Array(fullShot.buffer, fullShot.byteOffset, fullShot.byteLength);
    const dec = decodeOfficialQrPng(raw, expectedAmount);
    if (dec.upiUri) {
      return { upiUri: dec.upiUri, officialPng: null };
    }
  } catch {
    // ignore
  }

  return { upiUri: null, officialPng: null };
}

async function capturePayuUpiQrViaPlaywright(
  cfg: PayuConfig,
  paymentLink: string,
  customer: PayuCustomerProfile,
  expectedAmount: number,
): Promise<{
  upiUri: string | null;
  qrPng: Uint8Array | null;
  qrRemainingSec: number | null;
  method: "playwright_upi" | "playwright_qr_shot" | "payu_link";
}> {
  await acquireCaptureSlot();
  let context: BrowserContext | null = null;
  let page: Page | null = null;

  try {
    const browser = await getPlaywrightBrowser();
    context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 2,
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    });

    // Prevent PayU checkout unload/pagehide beacons from cancelling the live UPI QR when tab closes
    await context.addInitScript(() => {
      let closing = false;
      window.addEventListener("pagehide", () => {
        closing = true;
      });
      window.addEventListener("beforeunload", () => {
        closing = true;
      });
      const origBeacon = navigator.sendBeacon?.bind(navigator);
      if (origBeacon) {
        navigator.sendBeacon = ((url: string | URL, data?: BodyInit | null) => {
          if (closing) return true;
          return origBeacon(url, data);
        }) as typeof navigator.sendBeacon;
      }
    });

    page = await context.newPage();

    const sniffed: { upiUri: string | null; officialPng: Uint8Array | null } = {
      upiUri: null,
      officialPng: null,
    };

    // Sniff ONLY real API JSON & PNG responses (NEVER `.js` bundles!) and verify full autofill amount!
    page.on("response", (response: PwResponse) => {
      void (async () => {
        if (sniffed.upiUri) return;
        try {
          const ct = (response.headers()["content-type"] || "").toLowerCase();
          if (ct.includes("javascript") || ct.includes("css") || ct.includes("font")) {
            return;
          }

          if (ct.includes("image/png")) {
            const body = await response.body();
            if (body.length >= 400 && body.length <= 200_000) {
              const raw = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
              const dec = decodeOfficialQrPng(raw, expectedAmount);
              if (dec.upiUri) {
                sniffed.upiUri = dec.upiUri;
                sniffed.officialPng = dec.paddedOfficialPng;
                console.log("[payu-qr] Decoded verified autofill UPI QR from network PNG!");
              }
            }
            return;
          }

          if (ct.includes("json")) {
            const txt = await response.text();
            let parsed: unknown = null;
            try {
              parsed = JSON.parse(txt);
            } catch {
              parsed = null;
            }
            if (parsed) {
              const upi = findValidUpiUriInJson(parsed, expectedAmount);
              if (upi) {
                sniffed.upiUri = upi;
                console.log("[payu-qr] Sniffed verified full autofill UPI URI from PayU JSON API!");
                return;
              }
            }
            const b64Img = txt.match(/data:image\/png;base64,([A-Za-z0-9+/=]{120,})/i);
            if (b64Img?.[1]) {
              const raw = new Uint8Array(Buffer.from(b64Img[1], "base64"));
              const dec = decodeOfficialQrPng(raw, expectedAmount);
              if (dec.upiUri) {
                sniffed.upiUri = dec.upiUri;
                sniffed.officialPng = dec.paddedOfficialPng;
                console.log("[payu-qr] Decoded verified autofill UPI QR from JSON base64 PNG!");
              }
            }
          }
        } catch {
          // ignore
        }
      })();
    });

    await page.goto(paymentLink, {
      waitUntil: "domcontentloaded",
      timeout: Math.min(15_000, cfg.qrExtractTimeoutMs),
    });

    const deadline = Date.now() + cfg.qrExtractTimeoutMs;
    let screen1Clicks = 0;
    let screen2Clicks = 0;
    let detectedRemainingSec: number | null = null;

    while (Date.now() < deadline) {
      const frames = page.frames();
      const onQrScreen = await isOnPayuQrScreen(frames);

      // If PayU API already returned a 100% validated autofill UPI URI (exact amount + VPA), return immediately!
      if (sniffed.upiUri) {
        if (!onQrScreen) {
          // Give Screen 3 600ms to appear so we also capture live countdown seconds
          await page.waitForTimeout(600);
        }
        detectedRemainingSec =
          detectedRemainingSec ?? (await readCountdownFromFrames(page.frames()));
        const qrPng = await buildVerifiedQrPng(sniffed.upiUri, sniffed.officialPng);
        return {
          upiUri: sniffed.upiUri,
          qrPng,
          qrRemainingSec: detectedRemainingSec,
          method: "playwright_upi",
        };
      }

      if (onQrScreen) {
        detectedRemainingSec = detectedRemainingSec ?? (await readCountdownFromFrames(frames));
        await page.waitForTimeout(500);

        if (sniffed.upiUri) {
          const qrPng = await buildVerifiedQrPng(sniffed.upiUri, sniffed.officialPng);
          return {
            upiUri: sniffed.upiUri,
            qrPng,
            qrRemainingSec: detectedRemainingSec,
            method: "playwright_upi",
          };
        }

        const extracted = await extractOfficialQrFromScreen3(page, page.frames(), expectedAmount);
        if (extracted.upiUri) {
          console.log("[payu-qr] Captured & verified official Screen 3 UPI QR!");
          const qrPng = await buildVerifiedQrPng(extracted.upiUri, extracted.officialPng);
          return {
            upiUri: extracted.upiUri,
            qrPng,
            qrRemainingSec: detectedRemainingSec,
            method: "playwright_upi",
          };
        }
      }

      if (screen1Clicks < 2) {
        const didScreen1 = await tryCompleteScreen1Invoice(page, frames, customer);
        if (didScreen1) {
          screen1Clicks += 1;
          continue;
        }
      }

      if (screen2Clicks < 3) {
        const didScreen2 = await tryClickUpiOptionOnScreen2(frames);
        if (didScreen2) {
          screen2Clicks += 1;
          await page.waitForTimeout(1200);
          continue;
        }
      }

      await page.waitForTimeout(450);
    }

    if (sniffed.upiUri) {
      const qrPng = await buildVerifiedQrPng(sniffed.upiUri, sniffed.officialPng);
      return {
        upiUri: sniffed.upiUri,
        qrPng,
        qrRemainingSec: detectedRemainingSec,
        method: "playwright_upi",
      };
    }

    try {
      const finalUrl = page.url();
      const snippet = await page.evaluate(() =>
        (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 260),
      );
      console.warn(`[payu-qr] Timeout without verified autofill UPI QR. url=${finalUrl} text=${snippet}`);
    } catch {
      // ignore
    }

    return {
      upiUri: null,
      qrPng: null,
      qrRemainingSec: null,
      method: "payu_link",
    };
  } catch (err) {
    console.error("[payu-qr] Capture error:", err instanceof Error ? err.message : String(err));
    return {
      upiUri: null,
      qrPng: null,
      qrRemainingSec: null,
      method: "payu_link",
    };
  } finally {
    if (page) await page.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    releaseCaptureSlot();
  }
}

// ============================================================================
// 6. Unified PayU Order + Direct Scannable UPI QR Flow
// ============================================================================
export async function createPayuOrderAndQr(
  cfg: PayuConfig,
  params: {
    orderId: string;
    amount: number;
    quantity: number;
    userId: string | number;
    firstName?: string | null;
    username?: string | null;
    expiresAt: Date;
  },
): Promise<PayuOrderAndQrResult> {
  const customer = buildCustomerProfile({
    userId: params.userId,
    firstName: params.firstName,
    username: params.username,
    emailDomain: cfg.customerEmailDomain,
  });

  const created = await createPayuPaymentLink(cfg, {
    orderId: params.orderId,
    amount: params.amount,
    quantity: params.quantity,
    customer,
    expiresAt: params.expiresAt,
    userId: params.userId,
  });

  if (!created.ok || !created.paymentLink || !created.invoiceNumber) {
    return {
      ok: false,
      invoiceNumber: null,
      paymentLink: null,
      upiUri: null,
      qrPng: null,
      qrRemainingSec: null,
      method: "failed",
      error: created.error ?? "PayU link creation failed",
    };
  }

  if (created.directUpiUri) {
    return {
      ok: true,
      invoiceNumber: created.invoiceNumber,
      paymentLink: created.paymentLink,
      upiUri: created.directUpiUri,
      qrPng: await buildVerifiedQrPng(created.directUpiUri, null),
      qrRemainingSec: null,
      method: "api_upi",
    };
  }

  if (cfg.enableQrExtractor) {
    const cap = await capturePayuUpiQrViaPlaywright(
      cfg,
      created.paymentLink,
      customer,
      params.amount,
    );
    return {
      ok: true,
      invoiceNumber: created.invoiceNumber,
      paymentLink: created.paymentLink,
      upiUri: cap.upiUri,
      qrPng: cap.qrPng,
      qrRemainingSec: cap.qrRemainingSec,
      method: cap.method,
    };
  }

  return {
    ok: true,
    invoiceNumber: created.invoiceNumber,
    paymentLink: created.paymentLink,
    upiUri: null,
    qrPng: null,
    qrRemainingSec: null,
    method: "payu_link",
  };
}
