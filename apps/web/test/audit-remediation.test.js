import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfigFromFile } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import {
  DICT_VERSION,
  VISIT_RECORDED_SESSION_KEY,
  projectToCompact
} from "@resnode-radar/contracts";
import { createLocalDataHandler, isAllowedLocalDataPath } from "../local-data-middleware.js";
import { mountApp } from "../src/main.js";
import { mountReviewDossier } from "../src/review-main.js";
import { createRadarStore } from "../src/stores/radar-store.js";
import {
  fetchSourceAudit,
  loadRadarSnapshot,
  validV1Snapshot
} from "../src/services/snapshot-client.js";
import {
  fetchVisitStats,
  hasRecordedSessionVisit,
  loadSessionVisitStats,
  markSessionVisitRecorded,
  saveSessionVisitStats
} from "../src/services/visits-client.js";
import { resolveGoHref } from "../src/utils/plan-presenters.js";

const stylesDir = resolve(process.cwd(), "src/styles");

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

function makeAuditPayload(now = Date.parse("2026-11-28T12:00:00.000Z"), generatedOffsetMs = 3 * 60_000) {
  const generatedAt = new Date(now - generatedOffsetMs).toISOString();
  const fxDate = new Date(now).toISOString().slice(0, 10);
  return {
    schemaVersion: 1,
    generatedAt,
    sourceCount: 3,
    summary: { total: 4, available: 3, unavailable: 1, unknown: 0, blocked: 0, error: 0 },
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
        id: "ev-bwh-1",
        type: "restock",
        at: new Date(now - 5 * 60_000).toISOString(),
        productId: "bwh-cn2-plain",
        providerId: "bwh",
        provider: "搬瓦工(BWH)",
        name: "BWH CN2 GIA Standard",
        region: "美国洛杉矶",
        price: "$49/year",
        priceValue: 49,
        currency: "USD",
        stockCount: 5,
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=151"
      }
    ],
    products: [
      {
        id: "bwh-cn2-plain",
        sourceId: "bwh-limited-pids",
        providerId: "bwh",
        provider: "搬瓦工(BWH)",
        category: "vps",
        adapter: "whmcs_pid",
        sourceUrl: "https://bwh81.net/",
        finalUrl: "https://bwh81.net/cart.php?a=add&pid=151",
        fetchedAt: generatedAt,
        region: "美国洛杉矶",
        route: "CN2 GIA 回国优化",
        name: "BWH CN2 GIA Standard",
        hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
        bandwidth: "2.5 Gbps / 1000 GB",
        price: "$49/year",
        priceValue: 49,
        currency: "USD",
        status: "available",
        statusLabel: "库存 5",
        stockCount: 5,
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=151",
        evidence: "PID 151 available",
        evidenceLevel: { value: "stock-count", label: "精确库存 5", className: "is-count", rank: 1 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      },
      {
        id: "zoro-cn2-native",
        sourceId: "zoro-src",
        providerId: "zorocloud",
        provider: "ZoroCloud",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: "https://my.zorocloud.com/",
        fetchedAt: generatedAt,
        region: "日本东京",
        route: "电信 CN2 GIA 原生 IP",
        name: "Zoro JP CN2 Native IP",
        hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
        bandwidth: "2.5 Gbps / 1000 GB",
        price: "$49/year",
        priceValue: 49,
        currency: "USD",
        status: "available",
        statusLabel: "库存 5",
        stockCount: 5,
        orderUrl: "https://my.zorocloud.com/order/jp",
        evidence: "WHMCS cart button",
        evidenceLevel: { value: "stock-count", label: "精确库存 5", className: "is-count", rank: 1 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      },
      {
        id: "lisa-us-home",
        sourceId: "lisahost-us",
        providerId: "lisahost",
        provider: "丽萨主机(LisaHost)",
        category: "home",
        adapter: "whmcs_group",
        sourceUrl: "https://lisahost.com/",
        fetchedAt: generatedAt,
        region: "美国洛杉矶",
        route: "美区双ISP住宅原生IP · 9929",
        name: "Lisa US Dual-ISP",
        hardware: "2 vCPU / 2 GB RAM / 40 GB NVMe",
        bandwidth: "300 Mbps / 2000 GB",
        price: "¥68/月",
        priceValue: 68,
        currency: "CNY",
        status: "available",
        statusLabel: "可订购",
        stockCount: null,
        orderUrl: "https://lisahost.com/cart.php?a=add&pid=88",
        evidence: "WHMCS order button",
        evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      },
      {
        id: "aaitr-no-order",
        sourceId: "aaitr-srv-store",
        providerId: "aaitr",
        provider: "AaITR",
        category: "home",
        adapter: "aaitr_store",
        sourceUrl: "https://www.aaitr.com/",
        fetchedAt: generatedAt,
        region: "美国",
        route: "AT&T 家宽",
        name: "AaITR No-Order Plan",
        hardware: "2 vCPU / 4 GB RAM / 40 GB NVMe",
        bandwidth: "500 Mbps / 2 TB",
        price: "$20/month",
        priceValue: 20,
        currency: "USD",
        status: "unavailable",
        statusLabel: "售罄",
        stockCount: 0,
        orderUrl: "",
        evidence: "soldout",
        evidenceLevel: { value: "unavailable", label: "页面显示售罄", className: "is-soldout", rank: 3 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      }
    ]
  };
}

function makeBundle(payload, suffix = "aaaaaaaaaaaa") {
  const v1Sha256 = suffix.repeat(6).slice(0, 64);
  const snapshotId = `snap_${Date.parse(payload.generatedAt)}_${v1Sha256.slice(0, 12)}`;
  const { snapshot, audits } = projectToCompact(payload, { v1Sha256, snapshotId });
  const pointer = {
    schemaVersion: 2,
    dictVersion: DICT_VERSION,
    mode: "v2",
    snapshotId,
    v1Sha256,
    generatedAt: payload.generatedAt,
    publishedAt: payload.generatedAt,
    snapshotPath: `data/snapshots/${snapshotId}/snapshot.json`,
    auditDirPath: `data/snapshots/${snapshotId}/audit`
  };
  return { snapshotId, pointer, snapshot, audits };
}

function setupHostDom(pathAndQuery = "/", metaBase = "./") {
  globalThis.__RADAR_DISABLE_AUTO_MOUNT__ = true;
  const ls = makeMemoryStorage();
  const ss = makeMemoryStorage();
  Object.defineProperty(window, "localStorage", { configurable: true, writable: true, value: ls });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: ls });
  Object.defineProperty(window, "sessionStorage", { configurable: true, writable: true, value: ss });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, writable: true, value: ss });
  window.innerWidth = 1440;
  window.innerHeight = 900;
  const rel = pathAndQuery.startsWith("http")
    ? new URL(pathAndQuery).pathname + new URL(pathAndQuery).search
    : pathAndQuery;
  window.history.replaceState(null, "", rel);
  document.head.innerHTML = `<meta name="radar-base" content="${metaBase}" />`;
  document.body.className = "";
  document.body.innerHTML = `<div id="app" data-app-root></div>`;
  return document.querySelector("[data-app-root]");
}

async function flushUi(app = null) {
  if (app?.refresh) await app.refresh(false);
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

function invokeMiddleware(handler, url) {
  return new Promise((resolveDone) => {
    let statusCode = 200;
    const headers = {};
    const res = {
      get statusCode() {
        return statusCode;
      },
      set statusCode(v) {
        statusCode = v;
      },
      setHeader(k, v) {
        headers[k.toLowerCase()] = v;
      },
      end(body) {
        resolveDone({ handled: true, statusCode, headers, body });
      }
    };
    handler({ url, method: "GET" }, res, () => {
      resolveDone({ handled: false, statusCode: null, headers, body: null });
    });
  });
}

function hexToRgb(hex) {
  const clean = hex.replace("#", "").trim();
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ];
}

function relativeLuminance([r, g, b]) {
  const ch = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexToRgb(hexA));
  const l2 = relativeLuminance(hexToRgb(hexB));
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

const activeApps = [];
const tempDirs = [];

