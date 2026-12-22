# Real VPS Monitoring System Spec

## Objective

Build a real, source-backed VPS monitoring site. The public page must display only data produced by the monitor runtime from live provider pages or explicit monitor errors. It must not ship mocked stock, price, route, or status data.

## Directory and public catalog coverage (2026-11-22)

`providers.js` (`packages/contracts/src/providers-catalog.js`) contains 121 deduplicated directory entries (all 117 entries from
the public MeowVPS directory, including both collected and collecting vendors,
merged without duplication with existing site providers), each mapped to at
least one `providerId` in `apps/collector/config/sources.json`. The MeowVPS directory supplies
factual vendor metadata only; stock and prices come from official vendor pages
or the existing explicitly labeled AaITR snapshot adapter.

`public_catalog` walks published links on the configured official hosts, with
bounded page counts and per-origin pacing. It retains partial failures in a
`diagnostic: true` record with `raw.attempts`. Such records are shown in the
provider directory rather than mixed into purchasable plans. `unknown` can also
mean a real plan with public pricing but no usable availability signal.

`collection.pageLimitReached` means more catalog links were discovered than the
per-run budget allowed; it must not be presented as complete SKU coverage.
`stockCount` is null unless an explicit nonnegative quantity is available.
Negative API sentinel values are not displayed as quantities. Shared pricing
contracts (`packages/contracts/src/pricing.js`, re-exported by `pricing.js`) preserve original currencies and only derive a monthly
comparison amount from a known billing period, excluding configurable base
prices.

The v2 frontend (`apps/web/`, compiled via `scripts/build-vps.mjs` for VPS production or `scripts/build-cloudflare.mjs` for the legacy Worker) renders the Vue 3.5 + Element Plus + `@tanstack/vue-virtual` workbench (`apps/web/index.html`) and standalone review dossiers (`apps/web/reviews/*.html`). Four navigable views cover discovery, providers,
observed changes, and buying guidance. See [product behavior](product-experience.md).

## Observed changes and reference exchange rates (2026-11-11, updated for v2 dual-write)

`schemaVersion: 1` (`data/products.json`) retains all existing record fields and adds `events`,
`eventTracking`, and optional `exchangeRates` to the top-level payload, while the v2 publisher (`apps/collector/src/publisher/index.js`) atomically dual-writes `data/v2/latest.json` and `data/snapshots/<snapshotId>/{snapshot.json,audit/<sourceId>.json}`.
`apps/collector/src/events/radar-events.js` (re-exported by `scripts/radar-events.mjs`) compares consecutive observations with unique,
compatible identities and timestamps. Stock events require both observations to
have known states; missing products, unknown/blocked sources, newly discovered
catalogs and Reader snapshots never create apparent restocks or sellouts. Price
events require unchanged currency, billing period and variant specifications.
The first run establishes an empty baseline. Each snapshot carries the newest 300
events, which a busy day can fill in hours, so every publish also rolls them into
`data/v2/events.json` (`apps/collector/src/events/event-history.js`): seven days, at
most 5,000 events (never cutting into the current run), taken from the uncut comparison of the two runs. Its `coverageFrom`
promises that no recorded change at or after that instant is missing. It moves forward
when the list is cut, when a stored copy is damaged, and when collection paused for more
than two hours; older events stay in the list, and readers must say that the time before
`coverageFrom` is incomplete. Snapshots carry the same promise for their own 300 rows as
`eventTracking.completeSince`, omitted while nothing has ever been lost. `renames` lists
plans that kept their identity under a new id, and `startedAt` names the timeline the file
belongs to: readers ignore it when their snapshot has another one. The file is derived, so
losing it never fails a publish; it shortens the coverage, and Telegram alerts fall back to
the 300 events of the snapshot for that run.

`apps/collector/src/fx/fx-rates.js` (re-exported by `scripts/fx-rates.mjs`) reads official ECB daily XML into `data/fx.json` before
scheduled monitoring. `scripts/monitor.mjs` (`apps/collector/src/runner.js`) embeds a validated local snapshot without
making an additional request. Failed FX updates preserve the cache and its
original date. The frontend keeps original bills visible, excludes unknown
cycles and configurable starting prices from monthly estimates, and stops using
foreign exchange rates older than seven days. CNY estimates are not settlement
amounts and exclude fees/taxes.

The visible browser polls `/api/v1/pulse` (falling back to `data/v2/latest.json` or `data/products.json`) every five minutes, downloads immutable `data/snapshots/<snapshotId>/snapshot.json` only when `snapshotId` changes, and marks snapshots older than **30 minutes** (exceeding the **20-minute** production collector cadence) as stale. Refreshing in the browser never triggers a provider crawl. Local bookmarks do not send notifications.

