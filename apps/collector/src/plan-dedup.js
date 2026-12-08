import { priceQuote } from "@resnode-radar/contracts/pricing";
import { parseNumericSpecs } from "@resnode-radar/contracts/format";
import { canonicalCatalogPageKey } from "./adapters/catalog-pages.js";

const ORDER_ID_PARAMS = ["pid", "product_id", "productid", "plan_id", "package_id"];
const ORDER_HASH_RE = /^#\/(?:buy|order|configure)\//i;
const SPECIFIC_ORDER_URL_RE =
  /(?:pid=|product_id=|productid=|plan_id=|package_id=|\/(?:store|products|cart)\/[^/]+\/[^/?#]+|\/order\/[^/?#]+|\/configure\/[^/?#]+)/i;
const SPECIFIC_SLUG_PATH_RE =
  /\/(?:store|products|cart)\/[^/]+\/[^/?#]+|\/order\/[^/?#]+|\/configure\/[^/?#]+/i;

export function isRootHomepageUrl(url) {
  try {
    const u = new URL(url);
    return (u.pathname === "/" || u.pathname === "") && !u.search && !ORDER_HASH_RE.test(u.hash);
  } catch {
    return false;
  }
}

export function isStorefrontSubpage(record) {
  try {
    const u = new URL(record?.sourceUrl || record?.raw?.catalogPage || "");
    return (
      /\/(?:store|products|cart|order|packages)(?:\/|$)/i.test(u.pathname) ||
      u.searchParams.has("gid") ||
      u.searchParams.has("rp") ||
      u.searchParams.get("cmd") === "cart"
    );
  } catch {
    return false;
  }
}

export function normalizePlanName(name) {
  return String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function inferredCurrency(record, quote = null) {
  if (quote?.currency) return quote.currency;
  const declared = String(record?.currency ?? "").trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(declared)) return declared;
  const text = String(record?.price ?? "");
  const iso = text.match(
    /(?<![A-Za-z])(USD|CNY|RMB|EUR|GBP|CAD|AUD|HKD|JPY|TWD|SGD|KRW|VND)(?![A-Za-z])/i
  );
  if (iso) return iso[1].toUpperCase() === "RMB" ? "CNY" : iso[1].toUpperCase();
  if (/NT\$/i.test(text)) return "TWD";
  if (/HK\$/i.test(text)) return "HKD";
  if (/CA\$|C\$/i.test(text)) return "CAD";
  if (/A\$/i.test(text)) return "AUD";
  if (/US\$|\$/.test(text)) return "USD";
  if (/[¥￥]|元/.test(text)) return "CNY";
  if (/€/.test(text)) return "EUR";
  if (/£/.test(text)) return "GBP";
  return "";
}

function isUnknownPeriod(quote) {
  return !quote?.period || quote.period === "周期未注明";
}

function normalizePeriodLabel(period) {
  const p = String(period ?? "").trim();
  if (!p || p === "周期未注明") return null;
  const h = p.match(/^(\d+)?\s*(?:小时|小時)$/);
  if (h) return `${h[1] || "1"}h`;
  const d = p.match(/^(\d+)?\s*(?:天|日)$/);
  if (d) return `${d[1] || "1"}d`;
  if (p === "双周" || p === "雙周") return "2w";
  const w = p.match(/^(\d+)?\s*(?:周|週)$/);
  if (w) return `${w[1] || "1"}w`;
  if (p === "月") return "1m";
  if (p === "季") return "3m";
  if (p === "半年") return "6m";
  if (p === "年") return "12m";
  if (p === "两年" || p === "兩年") return "24m";
  if (p === "三年") return "36m";
  const m = p.match(/^(\d+)\s*(?:个月|個月|月)$/);
  if (m) return `${m[1]}m`;
  return p.toLowerCase();
}

function extractRawCycleToken(record) {
  const raw = `${record?.price ?? ""} ${record?.raw?.billingCycle ?? ""}`.trim();
  if (!raw) return null;
  const customDays = raw.match(/(?:\/|\bper\s*|每)\s*(\d+)\s*(?:days?\b|d\b|天|日)/i);
  if (customDays) return `${Number(customDays[1])}d`;
  const customWeeks = raw.match(/(?:\/|\bper\s*|每)\s*(\d+)\s*(?:weeks?\b|wks?\b|w\b|周|週)/i);
  if (customWeeks) return `${Number(customWeeks[1])}w`;
  const customHours = raw.match(/(?:\/|\bper\s*|每)\s*(\d+)\s*(?:hours?\b|hrs?\b|h\b|小时|小時|时|時)/i);
  if (customHours) return `${Number(customHours[1])}h`;
  const customMonths = raw.match(/(?:\/|\bper\s*|每)\s*(\d+)\s*(?:months?\b|mos?\b|m\b|个月|個月|月)/i);
  if (customMonths) return `${Number(customMonths[1])}m`;
  if (/\bbi-?weekly\b|双周|雙周|每两周|每兩周/i.test(raw)) return "2w";
  if (/\bweekly\b|\bper\s+week\b|每周|每週|周付|週付|\/\s*(?:wk|week|w)\b|\/\s*(?:周|週)/i.test(raw)) {
    return "1w";
  }
  if (/\bdaily\b|\bper\s+day\b|每日|每天|日付|天付|\/\s*(?:day|d)\b|\/\s*(?:日|天)/i.test(raw)) {
    return "1d";
  }
  if (/\bhourly\b|\bper\s+hour\b|每小时|每小時|时付|時付|\/\s*(?:hr|hour|h)\b|\/\s*(?:小时|小時|时|時)/i.test(raw)) {
    return "1h";
  }
  if (/\btriennial\b|三年|3年/i.test(raw)) return "36m";
  if (/\bbiennial\b|两年|兩年|2年/i.test(raw)) return "24m";
  if (/\b(?:annual(?:ly)?|yearly)\b|\bper\s+year\b|每年|年付|年缴|年繳|\/\s*(?:yr|year)\b|\/\s*年/i.test(raw)) {
    return "12m";
  }
  if (/\bsemi-?annual(?:ly)?\b|半年/i.test(raw)) return "6m";
  if (/\bquarter(?:ly)?\b|每季|季付|季缴|季繳|\/\s*(?:qtr|quarter)\b|\/\s*季/i.test(raw)) {
    return "3m";
  }
  if (/\bmonthly\b|\bper\s+month\b|每月|月付|月缴|月繳|\/\s*(?:mo|month)\b|\/\s*月/i.test(raw)) {
    return "1m";
  }
  return null;
}

function effectiveCycle(record, quote) {
  if (quote && !isUnknownPeriod(quote)) {
    return Number.isFinite(quote.months) ? `${quote.months}m` : normalizePeriodLabel(quote.period);
  }
  return extractRawCycleToken(record);
}

export function samePriceAndCycle(a, b, { allowOneSidedCycle = false } = {}) {
  const qa = priceQuote(a);
  const qb = priceQuote(b);
  const amountA = qa ? qa.amount : a?.priceValue;
  const amountB = qb ? qb.amount : b?.priceValue;
  if (!Number.isFinite(amountA) || !Number.isFinite(amountB) || amountA <= 0 || amountB <= 0) {
    return false;
  }
  if (Math.abs(amountA - amountB) >= 1e-6) {
    return false;
  }
  if (inferredCurrency(a, qa) !== inferredCurrency(b, qb)) {
    return false;
  }
  const cycleA = effectiveCycle(a, qa);
  const cycleB = effectiveCycle(b, qb);
  if (cycleA && cycleB) {
    return cycleA === cycleB;
  }
  if (!cycleA && !cycleB) {
    if (qa && qb) return true;
    if (allowOneSidedCycle) return true;
    return (
      String(a.price ?? "").replace(/\s+/g, "").toLowerCase() ===
      String(b.price ?? "").replace(/\s+/g, "").toLowerCase()
    );
  }
  return Boolean(allowOneSidedCycle);
}

function explicitSubRegions(record) {
  if (!Array.isArray(record?.regions)) return [];
  const out = [];
  for (const entry of record.regions) {
    const s = String(entry ?? "").trim();
    if (!s || /多地区/.test(s)) continue;
    if (s.includes("·")) {
      const normalized = s.replace(/\s*·\s*/g, "·").replace(/\s+/g, " ").toLowerCase();
      if (normalized) out.push(normalized);
    }
  }
  return [...new Set(out)];
}

export function compatibleRegion(a, b) {
  const ra =
    String(a?.region ?? "").trim() ||
    (Array.isArray(a?.regions) && a.regions.length === 1
      ? String(a.regions[0]).split("·")[0].trim()
      : "");
  const rb =
    String(b?.region ?? "").trim() ||
    (Array.isArray(b?.regions) && b.regions.length === 1
      ? String(b.regions[0]).split("·")[0].trim()
      : "");
  if (ra && rb && !/多地区/.test(ra) && !/多地区/.test(rb) && ra !== rb) {
    return false;
  }
  const subA = explicitSubRegions(a);
  const subB = explicitSubRegions(b);
  if (subA.length > 0 && subB.length > 0 && !subA.some((item) => subB.includes(item))) {
    return false;
  }
  return true;
}

function extractStorageMedium(record) {
  const text = String(record?.hardware ?? "");
  if (!text) return null;
  const hasNvme = /\bnvme\b/i.test(text);
  const hasExplicitHdd = /\bhdd\b|机械硬盘|機械硬碟/i.test(text);
  const hasSsd = /\bssd\b|固态|固態/i.test(text);
  // SATA / SAS are bus interfaces, not necessarily spinning disks when paired with SSD/NVMe.
  if (hasExplicitHdd && (hasNvme || hasSsd)) return "hybrid";
  if (hasNvme) return "nvme";
  if (hasExplicitHdd) return "hdd";
  if (hasSsd) return "ssd";
  if (/\b(?:sata|sas)\b/i.test(text)) return "hdd";
  return null;
}

export function compatibleSpecs(a, b) {
  const sa = parseNumericSpecs(a);
  const sb = parseNumericSpecs(b);
  if (sa.cpuCores != null && sb.cpuCores != null && Math.abs(sa.cpuCores - sb.cpuCores) > 1e-6) {
    return false;
  }
  if (sa.memoryGb != null && sb.memoryGb != null && Math.abs(sa.memoryGb - sb.memoryGb) > 1e-3) {
    return false;
  }
  if (sa.diskGb != null && sb.diskGb != null && Math.abs(sa.diskGb - sb.diskGb) > 1e-3) {
    return false;
  }
  if (
    sa.bandwidthMbps != null &&
    sb.bandwidthMbps != null &&
    Math.abs(sa.bandwidthMbps - sb.bandwidthMbps) > 1e-3
  ) {
    return false;
  }
  if (
    sa.trafficGb != null &&
    sb.trafficGb != null &&
    Math.abs(sa.trafficGb - sb.trafficGb) > 1e-3
  ) {
    return false;
  }
  const medA = extractStorageMedium(a);
  const medB = extractStorageMedium(b);
  if (medA && medB && medA !== medB) {
    return false;
  }
  return true;
}

export function explicitVendorPid(record) {
  if (record?.raw?.pid != null && String(record.raw.pid).trim()) {
    return String(record.raw.pid).trim();
  }
  if (record?.raw?.productId != null && String(record.raw.productId).trim()) {
    return String(record.raw.productId).trim();
  }
  if (!record?.orderUrl) return null;
  try {
    const u = new URL(record.orderUrl);
    for (const key of ORDER_ID_PARAMS) {
      const val = u.searchParams.get(key);
      if (val && val.trim()) return val.trim();
    }
  } catch {
    return null;
  }
  return null;
}

export function hasConflictingVendorPid(a, b) {
  const pidA = explicitVendorPid(a);
  const pidB = explicitVendorPid(b);
  return Boolean(pidA && pidB && pidA !== pidB);
}

function classifyOrderIdentity(record) {
  const order = record?.orderUrl;
  if (!order) return null;
  try {
    const u = new URL(order);
    if (!["http:", "https:"].includes(u.protocol)) return null;
    const isQuickcart =
      u.searchParams.get("module") === "quickcart" && /^\d+$/.test(u.searchParams.get("id") || "");
    const hasHashOrder = ORDER_HASH_RE.test(u.hash);
    const hasSpecificPath = SPECIFIC_ORDER_URL_RE.test(order.split("#")[0]);
    if (!isQuickcart && !hasHashOrder && !hasSpecificPath) return null;

    const cleanPath = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
    u.searchParams.sort();
    const normalized = `${u.origin}${cleanPath}${u.search}${hasHashOrder ? u.hash : ""}`;
    const pageRaw = record?.sourceUrl || record?.raw?.catalogPage || "";
    if (pageRaw) {
      try {
        const pu = new URL(pageRaw);
        const pPath = pu.pathname.length > 1 ? pu.pathname.replace(/\/+$/, "") : pu.pathname;
        pu.searchParams.sort();
        if (`${pu.origin}${pPath}${pu.search}` === normalized) return null;
      } catch {
        // Ignore malformed page URL
      }
    }

    if (isQuickcart) {
      return { family: "quickcart", value: `${u.origin}|${u.searchParams.get("id")}`, normalized };
    }
    for (const key of ORDER_ID_PARAMS) {
      const val = u.searchParams.get(key);
      if (val && val.trim()) {
        return { family: "pid", value: val.trim(), normalized };
      }
    }
    const pricingId = u.searchParams.get("pricing_id")?.trim();
    if (pricingId) {
      const groupId = u.searchParams.get("group_id")?.trim() || "";
      return {
        family: "pricing",
        value: `${u.origin}${cleanPath.toLowerCase()}|g=${groupId}|p=${pricingId}`,
        normalized
      };
    }
    if (hasHashOrder) {
      return { family: "hash", value: `${u.origin}${cleanPath}${u.hash.toLowerCase()}`, normalized };
    }
    const rp = u.searchParams.get("rp");
    if (rp && SPECIFIC_SLUG_PATH_RE.test(rp)) {
      const cleanRp = rp.replace(/\/+$/, "").toLowerCase();
      return { family: "slug", value: `${u.origin}${cleanRp}`, normalized };
    }
    if (SPECIFIC_SLUG_PATH_RE.test(cleanPath)) {
      return { family: "slug", value: `${u.origin}${cleanPath.toLowerCase()}`, normalized };
    }
    return { family: "other", value: normalized, normalized };
  } catch {
    return null;
  }
}

export function hasConflictingOrderIdentity(a, b, { samePage = false } = {}) {
  if (hasConflictingVendorPid(a, b)) return true;
  const idA = classifyOrderIdentity(a);
  const idB = classifyOrderIdentity(b);
  if (!idA || !idB) return false;
  if (samePage) {
    return idA.normalized !== idB.normalized;
  }
  // Across root homepage vs subpage: allow cross-family mirrors (e.g. WHMCS cart.php?a=add&pid=1
  // vs /store/<group>/<slug>), but never merge two distinct identities within the same format family
  // (e.g. /store/us/basic-linux vs /store/us/basic-windows, quickcart id=59 vs id=60, #/buy/a vs #/buy/b).
  return idA.family === idB.family && idA.value !== idB.value;
}

export function subpageSupersedesRoot(rootRec, subRec) {
  return (
    isStorefrontSubpage(subRec) ||
    subRec.status === "unavailable" ||
    subRec.stockCount !== null ||
    Boolean(subRec.orderUrl) ||
    (!rootRec.orderUrl && rootRec.status === "unknown")
  );
}

export function isRootMirrorOfSubpage(rootRec, subRec) {
  if (!rootRec || !subRec) return false;
  const rootPage = rootRec.sourceUrl || rootRec.raw?.catalogPage || "";
  const subPage = subRec.sourceUrl || subRec.raw?.catalogPage || "";
  if (!isRootHomepageUrl(rootPage) || !subPage || isRootHomepageUrl(subPage)) return false;
  const rootName = normalizePlanName(rootRec.name);
  if (!rootName || rootName !== normalizePlanName(subRec.name)) return false;
  if (hasConflictingOrderIdentity(rootRec, subRec, { samePage: false })) return false;
  return (
    samePriceAndCycle(rootRec, subRec) &&
    compatibleRegion(rootRec, subRec) &&
    compatibleSpecs(rootRec, subRec)
  );
}

// Marketing homepages often mirror plans from discovered store subpages using
// alternate URL forms (e.g. cart.php?a=add&pid=1 vs /store/<group>/<slug>) or
// stale availability text. Collapse confirmed root-vs-subpage duplicates while
// preserving distinct PIDs/order identities, regions, billing cycles, specs, and root-only plans.
export function deduplicateRootHomepageRecords(records) {
  const rootRecords = [];
  const subByName = new Map();
  for (const record of records) {
    if (!record || record.diagnostic || ["blocked", "error"].includes(record.status)) continue;
    const pageUrl = record.sourceUrl || record.raw?.catalogPage || "";
    if (isRootHomepageUrl(pageUrl)) {
      rootRecords.push(record);
    } else {
      const key = normalizePlanName(record.name);
      if (!key) continue;
      const bucket = subByName.get(key);
      if (bucket) bucket.push(record);
      else subByName.set(key, [record]);
    }
  }
  if (!rootRecords.length || !subByName.size) return records;
  const dropIds = new Set();
  for (const rootRec of rootRecords) {
    const key = normalizePlanName(rootRec.name);
    if (!key) continue;
    const candidates = subByName.get(key);
    if (!candidates?.length) continue;
    const matches = candidates.filter((subRec) => isRootMirrorOfSubpage(rootRec, subRec));
    if (!matches.length) continue;
    if (matches.some((subRec) => subpageSupersedesRoot(rootRec, subRec))) {
      dropIds.add(rootRec.id);
    } else {
      for (const subRec of matches) dropIds.add(subRec.id);
    }
  }
  return dropIds.size ? records.filter((record) => !dropIds.has(record.id)) : records;
}

// Suppresses stale 7-day historical retention rows that duplicate an already
// accepted record for the same source (e.g. orderUrl appearing/disappearing on
// the same catalog page, or a previously dropped root homepage mirror).
export function isHistoricalPlanSuperseded(oldRow, acceptedCandidates) {
  if (!oldRow || !acceptedCandidates?.length) return false;
  const oldName = normalizePlanName(oldRow.name);
  if (!oldName) return false;
  const oldPageRaw = oldRow.sourceUrl || oldRow.raw?.catalogPage || "";
  const oldPageKey = oldPageRaw ? canonicalCatalogPageKey(oldPageRaw) : "";
  const oldIsRoot = isRootHomepageUrl(oldPageRaw);
  for (const accepted of acceptedCandidates) {
    if (!accepted || accepted.diagnostic || ["blocked", "error"].includes(accepted.status)) {
      continue;
    }
    if (normalizePlanName(accepted.name) !== oldName) continue;
    const accPageRaw = accepted.sourceUrl || accepted.raw?.catalogPage || "";
    const accPageKey = accPageRaw ? canonicalCatalogPageKey(accPageRaw) : "";
    const samePage = Boolean(oldPageKey && accPageKey && oldPageKey === accPageKey);
    const rootVsSub = oldIsRoot && Boolean(accPageRaw) && !isRootHomepageUrl(accPageRaw);
    if (!samePage && !rootVsSub) continue;
    if (hasConflictingOrderIdentity(oldRow, accepted, { samePage })) continue;
    if (
      samePriceAndCycle(oldRow, accepted, { allowOneSidedCycle: samePage }) &&
      compatibleRegion(oldRow, accepted) &&
      compatibleSpecs(oldRow, accepted)
    ) {
      return true;
    }
  }
  return false;
}
