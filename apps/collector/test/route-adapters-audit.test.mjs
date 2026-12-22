import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  assertLosslessParity,
  decodeCompactSnapshot,
  formatSnapshotId,
  matchesRoute,
  normalizeProduct,
  projectToCompact
} from "@resnode-radar/contracts";
import { parseCatalogPage } from "../src/adapters/catalog-pages.js";
import { parseHaloCloudCatalog } from "../src/adapters/billing-portal-catalogs.js";
import { parseCatalogApi, parseJdidcApi, parseNodeMach } from "../src/adapters/catalog-api.js";
import { parseDynamicCatalog } from "../src/adapters/dynamic-catalogs.js";
import { parseAdditionalCatalog } from "../src/adapters/additional-catalogs.js";
import { parseMarketingCatalog } from "../src/adapters/marketing-catalogs.js";
import { trackEvents } from "../src/events/radar-events.js";
import { buildDailyCommunityBrief, selectHighSignalEvents } from "../src/notify/telegram-broadcaster.js";

const baseRecord = (source, result, values) => ({
  sourceId: source.id,
  providerId: source.providerId,
  provider: source.provider,
  sourceUrl: source.url,
  finalUrl: result.finalUrl,
  ...values
});

const htmlRes = (html, finalUrl) => ({ ok: true, statusCode: 200, html, finalUrl, headers: {} });

test("parseCatalogPage extracts Gomami plural vCPUs & Memory, JPN region, excludes Forge baremetal and homepage /store summary cards", () => {
  const gomamiSrc = { id: "catalog-gomami", providerId: "gomami", provider: "Gomami(狗妈咪)", url: "https://gomami.io/", excludePaths: ["/store/hkg-forge"] };
  const jpnHtml = `
    <div class="product">
      <h3>🗻JPN.Pulse.Nano</h3>
      <span class="price">$29.00 USD</span> <span class="price-cycle">Monthly</span>
      <ul>
        <li>2x vCPUs</li>
        <li>2GB Memory</li>
        <li>40GB NVME SSD</li>
        <li>500GB Traffic</li>
        <li>1Gbps VirtIO Port</li>
      </ul>
      <a href="/store/jpn-pulse/jpnpulsenano">Order Now</a>
    </div>`;
  const [jpn] = parseCatalogPage(gomamiSrc, htmlRes(jpnHtml, "https://gomami.io/store/jpn-pulse"), { baseRecord });
  assert.equal(jpn.region, "日本");
  assert.match(jpn.hardware, /2x vCPUs/);
  assert.match(jpn.hardware, /2GB Memory/);
  assert.match(jpn.hardware, /40GB NVME SSD/);

  // Forge dedicated server excluded
  const forgeHtml = jpnHtml.replace("🗻JPN.Pulse.Nano", "⛰️HKG.Forge.Mini").replace("/store/jpn-pulse/jpnpulsenano", "/store/hkg-forge/hkgforgemini");
  assert.deepEqual(parseCatalogPage(gomamiSrc, htmlRes(forgeHtml, "https://gomami.io/store/hkg-forge"), { baseRecord }), []);

  // Homepage teaser card pointing only to generic /store root is excluded
  const homeTeaserHtml = `
    <div class="pricing-card">
      <h3>Mini</h3>
      <span class="price">$29</span><span class="price-cycle">/mo</span>
      <ul><li>2x vCPUs</li><li>2GB Memory</li><li>60GB NVMe</li></ul>
      <a href="https://gomami.io/store">Deploy Now</a>
    </div>`;
  assert.deepEqual(parseCatalogPage(gomamiSrc, htmlRes(homeTeaserHtml, "https://gomami.io/"), { baseRecord }), []);
});

test("parseCatalogPage never misreads GB RAM/SSD as UK, parses ?rp= WHMCS store slugs, and avoids AsahiNet->HiNet substring match", () => {
  const breadSrc = { id: "catalog-breadcloud", providerId: "breadcloud", provider: "BreadCloud", url: "https://breadcloud.io/" };
  const breadHtml = `
    <div class="product">
      <h3>Crumb</h3>
      <span class="price">$2.50</span><span class="price-cycle">Monthly</span>
      <ul><li>1 vCPU</li><li>1 GB RAM</li><li>10 GB SSD</li><li>1 Gbps</li></ul>
      <a href="/index.php?rp=/store/us/crumb">Order Now</a>
    </div>`;
  const [crumb] = parseCatalogPage(breadSrc, htmlRes(breadHtml, "https://breadcloud.io/index.php?rp=%2Fstore%2Fus"), { baseRecord });
  assert.equal(crumb.region, "美国");

  // Generic card without country should have region null, NEVER "英国" from "4 GB RAM"
  const genericSrc = { id: "catalog-netcup", providerId: "netcup", provider: "netcup", url: "https://www.netcup.com/en/server/vps" };
  const netcupHtml = `<div class="product"><h3>VPS 500 G12</h3><span class="price">€3.99</span><span class="price-cycle">monthly</span><ul><li>2 vCore</li><li>4 GB RAM</li><li>64 GB SSD</li></ul></div>`;
  const [nc] = parseCatalogPage(genericSrc, htmlRes(netcupHtml, genericSrc.url), { baseRecord });
  assert.equal(nc.region, null);

  // Boil AsahiNet card must NOT match HiNet
  const boilSrc = { id: "catalog-boil", providerId: "boil", provider: "Boil", url: "https://cloud.boil.network/" };
  const asahiHtml = `<div class="product"><h3>2區 - 靜態 AsahiNet 1000Mbps VPS</h3><span class="price">$28.00</span><span class="price-cycle">Monthly</span><ul><li>2核</li><li>2 GB RAM</li><li>16 GB SSD</li><li>1000Mbps</li></ul><a href="/store/japan-shared-bandwidth/asahinet">Order</a></div>`;
  const [asahi] = parseCatalogPage(boilSrc, htmlRes(asahiHtml, "https://cloud.boil.network/index.php?rp=/store/japan-shared-bandwidth"), { baseRecord });
  assert.equal(asahi.region, "日本");
  assert.equal(asahi.category, "home");
  assert.doesNotMatch(asahi.route || "", /\bhinet\b/i);
  assert.equal(asahi.route, "AsahiNet");
});

