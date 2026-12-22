import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { PAGE_STEP, formatSnapshotId, projectToCompact, providers } from "@resnode-radar/contracts";
import AnnouncementsCard from "../src/components/radar/AnnouncementsCard.vue";
import { mountApp } from "../src/main.js";
import { mountReviewDossier } from "../src/review-main.js";
import {
  LAST_V2_POINTER_STORAGE_KEY,
  loadRadarSnapshot,
  normalizeSnapshotPayloadSync
} from "../src/services/snapshot-client.js";

function makeCompactBundle(payload, observationsByProduct = new Map()) {
  const v1Sha256 = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const snapshotId = formatSnapshotId(payload.generatedAt, v1Sha256);
  const { snapshot, audits } = projectToCompact(payload, {
    v1Sha256,
    snapshotId,
    observationsByProduct
  });
  const pointer = {
    schemaVersion: 2,
    dictVersion: 1,
    mode: "v2",
    snapshotId,
    v1Sha256,
    generatedAt: payload.generatedAt,
    publishedAt: payload.publishedAt || payload.generatedAt,
    snapshotPath: `data/snapshots/${snapshotId}/snapshot.json`,
    auditDirPath: `data/snapshots/${snapshotId}/audit`
  };
  return { snapshotId, v1Sha256, pointer, snapshot, audits };
}

function makeBasePayload(now = Date.now()) {
  const generatedAt = new Date(now - 5 * 60_000).toISOString();
  const fxDate = new Date(now).toISOString().slice(0, 10);
  return {
    schemaVersion: 1,
    generatedAt,
    sourceCount: 4,
    summary: { total: 4, available: 2, unavailable: 0, unknown: 1, blocked: 1, error: 0 },
    eventTracking: {
      startedAt: new Date(now - 86_400_000).toISOString(),
      retentionDays: 7,
      limit: 300
    },
    exchangeRates: {
      base: "CNY",
      date: fxDate,
      rates: { CNY: 1, USD: 7.0, EUR: 7.6 }
    },
    events: [
      {
        id: "ev-1",
        type: "restock",
        at: new Date(now - 25 * 60_000).toISOString(),
        productId: "home-att",
        providerId: "usvps24",
        provider: "USVPS24(干杯Cloud)",
        name: "加州 AT&T 双ISP 家宽",
        region: "美国",
        price: "$20/month",
        priceValue: 20,
        currency: "USD",
        stockCount: 4,
        orderUrl: "https://usvps24.com/order/1"
      },
      {
        id: "ev-2",
        type: "price",
        at: new Date(now - 80 * 60_000).toISOString(),
        productId: "dc-native",
        providerId: "zorocloud",
        provider: "ZoroCloud",
        name: "JP-CN2-Starter",
        region: "日本",
        price: "¥39/月",
        priceValue: 39,
        previousPrice: "¥49/月",
        previousPriceValue: 49,
        currency: "CNY",
        stockCount: null,
        orderUrl: "https://my.zorocloud.com/order/jp"
      },
      {
        id: "ev-offline",
        type: "soldout",
        at: new Date(now - 120 * 60_000).toISOString(),
        productId: "removed-sku",
        providerId: "dmit",
        provider: "DMIT",
        name: "HKG.Pro.Archived",
        region: "香港",
        price: "$39.9/month",
        priceValue: 39.9,
        currency: "USD",
        stockCount: 0,
        orderUrl: ""
      }
    ],
    products: [
      {
        id: "home-att",
        sourceId: "usvps24",
        providerId: "usvps24",
        provider: "USVPS24(干杯Cloud)",
        category: "home",
        adapter: "public_catalog",
        sourceUrl: "https://usvps24.com/",
        fetchedAt: generatedAt,
        region: "美国",
        route: "AT&T 双 ISP 住宅 IP",
        name: "加州 AT&T 双ISP 家宽",
        hardware: "2 vCPU / 4 GB RAM / 40 GB NVMe",
        bandwidth: "500 Mbps / 2 TB",
        price: "$20/month",
        priceValue: 20,
        currency: "USD",
        status: "available",
        statusLabel: "库存 4",
        stockCount: 4,
        orderUrl: "https://usvps24.com/order/1",
        evidence: "Official API stock=4",
        evidenceLevel: { value: "stock-count", label: "精确库存 4", className: "is-count", rank: 1 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }],
        raw: {
          features: { ASN: "AS7018 AT&T" },
          attempts: [{ strategy: "direct", statusCode: 200, ok: true, url: "https://usvps24.com/api" }]
        }
      },
      {
        id: "dc-native",
        sourceId: "zoro",
        providerId: "zorocloud",
        provider: "ZoroCloud",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: "https://my.zorocloud.com/",
        fetchedAt: generatedAt,
        region: "日本东京",
        route: "电信 CN2 GIA 原生 IP",
        name: "JP-CN2-Starter",
        hardware: "2 vCPU / 2 GB RAM / 30 GB SSD",
        bandwidth: "200 Mbps / 1 TB",
        price: "¥39/月",
        priceValue: 39,
        currency: "CNY",
        status: "available",
        statusLabel: "可订购",
        stockCount: null,
        orderUrl: "https://my.zorocloud.com/order/jp",
        evidence: "WHMCS cart button",
        evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      },
      {
        id: "bwh-ams-hit",
        sourceId: "bwh-limited-pids",
        providerId: "bwh",
        provider: "搬瓦工(BWH)",
        category: "vps",
        adapter: "whmcs_pid",
        sourceUrl: "https://bwh81.net/",
        fetchedAt: generatedAt,
        region: "荷兰阿姆斯特丹",
        route: "CN2 GIA / 9929 / CMIN2",
        name: "The Amsterdam Plan",
        hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
        bandwidth: "2.5 Gbps / 1000 GB",
        price: "$39/year",
        priceValue: 39,
        currency: "USD",
        status: "available",
        statusLabel: "可订购",
        stockCount: null,
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=151",
        evidence: "PID 151 available",
        evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      },
      {
        id: "diag-dmit",
        sourceId: "dmit-main",
        providerId: "dmit",
        provider: "DMIT",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: generatedAt,
        region: "美国",
        route: "",
        name: "DMIT 官方源抓取诊断",
        hardware: "",
        bandwidth: "",
        price: "",
        priceValue: null,
        currency: "",
        status: "blocked",
        statusLabel: "直连受阻",
        stockCount: null,
        diagnostic: true,
        httpStatus: 403,
        evidence: "Cloudflare challenge",
        evidenceLevel: { value: "blocked", label: "直连受阻", className: "is-blocked", rank: 5 },
        riskTags: [{ value: "waf-blocked", label: "官方源受阻", severity: "high" }],
        raw: {
          attempts: [
            {
              strategy: "direct",
              statusCode: 403,
              ok: false,
              url: 'https://www.dmit.io/cart.php?x=<script>alert(1)</script>'
            }
          ]
        }
      }
    ]
  };
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => {
      map.set(String(k), String(v));
    },
    removeItem: (k) => {
      map.delete(String(k));
    },
    clear: () => {
      map.clear();
    }
  };
}

function ensureWebStorage() {
  if (typeof window.localStorage?.clear !== "function") {
    const ls = makeMemoryStorage();
    Object.defineProperty(window, "localStorage", { configurable: true, writable: true, value: ls });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: ls });
  } else {
    window.localStorage.clear();
  }
  if (typeof window.sessionStorage?.clear !== "function") {
    const ss = makeMemoryStorage();
    Object.defineProperty(window, "sessionStorage", { configurable: true, writable: true, value: ss });
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, writable: true, value: ss });
  } else {
    window.sessionStorage.clear();
  }
}

function setupHostDom(pathAndQuery = "/") {
  globalThis.__RADAR_DISABLE_AUTO_MOUNT__ = true;
  ensureWebStorage();
  window.innerWidth = 1440;
  window.innerHeight = 900;
  const rel = pathAndQuery.startsWith("http")
    ? new URL(pathAndQuery).pathname + new URL(pathAndQuery).search
    : pathAndQuery;
  window.history.replaceState(null, "", rel);
  document.head.innerHTML = `<meta name="radar-base" content="./" />`;
  document.body.className = "";
  document.body.innerHTML = `<div id="app" data-app-root></div>`;
  return document.querySelector("[data-app-root]");
}

