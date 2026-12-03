import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { stat as statAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectToCompact } from "@resnode-radar/contracts";
import { createPulseReader } from "../src/pulse.js";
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
        tgBotUsername: "resnode_bot",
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

      // Verify emoji straddling the 80-codepoint truncation boundary never throws URIError
      const emojiQuery = `${"a".repeat(79)}🔥VPS`;
      const emojiRes = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({
          update_id: 61,
          message: { chat: { id: 998877 }, text: `/stock ${emojiQuery}` }
        })
      });
      assert.equal(emojiRes.status, 200);
      const emojiPayload = await emojiRes.json();
      assert.match(emojiPayload.text, /当前暂无匹配的<b>有货/);

      // Verify 15s in-memory cache: remove snapshot from disk; within 15s cached response still works,
      // after >15s missing inventory MUST fail with HTTP 503 (never false HTTP 200 zero-stock)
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
      assert.equal(expiredStockRes.status, 503, "Missing v2 and v1 inventory must fail with HTTP 503");

      // Malformed v2 pointer + empty `{}` v1 products.json must ALSO return HTTP 503 (never 200 zero-stock)
      writeFileSync(latestFile, "{corrupt-pointer");
      writeFileSync(join(dir, "products.json"), "{}");
      nowMs += 16_000;
      const emptyV1Res = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({
          update_id: 8,
          message: { chat: { id: 998877 }, text: "/stock pqs" }
        })
      });
      assert.equal(emptyV1Res.status, 503, "Empty {} fallback products.json must fail with HTTP 503");

      // Contract-violating compact snapshot with empty products: [] or schemaVersion: 3 must fail v2 (fallback or 503, NEVER 200 zero-stock)
      const emptySnapId = "snap_1795800000000_111111111111";
      const emptySnapFile = join(dir, "data", "snapshots", emptySnapId, "snapshot.json");
      const v1FallbackFile = join(dir, "data", "products.json");
      mkdirSync(join(dir, "data", "snapshots", emptySnapId), { recursive: true });
      writeFileSync(emptySnapFile, JSON.stringify({ ...compactDoc, snapshotId: emptySnapId, products: [] }));
      writeFileSync(
        latestFile,
        JSON.stringify({
          schemaVersion: 2,
          dictVersion: 1,
          mode: "v2",
          snapshotId: emptySnapId,
          v1Sha256: v1Sha,
          generatedAt: v1Doc.generatedAt,
          publishedAt: v1Doc.publishedAt,
          snapshotPath: `data/snapshots/${emptySnapId}/snapshot.json`,
          auditDirPath: `data/snapshots/${emptySnapId}/audit`
        })
      );
      writeFileSync(v1FallbackFile, "{}");
      nowMs += 16_000;
      const emptyCompactWithEmptyV1 = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({ update_id: 9, message: { chat: { id: 998877 }, text: "/stock pqs" } })
      });
      assert.equal(emptyCompactWithEmptyV1.status, 503, "Compact products:[] with v1 {} must return HTTP 503");

      // With valid v1 fallback, compact products:[] falls back to real v1 stock!
      writeFileSync(v1FallbackFile, JSON.stringify(v1Doc));
      nowMs += 16_000;
      const emptyCompactWithValidV1 = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({ update_id: 10, message: { chat: { id: 998877 }, text: "/stock pqs" } })
      });
      assert.equal(emptyCompactWithValidV1.status, 200);
      assert.match((await emptyCompactWithValidV1.json()).text, /HK CN2 GIA Mini/);

      // Compact schemaVersion: 3 with v1 {} must return HTTP 503 (never fall into v1 parser!)
      writeFileSync(v1FallbackFile, "{}");
      writeFileSync(emptySnapFile, JSON.stringify({ ...compactDoc, snapshotId: emptySnapId, schemaVersion: 3 }));
      nowMs += 16_000;
      const schema3Res = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "super_secret_tg_token_2026"
        },
        body: JSON.stringify({ update_id: 11, message: { chat: { id: 998877 }, text: "/stock pqs" } })
      });
      assert.equal(schema3Res.status, 503, "Compact schemaVersion: 3 with v1 {} must return HTTP 503");

      rmSync(latestFile, { force: true });
      rmSync(v1FallbackFile, { force: true });
      rmSync(join(dir, "products.json"), { force: true });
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

    // HTTP route forwards welcomeNewMembers / allowedWelcomeChatIds and surfaces 429 as HTTP 503 + Retry-After
    const controlledServer = createServer(
      createRadarApiHandler(store, {
        now: () => nowMs,
        latestJsonPath: latestFile,
        tgWebhookSecret: "secret_ctrl",
        tgBotToken: "999:CTRL_BOT",
        tgSendViaApi: true,
        welcomeNewMembers: false,
        allowedWelcomeChatIds: [],
        fetchImpl: async () => ({
          ok: false,
          status: 429,
          async json() {
            return { ok: false, description: "Too Many Requests", parameters: { retry_after: 7 } };
          }
        })
      })
    );
    await new Promise((r) => controlledServer.listen(0, "127.0.0.1", r));
    const ctrlBase = `http://127.0.0.1:${controlledServer.address().port}`;
    try {
      const noWelcome = await fetch(`${ctrlBase}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret_ctrl"
        },
        body: JSON.stringify({
          update_id: 20,
          message: {
            chat: { id: -1005763194223, type: "supergroup" },
            new_chat_members: [{ id: 101, is_bot: false, first_name: "Alice" }]
          }
        })
      });
      assert.equal(noWelcome.status, 200);
      assert.deepEqual(await noWelcome.json(), { ok: true, ignored: true });

      // Addressed command for another bot MUST be ignored when botUsername is empty/different
      const wrongBotRes = await fetch(`${ctrlBase}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret_ctrl"
        },
        body: JSON.stringify({
          update_id: 201,
          message: { chat: { id: 998877 }, text: "/help@another_bot" }
        })
      });
      assert.equal(wrongBotRes.status, 200);
      assert.deepEqual(await wrongBotRes.json(), { ok: true, ignored: true });

      // Huge 2,050-char /home argument stays well within Telegram's 4,096 visible char limit
      const longHomeRes = await fetch(`${ctrlBase}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret_ctrl"
        },
        body: JSON.stringify({
          update_id: 202,
          message: { chat: { id: 998877 }, text: `/home ${"X".repeat(2050)}` }
        })
      });
      assert.equal(longHomeRes.status, 503);
      const longHomeBody = await longHomeRes.json();
      assert.ok(String(longHomeBody.text || "").replace(/<[^>]+>/g, "").length <= 4096);

      const rateLimitedRes = await fetch(`${ctrlBase}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "secret_ctrl"
        },
        body: JSON.stringify({
          update_id: 21,
          message: { chat: { id: 998877 }, text: "/promo" }
        })
      });
      assert.equal(rateLimitedRes.status, 503);
      assert.equal(rateLimitedRes.headers.get("retry-after"), "7");
      const rlBody = await rateLimitedRes.json();
      assert.equal(rlBody.rateLimited, true);
      assert.equal(rlBody.sentViaApi, false);
    } finally {
      await new Promise((r) => controlledServer.close(r));
    }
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
  assert.match(conf, /location \/data\/snapshots\/\s*\{/);
  assert.doesNotMatch(conf, /location \^~ \/data\/(?:snapshots|community)\//);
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
    /location \/data\/community\/\s*\{[\s\S]*?alias \/var\/lib\/resnode-radar\/data\/community\/;[\s\S]*?limit_except GET HEAD \{ deny all; \}/
  );
});