test("HaloCloud, FXTRANSIT, Neburst, ZgoCloud, V.PS, and JDIDC adapters extract published routing and region metadata", () => {
  // HaloCloud reads node.description
  const haloSrc = { id: "catalog-halocloud", providerId: "halocloud", provider: "HaloCloud", url: "https://my.halocloud.net/index.php?rp=%2Fstore" };
  const haloPayload = {
    result: "success",
    data: {
      types: [{ id: 2, name: "VPS" }],
      regions: [{ id: 1, name: "Germany" }],
      nodes: [{ id: 1, name: "DE Premium", description: "China 9929 optimized route", region_id: 1, supported_types_array: [2], product_group_id: 8 }]
    },
    packages: [{ id: 53, name: "DE Premium - Lite", groupId: 8, description: "CPU 1 Core\nMemory 1024 MB\nDisk 10 GB\nBandwidth Shared 1 Gbps\nTraffic 1000 GB", pricing: { monthly: "5.50" }, stockcontrol: false, qty: 0 }]
  };
  const haloHtml = `<script>window.__HcPurchaseAppData = {currencyPrefix: "$"};</script><script>window.__SimplifiedCartPayload = ${JSON.stringify(haloPayload)};</script>`;
  const [halo] = parseHaloCloudCatalog(haloSrc, htmlRes(haloHtml, haloSrc.url), { baseRecord });
  assert.match(halo.route, /9929/);

  // FXTRANSIT extracts China Access from description
  const fxSrc = { id: "catalog-fxtransit", providerId: "fxtransit", provider: "FXTRANSIT", catalogFormat: "100tb", url: "https://fxtransit.io/api/v1/services/products", website: "https://fxtransit.io/store" };
  const fxJson = JSON.stringify({
    data: {
      list: [
        {
          id: "axis-1",
          name: "AXIS - Nano",
          service_type: "compute",
          is_active: true,
          is_hidden: false,
          available: true,
          stock: 5,
          price: 12,
          currency: "USD",
          billing_cycle: "monthly",
          specs: { cpu: 1, memory: 1024, disk: 20, bandwidth: 10000, traffic: 1024, ip_count: 1 },
          regions: ["cn-hkg"],
          description: "<p>China Access: Premium via CN2/9929/CMI</p>"
        }
      ]
    }
  });
  const [fx] = parseCatalogApi(fxSrc, htmlRes(fxJson, fxSrc.url), { baseRecord });
  assert.match(fx.route || "", /CN2.*9929.*CMI/i);

  // Neburst extracts Premium Optimized group
  const nebSrc = { id: "catalog-neburst", providerId: "neburst", provider: "Neburst", catalogFormat: "neburst", url: "https://neburst.com/api" };
  const nebPayload = {
    code: 0,
    data: {
      product_type: "cloud_instance",
      regions: [{ code: "asia-jp", display: "Tokyo", available: true }],
      shapes: { s1: { id: "s1", display_name: "S3N-1C2G", group: "Premium Optimized", cpu: { default: 1, unit: "vCPU" }, memory: { default: 2, unit: "GB" }, disk: { default: 20, unit: "GB" }, bandwidth: { default: 500, unit: "GB" }, network_speed: { default: 1, unit: "Gbps" } } },
      prices: { s1: [{ pay_cycle: "monthly", price_cents: 690, currency: "USD" }] },
      availability: { "asia-jp:s1": true }
    }
  };
  const [neb] = parseDynamicCatalog(nebSrc, htmlRes(JSON.stringify(nebPayload), nebSrc.url), { baseRecord });
  assert.match(neb.route || "", /Premium Optimized|CN2 GIA/i);

  // ZgoCloud extracts China Premium Optimised on LA while preserving no-CN-direct negation on HK
  const zgoSrc = { id: "catalog-zgovps", providerId: "zgovps", provider: "ZgoCloud", catalogFormat: "zgovps", url: "https://clients.zgovps.com/index.php?/cart/los-angeles-amd-optimised-vps/" };
  const zgoHtml = `<form method="post"><strong class="mb-3">Starter</strong><p>1 Core AMD EPYC 7002 Series<br>1 GB DDR4 RAM<br>10G NVMe SSD<br>China Premium Optimised (9929 & CMIN2)<br>500G/Month/200Mbps</p><input type="hidden" name="id" value="142"><select name="cycle"><option value="a">$36.00 USD Annually</option></select><button type="submit">Continue</button></form>`;
  const [zgo] = parseAdditionalCatalog(zgoSrc, htmlRes(zgoHtml, zgoSrc.url), { baseRecord });
  assert.match(zgo.route || "", /9929.*CMIN2/i);

  const zgoHkUrl = "https://clients.zgovps.com/index.php?/cart/hongkong-amd-vps/";
  const zgoHkSrc = { ...zgoSrc, url: zgoHkUrl };
  const zgoHkHtml = `<form method="post"><strong class="mb-3">Starter</strong><p>1 Core AMD EPYC 7002 Series<br>1 GB DDR4 RAM<br>10G NVMe SSD<br>International transit (IIJ / CMI); no direct route to mainland China<br>500G/Month/100Mbps</p><input type="hidden" name="id" value="117"><select name="cycle"><option value="q">$18.00 USD Quarterly</option></select><button type="submit">Continue</button></form>`;
  const [zgoHk] = parseAdditionalCatalog(zgoHkSrc, htmlRes(zgoHkHtml, zgoHkUrl), { baseRecord });
  const zgoHkNorm = normalizeProduct(zgoHk, 0, null);
  assert.equal(zgoHkNorm._classify.hasCnOpt, false);
  assert.equal(zgoHkNorm._classify.ipTier.label, "国际纯落地");

  // Generic parseCatalogPage preserves negations (非家宽, Non-residential IP, 无大陆优化) and 3-network return scope (三网回程9929 vs 三网去程9929)
  const cardWithDesc = (desc) => `<div class="product"><h3>US Plan</h3><span class="price">$9.90</span><span class="price-cycle">Monthly</span><ul><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB SSD</li><li>1 Gbps</li><li>${desc}</li></ul><a href="/cart.php?a=add&pid=10">Order</a></div>`;
  const demoSrc = { id: "catalog-demo", providerId: "demo", provider: "Demo", url: "https://demo.example/store/us" };
  for (const negText of ["非家宽", "Non-residential IP", "无大陆优化"]) {
    const [rec] = parseCatalogPage(demoSrc, htmlRes(cardWithDesc(negText), demoSrc.url), { baseRecord });
    const n = normalizeProduct(rec, 0, null);
    assert.equal(n._classify.isResidential, false, negText);
    assert.equal(n._classify.hasCnOpt, false, negText);
    // Only the last text describes the route; denying a residential IP does not.
    assert.equal(n._classify.ipTier.label, negText === "无大陆优化" ? "国际纯落地" : "机房VPS", negText);
  }
  const [ret9929] = parseCatalogPage(demoSrc, htmlRes(cardWithDesc("三网回程9929"), demoSrc.url), { baseRecord });
  const normRet9929 = normalizeProduct(ret9929, 0, null);
  assert.equal(normRet9929._classify.routeProfile.headline, "三网精品优化");
  assert.deepEqual(normRet9929._classify.routeProfile.chips.map((c) => c.label), ["电·9929", "联·9929", "移·9929"]);

  const [out9929] = parseCatalogPage(demoSrc, htmlRes(cardWithDesc("三网去程9929，回程走普通国际线路"), demoSrc.url), { baseRecord });
  const normOut9929 = normalizeProduct(out9929, 0, null);
  assert.equal(normOut9929._classify.hasCnOpt, false);
  assert.equal(normOut9929._classify.ipTier.label, "国际纯落地");

  // V.PS normalizes Estonia -> 爱沙尼亚
  const vpsSrc = { id: "catalog-vps", providerId: "vps", provider: "V.PS", catalogFormat: "vps", url: "https://v.ps/products/cloud-kvm-vps/" };
  const vpsHtml = `<h1>Cloud KVM VPS</h1><div><a href="/locations/tallinn/" title="Tallinn VPS"><img src="/flags/ee.svg" alt="Estonia">Tallinn<span>TLL</span></a><div><a href="https://vps.hosting/?cmd=cart&amp;action=add&amp;id=122"><span>TLL Starter</span><ul><li>2 CPU cores</li><li>1 GB memory</li><li>20 GB NVMe</li><li>1 TB transfer</li></ul><span><span><span class="font-mono">€5.95</span><span class="text-mute">/mo</span></span></span></a></div></div>`;
  const [tll] = parseMarketingCatalog(vpsSrc, htmlRes(vpsHtml, vpsSrc.url), { baseRecord });
  assert.equal(tll.region, "爱沙尼亚");

  // JDIDC excludes China Mainland domestic groups/cities (济南/九江/沈阳/鞍山/海口/十堰/宁波) while retaining overseas VPS
  const jdidcSrc = { id: "catalog-jdidc", providerId: "jdidc", provider: "JDIDC", url: "https://www.jdidc.cn/api/common/prolist-proxy.php", website: "https://www.jdidc.cn/" };
  const jdidcPayload = {
    data: {
      fgs: [
        { name: "国内云", group: [{ name: "山东济南", products: [{ id: 1369, name: "济南移动云主机", type: "cloud", product_price: 50, billingcycle: "monthly", stock_control: 1, qty: 2, description: "<li>核心：2核</li>" }] }] },
        { name: "KD · 三方资源", group: [{ name: "华东2 九江电信", products: [{ id: 2001, name: "九江电信(通用型 g6)", type: "cloud", product_price: 40, billingcycle: "monthly", stock_control: 1, qty: 5, description: "<li>核心：2核</li>" }] }] },
        { name: "大陆 · 单线流量云", group: [{ name: "华中十堰云", products: [{ id: 2002, name: "十堰电信大带宽 4H4G", type: "cloud", product_price: 45, billingcycle: "monthly", stock_control: 1, qty: 3, description: "<li>核心：4核</li>" }] }] },
        {
          name: "活动区域",
          group: [
            {
              name: "活动区域",
              products: [
                { id: 2003, name: "宁波电信 - 年付活动款1", type: "cloud", product_price: 99, billingcycle: "annually", stock_control: 1, qty: 2, description: "<li>核心：2核</li>" },
                { id: 2004, name: "香港高防区 - 年付活动款", type: "cloud", product_price: 199, billingcycle: "annually", stock_control: 1, qty: 2, description: "<li>核心：2核</li><li>路线：CN2大陆优化</li>" }
              ]
            },
            {
              name: "特惠节点",
              products: [
                { id: 2005, name: "沈阳电信(通用型 ga)", type: "cloud", product_price: 42, billingcycle: "monthly", stock_control: 1, qty: 2, description: "<li>核心：2核</li>" },
                { id: 2006, name: "海口电信(通用型 g7)", type: "cloud", product_price: 42, billingcycle: "monthly", stock_control: 1, qty: 2, description: "<li>核心：2核</li>" }
              ]
            }
          ]
        }
      ]
    }
  };
  const jdidcRows = parseJdidcApi(jdidcSrc, htmlRes(JSON.stringify(jdidcPayload), jdidcSrc.url), { baseRecord });
  assert.deepEqual(jdidcRows.map((r) => ({ id: r.id, region: r.region })), [
    { id: "catalog-jdidc:plan:2004", region: "香港" }
  ]);

  // Paired regression: overseas group containing "大陆优化" (e.g. "香港 CN2 大陆优化") must NOT be dropped as domestic
  const mkPair = (fgName, groupName) =>
    parseJdidcApi(
      jdidcSrc,
      htmlRes(
        JSON.stringify({
          data: {
            fgs: [
              {
                name: fgName,
                group: [
                  {
                    name: groupName,
                    products: [
                      {
                        id: 3001,
                        name: "香港 2H2G",
                        type: "cloud",
                        product_price: 29,
                        billingcycle: "monthly",
                        stock_control: 1,
                        qty: 5,
                        description: "<li>核心：2核</li>"
                      }
                    ]
                  }
                ]
              }
            ]
          }
        }),
        jdidcSrc.url
      ),
      { baseRecord }
    );
  assert.equal(mkPair("香港 · 经典云", "香港 CN2").length, 1);
  assert.equal(mkPair("香港 · 大陆优化", "香港 CN2 大陆优化").length, 1);
  assert.equal(mkPair("香港 · 大陆优化", "香港 CN2 大陆优化")[0].region, "香港");
});

