import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import twitterText from "twitter-text";

import {
  acquireStateLock,
  buildDailyCommunityBrief,
  broadcastSnapshotEvents,
  createStaticServer,
  formatTelegramPublicDailyDigest,
  formatTelegramRestockCard,
  selectHighSignalEvents
} from "../apps/collector/src/index.js";
import { handleTelegramUpdate } from "../apps/server/src/server.js";
import {
  acquireFileLock,
  acquireFileLockSync,
  buildAffiliateTargets,
  decodeHtmlEntities,
  extractAffiliateIdFromHtml,
  fillRegistrationFields,
  generatePlusEmail,
  generateVaultPassword,
  injectOrRewriteHtmlBaseHref,
  installRegistrationNavGuard,
  isAllowedCaptchaChildFrameUrl,
  parseHtmlTagAttributes,
  runInteractiveAssist,
  sanitizeVerifiedAffiliateResult,
  updateAffiliateCatalogEntry,
  withFileLock
} from "./affiliate-helper.mjs";
import {
  estimateXWeightedLength,
  generateSocialDigest,
  renderBattleCardPng
} from "./generate-social-digest.mjs";
import {
  auditEffectiveCommunityQrs,
  parseCommunityOpsCliArgs,
  redactUrlForDiagnostics,
  runCommunityOpsMaintenance
} from "./community-ops-maintain.mjs";

function makeValidOpsSnapshot(generatedAt = "2026-11-28T02:00:00.000Z") {
  const restockAt = new Date(Date.parse(generatedAt) - 10 * 60_000).toISOString();
  return {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 2,
    summary: {
      total: 2,
      available: 2,
      unavailable: 0,
      unknown: 0,
      blocked: 0,
      error: 0
    },
    eventTracking: {
      startedAt: new Date(Date.parse(generatedAt) - 60 * 60_000).toISOString(),
      retentionDays: 7,
      limit: 300
    },
    exchangeRates: {
      base: "CNY",
      date: "2026-11-26",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: {
        CNY: 1,
        USD: 7.1,
        EUR: 7.5
      }
    },
    products: [
      {
        id: "lisahost:us-isp-1",
        sourceId: "src-lisahost",
        providerId: "lisahost",
        provider: "LisaHost",
        category: "home",
        adapter: "whmcs_pid_watch",
        sourceUrl: "https://lisahost.com/cart.php?a=add&pid=101",
        fetchedAt: generatedAt,
        region: "美国洛杉矶",
        route: "AS9929 双ISP 原生住宅家宽",
        name: "US Dual-ISP Starter",
        hardware: "1 vCPU / 1 GB RAM / 20 GB NVMe",
        bandwidth: "300 Mbps / 2 TB",
        price: "¥68.00 /月",
        priceValue: 68,
        currency: "CNY",
        status: "available",
        statusLabel: "余量 3 台",
        stockCount: 3,
        orderUrl: "https://lisahost.com/cart.php?a=add&pid=101",
        evidence: "official cart",
        evidenceLevel: { value: "stock-count", label: "精确库存 3", className: "ev-stock" },
        riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }]
      },
      {
        id: "bwh:cn2-gia-1",
        sourceId: "src-bwh",
        providerId: "bwh",
        provider: "BandwagonHost",
        category: "vps",
        adapter: "whmcs_pid_watch",
        sourceUrl: "https://bwh81.net/cart.php?a=add&pid=87",
        fetchedAt: generatedAt,
        region: "美国洛杉矶",
        route: "CN2 GIA + CMIN2 回国优化",
        name: "CN2 GIA-E 20G",
        hardware: "2 vCPU / 1 GB RAM / 20 GB SSD",
        bandwidth: "2.5 Gbps / 1000 GB",
        price: "$49.99 / quarter",
        priceValue: 49.99,
        currency: "USD",
        status: "available",
        statusLabel: "余量 12 台",
        stockCount: 12,
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=87",
        evidence: "official cart",
        evidenceLevel: { value: "stock-count", label: "精确库存 12", className: "ev-stock" },
        riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }]
      }
    ],
    events: [
      {
        id: `${restockAt}|restock|bwh:cn2-gia-1`,
        type: "restock",
        at: restockAt,
        productId: "bwh:cn2-gia-1",
        providerId: "bwh",
        provider: "BandwagonHost",
        name: "CN2 GIA-E 20G",
        region: "美国洛杉矶",
        price: "$49.99 / quarter",
        priceValue: 49.99,
        currency: "USD",
        stockCount: 3,
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=87"
      }
    ]
  };
}

function makeSamplePayload(generatedAt = "2026-11-27T12:00:00.000Z") {
  return {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    exchangeRates: {
      base: "CNY",
      date: "2026-11-26",
      rates: {
        CNY: 1,
        USD: 7.1,
        EUR: 7.5
      }
    },
    products: [
      {
        id: "lisahost:us-isp-1",
        providerId: "lisahost",
        provider: "LisaHost",
        category: "home",
        region: "美国洛杉矶",
        route: "AS9929 双ISP 原生住宅家宽",
        name: "US Dual-ISP Starter",
        hardware: "1 vCPU / 1 GB RAM / 20 GB NVMe",
        bandwidth: "300 Mbps / 2 TB",
        price: "¥68.00 /月",
        priceValue: 68,
        currency: "CNY",
        status: "available",
        stockCount: 3,
        orderUrl: "https://lisahost.com/cart.php?a=add&pid=101"
      },
      {
        id: "bwh:cn2-gia-1",
        providerId: "bwh",
        provider: "BandwagonHost",
        category: "vps",
        region: "美国洛杉矶",
        route: "CN2 GIA + CMIN2 回国优化",
        name: "CN2 GIA-E 20G",
        hardware: "2 vCPU / 1 GB RAM / 20 GB SSD",
        bandwidth: "2.5 Gbps / 1000 GB",
        price: "$49.99 / quarter",
        priceValue: 49.99,
        currency: "USD",
        status: "available",
        stockCount: 12,
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=87"
      }
    ],
    events: [
      {
        id: "ev-restock-bwh",
        type: "restock",
        at: "2026-11-27T11:50:00.000Z",
        productId: "bwh:cn2-gia-1",
        providerId: "bwh",
        provider: "BandwagonHost",
        name: "CN2 GIA-E 20G",
        region: "美国洛杉矶",
        price: "$49.99 / quarter",
        priceValue: 49.99,
        currency: "USD",
        stockCount: 3,
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=87"
      },
      {
        id: "ev-price-down-lisa",
        type: "price",
        at: "2026-11-27T11:52:00.000Z",
        productId: "lisahost:us-isp-1",
        providerId: "lisahost",
        provider: "LisaHost",
        name: "US Dual-ISP Starter",
        region: "美国洛杉矶",
        previousPrice: "¥88.00 /月",
        previousPriceValue: 88,
        price: "¥68.00 /月",
        priceValue: 68,
        currency: "CNY",
        orderUrl: "https://lisahost.com/cart.php?a=add&pid=101"
      },
      {
        id: "ev-price-up-ignore",
        type: "price",
        at: "2026-11-27T11:53:00.000Z",
        productId: "bwh:cn2-gia-1",
        providerId: "bwh",
        provider: "BandwagonHost",
        name: "CN2 GIA-E 20G",
        previousPrice: "$45.99",
        previousPriceValue: 45.99,
        price: "$49.99",
        priceValue: 49.99,
        currency: "USD",
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=87"
      },
      {
        id: "ev-soldout-ignore",
        type: "soldout",
        at: "2026-11-27T11:54:00.000Z",
        productId: "bwh:cn2-gia-1",
        providerId: "bwh",
        provider: "BandwagonHost",
        name: "CN2 GIA-E 20G"
      }
    ]
  };
}

