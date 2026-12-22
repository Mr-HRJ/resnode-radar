import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  DEFAULT_FILTERS,
  assertLosslessParity,
  classifyProduct,
  describeLocation,
  describeRouteProfile,
  evaluateProviderTags,
  formatSnapshotId,
  isExcludedDomesticEvent,
  isExcludedNonVpsRecord,
  matchesFilters,
  matchesRoute,
  normalizeProduct,
  projectToCompact,
  providerHealth
} from "../src/index.js";

const FX = {
  base: "CNY",
  date: "2026-11-28",
  rates: { CNY: 1, USD: 7.1, EUR: 7.6, JPY: 0.048, GBP: 9.0, CAD: 5.1 }
};
const NOW = Date.parse("2026-11-29T12:00:00Z");

function norm(product, idx = 0) {
  return normalizeProduct(
    {
      id: `test:${idx}`,
      sourceId: product.sourceId || `catalog-${product.providerId || "demo"}`,
      adapter: "public_catalog",
      status: "available",
      statusLabel: "可订购入口",
      price: "$29.00 Monthly",
      priceValue: 29,
      currency: "USD",
      evidence: "official",
      evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-official", rank: 2 },
      riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }],
      ...product
    },
    idx,
    FX,
    new Map(),
    NOW
  );
}

test("Gomami Pulse & Turin series resolve to CN-optimized 3-carrier premium and JPN maps to Japan Tokyo", () => {
  const jpn = norm({
    id: "catalog-gomami:plan:8e57c80cb897b890",
    sourceId: "catalog-gomami",
    providerId: "gomami",
    provider: "Gomami(狗妈咪)",
    category: "vps",
    name: "🗻JPN.Pulse.Nano",
    region: null,
    route: null,
    hardware: "2x vCPUs / 2GB Memory / 40GB NVME SSD",
    bandwidth: "500GB Traffic / 1Gbps VirtIO Port",
    sourceUrl: "https://gomami.io/store/jpn-pulse",
    orderUrl: "https://gomami.io/store/jpn-pulse/jpnpulsenano"
  });

  assert.equal(jpn._classify.ipTier.label, "回国优化");
  assert.equal(jpn._classify.hasCnOpt, true);
  assert.equal(jpn._classify.routeProfile.headline, "三网精品优化");
  assert.equal(jpn._classify.routeProfile.netCount, 3);
  assert.deepEqual(
    jpn._classify.routeProfile.chips.map((c) => c.label),
    ["电·CN2 GIA", "联·9929", "移·CMIN2"]
  );
  assert.equal(jpn._location.code, "JP");
  assert.equal(jpn._location.primary, "东京");
  assert.equal(jpn._location.isPending, false);
  assert.equal(jpn._numSpecs.cpuCores, 2);
  assert.equal(jpn._numSpecs.memoryGb, 2);

  const turin = norm({
    id: "catalog-gomami:plan:08efedf9d7ba0d6e",
    sourceId: "catalog-gomami",
    providerId: "gomami",
    provider: "Gomami(狗妈咪)",
    category: "vps",
    name: "🌋HKG.Turin.Mini",
    region: "香港",
    route: null,
    hardware: "2x vCPUs / 4GB Memory / 100GB NVME SSD",
    bandwidth: "1000GB Traffic / 2Gbps VirtIO Port",
    sourceUrl: "https://gomami.io/store/hkg-turin",
    orderUrl: "https://gomami.io/store/hkg-turin/hkgturinmini"
  });
  assert.equal(turin._classify.ipTier.label, "回国优化");
  assert.equal(turin._classify.routeProfile.headline, "三网精品优化");
  assert.equal(turin._classify.routeProfile.netCount, 3);
});

