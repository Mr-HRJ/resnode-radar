import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { parseCatalogPage, cleanPublicUrl, catalogUrlAllowed, canonicalCatalogPageKey, discoverCatalogLinks } from "./adapters/catalog-pages.mjs";
import { monitorPublicCatalog, parseUsvps24 } from "./adapters/public-catalog.mjs";
import { parseCatalogApi, parseJdidcApi, parseNodeMach, parseBlossomHostApi, parseHkcloudxOrder, parsePqsOrderform } from "./adapters/catalog-api.mjs";
import { parseLagomProductList } from "../apps/collector/src/adapters/lagom-product-list.js";
import { monitorPanstarCatalog } from "../apps/collector/src/adapters/panstar-catalog.js";
import { createSafeDnsLookup, validateSafeFetchDestination, validateSafeFetchUrl } from "../apps/collector/src/transport/safe-fetch.js";
import { providers } from "../providers.js";
import { providerHealth, isTrustedProviderUrl } from "@resnode-radar/contracts";
import { enrichProductSignals } from "@resnode-radar/collector";
import { fetchHttp2 } from "../apps/collector/src/transport/http2-client.js";
import { priceQuote, comparePrices } from "../pricing.js";
const source = { id: "vendor", providerId: "vendor", provider: "Vendor", url: "https://vendor.example/store/vps", adapter: "public_catalog" };
const baseRecord = (s, r, x) => ({ sourceId: s.id, provider: s.provider, sourceUrl: s.url, ...x });
const htmlResult = (html, extra = {}) => ({ html, ok: true, statusCode: 200, finalUrl: source.url, headers: {}, ...extra });
const parse = (html, options = {}) => parseCatalogPage({ ...source, ...options }, htmlResult(html), { baseRecord });
const card = (stock = '3 Available', link = '/cart.php?a=add&pid=4') => `<div class="package"><h3 class="package-title">Tokyo KVM</h3><div class="package-box"><span class="price-discount">$100.00</span><span class="price">$12.00</span><span class="price-cycle">Monthly</span><ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li><li>1 Gbps</li></ul><p>${stock}</p>${link ? `<a href="${link}">Order now</a>` : ''}</div></div>`;

test("catalog parser preserves plan title, current price and exact stock", () => {
  const [p] = parse(card());
  assert.equal(p.name, "Tokyo KVM"); assert.equal(p.priceValue, 12); assert.equal(p.status, "available"); assert.equal(p.stockCount, 3); assert.equal(p.region, "日本"); assert.match(p.hardware, /4 GB RAM/);
});
test("DigitalFyre-style SKU cards retain labeled storage and a specific order entry", () => {
  const html = '<div class="package"><h3 class="package-title">NANO N1</h3><div class="price">$3.00</div><div class="price-cycle">Monthly</div><ul><li>CPU Cores: 1</li><li>Ram: 512 MB</li><li>Storage: 10 GB</li><li>IPv4: 1</li><li>IPv6: /64</li><li>Bandwidth: 1 TB</li></ul><a href="/store/vps/nano-n1">Order Now</a></div>';
  const [row] = parse(html, { currency: "USD" });
  assert.equal(row.name, "NANO N1");
  assert.equal(row.hardware, "CPU Cores: 1 / Ram: 512 MB / Storage: 10 GB");
  assert.equal(row.priceValue, 3);
  assert.equal(priceQuote(row).monthly, 3);
  assert.equal(row.status, "available");
  assert.equal(row.stockCount, null);
  assert.equal(row.orderUrl, "https://vendor.example/store/vps/nano-n1");
});
test("FAQ prose with example prices and hardware is not a product", () => {
  const faq = '<section><h2>Questions worth answering.</h2><div class="seo-faq"><details><summary>What does the entry plan cost?</summary><p>It starts at $19. ISP-XS includes 2 vCPU and 2 GB RAM.</p></details></div></section>';
  assert.deepEqual(parse(faq), []);
  assert.equal(parse(card() + faq).length, 1);
});
test("hash-routed purchase links survive without turning navigation anchors into plans or inventing stock", () => {
  const html = card('No inventory published', '/#/buy/isp-xs');
  const [plan] = parse(html);
  assert.equal(plan.orderUrl, 'https://vendor.example/#/buy/isp-xs');
  assert.equal(plan.status, 'unknown');
  assert.equal(plan.stockCount, null);
  const otherPage = parseCatalogPage(source, htmlResult(html, { finalUrl: 'https://vendor.example/region/vps' }), { baseRecord })[0];
  assert.equal(plan.id, otherPage.id);
  assert.notEqual(plan.id, parse(html.replace('isp-xs', 'isp-s'))[0].id);
  assert.equal(parse(card('No inventory published', '#/buy/isp-xs'))[0].orderUrl, `${source.url}#/buy/isp-xs`);
  assert.equal(parse(card('No inventory published', '#pricing'))[0].orderUrl, null);
  assert.equal(cleanPublicUrl('/#/buy/isp-xs', source.url), 'https://vendor.example/');
  assert.deepEqual(discoverCatalogLinks('<a href="/#/buy/isp-xs">Order VPS</a>', source.url, source), []);
});
test("configured pricing selectors preserve terms before the price and the published VAT note", () => {
  const html = card('No inventory published', null).replace('<span class="price-discount">$100.00</span><span class="price">$12.00</span><span class="price-cycle">Monthly</span>', '<span class="contract">12 months contract period, from monthly</span><span data-test="price">€8.26</span><span>€9.50</span><span class="vat">(incl. 19% VAT)</span>');
  const [plan] = parse(html, { priceSelector: '[data-test="price"]', cycleSelector: '.contract', priceNoteSelector: '.vat', currency: 'EUR' });
  assert.equal(plan.priceValue, 8.26);
  assert.equal(plan.raw.billingCycle, '12 months contract period, from monthly');
  assert.equal(priceQuote(plan).months, 1);
  assert.equal(priceQuote(plan).baseOnly, true);
  assert.match(plan.note, /19% VAT/);
});
test("Chinese zero inventory wins over an order button and sold-out cards survive missing links", () => {
  assert.equal(parse(card('0 可用'))[0].status, "unavailable");
  const [sold] = parse(card('Sold Out', null)); assert.equal(sold.status, "unavailable"); assert.equal(sold.stockCount, 0);
});
test("shared marketing order entries preserve distinct plans without implying stock", () => {
  const first = card('No inventory published', '/order/vps/');
  const second = first.replace('Tokyo KVM', 'Osaka KVM').replace('$12.00', '$24.00');
  const plans = parse(first + second, { sharedOrderEntry: true });
  assert.equal(plans.length, 2);
  assert.notEqual(plans[0].id, plans[1].id);
  assert.ok(plans.every((p) => p.status === 'unknown' && p.stockCount === null));
  assert.equal(parse(first.replace('$12.00', '$13.00'), { sharedOrderEntry: true })[0].id, plans[0].id);
  assert.equal(parse(card('0 Available', '/order/vps/'), { sharedOrderEntry: true })[0].status, 'unavailable');
});
test("opt-in WHMCS catalog queries preserve route identity, exclusions and discovery scope", () => {
  const html = '<a href="/store/sjc-premium">VPS</a><a href="/index.php?rp=/store/sjc-premium">VPS</a><a href="/store/server-hardwares">Hardware</a><a href="/store/sjc-premium/plan">Order</a><a href="https://foreign.example/store/vps">Other</a>';
  const links = discoverCatalogLinks(html, source.url, { ...source, catalogRoute: 'whmcs-query', excludePaths: ['server-hardwares'] });
  assert.deepEqual(links.map((x) => x.url), ['https://vendor.example/index.php?rp=%2Fstore%2Fsjc-premium']);
  assert.equal(canonicalCatalogPageKey(links[0].url), canonicalCatalogPageKey('https://vendor.example/store/sjc-premium'));
});
test("newly recovered public catalog countries are recognized from the plan or group label", () => {
  for (const [label, country] of [['Washington, DC', '美国'], ['Washington DC', '美国'], ['France', '法国'], ['Bulgaria', '保加利亚'], ['新西兰', '新西兰'], ['巴西', '巴西'], ['马来西亚', '马来西亚'], ['越南', '越南']]) {
    assert.equal(parse(card().replace('Tokyo KVM', `${label} KVM`))[0].region, country);
  }
});
test("opt-in configurable VPS families retain starting prices and explicit stock without invented hardware", () => {
  const html = `<div class="product"><header><span id="product17-name">美国 RCN</span><span>0 可用</span></header><p>美国 RCN VDS 原生住宅IP<br>100M峰值带宽，配置自由选择</p><footer>起价 <span class="price">$15.00 USD</span> 每月 <a href="/index.php?rp=/store/us-rcn-vds/rcn-vds">立即订购</a></footer></div>`;
  assert.deepEqual(parse(html), []);
  const [plan] = parse(html, { configurableFamilies: true, nameSelector: 'header span[id$="-name"]' });
  assert.equal(plan.name, '美国 RCN');
  assert.equal(plan.status, 'unavailable');
  assert.equal(plan.stockCount, 0);
  assert.equal(plan.hardware, null);
  assert.equal(plan.category, 'home');
  assert.equal(plan.priceValue, 15);
  assert.equal(plan.raw.configurable, true);
  assert.equal(priceQuote(plan).baseOnly, true);
  assert.equal(priceQuote(plan).monthly, null);
  assert.deepEqual(parse(html.replace('/index.php?rp=/store/us-rcn-vds/rcn-vds', '/login'), { configurableFamilies: true }), []);
});
test("bandwidth is not GBP, marketing cards are not plans, unknown stock stays unknown", () => {
  assert.equal(parse('<article><h3>Hosting</h3><p>KVM VPS 1Gbps</p><a href="/login">Order</a></article>').length, 0);
  assert.equal(parse('<div class="product"><h3>News</h3><p>VPS hosting from $4.99</p></div>').length, 0);
  assert.equal(parse(card('No stock published', '/login'))[0].status, 'unknown');
  assert.equal(parse(card('No stock published', null))[0].status, 'unknown');
});
test("catalog excludes only explicit aggregate and add-on names, including table rows", () => {
  for (const name of ['Additional Services', ' Simple   pricing ', 'POPULAR PLANS', 'Configuration', 'VPS Plans & Pricing']) {
    assert.equal(parse(card().replace('Tokyo KVM', name)).length, 0, name);
    assert.equal(parse(`<table><tr><td>${name}</td><td>2 vCPU / 4 GB RAM</td><td>$12.00 monthly</td><td><a href="/cart.php?a=add&pid=4">Order now</a></td></tr></table>`).length, 0, name);
  }
  for (const name of ['Additional Services VPS', 'Simple Pricing KVM', 'Popular Plans Plus']) {
    const rows = parse(card().replace('Tokyo KVM', name));
    assert.equal(rows.length, 1, name);
    assert.equal(rows[0].name, name);
  }
});
test("catalog handles decimal comma, European thousands grouping, and dedicated-server exclusions", () => {
  const [p] = parse(card().replace('$12.00', '€2,20')); assert.equal(p.priceValue, 2.2);
  const [euroThousands] = parse(card().replace('$12.00', '€1.234,56')); assert.equal(euroThousands.priceValue, 1234.56);
  const [euroMillions] = parse(card().replace('$12.00', '€1.234.567,89')); assert.equal(euroMillions.priceValue, 1234567.89);
  assert.equal(parse(card().replace('Tokyo KVM', 'Dedicated Server E5')).length, 0);
});
test("discovery stays on official hosts, excludes checkout and language mirrors, strips referrals", () => {
  const html = '<a href="/store/hk?ref=123">HK VPS</a><a href="https://evil.example/store/vps">VPS</a><a href="/store/hk?language=french">French</a><a href="/cart.php?a=add&pid=1">Order</a>';
  assert.deepEqual(discoverCatalogLinks(html, source.url, source).map((x) => x.url), ['https://vendor.example/store/hk']);
  assert.equal(cleanPublicUrl('http://127.0.0.1/store'), null); assert.equal(cleanPublicUrl('https://user:pass@vendor.example/'), null);
  const dupHtml = '<a href="/index.php?rp=/store/usa-shared">US</a><a href="/store/usa-shared/">US Clean</a>';
  assert.equal(canonicalCatalogPageKey("https://vendor.example/index.php?rp=/store/usa-shared"), "https://vendor.example/store/usa-shared");
  assert.deepEqual(discoverCatalogLinks(dupHtml, source.url, source).map((x) => x.url), ["https://vendor.example/store/usa-shared/"]);
});