test("Round 2 P1 end-to-end collector -> v1 & v2 CompactSnapshot parity: Zgo LA negation, outbound IIJ, single-carrier 9929, residential negations, genuine UK Starter card, and Terabix Milan CPU codename", () => {
  const generatedAt = "2026-11-29T10:00:00.000Z";
  const enrichForPayload = (rec) => ({
    adapter: "public_catalog",
    fetchedAt: generatedAt,
    evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-official", rank: 2 },
    riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }],
    ...rec
  });

  // 1. ZgoCloud LA Optimised series card with explicit "No direct route to mainland China"
  const zgoLaUrl = "https://clients.zgovps.com/index.php?/cart/los-angeles-amd-optimised-vps/";
  const zgoLaSrc = { id: "catalog-zgovps", providerId: "zgovps", provider: "ZgoCloud", catalogFormat: "zgovps", url: zgoLaUrl };
  const zgoLaNegHtml = `<a href="${zgoLaUrl}">Los Angeles AMD Optimised VPS</a><form method="post"><strong class="mb-3">Starter</strong><p>1 Core AMD EPYC 7002 Series<br>1 GB DDR4 RAM<br>10G NVMe SSD<br>International BGP; No direct route to mainland China<br>500G/Month/200Mbps</p><input type="hidden" name="id" value="199"><select name="cycle"><option value="a">$36.00 USD Annually</option></select><button type="submit">Continue</button></form>`;
  const [zgoLaNeg] = parseAdditionalCatalog(zgoLaSrc, htmlRes(zgoLaNegHtml, zgoLaUrl), { baseRecord });

  // 2. Outbound-only IIJ ("三网去程 IIJ，回程走普通国际线路")
  const genericSrc = { id: "catalog-demo", providerId: "demo", provider: "Demo", url: "https://demo.example/store/vps" };
  const card = (title, extraLi, slug = "starter") =>
    `<div class="product"><h3>${title}</h3><span class="price">$9.90</span><span class="price-cycle">Monthly</span><ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li><li>1 Gbps</li><li>${extraLi}</li></ul><a href="/store/vps/${slug}">Order</a></div>`;
  const [outboundIij] = parseCatalogPage(genericSrc, htmlRes(card("JP Standard", "三网去程 IIJ，回程走普通国际线路", "jp-std"), genericSrc.url), { baseRecord });

  // 3. Single-carrier attributed 9929 ("电信回程9929")
  const [ct9929] = parseCatalogPage(genericSrc, htmlRes(card("US CT 9929", "电信回程9929", "us-ct9929"), genericSrc.url), { baseRecord });

  // 4. Negated residential claims ("不提供家宽", "没有住宅 IP")
  const [noHome1] = parseCatalogPage(genericSrc, htmlRes(card("US Plain A", "不提供家宽", "plain-a"), genericSrc.url), { baseRecord });
  const [noHome2] = parseCatalogPage(genericSrc, htmlRes(card("US Plain B", "没有住宅 IP", "plain-b"), genericSrc.url), { baseRecord });

  // 5. Newly scraped genuine UK card ("Starter" with body "Datacenter: London, United Kingdom")
  const [ukStarter] = parseCatalogPage(genericSrc, htmlRes(card("Starter", "Datacenter: London, United Kingdom", "starter"), genericSrc.url), { baseRecord });

  // 6. Newly scraped Terabix CVM-4GB-Milan card (AMD EPYC Milan CPU codename, no datacenter)
  const terabixSrc = { id: "catalog-terabix", providerId: "terabix", provider: "Terabix", url: "https://clients.terabix.net/index.php/store/cloud-vm-standard" };
  const terabixHtml = `<div class="product"><h3>CVM-4GB-Milan</h3><span class="price">$6.00</span><span class="price-cycle">Monthly</span><ul><li>2 vCPU (AMD EPYC Milan)</li><li>4 GB DDR4 Memory</li><li>30 GB NVMe Gen4 (RAID-1)</li></ul><a href="/index.php/store/cloud-vm-standard/cvm-4gb-milan">Order</a></div>`;
  const [terabixMilan] = parseCatalogPage(terabixSrc, htmlRes(terabixHtml, terabixSrc.url), { baseRecord });

  const products = [zgoLaNeg, outboundIij, ct9929, noHome1, noHome2, ukStarter, terabixMilan].map(enrichForPayload);
  const payload = {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 3,
    summary: { total: products.length, available: products.length, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products
  };
  const v1Sha256 = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const snapshotId = formatSnapshotId(generatedAt, v1Sha256);
  const { snapshot } = projectToCompact(payload, { v1Sha256, snapshotId });
  const compactJson = JSON.stringify(snapshot);
  assert.equal(assertLosslessParity(payload, compactJson), true);

  const decoded = decodeCompactSnapshot(JSON.parse(compactJson));
  for (const list of [payload.products, decoded.products]) {
    const [nZgo, nOutIij, nCt9929, nNoHome1, nNoHome2, nUk, nTerabix] = list.map((p, i) => normalizeProduct(p, i, null));

    assert.equal(nZgo._classify.hasCnOpt, false);
    assert.equal(nZgo._classify.ipTier.label, "国际纯落地");
    assert.equal(nZgo._classify.routeProfile.netCount, 0);

    assert.equal(nOutIij._classify.hasCnOpt, false);
    assert.equal(nOutIij._classify.ipTier.label, "国际纯落地");

    assert.equal(nCt9929._classify.routeProfile.netCount, 1);
    assert.deepEqual(nCt9929._classify.routeProfile.chips.map((c) => c.label), ["电·9929"]);

    assert.equal(nNoHome1._classify.isResidential, false);
    assert.equal(nNoHome1._classify.ipTier.label, "机房VPS");
    assert.equal(nNoHome2._classify.isResidential, false);
    assert.equal(nNoHome2._classify.ipTier.label, "机房VPS");

    assert.deepEqual(nUk._regions, ["英国 · 伦敦"]);
    assert.equal(nUk._location.code, "GB");
    assert.equal(nUk._location.primary, "伦敦");
    assert.equal(nUk._location.isPending, false);

    assert.deepEqual(nTerabix._regions, []);
    assert.equal(nTerabix._location.code, "--");
    assert.equal(nTerabix._location.primary, "待核验");
    assert.deepEqual(nTerabix._macroRegions, []);
  }
});

