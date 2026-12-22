# ResNode Radar

This fork runs at [vpsld.com](https://vpsld.com/) on an Ubuntu VPS
with its own twenty-minute collector. See [production deployment instructions](docs/vps-deployment.md).
The Cloudflare Worker is a legacy deployment; GitHub inventory collection is disabled.
Based on [the original ResNode Radar](https://github.com/majiayu000/resnode-radar),
with its MIT license and copyright notice retained.

[![CI](https://github.com/Mr-HRJ/resnode-radar/actions/workflows/ci.yml/badge.svg)](https://github.com/Mr-HRJ/resnode-radar/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

VPS stock monitor and owner-run review site for Chinese cross-border operators.

[Browse the live inventory](https://vpsld.com/) ·
[Quick start](#quick-start) · [Monitoring contract](docs/monitoring-spec.md)

ResNode Radar tracks provider-backed VPS availability, records parser evidence,
and renders a static frontend for quick comparison. It is intentionally
data-first: no fallback mock products are shown when live provider parsing fails.

## What It Does

- Fetches provider pages from configured sources.
- Parses stock or order-entry evidence.
- Writes normalized monitor data to `data/products.json` and lossless v2 shards under `data/v2/` + `data/snapshots/`.
- Validates generated data before publishing it.
- Serves a compiled Vue 3.5 + Vite 6 static workbench (`apps/web/index.html` -> `dist/`).
- Separates ordinary VPS (`category: vps`) from residential/ISP-focused VPS (`category: home`). IP labels remain an independent filter; a native IP claim alone does not imply residential hosting.
- Provides four complete views: plan discovery, provider directory, observed stock/price changes, and a buying guide.
- Supports shareable region, route, provider, 7-dimension provider tag (`热门顶流` / `老牌稳健` / `原生家宽` / `回国优线` / `大口高配` / `高性价比` / `低价入门`, via `?provTag=`), 8-dimension plan highlight tag (`口碑爆款` / `便宜量大` / `年付特惠` / `高性价比` / `家宽直连` / `性能高配` / `紧俏余量` / `低价入门`, via `?deal=`), IP, currency, billing-cycle and availability filters; desktop tables/cards; responsive mobile cards; local bookmarks; and side-by-side comparison of up to four plans.
- Distinguishes both shop badges and per-plan highlight badges by explicit factual evidence: curated mainstream/veteran brands and scarce signature SKUs for `热门` / `老牌` / `爆款`, whole-shop catalog share and live non-NAT inventory metrics (specs, flagship CPUs, ≥2.5G/10Gbps ports, traffic, annual cycle cost, exact scarce stock, explicit residential+CN-optimized routing, and 7-day ECB FX fuse) for the remaining tags, with bespoke front-positioned animated vector icons, 1-click tag filtering, and live verification HUD popovers + inspector audit cards.
- Preserves original bills and adds an optional CNY monthly estimate using dated ECB reference rates. Unknown cycles, configurable starting prices and unavailable/stale rates do not produce converted estimates.
- Records changes between comparable collector observations, keeping the newest 300 in each snapshot and up to seven days in `data/v2/events.json`, together with the time its coverage really starts. An initial observation establishes a baseline; a missing or blocked product does not become a sellout.

See the [product and interaction notes](docs/product-experience.md) for the browsing flows and data boundaries.

[Desktop preview](apps/web/public/assets/site-desktop.png) · [Mobile preview](apps/web/public/assets/site-mobile.png)

Previews show the checked-in snapshot and its original collection time, not current stock.

## What It Is Not

- Not affiliated with any listed VPS provider.
- Not a guarantee of stock, price, routing quality, or purchase success.
- Not a payment or provisioning system.
- Not a replacement for reading provider terms before ordering.

## Architecture (v2 Pure-JS Monorepo)

ResNode Radar v2 is organized as a pure-JavaScript (`"type": "module"`, zero TypeScript) `npm workspaces` monorepo validated at runtime with **Zod**:

- `packages/contracts`: Shared provider catalog (121 vendors), pricing/FX math, network & IP classification, 7-dimension shop tags, 8-dimension plan highlight tags, URL state serialization, Zod schemas, and lossless `CompactSnapshot` (`v2`) projection/decoding.
- `apps/collector`: 20-minute collector runtime (`config/sources.json`, 7 adapter types × 34 catalog formats, serialized FIFO per-origin pacer, SQLite WAL state, RSS/Atom announcement verifier, and 4-phase crash-resilient dual-write publisher emitting `data/products.json` + immutable `data/snapshots/<snapshotId>/{snapshot.json,audit/<sourceId>.json}` + `.gz` siblings).
- `apps/server`: Zero-blocking HTTP telemetry service (`/api/v1/pulse`, `/api/v1/stats`, `/api/stats`) isolating SQLite WAL writes inside a dedicated `node:worker_threads` worker with bounded unfinished-job backpressure.
- `apps/web`: **Vue 3.5 (`<script setup>` pure JS) + Vite 6 + `@tanstack/vue-virtual`** intelligence workbench (`index.html`) and standalone owner-run review dossiers (`reviews/aaitr.html`, `reviews/lisahost.html`).

Root compatibility shims (`providers.js`, `pricing.js`, `saved.js`, `scripts/*.mjs`) remain intact for existing `systemd` units and CLI workflows.

## Quick Start

Use Node.js 24 or newer.

Install dependencies:

```sh
npm ci --ignore-scripts
```

Seed v2 snapshot shards from `data/products.json`, build assets, run workspace checks & tests, and start a read-only local preview:

```sh
npm run monitor:seed-v2
npm run build:vps
npm run check
npm test
npm run monitor:validate
npm run serve:static
```

Open `http://127.0.0.1:4173/` (`npm run serve` additionally runs the live 20-minute collector daemon).

## Public Site

Nginx serves the website at <https://vpsld.com/> directly from the Ubuntu VPS.
`npm run build:vps` generates production canonical URLs, `sitemap.xml`,
`robots.txt`, and content-versioned assets. Inventory is loaded from the VPS
collector without redeploying the website. See [VPS deployment](docs/vps-deployment.md).
The unfinished review templates retain `noindex` until real test evidence is
added. The committed preview is a screenshot, not a promise of current stock.

## Release Policy

ResNode Radar is published as a source repository and static site project, not
as an npm package. `package.json` stays `private: true` intentionally.

## Local Preview

```sh
npm run assets
npm run monitor
npm run monitor:validate
npm run check
npm run serve
```

Open `http://127.0.0.1:4173/`.

## Data Contract

Provider sources live in `apps/collector/config/sources.json`. Generated monitor output is dual-published to `data/products.json` (`v1`) and `data/v2/latest.json` + `data/snapshots/<snapshotId>/` (`v2` lossless compact snapshot & per-source lazy audit shards).

The public frontend polls `/api/v1/pulse` (falling back to `data/v2/latest.json` or `data/products.json`); it never ships fallback mock products. If a provider blocks scraping or parsing fails, the generated record shows `blocked` or `error` with explicit attempt diagnostics.

Each generated product record should carry enough evidence for a human reader to
distinguish:

- precise positive stock count
- order entry exists but count is unstated
- provider page blocked the parser
- parser failed or produced invalid data

## Update Data

```sh
npm run monitor
npm run monitor:validate
```

## Monitoring

```sh
npm run monitor
npm run monitor:validate
```

Production collection runs every 20 minutes through `resnode-radar.service` on
the VPS. Validated snapshots are atomically written to persistent storage and
served by Nginx. GitHub's `monitor.yml` is intentionally disabled; production
does not use the legacy Worker cron, `data` branch, or `GITHUB_DISPATCH_TOKEN`.
Check the daemon status and published collection timestamp; a configured
schedule alone does not prove a run occurred.

The directory contains 121 unique providers: all 117 entries from the public
[MeowVPS directory](https://meowvps.com/VPS/) observed on 2026-11-22 (64 collected
and 53 marked as collecting), deduplicated and merged with this site's existing
providers and official ZgoCloud, BERO HOST, and Spartan Host catalogs. `providers.js` (`packages/contracts/src/providers-catalog.js`) holds factual directory metadata;
`apps/collector/config/sources.json` configures an automated read for every provider. Directory
inclusion is not a claim that every provider exposes usable stock.

The collector keeps the existing provider adapters and adds bounded official
catalog parsing, USVPS24/NodeMach public page payloads, Miraigrid/100TB/Neburst/Skyline
public product APIs, and dedicated EVOXT, V.PS, ZgoCloud, BERO HOST, Spartan,
and GreenCloud catalog adapters. See [source coverage and collection boundaries](docs/source-coverage.md).
NodeMach replaces the retired VIRCS product endpoints. Public
catalog discovery follows only configured official hosts, excludes checkout and
language mirrors, and spaces requests by 2 seconds (10 seconds for ZoroCloud).
Each generic source checks at most 12 pages unless explicitly configured.

Plans appear in the inventory view; failed reads and unparseable/login-only
catalogs appear in the provider directory with diagnostics. A positive exact
stock count, an official availability flag, and an order link are distinct
signals. No challenge or login is bypassed. A partial crawl may omit product
groups; the provider detail shows that limitation.

The responsive UI supports four views, ordinary/residential categories, provider
aliases and hardware search, region and network-route shortcuts, currency and
billing filters, removable filter chips, pagination, source details, local
bookmarks, and comparison of up to four plans. Filters are represented in the URL.
The browser rereads the published snapshot every five minutes while visible and
marks snapshots older than 30 minutes as stale. Refreshing never triggers a
provider crawl.

Original prices and billing cycles stay visible. `npm run fx:update` reads the
ECB daily XML into `data/fx.json`; the collector embeds valid rates into the
inventory payload. CNY estimates use known fixed billing periods, retain the
reference date, exclude fees/taxes, and stop converting foreign currencies when
rates exceed seven days. A failed FX update preserves the previous reference
date. It does not fabricate rates or block stock collection.

The collector also embeds `events` and `eventTracking`. Only comparable,
chronologically ordered observations can create stock/price events; unknown,
blocked, missing, or third-party snapshot records cannot create apparent
restocks or sellouts. The first run establishes an empty baseline. Bookmarks are
local browser data and do not send email or push notifications.


## License

MIT. See [LICENSE](LICENSE).
