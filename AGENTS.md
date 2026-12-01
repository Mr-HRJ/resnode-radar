# ResNode Radar (`vpsld.com`) — Agent Operating Map

> Root map for **Gemini CLI** & **Codex CLI** in T3 Code. Keep under 65 lines.
> Domain traps auto-load from workspace `AGENTS.md` / `GEMINI.md` files (`packages/contracts/`, `apps/collector/`, `apps/server/`, `apps/web/`).

## 1. Progressive Disclosure (Read Before Acting)
- **Product views, 7 store tags, 8 deal tags & honest pricing:** `docs/product-experience.md`
- **Collector cadence (20m), stale window (30m), 7d ECB FX fuse & sources:** `docs/monitoring-spec.md`
- **Production cutover & static allowlist:** `docs/vps-deployment.md`, `docs/cloudflare-deployment.md`
- **Browser runtime verification checklist:** `.claude/skills/verify/SKILL.md`
- **Multi-file / cross-workspace changes (>3 files):** draft `PLANS.md` first before editing source.

## 2. T3 Dual-Model Cross-Play Protocol (Gemini × Codex)
1. **Model & Isolation Routing:** Call `orchestrator_capabilities` once per thread, then target Codex with `{ providerInstanceId: "codex", model: "gpt-6.2-astra", options: { reasoningEffort: "xhigh" } }` (never omit `options`, which defaults to `low`). Use `isolation: "shared"` for all read-only reviews (`role: "review"`, plans, or uncommitted diffs—`worktree` omits uncommitted edits); use `isolation: "worktree"` only for parallel write tasks from a committed base.
2. **5-Field Handoff & Anti-Bloat Convergence:** Inline in every `delegate_task`: (a) goal & acceptance criteria, (b) `base_sha` + owned file allowlist (explicitly excluding unrelated dirty files), (c) trade-offs or prior `P0–P2` fix/objection map, (d) executed check outputs, (e) `PASS | NEEDS_FIX` verdict request. Plan critiques take 1 round; code/release reviews re-delegate fixes via a fresh `delegate_task` until Codex returns `结论：PASS` (prefer Fail-Simple narrow contracts over complex parsers; pause and escalate if >3 rounds remain on hypothetical edge cases, tooling bloats >200 lines, an identical error repeats twice, or an external blocker hits).
3. **Implementation Split by Strength:**
   - **Frontend / UI / Interactions (`apps/web/`):** Gemini implements + verifies live in T3 `preview_*` (`390px` / `768px` / `1440px`, light & `html.dark`, confirming bound URL matches current worktree) → Codex reviews XSS, focus traps & state bugs.
   - **Backend / Contracts / Collector / Scripts (`packages/contracts/`, `apps/collector/`, `apps/server/`, `scripts/`):** Codex implements with strict edge-case tests; a single integrator owns shared contract/lockfile merges → Gemini audits cross-workspace consistency.

## 3. Canonical Verification Commands (Node >= 24, Pure ESM)
- **Fast Gate (~8s, run before every commit):** `npm run check`
- **Full Suite (Node unit + Vitest + Playwright E2E):** `npm test`
- **Snapshot v1 ↔ v2 Lossless Equivalence:** `npm run monitor:validate`
- **Local Static + Pulse Preview (port 0 = OS free port):** `node scripts/serve-static.mjs --port "${PORT:-0}"`

## 4. Non-Negotiable Invariants
1. **Strictly Zero TypeScript:** `0` `.ts`/`.tsx`/`.mts`/`.cts` or `tsconfig*.json` anywhere (`npm run check` fails immediately). Pure JS/MJS + Vue 3 SFCs + Zod contracts only.
2. **Never Symlink `data/` or `dist/`:** `local-data-middleware.js` and `serve-static.mjs` reject symlinks with HTTP `403`. Seed fresh worktrees via `npm run monitor:seed-v2`.
3. **Strict Data Honesty:** Never fabricate stock, prices, restock events, or ratings. `blocked`/`unknown` is never `unavailable`. Stop CNY conversion when ECB FX is `> 7` days old.
4. **Test Integrity (Anti-Reward-Hacking):** Every bug fix adds a test proven `FAIL` on unpatched code. Never delete or weaken existing assertions in `*.test.{js,mjs}` or `browser-e2e.mjs`.
5. **Secrets & External Write Gate:** Never read/print/commit `.local/*`, `docs/server-connection.md`, tokens, or solve CAPTCHAs. Never deploy to VPS (`62.83.135.52`), Cloudflare, X, WeChat, or Telegram unless explicitly authorized in the current turn.