test("discovery excludes customer add-ons and configured non-catalog paths", () => {
  const html = '<a href="/cart.php?gid=addons">Product Addons</a><a href="/cart.php?gid=renewals">Renewals</a><a href="/store/ssl">SSL</a><a href="/cart.php?gid=12">VPS</a><a href="/order/config/index/vps/?pricing_id=7">Configure VPS</a><a href="/products/vps/checkout">Buy</a>';
  assert.deepEqual(discoverCatalogLinks(html, source.url, { ...source, excludePaths: ['/store/ssl'] }).map((x) => x.url), ['https://vendor.example/cart.php?gid=12']);
});

test("discovery excludes restock notification actions under WHMCS store paths", () => {
  const html = '<a href="/store/index.php?m=product_restock_notifier&_action=notify&_pid=34">补货通知</a><a href="/index.php?m=product_restock_notifier&_action=notify&_pid=35">Notify me</a><a href="/store/nttispipvps">VPS</a>';
  assert.deepEqual(discoverCatalogLinks(html, source.url, source).map((x) => x.url), ['https://vendor.example/store/nttispipvps']);
});

test("HostBill quickcart identity deduplicates the same offer across marketing pages without inventing stock", () => {
  const html = card('No inventory published', 'https://billing.vendor.example/?cmd=module&module=quickcart&id=59&showconfig=1&cycle=a');
  const first = parseCatalogPage(source, htmlResult(html), { baseRecord })[0];
  const second = parseCatalogPage(source, htmlResult(html, { finalUrl: 'https://vendor.example/pricing' }), { baseRecord })[0];
  assert.equal(first.id, second.id);
  assert.equal(first.status, 'unknown');
});
test("safe document bases resolve catalog links and product order identities", () => {
  const pageUrl = 'https://vendor.example/products/kvm/';
  const cases = [
    ['https://vendor.example/', 'https://vendor.example/'],
    ['../../', 'https://vendor.example/'],
    ['/billing/', 'https://vendor.example/billing/'],
    ['//my.vendor.example/', 'https://my.vendor.example/'],
    ['https://checkout.example/', 'https://checkout.example/']
  ];
  const configured = { ...source, allowedOrigins: ['https://checkout.example'] };
  for (const [href, expectedBase] of cases) {
    const base = `<head><base href="${href}"></head>`;
    assert.deepEqual(discoverCatalogLinks(`${base}<a href="cart/mini-kvm-vps/">Mini KVM VPS</a>`, pageUrl, configured).map((link) => link.url), [`${expectedBase}cart/mini-kvm-vps/`], href);
    const [plan] = parseCatalogPage(configured, htmlResult(base + card('No stock published', 'cart.php?a=add&amp;pid=4&amp;ref=123'), { finalUrl: pageUrl }), { baseRecord });
    const [canonical] = parseCatalogPage(configured, htmlResult(card('No stock published', `${expectedBase}cart.php?a=add&pid=4`)), { baseRecord });
    assert.equal(plan.orderUrl, `${expectedBase}cart.php?a=add&pid=4`, href);
    assert.equal(plan.id, canonical.id, href);
    assert.equal(plan.sourceUrl, pageUrl);
    assert.equal(plan.raw.catalogPage, pageUrl);
    assert.equal(plan.status, 'available');
    assert.equal(plan.stockCount, null);
  }
});
test("unsafe document bases are ignored for discovery, orders and identities", () => {
  const pageUrl = 'https://vendor.example/products/kvm/';
  const links = '<a href="cart/mini-kvm-vps/">Mini KVM VPS</a>';
  const product = card('No stock published', 'cart.php?a=add&pid=4');
  const [expected] = parseCatalogPage(source, htmlResult(product, { finalUrl: pageUrl }), { baseRecord });
  for (const href of [
    'https://foreign.example/', '//foreign.example/', 'https://vendor.example.foreign.example/',
    'https://visitor:example@vendor.example/', 'https://user@vendor.example/',
    'javascript:alert(1)', 'data:text/html,ignored', 'ftp://vendor.example/',
    'http://127.0.0.1/', 'http://[::1]/', 'https://vendor.example.local/', 'https://'
  ]) {
    const base = `<head><base href="${href}"></head>`;
    assert.deepEqual(discoverCatalogLinks(base + links, pageUrl, source).map((link) => link.url), [`${pageUrl}cart/mini-kvm-vps/`], href);
    const [plan] = parseCatalogPage(source, htmlResult(base + product, { finalUrl: pageUrl }), { baseRecord });
    assert.equal(plan.orderUrl, expected.orderUrl, href);
    assert.equal(plan.id, expected.id, href);
    assert.equal(plan.sourceUrl, pageUrl);
  }
});
test("only the first document base with an href is considered", () => {
  const link = '<a href="cart/mini-kvm-vps/">Mini KVM VPS</a>';
  const pageUrl = 'https://vendor.example/products/';
  assert.deepEqual(discoverCatalogLinks(`<base target="_blank"><base href="/"><base href="/ignored/">${link}`, pageUrl, source).map((item) => item.url), ['https://vendor.example/cart/mini-kvm-vps/']);
  assert.deepEqual(discoverCatalogLinks(`<base href="https://foreign.example/"><base href="/">${link}`, pageUrl, source).map((item) => item.url), ['https://vendor.example/products/cart/mini-kvm-vps/']);
});
test("document bases preserve explicit sellouts and fetched-page fallback records", () => {
  const pageUrl = 'https://vendor.example/products/kvm/';
  const base = '<base href="/billing/">';
  for (const stock of ['Sold Out', '0 可用']) {
    const [plan] = parseCatalogPage(source, htmlResult(base + card(stock, 'cart.php?a=add&pid=4'), { finalUrl: pageUrl }), { baseRecord });
    assert.equal(plan.status, 'unavailable', stock);
    assert.equal(plan.stockCount, 0);
    assert.equal(plan.orderUrl, 'https://vendor.example/billing/cart.php?a=add&pid=4');
  }
  for (const stock of ['Sold Out', '3 Available']) {
    const result = htmlResult(card(stock, null), { finalUrl: pageUrl });
    const [expected] = parseCatalogPage(source, result, { baseRecord });
    const [plan] = parseCatalogPage(source, { ...result, html: base + result.html }, { baseRecord });
    assert.deepEqual(plan, expected, stock);
    assert.equal(plan.orderUrl, stock === 'Sold Out' ? null : pageUrl);
    assert.equal(plan.sourceUrl, pageUrl);
    assert.equal(plan.raw.catalogPage, pageUrl);
  }
  assert.deepEqual(parseCatalogPage({ ...source, excludePaths: ['/products/'] }, htmlResult(base + card(), { finalUrl: pageUrl }), { baseRecord }), []);
});
function helpers(routes, calls) {
  return { baseRecord, fetchHtml: async (_, url) => { calls.push(url); if (!routes[url]) throw new Error('Unconfigured read'); return routes[url]; }, blockedRecord: (s,r,message) => baseRecord(s,r,{status:'blocked',evidence:message}), errorRecord: (s,error) => baseRecord(s,null,{status:'error',evidence:error.message}) };
}

test("redirect destinations count as visited without consuming a second page budget", async () => {
  const calls = [];
  const target = 'https://vendor.example/store/tokyo';
  const next = 'https://vendor.example/store/osaka';
  const routes = {
    [source.url]: htmlResult(card() + `<a href="${target}">Tokyo VPS</a><a href="${next}">Osaka VPS</a>`, { finalUrl: target }),
    [next]: htmlResult(card('0 Available', '/cart.php?a=add&pid=5'), { finalUrl: next })
  };
  const records = await monitorPublicCatalog({ ...source, maxPages: 2 }, helpers(routes, calls));
  assert.deepEqual(calls, [source.url, next]);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0].collection, { pagesChecked: 2, pageLimitReached: false, failedPages: 0 });
});

test("source deadline preserves parsed plans with an explicit incomplete-coverage diagnostic", async () => {
  const calls = [];
  const routes = { [source.url]: htmlResult(card() + '<a href="/store/next">Next VPS</a>') };
  let time = 0;
  const records = await monitorPublicCatalog(source, { ...helpers(routes, calls), deadline: 1, now: () => time++ });
  assert.deepEqual(calls, [source.url]);
  assert.ok(records.some((p) => p.status === 'available'));
  assert.ok(records.some((p) => p.diagnostic && p.status === 'error'));
  assert.equal(records[0].collection.timeBudgetReached, true);
  assert.equal(records[0].collection.pageLimitReached, false);
});
test("V.PS document bases prevent repeated relative catalog paths and duplicate plans", async () => {
  const configured = { ...source, url: 'https://vps.hosting/products/', maxPages: 4 };
  const next = 'https://vps.hosting/cart/mini-kvm-vps/';
  const html = '<head><base href="https://vps.hosting/" /></head><a href="cart/mini-kvm-vps/">Mini KVM VPS</a>' + card('No stock published', 'cart.php?a=add&pid=4');
  const calls = [];
  const routes = {
    [configured.url]: htmlResult(html, { finalUrl: configured.url }),
    [next]: htmlResult(html, { finalUrl: next })
  };
  const records = await monitorPublicCatalog(configured, helpers(routes, calls));
  assert.deepEqual(calls, [configured.url, next]);
  assert.equal(records.length, 1);
  assert.equal(records[0].orderUrl, 'https://vps.hosting/cart.php?a=add&pid=4');
  assert.equal(records[0].sourceUrl, next);
  assert.deepEqual(records[0].collection, { pagesChecked: 2, pageLimitReached: false, failedPages: 0 });
});
test("public catalogs tolerate a normal login-widget script and cf-turnstile widget on HTTP 200 without falsely reporting a challenge", async () => {
  const html = `<html><head><title>Portal Home</title></head><body><div class="cf-turnstile"></div>${card()}</body></html>`;
  const rows = await monitorPublicCatalog(
    { ...source, discover: false },
    {
      fetchHtml: async () => htmlResult(html),
      isAntiBotResult: (r) => /cf-turnstile/i.test(r.html),
      baseRecord,
      blockedRecord: (s, r, e) => baseRecord(s, r, { status: "blocked", evidence: e }),
      errorRecord: (s, e) => baseRecord(s, null, { status: "error", evidence: e.message })
    }
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "available");
  const calls = [];
  const records = await monitorPublicCatalog({ ...source, discover: false }, helpers({ [source.url]: htmlResult(card() + '<script src="cf-turnstile.js"></script>') }, calls));
  assert.equal(records.length, 1);
  assert.equal(records[0].status, "available");
});
test("blocked responses and empty public catalogs produce diagnostics, never sold-out plans", async () => {
  for (const result of [htmlResult('Just a moment',{ok:false,statusCode:403}),htmlResult('<h1>Sign in</h1>')]) {
    const records = await monitorPublicCatalog({...source,discover:false},helpers({[source.url]:result},[]));
    assert.equal(records[0].diagnostic,true); assert.ok(['blocked','unknown'].includes(records[0].status)); assert.equal(records[0].priceValue ?? null,null);
  }
});
test("catalog walk is bounded and retains partial failures", async () => {
  const next='https://vendor.example/store/japan', third='https://vendor.example/store/us';const calls=[];
  const routes={[source.url]:htmlResult(card()+`<a href="${next}">Japan VPS</a><a href="${third}">US VPS</a>`),[next]:htmlResult('Denied',{statusCode:403,ok:false,finalUrl:next})};
  const records=await monitorPublicCatalog({...source,maxPages:2},helpers(routes,calls));assert.equal(calls.length,2);assert.ok(records.some(p=>p.status==='available'));assert.ok(records.some(p=>p.diagnostic&&p.status==='blocked'));assert.equal(records[0].collection.pageLimitReached,true);
});
test("public API ignores physical servers and negative stock is not an exact quantity", () => {
  const item={id:'v',name:'KVM',service_type:'compute',is_active:true,is_hidden:false,stock:-1,price:10,currency:'USD',billing_cycle:'monthly',specs:{cpu:1,memory:1024,disk:20},regions:['jp-tyo']};
  const records=parseCatalogApi({...source,catalogFormat:'100tb'},htmlResult(JSON.stringify({data:{list:[item,{...item,id:'d',service_type:'dedicated'}]}})),{baseRecord});assert.equal(records.length,1);assert.equal(records[0].stockCount,null);assert.equal(records[0].status,'unknown');
});
test("USVPS24 purchase restrictions do not become generally available inventory", () => {
  const plans=[{id:1,name:'US VPS',available:true,eligible:false,stock:2,price:12,currency:'USD',specs:{cpu:1}}];
  const html=`<div data-page='${JSON.stringify({props:{plans}})}'></div>`;assert.equal(parseUsvps24(source,htmlResult(html),{baseRecord})[0].status,'unknown');
});
test("NodeMach public list excludes proxy products and respects payable flag", () => {
  const p={id:4,name:'Standard',type:'instance',in_stock:true,payable:false,display:35.99,description:[]};
  const html=`<script data-page="app" type="application/json">${JSON.stringify({props:{data:{data:[p,{...p,id:1,type:'standard'}]}}})}</script>`;
  const rows=parseNodeMach(source,htmlResult(html),{baseRecord});assert.equal(rows.length,1);assert.equal(rows[0].status,'unavailable');
});
test("all directory providers have scheduled collection and no copied referral URLs", () => {
  const sources=JSON.parse(readFileSync(new URL('../apps/collector/config/sources.json',import.meta.url)));
  assert.equal(new Set(providers.map(p=>p.id)).size,providers.length);
  assert.equal(providers.length, 121);
  for(const id of ['zgovps','berohost','spartan','attvps','bocchi','jcloud','mondoze','nexkr','tamago','666clouds','cloudsilk','tothost','buyvm','jindouyun']) assert.ok(providers.some(p=>p.id===id),id);
  for(const p of providers){assert.ok(sources.some(s=>s.providerId===p.id),p.id);assert.doesNotMatch(p.website,/(?:aff(?:iliate)?|ref(?:erral)?|utm_)[=/]/i);}
});
test("provider health distinguishes coverage from actual inventory", () => {
  const p={id:'v',inventoryNames:['Vendor']};
  assert.equal(providerHealth(p,[{provider:'Vendor',diagnostic:true,status:'blocked'}]).known,0);
  assert.equal(providerHealth(p,[{provider:'Vendor',status:'unknown'}]).state,'unknown');
  assert.equal(providerHealth(p,[{provider:'Vendor',status:'available'},{provider:'Vendor',status:'error'}]).state,'partial');
});
test("price comparison preserves currency, billing period and starting-price uncertainty", () => {
  const yearly={price:'USD 24/year',priceValue:24};const monthly={price:'USD 3/month',priceValue:3};
  assert.equal(priceQuote(yearly).monthly,2);assert.ok(comparePrices(yearly,monthly)<0);assert.equal(priceQuote({price:'JPY 8800/月',priceValue:8800}).currency,'JPY');assert.equal(priceQuote({price:'$9.99/月起',priceValue:9.99}).monthly,null);assert.equal(priceQuote({price:'€12',priceValue:12}).monthly,null);assert.equal(priceQuote({price:'USD 60 Semi-Annually',priceValue:60}).months,6);
});

