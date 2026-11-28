import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectToCompact } from "@resnode-radar/contracts";
import {
  StatsWorkerClient,
  VisitStatsStore,
  clearTelegramInventoryCache,
  createRadarApiHandler,
  handleTelegramUpdate,
  notifyAdminSubmission,
  startVisitStatsServer
} from "../src/server.js";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";
const BOT_UA = "curl/8.7.1";
const FIXED_NOW_MS = Date.parse("2026-11-27T10:00:00.000Z");

function buildSampleV1Inventory() {
  const okRisk = [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }];
  const unavailRisk = [{ value: "unavailable", label: "当前不可订购", severity: "high" }];
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-27T09:55:00.000Z",
    publishedAt: "2026-11-27T09:55:05.000Z",
    sourceCount: 2,
    summary: {
      total: 4,
      available: 3,
      unavailable: 1,
      unknown: 0,
      blocked: 0,
      error: 0
    },
    eventTracking: {
      startedAt: "2026-11-20T00:00:00.000Z",
      retentionDays: 7,
      limit: 300
    },
    exchangeRates: {
      base: "CNY",
      date: "2026-11-26",
      source: "ECB",
      rates: {
        USD: 7.2,
        EUR: 7.6,
        GBP: 9.1,
        HKD: 0.93,
        JPY: 0.048,
        SGD: 5.35,
        TWD: 0.225
      }
    },
    events: [],
    products: [
      {
        id: "df-us-home-exact",
        sourceId: "src_digitalfyre",
        adapter: "whmcs",
        provider: "DigitalFyre",
        providerId: "digitalfyre",
        name: "US Residential Dual ISP Pro",
        category: "home",
        status: "available",
        statusLabel: "有货",
        stockCount: 6,
        price: "$10.00/mo",
        region: "US Los Angeles",
        route: "AT&T 双ISP 家宽",
        cpu: "2 vCPU",
        memory: "2 GB",
        disk: "20 GB NVMe",
        bandwidth: "500 Mbps",
        traffic: "2 TB",
        productUrl: "https://www.digitalfyre.com/cart.php?a=add&pid=101",
        sourceUrl: "https://www.digitalfyre.com/store/residential",
        checkedAt: "2026-11-27T09:55:00.000Z",
        evidence: "6 Available",
        evidenceLevel: { value: "stock-count", label: "精确库存 6", className: "is-count", rank: 1 },
        riskTags: okRisk
      },
      {
        id: "df-uk-home",
        sourceId: "src_digitalfyre",
        adapter: "whmcs",
        provider: "DigitalFyre",
        providerId: "digitalfyre",
        name: "UK London Native Residential ISP",
        category: "home",
        status: "available",
        statusLabel: "有货",
        stockCount: null,
        price: "$15.00/mo",
        region: "UK London",
        route: "Virgin Media 家宽",
        cpu: "2 vCPU",
        memory: "4 GB",
        disk: "40 GB NVMe",
        bandwidth: "1 Gbps",
        traffic: "3 TB",
        productUrl: "https://www.digitalfyre.com/cart.php?a=add&pid=102",
        sourceUrl: "https://www.digitalfyre.com/store/residential",
        checkedAt: "2026-11-27T09:55:00.000Z",
        evidence: "Order Now",
        evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-official", rank: 2 },
        riskTags: okRisk
      },
      {
        id: "pqs-hk-cn2",
        sourceId: "src_pqs",
        adapter: "whmcs",
        provider: "PittQiao(PQS)",
        providerId: "pqs",
        name: "HK CN2 GIA Mini",
        category: "vps",
        status: "available",
        statusLabel: "有货",
        stockCount: 12,
        price: "¥58.00/月",
        region: "香港 HK",
        route: "CN2 GIA",
        cpu: "1 vCPU",
        memory: "1 GB",
        disk: "10 GB SSD",
        bandwidth: "100 Mbps",
        traffic: "1 TB",
        productUrl: "https://www.pqs.pw/cart.php?a=add&pid=88",
        sourceUrl: "https://www.pqs.pw/cart.php?gid=1",
        checkedAt: "2026-11-27T09:55:00.000Z",
        evidence: "12 Available",
        evidenceLevel: { value: "stock-count", label: "精确库存 12", className: "is-count", rank: 1 },
        riskTags: okRisk
      },
      {
        id: "df-soldout",
        sourceId: "src_digitalfyre",
        adapter: "whmcs",
        provider: "DigitalFyre",
        providerId: "digitalfyre",
        name: "US SoldOut Plan",
        category: "vps",
        status: "unavailable",
        statusLabel: "无货",
        stockCount: 0,
        price: "$5.00/mo",
        region: "US",
        route: "BGP",
        productUrl: "https://www.digitalfyre.com/cart.php?a=add&pid=999",
        sourceUrl: "https://www.digitalfyre.com/store/vps",
        checkedAt: "2026-11-27T09:55:00.000Z",
        evidence: "0 Available",
        evidenceLevel: { value: "unavailable", label: "不可订购", className: "is-unavailable", rank: 5 },
        riskTags: unavailRisk
      }
    ]
  };
}

