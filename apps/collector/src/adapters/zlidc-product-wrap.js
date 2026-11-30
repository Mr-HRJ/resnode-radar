import { parse } from "node-html-parser";

const ZLIDC_ISO_REGIONS = {
  US: "美国", UK: "英国", GB: "英国", HK: "香港", TW: "台湾", JP: "日本", KR: "韩国", SG: "新加坡",
  DE: "德国", NL: "荷兰", FR: "法国", CA: "加拿大", AU: "澳大利亚", MY: "马来西亚", VN: "越南",
  TH: "泰国", PH: "菲律宾", ID: "印度尼西亚", IN: "印度", AE: "阿联酋", TR: "土耳其", ZA: "南非",
  ES: "西班牙", IT: "意大利", AT: "奥地利", CH: "瑞士", SE: "瑞典", PL: "波兰", RO: "罗马尼亚", BR: "巴西"
};

function inferZlidcRegion(name, fallback) {
  const m = String(name || "").match(/^([A-Z]{2})[-_\s]+(?:ISP|VPS|CN2|BGP|NAT|HOME)\b/i);
  if (m) {
    const mapped = ZLIDC_ISO_REGIONS[m[1].toUpperCase()];
    if (mapped) return mapped;
  }
  return fallback ?? null;
}

function zlidcFeatureMap(card, cleanText) {
  const out = {};
  for (const li of card.querySelectorAll("li")) {
    const strong = li.querySelector("strong");
    const label = cleanText(strong?.text).replace(/[：:]+$/, "");
    const value = cleanText(li.text.replace(strong?.text ?? "", ""));
    if (label && value) out[label] = value;
  }
  return out;
}

export function parseZlidcProductWrap(source, fetchResult, generatedAt, helpers) {
  const { absoluteUrl, cleanText, parsePriceValue } = helpers;
  const root = parse(fetchResult.html);
  const cards = root.querySelectorAll(".product-wrap-box");
  if (cards.length === 0) throw new Error("ZLIDC product-wrap cards not found");

  return cards.map((card, index) => {
    const name = cleanText(card.querySelector(".product-wrap-title")?.text);
    const price = cleanText(card.querySelector(".product-wrap-price")?.text);
    const order = card.querySelector('a[href*="cart.php?a=add"]');
    const linkedUrl = absoluteUrl(fetchResult.finalUrl ?? source.url, order?.getAttribute("href"));
    const orderDisabled = Boolean(
      order &&
        (order.hasAttribute("disabled") ||
          order.getAttribute("aria-disabled") === "true" ||
          order.classList.contains("disabled"))
    );
    const orderUrl = linkedUrl && !orderDisabled ? linkedUrl : null;
    const pid = linkedUrl ? new URL(linkedUrl).searchParams.get("pid") : String(index + 1);
    const features = zlidcFeatureMap(card, cleanText);
    const hardware = features["Configuration(Only Linux)"] ?? features.Configuration ?? null;
    const bandwidth = features.Bandwidth ?? null;
    const route = features["IP Address ISP"] ?? source.routeHint ?? null;
    const visibleText = cleanText(card.structuredText || card.text);
    const soldOut = /\b(?:Sold Out|Out of Stock)\b|已售罄|售罄|已售完|缺货|無庫存|无库存/i.test(visibleText);
    const stockMatch = visibleText.match(
      /(?:库存|庫存)\s*[:：]?\s*(\d+)|(\d+)\s*(?:可用|Available\b|in stock\b)/i
    );
    const count = soldOut ? 0 : stockMatch ? Number(stockMatch[1] ?? stockMatch[2]) : null;
    const status = soldOut || count === 0 ? "unavailable" : orderUrl ? "available" : "unknown";
    const statusLabel =
      status === "unavailable"
        ? "已售罄"
        : status === "available"
          ? count !== null
            ? `库存 ${count}`
            : "可订购"
          : orderDisabled
            ? "订购按钮不可用"
            : "未知";

    return {
      id: `${source.id}-pid-${pid}`,
      sourceId: source.id,
      providerId: source.providerId ?? null,
      provider: source.provider,
      category: source.category,
      adapter: source.adapter,
      sourceUrl: source.url,
      finalUrl: fetchResult.finalUrl ?? source.url,
      fetchedAt: generatedAt,
      httpStatus: fetchResult.statusCode ?? null,
      region: inferZlidcRegion(name, source.regionHint),
      route,
      name,
      note: "ZLIDC SEO/ISP product page; stock may require support confirmation for pre-order products",
      hardware,
      bandwidth,
      price,
      priceValue: parsePriceValue(price),
      status,
      statusLabel,
      stockCount: count,
      orderUrl,
      evidence:
        status === "unavailable"
          ? `ZLIDC product-wrap sold out; pid=${pid}; disabled=${orderDisabled}`
          : orderUrl
            ? `ZLIDC product-wrap order link found; pid=${pid}`
            : orderDisabled
              ? `ZLIDC product-wrap order control disabled; pid=${pid}`
              : "ZLIDC product-wrap card found without order link",
      raw: {
        pid,
        features,
        sourceCardIndex: index
      }
    };
  });
}
