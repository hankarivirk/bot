# ZimbolaClux Telegram Bot — Paytm Merchant QR + Check API Edition

Built for **Paytm OrderID + Manual Amount Fill** using `https://thedrunkbots-pay-check-api.onrender.com/?mid=<MID>&oid=<ORDERID>`, Neon PostgreSQL direct key sync, Telegram Article cards (`<blockquote>` / `<blockquote expandable>`), and `🎉` celebration animations on key delivery.

## Railway Environment Variables
- `BOT_TOKEN`, `ADMIN_ID`, `DATABASE_URL`, `ACCESS_SESSION_SECRET`
- `PAYTM_MID`, `PAYTM_UPI`
- Pre-set defaults (no need to change): `PAYTM_CHECK_API=https://thedrunkbots-pay-check-api.onrender.com/`, `PAYTM_PREFILL_AMOUNT=false`, `PAYTM_PAYEE_NAME=Paytm`, `PAYTM_TXN_NOTE=Verified Paytm Account`, `ORDER_TIMEOUT_MIN=5`, `POLL_INTERVAL_SEC=5`

## Logs Group & Sudo Admins (In-Bot Settings — No Env Needed)
- Open `/admin` → **📣 Logs & Sudo** to configure the dedicated **Logs Group** and **Sudo Admins** live in Neon DB.
- Or add the bot to your Logs Group and type `/setlog` (works in normal groups, supergroups, and Forum Topics!).
- All **Payment Success**, **Underpayment**, and **Key Delivery Error** alerts automatically route to the Logs Group (with automatic DM fallback if the group is ever unreachable).
