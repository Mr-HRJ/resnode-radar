import { createHash } from "node:crypto";
import { parse } from "node-html-parser";
import {
  NON_RESIDENTIAL_NEGATION_SOURCE,
  explicitCityLabelForCountry,
  extractRouteClausesFromText,
  hasExplicitNonNativeIp,
  hasExplicitNonResidential,
  hasExplicitUnoptimizedReturn,
  stripCpuCodenames,
  stripLocaleUrlNoise
} from "@resnode-radar/contracts";

const NON_RESIDENTIAL_STRIP_RE = new RegExp(NON_RESIDENTIAL_NEGATION_SOURCE, "gi");
const EXPLICIT_CARD_LOCATION_RE =
  /(?:datacenter|data\s*center|server\s*location|location|机房|機房|数据中心|數據中心|位置|地区|地區|节点|節點)\s*[:：]\s*([^\n/|;；]+)/i;

const pricePattern = /(?:US\$|CA\$|C\$|HK\$|NT\$|A\$|[¥￥$€£]|\b(?:USD|CNY|CAD|EUR|GBP|HKD|RMB)\b)\s*[0-9][0-9,.]*|[0-9][0-9,.]*\s*(?:€|£|元|USD\b|CNY\b|CAD\b|EUR\b|GBP\b|HKD\b)/i;
const specsPattern = /\b(?:vCPUs?|vCores?|CPUs?|Cores?|RAM|Memory|Storage|DDR[345]|KVM|VDS|VPS|NVMe|SSD|HDD)\b|\b\d+\s*H\s*\d+\s*G\b|\d\s*(?:GB|MB|TB|G)[\s/]|内存|記憶體|系统盘|云服务器|雲伺服器|虚拟服务器/i;
const excludedPattern = /独立服务器|獨立伺服器|独服|獨服|裸金属|bare\s*metal|dedicated\s*server|\b(?:[A-Z]{3}\.Forge\.[A-Za-z0-9]+|bms\.[a-z0-9]+)\b|域名注册|域名註冊|domain\s*registration|reseller\s*hosting|shared\s*hosting|cpanel\s*hosting|SSL\s*certificates/i;
const nonProductNamePattern = /^(?:Additional Services|Simple pricing|Popular Plans|Configuration|VPS Plans & Pricing)$/i;
const hardwarePattern = /\d+\s*(?:[x×*]\s*)?(?:vCPUs?|vCores?|CPUs?|Cores?\b|核)|\b\d+\s*H\s*\d+\s*G\b|(?:CPU|内存|RAM|Memory)\s*[:：]?\s*\d+|\d+\s*(?:GB|MB|G)\s*(?:RAM|Memory|DDR|内存)|\d+\s*(?:GB|MB)\s+(?:Memory|内存)/i;
const orderPattern = /订购|訂購|购买|購買|立即开通|部署|選購|Order|Buy|Purchase|Deploy|Configure|Get started/i;
const cardSelector = ".package, .product, .product-card, .card-product, .fh-product-card, .pricing-card, .pricing-box, .pricing-plan, .plan, .plan-card, .price-box, #products .card, [data-product-id], [itemtype*='Product']";
const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const orderRouteHash = /^#\/(?:buy|order|configure)\/[a-z0-9_-]+\/?$/i;

export function cleanPublicUrl(href, base, { preserveOrderRoute = false } = {}) {
  if (!href || (href.startsWith("#") && !(preserveOrderRoute && orderRouteHash.test(href)))) return null;
  try {
    const url = new URL(href, base);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || !url.hostname.includes(".") || /^[\d.]+$/.test(url.hostname) || /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname)) return null;
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:aff.*|ref.*|utm_.*|vcd|coupon|promocode)$/i.test(key)) url.searchParams.delete(key);
    }
    if (!(preserveOrderRoute && orderRouteHash.test(url.hash))) url.hash = "";
    return url.href;
  } catch { return null; }
}

