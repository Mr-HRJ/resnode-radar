import { parseCatalogApi, parseJdidcApi, parseNodeMach, parseBlossomHostApi, parseHkcloudxOrder, parsePqsOrderform } from "./catalog-api.js";
import { parseMarketingCatalog } from "./marketing-catalogs.js";
import { parseAdditionalCatalog } from "./additional-catalogs.js";
import { parseDynamicCatalog } from "./dynamic-catalogs.js";
import { parseGreenCloudCatalog } from "./greencloud-catalog.js";
import { parseSixCloudsCatalog } from "./sixclouds-catalog.js";
import { parseVmissCatalog } from "./vmiss-catalog.js";
import { parseSpaConsole, SPA_CONSOLE_FORMATS } from "./spa-consoles.js";
import { parseVpsSiteCatalog, VPS_SITE_CATALOG_FORMATS } from "./vps-site-catalogs.js";
import { parseHostbillOnestep, parseShandunCatalog, parseMoonvmCatalog, parseHaloCloudCatalog } from "./billing-portal-catalogs.js";
import { pageLimitCatalogFormats, parsePageLimitCatalog } from "./page-limit-catalogs.js";
import { parse } from "node-html-parser";
import { transportErrorDetails } from "../transport/transport-errors.js";
import { monitorPanstarCatalog } from "./panstar-catalog.js";
import { monitorDmitCatalog } from "./dmit-catalog.js";
import { cleanPublicUrl, catalogUrlAllowed, canonicalCatalogPageKey, discoverCatalogLinks, parseCatalogPage } from "./catalog-pages.js";
import { deduplicateRootHomepageRecords } from "../plan-dedup.js";

export { deduplicateRootHomepageRecords };

