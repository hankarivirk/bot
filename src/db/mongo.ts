import { MongoClient, type Collection, type Db } from "mongodb";

export type DeviceInfoPayload = {
  deviceName?: string;
  osVersion?: string;
  platform?: string;
  browser?: string;
  os?: string;
  screen?: string;
  timezone?: string;
  language?: string;
};

export type AccessKeyRow = {
  id: string;
  key_hash: string;
  key_enc: string | null;
  key_plain: string | null;
  key_label: string | null;
  is_custom: boolean;
  is_paused: boolean;
  paused_at: string | null;
  claimed_device_hash: string | null;
  session_token_hash: string | null;
  prev_session_token_hash: string | null;
  prev_token_expires_at: string | null;
  device_sig_hash: string | null;
  device_fp_hash: string | null;
  claimed_at: string | null;
  last_seen_at: string | null;
  expires_at: string | null;
  login_count: number;
  user_name: string | null;
  user_ip: string | null;
  user_agent: string | null;
  device_info: DeviceInfoPayload | null;
  created_at: string;
};

export type AppSettingRow = {
  key: string;
  value: string;
  updated_at: string;
};

export type RateLimitRow = {
  bucket: string;
  attempts: number;
  window_start: string;
  blocked_until: string | null;
};

export type AuditLogRow = {
  id: string;
  event_type: string;
  actor: string;
  severity: string;
  key_id: string | null;
  summary: string;
  ip: string | null;
  user_agent: string | null;
  created_at: string;
};

export type BotSellerLinkRow = {
  code: string;
  name: string;
  created_by: string;
  created_at: string;
  is_active: boolean;
};

export type BotUserRow = {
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

export type BotOrderRow = {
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

export type MongoCollections = {
  db: Db;
  accessKeys: Collection<AccessKeyRow>;
  appSettings: Collection<AppSettingRow>;
  rateLimits: Collection<RateLimitRow>;
  auditLogs: Collection<AuditLogRow>;
  botSellerLinks: Collection<BotSellerLinkRow>;
  botUsers: Collection<BotUserRow>;
  botOrders: Collection<BotOrderRow>;
};

let clientPromise: Promise<MongoClient> | undefined;
let schemaReadyPromise: Promise<void> | undefined;

export function getMongoUriFromEnv(): string {
  const raw =
    process.env["MONGODB_URI"] ??
    process.env["MONGO_URI"] ??
    process.env["MONGO_URL"] ??
    process.env["DATABASE_URL"];

  if (!raw || !raw.trim()) {
    throw new Error(
      "Missing MONGODB_URI (or DATABASE_URL) environment variable. Add your MongoDB Atlas connection string.",
    );
  }
  const cleaned = raw.trim().replace(/^["']|["']$/g, "");
  if (!/^mongodb(?:\+srv)?:\/\//i.test(cleaned)) {
    throw new Error(
      "Invalid MongoDB URI. Connection string must start with mongodb:// or mongodb+srv://",
    );
  }
  return cleaned;
}

function resolveDbName(uri: string): string {
  const explicit = process.env["MONGODB_DB"]?.trim();
  if (explicit) return explicit;
  try {
    const parsed = new URL(uri);
    const pathDb = parsed.pathname.replace(/^\/+|\/+$/g, "").trim();
    if (pathDb) return decodeURIComponent(pathDb);
  } catch {
    // Fallback to default DB name
  }
  return "zimbola";
}

async function getMongoClient(): Promise<MongoClient> {
  const uri = getMongoUriFromEnv();
  if (!clientPromise) {
    const client = new MongoClient(uri, {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 10_000,
      socketTimeoutMS: 25_000,
    });
    clientPromise = client.connect().catch((err) => {
      clientPromise = undefined;
      throw err;
    });
  }
  return clientPromise;
}

export async function ensureMongoDb(): Promise<MongoCollections> {
  const uri = getMongoUriFromEnv();
  const client = await getMongoClient();
  const db = client.db(resolveDbName(uri));

  const accessKeys = db.collection<AccessKeyRow>("access_keys");
  const appSettings = db.collection<AppSettingRow>("app_settings");
  const rateLimits = db.collection<RateLimitRow>("rate_limits");
  const auditLogs = db.collection<AuditLogRow>("audit_logs");
  const botSellerLinks = db.collection<BotSellerLinkRow>("bot_seller_links");
  const botUsers = db.collection<BotUserRow>("bot_users");
  const botOrders = db.collection<BotOrderRow>("bot_orders");

  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      await Promise.all([
        accessKeys.createIndex({ id: 1 }, { unique: true }),
        accessKeys.createIndex({ key_hash: 1 }, { unique: true }),
        accessKeys.createIndex({ created_at: -1 }),
        accessKeys.createIndex({ claimed_at: -1 }),
        appSettings.createIndex({ key: 1 }, { unique: true }),
        rateLimits.createIndex({ bucket: 1 }, { unique: true }),
        auditLogs.createIndex({ created_at: -1 }),
        auditLogs.createIndex({ event_type: 1, ip: 1, created_at: -1 }),
        botSellerLinks.createIndex({ code: 1 }, { unique: true }),
        botUsers.createIndex({ user_id: 1 }, { unique: true }),
        botUsers.createIndex({ ref_code: 1 }),
        botUsers.createIndex({ first_seen: 1 }),
        botOrders.createIndex({ order_id: 1 }, { unique: true }),
        botOrders.createIndex({ status: 1, created_at: 1 }),
        botOrders.createIndex({ user_id: 1, created_at: -1 }),
        botOrders.createIndex({ ref_code: 1, status: 1 }),
        botOrders.createIndex(
          { txn_id: 1 },
          {
            unique: true,
            partialFilterExpression: { txn_id: { $type: "string" } },
          },
        ),
      ]);

      const nowIso = new Date().toISOString();
      const defaults: Array<[string, string]> = [
        ["buy_key_bot_url", "https://t.me/ZimbolaKeyBot"],
        ["telegram_support_url", "https://t.me/ZimbolaSupport"],
        ["telegram_channel_url", "https://t.me/ZimbolaClux"],
        ["single_price", "99"],
        ["bulk_price", "59"],
      ];

      await Promise.all(
        defaults.map(([key, value]) =>
          appSettings.updateOne(
            { key },
            { $setOnInsert: { key, value, updated_at: nowIso } },
            { upsert: true },
          ),
        ),
      );
    })().catch((err) => {
      schemaReadyPromise = undefined;
      throw err;
    });
  }

  await schemaReadyPromise;
  return {
    db,
    accessKeys,
    appSettings,
    rateLimits,
    auditLogs,
    botSellerLinks,
    botUsers,
    botOrders,
  };
}

export function isMongoDuplicateKeyError(err: unknown): boolean {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return code === 11000 || code === "11000";
  }
  return false;
}