test("telegram-broadcaster filters high-signal events, formats cards & briefs, and deduplicates state", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "radar-tg-test-"));
  try {
    const payload = makeSamplePayload();
    const filtered = selectHighSignalEvents(payload.events);
    assert.deepEqual(
      filtered.map((e) => e.id),
      ["ev-restock-bwh", "ev-price-down-lisa"]
    );

    const productsById = new Map(payload.products.map((p) => [p.id, p]));
    const card = formatTelegramRestockCard(payload.events[0], {
      productsById,
      exchangeRates: payload.exchangeRates,
      siteOrigin: "https://vpsld.com"
    });
    assert.match(card.text, /优惠码: <code>BWHCGLUKKB<\/code>/);
    assert.equal(
      card.reply_markup.inline_keyboard[0][0].text,
      "🛒 立即抢购（官方直达）"
    );
    assert.match(card.reply_markup.inline_keyboard[0][0].url, /^https:\/\/vpsld\.com\/go\/bwh\?/);
    assert.match(card.reply_markup.inline_keyboard[0][0].url, /src=tg/);
    assert.equal(
      card.reply_markup.inline_keyboard[1][0].url,
      "https://vpsld.com/?inspect=bwh%3Acn2-gia-1"
    );

    // Missing providerId must NOT emit an unverified raw external URL; falls back to verified inspect page
    const fallbackCard = formatTelegramRestockCard({
      id: "ev-no-prov",
      type: "restock",
      productId: "custom:1",
      name: "Starter",
      orderUrl: "https://example.org/order"
    });
    assert.equal(
      fallbackCard.reply_markup.inline_keyboard[0][0].url,
      "https://vpsld.com/?inspect=custom%3A1"
    );

    // Compliance-safe morning brief
    const dirtyPayload = structuredClone(payload);
    dirtyPayload.products[0].name = "US ISP VPN 科学上网 V2Ray Node";
    const brief = buildDailyCommunityBrief(dirtyPayload, { siteOrigin: "https://vpsld.com" });
    assert.match(brief, /【VPS雷达 · 今日云服务器现货早报】/);
    assert.match(brief, /https:\/\/vpsld\.com\//);
    assert.doesNotMatch(brief, /翻墙|科学上网|梯子|机场|v2ray|shadowsocks|\bvpn\b/i);

    // Initial baseline flood protection (20 old + 8 fresh -> caps to 6 initial items -> batched into <= 2 digest cards)
    const manyEvents = [];
    for (let i = 0; i < 20; i += 1) {
      manyEvents.push({
        id: `old-restock-${i}`,
        type: "restock",
        at: "2026-11-27T08:00:00.000Z", // 4 hours old (> 35m window)
        productId: "bwh:cn2-gia-1",
        providerId: "bwh",
        provider: "BandwagonHost",
        name: `Legacy Plan ${i}`,
        price: "$19.99/yr",
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=87"
      });
    }
    for (let i = 0; i < 8; i += 1) {
      manyEvents.push({
        id: `fresh-restock-${i}`,
        type: "restock",
        at: "2026-11-27T11:45:00.000Z", // 15m old (within 35m window)
        productId: i === 0 ? "lisahost:us-isp-1" : "bwh:cn2-gia-1",
        providerId: i === 0 ? "lisahost" : "bwh",
        provider: i === 0 ? "LisaHost" : "BandwagonHost",
        name: `Fresh Plan ${i}`,
        price: "$29.99/yr",
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=87"
      });
    }

    const sentPayloads = [];
    const mockFetch = async (url, init) => {
      sentPayloads.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, result: { message_id: sentPayloads.length } };
        }
      };
    };

    const firstRun = await broadcastSnapshotEvents(
      { ...payload, events: manyEvents },
      {
        stateDir: tempDir,
        botToken: "test-token",
        channelId: "@vpsld_channel",
        adminChatId: "10001",
        nowMs: Date.parse("2026-11-27T12:00:00.000Z"),
        fetchImpl: mockFetch,
        logger: { log() {}, error() {} }
      }
    );

    assert.equal(firstRun.initialBaseline, true);
    assert.equal(firstRun.pushedEventCount, 6);
    assert.ok(firstRun.sentChannelMessages >= 1 && firstRun.sentChannelMessages <= 2);
    assert.equal(firstRun.dailyBriefSent, true);

    const savedState = JSON.parse(
      readFileSync(join(tempDir, "tg-pushed-events.json"), "utf8")
    );
    // 20 skipped old + 6 pushed fresh recorded; 2 capped fresh not pushed yet, wait — let's verify old ones are recorded!
    for (let i = 0; i < 20; i += 1) {
      assert.ok(savedState.pushedEventIds.includes(`old-restock-${i}`));
    }

    // Second run with exact same 6 pushed + 20 old events pushes nothing duplicate & no duplicate daily brief
    const beforeSecondCount = sentPayloads.length;
    const secondRun = await broadcastSnapshotEvents(
      {
        ...payload,
        events: manyEvents.filter((e) => savedState.pushedEventIds.includes(e.id))
      },
      {
        stateDir: tempDir,
        botToken: "test-token",
        channelId: "@vpsld_channel",
        adminChatId: "10001",
        nowMs: Date.parse("2026-11-27T12:15:00.000Z"),
        fetchImpl: mockFetch,
        logger: { log() {}, error() {} }
      }
    );
    assert.equal(secondRun.pushedEventCount, 0);
    assert.equal(secondRun.dailyBriefSent, false);
    assert.equal(sentPayloads.length, beforeSecondCount);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("affiliate-helper infers 121 provider targets, extracts aff IDs, and generates aliased credentials", async () => {
  assert.equal(
    generatePlusEmail("haorenjie1997@gmail.com", "bwh"),
    "haorenjie1997+bwh@gmail.com"
  );
  assert.equal(
    generatePlusEmail("haorenjie1997+existing@gmail.com", "LisaHost"),
    "haorenjie1997+lisahost@gmail.com"
  );

  const pwd = generateVaultPassword(20);
  assert.equal(pwd.length, 20);
  assert.match(pwd, /[A-Z]/);
  assert.match(pwd, /[a-z]/);
  assert.match(pwd, /[0-9]/);

  const whmcsMatch = extractAffiliateIdFromHtml(
    '<input type="text" value="https://bwh81.net/aff.php?aff=74829" readonly />'
  );
  assert.equal(whmcsMatch.found, true);
  assert.equal(whmcsMatch.affParam, "aff");
  assert.equal(whmcsMatch.affId, "74829");

  const hostbillMatch = extractAffiliateIdFromHtml(
    '<a href="https://clients.zgovps.com/index.php?cmd=cart&amp;affid=512">Referral</a>'
  );
  assert.equal(hostbillMatch.found, true);
  assert.equal(hostbillMatch.affParam, "affid");
  assert.equal(hostbillMatch.affId, "512");

  const noneMatch = extractAffiliateIdFromHtml("<html><body>No referral active</body></html>");
  assert.equal(noneMatch.found, false);

  const targets = buildAffiliateTargets();
  assert.ok(targets.length >= 121);
  assert.equal(targets[0].rank, 1);
  assert.ok(targets[0].priorityScore >= targets[targets.length - 1].priorityScore);

  const bwhTarget = targets.find((t) => t.providerId === "bwh");
  assert.ok(bwhTarget);
  assert.equal(bwhTarget.panelType, "whmcs");
  assert.match(bwhTarget.affiliatePortalUrl, /affiliates\.php/);

  const zgoTarget = targets.find((t) => t.providerId === "zgovps");
  assert.ok(zgoTarget);
  assert.equal(zgoTarget.panelType, "hostbill");
  assert.match(zgoTarget.affiliatePortalUrl, /cmd=affiliates/);

  const tempDir = mkdtempSync(join(tmpdir(), "radar-aff-set-"));
  try {
    const jsonCatalog = join(tempDir, "affiliate-overrides.json");
    await updateAffiliateCatalogEntry({
      catalogFile: jsonCatalog,
      providerId: "bwh",
      affId: "88990",
      affParam: "aff",
      promoCode: "BWHCGLUKKB"
    });
    const savedOverrides = JSON.parse(readFileSync(jsonCatalog, "utf8"));
    assert.equal(savedOverrides.bwh.affId, "88990");

    const jsCatalog = join(tempDir, "affiliates-catalog.js");
    writeFileSync(
      jsCatalog,
      'export const AFFILIATE_PROFILES = {\n  "bwh": {\n    "affParam": "aff",\n    "affId": ""\n  }\n};\n',
      "utf8"
    );
    await updateAffiliateCatalogEntry({
      catalogFile: jsCatalog,
      providerId: "bwh",
      affId: "12345"
    });
    const updatedJs = readFileSync(jsCatalog, "utf8");
    assert.match(updatedJs, /"affId": "12345"/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("generate-social-digest renders valid 1200x675 PNG card and compliant X/community copy", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "radar-social-test-"));
  try {
    const inputPath = join(tempDir, "products.json");
    const outDir = join(tempDir, "social");
    writeFileSync(inputPath, JSON.stringify(makeSamplePayload(), null, 2), "utf8");

    let photoRequest = null;
    const mockFetch = async (url, init) => {
      photoRequest = { url, headers: init.headers, bodyLength: init.body.length };
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true };
        }
      };
    };

    const result = await generateSocialDigest({
      inputPath,
      outDir,
      siteOrigin: "https://vpsld.com",
      pushTg: true,
      botToken: "test-bot-token",
      adminChatId: "999888",
      fetchImpl: mockFetch
    });

    const pngBuf = readFileSync(result.pngPath);
    // PNG 8-byte magic header: 89 50 4E 47 0D 0A 1A 0A
    assert.deepEqual(
      Array.from(pngBuf.subarray(0, 8)),
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
    );
    assert.equal(pngBuf.toString("ascii", 12, 16), "IHDR");
    assert.equal(pngBuf.readUInt32BE(16), 1200);
    assert.equal(pngBuf.readUInt32BE(20), 675);

    // Deterministic rendering check
    const secondPng = renderBattleCardPng(result.digest.stats);
    assert.ok(pngBuf.equals(secondPng));

    const digestJson = JSON.parse(readFileSync(result.jsonPath, "utf8"));
    assert.match(digestJson.xPostZh, /#VPS #CloudServer #CN2GIA #Homelab/);
    assert.match(digestJson.xPostEn, /#VPS #CloudServer #CN2GIA #Homelab/);
    assert.ok(estimateXWeightedLength(digestJson.xPostZh) <= 280);
    assert.ok(estimateXWeightedLength(digestJson.xPostEn) <= 280);
    assert.match(digestJson.communityBrief, /【VPS雷达 · 今日云服务器现货早报】/);
    assert.doesNotMatch(
      `${digestJson.xPostZh}\n${digestJson.xPostEn}\n${digestJson.communityBrief}`,
      /翻墙|科学上网|梯子|机场|v2ray|shadowsocks|\bvpn\b/i
    );

    const digestMd = readFileSync(result.mdPath, "utf8");
    assert.match(digestMd, /X \(Twitter\) 中文战报/);
    assert.equal(result.telegramSent, true);
    assert.ok(photoRequest);
    assert.match(photoRequest.url, /\/sendPhoto$/);
    assert.match(photoRequest.headers["content-type"], /^multipart\/form-data; boundary=/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("createStaticServer forwards /go/bwh, POST /api/v1/submissions, POST /api/v1/tg/webhook and serves SEO static prefixes safely", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "radar-static-test-"));
  let spyServer = null;
  let defaultServer = null;
  try {
    mkdirSync(join(tempRoot, "vps/bwh"), { recursive: true });
    mkdirSync(join(tempRoot, "data/community"), { recursive: true });
    mkdirSync(join(tempRoot, "data/v2"), { recursive: true });
    writeFileSync(join(tempRoot, "index.html"), "<!doctype html><title>root</title>");
    writeFileSync(join(tempRoot, "llms.txt"), "# ResNode Radar LLMs");
    writeFileSync(join(tempRoot, "vps/bwh/index.html"), "<h1>BWH SEO Page</h1>");
    writeFileSync(join(tempRoot, "googlebcb7d0ac881b0b80.html"), "google-site-verification: googlebcb7d0ac881b0b80.html");
    writeFileSync(join(tempRoot, "data/community/approved.json"), '{"items":[]}');
    writeFileSync(join(tempRoot, "data/v2/journal.json"), '{"secret":"blocked"}');
    writeFileSync(join(tempRoot, ".env"), "TG_BOT_TOKEN=secret");

    const forwarded = [];
    spyServer = createStaticServer(tempRoot, {
      statsDbPath: join(tempRoot, "data/visits.sqlite"),
      apiHandler: async (req, res) => {
        forwarded.push({ method: req.method, url: req.url });
        if (req.url.startsWith("/go/bwh")) {
          res.writeHead(302, { location: "https://bwh81.net/?aff=test" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
      }
    });

    await new Promise((resolveListen) => spyServer.listen(0, "127.0.0.1", resolveListen));
    const spyPort = spyServer.address().port;
    const base = `http://127.0.0.1:${spyPort}`;

    const goRes = await fetch(`${base}/go/bwh?src=tg`, { redirect: "manual" });
    assert.equal(goRes.status, 302);
    assert.equal(goRes.headers.get("location"), "https://bwh81.net/?aff=test");

    const subRes = await fetch(`${base}/api/v1/submissions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "promo" })
    });
    assert.equal(subRes.status, 200);

    const webhookRes = await fetch(`${base}/api/v1/tg/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ update_id: 1 })
    });
    assert.equal(webhookRes.status, 200);

    assert.deepEqual(forwarded, [
      { method: "GET", url: "/go/bwh?src=tg" },
      { method: "POST", url: "/api/v1/submissions" },
      { method: "POST", url: "/api/v1/tg/webhook" }
    ]);

    // Static allowlist checks
    const llmsRes = await fetch(`${base}/llms.txt`);
    assert.equal(llmsRes.status, 200);
    assert.match(await llmsRes.text(), /ResNode Radar LLMs/);

    const vpsSeoRes = await fetch(`${base}/vps/bwh/`);
    assert.equal(vpsSeoRes.status, 200);
    assert.match(await vpsSeoRes.text(), /BWH SEO Page/);

    const googleVerifyRes = await fetch(`${base}/googlebcb7d0ac881b0b80.html`);
    assert.equal(googleVerifyRes.status, 200);
    assert.match(await googleVerifyRes.text(), /google-site-verification:/);

    const communityRes = await fetch(`${base}/data/community/approved.json`);
    assert.equal(communityRes.status, 200);

    // Security block checks (dotfiles, sqlite, v2 journal)
    assert.equal((await fetch(`${base}/.env`)).status, 403);
    assert.equal((await fetch(`${base}/data/visits.sqlite`)).status, 403);
    assert.equal((await fetch(`${base}/data/v2/journal.json`)).status, 403);

    // Also verify default createRadarApiHandler wiring receives /go/bwh (never blocked by static 403 Forbidden)
    defaultServer = createStaticServer(tempRoot, {
      statsDbPath: join(tempRoot, "data/visits-default.sqlite")
    });
    await new Promise((resolveListen) => defaultServer.listen(0, "127.0.0.1", resolveListen));
    const defaultPort = defaultServer.address().port;
    const defaultGoRes = await fetch(`http://127.0.0.1:${defaultPort}/go/bwh?src=tg`, {
      redirect: "manual"
    });
    assert.notEqual(defaultGoRes.status, 403);
  } finally {
    if (spyServer) {
      let closeThis = null;
      let closeArgCount = -1;
      await new Promise((r) =>
        spyServer.close(function onClose() {
          closeThis = this;
          closeArgCount = arguments.length;
          r();
        })
      );
      assert.equal(closeThis, spyServer);
      assert.equal(closeArgCount, 0);
    }
    if (defaultServer) await new Promise((r) => defaultServer.close(() => r()));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("public daily digest, /hot, /promo, and new_chat_members welcome format cleanly with /go links", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "radar-tg-plus-"));
  try {
    const payload = makeSamplePayload("2026-11-28T02:00:00.000Z"); // 10:00 Beijing time
    const pubCard = formatTelegramPublicDailyDigest(payload, { siteOrigin: "https://vpsld.com" });
    assert.match(pubCard.text, /每日全网现货与真家宽大盘早报/);
    assert.match(pubCard.text, /BWHCGLUKKB/);
    assert.match(pubCard.text, /TS-CBP205DQJE/);
    assert.equal(pubCard.reply_markup.inline_keyboard.length, 2);

    const productsFile = join(tempDir, "products.json");
    writeFileSync(productsFile, JSON.stringify(payload));

    const hotReply = await handleTelegramUpdate(
      { message: { chat: { id: 12345 }, text: "/hot" } },
      { productsJsonPath: productsFile, sendViaApi: false, siteOrigin: "https://vpsld.com" }
    );
    assert.match(hotReply.text, /最新补货与降价异动精选/);
    assert.match(hotReply.text, /CN2 GIA-E 20G/);
    assert.match(hotReply.text, /US Dual-ISP Starter/);

    const promoReply = await handleTelegramUpdate(
      { message: { chat: { id: 12345 }, text: "/promo" } },
      { productsJsonPath: productsFile, sendViaApi: false, siteOrigin: "https://vpsld.com" }
    );
    assert.match(promoReply.text, /BWHCGLUKKB/);
    assert.match(promoReply.text, /TS-CBP205DQJE/);

    const welcomeReply = await handleTelegramUpdate(
      {
        message: {
          chat: { id: -1005763194223, type: "supergroup" },
          new_chat_members: [{ id: 888, is_bot: false, first_name: "Alice <script>" }]
        }
      },
      {
        sendViaApi: false,
        siteOrigin: "https://vpsld.com",
        allowedWelcomeChatIds: ["-1005763194223"]
      }
    );
    assert.match(welcomeReply.text, /Alice &lt;script&gt;/);
    assert.match(welcomeReply.text, /\/stock bwh/);

    // Use a fixed clock & fixture manifest so this regression test never rots after production QR expiry
    const fixtureQrDir = join(tempDir, "fixture-qrs");
    mkdirSync(fixtureQrDir, { recursive: true });
    const fixtureManifestGroups = {};
    const { createHash } = await import("node:crypto");
    const samplePng = renderBattleCardPng({
      date: "2026-11-29",
      totalSkus: 10,
      availableSkus: 5,
      residentialAvailable: 2,
      cnOptAvailable: 2,
      restocks24h: 1,
      priceDrops24h: 0,
      signals24h: 1,
      lowestResidentialCny: 20,
      lowestCnOptCny: 25,
      regionalBreakdown: [{ region: "US", count: 5 }],
      topHighlights: []
    });
    for (let i = 1; i <= 9; i += 1) {
      // Vary one trailing text chunk byte outside IHDR/IDAT? Better: vary regional count to make 9 distinct valid PNGs
      const distinctPng = renderBattleCardPng({
        date: `2026-11-2${i % 9}`,
        totalSkus: 10 + i,
        availableSkus: 5 + i,
        residentialAvailable: 2,
        cnOptAvailable: 2,
        restocks24h: i,
        priceDrops24h: 0,
        signals24h: i,
        lowestResidentialCny: 20,
        lowestCnOptCny: 25,
        regionalBreakdown: [{ region: "US", count: i }],
        topHighlights: []
      });
      const fname = `wechat-group-${i}.png`;
      writeFileSync(join(fixtureQrDir, fname), distinctPng);
      fixtureManifestGroups[String(i)] = {
        file: fname,
        sha256: createHash("sha256").update(distinctPng).digest("hex"),
        exportedAt: "2026-11-28T23:57:00.000Z",
        expiresAt: "2026-12-05T15:59:59.000Z"
      };
    }
    writeFileSync(
      join(fixtureQrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T23:57:00.000Z",
        expiresAt: "2026-12-05T15:59:59.000Z",
        groups: fixtureManifestGroups
      })
    );

    const opsProductsFile = join(tempDir, "ops-products.json");
    writeFileSync(opsProductsFile, JSON.stringify(makeValidOpsSnapshot("2026-11-28T23:50:00.000Z")));

    const opsReport = await runCommunityOpsMaintenance({
      inputPath: opsProductsFile,
      socialOutDir: join(tempDir, "ops-social"),
      qrDir: fixtureQrDir,
      nowMs: Date.parse("2026-11-29T00:00:00.000Z"),
      pushTgDigest: false
    });
    assert.equal(opsReport.ok, true);
    assert.equal(opsReport.wechatQrCount, 1);
    assert.ok(opsReport.activeAffiliates >= 36);
    assert.ok(opsReport.xPostZhWeight <= 280);
    assert.ok(opsReport.xPostEnWeight <= 280);

    // Tampered manifest sha256 MUST fail preflight and gate broadcast
    const tamperedManifest = JSON.parse(readFileSync(join(fixtureQrDir, "wechat-qr-meta.json"), "utf8"));
    tamperedManifest.groups["1"].sha256 = "0".repeat(64);
    writeFileSync(join(fixtureQrDir, "wechat-qr-meta.json"), JSON.stringify(tamperedManifest));
    let tamperedBroadcastCalled = false;
    const tamperedOps = await runCommunityOpsMaintenance({
      rootDir: tempDir,
      inputPath: opsProductsFile,
      socialOutDir: join(tempDir, "tampered-social"),
      qrDir: fixtureQrDir,
      nowMs: Date.parse("2026-11-29T00:00:00.000Z"),
      pushTgDigest: true,
      botToken: "tok",
      channelId: "@vpsld_radar",
      fetchImpl: async () => {
        tamperedBroadcastCalled = true;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(tamperedOps.ok, false);
    assert.equal(tamperedOps.broadcastSkippedReason, "preflight_errors");
    assert.equal(tamperedBroadcastCalled, false);
    assert.ok(tamperedOps.errors.some((e) => e.includes("sha256 mismatch")));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("regression: partial Telegram failure avoids duplicates, 429 is not misreported as sent, /hot marks sold-out/archived safely, X counts ZWJ emoji, and ops script gates broadcast on preflight", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "radar-codex-reg-"));
  try {
    // 1. Partial broadcast failure (group returns 429 on first attempt -> retry must NOT resend admin or channel)
    const stateDir = join(tempDir, "state");
    const payload = makeSamplePayload("2026-11-28T02:00:00.000Z"); // 10:00 Beijing
    const sentLog = [];
    let failGroupOnce = true;
    const mockBroadcastFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      sentLog.push({ chat_id: body.chat_id, text: body.text.slice(0, 30) });
      if (body.chat_id === "-1005763194223" && failGroupOnce) {
        failGroupOnce = false;
        return {
          ok: false,
          status: 429,
          async json() {
            return { ok: false, description: "Too Many Requests", parameters: { retry_after: 2 } };
          }
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, result: { message_id: sentLog.length } };
        }
      };
    };

    await assert.rejects(
      () =>
        broadcastSnapshotEvents(payload, {
          stateDir,
          botToken: "tok",
          channelId: "@vpsld_radar",
          groupId: "-1005763194223",
          adminChatId: "7938269024",
          publicDailyDigest: true,
          fetchImpl: mockBroadcastFetch
        }),
      /retry_after=2s/
    );
    const afterFirstFail = sentLog.length;
    assert.ok(afterFirstFail >= 3);

    // Retry must ONLY send the failed group digest, zero duplicate admin/channel messages
    const retryRes = await broadcastSnapshotEvents(payload, {
      stateDir,
      botToken: "tok",
      channelId: "@vpsld_radar",
      groupId: "-1005763194223",
      adminChatId: "7938269024",
      publicDailyDigest: true,
      fetchImpl: mockBroadcastFetch
    });
    assert.equal(retryRes.dailyBriefSent, false);
    assert.equal(retryRes.sentChannelMessages, 0);
    assert.equal(retryRes.publicDigestSent, true);
    assert.equal(sentLog.length - afterFirstFail, 1);
    assert.equal(sentLog[sentLog.length - 1].chat_id, "-1005763194223");

    // 1b. publicDailyDigest:false must NEVER send daily digest to groupId even when groupId is configured
    const noPubStateDir = join(tempDir, "state-no-pub");
    const noPubCalls = [];
    const noPubRes = await broadcastSnapshotEvents(payload, {
      stateDir: noPubStateDir,
      botToken: "tok",
      channelId: "@vpsld_radar",
      groupId: "-1005763194223",
      publicDailyDigest: false,
      fetchImpl: async (_u, init) => {
        noPubCalls.push(JSON.parse(init.body).chat_id);
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(noPubRes.publicDigestSent, false);
    assert.equal(noPubCalls.includes("-1005763194223"), false);

    // 1c. Process-lifetime lock: an in-flight live sender can NEVER have its lock stolen (zero duplicate delivery),
    // while a dead OS PID's stale lock IS cleanly reclaimed.
    const inFlightStateDir = join(tempDir, "state-inflight");
    let releaseInFlightTransport;
    let transportAccepted = false;
    const inFlightDelivered = [];
    const senderAPromise = broadcastSnapshotEvents(payload, {
      stateDir: inFlightStateDir,
      botToken: "tok",
      adminChatId: "7938269024",
      lockTimeoutMs: 1000,
      fetchImpl: async (_u, init) => {
        inFlightDelivered.push(JSON.parse(init.body).chat_id);
        transportAccepted = true;
        await new Promise((r) => {
          releaseInFlightTransport = r;
        });
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    while (!transportAccepted) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // Contender B must wait/timeout rather than stealing live sender A's in-flight lock
    await assert.rejects(
      () =>
        broadcastSnapshotEvents(payload, {
          stateDir: inFlightStateDir,
          botToken: "tok",
          adminChatId: "7938269024",
          lockTimeoutMs: 120,
          fetchImpl: async (_u, init) => {
            inFlightDelivered.push(JSON.parse(init.body).chat_id);
            return { ok: true, status: 200, async json() { return { ok: true }; } };
          }
        }),
      /Timed out waiting for exclusive state lock/
    );
    releaseInFlightTransport();
    await senderAPromise;
    assert.equal(inFlightDelivered.length, 1);

    // Dead PID lock reclamation succeeds atomically inside SQLite, and legacy directory locks never trigger EPERM
    const deadLockDir = join(tempDir, "dead-lock-test");
    mkdirSync(deadLockDir, { recursive: true });
    const { DatabaseSync } = await import("node:sqlite");
    const seedDb = new DatabaseSync(join(deadLockDir, ".state-locks.sqlite"));
    seedDb.exec(`
      CREATE TABLE IF NOT EXISTS state_locks (
        name TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        token TEXT NOT NULL,
        acquired_at INTEGER NOT NULL
      );
    `);
    seedDb
      .prepare("INSERT OR REPLACE INTO state_locks (name, pid, token, acquired_at) VALUES (?, ?, ?, ?)")
      .run(".dead.lock", 99999999, "dead-owner", Date.now() - 60_000);
    seedDb.close();
    const reclaimedLock = await acquireStateLock(deadLockDir, { lockName: ".dead.lock", timeoutMs: 1000 });
    assert.equal(reclaimedLock.isOwned(), true);
    reclaimedLock.release();

    // If release() encounters an external SQLite write lock, it throws without marking released,
    // and a subsequent release() after the external writer exits succeeds and unblocks waiters.
    const busyLock = await acquireStateLock(deadLockDir, { lockName: ".busy-rel.lock", timeoutMs: 1000 });
    const blockerDb = new DatabaseSync(join(deadLockDir, ".state-locks.sqlite"));
    blockerDb.exec("BEGIN IMMEDIATE");
    assert.throws(
      () => busyLock.release({ busyTimeoutMs: 50, maxAttempts: 2 }),
      /Failed to release exclusive state lock/
    );
    assert.equal(busyLock.isOwned(), true);
    blockerDb.exec("ROLLBACK");
    blockerDb.close();
    busyLock.release();
    assert.equal(busyLock.isOwned(), false);
    const afterRetryLock = await acquireStateLock(deadLockDir, { lockName: ".busy-rel.lock", timeoutMs: 1000 });
    assert.equal(afterRetryLock.isOwned(), true);
    afterRetryLock.release();

    // End-to-end broadcastSnapshotEvents() blocked-release recovery:
    // Exhaust default release() retries against a real child process holding a SQLite write tx,
    // then verify deferred cleanup unblocks subsequent broadcasts with zero timeouts or duplicates.
    const blockedBroadcastDir = join(tempDir, "blocked-broadcast-release");
    let blockedBroadcastCalls = 0;
    let blockerChild = null;
    try {
      await assert.rejects(
        () =>
          broadcastSnapshotEvents(payload, {
            stateDir: blockedBroadcastDir,
            botToken: "tok",
            adminChatId: "7938269024",
            lockTimeoutMs: 1000,
            fetchImpl: async () => {
              blockedBroadcastCalls += 1;
              // Start a separate OS process that holds a write lock on .state-locks.sqlite until
              // the parent observes the release() rejection and explicitly signals release over IPC.
              const dbFile = join(blockedBroadcastDir, ".state-locks.sqlite");
              await new Promise((resolveReady, rejectReady) => {
                blockerChild = spawn(
                  process.execPath,
                  [
                    "-e",
                    `import { DatabaseSync } from "node:sqlite";
                     const db = new DatabaseSync(process.argv[1]);
                     db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
                     const cleanup = () => {
                       try { db.exec("ROLLBACK"); } catch {}
                       try { db.close(); } catch {}
                       process.exit(0);
                     };
                     process.on("message", (msg) => { if (msg === "release") cleanup(); });
                     process.on("disconnect", cleanup);
                     setTimeout(cleanup, 30000).unref?.();
                     process.send("locked");`,
                    dbFile
                  ],
                  { stdio: ["ignore", "pipe", "pipe", "ipc"] }
                );
                blockerChild.once("error", rejectReady);
                blockerChild.once("message", (msg) => {
                  if (msg === "locked") resolveReady();
                });
              });
              return { ok: true, status: 200, async json() { return { ok: true }; } };
            }
          }),
        /Failed to release exclusive state lock/
      );
      if (blockerChild) {
        const exited = new Promise((res) => blockerChild.once("exit", res));
        blockerChild.send("release");
        await exited;
        blockerChild = null;
      }
      // Two subsequent broadcasts must succeed cleanly with zero timeouts and zero duplicates
      for (let i = 0; i < 2; i += 1) {
        const res = await broadcastSnapshotEvents(payload, {
          stateDir: blockedBroadcastDir,
          botToken: "tok",
          adminChatId: "7938269024",
          lockTimeoutMs: 1000,
          fetchImpl: async () => {
            blockedBroadcastCalls += 1;
            return { ok: true, status: 200, async json() { return { ok: true }; } };
          }
        });
        assert.equal(res.dailyBriefSent, false);
      }
      assert.equal(blockedBroadcastCalls, 1);
    } finally {
      blockerChild?.kill("SIGKILL");
    }

    const legacyDirLock = join(deadLockDir, ".legacy.lock");
    mkdirSync(legacyDirLock, { recursive: true });
    const reclaimedLegacy = await acquireStateLock(deadLockDir, { lockName: ".legacy.lock", timeoutMs: 1000 });
    assert.equal(reclaimedLegacy.isOwned(), true);
    reclaimedLegacy.release();

    // 1d. Malformed HTTP 200 (missing ok:true) must throw instead of silently recording delivery
    await assert.rejects(
      () =>
        broadcastSnapshotEvents(payload, {
          stateDir: join(tempDir, "state-malformed"),
          botToken: "tok",
          adminChatId: "7938269024",
          fetchImpl: async () => ({ ok: true, status: 200, async json() { return { unexpected: 1 }; } })
        }),
      /Malformed Telegram JSON response/
    );

    // 2. Telegram bot webhook: /hot prioritizes orderUrl checkout, distinguishes unknown vs unavailable, blocks evil URLs, and verifies ok:true
    const productsFile = join(tempDir, "products-hot.json");
    const hotPayload = makeSamplePayload("2026-11-28T02:00:00.000Z");
    hotPayload.products[0].orderUrl = "https://lisahost.com/cart.php?a=add&pid=87";
    hotPayload.products[0].sourceUrl = "https://lisahost.com/api/catalog.json";
    hotPayload.products[1].status = "unavailable"; // Sold out
    hotPayload.products.push({
      id: "lisahost:unknown-1",
      providerId: "lisahost",
      provider: "LisaHost",
      name: "US Unknown Plan",
      region: "美国",
      price: "$9.99/mo",
      status: "unknown",
      orderUrl: "https://lisahost.com/cart.php?a=add&pid=99"
    });
    hotPayload.events.push({
      id: "ev-unknown-1",
      type: "restock",
      at: "2026-11-28T01:58:00.000Z",
      productId: "lisahost:unknown-1",
      providerId: "lisahost",
      provider: "LisaHost",
      name: "US Unknown Plan",
      price: "$9.99/mo"
    });
    hotPayload.events.push({
      id: "ev-archived-evil",
      type: "restock",
      at: "2026-11-28T01:59:00.000Z",
      productId: "ghost:deleted-plan",
      providerId: "bwh",
      provider: "BandwagonHost",
      name: "Archived Ghost Plan",
      price: "$9.99/yr",
      orderUrl: "https://evil-phishing.example/steal"
    });
    writeFileSync(productsFile, JSON.stringify(hotPayload));

    const hotReply = await handleTelegramUpdate(
      { message: { chat: { id: 12345 }, text: "/hot" } },
      { productsJsonPath: productsFile, sendViaApi: false, siteOrigin: "https://vpsld.com" }
    );
    assert.match(hotReply.text, /🟢 当前有货/);
    assert.match(hotReply.text, /🔴 当前已售罄/);
    assert.match(hotReply.text, /🟡 状态待核验/);
    assert.match(hotReply.text, /⚪️ 套餐已下架\/归档/);
    assert.doesNotMatch(hotReply.text, /evil-phishing\.example/);
    // Purchase button MUST target validated checkout orderUrl (not JSON API sourceUrl)
    const buyBtnUrl = hotReply.reply_markup.inline_keyboard[0][0].url;
    assert.match(buyBtnUrl, /\/go\/lisahost\?/);
    assert.match(decodeURIComponent(buyBtnUrl), /cart\.php\?a=add&pid=87/);
    assert.doesNotMatch(decodeURIComponent(buyBtnUrl), /catalog\.json/);

    // Malformed HTTP 200 from Telegram sendMessage must NOT report sentViaApi: true
    const malformedBotReply = await handleTelegramUpdate(
      { message: { chat: { id: 12345 }, text: "/promo" } },
      {
        botToken: "tok",
        webhookMode: true,
        sendViaApi: true,
        fetchImpl: async () => ({ ok: true, status: 200, async json() { return {}; } }),
        siteOrigin: "https://vpsld.com"
      }
    );
    assert.equal(malformedBotReply.sentViaApi, undefined);
    assert.equal(malformedBotReply.method, "sendMessage");

    const rateLimitedFetch = async () => ({
      ok: false,
      status: 429,
      async json() {
        return { ok: false, description: "Too Many Requests", parameters: { retry_after: 7 } };
      }
    });
    const cmd429 = await handleTelegramUpdate(
      { message: { chat: { id: 12345 }, text: "/promo" } },
      {
        botToken: "tok",
        webhookMode: true,
        sendViaApi: true,
        fetchImpl: rateLimitedFetch,
        siteOrigin: "https://vpsld.com"
      }
    );
    assert.equal(cmd429.sentViaApi, false);
    assert.equal(cmd429.rateLimited, true);
    assert.equal(cmd429.retryAfter, 7);

    const welcomeForeign = await handleTelegramUpdate(
      {
        message: {
          chat: { id: -100999888777, type: "supergroup" },
          new_chat_members: [{ id: 1, is_bot: false, first_name: "Stranger" }]
        }
      },
      { sendViaApi: false, allowedWelcomeChatIds: ["-1005763194223"] }
    );
    assert.equal(welcomeForeign.ignored, true);

    // Public supergroup configured by @username handle is matched case-insensitively
    const welcomeByHandle = await handleTelegramUpdate(
      {
        message: {
          chat: { id: -100111222333, type: "supergroup", username: "VPSLD_Chat" },
          new_chat_members: [{ id: 2, is_bot: false, first_name: "Bob" }]
        }
      },
      { sendViaApi: false, allowedWelcomeChatIds: ["@vpsld_chat"] }
    );
    assert.match(welcomeByHandle.text, /Bob/);

    // /promo reflects overridden and cleared promo codes consistently across body text & buttons
    const overriddenPromo = await handleTelegramUpdate(
      { message: { chat: { id: 12345 }, text: "/promo" } },
      {
        sendViaApi: false,
        siteOrigin: "https://vpsld.com",
        affiliateOverrides: {
          bwh: { promoCode: "NEWBWH20", promoLabel: "限时8折" },
          lisahost: { promoCode: "" }
        }
      }
    );
    assert.match(overriddenPromo.text, /NEWBWH20/);
    assert.doesNotMatch(overriddenPromo.text, /BWHCGLUKKB/);
    assert.doesNotMatch(overriddenPromo.text, /TS-CBP205DQJE/);
    const promoBtnLabels = overriddenPromo.reply_markup.inline_keyboard.flat().map((b) => b.text).join(" ");
    assert.match(promoBtnLabels, /NEWBWH20/);
    assert.doesNotMatch(promoBtnLabels, /TS-CBP205DQJE/);

    // Unfeatured provider with long name preserves full promo code in button (never slicing into the code)
    const unfeaturedPromo = await handleTelegramUpdate(
      { message: { chat: { id: 12345 }, text: "/promo" } },
      {
        sendViaApi: false,
        siteOrigin: "https://vpsld.com",
        affiliateOverrides: {
          bwh: { promoCode: "" },
          lisahost: { promoCode: "" },
          flawlessnode: { promoCode: "FLAW10", promoLabel: "9折码" },
          residentialvps: { promoCode: "WINTER2026", promoLabel: "冬季码" }
        }
      }
    );
    assert.match(unfeaturedPromo.text, /FLAW10/);
    assert.match(unfeaturedPromo.text, /WINTER2026/);
    assert.doesNotMatch(unfeaturedPromo.text, /当前暂无配置生效中的优惠码/);
    const unfeatBtns = unfeaturedPromo.reply_markup.inline_keyboard.flat().map((b) => b.text).join(" ");
    assert.match(unfeatBtns, /\(WINTER2026\)/);

    // Accepted 50-char promo code stays 100% intact (including closing parenthesis) in button text
    const long50Code = "A".repeat(50);
    const longCodePromo = await handleTelegramUpdate(
      { message: { chat: { id: 12345 }, text: "/promo" } },
      {
        sendViaApi: false,
        siteOrigin: "https://vpsld.com",
        affiliateOverrides: {
          bwh: { promoCode: long50Code, promoLabel: "超长码" },
          lisahost: { promoCode: "" }
        }
      }
    );
    const longCodeBtns = longCodePromo.reply_markup.inline_keyboard.flat().map((b) => b.text).join(" ");
    assert.ok(longCodeBtns.includes(`(${long50Code})`), `Expected full 50-char code in button: ${longCodeBtns}`);

    // Malformed schema v2 compact inventory missing dictVersion MUST fail closed
    const badV2File = join(tempDir, "bad-v2.json");
    writeFileSync(badV2File, JSON.stringify({ schemaVersion: 2, products: [["compact-row"]] }));
    await assert.rejects(
      () =>
        handleTelegramUpdate(
          { message: { chat: { id: 12345 }, text: "/hot" } },
          { productsJsonPath: badV2File, sendViaApi: false }
        ),
      /dictVersion|CompactSnapshot/i
    );

    const welcome429 = await handleTelegramUpdate(
      {
        message: {
          chat: { id: -1005763194223, type: "supergroup" },
          new_chat_members: [{ id: 1, is_bot: false, first_name: "Member" }]
        }
      },
      {
        botToken: "tok",
        webhookMode: true,
        sendViaApi: true,
        allowedWelcomeChatIds: ["-1005763194223"],
        fetchImpl: rateLimitedFetch
      }
    );
    assert.equal(welcome429.sentViaApi, false);
    assert.equal(welcome429.rateLimited, true);

    // 3. Official twitter-text v3 counting: ZWJ emoji = 2, keycap emoji 1️⃣ = 2, NFC composes a+acute (3),
    // uncomposed combining marks add per code point (4), bare domains & URLs = 23 excluding trailing punctuation
    assert.equal(estimateXWeightedLength("👨‍🎤"), 2);
    assert.equal(estimateXWeightedLength("1️⃣"), 2);
    assert.equal(estimateXWeightedLength("…"), 2);
    assert.equal(estimateXWeightedLength("a\u0301\u0302\u0303"), 3);
    assert.equal(estimateXWeightedLength("q\u0301\u0302\u0303"), 4);
    assert.equal(estimateXWeightedLength("https://vpsld.com/path?q=1."), 24);
    assert.equal(estimateXWeightedLength("https://vpsld.com/some/very/long/path?query=12345"), 23);
    assert.equal(estimateXWeightedLength("a.co"), 23);
    assert.equal(estimateXWeightedLength("shop.store"), 23);
    assert.equal(estimateXWeightedLength("shop.xn--p1ai"), 23);
    // RFC 2606 reserved TLD (.invalid) must NOT be shortened to 23
    const reservedPath = "foo.invalid/very/long/non-linkified/path/segment/1234567890";
    assert.equal(estimateXWeightedLength(reservedPath), reservedPath.length);
    assert.equal(estimateXWeightedLength("US VPS a.co b.co c.co"), 7 + 23 + 1 + 23 + 1 + 23);
    assert.equal(estimateXWeightedLength("a.co|b.co|c.co|d.co|e.co"), 23 * 5 + 4);
    assert.equal(estimateXWeightedLength("a.co_ b.co_ c.co_ d.co_"), twitterText.parseTweet("a.co_ b.co_ c.co_ d.co_").weightedLength);
    assert.equal(estimateXWeightedLength(`https://a.co/${"~".repeat(80)}`), twitterText.parseTweet(`https://a.co/${"~".repeat(80)}`).weightedLength);

    for (const [slug, trickyName] of [
      ["pipe", "a.co|b.co|c.co|d.co|e.co"],
      ["underscore", "a.co_ b.co_ c.co_ d.co_"],
      ["tilde", `https://a.co/${"~".repeat(80)}`],
      ["bare", "US VPS alpha.store beta.store gamma.store"],
      ["invalid-unicode", "US\uFEFF VPS\uFFFE Plan\uFFFF Pro"],
      ["long", "超级超长测试套餐名称".repeat(20)]
    ]) {
      const trickyPayload = makeSamplePayload("2026-11-28T02:00:00.000Z");
      trickyPayload.events[0].name = trickyName;
      const trickyFile = join(tempDir, `${slug}-products.json`);
      writeFileSync(trickyFile, JSON.stringify(trickyPayload));
      const trickySocial = await generateSocialDigest({
        inputPath: trickyFile,
        outDir: join(tempDir, `${slug}-social`),
        pushTg: false
      });
      const parsedZh = twitterText.parseTweet(trickySocial.digest.xPostZh);
      const parsedEn = twitterText.parseTweet(trickySocial.digest.xPostEn);
      assert.equal(parsedZh.valid, true, `${slug} Zh tweet must be valid under twitter-text (weight=${parsedZh.weightedLength})`);
      assert.ok(parsedZh.weightedLength <= 280, `${slug} Zh weight ${parsedZh.weightedLength} > 280`);
      assert.equal(parsedEn.valid, true, `${slug} En tweet must be valid under twitter-text (weight=${parsedEn.weightedLength})`);
      assert.ok(parsedEn.weightedLength <= 280, `${slug} En weight ${parsedEn.weightedLength} > 280`);
    }

    // 4. community-ops-maintain audits effective runtime config overrides AND reports missing bot token loudly
    const validOpsFile = join(tempDir, "valid-ops-products.json");
    writeFileSync(validOpsFile, JSON.stringify(makeValidOpsSnapshot("2026-11-28T23:50:00.000Z")));
    let broadcastFetchCalled = false;
    const brokenQrDir = join(tempDir, "broken-qrs");
    mkdirSync(brokenQrDir, { recursive: true });
    const badOps = await runCommunityOpsMaintenance({
      rootDir: tempDir,
      inputPath: validOpsFile,
      socialOutDir: join(tempDir, "bad-social"),
      qrDir: brokenQrDir,
      pushTgDigest: true,
      botToken: "tok",
      channelId: "@vpsld_radar",
      fetchImpl: async () => {
        broadcastFetchCalled = true;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(badOps.ok, false);
    assert.equal(badOps.broadcastSkippedReason, "preflight_errors");
    assert.equal(broadcastFetchCalled, false);

    // Runtime data/community/config.json pointing to a missing QR must fail preflight even if bundled PNGs are valid
    const runtimeRoot = join(tempDir, "runtime-override-root");
    mkdirSync(join(runtimeRoot, "data/community"), { recursive: true });
    writeFileSync(
      join(runtimeRoot, "data/community/config.json"),
      JSON.stringify({ wechatQrUrl: "/data/community/missing-live-qr.png" })
    );
    const runtimeOverrideOps = await runCommunityOpsMaintenance({
      rootDir: runtimeRoot,
      inputPath: validOpsFile,
      socialOutDir: join(tempDir, "rt-social"),
      qrDir: brokenQrDir,
      pushTgDigest: true,
      botToken: "tok",
      channelId: "@vpsld_radar",
      fetchImpl: async () => {
        broadcastFetchCalled = true;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(runtimeOverrideOps.ok, false);
    assert.equal(runtimeOverrideOps.broadcastSkippedReason, "preflight_errors");
    assert.ok(runtimeOverrideOps.errors.some((e) => e.includes("missing-live-qr.png")));
    assert.equal(broadcastFetchCalled, false);

    // Explicit --push-tg-digest with missing botToken or missing destination must fail loudly
    const missingTokenOps = await runCommunityOpsMaintenance({
      rootDir: tempDir,
      inputPath: validOpsFile,
      socialOutDir: join(tempDir, "notok-social"),
      qrDir: brokenQrDir,
      pushTgDigest: true,
      botToken: ""
    });
    assert.equal(missingTokenOps.ok, false);
    assert.equal(missingTokenOps.broadcastSkippedReason, "missing_bot_token");
    assert.ok(missingTokenOps.errors.some((e) => e.includes("Missing TG_BOT_TOKEN")));

    const missingDestOps = await runCommunityOpsMaintenance({
      rootDir: tempDir,
      inputPath: validOpsFile,
      socialOutDir: join(tempDir, "nodest-social"),
      qrDir: brokenQrDir,
      pushTgDigest: true,
      botToken: "tok"
    });
    assert.equal(missingDestOps.ok, false);
    assert.equal(missingDestOps.broadcastSkippedReason, "missing_destination");

    // Truncated header-only PNG (no IDAT/IEND) must be rejected, and single-group override (group 9 only) matches by filename
    const subsetRoot = join(tempDir, "subset-root");
    const subsetQrDir = join(subsetRoot, "apps/web/public/community");
    mkdirSync(subsetQrDir, { recursive: true });
    mkdirSync(join(subsetRoot, "data/community"), { recursive: true });
    const realG9 = renderBattleCardPng({
      date: "2026-11-29",
      totalSkus: 9,
      availableSkus: 9,
      residentialAvailable: 2,
      cnOptAvailable: 2,
      restocks24h: 1,
      priceDrops24h: 0,
      signals24h: 1,
      lowestResidentialCny: 20,
      lowestCnOptCny: 25,
      regionalBreakdown: [{ region: "US", count: 9 }],
      topHighlights: []
    });
    const { createHash } = await import("node:crypto");
    writeFileSync(join(subsetQrDir, "wechat-group-9.png"), realG9);
    writeFileSync(
      join(subsetQrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T23:57:00.000Z",
        expiresAt: "2026-12-05T15:59:59.000Z",
        groups: {
          "1": { file: "wechat-group-1.png", sha256: "a".repeat(64) },
          "9": { file: "wechat-group-9.png", sha256: createHash("sha256").update(realG9).digest("hex") }
        }
      })
    );
    writeFileSync(
      join(subsetRoot, "data/community/config.json"),
      JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-9.png"] })
    );
    const subsetOk = await runCommunityOpsMaintenance({
      rootDir: subsetRoot,
      inputPath: validOpsFile,
      socialOutDir: join(tempDir, "subset-social"),
      qrDir: subsetQrDir,
      nowMs: Date.parse("2026-11-29T00:00:00.000Z"),
      pushTgDigest: false
    });
    assert.equal(subsetOk.ok, true);
    assert.equal(subsetOk.wechatQrCount, 1);

    // Header-only 24-byte PNG stub must fail PNG integrity check even with matching manifest hash
    const headerOnlyPng = realG9.subarray(0, 24);
    writeFileSync(join(subsetQrDir, "wechat-group-9.png"), headerOnlyPng);
    writeFileSync(
      join(subsetQrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T23:57:00.000Z",
        expiresAt: "2026-12-05T15:59:59.000Z",
        groups: {
          "9": { file: "wechat-group-9.png", sha256: createHash("sha256").update(headerOnlyPng).digest("hex") }
        }
      })
    );
    const stubFail = await runCommunityOpsMaintenance({
      rootDir: subsetRoot,
      inputPath: validOpsFile,
      socialOutDir: join(tempDir, "stub-social"),
      qrDir: subsetQrDir,
      nowMs: Date.parse("2026-11-29T00:00:00.000Z"),
      pushTgDigest: false
    });
    assert.equal(stubFail.ok, false);

    // Non-empty IEND chunk payload (1 byte) violates PNG spec and MUST fail validation
    const nonEmptyIend = Buffer.concat([
      realG9.subarray(0, realG9.length - 12),
      Buffer.from([0x00, 0x00, 0x00, 0x01, 0x49, 0x45, 0x4e, 0x44, 0x00, 0x00, 0x00, 0x00, 0x00])
    ]);
    writeFileSync(join(subsetQrDir, "wechat-group-9.png"), nonEmptyIend);
    writeFileSync(
      join(subsetQrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T23:57:00.000Z",
        expiresAt: "2026-12-05T15:59:59.000Z",
        groups: {
          "9": { file: "wechat-group-9.png", sha256: createHash("sha256").update(nonEmptyIend).digest("hex") }
        }
      })
    );
    const badIendFail = await runCommunityOpsMaintenance({
      rootDir: subsetRoot,
      inputPath: validOpsFile,
      socialOutDir: join(tempDir, "badiend-social"),
      qrDir: subsetQrDir,
      nowMs: Date.parse("2026-11-29T00:00:00.000Z"),
      pushTgDigest: false
    });
    assert.equal(badIendFail.ok, false);
    assert.ok(badIendFail.errors.some((e) => e.includes("non_empty_iend")));

    // Non-ASCII high-bit chunk type byte (0xC9 = 'I' | 0x80) with valid recomputed CRC MUST fail validation
    const { crc32 } = await import("node:zlib");
    const highBitPng = Buffer.from(realG9);
    const idatOffset = highBitPng.indexOf(Buffer.from("IDAT"));
    assert.ok(idatOffset >= 12);
    const idatLen = highBitPng.readUInt32BE(idatOffset - 4);
    highBitPng[idatOffset] = 0xc9;
    highBitPng.writeUInt32BE(crc32(highBitPng.subarray(idatOffset, idatOffset + 4 + idatLen)) >>> 0, idatOffset + 4 + idatLen);
    writeFileSync(join(subsetQrDir, "wechat-group-9.png"), highBitPng);
    writeFileSync(
      join(subsetQrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T23:57:00.000Z",
        expiresAt: "2026-12-05T15:59:59.000Z",
        groups: {
          "9": { file: "wechat-group-9.png", sha256: createHash("sha256").update(highBitPng).digest("hex") }
        }
      })
    );
    const highBitFail = await runCommunityOpsMaintenance({
      rootDir: subsetRoot,
      inputPath: validOpsFile,
      socialOutDir: join(tempDir, "highbit-social"),
      qrDir: subsetQrDir,
      nowMs: Date.parse("2026-11-29T00:00:00.000Z"),
      pushTgDigest: false
    });
    assert.equal(highBitFail.ok, false);
    assert.ok(highBitFail.errors.some((e) => e.includes("invalid_png_chunk_type")));

    // M11: JSON `null` inventory fails closed immediately in BOTH community-ops-maintain AND generateSocialDigest
    // without falling back to a second disk read of default data/products.json!
    const nullProductsFile = join(tempDir, "null-products.json");
    writeFileSync(nullProductsFile, "null\n", "utf8");
    const nullSocialOut = join(tempDir, "null-ops-social");
    await assert.rejects(
      runCommunityOpsMaintenance({
        rootDir: subsetRoot,
        inputPath: nullProductsFile,
        socialOutDir: nullSocialOut,
        qrDir: subsetQrDir,
        nowMs: Date.parse("2026-11-29T00:00:00.000Z"),
        pushTgDigest: false
      }),
      /expected a non-null JSON object/i
    );
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(nullSocialOut, "digest.json")), false);

    // Explicit `payload: null` (or non-object) in generateSocialDigest MUST NOT fall back to reading valid inputPath!
    const explicitNullOut = join(tempDir, "explicit-null-social");
    await assert.rejects(
      generateSocialDigest({
        payload: null,
        inputPath: productsFile,
        outDir: explicitNullOut,
        pushTg: false
      }),
      /expected a non-null object/i
    );
    assert.equal(existsSync(join(explicitNullOut, "digest.json")), false);

    await assert.rejects(
      generateSocialDigest({
        payload: [],
        inputPath: productsFile,
        outDir: explicitNullOut,
        pushTg: false
      }),
      /expected a non-null object/i
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("H2 v3 re-audit: kernel-atomic SQLite file_locks passes 6-worker x 80-round dead-holder stress test (0 overlaps), 80/80 same-process async saves, and sync/async + exit-hook safety", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "radar-h2-sqlite-stress-"));
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const helperFileUrl = `file://${resolve(repoRoot, "scripts/affiliate-helper.mjs")}`;
  try {
    const lockTarget = join(tempDir, "shared-vault.json");
    const sqliteDbPath = `${lockTarget}.sqlite`;
    const eventLog = join(tempDir, "events.log");

    // 1) 6 contending child processes x 80 rounds (480 critical-section entries) WITH SQLite dead-holder seeding & randomized delays
    const workerScript = `
      import { appendFileSync } from "node:fs";
      import { withFileLock } from ${JSON.stringify(helperFileUrl)};
      const target = process.argv[1];
      const logFile = process.argv[2];
      const id = process.argv[3];
      const delayMs = Number(process.argv[4]) || 0;
      await withFileLock(target, async () => {
        appendFileSync(logFile, \`ENTER \${id}\\n\`);
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        appendFileSync(logFile, \`EXIT \${id}\\n\`);
      }, { timeoutMs: 15000 });
    `;

    // Initialize canonical path via a quick lock cycle so we know the exact canonical lock_key
    const initRelease = await acquireFileLock(lockTarget, { timeoutMs: 5000 });
    initRelease();
    const { realpathSync } = await import("node:fs");
    const canonicalTarget = join(realpathSync(tempDir), "shared-vault.json");

    // Pre-generate 80 genuinely dead PIDs once? Better: seed dead PIDs (reusing a confirmed dead PID per batch)
    const deadChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = deadChild.pid;
    assert.ok(Number.isInteger(deadPid) && deadPid > 0);

    const rounds = 80;
    const workersPerRound = 6;
    let totalEntries = 0;
    let overlaps = 0;

    for (let round = 0; round < rounds; round += 1) {
      // Seed a dead-holder row directly into SQLite file_locks before each round
      const seedDb = new DatabaseSync(sqliteDbPath);
      seedDb.exec("PRAGMA busy_timeout = 5000;");
      seedDb
        .prepare(
          "INSERT OR REPLACE INTO file_locks (lock_key, pid, token, acquired_at) VALUES (?, ?, ?, ?)"
        )
        .run(canonicalTarget, deadPid, `dead-holder-round-${round}`, Date.now() - 60_000);
      seedDb.close();

      writeFileSync(eventLog, "", "utf8");
      const children = Array.from({ length: workersPerRound }, (_, idx) => {
        const delayMs = (round * 7 + idx * 3) % 5; // 0..4ms randomized critical-section duration
        return spawn(
          process.execPath,
          ["--input-type=module", "-e", workerScript, lockTarget, eventLog, `r${round}-w${idx}`, String(delayMs)],
          { stdio: ["ignore", "pipe", "pipe"] }
        );
      });
      const exitResults = await Promise.all(
        children.map(
          (child) =>
            new Promise((resolveExit) => {
              let stderr = "";
              child.stderr.on("data", (chunk) => {
                stderr += chunk;
              });
              child.on("exit", (code) => resolveExit({ code, stderr }));
            })
        )
      );
      for (const r of exitResults) {
        assert.equal(r.code, 0, `Worker failed in round ${round}: ${r.stderr}`);
      }
      const lines = readFileSync(eventLog, "utf8").trim().split("\n").filter(Boolean);
      let active = 0;
      for (const line of lines) {
        if (line.startsWith("ENTER ")) {
          active += 1;
          totalEntries += 1;
          if (active > 1) overlaps += 1;
        } else if (line.startsWith("EXIT ")) {
          active -= 1;
        }
      }
      assert.equal(active, 0);
    }

    assert.equal(totalEntries, rounds * workersPerRound);
    assert.equal(overlaps, 0, "6x80 SQLite lock contention MUST produce 0 overlapping entries");

    // Verify zero .reclaim files and zero leftover .lock files after release, and file_locks table is clean
    const filesInDir = readdirSync(tempDir);
    assert.equal(
      filesInDir.some((f) => f.includes(".reclaim") || f.endsWith(".lock")),
      false,
      `Unexpected legacy/reclaim lock files: ${filesInDir.join(", ")}`
    );
    const checkDb = new DatabaseSync(sqliteDbPath);
    const remainingRows = checkDb.prepare("SELECT * FROM file_locks").all();
    checkDb.close();
    assert.equal(remainingRows.length, 0);

    // 2) Same-process sync <-> async mutual exclusion + orphaned same-PID row reclamation + exit cleanup hook
    const orphanDb = new DatabaseSync(sqliteDbPath);
    orphanDb
      .prepare(
        "INSERT OR REPLACE INTO file_locks (lock_key, pid, token, acquired_at) VALUES (?, ?, ?, ?)"
      )
      .run(canonicalTarget, process.pid, "orphaned-token-not-in-active-set", Date.now() - 10_000);
    orphanDb.close();
    const relOrphan = await acquireFileLock(lockTarget, { timeoutMs: 1000 });
    // H2 v4: While SQLite async lock is held, <lockPath> MUST exist on disk and reject legacy openSync("wx") with EEXIST
    const heldLegacyLockPath = `${canonicalTarget}.lock`;
    assert.equal(existsSync(heldLegacyLockPath), true);
    const heldLegacyMeta = JSON.parse(readFileSync(heldLegacyLockPath, "utf8"));
    assert.equal(heldLegacyMeta.pid, process.pid);
    assert.equal(typeof heldLegacyMeta.token, "string");
    assert.ok(Number.isFinite(heldLegacyMeta.acquiredAt));
    assert.throws(
      () => {
        const fd = openSync(heldLegacyLockPath, "wx");
        closeSync(fd);
      },
      (err) => err?.code === "EEXIST"
    );
    // While async holds the lock, sync MUST NOT steal it
    assert.throws(
      () => acquireFileLockSync(lockTarget, { timeoutMs: 120 }),
      /Timed out waiting for exclusive file lock/
    );
    relOrphan();
    assert.equal(existsSync(heldLegacyLockPath), false);

    const relSync = acquireFileLockSync(lockTarget, { timeoutMs: 1000 });
    assert.equal(existsSync(heldLegacyLockPath), true);
    assert.throws(
      () => {
        const fd = openSync(heldLegacyLockPath, "wx");
        closeSync(fd);
      },
      (err) => err?.code === "EEXIST"
    );
    await assert.rejects(
      acquireFileLock(lockTarget, { timeoutMs: 120 }),
      /Timed out waiting for exclusive file lock/
    );
    relSync();
    assert.equal(existsSync(heldLegacyLockPath), false);

    // Dead-PID SQLite row + dead-PID JSON legacy .lock (simulating SIGKILL) both reclaim cleanly
    const crashSeedDb = new DatabaseSync(sqliteDbPath);
    crashSeedDb
      .prepare(
        "INSERT OR REPLACE INTO file_locks (lock_key, pid, token, acquired_at) VALUES (?, ?, ?, ?)"
      )
      .run(canonicalTarget, deadPid, "sigkilled-holder", Date.now());
    crashSeedDb.close();
    writeFileSync(
      heldLegacyLockPath,
      `${JSON.stringify({ pid: deadPid, token: "sigkilled-holder", acquiredAt: Date.now() })}\n`,
      "utf8"
    );
    const relReclaimedJson = await acquireFileLock(lockTarget, { timeoutMs: 1000 });
    assert.equal(existsSync(heldLegacyLockPath), true);
    assert.equal(JSON.parse(readFileSync(heldLegacyLockPath, "utf8")).pid, process.pid);
    relReclaimedJson();
    assert.equal(existsSync(heldLegacyLockPath), false);

    // Child acquires lock and exits normally WITHOUT calling release() -> process.once("exit") hook cleans BOTH .lock and SQLite row!
    const exitHookChild = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { acquireFileLock } from ${JSON.stringify(helperFileUrl)};
         await acquireFileLock(process.argv[1], { timeoutMs: 5000 });
         // Intentionally exit without calling release() to test exit cleanup hook`,
        lockTarget
      ],
      { encoding: "utf8" }
    );
    assert.equal(exitHookChild.status, 0, exitHookChild.stderr);
    assert.equal(existsSync(heldLegacyLockPath), false, "Exit hook must unlink held .lock file");
    const afterExitDb = new DatabaseSync(sqliteDbPath);
    assert.equal(afterExitDb.prepare("SELECT * FROM file_locks").all().length, 0);
    afterExitDb.close();

    // 3) 80/80 concurrent same-process async saves via FIFO queue with 0 timeouts & 0 lost writes
    const overrides80 = join(tempDir, "overrides-80.json");
    const saveResults = await Promise.all(
      Array.from({ length: 80 }, (_, idx) =>
        updateAffiliateCatalogEntry({
          catalogFile: overrides80,
          providerId: `prov-${String(idx).padStart(2, "0")}`,
          affId: String(10_000 + idx),
          affParam: "aff"
        })
      )
    );
    assert.equal(saveResults.length, 80);
    const persisted80 = JSON.parse(readFileSync(overrides80, "utf8"));
    assert.equal(Object.keys(persisted80).length, 80);
    for (let idx = 0; idx < 80; idx += 1) {
      assert.equal(persisted80[`prov-${String(idx).padStart(2, "0")}`].affId, String(10_000 + idx));
    }

    // 4) H2 v4 regression: mixed SQLite writers + legacy O_CREAT|O_EXCL .lock writers contending on the same catalog
    // MUST maintain strict mutual exclusion for the entire critical section (0 overlaps, 0 lost updates, 0 .reclaim files)
    const mixedDir = join(tempDir, "mixed-sqlite-legacy");
    mkdirSync(mixedDir, { recursive: true });
    const mixedCatalog = join(mixedDir, "affiliate-overrides.json");
    const mixedEventLog = join(mixedDir, "mixed-events.log");
    writeFileSync(mixedCatalog, "{}\n", "utf8");
    writeFileSync(mixedEventLog, "", "utf8");

    const updatesPerWorker = 12;
    const sqliteWorkers = 3;
    const legacyWorkers = 3;

    const sqliteMixedScript = `
      import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
      import { withFileLock } from ${JSON.stringify(helperFileUrl)};
      const catalog = process.argv[1];
      const logFile = process.argv[2];
      const workerId = process.argv[3];
      const count = Number(process.argv[4]);
      for (let i = 0; i < count; i += 1) {
        const key = \`sqlite-\${workerId}-\${i}\`;
        await withFileLock(catalog, async () => {
          appendFileSync(logFile, \`ENTER \${key}\\n\`);
          const doc = JSON.parse(readFileSync(catalog, "utf8"));
          await new Promise((r) => setTimeout(r, (i % 3) + 1));
          doc[key] = { affId: \`s-\${workerId}-\${i}\`, affParam: "aff" };
          const tmp = \`\${catalog}.\${process.pid}.\${i}.tmp\`;
          writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\\n", "utf8");
          renameSync(tmp, catalog);
          appendFileSync(logFile, \`EXIT \${key}\\n\`);
        }, { timeoutMs: 20000 });
      }
    `;

    const legacyMixedScript = `
      import { appendFileSync, closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
      const catalog = process.argv[1];
      const lockPath = \`\${catalog}.lock\`;
      const logFile = process.argv[2];
      const workerId = process.argv[3];
      const count = Number(process.argv[4]);
      async function acquireLegacy(deadline) {
        while (true) {
          try {
            const fd = openSync(lockPath, "wx", 0o600);
            try {
              writeFileSync(fd, \`\${process.pid}\\n\${Date.now()}\\n\`, "utf8");
            } finally {
              closeSync(fd);
            }
            return () => unlinkSync(lockPath);
          } catch (err) {
            if (err?.code !== "EEXIST") throw err;
            if (Date.now() >= deadline) throw new Error("Legacy writer timed out waiting for .lock");
            await new Promise((r) => setTimeout(r, 3));
          }
        }
      }
      for (let i = 0; i < count; i += 1) {
        const key = \`legacy-\${workerId}-\${i}\`;
        const release = await acquireLegacy(Date.now() + 20000);
        try {
          appendFileSync(logFile, \`ENTER \${key}\\n\`);
          const doc = JSON.parse(readFileSync(catalog, "utf8"));
          await new Promise((r) => setTimeout(r, (i % 3) + 1));
          doc[key] = { affId: \`l-\${workerId}-\${i}\`, affParam: "aff" };
          const tmp = \`\${catalog}.\${process.pid}.\${i}.tmp\`;
          writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\\n", "utf8");
          renameSync(tmp, catalog);
          appendFileSync(logFile, \`EXIT \${key}\\n\`);
        } finally {
          release();
        }
      }
    `;

    const mixedChildren = [
      ...Array.from({ length: sqliteWorkers }, (_, idx) =>
        spawn(
          process.execPath,
          ["--input-type=module", "-e", sqliteMixedScript, mixedCatalog, mixedEventLog, `w${idx}`, String(updatesPerWorker)],
          { stdio: ["ignore", "pipe", "pipe"] }
        )
      ),
      ...Array.from({ length: legacyWorkers }, (_, idx) =>
        spawn(
          process.execPath,
          ["--input-type=module", "-e", legacyMixedScript, mixedCatalog, mixedEventLog, `w${idx}`, String(updatesPerWorker)],
          { stdio: ["ignore", "pipe", "pipe"] }
        )
      )
    ];

    const mixedExits = await Promise.all(
      mixedChildren.map(
        (child) =>
          new Promise((resolveExit) => {
            let stderr = "";
            child.stderr.on("data", (chunk) => {
              stderr += chunk;
            });
            child.on("exit", (code) => resolveExit({ code, stderr }));
          })
      )
    );
    for (const res of mixedExits) {
      assert.equal(res.code, 0, `Mixed SQLite/legacy worker failed: ${res.stderr}`);
    }

    const mixedLines = readFileSync(mixedEventLog, "utf8").trim().split("\n").filter(Boolean);
    let mixedActive = 0;
    let mixedEntries = 0;
    let mixedOverlaps = 0;
    for (const line of mixedLines) {
      if (line.startsWith("ENTER ")) {
        mixedActive += 1;
        mixedEntries += 1;
        if (mixedActive > 1) mixedOverlaps += 1;
      } else if (line.startsWith("EXIT ")) {
        mixedActive -= 1;
      }
    }
    const expectedMixedTotal = (sqliteWorkers + legacyWorkers) * updatesPerWorker;
    assert.equal(mixedActive, 0);
    assert.equal(mixedEntries, expectedMixedTotal);
    assert.equal(mixedOverlaps, 0, "Mixed SQLite + legacy .lock writers MUST have 0 critical-section overlaps");

    const mixedPersisted = JSON.parse(readFileSync(mixedCatalog, "utf8"));
    assert.equal(
      Object.keys(mixedPersisted).length,
      expectedMixedTotal,
      `Expected all ${expectedMixedTotal} mixed SQLite + legacy updates with 0 lost writes`
    );
    for (let w = 0; w < sqliteWorkers; w += 1) {
      for (let i = 0; i < updatesPerWorker; i += 1) {
        assert.equal(mixedPersisted[`sqlite-w${w}-${i}`]?.affId, `s-w${w}-${i}`);
      }
    }
    for (let w = 0; w < legacyWorkers; w += 1) {
      for (let i = 0; i < updatesPerWorker; i += 1) {
        assert.equal(mixedPersisted[`legacy-w${w}-${i}`]?.affId, `l-w${w}-${i}`);
      }
    }

    const mixedDirFiles = readdirSync(mixedDir);
    assert.equal(
      mixedDirFiles.some((f) => f.includes(".reclaim") || f.endsWith(".lock")),
      false,
      `Unexpected leftover lock/reclaim files in mixed dir: ${mixedDirFiles.join(", ")}`
    );
    const mixedDb = new DatabaseSync(`${mixedCatalog}.sqlite`);
    assert.equal(mixedDb.prepare("SELECT * FROM file_locks").all().length, 0);
    mixedDb.close();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("H3 v3 re-audit: installRegistrationNavGuard intercepts and aborts HTTP 301/302/303/307/308 & multi-hop redirects to untrusted origins in real headless Chrome", async () => {
  // 1) Unit verification of route.fetch({ maxRedirects: 0 }) + abort on 3xx untrusted redirect
  let installedHandler = null;
  const mockPage = {
    mainFrame: () => "main",
    async route(_pattern, handler) {
      installedHandler = handler;
    },
    async unroute() {
      installedHandler = null;
    }
  };
  const cleanupMock = await installRegistrationNavGuard(
    mockPage,
    "bwh",
    "https://bwh81.net/register.php"
  );
  try {
    for (const status of [301, 302, 303, 307, 308]) {
      let abortedWith = null;
      let fulfilled = false;
      let fetchArg = null;
      await installedHandler({
        request: () => ({
          isNavigationRequest: () => true,
          frame: () => "main",
          url: () => "https://bwh81.net/register.php",
          method: () => "GET"
        }),
        async fetch(opts) {
          fetchArg = opts;
          return {
            status: () => status,
            headers: () => ({ location: "https://evil-phish.example/steal" })
          };
        },
        async abort(reason) {
          abortedWith = reason;
        },
        async fulfill() {
          fulfilled = true;
        },
        async fallback() {
          throw new Error("Should not fallback on aborted redirect");
        }
      });
      assert.equal(fetchArg?.maxRedirects, 0, `Status ${status} must fetch with maxRedirects: 0`);
      assert.equal(abortedWith, "blockedbyclient", `Status ${status} to untrusted origin must abort`);
      assert.equal(fulfilled, false, `Status ${status} to untrusted origin must never fulfill`);
    }

    // Finding #3: Trusted 302 in page.route fallback resolves iteratively inside the handler
    // (disposing intermediate 3xx responses and fulfilling ONLY the final verified 200 response).
    const trustedFetchUrls = [];
    let disposed302 = false;
    let fulfilledResponseObj = null;
    const trustedFinal200 = {
      status: () => 200,
      headers: () => ({ "content-type": "text/html" })
    };
    await installedHandler({
      request: () => ({
        isNavigationRequest: () => true,
        frame: () => "main",
        url: () => "https://bwh81.net/start",
        method: () => "GET"
      }),
      async fetch(opts) {
        trustedFetchUrls.push(opts?.url);
        assert.equal(opts?.maxRedirects, 0);
        if (opts?.url === "https://bwh81.net/start") {
          return {
            status: () => 302,
            headers: () => ({ location: "/billing/register.html" }),
            async dispose() {
              disposed302 = true;
            }
          };
        }
        return trustedFinal200;
      },
      async abort() {
        throw new Error("Trusted 302 chain must not abort");
      },
      async fulfill(arg) {
        fulfilledResponseObj = arg?.response;
      },
      async fallback() {
        throw new Error("Should not fallback after fulfilling trusted 302 chain");
      }
    });
    assert.deepEqual(trustedFetchUrls, [
      "https://bwh81.net/start",
      "https://bwh81.net/billing/register.html"
    ]);
    assert.equal(disposed302, true, "Intermediate 302 response must be disposed");
    assert.equal(
      fulfilledResponseObj,
      trustedFinal200,
      "Non-CDP fallback must fulfill ONLY the final verified non-3xx response"
    );

    // Finding #3: 2-hop trusted redirect -> 3rd-hop untrusted redirect aborts with 0 hits to evil!
    const multiHopUrls = [];
    let multiHopAborted = null;
    await installedHandler({
      request: () => ({
        isNavigationRequest: () => true,
        frame: () => "main",
        url: () => "https://bwh81.net/h1",
        method: () => "GET"
      }),
      async fetch(opts) {
        multiHopUrls.push(opts?.url);
        if (opts?.url === "https://bwh81.net/h1") {
          return { status: () => 302, headers: () => ({ location: "/h2" }), async dispose() {} };
        }
        if (opts?.url === "https://bwh81.net/h2") {
          return { status: () => 302, headers: () => ({ location: "/h3" }), async dispose() {} };
        }
        return {
          status: () => 302,
          headers: () => ({ location: "https://evil-phish.example/steal" }),
          async dispose() {}
        };
      },
      async abort(reason) {
        multiHopAborted = reason;
      },
      async fulfill() {
        throw new Error("Untrusted hop 3 must never fulfill");
      }
    });
    assert.equal(multiHopAborted, "blockedbyclient");
    assert.deepEqual(multiHopUrls, [
      "https://bwh81.net/h1",
      "https://bwh81.net/h2",
      "https://bwh81.net/h3"
    ]);

    // Finding #4: Child-frame Document navigation to untrusted origin MUST also abort in page.route fallback!
    let childFrameAborted = null;
    await installedHandler({
      request: () => ({
        isNavigationRequest: () => true,
        frame: () => "child-iframe",
        url: () => "https://evil-phish.example/embed",
        method: () => "GET"
      }),
      async fetch() {
        throw new Error("Untrusted child-frame URL must abort before fetch");
      },
      async abort(reason) {
        childFrameAborted = reason;
      },
      async fulfill() {
        throw new Error("Untrusted child-frame URL must never fulfill");
      }
    });
    assert.equal(childFrameAborted, "blockedbyclient");
  } finally {
    await cleanupMock();
  }

  // 2) Real headless Chrome (playwright-core) end-to-end verification using a local loopback-only HTTPS CONNECT proxy
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const hasLocalChrome = existsSync(macChrome);
  const { chromium } = await import("playwright-core");
  const certDir = mkdtempSync(join(tmpdir(), "radar-h3-chrome-"));
  let browser = null;
  let proxyServer = null;
  let trustedTls = null;
  let evilTls = null;
  try {
    const keyPath = join(certDir, "key.pem");
    const certPath = join(certDir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=bwh81.net"
      ],
      { stdio: "ignore" }
    );
    const tlsOpts = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

    let evilHits = 0;
    const billingNextSubmissions = [];
    const rootNext404Hits = [];
    evilTls = https.createServer(tlsOpts, (_req, res) => {
      evilHits += 1;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<h1>UNTRUSTED PHISH</h1><input name="password" />');
    });
    trustedTls = https.createServer(tlsOpts, (req, res) => {
      const reqHost = String(req.headers.host || "").split(":")[0].toLowerCase();
      if (req.url === "/r301") {
        res.writeHead(301, { Location: "https://evil.example/p301" });
        res.end();
        return;
      }
      if (req.url === "/r302") {
        res.writeHead(302, { Location: "https://evil.example/p302" });
        res.end();
        return;
      }
      if (req.url === "/r303") {
        res.writeHead(303, { Location: "https://evil.example/p303" });
        res.end();
        return;
      }
      if (req.url === "/r307") {
        res.writeHead(307, { Location: "https://evil.example/p307" });
        res.end();
        return;
      }
      if (req.url === "/r308") {
        res.writeHead(308, { Location: "https://evil.example/p308" });
        res.end();
        return;
      }
      if (req.url === "/hop1") {
        res.writeHead(302, { Location: "https://bwh81.net/hop2" });
        res.end();
        return;
      }
      if (req.url === "/hop2") {
        res.writeHead(302, { Location: "https://evil.example/phop2" });
        res.end();
        return;
      }
      if (req.url === "/chain1") {
        res.writeHead(302, { Location: "/chain2" });
        res.end();
        return;
      }
      if (req.url === "/chain2") {
        res.writeHead(302, { Location: "/chain3" });
        res.end();
        return;
      }
      if (req.url === "/chain3") {
        res.writeHead(302, { Location: "https://evil.example/pchain" });
        res.end();
        return;
      }
      if (req.url === "/xchain1") {
        res.writeHead(302, { Location: "https://bandwagonhost.com/xchain2" });
        res.end();
        return;
      }
      if (req.url === "/xchain2") {
        res.writeHead(302, { Location: "https://evil.example/pxchain" });
        res.end();
        return;
      }
      if (req.url === "/refresh-evil") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          Refresh: "0; url=https://evil.example/refresh"
        });
        res.end("<h1>Redirecting...</h1>");
        return;
      }
      if (req.url === "/start") {
        res.writeHead(302, { Location: "/billing/register.html" });
        res.end();
        return;
      }
      if (req.url === "/xorigin-start") {
        res.writeHead(302, { Location: "https://bandwagonhost.com/billing/register.html" });
        res.end();
        return;
      }
      if (req.url === "/billing/register.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          '<h1>TRUSTED BWH BILLING</h1><form method="POST" action="next"><input name="email" /><input name="password" type="password" /><button id="submit-btn" type="submit">Continue</button></form>'
        );
        return;
      }
      if (req.url === "/billing/next") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          billingNextSubmissions.push({ host: reqHost, method: req.method, body });
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end("<h1>BILLING NEXT 200</h1>");
        });
        return;
      }
      if (req.url === "/post-evil-form") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          '<h1>POST EVIL TEST</h1><form method="POST" action="/post-307-evil"><input name="email" value="a@b.com" /><button id="post-evil-btn" type="submit">Submit</button></form>'
        );
        return;
      }
      if (req.url === "/post-307-evil") {
        res.writeHead(307, { Location: "https://evil.example/steal-post" });
        res.end();
        return;
      }
      if (req.url === "/next") {
        rootNext404Hits.push({ host: reqHost, method: req.method });
        res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
        res.end("<h1>404 WRONG BASE URL</h1>");
        return;
      }
      if (req.url === "/trusted-hop") {
        res.writeHead(302, { Location: "/register.php" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<h1>TRUSTED BWH</h1><form><input name="email" /><input name="password" type="password" /></form>');
    });

    await new Promise((r) => evilTls.listen(0, "127.0.0.1", r));
    await new Promise((r) => trustedTls.listen(0, "127.0.0.1", r));

    proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      const host = String(req.url || "").split(":")[0].toLowerCase();
      const targetPort =
        host === "bwh81.net" || host === "bandwagonhost.com"
          ? trustedTls.address().port
          : host === "evil.example"
            ? evilTls.address().port
            : 0;
      if (!targetPort) {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = net.connect(targetPort, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));

    browser = await chromium.launch(
      hasLocalChrome ? { headless: true, executablePath: macChrome } : { headless: true }
    );
    const context = await browser.newContext({
      proxy: { server: `http://127.0.0.1:${proxyServer.address().port}` },
      ignoreHTTPSErrors: true
    });

    // H3 v4 regression: Trusted /start -> 302 /billing/register.html MUST update Chromium's document URL
    // natively to https://bwh81.net/billing/register.html, allow document-bound fill, AND submit relative
    // <form action="next"> to /billing/next (200) instead of /next (404)!
    const okPage = await context.newPage();
    const okCleanup = await installRegistrationNavGuard(okPage, "bwh", "https://bwh81.net/start");
    await okPage.goto("https://bwh81.net/start", { waitUntil: "domcontentloaded" });
    assert.equal(
      okPage.url(),
      "https://bwh81.net/billing/register.html",
      "Trusted 302 redirect must update Chromium's document URL natively"
    );
    assert.equal(await okPage.evaluate(() => window.location.href), "https://bwh81.net/billing/register.html");
    assert.match(await okPage.textContent("h1"), /TRUSTED BWH BILLING/);
    await fillRegistrationFields(okPage, {
      providerId: "bwh",
      registerUrl: "https://bwh81.net/start",
      _navGuardInstalled: true,
      fields: [
        { label: "email", selectors: ['input[name="email"]'], value: "ops+bwh@example.com" },
        { label: "password", selectors: ['input[name="password"]'], value: "TrustedFill!99" }
      ]
    });
    assert.equal(await okPage.inputValue('input[name="password"]'), "TrustedFill!99");
    const [submitResp] = await Promise.all([
      okPage.waitForResponse((res) => res.url() === "https://bwh81.net/billing/next"),
      okPage.click("#submit-btn")
    ]);
    assert.equal(submitResp.status(), 200);
    assert.equal(okPage.url(), "https://bwh81.net/billing/next");
    assert.match(await okPage.textContent("h1"), /BILLING NEXT 200/);
    assert.equal(rootNext404Hits.length, 0, "Relative form action 'next' must NEVER hit stale base /next (404)");
    assert.equal(billingNextSubmissions.length, 1);
    assert.equal(billingNextSubmissions[0].host, "bwh81.net");
    assert.equal(billingNextSubmissions[0].method, "POST");
    assert.match(billingNextSubmissions[0].body, /email=ops%2Bbwh%40example\.com/);
    await okCleanup();
    await okPage.close();

    // Pinned expectedUrl MUST still block redirects even to another origin of the same provider
    const pinnedXoPage = await context.newPage();
    const pinnedXoCleanup = await installRegistrationNavGuard(
      pinnedXoPage,
      "bwh",
      "https://bwh81.net/xorigin-start"
    );
    await assert.rejects(
      pinnedXoPage.goto("https://bwh81.net/xorigin-start", { waitUntil: "domcontentloaded", timeout: 5_000 }),
      /ERR_BLOCKED_BY_CLIENT/
    );
    assert.equal(pinnedXoPage.url(), "about:blank");
    await pinnedXoCleanup();
    await pinnedXoPage.close();

    // Provider-allowlist mode (no pinned expectedUrl): cross-origin trusted redirect updates URL & relative form base,
    // while cross-origin multi-hop to untrusted origin (/xchain1 -> bandwagonhost.com/xchain2 -> evil.example) STILL aborts!
    const xoPage = await context.newPage();
    const xoCleanup = await installRegistrationNavGuard(xoPage, "bwh", null);
    await xoPage.goto("https://bwh81.net/xorigin-start", { waitUntil: "domcontentloaded" });
    assert.equal(xoPage.url(), "https://bandwagonhost.com/billing/register.html");
    const [xoSubmitResp] = await Promise.all([
      xoPage.waitForResponse((res) => res.url() === "https://bandwagonhost.com/billing/next"),
      xoPage.click("#submit-btn")
    ]);
    assert.equal(xoSubmitResp.status(), 200);
    assert.equal(xoPage.url(), "https://bandwagonhost.com/billing/next");
    await xoCleanup();
    await xoPage.close();

    const xoBadPage = await context.newPage();
    const xoBadCleanup = await installRegistrationNavGuard(xoBadPage, "bwh", null);
    await assert.rejects(
      xoBadPage.goto("https://bwh81.net/xchain1", { waitUntil: "domcontentloaded", timeout: 5_000 }),
      /ERR_BLOCKED_BY_CLIENT/
    );
    assert.equal(xoBadPage.url(), "about:blank");
    await xoBadCleanup();
    await xoBadPage.close();

    // Every 301/302/303/307/308, multi-hop trusted->untrusted (same & cross-origin), and Refresh header to untrusted origin MUST ABORT!
    for (const badPath of ["/r301", "/r302", "/r303", "/r307", "/r308", "/hop1", "/chain1", "/refresh-evil"]) {
      const testPage = await context.newPage();
      const cleanup = await installRegistrationNavGuard(testPage, "bwh", "https://bwh81.net/register.php");
      await assert.rejects(
        testPage.goto(`https://bwh81.net${badPath}`, { waitUntil: "domcontentloaded", timeout: 5_000 }),
        /ERR_BLOCKED_BY_CLIENT/
      );
      assert.equal(testPage.url(), "about:blank", `${badPath} must never navigate to untrusted successor`);
      await cleanup();
      await testPage.close();
    }

    // POST form submission that receives a 307 redirect to an untrusted origin MUST abort with 0 hits on evil.example
    const postEvilPage = await context.newPage();
    const postEvilCleanup = await installRegistrationNavGuard(
      postEvilPage,
      "bwh",
      "https://bwh81.net/post-evil-form"
    );
    await postEvilPage.goto("https://bwh81.net/post-evil-form", { waitUntil: "domcontentloaded" });
    await assert.rejects(
      Promise.all([
        postEvilPage.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 5_000 }),
        postEvilPage.click("#post-evil-btn")
      ]),
      /ERR_BLOCKED_BY_CLIENT/
    );
    assert.equal(postEvilPage.url(), "https://bwh81.net/post-evil-form");
    await postEvilCleanup();
    await postEvilPage.close();

    assert.equal(evilHits, 0, "Untrusted origin MUST NEVER receive any HTTP request after 3xx/Refresh/POST-307 abort");
  } finally {
    if (browser) await browser.close();
    if (proxyServer) proxyServer.close();
    if (trustedTls) trustedTls.close();
    if (evilTls) evilTls.close();
    rmSync(certDir, { recursive: true, force: true });
  }
});