test("DMIT, V.PS, Neburst, SaltyFish, BWH, YUNYOO, Akko, CloudSilk, BestVM, ZgoCloud, HaloCloud, FXTRANSIT, LamHosting map CN-opt accurately while keeping international tiers unoptimized", () => {
  // DMIT Premium vs Eyeball vs Tier 1
  const dmitPrem = norm({
    providerId: "dmit",
    provider: "DMIT",
    category: "vps",
    name: "LAX AS3 Premium TINY",
    region: "美国",
    route: "Premium",
    sourceUrl: "https://www.dmit.io/pages/pricing"
  });
  assert.equal(dmitPrem._classify.ipTier.label, "回国优化");
  assert.equal(dmitPrem._classify.routeProfile.headline, "三网精品优化");
  assert.equal(dmitPrem._classify.routeProfile.netCount, 3);

  const dmitEb = norm({
    providerId: "dmit",
    provider: "DMIT",
    category: "vps",
    name: "LAX AS3 Eyeball TINY",
    region: "美国",
    route: "Eyeball",
    sourceUrl: "https://www.dmit.io/pages/pricing"
  });
  assert.equal(dmitEb._classify.ipTier.label, "回国优化");
  assert.equal(dmitEb._classify.hasCnOpt, true);
  assert.ok(dmitEb._classify.routeProfile.netCount >= 2);

  const dmitT1 = norm({
    providerId: "dmit",
    provider: "DMIT",
    category: "vps",
    name: "LAX AS3 Tier 1 TINY",
    region: "美国",
    route: "Tier 1",
    sourceUrl: "https://www.dmit.io/pages/pricing"
  });
  assert.equal(dmitT1._classify.ipTier.label, "国际纯落地");
  assert.equal(dmitT1._classify.hasCnOpt, false);

  // V.PS: FRA (3-net), SJC (CN2 GIA + 9929), NRT (SoftBank), KIX (IIJ), LON (9929), AMS/HKG (Intl)
  const vpsFra = norm({ providerId: "vps", provider: "V.PS", category: "vps", name: "FRA Starter", region: "德国", route: null, sourceUrl: "https://v.ps/products/cloud-kvm-vps/" });
  assert.equal(vpsFra._classify.routeProfile.headline, "三网精品优化");
  const vpsNrt = norm({ providerId: "vps", provider: "V.PS", category: "vps", name: "NRT Starter", region: "日本", route: null, sourceUrl: "https://v.ps/products/cloud-kvm-vps/" });
  assert.equal(vpsNrt._classify.hasCnOpt, true);
  assert.ok(vpsNrt._classify.routeProfile.chips.some((c) => c.label === "软银"));
  const vpsKix = norm({ providerId: "vps", provider: "V.PS", category: "vps", name: "KIX Starter", region: "日本", route: null, sourceUrl: "https://v.ps/products/cloud-kvm-vps/" });
  assert.equal(vpsKix._classify.hasCnOpt, true);
  assert.ok(vpsKix._classify.routeProfile.chips.some((c) => c.label === "IIJ"));
  const vpsAms = norm({ providerId: "vps", provider: "V.PS", category: "vps", name: "AMS Starter", region: "荷兰", route: null, sourceUrl: "https://v.ps/products/cloud-kvm-vps/" });
  assert.equal(vpsAms._classify.ipTier.label, "国际纯落地");
  const vpsHkg = norm({ providerId: "vps", provider: "V.PS", category: "vps", name: "HKG Starter", region: "香港", route: null, sourceUrl: "https://v.ps/products/cloud-kvm-vps/" });
  assert.equal(vpsHkg._classify.ipTier.label, "国际纯落地");

  // Neburst S3N/P5N vs TC
  const neburstS3n = norm({ providerId: "neburst", provider: "Neburst", category: "vps", name: "S3N-1C2G", region: "日本", route: null });
  assert.equal(neburstS3n._classify.routeProfile.headline, "三网精品优化");
  const neburstTc = norm({ providerId: "neburst", provider: "Neburst", category: "vps", name: "TC-16C32G", region: "香港", route: null });
  assert.equal(neburstTc._classify.ipTier.label, "国际纯落地");

  // SaltyFish p1 / e1 vs s1
  const sfP1 = norm({ providerId: "saltyfish", provider: "SaltyFish", category: "vps", name: "fra.p1.mini", region: "德国", route: null, sourceUrl: "https://portal.saltyfish.io/index.php?rp=%2Fstore%2Ffra-premium" });
  assert.equal(sfP1._classify.routeProfile.headline, "三网精品优化");
  const sfE1 = norm({ providerId: "saltyfish", provider: "SaltyFish", category: "vps", name: "sjc.e1.mini", region: "美国", route: null, sourceUrl: "https://portal.saltyfish.io/index.php?rp=%2Fstore%2Fsjc-elite" });
  assert.equal(sfE1._classify.hasCnOpt, true);
  const sfS1 = norm({ providerId: "saltyfish", provider: "SaltyFish", category: "vps", name: "sjc.s1.mini", region: "美国", route: null, sourceUrl: "https://portal.saltyfish.io/index.php?rp=%2Fstore%2Fsjc-standard" });
  assert.equal(sfS1._classify.ipTier.label, "国际纯落地");

  // BWH CN2 GIA-E & Hong Kong CN2 GIA -> 3-net premium, while plain KVM PROMO stays international
  const bwhGiaE = norm({ providerId: "bwh", provider: "搬瓦工(BWH)", category: "vps", name: "SPECIAL 40G KVM PROMO V5 - CN2 GIA ECOMMERCE VPS", region: "美国", route: "CN2 GIA" });
  assert.equal(bwhGiaE._classify.routeProfile.headline, "三网精品优化");
  assert.equal(bwhGiaE._classify.routeProfile.netCount, 3);
  const bwhKvm = norm({ providerId: "bwh", provider: "搬瓦工(BWH)", category: "vps", name: "40G KVM - PROMO VPS", region: "多地区（下单选择）", route: null });
  assert.equal(bwhKvm._classify.ipTier.label, "国际纯落地");

  // YUNYOO C.Pre / C.Std / C.Lite vs TCVM
  assert.equal(norm({ providerId: "yunyoo", category: "vps", name: "洛杉矶C.Pre CVM - Basic", region: "美国", route: null })._classify.routeProfile.headline, "三网精品优化");
  assert.equal(norm({ providerId: "yunyoo", category: "vps", name: "法兰克福C.Std - Mini", region: "德国", route: null })._classify.hasCnOpt, true);
  assert.equal(norm({ providerId: "yunyoo", category: "vps", name: "洛杉矶C.Lite - Plus", region: "美国", route: null })._classify.hasCnOpt, true);
  assert.equal(norm({ providerId: "yunyoo", category: "vps", name: "美国洛杉矶 TCVM - Mini", region: "美国", route: null })._classify.ipTier.label, "国际纯落地");

  // AkkoCloud KVM-CN2 -> 3-net premium
  const akkoUs = norm({ providerId: "akko", category: "vps", name: "美国圣何塞KVM-CN2-B1", region: "美国", route: null });
  assert.equal(akkoUs._classify.routeProfile.headline, "三网精品优化");
  assert.equal(akkoUs._classify.routeProfile.netCount, 3);

  // CloudSilk bgp4837 & bgp9929
  const cs4837 = norm({ providerId: "cloudsilk", category: "vps", name: "美国-大陆优化BGP-套餐A", region: "美国", route: "BGP", sourceUrl: "https://cloudsilk.io/store/mei-guo-sheng-he-sai-da-lu-you-hua-bgp4837" });
  assert.equal(cs4837._classify.routeProfile.netCount, 3);
  assert.ok(cs4837._classify.routeProfile.chips.some((c) => c.label.includes("4837")));
  const cs9929 = norm({ providerId: "cloudsilk", category: "vps", name: "美国-精品大陆优化BGP-套餐A", region: "美国", route: "BGP", sourceUrl: "https://cloudsilk.io/store/mei-guo-sheng-he-sai-jing-pin-da-lu-you-hua-bgp9929" });
  assert.equal(cs9929._classify.routeProfile.netCount, 3);
  assert.ok(cs9929._classify.routeProfile.chips.some((c) => c.label === "联·9929"));

  // BestVM Pro vs Standard BGP
  assert.equal(norm({ providerId: "bestvm", category: "vps", name: "美国Pro", region: "美国", route: null, sourceUrl: "https://bestvm.cloud/store/us1" })._classify.routeProfile.netCount, 3);
  assert.equal(norm({ providerId: "bestvm", category: "vps", name: "德国Pro", region: "德国", route: null, sourceUrl: "https://bestvm.cloud/store/de-pro" })._classify.routeProfile.netCount, 3);
  assert.equal(norm({ providerId: "bestvm", category: "vps", name: "日本BGP-B-2T", region: "日本", route: "BGP", sourceUrl: "https://bestvm.cloud/store/jp-b" })._classify.ipTier.label, "国际纯落地");

  // ZgoCloud LA Optimised vs HK International
  assert.equal(norm({ providerId: "zgovps", category: "vps", name: "Los Angeles AMD Optimised VPS · Starter", region: "美国", route: null, sourceUrl: "https://clients.zgovps.com/index.php?/cart/los-angeles-amd-optimised-vps/" })._classify.hasCnOpt, true);
  assert.equal(norm({ providerId: "zgovps", category: "vps", name: "HongKong AMD VPS · Starter", region: "香港", route: null, sourceUrl: "https://clients.zgovps.com/index.php?/cart/hongkong-amd-vps/" })._classify.ipTier.label, "国际纯落地");

  // HaloCloud DE Premium / USA Pro / HK Premium vs JP Standard
  assert.equal(norm({ providerId: "halocloud", category: "vps", name: "DE Premium - Lite", region: "德国", route: "DE Premium" })._classify.hasCnOpt, true);
  assert.equal(norm({ providerId: "halocloud", category: "vps", name: "USA Pro - Lite", region: "美国", route: "USA Pro" })._classify.hasCnOpt, true);
  assert.equal(norm({ providerId: "halocloud", category: "vps", name: "HK Premium - Lite", region: "香港", route: "HK Premium" })._classify.hasCnOpt, true);
  assert.equal(norm({ providerId: "halocloud", category: "vps", name: "JP Standard - Lite", region: "日本", route: "JP Standard" })._classify.ipTier.label, "国际纯落地");

  // FXTRANSIT AXIS / NOVA / VIA vs Tier1 (and slash-separated multi-country region expansion)
  assert.equal(norm({ providerId: "fxtransit", category: "vps", name: "AXIS - Nano", region: "香港", route: null })._classify.hasCnOpt, true);
  const fxNova = norm({ providerId: "fxtransit", category: "vps", name: "NOVA - Basic", region: "香港 / 日本 / 新加坡", route: null });
  assert.equal(fxNova._classify.hasCnOpt, true);
  assert.equal(fxNova._location.code, "GL");
  assert.equal(fxNova._location.primary, "多机房可选");
  assert.equal(fxNova._location.sub, "香港/日本 +1");
  assert.equal(norm({ providerId: "fxtransit", category: "vps", name: "Tier1 - Basic", region: "香港 / 日本 / 新加坡 / 美国", route: null })._classify.ipTier.label, "国际纯落地");

  // LamHosting ChinaRoute vs LiteRoute & HiNet-NAT
  assert.equal(norm({ providerId: "lamhosting", category: "vps", name: "HKCR-Zero", region: "香港", route: null, sourceUrl: "https://lamhosting.com/index.php/store/hongkong-chinaroute" })._classify.hasCnOpt, true);
  assert.equal(norm({ providerId: "lamhosting", category: "vps", name: "HKLR-Zero", region: "香港", route: null, sourceUrl: "https://lamhosting.com/index.php/store/hongkong-literoute" })._classify.ipTier.label, "国际纯落地");
  const lamHinetNat = norm({ providerId: "lamhosting", category: "home", name: "HiNet-A", region: "台湾", route: "HiNet", sourceUrl: "https://lamhosting.com/index.php/store/hinet-nat" });
  assert.equal(lamHinetNat._classify.isNat, true);
  assert.equal(lamHinetNat._classify.ipTier.label, "家宽·NAT");
});