test("Round 3 P1 end-to-end collector -> v1 & v2 parity: HaloCloud/FXTRANSIT per-item negation, Zgo outbound IIJ, Nube /en-us locale path with London card, and Native IP title with 非原生 IP body", () => {
  const generatedAt = "2026-11-29T10:00:00.000Z";
  const enrich = (rec) => ({
    adapter: "public_catalog",
    fetchedAt: generatedAt,
    evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-official", rank: 2 },
    riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }],
    ...rec
  });

  // 1. HaloCloud DE Premium - Lite with explicit per-plan "No direct route to mainland China"
  const haloSrc = { id: "catalog-halocloud", providerId: "halocloud", provider: "HaloCloud", url: "https://my.halocloud.net/index.php?rp=%2Fstore" };
  const haloPayload = {
    result: "success",
    data: {
      types: [{ id: 2, name: "VPS" }],
      regions: [{ id: 1, name: "Germany" }],
      nodes: [{ id: 1, name: "DE Premium", description: "China 9929 optimized route", region_id: 1, supported_types_array: [2], product_group_id: 8 }]
    },
    packages: [{ id: 54, name: "DE Premium - Lite", groupId: 8, description: "CPU 1 Core\nMemory 1024 MB\nDisk 10 GB\nBandwidth Shared 1 Gbps\nNo direct route to mainland China", pricing: { monthly: "5.50" }, stockcontrol: false, qty: 0 }]
  };
  const haloHtml = `<script>window.__HcPurchaseAppData = {currencyPrefix: "$"};</script><script>window.__SimplifiedCartPayload = ${JSON.stringify(haloPayload)};</script>`;
  const [haloNeg] = parseHaloCloudCatalog(haloSrc, htmlRes(haloHtml, haloSrc.url), { baseRecord });

  // 2. FXTRANSIT AXIS - Nano with explicit "No direct route to mainland China"
  const fxSrc = { id: "catalog-fxtransit", providerId: "fxtransit", provider: "FXTRANSIT", catalogFormat: "100tb", url: "https://fxtransit.io/api/v1/services/products", website: "https://fxtransit.io/store" };
  const fxJson = JSON.stringify({
    data: {
      list: [{
        id: "axis-neg",
        name: "AXIS - Nano",
        service_type: "compute",
        is_active: true,
        is_hidden: false,
        available: true,
        stock: 5,
        price: 12,
        currency: "USD",
        billing_cycle: "monthly",
        specs: { cpu: 1, memory: 1024, disk: 20, bandwidth: 1000, traffic: 1024, ip_count: 1 },
        regions: ["cn-hkg"],
        description: "<p>China Access: CN2/9929/CMI; No direct route to mainland China</p>"
      }]
    }
  });
  const [fxNeg] = parseCatalogApi(fxSrc, htmlRes(fxJson, fxSrc.url), { baseRecord });

  // 3. ZgoCloud HK card with "三网去程 IIJ，回程走普通国际线路"
  const zgoHkUrl = "https://clients.zgovps.com/index.php?/cart/hongkong-amd-vps/";
  const zgoHkSrc = { id: "catalog-zgovps", providerId: "zgovps", provider: "ZgoCloud", catalogFormat: "zgovps", url: zgoHkUrl };
  const zgoOutIijHtml = `<form method="post"><strong class="mb-3">Starter</strong><p>1 Core AMD EPYC 7002 Series<br>1 GB DDR4 RAM<br>10G NVMe SSD<br>三网去程 IIJ，回程走普通国际线路<br>500G/Month/100Mbps</p><input type="hidden" name="id" value="118"><select name="cycle"><option value="q">$18.00 USD Quarterly</option></select><button type="submit">Continue</button></form>`;
  const [zgoOutIij] = parseAdditionalCatalog(zgoHkSrc, htmlRes(zgoOutIijHtml, zgoHkUrl), { baseRecord });

  // 4. Nube /en-us locale path with "Starter" card explicitly stating "Datacenter: London, United Kingdom"
  const nubeSrc = { id: "catalog-nube", providerId: "nube", provider: "Nube", url: "https://nube.sh/en-us" };
  const nubeHtml = `<div class="product"><h3>Starter</h3><span class="price">$4.00</span><span class="price-cycle">Monthly</span><ul><li>1 vCPU</li><li>2 GB RAM</li><li>20 GB NVMe</li><li>Datacenter: London, United Kingdom</li></ul><a href="https://nube.sh/en-us/order/starter">Order</a></div>`;
  const [nubeUk] = parseCatalogPage(nubeSrc, htmlRes(nubeHtml, "https://nube.sh/en-us"), { baseRecord });

  // 5. Generic card titled "US Native IP VPS" with body stating "非原生 IP"
  const demoSrc = { id: "catalog-demo", providerId: "demo", provider: "Demo", url: "https://demo.example/store/us" };
  const nonNativeHtml = `<div class="product"><h3>US Native IP VPS</h3><span class="price">$8.00</span><span class="price-cycle">Monthly</span><ul><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB SSD</li><li>非原生 IP</li></ul><a href="/store/us/p1">Order</a></div>`;
  const [nonNativeRec] = parseCatalogPage(demoSrc, htmlRes(nonNativeHtml, demoSrc.url), { baseRecord });

  const products = [haloNeg, fxNeg, zgoOutIij, nubeUk, nonNativeRec].map(enrich);
  const payload = {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 4,
    summary: { total: products.length, available: products.length, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products
  };
  const sha = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const { snapshot } = projectToCompact(payload, { v1Sha256: sha, snapshotId: formatSnapshotId(generatedAt, sha) });
  const compactJson = JSON.stringify(snapshot);
  assert.equal(assertLosslessParity(payload, compactJson), true);

  const decoded = decodeCompactSnapshot(JSON.parse(compactJson));
  for (const list of [payload.products, decoded.products]) {
    const [nHalo, nFx, nZgo, nNube, nNonNative] = list.map((p, i) => normalizeProduct(p, i, null));
    assert.equal(nHalo._classify.hasCnOpt, false);
    assert.equal(nHalo._classify.ipTier.label, "国际纯落地");
    assert.equal(nFx._classify.hasCnOpt, false);
    assert.equal(nFx._classify.ipTier.label, "国际纯落地");
    assert.equal(nZgo._classify.hasCnOpt, false);
    assert.equal(nZgo._classify.ipTier.label, "国际纯落地");
    assert.deepEqual(nNube._regions, ["英国 · 伦敦"]);
    assert.equal(nNube._location.code, "GB");
    assert.equal(nNube._location.primary, "伦敦");
    assert.equal(nNonNative._classify.isNativeIp, false);
    assert.equal(nNonNative._classify.ipTier.label, "机房VPS");
  }
});