export function catalogUrlAllowed(url, source) {
  const target = new URL(url);
  const original = new URL(source.url);
  if (original.protocol === "https:" && target.protocol !== "https:") return false;
  const baseHost = original.hostname.replace(/^(?:www|my|billing|store|client|clients|portal|app|console|account|buy|cloud)\./, "");
  return target.hostname === baseHost || target.hostname.endsWith(`.${baseHost}`) || (source.allowedOrigins ?? []).includes(target.origin);
}

function documentBaseUrl(root, pageUrl, source) {
  const href = root.querySelector("base[href]")?.getAttribute("href");
  const base = cleanPublicUrl(href, pageUrl);
  return base && catalogUrlAllowed(base, source) ? base : pageUrl;
}

function isCatalogLink(url, label) {
  const u = new URL(url);
  const route = u.searchParams.get("rp") || u.pathname;
  // WHMCS add-ons belong to an existing service and require a customer login.
  // They are not VPS catalog groups, even though they also use the gid key.
  if (/^(?:addons|renewals)$/i.test(u.searchParams.get("gid") || "")) return false;
  // Restock subscriptions require a customer login and are not product catalogs.
  if (u.searchParams.get("m") === "product_restock_notifier") return false;
  if (/\/(?:checkout|order\/(?:config|checkout))(?:\/|$)/i.test(u.pathname) || /^(?:confproduct|checkout|view)$/i.test(u.searchParams.get("a") || "")) return false;
  if (["language", "language_iso", "currency"].some((key) => u.searchParams.has(key))) return false;
  if (excludedPattern.test(`${route} ${label}`) || /(?:blog|news|knowledgebase|announcements|login|register|signup|terms|privacy|affiliate|logout|cart\.php\?a=add)/i.test(url) || u.searchParams.get("a") === "add" || u.searchParams.has("pid")) return false;
  if (u.searchParams.has("gid") || u.searchParams.get("cmd") === "cart") return true;
  if (/\?\/cart\//i.test(url)) return true;
  if (/\/store(?:\/|$)/i.test(route)) return route.split(/\/store\/?/i)[1].split("/").filter(Boolean).length <= 1;
  return /(?:vps|vds|kvm|pricing|cloud-server|virtual-server|products|plans|server\/vps)/i.test(route);
}

export function canonicalCatalogPageKey(url) {
  try {
    const u = new URL(url);
    const rp = u.searchParams.get("rp");
    if (
      rp &&
      /^\/store(?:\/|$)/i.test(rp) &&
      [...u.searchParams.keys()].length === 1 &&
      /^\/(?:index\.php)?$/i.test(u.pathname)
    ) {
      const cleanRp = rp.replace(/\/+$/, "") || "/store";
      return `${u.origin}${cleanRp}`;
    }
    const cleanPath = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
    return `${u.origin}${cleanPath}${u.search}`;
  } catch {
    return url;
  }
}

export function catalogRequestUrl(href, source) {
  if (source.catalogRoute !== "whmcs-query") return href;
  const url = new URL(href);
  const route = url.searchParams.get("rp") || url.pathname.replace(/^\/index\.php\//, "/");
  if (!/^\/store(?:\/|$)/.test(route)) return href;
  // Keep this form through redirects as well as discovered links: WHMCS's
  // group index may redirect back to the less compatible pretty route.
  url.pathname = "/index.php";
  url.searchParams.set("rp", route);
  return url.href;
}

export function discoverCatalogLinks(html, base, source) {
  const root = parse(html);
  const documentBase = documentBaseUrl(root, base, source);
  const links = new Map();
  for (const anchor of root.querySelectorAll("a[href]")) {
    let href = cleanPublicUrl(anchor.getAttribute("href"), documentBase);
    const label = clean(anchor.text);
    if (!href || !catalogUrlAllowed(href, source) || !isCatalogLink(href, label)) continue;
    if ((source.excludePaths ?? []).some((path) => href.toLowerCase().includes(path.toLowerCase()))) continue;
    href = catalogRequestUrl(href, source);
    const key = canonicalCatalogPageKey(href);
    const score = /vps|vds|kvm|cn2|9929|云服务器|雲伺服器|家宽|住宅/i.test(`${href} ${label}`) ? 2 : 1;
    const existing = links.get(key);
    const preferCleanPath = existing && existing.url.includes("?rp=") && !href.includes("?rp=");
    if (!existing || score > existing.score || preferCleanPath) {
      links.set(key, { url: href, label, score });
    }
  }
  return [...links.values()].sort((a, b) => b.score - a.score);
}

function textLines(node) {
  const copy = parse(node.toString());
  copy.querySelectorAll("script, style, noscript, template").forEach((n) => n.remove());
  return copy.structuredText.replace(/\u00a0/g, " ").split(/\n|\r/).map(clean).filter(Boolean);
}

function regionFrom(rawValue) {
  const value = stripLocaleUrlNoise(stripCpuCodenames(rawValue));
  if (!value) return null;
  const options = [
    ["香港", /香港|Hong[- ]?Kong|\bHKG\d*\b|\bHK\b|\b(?:HKT|PCCW-HKT|HKBN|HGC|i-?Cable|WTT|CMHK)\b/i],
    ["台湾", /台湾|台灣|臺灣|台北|臺北|彰化|苗栗|台中|高雄|Taipei|Taiwan|Changhua|Miaoli|Taichung|\bTPE\d*\b|\bTW\b|\bTWG\d*\b|\bTWPX\b|\bHiNet\b|\bSeedNet\b|\bAPOL\b|\bKbro\b/i],
    ["日本", /日本|东京|東京|大阪|Tokyo|Osaka|Japan|\bJPN\d*\b|\bJP\b|\bTYO\d*\b|\bNRT\d*\b|\bKIX\d*\b|\bOSA\d*\b/i],
    ["新加坡", /新加坡|Singapore|\bSIN\b|\bSGP\b|\bSG\b/i],
    ["美国", /美国|美國|洛杉矶|洛杉磯|圣何塞|聖荷西|西雅图|西雅圖|达拉斯|達拉斯|凤凰城|鳳凰城|纽约|紐約|芝加哥|硅谷|迈阿密|拉斯维加斯|阿什本|盐湖城|堪萨斯|夏威夷|加州|美西|美东|Los[- ]?Angeles|San[- ]?Jose|Seattle|Dallas|Phoenix|New[- ]?York|Las[- ]?Vegas|United[- ]?States|New[- ]?Jersey|Manassas|Miami|Ashburn|Irvine|Odessa|Hawaii|Washington,?\s+D\.?C\.?|\bUSA?\b|\b(?:LV|MIA|NY)\s+(?:RYZEN\s+)?KVM\b|\bLAX\d*\b|\bSJC\d*\b|\bWDC\b|(?:^|[\s/\-_])LA(?:$|[\s/\-_0-9])/i],
    ["瑞士", /Switzerland|Zurich|Geneva|瑞士|苏黎世|\bZRH\b|\bCH\s+(?:RYZEN\s+)?KVM\b/i],
    ["英国", /英国|英國|伦敦|倫敦|考文垂|纽卡斯尔|曼彻斯特|London|Coventry|Newcastle|Manchester|Britain|England|United[- ]?Kingdom|\bUK\b|\bLON\d*\b|\bLHR\d*\b|[?&]region=gb\b|^GB$/i],
    ["德国", /德国|德國|法兰克福|法蘭克福|柏林|纽伦堡|Germany|Frankfurt|Berlin|Nuremberg|\bDE\b|\bFRA\d*\b/i],
    ["荷兰", /荷兰|荷蘭|阿姆斯特丹|Netherlands|Amsterdam|\bAMS\d*\b/i],
    ["韩国", /韩国|韓國|首尔|首爾|Korea|Seoul|\bICN\d*\b/i],
    ["加拿大", /加拿大|多伦多|温哥华|蒙特利尔|Canada|Toronto|Vancouver|Montreal|\bYYZ\d*\b|\bBeanfield\b|\bCA\s+Cloud\b/i],
    ["澳大利亚", /Australia|Sydney|Melbourne|澳大利亚|澳大利亞|澳洲|悉尼|墨尔本/i],
    ["土耳其", /Turkey|Türkiye|Istanbul|土耳其|伊斯坦布尔/i],
    ["法国", /France|Paris|法国|法國|巴黎/i],
    ["保加利亚", /Bulgaria|Sofia|保加利亚|索非亚/i],
    ["越南", /Vietnam|Hanoi|越南|河内|胡志明/i],
    ["意大利", /Italy|Milan|Rome|意大利|米兰|罗马/i],
    ["新西兰", /New[- ]?Zealand|Auckland|新西兰|奥克兰/i],
    ["菲律宾", /Philippines|Manila|菲律宾|马尼拉/i],
    ["西班牙", /Spain|Madrid|西班牙|马德里/i],
    ["印度尼西亚", /Indonesia|Jakarta|印度尼西亚|印尼|雅加达/i],
    ["南非", /South[- ]?Africa|Johannesburg|南非|约翰内斯堡/i],
    ["阿联酋", /United[- ]?Arab[- ]?Emirates|Dubai|阿联酋|迪拜/i],
    ["巴西", /Brazil|Sao[- ]?Paulo|巴西|圣保罗/i],
    ["马来西亚", /Malaysia|Kuala[- ]?Lumpur|马来西亚|吉隆坡/i],
    ["泰国", /Thailand|Bangkok|泰国|泰國|曼谷/i]
  ];
  const matches = options.filter(([, pattern]) => pattern.test(value)).map(([name]) => name);
  return matches.length === 1 ? matches[0] : matches.length > 1 ? "多地区（下单选择）" : null;
}

function classifyCatalogCardCategory(name, cardSpecsText) {
  const raw = `${name} ${cardSpecsText}`;
  if (/\b(?:Dual\s+Xeon|Mac\s*mini|[A-Z]{3}\.Forge\.[A-Za-z0-9]+|bms\.[a-z0-9]+)\b|独立服务器|獨立伺服器|独服|獨服|物理机|裸金属|bare\s*metal|dedicated\s*server/i.test(raw)) {
    return "vps";
  }
  const cleaned = raw
    .replace(/[（(][^）)]*(?:可更换|可选|支持更换|付费更换|加购|升级)[^）)]*(?:双\s*ISP|雙\s*ISP|Dual[-\s]*ISP|家宽|家寬|住宅)[^）)]*[）)]/gi, " ")
    .replace(/(?:可更换|可选|支持更换|付费更换|加购)\s*(?:双\s*ISP|雙\s*ISP|Dual[-\s]*ISP|家宽|家寬|住宅)/gi, " ")
    .replace(NON_RESIDENTIAL_STRIP_RE, " ");
  const hasDualIsp = /双\s*ISP|雙\s*ISP|(?:^|[^a-z])(?:dual|duo)[-_ ]*isp(?:$|[^a-z])/i.test(cleaned);
  const hasLocalIsp = /(?:^|[^a-z])(?:HKT|PCCW-HKT|HKBN|HGC|i-?Cable|WTT|CMHK|HiNet|SeedNet|APOL|Kbro|So-?Net|KDDI|AsahiNet|BIGLOBE|Docomo|Telus|StarHub|AT\s*&\s*T|Verizon|Frontier|Spectrum|Comcast|Xfinity|Cox|RCN|VNPT|Viettel)(?:$|[^a-z])/i.test(cleaned);
  if (/(?:^|[^a-z])(?:Cogent|GTT)(?:$|[^a-z])/i.test(cleaned) && !hasDualIsp && !hasLocalIsp) {
    return "vps";
  }
  return hasDualIsp || hasLocalIsp || /住宅|家宽|家寬|商宽|商寬|商业宽带|residential|\b(?:HKT|HKBN|HGC)-HOME\b/i.test(cleaned)
    ? "home"
    : "vps";
}

