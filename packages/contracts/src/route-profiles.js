import { providers } from "./providers-catalog.js";

const NFKC_SAFE_CLEAN_RE = /^[\x20-\x7e\u4e00-\u9fff·•—–¥€£]+$/;
const MULTI_WS_CLEAN_RE = /\s+/g;

function cleanText(value) {
  if (typeof value === "number") return String(value);
  if (typeof value !== "string" || value.length === 0) return "";
  const len = value.length;
  if (
    value.charCodeAt(0) > 32 &&
    value.charCodeAt(len - 1) > 32 &&
    !value.includes("  ") &&
    !value.includes("\n") &&
    !value.includes("\t") &&
    !value.includes("\r") &&
    NFKC_SAFE_CLEAN_RE.test(value)
  ) {
    return value;
  }
  const norm = NFKC_SAFE_CLEAN_RE.test(value) ? value : value.normalize("NFKC");
  return norm.replace(MULTI_WS_CLEAN_RE, " ").trim();
}

export const NON_RESIDENTIAL_NEGATION_SOURCE =
  String.raw`(?:非|不是|并非|並非|无|無|不含|没有|沒有|不提供|不支持|不保证|不保證|不属于|不屬於)\s*(?:任何\s*)?(?:真\s*|原生\s*|本土\s*|静态\s*|靜態\s*|动态\s*|動態\s*)?(?:家宽|家寬|住宅(?:\s*ip)?|民宅|家庭宽带|家庭寬頻|商宽|商寬|双\s*isp|雙\s*isp|dual[-\s]*isp|duo[-\s]*isp)(?:\s*ip)?|\b(?:non|not|no|without)[-\s]+(?:a\s+)?(?:true\s+|real\s+|native\s+)?(?:residential(?:\s+isp|\s+ip)?|dual[-\s]*isp|duo[-\s]*isp)\b|\bsemi[-\s]*residential(?:\s*ip)?\b`;

export const NO_CN_OPT_NEGATION_SOURCE =
  String.raw`(?:非|不是|并非|並非|无|無|不含|没有|沒有|不提供|不支持|不保证|不保證)\s*(?:任何\s*)?(?:(?:中国|中國)?\s*(?:大陆|大陸|回国|回國|内地|內地|三网|三網|cn\b)\s*(?:方向\s*)?(?:优化|優化|直连|直連|精品)(?:线|線|网络|網絡|网|網)?(?:路)?|(?:优化|優化|直连|直連|回国|回國)(?:线|線|网络|網絡)(?:路)?)|\b(?:no|without)\s+(?:direct\s+(?:route|connectivity|connection)\s+to\s+(?:mainland\s+)?china|(?:mainland\s+)?china\s*(?:mainland\s*)?(?:direct(?:\s+route)?|optimi[sz](?:ed|ation)(?:\s+route)?)|(?:china\s*(?:mainland\s*)?)?(?:direct\s+)?optimi[sz](?:ed|ation)(?:\s+route)?(?:\s+to\s+(?:mainland\s+)?china)?)\b|\b(?:not|non)[-\s]+(?:mainland\s+)?china[-\s]*(?:direct|optimi[sz]ed)\b`;

export const NON_NATIVE_IP_NEGATION_SOURCE =
  String.raw`(?:非|不是|并非|並非|无|無|不含|没有|沒有|不提供|不支持)\s*原生\s*ipv?[46]?\b|\b(?:non|not|no|without)[-\s]+native\s+ipv?[46]?\b`;

const DIRECTIONAL_ROUTE_TOKEN_SOURCE =
  String.raw`(?:cn\s*2\s*(?:gia|gt)?|ctggia|(?:as\s*)?(?:4809|9929|4837|10099|58807|58453)|as\s*\d{3,6}|cuii|cu2|\bcug\b|cmi\s*n?\s*2?|\bcmi\b|软银|軟銀|softbank|\biij\b|\bbgp\b|163|ntt|cogent|gtt|普通\s*(?:国际|國際|bgp)?|国际|國際|直连|直連|精品网|精品網|优化线路|優化線路|优化|優化|精品)`;

export const OUTBOUND_ONLY_ROUTE_CLAUSE_SOURCE =
  String.raw`(?:(?:(?:三网|三網|双网|雙網|电信|電信|联通|聯通|移动|移動)\s*[/、及与和+]?\s*)*(?:仅\s*|僅\s*|单向\s*|單向\s*)?去程\s*(?:走|为|為|采用|使用|接入|[:：])?\s*(?:(?:三网|三網|双网|雙網|电信|電信|联通|聯通|移动|移動)\s*[:：]?\s*)?${DIRECTIONAL_ROUTE_TOKEN_SOURCE}(?:\s*(?:[+/、及与和]|[,，](?!\s*(?:(?:三网|三網|双网|雙網|电信|電信|联通|聯通|移动|移動)\s*)*(?:回程|返程|双程|雙程|双向|雙向))(?=\s*(?:电信|電信|联通|聯通|移动|移動|cn\s*2|cmi|9929|4837|10099|as\s*\d|iij|softbank|软银|軟銀)))\s*(?:(?:电信|電信|联通|聯通|移动|移動)\s*[:：]?\s*)?${DIRECTIONAL_ROUTE_TOKEN_SOURCE})*|\boutbound(?:\s+only)?\s*(?:via|route\s*[:：]?)?\s*${DIRECTIONAL_ROUTE_TOKEN_SOURCE}(?:\s*(?:[+/&]|,\s*(?!return\b|inbound\b)|and\s+)\s*${DIRECTIONAL_ROUTE_TOKEN_SOURCE})*)`;

const TIER1_INTL_TRANSIT_SOURCE =
  String.raw`(?:\b(?:ntt|cogent|gtt|telia|arelion|zayo|lumen|level\s*3|tata|he|hurricane\s*electric|pccw\s*global)\b|163(?:\s*骨干)?)`;

export const ORDINARY_RETURN_CLAUSE_SOURCE =
  String.raw`(?:(?<!电信\s*|電信\s*|联通\s*|聯通\s*|移动\s*|移動\s*)(?:(?:三网|三網)\s*)?(?:回程|返程)\s*(?:走|为|為|经|經|接入|[:：])?\s*(?:(?:普通|标准|標準)?\s*(?:国际|國際|bgp\s*国际|无优化|無優化|普通线路|普通線路|绕\s*(?:美|欧|日|港)?)\s*(?:普通\s*)?(?:线路|線路|互联|互聯)?|${TIER1_INTL_TRANSIT_SOURCE}(?:\s*[/+、及与和]\s*${TIER1_INTL_TRANSIT_SOURCE})*)|\breturn\s+(?:via\s+)?(?:(?:standard|ordinary|international|plain)\s+(?:bgp|transit|route)|${TIER1_INTL_TRANSIT_SOURCE}))`;

export const CPU_CODENAME_NOISE_SOURCE =
  String.raw`(?:^|[\s/\-_(:])cvm-\d+\s*gb-(?:milan|rome|genoa|turin)\b|\b(?:amd\s+)?epyc(?:\s*™|\s*\(tm\))?(?:\s+\d{4}[a-z]*)?\s+(?:milan|rome|genoa|turin|bergamo|siena|naples|venice)\b|\b(?:milan|rome|genoa|turin|bergamo|siena|naples|venice)\s+(?:epyc|cpu|vcpus?|cores?|processor)\b`;

