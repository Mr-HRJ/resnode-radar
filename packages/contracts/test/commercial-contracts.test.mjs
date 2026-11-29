import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyAffiliateParams,
  applyTheme,
  assertLosslessParity,
  buildGoUrl,
  getActiveFeaturedSponsors,
  getAffiliateMeta,
  getProviderPartnerBadge,
  isTrustedProviderUrl,
  macroRegionsFor,
  normalizeCommunityConfig,
  projectToCompact,
  resolveSafeGoRedirect,
  validateSubmissionPayload
} from "../src/index.js";

test("affiliate link helpers validate official provider hosts, block open redirects, and attach aff params", () => {
  assert.equal(isTrustedProviderUrl("https://bwh81.net/cart.php?a=add&pid=151", "bwh"), true);
  assert.equal(isTrustedProviderUrl("https://evil-phishing.example/cart.php?pid=151", "bwh"), false);
  assert.equal(isTrustedProviderUrl("javascript:alert(1)", "bwh"), false);

  const bwhMeta = getAffiliateMeta("bwh", { bwh: { affId: "88990" } });
  assert.equal(bwhMeta.hasAff, true);
  assert.equal(bwhMeta.hasPromo, true);
  assert.equal(bwhMeta.promoCode, "BWHCGLUKKB");

  const withAff = applyAffiliateParams(
    "https://bwh81.net/cart.php?a=add&pid=151",
    "bwh",
    { bwh: { affId: "88990" } }
  );
  assert.equal(withAff, "https://bwh81.net/cart.php?a=add&pid=151&aff=88990");

  const goHref = buildGoUrl("bwh", {
    targetUrl: "https://bwh81.net/cart.php?a=add&pid=151",
    productId: "bwh-ams-151",
    src: "web"
  });
  assert.match(goHref, /^\/go\/bwh\?/);

  const okRedirect = resolveSafeGoRedirect(
    "bwh",
    new URL(goHref, "https://vpsld.com").searchParams,
    { overrides: { bwh: { affId: "88990" } } }
  );
  assert.equal(okRedirect.ok, true);
  assert.equal(okRedirect.status, 302);
  assert.equal(okRedirect.location, "https://bwh81.net/cart.php?a=add&pid=151&aff=88990");
  assert.equal(okRedirect.productId, "bwh-ams-151");

  const blockedRedirect = resolveSafeGoRedirect(
    "bwh",
    new URLSearchParams({ to: "https://attacker.invalid/steal" })
  );
  assert.equal(blockedRedirect.ok, false);
  assert.equal(blockedRedirect.status, 400);

  const spartanHome = resolveSafeGoRedirect("spartan", new URLSearchParams());
  assert.equal(spartanHome.ok, true);
  assert.equal(spartanHome.location, "https://billing.spartanhost.net/aff.php?aff=2921");

  // Explicit affId override must rebuild landing URL attribution instead of falling back to default affUrl
  const spartanOverride = resolveSafeGoRedirect("spartan", new URLSearchParams(), {
    overrides: { spartan: { affId: "9999" } }
  });
  assert.equal(spartanOverride.ok, true);
  assert.equal(spartanOverride.location, "https://billing.spartanhost.net/aff.php?aff=9999");

  // URL-only override must also propagate extracted affId to checkout URLs (never falling back to default 2921)
  const spartanUrlOnlyCheckout = resolveSafeGoRedirect(
    "spartan",
    new URLSearchParams({ to: "https://billing.spartanhost.net/cart.php?a=add&pid=12" }),
    { overrides: { spartan: { affUrl: "https://billing.spartanhost.net/aff.php?aff=9999" } } }
  );
  assert.equal(spartanUrlOnlyCheckout.ok, true);
  assert.equal(
    spartanUrlOnlyCheckout.location,
    "https://billing.spartanhost.net/cart.php?a=add&pid=12&aff=9999"
  );

  // Path-based affiliate ID override (e.g. Shandun /recommend/<id>) preserves path route
  const shandunOverride = resolveSafeGoRedirect("shandun", new URLSearchParams(), {
    overrides: { shandun: { affId: "CUSTOM99" } }
  });
  assert.equal(shandunOverride.ok, true);
  assert.equal(shandunOverride.location, "https://www.shandun.net/recommend/CUSTOM99");

  // buildGoUrl must NEVER return an untrusted external target directly (for known OR unresolved providers)
  const safeFallbackGo = buildGoUrl("bwh", {
    targetUrl: "https://evil-phishing.example/cart.php?pid=151",
    productId: "bwh-1",
    src: "card"
  });
  assert.equal(safeFallbackGo, "/go/bwh?plan=bwh-1&src=card");
  assert.equal(
    buildGoUrl("unresolved-provider-id", {
      targetUrl: "https://evil-phishing.example/cart.php?pid=151",
      src: "card"
    }),
    ""
  );

  // Multi-label public suffix protection (/go/radonet on radonet.co.uk must NEVER trust arbitrary *.co.uk)
  assert.equal(isTrustedProviderUrl("https://radonet.co.uk/cart.php?a=add", "radonet"), true);
  assert.equal(isTrustedProviderUrl("https://my.radonet.co.uk/clientarea.php", "radonet"), true);
  assert.equal(isTrustedProviderUrl("https://evil.co.uk/steal", "radonet"), false);
  const radonetEvil = resolveSafeGoRedirect("radonet", new URLSearchParams({ to: "https://evil.co.uk/steal" }));
  assert.equal(radonetEvil.ok, false);
  assert.equal(radonetEvil.status, 400);

  const unknownProv = resolveSafeGoRedirect("nonexistent-vendor", new URLSearchParams());
  assert.equal(unknownProv.ok, false);
  assert.equal(unknownProv.status, 404);
});

