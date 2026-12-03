import { toBuffer as qrToBuffer } from "qrcode";

export type PaytmConfig = {
  mid: string;
  upiId: string;
  payeeName: string;
  txnNote: string;
  prefillAmount: boolean;
  checkApiUrl: string;
};

export type PaytmOrderQrResult = {
  ok: boolean;
  orderId: string;
  upiUri: string | null;
  qrPng: Uint8Array | null;
  error?: string;
};

export type PaytmStatusResult = {
  ok: boolean;
  paid: boolean;
  underpaid: boolean;
  paidAmount: number;
  status: string;
  respCode: string;
  respMsg: string;
  txnId: string | null;
  bankTxnId: string | null;
  httpStatus: number;
  endpointUsed: string;
  raw: string;
};

export const DEFAULT_PAYTM_CHECK_API = "https://thedrunkbots-pay-check-api.onrender.com/";

export function formatIstTimeShort(date: Date): string {
  const istMs = date.getTime() + 330 * 60 * 1000;
  const d = new Date(istMs);
  let hh = d.getUTCHours();
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ampm = hh >= 12 ? "PM" : "AM";
  hh = hh % 12 || 12;
  return `${hh}:${mm} ${ampm} IST`;
}

/**
 * Builds the exact tested Paytm Merchant UPI URI bound to our Order ID (`tr`):
 *   upi://pay?pa=<UPI_ID>&pn=Paytm&tr=<ORDER_ID>&tn=Verified%20Paytm%20Account
 * Uses encodeURIComponent (%20 for spaces, exact match with Python urllib.parse.quote).
 * Omits &am= by default so buyer manually enters the exact amount on any UPI app.
 */
export function buildPaytmUpiUri(
  cfg: PaytmConfig,
  orderId: string,
  amount: number,
): string {
  const payee = (cfg.payeeName || "Paytm").trim().slice(0, 40) || "Paytm";
  const note = (cfg.txnNote || "Verified Paytm Account").trim().slice(0, 50) || "Verified Paytm Account";

  const parts: string[] = [
    `pa=${encodeURIComponent(cfg.upiId)}`,
    `pn=${encodeURIComponent(payee)}`,
    `tr=${encodeURIComponent(orderId)}`,
    `tn=${encodeURIComponent(note)}`,
  ];

  if (cfg.prefillAmount && Number.isFinite(amount) && amount > 0) {
    parts.push(`am=${encodeURIComponent(amount.toFixed(2))}`);
  }

  return `upi://pay?${parts.join("&")}`;
}

/**
 * Generates crisp 1000x1000 ECC-L QR PNG (matches size=1000x1000&margin=40&ecc=L
 * for ultra-fast scanning across PhonePe, GPay, Paytm, FamPay, and BHIM).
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

export async function createPaytmOrderQr(
  cfg: PaytmConfig,
  params: {
    orderId: string;
    amount: number;
  },
): Promise<PaytmOrderQrResult> {
  if (!cfg.mid || !cfg.upiId) {
    return {
      ok: false,
      orderId: params.orderId,
      upiUri: null,
      qrPng: null,
      error: "PAYTM_MID or PAYTM_UPI is missing.",
    };
  }

  try {
    const upiUri = buildPaytmUpiUri(cfg, params.orderId, params.amount);
    const qrPng = await renderUpiUriToPng(upiUri);
    return {
      ok: true,
      orderId: params.orderId,
      upiUri,
      qrPng,
    };
  } catch (err) {
    return {
      ok: false,
      orderId: params.orderId,
      upiUri: null,
      qrPng: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildCheckApiUrl(baseApi: string, mid: string, orderId: string): string {
  const cleanBase = (baseApi || DEFAULT_PAYTM_CHECK_API).trim() || DEFAULT_PAYTM_CHECK_API;
  const u = new URL(cleanBase);
  u.searchParams.set("mid", mid);
  u.searchParams.set("oid", orderId);
  return u.toString();
}

function readField(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return "";
}

let lastApiActivityMs = 0;
const WARM_PING_COOLDOWN_MS = 180_000; // At most 1 wake-up ping every 3 minutes

/**
 * Non-blocking wake-up ping for Render free-tier Check API when an order QR is created.
 * Globally throttled (1 ping / 3 min) so multiple QR creations never spam the API!
 */
export function warmPaytmCheckApi(cfg: PaytmConfig): void {
  if (!cfg.mid) return;
  const now = Date.now();
  if (now - lastApiActivityMs < WARM_PING_COOLDOWN_MS) return;
  lastApiActivityMs = now;
  try {
    const url = buildCheckApiUrl(cfg.checkApiUrl, cfg.mid, `WARM${now}`);
    void fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(25_000),
    }).catch(() => {});
  } catch {
    // Non-fatal
  }
}

/**
 * Checks Paytm payment status using the configured CHECK_API:
 *   GET https://thedrunkbots-pay-check-api.onrender.com/?mid=<MID>&oid=<ORDERID>
 * Strictly verifies:
 *   1) STATUS === "TXN_SUCCESS"
 *   2) ORDERID === orderId
 *   3) TXNAMOUNT >= expectedAmount (blocks underpaid manual amounts!)
 */