afterEach(() => {
  while (activeApps.length) {
    activeApps.pop().dispose();
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("Codex Audit 3/4 Domain 3 Frontend Remediation", () => {
  it("H1: localDataMiddleware enforces strict public allowlist, regular files, and non-symlink containment", async () => {
    const root = mkdtempSync(join(tmpdir(), "radar-h1-"));
    tempDirs.push(root);
    const outsideSecret = join(root, "secret.json");
    writeFileSync(outsideSecret, JSON.stringify({ secret: true }));

    mkdirSync(join(root, "data/v2"), { recursive: true });
    mkdirSync(join(root, "data/snapshots/snap_123/audit"), { recursive: true });
    mkdirSync(join(root, "data/community"), { recursive: true });
    mkdirSync(join(root, "data/.staging"), { recursive: true });

    writeFileSync(join(root, "data/products.json"), '{"schemaVersion":1}');
    writeFileSync(join(root, "data/v2/latest.json"), '{"mode":"v2"}');
    writeFileSync(join(root, "data/v2/journal.json"), '{"internal":true}');
    writeFileSync(join(root, "data/snapshots/snap_123/snapshot.json"), '{"schemaVersion":2}');
    writeFileSync(join(root, "data/snapshots/snap_123/audit/bwh-limited-pids.json"), '{"records":{}}');
    writeFileSync(join(root, "data/community/config.json"), '{"wechatId":"ok"}');
    writeFileSync(join(root, "data/community/qr.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(root, "data/visits.sqlite"), "sqlite-bytes");
    writeFileSync(join(root, "data/visits.sqlite-wal"), "wal-bytes");
    writeFileSync(join(root, "data/visits.sqlite-shm"), "shm-bytes");
    writeFileSync(join(root, "data/collector.lock"), "lock");
    writeFileSync(join(root, "data/.staging/tmp.json"), "{}");
    writeFileSync(join(root, "data/daemon-status.json"), "{}");
    symlinkSync(outsideSecret, join(root, "data/community/sym.json"));
    mkdirSync(join(root, "data/community/dir.json"));

    const handler = createLocalDataHandler(root);

    // Allowed public artifacts succeed
    for (const [url, expectedType] of [
      ["/data/products.json", "application/json; charset=utf-8"],
      ["/data/v2/latest.json", "application/json; charset=utf-8"],
      ["/data/snapshots/snap_123/snapshot.json", "application/json; charset=utf-8"],
      ["/data/snapshots/snap_123/audit/bwh-limited-pids.json", "application/json; charset=utf-8"],
      ["/data/community/config.json", "application/json; charset=utf-8"],
      ["/data/community/qr.png", "image/png"]
    ]) {
      const r = await invokeMiddleware(handler, url);
      expect(r.handled).toBe(true);
      expect(r.statusCode).toBe(200);
      expect(r.headers["content-type"]).toBe(expectedType);
      expect(r.headers["cache-control"]).toBe("no-store");
    }

    // Forbidden files, dotfiles, WAL/SHM/locks, journal, symlinks, directories, traversal -> 403
    for (const blockedUrl of [
      "/data/visits.sqlite",
      "/data/visits.sqlite-wal",
      "/data/visits.sqlite-shm",
      "/data/collector.lock",
      "/data/v2/journal.json",
      "/data/.staging/tmp.json",
      "/data/.env",
      "/data/daemon-status.json",
      "/data/community/sym.json",
      "/data/community/dir.json",
      "/data/snapshots/../secret.json",
      "/data/%2e%2e/secret.json"
    ]) {
      const r = await invokeMiddleware(handler, blockedUrl);
      expect(r.handled).toBe(true);
      expect(r.statusCode).toBe(403);
    }

    expect(isAllowedLocalDataPath("data/v2/journal.json")).toBe(false);
    expect(isAllowedLocalDataPath("data/visits.sqlite-wal")).toBe(false);
  });

  it("H2: main app store, review dossier, and visits-client boot cleanly when localStorage/sessionStorage throw SecurityError", async () => {
    const throwingWin = {
      location: { href: "https://vpsld.com/" },
      history: { replaceState: () => {}, pushState: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
      get localStorage() {
        throw new DOMException("Storage disabled", "SecurityError");
      },
      get sessionStorage() {
        throw new DOMException("Storage disabled", "SecurityError");
      }
    };

    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now);

    const store = createRadarStore({
      window: throwingWin,
      document,
      endpoint: "data/products.json",
      statsEndpoint: "",
      initialNowMs: now,
      fetchImpl: async () => Response.json(payload)
    });
    activeApps.push(store);
    expect(store.state.theme).toBe("light");
    expect(store.state.savedKeys.size).toBe(0);
    expect(store.state.visitStats).toBeNull();

    // Mutations do not throw when storage is blocked
    expect(() => store.toggleTheme()).not.toThrow();
    expect(store.state.theme).toBe("dark");
    expect(() => store.toggleSave("k1")).not.toThrow();
    expect(store.state.savedKeys.has("k1")).toBe(true);
    expect(() => store.clearSaved()).not.toThrow();
    await store.refreshSnapshot({ force: true });
    expect(store.state.loadState).toBe("ready");

    // Review dossier also boots cleanly when localStorage throws SecurityError
    setupHostDom("/reviews/aaitr.html", "../");
    document.body.innerHTML = `
      <button type="button" data-action="toggle-theme">☾ 暗色</button>
      <div data-review-live-box data-provider-id="aaitr"></div>
    `;
    const review = await mountReviewDossier({
      window: throwingWin,
      document,
      endpoint: "data/products.json",
      initialNowMs: now,
      fetchImpl: async () => Response.json(payload)
    });
    activeApps.push(review);
    expect(document.querySelector("[data-review-live-box]")?.textContent).toContain("AaITR No-Order Plan");
    expect(() => document.querySelector("[data-action='toggle-theme']").click()).not.toThrow();

    // Direct visits-client helpers with throwing globalThis.sessionStorage
    const origSS = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    const origWinSS = Object.getOwnPropertyDescriptor(window, "sessionStorage");
    try {
      const secGetter = {
        configurable: true,
        get() {
          throw new DOMException("Blocked", "SecurityError");
        }
      };
      Object.defineProperty(globalThis, "sessionStorage", secGetter);
      Object.defineProperty(window, "sessionStorage", secGetter);
      expect(loadSessionVisitStats(undefined, now)).toBeNull();
      expect(hasRecordedSessionVisit(undefined, now)).toBe(false);
      expect(() => saveSessionVisitStats({ day: "2026-11-28", todayPv: 1, todayUv: 1, totalPv: 1, totalUv: 1 })).not.toThrow();
      expect(() => markSessionVisitRecorded(undefined, "2026-11-28")).not.toThrow();
    } finally {
      if (origSS) Object.defineProperty(globalThis, "sessionStorage", origSS);
      if (origWinSS) Object.defineProperty(window, "sessionStorage", origWinSS);
    }
  });

  it("H3 & M1 & L5: verifies v2 snapshot/audit identity, recovers from 404 via pointer re-read or v1 fallback, and evicts/bounds audit cache", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payloadA = makeAuditPayload(now, 4 * 60_000);
    const payloadB = makeAuditPayload(now, 2 * 60_000);
    const bundleA = makeBundle(payloadA, "111111111111");
    const bundleB = makeBundle(payloadB, "222222222222");

    // H3a: Mismatched snapshotId in compactBody MUST reject and never commit
    await expect(
      loadRadarSnapshot({
        nowMs: now,
        locationHref: "https://vpsld.com/",
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.endsWith("/api/v1/pulse")) return Response.json(bundleA.pointer);
          if (u.endsWith(`/${bundleA.snapshotId}/snapshot.json`)) return Response.json(bundleB.snapshot);
          return new Response("Not Found", { status: 404 });
        }
      })
    ).rejects.toMatchObject({ code: "SNAPSHOT_MISMATCH" });

    // H3b: Mismatched audit shard snapshotId or sourceId MUST reject and NOT enter cache
    const auditCache = new Map();
    const wrongSnapShard = bundleB.audits.get("bwh-limited-pids");
    await expect(
      fetchSourceAudit({
        snapshotId: bundleA.snapshotId,
        sourceId: "bwh-limited-pids",
        cache: auditCache,
        locationHref: "https://vpsld.com/",
        fetchImpl: async () => Response.json(wrongSnapShard)
      })
    ).rejects.toMatchObject({ code: "AUDIT_MISMATCH" });
    expect(auditCache.size).toBe(0);

    const wrongSrcShard = bundleA.audits.get("zoro-src");
    await expect(
      fetchSourceAudit({
        snapshotId: bundleA.snapshotId,
        sourceId: "bwh-limited-pids",
        cache: auditCache,
        locationHref: "https://vpsld.com/",
        fetchImpl: async () => Response.json(wrongSrcShard)
      })
    ).rejects.toMatchObject({ code: "AUDIT_MISMATCH" });
    expect(auditCache.size).toBe(0);

    // L5a: fetchSourceAudit bounds cache size via maxCacheEntries
    const boundedCache = new Map();
    for (const srcId of ["bwh-limited-pids", "zoro-src", "lisahost-us"]) {
      await fetchSourceAudit({
        snapshotId: bundleA.snapshotId,
        sourceId: srcId,
        cache: boundedCache,
        maxCacheEntries: 2,
        locationHref: "https://vpsld.com/",
        fetchImpl: async () => Response.json(bundleA.audits.get(srcId))
      });
    }
    expect(boundedCache.size).toBe(2);
    expect(boundedCache.has(`${bundleA.snapshotId}:bwh-limited-pids`)).toBe(false);
    expect(boundedCache.has(`${bundleA.snapshotId}:zoro-src`)).toBe(true);
    expect(boundedCache.has(`${bundleA.snapshotId}:lisahost-us`)).toBe(true);

    // M1a: On 404 for v2 snapshot URL, re-read pointer once and load refreshed v2 snapshot
    let pulseReads = 0;
    const recoveredV2 = await loadRadarSnapshot({
      nowMs: now,
      locationHref: "https://vpsld.com/",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) {
          pulseReads += 1;
          return Response.json(pulseReads === 1 ? bundleA.pointer : bundleB.pointer);
        }
        if (u.endsWith(`/${bundleA.snapshotId}/snapshot.json`)) {
          return new Response("GC'd", { status: 404 });
        }
        if (u.endsWith(`/${bundleB.snapshotId}/snapshot.json`)) {
          return Response.json(bundleB.snapshot);
        }
        return new Response("Not Found", { status: 404 });
      }
    });
    expect(pulseReads).toBe(2);
    expect(recoveredV2.mode).toBe("v2");
    expect(recoveredV2.snapshotId).toBe(bundleB.snapshotId);

    // M1b: If pointer re-read recovery still fails (404/mismatch), automatically fall back to validated v1 data/products.json
    let pulseReadsFallback = 0;
    const recoveredV1 = await loadRadarSnapshot({
      nowMs: now,
      locationHref: "https://vpsld.com/",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) {
          pulseReadsFallback += 1;
          return Response.json(pulseReadsFallback === 1 ? bundleA.pointer : bundleB.pointer);
        }
        if (u.endsWith(`/${bundleA.snapshotId}/snapshot.json`)) {
          return new Response("GC'd", { status: 404 });
        }
        if (u.endsWith(`/${bundleB.snapshotId}/snapshot.json`)) {
          // Mismatched snapshot on retry -> must fall back to v1!
          return Response.json(bundleA.snapshot);
        }
        if (u.endsWith("/data/products.json")) {
          return Response.json(payloadB);
        }
        return new Response("Not Found", { status: 404 });
      }
    });
    expect(recoveredV1.mode).toBe("v1");
    expect(recoveredV1.plans.length).toBeGreaterThan(0);

    // L5b: Store evicts previous snapshot audit shards whenever active snapshotId changes
    let activeBundle = bundleA;
    let auditFetchCountA = 0;
    setupHostDom("https://vpsld.com/");
    const store = createRadarStore({
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(activeBundle.pointer);
        if (u.endsWith(`/${bundleA.snapshotId}/snapshot.json`)) return Response.json(bundleA.snapshot);
        if (u.endsWith(`/${bundleB.snapshotId}/snapshot.json`)) return Response.json(bundleB.snapshot);
        if (u.endsWith(`/${bundleA.snapshotId}/audit/bwh-limited-pids.json`)) {
          auditFetchCountA += 1;
          return Response.json(bundleA.audits.get("bwh-limited-pids"));
        }
        if (u.endsWith(`/${bundleB.snapshotId}/audit/bwh-limited-pids.json`)) {
          return Response.json(bundleB.audits.get("bwh-limited-pids"));
        }
        return new Response("Not Found", { status: 404 });
      }
    });
    activeApps.push(store);
    await store.refreshSnapshot({ force: true });
    store.openInspector("bwh-cn2-plain");
    await flushUi();
    expect(auditFetchCountA).toBe(1);

    // Switch snapshot A -> B -> A: audit shard from A must have been evicted, so switching back re-fetches!
    activeBundle = bundleB;
    await store.refreshSnapshot({ force: true });
    await flushUi();
    activeBundle = bundleA;
    await store.refreshSnapshot({ force: true });
    await flushUi();
    expect(auditFetchCountA).toBe(2);
  });

  it("M2: resolveGoHref emits /go on root and base-aware /mirror/go on subpath deployments across views", async () => {
    // Unit checks
    const rootDoc = { querySelector: () => ({ getAttribute: () => "./" }) };
    const reviewDoc = { querySelector: () => ({ getAttribute: () => "../" }) };
    expect(
      resolveGoHref("bwh", {
        targetUrl: "https://bwh81.net/cart.php?a=add&pid=151",
        productId: "bwh-1",
        src: "table",
        doc: rootDoc,
        locationHref: "https://vpsld.com/"
      })
    ).toMatch(/^\/go\/bwh\?/);

    expect(
      resolveGoHref("bwh", {
        targetUrl: "https://bwh81.net/cart.php?a=add&pid=151",
        productId: "bwh-1",
        src: "table",
        doc: rootDoc,
        locationHref: "https://example.org/mirror/"
      })
    ).toMatch(/^\/mirror\/go\/bwh\?/);

    expect(
      resolveGoHref("aaitr", {
        targetUrl: "https://www.aaitr.com/order",
        productId: "a1",
        src: "review",
        doc: reviewDoc,
        locationHref: "https://example.org/mirror/reviews/aaitr.html"
      })
    ).toMatch(/^\/mirror\/go\/aaitr\?/);

    // Mounted subpath app checks
    setupHostDom("/mirror/?status=all", "./");
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now);
    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    const tableBuy = document.querySelector("tr[data-product-id='bwh-cn2-plain'] a.btn-buy-cta");
    expect(tableBuy?.getAttribute("href")).toMatch(/^\/mirror\/go\/bwh\?/);

    app.store.setLayout("grid");
    await nextTick();
    const cardBuy = document.querySelector(".plan-card[data-product-id='lisa-us-home'] a.btn-buy-cta");
    expect(cardBuy?.getAttribute("href")).toMatch(/^\/mirror\/go\/lisahost\?/);

    app.store.setView("providers");
    await nextTick();
    const provLink = document.querySelector("[data-provider-id='bwh'] .provider-foot a");
    expect(provLink?.getAttribute("href")).toBe("/mirror/go/bwh?src=providers");
  });

  it("M3, M4, M5 & M9: PartnerModal enforces JSON receipts, honest copy, idempotencyKey, abort/stale-session guard, URL/email validation, and retryable communityConfig load", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now);

    let cfgCalls = 0;
    let submitHandler = null;
    const submitCalls = [];

    const fetchMock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      if (u.includes("data/community/config.json")) {
        cfgCalls += 1;
        if (cfgCalls === 1) {
          // Transient 503: must NOT lock communityConfigLoaded = true!
          return new Response("Unavailable", { status: 503 });
        }
        return Response.json({ contactEmail: "partner-ops@vpsld.com", wechatId: "ops_wx_99" });
      }
      if (u.includes("api/v1/submissions")) {
        submitCalls.push({
          headers: init.headers,
          signal: init.signal,
          body: JSON.parse(init.body)
        });
        return submitHandler(init);
      }
      return Response.json(payload);
    });

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: fetchMock,
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    // M9: Opening PartnerModal triggers community config load; 503 stays retryable; reopening loads config!
    app.store.setPartnerModalOpen(true, "inclusion");
    await flushUi();
    expect(cfgCalls).toBe(1);
    expect(app.store.state.communityConfigLoaded).toBe(false);

    app.store.setPartnerModalOpen(false);
    await nextTick();
    app.store.setPartnerModalOpen(true, "inclusion");
    await flushUi();
    expect(cfgCalls).toBe(2);
    expect(app.store.state.communityConfigLoaded).toBe(true);
    const modal = document.querySelector("[data-partner-modal]");
    expect(modal?.textContent).toContain("partner-ops@vpsld.com");
    expect(modal?.textContent).toContain("ops_wx_99");

    const setField = (name, val) => {
      const el = modal.querySelector(`[data-field='${name}']`);
      el.value = val;
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    };

    // M5a: Relative URL rejected (never resolved against page URL)
    setField("providerName", "TestCloud");
    setField("websiteUrl", "/relative/path");
    setField("contactChannel", "email");
    setField("contactValue", "valid@testcloud.org");
    await nextTick();
    modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUi();
    expect(submitCalls.length).toBe(0);
    expect(modal.querySelector("[data-partner-error]")?.textContent).toContain("http(s)");

    // M5b: Invalid email rejected when contactChannel === "email"
    setField("websiteUrl", "testcloud.org");
    setField("contactValue", "not-an-email");
    await nextTick();
    modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUi();
    expect(submitCalls.length).toBe(0);
    expect(modal.querySelector("[data-partner-error]")?.textContent).toContain("邮箱");

    // M3a: Valid bare domain normalizes to https://testcloud.org/, but 200 HTML SPA fallback MUST NOT show success!
    setField("contactValue", "bd@testcloud.org");
    await nextTick();
    submitHandler = async () =>
      new Response("<!doctype html><html><body>SPA</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" }
      });
    modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUi();
    expect(submitCalls.length).toBe(1);
    expect(submitCalls[0].body.websiteUrl).toBe("https://testcloud.org/");
    expect(submitCalls[0].headers["X-Idempotency-Key"]).toBeTruthy();
    expect(submitCalls[0].body.idempotencyKey).toBe(submitCalls[0].headers["X-Idempotency-Key"]);
    expect(modal.querySelector("[data-partner-success]")).toBeNull();
    expect(modal.querySelector("[data-partner-fallback]")).not.toBeNull();

    // M3b: 200 JSON without ok:true + id/accepted MUST NOT show success!
    submitHandler = async () => Response.json({ ok: true }, { status: 200 });
    modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUi();
    expect(modal.querySelector("[data-partner-success]")).toBeNull();
    expect(modal.querySelector("[data-partner-fallback]")).not.toBeNull();

    // M4: Closing modal mid-flight aborts signal, resets submitting, and ignores stale response after reopen
    let resolveStale;
    submitHandler = () =>
      new Promise((res) => {
        resolveStale = res;
      });
    modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await nextTick();
    const staleCall = submitCalls.at(-1);
    expect(staleCall.signal.aborted).toBe(false);

    // Close and reopen before stale request resolves
    app.store.setPartnerModalOpen(false);
    await nextTick();
    expect(staleCall.signal.aborted).toBe(true);
    app.store.setPartnerModalOpen(true, "inclusion");
    await nextTick();
    expect(modal.querySelector("[data-action='submit-partner']")?.disabled).toBe(false);

    // Now resolve the stale promise with a valid receipt -> MUST be ignored!
    resolveStale(Response.json({ ok: true, id: "sub_stale" }, { status: 201 }));
    await flushUi();
    expect(modal.querySelector("[data-partner-success]")).toBeNull();

    // M3c: Fresh valid JSON receipt succeeds with honest copy
    submitHandler = async () => Response.json({ ok: true, id: "sub_live_1" }, { status: 201 });
    modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUi();
    const successEl = modal.querySelector("[data-partner-success]");
    expect(successEl).not.toBeNull();
    expect(successEl?.textContent).toContain("申请已登记入库，站长将尽快核验并联系");
    expect(successEl?.textContent).not.toContain("站长 TG 已收到实时提醒");
  });

  it("M6, M7, M8, M10, M11: FilterDock mobile modal focus trap, keyboard plan-title buttons, CompareModal IP diff, SponsorStrip disclosure+staleness, and LiveTickerRibbon contrast", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const freshPayload = makeAuditPayload(now, 3 * 60_000);
    setupHostDom("https://vpsld.com/?status=all");

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(freshPayload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    // M6: Mobile filter sheet has role="dialog" aria-modal="true", focuses inside on open, traps Tab/Shift+Tab, closes on Escape & restores focus
    const sheet = document.querySelector("[data-mobile-filter-sheet]");
    expect(sheet?.getAttribute("role")).toBe("dialog");
    expect(sheet?.getAttribute("aria-modal")).toBe("true");
    const openBtn = document.querySelector("[data-action='open-mobile-rail']");
    openBtn.focus();
    openBtn.click();
    await nextTick();
    await nextTick();
    expect(app.store.state.mobileRailOpen).toBe(true);
    expect(sheet.contains(document.activeElement)).toBe(true);

    const sheetButtons = [...sheet.querySelectorAll("button, input, select, textarea, [href]")].filter(
      (el) => !el.disabled && !el.hidden
    );
    const firstBtn = sheetButtons[0];
    const lastBtn = sheetButtons[sheetButtons.length - 1];

    lastBtn.focus();
    const tabForward = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    lastBtn.dispatchEvent(tabForward);
    expect(tabForward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstBtn);

    firstBtn.focus();
    const tabBack = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    firstBtn.dispatchEvent(tabBack);
    expect(tabBack.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(lastBtn);

    // Escape closes mobile filter sheet and restores focus to opener
    lastBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await nextTick();
    await nextTick();
    expect(app.store.state.mobileRailOpen).toBe(false);
    expect(document.activeElement).toBe(openBtn);

    // M7: Plan title is a native focusable <button type="button"> opening Inspector in BOTH table and card layouts
    const tableTitleBtn = document.querySelector("tr[data-product-id='bwh-cn2-plain'] .plan-title");
    expect(tableTitleBtn?.tagName).toBe("BUTTON");
    expect(tableTitleBtn?.getAttribute("type")).toBe("button");
    tableTitleBtn.click();
    await nextTick();
    expect(app.store.state.inspectId).toBe("bwh-cn2-plain");
    app.store.openInspector(null);
    await nextTick();

    app.store.setLayout("grid");
    await nextTick();
    const cardTitleBtn = document.querySelector(".plan-card[data-product-id='zoro-cn2-native'] .plan-title");
    expect(cardTitleBtn?.tagName).toBe("BUTTON");
    expect(cardTitleBtn?.getAttribute("type")).toBe("button");
    cardTitleBtn.click();
    await nextTick();
    expect(app.store.state.inspectId).toBe("zoro-cn2-native");
    app.store.openInspector(null);
    app.store.setLayout("table");
    await nextTick();

    // M8: CompareModal distinguishes "优化·原生IP" vs "回国优化" when compareDiffOnly is enabled
    const bwhPlan = app.store.plans.value.find((p) => p.id === "bwh-cn2-plain");
    const zoroPlan = app.store.plans.value.find((p) => p.id === "zoro-cn2-native");
    expect(bwhPlan._classify.ipTier.value).toBe("cn-optimized");
    expect(zoroPlan._classify.ipTier.value).toBe("cn-optimized");
    expect(bwhPlan._classify.ipTier.label).toBe("回国优化");
    expect(zoroPlan._classify.ipTier.label).toBe("优化·原生IP");

    app.store.toggleCompare(bwhPlan._key);
    app.store.toggleCompare(zoroPlan._key);
    app.store.setCompareOpen(true);
    app.store.toggleCompareDiffOnly();
    await nextTick();

    const ipRow = [...document.querySelectorAll("[data-compare-modal] .compare-table tbody tr")].find((tr) =>
      tr.textContent.includes("本质与 IP 层级")
    );
    expect(ipRow).toBeTruthy();
    expect(ipRow.classList.contains("is-diff")).toBe(true);
    expect(ipRow.classList.contains("is-same-hidden")).toBe(false);
    app.store.clearCompare();
    await nextTick();

    // M10: SponsorStrip always renders immutable "合作赞助" disclosure + stale stock copy when snapshot is stale
    app.store.state.sponsorsOverrides = {
      featuredSlots: [
        {
          id: "slot-lisa",
          providerId: "lisahost",
          badgeLabel: "站长力荐",
          headline: "美西住宅节点",
          expiresAt: "2027-12-31T00:00:00Z"
        }
      ]
    };
    await nextTick();
    const sponsorCard = document.querySelector("[data-sponsor-strip] .sponsor-card");
    expect(sponsorCard?.querySelector("[data-sponsor-disclosure]")?.textContent?.trim()).toBe("合作赞助");
    expect(sponsorCard?.querySelector("[data-sponsor-tag]")?.textContent?.trim()).toBe("站长力荐");
    expect(sponsorCard?.textContent).toContain("实时在售 1 款");

    // Advance store clock past 30m -> snapshot becomes stale -> SponsorStrip qualifies stock copy!
    app.store.tickClock(now + 45 * 60_000);
    await nextTick();
    expect(app.store.isStale.value).toBe(true);
    expect(sponsorCard?.textContent).toContain("快照记录在售 1 款（数据待刷新）");
    expect(sponsorCard?.textContent).not.toContain("实时在售 1 款");

    // M11: LiveTickerRibbon uses .ticker-time without --ink-faint and meets WCAG AA >= 4.5:1 in light & dark themes
    const tickerTimeEl = document.querySelector("[data-live-ribbon] .ticker-time");
    expect(tickerTimeEl).not.toBeNull();
    expect(tickerTimeEl?.getAttribute("style") || "").not.toContain("--ink-faint");
    const tokensCss = readFileSync(join(stylesDir, "tokens.css"), "utf8");
    const componentsCss = readFileSync(join(stylesDir, "components.css"), "utf8");
    expect(componentsCss).toMatch(/\.ticker-time\s*\{[^}]*color:\s*var\(--neutral-fg\)/);
    // Light: --neutral-fg (#475569) on --bg-surface (#ffffff) & hover --accent-soft (#eff6ff)
    // Dark: --neutral-fg (#94a3b8) on --bg-surface (#111827)
    expect(tokensCss).toContain("--neutral-fg: #475569;");
    expect(tokensCss).toContain("--neutral-fg: #94a3b8;");
    expect(contrastRatio("#475569", "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#475569", "#eff6ff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#94a3b8", "#111827")).toBeGreaterThanOrEqual(4.5);

    // AppFooter target="_blank" links all carry rel="noopener noreferrer"
    const blankFooterLinks = [...document.querySelectorAll(".site-footer a[target='_blank']")];
    expect(blankFooterLinks.length).toBeGreaterThanOrEqual(4);
    for (const a of blankFooterLinks) {
      const tokens = (a.getAttribute("rel") || "").split(/\s+/);
      expect(tokens).toContain("noopener");
      expect(tokens).toContain("noreferrer");
    }
  });

  it("L1, L2, L3, L4, L6: stats fallback & retry, honest copy failure toast, provSort URL sync, ReviewLiveBox inspect link without orderUrl, and expired WeChat QR fallback", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const validStats = {
      schemaVersion: 1,
      day: "2026-11-28",
      todayPv: 10,
      todayUv: 5,
      totalPv: 100,
      totalUv: 40
    };

    // L1a: fetchVisitStats falls back ONLY on 404/405/501, NOT on 503 or unreadable 200
    for (const fallbackStatus of [404, 405, 501]) {
      const urls = [];
      const res = await fetchVisitStats(null, {
        record: true,
        locationHref: "https://vpsld.com/",
        fetchImpl: async (u) => {
          urls.push(String(u));
          if (String(u).endsWith("/api/v1/stats")) return new Response("Err", { status: fallbackStatus });
          return Response.json(validStats);
        }
      });
      expect(res).toEqual(validStats);
      expect(urls.length).toBe(2);
    }

    for (const nonFallback of [
      () => new Response("Service Unavailable", { status: 503 }),
      () => new Response("<html>not json</html>", { status: 200 })
    ]) {
      const urls = [];
      const res = await fetchVisitStats(null, {
        record: true,
        locationHref: "https://vpsld.com/",
        fetchImpl: async (u) => {
          urls.push(String(u));
          return nonFallback();
        }
      });
      expect(res).toBeNull();
      expect(urls.length).toBe(1);
    }

    // L1b: Transient 503 on visit POST leaves VISIT_RECORDED_SESSION_KEY unset and retries POST on next sync
    setupHostDom("https://vpsld.com/?view=providers&provSort=price-asc");
    const payload = makeAuditPayload(now);
    let statsPostAttempts = 0;
    const store = createRadarStore({
      endpoint: "data/products.json",
      initialNowMs: now,
      fetchImpl: async (u, init = {}) => {
        if (String(u).includes("/api/v1/stats")) {
          if (init.method === "POST") {
            statsPostAttempts += 1;
            if (statsPostAttempts === 1) return new Response("Busy", { status: 503 });
          }
          return Response.json(validStats);
        }
        return Response.json(payload);
      }
    });
    activeApps.push(store);

    await store.syncVisitCounterOnce();
    expect(statsPostAttempts).toBe(1);
    expect(window.sessionStorage.getItem(VISIT_RECORDED_SESSION_KEY)).toBeNull();

    // Next poll retries POST and marks session recorded only after success!
    await store.syncVisitCounterOnce();
    expect(statsPostAttempts).toBe(2);
    expect(window.sessionStorage.getItem(VISIT_RECORDED_SESSION_KEY)).toBe("2026-11-28");

    // Subsequent sync sends GET (not another POST)
    await store.syncVisitCounterOnce();
    expect(statsPostAttempts).toBe(2);

    // L2: copyTextWithToast checks execCommand return value and reports failure when both fail
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => { throw new Error("Denied"); }) }
    });
    const origExec = document.execCommand;
    document.execCommand = vi.fn(() => false);
    try {
      const ok = await store.copyTextWithToast("BWHCODE", "优惠码");
      expect(ok).toBe(false);
      expect(store.state.toastMessage).toBe("复制失败，请手动选中复制");
      expect(store.state.toastType).toBe("warning");
    } finally {
      document.execCommand = origExec;
    }

    // L3: providersSort initializes from URL (?provSort=price-asc) and syncs URL on setProvidersSort
    expect(store.state.providersSort).toBe("price-asc");
    store.setProvidersSort("available-desc");
    expect(window.location.search).toContain("provSort=available-desc");

    // L4: ReviewLiveBox keeps Inspector link visible even when orderUrl is absent
    setupHostDom("/reviews/aaitr.html", "../");
    document.body.innerHTML = `<div data-review-live-box data-provider-id="aaitr"></div>`;
    const dossier = await mountReviewDossier({
      endpoint: "data/products.json",
      initialNowMs: now,
      fetchImpl: async () => Response.json(payload)
    });
    activeApps.push(dossier);
    const inspectLink = document.querySelector("[data-review-live-box] [data-review-inspect-link]");
    const orderLink = document.querySelector("[data-review-live-box] [data-review-order-link]");
    expect(inspectLink).not.toBeNull();
    expect(inspectLink?.getAttribute("href")).toBe("../index.html?inspect=aaitr-no-order");
    expect(orderLink).toBeNull();

    // L6: CommunityModal reads ./community/wechat-qr-meta.json and shows expired fallback for expired groups
    setupHostDom("https://vpsld.com/");
    const expiredApp = mountApp({
      endpoint: "data/products.json",
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.includes("data/community/config.json")) {
          return Response.json({
            wechatGroupQrUrls: [
              "./community/wechat-group-1.png",
              "./community/wechat-group-2.png"
            ]
          });
        }
        if (s.includes("community/wechat-qr-meta.json")) {
          return Response.json({
            schemaVersion: 1,
            expiresAt: "2026-11-27T00:00:00.000Z",
            groups: {
              "1": { file: "wechat-group-1.png", expiresAt: "2026-11-27T00:00:00.000Z" },
              "2": { file: "wechat-group-2.png", expiresAt: "2026-12-10T00:00:00.000Z" }
            }
          });
        }
        return Response.json(payload);
      }
    });
    activeApps.push(expiredApp);
    await flushUi(expiredApp);

    expiredApp.store.setCommunityModalOpen(true);
    await flushUi();
    const commModal = document.querySelector("[data-community-modal]");
    // Group 1 is expired -> must NOT show scannable <img>, must show expired fallback!
    expect(commModal?.querySelector("[data-wechat-qr]")).toBeNull();
    const expiredFallback = commModal?.querySelector("[data-wechat-qr-fallback]");
    expect(expiredFallback?.getAttribute("data-wechat-qr-expired")).toBe("true");
    expect(expiredFallback?.textContent).toContain("过期");

    // Switching to group 2 (valid until 2026-12-10) renders the scannable QR image!
    commModal?.querySelector("[data-wechat-group-tab='2']")?.click();
    await nextTick();
    expect(commModal?.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe("./community/wechat-group-2.png");
  });
});