test("a verified price selector reads the active DPNET price instead of the crossed-out offer", () => {
  const [p]=parse('<div class="pr9x-card"><h6>2 CPU / 4 GB RAM</h6><span>US$ 2.99</span><div><span>USD</span><h3>2.19</h3><span>/mo</span></div><p>50 GB SSD</p><a href="https://my.vendor.example/index.php?rp=/store/budget-vps/budget-1">Get This Plan</a></div>',{nameSelector:'h6',priceSelector:'h3',currency:'USD'});
  assert.equal(p.priceValue,2.19); assert.match(p.price,/USD 2.19/);
});

test("JDIDC public API preserves exact stock, negative sellouts, dual-ISP category, and excludes non-VPS groups", () => {
  const payload = {
    status: 200,
    data: {
      fgs: [
        {
          id: 58,
          name: "双ISP",
          group: [
            {
              id: 223,
              name: "美国家宽ISP A区",
              products: [
                { id: 1403, type: "dcimcloud", gid: 223, name: "美国双ISP住宅云主机 2核2G", description: "<li>核心：2核</li><li>内存：2GB</li><li>硬盘：40G SSD</li><li>带宽：25Mbps</li><li>流量：不限流量</li><li>路线：回国9929+CMIN2</li>", stock_control: 1, qty: 12, product_price: "38.00", billingcycle: "monthly", billingcycle_zh: "月" },
                { id: 1404, type: "dcimcloud", gid: 223, name: "美国双ISP住宅云主机 售罄款", description: "<li>核心：2核</li>", stock_control: 1, qty: -2, product_price: "38.00", billingcycle: "monthly", billingcycle_zh: "月" }
              ]
            }
          ]
        },
        {
          id: 11,
          name: "大陆 · 物理机",
          group: [{ id: 111, name: "物理机", products: [{ id: 999, type: "dcimcloud", name: "物理机E5", product_price: "500.00", stock_control: 1, qty: 5, billingcycle: "monthly" }] }]
        }
      ]
    }
  };
  const jdidcSource = { id: "catalog-jdidc", providerId: "jdidc", provider: "JDIDC", url: "https://www.jdidc.cn/api/common/prolist-proxy.php", website: "https://www.jdidc.cn/", catalogFormat: "jdidc" };
  const rows = parseJdidcApi(jdidcSource, htmlResult(JSON.stringify(payload)), { baseRecord });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].category, "home");
  assert.equal(rows[0].status, "available");
  assert.equal(rows[0].stockCount, 12);
  assert.equal(rows[0].region, "美国");
  assert.equal(rows[0].price, "CNY 38/月");
  assert.equal(rows[0].orderUrl, "https://www.jdidc.cn/user/product-config.php?id=1403");
  assert.equal(rows[1].status, "unavailable");
  assert.equal(rows[1].stockCount, 0);
});

test("JDIDC plan location outranks routing prose and missing stock never becomes a sellout", () => {
  const quantities = [null, "", undefined, "invalid", 1.5, true, 0, "3"];
  const products = quantities.map((qty, i) => ({
    id: i + 1, name: "德国9929 2核2GB", type: "cloud", product_price: 28,
    billingcycle: "monthly", stock_control: 1, qty, description: "<li>美国中转线路</li>"
  }));
  const result = htmlResult(JSON.stringify({ data: { fgs: [{ name: "美国 / 德国", group: [{ name: "德国9929", products }] }] } }));
  const rows = parseJdidcApi({ ...source, website: "https://www.jdidc.cn/" }, result, { baseRecord });
  for (const row of rows) assert.equal(row.region, "德国");
  for (const row of rows.slice(0, 6)) {
    assert.equal(row.status, "unknown");
    assert.equal(row.stockCount, null);
  }
  assert.equal(rows[6].status, "unavailable");
  assert.equal(rows[6].stockCount, 0);
  assert.equal(rows[7].status, "available");
  assert.equal(rows[7].stockCount, 3);
});

test("catalog card classification excludes optional dual-ISP add-ons, baremetal, and Cogent pseudo-home while recognizing HKT/US cities", () => {
  const baremetalHtml = `<div class="product"><h3>洛杉矶C.Std-E5-2680v4</h3><ul><li>CPU : Dual Xeon E5-2680v4</li><li>内存 : 64GB DDR4</li><li>带宽 : 100M / 至少 1个 IPv4 (可更换双ISP)</li><li>AS9929 线路</li></ul><span class="price">¥3699.99</span>/月<a href="/cart.php?a=add&pid=88">立即购买</a></div>`;
  const [bm] = parseCatalogPage(source, htmlResult(baremetalHtml, { finalUrl: "https://vendor.example/store/los-angeles-server" }), { baseRecord });
  assert.equal(bm.category, "vps");
  assert.equal(bm.region, "美国");

  const cogentHtml = `<div class="product"><h3>美国洛杉矶Cogent_9929_家宽直播</h3><ul><li>2 vCPU / 2 GB RAM</li><li>200Mbps / 1.5TB / 9929</li></ul><span class="price">$15.90</span>/mo<a href="/cart.php?a=add&pid=89">Order</a></div>`;
  const [cogent] = parseCatalogPage(source, htmlResult(cogentHtml), { baseRecord });
  assert.equal(cogent.category, "vps");

  const hktHtml = `<div class="product"><h3>HKT 300Mbps VPS</h3><ul><li>2 vCPU / 2 GB RAM</li><li>300Mbps 頻寬 / 5TB 流量</li></ul><span class="price">$22.00</span>/mo<a href="/store/hong-kong-shared-bandwidth/hkt-300m">Order</a></div>`;
  const [hkt] = parseCatalogPage(source, htmlResult(hktHtml, { finalUrl: "https://vendor.example/store/hong-kong-shared-bandwidth" }), { baseRecord });
  assert.equal(hkt.category, "home");
  assert.equal(hkt.region, "香港");
});