test("community config normalizer and sponsor/submission validators enforce safety invariants", () => {
  const cfg = normalizeCommunityConfig({
    wechatId: "  my_wechat_01 ",
    wechatQrUrl: "/data/community/custom.png",
    telegramChannelUrl: "javascript:alert(1)"
  });
  assert.equal(cfg.wechatId, "my_wechat_01");
  assert.equal(cfg.wechatQrUrl, "/data/community/custom.png");
  assert.equal(cfg.telegramChannelUrl, "https://t.me/vpsld_radar");

  const explicitGroupCfg = normalizeCommunityConfig({
    wechatGroupQrUrls: ["", "javascript:alert(1)", "/data/community/g3.png", "/data/community/g4.png"]
  });
  assert.equal(explicitGroupCfg.wechatQrUrl, "/data/community/g3.png");
  assert.deepEqual(explicitGroupCfg.wechatGroupQrItems, [
    { groupNumber: 3, url: "/data/community/g3.png" },
    { groupNumber: 4, url: "/data/community/g4.png" }
  ]);

  const validSub = validateSubmissionPayload({
    type: "inclusion",
    providerName: "ExampleHost",
    websiteUrl: "https://examplehost.com/",
    contactChannel: "telegram",
    contactValue: "@example_admin",
    panelType: "whmcs",
    promoInfo: "SAVE10",
    message: "Looking glass: lg.examplehost.com"
  });
  assert.equal(validSub.ok, true);
  assert.equal(validSub.honeypot, false);
  assert.equal(validSub.data.providerName, "ExampleHost");

  const spamSub = validateSubmissionPayload({
    type: "sponsor",
    providerName: "SpamBot",
    websiteUrl: "https://spam.example/",
    contactChannel: "email",
    contactValue: "bot@spam.example",
    companyFax: "1-800-SPAM"
  });
  assert.equal(spamSub.ok, false);
  assert.equal(spamSub.honeypot, true);

  // Sponsor slot never renders when provider has 0 available plans
  const nowMs = Date.parse("2026-11-27T00:00:00Z");
  const mockOverrides = {
    featuredSlots: [
      { id: "s1", providerId: "dmit", headline: "DMIT Pro", expiresAt: "2027-01-01T00:00:00Z" },
      { id: "s2", providerId: "lisahost", headline: "Lisa US ISP", expiresAt: "2027-01-01T00:00:00Z" }
    ],
    partnerBadges: {
      lisahost: { badgeLabel: "官方合作", verifiedNote: "9折优惠码", expiresAt: "2027-01-01T00:00:00Z" }
    }
  };
  const samplePlans = [
    {
      id: "lisa-1",
      _providerId: "lisahost",
      _providerName: "LisaHost",
      status: "available",
      name: "US 9929 ISP",
      _pricing: { cnyMonthly: 48 }
    },
    {
      id: "dmit-soldout",
      _providerId: "dmit",
      _providerName: "DMIT",
      status: "unavailable",
      name: "LAX Pro",
      _pricing: { cnyMonthly: 25 }
    }
  ];
  const activeSponsors = getActiveFeaturedSponsors(samplePlans, nowMs, mockOverrides);
  assert.equal(activeSponsors.length, 1);
  assert.equal(activeSponsors[0].providerId, "lisahost");
  assert.equal(getProviderPartnerBadge("lisahost", nowMs, mockOverrides)?.badgeLabel, "官方合作");

  // Domain 1 regressions: malformed expiresAt stays inactive, bare domain normalizes to https, invalid email rejected
  assert.equal(
    getProviderPartnerBadge("lisahost", nowMs, {
      partnerBadges: { lisahost: { badgeLabel: "合作", expiresAt: "typo" } }
    }),
    null
  );
  const bareDomainSub = validateSubmissionPayload({
    type: "inclusion",
    providerName: "BareHost",
    websiteUrl: "example.org",
    contactChannel: "email",
    contactValue: "ops@example.org"
  });
  assert.equal(bareDomainSub.ok, true);
  assert.equal(bareDomainSub.data.websiteUrl, "https://example.org/");
  const badEmailSub = validateSubmissionPayload({
    type: "inclusion",
    providerName: "BareHost",
    websiteUrl: "https://example.org/",
    contactChannel: "email",
    contactValue: "ab"
  });
  assert.equal(badEmailSub.ok, false);
});

