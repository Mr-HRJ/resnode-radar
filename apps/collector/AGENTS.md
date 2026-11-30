# Collector Workspace Rules (`apps/collector`)

- **4-Phase Atomic Publish & Lock Hygiene:** All writes to `data/v2/`, `data/snapshots/`, and `products.json` go through `withPublishLock` (`src/lock.js`). Crash/SIGTERM paths must leave `0` `.tmp` files and `0` stranded `.lock-guard.*.sqlite` files.
- **Event & Status Honesty (`radar-events.js`):** Restock/soldout events require two consecutive known observations (`available` ↔ `unavailable`). Never emit stock events from `unknown`, `blocked`, `error`, newly added catalogs, or Reader fallback snapshots. Price Δ requires identical currency, billing cycle, and variant spec.
- **Origin Pacing & Transport:** Respect per-origin request pacing (`src/pacing/origin-pacer.js`) and bounded `pageLimitReached` budgets. Negative vendor API stock sentinels map to `stockCount: null`, never negative numbers.
- **No Symlinks Under `data/`:** `assertNotSymlinkFile` guards outputs; use `npm run monitor:seed-v2` to populate `data/v2/` locally without hitting live vendors.
