import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CollectionState } from "../src/state/collection-db.js";
import { diffRuns } from "../src/events/radar-events.js";
import { compatibleSpecs, samePriceAndCycle } from "../src/plan-dedup.js";

function withTempState(t) {
  const dir = mkdtempSync(join(tmpdir(), "resnode-plan-dedup-"));
  const state = new CollectionState(join(dir, "collection.sqlite"));
  t.after(() => {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return state;
}

function commitSource(state, source, records, attemptedAt, cycleAt = attemptedAt) {
  const plan = state.planSource(source, records, attemptedAt, cycleAt, { includeHistory: true });
  state.commitBatch([plan]);
  return plan;
}

test("CollectionState suppresses superseded historical duplicates across orderUrl flips, root-vs-subpage ghosts, failed crawls, and cache reuse", (t) => {
  const state = withTempState(t);

  // 1) Same-page orderUrl <-> null flip (yunyoo restock & bage sellout)
  const yunyoo = { id: "catalog-yunyoo", provider: "Yunyoo", pollIntervalMinutes: 60 };
  const t1 = "2026-12-07T10:00:00.000Z";
  const t2 = "2026-12-08T01:00:00.000Z";
  const t3 = "2026-12-08T01:20:00.000Z";
  commitSource(
    state,
    yunyoo,
    [
      {
        id: "catalog-yunyoo:plan:soldout-hash",
        sourceId: yunyoo.id,
        providerId: "yunyoo",
        provider: "Yunyoo",
        adapter: "public_catalog",
        sourceUrl: "https://yunyoo.cc/cart?fid=5&gid=30",
        name: "美国堪萨斯 TCVM - Mini",
        region: "美国",
        hardware: "CPU : 1核心 / 内存 : 1GB / 系统盘 : 20GB",
        price: "起价 ¥15.99 /月",
        priceValue: 15.99,
        currency: "CNY",
        status: "unavailable",
        stockCount: 0,
        orderUrl: null,
        observedAt: t1,
        raw: { catalogPage: "https://yunyoo.cc/cart?fid=5&gid=30" }
      },
      {
        id: "catalog-yunyoo:plan:other-missing",
        sourceId: yunyoo.id,
        providerId: "yunyoo",
        provider: "Yunyoo",
        adapter: "public_catalog",
        sourceUrl: "https://yunyoo.cc/cart?fid=5&gid=99",
        name: "日本东京 TCVM - Pro",
        region: "日本",
        hardware: "2 核心 / 2GB / 40GB",
        price: "¥39.99 /月",
        priceValue: 39.99,
        currency: "CNY",
        status: "available",
        stockCount: 3,
        orderUrl: "https://yunyoo.cc/cart?action=configureproduct&pid=999",
        observedAt: t1,
        raw: { catalogPage: "https://yunyoo.cc/cart?fid=5&gid=99" }
      }
    ],
    t1
  );

  // Restock gives the same plan an orderUrl -> new plan ID; old soldout-hash must NOT resurrect alongside it,
  // while genuinely missing plan (日本东京 TCVM - Pro) MUST still be retained as historical.
  const yunyooLive = commitSource(
    state,
    yunyoo,
    [
      {
        id: "catalog-yunyoo:plan:live-pid-159",
        sourceId: yunyoo.id,
        providerId: "yunyoo",
        provider: "Yunyoo",
        adapter: "public_catalog",
        sourceUrl: "https://yunyoo.cc/cart?fid=5&gid=30",
        name: "美国堪萨斯 TCVM - Mini",
        region: "美国",
        hardware: "CPU : 1核心 / 内存 : 1GB / 系统盘 : 20GB",
        price: "起价 ¥15.99 /月",
        priceValue: 15.99,
        currency: "CNY",
        status: "available",
        stockCount: null,
        orderUrl: "https://yunyoo.cc/cart?action=configureproduct&pid=159",
        observedAt: t2,
        raw: { catalogPage: "https://yunyoo.cc/cart?fid=5&gid=30" }
      }
    ],
    t2
  );
  assert.deepEqual(
    yunyooLive.records.map((r) => r.id).sort(),
    ["catalog-yunyoo:plan:live-pid-159", "catalog-yunyoo:plan:other-missing"]
  );

  // Cache reuse branch (reusedFromCache: true) must also suppress the superseded soldout-hash.
  const cached = state.reusableProductsForSource(yunyoo, t3);
  assert.ok(cached, "should be reusable within pollIntervalMinutes");
  const yunyooCached = state.planSource(yunyoo, cached.records, t3, t3, {
    reusedFromCache: true,
    includeHistory: true
  });
  assert.deepEqual(
    yunyooCached.records.map((r) => r.id).sort(),
    ["catalog-yunyoo:plan:live-pid-159", "catalog-yunyoo:plan:other-missing"]
  );

  // 2) Root homepage historical ghost vs live store subpage (ATTVPS post-deploy upgrade)
  const att = { id: "catalog-attvps", provider: "ATTVPS" };
  commitSource(
    state,
    att,
    [
      {
        id: "catalog-attvps:plan:root-pid-1",
        sourceId: att.id,
        providerId: "attvps",
        provider: "ATTVPS",
        adapter: "public_catalog",
        sourceUrl: "https://attvps.com/",
        name: "基础版",
        region: "美国",
        hardware: "✓2 核 vCore / ✓4GB DDR4 内存 / ✓20GB NVMe",
        price: "$28.88 / 月",
        priceValue: 28.88,
        currency: "USD",
        status: "available",
        stockCount: null,
        orderUrl: "https://attvps.com/cart.php?a=add&pid=1",
        observedAt: t1,
        raw: { catalogPage: "https://attvps.com/" }
      },
      {
        id: "catalog-attvps:plan:store-basic",
        sourceId: att.id,
        providerId: "attvps",
        provider: "ATTVPS",
        adapter: "public_catalog",
        sourceUrl: "https://attvps.com/store/us-fixed-home-ip-vps",
        name: "基础版",
        region: "美国",
        hardware: "2 核 vCore / 4GB DDR4 内存 / 20GB NVMe",
        price: "$28.88 /月",
        priceValue: 28.88,
        currency: "USD",
        status: "available",
        stockCount: null,
        orderUrl: "https://attvps.com/store/us-fixed-home-ip-vps/basic",
        observedAt: t1,
        raw: { catalogPage: "https://attvps.com/store/us-fixed-home-ip-vps" }
      }
    ],
    t1
  );
  const attAfter = commitSource(
    state,
    att,
    [
      {
        id: "catalog-attvps:plan:store-basic",
        sourceId: att.id,
        providerId: "attvps",
        provider: "ATTVPS",
        adapter: "public_catalog",
        sourceUrl: "https://attvps.com/store/us-fixed-home-ip-vps",
        name: "基础版",
        region: "美国",
        hardware: "2 核 vCore / 4GB DDR4 内存 / 20GB NVMe",
        price: "$28.88 /月",
        priceValue: 28.88,
        currency: "USD",
        status: "available",
        stockCount: null,
        orderUrl: "https://attvps.com/store/us-fixed-home-ip-vps/basic",
        observedAt: t2,
        raw: { catalogPage: "https://attvps.com/store/us-fixed-home-ip-vps" }
      }
    ],
    t2
  );
  assert.deepEqual(
    attAfter.records.map((r) => r.id),
    ["catalog-attvps:plan:store-basic"]
  );

  // 3) Same-page one-sided missing cycle (jindouyun NT$ 600 vs NT$ 600 / 月)
  const jd = { id: "catalog-jindouyun", provider: "Jindouyun" };
  commitSource(
    state,
    jd,
    [
      {
        id: "catalog-jindouyun:plan:old-twcd1",
        sourceId: jd.id,
        providerId: "jindouyun",
        provider: "Jindouyun",
        adapter: "public_catalog",
        sourceUrl: "https://www.nimbus.com.tw/products/cloud-hosting-china-direct/",
        name: "TWCD1",
        region: "英国",
        hardware: "25 GB SSD",
        price: "NT$ 600 / 月",
        priceValue: 600,
        currency: "TWD",
        status: "available",
        stockCount: null,
        orderUrl: "https://portal.nimbus.com.tw/index.php?rp=/store/china-direct/twcd1",
        observedAt: t1,
        raw: { catalogPage: "https://www.nimbus.com.tw/products/cloud-hosting-china-direct/" }
      }
    ],
    t1
  );
  const jdLive = commitSource(
    state,
    jd,
    [
      {
        id: "catalog-jindouyun:plan:new-twcd1",
        sourceId: jd.id,
        providerId: "jindouyun",
        provider: "Jindouyun",
        adapter: "public_catalog",
        sourceUrl: "https://www.nimbus.com.tw/products/cloud-hosting-china-direct/",
        name: "TWCD1",
        region: null,
        hardware: "1 Core / 25 GB SSD",
        price: "NT$ 600",
        priceValue: 600,
        currency: "TWD",
        status: "unknown",
        stockCount: null,
        orderUrl: null,
        observedAt: t2,
        raw: { catalogPage: "https://www.nimbus.com.tw/products/cloud-hosting-china-direct/" }
      }
    ],
    t2
  );
  assert.deepEqual(
    jdLive.records.map((r) => r.id),
    ["catalog-jindouyun:plan:new-twcd1"]
  );

  // 4) Failed/blocked crawl where two historical IDs exist for the same plan (novixlink / bestvm):
  //    must keep ONLY the newest historical observation.
  const novix = { id: "catalog-novixlink", provider: "NovixLink" };
  const tOld = "2026-12-03T07:00:00.000Z";
  const tNew = "2026-12-04T07:00:00.000Z";
  commitSource(
    state,
    novix,
    [
      {
        id: "catalog-novixlink:plan:with-order",
        sourceId: novix.id,
        providerId: "novixlink",
        provider: "NovixLink",
        adapter: "public_catalog",
        sourceUrl: "https://novixlink.com/store/ipvps",
        name: "LAX-IDC Lite",
        region: "美国",
        hardware: "1 vCPU / 768 MB RAM / 10 GB SSD",
        price: "$4.99 月缴",
        priceValue: 4.99,
        currency: "USD",
        status: "available",
        stockCount: null,
        orderUrl: "https://novixlink.com/store/ipvps/lax-idcl-lite",
        observedAt: tOld,
        raw: { catalogPage: "https://novixlink.com/store/ipvps" }
      }
    ],
    tOld
  );
  commitSource(
    state,
    novix,
    [
      {
        id: "catalog-novixlink:plan:without-order",
        sourceId: novix.id,
        providerId: "novixlink",
        provider: "NovixLink",
        adapter: "public_catalog",
        sourceUrl: "https://novixlink.com/store/ipvps",
        name: "LAX-IDC Lite",
        region: "美国",
        hardware: "1 vCPU / 768 MB RAM / 10 GB SSD",
        price: "起价 $4.99 月缴",
        priceValue: 4.99,
        currency: "USD",
        status: "unavailable",
        stockCount: 0,
        orderUrl: null,
        observedAt: tNew,
        raw: { catalogPage: "https://novixlink.com/store/ipvps" }
      }
    ],
    tNew
  );
  const novixBlocked = state.planSource(
    novix,
    [
      {
        id: "catalog-novixlink:diagnostic",
        sourceId: novix.id,
        provider: "NovixLink",
        diagnostic: true,
        status: "blocked",
        error: "HTTP 403"
      }
    ],
    t2,
    t2,
    { includeHistory: true }
  );
  const novixPlans = novixBlocked.records.filter((r) => !r.diagnostic);
  assert.equal(novixPlans.length, 1);
  assert.equal(novixPlans[0].id, "catalog-novixlink:plan:without-order");
  assert.equal(novixPlans[0].raw?.historical, true);

  // 5) Anti-false-positive guards: distinct vendor PIDs, distinct billing cycles, and distinct regions MUST stay separate.
  const pqs = { id: "catalog-pqs", provider: "PQS" };
  commitSource(
    state,
    pqs,
    [
      {
        id: "catalog-pqs:pid:789",
        sourceId: pqs.id,
        providerId: "pqs",
        provider: "PQS",
        adapter: "public_catalog",
        sourceUrl: "https://www.pqs.pw/index.php?m=pqs_orderform",
        name: "香港 HKT 家寬 · S",
        region: "香港",
        hardware: "2 vCPU / 2 GB RAM / 10 GB SSD",
        price: "TWD 2469/月",
        priceValue: 2469,
        currency: "TWD",
        status: "unavailable",
        stockCount: 0,
        orderUrl: null,
        observedAt: t1,
        raw: { pid: "789" }
      }
    ],
    t1
  );
  const pqsLive = commitSource(
    state,
    pqs,
    [
      {
        id: "catalog-pqs:pid:665",
        sourceId: pqs.id,
        providerId: "pqs",
        provider: "PQS",
        adapter: "public_catalog",
        sourceUrl: "https://www.pqs.pw/index.php?m=pqs_orderform",
        name: "香港 HKT 家寬 · S",
        region: "香港",
        hardware: "2 vCPU / 2 GB RAM / 10 GB SSD",
        price: "TWD 2469/月",
        priceValue: 2469,
        currency: "TWD",
        status: "available",
        stockCount: 13,
        orderUrl: "https://www.pqs.pw/cart.php?a=add&pid=665",
        observedAt: t2,
        raw: { pid: "665" }
      }
    ],
    t2
  );
  assert.deepEqual(
    pqsLive.records.map((r) => r.id).sort(),
    ["catalog-pqs:pid:665", "catalog-pqs:pid:789"]
  );
});

test("R1 review regressions: city regions, distinct same-page order URLs, whole-source/root-only failure, cached duplicates, non-monthly cycles, and storage/bandwidth specs", (t) => {
  const state = withTempState(t);
  const t1 = "2026-12-07T10:00:00.000Z";
  const t2 = "2026-12-08T01:00:00.000Z";
  const t3 = "2026-12-08T01:20:00.000Z";

  // Finding #1: Same-name different city regions (LA soldout -> SJ available) must NOT suppress LA history or emit false restock.
  const citySrc = { id: "catalog-city", provider: "CityVPS" };
  const laPlan = {
    id: "catalog-city:plan:la-basic",
    sourceId: citySrc.id,
    providerId: "cityvps",
    provider: "CityVPS",
    adapter: "public_catalog",
    sourceUrl: "https://city.example/store/us",
    name: "Basic",
    region: "美国",
    regions: ["美国 · 洛杉矶"],
    hardware: "2 vCPU / 4 GB RAM / 40 GB NVMe",
    bandwidth: "100 Mbps",
    price: "$20.00 / month",
    priceValue: 20,
    currency: "USD",
    status: "unavailable",
    stockCount: 0,
    orderUrl: null,
    observedAt: t1,
    raw: { catalogPage: "https://city.example/store/us" }
  };
  const sjPlan = {
    ...laPlan,
    id: "catalog-city:plan:sj-basic",
    regions: ["美国 · 圣何塞"],
    status: "available",
    stockCount: 5,
    orderUrl: "https://city.example/store/us/sj-basic",
    observedAt: t2
  };
  const cityRun1 = commitSource(state, citySrc, [laPlan], t1);
  const cityRun2 = commitSource(state, citySrc, [sjPlan], t2);
  assert.deepEqual(
    cityRun2.records.map((r) => r.id).sort(),
    ["catalog-city:plan:la-basic", "catalog-city:plan:sj-basic"]
  );
  const cityEvents = diffRuns(
    { generatedAt: t1, products: cityRun1.records },
    { generatedAt: t2, products: cityRun2.records }
  );
  assert.equal(cityEvents.length, 0);

  // Finding #3: Same-page distinct product-specific orderUrls (/basic-linux vs /basic-windows) must keep missing sibling history.
  const osSrc = { id: "catalog-os", provider: "OsVPS" };
  const linuxPlan = {
    id: "catalog-os:plan:linux",
    sourceId: osSrc.id,
    providerId: "osvps",
    provider: "OsVPS",
    adapter: "public_catalog",
    sourceUrl: "https://os.example/store/us",
    name: "Basic",
    region: "美国",
    hardware: "2 vCPU / 4 GB RAM / 40 GB NVMe",
    price: "$15.00 / month",
    priceValue: 15,
    currency: "USD",
    status: "available",
    stockCount: null,
    orderUrl: "https://os.example/store/us/basic-linux",
    observedAt: t1,
    raw: { catalogPage: "https://os.example/store/us" }
  };
  const winPlan = {
    ...linuxPlan,
    id: "catalog-os:plan:windows",
    orderUrl: "https://os.example/store/us/basic-windows"
  };
  commitSource(state, osSrc, [linuxPlan, winPlan], t1);
  const osRun2 = commitSource(state, osSrc, [{ ...linuxPlan, observedAt: t2 }], t2);
  assert.deepEqual(
    osRun2.records.map((r) => r.id).sort(),
    ["catalog-os:plan:linux", "catalog-os:plan:windows"]
  );

  // Finding #4: Whole-source failure AND root-only partial success must never duplicate or resurrect marketing "available" over billing subpage.
  const taxiSrc = { id: "catalog-taxi-fail", provider: "VPSTAXI" };
  const taxiRoot = {
    id: "catalog-taxi-fail:plan:root-la512",
    sourceId: taxiSrc.id,
    providerId: "vpstaxi",
    provider: "VPSTAXI",
    adapter: "public_catalog",
    sourceUrl: "https://vps.taxi/",
    name: "LA 512M",
    region: "美国",
    hardware: "1 vCPU / 512 MB RAM / 10 GB SSD",
    bandwidth: "300 Mbps",
    price: "$3 / month",
    priceValue: 3,
    currency: "USD",
    status: "available",
    stockCount: null,
    orderUrl: "https://my.vps.taxi/order/config/index/vps/?group_id=4&pricing_id=7",
    observedAt: t1,
    raw: { catalogPage: "https://vps.taxi/" }
  };
  const taxiBilling = {
    ...taxiRoot,
    id: "catalog-taxi-fail:plan:billing-la512",
    sourceUrl: "https://my.vps.taxi/order/main/packages/vps/?group_id=4",
    price: "$3.00 /mo",
    status: "unavailable",
    stockCount: 0,
    orderUrl: null,
    raw: { catalogPage: "https://my.vps.taxi/order/main/packages/vps/?group_id=4" }
  };
  // Seed legacy batch that had BOTH root and billing rows
  commitSource(state, taxiSrc, [taxiRoot, taxiBilling], t1);
  // 4a) Whole-source failure -> must keep ONLY canonical billing historical row (never both, never root)
  const taxiTotalFail = state.planSource(
    taxiSrc,
    [{ id: "catalog-taxi-fail:diagnostic", sourceId: taxiSrc.id, provider: "VPSTAXI", diagnostic: true, status: "blocked", error: "HTTP 403" }],
    t2,
    t2,
    { includeHistory: true }
  );
  const taxiFailPlans = taxiTotalFail.records.filter((r) => !r.diagnostic);
  assert.equal(taxiFailPlans.length, 1);
  assert.equal(taxiFailPlans[0].id, taxiBilling.id);
  assert.equal(taxiFailPlans[0].status, "unknown");

  // 4b) Root-only partial success (billing subpage failed, homepage returned "available") ->
  //     must yield 1 honest unknown billing row rather than 2 rows or false "available".
  const taxiRootOnly = state.planSource(
    taxiSrc,
    [
      { ...taxiRoot, observedAt: t2 },
      { id: "catalog-taxi-fail:diagnostic", sourceId: taxiSrc.id, provider: "VPSTAXI", diagnostic: true, status: "error", error: "HTTP 503" }
    ],
    t2,
    t2,
    { includeHistory: true }
  );
  const taxiPartialPlans = taxiRootOnly.records.filter((r) => !r.diagnostic);
  assert.equal(taxiPartialPlans.length, 1);
  assert.equal(taxiPartialPlans[0].id, taxiBilling.id);
  assert.equal(taxiPartialPlans[0].status, "unknown");
  assert.equal(taxiRootOnly.productPlans.length, 0);

  // Finding #5: Legacy cached batch containing root + store duplicates must be deduped under reusedFromCache: true while preserving observedAt.
  const attCachedSrc = { id: "catalog-att-cache", provider: "ATTVPS", pollIntervalMinutes: 60 };
  const attRootRec = {
    id: "catalog-att-cache:plan:root-1",
    sourceId: attCachedSrc.id,
    providerId: "attvps",
    provider: "ATTVPS",
    adapter: "public_catalog",
    sourceUrl: "https://attvps.com/",
    name: "基础版",
    region: "美国",
    hardware: "✓2 核 vCore / ✓4GB DDR4 内存 / ✓20GB NVMe",
    bandwidth: "✓独享 50 Mbps 带宽",
    price: "$28.88 / 月",
    priceValue: 28.88,
    currency: "USD",
    status: "available",
    stockCount: null,
    orderUrl: "https://attvps.com/cart.php?a=add&pid=1",
    observedAt: t2,
    raw: { catalogPage: "https://attvps.com/" }
  };
  const attStoreRec = {
    ...attRootRec,
    id: "catalog-att-cache:plan:store-1",
    sourceUrl: "https://attvps.com/store/us-fixed-home-ip-vps",
    hardware: "2 核 vCore / 4GB DDR4 内存 / 20GB NVMe",
    bandwidth: "独享 50 Mbps 带宽",
    price: "$28.88 /月",
    orderUrl: "https://attvps.com/store/us-fixed-home-ip-vps/basic",
    raw: { catalogPage: "https://attvps.com/store/us-fixed-home-ip-vps" }
  };
  commitSource(state, attCachedSrc, [attRootRec, attStoreRec], t2);
  const reusable = state.reusableProductsForSource(attCachedSrc, t3);
  assert.ok(reusable);
  const attCachedPlan = state.planSource(attCachedSrc, reusable.records, t3, t3, {
    reusedFromCache: true,
    includeHistory: true
  });
  assert.deepEqual(
    attCachedPlan.records.map((r) => r.id),
    [attStoreRec.id]
  );
  assert.equal(attCachedPlan.records[0].observedAt, t2);

  // Finding #6: Explicit non-monthly cycles ($10/30d vs $10/90d, $10/day vs $10/mo) and invalid/zero amounts must NOT match.
  assert.equal(
    samePriceAndCycle(
      { price: "$10 / 30 days", priceValue: 10, currency: "USD" },
      { price: "$10 / 90 days", priceValue: 10, currency: "USD" }
    ),
    false
  );
  assert.equal(
    samePriceAndCycle(
      { price: "$10 / day", priceValue: 10, currency: "USD" },
      { price: "$10 Monthly", priceValue: 10, currency: "USD" },
      { allowOneSidedCycle: true }
    ),
    false
  );
  assert.equal(
    samePriceAndCycle(
      { price: "USD 0/月", priceValue: 0, currency: "USD" },
      { price: "$0 / month", priceValue: null, currency: "USD" }
    ),
    false
  );

  // Finding #7: Explicit storage medium (NVMe vs HDD) and bandwidth (100 Mbps vs 1 Gbps) conflicts must NOT match.
  assert.equal(
    compatibleSpecs(
      { hardware: "2 vCPU / 4 GB RAM / 40 GB NVMe", bandwidth: "100 Mbps" },
      { hardware: "2 vCPU / 4 GB RAM / 40 GB HDD", bandwidth: "100 Mbps" }
    ),
    false
  );
  assert.equal(
    compatibleSpecs(
      { hardware: "2 vCPU / 4 GB RAM / 40 GB NVMe", bandwidth: "100 Mbps" },
      { hardware: "2 vCPU / 4 GB RAM / 40 GB NVMe", bandwidth: "1 Gbps" }
    ),
    false
  );
});

test("R2 review regressions: same-family order URLs, raw cycle units, SATA SSD storage medium, and _lastSuccessProductIds after root replacement", (t) => {
  const state = withTempState(t);
  const t1 = "2026-12-07T10:00:00.000Z";
  const t2 = "2026-12-08T01:00:00.000Z";
  const t3 = "2026-12-08T01:20:00.000Z";

  // R2 #2: Raw cycle tokens when priceQuote returns 周期未注明 (/日 vs /周, Weekly vs Biweekly)
  assert.equal(
    samePriceAndCycle(
      { price: "$10.00 /日", priceValue: 10, currency: "USD" },
      { price: "$10.00 /周", priceValue: 10, currency: "USD" }
    ),
    false
  );
  assert.equal(
    samePriceAndCycle(
      { price: "$10.00 Weekly", priceValue: 10, currency: "USD" },
      { price: "$10.00 Biweekly", priceValue: 10, currency: "USD" }
    ),
    false
  );

  // R2 #3: SATA SSD is ssd (matches SSD, conflicts with SSD + HDD hybrid)
  assert.equal(
    compatibleSpecs(
      { hardware: "2 vCPU / 4 GB RAM / 40 GB SATA SSD" },
      { hardware: "2 vCPU / 4 GB RAM / 40 GB SSD + HDD" }
    ),
    false
  );
  assert.equal(
    compatibleSpecs(
      { hardware: "2 vCPU / 4 GB RAM / 40 GB SATA SSD" },
      { hardware: "2 vCPU / 4 GB RAM / 40 GB SSD" }
    ),
    true
  );

  // R2 #4a: Root-only round (no diagnostic) where ALL live root rows are replaced by historical billing subpage
  // must NOT record bogus ["root"] in _lastSuccessProductIds or mark status "ok".
  const srcAllReplaced = { id: "catalog-r2-all-replaced", provider: "Taxi60", pollIntervalMinutes: 60 };
  const billingRec = {
    id: "catalog-r2-all-replaced:plan:billing",
    sourceId: srcAllReplaced.id,
    providerId: "taxi60",
    provider: "Taxi60",
    adapter: "public_catalog",
    sourceUrl: "https://my.taxi60.example/order/main/packages/vps/?group_id=4",
    name: "LA 512M",
    region: "美国",
    hardware: "1 vCPU / 512 MB RAM / 10 GB SSD",
    bandwidth: "300 Mbps",
    price: "$3.00 /mo",
    priceValue: 3,
    currency: "USD",
    status: "available",
    stockCount: 5,
    orderUrl: "https://my.taxi60.example/order/config/index/vps/?group_id=4&pricing_id=7",
    observedAt: t1,
    raw: { catalogPage: "https://my.taxi60.example/order/main/packages/vps/?group_id=4" }
  };
  const rootMirror = {
    ...billingRec,
    id: "catalog-r2-all-replaced:plan:root",
    sourceUrl: "https://taxi60.example/",
    stockCount: null,
    orderUrl: null,
    observedAt: t2,
    raw: { catalogPage: "https://taxi60.example/" }
  };
  commitSource(state, srcAllReplaced, [billingRec], t1);
  const r2ReplacedOnly = commitSource(state, srcAllReplaced, [rootMirror], t2);
  assert.deepEqual(
    r2ReplacedOnly.records.map((r) => r.id),
    [billingRec.id]
  );
  assert.equal(r2ReplacedOnly.productPlans.length, 0);
  assert.equal(r2ReplacedOnly.health.status, "partial");
  assert.equal(r2ReplacedOnly.health.products, 0);
  assert.deepEqual(r2ReplacedOnly.health._lastSuccessProductIds, [billingRec.id]);
  assert.equal(r2ReplacedOnly.health.lastSuccessAt, t1);

  // R2 #4b: Partial replacement (1 replaced root mirror + 1 genuine home-only live row)
  // must record ONLY the committed live ID in _lastSuccessProductIds so reusableProductsForSource succeeds.
  const srcMixed = { id: "catalog-r2-mixed", provider: "Mixed60", pollIntervalMinutes: 60 };
  const mixedBilling = { ...billingRec, id: "catalog-r2-mixed:plan:billing", sourceId: srcMixed.id };
  const mixedRootMirror = { ...rootMirror, id: "catalog-r2-mixed:plan:root", sourceId: srcMixed.id };
  const mixedHomeOnly = {
    ...rootMirror,
    id: "catalog-r2-mixed:plan:home-only",
    sourceId: srcMixed.id,
    name: "Special Home Only",
    price: "$9.00 /mo",
    priceValue: 9,
    status: "available",
    stockCount: 2,
    orderUrl: "https://taxi60.example/cart.php?a=add&pid=99"
  };
  commitSource(state, srcMixed, [mixedBilling], t1);
  const r2Mixed = commitSource(state, srcMixed, [mixedRootMirror, mixedHomeOnly], t2);
  assert.deepEqual(
    r2Mixed.health._lastSuccessProductIds,
    [mixedHomeOnly.id]
  );
  assert.equal(r2Mixed.health.products, 1);
  const reusableMixed = state.reusableProductsForSource(srcMixed, t3);
  assert.ok(reusableMixed, "reusableProductsForSource must succeed for committed live subset");
  assert.deepEqual(
    reusableMixed.records.map((r) => r.id),
    [mixedHomeOnly.id]
  );

  // R3 #2: Unified cycle units: /30d vs /90d must NOT match; Weekly vs / 1 week MUST match.
  assert.equal(
    samePriceAndCycle(
      { price: "$10 /30d", priceValue: 10, currency: "USD" },
      { price: "$10 /90d", priceValue: 10, currency: "USD" }
    ),
    false
  );
  assert.equal(
    samePriceAndCycle(
      { price: "$10 Weekly", priceValue: 10, currency: "USD" },
      { price: "$10 / 1 week", priceValue: 10, currency: "USD" }
    ),
    true
  );

  // R3 #3: Legacy cached batch containing ONLY root mirror while SQLite holds historical billing subpage:
  // reusedFromCache must downgrade health to partial, set products=0, clear root from _lastSuccessProductIds,
  // and prevent subsequent cache hits.
  const srcCacheRootOnly = { id: "catalog-r3-cache-root", provider: "CacheRoot60", pollIntervalMinutes: 60 };
  const r3Billing = { ...billingRec, id: "catalog-r3-cache-root:plan:billing", sourceId: srcCacheRootOnly.id };
  const r3Root = { ...rootMirror, id: "catalog-r3-cache-root:plan:root", sourceId: srcCacheRootOnly.id, status: "available", stockCount: 3 };
  // Seed historical billing at t1, then simulate a pre-upgrade legacy success batch that had only root at t2
  commitSource(state, srcCacheRootOnly, [r3Billing], t1);
  const legacyRootBatch = state.planSource(srcCacheRootOnly, [r3Root], t2, t2, { includeHistory: false });
  state.commitBatch([legacyRootBatch]);
  const r3Reusable = state.reusableProductsForSource(srcCacheRootOnly, t3);
  assert.ok(r3Reusable, "pre-upgrade root-only batch starts reusable");
  const r3CachedPlan = state.planSource(srcCacheRootOnly, r3Reusable.records, t3, t3, {
    reusedFromCache: true,
    includeHistory: true
  });
  state.commitBatch([r3CachedPlan]);
  assert.deepEqual(
    r3CachedPlan.records.map((r) => r.id),
    [r3Billing.id]
  );
  assert.equal(r3CachedPlan.health.status, "partial");
  assert.equal(r3CachedPlan.health.products, 0);
  assert.equal(r3CachedPlan.health._lastSuccessProductIds, undefined);
  assert.equal(
    state.reusableProductsForSource(srcCacheRootOnly, "2026-12-08T01:30:00.000Z"),
    null
  );
});
