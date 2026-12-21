# ZimbolaClux Telegram Bot — MongoDB Atlas + AutoQR Edition

Integrated with **MongoDB Atlas** (direct key sync with `Pp-main-mongodb.zip` website), **AutoQR / AutoVerify UPI Gateway** (`https://gateway.anujbots.in/autoqr.php` + `autoverify.php` with FamPay key & Auto Amount Fill ON), DB-configured Logs Group & Sudo Manager, Telegram Article cards, and `🎉` celebration animations on key delivery.

## Railway Environment Variables
- `BOT_TOKEN`, `ADMIN_ID`, `ACCESS_SESSION_SECRET`
- `MONGODB_URI` (same MongoDB Atlas URI as Vercel Website — also works if placed in `DATABASE_URL`)
- Optional override: `MONGODB_DB` (defaults to DB name in URI, or `zimbola`)
- Pre-set gateway defaults (optional overrides): `GATEWAY_API_URL=https://gateway.anujbots.in/`, `GATEWAY_API_KEY`, `GATEWAY_PREFILL_AMOUNT=true`, `ORDER_TIMEOUT_MIN=5`, `POLL_INTERVAL_SEC=5`

## MongoDB Atlas Checklist
1. Create a free **M0** cluster on MongoDB Atlas (`cloud.mongodb.com`).
2. Under **Network Access**, add `0.0.0.0/0` (Railway & Vercel use dynamic IPs).
3. Copy the driver connection string (`mongodb+srv://...`) into **both** Vercel (`MONGODB_URI`) and Railway (`MONGODB_URI`).
