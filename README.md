# ZimbolaClux Telegram Bot — PayU OneAPI Edition (Upgraded from v7)

All original v7 features (colored buttons, expandable blockquotes, tutorial videos, live pricing sync, seller referral links, broadcast, admin panel) preserved 100%, with Cashfree replaced by **PayU OneAPI (Client ID + Client Secret + MID)**:

- **Zero Webhook Required:** Automatic PayU status poller (`POLL_INTERVAL_SEC=8`) + instant user **🔄 Check Payment Status** button + final check right before expiry deliver keys automatically without configuring any PayU webhook!
- **Real Direct Scannable UPI QR:** Playwright opens `payu.in/invoice/...` → clicks `MAKE PAYMENT` → waits for redirect to `api.payu.in/public/#/` → clicks **UPI** → extracts the genuine `upi://pay?...` QR (or white-padded verified PayU QR PNG). Never encodes a website link as a fake QR.
- **5-Min Countdown + In-Place Expired Banner Swap:** Live 2-min & 1-min warnings + PayU server-side link deactivation + in-place `qr-expired.png` / `qr-paid.png` photo replacement.