test("Round 4 P1 end-to-end collector -> v1 & v2 parity: V.PS 三网回程 NTT, CN2 GIA title + ordinary return body, 回程走 carrier attribution, Zgo/NodeMach 非原生 IP retention, and explicit London city over /store/newcastle path", () => {
  const generatedAt = "2026-11-29T10:00:00.000Z";
  const enrich = (rec) => ({
    adapter: "public_catalog",
    fetchedAt: generatedAt,
    evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-official", rank: 2 },
    riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }],
    ...rec
  });

  // 1. VMRack "Low Stock bms.*" excluded at scrape time too
  const vmrackSrc = { id: "catalog-vmrack", providerId: "vmrack", provider: "VMRack", url: "https://www.vmrack.net/pricing" };
  const vmrackHtml = `<div class="product"><h3>Low Stock bms.i1g.2xlarge</h3><span class="price">$919.00</span><span class="price-cycle">/mo</span><ul><li>16 Cores</li><li>64GB DDR4</li><li>3.2TB NVMe</li></ul></div>`;
  assert.deepEqual(parseCatalogPage(vmrackSrc, htmlRes(vmrackHtml, vmrackSrc.url), { baseRecord }), []);

  // 2. V.PS KIX Starter with "三网回程 NTT" in card specs
  const vpsSrc = { id: "catalog-vps", providerId: "vps", provider: "V.PS", catalogFormat: "vps", url: "https://v.ps/products/cloud-kvm-vps/" };
  const vpsKixHtml = `<h1>Cloud KVM VPS</h1><div><a href="/locations/osaka/" title="Osaka VPS"><img src="/flags/jp.svg" alt="Japan">Osaka<span>KIX</span></a><div><a href="https://vps.hosting/?cmd=cart&amp;action=add&amp;id=188"><span>KIX Starter</span><ul><li>2 CPU cores</li><li>1 GB memory</li><li>20 GB NVMe</li><li>1 TB transfer</li><li>三网回程 NTT</li></ul><span><span><span class="font-mono">€5.95</span><span class="text-mute">/mo</span></span></span></a></div></div>`;
  const [vpsKixNtt] = parseMarketingCatalog(vpsSrc, htmlRes(vpsKixHtml, vpsSrc.url), { baseRecord });

  // 3. Generic card titled "CN2 GIA VPS" with body "回程走普通国际线路"
  const demoSrc = { id: "catalog-demo", providerId: "demo", provider: "Demo", url: "https://demo.example/store/us" };
  const card = (title, li, slug) =>
    `<div class="product"><h3>${title}</h3><span class="price">$9.90</span><span class="price-cycle">Monthly</span><ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li><li>1 Gbps</li><li>${li}</li></ul><a href="/store/us/${slug}">Order</a></div>`;
  const [titleGiaBodyIntl] = parseCatalogPage(demoSrc, htmlRes(card("CN2 GIA VPS", "回程走普通国际线路", "gia-intl"), demoSrc.url), { baseRecord });

  // 4. "电信回程走 9929" and "移动回程走 CN2 GIA" preserve carrier attribution
  const [ctWalk9929] = parseCatalogPage(demoSrc, htmlRes(card("US Custom A", "电信回程走 9929", "ct-9929"), demoSrc.url), { baseRecord });
  const [cmWalkGia] = parseCatalogPage(demoSrc, htmlRes(card("US Custom B", "移动回程走 CN2 GIA", "cm-gia"), demoSrc.url), { baseRecord });

  // 5. ZgoCloud & NodeMach preserve "非原生 IP"
  const zgoUrl = "https://clients.zgovps.com/index.php?/cart/los-angeles-amd-vps/";
  const zgoSrc = { id: "catalog-zgovps", providerId: "zgovps", provider: "ZgoCloud", catalogFormat: "zgovps", url: zgoUrl };
  const zgoNonNativeHtml = `<form method="post"><strong class="mb-3">Native IP VPS</strong><p>1 Core AMD EPYC 7002 Series<br>1 GB DDR4 RAM<br>10G NVMe SSD<br>无大陆优化，非原生 IP<br>500G/Month/200Mbps</p><input type="hidden" name="id" value="205"><select name="cycle"><option value="a">$25.00 USD Annually</option></select><button type="submit">Continue</button></form>`;
  const [zgoNonNative] = parseAdditionalCatalog(zgoSrc, htmlRes(zgoNonNativeHtml, zgoUrl), { baseRecord });

  const nmSrc = { id: "catalog-vircs", providerId: "vircs", provider: "VIRCS", catalogFormat: "nodemach", url: "https://nodemach.com/products" };
  const nmPayload = { props: { data: { data: [{ id: 101, name: "US Native Special", type: "premium", in_stock: true, payable: true, display: 9.9, description: [{ key: "CPU", value: "1 vCPU" }, { key: "内存", value: "2 GB" }, { key: "硬盘", value: "20 GB" }, { key: "IP", value: "非原生 IP" }] }] } } };
  const nmHtml = `<script data-page="app" type="application/json">${JSON.stringify(nmPayload)}</script>`;
  const [nmNonNative] = parseNodeMach(nmSrc, htmlRes(nmHtml, nmSrc.url), { baseRecord });

  // 6. Explicit card city "Datacenter: London, United Kingdom" wins even under "/en-us/store/newcastle"
  const nubeNewcastleUrl = "https://nube.sh/en-us/store/newcastle";
  const nubeSrc = { id: "catalog-nube", providerId: "nube", provider: "Nube", url: nubeNewcastleUrl };
  const nubeHtml = `<div class="product"><h3>Starter</h3><span class="price">$4.00</span><span class="price-cycle">Monthly</span><ul><li>1 vCPU</li><li>2 GB RAM</li><li>20 GB NVMe</li><li>Datacenter: London, United Kingdom</li></ul><a href="https://nube.sh/en-us/store/newcastle/starter">Order</a></div>`;
  const [nubeLondon] = parseCatalogPage(nubeSrc, htmlRes(nubeHtml, nubeNewcastleUrl), { baseRecord });

  const products = [vpsKixNtt, titleGiaBodyIntl, ctWalk9929, cmWalkGia, zgoNonNative, nmNonNative, nubeLondon].map(enrich);
  const payload = {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 5,
    summary: { total: products.length, available: products.length, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products
  };
  const sha = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const { snapshot } = projectToCompact(payload, { v1Sha256: sha, snapshotId: formatSnapshotId(generatedAt, sha) });
  const compactJson = JSON.stringify(snapshot);
  assert.equal(assertLosslessParity(payload, compactJson), true);

  const decoded = decodeCompactSnapshot(JSON.parse(compactJson));
  for (const list of [payload.products, decoded.products]) {
    const [nKix, nTitleGia, nCtWalk, nCmWalk, nZgoNN, nNmNN, nLondon] = list.map((p, i) => normalizeProduct(p, i, null));

    assert.equal(nKix._classify.hasCnOpt, false);
    assert.equal(nKix._classify.ipTier.label, "国际纯落地");
    assert.equal(matchesRoute(nKix, "iij_sb"), false);

    assert.equal(nTitleGia._classify.hasCnOpt, false);
    assert.equal(nTitleGia._classify.ipTier.label, "国际纯落地");
    assert.equal(matchesRoute(nTitleGia, "cn2"), false);

    assert.equal(nCtWalk._classify.routeProfile.netCount, 1);
    assert.deepEqual(nCtWalk._classify.routeProfile.chips.map((c) => c.label), ["电·9929"]);
    assert.equal(nCmWalk._classify.routeProfile.netCount, 1);
    assert.deepEqual(nCmWalk._classify.routeProfile.chips.map((c) => c.label), ["移·CN2 GIA"]);

    assert.equal(nZgoNN._classify.isNativeIp, false);
    assert.equal(nZgoNN._classify.ipTier.label, "国际纯落地");
    assert.equal(nNmNN._classify.isNativeIp, false);
    assert.equal(nNmNN._classify.ipTier.label, "回国优化");

    assert.equal(nLondon._location.code, "GB");
    assert.equal(nLondon._location.primary, "伦敦");
  }
});