test("BlossomHost public catalog API maps live ISP stock, preorders, quarterly minimums, and excludes physical servers", () => {
  const bhSource = {
    id: "catalog-blossomhost",
    providerId: "blossomhost",
    provider: "BlossomHost",
    category: "home",
    adapter: "public_catalog",
    catalogFormat: "blossomhost",
    url: "https://blossomhost.us/api/catalog",
    website: "https://blossomhost.us/"
  };
  const payload = {
    plans: [
      {
        key: "isp-seattle-xs",
        name: "ISP-XS",
        vcpu: 2,
        ram_gb: 2,
        disk_gb: 20,
        hdd_gb: 0,
        bandwidth_gbps: 1,
        region: "seattle",
        family: "isp",
        offer_key: "isp-seattle",
        location: "Seattle, WA",
        carrier: "Astound/Wave",
        network_label: "1 Gbps",
        coming_soon: false,
        preorder: null,
        fulfillment: "automatic",
        queue_required: false,
        storage_label: "SSD-only",
        stock_count: 26,
        availability_status: "available",
        in_stock: true,
        physical: false,
        transfer_gb: 1000,
        monthly_usd: { linux: 19, windows: null },
        term_prices: { "1": 19, "12": 228 },
        os_images: [{ key: "ubuntu-22", name: "Ubuntu 24.04", kind: "linux" }]
      },
      {
        key: "isp-texas-s",
        name: "ISP-S",
        vcpu: 4,
        ram_gb: 6,
        disk_gb: 40,
        hdd_gb: 0,
        bandwidth_gbps: 1,
        region: "texas",
        family: "isp",
        offer_key: "isp-texas",
        location: "Odessa, TX",
        carrier: "NetWest",
        network_label: "1 Gbps",
        coming_soon: false,
        preorder: { available: false, notice: "Texas preorder: new capacity is expected within 1–2 days." },
        fulfillment: "preorder",
        queue_required: false,
        storage_label: "SSD-only",
        stock_count: 1,
        availability_status: "available",
        in_stock: true,
        physical: false,
        transfer_gb: 2000,
        monthly_usd: { linux: 27, windows: null },
        term_prices: { "1": 27, "12": 324 },
        os_images: [{ key: "ubuntu-22", name: "Ubuntu 24.04", kind: "linux" }]
      },
      {
        key: "isp-att-l",
        name: "ISP-L",
        vcpu: 6,
        ram_gb: 12,
        disk_gb: 80,
        hdd_gb: 0,
        bandwidth_gbps: 2,
        region: "los-angeles",
        family: "isp",
        offer_key: "isp-att",
        location: "Los Angeles, CA",
        carrier: "AT&T",
        network_label: "2 Gbps shared circuit",
        coming_soon: false,
        preorder: { available: false, remaining: 0, notice: "AT&T Los Angeles PREORDER" },
        fulfillment: "preorder",
        queue_required: false,
        storage_label: "SSD-only",
        stock_count: 0,
        availability_status: "preorder_closed",
        in_stock: false,
        physical: false,
        transfer_gb: 3000,
        monthly_usd: { linux: 49, windows: null },
        term_prices: { "3": 124.95, "6": 235.2, "12": 441 },
        os_images: [{ key: "ubuntu-22", name: "Ubuntu 24.04", kind: "linux" }]
      },
      {
        key: "metal-ryzen",
        name: "Metal Ryzen",
        vcpu: 16,
        ram_gb: 64,
        disk_gb: 1000,
        hdd_gb: 0,
        bandwidth_gbps: 10,
        region: "seattle",
        family: "metal",
        offer_key: "metal-seattle",
        location: "Seattle, WA",
        carrier: "BGP",
        network_label: "10 Gbps",
        coming_soon: false,
        preorder: null,
        stock_count: 2,
        availability_status: "available",
        in_stock: true,
        physical: true,
        transfer_gb: 20000,
        monthly_usd: { linux: 199, windows: 199 },
        term_prices: { "1": 199 },
        os_images: []
      }
    ]
  };
  const rows = parseBlossomHostApi(bhSource, htmlResult(JSON.stringify(payload), { finalUrl: bhSource.url }), { baseRecord });
  assert.equal(rows.length, 3);
  const [seattle, texas, att] = rows;
  assert.equal(seattle.id, "catalog-blossomhost:plan:isp-seattle-xs");
  assert.equal(seattle.category, "home");
  assert.equal(seattle.region, "美国");
  assert.equal(seattle.route, "Astound/Wave");
  assert.equal(seattle.status, "available");
  assert.equal(seattle.stockCount, 26);
  assert.equal(seattle.price, "USD 19.00/月");
  assert.equal(seattle.orderUrl, "https://blossomhost.us/#/buy/isp-seattle-xs?term=1&os=ubuntu-22");

  // Unprovisioned preorder must remain unknown rather than claiming instant stock
  assert.equal(texas.status, "unknown");
  assert.equal(texas.statusLabel, "预售待交付");
  assert.equal(texas.stockCount, null);

  // Closed quarterly-minimum preorder stays unknown/预售待交付 while preserving 3-month cycle price
  assert.equal(att.status, "unknown");
  assert.equal(att.statusLabel, "预售待交付");
  assert.equal(att.stockCount, null);
  assert.equal(att.price, "USD 124.95/季");
  assert.equal(Math.round(priceQuote(att).monthly * 100) / 100, 41.65);
  assert.match(att.note, /预售名额已关闭/);

  // BlossomHost available branch requires automatic fulfillment, no queue, and positive integer stock_count
  const [manualFulfillment] = parseBlossomHostApi(
    bhSource,
    htmlResult(JSON.stringify({ plans: [{ ...payload.plans[0], fulfillment: "manual" }] }), { finalUrl: bhSource.url }),
    { baseRecord }
  );
  assert.equal(manualFulfillment.status, "unknown");
  assert.equal(manualFulfillment.stockCount, null);
  assert.doesNotMatch(manualFulfillment.note, /自动交付/);
  assert.match(manualFulfillment.note, /人工交付/);

  // BlossomHost checking and reserved/queue states stay unknown/null even when in_stock=false and stock_count=null
  const [checkingPlan, reservedPlan] = parseBlossomHostApi(
    bhSource,
    htmlResult(JSON.stringify({
      plans: [
        { ...payload.plans[0], key: "isp-checking", availability_status: "checking", in_stock: false, stock_count: null },
        { ...payload.plans[0], key: "isp-reserved", availability_status: "reserved", queue_required: true, in_stock: false, stock_count: null }
      ]
    }), { finalUrl: bhSource.url }),
    { baseRecord }
  );
  assert.equal(checkingPlan.status, "unknown");
  assert.equal(checkingPlan.statusLabel, "库存核验中");
  assert.equal(checkingPlan.stockCount, null);
  assert.equal(reservedPlan.status, "unknown");
  assert.equal(reservedPlan.statusLabel, "排队候选");
  assert.equal(reservedPlan.stockCount, null);

  const [nullStock] = parseBlossomHostApi(
    bhSource,
    htmlResult(JSON.stringify({ plans: [{ ...payload.plans[0], stock_count: null }] }), { finalUrl: bhSource.url }),
    { baseRecord }
  );
  assert.equal(nullStock.status, "unknown");
  assert.equal(nullStock.stockCount, null);

  // BlossomHost reads official storage_label instead of guessing from offer_key
  const [hddStorage] = parseBlossomHostApi(
    bhSource,
    htmlResult(JSON.stringify({ plans: [{ ...payload.plans[0], storage_label: "HDD" }] }), { finalUrl: bhSource.url }),
    { baseRecord }
  );
  assert.match(hddStorage.hardware, /20 GB HDD/);
  assert.doesNotMatch(hddStorage.hardware, /SSD/);
  const [unknownStorage] = parseBlossomHostApi(
    bhSource,
    htmlResult(JSON.stringify({ plans: [{ ...payload.plans[0], storage_label: null }] }), { finalUrl: bhSource.url }),
    { baseRecord }
  );
  assert.equal(unknownStorage.hardware, "2 vCPU / 2 GB RAM / 20 GB");

  // BlossomHost rejects malformed lowest declared billing term instead of skipping to a longer term
  assert.throws(
    () => parseBlossomHostApi(
      bhSource,
      htmlResult(JSON.stringify({ plans: [{ ...payload.plans[0], term_prices: { "1": "unknown", "12": 228 } }] }), { finalUrl: bhSource.url }),
      { baseRecord }
    ),
    /schema changed/
  );

  // BlossomHost locks official HTTPS origin
  assert.throws(
    () => parseBlossomHostApi(bhSource, htmlResult(JSON.stringify(payload), { finalUrl: "http://blossomhost.us/api/catalog" }), { baseRecord }),
    /requires the official/
  );
  assert.equal(catalogUrlAllowed("http://blossomhost.us/api/catalog", bhSource), false);
  assert.throws(
    () => validateSafeFetchUrl("http://blossomhost.us/api/catalog", { initialUrl: bhSource.url, source: bhSource }),
    /protocol downgrade/i
  );

  assert.throws(() => parseBlossomHostApi(bhSource, htmlResult("<html>", { finalUrl: bhSource.url }), { baseRecord }), /not JSON/);
  assert.throws(() => parseBlossomHostApi(bhSource, htmlResult(JSON.stringify({ plans: [] }), { finalUrl: bhSource.url }), { baseRecord }), /schema changed/);
  assert.throws(() => parseBlossomHostApi(bhSource, htmlResult(JSON.stringify(payload), { finalUrl: "https://blossomhost.us/" }), { baseRecord }), /requires the official/);
});

test("HKCloudX order page parses live stock counts, keeps stable IDs across sellouts, and excludes baremetal", () => {
  const hkxSource = {
    id: "catalog-hkcloudx",
    providerId: "hkcloudx",
    provider: "HKCloudX",
    category: "vps",
    adapter: "public_catalog",
    catalogFormat: "hkcloudx",
    url: "https://my.hkcloudx.com/order",
    website: "https://hkcloudx.com/"
  };
  const inStockHtml = `
    <ul class="plans">
      <li class="plan">
        <h3 class="plan__name">香港云主机 Intel-2H2G</h3>
        <p class="plan__tag">Intel 铂金 · SSD 硬盘</p>
        <p class="plan__price"><b>$4.00</b><span>/ 月付</span></p>
        <ul class="plan__specs"><li>2 核 CPU 8259CL/8269CY</li><li>2 G 内存</li><li>40 G 硬盘</li><li>10 Mbps 带宽</li><li>流量不限</li></ul>
        <p class="plan__stock">库存 6 台</p>
        <a class="btn btn--primary plan__buy" href="/order/273">立即购买</a>
      </li>
      <li class="plan">
        <h3 class="plan__name">美国独立服务器 双路金牌6138</h3>
        <p class="plan__tag">独立服务器 · 自动装机</p>
        <p class="plan__price"><b>$200.00</b><span>/ 月付</span></p>
        <ul class="plan__specs"><li>40 核</li></ul>
        <p class="plan__stock">库存 2 台</p>
        <a class="btn btn--primary plan__buy" href="/order/287">立即购买</a>
      </li>
    </ul>`;
  const soldOutHtml = inStockHtml
    .replace('<p class="plan__stock">库存 6 台</p>', '<p class="plan__stock plan__stock--out">已售罄</p>')
    .replace('<a class="btn btn--primary plan__buy" href="/order/273">立即购买</a>', '<span class="btn btn--ghost plan__buy is-disabled" aria-disabled="true">已售罄</span>');

  const [open] = parseHkcloudxOrder(hkxSource, htmlResult(inStockHtml, { finalUrl: hkxSource.url }), { baseRecord });
  const [sold] = parseHkcloudxOrder(hkxSource, htmlResult(soldOutHtml, { finalUrl: hkxSource.url }), { baseRecord });
  assert.equal(open.id, sold.id);
  assert.equal(open.region, "香港");
  assert.equal(open.status, "available");
  assert.equal(open.stockCount, 6);
  assert.equal(open.price, "USD 4.00/月");
  assert.equal(open.orderUrl, "https://my.hkcloudx.com/order/273");
  assert.equal(sold.status, "unavailable");
  assert.equal(sold.stockCount, 0);
  assert.equal(sold.orderUrl, null);

  // Exclude 独服 alias, reject malformed comma price ($4,50), keep ambiguous stock text unknown, lock HTTPS origin
  const edgeHtml = `
    <ul class="plans">
      <li class="plan">
        <h3 class="plan__name">香港独服 E5-2680</h3>
        <p class="plan__tag">物理服务器</p>
        <p class="plan__price"><b>$99.00</b><span>/ 月付</span></p>
        <ul class="plan__specs"><li>16 核</li></ul>
        <p class="plan__stock">库存 2 台</p>
        <a class="btn plan__buy" href="/order/900">立即购买</a>
      </li>
      <li class="plan">
        <h3 class="plan__name">香港云主机 待核验款</h3>
        <p class="plan__tag">Intel 铂金</p>
        <p class="plan__price"><b>$4.50</b><span>/ 月付</span></p>
        <ul class="plan__specs"><li>2 核 CPU</li><li>2 G 内存</li><li>40 G 硬盘</li></ul>
        <p class="plan__stock plan__stock--out">库存待核验</p>
        <a class="btn plan__buy" href="/order/901">立即购买</a>
      </li>
    </ul>`;
  const edgeRows = parseHkcloudxOrder(hkxSource, htmlResult(edgeHtml, { finalUrl: hkxSource.url }), { baseRecord });
  assert.equal(edgeRows.length, 1);
  assert.equal(edgeRows[0].name, "香港云主机 待核验款");
  assert.equal(edgeRows[0].status, "unknown");
  assert.equal(edgeRows[0].stockCount, null);
  assert.equal(edgeRows[0].orderUrl, null);

  const badPriceHtml = inStockHtml.replace("$4.00", "$4,50");
  assert.throws(
    () => parseHkcloudxOrder(hkxSource, htmlResult(badPriceHtml, { finalUrl: hkxSource.url }), { baseRecord }),
    /price schema changed/
  );
  assert.throws(
    () => parseHkcloudxOrder(hkxSource, htmlResult(inStockHtml, { finalUrl: "http://my.hkcloudx.com/order" }), { baseRecord }),
    /requires the official/
  );
  assert.equal(catalogUrlAllowed("http://my.hkcloudx.com/order", hkxSource), false);
  assert.throws(
    () => validateSafeFetchUrl("http://my.hkcloudx.com/order", { initialUrl: hkxSource.url, source: hkxSource }),
    /protocol downgrade/i
  );
});