test("Mainland China domestic check never misclassifies overseas China Optimized / China Route plans, while keeping Shanghai CNC domestic", () => {
  const hhostLa = norm({
    providerId: "hhost",
    provider: "HHost",
    category: "vps",
    name: "Los Angeles · LA China Optimized 1C/2 GB/10 GB",
    region: "美国",
    route: "LA China Optimized"
  });
  assert.equal(hhostLa._classify.isMainlandDomestic, false);
  assert.equal(hhostLa._classify.ipTier.label, "回国优化");

  const shandunHk = norm({
    providerId: "shandun",
    provider: "ShanDun",
    category: "vps",
    name: "HK Standard China Route",
    region: "香港",
    route: "BGP"
  });
  assert.equal(shandunHk._classify.isMainlandDomestic, false);
  assert.equal(shandunHk._classify.ipTier.label, "回国优化");

  const shanghaiCnc = norm({
    providerId: "leikwanhost",
    provider: "LeiKwanHost",
    category: "vps",
    name: "上海德国 CNC - Alpha (DE)",
    region: "德国",
    route: null
  });
  assert.equal(shanghaiCnc._classify.isMainlandDomestic, true);
  assert.equal(shanghaiCnc._classify.ipTier.label, "国内机房");
});

test("Single-CPU host model E5-2673 v3 on MoonVM HiNet/APOL VPS stays residential, while Dual Xeon E5-2680v4 dedicated stays baremetal", () => {
  const moonHinet = norm({
    providerId: "moonvm",
    provider: "MoonVM",
    category: "home",
    name: "DYNAMIC BUSINESS (HINET)",
    region: "台湾",
    route: "Taiwan Hinet VPS (DYNAMIC)",
    hardware: "2 E5-2673 v3 CPU / 2G DDR4 RAM / 20G (RAID-10) SSD",
    bandwidth: "1 Dynamic IPv4 / 600Mbps Shared / 24TB out"
  });
  assert.equal(moonHinet._classify.isResidential, true);
  assert.equal(moonHinet._classify.ipTier.label, "真家宽·ISP");
  assert.equal(moonHinet._classify.routeProfile.headline, "HiNet 住宅宽带");

  const moonApol = norm({
    providerId: "moonvm",
    provider: "MoonVM",
    category: "home",
    name: "DYNAMIC STARTER (APOL)",
    region: "台湾",
    route: "Taiwan APOL VPS (DYNAMIC)",
    hardware: "1 E5-2683 v3 CPU / 1G DDR4 RAM / 10G (RAID-10) SSD",
    bandwidth: "1 Dynamic IPv4 / 100Mbps Shared / 4TB out"
  });
  assert.equal(moonApol._classify.isResidential, true);
  assert.equal(moonApol._classify.ipTier.label, "真家宽·ISP");

  const shopEval = evaluateProviderTags("moonvm", [moonHinet, moonHinet, moonHinet, moonApol]);
  assert.equal(shopEval.metrics.liveResCount, 4);

  const yunyooDed = norm({
    providerId: "yunyoo",
    provider: "YUNYOO",
    category: "vps",
    name: "洛杉矶C.Std-E5-2680v4",
    region: "美国",
    route: "CMIN2 / 9929 / 双ISP",
    hardware: "CPU : Dual Xeon E5-2680v4 / 内存 : 256GB / DDR4 / 硬盘 : 3.84T - 7.68T / SSD",
    bandwidth: "带宽 : 100M (200M Burst) / 至少 1个 IPv4 (可更换双ISP)"
  });
  assert.equal(yunyooDed._classify.isResidential, false);
});

test("Residential & local ISPs (ATTVPS, BlossomHost, Tokyonline So-Net/KDDI, Boil AsahiNet/SeedNet/Telus/BIGLOBE) classify accurately without AsahiNet->HiNet false match", () => {
  const att = norm({
    providerId: "attvps",
    provider: "ATTVPS",
    category: "vps",
    name: "基础版",
    region: "美国",
    route: null,
    hardware: "2 核 vCore / 4GB DDR4 内存 / 20GB NVMe 高速存储",
    bandwidth: "独享 50 Mbps 带宽 / 不限流量",
    sourceUrl: "https://attvps.com/store/us-fixed-home-ip-vps"
  });
  assert.equal(att._classify.isResidential, true);
  assert.equal(att._classify.routeProfile.headline, "AT&T 住宅宽带");

  const blossomDc = norm({
    providerId: "blossomhost",
    provider: "BlossomHost",
    category: "vps",
    name: "ISP-XS",
    region: "美国",
    route: null,
    sourceUrl: "https://blossomhost.us/washington-dc-verizon-isp-vps/"
  });
  assert.equal(blossomDc._classify.isResidential, true);
  assert.match(blossomDc._classify.routeProfile.headline, /Verizon/);

  const tokyoSonet = norm({
    providerId: "tokyonline",
    provider: "Tokyonline",
    category: "vps",
    name: "So-Net - Standard",
    region: "日本",
    route: null,
    sourceUrl: "https://www.tokyonline.com/index.php?rp=/store/so-net"
  });
  assert.equal(tokyoSonet._classify.isResidential, true);
  assert.equal(tokyoSonet._classify.routeProfile.headline, "So-Net 住宅宽带");

  const boilAsahi = norm({
    providerId: "boil",
    provider: "Boil",
    category: "home",
    name: "2區 - 靜態 AsahiNet 1000Mbps VPS",
    region: "日本",
    route: "hiNet",
    sourceUrl: "https://cloud.boil.network/index.php?rp=/store/japan-shared-bandwidth"
  });
  assert.equal(boilAsahi._classify.isResidential, true);
  assert.doesNotMatch(boilAsahi._classify.routeProfile.headline, /\bHiNet\b/i);
  assert.equal(boilAsahi._classify.routeProfile.headline, "AsahiNet 住宅宽带");

  const boilSeednet = norm({
    providerId: "boil",
    provider: "Boil",
    category: "home",
    name: "SeedNet 300Mbps VPS",
    region: "台湾",
    route: "HiNet",
    sourceUrl: "https://cloud.boil.network/store/taiwan-home-broadband"
  });
  assert.equal(boilSeednet._classify.routeProfile.headline, "SeedNet 住宅宽带");

  const boilSoftbank = norm({
    providerId: "boil",
    provider: "Boil",
    category: "vps",
    name: "2區 - 靜態 SoftBank 1000Mbps VPS",
    region: "日本",
    route: "SoftBank",
    sourceUrl: "https://cloud.boil.network/index.php?rp=/store/japan-shared-bandwidth"
  });
  assert.equal(boilSoftbank._classify.isResidential, true);
  assert.equal(boilSoftbank._classify.ipTier.label, "真家宽·ISP");
  assert.equal(boilSoftbank._classify.routeProfile.headline, "日本软银直连");
});