test("VisitStatsStore tracks outbound clicks, summarizes top providers, and rate-limits submissions", () => {
  const store = new VisitStatsStore(":memory:");
  try {
    const botRes = store.recordOutboundClick({
      providerId: "digitalfyre",
      productId: "df-1",
      src: "web",
      userAgent: BOT_UA,
      nowMs: FIXED_NOW_MS
    });
    assert.equal(botRes.recorded, false);

    const click1 = store.recordOutboundClick({
      providerId: "digitalfyre",
      productId: "df-1",
      src: "web",
      userAgent: BROWSER_UA,
      nowMs: FIXED_NOW_MS
    });
    assert.equal(click1.recorded, true);
    assert.equal(click1.providerId, "digitalfyre");

    store.recordOutboundClick({
      providerId: "digitalfyre",
      productId: "df-1",
      src: "web",
      userAgent: BROWSER_UA,
      nowMs: FIXED_NOW_MS + 1000
    });
    store.recordOutboundClick({
      providerId: "pqs",
      productId: "pqs-hk",
      src: "tg",
      userAgent: BROWSER_UA,
      nowMs: FIXED_NOW_MS - 86_400_000
    });

    const summary = store.getClickSummary(FIXED_NOW_MS);
    assert.equal(summary.todayClicks, 2);
    assert.equal(summary.totalClicks, 3);
    assert.equal(summary.topProviders[0].providerId, "digitalfyre");
    assert.equal(summary.topProviders[0].todayClicks, 2);
    assert.equal(summary.topProviders[0].totalClicks, 2);

    const payload = {
      type: "inclusion",
      providerName: "Acme Host",
      websiteUrl: "https://acmehost.example.com/",
      contactChannel: "telegram",
      contactValue: "@acme_admin",
      panelType: "whmcs",
      promoInfo: "10% recurring",
      message: "Looking forward to listing"
    };

    for (let i = 0; i < 5; i += 1) {
      const sub = store.createSubmission({
        payload,
        ip: "198.51.100.10",
        nowMs: FIXED_NOW_MS + i * 1000
      });
      assert.equal(sub.id, i + 1);
      assert.ok(sub.createdAt.startsWith("2026-11-27"));
    }

    assert.throws(
      () =>
        store.createSubmission({
          payload,
          ip: "::ffff:198.51.100.10",
          nowMs: FIXED_NOW_MS + 10_000
        }),
      (err) => err?.code === "RATE_LIMITED"
    );

    // Different IP is unaffected
    const otherIpSub = store.createSubmission({
      payload,
      ip: "198.51.100.11",
      nowMs: FIXED_NOW_MS + 10_000
    });
    assert.equal(otherIpSub.id, 6);

    // After 1 hour window expires, original IP can submit again
    const afterWindowSub = store.createSubmission({
      payload,
      ip: "198.51.100.10",
      nowMs: FIXED_NOW_MS + 3_605_000
    });
    assert.equal(afterWindowSub.id, 7);
  } finally {
    store.close();
  }
});