const LOCALE_URL_NOISE_RE =
  /(?:^|\/|\s)(?:en|zh|ja|ko|de|fr|es|ru|vi|th|id|pt|it|nl|pl|tr)[-_](?:us|gb|uk|cn|tw|hk|sg|jp|kr|au|ca|de|fr|es|br|ru|vn|th|id|my|in|hans|hant)(?=\/|$|[?#\s])|[?&](?:lang|language|locale)=[a-z]{2,12}(?:[-_][a-z]{2,4})?\b/gi;

const NON_RESIDENTIAL_TEST_RE = new RegExp(NON_RESIDENTIAL_NEGATION_SOURCE, "i");
const NO_CN_OPT_TEST_RE = new RegExp(NO_CN_OPT_NEGATION_SOURCE, "i");
const NON_NATIVE_IP_TEST_RE = new RegExp(
  `${NON_NATIVE_IP_NEGATION_SOURCE}|广播\\s*ip\\s*[（(]?\\s*非原生\\s*[）)]?`,
  "i"
);
const OUTBOUND_ONLY_TEST_RE = new RegExp(OUTBOUND_ONLY_ROUTE_CLAUSE_SOURCE, "i");
const OUTBOUND_ONLY_STRIP_RE = new RegExp(OUTBOUND_ONLY_ROUTE_CLAUSE_SOURCE, "gi");
const ORDINARY_RETURN_TEST_RE = new RegExp(ORDINARY_RETURN_CLAUSE_SOURCE, "i");
const ORDINARY_RETURN_STRIP_RE = new RegExp(ORDINARY_RETURN_CLAUSE_SOURCE, "gi");
const POSITIVE_RETURN_OPT_CHECK_RE =
  /(?:cn\s*2|ctggia|4809|9929|cuii|cu2|china\s*unicom\s*premium|cmi\s*n\s*2|cmi\s*2|58807|\bcmi\b|58453|4837|10099|\bcug\b|softbank|软银|軟銀|\biij\b|回国优化|回國優化|大陆优化|大陸優化|大陆直连|大陸直連|回国直连|回國直連|精品优化|三网直连|\bchina\s*(?:mainland\s*)?(?:standard\s*|premium\s*|direct\s*)?(?:route|optimi[sz]ed)\b)/i;
const CPU_CODENAME_TEST_RE = new RegExp(CPU_CODENAME_NOISE_SOURCE, "i");
const CPU_CODENAME_STRIP_RE = new RegExp(CPU_CODENAME_NOISE_SOURCE, "gi");
const DIAG_FEATURE_KEY_RE = /^(?:测试\s*ip|test\s*ip|looking\s*glass|lg|evidence|tos|aup)$/i;

const COMBINED_NEGATION_EXTRACT_RE = new RegExp(
  `${NON_RESIDENTIAL_NEGATION_SOURCE}|${NO_CN_OPT_NEGATION_SOURCE}|${NON_NATIVE_IP_NEGATION_SOURCE}`,
  "gi"
);
const RETURN_VERB_SOURCE = String.raw`(?:(?:双向|雙向|双程|雙程|回程|返程)\s*(?:走|为|為|经|經|采用|使用|接入|[:：])?\s*)?`;
const POSITIVE_ROUTE_EXTRACT_RE = new RegExp(
  `(?:(?:(?:三网|三網)\\s*${RETURN_VERB_SOURCE}|(?:双向|雙向|双程|雙程|回程)\\s*(?:走|为|為)?\\s*(?:三网|三網)\\s*)(?:CN2\\s*GIA|CN2\\s*GT|CN2|CTGGIA|CMIN2|CMI2|\\bCMI\\b|CUII|CU2|\\bCUG\\b|AS\\d{3,6}|9929|4837|10099|\\bIIJ\\b|SoftBank|软银|軟銀|直连|直連|优化|優化|精品)|(?:(?:电信|電信|联通|聯通|移动|移動)\\s*[/、及与和+]?\\s*)+(?:[:：]?\\s*)?${RETURN_VERB_SOURCE}(?:CN2\\s*GIA|CN2\\s*GT|CN2|CTGGIA|CMIN2|CMI2|\\bCMI\\b|CUII|CU2|\\bCUG\\b|AS\\d{3,6}|9929|4837|10099|\\bIIJ\\b|SoftBank|软银|軟銀|直连|直連|优化|優化|精品)|(?:双向|雙向|双程|雙程|回程)\\s*(?:走|为|為|经|經|采用|使用|接入|[:：])?\\s*(?:CN2\\s*GIA|CN2\\s*GT|CN2|CTGGIA|CMIN2|CMI2|\\bCMI\\b|CUII|CU2|\\bCUG\\b|AS\\d{3,6}|9929|4837|10099|\\bIIJ\\b|SoftBank|软银|軟銀|直连|直連|优化|優化|精品)|CN2\\s*GIA|CN2\\s*GT|\\bCN2\\b|CTGGIA|CMIN2|CMI2|\\bCMI\\b|CUII|CU2|\\bCUG\\b|9929|4837|10099|AS\\d{3,6}|\\bBGP\\b|\\bIIJ\\b|\\bHiNet\\b|\\bAsahiNet\\b|\\bSeedNet\\b|\\bAPOL\\b|\\bKbro\\b|\\bSo-?Net\\b|\\bKDDI\\b|\\bBIGLOBE\\b|\\bDocomo\\b|\\bTelus\\b|SoftBank|软银|軟銀|雙\\s*ISP|双\\s*ISP|Dual\\s*ISP|Duo\\s*ISP|原生\\s*IP|住宅\\s*IP|家宽|家寬|\\bResidential\\b|\\bHKT\\b|\\bHKBN\\b|\\bHGC\\b|\\bi-?Cable\\b|\\bWTT\\b|\\bCMHK\\b|AT&T|Frontier|Verizon|Spectrum|China\\s*(?:Mainland\\s*)?(?:Premium\\s*)?Optimi[sz]ed|大陆优化|精品优化|三网直连)`,
  "gi"
);

const NEGATION_KEYWORD_GUARD_RE =
  /非|不是|并非|並非|无|無|不含|没有|沒有|不提供|不支持|不保证|不保證|不属于|不屬於|广播|\b(?:non|not|no|without)[-\s]|\bsemi[-\s]*residential/i;
const UNOPT_KEYWORD_GUARD_RE =
  /非|不是|并非|並非|无|無|不含|没有|沒有|不提供|不支持|不保证|不保證|去程|回程|返程|\b(?:no|without)\s|\b(?:not|non)[-\s]|\boutbound|\breturn\s/i;

export function hasExplicitNonResidential(value) {
  const txt = cleanText(value);
  if (!txt || !NEGATION_KEYWORD_GUARD_RE.test(txt)) return false;
  return NON_RESIDENTIAL_TEST_RE.test(txt);
}

export function hasExplicitNoCnOpt(value) {
  const txt = cleanText(value);
  if (!txt || !NEGATION_KEYWORD_GUARD_RE.test(txt)) return false;
  return NO_CN_OPT_TEST_RE.test(txt);
}

export function hasExplicitNonNativeIp(value) {
  const txt = cleanText(value);
  if (!txt || !NEGATION_KEYWORD_GUARD_RE.test(txt)) return false;
  return NON_NATIVE_IP_TEST_RE.test(txt);
}

export function hasExplicitUnoptimizedReturn(value) {
  const txt = cleanText(value);
  if (!txt || !UNOPT_KEYWORD_GUARD_RE.test(txt)) return false;
  if (NO_CN_OPT_TEST_RE.test(txt)) return true;
  if (!ORDINARY_RETURN_TEST_RE.test(txt) && !OUTBOUND_ONLY_TEST_RE.test(txt)) return false;
  const remaining = txt
    .replace(OUTBOUND_ONLY_STRIP_RE, " ")
    .replace(ORDINARY_RETURN_STRIP_RE, " ");
  return !POSITIVE_RETURN_OPT_CHECK_RE.test(remaining);
}

export function stripLocaleUrlNoise(value) {
  return cleanText(value).replace(LOCALE_URL_NOISE_RE, " ").replace(/\s+/g, " ").trim();
}

export function stripCpuCodenames(value) {
  return cleanText(value).replace(CPU_CODENAME_STRIP_RE, " ").replace(/\s+/g, " ").trim();
}

export function extractRouteClausesFromText(rawValue) {
  const value = cleanText(rawValue);
  if (!value) return "";
  const negations = [...new Set(value.match(COMBINED_NEGATION_EXTRACT_RE) ?? [])];
  const cleanRouteInput = value
    .replace(/[（(][^）)]*(?:可更换|可选|支持更换|付费更换|加购|升级)[^）)]*(?:双\s*ISP|雙\s*ISP|Dual[-\s]*ISP|家宽|家寬|住宅|原生\s*IP)[^）)]*[）)]/gi, " ")
    .replace(/(?:可更换|可选|支持更换|付费更换|加购)\s*(?:双\s*ISP|雙\s*ISP|Dual[-\s]*ISP|家宽|家寬|住宅|原生\s*IP)/gi, " ")
    .replace(COMBINED_NEGATION_EXTRACT_RE, " ");
  const outboundClauses = [...new Set(cleanRouteInput.match(OUTBOUND_ONLY_STRIP_RE) ?? [])];
  const ordinaryReturnClauses = [...new Set(cleanRouteInput.match(ORDINARY_RETURN_STRIP_RE) ?? [])];
  const remainingRouteInput = cleanRouteInput
    .replace(OUTBOUND_ONLY_STRIP_RE, " ")
    .replace(ORDINARY_RETURN_STRIP_RE, " ");
  const positiveRoutes = remainingRouteInput.match(POSITIVE_ROUTE_EXTRACT_RE) ?? [];
  return [...new Set([...outboundClauses, ...positiveRoutes, ...ordinaryReturnClauses, ...negations])].join(" / ");
}