test("VisitStatsStore preserves product attribution across new src at 256-cap and prunes expired detail rows on getClickSummary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rnr-store-cap-prune-"));
  const dbPath = join(dir, "visits.sqlite");
  try {
    const store = new VisitStatsStore(dbPath, { retentionDays: 3 });
    try {
      const day1 = Date.parse("2026-11-20T04:00:00Z");
      // Fill 256 distinct products for provider "bwh" on day1 with src="web"
      for (let i = 1; i <= 256; i += 1) {
        store.recordOutboundClick({
          providerId: "bwh",
          productId: `sku-${i}`,
          src: "web",
          userAgent: BROWSER_UA,
          nowMs: day1
        });
      }
      // Click on ALREADY-COUNTED sku-1 from a NEW src="tg" must keep product attribution (NOT collapse to "")
      store.recordOutboundClick({
        providerId: "bwh",
        productId: "sku-1",
        src: "tg",
        userAgent: BROWSER_UA,
        nowMs: day1
      });
      // Click on a brand-new 257th product MUST collapse to ""
      store.recordOutboundClick({
        providerId: "bwh",
        productId: "sku-257",
        src: "tg",
        userAgent: BROWSER_UA,
        nowMs: day1
      });
      const dbCheck = new DatabaseSync(dbPath);
      try {
        const sku1Row = dbCheck
          .prepare("SELECT SUM(clicks) AS c FROM outbound_clicks WHERE provider_id = 'bwh' AND product_id = 'sku-1'")
          .get();
        assert.equal(sku1Row.c, 2, "Already-counted product with new src must retain product attribution");
        const sku257Row = dbCheck
          .prepare("SELECT COUNT(*) AS c FROM outbound_clicks WHERE provider_id = 'bwh' AND product_id = 'sku-257'")
          .get();
        assert.equal(sku257Row.c, 0, "257th distinct product must collapse into provider bucket");
      } finally {
        dbCheck.close();
      }

      // Advance 7 days past retentionDays=3 and read ONLY getClickSummary (never calling snapshot())
      store.recordVisit({ ip: "198.51.100.10", userAgent: "Mozilla/5.0", nowMs: day1 });
      const day8 = day1 + 7 * 86_400_000;
      const day8Summary = store.getClickSummary(day8);
      assert.equal(day8Summary.totalClicks, 258);
      const db = new DatabaseSync(dbPath);
      try {
        const remainingVisitors = db.prepare("SELECT COUNT(*) AS c FROM daily_visitors").get().c;
        const remainingProductClicks = db
          .prepare("SELECT COUNT(*) AS c FROM outbound_clicks WHERE product_id != ''")
          .get().c;
        assert.equal(remainingVisitors, 0, "getClickSummary must prune expired daily_visitors past retention");
        assert.equal(remainingProductClicks, 0, "getClickSummary must roll up expired product-level outbound_clicks");
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Telegram webhook handles atomic growing and shrinking v1 replacements between stat and open without HTTP 503", async () => {
  clearTelegramInventoryCache();
  const dir = mkdtempSync(join(tmpdir(), "rnr-tg-atomic-v1-"));
  const productsPath = join(dir, "products.json");
  const missingLatest = join(dir, "v2", "latest.json");
  const smallDoc = buildSampleV1Inventory();
  const bigDoc = {
    ...smallDoc,
    products: Array.from({ length: 40 }, (_, i) => ({
      ...smallDoc.products[0],
      id: `digitalfyre:plan:atomic-${i}`,
      name: `DigitalFyre Atomic SKU #${i} ${"X".repeat(256)}`
    }))
  };
  const smallJson = `${JSON.stringify(smallDoc)}\n`;
  const bigJson = `${JSON.stringify(bigDoc)}\n`;
  writeFileSync(productsPath, smallJson);

  const store = new VisitStatsStore(":memory:");
  const server = createServer(
    createRadarApiHandler(store, {
      now: () => FIXED_NOW_MS,
      latestJsonPath: missingLatest,
      productsJsonPath: productsPath,
      tgCacheTtlMs: 0,
      tgWebhookSecret: "atomic_v1_secret_2026"
    })
  );
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let stopFlipper = false;
  let flipCount = 0;
  let sawSmall = false;
  let sawBig = false;
  const flipper = setInterval(() => {
    if (stopFlipper) return;
    flipCount += 1;
    const tmp = join(dir, `.products.tmp.${flipCount}`);
    writeFileSync(tmp, flipCount % 2 === 0 ? smallJson : bigJson);
    renameSync(tmp, productsPath);
  }, 1);
  try {
    for (let i = 0; i < 40; i += 1) {
      const tmp = join(dir, `.products.inline.${i}`);
      writeFileSync(tmp, i % 2 === 0 ? bigJson : smallJson);
      renameSync(tmp, productsPath);
      const res = await fetch(`${base}/api/v1/tg/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "atomic_v1_secret_2026"
        },
        body: JSON.stringify({
          update_id: 900 + i,
          message: { chat: { id: 12345 }, text: "/stock digitalfyre" }
        })
      });
      assert.equal(res.status, 200, `Atomic v1 replacement iteration ${i} must never return HTTP 503`);
      const body = await res.json();
      const text = String(body.text || "");
      if (text.includes("DigitalFyre Atomic SKU")) {
        sawBig = true;
      } else {
        assert.match(
          text,
          /US Residential Dual ISP Pro/,
          `Small inventory reload must contain the exact small-inventory plan name, got: ${text}`
        );
        sawSmall = true;
      }
    }
    assert.equal(sawBig, true, "tgCacheTtlMs=0 must actually reload the grown inventory");
    assert.equal(sawSmall, true, "tgCacheTtlMs=0 must actually reload the shrunk inventory");
  } finally {
    stopFlipper = true;
    clearInterval(flipper);
    await new Promise((r) => server.close(r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
    clearTelegramInventoryCache();
  }
});

test("createPulseReader and /go affiliate overrides bind cache signatures to opened fd stat so deterministic stat->open swaps never poison cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rnr-pulse-fd-stat-"));
  const fileA = join(dir, "latest-a.json");
  const fileB = join(dir, "latest-b.json");
  const live = join(dir, "latest.json");
  const ptrA = {
    schemaVersion: 2,
    mode: "v1-fallback",
    updatedAt: "2026-11-27T10:00:00.000Z",
    fallbackPath: "data/products.json"
  };
  const ptrB = {
    schemaVersion: 2,
    mode: "v1-fallback",
    updatedAt: "2026-11-27T11:00:00.000Z",
    fallbackPath: "data/products.json"
  };
  writeFileSync(fileA, `${JSON.stringify(ptrA)}\n`);
  writeFileSync(fileB, `${JSON.stringify(ptrB)}\n`);
  renameSync(fileA, live);

  try {
    // 1) Deterministic forced swap RIGHT BETWEEN stat() and open() in createPulseReader!
    //    If cache signature came from pre-open stat() instead of opened fh.stat(),
    //    ptrB would be cached under inode A's signature and restoring inode A would return stale ptrB 100% of the time!
    let armPulseSwap = false;
    let pulseSwapTriggered = false;
    const readPulse = createPulseReader({
      latestJsonPath: live,
      ttlMs: 0,
      fsOps: {
        async stat(p) {
          const st = await statAsync(p);
          if (armPulseSwap) {
            armPulseSwap = false;
            pulseSwapTriggered = true;
            // Live currently holds inode A (whose stat we just captured); swap A -> B before open() runs!
            renameSync(live, fileA);
            renameSync(fileB, live);
          }
          return st;
        }
      }
    });

    // Prime cache with A, then move cache to B
    assert.equal((await readPulse())?.updatedAt, ptrA.updatedAt);
    renameSync(live, fileA);
    renameSync(fileB, live);
    assert.equal((await readPulse())?.updatedAt, ptrB.updatedAt);

    // Put inode A back at `live`, arm deterministic swap inside stat() -> stat sees A (cache miss vs B), swaps live to B, open reads B!
    renameSync(live, fileB);
    renameSync(fileA, live);
    armPulseSwap = true;
    const midRaceRead = await readPulse();
    assert.equal(pulseSwapTriggered, true, "Deterministic stat->open swap hook must have fired for pulse reader");
    assert.equal(midRaceRead?.updatedAt, ptrB.updatedAt, "Mid-race open() must read swapped-in ptrB");

    // Now restore original inode A at `live`: cache MUST NOT have poisoned ptrB under inode A's stat signature!
    renameSync(live, fileB);
    renameSync(fileA, live);
    for (let i = 0; i < 3; i += 1) {
      const got = await readPulse();
      assert.equal(
        got?.updatedAt,
        ptrA.updatedAt,
        `Pulse read #${i} after forced stat->open race and restoring inode A must return ptrA (never stale ptrB)`
      );
    }

    // 2) Deterministic forced swap RIGHT BETWEEN statSync() and openSync() in /go affiliate overrides!
    //    Verifies full 222 -> 333 -> 222 sequence AND 100% catches any pre-open statSync cache signature regression!
    const ovA = join(dir, "ov-a.json");
    const ovB = join(dir, "ov-b.json");
    const ovLive = join(dir, "overrides.json");
    writeFileSync(ovA, JSON.stringify({ digitalfyre: { affParam: "aff", affId: "222" } }));
    writeFileSync(ovB, JSON.stringify({ digitalfyre: { affParam: "aff", affId: "333" } }));
    renameSync(ovA, ovLive);

    let armOvSwap = false;
    let ovSwapTriggered = false;
    const store = new VisitStatsStore(":memory:");
    const server = createServer(
      createRadarApiHandler(store, {
        affiliateOverridesPath: ovLive,
        affiliateFsOps: {
          statSync(p) {
            const st = statSync(p);
            if (armOvSwap) {
              armOvSwap = false;
              ovSwapTriggered = true;
              // Live holds ovA (whose stat we just captured); swap ovA -> ovB before openSync() runs!
              renameSync(ovLive, ovA);
              renameSync(ovB, ovLive);
            }
            return st;
          }
        }
      })
    );
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      // Prime 222 (ovA), then switch to 333 (ovB)
      const r1 = await fetch(`${base}/go/digitalfyre`, { redirect: "manual" });
      assert.match(String(r1.headers.get("location") || ""), /aff=222/);
      renameSync(ovLive, ovA);
      renameSync(ovB, ovLive);
      const r2 = await fetch(`${base}/go/digitalfyre`, { redirect: "manual" });
      assert.match(String(r2.headers.get("location") || ""), /aff=333/);

      // Restore ovA and arm deterministic swap between statSync() and openSync() -> statSync sees ovA, openSync reads ovB (333)!
      renameSync(ovLive, ovB);
      renameSync(ovA, ovLive);
      armOvSwap = true;
      const rMid = await fetch(`${base}/go/digitalfyre`, { redirect: "manual" });
      assert.equal(ovSwapTriggered, true, "Deterministic statSync->openSync swap hook must have fired for affiliate loader");
      assert.match(String(rMid.headers.get("location") || ""), /aff=333/);

      // Restore ovA again: cache MUST NOT have tagged aff=333 under ovA's pre-open stat signature!
      renameSync(ovLive, ovB);
      renameSync(ovA, ovLive);
      for (let i = 0; i < 3; i += 1) {
        const r = await fetch(`${base}/go/digitalfyre`, { redirect: "manual" });
        assert.match(
          String(r.headers.get("location") || ""),
          /aff=222/,
          `Affiliate redirect #${i} after forced statSync->openSync race and restoring ovA must return aff=222`
        );
      }
    } finally {
      await new Promise((r) => server.close(r));
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Domain 4 v15 re-audit: standalone /go service honors MONITOR_DATA_DIR alone and ignores empty AFFILIATE_OVERRIDES_PATH", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rnr-monitor-data-dir-"));
  const relocatedData = join(dir, "relocated-data");
  const prevMonitorDataDir = process.env.MONITOR_DATA_DIR;
  const prevPulseLatest = process.env.PULSE_LATEST_JSON;
  const prevAffPath = process.env.AFFILIATE_OVERRIDES_PATH;
  try {
    mkdirSync(join(relocatedData, "community"), { recursive: true });
    writeFileSync(
      join(relocatedData, "community/affiliate-overrides.json"),
      JSON.stringify({ bwh: { affId: "990902", affParam: "aff" } }),
      "utf8"
    );
    process.env.MONITOR_DATA_DIR = relocatedData;
    delete process.env.PULSE_LATEST_JSON;
    process.env.AFFILIATE_OVERRIDES_PATH = "";

    const runtime = await startVisitStatsServer({
      dbPath: join(dir, "visits.sqlite"),
      host: "127.0.0.1",
      port: 0
    });
    try {
      const res = await fetch(`http://127.0.0.1:${runtime.port}/go/bwh`, {
        method: "HEAD",
        redirect: "manual"
      });
      assert.equal(res.status, 302);
      assert.match(String(res.headers.get("location") || ""), /aff=990902/);
    } finally {
      await runtime.close();
    }
  } finally {
    if (prevMonitorDataDir === undefined) delete process.env.MONITOR_DATA_DIR;
    else process.env.MONITOR_DATA_DIR = prevMonitorDataDir;
    if (prevPulseLatest === undefined) delete process.env.PULSE_LATEST_JSON;
    else process.env.PULSE_LATEST_JSON = prevPulseLatest;
    if (prevAffPath === undefined) delete process.env.AFFILIATE_OVERRIDES_PATH;
    else process.env.AFFILIATE_OVERRIDES_PATH = prevAffPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createPulseReader with ttlMs=0 coalesces concurrent hot requests into a single in-flight stat", async () => {
  const { stat: statAsync } = await import("node:fs/promises");
  const dir = mkdtempSync(join(tmpdir(), "resnode-pulse-coalesce-"));
  const live = join(dir, "latest.json");
  try {
    writeFileSync(
      live,
      JSON.stringify({
        schemaVersion: 2,
        mode: "v1-fallback",
        updatedAt: "2026-12-03T02:00:00.000Z",
        fallbackPath: "data/products.json"
      }),
      "utf8"
    );

    let statCalls = 0;
    const readPulse = createPulseReader({
      latestJsonPath: live,
      ttlMs: 0,
      fsOps: {
        async stat(p) {
          statCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return statAsync(p);
        }
      }
    });

    // Warm cache
    const first = await readPulse();
    assert.equal(first?.mode, "v1-fallback");
    assert.equal(statCalls, 0);

    // 50 concurrent hot requests must coalesce into a single stat() call
    const results = await Promise.all(Array.from({ length: 50 }, () => readPulse()));
    assert.equal(results.length, 50);
    assert.ok(results.every((r) => r?.mode === "v1-fallback"));
    assert.equal(statCalls, 1, `Expected 1 coalesced stat() call for 50 concurrent readers, got ${statCalls}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