test("catalog parser handles negative stock sentinels, per-card starting-from pricing, non-numeric .qty labels, and scoped title/region rules", () => {
  const goodlyHtml = `
    <div id="products">
      <div class="product clearfix" id="product21">
        <header><span id="product21-name">美国双ISP-4837</span><span class="qty">154 可用</span></header>
        <div class="product-desc"><p>原生IP，4837优化线路，双isp属性<br/>配置：1H1G<br/>系统盘：15GB<br/>带宽：1000Mbits<br/>流量：1T</p></div>
        <footer><div class="product-pricing" id="product21-price">从开始<br/><span class="price">￥55.00元</span><br/>月缴</div>
        <a href="/index.php?rp=/store/goodly-legacy-group-2/mei-guo-shuang-isp-4837" class="btn btn-success">立即购买</a></footer>
      </div>
      <div class="product clearfix" id="product22">
        <header><span id="product22-name">美国双ISP-4837-固定价</span><span class="qty">12 可用</span></header>
        <div class="product-desc"><p>配置：2H2G<br/>系统盘：30GB<br/>带宽：1000Mbits<br/>流量：2T</p></div>
        <footer><div class="product-pricing" id="product22-price"><span class="price">￥88.00元</span><br/>月缴</div>
        <a href="/index.php?rp=/store/goodly-legacy-group-2/mei-guo-shuang-isp-4837-fixed" class="btn btn-success">立即购买</a></footer>
      </div>
    </div>`;
  const [gcStart, gcFixed] = parseCatalogPage(
    { ...source, url: "https://goodlyclouds.com/cart.php", currency: "CNY" },
    htmlResult(goodlyHtml, { finalUrl: "https://goodlyclouds.com/index.php?rp=/store/goodly-legacy-group-2" }),
    { baseRecord }
  );
  assert.equal(gcStart.name, "美国双ISP-4837");
  assert.equal(gcStart.category, "home");
  assert.equal(gcStart.region, "美国");
  assert.equal(gcStart.status, "available");
  assert.equal(gcStart.stockCount, 154);
  assert.match(gcStart.hardware, /1H1G/);
  assert.match(gcStart.hardware, /系统盘：15GB/);
  assert.equal(priceQuote(gcStart).baseOnly, true);
  assert.equal(priceQuote(gcStart).monthly, null);
  assert.equal(priceQuote(gcFixed).baseOnly, false);
  assert.equal(priceQuote(gcFixed).monthly, 88);

  // BuyVM: negative stock sentinel (-1 Available) stays unknown/null; per-card Starting from sets baseOnly without affecting fixed-price sibling
  const buyvmHtml = `
    <h1>New York - AMD RYZEN KVM</h1>
    <div class="package" id="product3">
      <h3 class="package-name">NY RYZEN KVM 2GB</h3>
      <div class="package-price"><div class="package-starting-from">Starting from</div><div class="price">$5.00 USD<span class="price-cycle">/mo</span></div></div>
      <ul><li>1 CPU Core</li><li>2048MB DDR4 RAM</li><li>40GB NVMe</li></ul>
      <div class="package-footer"><a href="cart.php?a=add&pid=1414">Order Now</a><div class="package-qty">-1 Available</div></div>
    </div>
    <div class="package" id="product4">
      <h3 class="package-name">NY RYZEN KVM 512MB</h3>
      <div class="package-price"><div class="price">$2.00 USD<span class="price-cycle">/mo</span></div></div>
      <ul><li>1 CPU Core</li><li>512MB DDR4 RAM</li><li>10GB NVMe</li></ul>
      <div class="package-footer"><a href="cart.php?a=add&pid=1415">Order Now</a><div class="package-qty">3 Available</div></div>
    </div>`;
  const [nyNeg, nyFixed] = parseCatalogPage(
    { ...source, id: "catalog-buyvm", providerId: "buyvm", url: "https://my.frantech.ca/cart.php?gid=38", currency: "USD" },
    htmlResult(buyvmHtml, { finalUrl: "https://my.frantech.ca/cart.php?gid=38" }),
    { baseRecord }
  );
  assert.equal(nyNeg.status, "unknown");
  assert.equal(nyNeg.stockCount, null);
  assert.equal(priceQuote(nyNeg).baseOnly, true);
  assert.equal(priceQuote(nyNeg).monthly, null);
  assert.equal(nyFixed.status, "available");
  assert.equal(nyFixed.stockCount, 3);
  assert.equal(priceQuote(nyFixed).baseOnly, false);
  assert.equal(priceQuote(nyFixed).monthly, 2);

  // Generic non-numeric .qty label must not mask an explicit 0 Available zero-stock line
  const qtyLabelHtml = `<div class="package"><h3 class="package-title">Zero Stock Plan</h3><span class="qty">Quantity</span><span class="price">$8.00</span><span class="price-cycle">Monthly</span><ul><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB SSD</li></ul><p>0 Available</p><a href="/store/vps/zero-plan">Order Now</a></div>`;
  const [zeroPlan] = parse(qtyLabelHtml);
  assert.equal(zeroPlan.status, "unavailable");
  assert.equal(zeroPlan.stockCount, 0);

  // Split-line zero-stock fields (<dt>库存</dt><dd>0</dd> and 库存：<br>0) must stay unavailable/0 even with an order link
  const dtZeroHtml = `<div class="package"><h3 class="package-title">Split DT Zero</h3><span class="price">$8.00</span><span class="price-cycle">Monthly</span><ul><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB SSD</li></ul><dl><dt>库存</dt><dd>0</dd></dl><a href="/store/vps/dt-zero">Order Now</a></div>`;
  const [dtZero] = parse(dtZeroHtml);
  assert.equal(dtZero.status, "unavailable");
  assert.equal(dtZero.stockCount, 0);

  const brZeroHtml = `<div class="package"><h3 class="package-title">Split BR Zero</h3><span class="price">$8.00</span><span class="price-cycle">Monthly</span><ul><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB SSD</li></ul><p>库存：<br>0</p><a href="/store/vps/br-zero">Order Now</a></div>`;
  const [brZero] = parse(brZeroHtml);
  assert.equal(brZero.status, "unavailable");
  assert.equal(brZero.stockCount, 0);

  const remainBrZeroHtml = `<div class="package"><h3 class="package-title">Remain BR Zero</h3><span class="price">$8.00</span><span class="price-cycle">Monthly</span><ul><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB SSD</li></ul><p>剩余库存：<br>0</p><a href="/store/vps/remain-zero">Order Now</a></div>`;
  const [remainBrZero] = parse(remainBrZeroHtml);
  assert.equal(remainBrZero.status, "unavailable");
  assert.equal(remainBrZero.stockCount, 0);

  const currentDtZeroHtml = `<div class="package"><h3 class="package-title">Current DT Zero</h3><span class="price">$8.00</span><span class="price-cycle">Monthly</span><ul><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB SSD</li></ul><dl><dt>当前库存</dt><dd>0 台</dd></dl><a href="/store/vps/current-zero">Order Now</a></div>`;
  const [currentDtZero] = parse(currentDtZeroHtml);
  assert.equal(currentDtZero.status, "unavailable");
  assert.equal(currentDtZero.stockCount, 0);

  // Non-product id="cpu-name" must not hijack plan title, and Riga LV must not map to US
  const deCard = `<div class="package"><h3>Germany VPS</h3><span id="cpu-name">AMD EPYC</span><span class="price">$9.00</span><span class="price-cycle">Monthly</span><ul><li>2 vCPU</li><li>4 GB RAM</li></ul><a href="/store/de/epyc">Order</a></div>`;
  const [de] = parse(deCard);
  assert.equal(de.name, "Germany VPS");
  assert.equal(de.region, "德国");

  const rigaCard = `<div class="package"><h3 class="package-title">Riga, LV VPS</h3><span class="price">$9.00</span><span class="price-cycle">Monthly</span><ul><li>2 vCPU</li><li>4 GB RAM</li></ul><a href="/store/eu/riga">Order</a></div>`;
  const [riga] = parse(rigaCard);
  assert.equal(riga.region, null);

  const [jpn] = parse(`<div class="package"><h3 class="package-title">🗻JPN.Pulse.Nano</h3><span class="price">$29.00</span><span class="price-cycle">Monthly</span><ul><li>40GB NVME SSD</li><li>1 vCPU</li></ul><a href="/store/jpn-pulse/jpnpulsenano">Order</a></div>`);
  assert.equal(jpn.region, "日本");

  const [lv] = parse(`<div class="package"><h3 class="package-title">LV RYZEN KVM 512MB</h3><span class="price">$3.00</span><span class="price-cycle">/mo</span><ul><li>1 CPU Core</li><li>512MB DDR4 RAM</li></ul><p>0 Available</p><a href="https://my.frantech.ca/cart.php?a=add&pid=1439">Order</a></div>`);
  assert.equal(lv.region, "美国");

  const [ch] = parse(`<div class="package"><h3 class="package-title">CH RYZEN KVM 512MB</h3><span class="price">$3.00</span><span class="price-cycle">/mo</span><ul><li>1 CPU Core</li><li>512MB DDR4 RAM</li></ul><p>2 Available</p><a href="https://my.frantech.ca/cart.php?a=add&pid=1440">Order</a></div>`);
  assert.equal(ch.region, "瑞士");

  assert.equal(isTrustedProviderUrl("https://my.frantech.ca/cart.php?a=add&pid=1439", "buyvm"), true);
});

test("PQS orderform parser maps live VPS/home/IPLC stock, excludes Dedicated, and enforces strict origin/price/stock honesty", () => {
  const pqsSource = {
    id: "catalog-pqs",
    providerId: "pqs",
    provider: "PittQiao(PQS)",
    category: "unclassified",
    adapter: "public_catalog",
    catalogFormat: "pqs",
    url: "https://www.pqs.pw/index.php?m=pqs_orderform",
    website: "https://www.pqs.pw/",
    allowedOrigins: ["https://www.pqs.pw"],
    ipFamily: 4
  };
  const pqsHtml = `
    <div class="row pqs-product-grid">
      <div class="pqs-product-col" data-gid="83" data-type="VPS" data-country="TW" data-region="TPE" data-network="standard" data-soldout="0">
        <div class="pqs-product-card">
          <div class="pqs-card-topline">
            <div><span class="pqs-region-tag">台灣 · 台北</span><span class="pqs-policy-tag">重置方案</span></div>
            <span class="pqs-pid">PID 429</span>
          </div>
          <div class="pqs-card-title-wrap"><h3>TP-ECO-VDS-200M</h3><div class="pqs-card-series">台北 ECO</div></div>
          <div class="pqs-price"><strong>$741 TWD</strong><span>/ 月</span></div>
          <div class="pqs-spec-list">
            <div class="pqs-spec-item"><small>CPU</small><strong>2 vCPU</strong></div>
            <div class="pqs-spec-item"><small>內存</small><strong>2 GB</strong></div>
            <div class="pqs-spec-item"><small>硬盤</small><strong>15 GB NVMe</strong></div>
            <div class="pqs-spec-item"><small>寬帶</small><strong>200 Mbps 峰值</strong></div>
          </div>
          <div class="pqs-quick-network"><span>1 個台灣原生固定 IPv4</span><span>不限總流量（合理使用）</span></div>
          <div class="pqs-stock-status">可訂購</div>
          <div class="pqs-plan-note"><strong>重置方案</strong><span>有默認流量額度，用盡後可免費重置。</span></div>
          <div class="pqs-card-actions"><a href="cart.php?a=add&pid=429&currency=3">立即訂購</a></div>
        </div>
      </div>
      <div class="pqs-product-col" data-gid="62" data-type="VPS" data-country="HK" data-region="HKG" data-network="dynamic" data-soldout="0">
        <div class="pqs-product-card">
          <div class="pqs-card-topline">
            <div><span class="pqs-region-tag">香港 · 香港</span><span class="pqs-policy-tag">動態家寬</span></div>
            <span class="pqs-pid">PID 298</span>
          </div>
          <div class="pqs-card-title-wrap"><h3>S</h3><div class="pqs-card-series">香港 HKT</div></div>
          <div class="pqs-price"><strong>$2,888 TWD</strong><span>/ 月</span></div>
          <div class="pqs-spec-list">
            <div class="pqs-spec-item"><small>CPU</small><strong>2 vCPU</strong></div>
            <div class="pqs-spec-item"><small>內存</small><strong>2 GB</strong></div>
            <div class="pqs-spec-item"><small>硬盤</small><strong>20 GB SSD</strong></div>
            <div class="pqs-spec-item"><small>寬帶</small><strong>1000 Mbps</strong></div>
          </div>
          <div class="pqs-stock-status">有庫存：10</div>
          <div class="pqs-card-actions"><a href="cart.php?a=add&pid=298&currency=3">立即訂購</a></div>
        </div>
      </div>
      <div class="pqs-product-col" data-gid="45" data-type="IPLC" data-country="CNX" data-region="CNX" data-network="iplc" data-soldout="1">
        <div class="pqs-product-card is-soldout">
          <div class="pqs-card-topline">
            <div><span class="pqs-region-tag">中國大陸跨境 · 專線</span><span class="pqs-policy-tag">IPLC 專線</span></div>
            <span class="pqs-pid">PID 525</span>
          </div>
          <div class="pqs-card-title-wrap"><h3>滬日 IPLC 10 Mbps 獨享</h3><div class="pqs-card-series">上海 → 日本 IPLC</div></div>
          <div class="pqs-price"><strong>$5,929 TWD</strong><span>/ 月</span></div>
          <div class="pqs-spec-list">
            <div class="pqs-spec-item"><small>CPU</small><strong>2 vCPU</strong></div>
            <div class="pqs-spec-item"><small>內存</small><strong>2 GB</strong></div>
            <div class="pqs-spec-item"><small>硬盤</small><strong>10 GB SSD</strong></div>
            <div class="pqs-spec-item"><small>寬帶</small><strong>10 Mbps 獨享</strong></div>
          </div>
          <div class="pqs-stock-status">暫時售罄</div>
          <div class="pqs-card-actions"><button disabled>暫時售罄</button></div>
        </div>
      </div>
      <div class="pqs-product-col" data-gid="99" data-type="Dedicated" data-country="TW" data-region="TPE" data-network="dia" data-soldout="0">
        <div class="pqs-product-card">
          <div class="pqs-card-topline"><div><span class="pqs-region-tag">台灣 · 台北</span></div><span class="pqs-pid">PID 424</span></div>
          <div class="pqs-card-title-wrap"><h3>TP-ECO-E3-100M</h3><div class="pqs-card-series">台北 ECO 獨立服務器</div></div>
          <div class="pqs-price"><strong>$5,682 TWD</strong><span>/ 月</span></div>
          <div class="pqs-stock-status">可訂購</div>
          <div class="pqs-card-actions"><a href="cart.php?a=add&pid=424&currency=3">立即訂購</a></div>
        </div>
      </div>
    </div>`;

  const rows = parsePqsOrderform(pqsSource, htmlResult(pqsHtml, { finalUrl: pqsSource.url }), { baseRecord });
  assert.equal(rows.length, 3);
  const [tw, hk, iplc] = rows;
  assert.equal(tw.id, "catalog-pqs:pid:429");
  assert.equal(tw.name, "台北 ECO · TP-ECO-VDS-200M");
  assert.equal(tw.category, "vps");
  assert.equal(tw.region, "台湾");
  assert.deepEqual(tw.regions, ["台湾 · 台北"]);
  assert.equal(tw.price, "TWD 741/月");
  assert.equal(priceQuote(tw).currency, "TWD");
  assert.equal(priceQuote(tw).monthly, 741);
  assert.equal(tw.status, "available");
  assert.equal(tw.stockCount, null);
  assert.equal(tw.orderUrl, "https://www.pqs.pw/cart.php?a=add&pid=429");
  // PID=429 must never be misclassified as HTTP 429 blocked evidence
  const enrichedTw = enrichProductSignals({ ...tw, httpStatus: 200 });
  assert.equal(enrichedTw.evidenceLevel.value, "official-order");

  assert.equal(hk.id, "catalog-pqs:pid:298");
  assert.equal(hk.name, "香港 HKT · S");
  assert.equal(hk.category, "home");
  assert.equal(hk.region, "香港");
  assert.equal(hk.status, "available");
  assert.equal(hk.stockCount, 10);
  assert.equal(hk.priceValue, 2888);

  assert.equal(iplc.id, "catalog-pqs:pid:525");
  assert.equal(iplc.status, "unavailable");
  assert.equal(iplc.stockCount, 0);
  assert.equal(iplc.orderUrl, null);
  assert.equal(iplc.route, "IPLC");

  // Excluded Dedicated card missing PID must not break parsing of valid VPS cards on the same page
  const dedicatedNoPidHtml = pqsHtml.replace('<span class="pqs-pid">PID 424</span>', '<span class="pqs-pid"></span>');
  assert.equal(
    parsePqsOrderform(pqsSource, htmlResult(dedicatedNoPidHtml, { finalUrl: pqsSource.url }), { baseRecord }).length,
    3
  );

  // Negative sentinel, data-soldout contradiction, and ambiguous wording stay unknown/null
  const edgeHtml = pqsHtml
    .replace("有庫存：10", "有庫存：-1")
    .replace("暫時售罄", "庫存待核驗");
  const edgeRows = parsePqsOrderform(pqsSource, htmlResult(edgeHtml, { finalUrl: pqsSource.url }), { baseRecord });
  assert.equal(edgeRows[1].status, "unknown");
  assert.equal(edgeRows[1].stockCount, null);
  assert.equal(edgeRows[2].status, "unknown");
  assert.equal(edgeRows[2].stockCount, null);

  // Reject malformed price, extra/duplicate query params, and non-HTTPS endpoints
  assert.throws(
    () => parsePqsOrderform(pqsSource, htmlResult(pqsHtml.replace("$741 TWD", "$7,41 TWD"), { finalUrl: pqsSource.url }), { baseRecord }),
    /price schema changed/
  );
  assert.throws(
    () => parsePqsOrderform(pqsSource, htmlResult(pqsHtml, { finalUrl: "https://www.pqs.pw/index.php?m=pqs_orderform&currency=3" }), { baseRecord }),
    /requires the official/
  );
  assert.throws(
    () => parsePqsOrderform(pqsSource, htmlResult(pqsHtml, { finalUrl: "https://www.pqs.pw/index.php?m=pqs_orderform&m=other" }), { baseRecord }),
    /requires the official/
  );
  assert.throws(
    () => parsePqsOrderform(pqsSource, htmlResult(pqsHtml, { finalUrl: "http://www.pqs.pw/index.php?m=pqs_orderform" }), { baseRecord }),
    /requires the official/
  );
  assert.equal(catalogUrlAllowed("http://www.pqs.pw/index.php?m=pqs_orderform", pqsSource), false);
  assert.throws(
    () => validateSafeFetchUrl("http://www.pqs.pw/index.php?m=pqs_orderform", { initialUrl: pqsSource.url, source: pqsSource }),
    /protocol downgrade/i
  );
  // ipFamily cannot be combined with proxyUrl
  assert.throws(
    () => fetchHttp2(pqsSource.url, { proxyUrl: "http://127.0.0.1:17897", ipFamily: 4 }),
    /ipFamily cannot be combined with proxyUrl/
  );
});

