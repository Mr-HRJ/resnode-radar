import { parse } from "node-html-parser";

const defaultCardSelector = ".product, .package";
const defaultNameSelector = ".package-title, .product-title, h3, h4";
const pricingContainerSelector =
  ".product-pricing, .package-price, .product-price, .pricing-price, .price-box, [id^='product'][id$='-price']";
const pricePattern = /(?:¥|￥|\$)\s*[0-9][0-9,.]*(?:\.[0-9]+)?\s*(?:CNY|USD|CAD|元)?|[0-9][0-9,.]*(?:\.[0-9]+)?\s*元/i;
const stockPattern =
  /(?<![\d.])([+-]?\d+)\s*(可用)|(?<![A-Za-z\d.])([+-]?\d+)\s*(Available\b)|Sold Out|Out of Stock|缺货中|缺货|售罄|已售罄/i;
const setupFeeClausePattern =
  /(?:\+\s*)?(?:(?:¥|￥|\$|€|£|NT\$|HK\$|US\$|CA\$|A\$)\s*[0-9][0-9,.]*(?:\.[0-9]+)?\s*(?:CNY|USD|CAD|EUR|GBP|HKD|TWD|JPY|元)?|[0-9][0-9,.]*(?:\.[0-9]+)?\s*(?:元|CNY|USD|CAD|EUR|GBP|HKD|TWD|JPY))\s*(?:设置费|設置費|安装费|安裝費|一次性费用|一次性費用|手续费|手續費|setup(?:\s+fee)?)/gi;
const periodExactPattern =
  /^(?:(?:per|every|\/)\s*)?(?:\d+\s*(?:个月|個月|months?|mos?|years?|yrs?|年)(?:\s*(?:付|缴|繳|付费|付費|计费|計費))?|三年(?:付|缴|繳|付费|付費)?|两年(?:付|缴|繳|付费|付費)?|兩年(?:付|缴|繳|付费|付費)?|二年(?:付|缴|繳|付费|付費)?|半年(?:付|缴|繳|付费|付費)?|每?季(?:度|付|缴|繳|付费|付費)?|每?年(?:付|缴|繳|付费|付費)?|每?月(?:付|缴|繳|付费|付費|額|额)?|triennial(?:ly)?|biennial(?:ly)?|semi[-_ ]?annual(?:ly)?|quarterly|annual(?:ly)?|yearly|monthly|month|mo|year|yr|one[- ]?time|onetime|一次性)$/i;
const startingFromContainerPattern =
  /(?:starting\s+(?:from|at)|(?:^|\s)from(?=\s*(?:[¥￥$]|\d|\b(?:USD|CNY|CAD|EUR|GBP|HKD|RMB)\b))|从开始|起步价?|起价|(?:\d|元|\/\s*(?:月|年|季))\s*起(?:\s|$))/i;

function firstText(card, selectors, cleanText) {
  for (const selector of selectors.split(",")) {
    const value = cleanText(card.querySelector(selector.trim())?.text);
    if (value) return value;
  }
  return "";
}

function extractPrice(card, text, cleanText) {
  const fromNode = cleanText(card.querySelector(".price-amount, .price, .product-price, .package-price")?.text);
  const match = (fromNode || text).match(pricePattern);
  return match ? cleanText(match[0]) : null;
}

function cleanPeriodLine(value, cleanText) {
  if (!value) return "";
  const stripped = cleanText(
    String(value)
      .replace(setupFeeClausePattern, " ")
      .replace(/^[\s/+·•,，;；-]+|[\s/+·•,，;；-]+$/g, "")
  );
  return periodExactPattern.test(stripped) ? stripped : "";
}

function findPriceLineIndex(targetLines, price) {
  let priceIndex = price ? targetLines.findIndex((line) => line.includes(price)) : -1;
  if (priceIndex < 0) priceIndex = targetLines.findIndex((line) => pricePattern.test(line));
  return priceIndex;
}

function inspectPriceLinePeriod(targetLines, price, cleanText) {
  const priceIndex = findPriceLineIndex(targetLines, price);
  if (priceIndex < 0) {
    return { found: false, period: "", boundedBySecondPrice: false, hasNextLine: false };
  }
  const hasNextLine = priceIndex < targetLines.length - 1;
  const priceLine = targetLines[priceIndex] ?? "";
  let afterPrice = "";
  if (price && priceLine.includes(price)) {
    afterPrice = priceLine.slice(priceLine.indexOf(price) + price.length);
  } else {
    const match = priceLine.match(pricePattern);
    if (match && match.index != null) afterPrice = priceLine.slice(match.index + match[0].length);
  }
  const afterNoSetup = afterPrice.replace(setupFeeClausePattern, " ");
  const nextPriceMatch = afterNoSetup.match(pricePattern);
  const boundedBySecondPrice = Boolean(nextPriceMatch && nextPriceMatch.index != null);
  const boundedAfter = boundedBySecondPrice ? afterNoSetup.slice(0, nextPriceMatch.index) : afterNoSetup;
  if (boundedAfter.trim().length > 0 && boundedAfter.trim().length <= 40) {
    const fromSameLine = cleanPeriodLine(boundedAfter, cleanText);
    if (fromSameLine) return { found: true, period: fromSameLine, boundedBySecondPrice, hasNextLine };
  }
  if (boundedBySecondPrice) {
    return { found: true, period: "", boundedBySecondPrice: true, hasNextLine };
  }
  const nextLine = targetLines[priceIndex + 1] ?? "";
  const fromNext = cleanPeriodLine(nextLine, cleanText);
  const nextLineHasPrice = !fromNext && pricePattern.test(nextLine.replace(setupFeeClausePattern, " "));
  return { found: true, period: fromNext, boundedBySecondPrice: nextLineHasPrice, hasNextLine };
}