function orderLinks(node, base) {
  return node.querySelectorAll("a[href]").map((a) => ({ node: a, url: cleanPublicUrl(a.getAttribute("href"), base, { preserveOrderRoute: true }), label: clean(a.text) })).filter((a) => a.url && (orderPattern.test(a.label) || /(?:cart\.php.*(?:pid=|a=add)|\/(?:store|products)\/[^/]+\/[^/]+)/i.test(a.url)));
}

function candidates(root, base) {
  const semantic = root.querySelectorAll(cardSelector);
  const nodes = new Set(semantic);
  for (const row of root.querySelectorAll("tr")) {
    if (row.querySelectorAll("td").length >= 3 && pricePattern.test(clean(row.text)) && specsPattern.test(clean(row.text))) nodes.add(row);
  }
  for (const order of orderLinks(root, base)) {
    let node = order.node.parentNode;
    for (let depth = 0; node && depth < 7; depth++, node = node.parentNode) {
      if (["BODY", "HTML"].includes(node.tagName)) break;
      const value = clean(node.text);
      if (value.length > 3500) break;
      if (pricePattern.test(value) && specsPattern.test(value) && orderLinks(node, base).length <= 2) { nodes.add(node); break; }
    }
  }
  // Sold-out cards often omit their order anchor. Start from the visible plan
  // title as well, so an absent button cannot silently remove empty inventory.
  for (const heading of root.querySelectorAll("h2, h3, h4, h5, .product-name, .plan-name, .package-title")) {
    if (!clean(heading.text) || pricePattern.test(clean(heading.text))) continue;
    let node = heading.parentNode;
    for (let depth = 0; node && depth < 5; depth++, node = node.parentNode) {
      if (["BODY", "HTML"].includes(node.tagName) || clean(node.text).length > 1800) break;
      if (pricePattern.test(clean(node.text)) && specsPattern.test(clean(node.text))) { nodes.add(node); break; }
    }
  }
  const contains = (node, other) => {
    for (let parent = other.parentNode; parent; parent = parent.parentNode) if (parent === node) return true;
    return false;
  };
  const leaves = semantic.filter((node) => !semantic.some((other) => other !== node && contains(node, other)));
  const remaining = [...nodes].filter((node) => leaves.includes(node) || !leaves.some((other) => contains(other, node)));
  return remaining.filter((node) => leaves.includes(node) || !remaining.some((other) => other !== node && contains(node, other) && specsPattern.test(clean(other.text)) && pricePattern.test(clean(other.text))));
}