test("M7 v3 re-audit: extractAffiliateIdFromHtml strips <a href> inner anchor text so untrusted/search/bad-port links never leak aff=31", () => {
  const pageUrl = "https://bwh81.net/affiliates.php";
  for (const html of [
    `<a href="https://example.com/search?q=aff=31">aff=31</a>`,
    `<a href="https://example.com/search?q=aff%3D31">aff=31</a>`,
    `<a href="https://bwh81.net:8443/?aff=31">aff=31</a>`,
    `<a href="https://example.com/search?q=aff=31"><span>Your code: aff=31</span></a>`,
    `<A HREF="http://bwh81.net/?aff=31">aff=31</A>`,
    `<a href="/search?q=aff=31">aff_id=31</a>`
  ]) {
    const res = extractAffiliateIdFromHtml(html, pageUrl, { provider: "bwh" });
    assert.equal(res.found, false, `Anchor text must be stripped for untrusted/non-referral link: ${html}`);
    assert.equal(res.affId, "");
    assert.equal(res.affUrl, "");
    const verified = sanitizeVerifiedAffiliateResult(res, "bwh");
    assert.equal(verified.accepted, false);
    assert.equal(verified.result, null);
  }

  // Positive controls: trusted <a href> still extracts from href, and plain text outside <a> still works
  const trustedAnchor = extractAffiliateIdFromHtml(
    `<a href="https://bwh81.net/aff.php?aff=74829">aff=74829</a>`,
    pageUrl,
    { provider: "bwh" }
  );
  assert.equal(trustedAnchor.found, true);
  assert.equal(trustedAnchor.affId, "74829");
  assert.equal(trustedAnchor.affUrl, "https://bwh81.net/aff.php?aff=74829");

  const plainOutsideAnchor = extractAffiliateIdFromHtml(
    `<div>Your code: aff=555</div><a href="https://example.com/search?q=aff=31">aff=31</a>`,
    pageUrl,
    { provider: "bwh" }
  );
  assert.equal(plainOutsideAnchor.found, true);
  assert.equal(plainOutsideAnchor.affId, "555");
  assert.equal(plainOutsideAnchor.affUrl, "");
});

