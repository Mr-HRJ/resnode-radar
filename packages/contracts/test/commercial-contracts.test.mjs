import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyAffiliateParams,
  buildGoUrl,
  getActiveFeaturedSponsors,
  getAffiliateMeta,
  getProviderPartnerBadge,
  isTrustedProviderUrl,
  normalizeCommunityConfig,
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
});