test("safe-fetch ipFamily=4 pins IPv4 while keeping fail-closed SSRF validation across all resolved addresses", async () => {
  const dualStackLookup = async () => [
    { address: "2606:4700:3108::ac42:28ad", family: 6 },
    { address: "172.66.40.173", family: 4 }
  ];
  const lookupV4 = createSafeDnsLookup({ ipFamily: 4, lookupImpl: dualStackLookup });
  const chosen = await new Promise((resolve, reject) => {
    lookupV4("www.pqs.pw", {}, (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })));
  });
  assert.deepEqual(chosen, { addr: "172.66.40.173", fam: 4 });

  // Private IPv6 alongside public IPv4 must STILL fail closed
  const poisonedLookup = async () => [
    { address: "fc00::1", family: 6 },
    { address: "172.66.40.173", family: 4 }
  ];
  const lookupPoisoned = createSafeDnsLookup({ ipFamily: 4, lookupImpl: poisonedLookup });
  await assert.rejects(
    () => new Promise((resolve, reject) => lookupPoisoned("www.pqs.pw", {}, (err, addr) => (err ? reject(err) : resolve(addr)))),
    /Blocked DNS resolution to private or internal IP/
  );

  // IPv6-only host must fail closed when ipFamily=4 is required
  const ipv6OnlyLookup = async () => [{ address: "2606:4700:3108::ac42:28ad", family: 6 }];
  await assert.rejects(
    () => validateSafeFetchDestination("https://www.pqs.pw/index.php?m=pqs_orderform", { ipFamily: 4, lookupImpl: ipv6OnlyLookup }),
    /no IPv4 address/
  );
});

test("Lagom product list preserves per-card starting-from pricing, clean cycle without setup fee, and negative stock sentinels", () => {
  const xzSource = {
    id: "xuezhang-jp-isp",
    providerId: "xuezhangvps",
    provider: "学长网络",
    category: "home",
    adapter: "lagom_product_list",
    url: "https://xuezhangvps.shop/index.php/store/isp?ui=legacy&systpl=twenty-one&carttpl=standard_cart",
    cardSelector: ".product",
    nameSelector: "[id^='product'][id$='-name']",
    regionHint: "日本",
    routeHint: "双 ISP"
  };
  const xzHtml = `
    <div id="products">
      <div class="product" id="product1">
        <header><span id="product1-name">日本住宅双isp 100M</span><span class="qty">0 可用</span></header>
        <div class="product-desc"><p>配置：1核 1G内存 20G存储</p></div>
        <footer><div class="product-pricing"><span class="price">¥59.00元</span><br/>月缴</div>
        <a href="/index.php/store/isp/isp-ntt">立即订购</a></footer>
      </div>
      <div class="product" id="product2">
        <header><span id="product2-name">日本住宅双isp 500M</span></header>
        <div class="product-desc"><p>配置：2核 2G内存 40G存储</p></div>
        <footer><div class="product-pricing">从开始<br/><span class="price">¥169.00元</span><br/>月缴</div>
        <a href="/index.php/store/isp/isp-pro">立即订购</a></footer>
      </div>
      <div class="product" id="product3">
        <header><span id="product3-name">日本家宽 1000M</span><span class="qty">-1 可用</span></header>
        <div class="product-desc"><p>配置：4核 8G内存<br/>交付后如果机器失联重装需支付100元手续费，另外首次收取100元初装费押金。</p></div>
        <footer><div class="product-pricing" id="product3-price"><span class="price">¥1499.00元</span><br/>月缴<br/><small>¥100.00 设置费</small></div>
        <a href="/index.php/store/isp/isp-1000m">立即订购</a></footer>
      </div>
      <div class="product" id="product4">
        <header><span id="product4-name">Quarterly Plan</span><span class="qty">-1 Available</span></header>
        <div class="product-desc"><p>2 vCPU / 2 GB RAM</p></div>
        <footer><div class="product-pricing"><span class="price">¥120元</span><br/>3个月</div>
        <a href="/index.php/store/isp/qtr-plan">Order Now</a></footer>
      </div>
      <div class="product" id="product5">
        <header><span id="product5-name">Biennial Plan</span><span class="qty">0 Available</span></header>
        <div class="product-desc"><p>2 vCPU / 4 GB RAM</p></div>
        <footer><div class="product-pricing"><span class="price">¥120元</span><br/>两年付</div>
        <a href="/index.php/store/isp/biennial-plan">Order Now</a></footer>
      </div>
      <div class="product" id="product6">
        <header><span id="product6-name">Monthly Single Char Plan</span><span class="qty">5 Available</span></header>
        <div class="product-desc"><p>1 vCPU / 1 GB RAM</p></div>
        <footer><div class="product-pricing"><span class="price">¥120元</span><br/>月</div>
        <a href="/index.php/store/isp/month-char-plan">Order Now</a></footer>
      </div>
      <div class="product" id="product7">
        <header><span id="product7-name">Multi Line Dual Price Plan</span></header>
        <div class="product-desc"><p>2 vCPU / 2 GB RAM</p></div>
        <footer><div class="product-pricing"><span class="price">¥120元</span>/月缴<br/>¥1200元/年缴</div>
        <a href="/index.php/store/isp/dual-price-plan">Order Now</a></footer>
      </div>
      <div class="product" id="product8">
        <header><span id="product8-name">Warranty Next Line Plan</span></header>
        <div class="product-desc"><p>2 vCPU / 2 GB RAM</p></div>
        <footer><div class="product-pricing"><span class="price">¥120元</span><br/>3年质保</div>
        <a href="/index.php/store/isp/warranty-plan">Order Now</a></footer>
      </div>
      <div class="product" id="product9">
        <header><span id="product9-name">Same Line Cycle Beats Second Price Cycle Node</span></header>
        <div class="product-desc"><p>2 vCPU / 2 GB RAM</p></div>
        <footer><div class="product-pricing"><span class="price">¥120元</span>/月缴<br/>¥1200元/<span class="price-cycle">年缴</span></div>
        <a href="/index.php/store/isp/same-line-cycle-plan">Order Now</a></footer>
      </div>
      <div class="product" id="product10">
        <header><span id="product10-name">Two Same Line Prices Stop Before Next Line Cycle</span></header>
        <div class="product-desc"><p>2 vCPU / 2 GB RAM</p></div>
        <footer><div class="product-pricing"><span class="price">¥120元</span> ¥1200元<br/>年缴</div>
        <a href="/index.php/store/isp/two-prices-same-line">Order Now</a></footer>
      </div>
    </div>`;
  const cleanText = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
  const rows = parseLagomProductList(
    xzSource,
    htmlResult(xzHtml, { finalUrl: xzSource.url }),
    "2026-12-04T00:00:00.000Z",
    {
      absoluteUrl: (b, h) => new URL(h, b).href,
      cleanText,
      nodeLines: (n) => (n?.structuredText || "").split(/\r?\n/).map(cleanText).filter(Boolean),
      parsePriceValue: (s) => {
        const m = String(s || "").match(/[0-9]+(?:\.[0-9]+)?/);
        return m ? Number(m[0]) : null;
      }
    }
  );
  assert.equal(rows.length, 10);
  const [fixed, starting, neg, quarterly, biennial, singleCharMonth, dualPrice, warrantyNext, sameLineBeatsNode, twoPricesSameLine] = rows;
  assert.equal(fixed.name, "日本住宅双isp 100M");
  assert.equal(fixed.status, "unavailable");
  assert.equal(fixed.stockCount, 0);
  assert.equal(priceQuote(fixed).baseOnly, false);
  assert.equal(priceQuote(fixed).monthly, 59);

  assert.equal(starting.name, "日本住宅双isp 500M");
  assert.equal(starting.status, "available");
  assert.equal(priceQuote(starting).baseOnly, true);
  assert.equal(priceQuote(starting).monthly, null);

  assert.equal(neg.status, "unknown");
  assert.equal(neg.stockCount, null);
  assert.equal(neg.price, "¥1499.00元/月缴");
  assert.equal(priceQuote(neg).monthly, 1499);

  assert.equal(quarterly.status, "unknown");
  assert.equal(quarterly.stockCount, null);
  assert.equal(quarterly.statusLabel, "库存待核验");
  assert.equal(quarterly.price, "¥120元/3个月");
  assert.equal(priceQuote(quarterly).monthly, 40);

  assert.equal(biennial.status, "unavailable");
  assert.equal(biennial.stockCount, 0);
  assert.equal(biennial.price, "¥120元/两年付");
  assert.equal(priceQuote(biennial).monthly, 5);

  assert.equal(singleCharMonth.status, "available");
  assert.equal(singleCharMonth.stockCount, 5);
  assert.equal(singleCharMonth.price, "¥120元/月");
  assert.equal(priceQuote(singleCharMonth).monthly, 120);

  assert.equal(dualPrice.price, "¥120元/月缴");
  assert.equal(priceQuote(dualPrice).monthly, 120);

  assert.equal(warrantyNext.price, "¥120元");
  assert.equal(priceQuote(warrantyNext).monthly, null);

  assert.equal(sameLineBeatsNode.price, "¥120元/月缴");
  assert.equal(priceQuote(sameLineBeatsNode).monthly, 120);

  assert.equal(twoPricesSameLine.price, "¥120元");
  assert.equal(priceQuote(twoPricesSameLine).monthly, null);
});