test("StatsWorkerClient handles click, clicks_summary, and submit without clobbering cached stats snapshot", async () => {
  const client = new StatsWorkerClient({ dbPath: ":memory:" });
  try {
    await client.recordVisit({
      ip: "203.0.113.5",
      userAgent: BROWSER_UA,
      nowMs: FIXED_NOW_MS
    });
    const beforeCached = client.getCachedStats(FIXED_NOW_MS);
    assert.equal(beforeCached.todayPv, 1);

    const clickOut = await client.recordOutboundClick({
      providerId: "pqs",
      productId: "pqs-hk-cn2",
      src: "tg",
      userAgent: BROWSER_UA,
      nowMs: FIXED_NOW_MS
    });
    assert.equal(clickOut.recorded, true);

    const summary = await client.getClickSummary(FIXED_NOW_MS);
    assert.equal(summary.todayClicks, 1);
    assert.equal(summary.totalClicks, 1);

    const payload = {
      type: "sponsor",
      providerName: "Sponsor Cloud",
      websiteUrl: "https://sponsor.example.com/",
      contactChannel: "email",
      contactValue: "bd@sponsor.example.com",
      panelType: "custom",
      promoInfo: "",
      message: ""
    };

    for (let i = 0; i < 5; i += 1) {
      const created = await client.createSubmission({
        payload,
        ip: "203.0.113.99",
        nowMs: FIXED_NOW_MS + i * 100
      });
      assert.equal(created.id, i + 1);
    }

    await assert.rejects(
      () =>
        client.createSubmission({
          payload,
          ip: "203.0.113.99",
          nowMs: FIXED_NOW_MS + 1000
        }),
      (err) => err?.code === "RATE_LIMITED"
    );

    // Ensure cached visit stats were NOT overwritten by click/submission worker ops
    const afterCached = client.getCachedStats(FIXED_NOW_MS);
    assert.deepEqual(afterCached, beforeCached);
  } finally {
    await client.close();
  }
});