test("Domain 1 contract regressions: multi-month pricing, NAT inversion, EU regions, event delta null, storage error, canonical asset containment", async () => {
  const {
    formatEventDelta,
    hasSharedIpEvidence,
    loadTheme,
    macroRegionsFor,
    priceQuote,
    RadarEventSchema,
    resolveSiteAssetUrl
  } = await import("../src/index.js");

  // Multi-month & multi-year pricing
  const q3 = priceQuote({ price: "USD 60 / 3 months", priceValue: 60, currency: "USD" });
  assert.equal(q3.months, 3);
  assert.equal(q3.monthly, 20);
  const q2y = priceQuote({ price: "USD 120 / 2 years", priceValue: 120, currency: "USD" });
  assert.equal(q2y.months, 24);
  assert.equal(q2y.monthly, 5);

  // NAT boolean false must NOT trigger shared IP; ipType NAT MUST trigger shared IP
  assert.equal(hasSharedIpEvidence({ name: "KVM Pro", features: { NAT: false } }), false);
  assert.equal(hasSharedIpEvidence({ name: "KVM Lite", ipType: "NAT shared IPv4" }), true);

  // Italy and Spain map to EU macro-region
  assert.ok(macroRegionsFor({ region: "Italy" }).includes("EU"));
  assert.ok(macroRegionsFor({ region: "Spain" }).includes("EU"));

  // Missing current price must NOT report -100.0%
  assert.equal(formatEventDelta({ type: "price", previousPriceValue: 8, priceValue: null }), null);
  assert.equal(
    RadarEventSchema.safeParse({
      id: "e1",
      type: "price",
      at: "2026-11-28T00:00:00Z",
      productId: "p1",
      provider: "DMIT",
      providerId: "dmit",
      name: "Plan",
      region: "US",
      price: null,
      priceValue: null,
      previousPriceValue: 8,
      currency: "USD",
      stockCount: 1,
      orderUrl: null
    }).success,
    false
  );

  // Throwing localStorage getter must NOT escape loadTheme() and applyTheme() must still update DOM
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    const attrs = {};
    let toggledDark = null;
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        documentElement: {
          setAttribute(k, v) {
            attrs[k] = v;
          },
          classList: {
            toggle(name, force) {
              if (name === "dark") toggledDark = force;
            }
          }
        }
      }
    });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: storage denied");
      }
    });
    assert.equal(loadTheme(), "light");
    assert.equal(applyTheme("dark"), "dark");
    assert.equal(attrs["data-theme"], "dark", "applyTheme must update DOM before attempting localStorage write");
    assert.equal(toggledDark, true);
  } finally {
    if (origDesc) Object.defineProperty(globalThis, "localStorage", origDesc);
    else delete globalThis.localStorage;
    if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
    else delete globalThis.document;
  }

  // Encoded traversal escaping base path must fail resolveSiteAssetUrl, and data/products.json must match exactly (not as prefix)
  assert.throws(() =>
    resolveSiteAssetUrl("data/v2/%2e%2e/%2e%2e/secret.txt", {
      locationHref: "https://vpsld.com/mirror/"
    })
  );
  assert.equal(
    resolveSiteAssetUrl("data/products.json", { locationHref: "https://vpsld.com/" }),
    "https://vpsld.com/data/products.json"
  );
  assert.throws(() =>
    resolveSiteAssetUrl("data/products.json.bak", { locationHref: "https://vpsld.com/" })
  );

  // Literal EU / APAC macro-regions recognized cleanly
  assert.deepEqual(macroRegionsFor({ region: "EU" }), ["EU"]);
  assert.deepEqual(macroRegionsFor({ region: "Europe" }), ["EU"]);
  assert.deepEqual(macroRegionsFor({ region: "APAC" }), ["APAC"]);

  // assertLosslessParity detects missing productUrl even when orderUrl is present
  const baseFull = {
    schemaVersion: 1,
    generatedAt: "2026-11-28T00:00:00.000Z",
    publishedAt: "2026-11-28T00:00:00.000Z",
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: "2026-11-28T00:00:00.000Z", retentionDays: 7, limit: 300 },
    events: [],
    products: [
      {
        id: "parity-url-1",
        sourceId: "src-1",
        provider: "DMIT",
        providerId: "dmit",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: "2026-11-28T00:00:00.000Z",
        status: "available",
        statusLabel: "有货",
        stockCount: 2,
        price: "$10 / Month",
        priceValue: 10,
        currency: "USD",
        name: "LAX Pro",
        region: "Los Angeles",
        orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
        productUrl: "https://www.dmit.io/products/lax-pro",
        evidence: "official",
        evidenceLevel: { value: "stock-count", label: "精确库存 2", className: "is-count", rank: 1 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      }
    ]
  };
  const { snapshot: validCompact } = projectToCompact(baseFull, {
    v1Sha256: "a".repeat(64)
  });
  assert.doesNotThrow(() => assertLosslessParity(baseFull, JSON.stringify(validCompact)));
  const brokenCompact = structuredClone(validCompact);
  delete brokenCompact.products[0].productUrl;
  assert.throws(() => assertLosslessParity(baseFull, JSON.stringify(brokenCompact)), /productUrl mismatch/);
});