function nonDiagnosticFeatureText(product) {
  const features = product?.features !== undefined ? product.features : product?.raw?.features;
  if (!features) return "";
  if (Array.isArray(features)) return features.map(cleanText).filter(Boolean).join(" ");
  if (typeof features === "object") {
    return Object.entries(features)
      .filter(([key]) => !key || !DIAG_FEATURE_KEY_RE.test(cleanText(key)))
      .map(([key, val]) => `${cleanText(key)} ${cleanText(val)}`.trim())
      .filter(Boolean)
      .join(" ");
  }
  return cleanText(features);
}

export function explicitProductSignalText(product) {
  if (!product || typeof product !== "object") return "";
  return [
    product.name,
    product.route,
    product.carrier,
    product.ipType,
    product.bandwidth,
    product.note,
    nonDiagnosticFeatureText(product)
  ]
    .map(cleanText)
    .filter(Boolean)
    .join(" ");
}

export function hasProductUnoptimizedReturn(product) {
  if (!product || typeof product !== "object") return false;
  const fullSignal = explicitProductSignalText(product);
  if (!fullSignal || !UNOPT_KEYWORD_GUARD_RE.test(fullSignal)) return false;
  if (hasExplicitNoCnOpt(fullSignal)) return true;
  const specOnlySignal = [
    product.route,
    product.carrier,
    product.ipType,
    product.bandwidth,
    product.note,
    nonDiagnosticFeatureText(product)
  ]
    .map(cleanText)
    .filter(Boolean)
    .join(" ");
  if (specOnlySignal && hasExplicitUnoptimizedReturn(specOnlySignal)) return true;
  return !cleanText(product.route) && hasExplicitUnoptimizedReturn(cleanText(product.name));
}

const providerBySearchKey = new Map();
for (const prov of providers) {
  const id = prov.id.toLowerCase();
  providerBySearchKey.set(id, id);
  for (const alias of [prov.name, ...(prov.aliases || []), ...(prov.inventoryNames || [])]) {
    if (alias) providerBySearchKey.set(cleanText(alias).toLowerCase(), id);
  }
}

export function resolveProviderIdFast(product) {
  if (!product || typeof product !== "object") return "";
  if (typeof product.providerId === "string" && product.providerId.trim()) {
    return product.providerId.trim().toLowerCase();
  }
  const srcId = cleanText(product.sourceId).toLowerCase();
  if (srcId.startsWith("catalog-")) {
    const candidate = srcId.slice("catalog-".length);
    if (providerBySearchKey.has(candidate)) return providerBySearchKey.get(candidate);
  }
  if (srcId === "bwh-limited-pids") return "bwh";
  const byName = providerBySearchKey.get(cleanText(product.provider).toLowerCase());
  return byName || "";
}

const urlSlugCache = new Map();
const MAX_URL_SLUG_CACHE = 2048;

export function extractStoreUrlSlug(urlValue) {
  const raw = cleanText(urlValue);
  if (!raw) return "";
  const hit = urlSlugCache.get(raw);
  if (hit !== undefined) return hit;
  let result = raw;
  try {
    const u = new URL(raw, "https://resnode-radar.local/");
    const parts = [u.pathname];
    const rp = u.searchParams.get("rp");
    if (rp) parts.push(rp);
    const region = u.searchParams.get("region");
    if (region) parts.push(`region=${region}`);
    if (u.hash && u.hash.length > 1) parts.push(u.hash);
    result = decodeURIComponent(parts.join(" "));
  } catch {
    result = raw;
  }
  if (urlSlugCache.size >= MAX_URL_SLUG_CACHE) urlSlugCache.clear();
  urlSlugCache.set(raw, result);
  return result;
}

/**
 * Cleans legacy collector route artifacts on top-level fields without mutating raw payloads:
 * - Boil `AsahiNet` falsely matching case-insensitive `HiNet` -> `hiNet`
 * - Boil Taiwan `SeedNet`/`Kbro` or HK `HKBN`/`HGC`/`iCable` inheriting nav-menu `HiNet`/`HKT`
 */
export function sanitizeDeclaredRoute(rawRoute, product) {
  let route = cleanText(rawRoute);
  const name = cleanText(product?.name);
  const pid = resolveProviderIdFast(product);

  if (route && /\bhinet\b/i.test(route)) {
    const nameWithoutAsahi = name.replace(/asahinet/gi, " ");
    if (/asahinet/i.test(name) && !/\bhinet\b/i.test(nameWithoutAsahi)) {
      route = route.replace(/\bhinet\b/gi, "AsahiNet");
    } else if (pid === "boil" && /\bseednet\b/i.test(name) && !/\bhinet\b/i.test(name)) {
      route = route.replace(/\bhinet\b/gi, "SeedNet");
    } else if (pid === "boil" && /\bkbro\b/i.test(name) && !/\bhinet\b/i.test(name)) {
      route = route.replace(/\bhinet\b/gi, "Kbro");
    }
  }

  if (pid === "boil" && route && /\bhkt\b/i.test(route) && !/\bhkt\b/i.test(name)) {
    if (/\bi-?cable\b/i.test(name)) {
      route = route.replace(/\bhkt\b/gi, "i-Cable");
    } else if (/\b(?:hkbn|hgc)\b/i.test(name)) {
      route = route.replace(/\s*\/\s*\bhkt\b|\bhkt\b\s*\/\s*/gi, "").trim();
    }
  }

  return route;
}

const SERIES_ROUTE_PROVIDERS = new Set([
  "gomami",
  "dmit",
  "vps",
  "bwh",
  "neburst",
  "saltyfish",
  "yunyoo",
  "akko",
  "cloudsilk",
  "bestvm",
  "zgovps",
  "halocloud",
  "fxtransit",
  "lamhosting",
  "jindouyun",
  "attvps",
  "blossomhost",
  "tokyonline",
  "rivencloud",
  "boil"
]);

// Words that name a carrier, an AS or an ordinary route anywhere in the merchant's text.
const NAMED_NETWORK_RE =
  /\bbgp\b|\btier[\s-]*1\b|\btransit\b|\bpeering\b|国际(?:线路|互联|带宽|出口|网络)|國際(?:線路|互聯|頻寬|出口|網路)|(?:常规|常規|普通)(?:线路|線路)|直连|直連|\bas\s*\d{3,6}\b|\b(?:ntt|gtt|cogent|telia|arelion|lumen|level\s*3|zayo|hurricane\s*electric|retn|cnix|hkix|pccw|hgc|hkt|hkbn|hinet|kddi|iij|softbank|cmi)\b/i;
