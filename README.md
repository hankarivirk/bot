# ZimbolaClux Telegram Bot — AutoQR UPI Gateway Edition

Integrated with **AutoQR / AutoVerify UPI Gateway** (`https://gateway.anujbots.in/autoqr.php` + `autoverify.php`), Neon PostgreSQL direct key sync, DB-configured Logs Group & Sudo Manager, Telegram Article cards, and `🎉` celebration animations on key delivery.

## Railway Environment Variables
- `BOT_TOKEN`, `ADMIN_ID`, `DATABASE_URL`, `ACCESS_SESSION_SECRET`
- Pre-set defaults (optional overrides): `GATEWAY_API_URL=https://gateway.anujbots.in/`, `GATEWAY_API_KEY`, `GATEWAY_PREFILL_AMOUNT=false`, `ORDER_TIMEOUT_MIN=5`, `POLL_INTERVAL_SEC=5`
- Old Paytm variables (`PAYTM_MID`, `PAYTM_UPI`, `PAYTM_CHECK_API`) are no longer needed and can be removed.

## Logs Group & Sudo Admins (In-Bot Settings — No Env Needed)
- Open `/admin` → **📣 Logs & Sudo** to configure the dedicated **Logs Group** and **Sudo Admins** live in Neon DB.
- Or add the bot to your Logs Group and type `/setlog` (works in normal groups, supergroups, and Forum Topics!).
