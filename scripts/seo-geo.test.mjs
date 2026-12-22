import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildEventIndex,
  isCurrentCatalogPlan,
  matchesFilters,
  normalizeProduct,
  parseUrlState,
  providers
} from "@resnode-radar/contracts";
import {
  AI_BOT_USER_AGENTS,
  RESERVED_INDEXNOW_KEYS,
  SEO_COMPARISONS,
  SEO_TOPICS,
  assertIndexNowKeyDoesNotOverwriteStaticFile,
  generateSeoAndGeoAssets,
  isIpv6OnlyPlan,
  loadRuntimeAffiliateOverrides,
  refreshLiveGeoFiles,
  validateIndexNowKey
} from "./build-seo-pages.mjs";
import { buildCloudflare } from "./build-cloudflare.mjs";
import { buildVps } from "./build-vps.mjs";
import {
  INDEXNOW_ENDPOINT,
  buildIndexNowPayload,
  buildIndexNowPayloads,
  extractSitemapUrls,
  parseIndexNowCliArgs,
  pushIndexNow,
  readBoundedResponsePreview
} from "./indexnow-push.mjs";
import {
  acquireFileLock,
  acquireFileLockSync,
  assertTrustedRegistrationUrl,
  extractAffiliateIdFromHtml,
  fillRegistrationFields,
  generatePlusEmail,
  loadOrCreateVaultCredentials,
  parseAffiliateCliArgs,
  redactContactEmail,
  safeFillFirstMatching,
  sanitizeUrlForError,
  sanitizeVerifiedAffiliateResult,
  saveVaultAffiliateResult,
  updateAffiliateCatalogEntry,
  withFileLock
} from "./affiliate-helper.mjs";
import { parseMonitorOnlyIds, resolveMonitorDataPaths } from "./validate-monitor-data.mjs";
import {
  computeSocialMarketStats,
  generateSocialDigest,
  parseDigestCliArgs,
  renderBattleCardPng
} from "./generate-social-digest.mjs";
import {
  auditEffectiveCommunityQrs,
  parseCommunityOpsCliArgs,
  runCommunityOpsMaintenance
} from "./community-ops-maintain.mjs";
import { buildLaunchAgentPlist } from "./macos-service.mjs";
import { startStaticPreview } from "./serve-static.mjs";

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));