test("HTTP /go/:providerId enforces domain whitelist, injects affiliate params, records clicks, and survives broken DB", async () => {
  const store = new VisitStatsStore(":memory:");
  const server = createServer(
    createRadarApiHandler(store, {
      now: () => FIXED_NOW_MS,
      affiliateOverrides: {
        digitalfyre: { affParam: "aff", affId: "8899" }
      }
    })
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Valid provider + trusted deep link -> 302 with affiliate param & anti-index headers
    const okRes = await fetch(
      `${base}/go/digitalfyre?to=${encodeURIComponent("https://www.digitalfyre.com/cart.php?a=add&pid=101")}&plan=df-us-home-exact&src=tg`,
      {
        redirect: "manual",
        headers: { "user-agent": BROWSER_UA }
      }
    );
    assert.equal(okRes.status, 302);
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    assert.equal(okRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const loc = new URL(okRes.headers.get("location"));
    assert.equal(loc.hostname, "www.digitalfyre.com");
    assert.equal(loc.searchParams.get("pid"), "101");
    assert.equal(loc.searchParams.get("aff"), "8899");

    // 2. HEAD /go/:providerId works cleanly
    const headRes = await fetch(`${base}/go/digitalfyre`, {
      method: "HEAD",
      redirect: "manual",
      headers: { "user-agent": BROWSER_UA }
    });
    assert.equal(headRes.status, 302);

    // 3. Bot UA still gets 302 redirect, but does not inflate outbound click stats
    const botRes = await fetch(`${base}/go/digitalfyre`, {
      redirect: "manual",
      headers: { "user-agent": BOT_UA }
    });
    assert.equal(botRes.status, 302);

    const clicks = store.getClickSummary(FIXED_NOW_MS);
    assert.equal(clicks.todayClicks, 1);

    // 4. Open redirect attempt to untrusted host -> 400
    const badHostRes = await fetch(
      `${base}/go/digitalfyre?to=${encodeURIComponent("https://evil-phish.example.com/login")}`,
      { redirect: "manual" }
    );
    assert.equal(badHostRes.status, 400);

    // 5. Unknown provider -> 404
    const missingRes = await fetch(`${base}/go/unknown-provider-xyz`, { redirect: "manual" });
    assert.equal(missingRes.status, 404);

    // 6. Close SQLite DB to simulate DB failure -> /go redirect MUST still succeed with 302!
    store.close();
    const resilientRes = await fetch(`${base}/go/pqs`, {
      redirect: "manual",
      headers: { "user-agent": BROWSER_UA }
    });
    assert.equal(resilientRes.status, 302);
    assert.match(resilientRes.headers.get("location") || "", /^https:\/\/www\.pqs\.pw\//);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("POST /api/v1/submissions handles validation, silent honeypot, oversized body, rate limiting, and admin notification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-commercial-sub-"));
  const adminNotices = [];
  let runtime = null;

  try {
    runtime = await startVisitStatsServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "visits.sqlite"),
      latestJsonPath: join(dir, "missing-latest.json"),
      tgBotToken: "123456:TEST_TOKEN",
      tgAdminChatId: "-100987654",
      fetchImpl: async (url, init) => {
        adminNotices.push({ url, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    });

    const base = `http://127.0.0.1:${runtime.port}`;

    // 1. Honeypot silently returns 200 without writing DB or notifying admin
    const honeyRes = await fetch(`${base}/api/v1/submissions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-real-ip": "198.51.100.77"
      },
      body: JSON.stringify({
        type: "inclusion",
        providerName: "Spam Bot",
        websiteUrl: "https://spambot.example.com",
        contactChannel: "telegram",
        contactValue: "@spambot",
        companyFax: "+1-555-9999"
      })
    });
    assert.equal(honeyRes.status, 200);
    const honeyBody = await honeyRes.json();
    assert.deepEqual(honeyBody, { ok: true, accepted: true });
    assert.equal(adminNotices.length, 0);

    // 2. Invalid schema -> 400
    const badRes = await fetch(`${base}/api/v1/submissions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "invalid_kind" })
    });
    assert.equal(badRes.status, 400);

    // 3. Oversized payload (>8192 bytes) -> 413
    const hugeRes = await fetch(`${base}/api/v1/submissions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(9000) })
    });
    assert.equal(hugeRes.status, 413);

    // 4. Valid submissions up to rate limit (5) -> 201, 6th -> 429
    const validPayload = {
      type: "affiliate",
      providerName: "DataWave Official",
      websiteUrl: "https://datawave.sh/",
      contactChannel: "telegram",
      contactValue: "@datawave_bd",
      panelType: "whmcs",
      promoInfo: "WAVE2026 (15% OFF)",
      message: "Ready to enable affiliate tracking"
    };

    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${base}/api/v1/submissions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-real-ip": "198.51.100.88"
        },
        body: JSON.stringify(validPayload)
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.id, i + 1);
    }

    const rateLimitedRes = await fetch(`${base}/api/v1/submissions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-real-ip": "198.51.100.88"
      },
      body: JSON.stringify(validPayload)
    });
    assert.equal(rateLimitedRes.status, 429);
    const rateLimitedBody = await rateLimitedRes.json();
    assert.equal(rateLimitedBody.error, "提交过于频繁，请稍后再试");

    // Allow microtask notification to complete
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(adminNotices.length, 5);
    assert.match(adminNotices[0].url, /\/bot123456:TEST_TOKEN\/sendMessage$/);
    assert.match(adminNotices[0].body.text, /DataWave Official/);
  } finally {
    await runtime?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/v1/tg/webhook authenticates secret, supports v2 compact & v1 inventory with 15s cache, and formats HTML replies", async () => {
  clearTelegramInventoryCache();
  const dir = mkdtempSync(join(tmpdir(), "resnode-tg-webhook-"));
  let nowMs = FIXED_NOW_MS;

  try {
    const v1Doc = buildSampleV1Inventory();
    const v1Sha = "b".repeat(64);
    const snapshotId = "snap_1764237300000_bbbbbbbbbbbb";
    const { snapshot: compactDoc } = projectToCompact(v1Doc, {
      v1Sha256: v1Sha,
      snapshotId
    });

    const snapDir = join(dir, "data", "snapshots", snapshotId);
    const v2Dir = join(dir, "data", "v2");
    mkdirSync(snapDir, { recursive: true });
    mkdirSync(v2Dir, { recursive: true });

    const snapshotFile = join(snapDir, "snapshot.json");
    writeFileSync(snapshotFile, JSON.stringify(compactDoc));

    const latestFile = join(v2Dir, "latest.json");
    writeFileSync(
      latestFile,
      JSON.stringify({
        schemaVersion: 2,
        dictVersion: 1,
        mode: "v2",
        snapshotId,
        v1Sha256: v1Sha,
        generatedAt: v1Doc.generatedAt,
        publishedAt: v1Doc.publishedAt,
        snapshotPath: `data/snapshots/${snapshotId}/snapshot.json`,
        auditDirPath: `data/snapshots/${snapshotId}/audit`
      })
    );

    const store = new VisitStatsStore(":memory:");
    // 1. Unconfigured webhook secret -> 503
    const unconfiguredServer = createServer(
      createRadarApiHandler(store, {
        latestJsonPath: latestFile,
        tgWebhookSecret: ""
      })
    );
    await new Promise((r) => unconfiguredServer.listen(0, "127.0.0.1", r));
    const unconfRes = await fetch(
      `http://127.0.0.1:${unconfiguredServer.address().port}/api/v1/tg/webhook`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ update_id: 1 })
      }
    );
    assert.equal(unconfRes.status, 503);
    await new Promise((r) => unconfiguredServer.close(r));

    // 2. Configured webhook server
    const server = createServer(
      createRadarApiHandler(store, {
        now: () => nowMs,
        latestJsonPath: latestFile,
        siteOrigin: "https://vpsld.com",
        tgWebhookSecret: "super_secret_tg_token_2026",
        affiliateOverrides: {
          digitalfyre: {
            affParam: "aff",
            affId: "777",
            promoCode: "RADAR15"
          }
        }
      })
    );
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      // Missing/wrong secret -> 401
      const wrongAuth = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "wrong_secret"
        },
        body: JSON.stringify({ update_id: 2 })
      });
      assert.equal(wrongAuth.status, 401);

      // /start -> help message
      const startRes = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({
          update_id: 3,
          message: { chat: { id: -10012345 }, text: "/start" }
        })
      });
      assert.equal(startRes.status, 200);
      const startPayload = await startRes.json();
      assert.equal(startPayload.method, "sendMessage");
      assert.equal(startPayload.chat_id, -10012345);
      assert.equal(startPayload.parse_mode, "HTML");
      assert.match(startPayload.text, /<code>\/stock/);

      // /stock@resnode_bot digitalfyre -> filters out soldout, orders exact stock first, shows promo code & /go link
      const stockRes = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({
          update_id: 4,
          message: { chat: { id: 998877 }, text: "/stock@resnode_bot digitalfyre" }
        })
      });
      assert.equal(stockRes.status, 200);
      const stockPayload = await stockRes.json();
      assert.equal(stockPayload.method, "sendMessage");
      assert.equal(stockPayload.disable_web_page_preview, true);
      assert.match(stockPayload.text, /<b>\[DigitalFyre\] US Residential Dual ISP Pro<\/b>/);
      assert.match(stockPayload.text, /<code>RADAR15<\/code>/);
      assert.doesNotMatch(stockPayload.text, /SoldOut Plan/);

      const allButtons = stockPayload.reply_markup.inline_keyboard.flat();
      assert.ok(
        allButtons.some(
          (btn) => btn.url.startsWith("https://vpsld.com/go/digitalfyre?") && btn.url.includes("src=tg")
        )
      );
      assert.ok(
        allButtons.some((btn) =>
          btn.url.startsWith("https://vpsld.com/?view=terminal&q=digitalfyre")
        )
      );

      // /home@resnode_bot UK -> maps UK alias to GB macro region and matches UK London home plan
      const homeUkRes = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({
          update_id: 5,
          message: { chat: { id: 998877 }, text: "/home@resnode_bot UK" }
        })
      });
      assert.equal(homeUkRes.status, 200);
      const homeUkPayload = await homeUkRes.json();
      assert.match(homeUkPayload.text, /UK London Native Residential ISP/);
      assert.doesNotMatch(homeUkPayload.text, /US Residential Dual ISP Pro/);
      const homeButtons = homeUkPayload.reply_markup.inline_keyboard.flat();
      assert.ok(
        homeButtons.some((btn) =>
          btn.url.includes("https://vpsld.com/?view=terminal&track=home&region=GB")
        )
      );

      // Verify 15s in-memory cache: remove snapshot from disk; within 15s cached response still works, after >15s reloads empty
      rmSync(snapshotFile, { force: true });
      rmSync(latestFile, { force: true });
      nowMs += 5_000;

      const cachedStockRes = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({
          update_id: 6,
          message: { chat: { id: 998877 }, text: "/stock pqs" }
        })
      });
      const cachedStockPayload = await cachedStockRes.json();
      assert.match(cachedStockPayload.text, /HK CN2 GIA Mini/);

      nowMs += 16_000;
      const expiredStockRes = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({
          update_id: 7,
          message: { chat: { id: 998877 }, text: "/stock pqs" }
        })
      });
      const expiredStockPayload = await expiredStockRes.json();
      assert.match(expiredStockPayload.text, /当前暂无匹配的<b>有货/);
    } finally {
      await new Promise((r) => server.close(r));
      store.close();
    }

    // 3. Direct handleTelegramUpdate with v1 products.json + sendViaApi fetch call
    const productsFile = join(dir, "products.json");
    writeFileSync(productsFile, JSON.stringify(v1Doc));
    const sentApiCalls = [];
    const directReply = await handleTelegramUpdate(
      { message: { chat: { id: 555666 }, text: "/home US" } },
      {
        productsJsonPath: productsFile,
        botToken: "999:DIRECT_BOT",
        siteOrigin: "https://vpsld.com",
        fetchImpl: async (url, init) => {
          sentApiCalls.push({ url, body: JSON.parse(init.body) });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
      }
    );
    assert.equal(sentApiCalls.length, 1);
    assert.equal(sentApiCalls[0].url, "https://api.telegram.org/bot999:DIRECT_BOT/sendMessage");
    assert.match(directReply.text, /US Residential Dual ISP Pro/);

    const skippedNotify = await notifyAdminSubmission(
      { id: 1, providerName: "Test" },
      { botToken: "", adminChatId: "" }
    );
    assert.equal(skippedNotify.skipped, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy/vps/nginx-https.conf exposes /go/, /api/v1/submissions, /api/v1/tg/webhook, and /data/community/ while preserving v2 routes", () => {
  const confPath = resolve(import.meta.dirname, "../../../deploy/vps/nginx-https.conf");
  const conf = readFileSync(confPath, "utf8");

  // Preserved routes
  assert.match(conf, /location = \/api\/v1\/pulse\s*\{/);
  assert.match(conf, /location = \/api\/v1\/stats\s*\{/);
  assert.match(conf, /location = \/api\/stats\s*\{/);
  assert.match(conf, /location = \/data\/v2\/latest\.json\s*\{/);
  assert.match(conf, /location \^~ \/data\/snapshots\/\s*\{/);
  assert.match(conf, /location = \/data\/products\.json\s*\{/);

  // New commercial & bot routes
  assert.match(conf, /location \^~ \/go\/\s*\{[\s\S]*?proxy_pass http:\/\/127\.0\.0\.1:18920;/);
  assert.match(
    conf,
    /location = \/api\/v1\/submissions\s*\{[\s\S]*?proxy_pass http:\/\/127\.0\.0\.1:18920;/
  );
  assert.match(
    conf,
    /location = \/api\/v1\/tg\/webhook\s*\{[\s\S]*?proxy_pass http:\/\/127\.0\.0\.1:18920;/
  );
  assert.match(
    conf,
    /location \^~ \/data\/community\/\s*\{[\s\S]*?alias \/var\/lib\/resnode-radar\/data\/community\/;[\s\S]*?limit_except GET HEAD \{ deny all; \}/
  );
});