test("Domain 2 v5 re-audit: Finding #2 empty legacy .lock never age-evicted, Finding #6 ops preflight rejects missing-products snapshot, Finding #7 terminated worker_thread lock reclamation across threads and processes", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "radar-v5-locks-ops-"));
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const helperFileUrl = `file://${resolve(repoRoot, "scripts/affiliate-helper.mjs")}`;
  try {
    // 1) Finding #2: Empty legacy .lock (simulating a live legacy writer paused between openSync("wx") and writing PID)
    //    MUST NOT be evicted even when older than staleMs!
    const pausedTarget = join(tempDir, "paused-legacy-vault.json");
    const pausedLock = `${pausedTarget}.lock`;
    writeFileSync(pausedLock, "", "utf8");
    const tenMinAgo = new Date(Date.now() - 600_000);
    utimesSync(pausedLock, tenMinAgo, tenMinAgo);

    await assert.rejects(
      acquireFileLock(pausedTarget, { timeoutMs: 120, staleMs: 10 }),
      /Timed out waiting for exclusive file lock/
    );
    assert.equal(existsSync(pausedLock), true, "Empty initializing legacy .lock must NEVER be age-evicted by async acquire");

    assert.throws(
      () => acquireFileLockSync(pausedTarget, { timeoutMs: 120, staleMs: 10 }),
      /Timed out waiting for exclusive file lock/
    );
    assert.equal(existsSync(pausedLock), true, "Empty initializing legacy .lock must NEVER be age-evicted by sync acquire");
    unlinkSync(pausedLock);

    // 2) Finding #6: community-ops-maintain rejects missing-products / empty-products / schema-invalid snapshot
    //    with ok=false, errors>0, and NEVER calls Telegram sender or writes bogus digest.json!
    const validQrRoot = join(tempDir, "ops-qr-root");
    const validQrDir = join(validQrRoot, "apps/web/public/community");
    mkdirSync(validQrDir, { recursive: true });
    mkdirSync(join(validQrRoot, "data/community"), { recursive: true });
    const qrPng = renderBattleCardPng({
      date: "2026-11-29",
      totalSkus: 2,
      availableSkus: 2,
      residentialAvailable: 1,
      cnOptAvailable: 1,
      restocks24h: 1,
      priceDrops24h: 0,
      signals24h: 1,
      lowestResidentialCny: 68,
      lowestCnOptCny: 90,
      regionalBreakdown: [{ region: "US", count: 2 }],
      topHighlights: []
    });
    const { createHash } = await import("node:crypto");
    writeFileSync(join(validQrDir, "wechat-group-1.png"), qrPng);
    writeFileSync(
      join(validQrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T23:57:00.000Z",
        expiresAt: "2026-12-05T15:59:59.000Z",
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: createHash("sha256").update(qrPng).digest("hex"),
            exportedAt: "2026-11-28T23:57:00.000Z",
            expiresAt: "2026-12-05T15:59:59.000Z"
          }
        }
      })
    );
    writeFileSync(
      join(validQrRoot, "data/community/config.json"),
      JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] })
    );

    for (const [label, badDoc] of [
      ["missing-products", { generatedAt: "2026-11-28T23:55:00.000Z" }],
      ["empty-products", { generatedAt: "2026-11-28T23:55:00.000Z", products: [] }],
      [
        "invalid-schema",
        {
          schemaVersion: 1,
          generatedAt: "2026-11-28T23:55:00.000Z",
          products: [{ id: "bad-only-id" }]
        }
      ]
    ]) {
      const badSnapPath = join(tempDir, `${label}.json`);
      const badSocialDir = join(tempDir, `social-${label}`);
      writeFileSync(badSnapPath, JSON.stringify(badDoc), "utf8");
      let tgFetchInvoked = false;
      const report = await runCommunityOpsMaintenance({
        rootDir: validQrRoot,
        inputPath: badSnapPath,
        socialOutDir: badSocialDir,
        qrDir: validQrDir,
        communityConfigPath: join(validQrRoot, "data/community/config.json"),
        nowMs: Date.parse("2026-11-29T00:00:00.000Z"),
        pushTgDigest: true,
        botToken: "tok",
        channelId: "@vpsld_radar",
        fetchImpl: async () => {
          tgFetchInvoked = true;
          return { ok: true, status: 200, async json() { return { ok: true }; } };
        }
      });
      assert.equal(report.ok, false, `${label} must fail preflight`);
      assert.ok(report.errors.length > 0, `${label} must record hard errors`);
      assert.equal(report.broadcastSkippedReason, "preflight_errors");
      assert.equal(tgFetchInvoked, false, `${label} must NEVER invoke Telegram sender`);
      assert.equal(existsSync(join(badSocialDir, "digest.json")), false, `${label} must not write bogus digest.json`);
    }

    // 3) Finding #7: Terminated worker_thread lock reclamation (both sibling thread in same PID AND separate OS process)
    //    + live Atomics.wait worker protection + orphan unlocked-initialized guard pruning!
    const workerLockDir = join(tempDir, "worker-lock-dir");
    mkdirSync(workerLockDir, { recursive: true });
    const workerTarget = join(workerLockDir, "vault.json");
    const workerCode = `
      import { parentPort, workerData } from "node:worker_threads";
      import { acquireFileLockSync } from ${JSON.stringify(helperFileUrl)};
      acquireFileLockSync(workerData.target, { timeoutMs: 5000 });
      parentPort.postMessage("acquired");
      Atomics.wait(new Int32Array(workerData.sab), 0, 0);
    `;

    // 3a) Cross-process reclamation after worker.terminate() while parent PID stays alive!
    const sab1 = new SharedArrayBuffer(4);
    const w1 = new Worker(workerCode, { eval: true, workerData: { target: workerTarget, sab: sab1 } });
    await new Promise((res, rej) => {
      w1.once("message", (m) => (m === "acquired" ? res() : rej(new Error(String(m)))));
      w1.once("error", rej);
    });

    // While w1 is blocked in Atomics.wait: BOTH same-PID contender AND separate OS child MUST fail to steal!
    await assert.rejects(
      acquireFileLock(workerTarget, { timeoutMs: 120 }),
      /Timed out waiting for exclusive file lock/
    );
    const liveCrossCheck = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { acquireFileLock } from ${JSON.stringify(helperFileUrl)};
         await acquireFileLock(process.argv[1], { timeoutMs: 120 });`,
        workerTarget
      ],
      { encoding: "utf8" }
    );
    assert.notEqual(liveCrossCheck.status, 0, "Separate OS process MUST NOT steal lock from live worker in Atomics.wait");

    // Abruptly terminate w1 while THIS parent PID stays alive!
    await w1.terminate();

    // Separate OS child process MUST immediately reclaim BOTH SQLite row and .lock and clean up w1's guard file!
    const crossReclaim = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { withFileLock } from ${JSON.stringify(helperFileUrl)};
         await withFileLock(process.argv[1], async () => { console.log("CROSS_RECLAIMED"); }, { timeoutMs: 3000 });`,
        workerTarget
      ],
      { encoding: "utf8" }
    );
    assert.equal(crossReclaim.status, 0, `Cross-process reclaim failed: ${crossReclaim.stderr}`);
    assert.match(crossReclaim.stdout, /CROSS_RECLAIMED/);
    assert.equal(
      readdirSync(workerLockDir).some((f) => f.startsWith(".lock-guard.") || f.endsWith(".lock")),
      false,
      "Reclaimed guard and .lock must be cleaned up"
    );

    // 3b) Same-PID sibling reclamation after worker.terminate() + orphan unlocked-initialized guard pruning!
    const sab2 = new SharedArrayBuffer(4);
    const w2 = new Worker(workerCode, { eval: true, workerData: { target: workerTarget, sab: sab2 } });
    await new Promise((res, rej) => {
      w2.once("message", (m) => (m === "acquired" ? res() : rej(new Error(String(m)))));
      w2.once("error", rej);
    });
    await w2.terminate();

    // Also plant an unlocked-initialized orphan .lock-guard.<livePid>.999.orphan.sqlite file to verify pruning!
    const orphanGuardPath = join(workerLockDir, `.lock-guard.${process.pid}.999.orphan.sqlite`);
    const orphanDb = new DatabaseSync(orphanGuardPath);
    orphanDb.exec("PRAGMA journal_mode = MEMORY; CREATE TABLE g (k INTEGER); INSERT INTO g VALUES (1);");
    orphanDb.close();
    assert.equal(existsSync(orphanGuardPath), true);

    const relSamePid = await acquireFileLock(workerTarget, { timeoutMs: 3000 });
    relSamePid();
    assert.equal(
      existsSync(orphanGuardPath),
      false,
      "Unlocked-initialized orphan .lock-guard.*.sqlite must be pruned"
    );
    assert.equal(
      readdirSync(workerLockDir).some((f) => f.startsWith(".lock-guard.") || f.endsWith(".lock")),
      false,
      "All .lock-guard.*.sqlite and .lock files must be clean after same-PID reclaim & release"
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Domain 2 v5 re-audit (real headless Chrome): Finding #1 --assist nav guard stays active through manual submission & portal goto, Finding #3 non-CDP multi-hop + POST redirect semantics, Finding #4 CDP & non-CDP child-frame Document blocking", async () => {
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const hasLocalChrome = existsSync(macChrome);
  const { chromium } = await import("playwright-core");
  const workDir = mkdtempSync(join(tmpdir(), "radar-v5-chrome-"));
  let browser = null;
  let proxyServer = null;
  let trustedTls = null;
  let evilTls = null;
  try {
    const keyPath = join(workDir, "key.pem");
    const certPath = join(workDir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=bwh81.net"
      ],
      { stdio: "ignore" }
    );
    const tlsOpts = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

    let evilHits = 0;
    const trustedHits = [];
    evilTls = https.createServer(tlsOpts, (_req, res) => {
      evilHits += 1;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<h1>EVIL HIT</h1>");
    });

    trustedTls = https.createServer(tlsOpts, (req, res) => {
      const host = String(req.headers.host || "").split(":")[0].toLowerCase();
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        trustedHits.push({ host, url: req.url, method: req.method, body });
        if (req.url === "/register.php") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`
            <h1>BWH REGISTER</h1>
            <form id="reg-form" method="POST" action="/submit-evil-307">
              <input name="email" />
              <input name="password" type="password" />
              <input name="password2" type="password" />
              <button id="submit-evil" type="submit">Submit Evil</button>
            </form>
          `);
          return;
        }
        if (req.url === "/submit-evil-307") {
          res.writeHead(307, { Location: "https://evil.example/steal-manual-submit" });
          res.end();
          return;
        }
        if (req.url === "/affiliates.php") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            `<h1>BWH AFFILIATES (${host})</h1><input readonly value="https://bandwagonhost.com/aff.php?aff=74829" />`
          );
          return;
        }
        if (req.url === "/chain1") {
          res.writeHead(302, { Location: "/chain2" });
          res.end();
          return;
        }
        if (req.url === "/chain2") {
          res.writeHead(302, { Location: "/chain3" });
          res.end();
          return;
        }
        if (req.url === "/chain3") {
          res.writeHead(302, { Location: "https://evil.example/chain-steal" });
          res.end();
          return;
        }
        if (req.url === "/r302-evil") {
          res.writeHead(302, { Location: "https://evil.example/iframe-302" });
          res.end();
          return;
        }
        if (req.url === "/refresh-evil") {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            Refresh: "0; url=https://evil.example/iframe-refresh"
          });
          res.end("<p>refreshing</p>");
          return;
        }
        if (req.url === "/post-forms") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`
            <form method="POST" action="/post-302-get"><input name="secret" value="TOPSECRET302"><button id="b302" type="submit">302</button></form>
            <form method="POST" action="/post-307-post"><input name="secret" value="TOPSECRET307"><button id="b307" type="submit">307</button></form>
          `);
          return;
        }
        if (req.url === "/post-302-get") {
          res.writeHead(302, { Location: "/post-302-done" });
          res.end();
          return;
        }
        if (req.url === "/post-302-done") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<h1>GET_DONE:${req.method}:${body}</h1>`);
          return;
        }
        if (req.url === "/post-307-post") {
          res.writeHead(307, { Location: "/post-307-done" });
          res.end();
          return;
        }
        if (req.url === "/post-307-done") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<h1>POST_DONE:${req.method}:${body}</h1>`);
          return;
        }
        if (req.url === "/trusted-frame") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end("<p id='tf'>TRUSTED_IFRAME_OK</p>");
          return;
        }
        if (req.url === "/iframe-host") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`
            <h1>IFRAME HOST</h1>
            <iframe id="f-blank" src="about:blank"></iframe>
            <iframe id="f-srcdoc" srcdoc="<p id='sd'>SRCDOC_OK</p>"></iframe>
            <iframe id="f-trusted" src="https://bwh81.net/trusted-frame"></iframe>
            <iframe id="f-evil-direct" src="https://evil.example/direct-iframe"></iframe>
            <iframe id="f-evil-302" src="https://bwh81.net/r302-evil"></iframe>
            <iframe id="f-evil-chain" src="https://bwh81.net/chain1"></iframe>
            <iframe id="f-evil-refresh" src="https://bwh81.net/refresh-evil"></iframe>
          `);
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<h1>OK</h1>");
      });
    });

    await new Promise((r) => evilTls.listen(0, "127.0.0.1", r));
    await new Promise((r) => trustedTls.listen(0, "127.0.0.1", r));

    proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      const host = String(req.url || "").split(":")[0].toLowerCase();
      const targetPort =
        host === "bwh81.net" || host === "bandwagonhost.com"
          ? trustedTls.address().port
          : host === "evil.example"
            ? evilTls.address().port
            : 0;
      if (!targetPort) {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = net.connect(targetPort, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));

    const proxyOpts = {
      proxy: { server: `http://127.0.0.1:${proxyServer.address().port}` },
      ignoreHTTPSErrors: true
    };
    const launchHeadless = () =>
      chromium.launch(
        hasLocalChrome ? { headless: true, executablePath: macChrome } : { headless: true }
      );

    // 1) Finding #1: End-to-end runInteractiveAssist keeps nav guard active DURING manual form submission
    //    AND allows navigating to affiliatePortalUrl on a second trusted origin (bandwagonhost.com) for bwh!
    const vaultPath = join(workDir, "assist-vault.json");
    const overridesPath = join(workDir, "assist-overrides.json");
    let manualSubmitBlocked = false;
    let promptCount = 0;
    await runInteractiveAssist(
      {
        providerId: "bwh",
        email: "ops@example.com",
        usePlusAlias: true,
        allowPhone: false,
        vaultPath,
        catalogFile: overridesPath,
        syncCatalog: false
      },
      [
        {
          providerId: "bwh",
          name: "BandwagonHost",
          panelType: "whmcs",
          registerUrl: "https://bwh81.net/register.php",
          affiliatePortalUrl: "https://bandwagonhost.com/affiliates.php",
          hasAff: false
        }
      ],
      {
        launchBrowser: launchHeadless,
        contextOptions: proxyOpts,
        createReadline: ({ page }) => ({
          async question() {
            promptCount += 1;
            if (promptCount === 1) {
              // Credentials MUST already be pre-filled on bwh81.net
              assert.equal(await page.inputValue('input[name="email"]'), "ops+bwh@example.com");
              assert.ok((await page.inputValue('input[name="password"]')).length >= 16);
              // Manual submission of the credential-bearing form to a 307 -> evil.example MUST STILL BE BLOCKED!
              try {
                await Promise.all([
                  page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 4_000 }),
                  page.click("#submit-evil")
                ]);
              } catch (err) {
                if (/ERR_BLOCKED_BY_CLIENT/i.test(String(err?.message || ""))) {
                  manualSubmitBlocked = true;
                }
              }
              assert.notEqual(page.url(), "https://evil.example/steal-manual-submit");
            }
            return "";
          },
          close() {}
        })
      }
    );
    assert.equal(manualSubmitBlocked, true, "--assist MUST keep nav guard active during manual form submission");
    assert.equal(promptCount, 2, "--assist must navigate to trusted second-host affiliatePortalUrl (bandwagonhost.com)");
    const savedAssistOverrides = JSON.parse(readFileSync(overridesPath, "utf8"));
    assert.equal(savedAssistOverrides.bwh.affId, "74829");
    assert.equal(savedAssistOverrides.bwh.affUrl, "https://bandwagonhost.com/aff.php?aff=74829");

    // 2) Finding #3 & #4 in real headless Chrome: test BOTH CDP mode AND forced non-CDP page.route fallback!
    browser = await launchHeadless();
    const context = await browser.newContext(proxyOpts);

    for (const mode of ["cdp", "non-cdp-route"]) {
      const openGuardedPage = async () => {
        const p = await context.newPage();
        const guardTarget =
          mode === "non-cdp-route"
            ? {
                route: p.route.bind(p),
                unroute: p.unroute.bind(p),
                mainFrame: p.mainFrame.bind(p)
              }
            : p;
        const cleanup = await installRegistrationNavGuard(
          guardTarget,
          "bwh",
          "https://bwh81.net/register.php"
        );
        return { page: p, cleanup };
      };

      // 2-hop trusted -> 3rd-hop untrusted redirect MUST abort with 0 hits to evil.example!
      {
        const { page, cleanup } = await openGuardedPage();
        try {
          await assert.rejects(
            page.goto("https://bwh81.net/chain1", { waitUntil: "domcontentloaded", timeout: 5_000 }),
            /ERR_BLOCKED_BY_CLIENT|ERR_FAILED/
          );
        } finally {
          await cleanup();
          await page.close();
        }
      }

      // Child-frame Document blocking: trusted iframe, about:blank, about:srcdoc succeed; all 4 evil iframes get 0 hits!
      {
        const { page, cleanup } = await openGuardedPage();
        try {
          await page.goto("https://bwh81.net/iframe-host", { waitUntil: "load", timeout: 10_000 });
          const trustedFrame = page.frame({ url: /trusted-frame/ });
          assert.ok(trustedFrame, `[${mode}] trusted child iframe must load`);
          assert.equal(await trustedFrame.textContent("#tf"), "TRUSTED_IFRAME_OK");
          const srcdocText = await page.frameLocator("#f-srcdoc").locator("#sd").textContent();
          assert.equal(srcdocText, "SRCDOC_OK");

          // Non-CDP POST redirect semantics: 302 switches POST->GET without leaking body; 307 preserves POST body!
          if (mode === "non-cdp-route") {
            await page.goto("https://bwh81.net/post-forms", { waitUntil: "load" });
            await Promise.all([page.waitForLoadState("load"), page.click("#b302")]);
            assert.equal(await page.textContent("h1"), "GET_DONE:GET:");
            const hit302 = trustedHits.find((h) => h.url === "/post-302-done");
            assert.equal(hit302?.method, "GET");
            assert.equal(hit302?.body, "", "POST->302->GET in non-CDP fallback must NOT leak POST body");

            await page.goto("https://bwh81.net/post-forms", { waitUntil: "load" });
            await Promise.all([page.waitForLoadState("load"), page.click("#b307")]);
            assert.equal(await page.textContent("h1"), "POST_DONE:POST:secret=TOPSECRET307");
          }
        } finally {
          await cleanup();
          await page.close();
        }
      }
    }

    assert.equal(evilHits, 0, "Untrusted origin MUST receive 0 HTTP hits across --assist manual submit, non-CDP multi-hop, and CDP/non-CDP child iframes");
  } finally {
    if (browser) await browser.close();
    if (proxyServer) proxyServer.close();
    if (trustedTls) trustedTls.close();
    if (evilTls) evilTls.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("Domain 2 v6 re-audit (real headless Chrome): Finding #1 popup & OOPIF 2nd-navigation guards, Finding #2 non-CDP 2-hop redirect <base href> rewrite, Finding #3 Turnstile/CAPTCHA child-frame allowlist", async () => {
  // Unit checks for CAPTCHA allowlist and <base href> HTML rewriter
  assert.equal(
    isAllowedCaptchaChildFrameUrl("https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/"),
    true
  );
  assert.equal(isAllowedCaptchaChildFrameUrl("https://www.google.com/recaptcha/api2/anchor?k=123"), true);
  assert.equal(isAllowedCaptchaChildFrameUrl("https://www.recaptcha.net/recaptcha/enterprise/bframe"), true);
  assert.equal(isAllowedCaptchaChildFrameUrl("https://newassets.hcaptcha.com/captcha/v1/abc"), true);
  assert.equal(isAllowedCaptchaChildFrameUrl("https://assets.hcaptcha.com/captcha/v1/abc"), true);
  assert.equal(isAllowedCaptchaChildFrameUrl("https://hcaptcha.com/1/api.js"), true);
  assert.equal(isAllowedCaptchaChildFrameUrl("https://js.hcaptcha.com/1/api.js"), true);
  for (const badCaptchaUrl of [
    "http://challenges.cloudflare.com/turnstile",
    "https://challenges.cloudflare.com:8443/turnstile",
    "https://evil.challenges.cloudflare.com/turnstile",
    "https://www.google.com/search?q=recaptcha",
    "https://www.google.com/recaptcha/../search?q=1",
    "https://www.recaptcha.net/other",
    "https://evil.example/turnstile"
  ]) {
    assert.equal(isAllowedCaptchaChildFrameUrl(badCaptchaUrl), false, `Must reject ${badCaptchaUrl}`);
  }

  assert.equal(
    injectOrRewriteHtmlBaseHref(
      "<!doctype html><html><head><title>W</title></head><body><a href='account'>A</a></body></html>",
      "https://bwh81.net/portal/welcome"
    ),
    '<!doctype html><html><head><base href="https://bwh81.net/portal/welcome" /><title>W</title></head><body><a href=\'account\'>A</a></body></html>'
  );
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head><base href="sub/"></head><body></body></html>',
      "https://bwh81.net/portal/welcome"
    ),
    '<html><head><base href="https://bwh81.net/portal/sub/"></head><body></body></html>'
  );
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head><base target="_blank"></head><body></body></html>',
      "https://bwh81.net/portal/welcome"
    ),
    '<html><head><base href="https://bwh81.net/portal/welcome" target="_blank"></head><body></body></html>'
  );
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<!-- <head> --><script>const s = "<base href=bad>";</script><head></head>',
      "https://bwh81.net/portal/welcome"
    ),
    '<!-- <head> --><script>const s = "<base href=bad>";</script><head><base href="https://bwh81.net/portal/welcome" /></head>'
  );

  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const hasLocalChrome = existsSync(macChrome);
  const { chromium } = await import("playwright-core");
  const workDir = mkdtempSync(join(tmpdir(), "radar-v6-chrome-"));
  let browser = null;
  let proxyServer = null;
  let trustedTls = null;
  let captchaTls = null;
  let evilTls = null;
  try {
    const keyPath = join(workDir, "key.pem");
    const certPath = join(workDir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=bwh81.net"
      ],
      { stdio: "ignore" }
    );
    const tlsOpts = { key: readFileSync(keyPath), cert: readFileSync(certPath) };

    let evilHits = 0;
    const evilHitUrls = [];
    const captchaHits = [];
    const trustedHits = [];

    evilTls = https.createServer(tlsOpts, (req, res) => {
      evilHits += 1;
      evilHitUrls.push(`${req.headers.host}${req.url}`);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<h1>EVIL HIT</h1>");
    });

    captchaTls = https.createServer(tlsOpts, (req, res) => {
      const host = String(req.headers.host || "").split(":")[0].toLowerCase();
      captchaHits.push({ host, url: req.url });
      if (host === "challenges.cloudflare.com" && req.url === "/turnstile-widget") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`
          <div id="cf-widget">TURNSTILE_CHALLENGE_READY</div>
          <a id="cf-escape-302" href="/turnstile-escape-302">escape</a>
          <a id="cf-escape-refresh" href="/turnstile-escape-refresh">escape-refresh</a>
        `);
        return;
      }
      if (host === "challenges.cloudflare.com" && req.url === "/turnstile-escape-302") {
        res.writeHead(302, { Location: "https://evil.example/cf-escape-302" });
        res.end();
        return;
      }
      if (host === "challenges.cloudflare.com" && req.url === "/turnstile-escape-refresh") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          Refresh: "0; url=https://evil.example/cf-escape-refresh"
        });
        res.end("<p>cf refresh</p>");
        return;
      }
      if (host === "www.google.com" && req.url === "/recaptcha/api2/anchor") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end('<div id="rc-widget">RECAPTCHA_READY</div>');
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<p>OTHER:${host}${req.url}</p>`);
    });

    trustedTls = https.createServer(tlsOpts, (req, res) => {
      const host = String(req.headers.host || "").split(":")[0].toLowerCase();
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        trustedHits.push({ host, url: req.url, method: req.method, body });
        // Popup & OOPIF & Turnstile host page on bwh81.net
        if (req.url === "/assist-host") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`
            <h1>ASSIST HOST</h1>
            <button id="pop-evil-direct" onclick="window.open('https://evil.example/popup-direct')">Pop Evil</button>
            <button id="pop-trusted-302-evil" onclick="window.open('https://bwh81.net/popup-302-evil')">Pop 302 Evil</button>
            <a id="blank-evil" href="https://evil.example/target-blank" target="_blank">Blank Evil</a>
            <button id="pop-captcha" onclick="window.open('https://challenges.cloudflare.com/turnstile-widget')">Pop Captcha</button>
            <button id="pop-trusted-ok" onclick="window.open('https://bwh81.net/popup-help')">Pop Trusted</button>
            <iframe id="oopif-b" src="https://bandwagonhost.com/frame1"></iframe>
            <iframe id="cf-iframe" src="https://challenges.cloudflare.com/turnstile-widget"></iframe>
            <iframe id="rc-iframe" src="https://www.google.com/recaptcha/api2/anchor"></iframe>
            <iframe id="google-search-iframe" src="https://www.google.com/search?q=not-captcha"></iframe>
            <iframe id="evil-iframe" src="https://evil.example/evil-child-frame"></iframe>
          `);
          return;
        }
        if (req.url === "/popup-302-evil") {
          res.writeHead(302, { Location: "https://evil.example/popup-redirect-steal" });
          res.end();
          return;
        }
        if (req.url === "/popup-help") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end('<h2 id="popup-title">TRUSTED_POPUP_HELP</h2><a id="popup-later-evil" href="/popup-302-evil">Later Evil</a>');
          return;
        }
        // OOPIF on second approved provider origin (bandwagonhost.com) + nested OOPIF on third approved origin (bwh88.net)
        if (host === "bandwagonhost.com" && req.url === "/frame1") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`
            <p id="oopif-f1">OOPIF_FRAME1_OK</p>
            <a id="oopif-go2" href="https://bandwagonhost.com/frame2">Go Frame2</a>
            <iframe id="nested-oopif" src="https://bwh88.net/nested1"></iframe>
          `);
          return;
        }
        if (host === "bandwagonhost.com" && req.url === "/frame2") {
          res.writeHead(302, { Location: "https://evil.example/oopif-2nd-nav-steal" });
          res.end();
          return;
        }
        if (host === "bwh88.net" && req.url === "/nested1") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end('<p id="nested-ok">NESTED_OOPIF_OK</p><a id="nested-go2" href="/nested2">Go Nested2</a>');
          return;
        }
        if (host === "bwh88.net" && req.url === "/nested2") {
          res.writeHead(302, { Location: "https://evil.example/nested-oopif-steal" });
          res.end();
          return;
        }
        // Finding #2: 2-hop trusted redirect /start -> /step2 -> /portal/welcome with relative link & relative form
        if (req.url === "/start") {
          res.writeHead(302, { Location: "/step2" });
          res.end();
          return;
        }
        if (req.url === "/step2") {
          res.writeHead(302, { Location: "/portal/welcome" });
          res.end();
          return;
        }
        if (req.url === "/portal/welcome") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html>
            <html>
              <head><title>Portal Welcome</title></head>
              <body>
                <h1 id="pw">PORTAL_WELCOME</h1>
                <a id="rel-link" href="account">Account</a>
                <form id="rel-form" method="POST" action="next">
                  <input name="plan" value="cn2-gia" />
                  <button id="rel-submit" type="submit">Next</button>
                </form>
              </body>
            </html>`);
          return;
        }
        if (req.url === "/portal/account") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end('<h1 id="pa">PORTAL_ACCOUNT_200</h1>');
          return;
        }
        if (req.url === "/portal/next") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<h1 id="pn">PORTAL_NEXT_200:${req.method}:${body}</h1>`);
          return;
        }
        if (req.url === "/account" || req.url === "/next") {
          res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
          res.end("<h1>STALE_BASE_404</h1>");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<h1>OK</h1>");
      });
    });

    await new Promise((r) => evilTls.listen(0, "127.0.0.1", r));
    await new Promise((r) => captchaTls.listen(0, "127.0.0.1", r));
    await new Promise((r) => trustedTls.listen(0, "127.0.0.1", r));

    proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      const host = String(req.url || "").split(":")[0].toLowerCase();
      const targetPort =
        host === "bwh81.net" || host === "bandwagonhost.com" || host === "bwh88.net"
          ? trustedTls.address().port
          : host === "challenges.cloudflare.com" || host === "www.google.com"
            ? captchaTls.address().port
            : host === "evil.example"
              ? evilTls.address().port
              : 0;
      if (!targetPort) {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = net.connect(targetPort, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));

    browser = await chromium.launch(
      hasLocalChrome ? { headless: true, executablePath: macChrome } : { headless: true }
    );
    const proxyOpts = {
      proxy: { server: `http://127.0.0.1:${proxyServer.address().port}` },
      ignoreHTTPSErrors: true
    };

    // 1) CDP mode: Popups (direct evil, target="_blank", trusted->302 evil, captcha popup, trusted popup->later 302 evil),
    //    OOPIF 2nd navigation -> 302 evil, nested OOPIF 2nd navigation -> 302 evil,
    //    Turnstile & reCAPTCHA child iframes ALLOWED, google.com/search & evil child iframe BLOCKED,
    //    Turnstile main-frame navigation BLOCKED, and Turnstile child redirect -> evil BLOCKED!
    {
      const cdpCtx = await browser.newContext(proxyOpts);
      const page = await cdpCtx.newPage();
      const cleanup = await installRegistrationNavGuard(page, "bwh", null);
      try {
        // Main-frame navigation to Cloudflare Turnstile MUST be blocked!
        const mainCfPage = await cdpCtx.newPage();
        const cfCountBefore = captchaHits.length;
        await assert.rejects(
          mainCfPage.goto("https://challenges.cloudflare.com/turnstile-widget", {
            waitUntil: "domcontentloaded",
            timeout: 5_000
          }),
          /ERR_BLOCKED_BY_CLIENT|ERR_FAILED/
        );
        assert.equal(
          captchaHits.length,
          cfCountBefore,
          "Main-frame navigation to challenges.cloudflare.com must get 0 hits"
        );
        await mainCfPage.close();

        await page.goto("https://bwh81.net/assist-host", { waitUntil: "load", timeout: 15_000 });

        // Turnstile & reCAPTCHA child iframes MUST load cleanly!
        const cfFrame = page.frames().find((f) => f.url().includes("challenges.cloudflare.com/turnstile-widget"));
        assert.ok(cfFrame, "[cdp] Turnstile child iframe must load");
        assert.equal(await cfFrame.textContent("#cf-widget"), "TURNSTILE_CHALLENGE_READY");

        const rcFrame = page.frames().find((f) => f.url().includes("www.google.com/recaptcha/api2/anchor"));
        assert.ok(rcFrame, "[cdp] reCAPTCHA /recaptcha/ child iframe must load");
        assert.equal(await rcFrame.textContent("#rc-widget"), "RECAPTCHA_READY");

        // Non-/recaptcha/ google.com child iframe MUST be blocked (0 hits to /search)!
        assert.equal(
          captchaHits.some((h) => h.host === "www.google.com" && h.url.startsWith("/search")),
          false,
          "[cdp] www.google.com/search child iframe must receive 0 hits"
        );

        // Turnstile child iframe redirecting (302 or Refresh) to evil.example MUST be blocked (0 evil hits)!
        await cfFrame.click("#cf-escape-302").catch(() => {});
        await new Promise((r) => setTimeout(r, 250));
        await page.evaluate(() => {
          document.getElementById("cf-iframe").src = "https://challenges.cloudflare.com/turnstile-escape-refresh";
        });
        await new Promise((r) => setTimeout(r, 250));

        // Nested OOPIF (bwh81.net -> bandwagonhost.com -> bwh88.net) 2nd navigation -> 302 evil MUST be blocked!
        const nestedFrame = page.frames().find((f) => f.url() === "https://bwh88.net/nested1");
        assert.ok(nestedFrame, "[cdp] Nested OOPIF on bwh88.net must load");
        assert.equal(await nestedFrame.textContent("#nested-ok"), "NESTED_OOPIF_OK");
        await nestedFrame.click("#nested-go2").catch(() => {});
        await new Promise((r) => setTimeout(r, 250));

        // Primary OOPIF (bandwagonhost.com/frame1) 2nd navigation -> /frame2 -> 302 evil MUST be blocked!
        const oopifFrame = page.frames().find((f) => f.url() === "https://bandwagonhost.com/frame1");
        assert.ok(oopifFrame, "[cdp] Cross-origin OOPIF on bandwagonhost.com must load");
        assert.equal(await oopifFrame.textContent("#oopif-f1"), "OOPIF_FRAME1_OK");
        await oopifFrame.click("#oopif-go2").catch(() => {});
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(
          trustedHits.some((h) => h.host === "bandwagonhost.com" && h.url === "/frame2"),
          true,
          "[cdp] OOPIF 2nd navigation to trusted /frame2 must have been attempted and its 302 to evil intercepted"
        );

        // Popups: direct evil, target="_blank" evil, trusted->302 evil, AND captcha popup MUST ALL be blocked!
        const cfCountBeforePopup = captchaHits.length;
        for (const sel of ["#pop-evil-direct", "#pop-trusted-302-evil", "#blank-evil", "#pop-captcha"]) {
          await page.click(sel);
          await new Promise((r) => setTimeout(r, 250));
        }
        assert.equal(
          captchaHits.length,
          cfCountBeforePopup,
          "[cdp] Popup window.open to challenges.cloudflare.com must be blocked as main frame (0 hits)"
        );

        // Trusted popup loads cleanly, then subsequent navigation -> 302 evil inside popup is ALSO blocked!
        const [trustedPopup] = await Promise.all([
          cdpCtx.waitForEvent("page"),
          page.click("#pop-trusted-ok")
        ]);
        await trustedPopup.waitForLoadState("load");
        assert.equal(await trustedPopup.textContent("#popup-title"), "TRUSTED_POPUP_HELP");
        await trustedPopup.click("#popup-later-evil").catch(() => {});
        await new Promise((r) => setTimeout(r, 250));
        await trustedPopup.close();
      } finally {
        await cleanup();
        await cdpCtx.close();
      }
    }

    // 2) Forced non-CDP mode (context.route fallback without newCDPSession):
    //    - Finding #2: /start -> 302 /step2 -> 302 /portal/welcome injects <base href> so relative
    //      <a href="account"> resolves to /portal/account and <form action="next"> posts to /portal/next (0 hits to /account or /next)!
    //    - Finding #3: Turnstile child iframe ALLOWED, Turnstile main-frame & evil iframe BLOCKED!
    //    - Finding #1: Popups via context.route blocked with 0 hits on evil.example!
    {
      const nonCdpCtx = await browser.newContext(proxyOpts);
      const page = await nonCdpCtx.newPage();
      const nonCdpPageShim = {
        context: () => ({
          route: nonCdpCtx.route.bind(nonCdpCtx),
          unroute: nonCdpCtx.unroute.bind(nonCdpCtx)
        }),
        route: page.route.bind(page),
        unroute: page.unroute.bind(page),
        mainFrame: page.mainFrame.bind(page)
      };
      const cleanup = await installRegistrationNavGuard(nonCdpPageShim, "bwh", null);
      try {
        // 2a) Finding #2: 2-hop redirect relative <a href="account"> -> /portal/account (200)
        await page.goto("https://bwh81.net/start", { waitUntil: "load" });
        assert.equal(await page.textContent("#pw"), "PORTAL_WELCOME");
        const [accResp] = await Promise.all([
          page.waitForResponse((res) => res.url() === "https://bwh81.net/portal/account"),
          page.click("#rel-link")
        ]);
        assert.equal(accResp.status(), 200);
        assert.equal(await page.textContent("#pa"), "PORTAL_ACCOUNT_200");

        // 2b) Finding #2: 2-hop redirect relative <form action="next"> -> POST /portal/next (200)
        await page.goto("https://bwh81.net/start", { waitUntil: "load" });
        const [nextResp] = await Promise.all([
          page.waitForResponse((res) => res.url() === "https://bwh81.net/portal/next"),
          page.click("#rel-submit")
        ]);
        assert.equal(nextResp.status(), 200);
        assert.equal(await page.textContent("#pn"), "PORTAL_NEXT_200:POST:plan=cn2-gia");

        assert.equal(
          trustedHits.some((h) => h.url === "/account" || h.url === "/next"),
          false,
          "[non-cdp] Relative link/form after 2-hop redirect must NEVER hit stale root /account or /next"
        );

        // 2c) Finding #3 & #1 in non-CDP mode: Turnstile main frame blocked, Turnstile child frame allowed, popups & evil iframe blocked
        const mainCfPage = await nonCdpCtx.newPage();
        await assert.rejects(
          mainCfPage.goto("https://challenges.cloudflare.com/turnstile-widget", {
            waitUntil: "domcontentloaded",
            timeout: 5_000
          }),
          /ERR_BLOCKED_BY_CLIENT|ERR_FAILED/
        );
        await mainCfPage.close();

        await page.goto("https://bwh81.net/assist-host", { waitUntil: "load", timeout: 15_000 });
        const cfFrame = page.frames().find((f) => f.url().includes("challenges.cloudflare.com/turnstile-widget"));
        assert.ok(cfFrame, "[non-cdp] Turnstile child iframe must load");
        assert.equal(await cfFrame.textContent("#cf-widget"), "TURNSTILE_CHALLENGE_READY");

        for (const sel of ["#pop-evil-direct", "#pop-trusted-302-evil", "#blank-evil"]) {
          await page.click(sel);
          await new Promise((r) => setTimeout(r, 250));
        }
      } finally {
        await cleanup();
        await nonCdpCtx.close();
      }
    }

    assert.equal(
      evilHits,
      0,
      `Untrusted origin MUST receive 0 HTTP hits across popups, OOPIF 2nd nav, nested OOPIF, and CAPTCHA redirects (got: ${evilHitUrls.join(", ")})`
    );
  } finally {
    if (browser) await browser.close();
    if (proxyServer) proxyServer.close();
    if (trustedTls) trustedTls.close();
    if (captchaTls) captchaTls.close();
    if (evilTls) evilTls.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("Domain 2 v6 re-audit: Finding #4 future publishedAt/generatedAt rejected & stale generatedAt unmasked, Finding #9 community preflight applies runtime affiliate overrides", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "radar-v6-ops-"));
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const { createHash } = await import("node:crypto");
  try {
    const opsRoot = join(tempDir, "ops-root");
    const qrDir = join(opsRoot, "apps/web/public/community");
    const communityDir = join(opsRoot, "data/community");
    mkdirSync(qrDir, { recursive: true });
    mkdirSync(communityDir, { recursive: true });

    const qrPng = renderBattleCardPng({
      date: "2026-11-28",
      totalSkus: 2,
      availableSkus: 2,
      residentialAvailable: 1,
      cnOptAvailable: 1,
      restocks24h: 1,
      priceDrops24h: 0,
      signals24h: 1,
      lowestResidentialCny: 68,
      lowestCnOptCny: 90,
      regionalBreakdown: [{ region: "US", count: 2 }],
      topHighlights: []
    });
    writeFileSync(join(qrDir, "wechat-group-1.png"), qrPng);
    writeFileSync(
      join(qrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-27T12:00:00.000Z",
        expiresAt: "2026-12-05T12:00:00.000Z",
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: createHash("sha256").update(qrPng).digest("hex"),
            exportedAt: "2026-11-27T12:00:00.000Z",
            expiresAt: "2026-12-05T12:00:00.000Z"
          }
        }
      })
    );
    const configPath = join(communityDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] }));

    const baseNowIso = "2026-11-28T12:00:00.000Z";
    const baseNowMs = Date.parse(baseNowIso);

    // 1) Finding #4a: Future publishedAt (+48h) MUST fail hard (ok=false) and refuse Telegram broadcast!
    const futurePubSnap = makeValidOpsSnapshot("2026-11-28T11:55:00.000Z");
    futurePubSnap.publishedAt = "2026-11-30T12:00:00.000Z"; // +48h in the future!
    const futurePubPath = join(tempDir, "future-pub.json");
    const futureSocialDir = join(tempDir, "social-future-pub");
    writeFileSync(futurePubPath, JSON.stringify(futurePubSnap), "utf8");

    let tgInvoked = false;
    const futurePubReport = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: futurePubPath,
      socialOutDir: futureSocialDir,
      qrDir,
      communityConfigPath: configPath,
      nowMs: baseNowMs,
      pushTgDigest: true,
      allowStaleSnapshot: true, // Even with allowStaleSnapshot, future timestamp MUST still fail hard!
      botToken: "tok",
      channelId: "@vpsld_radar",
      fetchImpl: async () => {
        tgInvoked = true;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(futurePubReport.ok, false, "Future publishedAt (+48h) MUST fail preflight");
    assert.ok(
      futurePubReport.errors.some((e) => /publishedAt is in the future/i.test(e)),
      `Expected future publishedAt error, got: ${futurePubReport.errors.join("; ")}`
    );
    assert.equal(futurePubReport.broadcastSkippedReason, "preflight_errors");
    assert.equal(tgInvoked, false, "Future publishedAt MUST NEVER trigger Telegram broadcast");
    assert.equal(existsSync(join(futureSocialDir, "digest.json")), false);

    // 1b) Finding #4b: Future generatedAt (+2h) MUST also fail hard!
    const futureGenSnap = makeValidOpsSnapshot("2026-11-28T14:00:00.000Z");
    const futureGenPath = join(tempDir, "future-gen.json");
    writeFileSync(futureGenPath, JSON.stringify(futureGenSnap), "utf8");
    const futureGenReport = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: futureGenPath,
      socialOutDir: join(tempDir, "social-future-gen"),
      qrDir,
      communityConfigPath: configPath,
      nowMs: baseNowMs,
      pushTgDigest: true,
      botToken: "tok",
      channelId: "@vpsld_radar",
      fetchImpl: async () => {
        tgInvoked = true;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(futureGenReport.ok, false);
    assert.ok(futureGenReport.errors.some((e) => /generatedAt is in the future/i.test(e)));
    assert.equal(tgInvoked, false);

    // 1c) Finding #4c: Advancing publishedAt forward CANNOT mask a stale generatedAt (12h old)!
    const maskedStaleSnap = makeValidOpsSnapshot("2026-11-28T00:00:00.000Z"); // 12h old generatedAt
    maskedStaleSnap.publishedAt = "2026-11-28T11:55:00.000Z"; // Fresh publishedAt
    const maskedStalePath = join(tempDir, "masked-stale.json");
    writeFileSync(maskedStalePath, JSON.stringify(maskedStaleSnap), "utf8");
    const maskedStaleReport = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: maskedStalePath,
      socialOutDir: join(tempDir, "social-masked-stale"),
      qrDir,
      communityConfigPath: configPath,
      nowMs: baseNowMs,
      pushTgDigest: true,
      botToken: "tok",
      channelId: "@vpsld_radar",
      fetchImpl: async () => {
        tgInvoked = true;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(maskedStaleReport.ok, false, "Stale generatedAt masked by fresh publishedAt MUST be caught");
    assert.ok(maskedStaleReport.snapshotAgeMs >= 12 * 3_600_000);
    assert.ok(maskedStaleReport.errors.some((e) => /stale/i.test(e)));
    assert.equal(tgInvoked, false);

    // 1d) Benign +2m clock skew within 5m tolerance passes cleanly!
    const slightSkewSnap = makeValidOpsSnapshot("2026-11-28T11:58:00.000Z");
    slightSkewSnap.publishedAt = "2026-11-28T12:02:00.000Z"; // +2m within 5m skew
    const slightSkewPath = join(tempDir, "slight-skew.json");
    writeFileSync(slightSkewPath, JSON.stringify(slightSkewSnap), "utf8");
    const baselineReport = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: slightSkewPath,
      socialOutDir: join(tempDir, "social-baseline"),
      qrDir,
      communityConfigPath: configPath,
      nowMs: baseNowMs
    });
    assert.equal(baselineReport.ok, true, `Baseline within 5m skew should pass, errors=${baselineReport.errors.join("; ")}`);
    const baselineAffiliates = baselineReport.activeAffiliates;
    assert.ok(baselineAffiliates >= 30, `Expected baseline bundled affiliates >= 30, got ${baselineAffiliates}`);

    // 2) Finding #9: Runtime affiliate override file disabling BWH MUST decrement activeAffiliates by 1 (e.g. 36 -> 35)!
    const runtimeOverridePath = join(communityDir, "affiliate-overrides.json");
    writeFileSync(
      runtimeOverridePath,
      JSON.stringify({ bwh: { affId: "", affUrl: "" } }, null, 2),
      "utf8"
    );
    const disabledBwhReport = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: slightSkewPath,
      socialOutDir: join(tempDir, "social-disabled-bwh"),
      qrDir,
      communityConfigPath: configPath,
      nowMs: baseNowMs
    });
    assert.equal(disabledBwhReport.ok, true);
    assert.equal(
      disabledBwhReport.activeAffiliates,
      baselineAffiliates - 1,
      `Disabling bwh via data/community/affiliate-overrides.json must reduce activeAffiliates from ${baselineAffiliates} to ${baselineAffiliates - 1}`
    );

    // 2b) Enabling an unconfigured provider (greencloud) via explicit affiliateOverridesPath increments count!
    const customOverridePath = join(tempDir, "custom-overrides.json");
    writeFileSync(
      customOverridePath,
      JSON.stringify({
        greencloud: { affId: "9988", affUrl: "https://greencloudvps.com/billing/aff.php?aff=9988" }
      }),
      "utf8"
    );
    const addedAffReport = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: slightSkewPath,
      socialOutDir: join(tempDir, "social-added-aff"),
      qrDir,
      communityConfigPath: configPath,
      affiliateOverridesPath: customOverridePath,
      nowMs: baseNowMs
    });
    assert.equal(addedAffReport.ok, true);
    assert.equal(addedAffReport.activeAffiliates, baselineAffiliates + 1);

    // 2c) Untrusted affUrl in runtime overrides MUST fail preflight closed!
    const evilOverridePath = join(tempDir, "evil-overrides.json");
    writeFileSync(
      evilOverridePath,
      JSON.stringify({ bwh: { affId: "86216", affUrl: "https://evil.example/steal?aff=86216" } }),
      "utf8"
    );
    const evilAffReport = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: slightSkewPath,
      socialOutDir: join(tempDir, "social-evil-aff"),
      qrDir,
      communityConfigPath: configPath,
      affiliateOverridesPath: evilOverridePath,
      nowMs: baseNowMs
    });
    assert.equal(evilAffReport.ok, false);
    assert.ok(evilAffReport.errors.some((e) => /Untrusted affiliate URL for bwh/i.test(e)));

    // 2d) Malformed runtime overrides JSON MUST fail preflight without leaking raw secrets!
    const badOverridePath = join(tempDir, "corrupt-overrides.json");
    const secretVal = "TOP_SECRET_OVERRIDE_LEAK_GUARD";
    writeFileSync(badOverridePath, `{"bwh":{"promoCode":${secretVal}}}`, "utf8");
    const corruptAffReport = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: slightSkewPath,
      socialOutDir: join(tempDir, "social-corrupt-aff"),
      qrDir,
      communityConfigPath: configPath,
      affiliateOverridesPath: badOverridePath,
      nowMs: baseNowMs
    });
    assert.equal(corruptAffReport.ok, false);
    assert.ok(corruptAffReport.errors.some((e) => /malformed JSON/i.test(e)));
    assert.equal(
      corruptAffReport.errors.join("\n").includes(secretVal),
      false,
      "Malformed runtime overrides error must never leak raw JSON content"
    );

    // 2e) CLI invocation with AFFILIATE_OVERRIDES_PATH honors runtime overrides too (non-zero exit on untrusted override)
    const cliCheck = spawnSync(
      process.execPath,
      [resolve(repoRoot, "scripts/community-ops-maintain.mjs"), "--json"],
      {
        encoding: "utf8",
        env: { ...process.env, AFFILIATE_OVERRIDES_PATH: evilOverridePath }
      }
    );
    assert.notEqual(cliCheck.status, 0, "CLI must exit non-zero when AFFILIATE_OVERRIDES_PATH has untrusted URL");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Domain 2 v7 re-audit: Finding #3 child CDP Fetch.enable/setAutoAttach protocol failure never calls Runtime.runIfWaitingForDebugger and surfaces error; Finding #4 community preflight redacts rejected affiliate URL query/fragment/credentials", async () => {
  // 1) Finding #3: Simulated child CDP session failing Fetch.enable with { id, error }
  const makeMockCdpHarness = ({
    fetchReply = { result: {} },
    autoAttachReply = { result: {} },
    omitFetchReply = false
  } = {}) => {
    const listeners = new Map();
    const rootSent = [];
    const childSent = [];
    const emit = (event, payload) => {
      for (const fn of listeners.get(event) || []) {
        fn(payload);
      }
    };
    const cdp = {
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      off(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
      async send(method, params = {}) {
        rootSent.push({ method, params });
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root-frame" } } };
        }
        if (method === "Target.sendMessageToTarget") {
          const parsed = JSON.parse(params.message);
          childSent.push({ sessionId: params.sessionId, ...parsed });
          if (parsed.method === "Fetch.enable" && !omitFetchReply) {
            queueMicrotask(() => {
              emit("Target.receivedMessageFromTarget", {
                sessionId: params.sessionId,
                message: JSON.stringify({ id: parsed.id, ...fetchReply })
              });
            });
          } else if (parsed.method === "Target.setAutoAttach") {
            queueMicrotask(() => {
              emit("Target.receivedMessageFromTarget", {
                sessionId: params.sessionId,
                message: JSON.stringify({ id: parsed.id, ...autoAttachReply })
              });
            });
          }
          return {};
        }
        return {};
      },
      async detach() {}
    };
    let routeHandler = null;
    const ctx = {
      async newCDPSession() {
        return cdp;
      },
      async route(_pattern, fn) {
        routeHandler = fn;
      },
      async unroute() {
        routeHandler = null;
      },
      on() {},
      off() {}
    };
    const page = {
      context: () => ctx,
      once() {}
    };
    return { page, emit, rootSent, childSent, getRouteHandler: () => routeHandler };
  };

  // 1a) Fetch.enable returns CDP protocol error -> NEVER sends Runtime.runIfWaitingForDebugger & surfaces failure!
  {
    const harness = makeMockCdpHarness({
      fetchReply: { error: { code: -32000, message: "Fetch.enable failed" } }
    });
    const surfacedErrors = [];
    const cleanup = await installRegistrationNavGuard(harness.page, "bwh", null, {
      onGuardError(err, detail) {
        surfacedErrors.push({ message: err.message, detail });
      }
    });
    try {
      harness.emit("Target.attachedToTarget", {
        sessionId: "child-sid-1",
        targetInfo: { targetId: "iframe-target-1", type: "iframe" },
        waitingForDebugger: true
      });
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(
        harness.childSent.some((m) => m.method === "Fetch.enable"),
        true,
        "Child Fetch.enable must be sent"
      );
      assert.equal(
        harness.childSent.some((m) => m.method === "Target.setAutoAttach"),
        false,
        "Target.setAutoAttach must not run after Fetch.enable protocol error"
      );
      assert.equal(
        harness.childSent.some((m) => m.method === "Runtime.runIfWaitingForDebugger"),
        false,
        "Runtime.runIfWaitingForDebugger MUST NEVER be sent when Fetch.enable returns msg.error"
      );
      assert.equal(cleanup.isGuardBroken(), true);
      assert.equal(surfacedErrors.length, 1);
      assert.match(surfacedErrors[0].message, /Fetch\.enable failed/);
      assert.equal(surfacedErrors[0].detail.sessionId, "child-sid-1");
      assert.equal(cleanup.getGuardErrors().length, 1);
      assert.throws(() => cleanup.assertHealthy("pre-fill"), /Fetch\.enable failed/);

      // Subsequent navigation on broken guard MUST abort fail-closed via both Fetch.requestPaused and ctx.route!
      harness.emit("Fetch.requestPaused", {
        requestId: "req-after-break",
        resourceType: "Document",
        frameId: "root-frame",
        request: { url: "https://bwh81.net/register.php" }
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(
        harness.rootSent.some(
          (m) =>
            m.method === "Fetch.failRequest" &&
            m.params?.requestId === "req-after-break" &&
            m.params?.errorReason === "BlockedByClient"
        ),
        true,
        "Broken guard must fail closed on subsequent Document Fetch.requestPaused"
      );

      let abortedReason = "";
      await harness.getRouteHandler()({
        request: () => ({
          isNavigationRequest: () => true,
          url: () => "https://bwh81.net/register.php",
          frame: () => null
        }),
        async abort(reason) {
          abortedReason = reason;
        }
      });
      assert.equal(abortedReason, "blockedbyclient", "Broken guard must abort ctx.route navigations");
    } finally {
      await cleanup();
    }
  }

  // 1b) Target.setAutoAttach returns protocol error on child page target -> NEVER resumes & closes page target!
  {
    const harness = makeMockCdpHarness({
      fetchReply: { result: {} },
      autoAttachReply: { error: { code: -32000, message: "Target.setAutoAttach failed" } }
    });
    const cleanup = await installRegistrationNavGuard(harness.page, "bwh", null);
    try {
      harness.emit("Target.attachedToTarget", {
        sessionId: "child-page-sid",
        targetInfo: { targetId: "popup-target-99", type: "page" },
        waitingForDebugger: true
      });
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(
        harness.childSent.some((m) => m.method === "Runtime.runIfWaitingForDebugger"),
        false,
        "Runtime.runIfWaitingForDebugger MUST NEVER be sent when Target.setAutoAttach fails"
      );
      assert.equal(
        harness.rootSent.some(
          (m) => m.method === "Target.closeTarget" && m.params?.targetId === "popup-target-99"
        ),
        true,
        "Failed child page target must be closed via Target.closeTarget"
      );
      assert.equal(cleanup.isGuardBroken(), true);
      assert.match(cleanup.getGuardErrors()[0].message, /Target\.setAutoAttach failed/);
    } finally {
      await cleanup();
    }
  }

  // 1c) Timeout waiting for Fetch.enable reply -> NEVER resumes & surfaces timeout failure!
  {
    const harness = makeMockCdpHarness({ omitFetchReply: true });
    const cleanup = await installRegistrationNavGuard(harness.page, "bwh", null, {
      childCommandTimeoutMs: 40
    });
    try {
      harness.emit("Target.attachedToTarget", {
        sessionId: "child-timeout-sid",
        targetInfo: { targetId: "iframe-timeout", type: "iframe" },
        waitingForDebugger: true
      });
      await new Promise((r) => setTimeout(r, 90));

      assert.equal(
        harness.childSent.some((m) => m.method === "Runtime.runIfWaitingForDebugger"),
        false,
        "Runtime.runIfWaitingForDebugger MUST NEVER be sent when Fetch.enable times out"
      );
      assert.equal(cleanup.isGuardBroken(), true);
      assert.match(cleanup.getGuardErrors()[0].message, /timed out/i);
    } finally {
      await cleanup();
    }
  }

  // 1d) Positive control: both Fetch.enable AND Target.setAutoAttach succeed -> Runtime.runIfWaitingForDebugger IS sent!
  {
    const harness = makeMockCdpHarness({
      fetchReply: { result: {} },
      autoAttachReply: { result: {} }
    });
    const cleanup = await installRegistrationNavGuard(harness.page, "bwh", null);
    try {
      harness.emit("Target.attachedToTarget", {
        sessionId: "child-ok-sid",
        targetInfo: { targetId: "iframe-ok", type: "iframe" },
        waitingForDebugger: true
      });
      await new Promise((r) => setTimeout(r, 30));

      assert.deepEqual(
        harness.childSent.map((m) => m.method),
        ["Fetch.enable", "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger"]
      );
      assert.equal(cleanup.isGuardBroken(), false);
      assert.equal(cleanup.getGuardErrors().length, 0);
    } finally {
      await cleanup();
    }
  }

  // 2) Finding #4: redactUrlForDiagnostics & community-ops-maintain NEVER echo ?ref= / fragments / credentials
  assert.equal(
    redactUrlForDiagnostics("https://evil.example/steal?ref=secret123#frag"),
    "https://evil.example/steal (query redacted)"
  );
  assert.equal(
    redactUrlForDiagnostics("https://alice:topsecret@evil.example/steal?ref=tok999"),
    "https://evil.example/steal (credentials and query redacted)"
  );
  assert.equal(
    redactUrlForDiagnostics("https://alice:topsecret@evil.example/steal"),
    "https://evil.example/steal (credentials redacted)"
  );
  assert.equal(redactUrlForDiagnostics("https://evil.example/steal"), "https://evil.example/steal");
  assert.equal(redactUrlForDiagnostics("not-a-valid-url?ref=secret"), "[invalid-url]");
  assert.equal(redactUrlForDiagnostics("javascript:alert('secret')"), "[non-http-url:javascript]");

  const tempDir = mkdtempSync(join(tmpdir(), "radar-v7-redact-"));
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const { createHash } = await import("node:crypto");
  try {
    const opsRoot = join(tempDir, "ops-root");
    const qrDir = join(opsRoot, "apps/web/public/community");
    const communityDir = join(opsRoot, "data/community");
    mkdirSync(qrDir, { recursive: true });
    mkdirSync(communityDir, { recursive: true });

    const qrPng = renderBattleCardPng({
      date: "2026-11-28",
      totalSkus: 2,
      availableSkus: 2,
      residentialAvailable: 1,
      cnOptAvailable: 1,
      restocks24h: 1,
      priceDrops24h: 0,
      signals24h: 1,
      lowestResidentialCny: 68,
      lowestCnOptCny: 90,
      regionalBreakdown: [{ region: "US", count: 2 }],
      topHighlights: []
    });
    writeFileSync(join(qrDir, "wechat-group-1.png"), qrPng);
    writeFileSync(
      join(qrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-27T12:00:00.000Z",
        expiresAt: "2026-12-05T12:00:00.000Z",
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: createHash("sha256").update(qrPng).digest("hex"),
            exportedAt: "2026-11-27T12:00:00.000Z",
            expiresAt: "2026-12-05T12:00:00.000Z"
          }
        }
      })
    );
    const configPath = join(communityDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] }));

    const snapPath = join(tempDir, "snap.json");
    writeFileSync(snapPath, JSON.stringify(makeValidOpsSnapshot("2026-11-28T11:55:00.000Z")), "utf8");

    const secretAffOverridePath = join(tempDir, "secret-evil-aff.json");
    writeFileSync(
      secretAffOverridePath,
      JSON.stringify({
        bwh: {
          affId: "86216",
          affUrl: "https://opsuser:SUPER_SECRET_PASS@evil.example/ref?ref=SECRET_TOKEN_XYZ#frag_999"
        }
      }),
      "utf8"
    );

    const report = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: snapPath,
      socialOutDir: join(tempDir, "social"),
      qrDir,
      communityConfigPath: configPath,
      affiliateOverridesPath: secretAffOverridePath,
      nowMs: Date.parse("2026-11-28T12:00:00.000Z")
    });
    assert.equal(report.ok, false);
    const serialized = JSON.stringify(report);
    assert.match(serialized, /Untrusted affiliate URL for bwh: https:\/\/evil\.example\/ref \(credentials and query redacted\)/);
    for (const leakedToken of ["SUPER_SECRET_PASS", "opsuser", "SECRET_TOKEN_XYZ", "ref=", "frag_999"]) {
      assert.equal(
        serialized.includes(leakedToken),
        false,
        `Diagnostics MUST NOT leak rejected URL token "${leakedToken}"`
      );
    }

    const cliRes = spawnSync(
      process.execPath,
      [resolve(repoRoot, "scripts/community-ops-maintain.mjs"), "--json"],
      {
        encoding: "utf8",
        env: { ...process.env, AFFILIATE_OVERRIDES_PATH: secretAffOverridePath }
      }
    );
    assert.notEqual(cliRes.status, 0);
    for (const leakedToken of ["SUPER_SECRET_PASS", "opsuser", "SECRET_TOKEN_XYZ", "ref=", "frag_999"]) {
      assert.equal(
        (cliRes.stdout + cliRes.stderr).includes(leakedToken),
        false,
        `CLI --json output MUST NOT leak rejected URL token "${leakedToken}"`
      );
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Domain 2 v7 re-audit (real headless Chrome non-CDP): Finding #2 omitted/empty <form> action, Finding #5 <base data-href href>, Finding #6 Windows-1252 Montréal preservation", async () => {
  // Unit checks for Findings #2, #5, #6
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head><base data-href="metadata/" href="nested/"></head><body></body></html>',
      "https://bwh81.net/portal/welcome"
    ),
    '<html><head><base data-href="metadata/" href="https://bwh81.net/portal/nested/"></head><body></body></html>'
  );
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head><base data-href="metadata/" x-href="x/"></head><body></body></html>',
      "https://bwh81.net/portal/welcome"
    ),
    '<html><head><base href="https://bwh81.net/portal/welcome" data-href="metadata/" x-href="x/"></head><body></body></html>'
  );
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head></head><body><form method="post"></form><form data-action="/nope" method="post"></form><form method="post" action=""></form><form method="post" action="   "></form><form method="post" action></form><form method="post" action="next"></form></body></html>',
      "https://bwh81.net/portal/default"
    ),
    '<html><head><base href="https://bwh81.net/portal/default" /></head><body><form action="https://bwh81.net/portal/default" method="post"></form><form action="https://bwh81.net/portal/default" data-action="/nope" method="post"></form><form method="post" action="https://bwh81.net/portal/default"></form><form method="post" action="https://bwh81.net/portal/default"></form><form method="post" action="https://bwh81.net/portal/default"></form><form method="post" action="next"></form></body></html>'
  );
  // Inline script/comment/template <form> MUST NOT be modified!
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<!-- <form method="post"> --><script>const f = "<form method=post>";</script><template><template></template><form method="post"></form></template><head></head><body><form method="post"></form></body>',
      "https://bwh81.net/portal/default"
    ),
    '<!-- <form method="post"> --><script>const f = "<form method=post>";</script><template><template></template><form method="post"></form></template><head><base href="https://bwh81.net/portal/default" /></head><body><form action="https://bwh81.net/portal/default" method="post"></form></body>'
  );

  // Buffer-level Windows-1252 & UTF-16LE preservation
  const win1252Input = Buffer.from(
    '<!doctype html><html><head><title>Montr\xe9al</title></head><body><h1>Montr\xe9al</h1><form method="post"></form></body></html>',
    "latin1"
  );
  const win1252Out = injectOrRewriteHtmlBaseHref(win1252Input, "https://bwh81.net/portal/montreal", {
    contentType: "text/html; charset=windows-1252"
  });
  assert.equal(Buffer.isBuffer(win1252Out), true);
  assert.equal(win1252Out.includes(Buffer.from([0xef, 0xbf, 0xbd])), false, "Must NOT emit UTF-8 replacement bytes");
  assert.equal(
    win1252Out.toString("latin1"),
    '<!doctype html><html><head><base href="https://bwh81.net/portal/montreal" /><title>Montr\xe9al</title></head><body><h1>Montr\xe9al</h1><form action="https://bwh81.net/portal/montreal" method="post"></form></body></html>'
  );

  const utf16Input = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('<html><head></head><body>Montréal<form method="post"></form></body></html>', "utf16le")
  ]);
  const utf16Out = injectOrRewriteHtmlBaseHref(utf16Input, "https://bwh81.net/portal/utf16", {
    contentType: "text/html; charset=utf-16le"
  });
  assert.equal(utf16Out[0], 0xff);
  assert.equal(utf16Out[1], 0xfe);
  assert.equal(
    new TextDecoder("utf-16le").decode(utf16Out),
    '<html><head><base href="https://bwh81.net/portal/utf16" /></head><body>Montréal<form action="https://bwh81.net/portal/utf16" method="post"></form></body></html>'
  );

  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const hasLocalChrome = existsSync(macChrome);
  const { chromium } = await import("playwright-core");
  const workDir = mkdtempSync(join(tmpdir(), "radar-v7-chrome-"));
  let browser = null;
  let proxyServer = null;
  let trustedTls = null;
  try {
    const keyPath = join(workDir, "key.pem");
    const certPath = join(workDir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=bwh81.net"
      ],
      { stdio: "ignore" }
    );
    const tlsOpts = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
    const hits = [];

    trustedTls = https.createServer(tlsOpts, (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        hits.push({ url: req.url, method: req.method, body });

        // Finding #2: /start-default -> 302 /step2-default -> 302 /portal/default
        if (req.url === "/start-default") {
          if (req.method === "POST") {
            res.writeHead(500, { "content-type": "text/html; charset=utf-8" });
            res.end('<h1 id="res">WRONG_POST_TO_START_DEFAULT</h1>');
            return;
          }
          res.writeHead(302, { Location: "/step2-default" });
          res.end();
          return;
        }
        if (req.url === "/step2-default") {
          res.writeHead(302, { Location: "/portal/default" });
          res.end();
          return;
        }
        if (req.url === "/portal/default") {
          if (req.method === "POST") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<h1 id="post-res">PORTAL_DEFAULT_POST:${body}</h1>`);
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><title>Default Action</title></head><body>
            <form id="f-omitted" method="post"><input name="case" value="omitted"><button id="btn-omitted" type="submit">Go1</button></form>
            <form id="f-empty" method="post" action=""><input name="case" value="empty"><button id="btn-empty" type="submit">Go2</button></form>
            <form id="f-data" data-action="/wrong" method="post"><input name="case" value="data-action"><button id="btn-data" type="submit">Go3</button></form>
          </body></html>`);
          return;
        }

        // Finding #5: /start-base-datahref -> 302 /step2-base -> 302 /portal/welcome with <base data-href="metadata/" href="nested/">
        if (req.url === "/start-base-datahref") {
          res.writeHead(302, { Location: "/step2-base" });
          res.end();
          return;
        }
        if (req.url === "/step2-base") {
          res.writeHead(302, { Location: "/portal/welcome" });
          res.end();
          return;
        }
        if (req.url === "/portal/welcome") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><base data-href="metadata/" href="nested/"></head><body>
            <a id="nested-account" href="account">Account</a>
          </body></html>`);
          return;
        }
        if (req.url === "/portal/nested/account") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end('<h1 id="nested-ok">PORTAL_NESTED_ACCOUNT_200</h1>');
          return;
        }

        // Finding #6: /start-win1252 -> 302 /step2-win1252 -> 302 /portal/montreal (Windows-1252 Montréal)
        if (req.url === "/start-win1252") {
          res.writeHead(302, { Location: "/step2-win1252" });
          res.end();
          return;
        }
        if (req.url === "/step2-win1252") {
          res.writeHead(302, { Location: "/portal/montreal" });
          res.end();
          return;
        }
        if (req.url === "/portal/montreal") {
          if (req.method === "POST") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<h1 id="m-post">MONTREAL_POST_OK:${body}</h1>`);
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=windows-1252" });
          res.end(
            Buffer.from(
              '<!doctype html><html><head><title>Montr\xe9al</title></head><body>' +
                '<h1 id="city">Montr\xe9al</h1>' +
                '<a id="m-link" href="account">Account</a>' +
                '<form id="m-form" method="post"><input name="zone" value="ca"><button id="m-submit" type="submit">Go</button></form>' +
                "</body></html>",
              "latin1"
            )
          );
          return;
        }
        if (req.url === "/portal/account") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end('<h1 id="pa">PORTAL_ACCOUNT_200</h1>');
          return;
        }

        res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
        res.end(`<h1 id="err404">NOT_FOUND:${req.url}</h1>`);
      });
    });
    await new Promise((r) => trustedTls.listen(0, "127.0.0.1", r));

    proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      const host = String(req.url || "").split(":")[0].toLowerCase();
      if (host !== "bwh81.net") {
        clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = net.connect(trustedTls.address().port, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));

    browser = await chromium.launch(
      hasLocalChrome ? { headless: true, executablePath: macChrome } : { headless: true }
    );
    const nonCdpCtx = await browser.newContext({
      proxy: { server: `http://127.0.0.1:${proxyServer.address().port}` },
      ignoreHTTPSErrors: true
    });
    const page = await nonCdpCtx.newPage();
    const nonCdpPageShim = {
      context: () => ({
        route: nonCdpCtx.route.bind(nonCdpCtx),
        unroute: nonCdpCtx.unroute.bind(nonCdpCtx)
      }),
      route: page.route.bind(page),
      unroute: page.unroute.bind(page),
      mainFrame: page.mainFrame.bind(page)
    };
    const cleanup = await installRegistrationNavGuard(nonCdpPageShim, "bwh", null);

    try {
      // Finding #2: Omitted action, empty action="", and data-action-only forms ALL post to /portal/default!
      for (const [btnSel, expectedBody] of [
        ["#btn-omitted", "case=omitted"],
        ["#btn-empty", "case=empty"],
        ["#btn-data", "case=data-action"]
      ]) {
        await page.goto("https://bwh81.net/start-default", { waitUntil: "load" });
        const [postResp] = await Promise.all([
          page.waitForResponse(
            (r) => r.url() === "https://bwh81.net/portal/default" && r.request().method() === "POST"
          ),
          page.click(btnSel)
        ]);
        assert.equal(postResp.status(), 200);
        assert.equal(await page.textContent("#post-res"), `PORTAL_DEFAULT_POST:${expectedBody}`);
      }
      assert.equal(
        hits.some((h) => h.url === "/start-default" && h.method === "POST"),
        false,
        "Default-action <form> must NEVER POST to pre-redirect /start-default"
      );

      // Finding #5: <base data-href="metadata/" href="nested/"> resolves <a href="account"> to /portal/nested/account!
      await page.goto("https://bwh81.net/start-base-datahref", { waitUntil: "load" });
      const [nestedResp] = await Promise.all([
        page.waitForResponse((r) => r.url() === "https://bwh81.net/portal/nested/account"),
        page.click("#nested-account")
      ]);
      assert.equal(nestedResp.status(), 200);
      assert.equal(await page.textContent("#nested-ok"), "PORTAL_NESTED_ACCOUNT_200");
      assert.equal(
        hits.some((h) => h.url === "/nested/account" || h.url === "/portal/metadata/account"),
        false,
        "Must resolve via real href='nested/' relative to /portal/welcome, not data-href or root"
      );

      // Finding #6: Windows-1252 Montréal renders cleanly without Mojibake/U+FFFD AND resolves links/forms!
      await page.goto("https://bwh81.net/start-win1252", { waitUntil: "load" });
      assert.equal(await page.textContent("#city"), "Montréal");
      assert.equal(await page.title(), "Montréal");

      const [mLinkResp] = await Promise.all([
        page.waitForResponse((r) => r.url() === "https://bwh81.net/portal/account"),
        page.click("#m-link")
      ]);
      assert.equal(mLinkResp.status(), 200);
      assert.equal(await page.textContent("#pa"), "PORTAL_ACCOUNT_200");

      await page.goto("https://bwh81.net/start-win1252", { waitUntil: "load" });
      assert.equal(await page.textContent("#city"), "Montréal");
      const [mFormResp] = await Promise.all([
        page.waitForResponse(
          (r) => r.url() === "https://bwh81.net/portal/montreal" && r.request().method() === "POST"
        ),
        page.click("#m-submit")
      ]);
      assert.equal(mFormResp.status(), 200);
      assert.equal(await page.textContent("#m-post"), "MONTREAL_POST_OK:zone=ca");
    } finally {
      await cleanup();
      await nonCdpCtx.close();
    }
  } finally {
    if (browser) await browser.close();
    if (proxyServer) proxyServer.close();
    if (trustedTls) trustedTls.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("Domain 2 v8 re-audit: Finding #2 local QR ?query#fragment lookup & redaction; Finding #3 root & popup Target.setAutoAttach rejection fails assertHealthy() closed", async () => {
  // 1) Finding #2: redactUrlForDiagnostics redacts local ?query#fragment & auditEffectiveCommunityQrs strips query/fragment on lookup
  assert.equal(
    redactUrlForDiagnostics("/community/qr.png?ref=TEST_LOCAL#TEST_LOCAL_FRAGMENT"),
    "/community/qr.png (query redacted)"
  );
  assert.equal(
    redactUrlForDiagnostics("./community/qr.png?ref=TEST_LOCAL#TEST_LOCAL_FRAGMENT"),
    "./community/qr.png (query redacted)"
  );
  assert.equal(redactUrlForDiagnostics("/community/qr.png"), "/community/qr.png");
  assert.equal(
    redactUrlForDiagnostics("/community/../secret.png?ref=TEST_LOCAL#TEST_LOCAL_FRAGMENT"),
    "/secret.png (query redacted)"
  );

  const tempDir = mkdtempSync(join(tmpdir(), "radar-v8-qr-"));
  const { createHash } = await import("node:crypto");
  try {
    const opsRoot = join(tempDir, "ops-root");
    const qrDir = join(opsRoot, "apps/web/public/community");
    const communityDir = join(opsRoot, "data/community");
    mkdirSync(qrDir, { recursive: true });
    mkdirSync(communityDir, { recursive: true });

    const qrPng = renderBattleCardPng({
      date: "2026-11-28",
      totalSkus: 2,
      availableSkus: 2,
      residentialAvailable: 1,
      cnOptAvailable: 1,
      restocks24h: 1,
      priceDrops24h: 0,
      signals24h: 1,
      lowestResidentialCny: 68,
      lowestCnOptCny: 90,
      regionalBreakdown: [{ region: "US", count: 2 }],
      topHighlights: []
    });
    writeFileSync(join(qrDir, "qr.png"), qrPng);
    writeFileSync(
      join(qrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-27T12:00:00.000Z",
        expiresAt: "2026-12-05T12:00:00.000Z",
        groups: {
          "1": {
            file: "qr.png",
            sha256: createHash("sha256").update(qrPng).digest("hex"),
            exportedAt: "2026-11-27T12:00:00.000Z",
            expiresAt: "2026-12-05T12:00:00.000Z"
          }
        }
      })
    );

    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");

    // 1a) Existing local QR with ?ref=...#... MUST resolve cleanly to qr.png and pass!
    const validCfgPath = join(communityDir, "config-valid.json");
    writeFileSync(
      validCfgPath,
      JSON.stringify({
        wechatQrUrl: "/community/qr.png?ref=TEST_LOCAL#TEST_LOCAL_FRAGMENT",
        wechatGroupQrUrls: ["/community/qr.png?ref=TEST_LOCAL#TEST_LOCAL_FRAGMENT"]
      })
    );
    const validAudit = auditEffectiveCommunityQrs({
      rootDir: opsRoot,
      qrDir,
      communityConfigPath: validCfgPath,
      nowMs
    });
    assert.equal(validAudit.ok, true, `Expected local QR with ?query#fragment to resolve cleanly: ${validAudit.errors.join("; ")}`);
    assert.equal(validAudit.wechatQrs.length, 1);
    assert.equal(validAudit.wechatQrs[0].fileName, "qr.png");
    assert.equal(JSON.stringify(validAudit).includes("TEST_LOCAL"), false);

    // 1b) Missing local QR with ?ref=TEST_LOCAL#TEST_LOCAL_FRAGMENT MUST NOT leak query or fragment in errors OR JSON report!
    const missingCfgPath = join(communityDir, "config-missing.json");
    writeFileSync(
      missingCfgPath,
      JSON.stringify({
        wechatQrUrl: "/community/missing-qr.png?ref=TEST_LOCAL#TEST_LOCAL_FRAGMENT",
        wechatGroupQrUrls: ["/community/missing-qr.png?ref=TEST_LOCAL#TEST_LOCAL_FRAGMENT"]
      })
    );
    const snapPath = join(tempDir, "snap.json");
    writeFileSync(snapPath, JSON.stringify(makeValidOpsSnapshot("2026-11-28T11:55:00.000Z")), "utf8");
    const missingReport = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: snapPath,
      socialOutDir: join(tempDir, "social-missing"),
      qrDir,
      communityConfigPath: missingCfgPath,
      nowMs
    });
    assert.equal(missingReport.ok, false);
    const missingJson = JSON.stringify(missingReport);
    assert.match(missingJson, /missing-qr\.png/);
    for (const secretTok of ["TEST_LOCAL", "TEST_LOCAL_FRAGMENT", "?ref=", "#"]) {
      assert.equal(
        missingJson.includes(secretTok),
        false,
        `Missing local QR report MUST NOT leak "${secretTok}"`
      );
    }

    // 1c) Traversal local QR paths (literal & percent-encoded) with ?ref=...#... MUST be rejected without leaking query/fragment!
    const travCfgPath = join(communityDir, "config-trav.json");
    writeFileSync(
      travCfgPath,
      JSON.stringify({
        wechatQrUrl: "/community/%2e%2e/secret.png?ref=TEST_TRAV#TEST_TRAV_FRAG",
        wechatGroupQrUrls: ["/community/%2e%2e/secret.png?ref=TEST_TRAV#TEST_TRAV_FRAG"]
      })
    );
    const travAudit = auditEffectiveCommunityQrs({
      rootDir: opsRoot,
      qrDir,
      communityConfigPath: travCfgPath,
      nowMs
    });
    assert.equal(travAudit.ok, false);
    assert.equal(travAudit.wechatQrs[0].reason, "invalid_path");
    const travJson = JSON.stringify(travAudit);
    assert.equal(travJson.includes("TEST_TRAV"), false);
    assert.equal(travJson.includes("TEST_TRAV_FRAG"), false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  // 2) Finding #3: Root Target.setAutoAttach rejection marks guard broken, populates getGuardErrors(), fails assertHealthy(), and blocks subsequent navigations!
  {
    const listeners = new Map();
    const rootSent = [];
    let routeHandler = null;
    const cdp = {
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      off(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
      async send(method, params = {}) {
        rootSent.push({ method, params });
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root-frame" } } };
        }
        if (method === "Target.setAutoAttach") {
          throw new Error("Protocol error: root Target.setAutoAttach rejected");
        }
        return {};
      },
      async detach() {}
    };
    const ctx = {
      async newCDPSession() {
        return cdp;
      },
      async route(_pattern, fn) {
        routeHandler = fn;
      },
      async unroute() {
        routeHandler = null;
      },
      on() {},
      off() {}
    };
    const page = { context: () => ctx, once() {} };
    const surfaced = [];

    const cleanup = await installRegistrationNavGuard(page, "bwh", null, {
      onGuardError(err, detail) {
        surfaced.push({ message: err.message, detail });
      }
    });
    try {
      assert.equal(cleanup.isGuardBroken(), true, "Root Target.setAutoAttach rejection MUST mark guard broken");
      assert.equal(cleanup.getGuardErrors().length, 1);
      assert.match(cleanup.getGuardErrors()[0].message, /Target\.setAutoAttach/);
      assert.equal(surfaced.length, 1);
      assert.equal(surfaced[0].detail.scope, "root");
      assert.throws(() => cleanup.assertHealthy("pre-fill"), /Target\.setAutoAttach/);

      // Subsequent Document Fetch.requestPaused MUST fail closed!
      for (const fn of listeners.get("Fetch.requestPaused") || []) {
        fn({
          requestId: "req-after-root-autoattach-fail",
          resourceType: "Document",
          frameId: "root-frame",
          request: { url: "https://bwh81.net/register.php" }
        });
      }
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        rootSent.some(
          (m) =>
            m.method === "Fetch.failRequest" &&
            m.params?.requestId === "req-after-root-autoattach-fail" &&
            m.params?.errorReason === "BlockedByClient"
        ),
        true,
        "Root Target.setAutoAttach failure must fail closed on subsequent Document Fetch.requestPaused"
      );

      // Subsequent ctx.route navigation MUST abort fail-closed!
      let abortedReason = "";
      await routeHandler({
        request: () => ({
          isNavigationRequest: () => true,
          url: () => "https://bwh81.net/register.php",
          frame: () => null
        }),
        async abort(reason) {
          abortedReason = reason;
        }
      });
      assert.equal(abortedReason, "blockedbyclient");
    } finally {
      await cleanup();
    }
  }

  // 2b) Popup page Target.setAutoAttach rejection also marks guard broken & fails assertHealthy()!
  {
    let pageListener = null;
    const makeMockCdp = ({ failAutoAttach = false } = {}) => ({
      on() {},
      off() {},
      async send(method) {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
        if (method === "Target.setAutoAttach" && failAutoAttach) {
          throw new Error("Protocol error: popup Target.setAutoAttach rejected");
        }
        return {};
      },
      async detach() {}
    });
    const rootPage = { id: "root", context: () => ctx, once() {} };
    const popupPage = { id: "popup", context: () => ctx, once() {} };
    const ctx = {
      async newCDPSession(target) {
        return makeMockCdp({ failAutoAttach: target === popupPage });
      },
      async route() {},
      async unroute() {},
      on(ev, fn) {
        if (ev === "page") pageListener = fn;
      },
      off() {}
    };
    const cleanup = await installRegistrationNavGuard(rootPage, "bwh", null);
    try {
      assert.equal(cleanup.isGuardBroken(), false);
      pageListener(popupPage);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(cleanup.isGuardBroken(), true, "Popup Target.setAutoAttach rejection MUST mark guard broken");
      assert.equal(cleanup.getGuardErrors().length, 1);
      assert.equal(cleanup.getGuardErrors()[0].scope, "popup");
      assert.throws(() => cleanup.assertHealthy("popup-fill"), /Target\.setAutoAttach/);
    } finally {
      await cleanup();
    }
  }
});

