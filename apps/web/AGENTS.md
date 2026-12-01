# Web Workbench Rules (`apps/web`)

- **Element Plus On-Demand & Dual Theme:** Pure JS Vue 3.5 SFCs (`0` TypeScript). Use `RadarSelect.vue` (`ElSelect`), `ElDrawer`, `ElDialog`, `ElSegmented`, `ElSwitch`—never raw `<select>`. Keep `data-theme` and `html.dark` synchronized across `index.html` and `reviews/*.html`, mapping `--el-*` tokens in `element-theme.css`.
- **Virtual Scroll & Performance:** Keep `@tanstack/vue-virtual` DOM node count `< 4,000` on full 3,700+ SKU catalogs. Never trigger provider crawls from browser refresh; poll `/api/v1/pulse` and mark snapshots `> 30m` old as stale.
- **Accessibility, URL Sync & Anti-Slop:** Closing drawers/dialogs must release focus traps cleanly and preserve `[data-tag-hud]` (`role="tooltip"`) keyboard focus and `prefers-reduced-motion`. Sync filters, `?deal=`, `?cmp=`, and `?inspect=` with URL query + Back/Forward history.
- **Verification:** Run `npm --workspace @resnode-radar/web run test` + `npm run test:e2e`; when browser verification is requested, visually check `390px`, `768px`, and `1440px` (`scrollWidth <= innerWidth`, light & dark) in T3 `preview_*`.