test("Jindouyun source config excludes non-VPS paths while retaining TWPX proxy VPS pages", () => {
  const sources = JSON.parse(readFileSync(new URL("../apps/collector/config/sources.json", import.meta.url), "utf8"));
  const jd = sources.find((s) => s.id === "catalog-jindouyun");
  assert.ok(jd);

  const navHtml = `
    <nav>
      <a href="/products/dedicated-china-direct/">Dedicated</a>
      <a href="/products/colocation/">Colocation</a>
      <a href="/products/proxy-china-direct/">China Direct Proxy VPS</a>
    </nav>`;
  const discovered = discoverCatalogLinks(navHtml, "https://www.nimbus.com.tw/", jd).map((l) => l.url);
  assert.ok(discovered.includes("https://www.nimbus.com.tw/products/proxy-china-direct/"));
  assert.ok(!discovered.some((u) => u.includes("/products/dedicated") || u.includes("/products/colocation")));

  const twpxHtml = `
    <section>
      <div class="package"><h3>TWPX-1</h3><div class="price">NT$ 1,200</div><div class="price-cycle">Monthly</div><ul><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB SSD</li></ul><a href="/cart?plan=twpx-1">Order</a></div>
      <div class="package"><h3>TWPX-2</h3><div class="price">NT$ 2,200</div><div class="price-cycle">Monthly</div><ul><li>2 vCPU</li><li>2 GB RAM</li><li>40 GB SSD</li></ul><a href="/cart?plan=twpx-2">Order</a></div>
      <div class="package"><h3>TWPX-4</h3><div class="price">NT$ 4,000</div><div class="price-cycle">Monthly</div><ul><li>4 vCPU</li><li>4 GB RAM</li><li>80 GB SSD</li></ul><a href="/cart?plan=twpx-4">Order</a></div>
      <div class="package"><h3>TWPX-8</h3><div class="price">NT$ 7,500</div><div class="price-cycle">Monthly</div><ul><li>8 vCPU</li><li>8 GB RAM</li><li>160 GB SSD</li></ul><a href="/cart?plan=twpx-8">Order</a></div>
    </section>`;
  const parsed = parseCatalogPage(jd, htmlResult(twpxHtml, { finalUrl: "https://www.nimbus.com.tw/products/proxy-china-direct/" }), { baseRecord });
  assert.deepEqual(parsed.map((r) => r.name), ["TWPX-1", "TWPX-2", "TWPX-4", "TWPX-8"]);
  assert.deepEqual(
    parseCatalogPage(jd, htmlResult(twpxHtml, { finalUrl: "https://www.nimbus.com.tw/products/dedicated-china-direct/" }), { baseRecord }),
    []
  );
});

test("Panstar catalog paces static Next.js chunks at 300ms while preserving 1200ms API interval end-to-end", async () => {
  const intervals = [];
  const pSource = {
    id: "catalog-panstar",
    providerId: "panstar",
    provider: "PanstarCloud",
    category: "unclassified",
    adapter: "public_catalog",
    catalogFormat: "panstar",
    url: "https://panstar.ai/pricing",
    requestIntervalMs: 1200
  };
  const rawKey = Buffer.alloc(32, 7);
  const keyB64 = rawKey.toString("base64");
  const cryptoKey = await webcrypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
  const encryptPayload = async (data) => {
    const iv = Buffer.alloc(12, 3);
    const plaintext = Buffer.from(JSON.stringify({ code: 0, data }), "utf8");
    const encrypted = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, plaintext);
    return {
      headers: { "x-api-encrypt": "1", "x-api-encrypt-alg": "AES-GCM", "x-api-encrypt-iv": iv.toString("base64") },
      html: JSON.stringify({ ciphertext: Buffer.from(encrypted).toString("base64") })
    };
  };
  const rows = await monitorPanstarCatalog(pSource, {
    baseRecord,
    blockedRecord: (s, r, e) => ({ status: "blocked", evidence: e }),
    errorRecord: (s, e) => ({ status: "error", error: e.message }),
    fetchHtml: async (src, url) => {
      intervals.push({ url, interval: src.requestIntervalMs });
      if (url.endsWith("/regions")) {
        return { ok: true, statusCode: 200, finalUrl: url, ...(await encryptPayload([{ id: 1, name: "Hong Kong", icon: "HK", status: 0 }])) };
      }
      if (url.includes("/products-by-region")) {
        return { ok: true, statusCode: 200, finalUrl: url, ...(await encryptPayload([{ id: 10, name: "HK BGP", productLine: "CLASSIC_CLOUD_SERVER", status: 0 }])) };
      }
      if (url.includes("/plans")) {
        return {
          ok: true,
          statusCode: 200,
          finalUrl: url,
          ...(await encryptPayload([{ id: 101, name: "HK-1C1G", cycle: 1, monthlyPrice: 500, cpu: 1, memory: 1024, disk: 20, stockAvailable: true, status: 0 }]))
        };
      }
      if (url.endsWith("/pricing")) {
        return {
          ok: true,
          statusCode: 200,
          finalUrl: url,
          headers: {},
          html: `<script src="/_next/static/chunks/app-key.js"></script>`
        };
      }
      return {
        ok: true,
        statusCode: 200,
        finalUrl: url,
        headers: {},
        html: `const h = "X-Api-Encrypt"; const a = "AES-GCM"; const k = "${keyB64}".trim();`
      };
    }
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].diagnostic, undefined);
  assert.equal(rows[0].name, "HK-1C1G");
  const regionCall = intervals.find((x) => x.url.endsWith("/regions"));
  const chunkCall = intervals.find((x) => x.url.includes("/_next/static/chunks/"));
  const productsCall = intervals.find((x) => x.url.includes("/products-by-region"));
  const plansCall = intervals.find((x) => x.url.includes("/plans"));
  assert.equal(regionCall?.interval, 1200);
  assert.equal(chunkCall?.interval, 300);
  assert.equal(productsCall?.interval, 1200);
  assert.equal(plansCall?.interval, 1200);
});

