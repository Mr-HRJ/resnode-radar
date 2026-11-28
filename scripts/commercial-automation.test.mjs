import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildDailyCommunityBrief,
  broadcastSnapshotEvents,
  createStaticServer,
  formatTelegramRestockCard,
  selectHighSignalEvents
} from "../apps/collector/src/index.js";
import {
  buildAffiliateTargets,
  extractAffiliateIdFromHtml,
  generatePlusEmail,
  generateVaultPassword,
  updateAffiliateCatalogEntry
} from "./affiliate-helper.mjs";
import { generateSocialDigest, renderBattleCardPng } from "./generate-social-digest.mjs";

function makeSamplePayload(generatedAt = "2026-11-27T12:00:00.000Z") {
  return {
    schemaVersion: 2,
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

    // Fallback when providerId is missing
    const fallbackCard = formatTelegramRestockCard({
      id: "ev-no-prov",
      type: "restock",
      productId: "custom:1",
      name: "Starter",
      orderUrl: "https://example.org/order"
    });
    assert.equal(
      fallbackCard.reply_markup.inline_keyboard[0][0].url,
      "https://example.org/order"
    );

    // Compliance-safe morning brief
    const dirtyPayload = structuredClone(payload);
    dirtyPayload.products[0].name = "US ISP VPN 科学上网 V2Ray Node";
    const brief = buildDailyCommunityBrief(dirtyPayload, { siteOrigin: "https://vpsld.com" });
    assert.match(brief, /【VPS雷达 · 今日海外跨境节点现货早报】/);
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
    assert.match(digestJson.xPostZh, /#VPS #CrossBorder #TikTokShop #Homelab/);
    assert.match(digestJson.xPostEn, /#VPS #CrossBorder #TikTokShop #Homelab/);
    assert.match(digestJson.communityBrief, /【VPS雷达 · 今日海外跨境节点现货早报】/);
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
    if (spyServer) await new Promise((r) => spyServer.close(() => r()));
    if (defaultServer) await new Promise((r) => defaultServer.close(() => r()));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