function extractPeriod(card, lines, price, cleanText, nodeLines) {
  const pricingContainer = card.querySelector(pricingContainerSelector);
  const pricingLines = pricingContainer ? nodeLines(pricingContainer, cleanText) : null;
  const primary = inspectPriceLinePeriod(pricingLines ?? lines, price, cleanText);
  if (primary.period) return primary.period;
  if (primary.boundedBySecondPrice) return "";

  const fromNode = cleanText(card.querySelector(".price-cycle, .cycle, .billing-cycle")?.text);
  if (fromNode) {
    const cleaned = cleanText(fromNode.replace(setupFeeClausePattern, " "));
    return cleaned || fromNode;
  }

  if (pricingLines) {
    if (primary.found && primary.hasNextLine) return "";
    const fallback = inspectPriceLinePeriod(lines, price, cleanText);
    return fallback.boundedBySecondPrice ? "" : fallback.period;
  }
  return "";
}

function hasCardStartingFrom(card, price, text, cleanText) {
  const container = card.querySelector(pricingContainerSelector);
  const containerText = cleanText(container?.text);
  if (containerText && startingFromContainerPattern.test(containerText)) return true;
  const idx = price ? text.indexOf(price) : -1;
  if (idx >= 0) {
    const before = text.slice(Math.max(0, idx - 24), idx);
    if (/(?:starting\s+(?:from|at)|(?:^|\s)from|从开始|起步价?|起价)\s*$/i.test(before)) return true;
  }
  return false;
}

function lagomFeatureMap(card, lines, cleanText) {
  const out = {};
  const candidates = [...card.querySelectorAll(".package-features li, .product-features li, li")].map((li) => cleanText(li.text));
  for (const line of [...candidates, ...lines]) {
    const direct = line.match(/^(CPU|内存|硬盘|带宽|流量|IP|系统|Bandwidth|RAM|Storage|Monthly Transfer)\s*[:：]?\s*(.+)$/i);
    if (direct) {
      out[cleanText(direct[1])] ??= cleanText(direct[2]);
      continue;
    }
    const reverse = line.match(/^(.+?)\s+(CPU|内存|硬盘|带宽|流量|IP|RAM|Storage|Bandwidth)$/i);
    if (reverse) out[cleanText(reverse[2])] ??= cleanText(reverse[1]);
    const kv = line.match(/^([^:：]{1,14})[:：]\s*(.+)$/);
    if (kv) out[cleanText(kv[1])] ??= cleanText(kv[2]);
  }
  return out;
}

function parseStockText(raw) {
  const match = raw.match(stockPattern);
  if (!match) return null;
  const numStr = match[1] ?? match[3];
  const unit = match[2] ?? match[4] ?? "可用";
  if (numStr != null) {
    const count = Number(numStr);
    if (!Number.isSafeInteger(count) || count < 0) {
      return {
        status: "unknown",
        label: "库存待核验",
        count: null,
        negativeSentinel: true
      };
    }
    return {
      status: count > 0 ? "available" : "unavailable",
      label: `${count} ${unit}`,
      count,
      negativeSentinel: false
    };
  }
  return {
    status: "unavailable",
    label: match[0],
    count: 0,
    negativeSentinel: false
  };
}

function stockState(card, text, cleanText) {
  const qtyNode = card.querySelector(".qty, .stock, .package-qty, .product-qty, .availability");
  const qtyText = cleanText(qtyNode?.text);
  if (qtyText) {
    const fromQty = parseStockText(qtyText);
    if (fromQty) return fromQty;
  }
  return parseStockText(text) ?? { status: null, label: "", count: null, negativeSentinel: false };
}

function orderLink(card, baseUrl, absoluteUrl, cleanText) {
  const links = card.querySelectorAll("a");
  for (const link of links) {
    const text = cleanText(link.text);
    const href = link.getAttribute("href");
    if (!href || href === "#" || /cart\.php\?a=view/i.test(href)) continue;
    if (/立即购买|立即订购|在线订购|Order|Buy|Purchase/i.test(text) || /\/store\//i.test(href)) {
      return absoluteUrl(baseUrl, href);
    }
  }
  return null;
}