test("describeRouteProfile expands Three-Net CN2 GIA, China Unicom Premium, and British Optimised accurately", () => {
  const sixCloudsGia = describeRouteProfile({
    name: "美国原生IP三网CN2 GIA大带宽 · 1核1G",
    route: "原生IP / CN2 GIA"
  }, { isNativeIp: true });
  assert.equal(sixCloudsGia.netCount, 3);
  assert.equal(sixCloudsGia.headline, "三网精品优化");
  assert.deepEqual(
    sixCloudsGia.chips.slice(0, 3).map((c) => c.label),
    ["电·CN2 GIA", "联·CN2 GIA", "移·CN2 GIA"]
  );

  const riven = describeRouteProfile({
    name: "Max VPS",
    route: "CN2 GIA / CMIN2",
    raw: { features: { Network: "China Telecom CN2 GIA, China Unicom Premium & China Mobile CMIN2" } }
  });
  assert.equal(riven.netCount, 3);
  assert.equal(riven.headline, "三网精品优化");
  assert.deepEqual(
    riven.chips.map((c) => c.label),
    ["电·CN2 GIA", "联·9929", "移·CMIN2"]
  );

  const ukOpt = describeRouteProfile({
    name: "Los Angeles AMD",
    route: "China Premium Optimised"
  });
  assert.equal(ukOpt.hasCnOpt, true);

  // Outbound-only 9929 with ordinary international return must NEVER be marked as return CN-optimized
  const outboundOnly = norm({
    providerId: "demo",
    category: "vps",
    name: "US Standard VPS",
    region: "美国",
    route: "三网去程9929，回程走普通国际线路"
  });
  assert.equal(outboundOnly._classify.hasCnOpt, false);
  assert.equal(outboundOnly._classify.ipTier.label, "国际纯落地");
  assert.equal(outboundOnly._classify.routeProfile.netCount, 0);

  // Explicit English negation ("no direct route to mainland China") suppresses CMI/IIJ transit false positives
  const zgoHkNegated = norm({
    providerId: "zgovps",
    category: "vps",
    name: "HongKong AMD VPS · Starter",
    region: "香港",
    route: "International transit (IIJ / CMI); no direct route to mainland China",
    sourceUrl: "https://clients.zgovps.com/index.php?/cart/hongkong-amd-vps/"
  });
  assert.equal(zgoHkNegated._classify.hasCnOpt, false);
  assert.equal(zgoHkNegated._classify.ipTier.label, "国际纯落地");
});

test("Legacy GB byte-unit false-UK and false-Multi regions are sanitized without touching genuine UK SKUs", () => {
  const breadUs = norm({
    providerId: "breadcloud",
    adapter: "public_catalog",
    name: "Crumb",
    region: "英国",
    hardware: "0.5 vCPU / 3 GB SSD",
    sourceUrl: "https://breadcloud.io/index.php?rp=%2Fstore%2Fus",
    orderUrl: "https://breadcloud.io/index.php?rp=/store/us/crumb"
  });
  assert.deepEqual(breadUs._regions, ["美国"]);
  assert.equal(breadUs._location.code, "US");

  const totVn = norm({
    providerId: "tothost",
    adapter: "public_catalog",
    name: "TOT M11",
    region: "英国",
    hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
    sourceUrl: "https://billing.tothost.vn/store/vps-m"
  });
  assert.deepEqual(totVn._regions, ["越南"]);
  assert.equal(totVn._location.code, "VN");

  const netcup = norm({
    providerId: "netcup",
    adapter: "public_catalog",
    name: "VPS 500 G12.5",
    region: "英国",
    hardware: "2 vCore (x86) / 4 GB RAM / 64 GB SSD",
    sourceUrl: "https://www.netcup.com/en/server/vps"
  });
  assert.equal(netcup._regions.includes("英国"), false);

  const hostdare = norm({
    providerId: "hostdare",
    adapter: "public_catalog",
    name: "ASSD1",
    region: "多地区（下单选择）",
    hardware: "1 vCPU / 1 GB RAM / 20 GB NVMe",
    sourceUrl: "https://bill.hostdare.com/store/cheap-amd-nvme-kvm-vps-la-usa",
    orderUrl: "https://bill.hostdare.com/store/cheap-amd-nvme-kvm-vps-la-usa/assd1"
  });
  assert.deepEqual(hostdare._regions, ["美国"]);
  assert.equal(hostdare._location.code, "US");
  assert.equal(hostdare._location.primary, "洛杉矶");

  const hostdzireSg = norm({
    providerId: "hostdzire",
    adapter: "public_catalog",
    name: "Plan/CPU/RAM Singapore VPS #1 2 GB DDR4 RAM",
    region: "多地区（下单选择）",
    hardware: "2 GB DDR4 RAM",
    sourceUrl: "https://hostdzire.com/cloud-vps-singapore.html"
  });
  assert.deepEqual(hostdzireSg._regions, ["新加坡"]);

  const hostdareCssd = norm({
    providerId: "hostdare",
    adapter: "public_catalog",
    name: "CSSD1",
    region: "多地区（下单选择）",
    route: "CN2 GIA / AS4809 / AS9929 / CMIN2 / AS58807",
    hardware: "1 vCPU / 1 GB RAM / 20 GB NVMe",
    sourceUrl: "https://bill.hostdare.com/store/premium-china-optimized-nvme-kvm"
  });
  assert.deepEqual(hostdareCssd._regions, ["美国"]);
  assert.equal(hostdareCssd._location.primary, "洛杉矶");

  // Genuine UK plans remain UK (including dedicated-parser Panstar UKISP and GreenCloud BudgetKVMCUK)
  const realUk = norm({
    providerId: "bage",
    adapter: "public_catalog",
    name: "United Kingdom - STARTER",
    region: "英国",
    hardware: "1 vCPU / 2GB RAM / 15GB SSD",
    sourceUrl: "https://www.bagevm.com/store/united-kingdom-servers"
  });
  assert.deepEqual(realUk._regions, ["英国"]);
  assert.equal(realUk._location.code, "GB");

  const panstarUkIsp = norm({
    providerId: "panstar",
    adapter: "public_catalog",
    name: "UKISP Nano",
    region: "英国",
    route: "Native ISP · International",
    hardware: "1 vCPU / 512 MB RAM / 5 GB",
    sourceUrl: "https://panstar.ai/api/ecs/catalog/plans?productId=29",
    orderUrl: "https://panstar.ai/servers?regionId=13&productId=29&planId=415&cycle=1"
  });
  assert.deepEqual(panstarUkIsp._regions, ["英国"]);
  assert.equal(panstarUkIsp._location.code, "GB");

  const greencloudUk = norm({
    providerId: "greencloud",
    adapter: "public_catalog",
    name: "BudgetKVMCUK-2",
    region: "英国",
    hardware: "2 cores / 2 GB RAM / 30 GB NVMe",
    sourceUrl: "https://www.greencloudvps.com/billing/store/budget-kvm-sale/?language=english",
    orderUrl: "https://www.greencloudvps.com/billing/store/budget-kvm-sale/budgetkvmcuk-2"
  });
  assert.deepEqual(greencloudUk._regions, ["英国"]);
  assert.equal(greencloudUk._location.code, "GB");

  // Boil legacy HK store records mislabeled as "日本" are repaired to "香港"
  const boilLegacyHk = norm({
    providerId: "boil",
    adapter: "public_catalog",
    category: "home",
    name: "HKT 300Mbps VPS",
    region: "日本",
    route: "HKT",
    sourceUrl: "https://cloud.boil.network/store/hong-kong-shared-bandwidth",
    orderUrl: "https://cloud.boil.network/store/hong-kong-shared-bandwidth/hkt-300mbps-deip"
  });
  assert.deepEqual(boilLegacyHk._regions, ["香港"]);
  assert.equal(boilLegacyHk._location.code, "HK");

  // Gomami Forge baremetal dedicated servers & root /store summary cards are marked _excludedNonVps
  const gomamiForge = norm({
    providerId: "gomami",
    adapter: "public_catalog",
    category: "vps",
    name: "⛰️HKG.Forge.Mini",
    region: "香港",
    hardware: "512GB NVME SSD",
    sourceUrl: "https://gomami.io/store/hkg-forge",
    orderUrl: "https://gomami.io/store/hkg-forge/hkgforgemini"
  });
  assert.equal(gomamiForge._excludedNonVps, true);
  assert.equal(matchesFilters(gomamiForge, DEFAULT_FILTERS, new Set()), false);
  const gHealth = providerHealth({ id: "gomami", inventoryNames: ["Gomami"] }, [gomamiForge]);
  assert.equal(gHealth.planCount, 0);
});

