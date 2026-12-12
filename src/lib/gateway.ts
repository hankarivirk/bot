import { toBuffer as qrToBuffer } from "qrcode";

export type GatewayConfig = {
  apiUrl: string;
  apiKey: string;
  prefillAmount: boolean;
};

export type GatewayOrderQrResult = {
  ok: boolean;
  orderId: string;
  upiId: string;
  amount: number;
  secondsLeft: number | null;
  upiUri: string | null;
  qrPng: Uint8Array | null;
  raw?: string;
  error?: string;
};

export type GatewayStatusResult = {
  ok: boolean;
  paid: boolean;
  underpaid: boolean;
  expired: boolean;
  paidAmount: number;
  status: string;
  respMsg: string;
  txnId: string | null;
  payer: string | null;
  paymentTime: string | null;
  secondsLeft: number | null;
  httpStatus: number;
  endpointUsed: string;
  raw: string;
};

export const DEFAULT_GATEWAY_API_URL = "https://gateway.anujbots.in/";
export const DEFAULT_GATEWAY_API_KEY = "FAM_20eeac8814f2140a4ac5caabaf1ce828218eeac42484238d";

const BROWSER_UA = "Mozilla/5.0";

export function formatIstTimeShort(date: Date): string {
  const istMs = date.getTime() + 330 * 60 * 1000;
  const d = new Date(istMs);
  let hh = d.getUTCHours();
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ampm = hh >= 12 ? "PM" : "AM";
  hh = hh % 12 || 12;
  return `${hh}:${mm} ${ampm} IST`;
}

function buildGatewayEndpoint(
  baseUrl: string,
  endpointPath: string,
  params: Record<string, string>,
): string {
  const cleanBase = (baseUrl || DEFAULT_GATEWAY_API_URL).trim() || DEFAULT_GATEWAY_API_URL;
  const normalizedBase = cleanBase.endsWith("/") ? cleanBase : `${cleanBase}/`;
  const url = new URL(endpointPath.replace(/^\/+/, ""), normalizedBase);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  return url.toString();
}

function readField(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return "";
}

/**
 * Builds the UPI payment URI for gateway orders:
 *   upi://pay?pa=<upi_id>&am=<amount>&cu=INR&tr=<order_id>&tn=<order_id>
 * Preserves literal `@` in `pa` (`safe="@"`) and auto-fills `am` by default.
 */
export function buildGatewayUpiUri(
  upiId: string,
  orderId: string,
  amount: number,
  prefillAmount = true,
): string {
  const safePa = encodeURIComponent(upiId.trim()).replace(/%40/g, "@");
  const safeOid = encodeURIComponent(orderId.trim());
  const parts = [`pa=${safePa}`];

  if (prefillAmount && Number.isFinite(amount) && amount > 0) {
    parts.push(`am=${encodeURIComponent(amount.toFixed(2))}`);
  }

  parts.push(`cu=INR`, `tr=${safeOid}`, `tn=${safeOid}`);
  return `upi://pay?${parts.join("&")}`;
}

/**
 * Renders crisp 1000x1000 ECC-L QR PNG for instant scanning across PhonePe, GPay, Paytm, FamPay, and BHIM.
 */