describe("Codex Re-Audit 3/4 Final Micro-Remediation (H1, M1, M3, M4, M6, M10, L5, L6)", () => {
  it("H1: vite.config.js narrows server.fs.allow & server.fs.deny, and localDataMiddleware returns 403 for dangling symlinks", async () => {
    const appRoot = resolve(process.cwd());
    const repoRoot = resolve(appRoot, "../..");
    const loaded = await loadConfigFromFile(
      { command: "serve", mode: "development" },
      resolve(appRoot, "vite.config.js")
    );
    const fsCfg = loaded?.config?.server?.fs;
    expect(fsCfg?.strict).toBe(true);
    expect(fsCfg?.allow).toEqual([
      appRoot,
      resolve(repoRoot, "packages/contracts"),
      resolve(repoRoot, "node_modules")
    ]);
    expect(fsCfg?.allow).not.toContain(repoRoot);
    expect(fsCfg?.allow).not.toContain(resolve(repoRoot, "data"));
    for (const pattern of [
      "**/.sqlite*",
      "**/*.sqlite*",
      "**/*.lock",
      "**/data/v2/journal.json",
      "**/.local/**",
      "**/.env*"
    ]) {
      expect(fsCfg?.deny).toContain(pattern);
    }

    const root = mkdtempSync(join(tmpdir(), "radar-h1-dangling-"));
    tempDirs.push(root);
    mkdirSync(join(root, "data/community"), { recursive: true });
    mkdirSync(join(root, "data/snapshots"), { recursive: true });
    symlinkSync(join(root, "does-not-exist-target.json"), join(root, "data/community/dangling.json"));
    symlinkSync(join(root, "does-not-exist-dir"), join(root, "data/snapshots/dangling_dir"));

    const handler = createLocalDataHandler(root);

    // Dangling leaf symlink -> immediate 403 (must NOT fall through to Vite!)
    const danglingLeaf = await invokeMiddleware(handler, "/data/community/dangling.json");
    expect(danglingLeaf.handled).toBe(true);
    expect(danglingLeaf.statusCode).toBe(403);

    // Dangling intermediate directory symlink -> immediate 403
    const danglingDir = await invokeMiddleware(handler, "/data/snapshots/dangling_dir/snapshot.json");
    expect(danglingDir.handled).toBe(true);
    expect(danglingDir.statusCode).toBe(403);

    // Genuinely absent allowlisted regular file still falls through cleanly
    const absentRegular = await invokeMiddleware(handler, "/data/community/missing-regular.json");
    expect(absentRegular.handled).toBe(false);
  });

  it("M1: v1 data/products.json fallback explicitly rejects schemaVersion === 2 and compact sources dictionaries", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now, 2 * 60_000);
    const bundle = makeBundle(payload, "333333333333");

    expect(validV1Snapshot(bundle.snapshot)).toBe(false);
    expect(
      validV1Snapshot({
        ...payload,
        sources: { "bwh-limited-pids": { providerId: "bwh" } }
      })
    ).toBe(false);

    // Fallback triggered via v1-fallback pointer when data/products.json mistakenly serves v2 CompactSnapshot
    const v1FallbackPtr = {
      ...bundle.pointer,
      mode: "v1-fallback"
    };
    await expect(
      loadRadarSnapshot({
        nowMs: now,
        locationHref: "https://vpsld.com/",
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.endsWith("/api/v1/pulse")) return Response.json(v1FallbackPtr);
          if (u.endsWith("/data/products.json")) return Response.json(bundle.snapshot);
          return new Response("Not Found", { status: 404 });
        }
      })
    ).rejects.toMatchObject({ code: "SCHEMA" });

    // Fallback when data/products.json has schemaVersion: 1 alongside a compact sources dictionary
    await expect(
      loadRadarSnapshot({
        nowMs: now,
        locationHref: "https://vpsld.com/",
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.endsWith("/api/v1/pulse")) return new Response("Not Found", { status: 404 });
          if (u.endsWith("/data/v2/latest.json")) return new Response("Not Found", { status: 404 });
          if (u.endsWith("/data/products.json")) {
            return Response.json({ ...payload, sources: bundle.snapshot.sources });
          }
          return new Response("Not Found", { status: 404 });
        }
      })
    ).rejects.toMatchObject({ code: "SCHEMA" });
  });

  it("M3 & M4: PartnerModal strictly validates receipts and reuses draftIdempotencyKey across retries until edited or reopened", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now);
    const calls = [];
    let nextResponder = async () => Response.json({ ok: true, id: {} }, { status: 200 });

    const app = mountApp({
      endpoint: "data/products.json",
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.includes("data/community/config.json")) return new Response("Not Found", { status: 404 });
        if (u.includes("api/v1/submissions")) {
          calls.push({
            keyHeader: init.headers["X-Idempotency-Key"],
            body: JSON.parse(init.body)
          });
          return nextResponder(init);
        }
        return Response.json(payload);
      }
    });
    activeApps.push(app);
    await flushUi(app);

    app.store.setPartnerModalOpen(true, "inclusion");
    await flushUi();
    const modal = document.querySelector("[data-partner-modal]");
    const setField = (name, val) => {
      const el = modal.querySelector(`[data-field='${name}']`);
      el.value = val;
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    };
    const submitForm = async () => {
      modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flushUi();
    };

    setField("providerName", "RetryCloud");
    setField("websiteUrl", "https://retrycloud.example.com");
    setField("contactChannel", "telegram");
    setField("contactValue", "@retry_ops");
    await nextTick();

    // M3: Reject {"ok": true, "id": {}}, whitespace id, non-positive numeric id, and array id
    for (const invalidBody of [
      { ok: true, id: {} },
      { ok: true, id: "   " },
      { ok: true, id: 0 },
      { ok: true, id: -3 },
      { ok: true, id: [] }
    ]) {
      nextResponder = async () => Response.json(invalidBody, { status: 200 });
      await submitForm();
      expect(modal.querySelector("[data-partner-success]")).toBeNull();
      expect(modal.querySelector("[data-partner-fallback]")).not.toBeNull();
    }

    // M4: Retrying the unchanged draft (including after timeout/network throw) reuses the EXACT SAME idempotency key!
    nextResponder = async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    await submitForm();
    const firstKey = calls[0].keyHeader;
    expect(firstKey).toBeTruthy();
    for (const call of calls) {
      expect(call.keyHeader).toBe(firstKey);
      expect(call.body.idempotencyKey).toBe(firstKey);
    }

    // Modifying a draft field MUST reset draftIdempotencyKey so the next attempt uses a fresh key
    setField("message", "新增补充说明");
    nextResponder = async () => Response.json({ ok: true, id: 42 }, { status: 201 });
    await submitForm();
    const editedCall = calls.at(-1);
    expect(editedCall.keyHeader).not.toBe(firstKey);
    expect(editedCall.body.idempotencyKey).toBe(editedCall.keyHeader);
    // M3: Positive finite numeric id is accepted
    expect(modal.querySelector("[data-partner-success]")).not.toBeNull();

    // Resetting form and accepting { ok: true, accepted: true } generates another fresh key
    modal.querySelector("[data-action='reset-partner-form']").click();
    await nextTick();
    setField("providerName", "RetryCloud");
    setField("websiteUrl", "https://retrycloud.example.com");
    setField("contactValue", "@retry_ops");
    nextResponder = async () => Response.json({ ok: true, accepted: true }, { status: 202 });
    await submitForm();
    expect(calls.at(-1).keyHeader).not.toBe(editedCall.keyHeader);
    expect(modal.querySelector("[data-partner-success]")).not.toBeNull();
  });

  it("M6: layout.css transitions visibility immediately on open and FilterDock defers focus to requestAnimationFrame when visibility is hidden", async () => {
    const layoutCss = readFileSync(join(stylesDir, "layout.css"), "utf8");
    expect(layoutCss).toMatch(
      /\.mobile-filter-sheet\s*\{[^}]*visibility:\s*hidden;[^}]*transition:[^;]*visibility\s+0s\s+linear\s+200ms/s
    );
    expect(layoutCss).toMatch(
      /\.mobile-filter-sheet\.is-mobile-open\s*\{[^}]*visibility:\s*visible;[^}]*transition:[^;]*visibility\s+0s\s+linear\s+0s/s
    );

    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now, 3 * 60_000);
    setupHostDom("https://vpsld.com/?status=all");

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    const sheet = document.querySelector("[data-mobile-filter-sheet]");
    const closeBtn = sheet.querySelector("[data-action='close-mobile-rail']");
    const openBtn = document.querySelector("[data-action='open-mobile-rail']");

    let simulatedVisibility = "hidden";
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, ...rest) => {
      const base = origGetComputedStyle(el, ...rest);
      if (el === sheet || sheet.contains(el)) {
        return { display: "flex", visibility: simulatedVisibility };
      }
      return base;
    });

    const rafQueue = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const focusSpy = vi.spyOn(closeBtn, "focus");

    openBtn.focus();
    openBtn.click();
    await nextTick();
    await nextTick();

    // While visibility is still hidden, focus MUST NOT be attempted yet!
    expect(focusSpy).not.toHaveBeenCalled();
    expect(rafQueue.length).toBeGreaterThan(0);

    // Once visibility flips to visible on the animation frame, focus lands inside the sheet!
    simulatedVisibility = "visible";
    while (rafQueue.length) {
      rafQueue.shift()(performance.now());
    }
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(sheet.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(closeBtn);
  });

  it("M10: SponsorStrip qualifies mixed live + snapshot-only sponsor inventory and never renders 实时在售 2 款", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const basePayload = makeAuditPayload(now, 3 * 60_000);
    // Add a second available LisaHost plan backed only by third-party snapshot evidence
    basePayload.products.push({
      id: "lisa-uk-snapshot",
      sourceId: "lisahost-snapshot",
      providerId: "lisahost",
      provider: "丽萨主机(LisaHost)",
      category: "home",
      adapter: "third_party_snapshot",
      sourceUrl: "https://lisahost.com/",
      fetchedAt: basePayload.generatedAt,
      region: "英国伦敦",
      route: "英国双ISP住宅原生IP",
      name: "Lisa UK Snapshot Plan",
      hardware: "2 vCPU / 2 GB RAM / 40 GB NVMe",
      bandwidth: "300 Mbps / 2000 GB",
      price: "¥98/月",
      priceValue: 98,
      currency: "CNY",
      status: "available",
      statusLabel: "快照有货",
      stockCount: null,
      orderUrl: "https://lisahost.com/cart.php?a=add&pid=99",
      evidence: "third-party snapshot",
      evidenceLevel: { value: "snapshot", label: "第三方快照", className: "is-snapshot", rank: 3 },
      riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
    });

    setupHostDom("https://vpsld.com/?status=all");
    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(basePayload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    app.store.state.sponsorsOverrides = {
      featuredSlots: [
        {
          id: "slot-lisa-mixed",
          providerId: "lisahost",
          badgeLabel: "合作精选",
          headline: "美西 + 英国双ISP住宅",
          expiresAt: "2027-12-31T00:00:00Z"
        }
      ]
    };
    await flushUi(app);

    const card = document.querySelector("[data-sponsor-strip] .sponsor-card[data-sponsor-provider='lisahost']");
    expect(card).not.toBeNull();
    // Cheapest bestPlan (¥68/月) is live, but total availCount is 2 with 1 snapshot-only plan -> MUST NOT render 实时在售 2 款!
    expect(card?.querySelector("[data-sponsor-stock-live]")).toBeNull();
    expect(card?.querySelector("[data-sponsor-stock-stale]")).not.toBeNull();
    expect(card?.textContent).not.toContain("实时在售 2 款");
    expect(card?.textContent).toContain("快照记录在售 2 款");
  });

  it("L5: aborts in-flight fetchSourceAudit on Inspector close & snapshot change and blocks late stale responses from repopulating cache or activeAudit", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payloadA = makeAuditPayload(now, 4 * 60_000);
    const payloadB = makeAuditPayload(now, 1 * 60_000);
    payloadA.products[0].raw = { marker: "snap-A-audit" };
    payloadB.products[0].raw = { marker: "snap-B-audit" };
    const bundleA = makeBundle(payloadA, "aaaaaaaaaaaa");
    const bundleB = makeBundle(payloadB, "bbbbbbbbbbbb");

    // Direct fetchSourceAudit test: active snapshot changes before late response settles -> must NOT populate cache
    let currentSnap = bundleA.snapshotId;
    const directCache = new Map();
    let resolveDirect;
    const directPromise = fetchSourceAudit({
      snapshotId: bundleA.snapshotId,
      sourceId: "bwh-limited-pids",
      cache: directCache,
      getActiveSnapshotId: () => currentSnap,
      locationHref: "https://vpsld.com/",
      fetchImpl: () =>
        new Promise((res) => {
          resolveDirect = res;
        })
    });
    currentSnap = bundleB.snapshotId;
    resolveDirect(Response.json(bundleA.audits.get("bwh-limited-pids")));
    const directResult = await directPromise;
    expect(directResult).toBeNull();
    expect(directCache.size).toBe(0);

    // Store test: (1) close Inspector while in-flight, (2) snapshot A -> B while in-flight (with fetchImpl ignoring signal!)
    let activeBundle = bundleA;
    let auditCallsA = 0;
    const deferredAuditsA = [];
    setupHostDom("https://vpsld.com/");
    const store = createRadarStore({
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(activeBundle.pointer);
        if (u.endsWith(`/${bundleA.snapshotId}/snapshot.json`)) return Response.json(bundleA.snapshot);
        if (u.endsWith(`/${bundleB.snapshotId}/snapshot.json`)) return Response.json(bundleB.snapshot);
        if (u.endsWith(`/${bundleA.snapshotId}/audit/bwh-limited-pids.json`)) {
          auditCallsA += 1;
          return new Promise((res) => {
            deferredAuditsA.push({ signal: init.signal, resolve: res });
          });
        }
        if (u.endsWith(`/${bundleB.snapshotId}/audit/bwh-limited-pids.json`)) {
          return Response.json(bundleB.audits.get("bwh-limited-pids"));
        }
        return new Response("Not Found", { status: 404 });
      }
    });
    activeApps.push(store);
    await store.refreshSnapshot({ force: true });

    // Case 1: Close Inspector while snapshot A audit is in-flight
    store.openInspector("bwh-cn2-plain");
    await Promise.resolve();
    expect(deferredAuditsA.length).toBe(1);
    expect(deferredAuditsA[0].signal.aborted).toBe(false);

    store.openInspector(null);
    expect(deferredAuditsA[0].signal.aborted).toBe(true);
    // Late resolution after close MUST NOT populate activeAudit or cache
    deferredAuditsA[0].resolve(Response.json(bundleA.audits.get("bwh-limited-pids")));
    await flushUi();
    expect(store.activeAudit.value).toBeNull();

    // Case 2: Re-open Inspector on snapshot A (triggers fresh fetch #2 because cache stayed empty),
    // then switch to snapshot B while fetch #2 is still in-flight!
    store.openInspector("bwh-cn2-plain");
    await Promise.resolve();
    expect(auditCallsA).toBe(2);
    expect(deferredAuditsA[1].signal.aborted).toBe(false);

    activeBundle = bundleB;
    await store.refreshSnapshot({ force: true });
    await flushUi();
    expect(deferredAuditsA[1].signal.aborted).toBe(true);
    expect(store.state.snapshotId).toBe(bundleB.snapshotId);
    expect(store.activeAudit.value?.raw?.marker).toBe("snap-B-audit");

    // Resolve superseded snapshot A's late response AFTER snapshot B committed
    deferredAuditsA[1].resolve(Response.json(bundleA.audits.get("bwh-limited-pids")));
    await flushUi();
    // activeAudit MUST stay on snapshot B
    expect(store.activeAudit.value?.raw?.marker).toBe("snap-B-audit");

    // Switch back to snapshot A -> MUST re-fetch (auditCallsA === 3), proving late response NEVER repopulated auditCache!
    activeBundle = bundleA;
    await store.refreshSnapshot({ force: true });
    await Promise.resolve();
    expect(auditCallsA).toBe(3);
  });

  it("L6: CommunityModal derives manifest URL from active QR directory and hides QR <img> behind loading state until manifest settles", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now, 3 * 60_000);
    setupHostDom("https://vpsld.com/");

    const requestedUrls = [];
    let resolveMeta;
    const app = mountApp({
      endpoint: "data/products.json",
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url) => {
        const u = String(url);
        requestedUrls.push(u);
        if (u.includes("data/community/config.json")) {
          return Response.json({
            wechatGroupQrUrls: [
              "/data/community/wechat-group-1.png",
              "/data/community/wechat-group-2.png"
            ]
          });
        }
        if (u === "/data/community/wechat-qr-meta.json") {
          return new Promise((res) => {
            resolveMeta = res;
          });
        }
        return Response.json(payload);
      }
    });
    activeApps.push(app);
    await flushUi(app);

    app.store.setCommunityModalOpen(true);
    await flushUi();

    // Manifest URL was derived from active QR directory (/data/community/), NOT hardcoded ./community/
    expect(requestedUrls).toContain("/data/community/wechat-qr-meta.json");
    expect(requestedUrls).not.toContain("./community/wechat-qr-meta.json");

    const modal = document.querySelector("[data-community-modal]");
    // While manifest loading is pending, QR <img> MUST NOT be rendered as scannable; loading placeholder shows instead
    expect(modal?.querySelector("[data-wechat-qr]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr-loading]")).not.toBeNull();

    // Settle manifest with group 1 expired and group 2 valid
    resolveMeta(
      Response.json({
        schemaVersion: 1,
        groups: {
          "1": { file: "wechat-group-1.png", expiresAt: "2026-11-27T00:00:00.000Z" },
          "2": { file: "wechat-group-2.png", expiresAt: "2026-12-10T00:00:00.000Z" }
        }
      })
    );
    await flushUi();

    expect(modal?.querySelector("[data-wechat-qr-loading]")).toBeNull();
    // Group 1 is expired -> still no scannable QR <img>, shows expired fallback!
    expect(modal?.querySelector("[data-wechat-qr]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr-fallback]")?.getAttribute("data-wechat-qr-expired")).toBe("true");

    // Switching to valid Group 2 renders scannable QR <img>
    modal?.querySelector("[data-wechat-group-tab='2']")?.click();
    await nextTick();
    expect(modal?.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe("/data/community/wechat-group-2.png");
  });
});

