# ResNode Radar (`vpsld.com`) — Agent Operating Map

> Root map for **Gemini CLI**, **Codex CLI** & **Claude Code** in T3 Code. Keep under 65 lines.
> Domain traps auto-load from workspace `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` files (`packages/contracts/`, `apps/collector/`, `apps/server/`, `apps/web/`).

## 1. Progressive Disclosure (Read Before Acting)
- **Product views, 7 store tags, 8 deal tags & honest pricing:** `docs/product-experience.md`
- **Collector cadence (20m), stale window (30m), 7d ECB FX fuse & sources:** `docs/monitoring-spec.md`
- **Production cutover, ops & static allowlist:** `docs/vps-deployment.md`, `docs/growth-playbook/ops-setup-guide.md`, `docs/cloudflare-deployment.md`
- **Nightly audit & daily community ops automation:** `scripts/nightly-audit.mjs`, `scripts/community-ops-maintain.mjs`
- **Browser runtime verification checklist:** `.claude/skills/verify/SKILL.md`
- **Multi-file / cross-workspace changes (>3 files):** draft `PLANS.md` first before editing source.

## 2. Module Split (When Delegating; Top-Level Thread Handles Full-Stack Directly)
- **Frontend / UI / Interactions (`apps/web/`):** Verify `390px` / `768px` / `1440px` (light & `html.dark`) in T3 `preview_*` only when browser checks are requested in the current turn; audit XSS, focus traps & state bugs.
- **Backend / Contracts / Collector / Scripts (`packages/contracts/`, `apps/collector/`, `apps/server/`, `scripts/`):** Enforce strict edge-case tests; keep a single integrator for shared contract/lockfile merges.

## 3. Verification Commands (Node >= 24, Pure ESM)
- **Strict Zero-Write Checks (safe inside hard read-only sandboxes):** `node --check <file>` on `.js`/`.mjs` files, plus `npm run monitor:validate` when `data/v2/latest.json` is already seeded.
- **Fast Gate (~8s, writes disposable `$TMPDIR` only; tracked tree untouched):** `npm run check`
- **Full Suite (writes disposable `$TMPDIR` fixtures/repos; tracked tree untouched):** `npm test && npm run monitor:validate`
- **Manual Preview Daemon (do NOT auto-run in finite CLI checks):** `node scripts/serve-static.mjs --port "${PORT:-0}"`

## 4. Non-Negotiable Invariants
1. **Strictly Zero TypeScript:** `0` `.ts`/`.tsx`/`.mts`/`.cts` or `tsconfig*.json` anywhere (`npm run check` fails immediately). Pure JS/MJS + Vue 3 SFCs + Zod contracts only.
2. **Never Symlink `data/` or `dist/`:** `apps/web/local-data-middleware.js` and `scripts/serve-static.mjs` reject symlinks with HTTP `403`. Seed fresh worktrees via `npm run monitor:seed-v2`.
3. **Strict Data Honesty:** Never fabricate stock, prices, restock events, or ratings. `blocked`/`unknown` is never `unavailable`. Stop CNY conversion when ECB FX is `> 7` days old.
4. **Test Integrity (Anti-Reward-Hacking):** Every bug fix adds a test proven `FAIL` on unpatched code. Never delete or weaken existing assertions in `*.test.{js,mjs}` or `apps/web/e2e/browser-e2e.mjs`.
5. **Secrets & External Write Gate:** Never read/print/commit `.local/*`, `docs/server-connection.md`, tokens, or solve CAPTCHAs. Never deploy to VPS (`62.83.135.52`), Cloudflare, X, WeChat, or Telegram unless explicitly authorized in the current turn.