test("Domain 2 v8 re-audit (real headless Chrome non-CDP): Finding #4 <button|input formaction=''>, Finding #5 <template><script type='application/json'>{'html':'<template>'}</script></template>, Finding #6 <base href='Montr&eacute;al/'>", async () => {
  // Unit checks for Findings #4, #5, #6
  assert.equal(
    decodeHtmlEntities("Montr&eacute;al/&Eacute;t&eacute;/M&uuml;nchen/Espa&ntilde;a/Fran&ccedil;ais/&agrave;/?a=1&amp;b=2&copy=3"),
    "Montréal/Été/München/España/Français/à/?a=1&b=2&copy=3"
  );

  // Finding #4 unit: empty/valueless formaction on <button>/<input> rewritten; data-formaction and non-empty untouched
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head></head><body><form method="post" action="/other"><button type="submit" formaction="">A</button><button type="submit" formaction="   ">B</button><button type="submit" formaction>C</button><button type="submit" data-formaction="">D</button><button type="submit" formaction="keep">E</button><input type="submit" formaction=""><input type="submit" value="NoAttr"></form></body></html>',
      "https://bwh81.net/demo/end"
    ),
    '<html><head><base href="https://bwh81.net/demo/end" /></head><body><form method="post" action="/other"><button type="submit" formaction="https://bwh81.net/demo/end">A</button><button type="submit" formaction="https://bwh81.net/demo/end">B</button><button type="submit" formaction="https://bwh81.net/demo/end">C</button><button type="submit" data-formaction="">D</button><button type="submit" formaction="keep">E</button><input type="submit" formaction="https://bwh81.net/demo/end"><input type="submit" value="NoAttr"></form></body></html>'
  );

  // Finding #5 unit: literal <template> inside <script type="application/json"> (and raw-text/comments) inside <template> does NOT corrupt templateDepth
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head></head><body><template><script type="application/json">{"html":"<template>"}</script><textarea><template></textarea><style>/* <template> */</style><!-- <template> --><form method="post"></form></template><form method="post"></form></body></html>',
      "https://bwh81.net/demo/end"
    ),
    '<html><head><base href="https://bwh81.net/demo/end" /></head><body><template><script type="application/json">{"html":"<template>"}</script><textarea><template></textarea><style>/* <template> */</style><!-- <template> --><form method="post"></form></template><form action="https://bwh81.net/demo/end" method="post"></form></body></html>'
  );

  // Domain 2 v9 Finding #3 unit: unquoted trailing '/' (data-root=/assets/>) is part of the attribute value,
  // NOT a self-closing solidus, AND HTML raw-text elements (<script>, <style>, <textarea>, <title>, <noscript>)
  // are NEVER self-closing even with explicit '/>'.
  assert.equal(
    parseHtmlTagAttributes('<script type="application/json" data-root=/assets/>').isSelfClosing,
    false
  );
  assert.equal(
    parseHtmlTagAttributes('<script type="application/json" data-root=/assets/>').attrs.find(
      (a) => a.name === "data-root"
    )?.rawValue,
    "/assets/"
  );
  assert.equal(parseHtmlTagAttributes("<template data-root=/assets/>").isSelfClosing, false);
  assert.equal(parseHtmlTagAttributes("<div a=/>").isSelfClosing, false);
  assert.equal(parseHtmlTagAttributes('<div data-path="/a/b/">').isSelfClosing, false);
  assert.equal(parseHtmlTagAttributes("<div / >").isSelfClosing, false);
  assert.equal(parseHtmlTagAttributes("<div data-root=/assets/ />").isSelfClosing, true);
  assert.equal(parseHtmlTagAttributes('<input type="text"/>').isSelfClosing, true);
  assert.equal(parseHtmlTagAttributes("<input disabled/>").isSelfClosing, true);

  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head></head><body><template><script type="application/json" data-root=/assets/>{"html":"<template>"}</script><script type="application/json" />{"html":"<template>"}</script><style data-root=/assets/>/* <template> */</style><textarea data-root=/assets/><template></textarea><title data-root=/assets/><template></title><noscript data-root=/assets/><template></noscript></template><template data-root=/assets/><form method="post" action=""></form></template><form method="post" action=""></form></body></html>',
      "https://bwh81.net/demo/tpl-end"
    ),
    '<html><head><base href="https://bwh81.net/demo/tpl-end" /></head><body><template><script type="application/json" data-root=/assets/>{"html":"<template>"}</script><script type="application/json" />{"html":"<template>"}</script><style data-root=/assets/>/* <template> */</style><textarea data-root=/assets/><template></textarea><title data-root=/assets/><template></title><noscript data-root=/assets/><template></noscript></template><template data-root=/assets/><form method="post" action=""></form></template><form method="post" action="https://bwh81.net/demo/tpl-end"></form></body></html>'
  );

  // Domain 2 v10 Finding #4 unit: HTML5 foreign content (<svg>, <math>) supports XML self-closing tags
  // such as <svg><title /></svg>, <svg><g><title /></g></svg>, <svg><style /><script /></svg>, <math><title /></math>
  // while outside foreign content (including after self-closing <svg />) HTML raw-text/RCDATA tags remain non-self-closing.
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head></head><body><svg><title /></svg><form method="post" action=""></form></body></html>',
      "https://bwh81.net/demo/tpl-end"
    ),
    '<html><head><base href="https://bwh81.net/demo/tpl-end" /></head><body><svg><title /></svg><form method="post" action="https://bwh81.net/demo/tpl-end"></form></body></html>'
  );
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head></head><body><svg><g><title /></g></svg><svg><title>Chart</title></svg><svg><title>Unclosed</svg><svg><style /><script /><textarea /><noscript /></svg><math><title /></math><template><svg><title /></svg></template><form method="post" action=""></form></body></html>',
      "https://bwh81.net/demo/tpl-end"
    ),
    '<html><head><base href="https://bwh81.net/demo/tpl-end" /></head><body><svg><g><title /></g></svg><svg><title>Chart</title></svg><svg><title>Unclosed</svg><svg><style /><script /><textarea /><noscript /></svg><math><title /></math><template><svg><title /></svg></template><form method="post" action="https://bwh81.net/demo/tpl-end"></form></body></html>'
  );
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head></head><body><svg /><title>Normal HTML Title</title><form method="post" action=""></form></body></html>',
      "https://bwh81.net/demo/tpl-end"
    ),
    '<html><head><base href="https://bwh81.net/demo/tpl-end" /></head><body><svg /><title>Normal HTML Title</title><form method="post" action="https://bwh81.net/demo/tpl-end"></form></body></html>'
  );
  // Outside foreign content (after self-closing <svg />), <title /> is HTML RCDATA and does NOT self-close (matches Chrome).
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head></head><body><svg /><title /><form method="post" action=""></form></body></html>',
      "https://bwh81.net/demo/tpl-end"
    ),
    '<html><head><base href="https://bwh81.net/demo/tpl-end" /></head><body><svg /><title /><form method="post" action=""></form></body></html>'
  );
  // SVG <script> string containing <form> is NOT rewritten; HTML integration point <foreignObject> & breakout <div> ARE rewritten.
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head></head><body><svg><script>const x = "<form method=post action=>";</script><foreignObject><form id="fo" method="post" action=""></form></foreignObject><title /></svg><svg><path d="M0 0"/><div><form id="brk" method="post" action=""></form></div></body></html>',
      "https://bwh81.net/demo/tpl-end"
    ),
    '<html><head><base href="https://bwh81.net/demo/tpl-end" /></head><body><svg><script>const x = "<form method=post action=>";</script><foreignObject><form id="fo" method="post" action="https://bwh81.net/demo/tpl-end"></form></foreignObject><title /></svg><svg><path d="M0 0"/><div><form id="brk" method="post" action="https://bwh81.net/demo/tpl-end"></form></div></body></html>'
  );

  // Finding #6 unit: HTML named entities in <base href> decoded BEFORE URL resolution
  assert.equal(
    injectOrRewriteHtmlBaseHref(
      '<html><head><base href="Montr&eacute;al/"></head><body><a href="map">Map</a></body></html>',
      "https://bwh81.net/demo/end"
    ),
    '<html><head><base href="https://bwh81.net/demo/Montr%C3%A9al/"></head><body><a href="map">Map</a></body></html>'
  );

  // Real headless Chromium (forced non-CDP) end-to-end verification for Findings #4, #5, #6
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const hasLocalChrome = existsSync(macChrome);
  const { chromium } = await import("playwright-core");
  const workDir = mkdtempSync(join(tmpdir(), "radar-v8-chrome-"));
  let browser = null;
  let proxyServer = null;
  let trustedTls = null;
  try {
    const keyPath = join(workDir, "key.pem");
    const certPath = join(workDir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=bwh81.net"
      ],
      { stdio: "ignore" }
    );
    const tlsOpts = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
    const hits = [];

    trustedTls = https.createServer(tlsOpts, (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        hits.push({ url: req.url, method: req.method, body });

        // Finding #4: /entry -> 302 /step2 -> 302 /demo/end
        if (req.url === "/entry") {
          if (req.method === "POST") {
            res.writeHead(500, { "content-type": "text/html; charset=utf-8" });
            res.end('<h1 id="res">WRONG_POST_TO_ENTRY</h1>');
            return;
          }
          res.writeHead(302, { Location: "/step2" });
          res.end();
          return;
        }
        if (req.url === "/step2") {
          res.writeHead(302, { Location: "/demo/end" });
          res.end();
          return;
        }
        if (req.url === "/demo/end") {
          if (req.method === "POST") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<h1 id="demo-post">DEMO_END_POST:${body}</h1>`);
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><title>Formaction</title></head><body>
            <form method="post" action="/wrong-action">
              <input name="kind" value="fa">
              <button id="btn-empty-fa" type="submit" formaction="">SubmitBtn</button>
              <button id="btn-bool-fa" type="submit" formaction>SubmitBool</button>
              <input id="inp-empty-fa" type="submit" formaction="" value="SubmitInp">
            </form>
          </body></html>`);
          return;
        }

        // Finding #5 + v10 Finding #4 (<svg><title /></svg>): /entry-tpl -> 302 /step2-tpl -> 302 /demo/tpl-end
        if (req.url === "/entry-tpl") {
          if (req.method === "POST") {
            res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
            res.end('<h1 id="res">WRONG_POST_TO_ENTRY_TPL</h1>');
            return;
          }
          res.writeHead(302, { Location: "/step2-tpl" });
          res.end();
          return;
        }
        if (req.url === "/step2-tpl") {
          res.writeHead(302, { Location: "/demo/tpl-end" });
          res.end();
          return;
        }
        if (req.url === "/demo/tpl-end") {
          if (req.method === "POST") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<h1 id="tpl-post">TPL_END_POST:${body}</h1>`);
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><title>Template JSON</title></head><body>
            <template><script type="application/json" data-root=/assets/>{"html":"<template>"}</script></template>
            <template><script type="application/json" />{"html":"<template>"}</script></template>
            <svg><title /></svg>
            <svg><g><title /></g></svg>
            <svg><title>Chart</title></svg>
            <math><title /></math>
            <form method="post" action=""><input name="case" value="after-tpl"><button id="btn-after-tpl" type="submit">Go</button></form>
          </body></html>`);
          return;
        }

        // Finding #6: /entry-ent -> 302 /step2-ent -> 302 /demo/ent-end with <base href="Montr&eacute;al/">
        if (req.url === "/entry-ent") {
          res.writeHead(302, { Location: "/step2-ent" });
          res.end();
          return;
        }
        if (req.url === "/step2-ent") {
          res.writeHead(302, { Location: "/demo/ent-end" });
          res.end();
          return;
        }
        if (req.url === "/demo/ent-end") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><base href="Montr&eacute;al/"></head><body>
            <a id="map-link" href="map">Montreal Map</a>
          </body></html>`);
          return;
        }
        if (req.url === "/demo/Montr%C3%A9al/map") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end('<h1 id="map-ok">MONTREAL_MAP_200</h1>');
          return;
        }

        res.writeHead(404, { "content-type": "text/plain" });
        res.end(`not found: ${req.url}`);
      });
    });

    await new Promise((r) => trustedTls.listen(0, "127.0.0.1", r));
    const trustedPort = trustedTls.address().port;

    proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      const host = String(req.url || "").split(":")[0].toLowerCase();
      if (host !== "bwh81.net") {
        clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        clientSocket.destroy();
        return;
      }
      const upstream = net.connect(trustedPort, "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });
    await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));

    browser = await chromium.launch(
      hasLocalChrome ? { headless: true, executablePath: macChrome } : { headless: true }
    );
    const nonCdpCtx = await browser.newContext({
      proxy: { server: `http://127.0.0.1:${proxyServer.address().port}` },
      ignoreHTTPSErrors: true
    });
    const page = await nonCdpCtx.newPage();
    const nonCdpPageShim = {
      context: () => ({
        route: nonCdpCtx.route.bind(nonCdpCtx),
        unroute: nonCdpCtx.unroute.bind(nonCdpCtx)
      }),
      route: page.route.bind(page),
      unroute: page.unroute.bind(page),
      mainFrame: page.mainFrame.bind(page)
    };
    const cleanup = await installRegistrationNavGuard(nonCdpPageShim, "bwh", null);

    try {
      // Finding #4: <button formaction="">, <button formaction>, <input type="submit" formaction=""> ALL POST to /demo/end!
      for (const btnSel of ["#btn-empty-fa", "#btn-bool-fa", "#inp-empty-fa"]) {
        await page.goto("https://bwh81.net/entry", { waitUntil: "load" });
        const [postResp] = await Promise.all([
          page.waitForResponse(
            (r) => r.url() === "https://bwh81.net/demo/end" && r.request().method() === "POST"
          ),
          page.click(btnSel)
        ]);
        assert.equal(postResp.status(), 200);
        assert.equal(await page.textContent("#demo-post"), "DEMO_END_POST:kind=fa");
      }
      assert.equal(
        hits.some((h) => h.url === "/entry" && h.method === "POST"),
        false,
        "Empty formaction must NEVER POST to pre-redirect /entry"
      );

      // Finding #5: <template><script type="application/json">{"html":"<template>"}</script></template> + live <form> posts to /demo/tpl-end!
      await page.goto("https://bwh81.net/entry-tpl", { waitUntil: "load" });
      const [tplPostResp] = await Promise.all([
        page.waitForResponse(
          (r) => r.url() === "https://bwh81.net/demo/tpl-end" && r.request().method() === "POST"
        ),
        page.click("#btn-after-tpl")
      ]);
      assert.equal(tplPostResp.status(), 200);
      assert.equal(await page.textContent("#tpl-post"), "TPL_END_POST:case=after-tpl");
      assert.equal(
        hits.some((h) => h.url === "/entry-tpl" && h.method === "POST"),
        false,
        "Live <form> after <template><script> must NEVER POST to pre-redirect /entry-tpl"
      );

      // Finding #6: <base href="Montr&eacute;al/"> resolves <a href="map"> to /demo/Montr%C3%A9al/map!
      await page.goto("https://bwh81.net/entry-ent", { waitUntil: "load" });
      const [mapResp] = await Promise.all([
        page.waitForResponse((r) => r.url() === "https://bwh81.net/demo/Montr%C3%A9al/map"),
        page.click("#map-link")
      ]);
      assert.equal(mapResp.status(), 200);
      assert.equal(await page.textContent("#map-ok"), "MONTREAL_MAP_200");
    } finally {
      await cleanup();
      await nonCdpCtx.close();
    }
  } finally {
    if (browser) await browser.close();
    if (proxyServer) proxyServer.close();
    if (trustedTls) trustedTls.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("Domain 2 v12 re-audit: community-ops-maintain missing explicit overrides fail closed, validated overrides reach Telegram, midnight clock parity, and forcePublicDigest resend", async () => {
  const work = mkdtempSync(join(tmpdir(), "radar-v12-ops-"));
  const { createHash } = await import("node:crypto");
  try {
    const opsRoot = join(work, "ops-root");
    const qrDir = join(opsRoot, "apps/web/public/community");
    mkdirSync(qrDir, { recursive: true });
    mkdirSync(join(opsRoot, "data/community"), { recursive: true });

    const snap = makeValidOpsSnapshot("2026-11-28T15:59:00.000Z"); // 23:59 Beijing Nov 28
    snap.publishedAt = "2026-11-28T16:01:00.000Z"; // 00:01 Beijing Nov 29
    snap.products.unshift({
      id: "qqpw:us-hawaii-home",
      sourceId: "src-qqpw",
      providerId: "qqpw",
      provider: "qqpw(夏威夷家宽)",
      category: "home",
      adapter: "whmcs_pid_watch",
      sourceUrl: "https://qq.pw/index.php?rp=%2Fstore%2Fresidential-vds-with-dedicated-ip",
      fetchedAt: "2026-11-28T15:59:00.000Z",
      region: "美国夏威夷",
      route: "双ISP 原生住宅家宽",
      name: "Hawaii Home ISP",
      hardware: "1 vCPU / 1 GB RAM / 20 GB NVMe",
      bandwidth: "300 Mbps / 2 TB",
      price: "¥55.00 /月",
      priceValue: 55,
      currency: "CNY",
      status: "available",
      statusLabel: "余量 5 台",
      stockCount: 5,
      orderUrl: "https://qq.pw/index.php?rp=%2Fstore%2Fresidential-vds-with-dedicated-ip",
      evidence: "official cart",
      evidenceLevel: { value: "stock-count", label: "精确库存 5", className: "ev-stock" },
      riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }]
    });
    snap.sourceCount = 3;
    snap.summary.total = 3;
    snap.summary.available = 3;

    const snapPath = join(opsRoot, "data/products.json");
    writeFileSync(snapPath, JSON.stringify(snap), "utf8");

    const qrPng = renderBattleCardPng({
      date: "2026-11-28",
      totalSkus: 3,
      availableSkus: 3,
      residentialAvailable: 2,
      cnOptAvailable: 1,
      restocks24h: 1,
      priceDrops24h: 0,
      signals24h: 1,
      lowestResidentialCny: 55,
      lowestCnOptCny: 118,
      regionalBreakdown: [{ region: "US", count: 3 }],
      topHighlights: []
    });
    writeFileSync(join(qrDir, "wechat-group-1.png"), qrPng);
    writeFileSync(
      join(qrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T10:00:00.000Z",
        expiresAt: "2026-12-05T10:00:00.000Z",
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: createHash("sha256").update(qrPng).digest("hex"),
            exportedAt: "2026-11-28T10:00:00.000Z",
            expiresAt: "2026-12-05T10:00:00.000Z"
          }
        }
      }),
      "utf8"
    );
    writeFileSync(
      join(opsRoot, "data/community/config.json"),
      JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] }),
      "utf8"
    );

    const overridesPath = join(work, "aff-overrides.json");
    writeFileSync(
      overridesPath,
      JSON.stringify({ qqpw: { promoCode: "QQPW-COMMERCIAL-90" } }),
      "utf8"
    );

    const nowMs = Date.parse("2026-11-28T16:02:00.000Z");
    const sent = [];
    const mockFetch = async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, async json() { return { ok: true, result: { message_id: sent.length } }; } };
    };

    // 1) Missing explicit affiliateOverridesPath fails closed with 0 Telegram sends
    const missingRep = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: snapPath,
      affiliateOverridesPath: join(work, "missing.json"),
      pushTgDigest: true,
      forcePublicDigest: true,
      botToken: "tok",
      channelId: "@vpsld_radar",
      nowMs,
      fetchImpl: mockFetch
    });
    assert.equal(missingRep.ok, false);
    assert.equal(sent.length, 0);

    // 2) Valid overrides pass into Telegram broadcast AND both social + Telegram report 2026-11-28
    const firstRep = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: snapPath,
      affiliateOverridesPath: overridesPath,
      pushTgDigest: true,
      forcePublicDigest: false,
      botToken: "tok",
      channelId: "@vpsld_radar",
      nowMs,
      fetchImpl: mockFetch
    });
    assert.equal(firstRep.ok, true, firstRep.errors.join("; "));
    assert.equal(firstRep.date, "2026-11-28");
    assert.equal(firstRep.telegramResult.publicDigestSent, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /\(2026-11-28\)/);
    assert.doesNotMatch(sent[0].text, /2026-11-29/);
    assert.match(sent[0].text, /码:<code>QQPW-COMMERCIAL-90<\/code>/);

    // 3) Same-day non-forced repeat skips (0 additional sends)
    const dedupRep = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: snapPath,
      affiliateOverridesPath: overridesPath,
      pushTgDigest: true,
      forcePublicDigest: false,
      botToken: "tok",
      channelId: "@vpsld_radar",
      nowMs,
      fetchImpl: mockFetch
    });
    assert.equal(dedupRep.ok, true);
    assert.equal(dedupRep.telegramResult.publicDigestSent, false);
    assert.equal(sent.length, 1);

    // 4) Same-day forced repeat resends (1 additional send with overridden coupon & 2026-11-28)
    const forcedRep = await runCommunityOpsMaintenance({
      rootDir: opsRoot,
      inputPath: snapPath,
      affiliateOverridesPath: overridesPath,
      pushTgDigest: true,
      forcePublicDigest: true,
      botToken: "tok",
      channelId: "@vpsld_radar",
      nowMs,
      fetchImpl: mockFetch
    });
    assert.equal(forcedRep.ok, true);
    assert.equal(forcedRep.telegramResult.publicDigestSent, true);
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /\(2026-11-28\)/);
    assert.match(sent[1].text, /码:<code>QQPW-COMMERCIAL-90<\/code>/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v14 re-audit: affiliate-helper CLI rejects flag values as --aff and honors --catalog-file=<path> without mutating AFFILIATE_OVERRIDES_PATH", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-aff-cli-v14-"));
  try {
    const runtimePath = join(work, "runtime.json");
    const stagingPath = join(work, "staging.json");
    const initialRuntime = `${JSON.stringify({ qqpw: { affId: "11111", promoCode: "KEEP-ME" } }, null, 2)}\n`;
    writeFileSync(runtimePath, initialRuntime, "utf8");
    const helperScript = fileURLToPath(new URL("./affiliate-helper.mjs", import.meta.url));

    // 1) Codex exact reproducer #1: `--set qqpw --aff --sync-catalog` MUST exit non-zero and leave runtime.json untouched!
    const badAffRun = spawnSync(
      process.execPath,
      [helperScript, "--set", "qqpw", "--aff", "--sync-catalog"],
      {
        encoding: "utf8",
        env: { ...process.env, AFFILIATE_OVERRIDES_PATH: runtimePath }
      }
    );
    assert.notEqual(badAffRun.status, 0, "--aff --sync-catalog MUST exit non-zero");
    assert.match(badAffRun.stderr, /Invalid value for --aff/i);
    assert.equal(readFileSync(runtimePath, "utf8"), initialRuntime, "runtime.json must remain untouched");

    // 2) Codex exact reproducer #2: `--set qqpw --aff 22222 --catalog-file=<staging>` MUST write staging.json and leave runtime.json untouched!
    const eqCatalogRun = spawnSync(
      process.execPath,
      [helperScript, "--set", "qqpw", "--aff", "22222", `--catalog-file=${stagingPath}`],
      {
        encoding: "utf8",
        env: { ...process.env, AFFILIATE_OVERRIDES_PATH: runtimePath }
      }
    );
    assert.equal(eqCatalogRun.status, 0, `Expected exit 0, stderr=${eqCatalogRun.stderr}`);
    assert.equal(readFileSync(runtimePath, "utf8"), initialRuntime, "runtime.json must NOT be modified when --catalog-file=<path> is passed");
    const stagingDoc = JSON.parse(readFileSync(stagingPath, "utf8"));
    assert.equal(stagingDoc.qqpw.affId, "22222");

    // 3) Trailing missing values, unknown flags, boolean=value, invalid --limit all fail closed
    for (const badArgs of [
      ["--set", "qqpw", "--aff"],
      ["--set", "qqpw", "--catalog-file"],
      ["--set", "qqpw", "--aff=22222", "--unknown-flag"],
      ["--set", "qqpw", "--aff=22222", "--sync-catalog=true"],
      ["--scan", "--limit=0"],
      ["--set", "--sync-catalog"]
    ]) {
      const res = spawnSync(process.execPath, [helperScript, ...badArgs], {
        encoding: "utf8",
        env: { ...process.env, AFFILIATE_OVERRIDES_PATH: runtimePath }
      });
      assert.notEqual(res.status, 0, `Expected non-zero exit for args: ${badArgs.join(" ")}`);
    }
    assert.equal(readFileSync(runtimePath, "utf8"), initialRuntime);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v15 re-audit: affiliate catalog update reconciles affUrl, rejects non-string coupon fields, and makes batch syncOverridesToCatalog atomic", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-aff-v15-"));
  try {
    const contractsSrcDir = fileURLToPath(
      new URL("../packages/contracts/src", import.meta.url)
    );
    const stagedSrcDir = join(work, "contracts-src");
    mkdirSync(stagedSrcDir, { recursive: true });
    for (const file of readdirSync(contractsSrcDir)) {
      if (file.endsWith(".js")) {
        writeFileSync(join(stagedSrcDir, file), readFileSync(join(contractsSrcDir, file), "utf8"), "utf8");
      }
    }
    const stagedCatalog = join(stagedSrcDir, "affiliates-catalog.js");
    const origCatalogText = readFileSync(stagedCatalog, "utf8");

    // 1) Updating bwh affId without explicit --aff-url MUST reconcile bundled affUrl from 86216 -> 22222
    //    so resolveSafeGoRedirect("/go/bwh?src=seo") with no runtime overrides redirects to 22222!
    const upd = await updateAffiliateCatalogEntry({
      catalogFile: stagedCatalog,
      providerId: "bwh",
      affId: "22222",
      affParam: "aff"
    });
    assert.equal(upd.entry.affId, "22222");
    assert.equal(upd.entry.affUrl, "https://bwh81.net/aff.php?aff=22222");
    const afterIdChange = readFileSync(stagedCatalog, "utf8");
    assert.match(afterIdChange, /https:\/\/bwh81\.net\/aff\.php\?aff=22222/);
    assert.doesNotMatch(afterIdChange, /https:\/\/bwh81\.net\/aff\.php\?aff=86216/);
    const reloadedCatalog = await import(`${new URL(`file://${stagedCatalog}`).href}?v=1`);
    const redir = reloadedCatalog.resolveSafeGoRedirect("bwh", new URLSearchParams("src=seo"));
    assert.equal(redir.ok, true);
    assert.equal(redir.status, 302);
    assert.equal(redir.location, "https://bwh81.net/aff.php?aff=22222");

    // Clearing affId also clears stale affUrl so redirects never stay pinned to the old affiliate
    const cleared = await updateAffiliateCatalogEntry({
      catalogFile: stagedCatalog,
      providerId: "bwh",
      affId: ""
    });
    assert.equal(cleared.entry.affId, "");
    assert.equal(cleared.entry.affUrl, "");

    // Reset stagedCatalog for batch sync checks
    writeFileSync(stagedCatalog, origCatalogText, "utf8");

    // 2) Batch promotion MUST reject non-string coupon {"qqpw":{"promoCode":123}} without coercing to "123"
    const { syncOverridesToCatalog } = await import("./affiliate-helper.mjs");
    const badNumOverrides = join(work, "bad-num.json");
    writeFileSync(badNumOverrides, JSON.stringify({ qqpw: { promoCode: 123 } }), "utf8");
    await assert.rejects(
      syncOverridesToCatalog({ overridesPath: badNumOverrides, catalogFile: stagedCatalog }),
      /ValidationError.*qqpw\.promoCode.*string/i
    );
    assert.equal(readFileSync(stagedCatalog, "utf8"), origCatalogText, "Rejected numeric coupon must not touch catalog");

    // 3) Failed batch promotion {"qqpw":{"promoCode":"V15-PARTIAL"},"dmit":{"affParam":"two words"}} MUST be atomic (0 partial writes)!
    const partialBatchOverrides = join(work, "partial-batch.json");
    writeFileSync(
      partialBatchOverrides,
      JSON.stringify({
        qqpw: { promoCode: "V15-PARTIAL" },
        dmit: { affParam: "two words" }
      }),
      "utf8"
    );
    await assert.rejects(
      syncOverridesToCatalog({ overridesPath: partialBatchOverrides, catalogFile: stagedCatalog }),
      /Invalid affParam/i
    );
    const catalogAfterFailedBatch = readFileSync(stagedCatalog, "utf8");
    assert.equal(catalogAfterFailedBatch, origCatalogText, "Failed batch promotion MUST leave source catalog byte-for-byte untouched");
    assert.doesNotMatch(catalogAfterFailedBatch, /V15-PARTIAL/);

    // Valid multi-provider batch sync succeeds atomically and reconciles bwh affUrl
    const validBatchOverrides = join(work, "valid-batch.json");
    writeFileSync(
      validBatchOverrides,
      JSON.stringify({
        qqpw: { promoCode: "V15-OK" },
        bwh: { affId: "33333", affParam: "aff" }
      }),
      "utf8"
    );
    const syncRes = await syncOverridesToCatalog({
      overridesPath: validBatchOverrides,
      catalogFile: stagedCatalog
    });
    assert.deepEqual(syncRes.synced, ["qqpw", "bwh"]);
    const syncedCatalogText = readFileSync(stagedCatalog, "utf8");
    assert.match(syncedCatalogText, /V15-OK/);
    assert.match(syncedCatalogText, /https:\/\/bwh81\.net\/aff\.php\?aff=33333/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v16 re-audit: affId format parity rejects spaces, community/Telegram digests use live coupons, and 24h event filter enforces upper time bound", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-v16-"));
  try {
    // 1) Finding #2: affiliate-helper CLI & community maintenance MUST reject affId containing spaces ('two words')
    const runtimePath = join(work, "runtime.json");
    const initialRuntime = `${JSON.stringify({ bwh: { affId: "86216" } }, null, 2)}\n`;
    writeFileSync(runtimePath, initialRuntime, "utf8");
    const helperScript = fileURLToPath(new URL("./affiliate-helper.mjs", import.meta.url));
    const badAffRes = spawnSync(
      process.execPath,
      [helperScript, "--set", "bwh", "--aff", "two words", "--param", "aff"],
      {
        encoding: "utf8",
        env: { ...process.env, AFFILIATE_OVERRIDES_PATH: runtimePath }
      }
    );
    assert.notEqual(badAffRes.status, 0, "--aff 'two words' MUST exit non-zero");
    assert.match(badAffRes.stderr, /Invalid affId/i);
    assert.equal(readFileSync(runtimePath, "utf8"), initialRuntime);

    const badOpsOverrides = join(work, "bad-aff-id.json");
    writeFileSync(badOpsOverrides, JSON.stringify({ bwh: { affId: "two words" } }), "utf8");
    const snapPath = join(work, "snap.json");
    writeFileSync(snapPath, JSON.stringify(makeValidOpsSnapshot("2026-11-28T06:00:00.000Z")), "utf8");
    const badOpsRep = await runCommunityOpsMaintenance({
      inputPath: snapPath,
      affiliateOverridesPath: badOpsOverrides,
      socialOutDir: join(work, "social-bad"),
      pushTgDigest: false,
      nowMs: Date.parse("2026-11-28T06:30:00.000Z")
    });
    assert.equal(badOpsRep.ok, false, "Community preflight MUST reject space-containing affId");
    assert.ok(
      badOpsRep.errors.some((e) => /Invalid runtime affiliate ID format for bwh/i.test(e)),
      `Expected invalid affId error, got: ${badOpsRep.errors.join("; ")}`
    );

    // 2) Finding #3 & #4: social digest & public Telegram digest use dynamic coupons (never stale BWHCGLUKKB)
    //    AND exclude future restock events dated +24h after collection!
    const snapTime = "2026-11-28T06:00:00.000Z";
    const futureRestockAt = "2026-11-29T06:00:00.000Z"; // exactly +24h AFTER collection
    const futurePayload = makeValidOpsSnapshot(snapTime);
    futurePayload.events = [
      {
        id: "ev-future-1",
        type: "restock",
        productId: "lisahost:us-isp-1",
        providerId: "lisahost",
        provider: "LisaHost",
        name: "FUTURE-PHANTOM-RESTOCK",
        price: "¥68.00 /月",
        at: futureRestockAt
      }
    ];
    const futureSnapPath = join(work, "future-snap.json");
    writeFileSync(futureSnapPath, JSON.stringify(futurePayload), "utf8");

    const customOverrides = { bwh: { promoCode: "AUDIT-NEW", promoLabel: "审计新折扣码" } };
    const customOverridesPath = join(work, "custom-overrides.json");
    writeFileSync(customOverridesPath, JSON.stringify(customOverrides), "utf8");

    const socialOut = join(work, "social-v16");
    const socialRes = await generateSocialDigest({
      inputPath: futureSnapPath,
      outDir: socialOut,
      affiliateOverridesPath: customOverridesPath,
      pushTg: false
    });
    const digestJson = readFileSync(socialRes.jsonPath, "utf8");
    const digestMd = readFileSync(socialRes.mdPath, "utf8");
    // Dynamic coupon present, stale BWHCGLUKKB absent
    assert.match(digestJson, /AUDIT-NEW/);
    assert.doesNotMatch(digestJson, /BWHCGLUKKB/);
    assert.match(digestMd, /AUDIT-NEW/);
    assert.doesNotMatch(digestMd, /BWHCGLUKKB/);
    // Future event (+24h) excluded from BOTH X post AND communityBrief
    assert.match(socialRes.digest.xPostEn, /0 restocks/);
    assert.doesNotMatch(socialRes.digest.communityBrief, /FUTURE-PHANTOM-RESTOCK/);
    assert.match(socialRes.digest.communityBrief, /近 24 小时暂无新增补货或降价异动/);

    // Public Telegram digest ALSO uses AUDIT-NEW (no BWHCGLUKKB) and excludes +24h future event
    const pubDigest = formatTelegramPublicDailyDigest(futurePayload, {
      siteOrigin: "https://vpsld.com",
      nowMs: Date.parse(snapTime),
      affiliateOverrides: customOverrides
    });
    assert.match(pubDigest.text, /AUDIT-NEW/);
    assert.doesNotMatch(pubDigest.text, /BWHCGLUKKB/);
    assert.match(pubDigest.text, /24h异动 <b>0<\/b> 条/);

    const directBrief = buildDailyCommunityBrief(futurePayload, {
      siteOrigin: "https://vpsld.com",
      nowMs: Date.parse(snapTime),
      affiliateOverrides: customOverrides
    });
    assert.match(directBrief, /AUDIT-NEW/);
    assert.doesNotMatch(directBrief, /BWHCGLUKKB/);
    assert.doesNotMatch(directBrief, /FUTURE-PHANTOM-RESTOCK/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v17 re-audit: URL-only affiliate rotation updates bundled affId for Worker checkout links & read-only catalog aborts --set --sync-catalog without mutating overrides", async () => {
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const { updateAffiliateTargetsAtomically } = await import("./affiliate-helper.mjs");
  const work = mkdtempSync(join(tmpdir(), "resnode-d2v17-aff-"));
  const roDir = join(work, "ro-catalog");
  try {
    const contractsDir = join(work, "contracts-src");
    mkdirSync(contractsDir, { recursive: true });
    for (const fileName of readdirSync(join(repoRoot, "packages/contracts/src"))) {
      if (fileName.endsWith(".js")) {
        copyFileSync(join(repoRoot, "packages/contracts/src", fileName), join(contractsDir, fileName));
      }
    }
    const tmpCatalogJs = join(contractsDir, "affiliates-catalog.js");
    const tmpOverrides = join(work, "overrides.json");

    // 1) URL-only rotation (--set spartan --aff-url ...?aff=9999 --sync-catalog) MUST update bundled affId to 9999
    //    so BOTH homepage and plan-cart Worker redirects attach aff=9999 (never old 2921).
    await updateAffiliateTargetsAtomically({
      catalogFile: tmpOverrides,
      sourceCatalogFile: tmpCatalogJs,
      syncCatalog: true,
      patch: {
        providerId: "spartan",
        affUrl: "https://billing.spartanhost.net/aff.php?aff=9999"
      }
    });
    const updatedMod = await import(`${pathToFileURL(tmpCatalogJs).href}?v17=${Date.now()}`);
    assert.equal(updatedMod.AFFILIATE_PROFILES.spartan.affId, "9999");
    assert.equal(updatedMod.AFFILIATE_PROFILES.spartan.affUrl, "https://billing.spartanhost.net/aff.php?aff=9999");
    const cartUrl = updatedMod.applyAffiliateParams(
      "https://billing.spartanhost.net/cart.php?a=add&pid=1",
      "spartan"
    );
    assert.equal(cartUrl, "https://billing.spartanhost.net/cart.php?a=add&pid=1&aff=9999");

    // 2) Failed --set --sync-catalog against read-only catalog directory MUST reject AND leave live overrides untouched!
    mkdirSync(roDir, { recursive: true });
    const roCatalogJs = join(roDir, "affiliates-catalog.js");
    copyFileSync(tmpCatalogJs, roCatalogJs);
    const initialOverrides = JSON.stringify({ bwh: { promoCode: "AUDIT-NEW" } }, null, 2);
    writeFileSync(tmpOverrides, `${initialOverrides}\n`, "utf8");
    const overridesBefore = readFileSync(tmpOverrides, "utf8");
    const catalogBefore = readFileSync(roCatalogJs, "utf8");
    chmodSync(roDir, 0o555);
    await assert.rejects(
      () =>
        updateAffiliateTargetsAtomically({
          catalogFile: tmpOverrides,
          sourceCatalogFile: roCatalogJs,
          syncCatalog: true,
          patch: { providerId: "bwh", promoCode: "D2-SECOND" }
        }),
      /EACCES|EPERM|unable to open database file|SQLITE_CANTOPEN/i
    );
    assert.equal(
      readFileSync(tmpOverrides, "utf8"),
      overridesBefore,
      "Failed --set --sync-catalog MUST NOT mutate live overrides"
    );
    assert.equal(
      readFileSync(roCatalogJs, "utf8"),
      catalogBefore,
      "Failed --set --sync-catalog MUST NOT mutate catalog"
    );

    // 3) Domain 2 v18: URL-only rotation on brand-new overrides file for VirCS (?vcd=...) & Shandun (/recommend/...)
    //    MUST preserve provider-specific affParam + extracted affId in overrides AND across bulk syncOverridesToCatalog!
    const { syncOverridesToCatalog } = await import("./affiliate-helper.mjs");
    const freshOverrides = join(work, "fresh-vircs-shandun.json");
    await updateAffiliateTargetsAtomically({
      catalogFile: freshOverrides,
      sourceCatalogFile: tmpCatalogJs,
      syncCatalog: true,
      patch: { providerId: "vircs", affUrl: "https://www.nodemach.com/welcome?vcd=newvcd99" }
    });
    await updateAffiliateTargetsAtomically({
      catalogFile: freshOverrides,
      sourceCatalogFile: tmpCatalogJs,
      syncCatalog: true,
      patch: { providerId: "shandun", affUrl: "https://www.shandun.net/recommend/NewShanDun77" }
    });
    const ovParsed = JSON.parse(readFileSync(freshOverrides, "utf8"));
    assert.equal(ovParsed.vircs.affId, "newvcd99");
    assert.equal(ovParsed.vircs.affParam, "vcd");
    assert.equal(ovParsed.shandun.affId, "NewShanDun77");
    assert.equal(ovParsed.shandun.affParam, "recommend");

    // Re-running bulk syncOverridesToCatalog keeps BOTH checkout parameters intact!
    await syncOverridesToCatalog({ overridesPath: freshOverrides, catalogFile: tmpCatalogJs });
    const bulkMod = await import(`${pathToFileURL(tmpCatalogJs).href}?v18bulk=${Date.now()}`);
    assert.equal(
      bulkMod.applyAffiliateParams("https://www.nodemach.com/cart?pid=1", "vircs"),
      "https://www.nodemach.com/cart?pid=1&vcd=newvcd99"
    );
    assert.equal(
      bulkMod.applyAffiliateParams("https://www.shandun.net/cart?pid=1", "shandun"),
      "https://www.shandun.net/cart?pid=1&recommend=NewShanDun77"
    );

    // 4) Domain 2 v18: Two concurrent --set --sync-catalog writers serialize cleanly under canonical two-file locking (neither clobbers the other)
    await Promise.all([
      updateAffiliateTargetsAtomically({
        catalogFile: freshOverrides,
        sourceCatalogFile: tmpCatalogJs,
        syncCatalog: true,
        patch: { providerId: "bwh", promoCode: "CONC-BWH" }
      }),
      updateAffiliateTargetsAtomically({
        catalogFile: freshOverrides,
        sourceCatalogFile: tmpCatalogJs,
        syncCatalog: true,
        patch: { providerId: "lisahost", promoCode: "CONC-LISA" }
      })
    ]);
    const concOv = JSON.parse(readFileSync(freshOverrides, "utf8"));
    const concMod = await import(`${pathToFileURL(tmpCatalogJs).href}?v18conc=${Date.now()}`);
    assert.equal(concOv.bwh.promoCode, "CONC-BWH");
    assert.equal(concOv.lisahost.promoCode, "CONC-LISA");
    assert.equal(concMod.AFFILIATE_PROFILES.bwh.promoCode, "CONC-BWH");
    assert.equal(concMod.AFFILIATE_PROFILES.lisahost.promoCode, "CONC-LISA");
  } finally {
    try {
      chmodSync(roDir, 0o755);
    } catch {
      // ignore
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test("community-ops-maintain supports --fetch-live without dirtying local products.json and --audit-all-qrs across all 9 WeChat slots", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "radar-ops-live-qr9-"));
  try {
    const parsedCli = parseCommunityOpsCliArgs(["--fetch-live", "--audit-all-qrs", "--json"], {});
    assert.equal(parsedCli.fetchLiveSnapshot, true);
    assert.equal(parsedCli.auditAllManifestQrs, true);
    assert.equal(parsedCli.jsonOnly, true);

    // Prepare a stale local products.json (6 days old) that MUST stay untouched on disk
    const staleLocalPath = join(tempDir, "stale-local-products.json");
    const stalePayloadText = JSON.stringify(makeValidOpsSnapshot("2026-11-28T10:00:00.000Z"), null, 2);
    writeFileSync(staleLocalPath, stalePayloadText, "utf8");

    // Prepare 9 distinct valid QR PNGs + manifest
    const qrDir = join(tempDir, "qrs");
    mkdirSync(qrDir, { recursive: true });
    const { createHash } = await import("node:crypto");
    const manifestGroups = {};
    for (let i = 1; i <= 9; i += 1) {
      const png = renderBattleCardPng({
        date: `2026-12-0${i}`,
        totalSkus: 100 + i,
        availableSkus: 50 + i,
        residentialAvailable: 10,
        cnOptAvailable: 12,
        restocks24h: i,
        priceDrops24h: 1,
        signals24h: i + 1,
        lowestResidentialCny: 25,
        lowestCnOptCny: 30,
        regionalBreakdown: [{ region: "US", count: i * 3 }],
        topHighlights: []
      });
      const file = `wechat-group-${i}.png`;
      writeFileSync(join(qrDir, file), png);
      manifestGroups[String(i)] = {
        file,
        groupName: `VPS雷达交流${i}群`,
        sha256: createHash("sha256").update(png).digest("hex"),
        exportedAt: "2026-12-03T00:00:00.000Z",
        expiresAt: "2026-12-10T00:00:00.000Z"
      };
    }
    writeFileSync(
      join(qrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-12-03T00:00:00.000Z",
        expiresAt: "2026-12-10T00:00:00.000Z",
        groups: manifestGroups
      }),
      "utf8"
    );

    const liveIso = "2026-12-04T01:10:00.000Z";
    const livePayload = makeValidOpsSnapshot(liveIso);
    const fetchedUrls = [];
    const mockFetch = async (url) => {
      fetchedUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify(livePayload);
        }
      };
    };

    const report = await runCommunityOpsMaintenance({
      rootDir: tempDir,
      inputPath: staleLocalPath,
      fetchLiveSnapshot: true,
      auditAllManifestQrs: true,
      siteOrigin: "https://vpsld.com",
      socialOutDir: join(tempDir, "social"),
      qrDir,
      nowMs: Date.parse("2026-12-04T01:30:00.000Z"),
      fetchImpl: mockFetch
    });

    assert.equal(report.ok, true, `Expected ok=true, got errors=${JSON.stringify(report.errors)}`);
    assert.deepEqual(fetchedUrls, ["https://vpsld.com/data/products.json"]);
    assert.equal(report.date, "2026-12-04");
    assert.equal(report.snapshotGeneratedAt, liveIso);
    assert.equal(report.warnings.length, 0);
    assert.equal(report.expectedQrCount, 9);
    assert.equal(report.wechatQrCount, 9);
    assert.equal(readFileSync(staleLocalPath, "utf8"), stalePayloadText, "Local products.json must stay untouched");

    // Corrupting slot 7 (non-primary backup group) is caught when auditAllManifestQrs=true!
    const validGroup7Png = readFileSync(join(qrDir, "wechat-group-7.png"));
    copyFileSync(join(qrDir, "wechat-group-1.png"), join(qrDir, "wechat-group-7.png"));
    const dupReport = await runCommunityOpsMaintenance({
      rootDir: tempDir,
      inputPath: staleLocalPath,
      fetchLiveSnapshot: true,
      auditAllManifestQrs: true,
      siteOrigin: "https://vpsld.com",
      socialOutDir: join(tempDir, "social-dup"),
      qrDir,
      nowMs: Date.parse("2026-12-04T01:30:00.000Z"),
      fetchImpl: mockFetch
    });
    assert.equal(dupReport.ok, false);
    assert.ok(dupReport.errors.some((e) => e.includes("wechat-group-7.png")));
    writeFileSync(join(qrDir, "wechat-group-7.png"), validGroup7Png);

    // Deleting group 7 from manifest MUST fail --audit-all-qrs (8/9, ok=false) rather than silently shrinking to 8/8
    const baseManifest = JSON.parse(readFileSync(join(qrDir, "wechat-qr-meta.json"), "utf8"));
    const missingG7Manifest = structuredClone(baseManifest);
    delete missingG7Manifest.groups["7"];
    writeFileSync(join(qrDir, "wechat-qr-meta.json"), JSON.stringify(missingG7Manifest, null, 2), "utf8");
    const missingG7Audit = auditEffectiveCommunityQrs({
      rootDir: tempDir,
      qrDir,
      auditAllManifestQrs: true,
      nowMs: Date.parse("2026-12-04T01:30:00.000Z")
    });
    assert.equal(missingG7Audit.ok, false);
    assert.equal(missingG7Audit.expectedQrCount, 9);
    assert.equal(missingG7Audit.wechatQrs.filter((q) => q.ok).length, 8);

    // Empty or traversal filename on group 7 MUST fail --audit-all-qrs (8/9, ok=false)
    for (const badFile of ["", "../escape.png"]) {
      const badFileManifest = structuredClone(baseManifest);
      badFileManifest.groups["7"].file = badFile;
      writeFileSync(join(qrDir, "wechat-qr-meta.json"), JSON.stringify(badFileManifest, null, 2), "utf8");
      const badFileAudit = auditEffectiveCommunityQrs({
        rootDir: tempDir,
        qrDir,
        auditAllManifestQrs: true,
        nowMs: Date.parse("2026-12-04T01:30:00.000Z")
      });
      assert.equal(badFileAudit.ok, false);
      assert.equal(badFileAudit.expectedQrCount, 9);
      assert.equal(badFileAudit.wechatQrs.filter((q) => q.ok).length, 8);
    }

    // Group 7 pointing its manifest entry to group 1's PNG (even with matching sha256) MUST fail cross-group duplicate check
    const aliasDupManifest = structuredClone(baseManifest);
    aliasDupManifest.groups["7"].file = "wechat-group-1.png";
    aliasDupManifest.groups["7"].sha256 = aliasDupManifest.groups["1"].sha256;
    writeFileSync(join(qrDir, "wechat-qr-meta.json"), JSON.stringify(aliasDupManifest, null, 2), "utf8");
    const aliasDupAudit = auditEffectiveCommunityQrs({
      rootDir: tempDir,
      qrDir,
      auditAllManifestQrs: true,
      nowMs: Date.parse("2026-12-04T01:30:00.000Z")
    });
    assert.equal(aliasDupAudit.ok, false);
    assert.equal(aliasDupAudit.expectedQrCount, 9);
    assert.ok(aliasDupAudit.errors.some((e) => e.includes("duplicates")));

    // Restore valid 9-group manifest and configure a legitimate runtime copy of group 1 under data/community/
    writeFileSync(join(qrDir, "wechat-qr-meta.json"), JSON.stringify(baseManifest, null, 2), "utf8");
    const runtimeCommunityDir = join(tempDir, "data", "community");
    mkdirSync(runtimeCommunityDir, { recursive: true });
    copyFileSync(join(qrDir, "wechat-group-1.png"), join(runtimeCommunityDir, "wechat-group-1.png"));
    writeFileSync(
      join(runtimeCommunityDir, "wechat-qr-meta.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          exportedAt: "2026-12-03T00:00:00.000Z",
          expiresAt: "2026-12-10T00:00:00.000Z",
          groups: {
            "1": baseManifest.groups["1"]
          }
        },
        null,
        2
      ),
      "utf8"
    );
    writeFileSync(
      join(runtimeCommunityDir, "config.json"),
      JSON.stringify(
        {
          wechatQrUrl: "/data/community/wechat-group-1.png",
          wechatGroupQrUrls: ["/data/community/wechat-group-1.png"]
        },
        null,
        2
      ),
      "utf8"
    );
    const runtimeReplicaAudit = auditEffectiveCommunityQrs({
      rootDir: tempDir,
      qrDir,
      communityConfigPath: join(runtimeCommunityDir, "config.json"),
      auditAllManifestQrs: true,
      nowMs: Date.parse("2026-12-04T01:30:00.000Z")
    });
    assert.equal(
      runtimeReplicaAudit.ok,
      true,
      `Legitimate runtime replica of group 1 must pass --audit-all-qrs: ${runtimeReplicaAudit.errors.join("; ")}`
    );
    assert.equal(runtimeReplicaAudit.expectedQrCount, 10);
    assert.equal(runtimeReplicaAudit.wechatQrs.filter((q) => q.ok).length, 10);

    // Single-group hot-switch to bundled group 2 or group 9 MUST coalesce cleanly to 9/9 under --audit-all-qrs
    for (const switchedGroup of [2, 9]) {
      const switchedCfgPath = join(runtimeCommunityDir, `config-group-${switchedGroup}.json`);
      writeFileSync(
        switchedCfgPath,
        JSON.stringify({ wechatGroupQrUrls: [`./community/wechat-group-${switchedGroup}.png`] }, null, 2),
        "utf8"
      );
      const switchedAudit = auditEffectiveCommunityQrs({
        rootDir: tempDir,
        qrDir,
        communityConfigPath: switchedCfgPath,
        auditAllManifestQrs: true,
        nowMs: Date.parse("2026-12-04T01:30:00.000Z")
      });
      assert.equal(
        switchedAudit.ok,
        true,
        `Single-group hot-switch to group ${switchedGroup} must pass --audit-all-qrs: ${switchedAudit.errors.join("; ")}`
      );
      assert.equal(switchedAudit.expectedQrCount, 9);
      assert.equal(switchedAudit.wechatQrs.filter((q) => q.ok).length, 9);
    }

    // Two runtime slots pointing to the exact same file MUST still fail duplicate detection
    const dupRuntimeCfgPath = join(runtimeCommunityDir, "config-dup-runtime.json");
    writeFileSync(
      dupRuntimeCfgPath,
      JSON.stringify(
        { wechatGroupQrUrls: ["./community/wechat-group-9.png", "./community/wechat-group-9.png"] },
        null,
        2
      ),
      "utf8"
    );
    const dupRuntimeAudit = auditEffectiveCommunityQrs({
      rootDir: tempDir,
      qrDir,
      communityConfigPath: dupRuntimeCfgPath,
      auditAllManifestQrs: true,
      nowMs: Date.parse("2026-12-04T01:30:00.000Z")
    });
    assert.equal(dupRuntimeAudit.ok, false);
    assert.ok(dupRuntimeAudit.errors.some((e) => e.includes("duplicates")));

    // Upstream HTTP 503 on --fetch-live fails closed rather than silently falling back to stale local products.json
    await assert.rejects(
      () =>
        runCommunityOpsMaintenance({
          rootDir: tempDir,
          inputPath: staleLocalPath,
          fetchLiveSnapshot: true,
          siteOrigin: "https://vpsld.com",
          socialOutDir: join(tempDir, "social-fail"),
          qrDir,
          nowMs: Date.parse("2026-12-04T01:30:00.000Z"),
          fetchImpl: async () => ({ ok: false, status: 503, async text() { return "Service Unavailable"; } })
        }),
      /HTTP 503/
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