describe("Codex Final Go Re-Audit 3/4 Remediation (M4, M10, L6)", () => {
  it("M4: late receipt for draft A does not hide edited draft B or clobber its rotated idempotencyKey", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now);
    const submitCalls = [];
    let submitHandler = null;

    const app = mountApp({
      endpoint: "data/products.json",
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.includes("data/community/config.json")) return new Response("Not Found", { status: 404 });
        if (u.includes("api/v1/submissions")) {
          submitCalls.push({
            keyHeader: init.headers["X-Idempotency-Key"],
            signal: init.signal,
            body: JSON.parse(init.body)
          });
          return submitHandler(init);
        }
        return Response.json(payload);
      }
    });
    activeApps.push(app);
    await flushUi(app);

    app.store.setPartnerModalOpen(true, "inclusion");
    await flushUi();
    const modal = document.querySelector("[data-partner-modal]");
    const setField = (name, val) => {
      const el = modal.querySelector(`[data-field='${name}']`);
      el.value = val;
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    };

    // Fill draft A
    setField("providerName", "DraftCloud");
    setField("websiteUrl", "https://draftcloud.example.com");
    setField("contactChannel", "telegram");
    setField("contactValue", "@draft_ops");
    setField("message", "Draft A initial note");
    await nextTick();

    // Submit draft A and hold response pending
    let resolveDraftA;
    submitHandler = () =>
      new Promise((res) => {
        resolveDraftA = res;
      });
    modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(submitCalls.length).toBe(1);
    const keyA = submitCalls[0].keyHeader;
    expect(keyA).toBeTruthy();
    expect(submitCalls[0].body.message).toBe("Draft A initial note");
    expect(modal.querySelector("[data-action='submit-partner']")?.disabled).toBe(true);

    // Edit draft A -> draft B while request A is still pending
    setField("message", "Draft B edited note");
    await nextTick();

    // Now resolve stale draft A with HTTP 201 valid receipt
    resolveDraftA(Response.json({ ok: true, id: "sub_draft_a" }, { status: 201 }));
    await flushUi();

    // Modal MUST NOT show "提交成功！" hiding draft B
    expect(modal.querySelector("[data-partner-success]")).toBeNull();
    expect(modal.textContent).not.toContain("提交成功！");
    // Edited draft B MUST remain visible, intact, and ready to submit with a non-destructive notice
    const formEl = modal.querySelector("[data-partner-form]");
    expect(formEl).not.toBeNull();
    expect(modal.querySelector("[data-field='message']")?.value).toBe("Draft B edited note");
    expect(modal.querySelector("[data-action='submit-partner']")?.disabled).toBe(false);
    const noticeEl = modal.querySelector("[data-partner-notice]");
    expect(noticeEl).not.toBeNull();
    expect(noticeEl?.textContent).toContain("#sub_draft_a");
    expect(noticeEl?.textContent).toContain("草稿已保留");

    // Submitting edited draft B MUST send draft B with a fresh rotated idempotency key
    submitHandler = async () => Response.json({ ok: true, id: "sub_draft_b" }, { status: 201 });
    formEl.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUi();
    expect(submitCalls.length).toBe(2);
    expect(submitCalls[1].body.message).toBe("Draft B edited note");
    expect(submitCalls[1].keyHeader).toBeTruthy();
    expect(submitCalls[1].keyHeader).not.toBe(keyA);
    expect(submitCalls[1].body.idempotencyKey).toBe(submitCalls[1].keyHeader);
    expect(modal.querySelector("[data-partner-success]")?.textContent).toContain("提交成功！");

    // Also verify an older request resolving late after close+reopen+new submit NEVER clobbers the newer request's submitting state
    modal.querySelector("[data-action='reset-partner-form']").click();
    await nextTick();
    setField("providerName", "RaceCloud");
    setField("websiteUrl", "https://racecloud.example.com");
    setField("contactValue", "@race_ops");
    await nextTick();

    let resolveOldReq;
    submitHandler = () =>
      new Promise((res) => {
        resolveOldReq = res;
      });
    modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await nextTick();

    app.store.setPartnerModalOpen(false);
    await nextTick();
    app.store.setPartnerModalOpen(true, "inclusion");
    await nextTick();

    let resolveNewReq;
    submitHandler = () =>
      new Promise((res) => {
        resolveNewReq = res;
      });
    modal.querySelector("[data-partner-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(modal.querySelector("[data-action='submit-partner']")?.disabled).toBe(true);

    // Resolve older request while newer request is still in-flight -> newer request MUST remain submitting!
    resolveOldReq(Response.json({ ok: false, error: "stale error" }, { status: 400 }));
    await flushUi();
    expect(modal.querySelector("[data-action='submit-partner']")?.disabled).toBe(true);
    expect(modal.querySelector("[data-partner-error]")).toBeNull();

    // Resolve newer request cleanly
    resolveNewReq(Response.json({ ok: true, id: "sub_new_ok" }, { status: 201 }));
    await flushUi();
    expect(modal.querySelector("[data-partner-success]")?.textContent).toContain("提交成功！");
  });

  it("M10: SponsorStrip treats freshly fetched plans with unverified or null-verifiedAt verification in v2 snapshots as non-live", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const basePayload = makeAuditPayload(now, 3 * 60_000);
    // Mark existing LisaHost plan explicitly live-verified
    const lisaLive = basePayload.products.find((p) => p.id === "lisa-us-home");
    lisaLive.verification = {
      state: "verified",
      priceKind: "observed",
      verifiedAt: basePayload.generatedAt
    };
    // Add a second freshly fetched LisaHost plan explicitly marked unverified with verifiedAt: null
    basePayload.products.push({
      id: "lisa-jp-unverified",
      sourceId: "lisahost-us",
      providerId: "lisahost",
      provider: "丽萨主机(LisaHost)",
      category: "home",
      adapter: "whmcs_group",
      sourceUrl: "https://lisahost.com/",
      fetchedAt: basePayload.generatedAt,
      region: "日本东京",
      route: "日本双ISP住宅原生IP",
      name: "Lisa JP Unverified Plan",
      hardware: "2 vCPU / 2 GB RAM / 40 GB NVMe",
      bandwidth: "300 Mbps / 2000 GB",
      price: "¥88/月",
      priceValue: 88,
      currency: "CNY",
      status: "available",
      statusLabel: "可订购",
      stockCount: null,
      orderUrl: "https://lisahost.com/cart.php?a=add&pid=109",
      evidence: "cached order link",
      evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 },
      verification: {
        state: "unverified",
        priceKind: "reference",
        verifiedAt: null
      },
      riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
    });
    // Add a freshly fetched BWH plan whose verification explicitly declares verifiedAt: null (must NOT fall back to fetchedAt)
    basePayload.products.push({
      id: "bwh-null-verified-at",
      sourceId: "bwh-limited-pids",
      providerId: "bwh",
      provider: "搬瓦工(BWH)",
      category: "vps",
      adapter: "whmcs_pid",
      sourceUrl: "https://bwh81.net/",
      fetchedAt: basePayload.generatedAt,
      region: "日本大阪",
      route: "CN2 GIA 回国优化",
      name: "BWH Null VerifiedAt Plan",
      hardware: "2 vCPU / 2 GB RAM / 40 GB SSD",
      bandwidth: "2.5 Gbps / 1000 GB",
      price: "$99/year",
      priceValue: 99,
      currency: "USD",
      status: "available",
      statusLabel: "库存 3",
      stockCount: 3,
      orderUrl: "https://bwh81.net/cart.php?a=add&pid=199",
      evidence: "unverified timestamp",
      evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 },
      verification: {
        state: "verified",
        priceKind: "observed",
        verifiedAt: null
      },
      riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
    });
    // Add a freshly fetched ZoroCloud plan with evidenceLevel.value === "unverified" (and no verification object)
    basePayload.products.push({
      id: "zoro-ev-unverified",
      sourceId: "zoro-src",
      providerId: "zorocloud",
      provider: "ZoroCloud",
      category: "vps",
      adapter: "whmcs_group",
      sourceUrl: "https://my.zorocloud.com/",
      fetchedAt: basePayload.generatedAt,
      region: "新加坡",
      route: "CN2 GIA",
      name: "Zoro SG Unverified Evidence Plan",
      hardware: "2 vCPU / 2 GB RAM / 30 GB SSD",
      bandwidth: "1 Gbps / 1000 GB",
      price: "$69/year",
      priceValue: 69,
      currency: "USD",
      status: "available",
      statusLabel: "可订购",
      stockCount: null,
      orderUrl: "https://my.zorocloud.com/order/sg",
      evidence: "unverified catalog entry",
      evidenceLevel: { value: "unverified", label: "待核验", className: "is-unverified", rank: 4 },
      riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
    });

    const bundle = makeBundle(basePayload, "444444444444");
    setupHostDom("https://vpsld.com/?status=all");
    const app = mountApp({
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith("/api/v1/pulse")) return Response.json(bundle.pointer);
        if (u.endsWith(`/${bundle.snapshotId}/snapshot.json`)) return Response.json(bundle.snapshot);
        return new Response("Not Found", { status: 404 });
      }
    });
    activeApps.push(app);
    app.store.state.sponsorsOverrides = {
      featuredSlots: [
        {
          id: "slot-lisa-unverified",
          providerId: "lisahost",
          badgeLabel: "合作精选",
          headline: "美西 + 日本双ISP住宅",
          expiresAt: "2027-12-31T00:00:00Z"
        },
        {
          id: "slot-bwh-null-verified",
          providerId: "bwh",
          badgeLabel: "合作精选",
          headline: "CN2 GIA 精品线",
          expiresAt: "2027-12-31T00:00:00Z"
        }
      ]
    };
    await flushUi(app);

    expect(app.store.state.protocolMode).toBe("v2");
    expect(app.store.state.snapshotId).toBe(bundle.snapshotId);

    for (const providerId of ["lisahost", "bwh"]) {
      const card = document.querySelector(`[data-sponsor-strip] .sponsor-card[data-sponsor-provider='${providerId}']`);
      expect(card).not.toBeNull();
      expect(card?.querySelector("[data-sponsor-stock-live]")).toBeNull();
      expect(card?.querySelector("[data-sponsor-stock-stale]")).not.toBeNull();
      expect(card?.textContent).not.toContain("实时在售 2 款");
      expect(card?.textContent).toContain("快照记录在售 2 款");
    }

    // Also verify evidenceLevel.value === "unverified" (without verification object) renders qualified label
    app.store.state.sponsorsOverrides = {
      featuredSlots: [
        {
          id: "slot-zoro-unverified",
          providerId: "zorocloud",
          badgeLabel: "合作精选",
          headline: "日本 + 新加坡精品",
          expiresAt: "2027-12-31T00:00:00Z"
        }
      ]
    };
    await nextTick();
    const zoroCard = document.querySelector("[data-sponsor-strip] .sponsor-card[data-sponsor-provider='zorocloud']");
    expect(zoroCard).not.toBeNull();
    expect(zoroCard?.querySelector("[data-sponsor-stock-live]")).toBeNull();
    expect(zoroCard?.querySelector("[data-sponsor-stock-stale]")).not.toBeNull();
    expect(zoroCard?.textContent).not.toContain("实时在售 2 款");
    expect(zoroCard?.textContent).toContain("快照记录在售 2 款");
  });

  it("L6: CommunityModal forces a fresh no-store manifest fetch on reopen and ignores stale responses from prior opens", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now, 3 * 60_000);
    setupHostDom("https://vpsld.com/");

    const metaRequests = [];
    let metaHandler = async () =>
      Response.json({
        schemaVersion: 1,
        groups: {
          "1": { file: "wechat-group-1.png", expiresAt: "2026-11-27T00:00:00.000Z" }
        }
      });

    const app = mountApp({
      endpoint: "data/products.json",
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.includes("data/community/config.json")) {
          return Response.json({
            wechatGroupQrUrls: ["/data/community/wechat-group-1.png"]
          });
        }
        if (u === "/data/community/wechat-qr-meta.json") {
          metaRequests.push({ cache: init.cache, signal: init.signal });
          return metaHandler(init);
        }
        return Response.json(payload);
      }
    });
    activeApps.push(app);
    await flushUi(app);

    // 1. Open #1 with expired QR manifest -> renders expired fallback, no scannable <img>
    app.store.setCommunityModalOpen(true);
    await flushUi();
    const modal = document.querySelector("[data-community-modal]");
    expect(metaRequests.length).toBe(1);
    expect(metaRequests[0].cache).toBe("no-store");
    expect(modal?.querySelector("[data-wechat-qr]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr-fallback]")?.getAttribute("data-wechat-qr-expired")).toBe("true");

    // 2. Close modal, update mock manifest to valid non-expired (deferred so loading state is verifiable), then reopen
    app.store.setCommunityModalOpen(false);
    await nextTick();

    let resolveRenewed;
    metaHandler = () =>
      new Promise((res) => {
        resolveRenewed = res;
      });

    app.store.setCommunityModalOpen(true);
    await flushUi();

    // Reopen MUST trigger a second fresh no-store fetch and withhold <img data-wechat-qr> behind loading state!
    expect(metaRequests.length).toBe(2);
    expect(metaRequests[1].cache).toBe("no-store");
    expect(modal?.querySelector("[data-wechat-qr]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr-loading]")).not.toBeNull();

    // Resolve renewed non-expired manifest -> renders scannable <img data-wechat-qr>
    resolveRenewed(
      Response.json({
        schemaVersion: 1,
        groups: {
          "1": { file: "wechat-group-1.png", expiresAt: "2026-12-20T00:00:00.000Z" }
        }
      })
    );
    await flushUi();
    expect(modal?.querySelector("[data-wechat-qr-loading]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe("/data/community/wechat-group-1.png");

    // 3. Stale response from an earlier open (even when mock ignores AbortSignal) MUST NOT override a newer open
    app.store.setCommunityModalOpen(false);
    await nextTick();

    let resolveSlowStale;
    metaHandler = () =>
      new Promise((res) => {
        resolveSlowStale = res;
      });
    app.store.setCommunityModalOpen(true);
    await flushUi();
    expect(metaRequests.length).toBe(3);

    // Close and immediately reopen with a valid response while request #3 is still unresolved
    app.store.setCommunityModalOpen(false);
    await nextTick();
    expect(metaRequests[2].signal?.aborted).toBe(true);

    let resolveFresh4;
    metaHandler = () =>
      new Promise((res) => {
        resolveFresh4 = res;
      });
    app.store.setCommunityModalOpen(true);
    await flushUi();
    expect(metaRequests.length).toBe(4);
    expect(modal?.querySelector("[data-wechat-qr-loading]")).not.toBeNull();

    // Late stale response #3 resolves with expired manifest -> MUST be ignored!
    resolveSlowStale(
      Response.json({
        schemaVersion: 1,
        groups: {
          "1": { file: "wechat-group-1.png", expiresAt: "2026-11-27T00:00:00.000Z" }
        }
      })
    );
    await flushUi();
    expect(modal?.querySelector("[data-wechat-qr-loading]")).not.toBeNull();
    expect(modal?.querySelector("[data-wechat-qr-fallback]")).toBeNull();

    // Fresh response #4 resolves with valid manifest -> renders QR <img>!
    resolveFresh4(
      Response.json({
        schemaVersion: 1,
        groups: {
          "1": { file: "wechat-group-1.png", expiresAt: "2026-12-25T00:00:00.000Z" }
        }
      })
    );
    await flushUi();
    expect(modal?.querySelector("[data-wechat-qr-loading]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe("/data/community/wechat-group-1.png");
  });
});