async function flushUi(app = null) {
  if (app?.refresh) {
    await app.refresh(false);
  }
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

const activeApps = [];
afterEach(() => {
  while (activeApps.length) {
    activeApps.pop().dispose();
  }
  vi.restoreAllMocks();
});

describe("Workbench navigation and discovery", () => {
  async function openWorkbench(url = "/", width = 1440, payload = makeBasePayload()) {
    setupHostDom(url);
    window.innerWidth = width;
    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);
    return app.store;
  }

  it("shows removable desktop constraints even when specs are closed and preserves other URL state", async () => {
    const store = await openWorkbench("/?minP=9&maxP=60&mem=2&cycle=monthly&fixedPrice=1&sort=cny-asc");
    const chip = (key) => document.querySelector(`[data-filter-dock] [data-remove-filter="${key}"]`);
    expect(document.querySelector("[data-specs-panel]")).toBeNull();
    expect(chip("priceRange")?.textContent).toContain("9–60");
    expect(chip("memory")?.textContent).toContain("2GB");
    expect(chip("fixedPriceOnly")?.textContent).toContain("明码固定周期");
    chip("priceRange").focus();
    chip("priceRange").click();
    await nextTick();
    expect(chip("priceRange")).toBeNull();
    expect(document.activeElement).toBe(chip("cycle"));
    expect(store.state.filters).toMatchObject({ minPrice: "", maxPrice: "", memory: "2", cycle: "monthly" });
    expect(window.location.search).not.toMatch(/minP|maxP/);
    expect(window.location.search).toContain("sort=cny-asc");
    document.querySelector("[data-action='toggle-quick-fixed']").click();
    await nextTick();
    expect(chip("fixedPriceOnly")).toBeNull();
    expect(window.location.search).not.toContain("fixedPrice");
  });

  it("keeps one stock control and a visible budget on the desktop dock, with niche filters counted in the panel", async () => {
    const store = await openWorkbench("/?noNat=1&opt=3net");
    const dock = document.querySelector("[data-filter-dock]");
    const header = document.querySelector("[data-app-header]");
    expect(dock.querySelector("[data-filter-select='budget']")).toBeTruthy();
    for (const demoted of ["[data-filter-select='status']", "[data-action='set-opt']", "[data-action='toggle-quick-nonat']"]) {
      expect(dock.querySelector(demoted)).toBeNull();
    }
    expect(dock.querySelector("[data-panel-filter-count]").textContent).toBe("2");
    dock.querySelector("[data-action='toggle-specs-expand']").click();
    await nextTick();
    const panel = dock.querySelector("[data-specs-panel]");
    expect(panel.querySelector("[data-filter-select='status']")).toBeTruthy();
    expect(panel.querySelector("[data-opt='3net']").getAttribute("aria-pressed")).toBe("true");
    panel.querySelector("[data-action='toggle-quick-nonat']").click();
    panel.querySelector("[data-opt='3net']").click();
    await nextTick();
    expect(store.state.filters).toMatchObject({ noNat: false, opt: "all" });
    expect(dock.querySelector("[data-panel-filter-count]")).toBeNull();
    // Header counters used to wipe every chosen filter on click.
    expect([...header.querySelectorAll("[data-stat]")].map((b) => b.dataset.stat)).toEqual(["blocked"]);
    expect(header.querySelector("[data-live-clock]")).toBeNull();
  });

  it("places the filtered event ribbon after the dock so filters never move under the pointer", async () => {
    await openWorkbench("/?status=all");
    const ribbon = document.querySelector("[data-live-ribbon].is-filtered");
    const dock = document.querySelector("[data-filter-dock]");
    const canvas = document.querySelector("[data-terminal-canvas]");
    expect(dock.compareDocumentPosition(ribbon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(ribbon.compareDocumentPosition(canvas) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("only offers a Telegram watch link for the official plan, not its temporary Reader snapshot", async () => {
    const payload = makeBasePayload();
    payload.products.find((p) => p.id === "home-att").raw = { strategy: "reader_snapshot" };
    payload.products.push({ ...payload.products.find((p) => p.id === "dc-native"), id: "test-idx-2", sourceId: "test" });
    const store = await openWorkbench("/", 1440, payload);
    store.openInspector("dc-native");
    await flushUi();
    expect(document.querySelector("[data-watch-link]")?.href).toContain("?start=w_");
    store.openInspector("home-att");
    await flushUi();
    expect(store.state.inspectId).toBe("home-att");
    expect(document.querySelector("[data-watch-link]")).toBeNull();
    store.openInspector("test-idx-2");
    await flushUi();
    expect(document.querySelector("[data-watch-link]")).toBeNull();
  });

  it("flags saved plans that changed since the drawer was last closed, and only those", async () => {
    const payload = makeBasePayload();
    const store = await openWorkbench("/", 1440, payload);
    const badge = () => document.querySelector("[data-saved-updates]");
    const keyOf = (id) => store.plans.value.find((p) => p.id === id)._key;
    store.toggleSave(keyOf("dc-native"));
    store.toggleSave(keyOf("home-att"));
    await nextTick();
    // Events already visible when the plan was saved are not news.
    expect(badge()).toBeNull();

    const at = new Date(Date.parse(payload.generatedAt) + 60_000).toISOString();
    payload.generatedAt = at;
    payload.events = [{ ...payload.events[0], id: "ev-new", at }, ...payload.events];
    await store.refreshSnapshot({ force: true });
    await flushUi();
    expect(badge().textContent.trim()).toBe("1");
    const opener = document.querySelector("[data-action='open-saved']");
    expect(opener.getAttribute("aria-label")).toContain("1 款有新异动");
    opener.click();
    await flushUi();
    const cards = [...document.querySelectorAll("[data-saved-backdrop] .insp-card")];
    expect(cards.map((c) => Boolean(c.querySelector("[data-saved-update]")))).toEqual([true, false]);
    expect(cards[0].textContent).toContain("加州 AT&T");
    expect(cards[0].querySelector("[data-saved-update]").textContent).toContain("补货");

    store.setSavedDrawerOpen(false);
    await nextTick();
    expect(badge()).toBeNull();
    const seen = JSON.parse(window.localStorage.getItem("resnode-radar:saved-seen:v1"));
    expect(Object.values(seen)).toEqual([Date.parse(at), Date.parse(at)]);
  });

  it("says how far back the event records really go, and fills the week from the history file", async () => {
    const now = Date.now();
    const payload = makeBasePayload(now);
    payload.eventTracking.startedAt = new Date(now - 30 * 86_400_000).toISOString();
    payload.events = Array.from({ length: 300 }, (_, i) => {
      const at = new Date(now - (i + 1) * 4 * 60_000).toISOString();
      return { ...payload.events[0], id: `${at}|restock|gone-${i}`, at, productId: `gone-${i}` };
    });
    payload.generatedAt = new Date(now - 60_000).toISOString();
    const { snapshotId, pointer, snapshot } = makeCompactBundle(payload);
    const at = new Date(now - 5 * 86_400_000).toISOString();
    let history = null;
    const requested = [];
    const fetchImpl = async (input) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("data/v2/events.json")) {
        return history ? Response.json(history) : new Response("", { status: 404 });
      }
      if (url.includes(`${snapshotId}/snapshot.json`)) return Response.json(snapshot);
      if (url.includes("latest.json")) return Response.json(pointer);
      return new Response("", { status: 404 });
    };
    const open = async (url) => {
      setupHostDom(url);
      const app = mountApp({ fetchImpl, statsEndpoint: "" });
      activeApps.push(app);
      await flushUi(app);
      return app.store;
    };
    const wantsHistory = () => requested.some((url) => url.includes("data/v2/events.json"));

    await open("/");
    expect(wantsHistory()).toBe(false);
    await open("/?view=radar");
    expect(wantsHistory()).toBe(true);
    // 300 rows reach back 20 hours, not a week.
    expect(document.querySelector("[data-radar-coverage]").textContent).toContain("前的记录不完整");
    expect(document.querySelector(".radar-hit-count strong").textContent).toBe("300");

    history = {
      schemaVersion: 1,
      startedAt: payload.eventTracking.startedAt,
      generatedAt: payload.generatedAt,
      coverageFrom: new Date(now - 7 * 86_400_000).toISOString(),
      events: [...payload.events, { ...payload.events[0], id: `${at}|restock|old`, at, productId: "old" }]
    };
    await open("/?view=radar");
    expect(document.querySelector("[data-radar-coverage]")).toBeNull();
    expect(document.querySelector(".radar-hit-count strong").textContent).toBe("301");
  });

  it("offers full billing, inventory, watchlist and datacenter controls on a phone", async () => {
    const store = await openWorkbench("/", 390);
    const sheet = document.querySelector("[data-mobile-filter-sheet]");
    document.querySelector("[data-action='open-mobile-rail']").click();
    await nextTick();
    for (const field of ["cycle", "status"]) {
      expect(sheet.querySelector(`[data-filter-select="${field}"] [role='combobox']`)).toBeTruthy();
    }
    sheet.querySelector("[data-track='vps']").click();
    for (const field of ["fixedPriceOnly", "savedOnly"]) {
      sheet.querySelector(`[data-filter-toggle="${field}"] input`).click();
      await nextTick();
      expect(store.state.filters[field]).toBe(true);
    }
    expect(store.state.filters.track).toBe("vps");
    expect(window.location.search).toContain("saved=1");
    expect(window.location.search).toContain("fixedPrice=1");
    expect(document.querySelector(".mobile-quick-bar [data-filter-select='sort']")).toBeTruthy();
    expect(document.querySelector(".mobile-quick-bar [data-action='copy-share-url']")).toBeTruthy();
    expect(document.querySelector("[data-zero-results]")?.textContent).toContain("还没有收藏");
    sheet.querySelector("[data-action='reset-filters']").click();
    await nextTick();
    expect(store.filteredTerminalPlans.value.length).toBe(3);
  });

  it("matches multiple search terms consistently in suggestions and results with keyboard access", async () => {
    const store = await openWorkbench();
    store.setPaletteOpen(true, "9929   搬瓦工");
    await flushUi();
    const plan = document.querySelector("[data-action='palette-plan']");
    expect(plan?.getAttribute("data-product-id")).toBe("bwh-ams-hit");
    const input = document.querySelector("[data-palette-input]");
    input.focus();
    const arrow = (key, isComposing = false) =>
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, isComposing, bubbles: true, cancelable: true }));
    arrow("ArrowDown", true);
    expect(document.activeElement).toBe(input);
    arrow("ArrowDown");
    expect(document.activeElement).toBe(document.querySelector("[data-action='palette-filter-q']"));
    arrow("ArrowUp");
    expect(document.activeElement).toBe(input);
    arrow("Enter");
    await nextTick();
    expect(store.filteredTerminalPlans.value.map((p) => p.id)).toEqual(["bwh-ams-hit"]);
  });

  it("explains that palette search from the directory keeps existing plan filters", async () => {
    const store = await openWorkbench("/?view=providers&cycle=annual");
    store.setPaletteOpen(true, "9929");
    await flushUi();
    expect(document.querySelector(".palette-results .palette-group-label").textContent).toContain("选机列表");
    expect(document.querySelector("[data-action='palette-filter-q']").textContent).toContain("保留选机筛选条件");
    document.querySelector("[data-palette-input]").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await nextTick();
    expect(store.state.view).toBe("terminal");
    expect(store.state.filters).toMatchObject({ cycle: "annual", q: "9929" });
  });

  it("keeps results stable when saving without a saved-only filter and exposes column sort state", async () => {
    const store = await openWorkbench();
    const initial = store.filteredTerminalPlans.value;
    store.toggleSave(initial[0]._key);
    expect(store.filteredTerminalPlans.value).toBe(initial);
    const price = document.querySelector("[data-sort-col='price']");
    price.click();
    await nextTick();
    expect(price.closest("th").getAttribute("aria-sort")).toBe("ascending");
    price.click();
    await nextTick();
    expect(price.closest("th").getAttribute("aria-sort")).toBe("descending");
    document.querySelector("[data-sort-col='stock']").click();
    await nextTick();
    expect(document.querySelector("th.col-stock").getAttribute("aria-sort")).toBe("descending");
    expect(document.querySelector("th.col-price").hasAttribute("aria-sort")).toBe(false);
    store.updateFilters({ savedOnly: true });
    expect(store.filteredTerminalPlans.value).toEqual([initial[0]]);
    store.toggleSave(initial[0]._key);
    expect(store.filteredTerminalPlans.value).toHaveLength(0);
  });

  it("limits Tab stops to visible or distinct events, and distinguishes historical inventory from a purchase", async () => {
    const payload = makeBasePayload();
    payload.products[1].status = "unavailable";
    payload.products[1].statusLabel = "缺货";
    payload.events = payload.events.slice(0, 2);
    const store = await openWorkbench("/?status=all", 1440, payload);
    const tabbable = (selector) => [...document.querySelectorAll(selector)].filter((b) => b.tabIndex >= 0);
    expect(tabbable(".live-capsule-item")).toHaveLength(1);
    expect(tabbable(".live-ticker-item")).toHaveLength(2);
    for (const layout of ["table", "grid"]) {
      store.setLayout(layout);
      await nextTick();
      const row = document.querySelector("[data-action='inspect-plan'][data-product-id='dc-native']");
      expect(row.querySelector("a.btn-buy-cta")?.textContent).toContain("核验");
      expect(row.querySelector("a.btn-buy-cta")?.getAttribute("rel")).toContain("noopener");
    }
  });

  it("distinguishes unknown inventory from available stock awaiting verification", async () => {
    const payload = makeBasePayload();
    Object.assign(payload.products[1], { status: "unknown", statusLabel: "库存未公开" });
    payload.products[0].verification = { state: "unverified", verifiedAt: null };
    const store = await openWorkbench("/?status=unknown", 1440, payload);
    expect(store.filteredTerminalPlans.value.map((p) => p.id)).toEqual(["dc-native"]);
    const selectors = document.querySelectorAll("[data-filter-select='status']");
    expect(selectors.length).toBeGreaterThan(0);
    for (const select of selectors) expect(select.textContent).toContain("状态未知");
    expect(document.querySelector("[data-remove-filter='status']").textContent).toContain("状态未知");
    expect(document.querySelector(".stock-stack .pill").textContent.trim()).toBe("状态未知");
    store.updateFilters({ status: "available" });
    await nextTick();
    expect(document.querySelector("tr[data-product-id='dc-native']")).toBeNull();
    expect(document.querySelector("tr[data-product-id='home-att'] .stock-stack .pill").textContent.trim()).toBe("待核验");
  });

  it("marks expired and individually unverified stock consistently while keeping last known counts", async () => {
    const payload = makeBasePayload();
    payload.products[1].verification = { state: "unverified", verifiedAt: null };
    const store = await openWorkbench("/", 1440, payload);
    const find = (id) => document.querySelector(`[data-action='inspect-plan'][data-product-id='${id}']`);
    expect(find("home-att").querySelector(".stock-stack").textContent).toContain("紧俏现货");
    expect(find("dc-native").querySelector(".stock-stack").textContent).toContain("待核验");
    expect(find("dc-native").querySelector(".btn-buy-cta").textContent).toContain("核验");
    store.tickClock(Date.parse(payload.generatedAt) + 31 * 60_000);
    await nextTick();
    for (const layout of ["table", "grid"]) {
      store.setLayout(layout);
      await nextTick();
      const row = find("home-att");
      expect(row.querySelector(".stock-stack").textContent).toContain("快照余 4");
      expect(row.querySelector(".stock-stack").textContent).toContain("待核验");
      expect(row.querySelector(".btn-buy-cta").textContent).toContain("核验");
      expect(row.querySelector(".stock-stack .radar-ping-dot")).toBeNull();
    }
    store.toggleSave(store.plans.value.find((p) => p.id === "home-att")._key);
    store.setSavedDrawerOpen(true);
    await flushUi();
    expect(document.querySelector("[data-saved-backdrop]").textContent).toContain("待核验");
  });

  it("keeps different verification ages visible when comparing otherwise equal stock", async () => {
    const payload = makeBasePayload();
    payload.products[1].fetchedAt = new Date(Date.now() - 40 * 60_000).toISOString();
    const store = await openWorkbench("/", 1440, payload);
    for (const id of ["dc-native", "bwh-ams-hit"]) store.toggleCompare(store.plans.value.find((p) => p.id === id)._key);
    store.setCompareOpen(true);
    store.toggleCompareDiffOnly();
    await flushUi();
    const stock = [...document.querySelectorAll(".compare-table tr")].find((row) => row.textContent.includes("库存与证据等级"));
    expect(stock.textContent).toContain("库存待核验");
    expect(stock.textContent).toContain("可订购");
    expect(stock.classList.contains("is-diff")).toBe(true);
    store.tickClock(Date.parse(payload.generatedAt) + 31 * 60_000);
    await nextTick();
    expect(stock.classList.contains("is-same-hidden")).toBe(true);
  });

  it("keeps events outside the seven-day window out of live indicators and the event tape", async () => {
    const payload = makeBasePayload();
    payload.events[0].at = new Date(Date.now() - 8 * 86400_000).toISOString();
    payload.events[1].at = new Date(Date.now() + 10 * 60_000).toISOString();
    payload.events = payload.events.slice(0, 2);
    const store = await openWorkbench("/", 1440, payload);
    expect(document.querySelector(".live-capsule-item")).toBeNull();
    expect(document.querySelector(".live-ticker-item")).toBeNull();
    expect(document.querySelector(".ws-nav [data-nav-view='radar'] .ws-tab-count")).toBeNull();
    expect(document.querySelector(".spotlight-cta strong").textContent).toBe("0");
    store.setView("radar");
    await flushUi();
    expect(document.querySelectorAll(".tape-row")).toHaveLength(0);
    expect(document.querySelector("[data-radar-type='all'] .kpi-val").textContent).toBe("0");
  });

  it("offers an actionable empty tape and only resets filters when other events exist", async () => {
    const store = await openWorkbench("/?view=radar&radarQ=none-match");
    const empty = () => document.querySelector(".empty-state-card");
    empty().querySelector("[data-action='reset-radar']").click();
    await nextTick();
    expect(document.querySelectorAll(".tape-row")).toHaveLength(3);
    store.tickClock(store.nowMs.value + 8 * 86400_000);
    await nextTick();
    expect(empty().querySelector("[data-action='reset-radar']")).toBeNull();
    expect(empty().textContent).toContain("快照已过期");
    expect(empty().querySelector("[data-action='refresh-snapshot']")).toBeTruthy();
    expect(document.querySelector(".radar-deck-title").textContent).not.toContain("实时");
    expect(document.querySelector(".deck-stat-grid").textContent).toContain("快照在售");
  });

  it("links the quiet seven-day tape to plan discovery without a redundant filter reset", async () => {
    const payload = makeBasePayload();
    payload.events = [];
    const store = await openWorkbench("/?view=radar", 390, payload);
    const empty = document.querySelector(".empty-state-card");
    expect(empty.textContent).toContain("近 7 天没有记录");
    expect(empty.querySelector("[data-action='reset-radar']")).toBeNull();
    empty.querySelector("[data-nav-view='terminal']").click();
    await nextTick();
    expect(store.state.view).toBe("terminal");
  });

  it("does not imply current collection or inventory on other views after expiry", async () => {
    const store = await openWorkbench("/?view=providers");
    const card = () => document.querySelector(".provider-card[data-provider-id='bwh']");
    expect(card().textContent).toContain("正常采集");
    store.tickClock(store.nowMs.value + 36 * 60_000);
    await nextTick();
    expect(card().textContent).toContain("快照过期");
    expect(card().textContent).not.toContain("正常采集");
    expect(document.querySelector(".provider-card[data-provider-id='dmit']").textContent).toContain("受阻");
    store.setView("guide");
    await flushUi();
    expect(document.querySelector("[data-preset='exact-stock'] .preset-live-cnt").textContent).toContain("快照");
    store.setPaletteOpen(true);
    await flushUi();
    expect(document.querySelector(".palette-results").textContent).not.toContain("精确库存现货");
  });

  it("can pause live updates without stopping the data clock and gives each workspace a tab title", async () => {
    const store = await openWorkbench();
    const original = document.title;
    const toggle = document.querySelector('[data-action="toggle-event-motion"]');
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    toggle.click();
    await nextTick();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".live-ticker-ribbon").classList.contains("is-paused")).toBe(true);
    store.setView("providers");
    await flushUi();
    expect(document.title).toContain("商家名录");
    store.setView("terminal");
    await nextTick();
    expect(document.title).toBe(original);
    expect(document.querySelector(".live-ticker-ribbon").classList.contains("is-paused")).toBe(true);
    store.tickClock(store.nowMs.value + 8 * 86400_000);
    await nextTick();
    expect(document.querySelector(".live-ticker-ribbon")).toBeNull();
  });

  it("starts a new workspace at the top without scrolling on in-place filter changes", async () => {
    const store = await openWorkbench();
    const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    vi.spyOn(window, "scrollY", "get").mockReturnValue(6100);
    store.setView("providers");
    expect(scroll).toHaveBeenCalledWith({ top: 0, behavior: "instant" });
    scroll.mockClear();
    store.patchProviders({ q: "Lisa" });
    expect(scroll).not.toHaveBeenCalled();
    store.drillProvider("lisahost");
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it("pages the full event tape, searches beyond page one and resets the page with each filter", async () => {
    const payload = makeBasePayload();
    payload.events = [
      ...Array.from({ length: 2 * PAGE_STEP }, (_, i) => ({
        ...payload.events[0],
        at: new Date(Date.now() - (i + 1) * 30_000).toISOString(),
        id: `recent-${i}`,
        name: `加州套餐 ${i}`
      })),
      payload.events[1]
    ];
    const store = await openWorkbench("/?view=radar", 1440, payload);
    const rows = () => document.querySelectorAll(".tape-row");
    expect(rows()).toHaveLength(PAGE_STEP);
    expect(document.querySelector(".radar-hit-count strong").textContent).toBe(String(payload.events.length));
    document.querySelector('[data-page="2"]').click();
    await nextTick();
    expect(window.location.search).toContain("radarPage=2");
    expect(rows()[0].textContent).toContain(`加州套餐 ${PAGE_STEP}`);
    document.querySelector('[data-page="3"]').click();
    await nextTick();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain("JP-CN2-Starter");
    store.patchRadar({ q: "日本  ZoroCloud" });
    await nextTick();
    expect(window.location.search).not.toContain("radarPage");
    expect(document.querySelector(".result-pager")).toBeNull();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].getAttribute("data-product-id")).toBe("dc-native");
  });

  it("keeps radar metrics within the time window and labels expired inventory for verification", async () => {
    const payload = makeBasePayload(Date.now() - 36 * 60_000);
    payload.events[0].at = new Date(Date.now() - 36 * 3600_000).toISOString();
    const store = await openWorkbench("/?view=radar&radarWin=24h", 1440, payload);
    const count = (type) => document.querySelector(`[data-radar-type='${type}'] .kpi-val`).textContent;
    expect(count("all")).toBe("2");
    expect(count("restock")).toBe("0");
    const priceRow = document.querySelector(".tape-row[data-product-id='dc-native']");
    expect(priceRow.querySelector(".col-tape-status").textContent).toContain("核验");
    expect(priceRow.querySelector(".btn-buy-cta").textContent).toContain("核验");
    store.patchRadar({ window: "7d", q: "美国" });
    await nextTick();
    expect(count("all")).toBe("1");
    expect(count("restock")).toBe("1");
    expect(count("price")).toBe("0");
  });

  it("restores provider pages from a link, clamps out-of-range pages, and searches all providers", async () => {
    const store = await openWorkbench("/?view=providers&provPage=2");
    const cards = () => [...document.querySelectorAll(".provider-card")];
    const page = () => document.querySelector(".result-pager [aria-current='page']")?.textContent;
    expect(page()).toBe("2");
    expect(cards()).toHaveLength(PAGE_STEP);
    const second = cards()[0].dataset.providerId;
    store.setProvidersSort("name-asc");
    await nextTick();
    expect(page()).toBe("1");
    expect(window.location.search).not.toContain("provPage");
    window.history.replaceState(null, "", "/?view=providers&provPage=2");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await nextTick();
    expect(cards()[0].dataset.providerId).toBe(second);
    window.history.replaceState(null, "", "/?view=providers&provPage=999");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await nextTick();
    const last = Math.ceil(providers.length / PAGE_STEP);
    expect(page()).toBe(String(last));
    expect(window.location.search).toContain(`provPage=${last}`);
    store.patchProviders({ q: "搬瓦工  BWH" });
    await nextTick();
    expect(cards().map((el) => el.dataset.providerId)).toEqual(["bwh"]);
    expect(window.location.search).not.toContain("provPage");
  });

  it("only advertises a comparable monthly minimum and preserves source prices without fresh FX", async () => {
    const payload = makeBasePayload();
    payload.exchangeRates.date = "2000-01-01";
    await openWorkbench("/?view=providers", 1440, payload);
    const usdCard = document.querySelector(".provider-card[data-provider-id='bwh']");
    expect(usdCard.querySelector(".prov-sample-price").textContent).toContain("$39");
    expect(usdCard.querySelector(".prov-price-floor")).toBeNull();
    const cnyCard = document.querySelector(".provider-card[data-provider-id='zorocloud']");
    expect(cnyCard.querySelector(".prov-price-floor").textContent).toMatch(/月均.*39/);
  });

  it("counts only official order evidence as L2 when a plan is unverified", async () => {
    const payload = makeBasePayload();
    payload.products[2].evidenceLevel = { value: "unverified", label: "未核验", rank: 6 };
    payload.products[2].statusLabel = "需核验";
    await openWorkbench("/?view=guide", 1440, payload);
    const l2 = [...document.querySelectorAll(".anatomy-row")].find((el) => el.textContent.includes("L2"));
    expect(l2.querySelector(".anatomy-quote").textContent).toMatch(/当前\s*1\s*款/);
  });

  it("uses real route availability in the guide and shares a single monthly budget limit", async () => {
    const store = await openWorkbench("/?view=guide");
    const cn2 = document.querySelector("[data-action='guide-jump-route'][data-route='cn2']").closest(".route-ladder-row");
    expect(cn2.querySelector(".ladder-col-meter")?.textContent).toMatch(/在售.*2\s*\/\s*3/s);
    document.querySelector("[data-preset='budget-monthly']").click();
    await nextTick();
    expect(store.state.filters).toMatchObject({ budget: "all", maxPrice: "60", fixedPriceOnly: true, cycle: "monthly" });
    expect(window.location.search).not.toContain("budget=");
    expect(store.filteredTerminalPlans.value.map((p) => p.id)).toEqual(["dc-native"]);
  });
});