function recordId(source, name, orderUrl, index) {
  const url = orderUrl ? new URL(orderUrl) : null;
  const path = url?.searchParams.get("rp") ?? url?.pathname;
  const orderSlug = path?.match(/\/store\/[^/]+\/([^/]+)\/?$/i)?.[1];
  if (orderSlug) return `${source.id}:store:${orderSlug}`;
  const pid = url?.searchParams.get("pid");
  if (pid) return `${source.id}:pid:${pid}`;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "");
  return slug ? `${source.id}-${slug}` : `${source.id}:card:${index + 1}`;
}

export function parseLagomProductList(source, fetchResult, generatedAt, helpers) {
  const { absoluteUrl, cleanText, nodeLines, parsePriceValue } = helpers;
  const root = parse(fetchResult.html);
  const cards = root.querySelectorAll(source.cardSelector ?? defaultCardSelector);
  if (cards.length === 0) throw new Error("Lagom product cards not found");

  const records = [];
  cards.forEach((card, index) => {
    const lines = nodeLines(card, cleanText);
    const text = cleanText(lines.join(" "));
    const name = firstText(card, source.nameSelector ?? defaultNameSelector, cleanText) || lines[0] || "";
    const price = extractPrice(card, text, cleanText);
    if (!name || !price || /购买建议|精选|ZoroCare/i.test(name)) return;

    const period = extractPeriod(card, lines, price, cleanText, nodeLines);
    const startingFrom = hasCardStartingFrom(card, price, text, cleanText);
    const features = lagomFeatureMap(card, lines, cleanText);
    const orderUrl = orderLink(card, fetchResult.finalUrl ?? source.url, absoluteUrl, cleanText);
    const stock = stockState(card, text, cleanText);
    const missingOrderForStock = stock.status === "available" && !orderUrl;
    const status = stock.negativeSentinel
      ? "unknown"
      : missingOrderForStock
        ? "unknown"
        : (stock.status ?? (orderUrl ? "available" : "unknown"));
    const statusLabel = stock.negativeSentinel
      ? "库存待核验"
      : missingOrderForStock
        ? `${stock.label}（缺少订购链接）`
        : stock.label || (orderUrl ? "可订购入口" : "未知");
    const hardware = cleanText([features.CPU, features["内存"] ?? features.RAM, features["硬盘"] ?? features.Storage, features["配置"]].filter(Boolean).join(" / "));
    const bandwidth = cleanText([features["带宽"] ?? features.Bandwidth, features["流量"] ?? features["Monthly Transfer"], features.IP].filter(Boolean).join(" / "));
    const routeLine = lines.find((line) => /测试\s*IP|NTT|GTT|Cogent|HKC|TM|Tier-1|家宽|ISP/i.test(line));
    const noteLines = lines
      .filter((line) => line !== name && line !== price && line !== period)
      .filter((line) => !/立即购买|立即订购|在线订购|可用|起价/i.test(line))
      .filter((line) => !Object.values(features).includes(line))
      .slice(0, 3);

    records.push({
      id: recordId(source, name, orderUrl, index),
      sourceId: source.id,
      providerId: source.providerId ?? null,
      provider: source.provider,
      category: source.category,
      adapter: source.adapter,
      sourceUrl: source.url,
      finalUrl: fetchResult.finalUrl ?? source.url,
      fetchedAt: generatedAt,
      httpStatus: fetchResult.statusCode ?? null,
      region: source.regionHint ?? null,
      route: source.routeHint ?? routeLine ?? null,
      name,
      note: source.note ?? cleanText(noteLines.join(" / ")),
      hardware,
      bandwidth,
      price: `${startingFrom ? "起价 " : ""}${period ? `${price}/${period}` : price}`,
      priceValue: parsePriceValue(price),
      status,
      statusLabel,
      stockCount: stock.count,
      orderUrl,
      evidence: missingOrderForStock
        ? `${source.provider} Lagom product card reports stock (${stock.label}) but has no order link; treating status as unknown`
        : `${source.provider} Lagom product card parsed from official page; stock=${stock.negativeSentinel ? "negative-sentinel" : (stock.label || "not stated")}; order=${orderUrl ? "yes" : "no"}`,
      raw: {
        features,
        sourceCardIndex: index,
        ...(startingFrom ? { startingFrom: true } : {})
      }
    });
  });

  if (records.length === 0) throw new Error("Lagom product cards found but no priced products");
  // Only colliding name fallbacks need positions; ':' cannot occur in a name slug.
  const fallbackCounts = new Map();
  for (const record of records) {
    if (!record.id.startsWith(`${source.id}-`)) continue;
    fallbackCounts.set(record.id, (fallbackCounts.get(record.id) ?? 0) + 1);
  }
  for (const record of records) {
    if (fallbackCounts.get(record.id) > 1) record.id += `:${record.raw.sourceCardIndex + 1}`;
  }
  return records;
}