describe("Codex Final Go Re-Audit v3 3/4 Remediation (L6a, L6b)", () => {
  it("L6a: CommunityModal appends cache-busting ?v= from manifest sha256/updatedAt and updates img src on same-URL renewal while preserving query/hash", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now, 3 * 60_000);
    setupHostDom("https://vpsld.com/");

    const oldSha = "aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66660000111122223333";
    const newSha = "9999888877776666555544443333222211110000aaaabbbbccccddddeeeeffff";
    const metaRequests = [];
    let activeManifest = {
      schemaVersion: 1,
      groups: {
        "1": {
          file: "wechat-group-1.png",
          sha256: oldSha,
          expiresAt: "2026-12-10T00:00:00.000Z"
        },
        "2": {
          file: "wechat-group-2.png",
          updatedAt: "2026-11-28T10:00:00.000Z",
          expiresAt: "2026-12-10T00:00:00.000Z"
        }
      }
    };

    const app = mountApp({
      endpoint: "data/products.json",
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.includes("data/community/config.json")) {
          return Response.json({
            wechatGroupQrUrls: [
              "/data/community/wechat-group-1.png",
              "/data/community/wechat-group-2.png?channel=ops#qr-slot"
            ]
          });
        }
        if (u === "/data/community/wechat-qr-meta.json") {
          metaRequests.push({ cache: init.cache });
          return Response.json(activeManifest);
        }
        return Response.json(payload);
      }
    });
    activeApps.push(app);
    await flushUi(app);

    // Open #1: renders Group 1 with ?v=<oldSha>
    app.store.setCommunityModalOpen(true);
    await flushUi();
    const modal = document.querySelector("[data-community-modal]");
    expect(metaRequests.length).toBe(1);
    expect(metaRequests[0].cache).toBe("no-store");
    const firstSrc = modal?.querySelector("[data-wechat-qr]")?.getAttribute("src");
    expect(firstSrc).toBe(`/data/community/wechat-group-1.png?v=${oldSha}`);

    // Group 2 already has query string and hash -> appends &v=... before #qr-slot
    modal?.querySelector("[data-wechat-group-tab='2']")?.click();
    await nextTick();
    expect(modal?.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe(
      "/data/community/wechat-group-2.png?channel=ops&v=2026-11-28T10%3A00%3A00.000Z#qr-slot"
    );

    // Renew Group 1 at the EXACT SAME image URL with a new sha256, then close & reopen
    app.store.setCommunityModalOpen(false);
    await nextTick();
    activeManifest = {
      schemaVersion: 1,
      groups: {
        "1": {
          file: "wechat-group-1.png",
          sha256: newSha,
          expiresAt: "2026-12-20T00:00:00.000Z"
        },
        "2": {
          file: "wechat-group-2.png",
          updatedAt: "2026-11-28T10:00:00.000Z",
          expiresAt: "2026-12-10T00:00:00.000Z"
        }
      }
    };

    app.store.setCommunityModalOpen(true);
    await flushUi();
    expect(metaRequests.length).toBe(2);
    expect(metaRequests[1].cache).toBe("no-store");
    const renewedSrc = modal?.querySelector("[data-wechat-qr]")?.getAttribute("src");
    expect(renewedSrc).toBe(`/data/community/wechat-group-1.png?v=${newSha}`);
    expect(renewedSrc).not.toBe(firstSrc);
  });

  it("L6b: CommunityModal preserves known-expired manifest on HTTP 503/network error on reopen, recovers on HTTP 200 renewal, and keeps first-open 404 fallback", async () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const payload = makeAuditPayload(now, 3 * 60_000);
    setupHostDom("https://vpsld.com/");

    const metaRequests = [];
    let metaHandler = async () =>
      Response.json({
        schemaVersion: 1,
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: "expired-sha-0001",
            expiresAt: "2026-11-27T00:00:00.000Z"
          }
        }
      });

    const app = mountApp({
      endpoint: "data/products.json",
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.includes("data/community/config.json")) {
          return Response.json({
            wechatGroupQrUrls: ["/data/community/wechat-group-1.png"]
          });
        }
        if (u === "/data/community/wechat-qr-meta.json") {
          metaRequests.push({ cache: init.cache });
          return metaHandler(init);
        }
        return Response.json(payload);
      }
    });
    activeApps.push(app);
    await flushUi(app);

    // 1. Open #1 loads expired manifest -> renders expired fallback, no <img>
    app.store.setCommunityModalOpen(true);
    await flushUi();
    const modal = document.querySelector("[data-community-modal]");
    expect(metaRequests.length).toBe(1);
    expect(modal?.querySelector("[data-wechat-qr]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr-fallback]")?.getAttribute("data-wechat-qr-expired")).toBe("true");

    // 2. Close and reopen while manifest endpoint returns HTTP 503 (deferred to verify loading state)
    app.store.setCommunityModalOpen(false);
    await nextTick();
    let resolve503;
    metaHandler = () =>
      new Promise((res) => {
        resolve503 = res;
      });

    app.store.setCommunityModalOpen(true);
    await flushUi();
    expect(metaRequests.length).toBe(2);
    expect(metaRequests[1].cache).toBe("no-store");
    expect(modal?.querySelector("[data-wechat-qr]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr-loading]")).not.toBeNull();

    resolve503(new Response("Service Unavailable", { status: 503 }));
    await flushUi();
    // MUST NOT restore the known-expired <img data-wechat-qr>; MUST keep expired fallback!
    expect(modal?.querySelector("[data-wechat-qr-loading]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr-fallback]")?.getAttribute("data-wechat-qr-expired")).toBe("true");

    // 3. Close and reopen with a transient network error -> still MUST NOT restore expired QR!
    app.store.setCommunityModalOpen(false);
    await nextTick();
    metaHandler = async () => {
      throw new TypeError("NetworkError when attempting to fetch resource.");
    };
    app.store.setCommunityModalOpen(true);
    await flushUi();
    expect(metaRequests.length).toBe(3);
    expect(metaRequests[2].cache).toBe("no-store");
    expect(modal?.querySelector("[data-wechat-qr]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr-fallback]")?.getAttribute("data-wechat-qr-expired")).toBe("true");

    // 4. Close and reopen after server recovers with HTTP 200 renewed manifest -> renders renewed cache-busted QR!
    app.store.setCommunityModalOpen(false);
    await nextTick();
    metaHandler = async () =>
      Response.json({
        schemaVersion: 1,
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: "renewed-sha-0002",
            expiresAt: "2026-12-20T00:00:00.000Z"
          }
        }
      });
    app.store.setCommunityModalOpen(true);
    await flushUi();
    expect(metaRequests.length).toBe(4);
    expect(modal?.querySelector("[data-wechat-qr-fallback]")).toBeNull();
    expect(modal?.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe(
      "/data/community/wechat-group-1.png?v=renewed-sha-0002"
    );

    // 5. First-ever open on a static setup without any manifest (HTTP 404) still renders QR image
    setupHostDom("https://vpsld.com/");
    const staticApp = mountApp({
      endpoint: "data/products.json",
      initialNowMs: now,
      statsEndpoint: "",
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("data/community/config.json")) {
          return Response.json({
            wechatGroupQrUrls: ["/data/community/static-group-1.png"]
          });
        }
        if (u === "/data/community/wechat-qr-meta.json") {
          return new Response("Not Found", { status: 404 });
        }
        return Response.json(payload);
      }
    });
    activeApps.push(staticApp);
    await flushUi(staticApp);

    staticApp.store.setCommunityModalOpen(true);
    await flushUi();
    const staticModal = document.querySelector("[data-community-modal]");
    expect(staticModal?.querySelector("[data-wechat-qr-fallback]")).toBeNull();
    expect(staticModal?.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe(
      "/data/community/static-group-1.png"
    );
  });
});