// Broader words count only in the route field itself; in a product name they are marketing.
const ROUTE_FIELD_RE = /\binternational\b|\bintl\b|\bglobal\b|国际|國際/i;
const VAGUE_OPTIMIZATION_RE =
  /(?:\b(?:international|global|network|route|routing|latency|transit)\b|线路|線路|网络|網路|国际|國際)\s*(?:optimi[sz](?:ed|ation)|优化|優化)/i;

/** Providers whose product series were reviewed one by one: an unmatched series really is ordinary. */
export function hasReviewedRouteSeries(product) {
  return SERIES_ROUTE_PROVIDERS.has(resolveProviderIdFast(product));
}

/** "Optimized" without saying for whom: neither a route to mainland China nor proof of none. */
export function hasVagueOptimization(product, declared) {
  if (hasExplicitUnoptimizedReturn(declared)) return false;
  return (
    VAGUE_OPTIMIZATION_RE.test(declared) ||
    /\boptimi[sz]ed\b|优化|優化/i.test(sanitizeDeclaredRoute(product?.route, product))
  );
}

/** Whether the merchant said anything about the network. Silence is not "unoptimized". */
export function hasRouteStatement(product, declared) {
  return (
    NAMED_NETWORK_RE.test(declared) ||
    ROUTE_FIELD_RE.test(sanitizeDeclaredRoute(product?.route, product)) ||
    hasExplicitUnoptimizedReturn(declared)
  );
}

/**
 * First-party verified product-series routing dictionary.
 * Strictly relies ONLY on CompactSnapshot-preserved fields and ALWAYS yields to explicit
 * per-product negation statements (`No direct route to mainland China`, `无大陆优化`, `不提供家宽`, etc.).
 */
export function inferVerifiedSeriesRoute(product) {
  if (!product || typeof product !== "object") return "";
  const pid = resolveProviderIdFast(product);
  if (!pid || !SERIES_ROUTE_PROVIDERS.has(pid)) return "";
  const name = cleanText(product.name);
  const route = cleanText(product.route);
  const region = cleanText(product.region);
  const urlSlug = `${extractStoreUrlSlug(product.sourceUrl)} ${extractStoreUrlSlug(product.orderUrl)}`;
  const signalText = explicitProductSignalText(product);
  const noCnOpt = hasProductUnoptimizedReturn(product);
  const noResidential = hasExplicitNonResidential(signalText);

  switch (pid) {
    case "gomami": {
      if (noCnOpt) return "";
      if (/\.(?:pulse|turin)\./i.test(name) || /\/store\/[a-z]{3}-(?:pulse|turin)\b/i.test(urlSlug)) {
        return "CN2 GIA / 9929 / CMIN2";
      }
      return "";
    }
    case "dmit": {
      if (noCnOpt) return "";
      const sig = `${name} ${route}`;
      if (/\bpremium\b|\.pro\./i.test(sig)) {
        return /^(?:hkg|tyo)\b|香港|日本/i.test(`${name} ${region}`)
          ? "CN2 GIA / 9929 / CMI"
          : "CN2 GIA / 9929 / CMIN2";
      }
      if (/\beyeball\b|\.eb\./i.test(sig)) {
        return /^(?:hkg|tyo)\b|香港|日本/i.test(`${name} ${region}`) ? "9929 / CMI" : "9929 / CMIN2";
      }
      return "";
    }
    case "vps": {
      if (noCnOpt) return "";
      const m = name.match(/^([A-Z]{3})\b/);
      const code = m ? m[1] : "";
      if (code === "FRA") return "CN2 GIA / 9929 / CMIN2";
      if (code === "SJC") return "CN2 GIA / 9929";
      if (code === "NRT") return "SoftBank / 三网直连";
      if (code === "KIX") return "IIJ";
      if (code === "LON" || code === "SYD") return "9929";
      if (code === "SIN" && (/performance-kvm-vps/i.test(urlSlug) || /\bperformance\b/i.test(name))) {
        return "CN2 / 9929 / CMI";
      }
      return "";
    }
    case "bwh": {
      if (noCnOpt) return "";
      if (
        /\b(?:cn2\s*gia(?:\s*[- ]?e(?:commerce)?)?|ecommerce\s+sla\s+los\s+angeles|dc6\b|dc99\b|biggerbox-pro|megabox-pro|minibox|powerbox|the\s+plan\b|the\s+amsterdam\s+plan|(?:hong\s*kong|tokyo|osaka|singapore)\s+cn2\s*gia)\b/i.test(
          name
        )
      ) {
        return "CN2 GIA / 9929 / CMIN2";
      }
      if (/\b(?:sakurabox|the\s+tokyo\s+plan)\b/i.test(name)) return "CMI";
      return "";
    }
    case "neburst": {
      if (noCnOpt) return "";
      if (/^(?:s3n|p5n)-/i.test(name) || /premium\s*optimized/i.test(route)) {
        return "CN2 GIA / 9929 / CMIN2";
      }
      return "";
    }
    case "saltyfish": {
      if (noCnOpt) return "";
      if (/\b(?:fra|sjc|ams)\.p1\.|\/store\/(?:fra|sjc|ams)-premium\b/i.test(`${name} ${urlSlug}`)) {
        return "三网 CN2 GIA";
      }
      if (/\b(?:fra|sjc)\.e1\.|\/store\/(?:fra|frankfurt|sjc)-elite\b/i.test(`${name} ${urlSlug}`)) {
        return "9929 / CMIN2";
      }
      return "";
    }
    case "yunyoo": {
      if (noCnOpt) return "";
      if (/c\.pre\b/i.test(name)) return "CN2 GIA / 9929 / CMIN2";
      if (/c\.std(?:\.[tb])?\b/i.test(name)) return "9929 / CMIN2";
      if (/c\.lite\b/i.test(name)) return "4837";
      return "";
    }
    case "akko": {
      if (noCnOpt) return "";
      if (/kvm-cn2/i.test(name)) {
        if (/圣何塞|美西|美国/i.test(`${name} ${region}`)) return "三网 CN2 GIA";
        if (/法兰克福|德国|伦敦|英国/i.test(`${name} ${region}`)) {
          return "电信 CN2 GIA / 联通 CN2 GIA / 移动 CMIN2";
        }
      }
      return "";
    }
    case "cloudsilk": {
      if (noCnOpt) return "";
      if (/bgp4837/i.test(urlSlug)) return "三网 4837";
      if (/bgp9929|de-guo-fa-lan-ke-fu-da-lu-jing-pin-you-hua-bgp/i.test(urlSlug)) {
        return "三网 9929 / CMIN2";
      }
      return "";
    }
    case "bestvm": {
      if (noCnOpt) return "";
      if (/^美国\s*pro$/i.test(name) || /\/store\/us1\b/i.test(urlSlug)) return "三网 4837";
      if (/^德国\s*pro$/i.test(name) || /\/store\/de-pro\b/i.test(urlSlug)) return "三网 9929";
      return "";
    }
    case "zgovps": {
      if (noCnOpt) return "";
      if (/los-angeles-amd-optimised-vps/i.test(urlSlug) || /\boptimised\b/i.test(name)) {
        return "9929 / CMIN2";
      }
      return "";
    }
    case "halocloud": {
      if (noCnOpt) return "";
      const sig = `${name} ${route}`;
      if (/\bde\s+premium\b/i.test(sig)) return "9929";
      if (/\busa\s+pro\b/i.test(sig)) return "4837";
      if (/\bhk\s+premium\b/i.test(sig)) return "CMI";
      return "";
    }
    case "fxtransit": {
      if (noCnOpt) return "";
      if (/^axis\b/i.test(name)) return "CN2 GIA / 9929 / CMI";
      if (/^us\s+nova\b/i.test(name)) return "CN2 GIA / 9929";
      if (/^nova\b/i.test(name)) return "CN2 / CUG / CMI";
      if (/^via\b/i.test(name)) return "电信直连 / 联通直连";
      return "";
    }
    case "lamhosting": {
      if (noCnOpt) return "";
      if (/chinaroute/i.test(urlSlug) || /\b(?:hk|us|de|jp|hgc)cr-/i.test(name)) {
        return "CMI 大陆直连优化";
      }
      return "";
    }
    case "jindouyun": {
      if (noCnOpt) return "";
      if (/china[-_]?direct/i.test(urlSlug) || /^(?:hkcd|twpx)/i.test(name)) {
        return "大陆直连优化";
      }
      return "";
    }
    case "attvps": {
      if (noResidential) return "";
      return "AT&T 美国静态住宅家宽";
    }
    case "blossomhost": {
      if (noResidential) return "";
      if (/verizon/i.test(urlSlug)) return "Verizon 美国静态住宅家宽 ISP";
      if (/isp-vps/i.test(urlSlug) || /^isp-/i.test(name)) return "美国静态住宅家宽 ISP";
      return "";
    }
    case "tokyonline": {
      if (noResidential) return "";
      const sig = `${name} ${urlSlug}`;
      if (/so-?net/i.test(sig)) return "So-Net 日本本土家宽";
      if (/\bkddi\b/i.test(sig)) return "KDDI 日本本土家宽";
      return "";
    }
    case "rivencloud": {
      if (noCnOpt) return "";
      if (/\/store\/cloud-server/i.test(urlSlug)) return "CN2 GIA / 9929 / CMIN2";
      return "";
    }
    case "boil": {
      if (noResidential) return "";
      if (/softbank/i.test(name)) return noCnOpt ? "日本本土家宽" : "SoftBank 日本本土家宽";
      if (/asahinet/i.test(name)) return "AsahiNet 日本本土家宽";
      if (/\bseednet\b/i.test(name)) return "SeedNet 台湾本土家宽";
      if (/\bkbro\b/i.test(name)) return "Kbro 台湾本土家宽";
      if (/\bbiglobe\b/i.test(name)) return "BIGLOBE 日本本土家宽";
      if (/\bjcom\b/i.test(name)) return "J:COM 日本本土家宽";
      if (/\brakuten\b/i.test(name)) return "Rakuten 日本移动家宽";
      if (/\bdocomo\b/i.test(name)) return "NTT Docomo 日本移动家宽";
      if (/\bkddi\b/i.test(name)) return "KDDI 日本本土家宽";
      if (/\btelus\b/i.test(name)) return "Telus 加拿大本土家宽";
      if (/\bi-?cable\b/i.test(name)) return "i-Cable 香港本土家宽";
      return "";
    }
    default:
      return "";
  }
}