export async function fetchPaytmOrderStatus(
  cfg: PaytmConfig,
  orderId: string,
  expectedAmount: number,
): Promise<PaytmStatusResult> {
  if (!cfg.mid) {
    return {
      ok: false,
      paid: false,
      underpaid: false,
      paidAmount: 0,
      status: "MISSING_MID",
      respCode: "",
      respMsg: "PAYTM_MID not configured",
      txnId: null,
      bankTxnId: null,
      httpStatus: 0,
      endpointUsed: "",
      raw: "PAYTM_MID not configured",
    };
  }

  const baseApi = (cfg.checkApiUrl || DEFAULT_PAYTM_CHECK_API).trim() || DEFAULT_PAYTM_CHECK_API;
  let requestUrl = "";
  try {
    requestUrl = buildCheckApiUrl(baseApi, cfg.mid, orderId);
  } catch (err) {
    return {
      ok: false,
      paid: false,
      underpaid: false,
      paidAmount: 0,
      status: "INVALID_API_URL",
      respCode: "",
      respMsg: err instanceof Error ? err.message : "Invalid PAYTM_CHECK_API URL",
      txnId: null,
      bankTxnId: null,
      httpStatus: 0,
      endpointUsed: baseApi,
      raw: baseApi,
    };
  }

  try {
    const res = await fetch(requestUrl, {
      method: "GET",
      headers: {
        Accept: "application/json, text/plain, */*",
      },
      signal: AbortSignal.timeout(30_000),
    });

    lastApiActivityMs = Date.now();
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
        paidAmount: 0,
        status: `HTTP_${res.status}`,
        respCode: "",
        respMsg: "Non-JSON response from Paytm Check API",
        txnId: null,
        bankTxnId: null,
        httpStatus: res.status,
        endpointUsed: baseApi,
        raw: raw.slice(0, 2500),
      };
    }

    const bodyObj =
      json["body"] && typeof json["body"] === "object"
        ? (json["body"] as Record<string, unknown>)
        : json;

    const status = readField(bodyObj, ["STATUS", "status"]).toUpperCase();
    const respCode = readField(bodyObj, ["RESPCODE", "respCode"]);
    const respMsg = readField(bodyObj, ["RESPMSG", "respMsg"]);
    const returnedOrderId = readField(bodyObj, ["ORDERID", "orderId"]);
    const returnedMid = readField(bodyObj, ["MID", "mid"]);
    const txnAmountRaw = readField(bodyObj, ["TXNAMOUNT", "txnAmount", "AMOUNT", "amount"]);
    const paidAmount = Number(txnAmountRaw);

    const bankTxnId = readField(bodyObj, ["BANKTXNID", "bankTxnId", "UTR", "utr"]) || null;
    const paytmTxnId = readField(bodyObj, ["TXNID", "txnId"]) || null;
    const txnId = bankTxnId || paytmTxnId || null;

    const orderMatches =
      Boolean(returnedOrderId) && returnedOrderId.toUpperCase() === orderId.toUpperCase();
    const midMatches = !returnedMid || returnedMid === cfg.mid;

    const isTxnSuccess = status === "TXN_SUCCESS" && orderMatches && midMatches;
    const amountSufficient =
      Number.isFinite(paidAmount) && paidAmount > 0 && paidAmount >= expectedAmount - 0.001;
    const underpaid =
      isTxnSuccess && Number.isFinite(paidAmount) && paidAmount > 0 && !amountSufficient;

    return {
      ok: true,
      paid: isTxnSuccess && amountSufficient,
      underpaid,
      paidAmount: Number.isFinite(paidAmount) ? paidAmount : 0,
      status: status || "PENDING",
      respCode,
      respMsg,
      txnId,
      bankTxnId,
      httpStatus: res.status,
      endpointUsed: baseApi,
      raw: raw.slice(0, 2500),
    };
  } catch (err) {
    return {
      ok: false,
      paid: false,
      underpaid: false,
      paidAmount: 0,
      status: "NETWORK_ERROR",
      respCode: "",
      respMsg: err instanceof Error ? err.message : String(err),
      txnId: null,
      bankTxnId: null,
      httpStatus: 0,
      endpointUsed: baseApi,
      raw: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function verifyPaytmConnection(
  cfg: PaytmConfig,
): Promise<{
  ok: boolean;
  mid: string;
  upiId: string;
  endpointUsed: string;
  detail: string;
}> {
  if (!cfg.mid || !cfg.upiId) {
    return {
      ok: false,
      mid: cfg.mid,
      upiId: cfg.upiId,
      endpointUsed: cfg.checkApiUrl || DEFAULT_PAYTM_CHECK_API,
      detail: "PAYTM_MID or PAYTM_UPI is missing in Railway Variables.",
    };
  }

  const probeId = `ORD${Date.now()}`;
  const st = await fetchPaytmOrderStatus(cfg, probeId, 1);

  if (st.ok) {
    return {
      ok: true,
      mid: cfg.mid,
      upiId: cfg.upiId,
      endpointUsed: st.endpointUsed,
      detail: `Check API connected (${st.status}${st.respMsg ? ` · ${st.respMsg}` : ""})`,
    };
  }

  return {
    ok: false,
    mid: cfg.mid,
    upiId: cfg.upiId,
    endpointUsed: st.endpointUsed,
    detail: `${st.status} — ${st.respMsg || st.raw.slice(0, 180)}`,
  };
}