test("CompactSnapshot v1<->v2 lossless parity holds 100% across all enriched series, ISP, and sanitized-region records", () => {
  const generatedAt = "2026-11-29T10:00:00.000Z";
  const products = [
    {
      id: "catalog-gomami:plan:8e57c80cb897b890",
      sourceId: "catalog-gomami",
      providerId: "gomami",
      provider: "Gomami(狗妈咪)",
      category: "vps",
      adapter: "public_catalog",
      sourceUrl: "https://gomami.io/store/jpn-pulse",
      orderUrl: "https://gomami.io/store/jpn-pulse/jpnpulsenano",
      fetchedAt: generatedAt,
      status: "available",
      statusLabel: "可订购入口",
      price: "$29.00 USD Monthly",
      priceValue: 29,
      currency: "USD",
      name: "🗻JPN.Pulse.Nano",
      region: null,
      route: null,
      hardware: "2x vCPUs / 2GB Memory / 40GB NVME SSD",
      bandwidth: "500GB Traffic / 1Gbps VirtIO Port",
      evidence: "official",
      evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-official", rank: 2 },
      riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }],
      raw: { catalogPage: "https://gomami.io/store/jpn-pulse", billingCycle: "Monthly" }
    },
    {
      id: "catalog-breadcloud:plan:1",
      sourceId: "catalog-breadcloud",
      providerId: "breadcloud",
      provider: "BreadCloud",
      category: "vps",
      adapter: "public_catalog",
      sourceUrl: "https://breadcloud.io/index.php?rp=%2Fstore%2Fus",
      orderUrl: "https://breadcloud.io/index.php?rp=/store/us/crumb",
      fetchedAt: generatedAt,
      status: "available",
      statusLabel: "可订购入口",
      price: "$2.50 Monthly",
      priceValue: 2.5,
      currency: "USD",
      name: "Crumb",
      region: "英国",
      regions: [],
      hardware: "1 vCPU / 1 GB RAM / 10 GB SSD",
      bandwidth: "1 Gbps / 1 TB",
      evidence: "official",
      evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-official", rank: 2 },
      riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
    },
    {
      id: "catalog-moonvm:plan:2:0",
      sourceId: "catalog-moonvm",
      providerId: "moonvm",
      provider: "MoonVM",
      category: "home",
      adapter: "public_catalog",
      sourceUrl: "https://store.moonvm.com/cart.php",
      orderUrl: "https://store.moonvm.com/index.php?rp=/store/taiwan-hinet-vps-dynamic/dynamic-business-hinet",
      fetchedAt: generatedAt,
      status: "available",
      statusLabel: "可订购入口",
      price: "$39.00 Monthly",
      priceValue: 39,
      currency: "USD",
      name: "DYNAMIC BUSINESS (HINET)",
      region: "台湾",
      route: "Taiwan Hinet VPS (DYNAMIC)",
      hardware: "2 E5-2673 v3 CPU / 2G DDR4 RAM / 20G (RAID-10) SSD",
      bandwidth: "1 Dynamic IPv4 / 600Mbps Shared / 24TB out",
      evidence: "official",
      evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-official", rank: 2 },
      riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
    }
  ];

  const payload = {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 3,
    summary: { total: 3, available: 3, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    exchangeRates: FX,
    products
  };
  const v1Sha256 = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const snapshotId = formatSnapshotId(generatedAt, v1Sha256);
  const { snapshot } = projectToCompact(payload, { v1Sha256, snapshotId });
  assert.equal(assertLosslessParity(payload, JSON.stringify(snapshot), NOW), true);
});

