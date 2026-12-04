---
name: verify
description: Run ResNode Radar (vpsld.com) in a real browser, verify its Vue 3 v2 workbench and snapshot behavior, and inspect the live VPS or legacy Cloudflare deployment.
---

# Runtime Verification (`vpsld.com` v2 Workbench)

ResNode Radar v2 serves a pure-JS **Vue 3.5 + Vite 6 + Element Plus + `@tanstack/vue-virtual`** frontend (`apps/web/`) backed by `packages/contracts`, `apps/collector`, and `apps/server`.

- **Primary Production (`https://vpsld.com/`)**: Built via `npm run build:vps` into `dist/` and served on the Ubuntu VPS behind Nginx + `resnode-radar-stats.service` (`/api/v1/pulse`, `/api/v1/stats`, `/go/:providerId`) and `resnode-radar.service` (20-minute dual-write collector emitting `data/v2/latest.json`, `data/snapshots/<snapshotId>/{snapshot.json,audit/<sourceId>.json}`, and `data/products.json`).
- **Legacy Secondary Edge (`cloudflare/worker.mjs`)**: Built via `npm run build:cloudflare`; only touch or deploy when explicitly requested.

## Launch & Browser Tooling

- **Automated Regression Suite (Headless Chrome E2E)**:
  1. Ensure `data/v2/latest.json` is seeded locally (`npm run monitor:seed-v2`).
  2. Run `npm run test:e2e` (`node apps/web/e2e/browser-e2e.mjs`), which builds `dist/` into an isolated temp directory, starts `createStaticServer`, and verifies desktop/mobile viewports, virtual scroll DOM cap (`< 4,000` nodes), HUD tooltips, focus restoration, 7-day FX fuse, and live `v2 -> v1-fallback` rollback.
- **Interactive Browser Verification in T3 Code**:
  - Only invoke `preview_*` tools when the current turn explicitly asks for browser verification or visual inspection.
  - Start a non-crawling local preview server on a free port (`node scripts/serve-static.mjs --port "${PORT:-0}"` or `npm --workspace @resnode-radar/web run dev -- --host 127.0.0.1 --port "$PORT"`). **Do not** use `npm run serve` for read-only UI checks—`npm run serve` starts the live 20-minute collector daemon (`monitor-daemon.mjs`).
  - Use `preview_status` -> `preview_open` (`target: { kind: "environment-port", port }` for local servers, or `url: "https://vpsld.com/"` for live read-only checks), `preview_snapshot`, `preview_resize`, and `preview_set_appearance`, then `t3_preview_close` any tab opened solely for your check.

## Drive the v2 UI

Wait for `.terminal-table tr[data-product-id]` on desktop (`>= 861px`) or `.plan-card[data-product-id]` on mobile (`<= 860px`).

1. **Telemetry & Honesty**: Confirm plan count, collection timestamp, freshness banner (`> 30m` marks stale), and `/api/v1/pulse` polling. `diagnostic: true` (`blocked` / `error`) records must stay in the `?view=providers` view (`商家名录`), never mixed into purchasable plans on `?view=terminal` (`现货选机`).
2. **Filters & URL State**: Combine lens, region, route, `provTag`, `deal`, currency, and billing filters (`RadarSelect.vue` / `ElSelect`); search a provider alias. Reload and confirm query parameters (`?view=terminal|radar|providers|guide`, `?provTag=`, `?deal=`, `?cmp=`, `?inspect=`) restore cleanly. Clear empty states via the conflict recovery action.
3. **Bookmarks & History**: Toggle a bookmark on desktop and mobile (`Space` / click), open `SavedDrawer` (`ElDrawer`), verify focus returns cleanly on close, and test browser Back/Forward navigation.
4. **Comparison & Virtual Scroll**: Select 4 plans and verify the 5th is capped; open `CompareModal` (`ElDialog`) and close with `Escape`. Scroll the 3,700+ SKU table and confirm `document.querySelectorAll("*").length < 4000`.
5. **Inspector & Lazy Audit Shards**: Open `InspectorDrawer` on a plan and verify lazy loading of `data/snapshots/<snapshotId>/audit/<sourceId>.json` attempt diagnostics; simulate a `503` refresh failure and confirm existing validated inventory remains visible with a warning banner rather than fabricating `unavailable` stock.
6. **Radar, Providers & Guide Views**: Switch `24h` / `72h` / `7天` (`ElSegmented`) in `RadarView` (`?view=radar`, `全网大盘`); inspect source health in `ProvidersView` (`?view=providers`, `商家名录`); verify `GuideView` (`?view=guide`, `避坑口径`) presets and standalone review dossiers (`/reviews/aaitr.html`, `/reviews/lisahost.html`).
7. **Responsive & Dual Theme**: Check `390px`, `768px`, and `1440px` in both light and dark (`data-theme="dark"` + `html.dark`), confirming `document.documentElement.scrollWidth <= window.innerWidth` and zero `pageerror` events.

## Production Verification Gate

Deploying or pushing to VPS (`62.83.135.52`), Cloudflare, Telegram, X, or WeChat is an external write—only execute when explicitly authorized in the current turn.

- **VPS Cutover (`https://vpsld.com/`)**: Follow `docs/vps-deployment.md` (`deploy/vps/cutover.sh`, `rollback.sh`). After an authorized release, verify `DEPLOYED_REVISION`, `/`, `/api/v1/pulse` (`HTTP 200`, fresh `snapshotId`), `/data/v2/latest.json`, `/data/products.json`, `/go/bwh` (`HTTP 302` allowlisted redirect), `sitemap.xml`, `llms.txt`, and `systemctl is-active resnode-radar resnode-radar-stats nginx`.
- **Never Solve CAPTCHAs or Fabricate Coverage**: Provider anti-bot blocks (`blocked`) or upstream errors (`error`) are honest observed outcomes, not deployment failures; never bypass challenges or print credentials/private proxy configs.
