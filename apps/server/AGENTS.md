# Server Workspace Rules (`apps/server`)

- **Symlink & Path-Traversal Hardening:** Static, snapshot, and audit file serving must check `lstatSync` across segments and reject symlinks (including dangling symlinks) and `..` paths with `403`.
- **Affiliate `/go/:providerId` Guard:** Redirects only resolve registered `affiliates-catalog.js` entries; unknown IDs or tampered destinations must never open-redirect.
- **Pulse & Worker Isolation:** `/api/v1/pulse` stays tiny (~300B) and non-blocking; visit stats (`visit-stats-store.js`) and Telegram broadcast (`tg-bot.js`) isolate state locks cleanly on shutdown.
- **Verification:** Run `node --test apps/server/test/*.test.mjs scripts/visit-stats.test.mjs scripts/vps-deployment.test.mjs` after any server route or header change.