describe("Codex Final Go Re-Audit v4 3/4 Remediation (L6c)", () => {
  it("L6c: CommunityModal enforces live wall-clock expiry even when store.nowMs is frozen, hides expiring QR while open, cleans up its 1s timer on close, and never restores expired QR on HTTP 503 reopen", async () => {
    vi.useFakeTimers();
    try {
      const flushMicrotasks = async (targetApp = null) => {
        if (targetApp?.refresh) await targetApp.refresh(false);
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
          await nextTick();
        }
      };

      const t0 = Date.parse("2026-11-28T12:00:00.000Z");
      vi.setSystemTime(t0);
      const payload = makeAuditPayload(t0, 3 * 60_000);

      // Part A: Exact Chromium repro — modal opens for the FIRST time 1.16s after expiresAt
      // while store.nowMs stays frozen at t0 (before AppHeader's 15s tick), then reopens on HTTP 503 at +13s past expiresAt.
      setupHostDom("https://vpsld.com/");
      const expiresAtA = new Date(t0 + 1_000).toISOString();
      let metaHandlerA = async () =>
        Response.json({
          schemaVersion: 1,
          groups: {
            "1": {
              file: "wechat-group-1.png",
              sha256: "expiring-sha-a",
              expiresAt: expiresAtA
            }
          }
        });

      const appA = mountApp({
        endpoint: "data/products.json",
        initialNowMs: t0,
        statsEndpoint: "",
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          if (u.includes("data/community/config.json")) {
            return Response.json({
              wechatGroupQrUrls: ["/data/community/wechat-group-1.png"]
            });
          }
          if (u === "/data/community/wechat-qr-meta.json") {
            return metaHandlerA(init);
          }
          return Response.json(payload);
        }
      });
      activeApps.push(appA);
      await flushMicrotasks(appA);

      // Advance wall clock 1.16s past expiresAt (t0 + 2.16s); store.nowMs MUST still be frozen at t0
      vi.advanceTimersByTime(2_160);
      expect(appA.store.nowMs.value).toBe(t0);

      appA.store.setCommunityModalOpen(true);
      await flushMicrotasks();
      const modalA = document.querySelector("[data-community-modal]");
      expect(modalA?.querySelector("[data-wechat-qr-loading]")).toBeNull();
      expect(modalA?.querySelector("[data-wechat-qr]")).toBeNull();
      expect(modalA?.querySelector("[data-wechat-qr-fallback]")?.getAttribute("data-wechat-qr-expired")).toBe("true");

      // Close modal, switch manifest endpoint to HTTP 503, advance to 13s past expiresAt (t0 + 14s),
      // still before AppHeader's 15s store clock tick -> reopen MUST preserve expired fallback and NEVER restore expired QR!
      appA.store.setCommunityModalOpen(false);
      await flushMicrotasks();
      metaHandlerA = async () => new Response("Service Unavailable", { status: 503 });
      vi.advanceTimersByTime(11_840);
      expect(appA.store.nowMs.value).toBe(t0);

      appA.store.setCommunityModalOpen(true);
      await flushMicrotasks();
      expect(modalA?.querySelector("[data-wechat-qr-loading]")).toBeNull();
      expect(modalA?.querySelector("[data-wechat-qr]")).toBeNull();
      expect(modalA?.querySelector("[data-wechat-qr-fallback]")?.getAttribute("data-wechat-qr-expired")).toBe("true");

      // Dispose appA cleanly before Part B
      activeApps.pop().dispose();

      // Part B: Modal opens BEFORE expiresAt, stays open 2s past expiresAt (1s interval hides QR while store.nowMs stays frozen),
      // cleans up its 1s interval on close, and keeps expired fallback on HTTP 503 reopen while store.nowMs is still frozen.
      const t1 = Date.parse("2026-11-28T13:00:00.000Z");
      vi.setSystemTime(t1);
      const payloadB = makeAuditPayload(t1, 3 * 60_000);
      setupHostDom("https://vpsld.com/");
      const expiresAtB = new Date(t1 + 3_000).toISOString();
      let metaHandlerB = async () =>
        Response.json({
          schemaVersion: 1,
          groups: {
            "1": {
              file: "wechat-group-1.png",
              sha256: "live-sha-b",
              expiresAt: expiresAtB
            }
          }
        });

      const appB = mountApp({
        endpoint: "data/products.json",
        initialNowMs: t1,
        statsEndpoint: "",
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          if (u.includes("data/community/config.json")) {
            return Response.json({
              wechatGroupQrUrls: ["/data/community/wechat-group-1.png"]
            });
          }
          if (u === "/data/community/wechat-qr-meta.json") {
            return metaHandlerB(init);
          }
          return Response.json(payloadB);
        }
      });
      activeApps.push(appB);
      await flushMicrotasks(appB);

      // Open at t1 + 1s (2s BEFORE expiresAt) -> QR image is valid and displayed
      vi.advanceTimersByTime(1_000);
      expect(appB.store.nowMs.value).toBe(t1);
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

      appB.store.setCommunityModalOpen(true);
      await flushMicrotasks();
      const modalB = document.querySelector("[data-community-modal]");
      expect(modalB?.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe(
        "/data/community/wechat-group-1.png?v=live-sha-b"
      );
      expect(modalB?.querySelector("[data-wechat-qr-fallback]")).toBeNull();
      const modalIntervalCallIdx = setIntervalSpy.mock.calls.findIndex(([, ms]) => ms === 1000);
      expect(modalIntervalCallIdx).toBeGreaterThanOrEqual(0);
      const modalIntervalHandle = setIntervalSpy.mock.results[modalIntervalCallIdx]?.value;
      expect(modalIntervalHandle).toBeDefined();

      // Advance 2s past expiresAt while modal remains open (t1 + 5s; store.nowMs STILL frozen at t1!)
      vi.advanceTimersByTime(4_000);
      await flushMicrotasks();
      expect(appB.store.nowMs.value).toBe(t1);
      expect(modalB?.querySelector("[data-wechat-qr]")).toBeNull();
      expect(modalB?.querySelector("[data-wechat-qr-fallback]")?.getAttribute("data-wechat-qr-expired")).toBe("true");

      // Closing modal MUST clear the 1s interval timer (no timer leak!)
      appB.store.setCommunityModalOpen(false);
      await flushMicrotasks();
      expect(clearIntervalSpy).toHaveBeenCalledWith(modalIntervalHandle);

      // Reopen 11s past expiresAt (t1 + 14s, still before AppHeader's 15s store tick) with HTTP 503 -> expired fallback stays enforced!
      metaHandlerB = async () => new Response("Service Unavailable", { status: 503 });
      vi.advanceTimersByTime(9_000);
      expect(appB.store.nowMs.value).toBe(t1);
      appB.store.setCommunityModalOpen(true);
      await flushMicrotasks();
      expect(modalB?.querySelector("[data-wechat-qr]")).toBeNull();
      expect(modalB?.querySelector("[data-wechat-qr-fallback]")?.getAttribute("data-wechat-qr-expired")).toBe("true");

      // Crossing AppHeader's 15s tick and reopening with a renewed manifest recovers cleanly
      appB.store.setCommunityModalOpen(false);
      await flushMicrotasks();
      vi.advanceTimersByTime(2_000);
      expect(appB.store.nowMs.value).toBe(t1 + 15_000);
      metaHandlerB = async () =>
        Response.json({
          schemaVersion: 1,
          groups: {
            "1": {
              file: "wechat-group-1.png",
              sha256: "renewed-sha-b",
              expiresAt: new Date(t1 + 60_000).toISOString()
            }
          }
        });
      appB.store.setCommunityModalOpen(true);
      await flushMicrotasks();
      expect(modalB?.querySelector("[data-wechat-qr-fallback]")).toBeNull();
      expect(modalB?.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe(
        "/data/community/wechat-group-1.png?v=renewed-sha-b"
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