// A bounded walk of published catalog links. Checkout, login and challenge pages
// are never submitted; a blocked read is a monitoring result, not empty stock.
export async function monitorPublicCatalog(source, helpers) {
  if (source.catalogFormat === "panstar") return monitorPanstarCatalog(source, helpers);
  if (source.catalogFormat === "dmit") return monitorDmitCatalog(source, helpers);
  const { fetchHtml, isAntiBotResult, baseRecord, blockedRecord, errorRecord, deadline = Infinity, now = Date.now } = helpers;
  const queue = [...new Set([source.url, ...(source.catalogUrls ?? [])])].map((url) => ({ url, label: "", depth: 0 }));
  const seen = new Set();
  const products = new Map();
  const attempts = [];
  const diagnostics = [];
  const maxPages = Math.max(1, Math.min(source.maxPages ?? 12, 32));
  const fallbackQueue = [...new Set(Array.isArray(source.fallbackUrls) ? source.fallbackUrls : [])]
    .slice(0, 4)
    .map((url) => ({ url, label: "", depth: 0, isFallback: true }));
  let lastResult = null;
  let timeBudgetReached = false;
  let pagesChecked = 0;
  let fallbackSucceeded = false;

  const visitPage = async (page) => {
    const pageKey = canonicalCatalogPageKey(page.url);
    if (seen.has(pageKey)) return 0;
    seen.add(pageKey);
    pagesChecked += 1;
    let result;
    try {
      if (!cleanPublicUrl(page.url) || !catalogUrlAllowed(page.url, source)) throw new Error("Catalog URL outside configured official hosts");
      result = await fetchHtml(source, page.url);
      lastResult = result;
      if (!catalogUrlAllowed(result.finalUrl, source)) throw new Error("Catalog redirected outside configured official hosts");
      seen.add(canonicalCatalogPageKey(result.finalUrl));
      const title = parse(result.html).querySelector("title")?.text.replace(/\s+/g, " ").trim().slice(0, 160) || null;
      const interstitialChallenge = !result.ok && isAntiBotResult?.(result);
      const access = result.headers?.["cf-mitigated"] === "challenge" || interstitialChallenge || /Just a moment|Attention Required.*Cloudflare|Security Check|安全验证/i.test(title || "") ? "challenge"
        : /Access Denied/i.test(title || "") ? "access-denied" : result.statusCode === 429 ? "rate-limited" : [401, 403].includes(result.statusCode) ? `http-${result.statusCode}` : null;
      const attempted = { url: page.url, finalUrl: result.finalUrl, httpStatus: result.statusCode, title };
      if (access) {
        attempts.push({ ...attempted, status: "blocked", reason: access });
        diagnostics.push(blockedRecord(source, result, `公开页面访问受限（HTTP ${result.statusCode}${title ? `，${title}` : ""}），库存无法确认`));
        return 0;
      }
      if (!result.ok) throw new Error(`公开目录返回 HTTP ${result.statusCode}`);
      const destination = new URL(result.finalUrl);
      if (/\/(?:login|signin|sign-in|clientarea)(?:\/|$|[?#])/i.test(`${destination.pathname}${destination.search}`)) {
        attempts.push({ ...attempted, status: "blocked", reason: "login-required" });
        diagnostics.push({ ...blockedRecord(source, result, "公开产品入口跳转到登录页，当前采集环境无法读取套餐；不能据此判断售罄。"), statusLabel: "需登录访问" });
        return 0;
      }
      const records = SPA_CONSOLE_FORMATS.includes(source.catalogFormat) ? parseSpaConsole(source, result, helpers)
        : VPS_SITE_CATALOG_FORMATS.includes(source.catalogFormat) ? parseVpsSiteCatalog(source, result, helpers)
        : pageLimitCatalogFormats.includes(source.catalogFormat) ? parsePageLimitCatalog(source, result, helpers)
        : source.catalogFormat === "hostbill-onestep" ? parseHostbillOnestep(source, result, helpers)
        : source.catalogFormat === "shandun" ? parseShandunCatalog(source, result, helpers)
        : source.catalogFormat === "moonvm" ? parseMoonvmCatalog(source, result, helpers)
        : source.catalogFormat === "halocloud" ? parseHaloCloudCatalog(source, result, helpers)
        : source.catalogFormat === "sixclouds" ? parseSixCloudsCatalog(source, result, helpers)
        : source.catalogFormat === "vmiss" ? parseVmissCatalog(source, result, helpers)
        : source.catalogFormat === "usvps24" ? parseUsvps24(source, result, helpers)
        : source.catalogFormat === "nodemach" ? parseNodeMach(source, result, helpers)
          : source.catalogFormat === "jdidc" ? parseJdidcApi(source, result, helpers)
            : source.catalogFormat === "blossomhost" ? parseBlossomHostApi(source, result, helpers)
              : source.catalogFormat === "hkcloudx" ? parseHkcloudxOrder(source, result, helpers)
                : source.catalogFormat === "pqs" ? parsePqsOrderform(source, result, helpers)
                  : ["miraigrid", "100tb"].includes(source.catalogFormat) ? parseCatalogApi(source, result, helpers)
              : source.catalogFormat === "greencloud" ? parseGreenCloudCatalog(source, result, helpers)
                : ["evoxt", "vps"].includes(source.catalogFormat) ? parseMarketingCatalog(source, result, helpers)
                  : ["zgovps", "berohost", "spartan", "nosla", "bwh"].includes(source.catalogFormat) ? parseAdditionalCatalog(source, result, helpers)
                    : ["neburst", "skyline"].includes(source.catalogFormat) ? parseDynamicCatalog(source, result, helpers)
                      : parseCatalogPage({ ...source, pageLabel: page.label }, result, helpers);
      attempts.push({ ...attempted, status: records.length ? "parsed" : "no-products", products: records.length });
      for (const record of records) products.set(record.id, record);
      if (page.depth < 2 && source.discover !== false) {
        queue.push(
          ...discoverCatalogLinks(result.html, result.finalUrl, source)
            .filter((link) => !seen.has(canonicalCatalogPageKey(link.url)))
            .map((link) => ({ ...link, depth: page.depth + 1 }))
        );
      }
      return records.length;
    } catch (error) {
      const transport = transportErrorDetails(error, page.url);
      attempts.push({ url: page.url, status: "error", message: transport.message, ...(transport.code ? { code: transport.code, hostname: transport.hostname } : {}) });
      diagnostics.push(errorRecord(source, error, { sourceUrl: page.url, finalUrl: result?.finalUrl ?? page.url, httpStatus: result?.statusCode ?? null }));
      if (source.signal?.aborted) { timeBudgetReached = true; }
      return 0;
    }
  };

  while (queue.length && pagesChecked < maxPages) {
    // A slow or flaky storefront must not delay the whole collection past its cadence.
    if (now() >= deadline || source.signal?.aborted) { timeBudgetReached = true; break; }
    await visitPage(queue.shift());
    if (timeBudgetReached) break;
  }

  // Official mirror failover when primary catalog host is blocked/errored and yielded 0 products.
  if (products.size === 0 && fallbackQueue.length && !timeBudgetReached && !source.signal?.aborted) {
    for (const fallbackPage of fallbackQueue) {
      if (now() >= deadline || source.signal?.aborted) { timeBudgetReached = true; break; }
      const parsedCount = await visitPage(fallbackPage);
      if (parsedCount > 0) {
        diagnostics.length = 0;
        fallbackSucceeded = true;
        break;
      }
      if (timeBudgetReached) break;
    }
  }
  if (timeBudgetReached && !diagnostics.length) {
    diagnostics.push(errorRecord(source, new Error("Source time budget exceeded; catalog coverage is incomplete")));
  }
  const coverage = { pagesChecked, pageLimitReached: pagesChecked >= maxPages && queue.some((page) => !seen.has(canonicalCatalogPageKey(page.url))), ...(timeBudgetReached ? { timeBudgetReached } : {}), attempts };
  const records = deduplicateRootHomepageRecords([...products.values()]);
  // Keep partial failures visible alongside the successfully parsed plans.
  if (diagnostics.length) records.push({ ...diagnostics[0], id: `${source.id}:diagnostic`, diagnostic: true, raw: coverage });
  if (!records.length) {
    records.push(baseRecord(source, lastResult, {
      id: `${source.id}:diagnostic`, diagnostic: true, name: `${source.provider} 采集状态`,
      status: "unknown", statusLabel: "未解析到套餐", price: null, priceValue: null,
      hardware: null, bandwidth: null, stockCount: null, orderUrl: null,
      evidence: source.accessNote || "公开页面未返回可解析的 VPS 套餐；可能需要登录或动态加载，不能据此判断库存。", raw: coverage
    }));
  }
  return records.map((record) => ({
    ...record,
    ...(fallbackSucceeded && !record.diagnostic
      ? { raw: { ...(record.raw && typeof record.raw === "object" ? record.raw : {}), attempts } }
      : {}),
    collection: { pagesChecked: coverage.pagesChecked, pageLimitReached: coverage.pageLimitReached, ...(timeBudgetReached ? { timeBudgetReached } : {}), failedPages: diagnostics.length, ...(source.coverageNote ? { scopeNote: source.coverageNote } : {}) }
  }));
}

export function parseUsvps24(source, result, { baseRecord }) {
  const root = parse(result.html);
  const value = root.querySelector("[data-page]")?.getAttribute("data-page");
  if (!value) throw new Error("USVPS24 public Inertia payload missing");
  const plans = JSON.parse(value).props?.plans;
  if (!Array.isArray(plans)) throw new Error("USVPS24 public plans missing");
  return plans.map((plan) => {
    if (!plan.name || typeof plan.available !== "boolean" || !Number.isFinite(plan.price) || !/^[A-Z]{3}$/.test(plan.currency)) throw new Error("USVPS24 plan schema changed");
    const specs = plan.specs ?? {};
    const count = Number.isInteger(plan.stock) && plan.stock >= 0 ? plan.stock : null;
    const restricted = plan.eligible === false || plan.coming_soon || plan.is_preorder;
    const status = !plan.available || count === 0 ? "unavailable" : restricted ? "unknown" : "available";
    return baseRecord(source, result, {
      id: `${source.id}:plan:${plan.id}`, name: plan.name,
      category: /家宽|家寬|住宅|商宽|商寬|商业宽带|residential|\b(?:AT&T|Frontier|Verizon|Spectrum|Comcast)\b/i.test(`${plan.name} ${specs.ip_type} ${specs.line_badge || ""}`) ? "home" : "vps",
      region: "美国", route: specs.line_badge || specs.ip_type || null,
      hardware: [specs.cpu && `${specs.cpu} vCPU`, specs.ram_mb && `${specs.ram_mb} MB RAM`, specs.disk_gb && `${specs.disk_gb} GB SSD`].filter(Boolean).join(" / "),
      bandwidth: [specs.bandwidth_mbps && `${specs.bandwidth_mbps} Mbps`, specs.traffic_gb && `${specs.traffic_gb} GB`, specs.ip_count && `${specs.ip_count} IPv4`].filter(Boolean).join(" / "),
      price: `${plan.currency} ${plan.price}/月`, priceValue: plan.price,
      status, statusLabel: status === "available" ? (count === null ? "官方标注可用" : `库存 ${count}`) : status === "unavailable" ? "不可订购" : "需确认购买资格",
      stockCount: count, orderUrl: source.url,
      note: restricted ? "页面标注邀请制、预售或资格限制；请向官方确认。" : "官方公开套餐数据",
      evidence: `Official page structured plans; available=${plan.available}; eligible=${plan.eligible}; stock=${count ?? "not stated"}`,
      raw: { productId: plan.id, eligible: plan.eligible, unavailableReason: plan.unavailable_reason }
    });
  });
}