function walkTextFiles(dirPath) {
  const results = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === "static" || entry.name === "assets") continue;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTextFiles(full));
    } else if (/\.(?:html|xml|txt)$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function extractJsonLdObjects(html) {
  const blocks = [];
  for (const match of html.matchAll(
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi
  )) {
    blocks.push(JSON.parse(match[1]));
  }
  return blocks;
}

test("generateSeoAndGeoAssets builds all 4 pSEO page families, thin-content guards, JSON-LD, llms.txt, sitemap.xml, and robots.txt from real inventory", () => {
  const output = mkdtempSync(join(tmpdir(), "resnode-seo-real-"));
  try {
    // Seed minimal homepage + draft review files to test homepage enrichment and draft exclusion
    mkdirSync(join(output, "reviews"), { recursive: true });
    writeFileSync(
      join(output, "index.html"),
      `<!doctype html><html lang="zh-CN"><head><title>VPS雷达</title></head><body><noscript>placeholder</noscript></body></html>`
    );
    writeFileSync(
      join(output, "reviews/aaitr.html"),
      `<!doctype html><html><head><meta name="robots" content="noindex" /></head><body>Draft</body></html>`
    );
    writeFileSync(
      join(output, "reviews/lisahost.html"),
      `<!doctype html><html><head><meta name="robots" content="noindex" /></head><body>Draft</body></html>`
    );

    const customOrigin = "https://radar.example/";
    const testKey = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const liveRealInventory = JSON.parse(readFileSync(join(repoRoot, "data/products.json"), "utf8"));
    const liveHasAvailable = Array.isArray(liveRealInventory?.products)
      ? liveRealInventory.products.some(
          (p) => !p?.diagnostic && p?.status === "available"
        )
      : false;
    const summary = liveHasAvailable
      ? generateSeoAndGeoAssets(output, {
          siteUrl: customOrigin,
          indexNowKey: testKey
        })
      : (() => {
          // Live data/products.json temporarily has 0 available SKUs (e.g. transient upstream/DNS outage):
          // verify default disk-read thin-content guard first, then augment with 1 deterministic SKU
          // so all indexable-provider / ItemList / sitemap assertions stay deterministic.
          const degradedOut = mkdtempSync(join(tmpdir(), "resnode-seo-degraded-"));
          try {
            const degradedSummary = generateSeoAndGeoAssets(degradedOut, {
              siteUrl: customOrigin,
              indexNowKey: testKey
            });
            assert.equal(degradedSummary.providerPages, providers.length);
            assert.equal(degradedSummary.indexableProviders, 0);
            assert.equal(degradedSummary.noindexProviders, providers.length);
          } finally {
            rmSync(degradedOut, { recursive: true, force: true });
          }
          return generateSeoAndGeoAssets(output, {
            siteUrl: customOrigin,
            indexNowKey: testKey,
            inventory: {
              ...liveRealInventory,
              products: [
                ...(liveRealInventory.products || []),
                {
                  id: "fixture-seo-real-bwh",
                  providerId: "bwh",
                  provider: "BandwagonHost",
                  category: "vps",
                  status: "available",
                  stockCount: 5,
                  price: "$49.99 / quarter",
                  priceValue: 49.99,
                  currency: "USD",
                  name: "Los Angeles CN2 GIA Plan",
                  region: "Los Angeles",
                  route: "CN2 GIA",
                  hardware: "2 vCPU / 1 GB RAM / 20 GB SSD",
                  bandwidth: "2.5 Gbps / 1000 GB / 1 IPv4",
                  orderUrl: "https://bwh81.net/cart.php?a=add&pid=1"
                }
              ]
            }
          });
        })();

    assert.equal(summary.providerPages, providers.length);
    assert.equal(summary.providerPages, 121);
    assert.equal(summary.topicPages, 22);
    assert.equal(summary.comparisonPages, 12);
    assert.equal(summary.englishPages, 3);
    assert.ok(summary.indexableProviders >= 1, "Expected verified providers in real data");
    assert.ok(summary.noindexProviders >= 1, "Expected blocked/unmonitored providers to be guarded");
    assert.equal(
      summary.indexableProviders + summary.noindexProviders,
      providers.length
    );

    // IndexNow verification file written cleanly when INDEXNOW_KEY is provided
    assert.equal(
      readFileSync(join(output, `${testKey}.txt`), "utf8").trim(),
      testKey
    );

    const sitemapXml = readFileSync(join(output, "sitemap.xml"), "utf8");
    const sitemapUrls = new Set(extractSitemapUrls(sitemapXml));
    assert.equal(sitemapUrls.size, summary.sitemapUrlCount);
    assert.ok(sitemapUrls.has(customOrigin));
    assert.match(sitemapXml, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);

    // Draft review pages MUST NEVER appear in sitemap.xml
    for (const loc of sitemapUrls) {
      assert.doesNotMatch(loc, /\/reviews\//, `Draft review leaked into sitemap: ${loc}`);
      assert.ok(loc.startsWith(customOrigin), `URL must use custom siteUrl: ${loc}`);
    }

    // Verify all 121 provider pages & exact alignment between robots meta and sitemap inclusion
    for (const provider of providers) {
      const pagePath = join(output, "vps", provider.id, "index.html");
      assert.equal(existsSync(pagePath), true, `Missing provider page: ${provider.id}`);
      const html = readFileSync(pagePath, "utf8");
      const canonical = `${customOrigin}vps/${encodeURIComponent(provider.id)}/`;
      assert.match(html, new RegExp(`href="${canonical.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
      assert.match(html, /rel="sponsored nofollow noopener"/);
      assert.match(html, new RegExp(`\\?provider=${encodeURIComponent(provider.id)}`));

      const ld = extractJsonLdObjects(html);
      assert.ok(ld.some((item) => item["@type"] === "BreadcrumbList"));
      assert.ok(ld.some((item) => item["@type"] === "FAQPage"));

      if (html.includes('<meta name="robots" content="index, follow" />')) {
        assert.equal(
          sitemapUrls.has(canonical),
          true,
          `Indexable provider ${provider.id} must be in sitemap.xml`
        );
        assert.ok(ld.some((item) => item["@type"] === "ItemList"));
      } else {
        assert.match(html, /<meta name="robots" content="noindex, follow" \/>/);
        assert.equal(
          sitemapUrls.has(canonical),
          false,
          `Thin/blocked provider ${provider.id} must NOT be in sitemap.xml`
        );
      }
    }

    // Verify known promo codes render on bwh & lisahost pages
    assert.match(readFileSync(join(output, "vps/bwh/index.html"), "utf8"), /BWHCGLUKKB/);
    assert.match(readFileSync(join(output, "vps/lisahost/index.html"), "utf8"), /TS-CBP205DQJE/);

    // Verify all 22 scenario topic pages
    for (const topic of SEO_TOPICS) {
      const pagePath = join(output, "topic", topic.slug, "index.html");
      assert.equal(existsSync(pagePath), true, `Missing topic page: ${topic.slug}`);
      const html = readFileSync(pagePath, "utf8");
      const canonical = `${customOrigin}topic/${topic.slug}/`;
      const ld = extractJsonLdObjects(html);
      assert.ok(ld.some((item) => item["@type"] === "CollectionPage"));
      assert.ok(ld.some((item) => item["@type"] === "FAQPage"));
      if (html.includes('<meta name="robots" content="index, follow" />')) {
        assert.equal(sitemapUrls.has(canonical), true);
        assert.ok(ld.some((item) => item["@type"] === "ItemList"));
      } else {
        assert.equal(sitemapUrls.has(canonical), false);
      }
    }

    // Verify all 12 head-to-head vendor comparison pages
    for (const cmp of SEO_COMPARISONS) {
      const pagePath = join(output, "vs", cmp.slug, "index.html");
      assert.equal(existsSync(pagePath), true, `Missing comparison page: ${cmp.slug}`);
      const html = readFileSync(pagePath, "utf8");
      const canonical = `${customOrigin}vs/${cmp.slug}/`;
      const verified = [cmp.leftId, cmp.rightId].some((id) =>
        sitemapUrls.has(`${customOrigin}vps/${encodeURIComponent(id)}/`)
      );
      assert.equal(sitemapUrls.has(canonical), verified, `${cmp.slug} is indexable only with verified plans`);
      assert.match(html, verified ? /content="index, follow"/ : /content="noindex, follow"/);
      assert.match(html, /<table>/);
      assert.match(html, /rel="sponsored nofollow noopener"/);
      // Advice comes from the snapshot, not from unsourced claims, and paid links are disclosed.
      assert.doesNotMatch(html, /原生高防|零跑路|顶级信誉|秒回|更换政策清晰|零妥协/);
      assert.match(html, /data-affiliate-disclosure/);
    }
    assert.ok(summary.indexableComparisons >= 1 && summary.indexableComparisons <= 12);

    // Verify English global hub pages + hreflang bidirectionality
    for (const rel of [
      "en/index.html",
      "en/residential-isp-vps/index.html",
      "en/cn2-gia-vps/index.html"
    ]) {
      const html = readFileSync(join(output, rel), "utf8");
      assert.match(html, /<html lang="en"/);
      assert.match(html, /hreflang="en"/);
      assert.match(html, /hreflang="zh-CN"/);
    }

    // Verify homepage SEO/GEO enrichment
    const enrichedHome = readFileSync(join(output, "index.html"), "utf8");
    assert.match(enrichedHome, /hreflang="en"/);
    assert.match(enrichedHome, /https:\/\/radar\.example\/topic\/us-isp-vps\//);
    assert.match(enrichedHome, /https:\/\/radar\.example\/llms\.txt/);
    const homeLd = extractJsonLdObjects(enrichedHome);
    assert.equal(homeLd.length, 1);
    const graphTypes = homeLd[0]["@graph"].map((g) => g["@type"]);
    assert.deepEqual(graphTypes, ["WebSite", "Dataset", "FAQPage"]);

    // Verify llms.txt & llms-full.txt
    const llmsTxt = readFileSync(join(output, "llms.txt"), "utf8");
    const llmsFullTxt = readFileSync(join(output, "llms-full.txt"), "utf8");
    assert.match(llmsTxt, /# VPS雷达 \(vpsld\)/);
    assert.match(llmsTxt, /https:\/\/radar\.example\/llms-full\.txt/);
    assert.match(llmsFullTxt, /BWHCGLUKKB/);
    assert.match(llmsFullTxt, /TS-CBP205DQJE/);
    assert.match(llmsFullTxt, /https:\/\/radar\.example\/topic\/us-isp-vps\//);

    // Verify robots.txt explicitly welcomes AI search crawlers and blocks /go/
    const robotsTxt = readFileSync(join(output, "robots.txt"), "utf8");
    assert.match(robotsTxt, /User-agent: \*/);
    assert.match(robotsTxt, /Disallow: \/go\//);
    assert.match(robotsTxt, /Sitemap: https:\/\/radar\.example\/sitemap\.xml/);
    for (const bot of AI_BOT_USER_AGENTS) {
      assert.match(robotsTxt, new RegExp(`User-agent: ${bot}\\b`));
    }

    // Zero leftover legacy domains anywhere when custom siteUrl is passed
    for (const file of walkTextFiles(output)) {
      const content = readFileSync(file, "utf8");
      assert.doesNotMatch(
        content,
        /majiayu000\.github\.io|haorenjie1997\.workers\.dev/,
        `Legacy origin leaked in ${file}`
      );
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("XSS payloads in inventory fields are safely escaped across HTML tables, attributes, and JSON-LD blocks, and 0-plan topics trigger noindex", () => {
  const output = mkdtempSync(join(tmpdir(), "resnode-seo-xss-"));
  try {
    const syntheticInventory = {
      schemaVersion: 1,
      generatedAt: "2026-11-27T10:00:00.000Z",
      publishedAt: "2026-11-27T10:00:00.000Z",
      exchangeRates: {
        base: "CNY",
        date: "2026-11-26",
        rates: { CNY: 1, USD: 7.2 }
      },
      events: [],
      products: [
        {
          id: 'xss-plan"><script>alert(1)</script>',
          sourceId: "src-dmit",
          providerId: "dmit",
          provider: "DMIT",
          category: "home",
          status: "available",
          statusLabel: '有货<img src=x onerror=alert(2)>',
          stockCount: 2,
          price: "$19.90 / month",
          priceValue: 19.9,
          currency: "USD",
          name: 'LA Dual-ISP </script><script>alert("pwn")</script>',
          region: 'Los Angeles "US"',
          route: "AT&T Dual ISP + AS9929 <svg onload=alert(3)>",
          hardware: "2 vCPU / 2 GB RAM / 40 GB NVMe",
          bandwidth: "1 Gbps / 2000 GB",
          orderUrl: "https://www.dmit.io/cart.php?a=add&pid=99",
          evidenceLevel: { value: "stock-count", label: "精确库存 2", rank: 1 },
          riskTags: []
        },
        {
          id: "diag-bwh-blocked",
          sourceId: "src-bwh",
          providerId: "bwh",
          provider: "搬瓦工",
          diagnostic: true,
          status: "blocked",
          name: "Cloudflare Challenge"
        }
      ]
    };

    const res = generateSeoAndGeoAssets(output, {
      siteUrl: "https://vpsld.com/",
      inventory: syntheticInventory
    });

    // Only dmit has a verified plan; all other 120 providers (including diagnostic-only bwh) must be noindex
    assert.equal(res.indexableProviders, 1);
    assert.equal(res.noindexProviders, 120);

    const dmitHtml = readFileSync(join(output, "vps/dmit/index.html"), "utf8");
    const bwhHtml = readFileSync(join(output, "vps/bwh/index.html"), "utf8");
    assert.match(dmitHtml, /<meta name="robots" content="index, follow" \/>/);
    assert.match(bwhHtml, /<meta name="robots" content="noindex, follow" \/>/);

    // Verify raw XSS tags NEVER appear unescaped in HTML or break out of JSON-LD <script>
    assert.doesNotMatch(dmitHtml, /<script>alert/);
    assert.doesNotMatch(dmitHtml, /<img src=x/i);
    assert.doesNotMatch(dmitHtml, /<svg onload=/i);
    assert.doesNotMatch(dmitHtml, /<\/script><script>/i);
    assert.ok(extractJsonLdObjects(dmitHtml).length >= 3);

    // Topics with 0 matching plans (e.g. hk-vps in this US-only fixture) must get noindex and stay out of sitemap
    const hkHtml = readFileSync(join(output, "topic/hk-vps/index.html"), "utf8");
    const usIspHtml = readFileSync(join(output, "topic/us-isp-vps/index.html"), "utf8");
    assert.match(hkHtml, /<meta name="robots" content="noindex, follow" \/>/);
    assert.match(usIspHtml, /<meta name="robots" content="index, follow" \/>/);

    const urls = new Set(extractSitemapUrls(readFileSync(join(output, "sitemap.xml"), "utf8")));
    assert.equal(urls.has("https://vpsld.com/vps/dmit/"), true);
    assert.equal(urls.has("https://vpsld.com/vps/bwh/"), false);
    assert.equal(urls.has("https://vpsld.com/topic/us-isp-vps/"), true);
    assert.equal(urls.has("https://vpsld.com/topic/hk-vps/"), false);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("buildVps rewrites SEO page /favicon.svg to content-addressed /static/<revision>/favicon.svg while keeping deterministic revision", () => {
  const output = mkdtempSync(join(tmpdir(), "resnode-vps-seo-"));
  try {
    const { revision } = buildVps(output, "https://vpsld.com/");
    const topicHtml = readFileSync(join(output, "topic/us-isp-vps/index.html"), "utf8");
    assert.match(topicHtml, new RegExp(`href="/static/${revision}/favicon\\.svg"`));
    assert.equal(existsSync(join(output, "static", revision, "favicon.svg")), true);
    assert.equal(existsSync(join(output, "llms.txt")), true);
    assert.equal(existsSync(join(output, "llms-full.txt")), true);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("indexnow-push supports --dry-run and live POST submission to api.indexnow.org", async () => {
  const output = mkdtempSync(join(tmpdir(), "resnode-indexnow-test-"));
  try {
    const sitemapPath = join(output, "sitemap.xml");
    writeFileSync(
      sitemapPath,
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>https://vpsld.com/</loc></url>\n  <url><loc>https://vpsld.com/topic/us-isp-vps/</loc></url>\n</urlset>\n`
    );

    const dry = await pushIndexNow({ sitemapPath, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.submitted, false);
    assert.equal(dry.urlCount, 2);
    assert.equal(dry.payload.host, "vpsld.com");

    await assert.rejects(
      pushIndexNow({ sitemapPath, key: "", dryRun: false }),
      /Missing INDEXNOW_KEY/
    );

    let capturedRequest = null;
    const live = await pushIndexNow({
      sitemapPath,
      key: "indexnowkey1234567890abcdef",
      dryRun: false,
      fetchImpl: async (url, init) => {
        capturedRequest = { url, init, body: JSON.parse(init.body) };
        return new Response("", { status: 202 });
      }
    });

    assert.equal(live.submitted, true);
    assert.equal(live.status, 202);
    assert.equal(capturedRequest.url, INDEXNOW_ENDPOINT);
    assert.equal(capturedRequest.init.method, "POST");
    assert.deepEqual(capturedRequest.body, {
      host: "vpsld.com",
      key: "indexnowkey1234567890abcdef",
      keyLocation: "https://vpsld.com/indexnowkey1234567890abcdef.txt",
      urlList: ["https://vpsld.com/", "https://vpsld.com/topic/us-isp-vps/"]
    });

    assert.throws(
      () =>
        buildIndexNowPayload({
          urls: ["https://vpsld.com/"],
          key: "../bad"
        }),
      /INDEXNOW_KEY/
    );
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("cold-start growth playbook guides exist and cover all required operational workflows", () => {
  const playbookDir = join(repoRoot, "docs/growth-playbook");
  const expectedFiles = [
    ["README.md", /冷启动|pSEO|GEO|IndexNow/],
    ["community-launch-posts.md", /NodeSeek[\s\S]*Linux\.do[\s\S]*V2EX[\s\S]*科技爱好者周刊[\s\S]*小众软件[\s\S]*Reddit[\s\S]*Product Hunt[\s\S]*Day 14/],
    ["top30-directories-checklist.md", /1000UserGuide[\s\S]*\| 30 \|/],
    ["ops-setup-guide.md", /@BotFather[\s\S]*TG_BOT_TOKEN[\s\S]*TG_CHANNEL_ID[\s\S]*TG_WEBHOOK_SECRET[\s\S]*\/var\/lib\/resnode-radar\/data\/community[\s\S]*aff:scan[\s\S]*aff:assist[\s\S]*IndexNow/]
  ];

  for (const [filename, pattern] of expectedFiles) {
    const fullPath = join(playbookDir, filename);
    assert.equal(existsSync(fullPath), true, `Missing playbook doc: ${filename}`);
    const md = readFileSync(fullPath, "utf8");
    assert.ok(md.length > 1500, `${filename} should be comprehensive`);
    assert.match(md, pattern, `${filename} missing required operational content`);
    assert.doesNotMatch(md, /跨境选机/, `${filename} must not contain removed phrase`);
  }

  // M12, M13, M5, L2, L10 playbook accuracy checks
  const opsMd = readFileSync(join(playbookDir, "ops-setup-guide.md"), "utf8");
  assert.match(opsMd, /setWebhook[\s\S]*secret_token[\s\S]*getWebhookInfo/);
  assert.match(opsMd, /wechat-qr-meta\.json/);
  assert.match(opsMd, /--sync-catalog/);
  assert.match(opsMd, /data\/community\/affiliate-overrides\.json/);
  assert.match(opsMd, /https:\/\/vpsld\.com\/\$\{INDEXNOW_KEY\}\.txt/);

  const checklistMd = readFileSync(join(playbookDir, "top30-directories-checklist.md"), "utf8");
  assert.match(checklistMd, /16:01/);
  assert.match(checklistMd, /15:01/);
  assert.match(checklistMd, /https:\/\/devhunt\.org\/login\?next=submit/);
});

test("Domain 2 regressions: SEO fail-closed, credential-free origin, staging safety, topic/workbench alignment, reciprocal hreflang, and marked head refresh", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-seo-"));
  try {
    // M3: reject credential-bearing origin in SEO & Cloudflare/VPS builders
    assert.throws(
      () => generateSeoAndGeoAssets(join(work, "cred"), { siteUrl: "https://user:pass@vpsld.com/" }),
      /no credentials/i
    );
    assert.throws(
      () => buildCloudflare(join(work, "cred-cf"), { siteUrl: "https://user@vpsld.com/" }),
      /no credentials/i
    );

    // M9: missing or empty inventory fails closed unless allowEmptyFixture: true
    assert.throws(
      () =>
        generateSeoAndGeoAssets(join(work, "missing"), {
          productsPath: join(work, "does-not-exist.json")
        }),
      /allowEmptyFixture/
    );
    assert.throws(
      () =>
        generateSeoAndGeoAssets(join(work, "empty"), {
          inventory: { generatedAt: "2026-11-28T00:00:00.000Z", products: [], events: [] }
        }),
      /allowEmptyFixture/
    );
    const allowedEmpty = generateSeoAndGeoAssets(join(work, "empty-ok"), {
      productsPath: join(work, "does-not-exist.json"),
      allowEmptyFixture: true
    });
    assert.equal(allowedEmpty.indexableProviders, 0);

    // M2: failed rebuild (invalid INDEXNOW_KEY) preserves existing output directory untouched
    const existingOut = join(work, "existing-dist");
    mkdirSync(existingOut, { recursive: true });
    writeFileSync(join(existingOut, "sentinel.txt"), "keep-me-safe\n");
    assert.throws(
      () => buildCloudflare(existingOut, { indexNowKey: "../bad-key" }),
      /INDEXNOW_KEY/
    );
    assert.equal(readFileSync(join(existingOut, "sentinel.txt"), "utf8"), "keep-me-safe\n");
    assert.throws(
      () => buildVps(existingOut, "https://vpsld.com/", { indexNowKey: "../bad-key" }),
      /INDEXNOW_KEY/
    );
    assert.equal(readFileSync(join(existingOut, "sentinel.txt"), "utf8"), "keep-me-safe\n");

    // M4 & L9: every terminal topic predicate matches its workbenchQuery 100%, and us-isp-vps excludes NAT
    // Combine live data/products.json rows with deterministic US Dual-ISP dedicated + NAT fixtures so the
    // predicate parity and NAT-exclusion assertions never flake when live upstream vendors are sold out.
    const raw = JSON.parse(readFileSync(join(repoRoot, "data/products.json"), "utf8"));
    const refNow = Date.parse(raw.publishedAt || raw.generatedAt);
    const eventIndex = buildEventIndex(raw.events || []);
    const parityProducts = [
      ...raw.products,
      {
        id: "fixture-us-isp-dedicated",
        providerId: "lisahost",
        provider: "丽萨主机",
        category: "home",
        status: "available",
        stockCount: 5,
        price: "¥68 / 月",
        priceValue: 68,
        currency: "CNY",
        name: "美国洛杉矶双ISP原生住宅IP VPS",
        region: "美国 洛杉矶",
        route: "双ISP住宅",
        hardware: "1 vCPU / 1 GB RAM / 20 GB NVMe",
        bandwidth: "300 Mbps / 1 TB / 1 IPv4",
        orderUrl: "https://lisahost.com/cart.php?a=add&pid=101"
      },
      {
        id: "fixture-us-isp-nat",
        providerId: "lisahost",
        provider: "丽萨主机",
        category: "home",
        status: "available",
        stockCount: 5,
        price: "¥29 / 月",
        priceValue: 29,
        currency: "CNY",
        name: "美国洛杉矶双ISP住宅 NAT 共享端口 VPS",
        region: "美国 洛杉矶",
        route: "双ISP住宅 NAT",
        hardware: "1 vCPU / 512 MB RAM / 10 GB NVMe",
        bandwidth: "200 Mbps / 500 GB / NAT IPv4",
        orderUrl: "https://lisahost.com/cart.php?a=add&pid=102"
      }
    ];
    const normalized = parityProducts.map((p, i) =>
      normalizeProduct(p, i, raw.exchangeRates, eventIndex, refNow)
    );
    const avail = normalized.filter((p) => !p.diagnostic && isCurrentCatalogPlan(p) && p.status === "available");

    for (const topic of SEO_TOPICS) {
      if (topic.workbenchQuery.startsWith("?view=radar")) continue;
      const predIds = avail.filter((p) => topic.predicate(p, { refNow })).map((p) => p.id);
      const wbFilters = parseUrlState(`https://vpsld.com/${topic.workbenchQuery}`).filters;
      const wbIds = avail
        .filter((p) => matchesFilters(p, wbFilters) && (!topic.excludeIpv6Only || !isIpv6OnlyPlan(p)))
        .map((p) => p.id);
      assert.deepEqual(
        predIds,
        wbIds,
        `Topic ${topic.slug} (${topic.workbenchQuery}) diverged from workbench filter`
      );
      assert.doesNotMatch(topic.workbenchQuery, /track=residential|budget=le25/);
    }
    const usIspTopic = SEO_TOPICS.find((t) => t.slug === "us-isp-vps");
    assert.equal(usIspTopic.workbenchQuery, "?track=home&region=US&noNat=1");
    const usIspMatched = avail.filter((p) => usIspTopic.predicate(p, { refNow }));
    assert.ok(usIspMatched.length > 0);
    assert.ok(usIspMatched.some((p) => p.id === "fixture-us-isp-dedicated"));
    assert.equal(usIspMatched.some((p) => p.id === "fixture-us-isp-nat"), false);
    assert.equal(usIspMatched.filter((p) => p._classify?.isNat).length, 0);

    // H6, L3, L4, M5: snapshot timestamp notice, reciprocal hreflang on identical datasets,
    // repeated homepage Dataset dateModified refresh, runtime affiliateOverrides, and refreshLiveGeoFiles seoDistDir
    const seoDir = join(work, "seo-refresh");
    mkdirSync(seoDir, { recursive: true });
    writeFileSync(
      join(seoDir, "index.html"),
      `<!doctype html><html lang="zh-CN"><head><title>VPS雷达</title></head><body><noscript>old</noscript></body></html>`
    );
    const day1Inv = {
      generatedAt: "2026-11-28T02:00:00.000Z",
      publishedAt: "2026-11-28T02:00:00.000Z",
      exchangeRates: { base: "CNY", date: "2026-11-28", rates: { CNY: 1, USD: 7.2 } },
      events: [],
      products: [
        {
          id: "bwh:cn2-1",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          status: "available",
          stockCount: 4,
          price: "$49.99 / quarter",
          priceValue: 49.99,
          currency: "USD",
          name: "CN2 GIA Plan",
          region: "Los Angeles",
          route: "CN2 GIA",
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=1"
        },
        {
          id: "lisa:us-home-1",
          providerId: "lisahost",
          provider: "LisaHost",
          category: "home",
          status: "available",
          stockCount: 2,
          price: "¥68 /月",
          priceValue: 68,
          currency: "CNY",
          name: "US Dual-ISP Residential",
          region: "美国洛杉矶",
          route: "双ISP 原生住宅家宽",
          orderUrl: "https://lisahost.com/cart.php?a=add&pid=2"
        }
      ]
    };

    generateSeoAndGeoAssets(seoDir, {
      siteUrl: "https://vpsld.com/",
      inventory: day1Inv,
      affiliateOverrides: {
        bwh: { promoCode: "RUNTIME2026", promoLabel: "运行时覆盖码" }
      }
    });
    const bwhPage = readFileSync(join(seoDir, "vps/bwh/index.html"), "utf8");
    assert.match(bwhPage, /RUNTIME2026/);
    assert.match(bwhPage, /快照时间: 2026-11-28 10:00 CST，点击进入实时终端查看最新库存/);

    // L3: us-isp-vps has NO mismatched hreflang; tiktok-residential-vps <-> en/residential-isp-vps IS reciprocal
    const usTopicHtml = readFileSync(join(seoDir, "topic/us-isp-vps/index.html"), "utf8");
    assert.doesNotMatch(usTopicHtml, /hreflang="en"/);
    const tiktokTopicHtml = readFileSync(join(seoDir, "topic/tiktok-residential-vps/index.html"), "utf8");
    assert.match(tiktokTopicHtml, /hreflang="en" href="https:\/\/vpsld\.com\/en\/residential-isp-vps\/"/);
    const enResHtml = readFileSync(join(seoDir, "en/residential-isp-vps/index.html"), "utf8");
    assert.match(enResHtml, /hreflang="zh-CN" href="https:\/\/vpsld\.com\/topic\/tiktok-residential-vps\/"/);

    // L4 & H6: second run via refreshLiveGeoFiles refreshes homepage Dataset dateModified AND SEO HTML
    const day2Inv = structuredClone(day1Inv);
    day2Inv.generatedAt = "2026-11-29T04:30:00.000Z";
    day2Inv.publishedAt = "2026-11-29T04:30:00.000Z";
    const geoDir = join(work, "geo-live");
    const refreshed = refreshLiveGeoFiles(geoDir, {
      siteUrl: "https://vpsld.com/",
      inventory: day2Inv,
      seoDistDir: seoDir
    });
    assert.equal(refreshed.seoRefreshed, true);
    const refreshedHome = readFileSync(join(seoDir, "index.html"), "utf8");
    const refreshedLd = extractJsonLdObjects(refreshedHome);
    assert.equal(refreshedLd.length, 1);
    const datasetNode = refreshedLd[0]["@graph"].find((n) => n["@type"] === "Dataset");
    assert.equal(datasetNode.dateModified, "2026-11-29T04:30:00.000Z");
    assert.match(
      readFileSync(join(seoDir, "topic/us-isp-vps/index.html"), "utf8"),
      /快照时间: 2026-11-29 12:30 CST/
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 regressions: IndexNow batching + timeout signal + bounded error body, validator env precedence, plist XML escaping, and static preview IndexNow key", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-misc-"));
  try {
    // L1: > 10,000 URLs batch into multiple requests without dropping any URL
    const manyUrls = Array.from({ length: 10_005 }, (_, i) => `https://vpsld.com/p/${i}`);
    manyUrls.push("https://vpsld.com/p/0"); // duplicate must be deduped
    const payloads = buildIndexNowPayloads({
      urls: manyUrls,
      key: "indexnowkey1234567890abcdef",
      siteUrl: "https://vpsld.com/"
    });
    assert.equal(payloads.length, 2);
    assert.equal(payloads[0].urlList.length, 10_000);
    assert.equal(payloads[1].urlList.length, 5);

    const postedBatches = [];
    let sawSignal = false;
    const batchRes = await pushIndexNow({
      urls: manyUrls,
      key: "indexnowkey1234567890abcdef",
      siteUrl: "https://vpsld.com/",
      timeoutMs: 5000,
      fetchImpl: async (_url, init) => {
        if (init.signal) sawSignal = true;
        postedBatches.push(JSON.parse(init.body).urlList.length);
        return new Response("", { status: 202 });
      }
    });
    assert.equal(sawSignal, true);
    assert.equal(batchRes.batchCount, 2);
    assert.equal(batchRes.urlCount, 10_005);
    assert.deepEqual(postedBatches, [10_000, 5]);

    // M8: non-2xx bounded 4KB stream read stops reading huge bodies early
    let bytesRead = 0;
    await assert.rejects(
      pushIndexNow({
        urls: ["https://vpsld.com/"],
        key: "indexnowkey1234567890abcdef",
        siteUrl: "https://vpsld.com/",
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                bytesRead += 1024;
                controller.enqueue(Buffer.alloc(1024, "E"));
                if (bytesRead >= 1024 * 64) controller.close();
              }
            }),
            { status: 429 }
          )
      }),
      /HTTP 429/
    );
    assert.ok(bytesRead <= 8192, `Expected bounded preview read, got ${bytesRead} bytes`);

    // H5: validate-monitor-data path precedence + MONITOR_ONLY trimming
    const fromDataDir = resolveMonitorDataPaths({ MONITOR_DATA_DIR: "/tmp/custom-data" }, "/tmp");
    assert.equal(fromDataDir.outPath, resolve("/tmp/custom-data/products.json"));
    assert.equal(fromDataDir.dataDir, resolve("/tmp/custom-data"));
    const fromOutput = resolveMonitorDataPaths(
      { MONITOR_DATA_DIR: "/tmp/custom-data", MONITOR_OUTPUT: "/tmp/override/snap.json" },
      "/tmp"
    );
    assert.equal(fromOutput.outPath, resolve("/tmp/override/snap.json"));
    assert.equal(fromOutput.dataDir, resolve("/tmp/override"));
    assert.deepEqual([...parseMonitorOnlyIds(" bwh , dmit , , lisahost ")], ["bwh", "dmit", "lisahost"]);

    // L8: macOS LaunchAgent plist XML-escapes special characters and passes plutil -lint
    const trickyPlist = buildLaunchAgentPlist({
      workDir: `/tmp/resnode & radar <v2> "quoted" 'single'`
    });
    assert.match(trickyPlist, /&amp;/);
    assert.match(trickyPlist, /&lt;v2&gt;/);
    assert.match(trickyPlist, /&quot;quoted&quot;/);
    assert.match(trickyPlist, /&apos;single&apos;/);
    if (process.platform === "darwin") {
      const plistFile = join(work, "test.plist");
      writeFileSync(plistFile, trickyPlist, "utf8");
      execFileSync("plutil", ["-lint", plistFile], { stdio: "pipe" });
    }

    // L2: serve-static serves exact configured IndexNow key file while still rejecting arbitrary .txt
    const previewRoot = join(work, "preview-root");
    const previewKey = "previewkey1234567890abcdef";
    mkdirSync(join(previewRoot, "dist"), { recursive: true });
    writeFileSync(join(previewRoot, "dist/index.html"), "<!doctype html><title>preview</title>");
    writeFileSync(join(previewRoot, `dist/${previewKey}.txt`), `${previewKey}\n`);
    writeFileSync(join(previewRoot, "dist/other.txt"), "secret\n");
    const runtime = await startStaticPreview(
      {
        rootDir: previewRoot,
        port: 0,
        rebuild: false,
        indexNowKey: previewKey,
        statsDbPath: join(work, "preview-stats.sqlite")
      },
      { logger: { log() {} } }
    );
    try {
      const keyRes = await fetch(`${runtime.url}${previewKey}.txt`);
      assert.equal(keyRes.status, 200);
      assert.equal((await keyRes.text()).trim(), previewKey);
      const otherRes = await fetch(`${runtime.url}other.txt`);
      assert.equal(otherRes.status, 403);
    } finally {
      await runtime.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 regressions: affiliate-helper (H2, H3, M5, M6, M7, M14) & social/community ops (M10, M11, L5, L6, L7)", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-aff-ops-"));
  try {
    // H2: corrupt vault & override JSON fail loudly without destroying file
    const corruptVault = join(work, "vault.json");
    writeFileSync(corruptVault, '{"schemaVersion":1,"providers":{"bwh":{"password":"keep"', "utf8");
    assert.throws(
      () => loadOrCreateVaultCredentials(corruptVault, "dmit", { email: "ops@example.com" }),
      /Corrupt affiliate vault/
    );
    assert.match(readFileSync(corruptVault, "utf8"), /"keep"/);

    const corruptOverride = join(work, "overrides.json");
    writeFileSync(corruptOverride, "{broken", "utf8");
    await assert.rejects(
      updateAffiliateCatalogEntry({ catalogFile: corruptOverride, providerId: "bwh", affId: "1" }),
      /Corrupt affiliate overrides/
    );

    // H3: reject untrusted / non-HTTPS registration origins
    assert.throws(
      () => assertTrustedRegistrationUrl("https://evil-phish.example/register.php", "bwh"),
      /provider-approved HTTPS origin/
    );
    assert.throws(
      () => assertTrustedRegistrationUrl("http://bwh81.net/register.php", "bwh"),
      /provider-approved HTTPS origin/
    );
    assert.equal(
      assertTrustedRegistrationUrl("https://bwh81.net/register.php", "bwh"),
      "https://bwh81.net/register.php"
    );

    // M6: dollar signs in promoLabel and Object.freeze + sibling exports stay 100% intact
    const jsCat = join(work, "catalog.js");
    writeFileSync(
      jsCat,
      `export const EXTRA_KEEP = "preserved";\nexport const AFFILIATE_PROFILES = Object.freeze({\n  "bwh": { "affParam": "aff", "affId": "1" }\n});\nexport const FOOTER_KEEP = 42;\n`,
      "utf8"
    );
    await updateAffiliateCatalogEntry({
      catalogFile: jsCat,
      providerId: "bwh",
      promoLabel: "$10 off $& $$ $' promo"
    });
    const updatedJs = readFileSync(jsCat, "utf8");
    assert.match(updatedJs, /export const EXTRA_KEEP = "preserved";/);
    assert.match(updatedJs, /export const FOOTER_KEEP = 42;/);
    assert.match(updatedJs, /Object\.freeze\(/);
    assert.ok(updatedJs.includes(`"$10 off $& $$ $' promo"`));

    const badShapeJs = join(work, "bad-shape.js");
    writeFileSync(badShapeJs, `export const KEEP_ONLY = 1;\n`, "utf8");
    await assert.rejects(
      updateAffiliateCatalogEntry({ catalogFile: badShapeJs, providerId: "bwh", affId: "9" }),
      /Refusing to modify/
    );
    assert.equal(readFileSync(badShapeJs, "utf8"), `export const KEEP_ONLY = 1;\n`);

    // M7: resolve relative referral URLs, reject external links, preserve aff_id param, never save dashboard page
    const extVsOwn = extractAffiliateIdFromHtml(
      `<a href="https://tracker.other.example/?aff=99999">Ad</a><input readonly value="/aff.php?aff_id=Alpha42" />`,
      "https://bwh81.net/affiliates.php",
      { provider: "bwh" }
    );
    assert.equal(extVsOwn.found, true);
    assert.equal(extVsOwn.affParam, "aff_id");
    assert.equal(extVsOwn.affId, "Alpha42");
    assert.equal(extVsOwn.affUrl, "https://bwh81.net/aff.php?aff_id=Alpha42");

    const dashOnly = extractAffiliateIdFromHtml(
      `<div>Your code: aff=555</div>`,
      "https://bwh81.net/affiliates.php",
      { provider: "bwh" }
    );
    assert.equal(dashOnly.found, true);
    assert.equal(dashOnly.affId, "555");
    assert.equal(dashOnly.affUrl, "");

    // M14 & M5: zero hardcoded personal defaults, redacted display, default runtime override path
    assert.throws(() => generatePlusEmail("", "bwh"), /Invalid base email/);
    const cliDefaults = parseAffiliateCliArgs([], {});
    assert.equal(cliDefaults.email, "");
    assert.equal(cliDefaults.phone, "");
    assert.match(cliDefaults.catalogFile, /data\/community\/affiliate-overrides\.json$/);
    assert.equal(redactContactEmail("alice@example.com"), "al***@example.com");

    // L5, L6, M11: EU counts GB+DE+EU deduplicated per product, pushTg throws on missing creds, common snapshot clock
    const socialPayload = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T02:00:00.000Z",
      publishedAt: "2026-11-28T02:00:00.000Z",
      sourceCount: 2,
      summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: "2026-11-28T00:00:00.000Z", retentionDays: 7, limit: 300 },
      exchangeRates: {
        base: "CNY",
        date: "2026-11-28",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
      },
      products: [
        {
          id: "uk-1",
          sourceId: "src-lisahost",
          providerId: "lisahost",
          provider: "LisaHost",
          category: "vps",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://lisahost.com/cart.php?a=add&pid=10",
          fetchedAt: "2026-11-28T02:00:00.000Z",
          status: "available",
          statusLabel: "现货在售",
          orderUrl: "https://lisahost.com/cart.php?a=add&pid=10",
          evidence: "official cart",
          evidenceLevel: { value: "official-order", label: "官方订购", className: "ev-order" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }],
          region: "英国伦敦",
          price: "$10/mo",
          priceValue: 10,
          currency: "USD",
          name: "UK Plan"
        },
        {
          id: "de-1",
          sourceId: "src-vps",
          providerId: "vps",
          provider: "V.PS",
          category: "vps",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://vps.hosting/cart.php?a=add&pid=20",
          fetchedAt: "2026-11-28T02:00:00.000Z",
          status: "available",
          statusLabel: "现货在售",
          orderUrl: "https://vps.hosting/cart.php?a=add&pid=20",
          evidence: "official cart",
          evidenceLevel: { value: "official-order", label: "官方订购", className: "ev-order" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }],
          region: "德国法兰克福 / 荷兰阿姆斯特丹",
          price: "$12/mo",
          priceValue: 12,
          currency: "USD",
          name: "DE+NL Plan"
        }
      ],
      events: []
    };
    const stats = computeSocialMarketStats(socialPayload, {
      nowMs: Date.parse("2026-11-30T02:00:00.000Z")
    });
    assert.equal(stats.date, "2026-11-28");
    const euRow = stats.regionalBreakdown.find((r) => r.region === "EU");
    assert.equal(euRow.count, 2);

    const socialFile = join(work, "social-products.json");
    writeFileSync(socialFile, JSON.stringify(socialPayload), "utf8");
    const socialOut = await generateSocialDigest({
      inputPath: socialFile,
      outDir: join(work, "social-out"),
      nowMs: Date.parse("2026-11-30T02:00:00.000Z"),
      pushTg: false
    });
    assert.match(socialOut.digest.xPostZh, /2026-11-28/);
    assert.match(socialOut.digest.communityBrief, /2026-11-28/);

    await assert.rejects(
      generateSocialDigest({
        inputPath: socialFile,
        outDir: join(work, "social-fail"),
        pushTg: true,
        botToken: "",
        adminChatId: ""
      }),
      /Missing TG_BOT_TOKEN/
    );

    // L7 & M11: per-slot QR ok=false on expiry/hash mismatch, and stale snapshot blocks public broadcast
    const qrDir = join(work, "qrs");
    mkdirSync(qrDir, { recursive: true });
    const png = renderBattleCardPng(stats);
    writeFileSync(join(qrDir, "wechat-group-1.png"), png);
    writeFileSync(
      join(qrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-20T00:00:00.000Z",
        expiresAt: "2026-11-27T00:00:00.000Z",
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: createHash("sha256").update(png).digest("hex"),
            exportedAt: "2026-11-20T00:00:00.000Z",
            expiresAt: "2026-11-27T00:00:00.000Z"
          }
        }
      })
    );
    mkdirSync(join(work, "data/community"), { recursive: true });
    writeFileSync(
      join(work, "data/community/config.json"),
      JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] })
    );
    const expiredAudit = auditEffectiveCommunityQrs({
      rootDir: work,
      qrDir,
      communityConfigPath: join(work, "data/community/config.json"),
      nowMs: Date.parse("2026-11-28T03:00:00.000Z")
    });
    assert.equal(expiredAudit.ok, false);
    assert.equal(expiredAudit.wechatQrs[0].ok, false);
    assert.equal(expiredAudit.wechatQrs.filter((q) => q.ok).length, 0);

    // Valid fresh QR, but 24h stale inventory snapshot MUST block public broadcast
    writeFileSync(
      join(qrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T00:00:00.000Z",
        expiresAt: "2026-12-05T00:00:00.000Z",
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: createHash("sha256").update(png).digest("hex"),
            exportedAt: "2026-11-28T00:00:00.000Z",
            expiresAt: "2026-12-05T00:00:00.000Z"
          }
        }
      })
    );
    let sentStale = false;
    const staleOps = await runCommunityOpsMaintenance({
      rootDir: work,
      inputPath: socialFile,
      socialOutDir: join(work, "stale-social"),
      qrDir,
      communityConfigPath: join(work, "data/community/config.json"),
      nowMs: Date.parse("2026-11-29T12:00:00.000Z"),
      pushTgDigest: true,
      botToken: "tok",
      channelId: "@vpsld_radar",
      fetchImpl: async () => {
        sentStale = true;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(staleOps.ok, false);
    assert.equal(sentStale, false);
    assert.ok(staleOps.errors.some((e) => /stale/i.test(e)));

    // M10: --push-tg-digest on a fresh snapshot with a fresh restock event sends ONLY the 1 public digest (digestOnly: true)
    const freshWithEvent = structuredClone(socialPayload);
    freshWithEvent.events = [
      {
        id: "2026-11-28T01:55:00.000Z|restock|uk-1",
        type: "restock",
        at: "2026-11-28T01:55:00.000Z",
        productId: "uk-1",
        providerId: "lisahost",
        provider: "LisaHost",
        name: "UK Plan",
        region: "英国伦敦",
        price: "$10/mo",
        priceValue: 10,
        currency: "USD",
        stockCount: null,
        orderUrl: "https://lisahost.com/cart.php?a=add&pid=10"
      }
    ];
    const freshFile = join(work, "fresh-products.json");
    writeFileSync(freshFile, JSON.stringify(freshWithEvent), "utf8");
    const sentMessages = [];
    const digestOnlyOps = await runCommunityOpsMaintenance({
      rootDir: work,
      inputPath: freshFile,
      socialOutDir: join(work, "fresh-social"),
      qrDir,
      communityConfigPath: join(work, "data/community/config.json"),
      nowMs: Date.parse("2026-11-28T02:10:00.000Z"), // 10 min old, 10:10 CST (>= 08:00)
      pushTgDigest: true,
      botToken: "tok",
      channelId: "@vpsld_radar",
      fetchImpl: async (_url, init) => {
        sentMessages.push(JSON.parse(init.body));
        return { ok: true, status: 200, async json() { return { ok: true, result: { message_id: sentMessages.length } }; } };
      }
    });
    assert.equal(digestOnlyOps.ok, true);
    assert.equal(digestOnlyOps.telegramResult?.publicDigestSent, true);
    assert.equal(digestOnlyOps.telegramResult?.sentChannelMessages, 0);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].text, /每日全网现货与真家宽大盘早报/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 Re-Audit 2/4 regressions: exact origin & per-field fill, live-PID lock & zero-leak errors, M7 no-fallthrough, SEO staging/fail-closed/CST/topic copy, frozen social payload, public TG destination, all-duplicate QR marking, and exact-4096 IndexNow cancel", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-reaudit2-"));
  try {
    // 1) H3: Exact HTTPS origin (reject arbitrary subdomain, port drift, and expectedUrl origin drift)
    assert.throws(
      () => assertTrustedRegistrationUrl("https://evil.bwh81.net/register.php", "bwh"),
      /provider-approved HTTPS origin/
    );
    assert.throws(
      () => assertTrustedRegistrationUrl("https://bwh81.net:8443/register.php", "bwh"),
      /provider-approved HTTPS origin/
    );
    assert.throws(
      () =>
        assertTrustedRegistrationUrl("https://bwh88.net/register.php", "bwh", "pre-fill password", {
          expectedUrl: "https://bwh81.net/register.php"
        }),
      /provider-approved HTTPS origin/
    );
    assert.equal(
      assertTrustedRegistrationUrl("https://bwh81.net/clientarea.php", "bwh", "pre-fill password", {
        expectedUrl: "https://bwh81.net/register.php"
      }),
      "https://bwh81.net/clientarea.php"
    );

    // H3: Per-field pre-fill re-verification catches mid-fill origin/subdomain/port drift before typing password!
    let currentUrl = "https://bwh81.net/register.php";
    const typedFields = [];
    const mockPage = {
      url: () => currentUrl,
      locator(selector) {
        return {
          first() {
            return {
              async count() {
                return 1;
              },
              async isVisible() {
                // Simulate client-side redirect happening right before password gets typed!
                if (selector.includes("password")) {
                  currentUrl = "https://evil.bwh81.net/register.php";
                }
                return true;
              },
              async fill(val) {
                typedFields.push({ selector, val });
              }
            };
          }
        };
      }
    };
    await assert.rejects(
      fillRegistrationFields(mockPage, {
        providerId: "bwh",
        registerUrl: "https://bwh81.net/register.php",
        fields: [
          { label: "email", selectors: ['input[name="email"]'], value: "ops+bwh@example.com" },
          { label: "password", selectors: ['input[name="password"]'], value: "TopSecretPwd!99" }
        ]
      }),
      /pre-fill password[\s\S]*provider-approved HTTPS origin/
    );
    assert.equal(typedFields.length, 1);
    assert.equal(typedFields[0].val, "ops+bwh@example.com");
    assert.equal(
      typedFields.some((f) => f.val === "TopSecretPwd!99"),
      false,
      "Password MUST NEVER be typed after origin drift"
    );

    // Also verify port drift right before safeFillFirstMatching
    let portDriftTyped = false;
    const portDriftPage = {
      url: () => "https://bwh81.net:8443/register.php",
      locator: () => ({
        first: () => ({
          count: async () => 1,
          isVisible: async () => true,
          fill: async () => {
            portDriftTyped = true;
          }
        })
      })
    };
    await assert.rejects(
      safeFillFirstMatching(portDriftPage, ['input[name="email"]'], "ops@example.com", {
        providerId: "bwh",
        expectedUrl: "https://bwh81.net/register.php",
        fieldLabel: "email"
      }),
      /provider-approved HTTPS origin/
    );
    assert.equal(portDriftTyped, false);

    // 2) H2 & M14: Live-PID lock is NEVER evicted by age; dead-PID lock IS reclaimed; corrupt vault errors leak zero secrets!
    const lockedVault = join(work, "live-locked-vault.json");
    const lockPath = `${lockedVault}.lock`;
    writeFileSync(lockPath, `${process.pid}\n${Date.now() - 3_600_000}\n`, "utf8");
    const tenMinAgo = new Date(Date.now() - 600_000);
    utimesSync(lockPath, tenMinAgo, tenMinAgo);
    assert.throws(
      () =>
        loadOrCreateVaultCredentials(lockedVault, "bwh", {
          email: "ops@example.com",
          lockTimeoutMs: 120,
          lockStaleMs: 10
        }),
      /Timed out waiting for exclusive file lock/
    );
    assert.equal(existsSync(lockPath), true, "Live-PID lock must NOT be unlinked by contender");

    // Reclaiming a genuinely dead PID succeeds
    const shortChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert.ok(Number.isInteger(shortChild.pid) && shortChild.pid > 0);
    writeFileSync(lockPath, `${shortChild.pid}\n${Date.now()}\n`, "utf8");
    const releaseReclaimed = acquireFileLockSync(lockedVault, { timeoutMs: 500, staleMs: 60_000 });
    releaseReclaimed();
    assert.equal(existsSync(lockPath), false);

    // M14: Vault JSON syntax/validation errors NEVER include raw JSON snippets or credentials!
    const leakSentinel = "SUPER_SECRET_VAULT_PASSWORD_999";
    const leakyCorruptVault = join(work, "leaky-vault.json");
    writeFileSync(
      leakyCorruptVault,
      `{"schemaVersion":1,"providers":{"bwh":{"password":${leakSentinel}}}}`,
      "utf8"
    );
    let parseErr = null;
    try {
      loadOrCreateVaultCredentials(leakyCorruptVault, "bwh", { email: "ops@example.com" });
    } catch (err) {
      parseErr = err;
    }
    assert.ok(parseErr, "Expected corrupt vault to throw");
    assert.match(parseErr.message, /Corrupt affiliate vault/);
    assert.match(parseErr.message, /SyntaxError/);
    assert.equal(
      parseErr.message.includes(leakSentinel),
      false,
      `Vault parse error leaked credential snippet: ${parseErr.message}`
    );

    const invalidSchemaVault = join(work, "invalid-schema-vault.json");
    writeFileSync(
      invalidSchemaVault,
      JSON.stringify({ schemaVersion: 1, providers: { [leakSentinel]: "not-an-object" } }),
      "utf8"
    );
    let valErr = null;
    try {
      loadOrCreateVaultCredentials(invalidSchemaVault, "bwh", { email: "ops@example.com" });
    } catch (err) {
      valErr = err;
    }
    assert.ok(valErr);
    assert.match(valErr.message, /ValidationError/);
    assert.equal(valErr.message.includes(leakSentinel), false);

    // 3) M7: Rejected third-party referral link NEVER falls through to found:true!
    for (const [html, pageUrl] of [
      [`<a href="https://tracker.other.example/?aff=99999">Ad</a>`, "https://bwh81.net/affiliates.php"],
      [`<input value="https://tracker.other.example/?aff_id=88888" />`, "https://bwh81.net/affiliates.php"],
      [`<a href="//tracker.other.example/?aff=77777">Ad</a>`, "https://bwh81.net/affiliates.php"],
      [`<a href="https://tracker.other.example/?aff=66666">Ad</a>`, ""]
    ]) {
      const res = extractAffiliateIdFromHtml(html, pageUrl, { provider: "bwh" });
      assert.equal(res.found, false, `Third-party referral link must be rejected: ${html}`);
      assert.equal(res.affId, "");
      assert.equal(res.affUrl, "");
    }

    // 4) M2 / M9 / H6 / M4 / L9: SEO fail-closed refresh, atomic staging on mid-run throw, restock CTA, US ISP copy, CST homepage timestamp
    const seoDir = join(work, "seo-atomic");
    const geoDir = join(work, "geo-atomic");
    mkdirSync(seoDir, { recursive: true });
    writeFileSync(
      join(seoDir, "index.html"),
      `<!doctype html><html lang="zh-CN"><head><title>VPS雷达</title></head><body><noscript>old</noscript></body></html>`
    );
    const validInv = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T02:00:00.000Z",
      publishedAt: "2026-11-28T02:00:00.000Z",
      sourceCount: 1,
      summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: "2026-11-28T00:00:00.000Z", retentionDays: 7, limit: 300 },
      exchangeRates: {
        base: "CNY",
        date: "2026-11-28",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
      },
      events: [],
      products: [
        {
          id: "bwh:cn2-1",
          sourceId: "src-bwh",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://bwh81.net/cart.php?a=add&pid=1",
          fetchedAt: "2026-11-28T02:00:00.000Z",
          status: "available",
          statusLabel: "现货在售",
          stockCount: 4,
          price: "$49.99 / quarter",
          priceValue: 49.99,
          currency: "USD",
          name: "CN2 GIA Plan",
          region: "Los Angeles",
          route: "CN2 GIA",
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=1",
          evidence: "official cart",
          evidenceLevel: { value: "stock-count", label: "精确库存 4", className: "ev-stock" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }]
        }
      ]
    };
    generateSeoAndGeoAssets(seoDir, { siteUrl: "https://vpsld.com/", inventory: validInv });
    refreshLiveGeoFiles(geoDir, { siteUrl: "https://vpsld.com/", inventory: validInv });

    // H6: Homepage <noscript> summary includes CST timestamp (2026-11-28 10:00 CST)
    const homeHtml = readFileSync(join(seoDir, "index.html"), "utf8");
    assert.match(homeHtml, /2026-11-28 10:00 CST/);

    // M4: 7-day restock topic CTA filters to restocks (&radarType=restock)
    const restockTopic = SEO_TOPICS.find((t) => t.slug === "recent-restock-vps");
    assert.equal(restockTopic.workbenchQuery, "?view=radar&radarWin=7d&radarType=restock");
    assert.equal(parseUrlState(`https://vpsld.com/${restockTopic.workbenchQuery}`).radar.type, "restock");
    const restockHtml = readFileSync(join(seoDir, "topic/recent-restock-vps/index.html"), "utf8");
    assert.match(restockHtml, /\?view=radar&amp;radarWin=7d&amp;radarType=restock/);
    assert.match(restockHtml, /可能不足 7 天/);
    assert.doesNotMatch(restockHtml, /秒级/);

    // L9: US residential topic headline/copy honestly reflects non-NAT US residential/ISP matches
    const usTopic = SEO_TOPICS.find((t) => t.slug === "us-isp-vps");
    assert.match(usTopic.title, /美国原生家宽 \/ ISP VPS 现货监控/);
    assert.match(usTopic.headline, /美国原生家宽 \/ ISP VPS 现货监控/);
    const usTopicHtml = readFileSync(join(seoDir, "topic/us-isp-vps/index.html"), "utf8");
    assert.match(usTopicHtml, /美国原生家宽 \/ ISP VPS 现货监控/);

    // M9: refreshLiveGeoFiles fails closed on empty inventory and NEVER overwrites existing provider pages with noindex
    const bwhBefore = readFileSync(join(seoDir, "vps/bwh/index.html"), "utf8");
    const llmsBefore = readFileSync(join(geoDir, "llms.txt"), "utf8");
    assert.match(bwhBefore, /<meta name="robots" content="index, follow" \/>/);
    assert.throws(
      () =>
        refreshLiveGeoFiles(geoDir, {
          siteUrl: "https://vpsld.com/",
          inventory: { generatedAt: "2026-11-29T00:00:00.000Z", products: [], events: [] },
          seoDistDir: seoDir
        }),
      /zero products/i
    );
    assert.equal(readFileSync(join(seoDir, "vps/bwh/index.html"), "utf8"), bwhBefore);
    assert.equal(readFileSync(join(geoDir, "llms.txt"), "utf8"), llmsBefore);

    // M2: Mid-run throw during direct generateSeoAndGeoAssets leaves existing HTML 100% untouched & no leftover staging dir
    const throwingProduct = {
      id: "dmit:boom",
      providerId: "dmit",
      provider: "DMIT",
      category: "vps",
      status: "available",
      get name() {
        throw new Error("Simulated mid-run render failure");
      }
    };
    const badMidRunInv = {
      generatedAt: "2026-11-29T06:00:00.000Z",
      publishedAt: "2026-11-29T06:00:00.000Z",
      exchangeRates: validInv.exchangeRates,
      events: [],
      products: [validInv.products[0], throwingProduct]
    };
    assert.throws(
      () => generateSeoAndGeoAssets(seoDir, { siteUrl: "https://vpsld.com/", inventory: badMidRunInv }),
      /Simulated mid-run render failure/
    );
    assert.equal(readFileSync(join(seoDir, "vps/bwh/index.html"), "utf8"), bwhBefore);
    assert.equal(readFileSync(join(seoDir, "index.html"), "utf8"), homeHtml);
    assert.equal(
      readdirSync(seoDir).some((n) => n.startsWith(".seo-staging-")),
      false
    );

    // 5) M11: generateSocialDigest accepts pre-parsed payload without touching inputPath on disk
    const frozenDigest = await generateSocialDigest({
      payload: validInv,
      inputPath: join(work, "must-never-be-read.json"),
      outDir: join(work, "social-from-payload"),
      pushTg: false
    });
    assert.equal(frozenDigest.digest.date, "2026-11-28");

    // 6) L7: Duplicate QR PNG bytes mark ALL duplicate slots (first AND second) ok:false!
    const dupQrRoot = join(work, "dup-qr-root");
    const dupQrDir = join(dupQrRoot, "apps/web/public/community");
    mkdirSync(dupQrDir, { recursive: true });
    mkdirSync(join(dupQrRoot, "data/community"), { recursive: true });
    const stats1 = computeSocialMarketStats(validInv);
    const pngA = renderBattleCardPng(stats1);
    const pngB = renderBattleCardPng({ ...stats1, totalSkus: stats1.totalSkus + 7 });
    const shaA = createHash("sha256").update(pngA).digest("hex");
    const shaB = createHash("sha256").update(pngB).digest("hex");
    writeFileSync(join(dupQrDir, "wechat-group-1.png"), pngA);
    writeFileSync(join(dupQrDir, "wechat-group-2.png"), pngA); // identical to slot 1!
    writeFileSync(join(dupQrDir, "wechat-group-3.png"), pngB); // distinct
    writeFileSync(
      join(dupQrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T00:00:00.000Z",
        expiresAt: "2026-12-05T00:00:00.000Z",
        groups: {
          "1": { file: "wechat-group-1.png", sha256: shaA, exportedAt: "2026-11-28T00:00:00.000Z", expiresAt: "2026-12-05T00:00:00.000Z" },
          "2": { file: "wechat-group-2.png", sha256: shaA, exportedAt: "2026-11-28T00:00:00.000Z", expiresAt: "2026-12-05T00:00:00.000Z" },
          "3": { file: "wechat-group-3.png", sha256: shaB, exportedAt: "2026-11-28T00:00:00.000Z", expiresAt: "2026-12-05T00:00:00.000Z" }
        }
      })
    );
    writeFileSync(
      join(dupQrRoot, "data/community/config.json"),
      JSON.stringify({
        wechatGroupQrUrls: [
          "./community/wechat-group-1.png",
          "./community/wechat-group-2.png",
          "./community/wechat-group-3.png"
        ]
      })
    );
    const dupAudit = auditEffectiveCommunityQrs({
      rootDir: dupQrRoot,
      qrDir: dupQrDir,
      communityConfigPath: join(dupQrRoot, "data/community/config.json"),
      nowMs: Date.parse("2026-11-28T02:10:00.000Z")
    });
    assert.equal(dupAudit.ok, false);
    assert.equal(dupAudit.wechatQrs[0].ok, false, "First duplicate slot MUST also be marked ok: false");
    assert.equal(dupAudit.wechatQrs[1].ok, false, "Second duplicate slot MUST be marked ok: false");
    assert.equal(dupAudit.wechatQrs[2].ok, true, "Unique third slot remains ok: true");
    assert.equal(dupAudit.wechatQrs.filter((q) => q.ok).length, 1);

    // 7) M10: --push-tg-digest with ONLY adminChatId (no public channelId/groupId) fails with missing_public_destination
    const okQrRoot = join(work, "admin-only-root");
    const okQrDir = join(okQrRoot, "apps/web/public/community");
    mkdirSync(okQrDir, { recursive: true });
    mkdirSync(join(okQrRoot, "data/community"), { recursive: true });
    writeFileSync(join(okQrDir, "wechat-group-1.png"), pngA);
    writeFileSync(
      join(okQrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: "2026-11-28T00:00:00.000Z",
        expiresAt: "2026-12-05T00:00:00.000Z",
        groups: {
          "1": { file: "wechat-group-1.png", sha256: shaA, exportedAt: "2026-11-28T00:00:00.000Z", expiresAt: "2026-12-05T00:00:00.000Z" }
        }
      })
    );
    writeFileSync(
      join(okQrRoot, "data/community/config.json"),
      JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] })
    );
    const snapFile = join(okQrRoot, "products.json");
    writeFileSync(snapFile, JSON.stringify(validInv), "utf8");
    let adminOnlyFetchCalled = false;
    const adminOnlyOps = await runCommunityOpsMaintenance({
      rootDir: okQrRoot,
      inputPath: snapFile,
      socialOutDir: join(okQrRoot, "social"),
      qrDir: okQrDir,
      communityConfigPath: join(okQrRoot, "data/community/config.json"),
      nowMs: Date.parse("2026-11-28T02:10:00.000Z"),
      pushTgDigest: true,
      botToken: "tok",
      channelId: "",
      groupId: "",
      adminChatId: "123456789",
      fetchImpl: async () => {
        adminOnlyFetchCalled = true;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(adminOnlyOps.ok, false);
    assert.equal(adminOnlyOps.broadcastSkippedReason, "missing_public_destination");
    assert.equal(adminOnlyFetchCalled, false);

    // 8) M8: readBoundedResponsePreview cancels reader immediately at exact 4096 bytes & guards unbounded .text() fallback
    let pulls = 0;
    let cancelCalled = false;
    const exactStreamRes = new Response(
      new ReadableStream({
        pull(controller) {
          pulls += 1;
          controller.enqueue(Buffer.alloc(1024, "A"));
          if (pulls >= 10) controller.close();
        },
        cancel() {
          cancelCalled = true;
        }
      }),
      { status: 502 }
    );
    const exactPreview = await readBoundedResponsePreview(exactStreamRes, 4096);
    assert.equal(exactPreview.length, 4096);
    assert.equal(cancelCalled, true, "Reader MUST be cancelled immediately at exact 4096 bytes");
    assert.equal(pulls, 4, "Stream MUST stop pulling after exact 4096 bytes");

    let unboundedTextCalled = false;
    const unboundedFallbackRes = {
      status: 502,
      headers: new Headers(),
      async text() {
        unboundedTextCalled = true;
        return "x".repeat(100_000);
      }
    };
    const fallbackPreview = await readBoundedResponsePreview(unboundedFallbackRes, 4096);
    assert.equal(unboundedTextCalled, false, "Fallback MUST NOT read unbounded .text() without bounded content-length");
    assert.equal(fallbackPreview, "");

    const smallFallbackRes = {
      status: 400,
      headers: new Headers({ "content-length": "12" }),
      async text() {
        return "small error!";
      }
    };
    assert.equal(await readBoundedResponsePreview(smallFallbackRes, 4096), "small error!");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 Final Go Re-Audit regressions: H2 race-free lock & async queue, H3 document-bound fill, M2 SEO rollback & en/ preservation, M9 structural inventory validation, M7 strict extraction & save path, M14 error redaction, L9 launch copy", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-finalgo-"));
  const readOnlyDirs = [];
  try {
    // 1) H2: Cross-process 6-worker x 25-round dead-PID lock reclamation has 0 overlapping entries
    const lockStressDir = join(work, "h2-stress");
    mkdirSync(lockStressDir, { recursive: true });
    const lockTarget = join(lockStressDir, "shared.json");
    const lockFile = `${lockTarget}.lock`;
    const eventLog = join(lockStressDir, "events.log");
    const helperFileUrl = `file://${resolve(repoRoot, "scripts/affiliate-helper.mjs")}`;
    const workerScript = `
      import { appendFileSync } from "node:fs";
      import { withFileLock } from ${JSON.stringify(helperFileUrl)};
      const target = process.argv[1];
      const logFile = process.argv[2];
      const id = process.argv[3];
      await withFileLock(target, async () => {
        appendFileSync(logFile, \`ENTER \${id}\\n\`);
        await new Promise((r) => setTimeout(r, 6));
        appendFileSync(logFile, \`EXIT \${id}\\n\`);
      }, { timeoutMs: 10000, staleMs: 30000 });
    `;
    let overlaps = 0;
    let totalEntries = 0;
    const rounds = 25;
    const workersPerRound = 6;
    for (let round = 0; round < rounds; round += 1) {
      const deadProc = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      writeFileSync(lockFile, `${deadProc.pid}\n${Date.now()}\ndead-${round}\n`, "utf8");
      writeFileSync(eventLog, "", "utf8");
      const children = Array.from({ length: workersPerRound }, (_, idx) =>
        spawn(
          process.execPath,
          ["--input-type=module", "-e", workerScript, lockTarget, eventLog, `r${round}-w${idx}`],
          { stdio: ["ignore", "pipe", "pipe"] }
        )
      );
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
    assert.equal(overlaps, 0, "Dead-PID reclamation MUST have 0 overlapping critical-section entries");

    // H2: 2 concurrent same-process async catalog updates serialize via in-process queue (2/2 saves, 0 timeouts)
    const concurrentJsCat = join(work, "concurrent-catalog.js");
    writeFileSync(
      concurrentJsCat,
      `export const AFFILIATE_PROFILES = {\n  "bwh": { "affParam": "aff", "affId": "0" }\n};\n`,
      "utf8"
    );
    const [save1, save2] = await Promise.all([
      updateAffiliateCatalogEntry({ catalogFile: concurrentJsCat, providerId: "bwh", affId: "7001" }),
      updateAffiliateCatalogEntry({ catalogFile: concurrentJsCat, providerId: "dmit", affId: "7002" })
    ]);
    assert.equal(save1.entry.affId, "7001");
    assert.equal(save2.entry.affId, "7002");
    const importedCat = await import(`file://${concurrentJsCat}?v=${Date.now()}`);
    assert.equal(importedCat.AFFILIATE_PROFILES.bwh.affId, "7001");
    assert.equal(importedCat.AFFILIATE_PROFILES.dmit.affId, "7002");

    // Verify async acquireFileLock honors lock cleanup
    const asyncRel = await acquireFileLock(lockTarget, { timeoutMs: 1000 });
    asyncRel();
    assert.equal(existsSync(lockFile), false);

    // 2) H3: Fallback selector re-verification BEFORE every selector probe + document-bound fill (Doc 1 -> Doc 2)
    let fallbackUrl = "https://bwh81.net/register.php";
    const probedSelectors = [];
    const fallbackMockPage = {
      url: () => fallbackUrl,
      locator(selector) {
        probedSelectors.push(selector);
        return {
          first() {
            return {
              async count() {
                if (selector === 'input[name="missing"]') {
                  // Origin drifts right after selector #1 returns hidden, BEFORE selector #2 is probed!
                  fallbackUrl = "https://evil.example/register.php";
                  return 0;
                }
                return 1;
              },
              async isVisible() {
                return selector !== 'input[name="missing"]';
              },
              async fill() {
                throw new Error("Should never reach fill");
              }
            };
          }
        };
      }
    };
    await assert.rejects(
      safeFillFirstMatching(
        fallbackMockPage,
        ['input[name="missing"]', 'input[name="password"]'],
        "TopSecretPwd!",
        { providerId: "bwh", expectedUrl: "https://bwh81.net/register.php", fieldLabel: "password" }
      ),
      /provider-approved HTTPS origin/
    );
    assert.deepEqual(
      probedSelectors,
      ['input[name="missing"]'],
      "Fallback selector #2 MUST NOT be probed after origin drifts"
    );

    // H3: Document-bound mock (same-origin Doc 1 -> Doc 2 swap right between isVisible() and evaluate()!)
    const makeDoc = (origin) => {
      const doc = { defaultView: null };
      const win = { location: { origin }, document: doc };
      doc.defaultView = win;
      const input = {
        tagName: "INPUT",
        type: "password",
        value: "",
        disabled: false,
        readOnly: false,
        isConnected: true,
        ownerDocument: doc,
        dispatchEvent() {}
      };
      return { doc, win, input };
    };
    let activeDocState = makeDoc("https://bwh81.net");
    const doc2State = makeDoc("https://bwh81.net"); // SAME ORIGIN successor document!
    const docBoundMockPage = {
      url: () => "https://bwh81.net/register.php",
      async evaluate(fn, arg) {
        const prevWin = globalThis.window;
        const prevDoc = globalThis.document;
        globalThis.window = activeDocState.win;
        globalThis.document = activeDocState.doc;
        try {
          return fn(arg);
        } finally {
          globalThis.window = prevWin;
          globalThis.document = prevDoc;
        }
      },
      locator() {
        return {
          first() {
            return {
              async count() {
                return 1;
              },
              async isVisible() {
                // Swap to same-origin successor Doc 2 right as visibility returns true on Doc 1!
                activeDocState = doc2State;
                return true;
              },
              async evaluate(fn, arg) {
                const prevWin = globalThis.window;
                const prevDoc = globalThis.document;
                globalThis.window = activeDocState.win;
                globalThis.document = activeDocState.doc;
                try {
                  return fn(activeDocState.input, arg);
                } finally {
                  globalThis.window = prevWin;
                  globalThis.document = prevDoc;
                }
              }
            };
          }
        };
      }
    };
    await assert.rejects(
      safeFillFirstMatching(docBoundMockPage, ['input[name="password"]'], "MUST_NOT_FILL_DOC2", {
        providerId: "bwh",
        expectedUrl: "https://bwh81.net/register.php",
        fieldLabel: "password"
      }),
      /Refusing credential operation/
    );
    assert.equal(doc2State.input.value, "", "Same-origin successor Doc 2 MUST NEVER receive Doc 1 credentials");

    // 3) M2: Preserve non-generated en/custom.html AND never drop providers on read-only topic/ rollback
    const m2Dir = join(work, "seo-m2");
    mkdirSync(m2Dir, { recursive: true });
    writeFileSync(
      join(m2Dir, "index.html"),
      `<!doctype html><html lang="zh-CN"><head><title>VPS雷达</title></head><body><noscript>old</noscript></body></html>`
    );
    const invDay1 = {
      generatedAt: "2026-11-28T02:00:00.000Z",
      publishedAt: "2026-11-28T02:00:00.000Z",
      exchangeRates: { base: "CNY", date: "2026-11-28", rates: { CNY: 1, USD: 7.2 } },
      events: [],
      products: [
        {
          id: "bwh:day1",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          status: "available",
          stockCount: 3,
          price: "$49.99 / quarter",
          priceValue: 49.99,
          currency: "USD",
          name: "CN2 GIA Day1",
          region: "Los Angeles",
          route: "CN2 GIA",
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=1"
        }
      ]
    };
    generateSeoAndGeoAssets(m2Dir, { siteUrl: "https://vpsld.com/", inventory: invDay1 });
    // Independently supplied custom file inside en/ MUST survive rebuilds!
    const customEnPath = join(m2Dir, "en/custom.html");
    writeFileSync(customEnPath, "<!doctype html><h1>Custom EN Guide</h1>\n", "utf8");

    const invDay2 = structuredClone(invDay1);
    invDay2.generatedAt = "2026-11-29T02:00:00.000Z";
    invDay2.publishedAt = "2026-11-29T02:00:00.000Z";
    generateSeoAndGeoAssets(m2Dir, { siteUrl: "https://vpsld.com/", inventory: invDay2 });
    assert.equal(readFileSync(customEnPath, "utf8"), "<!doctype html><h1>Custom EN Guide</h1>\n");
    assert.match(readFileSync(join(m2Dir, "en/index.html"), "utf8"), /2026-11-29 10:00 CST/);

    // Read-only topic/ dir (non-recursive) does NOT trigger rollback or drop 121 -> 0 providers
    const topicDir = join(m2Dir, "topic");
    chmodSync(topicDir, 0o555);
    readOnlyDirs.push(topicDir);
    generateSeoAndGeoAssets(m2Dir, { siteUrl: "https://vpsld.com/", inventory: invDay2 });
    assert.equal(readdirSync(join(m2Dir, "vps")).length, providers.length);
    chmodSync(topicDir, 0o755);

    // Read-only leaf topic/us-isp-vps/ triggers mid-swap EACCES rollback AFTER vps/ swaps — all 121 providers MUST restore intact!
    const bwhBeforeRollback = readFileSync(join(m2Dir, "vps/bwh/index.html"), "utf8");
    const usTopicDir = join(m2Dir, "topic/us-isp-vps");
    chmodSync(usTopicDir, 0o555);
    readOnlyDirs.push(usTopicDir);
    const invDay3 = structuredClone(invDay2);
    invDay3.generatedAt = "2026-11-30T02:00:00.000Z";
    invDay3.publishedAt = "2026-11-30T02:00:00.000Z";
    assert.throws(
      () => generateSeoAndGeoAssets(m2Dir, { siteUrl: "https://vpsld.com/", inventory: invDay3 }),
      /EACCES|EPERM/
    );
    chmodSync(usTopicDir, 0o755);
    assert.equal(readdirSync(join(m2Dir, "vps")).length, providers.length);
    assert.equal(readFileSync(join(m2Dir, "vps/bwh/index.html"), "utf8"), bwhBeforeRollback);
    assert.equal(readFileSync(customEnPath, "utf8"), "<!doctype html><h1>Custom EN Guide</h1>\n");
    assert.equal(
      readdirSync(m2Dir).some((n) => n.startsWith(".seo-staging-") || n.startsWith(".seo-backup-")),
      false
    );

    // 4) M9: Structurally invalid inventory like products:[{}] fails closed BEFORE overwriting llms.txt or seoDistDir!
    const m9GeoDir = join(work, "m9-geo");
    refreshLiveGeoFiles(m9GeoDir, { siteUrl: "https://vpsld.com/", inventory: invDay2 });
    const llmsGood = readFileSync(join(m9GeoDir, "llms.txt"), "utf8");
    const bwhGood = readFileSync(join(m2Dir, "vps/bwh/index.html"), "utf8");
    for (const invalidInv of [
      { generatedAt: "2026-11-30T00:00:00.000Z", products: [{}] },
      { generatedAt: "2026-11-30T00:00:00.000Z", products: [{ id: "only-id" }] },
      {
        generatedAt: "2026-11-30T00:00:00.000Z",
        products: [{ id: "p1", provider: "BWH", status: "invalid-status" }]
      }
    ]) {
      assert.throws(
        () =>
          refreshLiveGeoFiles(m9GeoDir, {
            siteUrl: "https://vpsld.com/",
            inventory: invalidInv,
            seoDistDir: m2Dir
          }),
        /structurally invalid product record/i
      );
      assert.throws(
        () => generateSeoAndGeoAssets(m2Dir, { siteUrl: "https://vpsld.com/", inventory: invalidInv }),
        /structurally invalid product record/i
      );
    }
    assert.equal(readFileSync(join(m9GeoDir, "llms.txt"), "utf8"), llmsGood);
    assert.equal(readFileSync(join(m2Dir, "vps/bwh/index.html"), "utf8"), bwhGood);

    // 5) M7: Exact HTTPS port check, URL/query/attribute stripping on plain-text fallback, and no affId retention on rejected URL
    for (const [html, pageUrl] of [
      [`<a href="https://bwh81.net:8443/aff.php?aff=74829">Referral</a>`, "https://bwh81.net/affiliates.php"],
      [`<a href="http://bwh81.net/aff.php?aff=74829">Referral</a>`, "https://bwh81.net/affiliates.php"],
      [`<a href="https://example.com/search?q=aff%3D31">Search</a>`, "https://bwh81.net/affiliates.php"],
      [`<a href="https://example.com/search?q=aff=31">https://example.com/search?q=aff=31</a>`, "https://bwh81.net/affiliates.php"],
      [`<a href="/search?q=aff=31">Search</a>`, "https://bwh81.net/affiliates.php"],
      [`<p>See /search?q=aff=31 or example.com/search?q=aff=31 or ?q=aff=31</p>`, "https://bwh81.net/affiliates.php"],
      [`<div data-meta="aff=31">No code here</div>`, "https://bwh81.net/affiliates.php"],
      [`<script>const aff = 31;</script><p>None</p>`, "https://bwh81.net/affiliates.php"],
      [`<div>Your code: aff=555</div>`, "https://bwh81.net:8443/affiliates.php"]
    ]) {
      const res = extractAffiliateIdFromHtml(html, pageUrl, { provider: "bwh" });
      assert.equal(res.found, false, `Must reject untrusted/search referral markup: ${html} @ ${pageUrl}`);
      assert.equal(res.affId, "");
      assert.equal(res.affUrl, "");
    }

    // M7 save path: rejected referral URL MUST discard ENTIRE result (NEVER retain affId!)
    const rejectedSave = sanitizeVerifiedAffiliateResult(
      { affId: "74829", affParam: "aff", affUrl: "https://bwh81.net:8443/aff.php?aff=74829" },
      "bwh"
    );
    assert.equal(rejectedSave.accepted, false);
    assert.equal(rejectedSave.result, null);
    const trustedSave = sanitizeVerifiedAffiliateResult(
      { affId: "74829", affParam: "aff", affUrl: "https://bwh81.net/aff.php?aff=74829" },
      "bwh"
    );
    assert.equal(trustedSave.accepted, true);
    assert.equal(trustedSave.result.affId, "74829");

    const m7Vault = join(work, "m7-vault.json");
    assert.throws(
      () =>
        saveVaultAffiliateResult(m7Vault, "bwh", {
          affId: "74829",
          affParam: "aff",
          affUrl: "https://bwh81.net:8443/aff.php?aff=74829"
        }),
      /Refusing to save untrusted referral URL/
    );
    assert.equal(existsSync(m7Vault), false);

    const m7Overrides = join(work, "m7-overrides.json");
    await assert.rejects(
      updateAffiliateCatalogEntry({
        catalogFile: m7Overrides,
        providerId: "bwh",
        affId: "74829",
        affUrl: "https://bwh81.net:8443/aff.php?aff=74829"
      }),
      /Refusing to save untrusted referral URL/
    );
    assert.equal(existsSync(m7Overrides), false);

    // 6) M14: Redact raw JSON snippets in SEO overrides parse errors & redact URL credentials/query/hash in affiliate errors
    const secretOverrideToken = "ULTRA_SECRET_OVERRIDE_TOKEN_98765";
    const badOverridesPath = join(work, "corrupt-seo-overrides.json");
    writeFileSync(badOverridesPath, `{"bwh":{"promoCode":${secretOverrideToken}}}`, "utf8");
    let seoParseErr = null;
    try {
      generateSeoAndGeoAssets(join(work, "seo-m14"), {
        siteUrl: "https://vpsld.com/",
        inventory: invDay2,
        affiliateOverridesPath: badOverridesPath
      });
    } catch (err) {
      seoParseErr = err;
    }
    assert.ok(seoParseErr);
    assert.match(seoParseErr.message, /SyntaxError/);
    assert.ok(seoParseErr.message.includes(badOverridesPath));
    assert.equal(
      seoParseErr.message.includes(secretOverrideToken),
      false,
      `SEO overrides parse error leaked raw JSON snippet: ${seoParseErr.message}`
    );

    assert.equal(
      sanitizeUrlForError("https://alice:SuperSecret99@bwh81.net:8443/register.php?tok=LeakMe#frag"),
      "https://bwh81.net:8443"
    );
    let regUrlErr = null;
    try {
      assertTrustedRegistrationUrl(
        "https://alice:SuperSecret99@bwh81.net:8443/register.php?tok=LeakMe#frag",
        "bwh",
        "navigation",
        { expectedUrl: "https://bob:OtherSecret@bwh81.net/register.php?k=HideMe" }
      );
    } catch (err) {
      regUrlErr = err;
    }
    assert.ok(regUrlErr);
    for (const secret of ["alice", "SuperSecret99", "LeakMe", "frag", "bob", "OtherSecret", "HideMe"]) {
      assert.equal(
        regUrlErr.message.includes(secret),
        false,
        `Registration URL error leaked "${secret}": ${regUrlErr.message}`
      );
    }

    // 7) L9: Launch templates for /topic/us-isp-vps/ match honest "美国原生家宽 / ISP 现货" headline (not "双ISP")
    const launchPosts = readFileSync(
      join(repoRoot, "docs/growth-playbook/community-launch-posts.md"),
      "utf8"
    );
    const usIspLines = launchPosts
      .split(/\r?\n/)
      .filter((line) => line.includes("/topic/us-isp-vps/"));
    assert.equal(usIspLines.length, 2);
    for (const line of usIspLines) {
      assert.match(line, /美国原生家宽 \/ ISP 现货/);
      assert.doesNotMatch(line, /双ISP/);
    }
    assert.doesNotMatch(launchPosts, /跨境选机/);
  } finally {
    for (const d of readOnlyDirs) {
      try {
        chmodSync(d, 0o755);
      } catch {
        // ignore
      }
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v5 re-audit regressions: Finding #8 reserved IndexNow keys, Finding #9 strict 24h digest window, Finding #10 IPv6-only annual exclusion", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-v5-"));
  try {
    // 1) Finding #8: Reserved static `.txt` basenames (llms-full, llms, robots, humans, security, ads — case-insensitive)
    //    MUST be rejected BEFORE touching output, never overwriting llms-full.txt!
    for (const badKey of [
      "llms-full",
      "LLMS-FULL",
      "Llms-Full",
      "llms",
      "robots",
      "humans",
      "security",
      "ads"
    ]) {
      assert.throws(() => validateIndexNowKey(badKey), /INDEXNOW_KEY/i, `Must reject reserved key "${badKey}"`);
    }
    assert.equal(validateIndexNowKey("a1b2c3d4e5f60718"), "a1b2c3d4e5f60718");

    const seoOut = join(work, "seo-indexnow");
    const sampleInv = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T12:00:00.000Z",
      publishedAt: "2026-11-28T12:00:00.000Z",
      exchangeRates: {
        base: "CNY",
        date: "2026-11-28",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
      },
      events: [],
      products: [
        {
          id: "racknerd:ipv4-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          category: "vps",
          status: "available",
          price: "$18.00 / Annually",
          priceValue: 18,
          currency: "USD",
          name: "Annual KVM 1G IPv4",
          region: "Los Angeles",
          hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
          bandwidth: "1 Gbps / 2000 GB / 1 IPv4",
          orderUrl: "https://my.racknerd.com/cart.php?a=add&pid=1"
        },
        {
          id: "greencloud:dualstack-annual",
          providerId: "greencloud",
          provider: "GreenCloud",
          category: "vps",
          status: "available",
          price: "$22.00 / Annually",
          priceValue: 22,
          currency: "USD",
          name: "Annual Dual-Stack KVM",
          region: "Seattle",
          hardware: "1 vCPU / 1 GB RAM / 20 GB NVMe",
          bandwidth: "1 Gbps / 1500 GB / 1 IPv4 + /64 IPv6",
          orderUrl: "https://greencloudvps.com/billing/cart.php?a=add&pid=2"
        },
        {
          id: "halocloud:ipv6-only-annual",
          providerId: "halocloud",
          provider: "HaloCloud",
          category: "vps",
          status: "available",
          price: "$2.00 / Annually",
          priceValue: 2,
          currency: "USD",
          name: "HK Standard IPv6 - 500GB (Special Offer)",
          region: "香港",
          route: "HK Standard IPv6",
          hardware: "CPU 1 Core / Memory 512 MB / Disk 5 GB",
          bandwidth: "Bandwidth Shared 500 Mbps / Traffic 500 GB / IPv6 /120",
          orderUrl: "https://halocloud.net/cart.php?a=add&pid=47"
        },
        {
          id: "vendor:explicit-ipv6-only-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          category: "vps",
          status: "available",
          price: "$5.00 / Annually",
          priceValue: 5,
          currency: "USD",
          name: "Budget Annual IPv6 Only Micro",
          region: "Los Angeles",
          hardware: "1 vCPU / 512 MB RAM / 10 GB SSD",
          bandwidth: "500 Mbps / 500 GB / 无 IPv4 仅 IPv6",
          orderUrl: "https://my.racknerd.com/cart.php?a=add&pid=99"
        },
        {
          id: "vendor:feature-no-ipv4-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          category: "vps",
          status: "available",
          price: "$6.00 / Annually",
          priceValue: 6,
          currency: "USD",
          name: "Annual Feature No-V4 Plan",
          region: "Los Angeles",
          hardware: "1 vCPU / 512 MB RAM / 10 GB SSD",
          bandwidth: "500 Mbps / 500 GB",
          raw: { features: { IPv4: 0, IPv6: "/64" } },
          orderUrl: "https://my.racknerd.com/cart.php?a=add&pid=100"
        },
        {
          id: "vendor:nat-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          category: "vps",
          status: "available",
          price: "$4.00 / Annually",
          priceValue: 4,
          currency: "USD",
          name: "Annual NAT Shared VPS",
          region: "Los Angeles",
          hardware: "1 vCPU / 512 MB RAM / 10 GB SSD",
          bandwidth: "500 Mbps / 500 GB / NAT 20 ports",
          orderUrl: "https://my.racknerd.com/cart.php?a=add&pid=101"
        }
      ]
    };

    generateSeoAndGeoAssets(seoOut, { siteUrl: "https://vpsld.com/", inventory: sampleInv });
    const goodLlmsFull = readFileSync(join(seoOut, "llms-full.txt"), "utf8");
    assert.match(goodLlmsFull, /# VPS雷达 \(vpsld\) — Curated Live Deals/);

    assert.throws(
      () =>
        generateSeoAndGeoAssets(seoOut, {
          siteUrl: "https://vpsld.com/",
          inventory: sampleInv,
          indexNowKey: "llms-full"
        }),
      /INDEXNOW_KEY.*reserved static file "llms-full\.txt"/i
    );
    // Existing llms-full.txt MUST remain completely untouched!
    assert.equal(readFileSync(join(seoOut, "llms-full.txt"), "utf8"), goodLlmsFull);

    // 2) Finding #10: Annual-plan topic page excludes IPv6-only, no-IPv4, and NAT plans while preserving IPv4 & dual-stack plans
    assert.equal(isIpv6OnlyPlan(sampleInv.products[0]), false);
    assert.equal(isIpv6OnlyPlan(sampleInv.products[1]), false);
    assert.equal(isIpv6OnlyPlan(sampleInv.products[2]), true);
    assert.equal(isIpv6OnlyPlan(sampleInv.products[3]), true);
    assert.equal(isIpv6OnlyPlan(sampleInv.products[4]), true);

    const annualHtml = readFileSync(join(seoOut, "topic/budget-annual-vps/index.html"), "utf8");
    assert.match(annualHtml, /Annual KVM 1G IPv4/);
    assert.match(annualHtml, /Annual Dual-Stack KVM/);
    assert.doesNotMatch(annualHtml, /HK Standard IPv6 - 500GB/);
    assert.doesNotMatch(annualHtml, /Budget Annual IPv6 Only Micro/);
    assert.doesNotMatch(annualHtml, /Annual Feature No-V4 Plan/);
    assert.doesNotMatch(annualHtml, /Annual NAT Shared VPS/);

    const launchPosts = readFileSync(
      join(repoRoot, "docs/growth-playbook/community-launch-posts.md"),
      "utf8"
    );
    assert.match(launchPosts, /自动过滤 NAT 容器与纯 IPv6 \/ 无 IPv4 方案.*budget-annual-vps/);
    assert.doesNotMatch(launchPosts, /跨境选机/);

    // 3) Finding #9: 24-hour social digest MUST reject undated, invalid-date, >24h-old, and future ("tomorrow") events
    const refIso = "2026-11-28T12:00:00.000Z";
    const digestPayload = {
      generatedAt: refIso,
      publishedAt: refIso,
      exchangeRates: sampleInv.exchangeRates,
      products: [sampleInv.products[0]],
      events: [
        {
          id: "valid-within-24h",
          type: "restock",
          at: "2026-11-28T06:00:00.000Z", // 6h ago -> COUNT
          productId: "racknerd:ipv4-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          name: "Valid Recent Restock",
          price: "$18.00 / Annually"
        },
        {
          id: "valid-price-drop",
          type: "price",
          at: "2026-11-27T12:00:00.000Z", // exactly 24h ago -> COUNT
          productId: "racknerd:ipv4-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          name: "Valid Boundary Drop",
          previousPrice: "$25.00 / Annually",
          previousPriceValue: 25,
          price: "$18.00 / Annually",
          priceValue: 18,
          currency: "USD"
        },
        {
          id: "undated-event",
          type: "restock",
          // missing `at` -> MUST IGNORE
          productId: "racknerd:ipv4-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          name: "Undated Ghost Restock",
          price: "$18.00 / Annually"
        },
        {
          id: "invalid-date-event",
          type: "restock",
          at: "not-a-timestamp", // invalid `at` -> MUST IGNORE
          productId: "racknerd:ipv4-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          name: "Invalid Date Restock",
          price: "$18.00 / Annually"
        },
        {
          id: "future-tomorrow-event",
          type: "restock",
          at: "2026-11-29T12:00:00.000Z", // tomorrow (+24h future) -> MUST IGNORE
          productId: "racknerd:ipv4-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          name: "Future Tomorrow Restock",
          price: "$18.00 / Annually"
        },
        {
          id: "future-one-second-event",
          type: "restock",
          at: "2026-11-28T12:00:01.000Z", // +1s future -> MUST IGNORE
          productId: "racknerd:ipv4-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          name: "Future 1s Restock",
          price: "$18.00 / Annually"
        },
        {
          id: "too-old-event",
          type: "restock",
          at: "2026-11-27T11:59:59.000Z", // 24h + 1s ago -> MUST IGNORE
          productId: "racknerd:ipv4-annual",
          providerId: "racknerd",
          provider: "RackNerd",
          name: "Stale 25h Restock",
          price: "$18.00 / Annually"
        }
      ]
    };

    const stats24h = computeSocialMarketStats(digestPayload);
    assert.equal(stats24h.restocks24h, 1, "Must count ONLY valid restocks in [now-24h, now]");
    assert.equal(stats24h.priceDrops24h, 1, "Must count ONLY valid price drops in [now-24h, now]");
    assert.equal(stats24h.signals24h, 2);
    assert.deepEqual(
      stats24h.topHighlights.map((h) => h.id).sort(),
      ["valid-price-drop", "valid-within-24h"]
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v6 re-audit regressions: Finding #5 isIpv6OnlyPlan both directions, Finding #6 workbench CTA/copy honesty, Finding #7 indexnow-push rejects reserved keys, Finding #8 refuse overwriting pre-existing static file", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-v6-"));
  try {
    // 1) Finding #5: isIpv6OnlyPlan — BOTH directions!
    // 1a) Positive (IPv6-only / no-IPv4 phrasing must return TRUE even though substring "IPv4" appears)
    for (const ipv6OnlyCase of [
      { name: "Budget Micro", bandwidth: "IPv6 / IPv4 not included" },
      { name: "Budget Micro", bandwidth: "500 Mbps / IPv4 is not included / /64 IPv6" },
      { name: "Budget Micro", bandwidth: "IPv6 / without IPv4" },
      { name: "Budget Micro", bandwidth: "IPv4: 0 / IPv6 /64" },
      { name: "Budget Micro", bandwidth: "0x IPv4 + /64 IPv6" },
      { name: "Budget Micro", bandwidth: "0 IPv4 / 1 /64 IPv6" },
      { name: "Budget Micro", bandwidth: "不含 IPv4 / 仅 IPv6" },
      { name: "Budget Micro", bandwidth: "无独立 IPv4" },
      { name: "Budget Micro", bandwidth: "不含独立 IPv4" },
      { name: "Budget Micro", bandwidth: "不带 IPv4" },
      { name: "Budget Micro", features: { ipv6Only: true } },
      { name: "Budget Micro", features: { ipv6Only: 1 } },
      { name: "Budget Micro", features: { ipv6Only: "1" } },
      { name: "Budget Micro", features: { ipv6Only: "true" } },
      { name: "Budget Micro", features: { ipv6Only: "yes" } },
      { name: "Budget Micro", features: { noIpv4: 1 } },
      { name: "Budget Micro", features: { no_ipv4: "true" } },
      { name: "Budget Micro", ipv6Only: true }
    ]) {
      assert.equal(
        isIpv6OnlyPlan(ipv6OnlyCase),
        true,
        `Expected IPv6-only=true for ${JSON.stringify(ipv6OnlyCase)}`
      );
    }

    // 1b) Negative (explicit falsy flags like ipv6Only: 0 / "0" / false / "false" / "no" / "" MUST return FALSE)
    for (const hasIpv4Case of [
      { name: "KVM 1G", features: { ipv6Only: 0 } },
      { name: "KVM 1G", features: { ipv6Only: "0" } },
      { name: "KVM 1G", features: { ipv6Only: false } },
      { name: "KVM 1G", features: { ipv6Only: "false" } },
      { name: "KVM 1G", features: { ipv6Only: "no" } },
      { name: "KVM 1G", features: { ipv6Only: "" } },
      { name: "KVM 1G", features: { ipv6Only: null } },
      { name: "KVM 1G", features: { ipv6_only: 0 } },
      { name: "KVM 1G", features: { noIpv4: 0 } },
      { name: "KVM 1G", features: { no_ipv4: "false" } },
      { name: "KVM 1G", ipv6Only: 0 },
      { name: "KVM 1G", bandwidth: "1 IPv4 + /64 IPv6", features: { ipv6Only: 0 } }
    ]) {
      assert.equal(
        isIpv6OnlyPlan(hasIpv4Case),
        false,
        `Expected IPv6-only=false for ${JSON.stringify(hasIpv4Case)}`
      );
    }

    const v6Inv = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T12:00:00.000Z",
      publishedAt: "2026-11-28T12:00:00.000Z",
      exchangeRates: {
        base: "CNY",
        date: "2026-11-28",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
      },
      events: [],
      products: [
        {
          id: "racknerd:ipv6only-zero-flag",
          providerId: "racknerd",
          provider: "RackNerd",
          category: "vps",
          status: "available",
          price: "$15.00 / Annually",
          priceValue: 15,
          currency: "USD",
          name: "Annual KVM FlagZero Plan",
          region: "Los Angeles",
          hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
          bandwidth: "1 Gbps / 2000 GB",
          raw: { features: { ipv6Only: 0 } },
          orderUrl: "https://my.racknerd.com/cart.php?a=add&pid=201"
        },
        {
          id: "racknerd:ipv4-not-included",
          providerId: "racknerd",
          provider: "RackNerd",
          category: "vps",
          status: "available",
          price: "$4.00 / Annually",
          priceValue: 4,
          currency: "USD",
          name: "Annual V6 Negation Plan",
          region: "Los Angeles",
          hardware: "1 vCPU / 512 MB RAM / 10 GB SSD",
          bandwidth: "500 Mbps / IPv6 / IPv4 not included",
          orderUrl: "https://my.racknerd.com/cart.php?a=add&pid=202"
        },
        {
          id: "racknerd:monthly-ipv4",
          providerId: "racknerd",
          provider: "RackNerd",
          category: "vps",
          status: "available",
          price: "$5.00 / Monthly",
          priceValue: 5,
          currency: "USD",
          name: "Monthly Dedicated V4 Plan",
          region: "Los Angeles",
          hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
          bandwidth: "1 Gbps / 1000 GB / 1 IPv4",
          orderUrl: "https://my.racknerd.com/cart.php?a=add&pid=203"
        }
      ]
    };

    const seoOut = join(work, "seo-v6");
    generateSeoAndGeoAssets(seoOut, { siteUrl: "https://vpsld.com/", inventory: v6Inv });

    const annualHtml = readFileSync(join(seoOut, "topic/budget-annual-vps/index.html"), "utf8");
    assert.match(annualHtml, /Annual KVM FlagZero Plan/, "ipv6Only: 0 plan MUST remain included");
    assert.doesNotMatch(annualHtml, /Annual V6 Negation Plan/, "IPv6 / IPv4 not included plan MUST be excluded");

    // 2) Finding #6: Topic-to-workbench CTAs & launch copy honestly distinguish static IPv4 topic pages
    //    vs live workbench filters (which retain IPv6-only plans for full comparison)
    const monthlyHtml = readFileSync(join(seoOut, "topic/cheap-monthly-vps/index.html"), "utf8");
    for (const [slug, html] of [
      ["budget-annual-vps", annualHtml],
      ["cheap-monthly-vps", monthlyHtml]
    ]) {
      assert.match(
        html,
        /在实时终端查看全部同预算非 NAT 套餐（含纯 IPv6/,
        `${slug} workbench CTA must disclose that the live workbench view includes IPv6-only plans`
      );
      assert.doesNotMatch(
        html,
        /在实时工作台中交互筛选本专题/,
        `${slug} must not claim workbench URL replicates the static IPv6-only exclusion`
      );
    }

    const launchPosts = readFileSync(
      join(repoRoot, "docs/growth-playbook/community-launch-posts.md"),
      "utf8"
    );
    assert.doesNotMatch(
      launchPosts,
      /三个硬核防坑开关，搜出来的直接就是能用的独享 IPv4 机器/,
      "Launch copy must not claim workbench toggles alone exclude IPv6-only plans"
    );
    assert.match(launchPosts, /实时工作台保留纯 IPv6 方案/);
    assert.doesNotMatch(launchPosts, /跨境选机/);

    // 3) Finding #7: indexnow-push.mjs MUST reject reserved keys like "llms-full" (both API & CLI --dry-run)
    for (const reserved of ["llms-full", "LLMS-FULL", "llms", "robots", "humans", "security", "ads"]) {
      assert.throws(
        () =>
          buildIndexNowPayloads({
            urls: ["https://vpsld.com/"],
            key: reserved,
            siteUrl: "https://vpsld.com/"
          }),
        /INDEXNOW_KEY/i,
        `buildIndexNowPayloads must reject reserved key "${reserved}"`
      );
      await assert.rejects(
        pushIndexNow({
          urls: ["https://vpsld.com/"],
          key: reserved,
          siteUrl: "https://vpsld.com/",
          dryRun: true
        }),
        /INDEXNOW_KEY/i,
        `pushIndexNow(--dry-run) must reject reserved key "${reserved}"`
      );
    }
    const cliReserved = spawnSync(
      process.execPath,
      [
        join(repoRoot, "scripts/indexnow-push.mjs"),
        "--dry-run",
        "--key",
        "llms-full",
        "--sitemap",
        join(seoOut, "sitemap.xml")
      ],
      { encoding: "utf8" }
    );
    assert.notEqual(cliReserved.status, 0, "indexnow-push CLI --dry-run --key llms-full must exit non-zero");
    assert.match(cliReserved.stderr, /reserved static file "llms-full\.txt"/i);

    // 4) Finding #8: build-seo-pages.mjs MUST refuse to overwrite pre-existing static files in outputDir or publicDir
    const siteVerifyContent = "google-site-verification: keep-this-static-file\n";
    const existingStaticPath = join(seoOut, "site-verification.txt");
    writeFileSync(existingStaticPath, siteVerifyContent, "utf8");
    assert.throws(
      () =>
        generateSeoAndGeoAssets(seoOut, {
          siteUrl: "https://vpsld.com/",
          inventory: v6Inv,
          indexNowKey: "site-verification"
        }),
      /Refusing to overwrite existing static file/i
    );
    assert.equal(
      readFileSync(existingStaticPath, "utf8"),
      siteVerifyContent,
      "Pre-existing site-verification.txt in outputDir must remain completely untouched"
    );

    // Also block colliding with a static file in publicDir!
    const customPublicDir = join(work, "custom-public");
    mkdirSync(customPublicDir, { recursive: true });
    writeFileSync(join(customPublicDir, "partner-verify-1234.txt"), "partner-static-asset\n", "utf8");
    const freshOut = join(work, "fresh-out");
    assert.throws(
      () =>
        generateSeoAndGeoAssets(freshOut, {
          siteUrl: "https://vpsld.com/",
          inventory: v6Inv,
          indexNowKey: "partner-verify-1234",
          publicDir: customPublicDir
        }),
      /Refusing to overwrite existing static file/i
    );
    assert.equal(existsSync(join(freshOut, "partner-verify-1234.txt")), false);

    // Idempotent rebuild with the SAME valid IndexNow key MUST succeed!
    const validKey = "a1b2c3d4e5f60718";
    generateSeoAndGeoAssets(freshOut, {
      siteUrl: "https://vpsld.com/",
      inventory: v6Inv,
      indexNowKey: validKey,
      publicDir: customPublicDir
    });
    assert.equal(readFileSync(join(freshOut, `${validKey}.txt`), "utf8"), `${validKey}\n`);
    generateSeoAndGeoAssets(freshOut, {
      siteUrl: "https://vpsld.com/",
      inventory: v6Inv,
      indexNowKey: validKey,
      publicDir: customPublicDir
    });
    assert.equal(readFileSync(join(freshOut, `${validKey}.txt`), "utf8"), `${validKey}\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v7 re-audit regressions: Finding #7 isIpv6OnlyPlan both directions, Finding #8 matching publicDir IndexNow key allowed, Finding #9 native-ip-vps CTA zero '同预算', Finding #10 launch posts llms-full.txt accuracy", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-v7-"));
  try {
    // 1) Finding #7: Structured IPv4-affirming flags override incidental "IPv6" in name unless ipv6Only is explicitly truthy
    for (const hasIpv4StructuredCase of [
      { name: "IPv6 VM", hasIpv4: true, ipv6Only: 0 },
      { name: "IPv6 VM", hasIpv4: 1, ipv6Only: false },
      { name: "IPv6 VM", hasIpv4: "true", ipv6Only: "0" },
      { name: "IPv6 VM", hasIpv4: "1", ipv6Only: "false" },
      { name: "IPv6 VM", ipv4Count: 1 },
      { name: "IPv6 VM", raw: { ipv4: true } },
      { name: "IPv6 VM", raw: { ipv4: 1 } },
      { name: "IPv6 VM", raw: { hasIpv4: true, ipv6Only: 0 } },
      { name: "IPv6 VM", features: { IPv4: "1" } },
      { name: "IPv6 VM", features: { IPv4: 1 } },
      { name: "IPv6 VM", features: { IPv4: true } },
      { name: "IPv6 VM", features: { IPv4: "1x Dedicated" } },
      { name: "Dual Stack", bandwidth: "1 IPv4 无限流量 + /64 IPv6" }
    ]) {
      assert.equal(
        isIpv6OnlyPlan(hasIpv4StructuredCase),
        false,
        `Expected isIpv6OnlyPlan=false for ${JSON.stringify(hasIpv4StructuredCase)}`
      );
    }

    // Explicit truthy ipv6Only still returns true even alongside hasIpv4
    assert.equal(isIpv6OnlyPlan({ name: "IPv6 VM", hasIpv4: true, ipv6Only: true }), true);
    assert.equal(isIpv6OnlyPlan({ name: "IPv6 VM", ipv4Count: 0 }), true);

    // Expanded EXPLICIT_IPV6_ONLY_RE catches CJK & flexible punctuation IPv4 negations BEFORE positive IPv4 matching
    for (const ipv6OnlyTextCase of [
      { name: "Budget Plan", bandwidth: "IPv6 / IPv4: 无" },
      { name: "Budget Plan", bandwidth: "IPv6 / IPv4：无" },
      { name: "Budget Plan", bandwidth: "IPv6 / IPv4: 0" },
      { name: "Budget Plan", bandwidth: "IPv6 / IPv4：0" },
      { name: "Budget Plan", bandwidth: "IPv6 / IPv4: none" },
      { name: "Budget Plan", bandwidth: "IPv6 / IPv4: no" },
      { name: "Budget Plan", bandwidth: "IPv6 / IPv4: false" },
      { name: "Budget Plan", bandwidth: "IPv6 / IPv4: N/A" },
      { name: "Budget Plan", bandwidth: "IPv6 / IPv4 无" },
      { name: "Budget Plan", bandwidth: "IPv6 / 无IPv4" },
      { name: "Budget Plan", bandwidth: "IPv6 / 不含IPv4" },
      { name: "Budget Plan", bandwidth: "ipv6 / ipv4: NONE" }
    ]) {
      assert.equal(
        isIpv6OnlyPlan(ipv6OnlyTextCase),
        true,
        `Expected isIpv6OnlyPlan=true for ${JSON.stringify(ipv6OnlyTextCase)}`
      );
    }

    // 2) Finding #8: assertIndexNowKeyDoesNotOverwriteStaticFile & generateSeoAndGeoAssets
    //    allow matching key file already in publicDir while still rejecting differing content!
    const pubDir = join(work, "public");
    const outDir = join(work, "out");
    mkdirSync(pubDir, { recursive: true });
    writeFileSync(join(pubDir, "site-verification.txt"), "site-verification\n", "utf8");
    assert.doesNotThrow(() =>
      assertIndexNowKeyDoesNotOverwriteStaticFile("site-verification", {
        outDir,
        publicDir: pubDir
      })
    );

    const v7Inv = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T12:00:00.000Z",
      publishedAt: "2026-11-28T12:00:00.000Z",
      exchangeRates: {
        base: "CNY",
        date: "2026-11-28",
        rates: { CNY: 1, USD: 7.2 }
      },
      events: [],
      products: [
        {
          id: "racknerd:ipv6-vm-has-v4",
          providerId: "racknerd",
          provider: "RackNerd",
          category: "vps",
          status: "available",
          price: "$15.00 / Annually",
          priceValue: 15,
          currency: "USD",
          name: "IPv6 VM",
          region: "Los Angeles",
          hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
          bandwidth: "1 Gbps / 2000 GB",
          hasIpv4: true,
          ipv6Only: 0,
          orderUrl: "https://my.racknerd.com/cart.php?a=add&pid=301"
        },
        {
          id: "racknerd:ipv4-wu",
          providerId: "racknerd",
          provider: "RackNerd",
          category: "vps",
          status: "available",
          price: "$4.00 / Annually",
          priceValue: 4,
          currency: "USD",
          name: "V6 Wu Annual Micro",
          region: "Los Angeles",
          hardware: "1 vCPU / 512 MB RAM / 10 GB SSD",
          bandwidth: "500 Mbps / IPv6 / IPv4: 无",
          orderUrl: "https://my.racknerd.com/cart.php?a=add&pid=302"
        },
        {
          id: "dmit:native-ip-plan",
          providerId: "dmit",
          provider: "DMIT",
          category: "vps",
          status: "available",
          price: "$39.90 / Quarter",
          priceValue: 39.9,
          currency: "USD",
          name: "LA Native IP Pro",
          region: "Los Angeles",
          route: "原生IP CN2 GIA",
          hardware: "2 vCPU / 2 GB RAM / 40 GB NVMe",
          bandwidth: "1 Gbps / 2000 GB / 1 IPv4",
          orderUrl: "https://www.dmit.io/cart.php?a=add&pid=303"
        }
      ]
    };

    generateSeoAndGeoAssets(outDir, {
      siteUrl: "https://vpsld.com/",
      inventory: v7Inv,
      indexNowKey: "site-verification",
      publicDir: pubDir
    });
    assert.equal(readFileSync(join(outDir, "site-verification.txt"), "utf8"), "site-verification\n");

    // Different content in publicDir still fails closed
    writeFileSync(join(pubDir, "site-verification.txt"), "other-service-verification\n", "utf8");
    assert.throws(
      () =>
        assertIndexNowKeyDoesNotOverwriteStaticFile("site-verification", {
          outDir,
          publicDir: pubDir
        }),
      /Refusing to overwrite existing static file/i
    );

    // End-to-end check on generated budget-annual-vps HTML for Finding #7
    const annualHtml = readFileSync(join(outDir, "topic/budget-annual-vps/index.html"), "utf8");
    assert.match(annualHtml, /IPv6 VM/, "IPv6 VM with hasIpv4:true + ipv6Only:0 MUST be included");
    assert.doesNotMatch(annualHtml, /V6 Wu Annual Micro/, "IPv6 / IPv4: 无 plan MUST be excluded");

    // 3) Finding #9: native-ip-vps CTA MUST NOT say "同预算" (no budget filter on ?opt=native&noNat=1)
    const nativeIpHtml = readFileSync(join(outDir, "topic/native-ip-vps/index.html"), "utf8");
    assert.doesNotMatch(nativeIpHtml, /同预算/, "native-ip-vps has no price cap and must NEVER emit '同预算'");
    assert.match(
      nativeIpHtml,
      /在实时终端查看全部原生 IP 非 NAT 套餐（含纯 IPv6，可按规格筛选） →/
    );
    // Budget-capped topics still keep "同预算"
    assert.match(annualHtml, /在实时终端查看全部同预算非 NAT 套餐（含纯 IPv6，可按规格筛选） →/);
    const monthlyHtml = readFileSync(join(outDir, "topic/cheap-monthly-vps/index.html"), "utf8");
    assert.match(monthlyHtml, /在实时终端查看全部同预算非 NAT 套餐（含纯 IPv6，可按规格筛选） →/);

    // 4) Finding #10: community-launch-posts.md accurately describes llms-full.txt as curated GEO summary (NOT full inventory)
    const launchPosts = readFileSync(
      join(repoRoot, "docs/growth-playbook/community-launch-posts.md"),
      "utf8"
    );
    assert.doesNotMatch(
      launchPosts,
      /完整库存表\s*`https:\/\/vpsld\.com\/llms-full\.txt`/,
      "Launch copy must NOT describe llms-full.txt as complete inventory"
    );
    assert.match(launchPosts, /精选高性价比套餐\/主流商家状态摘要\s*`https:\/\/vpsld\.com\/llms-full\.txt`/);
    assert.match(launchPosts, /\/data\/products\.json/);
    assert.doesNotMatch(launchPosts, /跨境选机/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v8 re-audit regressions: Finding #1 unlistable 0111 dir fails closed, Finding #7 isIpv6OnlyPlan excludes riskTags & joins fields with ' | ', Finding #8 English FAQ & llms.txt curated /llms-full.txt wording, symlinked CLI entrypoint", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-v8-"));
  const restrictedDirs = [];
  try {
    // 1) Finding #1: assertIndexNowKeyDoesNotOverwriteStaticFile fails closed on chmod 0111 directories
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      const dirWithCollision = join(work, "unreadable-collision");
      mkdirSync(dirWithCollision, { recursive: true });
      writeFileSync(join(dirWithCollision, "site-verification.txt"), "third-party-token\n", "utf8");
      chmodSync(dirWithCollision, 0o111);
      restrictedDirs.push(dirWithCollision);

      assert.throws(
        () =>
          assertIndexNowKeyDoesNotOverwriteStaticFile("site-verification", {
            outDir: dirWithCollision
          }),
        /Refusing to overwrite existing static file/i
      );

      const dirEmpty0111 = join(work, "unreadable-empty");
      mkdirSync(dirEmpty0111, { recursive: true });
      chmodSync(dirEmpty0111, 0o111);
      restrictedDirs.push(dirEmpty0111);

      assert.throws(
        () =>
          assertIndexNowKeyDoesNotOverwriteStaticFile("site-verification", {
            outDir: dirEmpty0111
          }),
        /Cannot verify IndexNow key collision in unreadable directory/i
      );

      // Even if exact-case matching file exists inside 0111 dir, case-insensitive collisions cannot be verified -> fail closed!
      const dirMatching0111 = join(work, "unreadable-matching");
      mkdirSync(dirMatching0111, { recursive: true });
      writeFileSync(join(dirMatching0111, "site-verification.txt"), "site-verification\n", "utf8");
      chmodSync(dirMatching0111, 0o111);
      restrictedDirs.push(dirMatching0111);

      assert.throws(
        () =>
          assertIndexNowKeyDoesNotOverwriteStaticFile("site-verification", {
            outDir: dirMatching0111
          }),
        /Cannot verify IndexNow key collision in unreadable directory/i
      );
    }
    // Non-existent dir (ENOENT) remains safe
    assert.doesNotThrow(() =>
      assertIndexNowKeyDoesNotOverwriteStaticFile("site-verification", {
        outDir: join(work, "does-not-exist-yet")
      })
    );

    // 2) Finding #7: isIpv6OnlyPlan NEVER misclassifies out-of-stock 1 IPv4 plans via riskTags "unavailable"
    //    and joins distinct fields with " | " so adjacent fields cannot fuse into false IPv4-negation phrases!
    for (const nonIpv6OnlyCase of [
      {
        id: "catalog-iaclouds:plan:114-17",
        status: "unavailable",
        statusLabel: "当前不可订购",
        name: "intel.4c8g · 法兰克福 Pro 大陆优化",
        bandwidth: "1024 Mbps / 流量按量计费 / 1 IPv4",
        riskTags: [{ value: "unavailable", label: "当前不可订购", severity: "high" }]
      },
      {
        id: "catalog-zgovps:plan:los-angeles:142:q",
        status: "unavailable",
        name: "Los Angeles AMD Optimised VPS · Starter",
        bandwidth: "500G/Month/200Mbps / 1 IPV4",
        riskTags: [{ value: "unavailable", label: "当前不可订购", severity: "high" }]
      },
      {
        id: "catalog-yunyoo:plan:8fb8044dd702976c",
        status: "unavailable",
        name: "洛杉矶C.Lite - Mini",
        bandwidth: "带宽 : 500Mbps / 1TB 双向 / 1个 IPv4",
        riskTags: [
          { value: "unavailable", label: "当前不可订购", severity: "high" },
          { value: "incomplete-fields", label: "字段不完整", severity: "medium" }
        ]
      },
      {
        name: "Cross-field boundary guard",
        hardware: "1 vCPU / 1 IPv4",
        bandwidth: "unavailable temporarily",
        note: "no setup fee"
      }
    ]) {
      assert.equal(
        isIpv6OnlyPlan(nonIpv6OnlyCase),
        false,
        `Expected isIpv6OnlyPlan=false for ${JSON.stringify(nonIpv6OnlyCase)}`
      );
    }

    // Genuine IPv6-only plans still return true
    for (const genuineIpv6OnlyCase of [
      { name: "HK Standard IPv6 - Lite", bandwidth: "500 Mbps / IPv6 /120" },
      { name: "HGCLR-Zero", bandwidth: "300Mbps / 1个独立 IPv6" },
      { name: "V6 Micro", bandwidth: "IPv6 / IPv4 unavailable" },
      { name: "V6 Micro", bandwidth: "IPv6 / IPv4: 无" },
      { name: "V6 Flag", ipv6Only: true }
    ]) {
      assert.equal(
        isIpv6OnlyPlan(genuineIpv6OnlyCase),
        true,
        `Expected isIpv6OnlyPlan=true for ${JSON.stringify(genuineIpv6OnlyCase)}`
      );
    }

    // 3) Finding #8 (v8) & Finding #5 (v9): English FAQ, llms.txt & llms-full.txt accurately describe
    //    /llms-full.txt as curated tables, /data/products.json as full live product rows, and /api/v1/pulse
    //    as lightweight live snapshot pointer metadata (snapshotPath, publishedAt, stats)!
    const outDir = join(work, "seo-out");
    const v8Inv = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T12:00:00.000Z",
      publishedAt: "2026-11-28T12:00:00.000Z",
      exchangeRates: {
        base: "CNY",
        date: "2026-11-28",
        rates: { CNY: 1, USD: 7.2 }
      },
      events: [],
      products: [
        {
          id: "bwh:cn2-v8",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          status: "available",
          stockCount: 3,
          price: "$49.99 / quarter",
          priceValue: 49.99,
          currency: "USD",
          name: "CN2 GIA Plan",
          region: "Los Angeles",
          route: "CN2 GIA",
          hardware: "2 vCPU / 1 GB RAM / 20 GB SSD",
          bandwidth: "2.5 Gbps / 1000 GB / 1 IPv4",
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=1"
        }
      ]
    };
    generateSeoAndGeoAssets(outDir, {
      siteUrl: "https://vpsld.com/",
      inventory: v8Inv
    });

    const enHtml = readFileSync(join(outDir, "en/index.html"), "utf8");
    assert.doesNotMatch(
      enHtml,
      /full Markdown tables of live inventory/i,
      "English FAQ must NOT describe /llms-full.txt as full Markdown tables of live inventory"
    );
    assert.doesNotMatch(
      enHtml,
      /Full live inventory is served via[^.]*api\/v1\/pulse/i,
      "English FAQ must NOT advertise /api/v1/pulse as a full live inventory feed"
    );
    assert.match(enHtml, /curated Markdown tables of top in-stock deals/i);
    assert.match(enHtml, /https:\/\/vpsld\.com\/data\/products\.json/);
    assert.match(enHtml, /https:\/\/vpsld\.com\/api\/v1\/pulse/);
    assert.match(
      enHtml,
      /snapshot pointer.*api\/v1\/pulse.*snapshotPath.*publishedAt.*v2.*fallbackPath.*updatedAt.*v1-fallback.*stats/i
    );
    assert.doesNotMatch(enHtml, /跨境选机/);

    const llmsTxt = readFileSync(join(outDir, "llms.txt"), "utf8");
    assert.doesNotMatch(llmsTxt, /Complete live markdown tables/i);
    assert.doesNotMatch(
      llmsTxt,
      /full live inventory is served via[^.]*api\/v1\/pulse/i,
      "llms.txt must NOT advertise /api/v1/pulse as a full live inventory feed"
    );
    assert.match(llmsTxt, /Curated Markdown tables of top in-stock/i);
    assert.match(llmsTxt, /https:\/\/vpsld\.com\/data\/products\.json/);
    assert.match(llmsTxt, /https:\/\/vpsld\.com\/api\/v1\/pulse/);
    assert.match(
      llmsTxt,
      /snapshot pointer at https:\/\/vpsld\.com\/api\/v1\/pulse.*snapshotPath.*publishedAt.*v2.*fallbackPath.*updatedAt.*v1-fallback.*stats/i
    );

    const llmsFullTxt = readFileSync(join(outDir, "llms-full.txt"), "utf8");
    assert.doesNotMatch(
      llmsFullTxt,
      /Full Live Inventory Feeds:.*api\/v1\/pulse/i,
      "llms-full.txt must NOT list /api/v1/pulse under Full Live Inventory Feeds"
    );
    assert.match(llmsFullTxt, /Curated Live Deals/i);
    assert.match(llmsFullTxt, /Full Live Inventory JSON:\s*https:\/\/vpsld\.com\/data\/products\.json/);
    assert.match(
      llmsFullTxt,
      /Live Snapshot Pointer & Status:\s*https:\/\/vpsld\.com\/api\/v1\/pulse.*snapshotPath.*publishedAt.*v2.*fallbackPath.*updatedAt.*v1-fallback.*stats/i
    );

    // 4) Symlinked scripts/ direct-entrypoint check (realpathSync guard never silently exits 0!)
    const repoRoot = fileURLToPath(new URL("../", import.meta.url));
    const linkScriptsDir = join(work, "symlinked-scripts");
    symlinkSync(join(repoRoot, "scripts"), linkScriptsDir);
    const symlinkIndexNow = spawnSync(
      process.execPath,
      [
        join(linkScriptsDir, "indexnow-push.mjs"),
        "--dry-run",
        "--sitemap",
        join(outDir, "sitemap.xml")
      ],
      { encoding: "utf8" }
    );
    assert.equal(symlinkIndexNow.status, 0, symlinkIndexNow.stderr);
    assert.match(
      symlinkIndexNow.stdout,
      /\[IndexNow Dry-Run\] Ready to submit \d+ URLs/,
      "Invoking indexnow-push.mjs via symlinked scripts/ MUST execute CLI instead of exiting silently"
    );

    // 5) Domain 2 v9 Finding #6: growth-playbook README accurately describes IndexNow verification key
    //    generation at build time, daily daemon scheduling, and manual `npm run seo:indexnow` submission
    const growthReadme = readFileSync(join(repoRoot, "docs/growth-playbook/README.md"), "utf8");
    assert.doesNotMatch(
      growthReadme,
      /每次重构建自动\s*IndexNow/,
      "growth-playbook README must NOT claim every rebuild auto-submits to IndexNow"
    );
    assert.match(growthReadme, /scripts\/build-cloudflare\.mjs/);
    assert.match(growthReadme, /scripts\/build-vps\.mjs/);
    assert.match(growthReadme, /scripts\/monitor-daemon\.mjs/);
    assert.match(growthReadme, /npm run seo:indexnow/);
    assert.doesNotMatch(growthReadme, /跨境选机/);
  } finally {
    for (const dir of restrictedDirs) {
      try {
        chmodSync(dir, 0o755);
      } catch {
        // ignore cleanup error
      }
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v9 Finding #4: generate-social-digest rejects non-inventory JSON (including data/v2/latest.json pointer) and preserves existing digest untouched", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-social-v9-"));
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const socialScript = join(repoRoot, "scripts/generate-social-digest.mjs");
  try {
    const outDir = join(work, "social-out");
    const validFile = join(work, "products.json");
    writeFileSync(
      validFile,
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-11-29T06:00:00.000Z",
        publishedAt: "2026-11-29T06:00:00.000Z",
        exchangeRates: { base: "CNY", date: "2026-11-29", rates: { CNY: 1, USD: 7.2 } },
        events: [],
        products: [
          {
            id: "bwh:valid-1",
            providerId: "bwh",
            provider: "BandwagonHost",
            category: "vps",
            status: "available",
            price: "$49.99 / quarter",
            priceValue: 49.99,
            currency: "USD",
            name: "CN2 GIA Plan",
            region: "Los Angeles",
            route: "CN2 GIA"
          }
        ]
      }),
      "utf8"
    );

    // Seed a valid social digest first
    const seeded = await generateSocialDigest({
      inputPath: validFile,
      outDir,
      pushTg: false
    });
    const prevJson = readFileSync(seeded.jsonPath, "utf8");
    const prevMd = readFileSync(seeded.mdPath, "utf8");
    const prevPng = readFileSync(seeded.pngPath);
    assert.equal(JSON.parse(prevJson).stats.totalSkus, 1);

    // Write a realistic v2 latest.json pointer, a v1-fallback pointer, and an arbitrary non-inventory JSON object
    const v2PointerFile = join(work, "latest.json");
    writeFileSync(
      v2PointerFile,
      JSON.stringify({
        schemaVersion: 2,
        dictVersion: 1,
        mode: "v2",
        snapshotId: "snap_1795937338762_ee61abb01a3c",
        generatedAt: "2026-11-29T07:28:58.762Z",
        publishedAt: "2026-11-29T07:31:08.819Z",
        snapshotPath: "data/snapshots/snap_1795937338762_ee61abb01a3c/snapshot.json",
        auditDirPath: "data/snapshots/snap_1795937338762_ee61abb01a3c/audit"
      }),
      "utf8"
    );
    const v1FallbackFile = join(work, "v1-fallback.json");
    writeFileSync(
      v1FallbackFile,
      JSON.stringify({
        schemaVersion: 2,
        mode: "v1-fallback",
        publishedAt: "2026-11-29T07:31:08.819Z",
        products: []
      }),
      "utf8"
    );
    const emptyObjFile = join(work, "empty.json");
    writeFileSync(emptyObjFile, JSON.stringify({ hello: "world" }), "utf8");

    // 1) Programmatic calls MUST reject BEFORE touching any output file
    for (const badPath of [v2PointerFile, v1FallbackFile, emptyObjFile]) {
      await assert.rejects(
        generateSocialDigest({ inputPath: badPath, outDir, pushTg: false }),
        /Invalid inventory JSON.*products array.*latest\.json pointer/i
      );
    }

    // 2) CLI invocation with --input latest.json MUST exit non-zero and preserve existing digest byte-for-byte
    const cliRun = spawnSync(
      process.execPath,
      [socialScript, "--input", v2PointerFile, "--out-dir", outDir],
      { encoding: "utf8" }
    );
    assert.notEqual(cliRun.status, 0, "CLI --input latest.json MUST exit non-zero");
    assert.match(cliRun.stderr, /Invalid inventory JSON.*products array/i);

    assert.equal(readFileSync(seeded.jsonPath, "utf8"), prevJson);
    assert.equal(readFileSync(seeded.mdPath, "utf8"), prevMd);
    assert.ok(readFileSync(seeded.pngPath).equals(prevPng));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v10 re-audit: Finding #3 indexnow-push strict CLI & --help (0 fetch calls) + Finding #5 generate-social-digest strict CLI & --flag=value / --help", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-v10-"));
  const indexNowScript = join(repoRoot, "scripts/indexnow-push.mjs");
  const socialScript = join(repoRoot, "scripts/generate-social-digest.mjs");

  try {
    // --- Finding #3: indexnow-push.mjs CLI strictness ---
    assert.equal(parseIndexNowCliArgs(["--help"], {}).help, true);
    assert.equal(parseIndexNowCliArgs(["-h"], {}).help, true);
    assert.deepEqual(
      parseIndexNowCliArgs(
        [
          "--dry-run",
          "--sitemap=/tmp/sitemap.xml",
          "--site-url=https://vpsld.com/",
          "--key=fixture-key-1234",
          "--timeout-ms=5000"
        ],
        {}
      ),
      {
        dryRun: true,
        sitemapPath: "/tmp/sitemap.xml",
        siteUrl: "https://vpsld.com/",
        key: "fixture-key-1234",
        timeoutMs: 5000,
        help: false
      }
    );

    for (const badArgv of [
      ["--timeout-ms", "--dry-run"],
      ["--timeout-ms"],
      ["--sitemap"],
      ["--site-url"],
      ["--key"],
      ["--sitemap", "--dry-run"],
      ["--sitemap="],
      ["--timeout-ms="],
      ["--timeout-ms=--dry-run"],
      ["--sitemap=--dry-run"],
      ["--key=-bad"],
      ["--site-url=-bad"]
    ]) {
      assert.throws(
        () => parseIndexNowCliArgs(badArgv, {}),
        /(Missing value for --|Invalid value for --)/i,
        `Expected parseIndexNowCliArgs to reject ${JSON.stringify(badArgv)}`
      );
    }

    for (const badTimeout of [["--timeout-ms", "0"], ["--timeout-ms=0"], ["--timeout-ms=abc"], ["--timeout-ms=1.5"], ["--timeout-ms=1e3"]]) {
      assert.throws(
        () => parseIndexNowCliArgs(badTimeout, {}),
        /Invalid value for --timeout-ms/i,
        `Expected invalid --timeout-ms for ${JSON.stringify(badTimeout)}`
      );
    }

    for (const unknownArgv of [["--unknown-flag"], ["--foo=bar"], ["--help=1"], ["--dry-run=true"], ["positional"], ["--"]]) {
      assert.throws(
        () => parseIndexNowCliArgs(unknownArgv, {}),
        /Unknown argument/i,
        `Expected Unknown argument for ${JSON.stringify(unknownArgv)}`
      );
    }

    // Subprocess verification with a REAL fixture sitemap + REAL fixture key + fetch spy preload
    const fixtureSitemap = join(work, "sitemap.xml");
    writeFileSync(
      fixtureSitemap,
      `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://vpsld.com/</loc></url><url><loc>https://vpsld.com/en/</loc></url></urlset>\n`,
      "utf8"
    );
    const fetchLogFile = join(work, "fetch-calls.log");
    writeFileSync(fetchLogFile, "", "utf8");
    const fetchSpyPath = join(work, "fetch-spy.mjs");
    writeFileSync(
      fetchSpyPath,
      `import { appendFileSync } from "node:fs";
const logPath = process.env.FETCH_SPY_LOG;
globalThis.fetch = async (url, init) => {
  appendFileSync(logPath, JSON.stringify({ url: String(url), method: init?.method || "GET" }) + "\\n");
  throw new Error("Unexpected live fetch in CLI guard test");
};
`,
      "utf8"
    );
    const fetchSpyUrl = pathToFileURL(fetchSpyPath).href;
    const indexNowEnv = {
      ...process.env,
      INDEXNOW_KEY: "fixture-indexnow-key-12345",
      SITE_URL: "https://vpsld.com/",
      FETCH_SPY_LOG: fetchLogFile
    };

    // --help and -h MUST exit 0, print usage, and make 0 fetch calls (even with valid key + sitemap!)
    for (const helpFlag of ["--help", "-h"]) {
      const helpRun = spawnSync(
        process.execPath,
        ["--import", fetchSpyUrl, indexNowScript, "--sitemap", fixtureSitemap, helpFlag],
        { encoding: "utf8", env: indexNowEnv }
      );
      assert.equal(helpRun.status, 0, `${helpFlag} must exit 0: ${helpRun.stderr}`);
      assert.match(helpRun.stdout, /Usage: node scripts\/indexnow-push\.mjs/i);
      assert.equal(readFileSync(fetchLogFile, "utf8"), "", `${helpFlag} must make 0 fetch calls`);
    }

    // Codex exact repros: --timeout-ms --dry-run, trailing --timeout-ms, --unknown-flag -> non-zero & 0 fetch calls!
    for (const badCli of [
      ["--sitemap", fixtureSitemap, "--timeout-ms", "--dry-run"],
      ["--sitemap", fixtureSitemap, "--timeout-ms"],
      ["--sitemap", fixtureSitemap, "--unknown-flag"],
      ["--sitemap", fixtureSitemap, "--help=1"],
      ["--sitemap=--dry-run"],
      ["--sitemap", fixtureSitemap, "--timeout-ms=0"],
      ["--sitemap", fixtureSitemap, "--timeout-ms=abc"]
    ]) {
      const badRun = spawnSync(
        process.execPath,
        ["--import", fetchSpyUrl, indexNowScript, ...badCli],
        { encoding: "utf8", env: indexNowEnv }
      );
      assert.notEqual(
        badRun.status,
        0,
        `indexnow-push ${JSON.stringify(badCli)} MUST exit non-zero (stdout=${badRun.stdout})`
      );
      assert.equal(
        readFileSync(fetchLogFile, "utf8"),
        "",
        `indexnow-push ${JSON.stringify(badCli)} MUST make 0 fetch calls`
      );
    }

    // Valid --flag=value dry-run succeeds cleanly with 0 fetch calls
    const okDryRun = spawnSync(
      process.execPath,
      [
        "--import",
        fetchSpyUrl,
        indexNowScript,
        "--dry-run",
        `--sitemap=${fixtureSitemap}`,
        "--timeout-ms=5000"
      ],
      { encoding: "utf8", env: indexNowEnv }
    );
    assert.equal(okDryRun.status, 0, okDryRun.stderr);
    assert.match(okDryRun.stdout, /\[IndexNow Dry-Run\] Ready to submit 2 URLs/);
    assert.equal(readFileSync(fetchLogFile, "utf8"), "");

    // --- Finding #5: generate-social-digest.mjs CLI strictness ---
    assert.equal(parseDigestCliArgs(["--help"], {}).help, true);
    assert.equal(parseDigestCliArgs(["-h"], {}).help, true);
    assert.deepEqual(
      parseDigestCliArgs(
        [
          `--input=${join(work, "products.json")}`,
          `--out-dir=${join(work, "social")}`,
          "--site-origin=https://vpsld.com",
          "--push-tg"
        ],
        {}
      ),
      {
        inputPath: resolve(join(work, "products.json")),
        outDir: resolve(join(work, "social")),
        siteOrigin: "https://vpsld.com",
        pushTg: true,
        help: false
      }
    );

    for (const badArgv of [
      ["--input"],
      ["--out-dir"],
      ["--site-origin"],
      ["--input", "--push-tg"],
      ["--input="],
      ["--out-dir=   "],
      ["--input=--push-tg"],
      ["--out-dir=-bad"]
    ]) {
      assert.throws(
        () => parseDigestCliArgs(badArgv, {}),
        /(Missing value for --|Invalid value for --)/i,
        `Expected parseDigestCliArgs to reject ${JSON.stringify(badArgv)}`
      );
    }
    for (const unknownArgv of [["--unknown-flag"], ["--foo=bar"], ["--help=1"], ["--push-tg=1"], ["positional"], ["--"]]) {
      assert.throws(
        () => parseDigestCliArgs(unknownArgv, {}),
        /Unknown argument/i,
        `Expected parseDigestCliArgs Unknown argument for ${JSON.stringify(unknownArgv)}`
      );
    }

    // Seed valid digest outputs, then verify --input=<v2Latest>, trailing --input, --unknown-flag, and --help
    // preserve digest.json, digest.md, and daily-battle-card.png byte-for-byte!
    const outDir = join(work, "social-v10");
    const validFile = join(work, "valid-products.json");
    writeFileSync(
      validFile,
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-11-29T07:00:00.000Z",
        publishedAt: "2026-11-29T07:00:00.000Z",
        exchangeRates: { base: "CNY", date: "2026-11-29", rates: { CNY: 1, USD: 7.2 } },
        events: [],
        products: [
          {
            id: "bwh:v10-1",
            providerId: "bwh",
            provider: "BandwagonHost",
            category: "vps",
            status: "available",
            price: "$49.99 / quarter",
            priceValue: 49.99,
            currency: "USD",
            name: "CN2 GIA Plan",
            region: "Los Angeles",
            route: "CN2 GIA"
          }
        ]
      }),
      "utf8"
    );
    const seeded = await generateSocialDigest({ inputPath: validFile, outDir, pushTg: false });
    const prevJson = readFileSync(seeded.jsonPath);
    const prevMd = readFileSync(seeded.mdPath);
    const prevPng = readFileSync(seeded.pngPath);

    const v2PointerFile = join(work, "latest.json");
    writeFileSync(
      v2PointerFile,
      JSON.stringify({
        schemaVersion: 2,
        mode: "v2",
        snapshotId: "snap_v10_test",
        snapshotPath: "data/snapshots/snap_v10_test/snapshot.json",
        publishedAt: "2026-11-29T07:31:08.819Z"
      }),
      "utf8"
    );

    const assertOutputsUnchanged = (label) => {
      assert.ok(readFileSync(seeded.jsonPath).equals(prevJson), `${label}: digest.json must be unchanged`);
      assert.ok(readFileSync(seeded.mdPath).equals(prevMd), `${label}: digest.md must be unchanged`);
      assert.ok(readFileSync(seeded.pngPath).equals(prevPng), `${label}: daily-battle-card.png must be unchanged`);
    };

    // --help and -h exit 0 without modifying any existing digest output
    for (const helpFlag of ["--help", "-h"]) {
      const helpRun = spawnSync(
        process.execPath,
        [socialScript, `--out-dir=${outDir}`, helpFlag],
        { encoding: "utf8" }
      );
      assert.equal(helpRun.status, 0, `generate-social-digest ${helpFlag} must exit 0: ${helpRun.stderr}`);
      assert.match(helpRun.stdout, /Usage: node scripts\/generate-social-digest\.mjs/i);
      assertOutputsUnchanged(`social ${helpFlag}`);
    }

    // Invalid invocations (including Codex exact repros: --input=latest.json and trailing --input) exit non-zero & preserve outputs!
    for (const badCli of [
      [`--input=${v2PointerFile}`, `--out-dir=${outDir}`],
      [`--out-dir=${outDir}`, "--input"],
      ["--out-dir", outDir, "--input", "--push-tg"],
      ["--out-dir", outDir, "--unknown-flag"],
      ["--out-dir", outDir, "--help=1"],
      ["--out-dir", outDir, "unexpected-arg"]
    ]) {
      const badRun = spawnSync(process.execPath, [socialScript, ...badCli], { encoding: "utf8" });
      assert.notEqual(
        badRun.status,
        0,
        `generate-social-digest ${JSON.stringify(badCli)} MUST exit non-zero (stdout=${badRun.stdout})`
      );
      assertOutputsUnchanged(`social ${JSON.stringify(badCli)}`);
    }

    // Valid --flag=value invocation succeeds cleanly into a fresh dir
    const eqOutDir = join(work, "social-v10-eq");
    const eqRun = spawnSync(
      process.execPath,
      [socialScript, `--input=${validFile}`, `--out-dir=${eqOutDir}`],
      { encoding: "utf8" }
    );
    assert.equal(eqRun.status, 0, eqRun.stderr);
    assert.equal(JSON.parse(readFileSync(join(eqOutDir, "digest.json"), "utf8")).stats.totalSkus, 1);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v11 re-audit: Finding #3 community-ops-maintain strict CLI (--flag=value, --help, 0 TG sends) & Finding #4 generateSeoAndGeoAssets supportsPulseEndpoint toggle", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-v11-"));
  const opsScript = join(repoRoot, "scripts/community-ops-maintain.mjs");

  try {
    // --- Finding #3a: Unit tests for parseCommunityOpsCliArgs ---
    assert.equal(parseCommunityOpsCliArgs(["--help"], {}).help, true);
    assert.equal(parseCommunityOpsCliArgs(["-h"], {}).help, true);

    const parsedSpace = parseCommunityOpsCliArgs(
      [
        "--push-tg-digest",
        "--force-public",
        "--allow-stale-snapshot",
        "--json",
        "--max-snapshot-age-hours",
        "1.5",
        "--affiliate-overrides",
        join(work, "aff.json"),
        "--root-dir",
        work,
        "--input",
        join(work, "products.json"),
        "--out-dir",
        join(work, "social"),
        "--qr-dir",
        join(work, "qrs"),
        "--community-config",
        join(work, "config.json"),
        "--site-origin",
        "https://vpsld.com"
      ],
      {}
    );
    assert.equal(parsedSpace.pushTgDigest, true);
    assert.equal(parsedSpace.forcePublicDigest, true);
    assert.equal(parsedSpace.allowStaleSnapshot, true);
    assert.equal(parsedSpace.jsonOnly, true);
    assert.equal(parsedSpace.maxSnapshotAgeMs, 1.5 * 3_600_000);
    assert.equal(parsedSpace.affiliateOverridesPath, resolve(join(work, "aff.json")));
    assert.equal(parsedSpace.rootDir, resolve(work));
    assert.equal(parsedSpace.inputPath, resolve(join(work, "products.json")));
    assert.equal(parsedSpace.socialOutDir, resolve(join(work, "social")));
    assert.equal(parsedSpace.qrDir, resolve(join(work, "qrs")));
    assert.equal(parsedSpace.communityConfigPath, resolve(join(work, "config.json")));
    assert.equal(parsedSpace.siteOrigin, "https://vpsld.com");
    assert.equal(parsedSpace.help, false);

    const parsedEquals = parseCommunityOpsCliArgs(
      [
        "--max-snapshot-age-hours=1",
        `--affiliate-overrides=${join(work, "aff.json")}`,
        `--root-dir=${work}`,
        `--input=${join(work, "products.json")}`,
        `--out-dir=${join(work, "social")}`,
        `--qr-dir=${join(work, "qrs")}`,
        `--community-config=${join(work, "config.json")}`,
        "--site-origin=https://vpsld.com"
      ],
      {}
    );
    assert.equal(parsedEquals.maxSnapshotAgeMs, 3_600_000);
    assert.equal(parsedEquals.affiliateOverridesPath, resolve(join(work, "aff.json")));
    assert.equal(parsedEquals.rootDir, resolve(work));
    assert.equal(parsedEquals.inputPath, resolve(join(work, "products.json")));
    assert.equal(parsedEquals.socialOutDir, resolve(join(work, "social")));
    assert.equal(parsedEquals.qrDir, resolve(join(work, "qrs")));
    assert.equal(parsedEquals.communityConfigPath, resolve(join(work, "config.json")));
    assert.equal(parsedEquals.siteOrigin, "https://vpsld.com");

    for (const missingArgv of [
      ["--max-snapshot-age-hours"],
      ["--push-tg-digest", "--max-snapshot-age-hours"],
      ["--max-snapshot-age-hours", "--push-tg-digest"],
      ["--max-snapshot-age-hours="],
      ["--max-snapshot-age-hours=   "],
      ["--affiliate-overrides"],
      ["--affiliate-overrides", "--json"],
      ["--affiliate-overrides="],
      ["--input"],
      ["--out-dir="],
      ["--root-dir"],
      ["--site-origin="]
    ]) {
      assert.throws(
        () => parseCommunityOpsCliArgs(missingArgv, {}),
        /Missing value for --/i,
        `Expected Missing value for ${JSON.stringify(missingArgv)}`
      );
    }

    for (const invalidNumArgv of [
      ["--max-snapshot-age-hours", "0"],
      ["--max-snapshot-age-hours=0"],
      ["--max-snapshot-age-hours=0.0"],
      ["--max-snapshot-age-hours=-1"],
      ["--max-snapshot-age-hours=--push-tg-digest"],
      ["--max-snapshot-age-hours=NaN"],
      ["--max-snapshot-age-hours=Infinity"],
      ["--max-snapshot-age-hours=abc"],
      ["--max-snapshot-age-hours=1e2"],
      ["--max-snapshot-age-hours=0x10"],
      ["--max-snapshot-age-hours=+1"],
      ["--max-snapshot-age-hours=1h"]
    ]) {
      assert.throws(
        () => parseCommunityOpsCliArgs(invalidNumArgv, {}),
        /Invalid value for --max-snapshot-age-hours/i,
        `Expected Invalid value for ${JSON.stringify(invalidNumArgv)}`
      );
    }

    for (const unknownArgv of [
      ["--unknown"],
      ["--foo=bar"],
      ["--help=1"],
      ["--push-tg-digest=true"],
      ["--force-public=1"],
      ["--allow-stale-snapshot=1"],
      ["--json=true"],
      ["unexpected-positional"],
      ["--"]
    ]) {
      assert.throws(
        () => parseCommunityOpsCliArgs(unknownArgv, {}),
        /Unknown argument/i,
        `Expected Unknown argument for ${JSON.stringify(unknownArgv)}`
      );
    }

    // --- Finding #3b: Subprocess tests with 2-hour-old snapshot & fetch spy proving 0 Telegram calls ---
    const sandboxRoot = join(work, "ops-sandbox");
    const qrDir = join(sandboxRoot, "apps/web/public/community");
    mkdirSync(qrDir, { recursive: true });
    mkdirSync(join(sandboxRoot, "data/community"), { recursive: true });

    const twoHoursAgoIso = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const twoHourOldSnapshot = {
      schemaVersion: 1,
      generatedAt: twoHoursAgoIso,
      publishedAt: twoHoursAgoIso,
      sourceCount: 1,
      summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: twoHoursAgoIso, retentionDays: 7, limit: 300 },
      exchangeRates: {
        base: "CNY",
        date: twoHoursAgoIso.slice(0, 10),
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
      },
      events: [],
      products: [
        {
          id: "bwh:v11-ops-1",
          sourceId: "src-bwh",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://bwh81.net/cart.php?a=add&pid=1",
          fetchedAt: twoHoursAgoIso,
          status: "available",
          statusLabel: "现货在售",
          stockCount: 3,
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=1",
          evidence: "official cart",
          evidenceLevel: { value: "stock-count", label: "精确库存 3", className: "ev-stock" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }],
          region: "Los Angeles",
          route: "CN2 GIA",
          price: "$49.99 / quarter",
          priceValue: 49.99,
          currency: "USD",
          name: "CN2 GIA Plan"
        }
      ]
    };
    const snapshotPath = join(sandboxRoot, "data/products.json");
    writeFileSync(snapshotPath, JSON.stringify(twoHourOldSnapshot), "utf8");

    const sampleStats = computeSocialMarketStats(twoHourOldSnapshot);
    const qrPng = renderBattleCardPng(sampleStats);
    const qrSha = createHash("sha256").update(qrPng).digest("hex");
    const exportedIso = new Date(Date.now() - 3_600_000).toISOString();
    const expiresIso = new Date(Date.now() + 5 * 86_400_000).toISOString();
    writeFileSync(join(qrDir, "wechat-group-1.png"), qrPng);
    writeFileSync(
      join(qrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: exportedIso,
        expiresAt: expiresIso,
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: qrSha,
            exportedAt: exportedIso,
            expiresAt: expiresIso
          }
        }
      }),
      "utf8"
    );
    writeFileSync(
      join(sandboxRoot, "data/community/config.json"),
      JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] }),
      "utf8"
    );

    const tgLogPath = join(work, "tg-fetch.log");
    const tgSpyPath = join(work, "tg-fetch-spy.mjs");
    writeFileSync(
      tgSpyPath,
      `import { appendFileSync } from "node:fs";
const logPath = process.env.TG_SPY_LOG;
globalThis.fetch = async (url, init) => {
  appendFileSync(logPath, JSON.stringify({ url: String(url), method: init?.method || "GET" }) + "\\n");
  return {
    ok: true,
    status: 200,
    async json() {
      return { ok: true, result: { message_id: 1 } };
    }
  };
};
`,
      "utf8"
    );
    const tgSpyUrl = pathToFileURL(tgSpyPath).href;
    const opsEnv = {
      ...process.env,
      TG_BOT_TOKEN: "123456:fixture-token",
      TG_CHANNEL_ID: "@vpsld_radar",
      TG_GROUP_ID: "",
      TG_ADMIN_CHAT_ID: "",
      AFFILIATE_OVERRIDES_PATH: "",
      TG_SPY_LOG: tgLogPath
    };

    const runOpsCli = (extraArgs) => {
      writeFileSync(tgLogPath, "", "utf8");
      const res = spawnSync(
        process.execPath,
        ["--import", tgSpyUrl, opsScript, `--root-dir=${sandboxRoot}`, ...extraArgs],
        { encoding: "utf8", env: opsEnv }
      );
      const calls = readFileSync(tgLogPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return { res, calls };
    };

    // --help and -h (even paired with --push-tg-digest) exit 0, print usage, make 0 TG calls, write no digest!
    for (const helpFlag of ["--help", "-h"]) {
      const { res, calls } = runOpsCli(["--push-tg-digest", "--force-public", helpFlag]);
      assert.equal(res.status, 0, `${helpFlag} must exit 0: ${res.stderr}`);
      assert.match(res.stdout, /Usage: node scripts\/community-ops-maintain\.mjs/i);
      assert.equal(calls.length, 0, `${helpFlag} must make 0 Telegram calls`);
      assert.equal(existsSync(join(sandboxRoot, "data/social/digest.json")), false);
    }

    // Codex exact repros:
    // - --max-snapshot-age-hours 1 (space form) rejects 2h-old snapshot with exit 1 & 0 TG calls
    // - --max-snapshot-age-hours=1 (equals form) rejects 2h-old snapshot with exit 1 & 0 TG calls
    // - trailing value-less --max-snapshot-age-hours exits 1 & 0 TG calls
    // - --max-snapshot-age-hours --push-tg-digest exits 1 & 0 TG calls
    // - invalid numbers / unknown flags exit 1 & 0 TG calls
    for (const [label, args, expectedErrRe] of [
      ["space form --max-snapshot-age-hours 1", ["--push-tg-digest", "--force-public", "--max-snapshot-age-hours", "1"], /stale/i],
      ["equals form --max-snapshot-age-hours=1", ["--push-tg-digest", "--force-public", "--max-snapshot-age-hours=1"], /stale/i],
      ["trailing --max-snapshot-age-hours", ["--push-tg-digest", "--force-public", "--max-snapshot-age-hours"], /Missing value for --max-snapshot-age-hours/i],
      ["flag-value --max-snapshot-age-hours --push-tg-digest", ["--max-snapshot-age-hours", "--push-tg-digest", "--force-public"], /Missing value for --max-snapshot-age-hours/i],
      ["zero --max-snapshot-age-hours=0", ["--push-tg-digest", "--force-public", "--max-snapshot-age-hours=0"], /Invalid value for --max-snapshot-age-hours/i],
      ["negative --max-snapshot-age-hours=-1", ["--push-tg-digest", "--force-public", "--max-snapshot-age-hours=-1"], /Invalid value for --max-snapshot-age-hours/i],
      ["NaN --max-snapshot-age-hours=abc", ["--push-tg-digest", "--force-public", "--max-snapshot-age-hours=abc"], /Invalid value for --max-snapshot-age-hours/i],
      ["unknown flag --unknown", ["--push-tg-digest", "--force-public", "--unknown"], /Unknown argument: --unknown/i],
      ["boolean=value --push-tg-digest=true", ["--push-tg-digest=true"], /Unknown argument/i],
      ["help=1 --help=1", ["--push-tg-digest", "--help=1"], /Unknown argument/i]
    ]) {
      const { res, calls } = runOpsCli(args);
      assert.equal(res.status, 1, `${label} must exit 1 (stdout=${res.stdout}, stderr=${res.stderr})`);
      assert.match(`${res.stdout}\n${res.stderr}`, expectedErrRe, `${label} error output mismatch`);
      assert.equal(calls.length, 0, `${label} MUST make 0 Telegram sendMessage calls`);
    }

    // Positive control: --max-snapshot-age-hours=6 passes preflight for 2h-old snapshot and calls Telegram sendMessage
    const positive = runOpsCli(["--push-tg-digest", "--force-public", "--max-snapshot-age-hours=6"]);
    assert.equal(positive.res.status, 0, `Positive control failed: ${positive.res.stderr}`);
    assert.equal(positive.calls.length, 1, "Positive control should send exactly 1 Telegram message");
    assert.match(positive.calls[0].url, /\/sendMessage$/);

    // --- Finding #4: generateSeoAndGeoAssets supportsPulseEndpoint false vs true ---
    const noPulseDir = join(work, "seo-no-pulse");
    const withPulseDir = join(work, "seo-with-pulse");
    generateSeoAndGeoAssets(noPulseDir, {
      siteUrl: "https://vpsld.com/",
      inventory: twoHourOldSnapshot,
      supportsPulseEndpoint: false
    });
    generateSeoAndGeoAssets(withPulseDir, {
      siteUrl: "https://vpsld.com/",
      inventory: twoHourOldSnapshot
    });

    for (const rel of ["en/index.html", "llms.txt", "llms-full.txt"]) {
      const noPulseText = readFileSync(join(noPulseDir, rel), "utf8");
      assert.doesNotMatch(noPulseText, /api\/v1\/pulse/i, `supportsPulseEndpoint:false ${rel} must omit /api/v1/pulse`);
      assert.match(noPulseText, /https:\/\/vpsld\.com\/data\/products\.json/);
      assert.equal(statSync(join(noPulseDir, rel)).mode & 0o777, 0o644);

      const withPulseText = readFileSync(join(withPulseDir, rel), "utf8");
      assert.match(withPulseText, /https:\/\/vpsld\.com\/api\/v1\/pulse/);
      assert.match(withPulseText, /snapshotPath.*publishedAt.*v2.*fallbackPath.*updatedAt.*v1-fallback.*stats/i);
      assert.match(withPulseText, /https:\/\/vpsld\.com\/data\/products\.json/);
      assert.equal(statSync(join(withPulseDir, rel)).mode & 0o777, 0o644);
    }
    assert.equal(statSync(noPulseDir).mode & 0o777, 0o755);
    assert.equal(statSync(join(noPulseDir, "en")).mode & 0o777, 0o755);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v12 re-audit: Finding #2 missing explicit --affiliate-overrides fails closed, Finding #3 validated overrides reach Telegram broadcast, Finding #4 Beijing midnight collection clock alignment, Finding #5 --force-public resends today", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2-v12-"));
  const opsScript = join(repoRoot, "scripts/community-ops-maintain.mjs");
  const { formatTelegramPublicDailyDigest } = await import(
    "../apps/collector/src/notify/telegram-broadcaster.js"
  );

  try {
    const sandboxRoot = join(work, "ops-v12");
    const qrDir = join(sandboxRoot, "apps/web/public/community");
    mkdirSync(qrDir, { recursive: true });
    mkdirSync(join(sandboxRoot, "data/community"), { recursive: true });
    mkdirSync(join(sandboxRoot, "data/state"), { recursive: true });

    const makeV12Snapshot = (generatedAt, publishedAt = generatedAt) => ({
      schemaVersion: 1,
      generatedAt,
      publishedAt,
      sourceCount: 2,
      summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
      exchangeRates: {
        base: "CNY",
        date: generatedAt.slice(0, 10),
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
      },
      events: [],
      products: [
        {
          id: "qqpw:hawaii-isp-1",
          sourceId: "src-qqpw",
          providerId: "qqpw",
          provider: "qqpw(夏威夷家宽)",
          category: "home",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://qq.pw/index.php?rp=%2Fstore%2Fresidential-vds-with-dedicated-ip",
          fetchedAt: generatedAt,
          status: "available",
          statusLabel: "余量 4 台",
          stockCount: 4,
          orderUrl: "https://qq.pw/index.php?rp=%2Fstore%2Fresidential-vds-with-dedicated-ip",
          evidence: "official cart",
          evidenceLevel: { value: "stock-count", label: "精确库存 4", className: "ev-stock" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }],
          region: "美国夏威夷",
          route: "双ISP 原生住宅家宽",
          price: "¥58.00 /月",
          priceValue: 58,
          currency: "CNY",
          name: "Hawaii Dual-ISP Home VDS"
        },
        {
          id: "bwh:v12-cn2-1",
          sourceId: "src-bwh",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://bwh81.net/cart.php?a=add&pid=1",
          fetchedAt: generatedAt,
          status: "available",
          statusLabel: "现货在售",
          stockCount: 6,
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=1",
          evidence: "official cart",
          evidenceLevel: { value: "stock-count", label: "精确库存 6", className: "ev-stock" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }],
          region: "Los Angeles",
          route: "CN2 GIA",
          price: "$49.99 / quarter",
          priceValue: 49.99,
          currency: "USD",
          name: "CN2 GIA Plan"
        }
      ]
    });

    // Use a recent Beijing afternoon snapshot (>08:00 CST) for Findings #2, #3, #5 CLI checks
    const freshIso = new Date(Date.now() - 10 * 60_000).toISOString();
    const freshSnap = makeV12Snapshot(freshIso, freshIso);
    const snapshotPath = join(sandboxRoot, "data/products.json");
    writeFileSync(snapshotPath, JSON.stringify(freshSnap), "utf8");

    const sampleStats = computeSocialMarketStats(freshSnap);
    const qrPng = renderBattleCardPng(sampleStats);
    const qrSha = createHash("sha256").update(qrPng).digest("hex");
    const exportedIso = new Date(Date.now() - 3_600_000).toISOString();
    const expiresIso = new Date(Date.now() + 5 * 86_400_000).toISOString();
    writeFileSync(join(qrDir, "wechat-group-1.png"), qrPng);
    writeFileSync(
      join(qrDir, "wechat-qr-meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        exportedAt: exportedIso,
        expiresAt: expiresIso,
        groups: {
          "1": {
            file: "wechat-group-1.png",
            sha256: qrSha,
            exportedAt: exportedIso,
            expiresAt: expiresIso
          }
        }
      }),
      "utf8"
    );
    writeFileSync(
      join(sandboxRoot, "data/community/config.json"),
      JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] }),
      "utf8"
    );

    const tgLogPath = join(work, "tg-v12.log");
    const tgSpyPath = join(work, "tg-v12-spy.mjs");
    writeFileSync(
      tgSpyPath,
      `import { appendFileSync } from "node:fs";
const logPath = process.env.TG_SPY_LOG;
globalThis.fetch = async (url, init) => {
  let body = null;
  try { body = JSON.parse(init?.body || "null"); } catch { body = String(init?.body || ""); }
  appendFileSync(logPath, JSON.stringify({ url: String(url), method: init?.method || "GET", body }) + "\\n");
  return {
    ok: true,
    status: 200,
    async json() {
      return { ok: true, result: { message_id: 1 } };
    }
  };
};
`,
      "utf8"
    );
    const tgSpyUrl = pathToFileURL(tgSpyPath).href;

    const baseOpsEnv = {
      ...process.env,
      TG_BOT_TOKEN: "123456:v12-token",
      TG_CHANNEL_ID: "@vpsld_radar",
      TG_GROUP_ID: "",
      TG_ADMIN_CHAT_ID: "",
      AFFILIATE_OVERRIDES_PATH: "",
      TG_SPY_LOG: tgLogPath
    };

    const runOpsCli = (extraArgs, envPatch = {}) => {
      writeFileSync(tgLogPath, "", "utf8");
      const res = spawnSync(
        process.execPath,
        ["--import", tgSpyUrl, opsScript, `--root-dir=${sandboxRoot}`, ...extraArgs],
        { encoding: "utf8", env: { ...baseOpsEnv, ...envPatch } }
      );
      const calls = readFileSync(tgLogPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return { res, calls };
    };

    // --- Finding #2: Missing explicit --affiliate-overrides or AFFILIATE_OVERRIDES_PATH fails closed with 0 TG sends ---
    const missingAffPath = join(work, "does-not-exist-overrides.json");
    const dirAffPath = join(work, "dir-not-a-file");
    mkdirSync(dirAffPath, { recursive: true });

    const missingFlagRun = runOpsCli([
      "--push-tg-digest",
      "--force-public",
      "--json",
      "--affiliate-overrides",
      missingAffPath
    ]);
    assert.equal(missingFlagRun.res.status, 1, "Missing --affiliate-overrides MUST exit 1");
    assert.equal(missingFlagRun.calls.length, 0, "Missing --affiliate-overrides MUST make 0 Telegram sends");
    const missingFlagReport = JSON.parse(missingFlagRun.res.stdout);
    assert.equal(missingFlagReport.ok, false);
    assert.equal(missingFlagReport.broadcastSkippedReason, "preflight_errors");
    assert.ok(
      missingFlagReport.errors.some((e) => /Configured runtime affiliate overrides file not found/i.test(e))
    );

    const dirFlagRun = runOpsCli([
      "--push-tg-digest",
      "--force-public",
      "--json",
      `--affiliate-overrides=${dirAffPath}`
    ]);
    assert.equal(dirFlagRun.res.status, 1, "Directory --affiliate-overrides MUST exit 1");
    assert.equal(dirFlagRun.calls.length, 0, "Directory --affiliate-overrides MUST make 0 Telegram sends");
    const dirFlagReport = JSON.parse(dirFlagRun.res.stdout);
    assert.equal(dirFlagReport.ok, false);
    assert.ok(
      dirFlagReport.errors.some((e) => /not a regular file/i.test(e))
    );

    const missingEnvRun = runOpsCli(
      ["--push-tg-digest", "--force-public", "--json"],
      { AFFILIATE_OVERRIDES_PATH: missingAffPath }
    );
    assert.equal(missingEnvRun.res.status, 1, "Missing AFFILIATE_OVERRIDES_PATH MUST exit 1");
    assert.equal(missingEnvRun.calls.length, 0, "Missing AFFILIATE_OVERRIDES_PATH MUST make 0 Telegram sends");
    const missingEnvReport = JSON.parse(missingEnvRun.res.stdout);
    assert.equal(missingEnvReport.ok, false);
    assert.equal(missingEnvReport.broadcastSkippedReason, "preflight_errors");

    // Programmatic missing affiliateOverridesPath also fails closed with 0 TG sends
    let progMissingSent = 0;
    const progMissingReport = await runCommunityOpsMaintenance({
      rootDir: sandboxRoot,
      affiliateOverridesPath: missingAffPath,
      pushTgDigest: true,
      forcePublicDigest: true,
      botToken: "123456:v12-token",
      channelId: "@vpsld_radar",
      fetchImpl: async () => {
        progMissingSent += 1;
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
    });
    assert.equal(progMissingReport.ok, false);
    assert.equal(progMissingReport.broadcastSkippedReason, "preflight_errors");
    assert.equal(progMissingSent, 0);

    // --- Finding #3 & #5: Validated --affiliate-overrides coupon appears in Telegram broadcast AND --force-public resends today ---
    const validOverridesPath = join(work, "qqpw-overrides.json");
    const qqpwOverrides = {
      qqpw: {
        affParam: "aff",
        affId: "77889",
        promoCode: "QQPW-V12-SPECIAL",
        promoLabel: "限时8折优惠"
      }
    };
    writeFileSync(validOverridesPath, JSON.stringify(qqpwOverrides), "utf8");

    // Seed pre-existing broadcaster state to verify --force-public preserves pushedEventIds & lastDailyBriefDay
    const stateFilePath = join(sandboxRoot, "data/state/tg-pushed-events.json");
    writeFileSync(
      stateFilePath,
      JSON.stringify({
        schemaVersion: 1,
        eventBaselineInitialized: true,
        pushedEventIds: ["keep-existing-event-id"],
        lastDailyBriefDay: "2026-11-28",
        lastPublicDigestDay: null,
        lastPublicDigestDays: {}
      }),
      "utf8"
    );

    const expectedCard = formatTelegramPublicDailyDigest(freshSnap, {
      siteOrigin: "https://vpsld.com",
      nowMs: Date.parse(freshIso),
      affiliateOverrides: qqpwOverrides
    });
    assert.match(expectedCard.text, /QQPW-V12-SPECIAL/);

    // Run 1: First forced send with --affiliate-overrides -> sends 1 message containing overridden qqpw coupon!
    const run1 = runOpsCli([
      "--push-tg-digest",
      "--force-public",
      "--json",
      "--affiliate-overrides",
      validOverridesPath
    ]);
    assert.equal(run1.res.status, 0, `Run 1 failed: ${run1.res.stderr}`);
    const report1 = JSON.parse(run1.res.stdout);
    assert.equal(report1.ok, true);
    assert.equal(report1.telegramResult.publicDigestSent, true);
    assert.equal(run1.calls.length, 1);
    assert.match(run1.calls[0].body.text, /码:<code>QQPW-V12-SPECIAL<\/code>/);
    assert.equal(run1.calls[0].body.text, expectedCard.text);

    // Run 2: Same day/target WITHOUT --force-public -> dedup MUST skip (publicDigestSent=false, 0 sends)!
    const run2 = runOpsCli([
      "--push-tg-digest",
      "--json",
      "--affiliate-overrides",
      validOverridesPath
    ]);
    assert.equal(run2.res.status, 0, `Run 2 failed: ${run2.res.stderr}`);
    const report2 = JSON.parse(run2.res.stdout);
    assert.equal(report2.ok, true);
    assert.equal(report2.telegramResult.publicDigestSent, false);
    assert.equal(run2.calls.length, 0, "Non-forced same-day repeat MUST send 0 Telegram messages");

    // Run 3: Codex exact Finding #5 repro — repeat same day/target WITH --force-public -> MUST resend!
    const run3 = runOpsCli([
      "--push-tg-digest",
      "--force-public",
      "--json",
      "--affiliate-overrides",
      validOverridesPath
    ]);
    assert.equal(run3.res.status, 0, `Run 3 (--force-public resend) failed: ${run3.res.stderr}`);
    const report3 = JSON.parse(run3.res.stdout);
    assert.equal(report3.ok, true);
    assert.equal(report3.telegramResult.publicDigestSent, true);
    assert.equal(run3.calls.length, 1, "--force-public repeat MUST resend 1 Telegram message");
    assert.match(run3.calls[0].body.text, /码:<code>QQPW-V12-SPECIAL<\/code>/);

    // Run 4: Verify non-forced repeat right after forced resend STILL deduplicates (0 sends)
    const run4 = runOpsCli(["--push-tg-digest", "--json"]);
    assert.equal(run4.res.status, 0, `Run 4 failed: ${run4.res.stderr}`);
    const report4 = JSON.parse(run4.res.stdout);
    assert.equal(report4.ok, true);
    assert.equal(report4.telegramResult.publicDigestSent, false);
    assert.equal(run4.calls.length, 0);

    // Verify existing broadcaster state fields were preserved intact across forced resend
    const savedState = JSON.parse(readFileSync(stateFilePath, "utf8"));
    assert.deepEqual(savedState.pushedEventIds, ["keep-existing-event-id"]);
    assert.equal(savedState.lastDailyBriefDay, "2026-11-28");
    assert.equal(savedState.lastPublicDigestDays["@vpsld_radar"], report1.date);

    // Also verify non-forced initial send (fresh stateDir, Beijing hour >= 8) receives validated affiliateOverrides!
    const nonForcedRoot = join(work, "ops-nonforced");
    mkdirSync(join(nonForcedRoot, "data/state"), { recursive: true });
    mkdirSync(join(nonForcedRoot, "data/community"), { recursive: true });
    writeFileSync(
      join(nonForcedRoot, "data/community/config.json"),
      JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] }),
      "utf8"
    );
    const noonIso = "2026-11-28T04:00:00.000Z"; // 12:00 CST (after 08:00 CST gate)
    const noonSnap = makeV12Snapshot(noonIso, noonIso);
    const noonSnapPath = join(nonForcedRoot, "data/products.json");
    writeFileSync(noonSnapPath, JSON.stringify(noonSnap), "utf8");
    const nonForcedSent = [];
    const nonForcedReport = await runCommunityOpsMaintenance({
      rootDir: nonForcedRoot,
      inputPath: noonSnapPath,
      socialOutDir: join(nonForcedRoot, "data/social"),
      qrDir,
      affiliateOverridesPath: validOverridesPath,
      pushTgDigest: true,
      forcePublicDigest: false,
      botToken: "123456:v12-token",
      channelId: "@vpsld_radar",
      nowMs: Date.parse("2026-11-28T04:10:00.000Z"),
      fetchImpl: async (_url, init) => {
        nonForcedSent.push(JSON.parse(init.body));
        return { ok: true, status: 200, async json() { return { ok: true, result: { message_id: 1 } }; } };
      }
    });
    assert.equal(nonForcedReport.ok, true, nonForcedReport.errors.join("; "));
    assert.equal(nonForcedReport.telegramResult.publicDigestSent, true);
    assert.equal(nonForcedSent.length, 1);
    assert.match(nonForcedSent[0].text, /码:<code>QQPW-V12-SPECIAL<\/code>/);

    // Multi-target forced resend (channel + group) sends to BOTH targets!
    const multiRun = runOpsCli(
      ["--push-tg-digest", "--force-public", "--json", "--affiliate-overrides", validOverridesPath],
      { TG_CHANNEL_ID: "@vpsld_radar", TG_GROUP_ID: "-100999888" }
    );
    assert.equal(multiRun.res.status, 0, multiRun.res.stderr);
    assert.equal(JSON.parse(multiRun.res.stdout).telegramResult.publicDigestSent, true);
    assert.deepEqual(
      multiRun.calls.map((c) => c.body.chat_id),
      ["@vpsld_radar", "-100999888"]
    );

    // --- Finding #4: Beijing midnight rollover (generatedAt 23:59 Nov 28 CST, publishedAt 00:01 Nov 29 CST) ---
    const midnightRoot = join(work, "ops-midnight");
    mkdirSync(join(midnightRoot, "data/community"), { recursive: true });
    mkdirSync(join(midnightRoot, "data/state"), { recursive: true });
    writeFileSync(
      join(midnightRoot, "data/community/config.json"),
      JSON.stringify({ wechatGroupQrUrls: ["./community/wechat-group-1.png"] }),
      "utf8"
    );
    const midnightSnap = makeV12Snapshot(
      "2026-11-28T15:59:00.000Z", // 2026-11-28 23:59:00 Beijing time
      "2026-11-28T16:01:00.000Z"  // 2026-11-29 00:01:00 Beijing time
    );
    const midnightSnapPath = join(midnightRoot, "data/products.json");
    writeFileSync(midnightSnapPath, JSON.stringify(midnightSnap), "utf8");

    // 4a) Standalone computeSocialMarketStats & generateSocialDigest MUST report 2026-11-28 (NOT 2026-11-29)
    const standaloneStats = computeSocialMarketStats(midnightSnap);
    assert.equal(standaloneStats.date, "2026-11-28");
    const standaloneOut = await generateSocialDigest({
      payload: midnightSnap,
      outDir: join(midnightRoot, "standalone-social"),
      pushTg: false
    });
    const standaloneJson = JSON.parse(readFileSync(standaloneOut.jsonPath, "utf8"));
    const standaloneMd = readFileSync(standaloneOut.mdPath, "utf8");
    assert.equal(standaloneJson.date, "2026-11-28");
    assert.match(standaloneJson.xPostZh, /2026-11-28/);
    assert.doesNotMatch(standaloneJson.xPostZh, /2026-11-29/);
    assert.match(standaloneJson.xPostEn, /2026-11-28/);
    assert.doesNotMatch(standaloneJson.xPostEn, /2026-11-29/);
    assert.match(standaloneJson.communityBrief, /2026-11-28/);
    assert.doesNotMatch(standaloneJson.communityBrief, /2026-11-29/);
    assert.match(standaloneMd, /\(2026-11-28\)/);
    assert.doesNotMatch(standaloneMd, /2026-11-29/);

    // 4b) Full community-ops-maintain produces 2026-11-28 in BOTH social outputs AND Telegram broadcast!
    const midnightTgMessages = [];
    const midnightReport = await runCommunityOpsMaintenance({
      rootDir: midnightRoot,
      inputPath: midnightSnapPath,
      socialOutDir: join(midnightRoot, "data/social"),
      qrDir,
      affiliateOverridesPath: validOverridesPath,
      pushTgDigest: true,
      forcePublicDigest: false,
      botToken: "123456:v12-token",
      channelId: "@vpsld_radar",
      nowMs: Date.parse("2026-11-28T16:02:00.000Z"),
      fetchImpl: async (_url, init) => {
        midnightTgMessages.push(JSON.parse(init.body));
        return { ok: true, status: 200, async json() { return { ok: true, result: { message_id: 1 } }; } };
      }
    });
    assert.equal(midnightReport.ok, true, midnightReport.errors.join("; "));
    assert.equal(midnightReport.date, "2026-11-28");
    assert.equal(midnightReport.telegramResult.publicDigestSent, true);
    assert.equal(midnightTgMessages.length, 1);

    const opsDigestJson = JSON.parse(readFileSync(midnightReport.socialFiles.jsonPath, "utf8"));
    const opsDigestMd = readFileSync(midnightReport.socialFiles.mdPath, "utf8");
    assert.equal(opsDigestJson.date, "2026-11-28");
    assert.match(opsDigestMd, /\(2026-11-28\)/);
    assert.doesNotMatch(opsDigestMd, /2026-11-29/);
    assert.match(midnightTgMessages[0].text, /\(2026-11-28\)/);
    assert.doesNotMatch(midnightTgMessages[0].text, /2026-11-29/);
    assert.match(midnightTgMessages[0].text, /码:<code>QQPW-V12-SPECIAL<\/code>/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v13 re-audit: Finding #2 loadRuntimeAffiliateOverrides, generateSeoAndGeoAssets & refreshLiveGeoFiles fail closed on missing/non-regular explicit AFFILIATE_OVERRIDES_PATH while keeping unconfigured default ENOENT optional", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-seo-v13-aff-overrides-"));
  const originalEnvOverride = process.env.AFFILIATE_OVERRIDES_PATH;
  const restrictedFiles = [];
  const qqpwInv = {
    schemaVersion: 1,
    generatedAt: "2026-11-29T09:00:00.000Z",
    publishedAt: "2026-11-29T09:00:00.000Z",
    exchangeRates: {
      base: "CNY",
      date: "2026-11-29",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    },
    events: [],
    products: [
      {
        id: "qqpw:hawaii-isp-seo-v13",
        sourceId: "src-qqpw",
        providerId: "qqpw",
        provider: "qqpw(夏威夷家宽)",
        category: "home",
        status: "available",
        stockCount: 3,
        price: "$14.99 / mo",
        priceValue: 14.99,
        currency: "USD",
        name: "Hawaii Dual-ISP Residential VPS",
        region: "美国夏威夷",
        route: "原生双ISP家宽",
        orderUrl: "https://qq.pw/index.php?rp=%2Fstore%2Fresidential-vds-with-dedicated-ip"
      }
    ]
  };

  try {
    const validOverridesPath = join(work, "qqpw-overrides.json");
    const missingOverridesPath = join(work, "missing-overrides.json");
    const dirOverridesPath = join(work, "dir-overrides");
    const notDirChildPath = join(validOverridesPath, "nested.json");
    const corruptOverridesPath = join(work, "corrupt-overrides.json");
    const arrayOverridesPath = join(work, "array-overrides.json");
    mkdirSync(dirOverridesPath, { recursive: true });
    writeFileSync(
      validOverridesPath,
      JSON.stringify({
        qqpw: {
          affParam: "aff",
          affId: "77889",
          promoCode: "QQPW-V13-COUPON",
          promoLabel: "专属8折优惠"
        }
      }),
      "utf8"
    );
    writeFileSync(corruptOverridesPath, '{"qqpw":{"promoCode":SECRET_LEAK_GUARD}}', "utf8");
    writeFileSync(arrayOverridesPath, "[]", "utf8");

    // 1) Unit checks on loadRuntimeAffiliateOverrides:
    // 1a) Unconfigured default (isExplicit === false) missing file returns null (optional empty overrides)
    const emptyProjRoot = join(work, "empty-proj");
    mkdirSync(emptyProjRoot, { recursive: true });
    assert.equal(
      loadRuntimeAffiliateOverrides({ projectRootDir: emptyProjRoot, env: {} }),
      null
    );
    assert.equal(
      loadRuntimeAffiliateOverrides({
        projectRootDir: emptyProjRoot,
        env: { AFFILIATE_OVERRIDES_PATH: "   " }
      }),
      null
    );

    // 1b) Unconfigured default that exists but is corrupt JSON or non-regular (or EACCES) STILL fails closed!
    const badDefaultRoot = join(work, "bad-default-proj");
    mkdirSync(join(badDefaultRoot, "data/community"), { recursive: true });
    writeFileSync(
      join(badDefaultRoot, "data/community/affiliate-overrides.json"),
      "{not-json",
      "utf8"
    );
    assert.throws(
      () => loadRuntimeAffiliateOverrides({ projectRootDir: badDefaultRoot, env: {} }),
      /Corrupt affiliate overrides JSON/i
    );
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      const eaccesRoot = join(work, "eacces-default-proj");
      mkdirSync(join(eaccesRoot, "data/community"), { recursive: true });
      const unreadableDefault = join(eaccesRoot, "data/community/affiliate-overrides.json");
      writeFileSync(unreadableDefault, "{}", "utf8");
      chmodSync(unreadableDefault, 0o000);
      restrictedFiles.push(unreadableDefault);
      assert.throws(
        () => loadRuntimeAffiliateOverrides({ projectRootDir: eaccesRoot, env: {} }),
        /Failed to read affiliate overrides.*EACCES/i
      );
    }

    // 1c) Explicit option or env path missing / ENOTDIR / directory / whitespace / corrupt / array MUST throw!
    assert.throws(
      () => loadRuntimeAffiliateOverrides({ affiliateOverridesPath: missingOverridesPath, env: {} }),
      /Explicit affiliate overrides file not found/i
    );
    assert.throws(
      () => loadRuntimeAffiliateOverrides({ env: { AFFILIATE_OVERRIDES_PATH: missingOverridesPath } }),
      /Explicit affiliate overrides file not found/i
    );
    assert.throws(
      () => loadRuntimeAffiliateOverrides({ env: { AFFILIATE_OVERRIDES_PATH: notDirChildPath } }),
      /Explicit affiliate overrides file not found/i
    );
    assert.throws(
      () => loadRuntimeAffiliateOverrides({ env: { AFFILIATE_OVERRIDES_PATH: dirOverridesPath } }),
      /Explicit affiliate overrides path is not a regular file/i
    );
    assert.throws(
      () => loadRuntimeAffiliateOverrides({ affiliateOverridesPath: "   ", env: {} }),
      /Invalid affiliateOverridesPath option/i
    );
    assert.throws(
      () => loadRuntimeAffiliateOverrides({ affiliateOverridesPath: arrayOverridesPath, env: {} }),
      /root must be an object/i
    );
    let corruptErr = null;
    try {
      loadRuntimeAffiliateOverrides({ env: { AFFILIATE_OVERRIDES_PATH: corruptOverridesPath } });
    } catch (err) {
      corruptErr = err;
    }
    assert.ok(corruptErr);
    assert.match(corruptErr.message, /Corrupt affiliate overrides JSON.*SyntaxError/i);
    assert.equal(corruptErr.message.includes("SECRET_LEAK_GUARD"), false);

    // 2) generateSeoAndGeoAssets: valid AFFILIATE_OVERRIDES_PATH renders qqpw coupon in /vps/qqpw/ and /llms-full.txt;
    //    subsequent rebuild with missing/dir AFFILIATE_OVERRIDES_PATH or affiliateOverridesPath throws AND preserves outDir!
    const seoOut = join(work, "seo-dist");
    mkdirSync(seoOut, { recursive: true });
    writeFileSync(
      join(seoOut, "index.html"),
      '<!doctype html><html lang="zh-CN"><head><title>VPS雷达</title></head><body><noscript>init</noscript></body></html>',
      "utf8"
    );
    process.env.AFFILIATE_OVERRIDES_PATH = validOverridesPath;
    generateSeoAndGeoAssets(seoOut, {
      siteUrl: "https://vpsld.com/",
      inventory: qqpwInv
    });
    const seoQqpwBefore = readFileSync(join(seoOut, "vps/qqpw/index.html"), "utf8");
    const seoLlmsBefore = readFileSync(join(seoOut, "llms-full.txt"), "utf8");
    assert.match(seoQqpwBefore, /QQPW-V13-COUPON/);
    assert.match(seoLlmsBefore, /QQPW-V13-COUPON/);

    process.env.AFFILIATE_OVERRIDES_PATH = missingOverridesPath;
    assert.throws(
      () =>
        generateSeoAndGeoAssets(seoOut, {
          siteUrl: "https://vpsld.com/",
          inventory: qqpwInv
        }),
      /Explicit affiliate overrides file not found/i
    );
    delete process.env.AFFILIATE_OVERRIDES_PATH;
    assert.throws(
      () =>
        generateSeoAndGeoAssets(seoOut, {
          siteUrl: "https://vpsld.com/",
          inventory: qqpwInv,
          affiliateOverridesPath: missingOverridesPath
        }),
      /Explicit affiliate overrides file not found/i
    );
    assert.equal(readFileSync(join(seoOut, "vps/qqpw/index.html"), "utf8"), seoQqpwBefore);
    assert.equal(readFileSync(join(seoOut, "llms-full.txt"), "utf8"), seoLlmsBefore);

    // 3) refreshLiveGeoFiles: valid AFFILIATE_OVERRIDES_PATH renders qqpw coupon; missing AFFILIATE_OVERRIDES_PATH
    //    throws fail-closed BEFORE overwriting llms-full.txt or seoDistDir!
    const geoDir = join(work, "geo-live");
    process.env.AFFILIATE_OVERRIDES_PATH = validOverridesPath;
    refreshLiveGeoFiles(geoDir, {
      siteUrl: "https://vpsld.com/",
      inventory: qqpwInv,
      seoDistDir: seoOut
    });
    const geoLlmsBefore = readFileSync(join(geoDir, "llms-full.txt"), "utf8");
    assert.match(geoLlmsBefore, /QQPW-V13-COUPON/);

    process.env.AFFILIATE_OVERRIDES_PATH = missingOverridesPath;
    assert.throws(
      () =>
        refreshLiveGeoFiles(geoDir, {
          siteUrl: "https://vpsld.com/",
          inventory: qqpwInv,
          seoDistDir: seoOut
        }),
      /Explicit affiliate overrides file not found/i
    );
    assert.equal(readFileSync(join(geoDir, "llms-full.txt"), "utf8"), geoLlmsBefore);
    assert.equal(readFileSync(join(seoOut, "vps/qqpw/index.html"), "utf8"), seoQqpwBefore);

    // 4) Domain 2 v14 re-audit: malformed provider entries ({"qqpw":null}, {"qqpw":[]}, {"qqpw":{"promoCode":null}})
    //    fail closed in loadRuntimeAffiliateOverrides, generateSeoAndGeoAssets & refreshLiveGeoFiles without stripping coupons!
    const malformedCases = [
      { qqpw: null },
      { qqpw: [] },
      { qqpw: "QQPW-STRING" },
      { qqpw: { promoCode: null } },
      { qqpw: { promoCode: 42 } }
    ];
    for (let idx = 0; idx < malformedCases.length; idx += 1) {
      const badFile = join(work, `malformed-entry-${idx}.json`);
      writeFileSync(badFile, `${JSON.stringify(malformedCases[idx])}\n`, "utf8");
      assert.throws(
        () => loadRuntimeAffiliateOverrides({ affiliateOverridesPath: badFile, env: {} }),
        /Invalid affiliate overrides JSON/i
      );
      process.env.AFFILIATE_OVERRIDES_PATH = badFile;
      assert.throws(
        () =>
          generateSeoAndGeoAssets(seoOut, {
            siteUrl: "https://vpsld.com/",
            inventory: qqpwInv
          }),
        /Invalid affiliate overrides JSON/i
      );
      assert.throws(
        () =>
          refreshLiveGeoFiles(geoDir, {
            siteUrl: "https://vpsld.com/",
            inventory: qqpwInv,
            seoDistDir: seoOut
          }),
        /Invalid affiliate overrides JSON/i
      );
      assert.equal(readFileSync(join(seoOut, "vps/qqpw/index.html"), "utf8"), seoQqpwBefore);
      assert.equal(readFileSync(join(seoOut, "llms-full.txt"), "utf8"), seoLlmsBefore);
      assert.equal(readFileSync(join(geoDir, "llms-full.txt"), "utf8"), geoLlmsBefore);
    }
  } finally {
    for (const f of restrictedFiles) {
      try {
        chmodSync(f, 0o644);
      } catch {
        // ignore cleanup error
      }
    }
    if (originalEnvOverride === undefined) {
      delete process.env.AFFILIATE_OVERRIDES_PATH;
    } else {
      process.env.AFFILIATE_OVERRIDES_PATH = originalEnvOverride;
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v14 re-audit: generateSocialDigest rejects empty or structurally invalid inventory before touching output files or Telegram", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-social-v14-"));
  try {
    const outDir = join(work, "social");
    const validFile = join(work, "valid-products.json");
    writeFileSync(
      validFile,
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-11-28T06:00:00.000Z",
        publishedAt: "2026-11-28T06:05:00.000Z",
        products: [
          {
            id: "bwh:cn2-v14",
            providerId: "bwh",
            provider: "BandwagonHost",
            category: "vps",
            status: "available",
            price: "$49.99 / quarter",
            priceValue: 49.99,
            currency: "USD",
            name: "CN2 GIA Plan",
            region: "Los Angeles",
            route: "CN2 GIA"
          }
        ],
        events: []
      }),
      "utf8"
    );

    const seeded = await generateSocialDigest({ inputPath: validFile, outDir, pushTg: false });
    const prevJson = readFileSync(seeded.jsonPath, "utf8");
    const prevMd = readFileSync(seeded.mdPath, "utf8");
    const prevPng = readFileSync(seeded.pngPath);

    const badPayloads = [
      { products: [] },
      { generatedAt: "2026-11-28T06:00:00.000Z", products: [] },
      { generatedAt: "2026-11-28T06:00:00.000Z", products: [null] },
      { generatedAt: "2026-11-28T06:00:00.000Z", products: [{}] },
      { products: [{ id: "x", provider: "DMIT", status: "available" }] }
    ];
    let tgCalls = 0;
    const mockFetch = async () => {
      tgCalls += 1;
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    };

    for (let i = 0; i < badPayloads.length; i += 1) {
      const badFile = join(work, `bad-social-${i}.json`);
      writeFileSync(badFile, JSON.stringify(badPayloads[i]), "utf8");
      await assert.rejects(
        generateSocialDigest({
          inputPath: badFile,
          outDir,
          pushTg: true,
          botToken: "tok",
          adminChatId: "123",
          fetchImpl: mockFetch
        }),
        /Invalid inventory JSON/i
      );
      const cliRes = spawnSync(
        process.execPath,
        [join(repoRoot, "scripts/generate-social-digest.mjs"), "--input", badFile, "--out-dir", outDir],
        { encoding: "utf8" }
      );
      assert.notEqual(cliRes.status, 0, `CLI must fail closed on bad social input #${i}`);
    }
    assert.equal(tgCalls, 0, "Empty/invalid inventory MUST NOT invoke Telegram sendPhoto");
    assert.equal(readFileSync(seeded.jsonPath, "utf8"), prevJson);
    assert.equal(readFileSync(seeded.mdPath, "utf8"), prevMd);
    assert.ok(readFileSync(seeded.pngPath).equals(prevPng));

    // Domain 2 v15 re-audit: padded stock status ("available ") MUST fail closed in BOTH generateSocialDigest AND generateSeoAndGeoAssets / refreshLiveGeoFiles!
    const paddedInv = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T06:00:00.000Z",
      publishedAt: "2026-11-28T06:05:00.000Z",
      products: [
        {
          id: "qqpw:padded-status",
          providerId: "qqpw",
          provider: "QQPW",
          category: "vps",
          status: "available ",
          price: "$10 / mo",
          priceValue: 10,
          currency: "USD",
          name: "QQPW Test Plan",
          region: "Los Angeles"
        }
      ],
      events: []
    };
    const paddedFile = join(work, "padded-status.json");
    writeFileSync(paddedFile, JSON.stringify(paddedInv), "utf8");
    await assert.rejects(
      generateSocialDigest({
        inputPath: paddedFile,
        outDir,
        pushTg: true,
        botToken: "tok",
        adminChatId: "123",
        fetchImpl: mockFetch
      }),
      /Invalid inventory JSON/i
    );
    assert.equal(tgCalls, 0, "Padded status MUST NOT invoke Telegram sendPhoto");
    assert.equal(readFileSync(seeded.jsonPath, "utf8"), prevJson);
    assert.equal(readFileSync(seeded.mdPath, "utf8"), prevMd);
    assert.ok(readFileSync(seeded.pngPath).equals(prevPng));

    const seoOut = join(work, "seo-padded");
    const validSeoInv = {
      ...paddedInv,
      products: [{ ...paddedInv.products[0], status: "available" }]
    };
    generateSeoAndGeoAssets(seoOut, { siteUrl: "https://vpsld.com/", inventory: validSeoInv });
    const prevQqpwHtml = readFileSync(join(seoOut, "vps/qqpw/index.html"), "utf8");
    assert.throws(
      () => generateSeoAndGeoAssets(seoOut, { siteUrl: "https://vpsld.com/", inventory: paddedInv }),
      /structurally invalid product record/i
    );
    assert.throws(
      () => refreshLiveGeoFiles(join(work, "geo-padded"), { siteUrl: "https://vpsld.com/", inventory: paddedInv, seoDistDir: seoOut }),
      /structurally invalid product record/i
    );
    assert.equal(readFileSync(join(seoOut, "vps/qqpw/index.html"), "utf8"), prevQqpwHtml);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v16 re-audit: monitor-daemon cycle refreshes dist/ provider pages & sitemap while preserving versioned VPS favicon", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-daemon-seo-v16-"));
  try {
    const distDir = join(work, "dist");
    const dataDir = join(work, "data");
    mkdirSync(distDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const ts1 = "2026-11-28T06:00:00.000Z";
    const ts2 = "2026-11-28T06:20:00.000Z";
    const inv1 = {
      schemaVersion: 1,
      generatedAt: ts1,
      publishedAt: ts1,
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
        startedAt: "2026-11-28T05:00:00.000Z",
        retentionDays: 7,
        limit: 300
      },
      exchangeRates: {
        base: "CNY",
        date: "2026-11-26",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.1, EUR: 7.5 }
      },
      products: [
        {
          id: "bwh:live-1",
          sourceId: "src-bwh",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://bwh81.net/cart.php?a=add&pid=87",
          fetchedAt: ts1,
          region: "Los Angeles",
          route: "CN2 GIA",
          name: "CN2 GIA Plan",
          hardware: "2 vCPU / 1 GB RAM / 20 GB SSD",
          bandwidth: "1 Gbps / 1 TB",
          price: "$49.99 / year",
          priceValue: 49.99,
          currency: "USD",
          status: "available",
          statusLabel: "有货",
          stockCount: 5,
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=87",
          evidence: "official cart",
          evidenceLevel: { value: "stock-count", label: "精确库存 5", className: "ev-stock" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }]
        },
        {
          id: "qqpw:live-1",
          sourceId: "src-qqpw",
          providerId: "qqpw",
          provider: "QQPW",
          category: "vps",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://qqpw.com/cart.php?a=add&pid=10",
          fetchedAt: ts1,
          region: "Los Angeles",
          route: "BGP",
          name: "QQPW Live Plan",
          hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
          bandwidth: "1 Gbps / 1 TB",
          price: "$9.99 / mo",
          priceValue: 9.99,
          currency: "USD",
          status: "available",
          statusLabel: "有货",
          stockCount: 3,
          orderUrl: "https://qqpw.com/cart.php?a=add&pid=10",
          evidence: "official cart",
          evidenceLevel: { value: "stock-count", label: "精确库存 3", className: "ev-stock" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }]
        }
      ],
      events: []
    };
    const inv2 = {
      ...inv1,
      generatedAt: ts2,
      publishedAt: ts2,
      summary: {
        total: 2,
        available: 1,
        unavailable: 0,
        unknown: 1,
        blocked: 0,
        error: 0
      },
      products: [
        { ...inv1.products[0], fetchedAt: ts2 },
        {
          ...inv1.products[1],
          fetchedAt: ts2,
          status: "unknown",
          statusLabel: "待核验",
          stockCount: null,
          evidenceLevel: { value: "unverified", label: "待核验", className: "ev-unknown" }
        }
      ]
    };

    // Simulate a built VPS dist/ with versioned favicon href
    writeFileSync(
      join(distDir, "index.html"),
      '<!doctype html><html><head><link rel="icon" href="/static/0123456789abcdef/favicon.svg" type="image/svg+xml" /></head><body></body></html>\n',
      "utf8"
    );
    generateSeoAndGeoAssets(distDir, { siteUrl: "https://vpsld.com/", inventory: inv1 });
    assert.match(readFileSync(join(distDir, "vps/qqpw/index.html"), "utf8"), /content="index,\s*follow"/);
    assert.match(readFileSync(join(distDir, "vps/qqpw/index.html"), "utf8"), /href="\/static\/0123456789abcdef\/favicon\.svg"/);
    assert.match(readFileSync(join(distDir, "sitemap.xml"), "utf8"), /https:\/\/vpsld\.com\/vps\/qqpw\//);

    // Run one daemon cycle whose monitor writes inv2 into data/products.json
    const productsPath = join(dataDir, "products.json");
    writeFileSync(productsPath, JSON.stringify(inv1), "utf8");
    const { startMonitorDaemon } = await import("../apps/collector/src/daemon.js");
    const daemonErrors = [];
    const daemon = await startMonitorDaemon(
      { once: true, serve: false, gitPush: false },
      {
        cwd: work,
        dataDir,
        env: {
          ...process.env,
          SITE_URL: "https://vpsld.com/",
          INDEXNOW_KEY: "",
          TG_BOT_TOKEN: "",
          MONITOR_OUTPUT: "",
          MONITOR_ONLY: "",
          MONITOR_SOURCES: ""
        },
        reconcilePublished: async () => {},
        runScript: async () => {
          writeFileSync(productsPath, JSON.stringify(inv2), "utf8");
          return { stdout: "", stderr: "" };
        },
        logger: {
          log() {},
          error(msg) {
            daemonErrors.push(String(msg));
          }
        }
      }
    );
    await daemon.stop();
    assert.deepEqual(daemonErrors, [], `Daemon cycle must succeed cleanly without errors: ${daemonErrors.join("; ")}`);

    const qqpwHtmlAfter = readFileSync(join(distDir, "vps/qqpw/index.html"), "utf8");
    const sitemapAfter = readFileSync(join(distDir, "sitemap.xml"), "utf8");
    assert.match(qqpwHtmlAfter, /content="noindex,\s*follow"/, "Daemon cycle MUST refresh dist/vps/qqpw/index.html to noindex when all qqpw rows turn unknown");
    assert.match(qqpwHtmlAfter, /href="\/static\/0123456789abcdef\/favicon\.svg"/, "Daemon SEO refresh MUST preserve versioned VPS favicon href");
    assert.doesNotMatch(sitemapAfter, /https:\/\/vpsld\.com\/vps\/qqpw\//, "Daemon cycle MUST exclude qqpw from dist/sitemap.xml");
    assert.equal(existsSync(join(dataDir, "llms-full.txt")), true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v17 & Domain 4 v14 re-audit: read-only dist refreshes data/seo & HTTP server, dynamic SEO FAQs clear retired promos, and relocated MONITOR_DATA_DIR aligns affiliate overrides", async () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-d2v17-d4v14-"));
  const distDir = join(work, "dist");
  const dataDir = join(work, "external-data");
  const movedDistDir = join(work, "dist-moved");
  try {
    mkdirSync(distDir, { recursive: true });
    mkdirSync(join(dataDir, "community"), { recursive: true });

    const ts1 = "2026-11-28T06:00:00.000Z";
    const ts2 = "2026-11-28T06:20:00.000Z";
    const inv1 = {
      schemaVersion: 1,
      generatedAt: ts1,
      publishedAt: ts1,
      sourceCount: 2,
      summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: "2026-11-28T05:00:00.000Z", retentionDays: 7, limit: 300 },
      exchangeRates: {
        base: "CNY",
        date: "2026-11-26",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.1, EUR: 7.5 }
      },
      products: [
        {
          id: "bwh:live-1",
          sourceId: "src-bwh",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://bwh81.net/cart.php?a=add&pid=87",
          fetchedAt: ts1,
          region: "Los Angeles",
          route: "CN2 GIA",
          name: "CN2 GIA Plan",
          hardware: "2 vCPU / 1 GB RAM / 20 GB SSD",
          bandwidth: "1 Gbps / 1 TB",
          price: "$49.99 / year",
          priceValue: 49.99,
          currency: "USD",
          status: "available",
          statusLabel: "有货",
          stockCount: 5,
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=87",
          evidence: "official cart",
          evidenceLevel: { value: "stock-count", label: "精确库存 5", className: "ev-stock" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }]
        },
        {
          id: "qqpw:live-1",
          sourceId: "src-qqpw",
          providerId: "qqpw",
          provider: "QQPW",
          category: "vps",
          adapter: "whmcs_pid_watch",
          sourceUrl: "https://qqpw.com/cart.php?a=add&pid=10",
          fetchedAt: ts1,
          region: "Los Angeles",
          route: "BGP",
          name: "QQPW Live Plan",
          hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
          bandwidth: "1 Gbps / 1 TB",
          price: "$9.99 / mo",
          priceValue: 9.99,
          currency: "USD",
          status: "available",
          statusLabel: "有货",
          stockCount: 3,
          orderUrl: "https://qqpw.com/cart.php?a=add&pid=10",
          evidence: "official cart",
          evidenceLevel: { value: "stock-count", label: "精确库存 3", className: "ev-stock" },
          riskTags: [{ value: "no-extra-risk", label: "无额外风险", severity: "low" }]
        }
      ],
      events: []
    };
    const inv2 = {
      ...inv1,
      generatedAt: ts2,
      publishedAt: ts2,
      summary: { total: 2, available: 1, unavailable: 0, unknown: 1, blocked: 0, error: 0 },
      products: [
        { ...inv1.products[0], fetchedAt: ts2 },
        {
          ...inv1.products[1],
          fetchedAt: ts2,
          status: "unknown",
          statusLabel: "待核验",
          stockCount: null,
          evidenceLevel: { value: "unverified", label: "待核验", className: "ev-unknown" }
        }
      ]
    };

    // 1) Dynamic SEO FAQs & comparisons: rotated BWH promo + cleared promos MUST have zero retired codes
    const seoDynamicOut = join(work, "seo-dynamic");
    generateSeoAndGeoAssets(seoDynamicOut, {
      siteUrl: "https://vpsld.com/",
      inventory: inv1,
      affiliateOverrides: { bwh: { promoCode: "AUDIT-NEW", promoLabel: "新审计折扣" } }
    });
    const vsBwhRotated = readFileSync(join(seoDynamicOut, "vs/dmit-vs-bwh/index.html"), "utf8");
    assert.match(vsBwhRotated, /AUDIT-NEW/);
    assert.doesNotMatch(vsBwhRotated, /BWHCGLUKKB/, "Comparison FAQ & JSON-LD MUST NOT keep retired BWHCGLUKKB");

    const seoClearedOut = join(work, "seo-cleared");
    generateSeoAndGeoAssets(seoClearedOut, {
      siteUrl: "https://vpsld.com/",
      inventory: inv1,
      affiliateOverrides: {
        bwh: { promoCode: "", promoLabel: "" },
        lisahost: { promoCode: "", promoLabel: "" },
        usvps24: { promoCode: "", promoLabel: "" },
        miraigrid: { promoCode: "", promoLabel: "" }
      }
    });
    const monthlyCleared = readFileSync(join(seoClearedOut, "topic/cheap-monthly-vps/index.html"), "utf8");
    const vsBwhCleared = readFileSync(join(seoClearedOut, "vs/dmit-vs-bwh/index.html"), "utf8");
    const vsLisaCleared = readFileSync(join(seoClearedOut, "vs/lisahost-vs-aaitr/index.html"), "utf8");
    assert.doesNotMatch(monthlyCleared, /BWHCGLUKKB|TS-CBP205DQJE|9 折循环码|6\.77%/);
    assert.match(monthlyCleared, /当前公开目录暂未收录常驻通用优惠码/);
    assert.doesNotMatch(vsBwhCleared, /BWHCGLUKKB|6\.77%/);
    assert.doesNotMatch(vsLisaCleared, /TS-CBP205DQJE|9 折循环优惠码/);

    // 2) Read-only dist/ (simulating ProtectSystem=strict) + override ONLY in relocated MONITOR_DATA_DIR
    writeFileSync(
      join(distDir, "index.html"),
      '<!doctype html><html><head><link rel="icon" href="/static/abcdef0123456789/favicon.svg" type="image/svg+xml" /></head><body></body></html>\n',
      "utf8"
    );
    generateSeoAndGeoAssets(distDir, { siteUrl: "https://vpsld.com/", inventory: inv1 });
    // Place promo override ONLY inside relocated dataDir/community/affiliate-overrides.json
    writeFileSync(
      join(dataDir, "community/affiliate-overrides.json"),
      JSON.stringify({ bwh: { promoCode: "DATA-DIR-PROMO", promoLabel: "外部目录优惠" } }),
      "utf8"
    );
    // Lock dist/ read-only like systemd ProtectSystem=strict
    chmodSync(distDir, 0o555);

    const productsPath = join(dataDir, "products.json");
    writeFileSync(productsPath, JSON.stringify(inv1), "utf8");
    const { createStaticServer, startMonitorDaemon } = await import("../apps/collector/src/daemon.js");
    const daemonErrors = [];
    const daemon = await startMonitorDaemon(
      { once: true, serve: false, gitPush: false },
      {
        cwd: work,
        dataDir,
        env: {
          ...process.env,
          SITE_URL: "https://vpsld.com/",
          INDEXNOW_KEY: "",
          TG_BOT_TOKEN: "",
          AFFILIATE_OVERRIDES_PATH: "",
          MONITOR_DATA_DIR: dataDir,
          MONITOR_OUTPUT: "",
          MONITOR_ONLY: "",
          MONITOR_SOURCES: ""
        },
        reconcilePublished: async () => {},
        runScript: async () => {
          writeFileSync(productsPath, JSON.stringify(inv2), "utf8");
          return { stdout: "", stderr: "" };
        },
        logger: {
          log() {},
          error(msg) {
            daemonErrors.push(String(msg));
          }
        }
      }
    );
    await daemon.stop();
    assert.deepEqual(daemonErrors, [], `Read-only dist/ MUST NOT log EACCES when data/seo succeeds: ${daemonErrors.join("; ")}`);

    // Live data/seo refreshed with 0-available noindex QQPW, excluded from sitemap, versioned favicon from read-only dist/, AND relocated dataDir promo!
    const liveQqpw = readFileSync(join(dataDir, "seo/vps/qqpw/index.html"), "utf8");
    const liveBwh = readFileSync(join(dataDir, "seo/vps/bwh/index.html"), "utf8");
    const liveSitemap = readFileSync(join(dataDir, "seo/sitemap.xml"), "utf8");
    const liveLlms = readFileSync(join(dataDir, "llms-full.txt"), "utf8");
    assert.match(liveQqpw, /content="noindex,\s*follow"/);
    assert.match(liveQqpw, /href="\/static\/abcdef0123456789\/favicon\.svg"/);
    assert.doesNotMatch(liveSitemap, /https:\/\/vpsld\.com\/vps\/qqpw\//);
    assert.match(liveBwh, /DATA-DIR-PROMO/, "Relocated MONITOR_DATA_DIR affiliate override MUST reach live SEO");
    assert.match(liveLlms, /DATA-DIR-PROMO/, "Relocated MONITOR_DATA_DIR affiliate override MUST reach live GEO");
    assert.equal(existsSync(join(dataDir, "seo/index.html")), false, "data/seo MUST NOT shadow SPA dist/index.html");

    // Built-in daemon HTTP server serves refreshed data/seo over stale read-only dist/
    const srv = createStaticServer(work, { dataDir });
    await new Promise((resolveListen) => srv.listen(0, "127.0.0.1", resolveListen));
    try {
      const { port } = srv.address();
      const qqpwRes = await fetch(`http://127.0.0.1:${port}/vps/qqpw/`);
      assert.equal(qqpwRes.status, 200);
      assert.match(await qqpwRes.text(), /content="noindex,\s*follow"/);
      const smRes = await fetch(`http://127.0.0.1:${port}/sitemap.xml`);
      assert.equal(smRes.status, 200);
      assert.doesNotMatch(await smRes.text(), /\/vps\/qqpw\//);
    } finally {
      await new Promise((resolveClose) => srv.close(resolveClose));
    }

    // 3) Moving dist/ before discovery (absent dist/) MUST NOT fail a cycle or increment consecutiveFailures
    chmodSync(distDir, 0o755);
    renameSync(distDir, movedDistDir);
    const errors2 = [];
    const daemon2 = await startMonitorDaemon(
      { once: true, serve: false, gitPush: false },
      {
        cwd: work,
        dataDir,
        env: {
          ...process.env,
          SITE_URL: "https://vpsld.com/",
          INDEXNOW_KEY: "",
          TG_BOT_TOKEN: "",
          AFFILIATE_OVERRIDES_PATH: "",
          MONITOR_DATA_DIR: dataDir,
          MONITOR_OUTPUT: "",
          MONITOR_ONLY: "",
          MONITOR_SOURCES: ""
        },
        reconcilePublished: async () => {},
        runScript: async () => {
          writeFileSync(productsPath, JSON.stringify(inv2), "utf8");
          return { stdout: "", stderr: "" };
        },
        logger: {
          log() {},
          error(msg) {
            errors2.push(String(msg));
          }
        }
      }
    );
    await daemon2.stop();
    assert.deepEqual(errors2, []);
    const statusAfter = JSON.parse(readFileSync(join(dataDir, "daemon-status.json"), "utf8"));
    assert.equal(statusAfter.consecutiveFailures, 0);
    assert.ok(statusAfter.successCount >= 1);

    // 4) Domain 2 v18: failed live SEO refresh (read-only topic dir) MUST NOT update llms.txt/llms-full.txt (no split snapshots)
    //    AND manual pushIndexNow dryRun prefers MONITOR_DATA_DIR/seo/sitemap.xml over stale dist/sitemap.xml.
    const liveTopicDir = join(dataDir, "seo/topic/us-isp-vps");
    const llmsBeforeFail = readFileSync(join(dataDir, "llms.txt"), "utf8");
    const llmsFullBeforeFail = readFileSync(join(dataDir, "llms-full.txt"), "utf8");
    const inv3 = { ...inv1, generatedAt: "2026-11-28T06:40:00.000Z", publishedAt: "2026-11-28T06:40:00.000Z" };
    chmodSync(liveTopicDir, 0o555);
    try {
      assert.throws(() =>
        refreshLiveGeoFiles(dataDir, {
          siteUrl: "https://vpsld.com/",
          inventory: inv3,
          liveSeoDir: join(dataDir, "seo")
        })
      );
      assert.equal(readFileSync(join(dataDir, "llms.txt"), "utf8"), llmsBeforeFail);
      assert.equal(readFileSync(join(dataDir, "llms-full.txt"), "utf8"), llmsFullBeforeFail);
    } finally {
      chmodSync(liveTopicDir, 0o755);
    }

    const { pushIndexNow } = await import("./indexnow-push.mjs");
    const prevMonDir = process.env.MONITOR_DATA_DIR;
    process.env.MONITOR_DATA_DIR = dataDir;
    try {
      const dry = await pushIndexNow({ dryRun: true, siteUrl: "https://vpsld.com/" });
      const submittedUrls = dry.payloads.flatMap((p) => p.urlList);
      assert.equal(
        submittedUrls.some((u) => u.includes("/vps/qqpw/")),
        false,
        "pushIndexNow without --sitemap MUST prefer live MONITOR_DATA_DIR/seo/sitemap.xml (excluding unknown qqpw)"
      );
    } finally {
      if (prevMonDir === undefined) delete process.env.MONITOR_DATA_DIR;
      else process.env.MONITOR_DATA_DIR = prevMonDir;
    }
  } finally {
    try {
      chmodSync(distDir, 0o755);
    } catch {
      // ignore if moved
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v19 & Domain 4 v16 re-audit: preflight prevents intermediate HTTP exposure & persistent splits across data/seo, required dist/, and llms*.txt, and rejects reserved IndexNow keys", () => {
  // 1) Shared RESERVED_INDEXNOW_KEYS rejects changelog/requirements/credentials/passwords/llms-full/security BEFORE generation
  for (const reserved of ["changelog", "requirements", "credentials", "passwords", "llms-full", "security"]) {
    assert.equal(RESERVED_INDEXNOW_KEYS.has(reserved), true, `RESERVED_INDEXNOW_KEYS must contain ${reserved}`);
    assert.throws(
      () => validateIndexNowKey(reserved),
      /reserved/i,
      `validateIndexNowKey MUST reject reserved filename stem "${reserved}"`
    );
  }
  assert.equal(RESERVED_INDEXNOW_KEYS.has("robots"), true);

  const work = mkdtempSync(join(tmpdir(), "resnode-seo-v19-tx-"));
  const dataDir = join(work, "data");
  const liveSeoDir = join(dataDir, "seo");
  const distDir = join(work, "dist");
  const cleanUpModes = [];
  const uchgFiles = [];
  try {
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });
    writeFileSync(
      join(distDir, "index.html"),
      '<!doctype html><html lang="zh-CN"><head><title>VPS雷达</title><link rel="icon" href="/static/4724214adf8fb1e4/favicon.svg" /></head><body><div id="app"></div></body></html>\n',
      "utf8"
    );

    const invOld = {
      generatedAt: "2026-11-28T06:00:00.000Z",
      publishedAt: "2026-11-28T06:00:00.000Z",
      summary: { total: 2, available: 2, unavailable: 0, unknown: 0, error: 0 },
      providerCount: 2,
      providers: [],
      exchangeRates: {
        base: "CNY",
        updatedAt: "2026-11-28T06:00:00.000Z",
        rates: { CNY: 1, USD: 7.2 }
      },
      events: [],
      products: [
        {
          id: "qqpw-tx-1",
          providerId: "qqpw",
          provider: "QQPW",
          name: "QQPW US ISP 1C1G",
          status: "available",
          stock: 10,
          price: 10,
          currency: "USD",
          period: "monthly",
          cpu: 1,
          memoryGb: 1,
          diskGb: 20,
          region: "US",
          route: "CN2 GIA",
          orderUrl: "https://qqpw.com/cart.php?a=add&pid=1"
        },
        {
          id: "bwh-tx-1",
          providerId: "bwh",
          provider: "搬瓦工 (BWH)",
          name: "BWH CN2 GIA-E",
          status: "available",
          stock: 5,
          price: 49.99,
          currency: "USD",
          period: "quarterly",
          cpu: 2,
          memoryGb: 1,
          diskGb: 20,
          region: "US",
          route: "CN2 GIA",
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=2"
        }
      ]
    };

    const invNew = structuredClone(invOld);
    invNew.generatedAt = "2026-11-28T06:20:00.000Z";
    invNew.publishedAt = "2026-11-28T06:20:00.000Z";
    invNew.summary = { total: 2, available: 1, unavailable: 0, unknown: 1, error: 0 };
    invNew.products[0].status = "unknown";
    invNew.products[0].stock = null;

    // Seed initial consistent snapshot across data/seo, dist/, and data/llms*.txt
    refreshLiveGeoFiles(dataDir, {
      siteUrl: "https://vpsld.com/",
      inventory: invOld,
      liveSeoDir,
      seoDistDir: distDir,
      seoDistOptional: false,
      affiliateOverrides: {}
    });

    const qqpwLivePath = join(liveSeoDir, "vps/qqpw/index.html");
    const sitemapLivePath = join(liveSeoDir, "sitemap.xml");
    const qqpwDistPath = join(distDir, "vps/qqpw/index.html");
    const llmsPath = join(dataDir, "llms.txt");
    const llmsFullPath = join(dataDir, "llms-full.txt");

    const snapBefore = () => ({
      qqpwLive: readFileSync(qqpwLivePath, "utf8"),
      qqpwLiveIno: statSync(qqpwLivePath).ino,
      qqpwLiveMtime: statSync(qqpwLivePath).mtimeMs,
      sitemapLive: readFileSync(sitemapLivePath, "utf8"),
      qqpwDist: readFileSync(qqpwDistPath, "utf8"),
      llms: readFileSync(llmsPath, "utf8"),
      llmsFull: readFileSync(llmsFullPath, "utf8")
    });
    const baseline = snapBefore();
    assert.match(baseline.qqpwLive, /index, follow/);
    assert.match(baseline.sitemapLive, /\/vps\/qqpw\//);

    // 2) Read-only live topic dir fails in preflight BEFORE touching vps/qqpw/index.html (zero intermediate exposure!)
    const liveTopicDir = join(liveSeoDir, "topic/us-isp-vps");
    chmodSync(liveTopicDir, 0o555);
    cleanUpModes.push(liveTopicDir);
    assert.throws(
      () =>
        refreshLiveGeoFiles(dataDir, {
          siteUrl: "https://vpsld.com/",
          inventory: invNew,
          liveSeoDir,
          seoDistDir: distDir,
          seoDistOptional: false,
          affiliateOverrides: {}
        }),
      /EACCES|EPERM/
    );
    chmodSync(liveTopicDir, 0o755);
    const afterLiveTopicFail = snapBefore();
    assert.equal(afterLiveTopicFail.qqpwLiveIno, baseline.qqpwLiveIno, "qqpw live inode MUST NOT change on preflight failure");
    assert.equal(afterLiveTopicFail.qqpwLiveMtime, baseline.qqpwLiveMtime, "qqpw live mtime MUST NOT change on preflight failure");
    assert.deepEqual(afterLiveTopicFail, baseline);

    // 3) Read-only required dist topic dir fails BEFORE touching data/seo OR llms*.txt (no persistent split!)
    const distTopicDir = join(distDir, "topic/us-isp-vps");
    chmodSync(distTopicDir, 0o555);
    cleanUpModes.push(distTopicDir);
    assert.throws(
      () =>
        refreshLiveGeoFiles(dataDir, {
          siteUrl: "https://vpsld.com/",
          inventory: invNew,
          liveSeoDir,
          seoDistDir: distDir,
          seoDistOptional: false,
          affiliateOverrides: {}
        }),
      /EACCES|EPERM/
    );
    chmodSync(distTopicDir, 0o755);
    assert.deepEqual(snapBefore(), baseline);

    // 4) Read-only data parent with writable data/seo fails BEFORE touching data/seo or dist/ (no persistent split!)
    chmodSync(dataDir, 0o555);
    cleanUpModes.push(dataDir);
    assert.throws(
      () =>
        refreshLiveGeoFiles(dataDir, {
          siteUrl: "https://vpsld.com/",
          inventory: invNew,
          liveSeoDir,
          seoDistDir: distDir,
          seoDistOptional: false,
          affiliateOverrides: {}
        }),
      /EACCES|EPERM/
    );
    chmodSync(dataDir, 0o755);
    assert.deepEqual(snapBefore(), baseline);

    // 5) Unreplaceable llms-full.txt (EISDIR directory collision) fails BEFORE touching data/seo, dist/, or llms.txt!
    const savedLlmsFull = readFileSync(llmsFullPath, "utf8");
    rmSync(llmsFullPath, { force: true });
    mkdirSync(llmsFullPath);
    assert.throws(
      () =>
        refreshLiveGeoFiles(dataDir, {
          siteUrl: "https://vpsld.com/",
          inventory: invNew,
          liveSeoDir,
          seoDistDir: distDir,
          seoDistOptional: false,
          affiliateOverrides: {}
        }),
      /EISDIR|directory/i
    );
    rmSync(llmsFullPath, { recursive: true, force: true });
    writeFileSync(llmsFullPath, savedLlmsFull, "utf8");
    assert.equal(readFileSync(qqpwLivePath, "utf8"), baseline.qqpwLive);
    assert.equal(readFileSync(sitemapLivePath, "utf8"), baseline.sitemapLive);
    assert.equal(readFileSync(qqpwDistPath, "utf8"), baseline.qqpwDist);
    assert.equal(readFileSync(llmsPath, "utf8"), baseline.llms);

    // 6) On macOS where chflags uchg is available, immutable llms-full.txt ALSO fails in preflight with 0 mutations!
    if (process.platform === "darwin") {
      const chflagsCheck = spawnSync("chflags", ["uchg", llmsFullPath], { encoding: "utf8" });
      if (chflagsCheck.status === 0) {
        uchgFiles.push(llmsFullPath);
        assert.throws(
          () =>
            refreshLiveGeoFiles(dataDir, {
              siteUrl: "https://vpsld.com/",
              inventory: invNew,
              liveSeoDir,
              seoDistDir: distDir,
              seoDistOptional: false,
              affiliateOverrides: {}
            }),
          /EPERM|EACCES/
        );
        spawnSync("chflags", ["nouchg", llmsFullPath]);
        assert.deepEqual(snapBefore(), baseline);
      }
    }

    // 6b) Domain 2 v20: Non-traversable parent (chmod 0000) of required dist MUST fail closed (EACCES)
    //     WITHOUT advancing live data/seo or llms*.txt (in both refreshLiveGeoFiles AND daemon explicit SEO_DIST_DIR).
    const gatedParent = join(work, "gated-parent");
    const gatedDist = join(gatedParent, "dist");
    mkdirSync(gatedDist, { recursive: true });
    writeFileSync(
      join(gatedDist, "index.html"),
      '<!doctype html><html lang="zh-CN"><head><title>VPS雷达</title><link rel="icon" href="/static/4724214adf8fb1e4/favicon.svg" /></head><body><div id="app"></div></body></html>\n',
      "utf8"
    );
    refreshLiveGeoFiles(dataDir, {
      siteUrl: "https://vpsld.com/",
      inventory: invOld,
      liveSeoDir,
      seoDistDir: gatedDist,
      seoDistOptional: false,
      affiliateOverrides: {}
    });
    const gatedBaseline = snapBefore();
    const gatedQqpwBefore = readFileSync(join(gatedDist, "vps/qqpw/index.html"), "utf8");
    chmodSync(gatedParent, 0o000);
    cleanUpModes.push(gatedParent);
    assert.throws(
      () =>
        refreshLiveGeoFiles(dataDir, {
          siteUrl: "https://vpsld.com/",
          inventory: invNew,
          liveSeoDir,
          seoDistDir: gatedDist,
          seoDistOptional: false,
          affiliateOverrides: {}
        }),
      /EACCES|EPERM/
    );
    assert.deepEqual(snapBefore(), gatedBaseline, "Non-traversable required dist parent MUST NOT advance data/seo or llms*.txt");
    chmodSync(gatedParent, 0o755);
    assert.equal(readFileSync(join(gatedDist, "vps/qqpw/index.html"), "utf8"), gatedQqpwBefore);

    // 6c) Domain 2 v21 & Domain 4 v18: Missing (ENOENT) required seoDistDir MUST abort WITHOUT advancing data/seo or llms*.txt
    assert.throws(
      () =>
        refreshLiveGeoFiles(dataDir, {
          siteUrl: "https://vpsld.com/",
          inventory: invNew,
          liveSeoDir,
          seoDistDir: join(work, "missing-required-dist"),
          seoDistOptional: false,
          affiliateOverrides: {}
        }),
      /ENOENT/
    );
    assert.deepEqual(snapBefore(), gatedBaseline, "Missing required dist MUST NOT advance data/seo or llms*.txt");

    // 7) Verify clean staging/backup cleanup (no stray .seo-staging-*, .seo-backup-*, or .tmp/.bak files)
    assert.equal(
      readdirSync(dataDir).some((n) => n.endsWith(".tmp") || n.endsWith(".bak")),
      false
    );
    assert.equal(
      readdirSync(liveSeoDir).some((n) => n.startsWith(".seo-staging-") || n.startsWith(".seo-backup-")),
      false
    );
  } finally {
    for (const f of uchgFiles) {
      try {
        spawnSync("chflags", ["nouchg", f]);
      } catch {
        // ignore
      }
    }
    for (const d of cleanUpModes) {
      try {
        chmodSync(d, 0o755);
      } catch {
        // ignore
      }
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test("comparison pages compute advice from plans on sale and stay out of search with nothing to compare", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-vs-"));
  const at = "2026-12-01T00:00:00.000Z";
  const plan = (n, extra) => ({
    id: `p:${n}`, sourceId: "s", providerId: "bwh", provider: "搬瓦工(BWH)", category: "vps", adapter: "whmcs_pid",
    sourceUrl: "https://bwh81.net/", fetchedAt: at, region: "美国", route: "CN2 GIA", name: `Plan ${n}`,
    hardware: "1 vCPU / 1 GB RAM / 20 GB SSD", bandwidth: "1 Gbps / 1000 GB", price: "¥60/月", priceValue: 60, currency: "CNY",
    status: "available", statusLabel: "在售", stockCount: null, orderUrl: "https://bwh81.net/cart.php?a=add&pid=1", evidence: "t",
    evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 }, riskTags: [], ...extra
  });
  const products = [
    plan(1), plan(2, { route: "BGP" }),
    ...Array.from({ length: 12 }, (_, i) => plan(`r${i}`, { providerId: "racknerd", provider: "RackNerd", route: "BGP", price: "¥20/月", priceValue: 20 }))
  ];
  const events = products.filter((p) => p.providerId === "racknerd").map((p) => ({
    id: `${at}|restock|${p.id}`, type: "restock", at, productId: p.id, provider: p.provider, providerId: p.providerId,
    name: p.name, region: p.region, price: p.price, priceValue: p.priceValue, currency: "CNY", stockCount: null, orderUrl: p.orderUrl
  }));
  try {
    generateSeoAndGeoAssets(work, {
      siteUrl: "https://vpsld.com/",
      inventory: { schemaVersion: 1, generatedAt: at, publishedAt: at, products, events, exchangeRates: { base: "CNY", date: "2026-12-01", rates: { CNY: 1 } } }
    });
    const page = (path) => readFileSync(join(work, path, "index.html"), "utf8");
    const both = page("vs/racknerd-vs-bwh");
    assert.match(both, /在售 12 款；全店最低月均更低（￥20[^，]*，对方 ￥60/);
    assert.match(both, /标注回国优化的占比更高（50%，对方 0%）/);
    const oneSided = page("vs/dmit-vs-bwh");
    assert.match(oneSided, /content="index, follow"/);
    assert.match(oneSided, /data-missing-side/);
    assert.match(oneSided, /无法核验 DMIT/);
    // Unknown is never published as zero: not in the description, the FAQ, its JSON-LD or the buttons.
    assert.match(oneSided, /<meta name="description" content="[^"]*在售套餐数（暂无法核验 vs 2 款）/);
    assert.match(oneSided, /DMIT 的库存暂时无法核验[^。]*不代表售罄/);
    assert.match(oneSided, /查看 DMIT 全部库存 \(暂无法核验\)/);
    assert.doesNotMatch(oneSided, /DMIT 当前在售 0 款|<strong>0 款<\/strong>/);
    const empty = page("vs/vps-vs-dmit");
    assert.match(empty, /content="noindex, follow"/);
    // A rival that says nothing about its routes has no share to rank against.
    const quiet = products.map((p) => (p.providerId === "racknerd" ? { ...p, route: "线路以所选机房为准" } : p));
    generateSeoAndGeoAssets(join(work, "quiet"), {
      siteUrl: "https://vpsld.com/",
      inventory: { schemaVersion: 1, generatedAt: at, publishedAt: at, products: quiet, events: [], exchangeRates: { base: "CNY", date: "2026-12-01", rates: { CNY: 1 } } }
    });
    const unranked = readFileSync(join(work, "quiet/vs/racknerd-vs-bwh/index.html"), "utf8");
    assert.match(unranked, /标注回国优化的占比 50%/);
    assert.match(unranked, /12 款均未标明线路/);
    assert.doesNotMatch(unranked, /回国优化的占比更高/);
    const incomplete = [
      plan(20, { providerId: "vps", provider: "V.PS", status: "unavailable" }),
      plan(21, { status: "unavailable" }),
      plan(22, { status: "unknown" }),
      plan(23, { providerId: "dmit", provider: "DMIT", status: "unavailable" }),
      plan(24, { providerId: "dmit", provider: "DMIT", status: "blocked", diagnostic: true })
    ];
    generateSeoAndGeoAssets(join(work, "incomplete"), {
      siteUrl: "https://vpsld.com/",
      inventory: { schemaVersion: 1, generatedAt: at, publishedAt: at, products: incomplete, events: [], exchangeRates: { base: "CNY", date: "2026-12-01", rates: { CNY: 1 } } }
    });
    const partial = page("incomplete/vs/dmit-vs-bwh");
    const mixedRoutes = products.map((p) => ({
      ...p, route: p.id === "p:r0" ? "CN2 GIA" : p.id === "p:r1" ? "线路以所选机房为准" : "BGP"
    }));
    generateSeoAndGeoAssets(join(work, "mixed"), {
      siteUrl: "https://vpsld.com/",
      inventory: { schemaVersion: 1, generatedAt: at, publishedAt: at, products: mixedRoutes, events: [], exchangeRates: { base: "CNY", date: "2026-12-01", rates: { CNY: 1 } } }
    });
    const mixed = page("mixed/vs/racknerd-vs-bwh");
    const items = extractJsonLdObjects(page("topic/recent-restock-vps")).find((item) => item["@type"] === "ItemList");
    assert.deepEqual({
      count: items.numberOfItems, entries: items.itemListElement.length,
      rankedWithGaps: mixed.includes("回国优化的占比更高"),
      claimsCompleteStock: partial.includes("当前没有在售套餐")
    }, { count: 8, entries: 8, rankedWithGaps: false, claimsCompleteStock: false });
    assert.match(mixed, /另有 1 款未标明线路/);
    assert.match(partial, /在售套餐数（暂无法核验 vs 暂无法核验）/);
    assert.match(page("incomplete/vs/vps-vs-dmit"), /V\.PS\(小秘书\) 当前没有在售套餐/);
    assert.doesNotMatch(partial, /当前没有在售套餐|当前售罄|当前在售 0 款|全部库存 \(0 款\)|<strong>0 款<\/strong>/);
    assert.match(partial, /不代表售罄/);

    // Every figure covers the whole shop, so no title may promise less.
    for (const { title } of SEO_COMPARISONS) assert.match(title, /全店库存与价格对比$/);
    const sitemap = readFileSync(join(work, "sitemap.xml"), "utf8");
    assert.doesNotMatch(sitemap, /vs\/vps-vs-dmit/);
    assert.doesNotMatch(readFileSync(join(work, "llms-full.txt"), "utf8"), /vs\/vps-vs-dmit/);
    assert.doesNotMatch(readFileSync(join(work, "llms.txt"), "utf8"), /vs\/vps-vs-dmit/);
    // One merchant's bulk restock is limited to eight rows.
    assert.equal((page("topic/recent-restock-vps").match(/Plan r\d+/g) || []).length >= 8, true);
    const restockRows = page("topic/recent-restock-vps").split("<tbody>")[1].split("</tbody>")[0].match(/<tr/g);
    assert.equal(restockRows.length, 8);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("every topic link in the app opens a generated page", async () => {
  const { TOPIC_LINKS } = await import("../apps/web/src/utils/topic-links.js");
  const slugs = new Set(SEO_TOPICS.map((topic) => topic.slug));
  assert.ok(TOPIC_LINKS.length > 0);
  for (const { slug } of TOPIC_LINKS) assert.ok(slugs.has(slug), slug);
});