test("public catalog deduplicates root homepage cards against discovered store subpages without dropping distinct plans", async () => {
  const attSource = {
    id: "catalog-attvps-test",
    providerId: "attvps",
    provider: "ATTVPS",
    url: "https://attvps.example/",
    currency: "USD",
    adapter: "public_catalog",
    maxPages: 4
  };
  const attHome = `
    <html><head><title>ATTVPS US</title></head><body>
      <a href="/store/us-fixed-home-ip-vps">US Fixed Home IP VPS</a>
      <div class="package">
        <h3 class="package-title">基础版</h3>
        <div class="price">$28.88</div><div class="price-cycle">/ 月</div>
        <ul><li>✓2 核 vCore</li><li>✓4GB DDR4 内存</li><li>✓20GB NVMe 高速存储</li><li>✓独享 50 Mbps 带宽</li></ul>
        <a href="/cart.php?a=add&pid=1">立即订购</a>
      </div>
      <div class="package">
        <h3 class="package-title">标准版</h3>
        <div class="price">$35.88</div><div class="price-cycle">/ 月</div>
        <ul><li>✓4 核 vCore</li><li>✓8GB DDR4 内存</li><li>✓50GB NVMe 高速存储</li><li>✓独享 50 Mbps 带宽</li></ul>
        <a href="/cart.php?a=add&pid=2">立即订购</a>
      </div>
      <div class="package">
        <h3 class="package-title">首页独有版</h3>
        <div class="price">$19.99</div><div class="price-cycle">/ 月</div>
        <ul><li>1 核 vCore</li><li>2GB RAM</li><li>10GB NVMe</li></ul>
        <a href="/cart.php?a=add&pid=9">立即订购</a>
      </div>
    </body></html>`;
  const attStoreUrl = "https://attvps.example/store/us-fixed-home-ip-vps";
  const attStore = `
    <html><head><title>US Fixed Home IP VPS</title></head><body>
      <div class="package">
        <h3 class="package-title">基础版</h3>
        <div class="price">$28.88</div><div class="price-cycle">/月</div>
        <ul><li>2 核 vCore</li><li>4GB DDR4 内存</li><li>20GB NVMe 高速存储</li><li>独享 50 Mbps 带宽</li></ul>
        <a href="/store/us-fixed-home-ip-vps/basic">立即订购</a>
      </div>
      <div class="package">
        <h3 class="package-title">标准版</h3>
        <div class="price">$35.88</div><div class="price-cycle">/月</div>
        <ul><li>4 核 vCore</li><li>8GB DDR4 内存</li><li>50GB NVMe 高速存储</li><li>独享 50 Mbps 带宽</li></ul>
        <a href="/store/us-fixed-home-ip-vps/standard">立即订购</a>
      </div>
    </body></html>`;
  const attCalls = [];
  const attRows = await monitorPublicCatalog(
    attSource,
    helpers(
      {
        [attSource.url]: htmlResult(attHome, { finalUrl: attSource.url }),
        [attStoreUrl]: htmlResult(attStore, { finalUrl: attStoreUrl })
      },
      attCalls
    )
  );
  assert.equal(attRows.length, 3);
  const basic = attRows.find((r) => r.name === "基础版");
  const standard = attRows.find((r) => r.name === "标准版");
  const homeOnly = attRows.find((r) => r.name === "首页独有版");
  assert.equal(basic?.sourceUrl, attStoreUrl);
  assert.equal(basic?.orderUrl, "https://attvps.example/store/us-fixed-home-ip-vps/basic");
  assert.equal(standard?.sourceUrl, attStoreUrl);
  assert.equal(standard?.orderUrl, "https://attvps.example/store/us-fixed-home-ip-vps/standard");
  assert.equal(homeOnly?.sourceUrl, attSource.url);

  // Stale marketing homepage claiming "available" must yield to billing subpage reporting Sold Out.
  const taxiSource = {
    id: "catalog-taxi-test",
    providerId: "vpstaxi",
    provider: "VPSTAXI",
    url: "https://taxi.example/",
    adapter: "public_catalog",
    maxPages: 4
  };
  const taxiPortalUrl = "https://taxi.example/order/main/packages/vps/?group_id=4";
  const taxiHome = `
    <html><head><title>VPSTAXI</title></head><body>
      <a href="/order/main/packages/vps/?group_id=4">VPS Packages</a>
      <div class="package">
        <h3 class="package-title">LA 512M</h3>
        <div class="price">$3</div><div class="price-cycle">/ month</div>
        <ul><li>1 vCPU</li><li>512 MB RAM</li><li>10 GB SSD</li></ul>
        <a href="/order/config/index/vps/?group_id=4&pricing_id=7">Order now</a>
      </div>
    </body></html>`;
  const taxiPortal = `
    <html><head><title>Order VPS</title></head><body>
      <div class="package">
        <h3 class="package-title">LA 512M</h3>
        <div class="price">$3.00</div><div class="price-cycle">/mo</div>
        <ul><li>1 vCPU</li><li>512 MB RAM</li><li>10 GB SSD</li></ul>
        <p>Sold Out</p>
      </div>
    </body></html>`;
  const taxiRows = await monitorPublicCatalog(
    taxiSource,
    helpers(
      {
        [taxiSource.url]: htmlResult(taxiHome, { finalUrl: taxiSource.url }),
        [taxiPortalUrl]: htmlResult(taxiPortal, { finalUrl: taxiPortalUrl })
      },
      []
    )
  );
  assert.equal(taxiRows.length, 1);
  assert.equal(taxiRows[0].sourceUrl, taxiPortalUrl);
  assert.equal(taxiRows[0].status, "unavailable");
  assert.equal(taxiRows[0].stockCount, 0);

  // Distinct plans sharing the same name across different regions, cycles, or specs must NEVER be collapsed.
  const distinctSource = {
    id: "catalog-distinct-test",
    providerId: "distinct",
    provider: "Distinct",
    url: "https://distinct.example/",
    currency: "USD",
    adapter: "public_catalog",
    maxPages: 4
  };
  const distinctSubUrl = "https://distinct.example/store/jp-vps";
  const distinctHome = `
    <html><head><title>Distinct</title></head><body>
      <a href="/store/jp-vps">Japan VPS</a>
      <div class="package">
        <h3 class="package-title">Starter</h3>
        <div class="price">$10.00</div><div class="price-cycle">/ month</div>
        <ul><li>Location: Los Angeles</li><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li></ul>
        <a href="/cart.php?a=add&pid=11">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Pro</h3>
        <div class="price">$10.00</div><div class="price-cycle">/ month</div>
        <ul><li>Location: Tokyo</li><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li></ul>
        <a href="/cart.php?a=add&pid=12">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Annual</h3>
        <div class="price">$10.00</div><div class="price-cycle">/ year</div>
        <ul><li>Location: Tokyo</li><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB NVMe</li></ul>
        <a href="/cart.php?a=add&pid=13">Order now</a>
      </div>
    </body></html>`;
  const distinctSub = `
    <html><head><title>Japan VPS</title></head><body>
      <div class="package">
        <h3 class="package-title">Starter</h3>
        <div class="price">$10.00</div><div class="price-cycle">/ month</div>
        <ul><li>Location: Tokyo</li><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li></ul>
        <a href="/store/jp-vps/starter">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Pro</h3>
        <div class="price">$10.00</div><div class="price-cycle">/ month</div>
        <ul><li>Location: Tokyo</li><li>4 vCPU</li><li>8 GB RAM</li><li>80 GB NVMe</li></ul>
        <a href="/store/jp-vps/pro">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Annual</h3>
        <div class="price">$10.00</div><div class="price-cycle">/ month</div>
        <ul><li>Location: Tokyo</li><li>1 vCPU</li><li>1 GB RAM</li><li>20 GB NVMe</li></ul>
        <a href="/store/jp-vps/annual">Order now</a>
      </div>
    </body></html>`;
  const distinctRows = await monitorPublicCatalog(
    distinctSource,
    helpers(
      {
        [distinctSource.url]: htmlResult(distinctHome, { finalUrl: distinctSource.url }),
        [distinctSubUrl]: htmlResult(distinctSub, { finalUrl: distinctSubUrl })
      },
      []
    )
  );
  assert.equal(distinctRows.length, 6);

  // When a non-storefront marketing subpage has no order link/stock while root has a real order link, keep root.
  const mktSource = {
    id: "catalog-mkt-test",
    providerId: "mkt",
    provider: "Mkt",
    url: "https://mkt.example/",
    currency: "USD",
    adapter: "public_catalog",
    maxPages: 4
  };
  const mktSubUrl = "https://mkt.example/vps";
  const mktHome = `
    <html><head><title>Mkt US</title></head><body>
      <a href="/vps">VPS Overview</a>
      <div class="package">
        <h3 class="package-title">Basic</h3>
        <div class="price">$15.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li></ul>
        <a href="/cart.php?a=add&pid=1">Order now</a>
      </div>
    </body></html>`;
  const mktSub = `
    <html><head><title>Mkt US VPS</title></head><body>
      <div class="package">
        <h3 class="package-title">Basic</h3>
        <div class="price">$15.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li></ul>
      </div>
    </body></html>`;
  const mktRows = await monitorPublicCatalog(
    mktSource,
    helpers(
      {
        [mktSource.url]: htmlResult(mktHome, { finalUrl: mktSource.url }),
        [mktSubUrl]: htmlResult(mktSub, { finalUrl: mktSubUrl })
      },
      []
    )
  );
  assert.equal(mktRows.length, 1);
  assert.equal(mktRows[0].sourceUrl, mktSource.url);
  assert.equal(mktRows[0].orderUrl, "https://mkt.example/cart.php?a=add&pid=1");
  assert.equal(mktRows[0].status, "available");

  // Finding #2 & #7: Root vs subpage with conflicting official PIDs (pid=11 vs pid=12) or conflicting bandwidth (100 Mbps vs 1 Gbps) must keep both.
  const pidSource = {
    id: "catalog-pid-conflict",
    providerId: "pidc",
    provider: "PidC",
    url: "https://pidc.example/",
    currency: "USD",
    adapter: "public_catalog",
    maxPages: 4
  };
  const pidSubUrl = "https://pidc.example/store/us";
  const pidHome = `
    <html><head><title>PidC US</title></head><body>
      <a href="/store/us">US Store</a>
      <div class="package">
        <h3 class="package-title">Standard</h3>
        <div class="price">$12.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li><li>100 Mbps</li></ul>
        <a href="/cart.php?a=add&pid=11">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Speed</h3>
        <div class="price">$18.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li><li>100 Mbps</li></ul>
        <a href="/cart.php?a=add&pid=21">Order now</a>
      </div>
    </body></html>`;
  const pidSub = `
    <html><head><title>PidC US Store</title></head><body>
      <div class="package">
        <h3 class="package-title">Standard</h3>
        <div class="price">$12.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li><li>100 Mbps</li></ul>
        <a href="/cart.php?a=add&pid=12">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Speed</h3>
        <div class="price">$18.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li><li>1 Gbps</li></ul>
        <a href="/store/us/speed">Order now</a>
      </div>
    </body></html>`;
  const pidRows = await monitorPublicCatalog(
    pidSource,
    helpers(
      {
        [pidSource.url]: htmlResult(pidHome, { finalUrl: pidSource.url }),
        [pidSubUrl]: htmlResult(pidSub, { finalUrl: pidSubUrl })
      },
      []
    )
  );
  assert.equal(pidRows.length, 4);

  // R2 #1, #2, #3: Distinct same-family order slugs (/basic-linux vs /basic-windows), distinct quickcart IDs (59 vs 60),
  // distinct raw billing units (/日 vs /周), and SATA SSD vs SSD+HDD must NEVER be collapsed.
  const r2Source = {
    id: "catalog-r2-guards",
    providerId: "r2g",
    provider: "R2G",
    url: "https://r2g.example/",
    currency: "USD",
    adapter: "public_catalog",
    maxPages: 4
  };
  const r2SubUrl = "https://r2g.example/store/us";
  const r2Home = `
    <html><head><title>R2G US</title></head><body>
      <a href="/store/us">US Store</a>
      <div class="package">
        <h3 class="package-title">Basic</h3>
        <div class="price">$15.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li></ul>
        <a href="/store/us/basic-linux">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Quick</h3>
        <div class="price">$25.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li></ul>
        <a href="/?cmd=module&module=quickcart&id=59">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Short</h3>
        <div class="price">$10.00</div><div class="price-cycle">/日</div>
        <ul><li>1 vCPU</li><li>2 GB RAM</li><li>20 GB NVMe</li></ul>
        <a href="/cart.php?a=add&pid=31">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">DiskTier</h3>
        <div class="price">$12.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB SATA SSD</li></ul>
        <a href="/cart.php?a=add&pid=41">Order now</a>
      </div>
    </body></html>`;
  const r2Sub = `
    <html><head><title>R2G US Store</title></head><body>
      <div class="package">
        <h3 class="package-title">Basic</h3>
        <div class="price">$15.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li></ul>
        <a href="/store/us/basic-windows">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Quick</h3>
        <div class="price">$25.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB NVMe</li></ul>
        <a href="/?cmd=module&module=quickcart&id=60">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">Short</h3>
        <div class="price">$10.00</div><div class="price-cycle">/周</div>
        <ul><li>1 vCPU</li><li>2 GB RAM</li><li>20 GB NVMe</li></ul>
        <a href="/store/us/short-weekly">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">DiskTier</h3>
        <div class="price">$12.00</div><div class="price-cycle">/ month</div>
        <ul><li>2 vCPU</li><li>4 GB RAM</li><li>40 GB SSD + HDD</li></ul>
        <a href="/store/us/disktier-hybrid">Order now</a>
      </div>
    </body></html>`;
  const r2Rows = await monitorPublicCatalog(
    r2Source,
    helpers(
      {
        [r2Source.url]: htmlResult(r2Home, { finalUrl: r2Source.url }),
        [r2SubUrl]: htmlResult(r2Sub, { finalUrl: r2SubUrl })
      },
      []
    )
  );
  assert.equal(r2Rows.length, 8);

  // R3 #1 & #2: Distinct pricing_id (7 vs 8) and /30d vs /90d must return 2 rows; Weekly vs / 1 week must dedup to 1 row.
  const r3Source = {
    id: "catalog-r3-guards",
    providerId: "r3g",
    provider: "R3G",
    url: "https://r3g.example/",
    currency: "USD",
    adapter: "public_catalog",
    maxPages: 4
  };
  const r3SubUrl = "https://r3g.example/store/us";
  const r3Home = `
    <html><head><title>R3G US</title></head><body>
      <a href="/store/us">US Store</a>
      <div class="package">
        <h3 class="package-title">TaxiPlan</h3>
        <div class="price">$3.00</div><div class="price-cycle">/ month</div>
        <ul><li>1 vCPU</li><li>512 MB RAM</li><li>10 GB SSD</li></ul>
        <a href="/order/config/index/vps/?group_id=4&pricing_id=7">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">DayTerm</h3>
        <div class="price">$10.00</div><div class="price-cycle">/30d</div>
        <ul><li>1 vCPU</li><li>2 GB RAM</li><li>20 GB NVMe</li></ul>
        <a href="/cart.php?a=add&pid=51">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">WeekMirror</h3>
        <div class="price">$10.00</div><div class="price-cycle">Weekly</div>
        <ul><li>1 vCPU</li><li>2 GB RAM</li><li>20 GB NVMe</li></ul>
        <a href="/cart.php?a=add&pid=61">Order now</a>
      </div>
    </body></html>`;
  const r3Sub = `
    <html><head><title>R3G US Store</title></head><body>
      <div class="package">
        <h3 class="package-title">TaxiPlan</h3>
        <div class="price">$3.00</div><div class="price-cycle">/ month</div>
        <ul><li>1 vCPU</li><li>512 MB RAM</li><li>10 GB SSD</li></ul>
        <a href="/order/config/index/vps/?group_id=4&pricing_id=8">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">DayTerm</h3>
        <div class="price">$10.00</div><div class="price-cycle">/90d</div>
        <ul><li>1 vCPU</li><li>2 GB RAM</li><li>20 GB NVMe</li></ul>
        <a href="/store/us/dayterm-90d">Order now</a>
      </div>
      <div class="package">
        <h3 class="package-title">WeekMirror</h3>
        <div class="price">$10.00</div><div class="price-cycle">/ 1 week</div>
        <ul><li>1 vCPU</li><li>2 GB RAM</li><li>20 GB NVMe</li></ul>
        <a href="/store/us/weekmirror">Order now</a>
      </div>
    </body></html>`;
  const r3Rows = await monitorPublicCatalog(
    r3Source,
    helpers(
      {
        [r3Source.url]: htmlResult(r3Home, { finalUrl: r3Source.url }),
        [r3SubUrl]: htmlResult(r3Sub, { finalUrl: r3SubUrl })
      },
      []
    )
  );
  assert.equal(r3Rows.filter((r) => r.name === "TaxiPlan").length, 2);
  assert.equal(r3Rows.filter((r) => r.name === "DayTerm").length, 2);
  assert.equal(r3Rows.filter((r) => r.name === "WeekMirror").length, 1);
  assert.equal(r3Rows.find((r) => r.name === "WeekMirror")?.sourceUrl, r3SubUrl);
});
