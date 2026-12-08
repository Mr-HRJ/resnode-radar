import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { mountApp } from "../src/main.js";

function makeCommercialPayload(now = Date.now()) {
  const generatedAt = new Date(now - 3 * 60_000).toISOString();
  const fxDate = new Date(now).toISOString().slice(0, 10);
  return {
    schemaVersion: 1,
    generatedAt,
    sourceCount: 4,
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
        id: "ev-bwh-restock",
        type: "restock",
        at: new Date(now - 15 * 60_000).toISOString(),
        productId: "bwh-ams-hit",
        providerId: "bwh",
        provider: "搬瓦工(BWH)",
        name: "The Amsterdam Plan",
        region: "荷兰阿姆斯特丹",
        price: "$39/year",
        priceValue: 39,
        currency: "USD",
        stockCount: 5,
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=151"
      }
    ],
    products: [
      {
        id: "bwh-ams-hit",
        sourceId: "bwh-limited-pids",
        providerId: "bwh",
        provider: "搬瓦工(BWH)",
        category: "vps",
        adapter: "whmcs_pid",
        sourceUrl: "https://bwh81.net/",
        finalUrl: "https://bwh81.net/cart.php?a=add&pid=151",
        fetchedAt: generatedAt,
        region: "荷兰阿姆斯特丹",
        route: "CN2 GIA / 9929 / CMIN2",
        name: "The Amsterdam Plan",
        hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
        bandwidth: "2.5 Gbps / 1000 GB",
        price: "$39/year",
        priceValue: 39,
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
        id: "lisa-us-isp",
        sourceId: "lisahost-us",
        providerId: "lisahost",
        provider: "丽萨主机(LisaHost)",
        category: "home",
        adapter: "whmcs_group",
        sourceUrl: "https://lisahost.com/",
        fetchedAt: generatedAt,
        region: "美国洛杉矶",
        route: "美区双ISP住宅原生IP · 9929",
        name: "US Dual-ISP Residential Starter",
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
        id: "zoro-jp-cn2",
        sourceId: "zoro",
        providerId: "zorocloud",
        provider: "ZoroCloud",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: "https://my.zorocloud.com/",
        fetchedAt: generatedAt,
        region: "日本东京",
        route: "电信 CN2 GIA 原生 IP",
        name: "JP-CN2-Starter",
        hardware: "2 vCPU / 2 GB RAM / 30 GB SSD",
        bandwidth: "200 Mbps / 1 TB",
        price: "¥39/月",
        priceValue: 39,
        currency: "CNY",
        status: "available",
        statusLabel: "可订购",
        stockCount: null,
        orderUrl: "https://my.zorocloud.com/order/jp",
        evidence: "WHMCS cart button",
        evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-order", rank: 2 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      },
      {
        id: "no-order-soldout",
        sourceId: "usvps24",
        providerId: "usvps24",
        provider: "USVPS24(干杯Cloud)",
        category: "home",
        adapter: "public_catalog",
        sourceUrl: "https://usvps24.com/",
        fetchedAt: generatedAt,
        region: "美国",
        route: "AT&T 家宽",
        name: "AT&T Soldout Plan",
        hardware: "2 vCPU / 4 GB RAM / 40 GB NVMe",
        bandwidth: "500 Mbps / 2 TB",
        price: "$20/month",
        priceValue: 20,
        currency: "USD",
        status: "unavailable",
        statusLabel: "售罄",
        stockCount: 0,
        orderUrl: "",
        evidence: "stock=0",
        evidenceLevel: { value: "stock-count", label: "精确库存 0", className: "is-count", rank: 1 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      }
    ]
  };
}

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