## Current Evidence

| Area | Evidence | Implication |
| --- | --- | --- |
| Entrypoints | `index.html`, `app.js`, `styles.css` static GitHub Pages site | The public UI must stay static and read generated JSON. |
| Core models | Prior `app.js` embedded handwritten products | Replace with `data/products.json` generated by monitor. |
| Runtime/lifecycle | Static GitHub Pages UI; monitor can run from local CLI, backend worker, or GitHub Actions | Keep one monitor command and make scheduler replaceable. |
| Adapters/backends | Live provider pages: VIRCS Inertia JSON, LisaHost WHMCS HTML, Lagom/WHMCS product lists, ZLIDC product-wrap HTML, AaITR Cloudflare challenge plus Reader snapshot | Implement provider adapters with explicit blocked/error states and attempt evidence. |
| Generated/config artifacts | New `monitor/sources.json` and generated `data/products.json` | Config is source list; JSON is runtime projection. |
| Errors/diagnostics | Current UI claimed monitoring without real fetch | Errors must be visible in generated data and UI. |
| Tests/headless | `npm run check` only | Add `monitor:validate` and run monitor in CI/schedule. |
| Open issues/PRs | None | Implement directly in this repo. |

## Reference Models Considered

| Reference | Borrow | Do not copy | Source |
| --- | --- | --- | --- |
| vpsing.de category pages | Category table, last sync, sortable rows, purchase links | Do not copy their exact data, UI, or scrape them as source | `https://vpsing.de/vps/家宽` |
| Provider product pages | Official price, stock/orderability, product name, configuration | Do not infer unavailable fields from marketing copy | VIRCS, LisaHost, ZoroCloud, CstoneCloud, 学长网络, YINNET, PoloCloud, ZLIDC, AaITR |
| GitHub Pages + Actions | Static hosting with scheduled generated JSON commits | Do not run a server that GitHub Pages cannot host | Current repo hosting |

## Chosen Architecture

```text
product/app
  - index.html, app.js, styles.css
  - reads data/products.json only; no embedded product fallback

core/domain
  - monitor record schema inside scripts/monitor.mjs
  - status enum: available, unavailable, unknown, blocked, error

runtime/application
  - scripts/monitor.mjs
  - fetches sources, parses provider responses, writes data/products.json

adapters/backends
  - vircs_inertia_product parser
  - whmcs_group parser
  - lagom_product_list parser for WHMCS/Lagom `.product` and `.package` cards
  - zlidc_product_wrap parser
  - aaitr_store parser with direct HTTP, WHMCS fallback URL, discovery URL, optional headless Chrome probe, and Reader snapshot fallback

plugins/components
  - optional notification hook is future work

testing/headless
  - node --check
  - scripts/validate-monitor-data.mjs
  - one live monitor run before publishing changes
```

## Source Of Truth And Migration Debt

| Contract | Current source of truth | Consumers | Duplicates or forks | Action |
| --- | --- | --- | --- | --- |
| Product source list | `monitor/sources.json` | `scripts/monitor.mjs` | None | Add new providers here. |
| Runtime product state | `data/products.json` | `app.js` | Prior hardcoded `products` array | Delete hardcoded product data. |
| Monitor parser behavior | `scripts/monitor.mjs` | GitHub Action, local CLI | None | Keep parser-specific errors visible. |
| UI schema | `data/products.json` fields | `app.js` | None | Validate before publish. |
| Generated docs/examples | `README.md`, this spec | User/operator | None | Keep commands current. |

## Boundary Contracts

| Contract | Owner | Allowed dependencies | Forbidden dependencies | Tests |
| --- | --- | --- | --- | --- |
| State ownership | `data/products.json` generated by monitor | Live source pages, `monitor/sources.json` | Handwritten product status in `app.js` | `npm run monitor:validate` |
| Lifecycle | Backend worker, GitHub Actions, or local `npm run monitor` | Node fetch, parser adapters, file write, optional headless Chrome probe | UI-side scraping, browser-only scheduler, fake fallback data | live run logs |
| Events/actions | Schedule/manual dispatch | cron, workflow_dispatch | Hidden background state | workflow file |
| Effects/IO | `scripts/monitor.mjs` only | Public HTTP reads (GET, or the published anonymous catalog POST), write JSON | UI mutating monitor data | node checks |
| Errors | Monitor result records | blocked/error rows in JSON and UI | Warning plus fake fallback | validation and UI rendering |
| Config/resources | `monitor/sources.json` | provider adapter name, URL, category | Secrets for public pages | JSON validation |
| Observability | `generatedAt`, source summary, per-record evidence, `evidenceLevel`, `riskTags` | UI summary, records, evidence/risk badges | Silent failures or unlabelled weak evidence | data file inspection |
| Compatibility/API | Static JSON schema | GitHub Pages | Runtime server dependency | curl/browser checks |