function parseLocalizedAmount(numeric) {
  if (!numeric) return NaN;
  // US/English thousands grouping: 1,234 or 1,234,567 or 1,234.56
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(numeric)) {
    return Number(numeric.replace(/,/g, ""));
  }
  // European thousands grouping with decimal comma or multi-dot grouping: 1.234,56 or 1.234.567
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(numeric)) {
    if (numeric.includes(",") || (numeric.match(/\./g)?.length ?? 0) >= 2) {
      return Number(numeric.replace(/\./g, "").replace(",", "."));
    }
  }
  // Plain European decimal comma: 2,20 or 1234,56
  if (/^\d+,\d{1,2}$/.test(numeric)) {
    return Number(numeric.replace(",", "."));
  }
  // Mixed separators fallback: treat rightmost separator as decimal
  if (numeric.includes(".") && numeric.includes(",")) {
    if (numeric.lastIndexOf(",") > numeric.lastIndexOf(".")) {
      return Number(numeric.replace(/\./g, "").replace(",", "."));
    }
    return Number(numeric.replace(/,/g, ""));
  }
  return Number(numeric.replace(/,/g, ""));
}

export function parseCatalogPage(source, result, helpers) {
  const { baseRecord } = helpers;
  const root = parse(result.html);
  root.querySelectorAll("script, style, noscript, template, del, s, .old-price, .price-old, .price-discount, .section-product-card, .faq, .faqs, .seo-faq, #faq, #faqs, [itemtype$='/FAQPage'], [itemtype$='/Question']").forEach((n) => n.remove());
  const pageTitle = clean(root.querySelector("h1")?.text || root.querySelector("title")?.text);
  const base = result.finalUrl || source.url;
  if ((source.excludePaths ?? []).some((path) => base.toLowerCase().includes(path.toLowerCase()))) return [];
  const documentBase = documentBaseUrl(root, base, source);
  const records = [];
  for (const node of candidates(root, documentBase)) {
    const lines = textLines(node);
    const value = clean(lines.join(" "));
    const configurable = source.configurableFamilies === true && /\b(?:VPS|VDS|KVM)\b/i.test(value) && /配置自由选择|自选配置|自選配置|configurable/i.test(value);
    if ((!hardwarePattern.test(value) && !configurable) || value.length > 4000) continue;
    const nameNode = [source.nameSelector, ".package-title", ".product-title", ".product-name", ".plan-name", ".aether-plan-title", "[id^='product'][id$='-name']", "[itemprop='name']", "h2", "h3", "h4", "h5"].filter(Boolean).map((selector) => node.querySelector(selector)).find((n) => n && !pricePattern.test(clean(n.text)) && !/^\d+(\.\d+)?$/.test(clean(n.text)));
    let name = clean(nameNode?.text || node.querySelector("td")?.text || lines.find((line) => !/^(?:[+-]?\d+\s*(?:可用|Available)|Sold Out|缺货中)/i.test(line)));
    name = name.replace(/^(?:Sold Out|缺货中)\s*/i, "").replace(/\s*[+-]?\d+\s*(?:Available|可用)\s*$/i, "").trim();
    if (!name || name.length > 140 || nonProductNamePattern.test(name) || /[?？]$/.test(name) || pricePattern.test(name) || /^(?:News|place new order|choose your plan|全方位解决方案|购买产品|ESTIMATE|Order Summary)/i.test(name) || excludedPattern.test(name) || (excludedPattern.test(`${pageTitle} ${source.pageLabel || ""}`) && !/\b(?:VPS|VDS|KVM)\b/i.test(name))) continue;
    const priceNode = [source.priceSelector, ".price-ammount", ".price-amount", ".price-cls", ".price", ".package-price", ".product-price", ".pricing-price"].filter(Boolean).map((selector) => node.querySelector(selector)).find(Boolean);
    const priceContainer = [source.priceSelector, ".package-price", ".product-pricing", ".product-price", ".pricing-price", ".price-box", "[id^='product'][id$='-price']"].filter(Boolean).map((selector) => node.querySelector(selector)).find(Boolean) || priceNode;
    const priceText = clean(`${source.priceSelector && source.currency ? `${source.currency} ` : ""}${priceNode?.text ?? ""}`);
    const priceMatch = (pricePattern.test(priceText) ? priceText : value).match(pricePattern);
    if (!priceMatch) continue;
    const numeric = priceMatch[0].match(/[0-9][0-9,.]*/)?.[0] ?? "";
    const amount = parseLocalizedAmount(numeric);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const priceContainerText = clean(priceContainer?.text ?? "");
    const priceMatchIdx = value.indexOf(priceMatch[0]);
    const beforePrice = priceMatchIdx >= 0 ? value.slice(Math.max(0, priceMatchIdx - 24), priceMatchIdx) : "";
    const startingFrom =
      /(?:starting\s+(?:from|at)|(?:^|\s)from(?=\s*(?:US\$|CA\$|C\$|HK\$|NT\$|A\$|[¥￥$€£]|\d|\b(?:USD|CNY|CAD|EUR|GBP|HKD|RMB)\b))|从开始|起步价?|起价|(?:\d|元|\/\s*(?:月|年|季))\s*起(?:\s|$))/i.test(priceContainerText) ||
      /(?:starting\s+(?:from|at)|(?:^|\s)from|从开始|起步价?|起价)\s*$/i.test(beforePrice);
    const cycleNode = clean(node.querySelector(source.cycleSelector || ".price-cycle, .cycle, .billing-cycle, .price-period, .text-small.text-muted")?.text);
    const priceNote = source.priceNoteSelector ? clean(node.querySelector(source.priceNoteSelector)?.text) : "";
    const nearPrice = value.slice(value.indexOf(priceMatch[0]), value.indexOf(priceMatch[0]) + priceMatch[0].length + 55);
    const period = cycleNode || (nearPrice.match(/(?:\/\s*(?:mo(?:nth)?|yr|year|月|年|季|小时|hour)|per\s+(?:month|year|hour)|monthly|quarterly|annually|yearly|每月|每年|每季|月付|月缴|月繳|年付|年缴|季付)/i)?.[0] ?? "");
    const orders = orderLinks(node, documentBase);
    const order = orders.find((a) => !a.node.hasAttribute("disabled") && a.node.getAttribute("aria-disabled") !== "true" && !a.node.classList.contains("disabled"));
    const stockQtyRe = /(?:库存|庫存)\s*[:：]?\s*([+-]?\d+)|(?<![\d.])([+-]?\d+)\s*(?:可用|Available\b|in stock\b)/i;
    const qtyNodeMatch = node
      .querySelectorAll(".qty, .package-qty, .stock")
      .map((el) => clean(el.text).match(stockQtyRe))
      .find(Boolean);
    const lineStockMatch = qtyNodeMatch || lines.map((line) => line.match(stockQtyRe)).find(Boolean);
    const soldOut = /Sold Out|Out of Stock|售罄|已售完|缺货|無庫存|无库存/i.test(value);
    let parsedStock = lineStockMatch ? Number(lineStockMatch[1] ?? lineStockMatch[2]) : null;
    if (parsedStock === null) {
      for (let i = 0; i < lines.length - 1; i += 1) {
        const cur = lines[i];
        const next = lines[i + 1];
        if (/(?:库存|庫存)(?:数量|數量|余量|餘量)?\s*[:：]?$/i.test(cur)) {
          const m = next.match(/^([+-]?\d+)(?:\s*(?:可用|台|件|个|個))?$/i);
          if (m) {
            parsedStock = Number(m[1]);
            break;
          }
        }
        if (/^(?:可用|Available\b|in stock\b)$/i.test(next)) {
          const m = cur.match(/^([+-]?\d+)$/);
          if (m) {
            parsedStock = Number(m[1]);
            break;
          }
        }
      }
    }
    const negativeStockSentinel = parsedStock !== null && parsedStock < 0;
    const count = negativeStockSentinel ? null : soldOut ? 0 : parsedStock;
    const specificOrder = !source.sharedOrderEntry && order && /(?:pid=|product_id=|plan_id=|\/(?:store|products|cart)\/[^/]+\/[^/?#]+|\/order\/[^/?#]+|\/configure\/[^/?#]+)/i.test(order.url.split("#")[0]);
    if (configurable && !specificOrder) continue;
    const isRootHomepageTeaser =
      source.discover !== false &&
      !specificOrder &&
      !soldOut &&
      !negativeStockSentinel &&
      count === null &&
      (() => {
        try {
          const basePath = new URL(base).pathname;
          const ordPath = order?.url ? new URL(order.url).pathname.replace(/\/+$/, "") : "";
          return basePath === "/" && (ordPath === "/store" || ordPath === "/cart");
        } catch {
          return false;
        }
      })();
    if (isRootHomepageTeaser) continue;
    const status = negativeStockSentinel ? "unknown" : soldOut || count === 0 ? "unavailable" : (count > 0 || specificOrder) ? "available" : "unknown";
    const features = node.querySelectorAll("li, .package-features div, .product-features div").map((n) => clean(n.text)).filter((x) => specsPattern.test(x) || /流量|带宽|頻寬|\b(?:transfer|traffic|bandwidth|IPv[46]|Gbps|Mbps)\b/i.test(x));
    const cellFeatures = node.tagName === "TR" ? node.querySelectorAll("td").slice(1).map((n) => clean(n.text)).filter((x) => specsPattern.test(x) || /Gbps|Mbps|IPv[46]/i.test(x)) : [];
    const specs = [...new Set([...features, ...cellFeatures, ...lines.filter((x) => specsPattern.test(x) || /Gbps|Mbps|流量|带宽/i.test(x))])].filter((x) => x.length < 180);
    const hardware = specs.filter((x) => /v?CPUs?|vCores?|Cores?\b|RAM|Memory|DDR|SSD|NVMe|HDD|Storage|内存|記憶體|硬盘|系统盘|磁碟|核心|\b\d+\s*H\s*\d+\s*G\b/i.test(x)).slice(0,5).join(" / ");
    const bandwidth = specs.filter((x) => /流量|带宽|頻寬|transfer|traffic|bandwidth|IPv[46]|Gbps|Mbps/i.test(x)).slice(0,3).join(" / ");
    const bodyValue = clean(lines.filter((line) => line !== name).join(" "));
    const bodyRoutes = extractRouteClausesFromText(bodyValue);
    const bodyBlocksTitle =
      hasExplicitUnoptimizedReturn(bodyValue) ||
      hasExplicitNonResidential(bodyValue) ||
      hasExplicitNonNativeIp(bodyValue);
    const titleRoutes = bodyBlocksTitle ? "" : extractRouteClausesFromText(name);
    const routes = [...new Set([bodyRoutes, titleRoutes].filter(Boolean).flatMap((s) => s.split(" / ")))].join(" / ");
    const category = classifyCatalogCardCategory(name, `${hardware} ${bandwidth} ${routes} ${features.join(" ")}`);
    const quickcart = order && new URL(order.url);
    const quickcartIdentity = quickcart?.searchParams.get("module") === "quickcart" && /^\d+$/.test(quickcart.searchParams.get("id") || "");
    // Hash routers identify the offer, but a marketing link alone proves no stock.
    const routedOrder = quickcart && orderRouteHash.test(quickcart.hash);
    const identity = specificOrder || quickcartIdentity || routedOrder ? order.url : `${base}|${name}`;
    const urlRouteSlug = (uStr) => {
      if (!uStr) return "";
      try {
        const u = new URL(uStr);
        return stripLocaleUrlNoise(
          decodeURIComponent(`${u.pathname} ${u.searchParams.get("rp") || ""} ${u.searchParams.get("region") ? `region=${u.searchParams.get("region")}` : ""}`)
        );
      } catch {
        return "";
      }
    };
    const pathSlug = `${urlRouteSlug(base)} ${urlRouteSlug(order?.url)}`;
    const explicitCardLocLine = lines.map((line) => line.match(EXPLICIT_CARD_LOCATION_RE)?.[1]).find(Boolean) || bodyValue.match(EXPLICIT_CARD_LOCATION_RE)?.[1] || "";
    const explicitCardCountry = regionFrom(explicitCardLocLine);
    const resolvedRegion =
      regionFrom(name) ||
      explicitCardCountry ||
      regionFrom(pathSlug) ||
      regionFrom(bodyValue) ||
      regionFrom(source.pageLabel || "") ||
      regionFrom(pageTitle);
    const explicitCity =
      resolvedRegion && !/多地区/.test(resolvedRegion)
        ? explicitCityLabelForCountry(resolvedRegion, `${name} ${explicitCardLocLine}`)
        : "";
    const resolvedRegionEntry = explicitCity ? `${resolvedRegion} · ${explicitCity}` : resolvedRegion;
    records.push(baseRecord(source, result, {
      id: `${source.id}:plan:${createHash("sha256").update(identity).digest("hex").slice(0,16)}`,
      sourceUrl: base, name, category,
      region: resolvedRegion,
      ...(resolvedRegion && !/多地区/.test(resolvedRegion) ? { regions: [resolvedRegionEntry] } : {}),
      route: routes || null,
      hardware: hardware || null, bandwidth: bandwidth || null,
      note: `官方产品页信息；${priceNote ? `${priceNote}；` : ""}购买前请确认当前库存与计费周期`,
      price: `${configurable || startingFrom ? "起价 " : ""}${priceMatch[0]}${period ? ` ${period}` : ""}`, priceValue: amount, currency: source.currency || null,
      status, statusLabel: status === "available" ? (count !== null ? `库存 ${count}` : "可订购入口") : status === "unavailable" ? "不可订购" : negativeStockSentinel ? "库存待核验" : "库存未公开",
      stockCount: count, orderUrl: order?.url || (count > 0 ? base : null),
      evidence: `Official catalog page; stock=${negativeStockSentinel ? `negative-sentinel(${parsedStock})` : (count ?? "not stated")}; order=${specificOrder ? "yes" : "not product-specific"}`,
      raw: { catalogPage: base, name, priceText: priceMatch[0], billingCycle: period || null, ...(configurable ? { configurable: true } : {}), ...(startingFrom ? { startingFrom: true } : {}) }
    }));
  }
  return [...new Map(records.map((record) => [record.id, record])).values()];
}