test("Round 2 P1 regressions: explicit negation overrides series defaults, single-carrier attribution never bleeds, residential negations align, and Terabix Milan CPU codename stays pending", () => {
  // R2-P1-1: Explicit no-CN-direct negation on an optimised series SKU must override series defaults & carrier chips
  const zgoLaNegated = norm({
    providerId: "zgovps",
    category: "vps",
    name: "Los Angeles AMD Optimised VPS · Starter",
    region: "美国",
    route: "International BGP (No direct route to mainland China)",
    sourceUrl: "https://clients.zgovps.com/index.php?/cart/los-angeles-amd-optimised-vps/",
    orderUrl: "https://clients.zgovps.com/index.php?/cart/los-angeles-amd-optimised-vps/"
  });
  assert.equal(zgoLaNegated._classify.hasCnOpt, false);
  assert.equal(zgoLaNegated._classify.ipTier.label, "国际纯落地");
  assert.equal(zgoLaNegated._classify.routeProfile.netCount, 0);
  assert.equal(
    zgoLaNegated._classify.routeProfile.chips.some((c) => /^(?:电|联|移)·/.test(c.label)),
    false
  );

  // R2-P1-3: Single-carrier attributed backbone ("电信回程9929", "联通回程 CN2 GIA", "移动回程 9929", "电信回程 CMIN2") stays single-net
  const ctOnly9929 = norm({
    providerId: "demo",
    category: "vps",
    name: "US Custom Route",
    region: "美国",
    route: "电信回程9929"
  });
  assert.equal(ctOnly9929._classify.routeProfile.netCount, 1);
  assert.equal(ctOnly9929._classify.routeProfile.scopeBadge, "单网");
  assert.deepEqual(
    ctOnly9929._classify.routeProfile.chips.map((c) => c.label),
    ["电·9929"]
  );

  const cuOnlyGia = norm({
    providerId: "demo",
    category: "vps",
    name: "US Custom CU",
    region: "美国",
    route: "联通回程 CN2 GIA"
  });
  assert.equal(cuOnlyGia._classify.routeProfile.netCount, 1);
  assert.deepEqual(
    cuOnlyGia._classify.routeProfile.chips.map((c) => c.label),
    ["联·CN2 GIA"]
  );

  const cmOnly9929 = norm({
    providerId: "demo",
    category: "vps",
    name: "US Custom CM",
    region: "美国",
    route: "移动回程 9929"
  });
  assert.equal(cmOnly9929._classify.routeProfile.netCount, 1);
  assert.deepEqual(
    cmOnly9929._classify.routeProfile.chips.map((c) => c.label),
    ["移·9929"]
  );

  const dualShared9929 = norm({
    providerId: "demo",
    category: "vps",
    name: "US Dual 9929",
    region: "美国",
    route: "电信/联通回程 9929"
  });
  assert.equal(dualShared9929._classify.routeProfile.netCount, 2);
  assert.deepEqual(
    dualShared9929._classify.routeProfile.chips.map((c) => c.label),
    ["电·9929", "联·9929"]
  );

  // R2-P1-4: Negated residential claims ("不提供家宽", "没有住宅 IP") never classify as residential
  for (const negText of ["不提供家宽", "没有住宅 IP", "不支持家宽", "并非住宅 IP"]) {
    const rec = norm({
      providerId: "demo",
      category: "home",
      name: "BGP VPS",
      region: "美国",
      route: negText
    });
    assert.equal(rec._classify.isResidential, false, negText);
    assert.equal(rec._classify.ipTier.label, "国际纯落地", negText);
  }

  // R2-P1-6: Terabix CVM-*-Milan (AMD EPYC Milan CPU codename) stays pending "-- 待核验" and out of EU filter
  for (const rawRegion of [null, "意大利"]) {
    const terabixMilan = norm({
      id: "catalog-terabix:plan:636b0bd43517aff9",
      sourceId: "catalog-terabix",
      providerId: "terabix",
      provider: "Terabix",
      adapter: "public_catalog",
      category: "vps",
      name: "CVM-4GB-Milan",
      region: rawRegion,
      hardware: "2 vCPU (AMD EPYC Milan) / 4 GB DDR4 Memory / 30 GB NVMe Gen4 (RAID-1)",
      sourceUrl: "https://clients.terabix.net/index.php/store/cloud-vm-standard",
      orderUrl: "https://clients.terabix.net/index.php/store/cloud-vm-standard/cvm-4gb-milan"
    });
    assert.deepEqual(terabixMilan._regions, []);
    assert.equal(terabixMilan._location.code, "--");
    assert.equal(terabixMilan._location.primary, "待核验");
    assert.equal(terabixMilan._location.isPending, true);
    assert.deepEqual(terabixMilan._macroRegions, []);
    assert.equal(matchesFilters(terabixMilan, { ...DEFAULT_FILTERS, region: "EU" }, new Set()), false);
  }

  // Genuine Milan Italy SKU (Misaka MIL02) still resolves to IT & EU
  const misakaMilan = norm({
    id: "catalog-misaka-europe:plan:milan-1",
    sourceId: "catalog-misaka-europe",
    providerId: "misaka",
    provider: "Misaka",
    adapter: "public_catalog",
    category: "vps",
    name: "E2-S1 · Milan MIL02",
    region: "意大利 · 米兰",
    hardware: "1 vCPU / 1 GB RAM / 16 GB SSD",
    sourceUrl: "https://www.misaka.io/locations/milan"
  });
  assert.equal(misakaMilan._location.code, "IT");
  assert.equal(misakaMilan._location.primary, "米兰");
  assert.equal(matchesFilters(misakaMilan, { ...DEFAULT_FILTERS, region: "EU" }, new Set()), true);
});

test("Round 3 P1 regressions: ordinary return overrides series defaults, bare carrier+回程 never fabricates direct badges, features vs raw.features parity, locale path stripping, and explicit non-native IP veto", () => {
  // R3-P1-2: V.PS KIX Starter with explicit outbound-only + ordinary international return overrides series IIJ default
  const vpsKixOrdinary = norm({
    providerId: "vps",
    provider: "V.PS",
    category: "vps",
    name: "KIX Starter",
    region: "日本",
    route: "三网去程 IIJ，回程走普通国际线路",
    sourceUrl: "https://v.ps/products/cloud-kvm-vps/"
  });
  assert.equal(vpsKixOrdinary._classify.hasCnOpt, false);
  assert.equal(vpsKixOrdinary._classify.ipTier.label, "国际纯落地");
  assert.equal(matchesRoute(vpsKixOrdinary, "iij_sb"), false);

  // R3-P1-3: Bare carrier + "回程" with non-CN transit ("移动回程 NTT", "电信回程 Cogent") never fabricates CMI or direct badges
  for (const r of ["移动回程 NTT", "电信回程 Cogent", "联通回程 GTT", "三网回程 NTT"]) {
    const prof = describeRouteProfile({ name: "Intl VPS", route: r });
    assert.equal(prof.hasCnOpt, false, r);
    assert.equal(prof.netCount, 0, r);
    assert.equal(prof.chips.some((c) => /^(?:电|联|移)·/.test(c.label)), false, r);
  }

  // R3-P1-4: Top-level features vs raw.features precedence parity across v1 <-> v2 CompactSnapshot
  const generatedAt = "2026-11-29T10:00:00.000Z";
  const conflictProduct = {
    id: "catalog-halocloud:plan:53",
    sourceId: "catalog-halocloud",
    providerId: "halocloud",
    provider: "HaloCloud",
    category: "vps",
    adapter: "public_catalog",
    sourceUrl: "https://my.halocloud.net/index.php?rp=%2Fstore",
    fetchedAt: generatedAt,
    status: "available",
    statusLabel: "可订购入口",
    price: "$5.50 / Monthly",
    priceValue: 5.5,
    currency: "USD",
    name: "DE Premium - Lite",
    region: "德国",
    features: { 线路: "No direct route to mainland China" },
    raw: { features: { 线路: "9929" } },
    evidence: "official",
    evidenceLevel: { value: "official-order", label: "官方订购入口", className: "is-official", rank: 2 },
    riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
  };
  const conflictPayload = {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    exchangeRates: FX,
    products: [conflictProduct]
  };
  const cSha = createHash("sha256").update(JSON.stringify(conflictPayload)).digest("hex");
  const { snapshot: cSnap } = projectToCompact(conflictPayload, {
    v1Sha256: cSha,
    snapshotId: formatSnapshotId(generatedAt, cSha)
  });
  assert.equal(assertLosslessParity(conflictPayload, JSON.stringify(cSnap), NOW), true);
  assert.equal(norm(conflictProduct)._classify.ipTier.label, "国际纯落地");

  // R3-P1-6: Explicit "非原生 IP" vetoes "Native IP" in plan title
  const nonNative = norm({
    providerId: "demo",
    category: "vps",
    name: "US Native IP VPS",
    region: "美国",
    route: "非原生 IP"
  });
  assert.equal(nonNative._classify.isNativeIp, false);
  // Denying a native IP says nothing about the route.
  assert.equal(nonNative._classify.ipTier.label, "机房VPS");
});