## P0/P1/P2 Roadmap

| Priority | Work | Files/modules | Done when | Verification |
| --- | --- | --- | --- | --- |
| P0 | Replace mock table with generated monitor data | `app.js`, `data/products.json` | UI renders only monitor JSON | `npm run monitor && npm run check` |
| P0 | Implement live adapters | `scripts/monitor.mjs`, `scripts/adapters/*.mjs`, `monitor/sources.json` | VIRCS, LisaHost, ZoroCloud, CstoneCloud, 学长网络, YINNET, PoloCloud, ZLIDC produce records; AaITR Reader snapshot or blocked state is visible | inspect generated JSON |
| P0 | Add scheduled publishing | `.github/workflows/monitor.yml` or backend worker | Scheduler can run `npm run monitor && npm run monitor:validate` and publish JSON | live scheduler run |
| P1 — implemented | Record stock and comparable price changes | `scripts/radar-events.mjs`, `data/products.json` | Conservative events persist between scheduled runs | offline multi-run collector tests |
| P1 | Add provider-specific detail pages | `reviews/*.html` | Rows link to source-backed detail | browser QA |
| P2 | Add Telegram/Bark/email notifications | future script | Opt-in alert destination works | secret-backed action |

## AaITR Adapter Contract

AaITR uses WHMCS storefront paths but currently returns Cloudflare challenge pages to this monitor runtime. The adapter must try real routes and record why product data is unavailable instead of inventing stock.

Attempt order:

1. Direct HTTP on `https://www.aaitr.com/store/srv`.
2. Direct HTTP on configured fallbacks: language variants and common `cart.php?gid=` paths.
3. Discovery fetches for `sitemap.xml` and `robots.txt`; discovered AaITR store/cart URLs are tried if present.
4. Optional headless Chrome `--dump-dom` probe for the first configured product URLs.
5. Third-party Reader snapshot for configured public AaITR pages when official direct fetch remains blocked.

If any attempt returns parseable WHMCS product DOM, parse:

- product name from WHMCS product title/header
- price from `¥...CNY` or `...元`
- stock state from `Sold Out`, `Plenty in Stock`, `库存充足`, `售罄`, `缺货`, and order button presence
- order URL from `cart.php?a=add`
- configuration fields from `key: value` lines

If direct/chrome attempts only return challenge pages but Reader snapshot succeeds, output AaITR product rows with evidence `reader_snapshot`, current `status: unknown`, and labels such as `快照: 库存充足（实时库存未确认）`. The quoted historical state is retained as `raw.snapshotStatus`; it does not establish live inventory. Reader snapshot data is not treated as first-party official API data and must not claim precise price or order-link data unless the snapshot contains those fields.

If every attempt fails, output one `blocked` record with `raw.attempts`. Search engine snippets can help discover candidate URLs, but must not be used as stock truth.

## Evidence And Risk Contract

Every monitor record must include:

- `evidenceLevel`: one structured badge describing the strongest evidence behind the row, such as precise stock, official order entry, third-party snapshot, direct fetch blocked, unavailable, or fetch error.
- `riskTags`: one or more structured tags explaining buyer-facing caveats, such as only proving an order path, unstated stock, third-party snapshot, direct fetch blocked, incomplete fields, NAT/shared access, identity requirement, refund limits, or support confirmation.

These labels are evidence and risk signals, not purchase advice.

## Non-Goals

- Do not bypass Cloudflare, CAPTCHA, login, or payment walls.
- Do not claim stock when the official page only proves an order button exists.
- Do not use a reference directory or its reviews as stock or price evidence.
- Do not require a custom server for the first version.

## Open Questions

- Which Grok-discovered provider candidates should be verified next with dedicated parsers: BOILCLOUD, MoonVM, or NiiHost?
- Do you want stock-change notifications through Telegram, Bark, email, or GitHub Issues?
- Do you want monitored products grouped by provider, region, line, or use case?

## Readiness Language

- "Monitoring implemented" means `data/products.json` was generated from live fetches and the UI displays that JSON.
- "Blocked" means the monitor reached a provider page but could not access product data because the provider returned an anti-bot/challenge page.
- "Available" means the parser found a provider-backed positive stock count or an official order path. If stock count is not stated, the status label and evidence say it is an order entry, not a precise stock claim.
