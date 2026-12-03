# ResNode Radar (`vpsld.com`) — Agent Operating Map

> Root map for **Gemini CLI** & **Codex CLI** in T3 Code. Keep under 65 lines.
> Domain traps auto-load from workspace `AGENTS.md` / `GEMINI.md` files (`packages/contracts/`, `apps/collector/`, `apps/server/`, `apps/web/`).

## 1. Progressive Disclosure (Read Before Acting)
- **Product views, 7 store tags, 8 deal tags & honest pricing:** `docs/product-experience.md`
- **Collector cadence (20m), stale window (30m), 7d ECB FX fuse & sources:** `docs/monitoring-spec.md`
- **Production cutover & static allowlist:** `docs/vps-deployment.md`, `docs/cloudflare-deployment.md`
- **Browser runtime verification checklist:** `.claude/skills/verify/SKILL.md`
- **Multi-file / cross-workspace changes (>3 files):** draft `PLANS.md` first before editing source.

## 2. Module Split (When Delegating; Top-Level Thread Handles Full-Stack Directly)
- **Frontend / UI / Interactions (`apps/web/`):** Verify `390px` / `768px` / `1440px` (light & `html.dark`) in T3 `preview_*` only when browser checks are requested in the current turn; audit XSS, focus traps & state bugs.
- **Backend / Contracts / Collector / Scripts (`packages/contracts/`, `apps/collector/`, `apps/server/`, `scripts/`):** Enforce strict edge-case tests; keep a single integrator for shared contract/lockfile merges.

## 3. Read-Only Verification Commands (Node >= 24, Pure ESM — Safe for Pre-Review)
- **Fast Gate (~8s, run before every commit/review):** `npm run check`
- **Full Suite (Node unit + Vitest + Playwright E2E) & Snapshot Equivalence:** `npm test && npm run monitor:validate`
- **Manual Preview Daemon (do NOT auto-run in finite CLI checks):** `node scripts/serve-static.mjs --port "${PORT:-0}"`

## 4. Non-Negotiable Invariants
1. **Strictly Zero TypeScript:** `0` `.ts`/`.tsx`/`.mts`/`.cts` or `tsconfig*.json` anywhere (`npm run check` fails immediately). Pure JS/MJS + Vue 3 SFCs + Zod contracts only.
2. **Never Symlink `data/` or `dist/`:** `apps/web/src/dev/local-data-middleware.js` and `scripts/serve-static.mjs` reject symlinks with HTTP `403`. Seed fresh worktrees via `npm run monitor:seed-v2`.
3. **Strict Data Honesty:** Never fabricate stock, prices, restock events, or ratings. `blocked`/`unknown` is never `unavailable`. Stop CNY conversion when ECB FX is `> 7` days old.
4. **Test Integrity (Anti-Reward-Hacking):** Every bug fix adds a test proven `FAIL` on unpatched code. Never delete or weaken existing assertions in `*.test.{js,mjs}` or `apps/web/e2e/browser-e2e.mjs`.
5. **Secrets & External Write Gate:** Never read/print/commit `.local/*`, `docs/server-connection.md`, tokens, or solve CAPTCHAs. Never deploy to VPS (`62.83.135.52`), Cloudflare, X, WeChat, or Telegram unless explicitly authorized in the current turn.