function setupHostDom(pathAndQuery = "/") {
  globalThis.__RADAR_DISABLE_AUTO_MOUNT__ = true;
  if (typeof window.localStorage?.clear !== "function") {
    const ls = makeMemoryStorage();
    Object.defineProperty(window, "localStorage", { configurable: true, writable: true, value: ls });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: ls });
  } else {
    window.localStorage.clear();
  }
  if (typeof window.sessionStorage?.clear !== "function") {
    const ss = makeMemoryStorage();
    Object.defineProperty(window, "sessionStorage", { configurable: true, writable: true, value: ss });
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, writable: true, value: ss });
  } else {
    window.sessionStorage.clear();
  }
  window.innerWidth = 1440;
  window.innerHeight = 900;
  const rel = pathAndQuery.startsWith("http")
    ? new URL(pathAndQuery).pathname + new URL(pathAndQuery).search
    : pathAndQuery;
  window.history.replaceState(null, "", rel);
  document.head.innerHTML = `<meta name="radar-base" content="./" />`;
  document.body.className = "";
  document.body.innerHTML = `<div id="app" data-app-root></div>`;
  return document.querySelector("[data-app-root]");
}

async function flushUi(app = null) {
  if (app?.refresh) {
    await app.refresh(false);
  }
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

const activeApps = [];
afterEach(() => {
  while (activeApps.length) {
    activeApps.pop().dispose();
  }
  vi.restoreAllMocks();
});

describe("Track 2 Commercial UI: /go Affiliate Links, Promo Chips, Disclosure Footer, Community & Partner Modals", () => {
  it("renders /go links across all views, preserves raw audit URLs in Inspector, copies promo codes with toast, and shows transparent footer", async () => {
    setupHostDom("https://vpsld.com/?status=all");
    const now = Date.parse("2026-11-27T12:00:00.000Z");
    const payload = makeCommercialPayload(now);

    const writeTextMock = vi.fn(async () => {});
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock }
    });

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    // 1. Unmounted overlays & empty SponsorStrip by default
    expect(document.querySelector("[data-community-modal] .el-dialog")).toBeNull();
    expect(document.querySelector("[data-partner-modal] .el-dialog")).toBeNull();
    expect(document.querySelector("[data-sponsor-strip]")).toBeNull();

    // 2. Transparent AFF disclosure footer & links
    const footer = document.querySelector(".site-footer");
    expect(footer?.textContent).toContain(
      "全站库存、折算与线路标签 100% 基于公开官方源客观抓取，不受商业合作干预；部分购买直达含官方合作返利（不影响您的成交价），用于补贴每 20 分钟高频探测节点成本。"
    );
    expect(footer?.querySelector("[data-action='open-community']")?.textContent).toContain("补货交流群");
    expect(footer?.querySelector("[data-action='open-partner']")?.textContent).toContain("收录与商务合作");
    expect(footer?.querySelector("a[href='llms.txt']")).not.toBeNull();
    expect(footer?.querySelector("a[href='sitemap.xml']")).not.toBeNull();
    expect(footer?.querySelector("a[href*='github.com/Mr-HRJ/resnode-radar']")).not.toBeNull();

    // 3. VirtualPlanTable /go links & selective promo copy chips
    const bwhRow = document.querySelector("tr[data-product-id='bwh-ams-hit']");
    const zoroRow = document.querySelector("tr[data-product-id='zoro-jp-cn2']");
    const soldoutRow = document.querySelector("tr[data-product-id='no-order-soldout']");
    expect(bwhRow).not.toBeNull();
    expect(zoroRow).not.toBeNull();

    const bwhBuy = bwhRow.querySelector("a.btn-buy-cta");
    expect(bwhBuy?.getAttribute("href")).toContain("/go/bwh?");
    expect(bwhBuy?.getAttribute("href")).toContain("plan=bwh-ams-hit");
    expect(bwhBuy?.getAttribute("href")).toContain("src=table");
    expect(bwhBuy?.getAttribute("rel")).toBe("sponsored nofollow noopener noreferrer");

    // Soldout row with empty orderUrl falls back to inspect button rather than fake /go link
    expect(soldoutRow?.querySelector("a.btn-buy-cta")).toBeNull();

    // Promo chip ONLY rendered when hasPromo === true
    const bwhPromoBtn = bwhRow.querySelector("[data-action='copy-promo']");
    expect(bwhPromoBtn).not.toBeNull();
    expect(bwhPromoBtn?.textContent).toContain("BWHCGLUKKB");
    expect(bwhPromoBtn?.getAttribute("title")).toContain("点击复制");
    expect(zoroRow.querySelector("[data-action='copy-promo']")).toBeNull();

    // Clicking promo chip copies code + shows toast WITHOUT opening InspectorDrawer
    bwhPromoBtn.click();
    await flushUi();
    expect(writeTextMock).toHaveBeenCalledWith("BWHCGLUKKB");
    expect(app.store.state.toastMessage).toBe("已复制搬瓦工(BWH) 优惠码：BWHCGLUKKB");
    expect(app.store.state.inspectId).toBeNull();

    // 4. PlanCard grid mode /go link & promo chip
    app.store.setLayout("grid");
    await nextTick();
    const lisaCard = document.querySelector(".plan-card[data-product-id='lisa-us-isp']");
    const lisaBuy = lisaCard?.querySelector("a.btn-buy-cta");
    expect(lisaBuy?.getAttribute("href")).toContain("/go/lisahost?");
    expect(lisaBuy?.getAttribute("href")).toContain("src=card");
    expect(lisaBuy?.getAttribute("rel")).toBe("sponsored nofollow noopener noreferrer");
    const lisaPromo = lisaCard?.querySelector("[data-action='copy-promo']");
    expect(lisaPromo?.textContent).toContain("TS-CBP205DQJE");
    expect(
      document.querySelector(".plan-card[data-product-id='zoro-jp-cn2'] [data-action='copy-promo']")
    ).toBeNull();
    app.store.setLayout("table");
    await nextTick();

    // 5. InspectorDrawer: primary orderHref uses /go, while sourceHref & finalHref stay raw scraped URLs!
    app.store.openInspector("bwh-ams-hit");
    await flushUi();
    const inspector = document.querySelector("[data-inspector-backdrop]");
    const inspBuy = inspector?.querySelector(".insp-cta-row a.btn-primary");
    expect(inspBuy?.getAttribute("href")).toContain("/go/bwh?");
    expect(inspBuy?.getAttribute("href")).toContain("src=inspector");
    expect(inspBuy?.getAttribute("rel")).toBe("sponsored nofollow noopener noreferrer");
    expect(inspector?.querySelector("[data-inspector-promo] [data-action='copy-promo']")?.textContent).toContain(
      "BWHCGLUKKB"
    );

    const evidenceLinks = [...inspector.querySelectorAll(".kv-table a")].map((a) => a.getAttribute("href"));
    expect(evidenceLinks).toContain("https://bwh81.net/");
    expect(evidenceLinks).toContain("https://bwh81.net/cart.php?a=add&pid=151");
    expect(evidenceLinks.some((h) => h.includes("/go/"))).toBe(false);
    app.store.openInspector(null);
    await nextTick();

    // 6. CompareModal: /go link & promo chip
    app.store.toggleCompare(app.store.plans.value[0]._key);
    app.store.setCompareOpen(true);
    await nextTick();
    const cmpModal = document.querySelector("[data-compare-modal]");
    const cmpBuy = cmpModal?.querySelector(".compare-table a.btn-primary");
    expect(cmpBuy?.getAttribute("href")).toContain("/go/bwh?");
    expect(cmpBuy?.getAttribute("href")).toContain("src=compare");
    expect(cmpBuy?.getAttribute("rel")).toBe("sponsored nofollow noopener noreferrer");
    expect(cmpModal?.querySelector("[data-action='copy-promo']")?.textContent).toContain("BWHCGLUKKB");
    app.store.clearCompare();
    await nextTick();

    // 7. RadarView: /go link & promo chip on restock event row
    app.store.setView("radar");
    await nextTick();
    const tapeBuy = document.querySelector(".radar-tape-table a.btn-buy-cta");
    expect(tapeBuy?.getAttribute("href")).toContain("/go/bwh?");
    expect(tapeBuy?.getAttribute("href")).toContain("src=radar");
    expect(tapeBuy?.getAttribute("rel")).toBe("sponsored nofollow noopener noreferrer");
    expect(document.querySelector(".radar-tape-table [data-action='copy-promo']")?.textContent).toContain(
      "BWHCGLUKKB"
    );

    // 8. ProvidersView: /go website link, promo chip, and [+ 提交新商家收录 / 商务合作] button
    app.store.setView("providers");
    await nextTick();
    const bwhProvCard = document.querySelector("[data-provider-id='bwh']");
    const provWebLink = bwhProvCard?.querySelector(".provider-foot a");
    expect(provWebLink?.getAttribute("href")).toBe("/go/bwh?src=providers");
    expect(provWebLink?.getAttribute("rel")).toBe("sponsored nofollow noopener noreferrer");
    expect(bwhProvCard?.querySelector("[data-action='copy-promo']")?.textContent).toContain("BWHCGLUKKB");

    const provPartnerBtn = document.querySelector(".prov-deck [data-action='open-partner']");
    expect(provPartnerBtn?.textContent).toContain("提交新商家收录 / 商务合作");
    provPartnerBtn.click();
    await nextTick();
    expect(app.store.state.partnerModalOpen).toBe(true);
    app.store.setPartnerModalOpen(false);
    await nextTick();

    // 9. TerminalView pendingProviderEmpty website CTA uses /go
    app.store.drillProvider("dmit", "all");
    await nextTick();
    const emptyGoLink = document.querySelector("[data-zero-results] a.btn-primary");
    expect(emptyGoLink?.getAttribute("href")).toBe("/go/dmit?src=terminal");
    expect(emptyGoLink?.getAttribute("rel")).toBe("sponsored nofollow noopener noreferrer");
  });

  it("opens CommunityModal from header, lazily fetches ./data/community/config.json once, handles QR fallback, and closes on Escape with focus restore", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-27T12:00:00.000Z");
    const payload = makeCommercialPayload(now);
    const fetchedUrls = [];

    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (u.includes("data/community/config.json")) {
        return Response.json({
          telegramChannelUrl: "https://t.me/custom_radar_chan",
          telegramChannelHandle: "@custom_radar_chan",
          telegramGroupUrl: "https://t.me/custom_radar_group",
          telegramGroupHandle: "@custom_radar_group",
          wechatId: "custom_wx_id",
          qqGroupNumber: "888666999",
          qqGroupUrl: "https://qm.qq.com/q/testjoin"
        });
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

    // Config must NOT be fetched before CommunityModal opens
    expect(fetchedUrls.some((u) => u.includes("community/config.json"))).toBe(false);

    const headerBtn = document.querySelector("[data-app-header] [data-action='open-community']");
    expect(headerBtn).not.toBeNull();
    headerBtn.focus();
    headerBtn.click();
    await flushUi();

    // Lazy config fetch executed once and updated reactive config
    expect(fetchedUrls.filter((u) => u.includes("community/config.json")).length).toBe(1);
    const modal = document.querySelector("[data-community-modal]");
    expect(modal?.hidden).toBe(false);
    expect(modal?.textContent).toContain("加入 VPS雷达 补货通知与技术交流群");
    expect(modal?.textContent).toContain("@custom_radar_chan");
    expect(modal?.textContent).toContain("custom_wx_id");
    // Default single-group mode hides multi-group switcher buttons and avoids "1～9 群" clutter
    expect(modal?.querySelectorAll("[data-wechat-group-tab]").length).toBe(0);
    const wechatCard = modal?.querySelector("[data-community-card='wechat']");
    expect(wechatCard?.querySelector(".community-card-title")?.textContent?.trim()).toBe("微信技术交流群");
    expect(wechatCard?.textContent).toContain("微信扫码直进");
    expect(wechatCard?.textContent).not.toContain("1～9 群");
    expect(modal?.querySelector("[data-community-card='qq']")).toBeNull();
    expect(modal?.textContent).toContain("/stock 商家名");
    expect(modal?.textContent).toContain("/home US");
    expect(modal?.querySelector("[data-compliance-notice]")?.textContent).toContain("严禁讨论任何违规翻墙/代理话题");

    // Simulate missing QR image @error -> clean inline SVG fallback appears
    const wxImg = modal.querySelector("[data-wechat-qr]");
    expect(wxImg).not.toBeNull();
    wxImg.dispatchEvent(new Event("error"));
    await nextTick();
    expect(modal.querySelector("[data-wechat-qr]")).toBeNull();
    expect(modal.querySelector("[data-wechat-qr-fallback]")?.textContent).toContain(
      "站长微信二维码待上传，请先复制微信号添加"
    );

    // Escape closes CommunityModal and restores focus to header button
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    await nextTick();
    expect(app.store.state.communityModalOpen).toBe(false);
    expect(modal?.hidden).toBe(true);
    expect(document.activeElement).toBe(headerBtn);

    // Re-opening does not re-fetch config.json
    app.store.setCommunityModalOpen(true);
    await flushUi();
    expect(fetchedUrls.filter((u) => u.includes("community/config.json")).length).toBe(1);
  });

  it("prioritizes explicit wechatGroupQrUrls, preserves original group numbers after filtering invalid items, and exposes aria-pressed", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-27T12:00:00.000Z");
    const payload = makeCommercialPayload(now);
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes("data/community/config.json")) {
        return Response.json({
          wechatGroupQrUrls: ["", "javascript:alert(1)", "/data/community/group-3.png", "/data/community/group-4.png"]
        });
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

    app.store.setCommunityModalOpen(true);
    await flushUi();

    const modal = document.querySelector("[data-community-modal]");
    expect(modal?.textContent).toContain("微信技术交流群（3～4 群）");
    const tabs = [...modal.querySelectorAll("[data-wechat-group-tab]")];
    expect(tabs.map((el) => el.textContent.trim())).toEqual(["群3", "群4"]);
    expect(tabs[0].getAttribute("aria-pressed")).toBe("true");
    expect(tabs[1].getAttribute("aria-pressed")).toBe("false");
    expect(modal.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe("/data/community/group-3.png");

    tabs[1].click();
    await nextTick();
    expect(tabs[0].getAttribute("aria-pressed")).toBe("false");
    expect(tabs[1].getAttribute("aria-pressed")).toBe("true");
    expect(modal.querySelector("[data-wechat-qr]")?.getAttribute("src")).toBe("/data/community/group-4.png");
  });

  it("validates PartnerModal form client-side, blocks honeypot spam, submits POST ./api/v1/submissions, and offers email fallback on 429/offline", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-27T12:00:00.000Z");
    const payload = makeCommercialPayload(now);
    const submissionRequests = [];
    let submissionMode = "ok";

    const fetchMock = vi.fn(async (url, init = {}) => {
      const u = String(url);
      if (u.includes("api/v1/submissions")) {
        submissionRequests.push({ url: u, method: init.method, body: JSON.parse(init.body) });
        if (submissionMode === "429") {
          return Response.json({ error: "Rate limit exceeded" }, { status: 429 });
        }
        if (submissionMode === "offline") {
          throw new Error("Network offline");
        }
        return Response.json({ ok: true, id: "sub_01" }, { status: 201 });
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

    document.querySelector("[data-app-header] [data-action='open-partner']").click();
    await flushUi();

    const modal = document.querySelector("[data-partner-modal]");
    expect(modal?.hidden).toBe(false);
    expect(modal?.textContent).toContain("haorenjie1997@gmail.com");
    expect(modal?.textContent).toContain(
      "商业合作仅限显式标注『合作』的推荐席位与实测归档，绝不人工干预或伪造任何库存、汇率与路由标签。"
    );

    const form = modal.querySelector("[data-partner-form]");
    expect(form).not.toBeNull();

    // 1. Client-side validation rejects empty submission without calling API
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUi();
    expect(modal.querySelector("[data-partner-error]")).not.toBeNull();
    expect(submissionRequests.length).toBe(0);

    // 2. Fill valid fields + honeypot -> rejected client-side without calling API
    const setField = (name, val) => {
      const el = modal.querySelector(`[data-field='${name}']`);
      el.value = val;
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    };

    setField("type", "sponsor");
    setField("providerName", "AcmeVPS");
    setField("websiteUrl", "https://acmevps.example.com");
    setField("contactChannel", "telegram");
    setField("contactValue", "@acme_boss");
    setField("panelType", "WHMCS");
    setField("promoInfo", "ACME90 9折码");
    setField("message", "申请首页合作精选位");
    setField("companyFax", "bot-filled-fax");
    await nextTick();

    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUi();
    expect(submissionRequests.length).toBe(0);
    expect(modal.querySelector("[data-partner-error]")).not.toBeNull();

    // 3. Clear honeypot and submit -> sends POST ./api/v1/submissions and shows confirmation!
    setField("companyFax", "");
    await nextTick();
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flushUi();

    expect(submissionRequests.length).toBe(1);
    expect(submissionRequests[0].method).toBe("POST");
    expect(submissionRequests[0].body).toMatchObject({
      type: "sponsor",
      providerName: "AcmeVPS",
      websiteUrl: "https://acmevps.example.com/",
      contactChannel: "telegram",
      contactValue: "@acme_boss",
      panelType: "WHMCS",
      promoInfo: "ACME90 9折码"
    });
    expect(modal.querySelector("[data-partner-success]")?.textContent).toContain(
      "申请已登记入库，站长将尽快核验并联系"
    );

    // 4. Reset form and test 429 / offline fallback offering 1-click email copy
    modal.querySelector("[data-action='reset-partner-form']").click();
    await nextTick();
    submissionMode = "429";
    setField("providerName", "NextHost");
    setField("websiteUrl", "https://nexthost.example.com");
    setField("contactValue", "bd@nexthost.example.com");
    await nextTick();

    modal.querySelector("[data-partner-form]").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true })
    );
    await flushUi();
    const fallbackBox = modal.querySelector("[data-partner-fallback]");
    expect(fallbackBox).not.toBeNull();
    expect(fallbackBox?.textContent).toContain("429");
    fallbackBox.querySelector("[data-action='copy-fallback-email']").click();
    await flushUi();
    expect(app.store.state.toastMessage).toContain("haorenjie1997@gmail.com");
  });

  it("renders SponsorStrip only when an active sponsor has verified available stock and hides automatically on soldout", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-27T12:00:00.000Z");
    const payload = makeCommercialPayload(now);

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    app.store.state.sponsorsOverrides = {
      featuredSlots: [
        {
          id: "slot-lisa",
          providerId: "lisahost",
          badgeLabel: "合作精选",
          headline: "美区双ISP住宅原生IP · 官方合作推荐",
          expiresAt: "2027-12-31T00:00:00.000Z"
        },
        {
          id: "slot-soldout",
          providerId: "usvps24",
          badgeLabel: "合作精选",
          headline: "Should Stay Hidden Because 0 Available Stock",
          expiresAt: "2027-12-31T00:00:00.000Z"
        }
      ]
    };
    await flushUi(app);

    const strip = document.querySelector("[data-sponsor-strip]");
    expect(strip).not.toBeNull();
    // Only lisahost (1 available SKU) renders; usvps24 (0 available SKUs) is strictly suppressed
    const cards = strip.querySelectorAll(".sponsor-card");
    expect(cards.length).toBe(1);
    expect(cards[0].textContent).toContain("合作精选");
    expect(cards[0].textContent).toContain("实时在售 1 款");
    expect(cards[0].textContent).toContain("TS-CBP205DQJE");
    expect(cards[0].querySelector("a.btn-buy-cta")?.getAttribute("href")).toContain(
      "/go/lisahost?"
    );
    expect(cards[0].querySelector("a.btn-buy-cta")?.getAttribute("href")).toContain("src=sponsor");

    // Clicking [查看在售] filters terminal to that sponsor's available plans
    cards[0].querySelector("[data-action='filter-sponsor']").click();
    await nextTick();
    expect(app.store.state.filters.provider).toBe("lisahost");
    expect(app.store.state.filters.status).toBe("available");
  });

  it("excludes invite-only plans from default available view and renders explicit 需邀请码 badge in table, card, and saved drawer", async () => {
    setupHostDom("https://vpsld.com/");
    const now = Date.parse("2026-11-27T12:00:00.000Z");
    const payload = makeCommercialPayload(now);
    const invitePlan = {
      ...payload.products[0],
      id: "bwh-limited-pids:pid:159",
      sourceId: "bwh-limited-pids",
      name: "The Amsterdam Plan",
      status: "unknown",
      statusLabel: "需邀请码",
      stockCount: null,
      orderUrl: "https://bandwagonhost.com/cart.php?a=add&pid=159",
      note: "限量款官方下单流程要求输入邀请码（Invite Code）才可结账，非公开自由购买库存。",
      raw: { pid: "159", inviteRequired: true, inviteDetectedAt: "cart_view", cartViewChecked: true }
    };
    payload.products.push(invitePlan);

    const app = mountApp({
      endpoint: "data/products.json",
      fetchImpl: async () => Response.json(payload),
      initialNowMs: now,
      statsEndpoint: ""
    });
    activeApps.push(app);
    await flushUi(app);

    // Excluded from default available view
    expect(document.querySelector("tr[data-product-id='bwh-limited-pids:pid:159']")).toBeNull();

    // Visible under all/unknown status filter with explicit 需邀请码 / 非公开可购 badge in table view
    app.store.updateFilters({ status: "all" });
    await flushUi();
    const row = document.querySelector("tr[data-product-id='bwh-limited-pids:pid:159']");
    expect(row).not.toBeNull();
    expect(row.textContent).toContain("需邀请码");
    expect(row.textContent).toContain("非公开可购");
    expect(row.textContent).not.toContain("状态未标");

    // Same explicit badge in card view
    app.store.setLayout("grid");
    await flushUi();
    const card = document.querySelector(".plan-card[data-product-id='bwh-limited-pids:pid:159']");
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("需邀请码");
    expect(card.textContent).toContain("非公开可购");
    expect(card.textContent).not.toContain("状态未标");

    // Same explicit badge in SavedDrawer
    const normalizedInvite = app.store.plans.value.find((p) => p.id === "bwh-limited-pids:pid:159");
    expect(normalizedInvite).toBeTruthy();
    app.store.toggleSave(normalizedInvite._key);
    app.store.setSavedDrawerOpen(true);
    await flushUi();
    const savedItems = [...document.querySelectorAll("[data-saved-backdrop] .insp-card")];
    const inviteSavedItem = savedItems.find((el) => el.textContent?.includes("The Amsterdam Plan"));
    expect(inviteSavedItem?.textContent).toContain("需邀请码");
    expect(inviteSavedItem?.textContent).toContain("非公开可购");
    expect(inviteSavedItem?.textContent).not.toContain("未公开");
  });
});
