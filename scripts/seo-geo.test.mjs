import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { providers } from "@resnode-radar/contracts";
import {
  AI_BOT_USER_AGENTS,
  SEO_COMPARISONS,
  SEO_TOPICS,
  generateSeoAndGeoAssets
} from "./build-seo-pages.mjs";
import { buildVps } from "./build-vps.mjs";
import {
  INDEXNOW_ENDPOINT,
  buildIndexNowPayload,
  extractSitemapUrls,
  pushIndexNow
} from "./indexnow-push.mjs";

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
    const summary = generateSeoAndGeoAssets(output, {
      siteUrl: customOrigin,
      indexNowKey: testKey
    });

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
      assert.equal(sitemapUrls.has(canonical), true);
      assert.match(html, /<table>/);
      assert.match(html, /rel="sponsored nofollow noopener"/);
    }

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
          category: "residential_vps",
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
  }
});