test("Round 4 P1 regressions: VMRack Low Stock bms.* exclusion and Tier-1 return (三网回程 NTT) blocking series IIJ", () => {
  // 1. VMRack "Low Stock bms.*" bare-metal SKUs are excluded without mutating name or savedKey
  const vmrackLowStockBms = norm({
    id: "catalog-vmrack:plan:710655276c2b5194",
    sourceId: "catalog-vmrack",
    providerId: "vmrack",
    provider: "VMRack",
    adapter: "public_catalog",
    category: "vps",
    name: "Low Stock bms.i1g.2xlarge",
    hardware: "64GB DDR4 / 3.2TB NVMe",
    sourceUrl: "https://www.vmrack.net/pricing"
  });
  assert.equal(vmrackLowStockBms.name, "Low Stock bms.i1g.2xlarge");
  assert.equal(vmrackLowStockBms._excludedNonVps, true);
  assert.equal(matchesFilters(vmrackLowStockBms, { ...DEFAULT_FILTERS, status: "all" }, new Set()), false);

  // 2. Explicit Tier-1 international return ("三网回程 NTT") on V.PS KIX Starter blocks series IIJ default
  const vpsKixNtt = norm({
    providerId: "vps",
    provider: "V.PS",
    category: "vps",
    name: "KIX Starter",
    region: "日本",
    route: "三网回程 NTT",
    sourceUrl: "https://v.ps/products/cloud-kvm-vps/"
  });
  assert.equal(vpsKixNtt._classify.hasCnOpt, false);
  assert.equal(vpsKixNtt._classify.ipTier.label, "国际纯落地");
  assert.equal(matchesRoute(vpsKixNtt, "iij_sb"), false);
});

test("Pure China Mainland domestic VPS and events are excluded across contracts while overseas CN-opt & JDIDC overseas plans remain intact", () => {
  const domesticSamples = [
    { name: "十堰电信大带宽 4H4G", region: "中国内地", note: "大陆 · 单线流量云 · 华中十堰云" },
    { name: "九江电信(通用型 g6)", region: null, note: "KD · 三方资源 · 华东2 九江电信" },
    { name: "沈阳电信(通用型 ga)", region: null, note: "KD · 三方资源 · 东北1 沈阳电信" },
    { name: "鞍山电信(内存型 ma)", region: null, note: "KD · 三方资源 · 东北2 鞍山电信" },
    { name: "海口电信(通用型 g7)", region: null, note: "KD · 三方资源 · 华南4 海口电信" },
    { name: "芜湖联通(内存型 mg7)", region: null, note: "KD · 三方资源 · 华东6 芜湖联通" },
    { name: "新乡联通(峰驰型 pa)", region: null, note: "KD · 三方资源 · 华中3 新乡联通" },
    { name: "郑州联通(通用型 g6)", region: null, note: "KD · 三方资源 · 华中4 郑州联通" },
    { name: "济南移动-Xeon Gold", region: null, note: "KK · 三方资源 · 济南移动" },
    { name: "I9高频云 8H16G", region: "中国内地", note: "大陆 · 单线经典云 · i9高频云" },
    { name: "标准云 2H4G", region: "上海" },
    { name: "标准云 2H4G", region: "Shanghai" },
    { name: "标准云 2H4G", region: "河南" },
    { name: "标准云 2H4G", region: "中国大陆" },
    { name: "标准云 2H4G", region: "CN" },
    { name: "标准云 2H4G", region: "内地" }
  ];

  for (const [idx, sample] of domesticSamples.entries()) {
    const rec = norm({
      id: `catalog-jdidc:plan:dom-${idx}`,
      providerId: "jdidc",
      provider: "JDIDC",
      category: "vps",
      ...sample
    }, idx);
    assert.equal(isExcludedNonVpsRecord(rec), true, `must exclude domestic plan ${sample.name}`);
    assert.equal(rec._excludedNonVps, true, `normalized _excludedNonVps must be true for ${sample.name}`);
    assert.equal(matchesFilters(rec, { ...DEFAULT_FILTERS, status: "all" }, new Set()), false);
    assert.equal(
      isExcludedDomesticEvent({
        id: `2026-12-07T08:00:00.000Z|price|catalog-jdidc:plan:dom-${idx}`,
        at: "2026-12-07T08:00:00.000Z",
        type: "price",
        productId: `catalog-jdidc:plan:dom-${idx}`,
        providerId: "jdidc",
        provider: "JDIDC",
        name: sample.name,
        region: sample.region
      }),
      true,
      `must exclude domestic event ${sample.name}`
    );
  }

  // Overseas plans (including JDIDC overseas & China-Optimized / China-Direct URLs & Shanghai-to-DE CNC) must stay visible
  const overseasSamples = [
    { providerId: "jdidc", provider: "JDIDC", name: "香港轻量云 2H2G", region: "香港", note: "海外 · 轻量云 · 香港CN2轻量云" },
    { providerId: "jdidc", provider: "JDIDC", name: "美国3区9929 2H2G", region: "美国", note: "美国 · 经典云 · 美国3区9929精品云" },
    { providerId: "jdidc", provider: "JDIDC", name: "德国双ISP住宅云主机◆2核 2GB A型", region: "德国", note: "双ISP · 德国家宽ISP A区" },
    { providerId: "hhost", provider: "HHost", name: "Los Angeles · LA China Optimized 1C/2 GB/10 GB", region: "美国", sourceUrl: "https://www.hhost.com/#pricing" },
    { providerId: "hostdare", provider: "HostDare", name: "CSSD4", region: "美国", sourceUrl: "https://bill.hostdare.com/store/premium-china-optimized-nvme-kvm" },
    { providerId: "jindouyun", provider: "筋斗云", name: "TWPX-1", region: null, sourceUrl: "https://www.nimbus.com.tw/products/proxy-china-direct/" },
    { providerId: "leikwanhost", provider: "LeiKwanHost", name: "上海德国 CNC - Alpha (DE)", region: "德国", sourceUrl: "https://buy.leikwanhost.com/index.php?rp=/store/cloud-network-connect" },
    { providerId: "demo", provider: "DemoCloud", name: "跨境双线 2H4G", region: "中国内地 · 上海 / 香港" },
    { providerId: "demo", provider: "DemoCloud", name: "跨境双线 2H4G", region: "中国内地 · 上海 / 澳门" }
  ];

  for (const [idx, sample] of overseasSamples.entries()) {
    const rec = norm({ id: `overseas:${idx}`, category: "vps", ...sample }, 100 + idx);
    assert.equal(isExcludedNonVpsRecord(rec), false, `must keep overseas plan ${sample.name}`);
    assert.equal(rec._excludedNonVps, false);
    assert.equal(matchesFilters(rec, { ...DEFAULT_FILTERS, status: "all" }, new Set()), true);
  }

  // Mixed mainland + overseas region (HK / Macau) must stay consistent across products and events
  for (const mixedRegion of ["中国内地 · 上海 / 香港", "中国内地 · 上海 / 澳门"]) {
    assert.equal(
      isExcludedDomesticEvent({
        id: "2026-12-07T08:00:00.000Z|restock|demo:mixed",
        at: "2026-12-07T08:00:00.000Z",
        type: "restock",
        productId: "demo:mixed",
        providerId: "demo",
        provider: "DemoCloud",
        name: "跨境双线 2H4G",
        region: mixedRegion
      }),
      false,
      `mixed region ${mixedRegion} event must not be excluded`
    );
  }

  // Delisted domestic plan event with region:null & generic name is caught via orderUrl slug
  assert.equal(
    isExcludedDomesticEvent({
      id: "2026-12-07T08:00:00.000Z|restock|catalog-leikwanhost:plan:delta",
      at: "2026-12-07T08:00:00.000Z",
      type: "restock",
      productId: "catalog-leikwanhost:plan:delta",
      providerId: "leikwanhost",
      provider: "LeiKwanHost",
      name: "Delta (Traffic)",
      region: null,
      orderUrl: "https://buy.leikwanhost.com/index.php?rp=/store/shanghai-vps/delta-traffic"
    }),
    true
  );

  assert.equal(
    isExcludedDomesticEvent({
      id: "2026-12-07T08:00:00.000Z|restock|webhorizon:1",
      at: "2026-12-07T08:00:00.000Z",
      type: "restock",
      productId: "webhorizon:1",
      providerId: "webhorizon",
      provider: "WebHorizon",
      name: "Ryzen-KVM-1GB (Singapore)",
      region: "新加坡"
    }),
    false
  );
});