test("radar-events and telegram-broadcaster reject new and legacy China Mainland domestic events while preserving overseas events", () => {
  const prevAt = "2026-12-07T07:40:00.000Z";
  const currAt = "2026-12-07T08:00:00.000Z";
  const makeRec = (overrides) => ({
    sourceId: "catalog-jdidc",
    providerId: "jdidc",
    provider: "JDIDC",
    adapter: "public_catalog",
    sourceUrl: "https://www.jdidc.cn/api/common/prolist-proxy.php",
    orderUrl: "https://www.jdidc.cn/user/product-config.php?id=10",
    evidenceLevel: { value: "stock-count", label: "精确库存", className: "is-exact", rank: 1 },
    price: "CNY 40/月",
    priceValue: 40,
    currency: "CNY",
    status: "available",
    stockCount: 5,
    ...overrides
  });

  const previous = {
    schemaVersion: 1,
    generatedAt: prevAt,
    eventTracking: { startedAt: "2026-12-01T00:00:00.000Z", retentionDays: 7, limit: 300 },
    events: [
      {
        id: `${prevAt}|price|catalog-jdidc:plan:dom-jj`,
        at: prevAt,
        type: "price",
        productId: "catalog-jdidc:plan:dom-jj",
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
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=10"
      },
      {
        id: `${prevAt}|restock|catalog-jdidc:plan:dom-sy`,
        at: prevAt,
        type: "restock",
        productId: "catalog-jdidc:plan:dom-sy",
        providerId: "jdidc",
        provider: "JDIDC",
        name: "十堰电信大带宽 4H4G",
        region: "中国内地",
        price: "CNY 45/月",
        priceValue: 45,
        currency: "CNY",
        stockCount: 3,
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=11"
      },
      {
        id: `${prevAt}|restock|catalog-leikwanhost:plan:delta`,
        at: prevAt,
        type: "restock",
        productId: "catalog-leikwanhost:plan:delta",
        providerId: "leikwanhost",
        provider: "LeiKwanHost",
        name: "Delta (Traffic)",
        region: null,
        price: "HK$533.00 Monthly",
        priceValue: 533,
        currency: "HKD",
        stockCount: 2,
        orderUrl: "https://buy.leikwanhost.com/index.php?rp=/store/shanghai-vps/delta-traffic"
      },
      {
        id: `${prevAt}|restock|catalog-jdidc:plan:delisted-i9`,
        at: prevAt,
        type: "restock",
        productId: "catalog-jdidc:plan:delisted-i9",
        providerId: "jdidc",
        provider: "JDIDC",
        name: "I9高频云 8H16G",
        region: null,
        price: "CNY 235/月",
        priceValue: 235,
        currency: "CNY",
        stockCount: 2,
        orderUrl: "https://www.jdidc.cn/user/product-config.php?id=9999"
      },
      {
        id: `${prevAt}|restock|catalog-webhorizon:plan:sg`,
        at: prevAt,
        type: "restock",
        productId: "catalog-webhorizon:plan:sg",
        providerId: "webhorizon",
        provider: "WebHorizon",
        name: "Ryzen-KVM-1GB (Singapore)",
        region: "新加坡",
        price: "USD 5/月",
        priceValue: 5,
        currency: "USD",
        stockCount: 4,
        orderUrl: "https://my.webhorizon.net/order/sg"
      }
    ],
    products: [
      makeRec({ id: "catalog-jdidc:plan:dom-hk2", name: "海口电信(通用型 g7)", region: null, status: "unavailable", stockCount: 0, fetchedAt: prevAt }),
      makeRec({ id: "catalog-jdidc:plan:delisted-i9", name: "I9高频云 8H16G", region: "中国内地", note: "大陆 · 单线经典云 · i9高频云", status: "available", stockCount: 2, fetchedAt: prevAt }),
      makeRec({ id: "catalog-jdidc:plan:overseas-hk", name: "香港轻量云 2H2G", region: "香港", status: "unavailable", stockCount: 0, fetchedAt: prevAt })
    ]
  };

  const current = {
    schemaVersion: 1,
    generatedAt: currAt,
    products: [
      makeRec({ id: "catalog-jdidc:plan:dom-hk2", name: "海口电信(通用型 g7)", region: null, status: "available", stockCount: 4, fetchedAt: currAt }),
      makeRec({ id: "catalog-jdidc:plan:overseas-hk", name: "香港轻量云 2H2G", region: "香港", status: "available", stockCount: 4, fetchedAt: currAt })
    ]
  };

  const tracked = trackEvents(previous, current);
  assert.deepEqual(
    tracked.events.map((e) => e.productId),
    ["catalog-jdidc:plan:overseas-hk", "catalog-webhorizon:plan:sg"]
  );

  const tgSelected = selectHighSignalEvents([
    ...previous.events.filter((e) => e.productId !== "catalog-jdidc:plan:delisted-i9"),
    {
      id: `${currAt}|price|catalog-jdidc:plan:dom-as`,
      at: currAt,
      type: "price",
      productId: "catalog-jdidc:plan:dom-as",
      providerId: "jdidc",
      provider: "JDIDC",
      name: "鞍山电信(峰驰型 pa)",
      region: null,
      price: "CNY 34/月",
      priceValue: 34,
      previousPrice: "CNY 40/月",
      previousPriceValue: 40,
      currency: "CNY",
      stockCount: 5,
      orderUrl: "https://www.jdidc.cn/user/product-config.php?id=12"
    }
  ]);
  assert.deepEqual(
    tgSelected.map((e) => e.productId),
    ["catalog-webhorizon:plan:sg"]
  );

  const brief = buildDailyCommunityBrief(
    {
      generatedAt: currAt,
      products: current.products,
      events: tracked.events
    },
    { nowMs: Date.parse(currAt) }
  );
  assert.equal(brief.includes("Delta (Traffic)"), false);
  assert.equal(brief.includes("I9高频云"), false);
  assert.equal(brief.includes("十堰电信"), false);
  assert.equal(brief.includes("九江电信"), false);
});
