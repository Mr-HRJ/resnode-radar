import { providers } from "./providers-catalog.js";
import { monthlyCnyFromQuote, priceQuote } from "./pricing.js";
import {
  NO_CN_OPT_NEGATION_SOURCE,
  OUTBOUND_ONLY_ROUTE_CLAUSE_SOURCE,
  extractStoreUrlSlug,
  hasExplicitUnoptimizedReturn,
  hasProductUnoptimizedReturn,
  inferVerifiedSeriesRoute,
  resolveNormalizedRegions,
  hasReviewedRouteSeries,
  hasRouteStatement,
  hasVagueOptimization,
  sanitizeDeclaredRoute,
  stripCpuCodenames
} from "./route-profiles.js";

/** A full ISO instant with a time zone. `Date.parse` alone also accepts bare dates and free text. */
export function isIsoInstant(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

export const ROUTE_OPTIONS = [
  { value: "all", label: "全部线路" },
  { value: "cn2", label: "电信 CN2 GIA/GT" },
  { value: "9929", label: "联通 9929" },
  { value: "cmin2", label: "移动 CMIN2" },
  { value: "4837", label: "联通 4837" },
  { value: "iij_sb", label: "日本 软银/IIJ" },
  { value: "hinet", label: "台湾 HiNet" },
  { value: "bgp", label: "BGP 国际" },
  { value: "other", label: "其他 / 未标明" }
];

export const MACRO_REGIONS = [
  { value: "all", label: "全部地区", flag: "" },
  { value: "US", label: "美国", flag: "🇺🇸" },
  { value: "HK", label: "香港", flag: "🇭🇰" },
  { value: "JP", label: "日本", flag: "🇯🇵" },
  { value: "TW", label: "台湾", flag: "🇹🇼" },
  { value: "SG", label: "新加坡", flag: "🇸🇬" },
  { value: "GB", label: "英国", flag: "🇬🇧" },
  { value: "DE", label: "德国", flag: "🇩🇪" },
  { value: "KR", label: "韩国", flag: "🇰🇷" },
  { value: "EU", label: "欧洲其他", flag: "🇪🇺" },
  { value: "APAC", label: "亚太其他", flag: "🌏" },
  { value: "MULTI", label: "多地区/全球", flag: "◎" }
];

export const OPT_OPTIONS = [
  { value: "all", label: "不限优化" },
  { value: "3net", label: "三网优化" },
  { value: "2net", label: "双网+优化" },
  { value: "opt", label: "⚡ 有回国优化" },
  { value: "intl", label: "🌐 国际/无优化" },
  { value: "native", label: "🛡 原生/双ISP" }
];

export const BUDGET_OPTIONS = [
  { value: "all", label: "不限预算", min: null, max: null },
  { value: "0-20", label: "≤ ￥20", min: 0, max: 20 },
  { value: "20-50", label: "￥20–50", min: 20, max: 50 },
  { value: "50-100", label: "￥50–100", min: 50, max: 100 },
  { value: "100-200", label: "￥100–200", min: 100, max: 200 },
  { value: "200+", label: "￥200+", min: 200, max: null }
];

export const CPU_OPTIONS = [
  { value: "all", label: "不限" },
  { value: "1", label: "1 核" },
  { value: "2", label: "2 核" },
  { value: "4", label: "3–4 核" },
  { value: "8+", label: "6 核+" }
];

export const MEMORY_OPTIONS = [
  { value: "all", label: "不限" },
  { value: "le1", label: "≤ 1GB" },
  { value: "2", label: "2GB" },
  { value: "4", label: "4GB" },
  { value: "8", label: "8GB" },
  { value: "16+", label: "16GB+" }
];

export const DISK_OPTIONS = [
  { value: "all", label: "不限" },
  { value: "le20", label: "≤ 20G" },
  { value: "21-50", label: "21–50G" },
  { value: "51-100", label: "51–100G" },
  { value: "100+", label: "100G+" }
];

export const BANDWIDTH_OPTIONS = [
  { value: "all", label: "不限" },
  { value: "le100", label: "≤ 100M" },
  { value: "200-500", label: "200–500M" },
  { value: "1g", label: "1Gbps" },
  { value: "2.5g+", label: "2Gbps+" }
];

export const TRAFFIC_OPTIONS = [
  { value: "all", label: "不限" },
  { value: "le500", label: "≤ 500G" },
  { value: "501-1024", label: "501G–1T" },
  { value: "1t-3t", label: "1T–3T" },
  { value: "3t+", label: "3T+" },
  { value: "unlimited", label: "♾ 不限流量" }
];

export const CYCLE_OPTIONS = [
  { value: "all", label: "全部周期" },
  { value: "monthly", label: "月付" },
  { value: "quarterly", label: "季付" },
  { value: "semiannual", label: "半年付" },
  { value: "annual", label: "年付+" }
];

export function text(value, fallback = "-") {
  if (value === undefined || value === null || value === "") return fallback;
  return String(value);
}

// Mathematically verified NFKC-invariant & zh-CN-lowercase-invariant character set.
const NFKC_SAFE_RE = /^[\x20-\x7e\u4e00-\u9fff·•—–¥€£]+$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/g;
const MULTI_WS_RE = /\s+/g;

export function normalizeSearch(value) {
  const str = text(value, "");
  if (!str) return "";
  return (NFKC_SAFE_RE.test(str) ? str : str.normalize("NFKC")).toLowerCase();
}

// Split once per query. Plan search indexes are already normalized.
export function searchTerms(query) {
  return normalizeSearch(query).split(/\s+/).filter(Boolean);
}

export function matchesSearchTerms(normalizedText, terms) {
  return terms.every((term) => normalizedText.includes(term));
}

export function escapeHtml(value) {
  return text(value, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function safeUrl(value, baseHref = globalThis.window?.location?.href || "https://resnode-radar.local/") {
  const href = text(value, "").trim();
  if (!href) return "";
  try {
    const url = new URL(href, baseHref);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch {
    return "";
  }
  return "";
}

export function plain(value) {
  if (typeof value === "number") return String(value);
  if (typeof value !== "string" || value.length === 0) return "";
  const len = value.length;
  const hasLt = value.includes("<");
  const hasAmp = value.includes("&");
  if (
    !hasLt &&
    !hasAmp &&
    value.charCodeAt(0) !== 32 &&
    value.charCodeAt(len - 1) !== 32 &&
    !value.includes("  ") &&
    NFKC_SAFE_RE.test(value)
  ) {
    return value;
  }
  let out = NFKC_SAFE_RE.test(value) ? value : value.normalize("NFKC");
  if (hasLt || out.includes("<")) {
    out = out
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<[^>]*>/g, " ");
  }
  if (hasAmp || out.includes("&")) {
    out = out.replace(/&(?:nbsp|#160);/gi, " ");
  }
  return out.replace(CTRL_CHAR_RE, " ").replace(MULTI_WS_RE, " ").trim();
}

export function formatDateTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatShortTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatClockTime(value) {
  if (!value) return "--:--";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--:--";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatDayKey(value) {
  if (!value) return "未知日期";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "未知日期";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatCny(amount) {
  if (!Number.isFinite(amount)) return "-";
  if (amount >= 100) return `￥${Math.round(amount)}`;
  return `￥${amount.toFixed(1)}`;
}

const currencySymbols = {
  USD: "$", CNY: "￥", EUR: "€", GBP: "£", JPY: "JP¥", HKD: "HK$",
  CAD: "CA$", AUD: "A$", TWD: "NT$", SGD: "S$", KRW: "₩", VND: "₫"
};
const quoteAmountFormat = new Intl.NumberFormat("en-US", { useGrouping: false, maximumFractionDigits: 20 });

export function formatPriceLabel(product, quote = priceQuote(product || {})) {
  const original = plain(product?.price) || "未公开报价";
  const symbol = currencySymbols[quote.currency];
  if (!symbol || quote.amount === null || quote.period.startsWith("周期")) return original;
  const period = quote.period === "季" ? "季度" : quote.period;
  const amtStr = String(quote.amount);
  const formattedAmt =
    amtStr.includes("e") || amtStr.includes("E") ? quoteAmountFormat.format(quote.amount) : amtStr;
  return `${symbol}${formattedAmt}/${period}${quote.baseOnly ? "起" : ""}`;
}

export const STALE_AFTER_MINUTES = 30;

export function monitorFreshness(generatedAt, now = Date.now()) {
  const validInput =
    generatedAt instanceof Date ||
    typeof generatedAt === "number" ||
    (typeof generatedAt === "string" && generatedAt.trim());
  const timestamp = validInput ? new Date(generatedAt).getTime() : NaN;
  if (!Number.isFinite(timestamp) || !Number.isFinite(now)) {
    return { stale: true, ageMinutes: null, label: "更新时间未知" };
  }
  const age = Math.max(0, now - timestamp);
  const minutes = Math.floor(age / 60000);
  const label =
    minutes < 1
      ? "刚刚同步"
      : minutes < 60
        ? `${minutes} 分钟前`
        : minutes < 1440
          ? `${Math.floor(minutes / 60)} 小时前`
          : `${Math.floor(minutes / 1440)} 天前`;
  // Allow a ten-minute grace period beyond the twenty-minute collection interval.
  return { stale: age > STALE_AFTER_MINUTES * 60000, ageMinutes: minutes, label };
}

export function fxFreshness(snapshot, now = Date.now()) {
  if (!snapshot || snapshot.base !== "CNY" || typeof snapshot.date !== "string") {
    return { valid: false, expired: false, date: null, label: "汇率快照缺失" };
  }
  const parsed = Date.parse(`${snapshot.date}T00:00:00Z`);
  if (!Number.isFinite(parsed) || !Number.isFinite(now)) {
    return { valid: false, expired: false, date: snapshot.date, label: "汇率日期异常" };
  }
  const age = now - parsed;
  if (age < -86400000) {
    return { valid: false, expired: false, date: snapshot.date, label: `汇率日期异常 (${snapshot.date})` };
  }
  if (age > 7 * 86400000) {
    return { valid: false, expired: true, date: snapshot.date, label: `ECB 汇率 ${snapshot.date} 已超 7 天` };
  }
  return { valid: true, expired: false, date: snapshot.date, label: `ECB ${snapshot.date}` };
}

export function describePricing(product, exchangeRates, now = Date.now(), precomputedFx = null) {
  const quote = priceQuote(product || {});
  const originalLabel = plain(product?.price) || "未公开报价";
  const displayLabel = formatPriceLabel(product, quote);
  const fx = precomputedFx ?? fxFreshness(exchangeRates, now);
  const cnyMonthly = monthlyCnyFromQuote(quote, exchangeRates, now);

  if (quote.amount === null) {
    return {
      quote,
      fxValid: fx.valid,
      fxExpired: fx.expired,
      originalLabel,
      displayLabel,
      cnyMonthly: null,
      cnyLabel: "未公开数值报价",
      cnyTone: "muted",
      formula: null,
      honestReason: "页面未提供可解析的固定数值价格，请以官网结账页为准。"
    };
  }
  if (quote.baseOnly) {
    return {
      quote,
      fxValid: fx.valid,
      fxExpired: fx.expired,
      originalLabel,
      displayLabel,
      cnyMonthly: null,
      cnyLabel: "起步价 · 选配计费",
      cnyTone: "warn",
      formula: null,
      honestReason: "官方标注为起步配置或可选配价格，为防止误导不折算固定月均价。"
    };
  }
  if (quote.months === null) {
    return {
      quote,
      fxValid: fx.valid,
      fxExpired: fx.expired,
      originalLabel,
      displayLabel,
      cnyMonthly: null,
      cnyLabel: `${quote.period} · 不折算`,
      cnyTone: "warn",
      formula: null,
      honestReason: `计费周期识别为「${quote.period}」，无法按自然月精确分摊。`
    };
  }
  if (!quote.currency) {
    return {
      quote,
      fxValid: fx.valid,
      fxExpired: fx.expired,
      originalLabel,
      displayLabel,
      cnyMonthly: null,
      cnyLabel: "币种待核对 · 不折算",
      cnyTone: "warn",
      formula: null,
      honestReason: "报价币种存在缺失或冲突，未进行人民币折算。"
    };
  }
  if (quote.currency === "CNY" && Number.isFinite(cnyMonthly)) {
    const cycleSuffix = quote.months > 1 ? `按${quote.period}分摊` : "人民币月付";
    return {
      quote,
      fxValid: fx.valid,
      fxExpired: fx.expired,
      originalLabel,
      displayLabel,
      cnyMonthly,
      cnyLabel: quote.months > 1 ? `≈ ${formatCny(cnyMonthly)}/月 (${cycleSuffix})` : `${formatCny(cnyMonthly)}/月`,
      cnyTone: "ok",
      formula:
        quote.months > 1
          ? `CNY ${quote.amount.toFixed(2)} ÷ ${quote.months} 个月 = ￥${cnyMonthly.toFixed(2)}/月`
          : `CNY ${quote.amount.toFixed(2)} / 月（原币种直付，无汇兑损益）`,
      honestReason: null
    };
  }
  if (!Number.isFinite(cnyMonthly)) {
    const reason = fx.expired
      ? `汇率超7天 (${fx.date}) · 停算`
      : !fx.valid
        ? "汇率快照不可用 · 停算"
        : `缺少 ${quote.currency} 参考汇率`;
    return {
      quote,
      fxValid: fx.valid,
      fxExpired: fx.expired,
      originalLabel,
      displayLabel,
      cnyMonthly: null,
      cnyLabel: reason,
      cnyTone: "warn",
      formula: null,
      honestReason: fx.expired
        ? `ECB 汇率快照日期为 ${fx.date}，已超过 7 天诚实性红线，前端主动停止外币折算。`
        : "未获取到有效 ECB 汇率，仅保留原币种账单。"
    };
  }

  const rate = exchangeRates?.rates?.[quote.currency];
  return {
    quote,
    fxValid: fx.valid,
    fxExpired: fx.expired,
    originalLabel,
    displayLabel,
    cnyMonthly,
    cnyLabel: `≈ ${formatCny(cnyMonthly)}/月`,
    cnyTone: "ok",
    formula: `${quote.currency} ${quote.amount.toFixed(2)} ÷ ${quote.months} 月 × ${Number(rate).toFixed(4)} (ECB ${fx.date}) ≈ ￥${cnyMonthly.toFixed(2)}/月`,
    honestReason: null
  };
}

export function formatEventDelta(event) {
  if (event?.type !== "price") return null;
  if (typeof event.previousPriceValue !== "number" || typeof event.priceValue !== "number") {
    return null;
  }
  const prev = event.previousPriceValue;
  const curr = event.priceValue;
  if (!Number.isFinite(prev) || !Number.isFinite(curr) || prev <= 0) return null;
  const diff = curr - prev;
  const pct = (diff / prev) * 100;
  return {
    diff,
    pct,
    direction: diff < 0 ? "down" : diff > 0 ? "up" : "flat",
    label: `${diff > 0 ? "+" : ""}${pct.toFixed(1)}%`
  };
}

export function featureEntries(product) {
  const features = product?.features !== undefined ? product.features : product?.raw?.features;
  if (Array.isArray(features)) return features.map((value) => ["", plain(value)]);
  if (features && typeof features === "object") {
    return Object.entries(features).map(([key, value]) => [plain(key), plain(value)]);
  }
  return [["", plain(features)]];
}

const routePatterns = {
  cn2: /(?:\b(?:cn\s*2(?=$|[^a-z0-9]|gia|gt)|ctggia|as\s*4809\b)|(?:洛杉矶|洛杉磯|美西|圣何塞|聖荷西|香港|日本|东京|東京|\blax|\bsjc|\bhkg?)[-_ ·]*gia\b)/i,
  "9929": /(?:\b(?:as\s*)?9929\b|\bcuii\b|\bcu2\b|\bchina\s*unicom\s*premium\b|\bcup[ng]?\b)/i,
  cmin2: /(?:\bcmi\s*n\s*2\b|\bcmi\s*2\b|\bas\s*58807\b)/i,
  "4837": /\b(?:as\s*)?4837\b/i,
  iij_sb: /(?:\biij\b|\bsoftbank\b|软银|軟銀)/i,
  hinet: /\bhinet\b/i,
  bgp: /\bbgp\b/i
};

const coreRouteKeys = ["cn2", "9929", "cmin2", "4837", "iij_sb", "hinet", "bgp"];
const carrierKey = /^(?:route|routing|carrier|network|线路|線路|网络|網絡|运营商|運營商|电信|電信|联通|聯通|移动|移動)$/i;
const namedCnCarrierKey = /^(?:电信|電信|联通|聯通|移动|移動)$/i;

export function declaredRouteText(product, precomputedFeatures = null) {
  const feats = precomputedFeatures ?? featureEntries(product);
  const parts = [
    sanitizeDeclaredRoute(product?.route, product),
    inferVerifiedSeriesRoute(product),
    product?.name,
    product?.carrier,
    ...feats
      .filter(([key]) => !key || carrierKey.test(key))
      .map(([key, content]) => (key && namedCnCarrierKey.test(key) ? `${key}: ${content}` : content))
  ]
    .map(plain)
    .filter(Boolean);
  const joined = parts.join(" ");
  if (hasProductUnoptimizedReturn(product) && !hasExplicitUnoptimizedReturn(joined)) {
    parts.push("无大陆优化");
    return parts.join(" ");
  }
  return joined;
}

const cnOptRouteFilterKeys = new Set(["cn2", "9929", "cmin2", "4837", "iij_sb"]);
const OUTBOUND_ONLY_CLAUSE_RE = new RegExp(OUTBOUND_ONLY_ROUTE_CLAUSE_SOURCE, "gi");
const NO_CN_OPT_NEGATION_RE = new RegExp(NO_CN_OPT_NEGATION_SOURCE, "gi");

const routeMatchesCache = new Map();
const MAX_ROUTE_MATCHES_CACHE = 2048;

export function buildRouteMatches(declared) {
  const hit = routeMatchesCache.get(declared);
  if (hit !== undefined) return hit;
  const returnDeclared = declared.replace(OUTBOUND_ONLY_CLAUSE_RE, " ");
  const noCnOpt = hasExplicitUnoptimizedReturn(declared);
  const cn2 = !noCnOpt && routePatterns.cn2.test(returnDeclared);
  const r9929 = !noCnOpt && routePatterns["9929"].test(returnDeclared);
  const cmin2 = !noCnOpt && routePatterns.cmin2.test(returnDeclared);
  const r4837 = !noCnOpt && routePatterns["4837"].test(returnDeclared);
  const iij_sb = !noCnOpt && routePatterns.iij_sb.test(returnDeclared);
  const hinet = routePatterns.hinet.test(declared);
  const bgp = routePatterns.bgp.test(declared);
  const other = !(cn2 || r9929 || cmin2 || r4837 || iij_sb || hinet || bgp);
  const res = Object.freeze({ cn2, "9929": r9929, cmin2, "4837": r4837, iij_sb, hinet, bgp, other });
  if (routeMatchesCache.size >= MAX_ROUTE_MATCHES_CACHE) routeMatchesCache.clear();
  routeMatchesCache.set(declared, res);
  return res;
}

export function matchesRoute(product, value) {
  if (value === "all") return true;
  const pre = product?._routeMatches;
  if (pre && Object.hasOwn(pre, value)) {
    return pre[value];
  }
  const declared = product?._declaredRouteText ?? declaredRouteText(product);
  const map = buildRouteMatches(declared);
  if (Object.hasOwn(map, value)) return map[value];
  return false;
}

export function detectedRoutes(product, precomputedDeclared = null) {
  const declared = precomputedDeclared ?? product?._declaredRouteText ?? declaredRouteText(product);
  const returnDeclared = declared.replace(OUTBOUND_ONLY_CLAUSE_RE, " ");
  const noCnOpt = hasExplicitUnoptimizedReturn(declared);
  const found = [];
  if (!noCnOpt && routePatterns.cn2.test(returnDeclared)) found.push("CN2");
  if (!noCnOpt && routePatterns["9929"].test(returnDeclared)) found.push("9929");
  if (!noCnOpt && routePatterns.cmin2.test(returnDeclared)) found.push("CMIN2");
  if (!noCnOpt && routePatterns["4837"].test(returnDeclared)) found.push("4837");
  if (!noCnOpt && routePatterns.iij_sb.test(returnDeclared)) {
    found.push(/softbank|软银|軟銀/i.test(returnDeclared) ? "软银" : "IIJ");
  }
  if (routePatterns.hinet.test(declared)) found.push("HiNet");
  if (routePatterns.bgp.test(declared)) found.push("BGP");
  return found;
}

const residentialIspPatterns = [
  ["AT&T", /\bat\s*&\s*t\b|\batt\b/i],
  ["Verizon", /\bverizon\b/i],
  ["Frontier", /\bfrontier\b/i],
  ["Spectrum", /\bspectrum\b|\bcharter\b/i],
  ["Comcast", /\bcomcast\b|\bxfinity\b/i],
  ["Cox", /\bcox\b/i],
  ["RCN", /\brcn\b|\bastound\b/i],
  ["Windstream", /\bwindstream\b/i],
  ["Pavlov", /\bpavlov\b/i],
  ["HKT", /\bpccw[-\s]*hkt\b|\bhkt\b|网上行|網上行/i],
  ["HKBN", /\bhkbn\b/i],
  ["HGC", /\bhgc\b/i],
  ["i-Cable", /\bi-?cable\b|有线宽频|有線寬頻/i],
  ["WTT", /\bwtt\b|汇港电讯|匯港電訊/i],
  ["CMHK", /\bcmhk\b/i],
  ["SoftBank", /softbank|软银|軟銀/i],
  ["KDDI", /\bkddi\b|\bau\s*hikari\b/i],
  ["So-Net", /\bso-?net\b|\bsonn?et\b/i],
  ["AsahiNet", /\basahinet\b/i],
  ["BIGLOBE", /\bbiglobe\b/i],
  ["Docomo", /\bdocomo\b/i],
  ["Rakuten", /\brakuten\b/i],
  ["J:COM", /\bj:?com\b/i],
  ["HiNet", /\bhinet\b/i],
  ["SeedNet", /\bseednet\b/i],
  ["APOL", /\bapol\b|\baptg\b/i],
  ["Kbro", /\bkbro\b/i],
  ["NTT", /\bntt\b/i],
  ["Sky", /\bsky\s*(?:uk|broadband)?\b/i],
  ["Virgin", /\bvirgin\b/i],
  ["BT", /\bbt\b/i],
  ["Vodafone", /\bvodafone\b/i],
  ["Bell", /\bbell\b/i],
  ["Telus", /\btelus\b/i],
  ["Beanfield", /\bbeanfield\b/i],
  ["StarHub", /\bstarhub\b/i],
  ["GLBB", /\bglbb\b/i],
  ["DITO", /\bdito\b/i],
  ["VNPT", /\bvnpt\b/i],
  ["Viettel", /\bviettel\b/i],
  ["KT", /\bkt\b/i]
];

const ORDINARY_INTL_RETURN_NOISE_RE =
  /\bglobal\s*國際優化線路\b|国际优化线路|國際優化線路|運算優化|计算优化|wan\s*latency\s*optimized|gtt\s*直连(?:优化)?|(?:(?:电信|電信|联通|聯通|移动|移動|三网|三網)\s*)*(?:回程|返程|双程|雙程)?\s*(?:走|为|為)?\s*(?:普通|标准|標準)?\s*(?:国际|國際|bgp\s*国际|无优化|無優化|普通线路|普通線路|绕\s*(?:美|欧|日|港)?)\s*(?:普通\s*)?(?:线路|線路|互联|互聯)?/gi;

const CARRIER_ATTRIBUTED_CLAUSE_RE =
  /((?:(?:电信|電信|联通|聯通|移动|移動|\bchina\s*(?:telecom|unicom|mobile)\b)\s*[/、及与和+&]?\s*)+)(?:[:：]?\s*)(?:(?:双程|雙程|双向|雙向|回程|返程)\s*(?:走|为|為|经|經|采用|使用|接入|[:：])?\s*)?(cn\s*2\s*gia|ctggia|as\s*4809|cn\s*2\s*gt|cn\s*2(?=$|[^a-z0-9])|(?:as\s*)?9929|cuii|cu2|china\s*unicom\s*premium|cmi\s*n\s*2|cmi\s*2|as\s*58807|\bcmi\b|as\s*58453|(?:as\s*)?4837|(?:as\s*)?10099|\bcug\b|直连|直連|优化|優化|精品|\b(?:direct|optimi[sz]ed)\b)/gi;

function assignCarrierBackbone(carrierName, prefix, routeToken) {
  const tok = routeToken.toLowerCase().replace(/\s+/g, " ").trim();
  if (/cn\s*2\s*gia|ctggia|as\s*4809/.test(tok)) {
    return {
      carrier: carrierName,
      short: `${prefix}·CN2 GIA`,
      full: carrierName === "电信" ? "电信 CN2 GIA" : `${carrierName}回程 CN2 GIA`,
      premium: true,
      tone: "cn2"
    };
  }
  if (/cn\s*2\s*gt/.test(tok)) {
    return {
      carrier: carrierName,
      short: `${prefix}·CN2 GT`,
      full: carrierName === "电信" ? "电信 CN2 GT" : `${carrierName}回程 CN2 GT`,
      premium: false,
      tone: "cn2"
    };
  }
  if (/^cn\s*2$/.test(tok)) {
    return {
      carrier: carrierName,
      short: `${prefix}·CN2`,
      full: carrierName === "电信" ? "电信 CN2" : `${carrierName}回程 CN2`,
      premium: false,
      tone: "cn2"
    };
  }
  if (/9929|cuii|cu2|china\s*unicom\s*premium/.test(tok)) {
    return {
      carrier: carrierName,
      short: `${prefix}·9929`,
      full: carrierName === "联通" ? "联通 9929" : `${carrierName}回程 9929`,
      premium: true,
      tone: "9929"
    };
  }
  if (/cmi\s*n\s*2|cmi\s*2|58807/.test(tok)) {
    return {
      carrier: carrierName,
      short: `${prefix}·CMIN2`,
      full: carrierName === "移动" ? "移动 CMIN2" : `${carrierName}回程 CMIN2`,
      premium: true,
      tone: "cmin2"
    };
  }
  if (/4837/.test(tok)) {
    return {
      carrier: carrierName,
      short: `${prefix}·4837`,
      full: carrierName === "联通" ? "联通 4837" : `${carrierName}回程 4837`,
      premium: false,
      tone: "4837"
    };
  }
  if (/10099|\bcug\b/.test(tok)) {
    return {
      carrier: carrierName,
      short: `${prefix}·10099`,
      full: carrierName === "联通" ? "联通 10099" : `${carrierName}回程 10099`,
      premium: false,
      tone: "9929"
    };
  }
  if (/\bcmi\b|58453/.test(tok)) {
    return {
      carrier: carrierName,
      short: `${prefix}·CMI`,
      full: carrierName === "移动" ? "移动 CMI 直连" : `${carrierName}回程 CMI`,
      premium: false,
      tone: "cmin2"
    };
  }
  const defaultTone = carrierName === "电信" ? "cn2" : carrierName === "联通" ? "4837" : "cmin2";
  const defaultShort = carrierName === "移动" ? "移·CMI" : `${prefix}·直连`;
  const defaultFull = carrierName === "移动" ? "移动 CMI 直连" : `${carrierName}直连优化`;
  return { carrier: carrierName, short: defaultShort, full: defaultFull, premium: false, tone: defaultTone };
}

const THREE_NET_PREFIX_SRC = String.raw`(?:(?:三网|三網)(?:双向|雙向|双程|雙程|回程|\s)*|(?:双向|雙向|双程|雙程|回程)\s*(?:三网|三網)\s*)`;
const THREE_NET_CN2_GIA_RE = new RegExp(`${THREE_NET_PREFIX_SRC}cn\\s*2\\s*gia`, "i");
const THREE_NET_9929_RE = new RegExp(`${THREE_NET_PREFIX_SRC}(?:as\\s*)?(?:9929|cuii)`, "i");
const THREE_NET_CMIN2_RE = new RegExp(`${THREE_NET_PREFIX_SRC}(?:cmi\\s*n\\s*2|cmi\\s*2|as\\s*58807)`, "i");
const THREE_NET_4837_RE = new RegExp(`${THREE_NET_PREFIX_SRC}(?:as\\s*)?4837`, "i");

const routeProfileCache = new Map();
const MAX_ROUTE_PROFILE_CACHE = 2048;

export function describeRouteProfile(
  product,
  { isResidential = false, isDualIsp = false, isNativeIp = false, isNat = false } = {},
  precomputedDeclared = null
) {
  const declared = precomputedDeclared ?? product?._declaredRouteText ?? declaredRouteText(product);
  const reviewed = hasReviewedRouteSeries(product);
  const cacheKey = `${declared}\0${plain(product?.route)}\0${reviewed ? 1 : 0}${isResidential ? 1 : 0}${isDualIsp ? 1 : 0}${isNativeIp ? 1 : 0}${isNat ? 1 : 0}`;
  const cached = routeProfileCache.get(cacheKey);
  if (cached) {
    return { ...cached, chips: cached.chips.map((c) => ({ ...c })) };
  }
  const explicitNoCnOpt = hasExplicitUnoptimizedReturn(declared);

  const returnDeclared = declared.replace(OUTBOUND_ONLY_CLAUSE_RE, " ");
  const cnOptClean = returnDeclared
    .replace(NO_CN_OPT_NEGATION_RE, " ")
    .replace(ORDINARY_INTL_RETURN_NOISE_RE, " ");

  let ct = null;
  let cu = null;
  let cm = null;

  if (!explicitNoCnOpt) {
    const claimedBackbones = new Set();
    // Pass 1: Allocate explicit carrier-attributed clauses first (`电信回程9929`, `联通回程 CN2 GIA`, `电信/联通 9929`, etc.)
    for (const match of cnOptClean.matchAll(CARRIER_ATTRIBUTED_CLAUSE_RE)) {
      const [, carrierGroup, routeToken] = match;
      const tok = routeToken.toLowerCase().replace(/\s+/g, " ").trim();
      if (/cn\s*2|ctggia|4809/.test(tok)) claimedBackbones.add("cn2");
      else if (/9929|cuii|cu2|china\s*unicom\s*premium/.test(tok)) claimedBackbones.add("9929");
      else if (/cmi\s*n\s*2|cmi\s*2|58807/.test(tok)) claimedBackbones.add("cmin2");
      else if (/4837/.test(tok)) claimedBackbones.add("4837");
      else if (/10099|\bcug\b/.test(tok)) claimedBackbones.add("10099");
      else if (/\bcmi\b|58453/.test(tok)) claimedBackbones.add("cmi");

      const hasCt = /电信|電信|china\s*telecom/i.test(carrierGroup);
      const hasCu = /联通|聯通|china\s*unicom/i.test(carrierGroup);
      const hasCm = /移动|移動|china\s*mobile/i.test(carrierGroup);
      if (hasCt) ct ||= assignCarrierBackbone("电信", "电", routeToken);
      if (hasCu) cu ||= assignCarrierBackbone("联通", "联", routeToken);
      if (hasCm) cm ||= assignCarrierBackbone("移动", "移", routeToken);
    }

    // Pass 2: Match unattributed backbones ONLY on remaining unattributed text & unclaimed backbone families
    const unattributedReturn = cnOptClean.replace(CARRIER_ATTRIBUTED_CLAUSE_RE, " ");

    if (!claimedBackbones.has("cn2")) {
      if (/cn\s*2\s*gia|ctggia|(?:洛杉矶|洛杉磯|美西|圣何塞|聖荷西|香港|日本|东京|東京|\blax|\bsjc|\bhkg?)[-_ ·]*gia\b/i.test(unattributedReturn)) {
        ct ||= { carrier: "电信", short: "电·CN2 GIA", full: "电信 CN2 GIA", premium: true, tone: "cn2" };
      } else if (/cn\s*2\s*gt/i.test(unattributedReturn)) {
        ct ||= { carrier: "电信", short: "电·CN2 GT", full: "电信 CN2 GT", premium: false, tone: "cn2" };
      } else if (routePatterns.cn2.test(unattributedReturn)) {
        ct ||= { carrier: "电信", short: "电·CN2", full: "电信 CN2", premium: false, tone: "cn2" };
      }
    }

    if (!claimedBackbones.has("9929") && routePatterns["9929"].test(unattributedReturn)) {
      cu ||= { carrier: "联通", short: "联·9929", full: "联通 9929", premium: true, tone: "9929" };
    } else if (!claimedBackbones.has("4837") && routePatterns["4837"].test(unattributedReturn)) {
      cu ||= { carrier: "联通", short: "联·4837", full: "联通 4837", premium: false, tone: "4837" };
    } else if (!claimedBackbones.has("10099") && /\b(?:as\s*)?10099\b|\bcug\b/i.test(unattributedReturn)) {
      cu ||= { carrier: "联通", short: "联·10099", full: "联通 10099", premium: false, tone: "9929" };
    }

    if (!claimedBackbones.has("cmin2") && routePatterns.cmin2.test(unattributedReturn)) {
      cm ||= { carrier: "移动", short: "移·CMIN2", full: "移动 CMIN2", premium: true, tone: "cmin2" };
    } else if (!claimedBackbones.has("cmi") && /(?:\bcmi\b|\bas\s*58453\b)/i.test(unattributedReturn)) {
      cm ||= { carrier: "移动", short: "移·CMI", full: "移动 CMI 直连", premium: false, tone: "cmin2" };
    }

    // Pass 3: Expand explicit single-backbone 3-network return/bidirectional routing (never outbound-only `去程`)
    if (THREE_NET_CN2_GIA_RE.test(cnOptClean)) {
      ct ||= { carrier: "电信", short: "电·CN2 GIA", full: "电信 CN2 GIA", premium: true, tone: "cn2" };
      cu ||= { carrier: "联通", short: "联·CN2 GIA", full: "联通回程 CN2 GIA", premium: true, tone: "cn2" };
      cm ||= { carrier: "移动", short: "移·CN2 GIA", full: "移动回程 CN2 GIA", premium: true, tone: "cn2" };
    } else if (THREE_NET_9929_RE.test(cnOptClean)) {
      ct ||= { carrier: "电信", short: "电·9929", full: "电信回程 9929", premium: true, tone: "9929" };
      cu ||= { carrier: "联通", short: "联·9929", full: "联通 9929", premium: true, tone: "9929" };
      cm ||= { carrier: "移动", short: "移·9929", full: "移动回程 9929", premium: true, tone: "9929" };
    } else if (THREE_NET_CMIN2_RE.test(cnOptClean)) {
      ct ||= { carrier: "电信", short: "电·CMIN2", full: "电信回程 CMIN2", premium: true, tone: "cmin2" };
      cu ||= { carrier: "联通", short: "联·CMIN2", full: "联通回程 CMIN2", premium: true, tone: "cmin2" };
      cm ||= { carrier: "移动", short: "移·CMIN2", full: "移动 CMIN2", premium: true, tone: "cmin2" };
    } else if (THREE_NET_4837_RE.test(cnOptClean)) {
      ct ||= { carrier: "电信", short: "电·4837", full: "电信回程 4837", premium: false, tone: "4837" };
      cu ||= { carrier: "联通", short: "联·4837", full: "联通 4837", premium: false, tone: "4837" };
      cm ||= { carrier: "移动", short: "移·4837", full: "移动回程 4837", premium: false, tone: "4837" };
    }
  }

  const cnCarriers = [ct, cu, cm].filter(Boolean);
  const explicitThreeNet =
    !explicitNoCnOpt &&
    /(?:(?:三网|三網)(?:双向|雙向|双程|雙程|回程|\s)*|(?:双向|雙向|双程|雙程|回程)\s*(?:三网|三網)\s*)(?:直连|直連|优化|優化|精品|cmi|cn\s*2|gia|4837|9929)|three[- ]?net\s*optimi[sz]ed/i.test(
      cnOptClean
    );
  const explicitTwoNet =
    !explicitNoCnOpt &&
    /(?:双网|雙網)(?:双向|雙向|双程|雙程|回程|\s)*(?:直连|直連|优化|優化|精品)/i.test(cnOptClean);
  const netCount = explicitThreeNet || cnCarriers.length === 3 ? 3 : explicitTwoNet || cnCarriers.length === 2 ? 2 : cnCarriers.length === 1 ? 1 : 0;

  const hasSoftbank = !explicitNoCnOpt && /softbank|软银|軟銀/i.test(cnOptClean);
  const hasIij = !explicitNoCnOpt && /\biij\b/i.test(cnOptClean);
  const hasHinet = /\bhinet\b/i.test(declared);
  const hasCnix = /\bcnix\b/i.test(declared);
  const hasGenericCnOpt =
    !explicitNoCnOpt &&
    /回国优化|回國優化|大陆优化|大陸優化|大陆直连|大陸直連|回国直连|回國直連|cn\s*优化|cn\s*優化|精品网|精品網|\bchina\s*(?:mainland\s*)?(?:standard\s*|premium\s*|direct\s*)?(?:route|optimi[sz]ed)\b|\bstandard\s+china\s+route\b|(?:香港|日本|东京|大阪|韩国|首尔|新加坡|美国|美西|洛杉矶|圣何塞|德国|法兰克福|英国|伦敦|台湾|欧洲|亚太|\bbgp)[-_ ·/]*(?:优化线路|優化線路)|(?:^|[\s·\-/|])(?:优化线路|優化線路)(?:$|[\s·\-/|\d])/i.test(
      cnOptClean
    );
  // Generic latency or transit claims do not identify an optimized destination.
  const namedVagueLabel = /wan\s*latency\s*optimized/i.test(declared)
    ? "WAN 延迟优化（范围未注明）"
    : /gtt\s*直连/i.test(declared) ? "GTT 直连（范围未注明）" : "";
  const hasBgp = /\bbgp\b/i.test(declared);

  const chips = [];
  if (cnCarriers.length > 0) {
    for (const c of cnCarriers) chips.push({ label: c.short, tone: c.tone });
  } else if (explicitThreeNet) {
    chips.push({ label: "电信直连", tone: "cn2" }, { label: "联通直连", tone: "9929" }, { label: "移动直连", tone: "cmin2" });
  }

  if (hasSoftbank) chips.push({ label: "软银", tone: "jp" });
  else if (hasIij) chips.push({ label: "IIJ", tone: "jp" });
  if (hasHinet) chips.push({ label: "HiNet", tone: "jp" });
  if (hasCnix) chips.push({ label: "CNIX", tone: "bgp" });

  let headline = "";
  let headlineTone = "intl";
  let scopeBadge = "";
  const hasCnOpt = netCount > 0 || hasSoftbank || hasIij || hasGenericCnOpt;
  // What the plan itself says outranks the default for its merchant's reviewed series.
  const vagueOptimization = !hasCnOpt && hasVagueOptimization(product, declared);
  const routeUnknown =
    vagueOptimization || (!hasCnOpt && !reviewed && !hasRouteStatement(product, declared));

  if (netCount === 3) {
    const allPremium = cnCarriers.length === 3 && cnCarriers.every((c) => c.premium);
    headline = allPremium ? "三网精品优化" : "三网回程优化";
    headlineTone = "opt-3";
    scopeBadge = "三网";
  } else if (netCount === 2) {
    const pair = cnCarriers.length === 2 ? cnCarriers.map((c) => c.carrier[0]).join("+") : "";
    headline = pair ? `双网优化 · ${pair}` : "双网回程优化";
    headlineTone = "opt-2";
    scopeBadge = "双网";
  } else if (netCount === 1) {
    headline = cnCarriers[0].full;
    headlineTone = "opt-1";
    scopeBadge = "单网";
  } else if (hasSoftbank || hasIij) {
    headline = hasSoftbank && hasIij ? "日本 软银/IIJ" : hasSoftbank ? "日本软银直连" : "日本 IIJ 直连";
    headlineTone = isResidential ? "home" : "opt-1";
  } else if (hasGenericCnOpt) {
    headline = "大陆直连优化";
    headlineTone = "opt-1";
    if (chips.length === 0) chips.push({ label: "回国优化", tone: "cn2" });
  } else if (hasHinet) {
    headline = isResidential ? "HiNet 住宅宽带" : "台湾 HiNet 宽带";
    headlineTone = isResidential ? "home" : "intl";
  } else if (isResidential) {
    const isp = residentialIspPatterns.find(([, re]) => re.test(declared))?.[0] || "";
    headline = isp ? `${isp} 住宅宽带` : isDualIsp ? "双ISP 原生网络" : "海外本土家宽";
    headlineTone = "home";
    if (isp && !chips.some((c) => c.label.toLowerCase() === isp.toLowerCase())) {
      chips.push({ label: `${isp} 宿主`, tone: "home" });
    }
    if (isDualIsp) chips.push({ label: "双ISP", tone: "home" });
    else if (chips.length === 0) chips.push({ label: "住宅ISP", tone: "home" });
    if (routeUnknown) chips.push({ label: "线路未标明", tone: "muted" });
  } else {
    const genericOptLabel = namedVagueLabel || (vagueOptimization ? "线路优化（范围未注明）" : "");
    headline =
      genericOptLabel ||
      (routeUnknown
        ? "线路未标明"
        : hasBgp ? "BGP 国际互联" : isNativeIp ? "原生IP 国际互联" : "国际标准互联");
    headlineTone = "intl";
    if (genericOptLabel) chips.push({ label: "优化范围待核验", tone: "muted" });
    else if (hasBgp) chips.push({ label: "BGP国际", tone: "bgp" });
    else if (!routeUnknown) chips.push({ label: "国际无优化", tone: "muted" });
  }

  if (isDualIsp && !chips.some((c) => c.label === "双ISP")) {
    chips.push({ label: "双ISP", tone: "home" });
  } else if (isNativeIp && !isResidential && chips.length < 3) {
    chips.push({ label: "原生IP", tone: "native" });
  }
  if (isNat) {
    chips.push({ label: "NAT共享", tone: "warn" });
  }

  const profileOut = {
    netCount,
    hasCnOpt,
    routeUnknown,
    headline,
    headlineTone,
    scopeBadge,
    chips: chips.slice(0, 4)
  };
  if (routeProfileCache.size >= MAX_ROUTE_PROFILE_CACHE) routeProfileCache.clear();
  routeProfileCache.set(cacheKey, profileOut);
  return { ...profileOut, chips: profileOut.chips.map((c) => ({ ...c })) };
}

const fieldNames = {
  cpu: /^(?:cpu|vcpu|processor|处理器|處理器)$/i,
  memory: /^(?:ram|memory|内存|內存)$/i,
  disk: /^(?:storage|disk|ssd|nvme|hdd|硬盘|硬盤|磁盘|磁盤|存储|存儲|系统盘|系統盤|数据盘|資料盤)$/i,
  bandwidth: /^(?:bandwidth|port(?: speed)?|network speed|带宽|帶寬|頻寬)$/i,
  traffic: /^(?:traffic|transfer|data transfer|monthly (?:traffic|transfer)|流量|月流量)$/i
};

const numRe = String.raw`\d+(?:\.\d+)?(?:\s*[-–~]\s*\d+(?:\.\d+)?)?`;
const sizeRe = String.raw`${numRe}\s*[KMGT](?:i?B)?(?:\s*[-–~]\s*\d+(?:\.\d+)?\s*[KMGT](?:i?B)?)?(?![a-z]|\s*\/s\b)`;
const capacityPattern = new RegExp(sizeRe, "i");
const bareCapacity = new RegExp(`^${sizeRe}$`, "i");
const cpuPattern = new RegExp(String.raw`${numRe}\s*(?:[x×*]\s*)?(?:v\s*(?:cpus?|cores?)|cpus?|cores?(?:\(s\))?|核(?:心)?)(?![a-z])`, "i");
const modelCpuPattern = /\d+\s*[x×*]\s*(?:Intel|AMD|Xeon|EPYC|E\d)\b[^/|]*/i;
const memoryPattern = new RegExp(`(${sizeRe})\\s*(?:DDR\\d*(?:@[^\\s]+)?\\s*)?(?:RAM\\b|memory\\b|[内內]存)|(${sizeRe})\\s*DDR\\d*`, "i");
const diskPattern = new RegExp(`${sizeRe}\\s*(?:RAID(?:[- ]?\\d+)?\\s*)?(?:SSD|NVMe|HDD|disk|storage|硬[盘盤]|磁[盘盤]|存[储儲])`, "i");
const diskPatternGlobal = new RegExp(diskPattern.source, "gi");
const speedPattern = new RegExp(`(${numRe})\\s*([KMGT])(bps|bit(?:/s)?)(?![a-z])`, "i");
const wordSpeedPattern = new RegExp(`(${numRe})\\s*(Giga|Mega|Tera|Kilo)bits?(?:/s)?(?![a-z])`, "i");
const byteSpeedPattern = new RegExp(`${numRe}\\s*[KMGT]B/s\\b`);
const shortSpeedPattern = new RegExp(`^(${numRe})\\s*([KMGT])(?![a-z])`, "i");
const unlimitedPattern = /\bunlimited\b|\bunmetered\b|不限(?:制)?(?:流)?量|无限流量|無限流量|不计流量|不計流量/i;

function segments(value) {
  return plain(value)
    .replace(/\b(CPU|RAM|Memory|Storage|Disk|Bandwidth|Traffic|Network)\s*\|/gi, "$1:")
    .split(/\s*(?:[|;]|\/(?!s\b|mo\b|month\b))\s*/i)
    .map((part) => part.replace(/^[•\s"'“”‘’]+|[\s"'“”‘’]+$/g, ""))
    .filter(Boolean);
}

function normalizeParentheses(str) {
  return str.replace(/\s*（\s*/g, "(").replace(/\s*）\s*/g, ")");
}

function labeled(segment) {
  const match = segment.match(/^([^:：]{1,24})[:：]\s*(.+)$/);
  return match
    ? [match[1].trim(), normalizeParentheses(match[2])]
    : ["", normalizeParentheses(segment)];
}

function speed(value, shorthand = false) {
  const match = value.match(speedPattern);
  if (match) return `${match[1]} ${match[2].toUpperCase()}${match[3] === "Bps" ? "Bps" : "bps"}`;
  const wordMatch = value.match(wordSpeedPattern);
  if (wordMatch) {
    const unitLetter = wordMatch[2][0].toUpperCase();
    return `${wordMatch[1]} ${unitLetter}bps`;
  }
  const bytes = value.match(byteSpeedPattern);
  if (bytes) return bytes[0];
  const short = shorthand && value.match(shortSpeedPattern);
  return short ? `${short[1]} ${short[2].toUpperCase()}bps` : "";
}

function declaredSpec(kind, value, key) {
  if (!value || /^(?:[-—?]|n\/?a|unknown|待核验|未知|未标明|未提供)$/i.test(value)) return "";
  if (kind === "cpu") return /\d|intel|amd|xeon|epyc/i.test(value) ? normalizeParentheses(value) : "";
  if (kind === "bandwidth") return speed(value, true);
  if (kind === "traffic" && (unlimitedPattern.test(value) || /^不限(?:制)?(?:$|\s|\()/.test(value))) return "不限流量";
  if (!capacityPattern.test(value)) return "";
  if (kind === "disk" && /^(?:ssd|nvme|hdd)$/i.test(key) && !new RegExp(key, "i").test(value)) {
    return `${normalizeParentheses(value)} ${key.toUpperCase()}`;
  }
  return normalizeParentheses(value);
}

function networkTraffic(network) {
  for (const [key, value] of segments(network).map(labeled)) {
    if (fieldNames.bandwidth.test(key)) continue;
    if (unlimitedPattern.test(value)) return "不限流量";
    const withoutDisk = value.replace(diskPatternGlobal, " ");
    const capacity = withoutDisk.match(capacityPattern)?.[0];
    if (capacity && (/[KMGT]i?B/i.test(capacity) || /流量|traffic|transfer|bandwidth|双向|雙向|in\+out/i.test(withoutDisk))) {
      const suffixMatch = withoutDisk.slice(withoutDisk.indexOf(capacity) + capacity.length).match(/^\((?:in\+out|双向|雙向)\)/i);
      return suffixMatch ? `${capacity}${suffixMatch[0]}` : capacity;
    }
  }
  return "";
}

const fieldNameEntries = Object.entries(fieldNames);
const specsCache = new Map();
const numSpecsCache = new Map();
const MAX_SPECS_CACHE = 4096;

export function productSpecs(product, precomputedFeatures = null) {
  const features = precomputedFeatures ?? featureEntries(product);
  const hwRaw = plain(product?.hardware);
  const network = plain(product?.bandwidth);
  let featKey = "";
  for (let i = 0; i < features.length; i += 1) {
    const [k, v] = features[i];
    if (k || v) featKey += `\x01${k}\x02${v}`;
  }
  const cacheKey = `${hwRaw}\0${network}\0${featKey}`;
  const cached = specsCache.get(cacheKey);
  if (cached) return { ...cached };

  const hardware = segments(
    [hwRaw, ...features.filter(([key]) => !key || /^(?:配置|hardware)$/i.test(key)).map(([, value]) => value)].join(" / ")
  );
  const result = { cpu: "", memory: "", disk: "", bandwidth: "", traffic: "" };
  const declared = [
    ...features.map(([k, v]) => [k, normalizeParentheses(v)]),
    ...hardware.map(labeled),
    ...segments(network).map(labeled)
  ];
  for (const [key, value] of declared) {
    for (let i = 0; i < fieldNameEntries.length; i += 1) {
      const [kind, pattern] = fieldNameEntries[i];
      if (!result[kind] && pattern.test(key)) result[kind] = declaredSpec(kind, value, key);
    }
  }
  for (const part of hardware) {
    const cleanPart = normalizeParentheses(part);
    result.cpu ||= cleanPart.match(cpuPattern)?.[0] || cleanPart.match(modelCpuPattern)?.[0] || "";
    const memory = cleanPart.match(memoryPattern);
    result.memory ||= memory?.[1] || memory?.[2] || "";
    result.disk ||= cleanPart.match(diskPattern)?.[0] || "";
  }
  if (cpuPattern.test(hardware[0] || "") || modelCpuPattern.test(hardware[0] || "")) {
    if (bareCapacity.test(hardware[1] || "")) result.memory ||= hardware[1];
    if (result.memory && bareCapacity.test(hardware[2] || "")) result.disk ||= hardware[2];
  }
  result.bandwidth ||= speed(network);
  result.traffic ||= networkTraffic(network);
  const out = {
    cpu: result.cpu || "未标明",
    memory: result.memory || "未标明",
    disk: result.disk || "未标明",
    bandwidth: result.bandwidth || "未标明",
    traffic: result.traffic || "未标明"
  };
  if (specsCache.size >= MAX_SPECS_CACHE) specsCache.clear();
  specsCache.set(cacheKey, out);
  return { ...out };
}

function parseCapacityToGb(raw) {
  if (!raw || raw === "未标明") return null;
  const cleaned = String(raw).replace(/raid[- ]?\d+/gi, " ").replace(/ddr\d*(?:@[^\s]+)?/gi, " ");
  // A configurable range or disk count is not a single published capacity.
  if (/\d\s*(?:[KMGT](?:i?B)?)?\s*[-–~×*x]\s*\d/i.test(cleaned)) return null;
  // Handle compound disks such as "50G+20G"
  const parts = cleaned.split("+");
  let sum = 0;
  let matchedAny = false;
  for (const part of parts) {
    const m = part.match(/(\d+(?:\.\d+)?)(?:\s*[-–~]\s*(\d+(?:\.\d+)?))?\s*([KMGT])(?:i?B)?(?![a-z])/i);
    if (!m) return null;
    const val = Number(m[2] || m[1]);
    const unit = m[3].toUpperCase();
    if (!Number.isFinite(val)) continue;
    matchedAny = true;
    if (unit === "T") sum += val * 1024;
    else if (unit === "G") sum += val;
    else if (unit === "M") sum += val / 1024;
    else if (unit === "K") sum += val / (1024 * 1024);
  }
  return matchedAny ? sum : null;
}

export function parseNumericSpecs(product, specs = productSpecs(product)) {
  const hwPlain = plain(product?.hardware);
  const cacheKey = `${hwPlain}\0${specs.cpu}\0${specs.memory}\0${specs.disk}\0${specs.bandwidth}\0${specs.traffic}`;
  const cached = numSpecsCache.get(cacheKey);
  if (cached) return { ...cached };

  const hwSegs = segments(hwPlain);

  // CPU cores
  let cpuCores = null;
  const cpuRaw = specs.cpu && specs.cpu !== "未标明" ? String(specs.cpu) : hwSegs[0];
  if (cpuRaw && !/\d\s*[-–~]\s*\d/.test(cpuRaw)) {
    const mUnit =
      cpuRaw.match(/(\d+(?:\.\d+)?)\s*(?:[x×*]\s*)?(?:v\s*(?:cpus?|cores?)|cpus?|cores?|kerne?\b|核(?:心)?|H\b|C(?=@|\b))/i);
    if (mUnit) {
      const n = Number(mUnit[2] || mUnit[1]);
      if (Number.isFinite(n) && n > 0 && n <= 512) cpuCores = n;
    }
  }

  // Memory GB (fallback to 2nd hardware segment for shorthand like "2H / 512M / 50G+20G")
  let memoryGb = parseCapacityToGb(specs.memory);
  if (memoryGb === null && cpuCores !== null && bareCapacity.test(hwSegs[1] || "")) {
    memoryGb = parseCapacityToGb(hwSegs[1]);
  }

  // Only infer positional disks for an otherwise recognized compact CPU/RAM tuple.
  let diskGb = parseCapacityToGb(specs.disk);
  if (diskGb === null && cpuCores !== null && memoryGb !== null && hwSegs[2]?.split("+").every(part => bareCapacity.test(part.trim()))) {
    diskGb = parseCapacityToGb(hwSegs[2]);
  }

  // Preserve bit/byte units; a configurable speed range has no single exact value.
  let bandwidthMbps = null;
  const bwRaw = String(specs.bandwidth || "");
  if (bwRaw && bwRaw !== "未标明" && !/\d\s*[-–~]\s*\d/.test(bwRaw)) {
    const mBw = bwRaw.match(/(?:\s|^)(\d+(?:\.\d+)?)\s*([KMGT])(bps|B\/s)/i);
    if (mBw) {
      const val = Number(mBw[1]) * (mBw[3].startsWith("B") ? 8 : 1);
      const unit = mBw[2].toUpperCase();
      if (Number.isFinite(val)) {
        if (unit === "T") bandwidthMbps = val * 1_000_000;
        else if (unit === "G") bandwidthMbps = val * 1000;
        else if (unit === "M") bandwidthMbps = val;
        else if (unit === "K") bandwidthMbps = val / 1000;
      }
    }
  }

  // Traffic GB
  const trRaw = String(specs.traffic || "");
  const unlimitedTraffic = trRaw === "不限流量";
  const trafficGb = unlimitedTraffic ? Infinity : parseCapacityToGb(trRaw.split("@")[0]);

  const out = {
    cpuCores,
    memoryGb,
    diskGb,
    bandwidthMbps,
    trafficGb,
    unlimitedTraffic
  };
  if (numSpecsCache.size >= MAX_SPECS_CACHE) numSpecsCache.clear();
  numSpecsCache.set(cacheKey, out);
  return { ...out };
}

const countryPatterns = [
  ["US", /美国|美國|洛杉矶|洛杉磯|纽约|紐約|芝加哥|西雅图|达拉斯|圣何塞|硅谷|夏威夷|阿什本|迈阿密|凤凰城|盐湖城|堪萨斯|加州|美西|美东|俄勒冈|弗吉尼亚|\b(?:us|usa|united states|los angeles|new york|seattle|chicago|dallas|san jose|hawaii|ashburn|miami|phoenix|oregon|virginia|irvine|odessa|sjc|lax)\b/i],
  ["GB", /英国|英國|伦敦|倫敦|考文垂|纽卡斯尔|\b(?:uk|united kingdom|britain|london|coventry|newcastle)\b|(?<!\d\s*)\bgb\b(?!\s*(?:ram|memory|ddr|ssd|nvme|hdd|disk|storage|traffic|transfer|bandwidth))/i],
  ["HK", /香港|\b(?:hk|cnhk|hong kong|hkt|pccw[-\s]*hkt|hkbn|hgc|i-?cable|wtt|cmhk)\b/i],
  ["TW", /台湾|台灣|臺灣|台北|臺北|彰化|苗栗|台中|高雄|\b(?:tw|cntw|taiwan|taipei|hinet|seednet|apol|miaoli|taichung|kaohsiung)\b/i],
  ["MO", /澳门|澳門|\b(?:mo|macau|macao)\b/i],
  ["CN", /中国|中國|大陆|大陸|内地|內地|\b(?:cn|china)\b/i],
  ["JP", /日本|东京|東京|大阪|\b(?:jp|jpn\d*|japan|tokyo|osaka)\b/i],
  ["SG", /新加坡|\b(?:sg|sgp|singapore)\b/i],
  ["KR", /韩国|韓國|首尔|首爾|\b(?:kr|icn|south korea|korea|seoul)\b/i],
  ["DE", /德国|德國|法兰克福|法蘭克福|柏林|纽伦堡|\b(?:de|germany|frankfurt|berlin|nuremberg)\b/i],
  ["CA", /加拿大|多伦多|温哥华|蒙特利尔|\b(?:ca|canada|toronto|vancouver|montreal|beanfield)\b/i],
  ["NL", /荷兰|荷蘭|阿姆斯特丹|\b(?:nl|netherlands|amsterdam)\b/i],
  ["FR", /法国|法國|巴黎|\b(?:fr|france|paris)\b/i],
  ["AU", /澳大利亚|澳大利亞|澳洲|悉尼|墨尔本|\b(?:au|australia|sydney|melbourne)\b/i],
  ["MY", /马来西亚|馬來西亞|吉隆坡|\b(?:my|malaysia|kuala lumpur)\b/i],
  ["VN", /越南|河内|胡志明|\b(?:vn|vietnam|hanoi|ho chi minh)\b/i],
  ["RO", /罗马尼亚|羅馬尼亞|\b(?:ro|romania)\b/i],
  ["EE", /爱沙尼亚|\b(?:ee|estonia)\b/i],
  ["IN", /印度|\b(?:india)\b|^in$/i],
  ["TH", /泰国|泰國|曼谷|\b(?:th|thailand|bangkok)\b/i]
];

const euCodes = new Set([
  "NL", "FR", "RO", "EE", "CH", "SE", "IT", "ES", "PL", "FI", "AT", "IS", "BG",
  "IE", "CZ", "BE", "PT", "NO", "DK", "LU", "GR", "HU", "SK", "LT", "LV", "UA", "MD", "RU"
]);
const apacCodes = new Set(["AU", "MY", "VN", "IN", "TH", "MO", "CN", "NZ", "ID", "PH", "ZA"]);

function cleanRegionInput(region) {
  return stripCpuCodenames(plain(region))
    .replace(/(?:中国|中國|china)\s*(?=香港|澳门|澳門|台湾|台灣|臺灣|hong kong|macau|macao|taiwan)/gi, "")
    .replace(/\b(USA?|United States),?\s+CA\b/gi, "$1 California");
}

const regionFlagCache = new Map();
const MAX_REGION_CACHE = 1024;

export function regionFlag(region) {
  const raw = plain(region);
  if (!raw || /多地区|多地區|全球|多国|多國|global|worldwide|multiple/i.test(raw)) return "◎";
  const cached = regionFlagCache.get(raw);
  if (cached !== undefined) return cached;
  const value = cleanRegionInput(raw);
  const matches = countryPatterns.filter(([, pattern]) => pattern.test(value));
  const flag =
    matches.length === 1
      ? [...matches[0][0]].map((letter) => String.fromCodePoint(127397 + letter.charCodeAt(0))).join("")
      : "◎";
  if (regionFlagCache.size >= MAX_REGION_CACHE) regionFlagCache.clear();
  regionFlagCache.set(raw, flag);
  return flag;
}

export function productRegions(product) {
  return resolveNormalizedRegions(product);
}

const cityHintsByCountry = [
  ["US", "圣何塞", /圣何塞|聖荷西|\bsan\s*jose\b|\bsjc\d*\b/i],
  ["US", "洛杉矶", /洛杉矶|洛杉磯|\blos\s*angeles\b|\blax\d*\b|\bkvmla\b|\bla[-_ ]?(?:usa|pro|cn2|9929|4837|vps|isp|\d)|\b(?:cssd|ckvm|camd)\d+\b/i],
  ["US", "达拉斯", /达拉斯|達拉斯|\bdallas\b|\bdalkvm\b|\bdal\d*\b|\bkvmtx\b/i],
  ["US", "西雅图", /西雅图|西雅圖|\bseattle\b|\bsea\d*\b|\bseakvm\b/i],
  ["US", "纽约", /纽约|紐約|\bnew\s*york\b|\bnyc\d*\b/i],
  ["US", "芝加哥", /芝加哥|\bchicago\b|\bord\d*\b/i],
  ["US", "盐湖城", /盐湖城|鹽湖城|\bsalt\s*lake\b|\bslc\d*\b|\bkvmut\b/i],
  ["US", "迈阿密", /迈阿密|邁阿密|\bmiami\b|\bmia\d*\b/i],
  ["US", "硅谷", /硅谷|矽谷|\bsilicon\s*valley\b/i],
  ["US", "华盛顿", /华盛顿|華盛頓|\bwashington\s*,?\s*dc\b|\bwashington-dc\b|\biad\d*\b|\bwdc\b/i],
  ["US", "堪萨斯", /堪萨斯|\bkansas\s*city\b|\bmci\d*\b/i],
  ["US", "凤凰城", /凤凰城|鳳凰城|\bphoenix\b|\bphx\d*\b/i],
  ["US", "阿什本", /阿什本|\bashburn\b|\bashkvm\b/i],
  ["US", "尔湾", /尔湾|\birvine\b/i],
  ["US", "加州", /加州|加利福尼亚|\bcalifornia\b/i],
  ["JP", "东京", /东京|東京|\btokyo\b|\btyo\d*\b|\bnrt\d*\b|\bjpn\d*\b/i],
  ["JP", "大阪", /大阪|\bosaka\b|\bosa\d*\b|\bkix\d*\b/i],
  ["HK", "将军澳", /将军澳|將軍澳|\btko\b/i],
  ["HK", "新界", /新界|\bnew\s*territories\b/i],
  ["TW", "台北", /台北|臺北|\btaipei\b|\btpe\d*\b/i],
  ["TW", "彰化", /彰化|\bchanghua\b/i],
  ["TW", "苗栗", /苗栗|\bmiaoli\b/i],
  ["TW", "台中", /台中|臺中|\btaichung\b/i],
  ["KR", "首尔", /首尔|首爾|\bseoul\b|\bicn\d*\b/i],
  ["DE", "法兰克福", /法兰克福|法蘭克福|\bfrankfurt\b|\bfra[-_.0-9]|\bfra\b/i],
  ["DE", "杜塞尔多夫", /杜塞尔多夫|\bdusseldorf\b|\bdus\d*\b/i],
  ["NL", "阿姆斯特丹", /阿姆斯特丹|\bamsterdam\b|\bams[-_.0-9]|\bams\b/i],
  ["GB", "伦敦", /伦敦|倫敦|\blondon\b|\blon\d*\b|\blhr\d*\b/i],
  ["GB", "考文垂", /考文垂|\bcoventry\b/i],
  ["GB", "纽卡斯尔", /纽卡斯尔|\bnewcastle\b/i],
  ["EE", "塔林", /塔林|\btallinn\b|\btll\d*\b/i],
  ["FR", "巴黎", /巴黎|\bparis\b|\bcdg\d*\b/i],
  ["CA", "多伦多", /多伦多|多倫多|\btoronto\b|\byyz\d*\b|\bbeanfield\b/i],
  ["CA", "温哥华", /温哥华|溫哥華|\bvancouver\b|\byvr\d*\b/i],
  ["AU", "悉尼", /悉尼|雪梨|\bsydney\b|\bsyd\d*\b/i],
  ["IS", "雷克雅未克", /雷克雅未克|\breykjavik\b/i],
  ["AE", "迪拜", /迪拜|杜拜|\bdubai\b|\bdxb\d*\b/i]
];

const extraIsoPatterns = [
  ["AE", /阿联酋|阿聯酋|迪拜|杜拜|\b(?:uae|dubai)\b/i],
  ["IS", /冰岛|冰島|雷克雅未克|\b(?:iceland|reykjavik)\b/i],
  ["CH", /瑞士|苏黎世|\b(?:switzerland|zurich)\b/i],
  ["SE", /瑞典|斯德哥尔摩|\b(?:sweden|stockholm)\b/i],
  ["IT", /意大利|米兰|\b(?:italy|milan)\b/i],
  ["ES", /西班牙|马德里|\b(?:spain|madrid)\b/i],
  ["PL", /波兰|华沙|\b(?:poland|warsaw)\b/i],
  ["FI", /芬兰|赫尔辛基|\b(?:finland|helsinki)\b/i],
  ["AT", /奥地利|维也纳|\b(?:austria|vienna)\b/i],
  ["BR", /巴西|圣保罗|\b(?:brazil)\b/i],
  ["TR", /土耳其|伊斯坦布尔|\b(?:turkey|istanbul)\b/i],
  ["NZ", /新西兰|奥克兰|\b(?:new zealand|auckland)\b/i],
  ["BG", /保加利亚|索非亚|\b(?:bulgaria|sofia)\b/i],
  ["RU", /俄罗斯|莫斯科|\b(?:russia|moscow)\b/i],
  ["ID", /印尼|印度尼西亚|雅加达|\b(?:indonesia|jakarta)\b/i],
  ["PH", /菲律宾|马尼拉|\b(?:philippines|manila)\b/i],
  ["ZA", /南非|约翰内斯堡|\b(?:za|south\s*africa|johannesburg)\b/i]
];

const allCountryPatterns = [...countryPatterns, ...extraIsoPatterns];
const cityHintsMap = new Map();
for (const [c, city, re] of cityHintsByCountry) {
  let list = cityHintsMap.get(c);
  if (!list) {
    list = [];
    cityHintsMap.set(c, list);
  }
  list.push([city, re]);
}
const singleRegionCodeCache = new Map();
const macroRegionsCache = new Map();
const DIRECT_MACRO_CODES = new Set(["US", "HK", "JP", "TW", "SG", "GB", "DE", "KR"]);

function resolveSingleRegionCode(first) {
  const hit = singleRegionCodeCache.get(first);
  if (hit !== undefined) return hit;
  const cleaned = cleanRegionInput(first);
  const code =
    countryPatterns.find(([, pat]) => pat.test(cleaned))?.[0] ||
    extraIsoPatterns.find(([, pat]) => pat.test(cleaned))?.[0] ||
    "";
  if (singleRegionCodeCache.size >= MAX_REGION_CACHE) singleRegionCodeCache.clear();
  singleRegionCodeCache.set(first, code);
  return code;
}

export function describeLocation(
  product,
  precomputedRegions = null,
  precomputedFeatures = null,
  precomputedMacros = null
) {
  const regions = precomputedRegions ?? productRegions(product);
  if (regions.length === 0) {
    return { code: "--", primary: "待核验", sub: "", isPending: true, fullTitle: "官方页未单列机房地区，请以订购页为准" };
  }

  const first = plain(regions[0]);
  if (/多地区|多地區|全球|多国|多國|global|worldwide|multiple/i.test(first)) {
    const named = regions.slice(1).filter((r) => !/多地区|全球/i.test(r));
    return {
      code: "GL",
      primary: "多机房可选",
      sub: named.length ? named.slice(0, 2).join("/") + (named.length > 2 ? ` +${named.length - 2}` : "") : "下单自选",
      isPending: false,
      fullTitle: regions.join(" / ")
    };
  }

  const macro0 = (precomputedMacros ?? product?._macroRegions)?.[0];
  const code =
    resolveSingleRegionCode(first) ||
    (macro0 === "APAC" ? "AP" : macro0 === "MULTI" ? "GL" : macro0 || "GL");

  const parts = first.split(/\s*[·\-/]\s*/).filter(Boolean);
  let primary = parts.length > 1 ? parts[parts.length - 1] : first;
  let sub = parts.length > 1 ? parts[0] : "";

  const countryCities = !sub && code && code !== "GL" ? cityHintsMap.get(code) : null;
  if (countryCities) {
    const feats = precomputedFeatures ?? featureEntries(product);
    let featFlat = "";
    for (let i = 0; i < feats.length; i += 1) {
      const [k, v] = feats[i];
      if (k) featFlat += ` ${k}`;
      if (v) featFlat += ` ${v}`;
    }
    const cardHintText = `${first} ${plain(product?.name)} ${plain(product?.route)} ${plain(product?.note)}${featFlat}`;
    let cityMatch = countryCities.find(([city, re]) => city !== first && re.test(cardHintText));
    if (!cityMatch) {
      const urlHintText = `${extractStoreUrlSlug(product?.sourceUrl)} ${extractStoreUrlSlug(product?.orderUrl)}`;
      cityMatch = countryCities.find(([city, re]) => city !== first && re.test(urlHintText));
    }
    if (cityMatch) {
      sub = first;
      primary = cityMatch[0];
    }
  }

  if (regions.length > 1) {
    const extraCount = regions.length - 1;
    sub = sub ? `${sub} +${extraCount}` : `+${extraCount} 机房`;
  }

  return {
    code,
    primary,
    sub,
    isPending: false,
    fullTitle: regions.join(" / ")
  };
}

export function macroRegionsFor(product, precomputedRegions = null) {
  const declared = precomputedRegions ?? productRegions(product);
  if (declared.length > 0) {
    const key = declared.length === 1 ? declared[0] : declared.join("\0");
    const cached = macroRegionsCache.get(key);
    if (cached) return [...cached];
    const macros = new Set();
    for (const item of declared) {
      if (/多地区|多地區|全球|多国|多國|global|worldwide|multiple/i.test(item)) {
        macros.add("MULTI");
        continue;
      }
      const cleaned = cleanRegionInput(item);
      const matchedCodes = [...new Set(allCountryPatterns.filter(([, pattern]) => pattern.test(cleaned)).map(([code]) => code))];
      if (matchedCodes.length > 1) macros.add("MULTI");
      for (const code of matchedCodes) {
        if (DIRECT_MACRO_CODES.has(code)) macros.add(code);
        else if (euCodes.has(code)) macros.add("EU");
        else if (apacCodes.has(code)) macros.add("APAC");
      }
      if (matchedCodes.length === 0) {
        if (/(?:^|[^a-z])eu(?:[^a-z]|$)|\beurope\b|欧洲|歐洲/i.test(cleaned)) macros.add("EU");
        else if (/\bapac\b|亚太|亞太/i.test(cleaned)) macros.add("APAC");
      }
    }
    const res = [...macros];
    if (macroRegionsCache.size >= MAX_REGION_CACHE) macroRegionsCache.clear();
    macroRegionsCache.set(key, res);
    return [...res];
  }

  const fallback = [product?.name, product?.provider].filter(Boolean);
  const macros = new Set();
  for (const item of fallback) {
    const cleaned = cleanRegionInput(item);
    const matchedCodes = [...new Set(allCountryPatterns.filter(([, pattern]) => pattern.test(cleaned)).map(([code]) => code))];
    for (const code of matchedCodes) {
      if (DIRECT_MACRO_CODES.has(code)) macros.add(code);
      else if (euCodes.has(code)) macros.add("EU");
      else if (apacCodes.has(code)) macros.add("APAC");
    }
    if (matchedCodes.length === 0) {
      if (/(?:^|[^a-z])eu(?:[^a-z]|$)|\beurope\b|欧洲|歐洲/i.test(cleaned)) macros.add("EU");
      else if (/\bapac\b|亚太|亞太/i.test(cleaned)) macros.add("APAC");
    }
    if (macros.size) break;
  }
  return [...macros];
}

export function providerInitial(name) {
  const cleaned = plain(name);
  const primary = cleaned.replace(/\s*[（(].*$/, "").trim() || cleaned;
  const words = primary.replace(/([a-z])([A-Z])/g, "$1 $2").match(/[\p{L}\p{N}]+/gu) || [];
  const initials =
    words.length > 1
      ? words.slice(0, 2).map((word) => [...word][0]).join("")
      : [...(words[0] || "?")].slice(0, 2).join("");
  return [...initials.toUpperCase()].slice(0, 2).join("");
}

const searchProviderById = new Map(providers.map((p) => [normalizeSearch(p.id), p]));
const searchProviderByName = new Map();
const searchProviderStaticText = new Map();
for (const provider of providers) {
  const staticBlob = [provider.name, ...(provider.aliases || [])]
    .map(plain)
    .filter(Boolean)
    .join(" ");
  searchProviderStaticText.set(provider, staticBlob);
  for (const name of [provider.id, provider.name, ...(provider.aliases || []), ...(provider.inventoryNames || [])]) {
    const key = normalizeSearch(name);
    if (!searchProviderByName.has(key)) searchProviderByName.set(key, provider);
  }
}

export function productSearchText(
  product,
  specs = productSpecs(product),
  precomputedFeatures = null,
  precomputedRegions = null
) {
  if (!product || typeof product !== "object") return "";
  const provider =
    (product.providerId ? searchProviderById.get(normalizeSearch(product.providerId)) : null) ||
    searchProviderByName.get(normalizeSearch(plain(product?.provider)));
  const parts = [];
  const pushPlain = (val) => {
    const p = plain(val);
    if (p) parts.push(p);
  };
  pushPlain(product?.provider);
  const provStatic = provider ? searchProviderStaticText.get(provider) : "";
  if (provStatic) parts.push(provStatic);
  pushPlain(product?.name);
  for (const r of precomputedRegions ?? productRegions(product)) pushPlain(r);
  pushPlain(sanitizeDeclaredRoute(product?.route, product));
  pushPlain(inferVerifiedSeriesRoute(product));
  pushPlain(product?.carrier);
  pushPlain(product?.hardware);
  pushPlain(product?.bandwidth);
  for (const pair of precomputedFeatures ?? featureEntries(product)) {
    pushPlain(pair[0]);
    pushPlain(pair[1]);
  }
  for (const value of Object.values(specs)) {
    if (value !== "未标明") pushPlain(value);
  }
  return normalizeSearch(parts.join(" "));
}