test("a merchant that states no route is shown as unstated, never as unoptimised", () => {
  const plain = { providerId: "greencloud", provider: "GreenCloud(绿云)", category: "vps", name: "KVMTX-1", region: "美国", route: null, status: "available" };
  const silent = norm(plain)._classify;
  assert.equal(silent.isRouteUnknown, true);
  assert.equal(silent.isLanding, false);
  assert.equal(silent.ipTier.label, "机房VPS");
  assert.equal(silent.routeProfile.headline, "线路未标明");
  assert.deepEqual(silent.routeProfile.chips, []);
  // A product-line name is not a statement about the network either.
  assert.equal(norm({ ...plain, providerId: "misaka", route: "Premium · Standard NVMe (Gen2)" })._classify.isRouteUnknown, true);

  for (const route of ["BGP", "Tier 1 Transit", "国际线路", "洛杉矶 Pro 机房 · 常规线路", "AS60068", "无大陆优化"]) {
    const stated = norm({ ...plain, route })._classify;
    assert.equal(stated.isRouteUnknown, false, route);
    assert.equal(stated.isLanding, true, route);
  }
  // Reviewed product series keep their verdict without a route field.
  const reviewed = norm({ ...plain, providerId: "bwh", name: "40G KVM - PROMO VPS" })._classify;
  assert.equal(reviewed.isLanding, true);

  assert.equal(matchesFilters(norm(plain), { ...DEFAULT_FILTERS, track: "landing" }), false);
  assert.equal(matchesFilters(norm(plain), { ...DEFAULT_FILTERS, opt: "intl" }), false);
  assert.equal(matchesFilters(norm(plain), { ...DEFAULT_FILTERS, track: "vps" }), true);
});

test("fees, add-ons and services sold through a billing portal are not plans", () => {
  const item = (name, extra = {}) => ({ id: name, providerId: "vmiss", provider: "VMISS", category: "vps", name, status: "available", price: null, ...extra });
  for (const name of ["Customized Service", "IP Replacement", "Colocation Service", "Abusive fines", "Payment Dispute", "Tips", "IPv4 Address Leasing", "打赏"]) {
    assert.equal(isExcludedNonVpsRecord(item(name)), true, name);
  }
  for (const name of ["IPv4 Replacement", "IPv6 Address Leasing", "Extra IP Change"]) {
    assert.equal(isExcludedNonVpsRecord(item(name)), true, name);
  }
  // A traffic allowance is not a server.
  for (const hardware of ["10 TB traffic", "Traffic: 10 TB", "10 TB"]) {
    assert.equal(isExcludedNonVpsRecord(item("Colocation Service", { hardware })), true, hardware);
  }
  for (const [name, hardware] of [
    ["US.LA.CMIN2.Basic", null], ["TipTop Cloud 1G", null], ["Domain VPS 2C4G", "2 vCPU / 4 GB RAM"], ["Tips VPS", "1 vCPU / 1 GB RAM"],
    ["Windows VPS + License", "1vCPU / 512MB"], ["Windows VPS + License", null], ["License Pack", "2C / 4G / 40G SSD"]
  ]) {
    assert.equal(isExcludedNonVpsRecord(item(name, { hardware })), false, name);
  }
});

test("an optimisation without a named destination is neither a mainland route nor proof of none", () => {
  const base = { providerId: "panstar", provider: "PanStar", category: "vps", name: "HK Pro 1", region: "香港", status: "available" };
  for (const route of ["International Optimized", "International Optimized + Anycast IP", "网络优化"]) {
    const c = norm({ ...base, route })._classify;
    assert.equal(c.hasCnOpt, false, route);
    assert.equal(c.isLanding, false, route);
    assert.match(c.routeProfile.headline, /优化（范围未注明）/, route);
    assert.doesNotMatch(c.routeProfile.chips.map((chip) => chip.label).join(" "), /无优化/, route);
    assert.equal(matchesFilters(norm({ ...base, route }), { ...DEFAULT_FILTERS, opt: "intl" }), false, route);
  }
  // A merchant's reviewed series is only a default; the plan's own words come first.
  const reviewed = norm({ ...base, providerId: "halocloud", provider: "HaloCloud", name: "JP Standard - Lite", route: "International Optimized" })._classify;
  assert.equal(reviewed.isLanding, false);
  // Marketing words in a name say nothing about the route; the same word in the route field does.
  assert.equal(norm({ ...base, name: "Global Business 1", route: null })._classify.isRouteUnknown, true);
  assert.equal(norm({ ...base, name: "Compute Optimized 1", route: null })._classify.isRouteUnknown, true);
  assert.equal(norm({ ...base, route: "International" })._classify.isLanding, true);
});

test("a residential plan without a stated route says so next to its access type", () => {
  const labels = (extra) =>
    norm({ providerId: "zlidc", provider: "ZLIDC", category: "home", name: "US Dual ISP 1", region: "美国", ...extra })
      ._classify.routeProfile.chips.map((chip) => chip.label);
  assert.deepEqual(labels({ route: null }), ["双ISP", "线路未标明"]);
  assert.ok(!labels({ route: "双ISP 9929" }).includes("线路未标明"));
});