describe("AnnouncementsCard XSS & rendering guarantees", () => {
  it("escapes hostile titles, strips javascript: URLs, and renders baseline/soldout badges", () => {
    const at = "2026-11-24T10:00:00.000Z";
    const items = [
      {
        id: "xss",
        title: '<img src=x onerror="alert(1)">',
        url: "javascript:alert(1)",
        source: "Official Feed",
        trust: "official",
        firstSeenAt: at,
        baseline: true,
        candidates: [
          {
            provider: "Vendor",
            url: "https://vendor.example/cart.php?pid=42",
            verification: { state: "verified", status: "unavailable", checkedAt: at }
          }
        ]
      },
      ...Array.from({ length: 48 }, (_, i) => ({
        id: `ann-${i}`,
        title: `Announcement ${i}`,
        url: `https://news.example/${i}`,
        source: "Official Feed",
        firstSeenAt: at,
        candidates: []
      }))
    ];
    const wrapper = mount(AnnouncementsCard, {
      props: {
        feed: {
          sources: [{ id: "s1", name: "Official Feed", status: "ok", checkedAt: at }],
          items
        }
      }
    });

    const html = wrapper.html();
    expect(html).not.toContain("<img");
    expect(html).not.toContain("javascript:");
    expect(wrapper.text()).toContain("售罄");
    expect(wrapper.text()).toContain("首次导入");
    expect(wrapper.text()).toContain("Announcement 47");
    wrapper.unmount();
  });
});