export function hasUrlNatEvidence(product) {
  if (!product || typeof product !== "object") return false;
  const slug = `${extractStoreUrlSlug(product.sourceUrl)} ${extractStoreUrlSlug(product.orderUrl)}`;
  return /\/store\/(?:[a-z0-9_-]*-)?nat(?:-|[/?# ]|$)/i.test(slug);
}

const SPECIAL_ADMIN_CHINA_PREFIX_RE =
  /(?:中国|中國|china)\s*[·\-_/]?\s*(?=香港|澳门|澳門|台湾|台灣|臺灣|hong[\s_-]*kong|macau|macao|taiwan)/gi;

const CHINA_CROSSBORDER_ROUTE_RE =
  /\b(?:(?:standard|premium|direct|optimi[sz]ed)[\s_-]+)*china(?:[\s_-]*mainland)?(?:[\s_-]*(?:standard|premium|direct))?[\s_-]*(?:optimi[sz](?:ed|ation)|route|direct|access|bandwidth|network|transit|telecom|unicom|mobile)\b|(?:中国|中國)?(?:大陆|大陸|内地|內地|国内|國內)(?:三网|三網)?(?:优化|優化|直连|直連|方向|回国|回國|精品)/gi;

export const MAINLAND_DOMESTIC_RE =
  /中国内地|中国大陆|大陆机房|国内机房|国内云|国内大带宽|中国机房|华北|华东|华南|华中|西南|西北|东北|北京|上海|天津|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|广西|海南|四川|贵州|云南|陕西|甘肃|青海|内蒙|宁夏|新疆|西藏|广州|深圳|东莞|佛山|珠海|中山|惠州|江门|汕头|湛江|肇庆|清远|韶关|杭州|宁波|温州|嘉兴|湖州|绍兴|金华|台州|丽水|衢州|舟山|南京|苏州|无锡|常州|镇江|南通|扬州|徐州|宿迁|泰州|盐城|连云港|淮安|济南|青岛|烟台|威海|潍坊|淄博|枣庄|临沂|济宁|东营|德州|日照|郑州|洛阳|开封|许昌|新乡|焦作|南阳|信阳|武汉|襄阳|十堰|宜昌|荆州|黄石|孝感|长沙|株洲|湘潭|衡阳|岳阳|常德|成都|绵阳|德阳|宜宾|泸州|南充|乐山|眉山|西安|咸阳|宝鸡|渭南|延安|石家庄|廊坊|保定|唐山|秦皇岛|张家口|邯郸|沧州|太原|大同|长治|沈阳|大连|鞍山|抚顺|营口|长春|哈尔滨|大庆|齐齐哈尔|合肥|芜湖|蚌埠|宿州|淮南|马鞍山|滁州|福州|厦门|泉州|漳州|莆田|龙岩|宁德|南昌|九江|赣州|上饶|南宁|柳州|桂林|北海|海口|三亚|贵阳|遵义|贵安|昆明|曲靖|大理|兰州|西宁|银川|中卫|乌鲁木齐|克拉玛依|拉萨|呼和浩特|包头|鄂尔多斯|乌兰察布|(?:^|[\s·\-/,()[\]])(?:中国|中國)(?:$|[\s·\-/,()[\]])|\b(?:mainland[\s_-]*china|china|beijing|shang-?hai|tianjin|chongqing|guangzhou|shenzhen|dongguan|foshan|zhuhai|guangdong|hangzhou|ningbo|wenzhou|jiaxing|shaoxing|taizhou|zhejiang|nanjing|suzhou|wuxi|changzhou|zhenjiang|nantong|yangzhou|xuzhou|suqian|jiangsu|jinan|qingdao|yantai|weihai|zaozhuang|shandong|zhengzhou|luoyang|henan|wuhan|xiangyang|shiyan|hubei|changsha|hunan|chengdu|sichuan|xi'?an|shaanxi|shijiazhuang|langfang|baoding|hebei|taiyuan|shanxi|shenyang|dalian|liaoning|changchun|jilin|harbin|heilongjiang|hefei|wuhu|anhui|fuzhou|xiamen|quanzhou|fujian|nanchang|jiangxi|nanning|guangxi|haikou|sanya|hainan|guiyang|guizhou|kunming|yunnan|lanzhou|gansu|xining|qinghai|yinchuan|zhongwei|ningxia|urumqi|xinjiang|lhasa|tibet|hohhot|inner[\s_-]*mongolia)\b/i;

export function stripChinaCrossBorderContext(text) {
  return String(text || "")
    .replace(SPECIAL_ADMIN_CHINA_PREFIX_RE, "")
    .replace(CHINA_CROSSBORDER_ROUTE_RE, " ");
}

export function isMainlandDomesticText(text) {
  return MAINLAND_DOMESTIC_RE.test(stripChinaCrossBorderContext(text));
}

const EXPLICIT_MAINLAND_REGION_LABEL_RE =
  /^(?:cn|china|mainland[\s_-]*china|中国|中國|中国内地|中国大陆|中國大陸|内地|內地|大陆|大陸|国内|國內)$/i;

const EXPLICIT_REGION_MACAU_CODE_RE = /(?:^|[\s·/,+&|()-])mo(?:$|[\s·/,+&|()-])/i;

function matchExplicitRegionLabel(regionText) {
  const cleaned = cleanText(regionText);
  if (!cleaned) return [];
  const countries = matchCountriesIn(cleaned);
  if (EXPLICIT_REGION_MACAU_CODE_RE.test(cleaned) && !countries.includes("澳门")) {
    countries.push("澳门");
  }
  if (countries.length > 0) return countries;
  if (EXPLICIT_MAINLAND_REGION_LABEL_RE.test(cleaned)) return ["中国内地"];
  return [];
}

function isExclusivelyMainlandRegionLabel(regionText) {
  const countries = matchExplicitRegionLabel(regionText);
  return countries.length > 0 && countries.every((c) => c === "中国内地");
}

function isPureMainlandDomesticRecord(product) {
  if (!product || typeof product !== "object" || product.diagnostic) return false;
  const regions = resolveNormalizedRegions(product);
  if (regions.length > 0) {
    return regions.every(isExclusivelyMainlandRegionLabel);
  }
  const name = cleanText(product.name);
  const urlSlug = `${extractStoreUrlSlug(product.orderUrl)} ${extractStoreUrlSlug(product.sourceUrl)}`;
  const nameCountries = matchCountriesIn(name);
  if (nameCountries.some((c) => c !== "中国内地")) return false;
  if (isMainlandDomesticText(`${name} ${urlSlug}`)) return true;
  const pid = resolveProviderIdFast(product);
  if (pid === "jdidc") {
    const note = stripChinaCrossBorderContext(cleanText(product.note));
    if (/大陆|国内|三方资源|中国内地|中国大陆/.test(note) || MAINLAND_DOMESTIC_RE.test(note)) {
      return true;
    }
  }
  return false;
}

/**
 * Identifies excluded artifacts present in live or legacy snapshots so they are excluded from VPS plan lists
 * without altering raw snapshot records or breaking v1<->v2 parity:
 * - Pure China Mainland domestic VPS (`中国内地`机房 / domestic city nodes)
 * - Gomami `HKG.Forge.*` dedicated bare-metal servers (`/store/hkg-forge`)
 * - VMRack `bms.*` bare-metal server SKUs
 * - Root homepage marketing summary cards whose CTA points only to generic `/store` or `/cart` index
 */
// Billing portals list fees, add-ons and services next to servers.
const NON_HOSTING_ITEM_RE =
  /\bcolocation\b|\bip(?:v[46])?\s*(?:address(?:es)?\s*)?(?:replacement|change|leas(?:e|ing)|transit)\b|\b(?:abusive|abuse)\s+fines?\b|\bpayment\s+dispute\b|\bsetup\s+fee\b|\baccount\s+top[- ]?up\b|\bcustomi[sz]ed\s+service\b|更换\s*ip|换\s*ip\s*(?:服务|费)|打赏|罚款|账户充值|域名注册|机柜托管|服务器托管/i;
// These words also appear in the names of real plans ("Windows VPS + License").
const AMBIGUOUS_ITEM_RE = /\b(?:licen[sc]es?|ssl\s+certificates?|tips?|donations?)\b/i;
const SERVER_NAME_RE = /\b(?:vps|vds|vm|kvm|lxc|server|cloud)\b|云主机|云服务器|\d\s*c\s*\d+\s*g\b/i;
// A bare amount such as "10 TB" may be traffic, so only named parts of a server count.
const SERVER_SPEC_RE = /\d\s*v?(?:cpu|cores?)\b|\bv?cpu\b|\b(?:ram|memory|ssd|nvme|hdd)\b|\d\s*c\s*[/·,]?\s*\d+\s*g\b|核|内存|硬盘/i;

function isNonHostingItemName(value) {
  const name = cleanText(value);
  return NON_HOSTING_ITEM_RE.test(name) || (AMBIGUOUS_ITEM_RE.test(name) && !SERVER_NAME_RE.test(name));
}

// A record that states CPU, memory or disk is still a plan, whatever its name.
function hasServerSpecs(product) {
  return SERVER_SPEC_RE.test(cleanText(product.hardware));
}

export function isExcludedNonVpsRecord(product) {
  if (!product || typeof product !== "object" || product.diagnostic) return false;
  if (isPureMainlandDomesticRecord(product)) return true;
  if (isNonHostingItemName(product.name) && !hasServerSpecs(product)) return true;
  const pid = resolveProviderIdFast(product);
  if (pid !== "gomami" && pid !== "vmrack" && pid !== "yunyoo") return false;
  const name = cleanText(product.name);
  const urlSlug = `${extractStoreUrlSlug(product.sourceUrl)} ${extractStoreUrlSlug(product.orderUrl)}`;

  if (pid === "gomami" && (/\b[a-z]{3}\.forge\./i.test(name) || /\/store\/[a-z]{3}-forge\b/i.test(urlSlug))) {
    return true;
  }
  if (pid === "vmrack" && /\bbms\.[a-z0-9]/i.test(name)) {
    return true;
  }
  if (
    (pid === "gomami" || pid === "yunyoo") &&
    product.status !== "unavailable" &&
    !Number.isInteger(product.stockCount)
  ) {
    try {
      const srcPath = product.sourceUrl ? new URL(product.sourceUrl).pathname : "";
      const ordPath = product.orderUrl ? new URL(product.orderUrl).pathname.replace(/\/+$/, "") : "";
      if (srcPath === "/" && (ordPath === "/store" || ordPath === "/cart")) return true;
    } catch {
      // ignore invalid URLs
    }
  }
  return false;
}

export function isExcludedDomesticEvent(event) {
  if (!event || typeof event !== "object") return false;
  const reg = cleanText(event.region);
  if (reg) {
    const regCountries = matchExplicitRegionLabel(reg);
    if (regCountries.length > 0) {
      return regCountries.every((c) => c === "中国内地");
    }
  }
  const name = cleanText(event.name);
  if (name) {
    const nameCountries = matchCountriesIn(name);
    if (nameCountries.length > 0) {
      return nameCountries.every((c) => c === "中国内地");
    }
  }
  const orderSlug = extractStoreUrlSlug(event.orderUrl);
  if (orderSlug) {
    const urlCountries = matchCountriesIn(orderSlug);
    if (urlCountries.length > 0) {
      return urlCountries.every((c) => c === "中国内地");
    }
  }
  return false;
}

// Providers whose `public_catalog` source uses a dedicated `catalogFormat` parser rather than `catalog-pages.js`
const CUSTOM_CATALOG_FORMAT_PROVIDERS = new Set([
  "100tb",
  "666clouds",
  "berohost",
  "bugnet",
  "bwh",
  "dataonline",
  "dmit",
  "evoxt",
  "flawlessnode",
  "fxtransit",
  "goldcloud",
  "greencloud",
  "halocloud",
  "hhost",
  "hosthatch",
  "iaclouds",
  "jdidc",
  "kfchost",
  "lazycat",
  "lightnode",
  "miraigrid",
  "misaka",
  "moonvm",
  "neburst",
  "nmcloud",
  "nosla",
  "panstar",
  "shandun",
  "skyline",
  "spartan",
  "usvps24",
  "vircs",
  "vmiss",
  "vps",
  "webhorizon",
  "zgovps"
]);

const GENUINE_UK_EVIDENCE_RE =
  /英国|英國|伦敦|倫敦|考文垂|纽卡斯尔|曼彻斯特|\b(?:uk(?:isp|lite|bgp|vps|kvm|nat)?|united[-_ ]?kingdom|britain|england|london|coventry|manchester|newcastle|lon\d*|lhr\d*|kvmuk)\b|(?:kvm|vps|c)uk(?:\b|[-_0-9])|[?&]region=gb\b/i;

const GENUINE_ITALY_EVIDENCE_RE =
  /意大利|米兰|米蘭|罗马|羅馬|\b(?:italy|italia|milan|milano|rome|roma|mil\d+)\b/i;

const CLEAN_COUNTRY_RULES = [
  ["中国内地", MAINLAND_DOMESTIC_RE],
  ["香港", /香港|hong[-_ ]?kong|\bhkg\d*\b|\bhk\b|\bhkbn\b|\bhkt\b|\bhgc\b|\bwtt\b|\bcmhk\b|\bhkcd\d*\b|\bhkbgp/i],
  ["澳门", /澳门|澳門|macau|macao|\bmfm\d*\b/i],
  ["台湾", /台湾|台灣|臺灣|台北|臺北|彰化|苗栗|台中|高雄|taiwan|taipei|\btpe\d*\b|\btwg\d*\b|\btwpx\b|\btw\b|\bhinet\b|\bseednet\b|\bapol\b|\bkbro\b/i],
  ["日本", /日本|东京|東京|大阪|japan|tokyo|osaka|\bjpn\d*\b|\btyo\d*\b|\bnrt\d*\b|\bkix\d*\b|\bosa\d*\b|\bjp\b/i],
  ["新加坡", /新加坡|singapore|\bsin\d*\b|\bsgp\b|\bsg\b/i],
  ["美国", /美国|美國|洛杉矶|洛杉磯|圣何塞|聖荷西|西雅图|西雅圖|达拉斯|芝加哥|纽约|迈阿密|凤凰城|盐湖城|堪萨斯|阿什本|华盛顿|俄勒冈|弗吉尼亚|美西|美东|los[-_ ]?angeles|san[-_ ]?jose|seattle|dallas|chicago|new[-_ ]?york|miami|phoenix|ashburn|odessa|irvine|washington|united[-_ ]?states|\busa\b|\bus\b|\blax\d*\b|\bsjc\d*\b|\bwdc\b|(?:^|[\s/\-_])la(?:$|[\s/\-_0-9])/i],
  ["英国", GENUINE_UK_EVIDENCE_RE],
  ["德国", /德国|德國|法兰克福|法蘭克福|柏林|纽伦堡|germany|frankfurt|berlin|nuremberg|\bfra\d*\b|\bde\b/i],
  ["荷兰", /荷兰|荷蘭|阿姆斯特丹|netherlands|amsterdam|\bams\d*\b|\bnl\b/i],
  ["韩国", /韩国|韓國|首尔|首爾|korea|seoul|\bicn\d*\b|\bkr\b/i],
  ["加拿大", /加拿大|多伦多|温哥华|蒙特利尔|canada|toronto|vancouver|montreal|\byyz\d*\b|\byvr\d*\b|(?:\bca\s+cloud\b)/i],
  ["澳大利亚", /澳大利亚|澳大利亞|澳洲|悉尼|墨尔本|australia|sydney|melbourne|\bsyd\d*\b/i],
  ["法国", /法国|法國|巴黎|france|paris|\bcdg\d*\b/i],
  ["意大利", GENUINE_ITALY_EVIDENCE_RE],
  ["爱沙尼亚", /爱沙尼亚|estonia|tallinn|\btll\d*\b/i],
  ["俄罗斯", /俄罗斯|莫斯科|russia|moscow|mo-si-ke|\(ru\)/i],
  ["马来西亚", /马来西亚|馬來西亞|吉隆坡|柔佛|malaysia|kuala[-_ ]?lumpur|johor/i],
  ["越南", /越南|河内|胡志明|vietnam|hanoi|ho[-_ ]?chi[-_ ]?minh/i],
  ["泰国", /泰国|泰國|曼谷|thailand|bangkok|\bth-bangkok\b/i],
  ["印度", /印度|孟买|india|mumbai/i],
  ["菲律宾", /菲律宾|马尼拉|philippines|manila/i],
  ["印度尼西亚", /印度尼西亚|印尼|雅加达|indonesia|jakarta/i],
  ["土耳其", /土耳其|伊斯坦布尔|turkey|istanbul/i],
  ["保加利亚", /保加利亚|索非亚|bulgaria|sofia/i],
  ["西班牙", /西班牙|马德里|spain|madrid/i],
  ["巴西", /巴西|圣保罗|brazil/i],
  ["阿联酋", /阿联酋|迪拜|dubai|\bdxb\d*\b/i],
  ["南非", /南非|约翰内斯堡|south[-_ ]?africa|johannesburg/i]
];

const EXPLICIT_CITY_BY_COUNTRY = [
  ["美国", "圣何塞", /圣何塞|聖荷西|\bsan[-_ ]?jose\b|\bsjc\d*\b/i],
  ["美国", "洛杉矶", /洛杉矶|洛杉磯|\blos[-_ ]?angeles\b|\blax\d*\b/i],
  ["美国", "达拉斯", /达拉斯|達拉斯|\bdallas\b|\bdal\d*\b/i],
  ["美国", "西雅图", /西雅图|西雅圖|\bseattle\b|\bsea\d*\b/i],
  ["美国", "纽约", /纽约|紐約|\bnew[-_ ]?york\b|\bnyc\d*\b/i],
  ["美国", "芝加哥", /芝加哥|\bchicago\b|\bord\d*\b/i],
  ["美国", "盐湖城", /盐湖城|鹽湖城|\bsalt[-_ ]?lake\b|\bslc\d*\b/i],
  ["美国", "迈阿密", /迈阿密|邁阿密|\bmiami\b|\bmia\d*\b/i],
  ["美国", "硅谷", /硅谷|矽谷|\bsilicon[-_ ]?valley\b/i],
  ["美国", "华盛顿", /华盛顿|華盛頓|\bwashington\s*,?\s*d\.?c\.?\b|\biad\d*\b|\bwdc\b/i],
  ["美国", "堪萨斯", /堪萨斯|\bkansas[-_ ]?city\b|\bmci\d*\b/i],
  ["美国", "凤凰城", /凤凰城|鳳凰城|\bphoenix\b|\bphx\d*\b/i],
  ["美国", "阿什本", /阿什本|\bashburn\b/i],
  ["美国", "尔湾", /尔湾|\birvine\b/i],
  ["英国", "伦敦", /伦敦|倫敦|\blondon\b|\blon\d*\b|\blhr\d*\b/i],
  ["英国", "考文垂", /考文垂|\bcoventry\b/i],
  ["英国", "纽卡斯尔", /纽卡斯尔|\bnewcastle\b/i],
  ["英国", "曼彻斯特", /曼彻斯特|\bmanchester\b/i],
  ["日本", "东京", /东京|東京|\btokyo\b|\btyo\d*\b|\bnrt\d*\b/i],
  ["日本", "大阪", /大阪|\bosaka\b|\bosa\d*\b|\bkix\d*\b/i],
  ["德国", "法兰克福", /法兰克福|法蘭克福|\bfrankfurt\b|\bfra\d*\b/i],
  ["德国", "杜塞尔多夫", /杜塞尔多夫|\bdusseldorf\b|\bdus\d*\b/i],
  ["德国", "柏林", /柏林|\bberlin\b/i],
  ["德国", "纽伦堡", /纽伦堡|\bnuremberg\b/i],
  ["台湾", "台北", /台北|臺北|\btaipei\b|\btpe\d*\b/i],
  ["台湾", "彰化", /彰化|\bchanghua\b/i],
  ["台湾", "苗栗", /苗栗|\bmiaoli\b/i],
  ["台湾", "台中", /台中|臺中|\btaichung\b/i],
  ["韩国", "首尔", /首尔|首爾|\bseoul\b|\bicn\d*\b/i],
  ["荷兰", "阿姆斯特丹", /阿姆斯特丹|\bamsterdam\b|\bams\d*\b/i],
  ["法国", "巴黎", /巴黎|\bparis\b|\bcdg\d*\b/i],
  ["意大利", "米兰", /米兰|米蘭|\bmilan\b|\bmilano\b|\bmil\d+\b/i],
  ["意大利", "罗马", /罗马|羅馬|\brome\b|\broma\b/i],
  ["加拿大", "多伦多", /多伦多|多倫多|\btoronto\b|\byyz\d*\b/i],
  ["加拿大", "温哥华", /温哥华|溫哥華|\bvancouver\b|\byvr\d*\b/i],
  ["澳大利亚", "悉尼", /悉尼|雪梨|\bsydney\b|\bsyd\d*\b/i],
  ["爱沙尼亚", "塔林", /塔林|\btallinn\b|\btll\d*\b/i],
  ["阿联酋", "迪拜", /迪拜|杜拜|\bdubai\b|\bdxb\d*\b/i],
  ["香港", "将军澳", /将军澳|將軍澳|\btko\b/i],
  ["香港", "新界", /新界|\bnew[-_ ]?territories\b/i]
];

export function explicitCityLabelForCountry(countryLabel, rawLocationText) {
  const txt = stripLocaleUrlNoise(stripCpuCodenames(rawLocationText));
  if (!countryLabel || !txt) return "";
  const hit = EXPLICIT_CITY_BY_COUNTRY.find(([c, , re]) => c === countryLabel && re.test(txt));
  return hit ? hit[1] : "";
}

function matchCountriesIn(text) {
  const cleaned = stripLocaleUrlNoise(stripCpuCodenames(text));
  if (!cleaned) return [];
  let strippedChina = null;
  return CLEAN_COUNTRY_RULES.filter(([country, re]) => {
    if (country === "中国内地") {
      if (strippedChina === null) strippedChina = stripChinaCrossBorderContext(cleaned);
      return re.test(strippedChina);
    }
    return re.test(cleaned);
  }).map(([country]) => country);
}

function inferCleanSingleRegion(product) {
  const pid = resolveProviderIdFast(product);
  const name = cleanText(product?.name);
  const orderSlug = extractStoreUrlSlug(product?.orderUrl);
  const sourceSlug = extractStoreUrlSlug(product?.sourceUrl);

  for (const candidate of [name, orderSlug, sourceSlug]) {
    const matches = matchCountriesIn(candidate);
    if (matches.length === 1) return matches[0];
    // For Shanghai CNC cross-border lines like "上海莫斯科 CNC - Alpha (RU)", the target region is the second country when paired with 中国内地
    if (matches.length === 2 && matches[0] === "中国内地" && /CNC/i.test(name)) {
      return matches[1];
    }
  }

  // Verified series/domain single-location fallbacks for legacy poisoned public_catalog cards
  if (pid === "hostdare" && /^(?:cssd|ckvm|camd)\d+\b/i.test(name)) return "美国";
  if (pid === "tothost" && /tothost\.vn/i.test(String(product?.sourceUrl || "")) && !/vps-tot-w/i.test(sourceSlug)) {
    return "越南";
  }

  return null;
}

/**
 * Normalizes product region list using ONLY CompactSnapshot-preserved top-level fields.
 * - Repairs `\bGB\b` byte-unit false `"英国"`, CPU-codename false `"意大利"` (`CVM-*-Milan`),
 *   and false `"多地区（下单选择）"` in legacy `public_catalog` records lacking explicit `regions`.
 * - Infers missing `region: null` when `name` or store URL path carries an unambiguous country code (e.g. `JPN`).
 * - Normalizes English `"Estonia"` to `"爱沙尼亚"`.
 */
export function resolveNormalizedRegions(product) {
  if (!product || typeof product !== "object") return [];
  const explicitRegions = Array.isArray(product.regions)
    ? product.regions
        .filter((value) => typeof value === "string" && value.trim())
        .map((value) => {
          const trimmed = value.trim();
          return /^Estonia$/i.test(trimmed) ? "爱沙尼亚" : trimmed;
        })
    : [];
  const rawCombined = [
    ...new Set(
      [product.region, ...explicitRegions]
        .filter((value) => typeof value === "string" && value.trim())
        .map((value) => {
          const trimmed = value.trim();
          return /^Estonia$/i.test(trimmed) ? "爱沙尼亚" : trimmed;
        })
    )
  ];
  const rawList = rawCombined.filter(
    (entry) => !rawCombined.some((other) => other !== entry && other.startsWith(`${entry} · `))
  );

  const pid = resolveProviderIdFast(product);
  const name = cleanText(product.name);
  const route = cleanText(product.route);
  let cachedSlug = null;
  const getUrlSlug = () => {
    if (cachedSlug === null) {
      cachedSlug = `${extractStoreUrlSlug(product.sourceUrl)} ${extractStoreUrlSlug(product.orderUrl)}`;
    }
    return cachedSlug;
  };

  // Expand slash-separated multi-country strings like "香港 / 日本 / 新加坡" (e.g. FXTRANSIT)
  if (rawList.length === 1 && rawList[0].includes("/")) {
    const slashParts = rawList[0].split(/\s*\/\s*/).filter(Boolean);
    if (slashParts.length >= 2) {
      const partCountries = slashParts.map((part) => matchCountriesIn(part));
      if (
        partCountries.every((m) => m.length === 1) &&
        new Set(partCountries.map((m) => m[0])).size >= 2
      ) {
        return ["多地区（下单选择）", ...new Set(partCountries.map((m) => m[0]))];
      }
    }
  }

  // Boil store paths explicitly partition HK / TW / JP / US / CA; repair legacy nav-bleed (e.g. HK store tagged "日本")
  if (pid === "boil" && explicitRegions.length === 0) {
    const urlSlug = getUrlSlug();
    if (/\/store\/hong-?kong-/i.test(urlSlug)) return ["香港"];
    if (/\/store\/taiwan-/i.test(urlSlug)) return ["台湾"];
    if (/\/store\/japan-/i.test(urlSlug)) return ["日本"];
    if (/\/store\/usa-/i.test(urlSlug)) return ["美国"];
    if (/\/store\/canada-/i.test(urlSlug)) return ["加拿大"];
  }

  if (
    product.adapter === "public_catalog" &&
    !CUSTOM_CATALOG_FORMAT_PROVIDERS.has(pid) &&
    explicitRegions.length === 0 &&
    rawList.length === 1 &&
    (rawList[0] === "英国" || rawList[0] === "意大利" || /多地区|多地區/.test(rawList[0]))
  ) {
    const urlSlug = getUrlSlug();
    const safeMetadata = `${name} ${urlSlug} ${route} ${cleanText(product.carrier)} ${cleanText(product.ipType)} ${cleanText(product.note)} ${nonDiagnosticFeatureText(product)}`;

    if (rawList.length === 1 && rawList[0] === "英国") {
      if (!GENUINE_UK_EVIDENCE_RE.test(safeMetadata)) {
        const recovered = inferCleanSingleRegion(product);
        return recovered ? [recovered] : [];
      }
    }

    if (
      rawList.length === 1 &&
      rawList[0] === "意大利" &&
      CPU_CODENAME_TEST_RE.test(`${name} ${urlSlug} ${cleanText(product.hardware)}`)
    ) {
      if (!GENUINE_ITALY_EVIDENCE_RE.test(stripCpuCodenames(safeMetadata))) {
        const recovered = inferCleanSingleRegion(product);
        return recovered ? [recovered] : [];
      }
    }

    if (
      rawList.length === 1 &&
      /多地区|多地區/.test(rawList[0]) &&
      !["bwh", "racknerd", "rivencloud"].includes(pid) &&
      !/multiple\s+datacenter|多地区|多机房/i.test(`${name} ${route}`)
    ) {
      if (pid === "orangevps" && /\/store\/vps-budget\b/i.test(urlSlug)) {
        return rawList;
      }
      const recovered = inferCleanSingleRegion(product);
      if (recovered) return [recovered];
    }
  }

  if (rawList.length === 0 && (pid || product.sourceId)) {
    // Only infer from explicit name/URL tokens (with CPU codenames stripped; never from provider-wide defaults)
    for (const candidate of [name, extractStoreUrlSlug(product.orderUrl), extractStoreUrlSlug(product.sourceUrl)]) {
      const matches = matchCountriesIn(candidate);
      if (matches.length === 1) return [matches[0]];
    }
  }

  return rawList;
}
