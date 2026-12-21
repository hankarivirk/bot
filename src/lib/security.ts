import { randomUUID, webcrypto } from "node:crypto";
import type { MongoCollections } from "../db/mongo.js";

const LICENSE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars (exact divisor of 256 -> unbiased)
const AUDIT_FLOOD_MAX_PER_WINDOW = 30;
const AUDIT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
let lastAuditCleanupAt = 0;

export async function sha256Hex(value: string): Promise<string> {
  const digest = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Generates a cryptographically strong random license key with 12 random characters
 * grouped as ZIM-XXXX-XXXX-XXXX using webcrypto.getRandomValues (60 bits of entropy).
 */
export function generateRandomLicenseKey(): string {
  const bytes = webcrypto.getRandomValues(new Uint8Array(12));
  let chars = "";
  for (let i = 0; i < bytes.length; i += 1) {
    chars += LICENSE_ALPHABET[(bytes[i] ?? 0) & 31];
  }
  return `ZIM-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

function getRawSessionSecret(): string {
  const raw = process.env["ACCESS_SESSION_SECRET"]?.trim();
  if (!raw || raw.length < 8) {
    throw new Error("ACCESS_SESSION_SECRET is not configured (must match your Website env!).");
  }
  return raw;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

async function getEncryptionKey(): Promise<webcrypto.CryptoKey> {
  const material = await webcrypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`zimbola:aes-key:v1:${getRawSessionSecret()}`),
  );
  return webcrypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptKeyForStorage(plainKey: string): Promise<string> {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const cryptoKey = await getEncryptionKey();
  const cipherBuf = await webcrypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    cryptoKey,
    new TextEncoder().encode(plainKey),
  );
  return `v1:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(cipherBuf))}`;
}

export async function logAuditEvent(
  mongo: MongoCollections,
  params: {
    eventType: string;
    actor: "user" | "admin" | "bot" | "system";
    severity?: "info" | "warn" | "danger";
    keyId?: string | null;
    summary: string;
    ip?: string | null;
    userAgent?: string | null;
  },
): Promise<void> {
  try {
    const normalizedIp = params.ip ?? null;
    const tenMinAgoIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    const recentCount = await mongo.auditLogs.countDocuments({
      event_type: params.eventType,
      ip: normalizedIp,
      created_at: { $gt: tenMinAgoIso },
    });

    if (recentCount >= AUDIT_FLOOD_MAX_PER_WINDOW) {
      return;
    }

    await mongo.auditLogs.insertOne({
      id: randomUUID(),
      event_type: params.eventType,
      actor: params.actor,
      severity: params.severity ?? "info",
      key_id: params.keyId ?? null,
      summary: params.summary.slice(0, 300),
      ip: normalizedIp,
      user_agent: params.userAgent ? params.userAgent.slice(0, 300) : null,
      created_at: new Date().toISOString(),
    });

    const now = Date.now();
    if (now - lastAuditCleanupAt >= AUDIT_CLEANUP_INTERVAL_MS) {
      lastAuditCleanupAt = now;
      const ninetyDaysAgoIso = new Date(now - 90 * 24 * 60 * 60 * 1000).toISOString();
      await mongo.auditLogs.deleteMany({ created_at: { $lt: ninetyDaysAgoIso } });
    }
  } catch {
    // Non-fatal
  }
}