describe("Vue 3 Workbench + Dual-Protocol v2 Snapshot Architecture", () => {
  it("loads v2 CompactSnapshot via /api/v1/pulse, skips unchanged polls, lazy-loads Inspector audit, and recovers on 404 AUDIT_EXPIRED", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-25T12:00:00.000Z");
    const v1PayloadA = makeBasePayload(now);
    const {
      snapshotId: snapIdA,
      pointer: pointerA,
      snapshot: compactA,
      audits: auditsA
    } = makeCompactBundle(
      v1PayloadA,
      new Map([
        ["home-att", [{ at: v1PayloadA.generatedAt, status: "available", stockCount: 4, price: "$20/month" }]]
      ])
    );

    const v1PayloadB = makeBasePayload(now + 60_000);
    v1PayloadB.products[0].stockCount = 2;
    v1PayloadB.products[0].statusLabel = "库存 2";
    const {
      snapshotId: snapIdB,
      pointer: pointerB,
      snapshot: compactB,
      audits: auditsB
    } = makeCompactBundle(v1PayloadB);

    let currentSnap = snapIdA;
    let expireAuditA = false;
    const fetchedUrls = [];
    const statsCalls = [];
    let recordedPv = 1520;
    let recordedUv = 410;

    const fetchMock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (u.endsWith("/api/v1/stats")) {
        const method = (init?.method || "GET").toUpperCase();
        statsCalls.push(method);
        if (method === "POST") {
          recordedPv += 1;
          recordedUv += 1;
        }
        return Response.json({
          schemaVersion: 1,
          day: "2026-11-25",
          todayPv: recordedPv,
          todayUv: recordedUv,
          totalPv: 25000 + (recordedPv - 1520),
          totalUv: 6800 + (recordedUv - 410)
        });
      }
      if (u.endsWith("/api/v1/pulse")) {
        const activePointer = currentSnap === snapIdA ? pointerA : pointerB;
        return Response.json({
          ...activePointer,
          stats: {
            schemaVersion: 1,
            day: "2026-11-25",
            todayPv: recordedPv,
            todayUv: recordedUv,
            totalPv: 25000,
            totalUv: 6800
          }
        });
      }
      if (u.endsWith(`/${snapIdA}/snapshot.json`)) return Response.json(compactA);
      if (u.endsWith(`/${snapIdB}/snapshot.json`)) return Response.json(compactB);
      if (u.endsWith(`/${snapIdA}/audit/usvps24.json`)) {
        if (expireAuditA) return new Response("Not Found", { status: 404 });
        return Response.json(auditsA.get("usvps24"));
      }
      if (u.endsWith(`/${snapIdB}/audit/usvps24.json`)) {
        return Response.json(auditsB.get("usvps24"));
      }
      if (u.endsWith(`/${snapIdB}/audit/bwh-limited-pids.json`)) {
        return Response.json(auditsB.get("bwh-limited-pids"));
      }
      return new Response("Not Found", { status: 404 });
    });

    const app = mountApp({
      fetchImpl: fetchMock,
      initialNowMs: now
    });
    activeApps.push(app);
    await flushUi(app);

    expect(app.store.state.protocolMode).toBe("v2");
    expect(app.store.state.snapshotId).toBe(snapIdA);
    // Even though /api/v1/pulse returned stats, a brand-new session MUST still send 1 POST to /api/v1/stats!
    expect(statsCalls).toEqual(["POST"]);
    expect(document.querySelector("[data-stat-visits]")?.textContent).toBe("1521");
    expect(document.querySelectorAll(".terminal-table tr[data-product-id]").length).toBe(3);

    // Bidirectional viewport resize across 860px breakpoint (1440 -> 390 -> 720 -> 1440) switches table <-> cards reactively!
    window.innerWidth = 390;
    window.dispatchEvent(new Event("resize"));
    await nextTick();
    expect(document.querySelector(".terminal-table")).toBeNull();
    expect(document.querySelectorAll(".plan-card[data-product-id]").length).toBe(3);

    window.innerWidth = 720;
    window.dispatchEvent(new Event("resize"));
    await nextTick();
    expect(document.querySelector(".terminal-table")).toBeNull();
    expect(document.querySelectorAll(".plan-card[data-product-id]").length).toBe(3);

    window.innerWidth = 1440;
    window.dispatchEvent(new Event("resize"));
    await nextTick();
    expect(document.querySelectorAll(".terminal-table tr[data-product-id]").length).toBe(3);
    expect(document.querySelectorAll(".plan-card[data-product-id]").length).toBe(0);

    // Unchanged snapshotId on poll must NOT re-download snapshot.json!
    const countBeforePoll = fetchedUrls.filter((u) => u.endsWith("/snapshot.json")).length;
    expect(countBeforePoll).toBe(1);
    await app.refresh(false);
    expect(fetchedUrls.filter((u) => u.endsWith("/snapshot.json")).length).toBe(1);

    // Opening Inspector lazy-loads per-source audit shard (HTTP attempts + observations)
    document.querySelector("tr[data-product-id='home-att']").click();
    await flushUi();
    expect(document.querySelector("[data-inspector-backdrop]")?.hidden).toBe(false);
    expect(document.querySelector("[data-inspector-attempts]")?.textContent).toContain("HTTP 200 OK");
    expect(document.querySelector("[data-inspector-observations]")?.textContent).toContain("(余 4)");

    // Close inspector, simulate server advancing to snapIdB and GC'ing snapIdA's uncached audit shard
    document.querySelector("[data-action='close-inspector']").click();
    await flushUi();
    currentSnap = snapIdB;
    expireAuditA = true;

    // Inspecting bwh-ams-hit (uncached shard) when snapIdA expired (404) triggers coordinated full refresh to snapIdB!
    fetchMock.mockImplementationOnce(async (url) => {
      fetchedUrls.push(String(url));
      return new Response("Not Found", { status: 404 });
    });
    document.querySelector("tr[data-product-id='bwh-ams-hit']").click();
    await flushUi();
    await flushUi(app);

    expect(app.store.state.snapshotId).toBe(snapIdB);
    expect(document.querySelector("tr[data-product-id='home-att']")?.textContent).toContain("余 2");

    // Incompatible dictVersion or unknown mode in pulse/latest MUST fail closed (code: "SCHEMA") EVEN WHEN snapshotId === currentSnapshotId!
    for (const badPointer of [
      { ...pointerB, dictVersion: 99 },
      { ...pointerB, mode: "future-mode" },
      { ...pointerB, schemaVersion: 99 }
    ]) {
      await expect(
        loadRadarSnapshot({
          currentSnapshotId: snapIdB,
          fetchImpl: async (url) =>
            String(url).endsWith("/api/v1/pulse")
              ? Response.json(badPointer)
              : new Response("Not Found", { status: 404 })
        })
      ).rejects.toMatchObject({ code: "SCHEMA" });

      await expect(
        loadRadarSnapshot({
          currentSnapshotId: snapIdB,
          fetchImpl: async (url) =>
            String(url).endsWith("/api/v1/pulse")
              ? new Response("Unavailable", { status: 503 })
              : Response.json(badPointer)
        })
      ).rejects.toMatchObject({ code: "SCHEMA" });
    }

    fetchMock.mockImplementationOnce(async () => Response.json({ ...pointerB, dictVersion: 99 }));
    await app.refresh(false);
    expect(app.store.state.errorDetail?.code).toBe("SCHEMA");

    // Re-mounting within the same sessionStorage on the same day must NOT issue a duplicate POST hit!
    app.dispose();
    activeApps.pop();
    document.body.innerHTML = `<div id="app" data-app-root></div>`;
    const appReloaded = mountApp({
      fetchImpl: fetchMock,
      initialNowMs: now
    });
    activeApps.push(appReloaded);
    await flushUi(appReloaded);
    expect(statsCalls.filter((m) => m === "POST").length).toBe(1);
  });

  it("falls back to latest.json on /api/v1/pulse 503 and honors rollback mode: v1-fallback to data/products.json", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-25T12:00:00.000Z");
    const v1Payload = makeBasePayload(now);
    const { snapshotId: snapId, pointer: validPointer, snapshot: compact } = makeCompactBundle(v1Payload);

    let rollbackActive = false;
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/api/v1/pulse")) {
        return new Response("Bad Gateway", { status: 503 });
      }
      if (u.endsWith("/data/v2/latest.json")) {
        if (rollbackActive) {
          return Response.json({
            schemaVersion: 2,
            mode: "v1-fallback",
            updatedAt: new Date(now + 120_000).toISOString(),
            fallbackPath: "data/products.json"
          });
        }
        return Response.json(validPointer);
      }
      if (u.endsWith(`/${snapId}/snapshot.json`)) {
        return Response.json(compact);
      }
      if (u.endsWith("/data/products.json")) {
        const rolled = makeBasePayload(now + 120_000);
        rolled.products[0].name = "Rollback V1 Verified Plan";
        return Response.json(rolled);
      }
      return new Response("Not Found", { status: 404 });
    });

    const app = mountApp({ fetchImpl: fetchMock, initialNowMs: now, statsEndpoint: "" });
    activeApps.push(app);
    await flushUi(app);

    expect(app.store.state.protocolMode).toBe("v2");
    expect(document.body.textContent).toContain("加州 AT&T 双ISP 家宽");

    // Flip latest.json to v1-fallback -> already-open v2 tab switches cleanly to data/products.json!
    rollbackActive = true;
    await app.refresh(false);
    await flushUi(app);

    expect(app.store.state.protocolMode).toBe("v1");
    expect(document.body.textContent).toContain("Rollback V1 Verified Plan");
  });

  it("re-evaluates 7-day ECB FX expiration immediately via tickClock even when snapshotId never changes", async () => {
    setupHostDom("https://vpsld.com/");
    const day0 = Date.parse("2026-11-20T12:00:00.000Z");
    const payload = makeBasePayload(day0);
    payload.exchangeRates.date = "2026-11-20";

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: day0,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    // Initially FX is fresh -> USD $20/month converts to ￥140/月
    expect(document.querySelector("tr[data-product-id='home-att']")?.textContent).toContain("折合");
    expect(document.querySelector("[data-status-banner]")).toBeNull();

    // Advance reactive clock past 7-day FX expiration without changing snapshotId!
    const day9 = Date.parse("2026-11-29T01:00:00.000Z");
    app.store.tickClock(day9);
    await nextTick();

    expect(document.querySelector("[data-status-banner]")?.textContent).toContain("已超 7 天有效期");
    expect(document.querySelector("tr[data-product-id='home-att']")?.textContent).not.toContain("折合 ￥140");

    // Also verify when an in-flight snapshot fetch crosses the 7-day FX expiration boundary BEFORE committing!
    app.dispose();
    activeApps.pop();
    setupHostDom("https://vpsld.com/");
    let resolveInFlightFetch = null;
    const appInFlight = mountApp({
      endpoint: "data/products.json",
      fetchImpl: () =>
        new Promise((resolve) => {
          resolveInFlightFetch = () => resolve(Response.json(payload));
        }),
      initialNowMs: day0,
      statsEndpoint: ""
    });
    activeApps.push(appInFlight);
    await Promise.resolve();
    // Advance clock past 7-day FX boundary WHILE initial snapshot request is still awaiting network response!
    appInFlight.store.tickClock(day9);
    resolveInFlightFetch();
    await flushUi(appInFlight);

    expect(document.querySelector("[data-status-banner]")?.textContent).toContain("已超 7 天有效期");
    expect(document.querySelector("tr[data-product-id='home-att']")?.textContent).not.toContain("折合 ￥140");
    // Subsequent tickClock must remain fused
    appInFlight.store.tickClock(day9 + 30_000);
    await nextTick();
    expect(document.querySelector("tr[data-product-id='home-att']")?.textContent).not.toContain("折合 ￥140");
  });

  it("compacts the FX-expired price sub-label without losing the dated reason, mutes zero-count deal chips, and explains the FX gate", async () => {
    setupHostDom("https://vpsld.com/");
    const day0 = Date.parse("2026-11-20T12:00:00.000Z");
    const payload = makeBasePayload(day0);
    payload.exchangeRates.date = "2026-11-20";

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: day0,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    const dealChips = () => [
      ...document.querySelectorAll("[data-filter-dock] [data-action='set-deal']:not([data-deal='all'])")
    ];
    // Fresh FX: no gate hint, and `is-empty` tracks the live count of every highlight chip exactly.
    expect(document.querySelector("[data-filter-dock] [data-deal-fx-gate]")).toBeNull();
    expect(dealChips().length).toBe(8);
    for (const chip of dealChips()) {
      const count = Number(chip.querySelector(".f-cnt")?.textContent.trim());
      expect(chip.classList.contains("is-empty")).toBe(count === 0);
    }

    // Cross the 7-day ECB boundary -> foreign-currency rows stop converting.
    app.store.tickClock(Date.parse("2026-11-29T01:00:00.000Z"));
    await nextTick();

    const sub = document.querySelector("tr[data-product-id='home-att'] .price-sub");
    // Visible label fits the narrow price cell; the dated ECB reason stays one hover away.
    expect(sub?.textContent.trim()).toBe("汇率超期 · 停算");
    expect(sub?.classList.contains("is-warn")).toBe(true);
    expect(sub?.getAttribute("title")).toContain("2026-11-20");
    expect(sub?.getAttribute("title")).toContain("停止外币折算");

    // All 8 plan tags require a valid FX snapshot -> every chip is muted and the gate is explained.
    expect(document.querySelector("[data-filter-dock] [data-deal-fx-gate]")?.textContent).toContain(
      "亮点标签暂停核验"
    );
    expect(dealChips().every((chip) => chip.classList.contains("is-empty"))).toBe(true);

    // The active chip is never muted, even at 0 results (so the selected state stays legible).
    dealChips()[0].click();
    await nextTick();
    expect(dealChips()[0].classList.contains("is-active")).toBe(true);
    expect(dealChips()[0].classList.contains("is-empty")).toBe(false);
  });

  it("remeasures a collapsed warning and starts a new warning in its collapsed state", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-20T12:00:00Z");
    const expired = now + 9 * 86_400_000;
    const payload = makeBasePayload(now);
    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: expired,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    const list = document.querySelector("#status-banner-text");
    const toggle = () => document.querySelector("[data-action='toggle-status-banner']");
    let contentHeight = 100;
    Object.defineProperties(list, {
      scrollHeight: { get: () => contentHeight },
      clientHeight: { get: () => Math.min(contentHeight, 54) }
    });
    window.dispatchEvent(new Event("resize"));
    await nextTick();
    toggle().click();
    await nextTick();
    contentHeight = 30;
    window.dispatchEvent(new Event("resize"));
    toggle().click();
    await flushUi();
    expect(toggle()).toBeNull();

    contentHeight = 100;
    window.dispatchEvent(new Event("resize"));
    await nextTick();
    toggle().click();
    await nextTick();
    app.store.tickClock(now);
    await flushUi();
    expect(document.querySelector("[data-status-banner]")).toBeNull();
    app.store.tickClock(expired);
    await flushUi();
    expect(document.querySelector("[data-status-banner]").classList.contains("is-collapsed")).toBe(true);
  });

  it("reports missing FX data accurately in desktop and mobile filters", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-20T12:00:00Z");
    const payload = makeBasePayload(now);
    delete payload.exchangeRates;
    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    for (const scope of ["[data-filter-dock]", "[data-mobile-filter-sheet]"]) {
      expect(document.querySelector(`${scope} [data-deal-fx-gate]`)?.textContent).toContain("汇率快照缺失");
    }
    document.querySelector("[data-action='toggle-specs-expand']").click();
    await nextTick();
    expect(document.querySelector("[data-specs-panel] .price-range-box")?.title).toContain("汇率快照缺失");
  });

  it("preserves track isolation, zero-result relaxation, shop & deal tags, URL sync, command palette, compare, watchlist, and [data-tag-hud] a11y/XSS", async () => {
    setupHostDom("https://vpsld.com/?cmp=nonexistent-key&compareOpen=1");
    const now = Date.parse("2026-11-25T12:00:00.000Z");
    const payload = makeBasePayload(now);
    // Inject hostile tag text probe via product name to verify [data-tag-hud] never executes HTML
    payload.products.push({
      ...payload.products[1],
      id: "dpnet-big",
      providerId: "dpnet",
      provider: "DPNET",
      name: "DPNET 2C4G Unlimited",
      region: "德国",
      route: "BGP",
      hardware: "2 vCPU / 4 GB RAM / 50 GB SSD",
      bandwidth: "1000 Mbps / Unlimited",
      price: "$2.00/month",
      priceValue: 2.0,
      currency: "USD"
    });

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi();

    // Invalid ?cmp= deep link must NOT leave body.scroll-locked
    expect(document.body.classList.contains("scroll-locked")).toBe(false);

    // Track isolation: "home" shows AT&T residential and excludes ZoroCloud DC native IP
    document.querySelector("[data-filter-dock] [data-action='set-track'][data-track='home']").click();
    await nextTick();
    expect(window.location.href).toContain("track=home");
    expect(document.querySelector("tr[data-product-id='home-att']")).not.toBeNull();
    expect(document.querySelector("tr[data-product-id='dc-native']")).toBeNull();

    // Mutually exclusive filter -> zero results + 1-click relaxation
    document.querySelector("[data-filter-dock] [data-action='set-route'][data-route='cn2']").click();
    await nextTick();
    expect(document.querySelector("[data-zero-results]")).not.toBeNull();
    document.querySelector("[data-action='apply-relaxation']").click();
    await nextTick();
    expect(document.querySelector("[data-zero-results]")).toBeNull();

    app.store.resetFilters();
    await nextTick();

    // Inline .plan-tag click filters ?deal=blockbuster WITHOUT opening Inspector drawer!
    const inlinePlanTag = document.querySelector(
      "tr[data-product-id='bwh-ams-hit'] .plan-tag[data-action='set-deal']"
    );
    expect(inlinePlanTag?.textContent?.trim()).toBe("爆款");
    inlinePlanTag.click();
    await nextTick();
    expect(window.location.href).toContain("deal=blockbuster");
    expect(document.querySelector("[data-inspector-backdrop]")?.hidden).toBe(true);
    inlinePlanTag.click();
    await nextTick();
    expect(window.location.href).not.toContain("deal=blockbuster");

    // Save + Compare + URL sync (?cmp= uses savedKey _key, ?inspect= uses product.id)
    document.querySelector("tr[data-product-id='bwh-ams-hit'] [data-action='toggle-save']").click();
    document.querySelector("tr[data-product-id='bwh-ams-hit'] [data-action='toggle-compare']").click();
    document.querySelector("tr[data-product-id='dpnet-big'] [data-action='toggle-compare']").click();
    await nextTick();
    expect(document.querySelector("[data-saved-count]")?.textContent).toBe("1");
    expect(window.location.href).toContain("cmp=");

    document.querySelector("[data-action='open-compare']").click();
    await nextTick();
    expect(document.querySelector("[data-compare-modal]")?.textContent).toContain("商品亮点标签");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(document.querySelector("[data-compare-modal]")?.hidden).toBe(true);

    // [data-tag-hud] keyboard focusin / Escape / XSS safety / dispose cleanup
    const hud = document.querySelector("[data-tag-hud]");
    expect(hud.hidden).toBe(true);
    const hostileTipEl = document.querySelector(
      "tr[data-product-id='bwh-ams-hit'] .plan-tag[data-action='set-deal']"
    );
    hostileTipEl.setAttribute("data-tag-tip-reason", '<img src=x onerror="window.__xss=1">');
    hostileTipEl.focus();
    hostileTipEl.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushUi();
    expect(hud.hidden).toBe(false);
    expect(hostileTipEl.getAttribute("aria-describedby")).toContain("radar-tag-hud");
    expect(hud.querySelector("img")).toBeNull();
    expect(hud.textContent).toContain('<img src=x onerror="window.__xss=1">');

    // Resizing viewport from 1440px -> 390px while HUD is open near right edge must re-clamp HUD left inside 390px!
    hostileTipEl.getBoundingClientRect = () => ({
      top: 160,
      bottom: 182,
      left: 1260,
      right: 1320,
      width: 60,
      height: 22
    });
    window.innerWidth = 1440;
    window.dispatchEvent(new Event("resize"));
    await nextTick();
    expect(Number.parseInt(hud.style.left, 10)).toBeGreaterThan(900);

    window.innerWidth = 390;
    window.dispatchEvent(new Event("resize"));
    await nextTick();
    const clampedLeft = Number.parseInt(hud.style.left, 10);
    expect(clampedLeft).toBeGreaterThanOrEqual(10);
    expect(clampedLeft + 280).toBeLessThanOrEqual(390);
    window.innerWidth = 1440;
    window.dispatchEvent(new Event("resize"));
    await nextTick();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(hud.hidden).toBe(true);
    expect(hostileTipEl.hasAttribute("aria-describedby")).toBe(false);

    // Providers view escapes fetched diagnostic URLs & syncs ?provTag=
    document.querySelector("[data-nav-view='providers']").click();
    await nextTick();
    const dmitCard = document.querySelector("[data-provider-id='dmit']");
    expect(dmitCard?.querySelector("script")).toBeNull();
    expect(dmitCard?.textContent).toContain("<script>alert(1)</script>");
    document
      .querySelector("[data-provider-id='usvps24'] .shop-tag[data-action='filter-prov-tag']")
      .click();
    await nextTick();
    expect(window.location.href).toContain("provTag=home");

    // Radar view renders 9-column tape with offline fallback
    document.querySelector("[data-nav-view='radar']").click();
    await nextTick();
    expect(document.querySelector(".radar-tape-table")?.textContent).toContain("快照已下线");
    expect(document.querySelector(".radar-tape-table")?.textContent).toContain("下线未留档");

    // Guide view interactive checklist & presets
    document.querySelector("[data-nav-view='guide']").click();
    await nextTick();
    document.querySelector("[data-action='toggle-guide-check'][data-check-id='chk-nat']").click();
    await nextTick();
    expect(document.querySelector("[data-view-panel='guide']")?.textContent).toContain("已核验 1/4");
  });

  it("renders 3880 plans via @tanstack/vue-virtual with bounded DOM (<4000 nodes) in both table and card modes", async () => {
    setupHostDom("https://vpsld.com/?status=all");
    const now = Date.parse("2026-11-25T12:00:00.000Z");
    const base = makeBasePayload(now);
    const products = Array.from({ length: 3880 }, (_, idx) => ({
      ...base.products[1],
      id: `large-${idx}`,
      name: `Large catalog plan ${idx}`,
      priceValue: idx + 1,
      price: `¥${idx + 1}/月`
    }));

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json({ ...base, products, events: [] }),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    expect(app.store.plans.value.length).toBe(3880);
    const renderedRows = document.querySelectorAll(".terminal-table tr[data-product-id]");
    expect(renderedRows.length).toBeGreaterThanOrEqual(16);
    expect(renderedRows.length).toBeLessThanOrEqual(32);
    expect(document.querySelectorAll("*").length).toBeLessThan(4000);

    // Search reaches the very last plan immediately
    app.store.updateFilters({ q: "Large catalog plan 3879" });
    await nextTick();
    expect(document.querySelectorAll(".terminal-table tr[data-product-id]").length).toBe(1);
    expect(
      document
        .querySelector(".terminal-table tr[data-product-id]")
        ?.getAttribute("data-product-id")
    ).toBe("large-3879");

    // Card grid mode also stays virtualized and bounded
    app.store.updateFilters({ q: "" });
    app.store.setLayout("grid");
    await nextTick();
    expect(document.querySelector(".terminal-table")).toBeNull();
    expect(document.querySelectorAll(".plan-card").length).toBeLessThanOrEqual(36);
  });

  it("hydrates standalone review dossier pages via dual-protocol loader, trips 7-day FX fuse on timer/visibilitychange, cleans up on dispose, and toggles theme", async () => {
    globalThis.__RADAR_DISABLE_AUTO_MOUNT__ = true;
    ensureWebStorage();
    window.history.replaceState(null, "", "/reviews/aaitr.html");
    document.head.innerHTML = `<meta name="radar-base" content="../" />`;
    document.body.innerHTML = `
      <button type="button" data-action="toggle-theme">☾ 暗色</button>
      <div data-review-live-box data-provider-id="usvps24"></div>
    `;

    // Start 60ms before 2026-11-20 FX expires at 2026-11-27T00:00:00.000Z!
    let mockNow = Date.parse("2026-11-26T23:59:59.940Z");
    const payload = makeBasePayload(mockNow);
    payload.exchangeRates.date = "2026-11-20";
    const { snapshotId: snapId, pointer: dossierPointer, snapshot: compact } = makeCompactBundle(payload);

    const dossier = await mountReviewDossier({
      now: () => mockNow,
      initialNowMs: mockNow,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) {
          return Response.json(dossierPointer);
        }
        if (u.endsWith(`/${snapId}/snapshot.json`)) return Response.json(compact);
        return new Response("Not Found", { status: 404 });
      }
    });
    activeApps.push(dossier);
    await flushUi();

    expect(document.querySelector("[data-review-live-box]")?.textContent).toContain(
      "加州 AT&T 双ISP 家宽"
    );
    expect(document.querySelector("[data-review-live-box]")?.textContent).toContain("余 4");
    expect(document.querySelector("[data-review-live-box]")?.textContent).toContain("≈ ￥140/月");

    document.querySelector("[data-action='toggle-theme']").click();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    // 1) Advance clock past 7-day FX expiration & fire visibilitychange -> must immediately fuse USD conversion!
    mockNow = Date.parse("2026-11-27T00:01:00.000Z");
    document.dispatchEvent(new Event("visibilitychange"));
    await nextTick();
    expect(document.querySelector("[data-review-live-box]")?.textContent).not.toContain("￥140/月");
    expect(document.querySelector("[data-review-live-box]")?.textContent).toContain(
      "汇率超7天 (2026-11-20) · 停算"
    );

    // 2) Also verify automatic fxBoundaryTimer fires without manual visibilitychange!
    dossier.dispose();
    activeApps.pop();
    document.body.innerHTML = `<div data-review-live-box data-provider-id="usvps24"></div>`;
    mockNow = Date.parse("2026-11-26T23:59:59.970Z");
    const dossierAuto = await mountReviewDossier({
      now: () => mockNow,
      initialNowMs: mockNow,
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload)
    });
    activeApps.push(dossierAuto);
    await flushUi();
    expect(document.querySelector("[data-review-live-box]")?.textContent).toContain("≈ ￥140/月");

    mockNow = Date.parse("2026-11-27T00:00:00.200Z");
    await new Promise((r) => setTimeout(r, 110));
    await nextTick();
    expect(document.querySelector("[data-review-live-box]")?.textContent).toContain(
      "汇率超7天 (2026-11-20) · 停算"
    );

    // 3) Dispose cleans up timers and visibilitychange listener cleanly
    dossierAuto.dispose();
    activeApps.pop();
    mockNow = Date.parse("2026-11-20T12:00:00.000Z");
    document.dispatchEvent(new Event("visibilitychange"));
    await nextTick();
    expect(document.querySelector("[data-review-live-box]")?.innerHTML || "").toBe("");
  });

  it("handles HTTP 503 honest degradation + retry, stale (>30m) banner, byte vs bit bandwidth, budget mutual exclusion, overlapping refresh dedup, visit stats thresholds, and defense-in-depth stale pointer recovery", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-25T12:00:00.000Z");

    // Pre-seed yesterday's visit stats in sessionStorage -> must NOT display as today's!
    window.sessionStorage.setItem(
      "resnode-radar:visit-stats:v1",
      JSON.stringify({ day: "2020-01-01", todayPv: 2500, todayUv: 500, totalPv: 5000, totalUv: 900 })
    );

    let failInitial = true;
    let fetchCount = 0;
    let currentPv = 1000;
    const stalePayload = makeBasePayload(now);
    stalePayload.generatedAt = new Date(now - 45 * 60_000).toISOString(); // 45m old -> stale!
    stalePayload.products[1].bandwidth = "50 MB/s / 1 TB"; // Byte-per-second unit must stay MB/s, not Mbps

    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("api/v1/stats") || u.includes("api/stats")) {
        return Response.json({
          schemaVersion: 1,
          day: "2026-11-25",
          todayPv: currentPv,
          todayUv: 100,
          totalPv: 5000,
          totalUv: 800
        });
      }
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (failInitial) {
        return Response.json({ error: "Upstream collector unavailable" }, { status: 503 });
      }
      return Response.json(stalePayload);
    });

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: fetchMock,
      initialNowMs: now
    });
    activeApps.push(app);
    await flushUi(app);

    // 1) Initial 503 surfaces honest error panel (never fake data) & yesterday's sessionStorage visits ignored
    expect(document.querySelector("[data-error-panel]")?.textContent).toContain("HTTP 503");
    expect(document.querySelector("[data-visit-stat]")).toBeNull();

    // 2) Overlapping non-forced refresh calls share the same in-flight request!
    failInitial = false;
    const beforeDedup = fetchCount;
    const [r1, r2] = [app.store.refreshSnapshot(), app.store.refreshSnapshot()];
    await Promise.all([r1, r2]);
    await nextTick();
    expect(fetchCount - beforeDedup).toBe(1);

    // 3) Stale (>30m) snapshot triggers StatusBanner warning & preserves MB/s byte unit
    expect(document.querySelector("[data-status-banner]")?.textContent).toContain("已超过 30 分钟");
    expect(document.querySelector("tr[data-product-id='dc-native']")?.textContent).toContain("50 MB/s");

    // 4) Budget presets and custom min/max price replace each other cleanly without leaving hidden constraints
    document.querySelector("[data-action='toggle-specs-expand']").click();
    await nextTick();
    app.store.updateFilters({ budget: "60" });
    await nextTick();
    const minInput = document.querySelector("[data-filter-dock] [data-price-min]");
    minInput.value = "30";
    minInput.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(app.store.state.filters.budget).toBe("all");
    expect(app.store.state.filters.minPrice).toBe("30");

    const budgetSelectTrigger = document.querySelector(
      "[data-filter-dock] [data-filter-select='budget'] .el-select__wrapper"
    );
    expect(budgetSelectTrigger).not.toBeNull();
    budgetSelectTrigger.click();
    await nextTick();
    const budgetOption = [...document.querySelectorAll(".radar-select-popper .el-select-dropdown__item")].find(
      (el) => el.textContent?.includes("50–100") || el.textContent?.includes("50-100")
    );
    expect(budgetOption).not.toBeUndefined();
    budgetOption.click();
    await nextTick();
    expect(app.store.state.filters.budget).toBe("50-100");
    expect(app.store.state.filters.minPrice).toBe("");

    // 5) Visit counter strictly hides at <= 1000 and reveals at >= 1001, skipping pop class under reduced motion
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: true,
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {}
    }));
    await app.refreshVisitStats(true);
    await nextTick();
    expect(document.querySelector("[data-visit-stat]")).toBeNull();

    currentPv = 1001;
    await app.refreshVisitStats(true);
    await nextTick();
    expect(document.querySelector("[data-visit-stat]")).not.toBeNull();
    expect(document.querySelector("[data-stat-visits]")?.textContent).toBe("1001");
    expect(
      document.querySelector("[data-stat-visits]")?.classList.contains("is-visit-num-pop")
    ).toBe(false);

    // 6) Defense-in-depth: if pulse returns 404 AND latest.json is >25m old while products.json is newer, auto-switches to v1!
    app.dispose();
    activeApps.pop();

    setupHostDom("https://vpsld.com/");
    const oldV2Payload = makeBasePayload(now - 40 * 60_000);
    const {
      snapshotId: staleSnapId,
      pointer: stalePointer,
      snapshot: staleCompact
    } = makeCompactBundle(oldV2Payload);
    const newerV1Payload = makeBasePayload(now);
    newerV1Payload.products[0].name = "Fresh V1 After Forgotten Pointer";

    const app2 = mountApp({
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return new Response("Not Found", { status: 404 });
        if (u.endsWith("/data/v2/latest.json")) {
          return Response.json(stalePointer);
        }
        if (u.endsWith(`/${staleSnapId}/snapshot.json`)) return Response.json(staleCompact);
        if (u.endsWith("/data/products.json")) return Response.json(newerV1Payload);
        return new Response("Not Found", { status: 404 });
      }
    });
    activeApps.push(app2);
    await flushUi(app2);

    expect(app2.store.state.protocolMode).toBe("v1");
    expect(document.body.textContent).toContain("Fresh V1 After Forgotten Pointer");
  });

  it("upgrades selects, segmented toggles, switches, inputs, drawers/dialogs, and dark theme class via Element Plus", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-25T12:00:00.000Z");
    const payload = makeBasePayload(now);

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    // 1) Theme toggle synchronizes both data-theme="dark" and html.dark for Element Plus
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    document.querySelector("[data-action='toggle-theme']").click();
    await nextTick();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    document.querySelector("[data-action='toggle-theme']").click();
    await nextTick();
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    // 2) Region filter uses Element Plus ElSelect (RadarSelect) and updates filters on option click
    const regionSelect = document.querySelector("[data-filter-dock] [data-filter-select='region']");
    expect(regionSelect?.classList.contains("el-select")).toBe(true);
    regionSelect.querySelector(".el-select__wrapper").click();
    await nextTick();
    const jpOpt = [...document.querySelectorAll(".radar-select-popper .el-select-dropdown__item")].find(
      (el) => el.textContent?.includes("日本")
    );
    expect(jpOpt).not.toBeUndefined();
    jpOpt.click();
    await nextTick();
    expect(app.store.state.filters.region).toBe("JP");
    expect(regionSelect.classList.contains("is-filtered")).toBe(true);

    // 3) Desktop layout toggle uses Element Plus ElSegmented
    const layoutSegmented = document.querySelector(".layout-view-toggle");
    expect(layoutSegmented?.classList.contains("el-segmented")).toBe(true);
    layoutSegmented.querySelector("[data-layout='grid']").click();
    await nextTick();
    expect(app.store.state.layout).toBe("grid");

    // 4) Radar view uses ElSegmented for window, RadarSelect for region, and ElSwitch for savedOnly
    document.querySelector("[data-nav-view='radar']").click();
    await nextTick();
    expect(document.querySelector(".radar-window-toggle")?.classList.contains("el-segmented")).toBe(true);
    expect(document.querySelector("[data-radar-select='region']")?.classList.contains("el-select")).toBe(true);
    expect(document.querySelector("[data-radar-toggle='savedOnly']")?.classList.contains("el-switch")).toBe(true);

    // 5) Providers view uses ElInput and RadarSelect
    document.querySelector("[data-nav-view='providers']").click();
    await nextTick();
    expect(document.querySelector("[data-provider-select='tag']")?.classList.contains("el-select")).toBe(true);
    expect(document.querySelector("[data-provider-sort]")?.classList.contains("el-select")).toBe(true);

    // 6) SavedDrawer opens as Element Plus ElDrawer with accessible dialog name
    document.querySelector("[data-action='open-saved']").click();
    await nextTick();
    expect(document.querySelector("[data-saved-backdrop]")?.hidden).toBe(false);
    expect(document.querySelector("[data-saved-backdrop] .el-drawer")).not.toBeNull();
    expect(
      document.querySelector("[data-saved-backdrop] [role='dialog']")?.getAttribute("aria-label")
    ).toBe("本地收藏夹");
    document.querySelector("[data-action='close-saved']").click();
    await nextTick();
    expect(document.querySelector("[data-saved-backdrop]")?.hidden).toBe(true);

    // 7) CommandPalette exposes accessible dialog name, focuses search input once, and does not steal focus when user moves away before opened
    document.querySelector("[data-action='open-palette']").click();
    await flushUi();
    expect(
      document.querySelector("[data-palette-backdrop] [role='dialog']")?.getAttribute("aria-label")
    ).toBe("全局快速检索");
    const paletteInput = document.querySelector("[data-palette-input]");
    const paletteCloseBtn = document.querySelector("[data-palette-backdrop] [data-action='close-palette']");
    expect(paletteInput).not.toBeNull();
    expect(paletteCloseBtn).not.toBeNull();
    expect(document.activeElement).toBe(paletteInput);
    paletteCloseBtn.focus();
    expect(document.activeElement).toBe(paletteCloseBtn);
    await flushUi();
    expect(document.activeElement).toBe(paletteCloseBtn);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(document.querySelector("[data-palette-backdrop]")?.hidden).toBe(true);

    // 8) CompareModal exposes accessible dialog name on actual role="dialog" node
    document.querySelector("[data-nav-view='terminal']").click();
    await nextTick();
    document.querySelector(".layout-view-toggle [data-layout='table']").click();
    await nextTick();
    document.querySelector("[data-filter-dock] [data-action='reset-filters']").click();
    await nextTick();
    document.querySelector("tr[data-product-id='bwh-ams-hit'] [data-action='toggle-compare']").click();
    await nextTick();
    document.querySelector("[data-action='open-compare']").click();
    await nextTick();
    expect(
      document.querySelector("[data-compare-modal] [role='dialog']")?.getAttribute("aria-label")
    ).toBe("多方案关键指标横向对比");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    expect(document.querySelector("[data-compare-modal]")?.hidden).toBe(true);
    app.store.clearCompare();
    await nextTick();

    // 9) Tag HUD triggered inside InspectorDrawer via real keyboard focus uses z-index above ElDrawer and follows layered Escape priority + focus restore
    const targetRowEl = document.querySelector("tr[data-product-id='bwh-ams-hit']");
    const focusBeforeDrawer = targetRowEl?.querySelector("button[data-action='toggle-save']");
    expect(targetRowEl).not.toBeNull();
    expect(focusBeforeDrawer).not.toBeNull();
    focusBeforeDrawer.focus();
    expect(document.activeElement).toBe(focusBeforeDrawer);
    targetRowEl.click();
    await flushUi();
    expect(
      document.querySelector("[data-inspector-backdrop] [role='dialog']")?.getAttribute("aria-label")
    ).toBe("套餐解析证据与定价解剖");
    const drawerOverlay = document.querySelector("[data-inspector-backdrop] .el-overlay");
    const drawerTag = document.querySelector("[data-inspector-backdrop] [data-tag-tip]");
    expect(drawerOverlay).not.toBeNull();
    expect(drawerTag).not.toBeNull();
    expect(drawerTag.tabIndex).toBe(0);
    drawerTag.focus();
    drawerTag.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushUi();
    expect(document.activeElement).toBe(drawerTag);
    expect(drawerTag.getAttribute("aria-describedby")).toContain("radar-tag-hud");
    const hudEl = document.querySelector("[data-tag-hud]");
    expect(hudEl?.hidden).toBe(false);
    const drawerZ = Number.parseInt(drawerOverlay.style.zIndex || "2000", 10);
    const hudZ = Number.parseInt(hudEl.style.zIndex || "0", 10);
    expect(hudZ).toBeGreaterThan(drawerZ);

    // First Escape closes ONLY the HUD; InspectorDrawer must stay open!
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    expect(hudEl.hidden).toBe(true);
    expect(app.store.state.inspectId).toBe("bwh-ams-hit");
    expect(document.querySelector("[data-inspector-backdrop]")?.hidden).toBe(false);

    // Second Escape closes InspectorDrawer and restores focus to the element focused before opening!
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    expect(app.store.state.inspectId).toBeNull();
    expect(document.querySelector("[data-inspector-backdrop]")?.hidden).toBe(true);
    expect(document.activeElement).toBe(focusBeforeDrawer);

    // 10) Single accessible toast region on save (no duplicate alert + status announcements)
    document.querySelector("tr[data-product-id='home-att'] button[data-action='toggle-save']").click();
    await nextTick();
    const announcements = document.querySelectorAll("[role='alert'], [role='status']");
    expect(announcements.length).toBe(1);
    expect(announcements[0].textContent).toContain("收藏");

    // 11) CompareDock exposes per-plan accessible remove buttons & nested overlay Escape closes topmost Inspector first
    document.querySelector("tr[data-product-id='bwh-ams-hit'] button[data-action='toggle-compare']").click();
    document.querySelector("tr[data-product-id='home-att'] button[data-action='toggle-compare']").click();
    await nextTick();
    const removeBwhBtn = document.querySelector(
      "[data-compare-dock] button[aria-label='移出 The Amsterdam Plan']"
    );
    const removeHomeBtn = document.querySelector(
      "[data-compare-dock] button[aria-label='移出 加州 AT&T 双ISP 家宽']"
    );
    expect(removeBwhBtn).not.toBeNull();
    expect(removeHomeBtn).not.toBeNull();
    removeHomeBtn.click();
    await nextTick();
    expect(app.store.state.compareKeys.length).toBe(1);

    // Re-add second plan, open Compare -> Ctrl+K Palette -> pick plan to stack Inspector above Compare
    document.querySelector("tr[data-product-id='home-att'] button[data-action='toggle-compare']").click();
    await nextTick();
    document.querySelector("[data-compare-dock] [data-action='open-compare']").click();
    await nextTick();
    expect(app.store.state.compareOpen).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    await flushUi();
    expect(app.store.state.paletteOpen).toBe(true);
    const palPlanBtn = document.querySelector("[data-palette-backdrop] button[data-action='palette-plan']");
    expect(palPlanBtn).not.toBeNull();
    palPlanBtn.click();
    await flushUi();
    expect(app.store.state.compareOpen).toBe(true);
    expect(app.store.state.inspectId).not.toBeNull();

    // First Escape closes topmost Inspector while keeping CompareModal open and returning focus into CompareModal
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    await nextTick();
    expect(app.store.state.inspectId).toBeNull();
    expect(app.store.state.compareOpen).toBe(true);
    expect(
      document.querySelector("[data-compare-modal]")?.contains(document.activeElement)
    ).toBe(true);

    // Second Escape closes CompareModal
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    expect(app.store.state.compareOpen).toBe(false);

    // 12) Mobile filter drawer Escape closes rail when focused on collapsed ElSelect
    const openRailBtn = document.querySelector("[data-action='open-mobile-rail']");
    openRailBtn.focus();
    openRailBtn.click();
    await nextTick();
    expect(app.store.state.mobileRailOpen).toBe(true);
    const mobileProvCombo = document.querySelector(
      "[data-mobile-filter-sheet] [data-filter-select='provider'] [role='combobox']"
    );
    expect(mobileProvCombo).not.toBeNull();
    mobileProvCombo.focus();
    expect(mobileProvCombo.getAttribute("aria-expanded")).toBe("false");
    mobileProvCombo.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    await nextTick();
    expect(app.store.state.mobileRailOpen).toBe(false);
    expect(document.activeElement).toBe(openRailBtn);

    // 13) Desktop FilterDock Escape from collapsed ElSelect closes expanded shop picker & restores focus
    document.querySelector("[data-filter-dock] [data-action='toggle-shops-expand']").click();
    await nextTick();
    expect(app.store.state.shopsExpanded).toBe(true);
    const desktopCycleCombo = document.querySelector(
      "[data-filter-dock] [data-filter-select='cycle'] [role='combobox']"
    );
    expect(desktopCycleCombo).not.toBeNull();
    desktopCycleCombo.focus();
    expect(desktopCycleCombo.getAttribute("aria-expanded")).toBe("false");
    desktopCycleCombo.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    await nextTick();
    expect(app.store.state.shopsExpanded).toBe(false);
    expect(document.activeElement?.getAttribute("data-action")).toBe("toggle-shops-expand");

    // 14) GuideView ElProgress exposes accessible name via aria-labelledby and updates aria-valuenow
    document.querySelector("[data-nav-view='guide']").click();
    await nextTick();
    const guideBar = document.querySelector("[data-view-panel='guide'] [role='progressbar']");
    expect(guideBar).not.toBeNull();
    const labelledBy = guideBar.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy)?.textContent).toContain("4 步验真自检表");
    expect(guideBar.getAttribute("aria-valuenow")).toBe("0");
    document.querySelector("[data-action='toggle-guide-check'][data-check-id='chk-nat']").click();
    await nextTick();
    expect(guideBar.getAttribute("aria-valuenow")).toBe("25");
    document.querySelector("[data-nav-view='terminal']").click();
    await nextTick();

    // 15) CommandPalette Enter during IME composition must not preventDefault or prematurely submit stale query
    app.store.setPaletteOpen(true, "香港");
    await nextTick();
    await nextTick();
    const imePaletteInput = document.querySelector("[data-palette-input]");
    expect(imePaletteInput).not.toBeNull();
    imePaletteInput.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    imePaletteInput.value = "香港双";
    const imeEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      bubbles: true,
      cancelable: true
    });
    imePaletteInput.dispatchEvent(imeEnter);
    await nextTick();
    expect(imeEnter.defaultPrevented).toBe(false);
    expect(app.store.state.paletteOpen).toBe(true);
    expect(app.store.state.filters.q).toBe("");
    imePaletteInput.dispatchEvent(new Event("compositionend", { bubbles: true }));
    imePaletteInput.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    const submitEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      bubbles: true,
      cancelable: true
    });
    imePaletteInput.dispatchEvent(submitEnter);
    await nextTick();
    expect(submitEnter.defaultPrevented).toBe(true);
    expect(app.store.state.paletteOpen).toBe(false);
    expect(app.store.state.filters.q).toBe("香港双");

    // 16) `/` shortcut opens CommandPalette even when focused on ElSegmented radio inputs,
    // and Escape from CompareModal opened via CompareDock restores focus to CompareDock's open-compare button
    app.store.resetFilters();
    await nextTick();
    const layoutRadio = document.querySelector(".layout-view-toggle input[type='radio']");
    expect(layoutRadio).not.toBeNull();
    layoutRadio.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
    await nextTick();
    expect(app.store.state.paletteOpen).toBe(true);
    app.store.setPaletteOpen(false);
    await nextTick();

    const firstPlanKey = app.store.plans.value[0]?._key;
    app.store.toggleCompare(firstPlanKey);
    await nextTick();
    const dockOpenBtn = document.querySelector("[data-compare-dock] [data-action='open-compare']");
    expect(dockOpenBtn).not.toBeNull();
    dockOpenBtn.focus();
    dockOpenBtn.click();
    await nextTick();
    expect(app.store.state.compareOpen).toBe(true);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    await nextTick();
    expect(app.store.state.compareOpen).toBe(false);
    expect(document.activeElement).toBe(
      document.querySelector("[data-compare-dock] [data-action='open-compare']")
    );
    app.store.clearCompare();
    await nextTick();

    // 17) Adding a 5th plan to Compare triggers a warning-type ElMessage (not success)
    for (let i = 0; i < 4; i += 1) {
      app.store.toggleCompare(`fake-key-${i}`);
    }
    const fifthRes = app.store.toggleCompare("fake-key-4");
    expect(fifthRes).toEqual({ changed: false, reason: "limit" });
    await nextTick();
    expect(app.store.state.toastType).toBe("warning");
    expect(document.querySelector(".el-message.radar-el-message.el-message--warning")).not.toBeNull();
    app.store.clearCompare();
    await nextTick();

    // 18) TerminalView zero-results renders ElEmpty
    app.store.updateFilters({ q: "no-such-plan-xyz-999" });
    await nextTick();
    expect(document.querySelector("[data-zero-results] .el-empty")).not.toBeNull();
  }, 15_000);

  it("renews ElMessage toast lifetime across consecutive identical-text saves via single store timer", async () => {
    vi.useFakeTimers();
    try {
      setupHostDom("https://vpsld.com/");
      const now = Date.parse("2026-11-25T12:00:00.000Z");
      const payload = makeBasePayload(now);
      const app = mountApp({
        endpoint: "data/products.json",
        fetchImpl: async () => Response.json(payload),
        initialNowMs: now,
        statsEndpoint: ""
      });
      activeApps.push(app);
      await app.refresh(false);
      await nextTick();

      const visibleToasts = () =>
        [...document.querySelectorAll(".el-message.radar-el-message")].filter(
          (el) => el.style.display !== "none"
        );

      // First save at t = 0
      document.querySelector("tr[data-product-id='home-att'] button[data-action='toggle-save']").click();
      await nextTick();
      expect(visibleToasts().length).toBe(1);

      // Advance 1500ms, then save a second distinct plan with identical toast wording
      vi.advanceTimersByTime(1500);
      await nextTick();
      document.querySelector("tr[data-product-id='dc-native'] button[data-action='toggle-save']").click();
      await nextTick();
      expect(visibleToasts().length).toBe(1);

      // At t = 2600ms (past the first 2400ms timer, but only 1100ms after the second save), toast MUST remain visible!
      vi.advanceTimersByTime(1100);
      await nextTick();
      expect(app.store.state.toastMessage).toBeTruthy();
      expect(visibleToasts().length).toBe(1);

      // At t = 4000ms (2500ms after the second save), store timer clears and closes the toast cleanly
      vi.advanceTimersByTime(1400);
      await nextTick();
      // Flush Vue <Transition> requestAnimationFrame leave ticks under fake timers
      vi.advanceTimersByTime(100);
      await nextTick();
      expect(app.store.state.toastMessage).toBe("");
      expect(visibleToasts().length).toBe(0);

      // If a toast is dismissed early via Escape, a subsequent identical-text save must still render a new toast
      document.querySelector("tr[data-product-id='home-att'] button[data-action='toggle-save']").click();
      await nextTick();
      expect(visibleToasts().length).toBe(1);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      await nextTick();
      vi.advanceTimersByTime(100);
      await nextTick();
      expect(visibleToasts().length).toBe(0);

      document.querySelector("tr[data-product-id='dc-native'] button[data-action='toggle-save']").click();
      await nextTick();
      expect(visibleToasts().length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders ElSkeleton while loading and ElEmpty on empty results in both TerminalView and ReviewLiveBox", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-25T12:00:00.000Z");
    const payload = makeBasePayload(now);

    let releaseSlowFetch = null;
    const slowApp = mountApp({
      endpoint: "data/products.json",
      fetchImpl: () =>
        new Promise((resolve) => {
          releaseSlowFetch = () => resolve(Response.json(payload));
        }),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(slowApp);
    await nextTick();
    expect(document.querySelector("[data-skeleton-grid] .el-skeleton")).not.toBeNull();
    releaseSlowFetch();
    await flushUi(slowApp);

    // ReviewLiveBox loading ElSkeleton and empty-provider ElEmpty
    document.body.innerHTML = `<div data-review-live-box data-provider-id="nonexistent-provider"></div>`;
    let releaseReviewFetch = null;
    const reviewPromise = mountReviewDossier({
      endpoint: "data/products.json",
      initialNowMs: now,
      fetchImpl: () =>
        new Promise((resolve) => {
          releaseReviewFetch = () => resolve(Response.json(payload));
        })
    });
    await nextTick();
    expect(document.querySelector("[data-review-live-box] .el-skeleton")).not.toBeNull();
    releaseReviewFetch();
    const reviewInst = await reviewPromise;
    activeApps.push(reviewInst);
    await flushUi();
    expect(document.querySelector("[data-review-live-box] .el-empty")).not.toBeNull();
  });

  it("auto-retries background refresh failures with backoff, renders friendly timeout countdown in StatusBanner, and recovers on online/focus/visibility/wake events", async () => {
    vi.useFakeTimers();
    try {
      const t0 = Date.parse("2026-11-30T03:00:00.000Z");
      vi.setSystemTime(t0);
      setupHostDom("https://vpsld.com/");

      const initialPayload = makeBasePayload(t0);
      const updatedPayload = makeBasePayload(t0 + 60_000);
      updatedPayload.products[0].stockCount = 9;

      let mode = "ok";
      let calls = 0;
      const fetchMock = vi.fn(async () => {
        calls += 1;
        if (mode === "timeout") {
          const err = new DOMException("signal timed out", "TimeoutError");
          throw err;
        }
        if (mode === "503") {
          return new Response("Unavailable", { status: 503 });
        }
        if (mode === "schema") {
          return Response.json({ schemaVersion: 99 });
        }
        return Response.json(mode === "updated" ? updatedPayload : initialPayload);
      });

      const app = mountApp({
        endpoint: "data/products.json",
        fetchImpl: fetchMock,
        initialNowMs: t0,
        statsEndpoint: "",
        retryBackoffMs: [15_000, 30_000]
      });
      activeApps.push(app);
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();
      expect(app.store.state.loadState).toBe("ready");
      expect(calls).toBe(1);

      // 1) Simulate background refresh timeout -> StatusBanner shows friendly timeout + auto-retry countdown
      mode = "503";
      await app.store.refreshSnapshot({ force: true });
      await nextTick();
      expect(app.store.state.errorDetail?.code).toBe("HTTP");
      expect(app.store.state.retryCount).toBe(1);
      expect(app.store.state.nextRetryAt).toBe(t0 + 15_000);
      const bannerText1 = document.querySelector("[data-status-banner]")?.textContent || "";
      expect(bannerText1).toContain("将在 15 秒后自动重试");
      // Sync failures are never line-clamped on narrow screens: the retry countdown must stay readable.
      expect(document.querySelector("[data-status-banner]")?.classList.contains("is-collapsed")).toBe(false);
      expect(document.querySelector("[data-action='toggle-status-banner']")).toBeNull();

      // Advance 5 seconds -> countdown updates smoothly to 10s
      await vi.advanceTimersByTimeAsync(5_000);
      await nextTick();
      expect(document.querySelector("[data-status-banner]")?.textContent || "").toContain("将在 10 秒后自动重试");

      // 2) First auto-retry fires at +15s and fails again -> backs off to 30s
      await vi.advanceTimersByTimeAsync(10_000);
      await nextTick();
      expect(calls).toBe(3);
      expect(app.store.state.retryCount).toBe(2);
      expect(app.store.state.nextRetryAt).toBe(t0 + 15_000 + 30_000);

      // 3) Network comes back before 30s backoff expires -> `online` event immediately recovers & clears banner!
      mode = "updated";
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();
      expect(calls).toBe(4);
      expect(app.store.state.errorDetail).toBeNull();
      expect(app.store.state.retryCount).toBe(0);
      expect(app.store.state.nextRetryAt).toBeNull();
      expect(document.querySelector("[data-status-banner]")).toBeNull();
      expect(document.querySelector("tr[data-product-id='home-att']")?.textContent).toContain("余 9");

      // 4) SCHEMA errors must NOT schedule fast auto-retry
      mode = "schema";
      await app.store.refreshSnapshot({ force: true });
      await nextTick();
      expect(app.store.state.errorDetail?.code).toBe("SCHEMA");
      expect(app.store.state.nextRetryAt).toBeNull();

      // 5) Friendly TIMEOUT message renders "请求超时" instead of raw "signal timed out"
      app.store.state.errorDetail = {
        code: "TIMEOUT",
        status: null,
        message: "库存快照读取超时，请重试",
        detail: "signal timed out"
      };
      await nextTick();
      const timeoutBanner = document.querySelector("[data-status-banner]")?.textContent || "";
      expect(timeoutBanner).toContain("请求超时");
      expect(timeoutBanner).not.toContain("signal timed out");

      // 6) `focus` triggers recovery once cooldown (5s) has elapsed
      mode = "updated";
      const callsBeforeFocus = calls;
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(callsBeforeFocus); // blocked by 5s focus cooldown
      await vi.advanceTimersByTimeAsync(5_000);
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();
      expect(calls).toBe(callsBeforeFocus + 1);
      expect(app.store.state.errorDetail).toBeNull();

      // 7) Wake-from-sleep wall-clock jump (>5m) triggers auto-refresh via clockTimer within 30s
      const callsBeforeWake = calls;
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await vi.advanceTimersByTimeAsync(30_000);
      await nextTick();
      expect(calls).toBeGreaterThan(callsBeforeWake);

      // 8) Dispose cleans up timers and window listeners cleanly
      const callsAfterDispose = calls;
      app.dispose();
      activeApps.pop();
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBe(callsAfterDispose);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prevents SCHEMA 30s retry storms, preserves active backoff & in-flight requests across 5m polls, fires overdue backoff after sleep, and keeps mobile spotlight CTA accessible", async () => {
    vi.useFakeTimers();
    try {
      const t0 = Date.parse("2026-11-30T04:00:00.000Z");
      vi.setSystemTime(t0);
      setupHostDom("https://vpsld.com/");

      const okPayload = makeBasePayload(t0);
      const recoveredPayload = makeBasePayload(t0 + 120_000);
      recoveredPayload.products[0].stockCount = 11;

      // Part A: Radar store (mountApp) — SCHEMA non-retryable isolation, 5m poll backoff respect, overdue sleep retry, and spotlight CTA aria-label
      let storeMode = "ok";
      const storeCallSec = [];
      const storeFetch = vi.fn(async () => {
        storeCallSec.push(Math.round((Date.now() - t0) / 1000));
        if (storeMode === "schema") return Response.json({ schemaVersion: 99 });
        if (storeMode === "503") return new Response("Unavailable", { status: 503 });
        return Response.json(storeMode === "recovered" ? recoveredPayload : okPayload);
      });

      const app = mountApp({
        endpoint: "data/products.json",
        fetchImpl: storeFetch,
        initialNowMs: t0,
        statsEndpoint: ""
      });
      activeApps.push(app);
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();
      expect(storeCallSec).toEqual([0]);

      // Accessible name on .spotlight-cta must retain "异动榜" even when label is visually hidden on <=640px
      const spotlightCta = document.querySelector(".spotlight-cta");
      expect(spotlightCta?.getAttribute("aria-label") || "").toContain("异动榜");

      // A1) SCHEMA error at 300s poll must NOT trigger 30s clockTimer or online/focus/pageshow recovery storm
      storeMode = "schema";
      await vi.advanceTimersByTimeAsync(300_000); // t = 300s
      await nextTick();
      expect(app.store.state.errorDetail?.code).toBe("SCHEMA");
      expect(storeCallSec).toEqual([0, 300]);

      await vi.advanceTimersByTimeAsync(90_000); // t = 330s, 360s, 390s clockTimer ticks
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(storeCallSec).toEqual([0, 300]);

      // Regular 5m poll at t = 600s still runs and recovers cleanly
      storeMode = "recovered";
      await vi.advanceTimersByTimeAsync(210_000); // t = 600s
      await nextTick();
      expect(storeCallSec).toEqual([0, 300, 600]);
      expect(app.store.state.errorDetail).toBeNull();

      app.dispose();
      activeApps.pop();

      // A2) Continuous 503 from tB: 5m pollTimer at +300s must NOT preempt active +345s backoff; sleep jump during +120s backoff fires on next 30s clockTimer
      const tB = Date.parse("2026-11-30T05:00:00.000Z");
      vi.setSystemTime(tB);
      setupHostDom("https://vpsld.com/");
      let backoffMode = "503";
      const backoffSec = [];
      const appBackoff = mountApp({
        endpoint: "data/products.json",
        fetchImpl: async () => {
          backoffSec.push(Math.round((Date.now() - tB) / 1000));
          if (backoffMode === "503") return new Response("Unavailable", { status: 503 });
          return Response.json(recoveredPayload);
        },
        initialNowMs: tB,
        statsEndpoint: ""
      });
      activeApps.push(appBackoff);
      await vi.advanceTimersByTimeAsync(0);
      expect(backoffSec).toEqual([0]);

      // Backoff sequence [15, 30, 60, 120] -> attempts at 0, 15, 45, 105, 225; nextRetryAt = 345s
      await vi.advanceTimersByTimeAsync(225_000);
      expect(backoffSec).toEqual([0, 15, 45, 105, 225]);
      expect(appBackoff.store.state.nextRetryAt).toBe(tB + 345_000);

      // Advance to +300s (5m pollTimer): must skip because backoff deadline is +345s
      await vi.advanceTimersByTimeAsync(75_000);
      expect(backoffSec).toEqual([0, 15, 45, 105, 225]);

      // Advance to +345s: scheduled backoff retry fires -> schedules nextRetryAt = +465s (120s delay)
      await vi.advanceTimersByTimeAsync(45_000);
      expect(backoffSec).toEqual([0, 15, 45, 105, 225, 345]);
      expect(appBackoff.store.state.nextRetryAt).toBe(tB + 465_000);

      // Simulate OS sleep jumping wall clock +10m while 120s retryTimer has not monotonically elapsed
      backoffMode = "recovered";
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await vi.advanceTimersByTimeAsync(30_000); // next 30s clockTimer detects overdue nextRetryAt
      await nextTick();
      expect(backoffSec.length).toBe(7);
      expect(appBackoff.store.state.errorDetail).toBeNull();
      expect(appBackoff.store.state.nextRetryAt).toBeNull();

      appBackoff.dispose();
      activeApps.pop();

      // Part B: Review dossier (mountReviewDossier) — SCHEMA isolation, backoff respect, overdue sleep retry, and in-flight request dedup at 599s -> 600s
      const tC = Date.parse("2026-11-30T06:00:00.000Z");
      vi.setSystemTime(tC);
      document.head.innerHTML = `<meta name="radar-base" content="../" />`;
      document.body.innerHTML = `<div data-review-live-box data-provider-id="usvps24"></div>`;

      let dossierMode = "ok";
      const dossierSec = [];
      let pendingDeferredResolve = null;
      let deferredAborted = false;
      const dossier = await mountReviewDossier({
        endpoint: "data/products.json",
        initialNowMs: tC,
        fetchImpl: async (_url, init) => {
          dossierSec.push(Math.round((Date.now() - tC) / 1000));
          if (dossierMode === "schema") return Response.json({ schemaVersion: 99 });
          if (dossierMode === "503") return new Response("Unavailable", { status: 503 });
          if (dossierMode === "deferred") {
            init?.signal?.addEventListener("abort", () => {
              deferredAborted = true;
            });
            return new Promise((resolve) => {
              pendingDeferredResolve = () => resolve(Response.json(recoveredPayload));
            });
          }
          return Response.json(okPayload);
        }
      });
      activeApps.push(dossier);
      expect(dossierSec).toEqual([0]);

      // B1) SCHEMA at 300s must NOT trigger 330/360/390s or online requests
      dossierMode = "schema";
      await vi.advanceTimersByTimeAsync(300_000); // t = 300s
      expect(dossierSec).toEqual([0, 300]);
      await vi.advanceTimersByTimeAsync(90_000); // t = 390s
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
      expect(dossierSec).toEqual([0, 300]);

      // B2) At t = 599s, manual/event recovery starts a slow in-flight request; 600s pollTimer must NOT abort or duplicate it
      await vi.advanceTimersByTimeAsync(209_000); // t = 599s
      dossierMode = "503";
      await dossier.refresh({ force: true }); // enters retryable error at 599s (nextRetryAt = 614s)
      expect(dossierSec).toEqual([0, 300, 599]);

      dossierMode = "deferred";
      window.dispatchEvent(new Event("online")); // starts non-forced recovery at 599s
      await vi.advanceTimersByTimeAsync(0);
      expect(dossierSec).toEqual([0, 300, 599, 599]);
      expect(typeof pendingDeferredResolve).toBe("function");

      await vi.advanceTimersByTimeAsync(1_000); // t = 600s pollTimer ticks while 599s request is in flight!
      expect(deferredAborted).toBe(false);
      expect(dossierSec).toEqual([0, 300, 599, 599]);

      pendingDeferredResolve();
      await vi.advanceTimersByTimeAsync(0);
      await nextTick();

      // B3) Sleep jump during dossier 120s backoff fires on next 30s clockTimer
      dossierMode = "503";
      await dossier.refresh({ force: true }); // retry 1 scheduled (+15s)
      await vi.advanceTimersByTimeAsync(225_000); // advances through +15, +45, +105, +225 -> nextRetryAt is +120s ahead
      const countBeforeSleep = dossierSec.length;
      dossierMode = "ok";
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(dossierSec.length).toBe(countBeforeSleep + 1);

      dossier.dispose();
      activeApps.pop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits the AnnouncementsCard section from RadarView while preserving backend announcements payload", async () => {
    setupHostDom("https://vpsld.com/?view=radar");
    const now = Date.parse("2026-11-30T08:00:00.000Z");
    const at = new Date(now - 60_000).toISOString();
    const payload = makeBasePayload(now);
    payload.announcements = {
      sources: [{ id: "dmit-rss", name: "DMIT Official", status: "ok", checkedAt: at }],
      items: [
        {
          id: "ann-1",
          title: "DMIT HKG Restock Notice",
          url: "https://www.dmit.io/announcements/1",
          source: "DMIT Official",
          trust: "official",
          firstSeenAt: at,
          candidates: []
        }
      ]
    };

    const { snapshotId, pointer, snapshot } = makeCompactBundle(payload);
    const app = mountApp({
      initialNowMs: now,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(pointer);
        if (u.endsWith(`/${snapshotId}/snapshot.json`)) return Response.json(snapshot);
        return new Response("Not Found", { status: 404 });
      }
    });
    activeApps.push(app);
    await flushUi(app);

    expect(app.store.state.view).toBe("radar");
    expect(app.store.rawPayload.value?.announcements?.items?.length).toBe(1);
    expect(document.querySelector('[aria-label="公告与优惠线索"]')).toBeNull();
    expect(document.querySelector(".ann-compact-bar")).toBeNull();
    expect(document.body.textContent).not.toContain("公告与优惠线索");
  });

  it("consumes inline early window.__RADAR_PREFETCH__ once with zero duplicate fetches and respects AbortSignal", async () => {
    const t0 = Date.parse("2026-12-03T02:00:00.000Z");
    setupHostDom("https://vpsld.com/");
    const v1Payload = makeBasePayload(t0);
    const v1Sha256 = "a".repeat(64);
    const { snapshot } = projectToCompact(v1Payload, { v1Sha256 });
    const snapPath = `data/snapshots/${snapshot.snapshotId}/snapshot.json`;
    const snapUrl = `https://vpsld.com/${snapPath}`;
    const pointer = {
      schemaVersion: 2,
      dictVersion: 1,
      mode: "v2",
      snapshotId: snapshot.snapshotId,
      v1Sha256,
      generatedAt: v1Payload.generatedAt,
      publishedAt: v1Payload.publishedAt || v1Payload.generatedAt,
      snapshotPath: snapPath,
      auditDirPath: `data/snapshots/${snapshot.snapshotId}/audit`,
      stats: {
        schemaVersion: 1,
        day: "2026-12-03",
        timezone: "Asia/Shanghai",
        todayPv: 10,
        todayUv: 8,
        totalPv: 100,
        totalUv: 80,
        updatedAt: v1Payload.generatedAt
      }
    };

    const origFetch = globalThis.fetch;
    const liveFetchSpy = vi.fn(async () => {
      throw new Error("Should not hit live fetch when early prefetch is valid");
    });
    globalThis.fetch = liveFetchSpy;
    try {
      window.__RADAR_PREFETCH__ = {
        baseHref: "https://vpsld.com/",
        startedAt: Date.now(),
        pointerPromise: Promise.resolve({ ok: true, pulseReached: true, data: pointer }),
        snapshots: {
          [snapUrl]: Promise.resolve(Response.json(snapshot))
        }
      };

      const res = await loadRadarSnapshot({
        nowMs: t0,
        locationHref: "https://vpsld.com/",
        fetchImpl: liveFetchSpy
      });
      expect(res.mode).toBe("v2");
      expect(res.snapshotId).toBe(snapshot.snapshotId);
      expect(res.plans.length).toBeGreaterThan(0);
      expect(res.stats?.todayPv).toBe(10);
      expect(liveFetchSpy).not.toHaveBeenCalled();
      expect(window.__RADAR_PREFETCH__).toBeUndefined();

      // AbortSignal must interrupt an in-flight prefetch cleanly and call abort()
      let prefetchAbortCalls = 0;
      const ctrl = new AbortController();
      window.__RADAR_PREFETCH__ = {
        baseHref: "https://vpsld.com/",
        startedAt: Date.now(),
        pointerPromise: new Promise(() => {}),
        snapshots: {},
        abort: () => {
          prefetchAbortCalls += 1;
        }
      };
      const pending = loadRadarSnapshot({
        signal: ctrl.signal,
        nowMs: t0,
        locationHref: "https://vpsld.com/",
        fetchImpl: liveFetchSpy
      });
      ctrl.abort();
      await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
      expect(prefetchAbortCalls).toBeGreaterThanOrEqual(1);
      expect(window.__RADAR_PREFETCH__).toBeUndefined();

      // Stalled prefetched response body read must ALSO honor caller abort() and timeoutMs
      let bodyAbortCalls = 0;
      const stalledResponse = {
        ok: true,
        status: 200,
        json: () => new Promise(() => {})
      };
      const bodyCtrl = new AbortController();
      window.__RADAR_PREFETCH__ = {
        baseHref: "https://vpsld.com/",
        startedAt: Date.now(),
        pointerPromise: Promise.resolve({ ok: true, pulseReached: true, data: pointer }),
        snapshots: { [snapUrl]: Promise.resolve(stalledResponse) },
        abort: () => {
          bodyAbortCalls += 1;
        }
      };
      const stalledPending = loadRadarSnapshot({
        signal: bodyCtrl.signal,
        nowMs: t0,
        locationHref: "https://vpsld.com/",
        fetchImpl: liveFetchSpy
      });
      await Promise.resolve();
      bodyCtrl.abort();
      await expect(stalledPending).rejects.toMatchObject({ code: "ABORTED" });
      expect(bodyAbortCalls).toBeGreaterThanOrEqual(1);

      // Unchanged refresh must NOT reset nowMsWallAnchor when nowMs stays frozen
      const wallT0 = Date.now();
      const unchangedApp = mountApp({
        initialNowMs: t0,
        statsEndpoint: "",
        fetchImpl: async (url) => {
          if (String(url).includes("/api/v1/pulse")) return Response.json(pointer);
          return Response.json(snapshot);
        }
      });
      activeApps.push(unchangedApp);
      await flushUi(unchangedApp);
      const anchorBefore = unchangedApp.store.nowMsWallAnchor.value;
      expect(anchorBefore).toBeGreaterThanOrEqual(wallT0);
      await new Promise((r) => setTimeout(r, 15));
      await unchangedApp.store.refreshSnapshot();
      expect(unchangedApp.store.nowMsWallAnchor.value).toBe(anchorBefore);
    } finally {
      delete window.__RADAR_PREFETCH__;
      globalThis.fetch = origFetch;
    }
  });

  it("handles async overlay chunk load failure with scroll-lock release & retry, and preserves user-open z-index/Escape order on out-of-order resolution", async () => {
    const { createWarmableAsyncComponent } = await import("../src/components/lazy-views.js");
    const { default: SavedDrawerComp } = await import("../src/components/overlays/SavedDrawer.vue");
    const { default: CommandPaletteComp } = await import("../src/components/overlays/CommandPalette.vue");

    // 1) First load failure emits load-error and resets inFlight so second mount retries and succeeds
    let attempts = 0;
    const flaky = createWarmableAsyncComponent(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Simulated chunk 502");
      return { default: SavedDrawerComp };
    }, "data-saved-backdrop");

    let errorCount = 0;
    const storeStub = {
      state: { savedDrawerOpen: true, savedKeys: new Set(), compareKeys: [] },
      plans: { value: [] },
      savedUpdates: { value: new Map() },
      setSavedDrawerOpen: vi.fn()
    };
    const w1 = mount(flaky.component, {
      props: { store: storeStub },
      attrs: {
        onLoadError: () => {
          errorCount += 1;
        }
      }
    });
    await flushUi();
    expect(attempts).toBe(1);
    expect(errorCount).toBe(1);
    w1.unmount();

    // Retry on remount succeeds
    const w2 = mount(flaky.component, {
      props: { store: storeStub, zIndex: 2005 }
    });
    await flushUi();
    expect(attempts).toBe(2);
    expect(w2.find("[data-saved-backdrop] .el-drawer").exists()).toBe(true);
    w2.unmount();

    // 2) Out-of-order delayed overlay resolution obeys deterministic user-open zIndex (2001 < 2002)
    let releaseSaved;
    const delayedSaved = createWarmableAsyncComponent(
      () => new Promise((resolve) => {
        releaseSaved = () => resolve({ default: SavedDrawerComp });
      }),
      "data-saved-backdrop"
    );
    const fastPalette = createWarmableAsyncComponent(
      async () => ({ default: CommandPaletteComp }),
      "data-palette-backdrop"
    );
    const t0 = Date.parse("2026-12-03T02:00:00.000Z");
    const basePayload = makeBasePayload(t0);
    setupHostDom("https://vpsld.com/");
    const app = mountApp({
      endpoint: "data/products.json",
      initialNowMs: t0,
      statsEndpoint: "",
      fetchImpl: async () => Response.json(basePayload)
    });
    activeApps.push(app);
    await flushUi(app);

    // Open SavedDrawer first (bottom = 2001), then CommandPalette second (top = 2002)
    app.store.setSavedDrawerOpen(true);
    await nextTick();
    app.store.setPaletteOpen(true, "");
    await flushUi();

    const savedZ = Number.parseInt(
      document.querySelector("[data-saved-backdrop] .el-overlay")?.style?.zIndex || "0",
      10
    );
    const paletteZ = Number.parseInt(
      document.querySelector("[data-palette-backdrop] .el-overlay")?.style?.zIndex || "0",
      10
    );
    expect(paletteZ).toBeGreaterThan(savedZ);

    // Pressing Escape closes the visual top (CommandPalette) while keeping SavedDrawer open
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushUi();
    expect(document.querySelector("[data-palette-backdrop]")?.hidden).toBe(true);
    expect(document.querySelector("[data-saved-backdrop]")?.hidden).toBe(false);

    // Also verify delayedSaved + fastPalette wrappers carry exact ordered zIndex when resolved out-of-order
    const hostA = mount(delayedSaved.component, { props: { store: app.store, zIndex: 2001 } });
    const hostB = mount(fastPalette.component, { props: { store: app.store, zIndex: 2002 } });
    app.store.setPaletteOpen(true, "");
    await flushUi();
    releaseSaved();
    await flushUi();
    const zA = Number.parseInt(hostA.find(".el-overlay").element.style.zIndex || "0", 10);
    const zB = Number.parseInt(hostB.find(".el-overlay").element.style.zIndex || "0", 10);
    expect(zB).toBeGreaterThan(zA);
    hostA.unmount();
    hostB.unmount();

    // 3) Lower overlay carries inert while top overlay is open, Shift+Tab from dialog container wraps inside top overlay, and clears inert when top closes
    app.store.setSavedDrawerOpen(true);
    await nextTick();
    app.store.setPaletteOpen(true, "");
    await flushUi();
    expect(document.querySelector("[data-saved-backdrop]")?.hasAttribute("inert")).toBe(true);
    expect(document.querySelector("[data-palette-backdrop]")?.hasAttribute("inert")).toBe(false);

    // Focus the non-tabbable .el-dialog container itself (tabindex="-1") and verify Shift+Tab & Tab wrap cleanly
    const paletteDialog = document.querySelector("[data-palette-backdrop] .el-dialog");
    expect(paletteDialog).toBeTruthy();
    paletteDialog.setAttribute("tabindex", "-1");
    paletteDialog.focus();
    expect(document.activeElement).toBe(paletteDialog);
    const shiftTabEvt = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true
    });
    document.dispatchEvent(shiftTabEvt);
    expect(shiftTabEvt.defaultPrevented).toBe(true);
    expect(document.querySelector("[data-palette-backdrop]")?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(paletteDialog);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushUi();
    expect(document.querySelector("[data-saved-backdrop]")?.hasAttribute("inert")).toBe(false);

    // 4) Secondary view async wrapper shows visible error UI + retry button on failure,
    //    and recovers immediately via either manual retry OR shared background warm()
    const FakeRadarView = {
      name: "FakeRadarView",
      template: "<div data-fake-radar-ready>radar-loaded</div>"
    };
    let manualAttempts = 0;
    const manualFlakyView = createWarmableAsyncComponent(async () => {
      manualAttempts += 1;
      if (manualAttempts === 1) throw new Error("502 Bad Gateway");
      return { default: FakeRadarView };
    });
    const manualWrapper = mount(manualFlakyView.component);
    await flushUi();
    expect(manualWrapper.find('[data-async-view-error][role="alert"]').exists()).toBe(true);
    expect(manualWrapper.find('[data-action="retry-view-chunk"]').exists()).toBe(true);
    await manualWrapper.find('[data-action="retry-view-chunk"]').trigger("click");
    await flushUi();
    expect(manualWrapper.find("[data-fake-radar-ready]").exists()).toBe(true);
    expect(manualWrapper.find("[data-async-view-error]").exists()).toBe(false);
    manualWrapper.unmount();

    let bgAttempts = 0;
    const bgFlakyView = createWarmableAsyncComponent(async () => {
      bgAttempts += 1;
      if (bgAttempts === 1) throw new Error("502 Bad Gateway");
      return { default: FakeRadarView };
    });
    const bgWrapper = mount(bgFlakyView.component);
    await flushUi();
    expect(bgWrapper.find('[data-async-view-error][role="alert"]').exists()).toBe(true);
    // Background prefetch (warm) resolves later -> already-mounted instance updates without remount
    await bgFlakyView.warm();
    await flushUi();
    expect(bgWrapper.find("[data-fake-radar-ready]").exists()).toBe(true);
    expect(bgWrapper.find("[data-async-view-error]").exists()).toBe(false);
    bgWrapper.unmount();
  });

  it("excludes legacy Gomami Forge dedicated servers and root /store summary cards from plans in both loadRadarSnapshot and normalizeSnapshotPayloadSync", async () => {
    const now = Date.parse("2026-11-30T08:00:00.000Z");
    const payload = makeBasePayload(now);
    const baseProd = payload.products[1];
    payload.products = [
      {
        ...baseProd,
        id: "catalog-gomami:plan:jpn-pulse-nano",
        sourceId: "catalog-gomami",
        providerId: "gomami",
        provider: "Gomami(狗妈咪)",
        category: "vps",
        adapter: "public_catalog",
        name: "🗻JPN.Pulse.Nano",
        region: null,
        route: null,
        sourceUrl: "https://gomami.io/store/jpn-pulse",
        orderUrl: "https://gomami.io/store/jpn-pulse/jpnpulsenano"
      },
      {
        ...baseProd,
        id: "catalog-gomami:plan:hkg-forge-mini",
        sourceId: "catalog-gomami",
        providerId: "gomami",
        provider: "Gomami(狗妈咪)",
        category: "vps",
        adapter: "public_catalog",
        name: "⛰️HKG.Forge.Mini",
        region: "香港",
        route: null,
        sourceUrl: "https://gomami.io/store/hkg-forge",
        orderUrl: "https://gomami.io/store/hkg-forge/hkgforgemini"
      },
      {
        ...baseProd,
        id: "catalog-gomami:plan:home-teaser",
        sourceId: "catalog-gomami",
        providerId: "gomami",
        provider: "Gomami(狗妈咪)",
        category: "vps",
        adapter: "public_catalog",
        name: "Mini",
        region: null,
        route: null,
        stockCount: null,
        sourceUrl: "https://gomami.io/",
        orderUrl: "https://gomami.io/store"
      }
    ];
    payload.events = [];

    const syncRes = normalizeSnapshotPayloadSync(payload, now);
    expect(syncRes.plans.map((p) => p.name)).toEqual(["🗻JPN.Pulse.Nano"]);
    expect(syncRes.plans[0]._classify.ipTier.label).toBe("回国优化");
    expect(syncRes.plans[0]._location.code).toBe("JP");

    const { snapshotId, pointer, snapshot } = makeCompactBundle(payload);
    const asyncRes = await loadRadarSnapshot({
      nowMs: now,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(pointer);
        if (u.endsWith(`/${snapshotId}/snapshot.json`)) return Response.json(snapshot);
        return new Response("Not Found", { status: 404 });
      }
    });
    expect(asyncRes.plans.map((p) => p.name)).toEqual(["🗻JPN.Pulse.Nano"]);
  });

  it("excludes legacy China Mainland domestic plans and radar events (including region:null cities) while preserving JDIDC overseas plans/events", async () => {
    const now = Date.parse("2026-12-07T08:00:00.000Z");
    const payload = makeBasePayload(now);
    const baseProd = payload.products[1];
    payload.products = [
      {
        ...baseProd,
        id: "catalog-jdidc:plan:hk-1",
        sourceId: "catalog-jdidc",
        providerId: "jdidc",
        provider: "JDIDC",
        category: "vps",
        adapter: "public_catalog",
        name: "香港轻量云 2H2G",
        region: "香港",
        route: "CN2",
        note: "海外 · 轻量云 · 香港CN2轻量云",
        sourceUrl: "https://www.jdidc.cn/api/common/prolist-proxy.php",
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=1001"
      },
      {
        ...baseProd,
        id: "catalog-jdidc:plan:cn-jj",
        sourceId: "catalog-jdidc",
        providerId: "jdidc",
        provider: "JDIDC",
        category: "vps",
        adapter: "public_catalog",
        name: "九江电信(通用型 g6)",
        region: null,
        route: null,
        note: "KD · 三方资源 · 华东2 九江电信",
        sourceUrl: "https://www.jdidc.cn/api/common/prolist-proxy.php",
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=2001"
      },
      {
        ...baseProd,
        id: "catalog-jdidc:plan:cn-i9",
        sourceId: "catalog-jdidc",
        providerId: "jdidc",
        provider: "JDIDC",
        category: "vps",
        adapter: "public_catalog",
        name: "I9高频云 8H16G",
        region: "中国内地",
        route: null,
        note: "大陆 · 单线经典云 · i9高频云",
        sourceUrl: "https://www.jdidc.cn/api/common/prolist-proxy.php",
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=2002"
      }
    ];
    payload.events = [
      {
        id: "2026-12-07T07:50:00.000Z|restock|catalog-jdidc:plan:hk-1",
        at: "2026-12-07T07:50:00.000Z",
        type: "restock",
        productId: "catalog-jdidc:plan:hk-1",
        providerId: "jdidc",
        provider: "JDIDC",
        name: "香港轻量云 2H2G",
        region: "香港",
        price: "CNY 13.9/月",
        priceValue: 13.9,
        currency: "CNY",
        stockCount: 5,
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=1001"
      },
      {
        id: "2026-12-07T07:51:00.000Z|price|catalog-jdidc:plan:cn-jj",
        at: "2026-12-07T07:51:00.000Z",
        type: "price",
        productId: "catalog-jdidc:plan:cn-jj",
        providerId: "jdidc",
        provider: "JDIDC",
        name: "九江电信(通用型 g6)",
        region: null,
        price: "CNY 36/月",
        priceValue: 36,
        previousPrice: "CNY 40/月",
        previousPriceValue: 40,
        currency: "CNY",
        stockCount: 5,
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=2001"
      },
      {
        id: "2026-12-07T07:52:00.000Z|restock|catalog-jdidc:plan:cn-i9",
        at: "2026-12-07T07:52:00.000Z",
        type: "restock",
        productId: "catalog-jdidc:plan:cn-i9",
        providerId: "jdidc",
        provider: "JDIDC",
        name: "I9高频云 8H16G",
        region: null,
        price: "CNY 235/月",
        priceValue: 235,
        currency: "CNY",
        stockCount: 2,
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=2002"
      },
      {
        id: "2026-12-07T07:53:00.000Z|price|catalog-jdidc:plan:orphan-sy",
        at: "2026-12-07T07:53:00.000Z",
        type: "price",
        productId: "catalog-jdidc:plan:orphan-sy",
        providerId: "jdidc",
        provider: "JDIDC",
        name: "沈阳电信(通用型 ga)",
        region: null,
        price: "CNY 34/月",
        priceValue: 34,
        previousPrice: "CNY 40/月",
        previousPriceValue: 40,
        currency: "CNY",
        stockCount: 2,
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=2003"
      }
    ];

    const syncRes = normalizeSnapshotPayloadSync(payload, now);
    expect(syncRes.plans.map((p) => p.name)).toEqual(["香港轻量云 2H2G"]);
    expect(syncRes.allRecords.map((p) => p.id)).toEqual(["catalog-jdidc:plan:hk-1"]);
    expect(syncRes.payload.products.length).toBe(3);
    expect(syncRes.events.map((e) => e.name)).toEqual(["香港轻量云 2H2G"]);

    const { snapshotId, pointer, snapshot } = makeCompactBundle(payload);
    const asyncRes = await loadRadarSnapshot({
      nowMs: now,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(pointer);
        if (u.endsWith(`/${snapshotId}/snapshot.json`)) return Response.json(snapshot);
        return new Response("Not Found", { status: 404 });
      }
    });
    expect(asyncRes.plans.map((p) => p.name)).toEqual(["香港轻量云 2H2G"]);
    expect(asyncRes.allRecords.map((p) => p.id)).toEqual(["catalog-jdidc:plan:hk-1"]);
    expect(asyncRes.payload.products.length).toBe(3);
    expect(asyncRes.events.map((e) => e.name)).toEqual(["香港轻量云 2H2G"]);

    // Paired region label parity: keep mixed mainland+HK/Macau while excluding explicit CN / 内地
    for (const [regionLabel, expectedVisible] of [
      ["中国内地 · 上海 / 香港", 1],
      ["中国内地 · 上海 / 澳门", 1],
      ["CN", 0],
      ["内地", 0]
    ]) {
      const regionPayload = {
        ...payload,
        products: [
          {
            ...baseProd,
            id: `catalog-demo:plan:${regionLabel}`,
            sourceId: "catalog-demo",
            providerId: "demo",
            provider: "DemoCloud",
            category: "vps",
            adapter: "public_catalog",
            name: "标准云 2H4G",
            region: regionLabel,
            route: null
          }
        ],
        events: [
          {
            id: `2026-12-07T07:55:00.000Z|restock|catalog-demo:plan:${regionLabel}`,
            at: "2026-12-07T07:55:00.000Z",
            type: "restock",
            productId: `catalog-demo:plan:${regionLabel}`,
            providerId: "demo",
            provider: "DemoCloud",
            name: "标准云 2H4G",
            region: regionLabel,
            price: "CNY 39/月",
            priceValue: 39,
            currency: "CNY",
            stockCount: 3,
            orderUrl: "https://demo.example/order/1"
          }
        ]
      };
      const res = normalizeSnapshotPayloadSync(regionPayload, now);
      expect(res.plans.length).toBe(expectedVisible);
      expect(res.allRecords.length).toBe(expectedVisible);
      expect(res.events.length).toBe(expectedVisible);
    }
  });

  it("replaces [data-boot-shell] on mount, sends priority:high on pulse, and keeps last-v2-pointer <256B and cleared on v1-fallback", async () => {
    const now = Date.parse("2026-12-03T08:00:00.000Z");
    const payload = makeBasePayload(now);
    const { snapshotId, pointer, snapshot } = makeCompactBundle(payload);
    setupHostDom("https://vpsld.com/");
    document.querySelector("[data-app-root]").innerHTML =
      '<div class="boot-shell" data-boot-shell aria-hidden="true">Loading...</div>';
    expect(document.querySelector("[data-boot-shell]")).not.toBeNull();

    const pulsePriorities = [];
    const origFetch = globalThis.fetch;
    try {
      let useRollback = false;
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) {
          pulsePriorities.push(init.priority);
          if (useRollback) {
            return Response.json({
              schemaVersion: 2,
              mode: "v1-fallback",
              updatedAt: payload.generatedAt,
              fallbackPath: "data/products.json"
            });
          }
          return Response.json(pointer);
        }
        if (u.endsWith(`/${snapshotId}/snapshot.json`)) return Response.json(snapshot);
        if (u.endsWith("/data/products.json")) return Response.json(payload);
        return new Response("Not Found", { status: 404 });
      };

      const app = mountApp({ initialNowMs: now, statsEndpoint: "" });
      activeApps.push(app);
      expect(document.querySelector("[data-boot-shell]")).toBeNull();
      await flushUi(app);

      expect(pulsePriorities[0]).toBe("high");
      const savedRaw = window.localStorage.getItem(LAST_V2_POINTER_STORAGE_KEY);
      expect(savedRaw).toBeTruthy();
      expect(savedRaw.length).toBeLessThan(256);
      expect(JSON.parse(savedRaw).snapshotId).toBe(snapshotId);

      // Rollback to v1-fallback immediately evicts cached v2 pointer
      useRollback = true;
      await app.refresh(true);
      await flushUi(app);
      expect(window.localStorage.getItem(LAST_V2_POINTER_STORAGE_KEY)).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("recovers from corrupt/shallow/mismatched warm or immutable caches via cache:reload, aborts warm reads on rollback/switch, enforces <256B pointer budget, clears pointer on auto-v1, and hides boot-shell in noscript", async () => {
    const indexHtml = readFileSync(resolvePath(import.meta.dirname, "../index.html"), "utf8");
    expect(indexHtml).toContain(
      "<noscript data-boot-noscript><style>[data-boot-shell]{display:none!important}</style></noscript>"
    );
    const scriptMatches = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    const prefetchScript = scriptMatches.find((m) => m[1].includes("__RADAR_PREFETCH__"))?.[1];
    expect(prefetchScript).toBeTruthy();

    const now = Date.parse("2026-12-03T09:00:00.000Z");
    const payload = makeBasePayload(now);
    const { snapshotId, pointer, snapshot } = makeCompactBundle(payload);
    const otherBundle = makeCompactBundle({
      ...payload,
      generatedAt: new Date(now - 60_000).toISOString()
    });

    // Verify SEO production build preserves <noscript data-boot-noscript> in <head> without injecting <div> into <head>
    const seoTmp = mkdtempSync(join(tmpdir(), "radar-seo-noscript-"));
    try {
      const seoOutDir = join(seoTmp, "dist");
      const seoDataDir = join(seoTmp, "data");
      mkdirSync(seoOutDir, { recursive: true });
      mkdirSync(seoDataDir, { recursive: true });
      writeFileSync(join(seoOutDir, "index.html"), indexHtml, "utf8");
      writeFileSync(join(seoDataDir, "products.json"), JSON.stringify(payload), "utf8");
      const seoModuleHref = pathToFileURL(
        resolvePath(import.meta.dirname, "../../../scripts/build-seo-pages.mjs")
      ).href;
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { generateSeoAndGeoAssets } = await import(${JSON.stringify(seoModuleHref)}); generateSeoAndGeoAssets(${JSON.stringify(seoOutDir)}, { siteUrl: "https://vpsld.com/", dataDir: ${JSON.stringify(seoDataDir)} });`
        ],
        { stdio: "pipe" }
      );
      const builtIndexHtml = readFileSync(join(seoOutDir, "index.html"), "utf8");
      const [headPart, bodyPart] = builtIndexHtml.split("</head>");
      expect(headPart).toContain(
        "<noscript data-boot-noscript><style>[data-boot-shell]{display:none!important}</style></noscript>"
      );
      expect(headPart).not.toContain("<div");
      expect(bodyPart).toContain("data-boot-shell");
      expect(bodyPart).toContain("<noscript>");
      expect(bodyPart).toContain("VPS雷达 (vpsld)");
    } finally {
      rmSync(seoTmp, { recursive: true, force: true });
    }

    const origFetch = globalThis.fetch;
    try {
      // 1) Shallow-valid only-if-cached ({ schemaVersion: 2, snapshotId } missing products/dict)
      //    must retry once with cache: "reload" and succeed
      setupHostDom("https://vpsld.com/");
      delete window.__RADAR_DISABLE_AUTO_MOUNT__;
      window.localStorage.setItem(
        LAST_V2_POINTER_STORAGE_KEY,
        JSON.stringify({ snapshotId, snapshotPath: pointer.snapshotPath })
      );
      const snapModes1 = [];
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(pointer);
        if (u.endsWith(`/${snapshotId}/snapshot.json`)) {
          snapModes1.push(init.cache);
          if (init.cache === "only-if-cached") {
            return Response.json({ schemaVersion: 2, snapshotId });
          }
          if (init.cache === "reload") {
            return Response.json(snapshot);
          }
          return Response.json({ schemaVersion: 2, snapshotId });
        }
        return new Response("Not Found", { status: 404 });
      };
      new Function(prefetchScript)();
      const resShallow = await loadRadarSnapshot({ nowMs: now });
      expect(resShallow.mode).toBe("v2");
      expect(resShallow.snapshotId).toBe(snapshotId);
      expect(snapModes1).toEqual(["only-if-cached", "reload"]);

      // 2) Corrupt JSON and mismatched snapshotId in immutable cache both bypass default cache via cache: "reload"
      for (const badBody of ["{corrupt-json", JSON.stringify(otherBundle.snapshot)]) {
        setupHostDom("https://vpsld.com/");
        delete window.__RADAR_DISABLE_AUTO_MOUNT__;
        window.localStorage.setItem(
          LAST_V2_POINTER_STORAGE_KEY,
          JSON.stringify({ snapshotId, snapshotPath: pointer.snapshotPath })
        );
        const snapModes = [];
        globalThis.fetch = async (url, init = {}) => {
          const u = String(url);
          if (u.endsWith("/api/v1/pulse")) return Response.json(pointer);
          if (u.endsWith(`/${snapshotId}/snapshot.json`)) {
            snapModes.push(init.cache);
            if (init.cache === "reload") {
              return Response.json(snapshot);
            }
            // Both only-if-cached and default return the poisoned immutable cache entry!
            return new Response(badBody, {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          return new Response("Not Found", { status: 404 });
        };
        new Function(prefetchScript)();
        const recovered = await loadRadarSnapshot({ nowMs: now });
        expect(recovered.mode).toBe("v2");
        expect(recovered.snapshotId).toBe(snapshotId);
        expect(snapModes).toEqual(["only-if-cached", "reload"]);
      }

      // 2a) Corrupt only-if-cached whose reload encounters a network error fires ONLY ONE reload (no default + 2nd reload) and clears pointer
      setupHostDom("https://vpsld.com/");
      delete window.__RADAR_DISABLE_AUTO_MOUNT__;
      window.localStorage.setItem(
        LAST_V2_POINTER_STORAGE_KEY,
        JSON.stringify({ snapshotId, snapshotPath: pointer.snapshotPath })
      );
      const snapModesNetFail = [];
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(pointer);
        if (u.endsWith(`/${snapshotId}/snapshot.json`)) {
          snapModesNetFail.push(init.cache);
          if (init.cache === "reload") {
            throw new TypeError("Failed to fetch");
          }
          return new Response("{corrupt-json", {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response("Not Found", { status: 404 });
      };
      new Function(prefetchScript)();
      await expect(loadRadarSnapshot({ nowMs: now })).rejects.toMatchObject({ code: "NETWORK" });
      expect(snapModesNetFail).toEqual(["only-if-cached", "reload"]);
      expect(window.localStorage.getItem(LAST_V2_POINTER_STORAGE_KEY)).toBeNull();

      // 2a-cold) Cold visit (no stored pointer): transient network error on normal default prefetch falls back to main loader's default read and succeeds
      setupHostDom("https://vpsld.com/");
      delete window.__RADAR_DISABLE_AUTO_MOUNT__;
      const coldModes = [];
      let coldSnapAttempts = 0;
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(pointer);
        if (u.endsWith(`/${snapshotId}/snapshot.json`)) {
          coldSnapAttempts += 1;
          coldModes.push(init.cache);
          if (coldSnapAttempts === 1) {
            throw new TypeError("Failed to fetch");
          }
          return Response.json(snapshot);
        }
        return new Response("Not Found", { status: 404 });
      };
      new Function(prefetchScript)();
      const coldRecovered = await loadRadarSnapshot({ nowMs: now });
      expect(coldRecovered.mode).toBe("v2");
      expect(coldRecovered.snapshotId).toBe(snapshotId);
      expect(coldModes).toEqual(["default", "default"]);

      // 2b) Caller AbortSignal during cache: "reload" recovery immediately aborts the reload request
      setupHostDom("https://vpsld.com/");
      delete window.__RADAR_DISABLE_AUTO_MOUNT__;
      window.localStorage.setItem(
        LAST_V2_POINTER_STORAGE_KEY,
        JSON.stringify({ snapshotId, snapshotPath: pointer.snapshotPath })
      );
      let reloadSignal = null;
      const callerAbort = new AbortController();
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(pointer);
        if (u.endsWith(`/${snapshotId}/snapshot.json`)) {
          if (init.cache === "only-if-cached") {
            return Response.json({ schemaVersion: 2, snapshotId });
          }
          reloadSignal = init.signal;
          return new Promise((_, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true }
            );
          });
        }
        return new Response("Not Found", { status: 404 });
      };
      new Function(prefetchScript)();
      const pendingReload = loadRadarSnapshot({
        nowMs: now,
        signal: callerAbort.signal
      });
      await vi.waitFor(() => expect(reloadSignal).toBeTruthy());
      callerAbort.abort();
      await expect(pendingReload).rejects.toMatchObject({ code: "ABORTED" });
      expect(reloadSignal.aborted).toBe(true);

      // 3) Pending only-if-cached body read is immediately aborted on v1-fallback OR switched snapshotId
      for (const nextPointer of [
        {
          schemaVersion: 2,
          mode: "v1-fallback",
          updatedAt: payload.generatedAt,
          fallbackPath: "data/products.json"
        },
        otherBundle.pointer
      ]) {
        setupHostDom("https://vpsld.com/");
        delete window.__RADAR_DISABLE_AUTO_MOUNT__;
        window.localStorage.setItem(
          LAST_V2_POINTER_STORAGE_KEY,
          JSON.stringify({ snapshotId, snapshotPath: pointer.snapshotPath })
        );
        let warmReqSignal = null;
        globalThis.fetch = async (url, init = {}) => {
          const u = String(url);
          if (u.endsWith("/api/v1/pulse")) return Response.json(nextPointer);
          if (u.endsWith(`/${snapshotId}/snapshot.json`) && init.cache === "only-if-cached") {
            warmReqSignal = init.signal;
            return {
              ok: true,
              status: 200,
              json: () =>
                new Promise((_, reject) => {
                  init.signal?.addEventListener(
                    "abort",
                    () => reject(new DOMException("Aborted", "AbortError")),
                    { once: true }
                  );
                })
            };
          }
          if (u.endsWith(`/${otherBundle.snapshotId}/snapshot.json`)) {
            return Response.json(otherBundle.snapshot);
          }
          if (u.endsWith("/data/products.json")) return Response.json(payload);
          return new Response("Not Found", { status: 404 });
        };
        new Function(prefetchScript)();
        await window.__RADAR_PREFETCH__.pointerPromise;
        expect(warmReqSignal).toBeTruthy();
        expect(warmReqSignal.aborted).toBe(true);
        const loaded = await loadRadarSnapshot({ nowMs: now });
        expect(loaded.mode).toBe(nextPointer.mode === "v1-fallback" ? "v1" : "v2");
      }

      // 3b) Switching to a new validated snapshotId whose snapshot fails (HTTP 503) immediately evicts the old stored pointer
      setupHostDom("https://vpsld.com/");
      delete window.__RADAR_DISABLE_AUTO_MOUNT__;
      window.localStorage.setItem(
        LAST_V2_POINTER_STORAGE_KEY,
        JSON.stringify({ snapshotId, snapshotPath: pointer.snapshotPath })
      );
      let warmSwitch503Signal = null;
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(otherBundle.pointer);
        if (u.endsWith(`/${snapshotId}/snapshot.json`) && init.cache === "only-if-cached") {
          warmSwitch503Signal = init.signal;
          return {
            ok: true,
            status: 200,
            json: () =>
              new Promise((_, reject) => {
                init.signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true }
                );
              })
          };
        }
        if (u.endsWith(`/${otherBundle.snapshotId}/snapshot.json`)) {
          return new Response("Service Unavailable", { status: 503 });
        }
        return new Response("Not Found", { status: 404 });
      };
      new Function(prefetchScript)();
      await expect(loadRadarSnapshot({ nowMs: now })).rejects.toMatchObject({
        code: "HTTP",
        status: 503
      });
      expect(warmSwitch503Signal?.aborted).toBe(true);
      expect(window.localStorage.getItem(LAST_V2_POINTER_STORAGE_KEY)).toBeNull();

      // 4) Defense-in-depth stale pointer (>25m) auto-fallback to newer v1 aborts pending warm read AND clears stored pointer
      setupHostDom("https://vpsld.com/");
      delete window.__RADAR_DISABLE_AUTO_MOUNT__;
      window.localStorage.setItem(
        LAST_V2_POINTER_STORAGE_KEY,
        JSON.stringify({ snapshotId, snapshotPath: pointer.snapshotPath })
      );
      const stalePointer = {
        ...pointer,
        generatedAt: new Date(now - 40 * 60_000).toISOString(),
        publishedAt: new Date(now - 40 * 60_000).toISOString()
      };
      let warmAutoV1Signal = null;
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return new Response("Not Found", { status: 404 });
        if (u.endsWith("/data/v2/latest.json")) return Response.json(stalePointer);
        if (u.endsWith(`/${snapshotId}/snapshot.json`) && init.cache === "only-if-cached") {
          warmAutoV1Signal = init.signal;
          return {
            ok: true,
            status: 200,
            json: () =>
              new Promise((_, reject) => {
                init.signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true }
                );
              })
          };
        }
        if (u.endsWith("/data/products.json")) return Response.json(payload);
        return new Response("Not Found", { status: 404 });
      };
      new Function(prefetchScript)();
      const autoV1Res = await loadRadarSnapshot({ nowMs: now });
      expect(autoV1Res.mode).toBe("v1");
      expect(warmAutoV1Signal).toBeTruthy();
      expect(warmAutoV1Signal.aborted).toBe(true);
      expect(window.localStorage.getItem(LAST_V2_POINTER_STORAGE_KEY)).toBeNull();

      // 5) 120-char snapshotId exceeding <256B budget clears stale pointer without writing >=256B, while still loading v2
      setupHostDom("https://vpsld.com/");
      window.localStorage.setItem(
        LAST_V2_POINTER_STORAGE_KEY,
        JSON.stringify({ snapshotId, snapshotPath: pointer.snapshotPath })
      );
      const longId = "s".repeat(120);
      const v1ShaLong = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      const longBundle = projectToCompact(payload, { v1Sha256: v1ShaLong, snapshotId: longId });
      const longPointer = {
        ...pointer,
        snapshotId: longId,
        v1Sha256: v1ShaLong,
        snapshotPath: `data/snapshots/${longId}/snapshot.json`,
        auditDirPath: `data/snapshots/${longId}/audit`
      };
      const longRes = await loadRadarSnapshot({
        nowMs: now,
        locationHref: "https://vpsld.com/",
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.endsWith("/api/v1/pulse")) return Response.json(longPointer);
          if (u.endsWith(`/${longId}/snapshot.json`)) return Response.json(longBundle.snapshot);
          return new Response("Not Found", { status: 404 });
        }
      });
      expect(longRes.mode).toBe("v2");
      expect(longRes.snapshotId).toBe(longId);
      expect(window.localStorage.getItem(LAST_V2_POINTER_STORAGE_KEY)).toBeNull();
    } finally {
      window.__RADAR_DISABLE_AUTO_MOUNT__ = true;
      delete window.__RADAR_PREFETCH__;
      globalThis.fetch = origFetch;
    }
  });
});