export async function renderUpiUriToPng(upiUri: string): Promise<Uint8Array> {
  const buf = await qrToBuffer(upiUri, {
    type: "png",
    width: 1000,
    margin: 4,
    errorCorrectionLevel: "L",
    color: {
      dark: "#000000",
      light: "#FFFFFF",
    },
  });
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Creates a fresh payment order via:
 *   GET https://gateway.anujbots.in/autoqr.php?amount=<amt>&note=<note>&api_key=<KEY>
 */
export async function createGatewayOrderQr(
  cfg: GatewayConfig,
  params: {
    amount: number;
    note?: string;
  },
): Promise<GatewayOrderQrResult> {
  if (!cfg.apiKey || !cfg.apiUrl) {
    return {
      ok: false,
      orderId: "",
      upiId: "",
      amount: params.amount,
      secondsLeft: null,
      upiUri: null,
      qrPng: null,
      error: "GATEWAY_API_KEY or GATEWAY_API_URL is missing.",
    };
  }

  const amtStr = Number.isInteger(params.amount)
    ? String(params.amount)
    : params.amount.toFixed(2);
  const noteStr = (params.note || "zimbola").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "zimbola";

  let requestUrl = "";
  try {
    requestUrl = buildGatewayEndpoint(cfg.apiUrl, "autoqr.php", {
      amount: amtStr,
      note: noteStr,
      api_key: cfg.apiKey,
    });
  } catch (err) {
    return {
      ok: false,
      orderId: "",
      upiId: "",
      amount: params.amount,
      secondsLeft: null,
      upiUri: null,
      qrPng: null,
      error: err instanceof Error ? err.message : "Invalid GATEWAY_API_URL",
    };
  }

  try {
    const res = await fetch(requestUrl, {
      method: "GET",
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(30_000),
    });

    const raw = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      json = null;
    }

    if (!json) {
      return {
        ok: false,
        orderId: "",
        upiId: "",
        amount: params.amount,
        secondsLeft: null,
        upiUri: null,
        qrPng: null,
        raw: raw.slice(0, 1000),
        error: `Non-JSON response (HTTP ${res.status})`,
      };
    }

    const statusVal = String(json["status"] ?? "").toLowerCase();
    const dataObj =
      json["data"] && typeof json["data"] === "object" && !Array.isArray(json["data"])
        ? (json["data"] as Record<string, unknown>)
        : null;

    if ((statusVal !== "success" && json["status"] !== true) || !dataObj) {
      const msg = readField(json, ["message", "msg", "error"]) || `Gateway error (${statusVal || res.status})`;
      return {
        ok: false,
        orderId: "",
        upiId: "",
        amount: params.amount,
        secondsLeft: null,
        upiUri: null,
        qrPng: null,
        raw: raw.slice(0, 1000),
        error: msg,
      };
    }

    const orderId = readField(dataObj, ["order_id", "orderId"]);
    const upiId = readField(dataObj, ["upi_id", "upiId", "pa"]);
    const returnedAmt = Number(readField(dataObj, ["amount", "AMOUNT"]));
    const finalAmount =
      Number.isFinite(returnedAmt) && returnedAmt > 0 ? returnedAmt : params.amount;
    const secLeftNum = Number(readField(dataObj, ["seconds_left", "expires_in", "timeout"]));
    const secondsLeft =
      Number.isFinite(secLeftNum) && secLeftNum >= 30 ? Math.round(secLeftNum) : null;

    if (!orderId || !upiId) {
      return {
        ok: false,
        orderId,
        upiId,
        amount: finalAmount,
        secondsLeft,
        upiUri: null,
        qrPng: null,
        raw: raw.slice(0, 1000),
        error: "Gateway response missing order_id or upi_id.",
      };
    }

    const upiUri = buildGatewayUpiUri(upiId, orderId, finalAmount, cfg.prefillAmount);
    const qrPng = await renderUpiUriToPng(upiUri);

    return {
      ok: true,
      orderId,
      upiId,
      amount: finalAmount,
      secondsLeft,
      upiUri,
      qrPng,
      raw: raw.slice(0, 1000),
    };
  } catch (err) {
    return {
      ok: false,
      orderId: "",
      upiId: "",
      amount: params.amount,
      secondsLeft: null,
      upiUri: null,
      qrPng: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Verifies order payment status via:
 *   GET https://gateway.anujbots.in/autoverify.php?order_id=<oid>&api_key=<KEY>
 *
 * Rules:
 *   - `json.status === true`:
 *       * Exact or OVERPAID (`paidAmount >= expectedAmount`) -> `paid: true` (delivers key)
 *       * UNDERPAID (`paidAmount < expectedAmount`)          -> `paid: false, underpaid: true` (ZERO key)
 *   - `data.status === "EXPIRED"`                            -> `expired: true`
 */
export async function fetchGatewayOrderStatus(
  cfg: GatewayConfig,
  orderId: string,
  expectedAmount: number,
): Promise<GatewayStatusResult> {
  const baseUrl = (cfg.apiUrl || DEFAULT_GATEWAY_API_URL).trim() || DEFAULT_GATEWAY_API_URL;
  if (!cfg.apiKey) {
    return {
      ok: false,
      paid: false,
      underpaid: false,
      expired: false,
      paidAmount: 0,
      status: "MISSING_API_KEY",
      respMsg: "GATEWAY_API_KEY not configured",
      txnId: null,
      payer: null,
      paymentTime: null,
      secondsLeft: null,
      httpStatus: 0,
      endpointUsed: baseUrl,
      raw: "GATEWAY_API_KEY not configured",
    };
  }

  let requestUrl = "";
  try {
    requestUrl = buildGatewayEndpoint(baseUrl, "autoverify.php", {
      order_id: orderId,
      api_key: cfg.apiKey,
    });
  } catch (err) {
    return {
      ok: false,
      paid: false,
      underpaid: false,
      expired: false,
      paidAmount: 0,
      status: "INVALID_API_URL",
      respMsg: err instanceof Error ? err.message : "Invalid GATEWAY_API_URL",
      txnId: null,
      payer: null,
      paymentTime: null,
      secondsLeft: null,
      httpStatus: 0,
      endpointUsed: baseUrl,
      raw: baseUrl,
    };
  }

  try {
    const res = await fetch(requestUrl, {
      method: "GET",
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(30_000),
    });

    const raw = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      json = null;
    }

    if (!json) {
      return {
        ok: false,
        paid: false,
        underpaid: false,
        expired: false,
        paidAmount: 0,
        status: `HTTP_${res.status}`,
        respMsg: "Non-JSON response from payment gateway",
        txnId: null,
        payer: null,
        paymentTime: null,
        secondsLeft: null,
        httpStatus: res.status,
        endpointUsed: baseUrl,
        raw: raw.slice(0, 2500),
      };
    }

    const dataObj =
      json["data"] && typeof json["data"] === "object" && !Array.isArray(json["data"])
        ? (json["data"] as Record<string, unknown>)
        : {};

    const gwStatus = readField(dataObj, ["status", "STATUS"]).toUpperCase();
    const respMsg =
      readField(json, ["message", "msg", "error"]) ||
      readField(dataObj, ["message", "msg"]);
    const rawAmount = readField(dataObj, ["amount", "AMOUNT", "txn_amount", "TXNAMOUNT"]);
    const parsedAmount = rawAmount ? Number(rawAmount) : 0;
    const paidAmount = Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : 0;

    const txnId =
      readField(dataObj, ["utr", "UTR", "bank_txn_id", "BANKTXNID", "txn_id", "TXNID"]) || null;
    const payer = readField(dataObj, ["payer", "payer_name", "vpa"]) || null;
    const paymentTime = readField(dataObj, ["payment_time", "paid_at"]) || null;
    const secLeftNum = Number(readField(dataObj, ["seconds_left", "expires_in"]));
    const secondsLeft =
      Number.isFinite(secLeftNum) && secLeftNum >= 0 ? Math.round(secLeftNum) : null;

    const isSuccess = json["status"] === true;
    let paid = false;
    let underpaid = false;

    if (isSuccess) {
      if (rawAmount) {
        if (paidAmount > 0 && paidAmount >= expectedAmount - 0.001) {
          paid = true;
        } else {
          underpaid = true;
        }
      } else {
        paid = true;
      }
    }

    const expired = !isSuccess && gwStatus === "EXPIRED";

    return {
      ok: true,
      paid,
      underpaid,
      expired,
      paidAmount: paid && paidAmount === 0 ? expectedAmount : paidAmount,
      status: gwStatus || (isSuccess ? "PAID" : "PENDING"),
      respMsg,
      txnId,
      payer,
      paymentTime,
      secondsLeft,
      httpStatus: res.status,
      endpointUsed: baseUrl,
      raw: raw.slice(0, 2500),
    };
  } catch (err) {
    return {
      ok: false,
      paid: false,
      underpaid: false,
      expired: false,
      paidAmount: 0,
      status: "NETWORK_ERROR",
      respMsg: err instanceof Error ? err.message : String(err),
      txnId: null,
      payer: null,
      paymentTime: null,
      secondsLeft: null,
      httpStatus: 0,
      endpointUsed: baseUrl,
      raw: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function verifyGatewayConnection(
  cfg: GatewayConfig,
): Promise<{
  ok: boolean;
  endpointUsed: string;
  detail: string;
}> {
  const endpoint = (cfg.apiUrl || DEFAULT_GATEWAY_API_URL).trim() || DEFAULT_GATEWAY_API_URL;
  if (!cfg.apiKey) {
    return {
      ok: false,
      endpointUsed: endpoint,
      detail: "GATEWAY_API_KEY is missing in Railway Variables.",
    };
  }

  const probeId = `PING${Date.now()}`;
  const st = await fetchGatewayOrderStatus(cfg, probeId, 1);

  if (st.ok) {
    const authErr = /invalid\s*api\s*key|unauthoriz|forbidden/i.test(`${st.status} ${st.respMsg}`);
    if (authErr) {
      return {
        ok: false,
        endpointUsed: st.endpointUsed,
        detail: `Auth rejected: ${st.respMsg || st.status}`,
      };
    }
    return {
      ok: true,
      endpointUsed: st.endpointUsed,
      detail: `AutoVerify API connected (${st.status}${st.respMsg ? ` · ${st.respMsg}` : ""})`,
    };
  }

  return {
    ok: false,
    endpointUsed: st.endpointUsed,
    detail: `${st.status} — ${st.respMsg || st.raw.slice(0, 180)}`,
  };
}
