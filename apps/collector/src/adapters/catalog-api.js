import { createHash } from "node:crypto";
import { parse } from "node-html-parser";
import {
  extractRouteClausesFromText,
  hasExplicitNonResidential,
  hasExplicitUnoptimizedReturn,
  isMainlandDomesticText,
  stripChinaCrossBorderContext
} from "@resnode-radar/contracts";

const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
function parseStrictInt(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}
function parseStrictFiniteNumber(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
function parseStrictScalarId(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) return null;
    return trimmed;
  }
  return null;
}
function parseStrictPositiveId(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? trimmed : null;
  }
  return null;
}
const regionNames = { "cn-hkg": "香港", "jp-tyo": "日本", "us-lax": "美国", "sg-sin": "新加坡", "sg-sgp": "新加坡" };
function stockStatus(available, count) {
  if (available === false || count === 0) return "unavailable";
  if (available === true || count > 0) return "available";
  return "unknown";
}
export function parseCatalogApi(source, result, { baseRecord }) {
  const data = JSON.parse(result.html);
  const list = source.catalogFormat === "miraigrid" ? data.data?.products : data.data?.list;
  if (!Array.isArray(list)) throw new Error("Public product API schema changed: product list missing");
  const records = [];
  for (const item of list) {
    if (source.catalogFormat === "100tb" && (item.service_type !== "compute" || item.is_active !== true || item.is_hidden === true)) continue;
    const itemId = parseStrictScalarId(item?.id);
    if (!itemId || typeof item?.name !== "string" || !clean(item.name)) {
      throw new Error("Public product API schema changed: product identity missing");
    }
    const count = Number.isInteger(item.stock) && item.stock >= 0 ? item.stock : null;
    const status = stockStatus(item.available, count);
    const specs = item.specs ?? {};
    const detail = parse(item.description_zh_cn || item.description || "").structuredText.split("\n").map(clean).filter(Boolean);
    const hardware = source.catalogFormat === "100tb"
      ? [specs.cpu && `${specs.cpu} vCPU`, specs.memory && `${specs.memory} MB RAM`, specs.disk && `${specs.disk} GB`].filter(Boolean).join(" / ")
      : detail.filter((s) => /CPU|RAM|内存|SSD|NVMe|Storage/i.test(s)).join(" / ");
    const bandwidth = source.catalogFormat === "100tb"
      ? [specs.bandwidth && `${specs.bandwidth} Mbps`, specs.traffic && `${specs.traffic} GB`, specs.ip_count && `${specs.ip_count} IPv4`].filter(Boolean).join(" / ")
      : detail.filter((s) => /带宽|流量|Traffic|Bandwidth|IPv[46]/i.test(s)).slice(0,4).join(" / ");
    const plans = source.catalogFormat === "miraigrid" ? item.plans : [{ id: "default", price: { amount: item.price, currency_code: item.currency }, name: item.billing_cycle }];
    if (!Array.isArray(plans)) throw new Error("Public product API plan prices missing");
    for (const plan of plans) {
      const planId = parseStrictScalarId(plan?.id);
      if (!planId) throw new Error("Public product API schema changed: plan identity missing");
      const amount = parseStrictFiniteNumber(plan.price?.amount);
      const currency = plan.price?.currency_code;
      if (amount === null || amount <= 0 || !/^[A-Z]{3}$/.test(currency)) throw new Error("Public product API price schema changed");
      const configurable = specs.product_type === "diy";
      const base = source.website || source.url;
      const name = (typeof item.name_zh_cn === "string" && clean(item.name_zh_cn)) || clean(item.name);
      const detailText = detail.join(" ");
      const isPhysicalDedicated = /物理机|独立服务器|裸金属|\bMac\s*mini\b/i.test(`${name} ${detailText}`);
      const detailExtractedRoute = extractRouteClausesFromText(detailText);
      const unoptDetail = hasExplicitUnoptimizedReturn(detailText);
      const nonResDetail = hasExplicitNonResidential(detailText);
      const miraiRoute = nonResDetail || unoptDetail
        ? detailExtractedRoute || null
        : /softbank|软银|軟銀/i.test(`${name} ${detailText}`)
          ? "SoftBank 住宅网络"
          : /住宅|家宽/i.test(`${name} ${detailText}`)
            ? "日本住宅网络"
            : null;
      const apiRouteLine = unoptDetail || nonResDetail
        ? detailExtractedRoute || "No direct route to mainland China"
        : detailExtractedRoute || detail.find((s) => /china\s*access|cn2|9929|4837|cmin2|cug|\bcmi\b|三网|回国|直连/i.test(s)) || null;
      records.push(baseRecord(source, result, {
        id: `${source.id}:plan:${itemId}:${planId}`, name,
        category: !isPhysicalDedicated && !nonResDetail && /住宅|家宽|residential/i.test(`${name} ${item.category?.name}`) ? "home" : "vps",
        region: source.catalogFormat === "miraigrid" ? "日本" : item.regions?.map((r) => regionNames[r] || r).join(" / ") || null,
        route: source.catalogFormat === "miraigrid" ? miraiRoute : apiRouteLine,
        hardware: hardware || null, bandwidth: bandwidth || null,
        price: `${currency} ${amount}/${plan.name}${configurable ? "起（基础价）" : ""}`, priceValue: amount, currency,
        status, statusLabel: status === "available" ? (count === null ? "官方标注可用" : `库存 ${count}`) : status === "unavailable" ? "不可订购" : "库存未公开",
        stockCount: count, orderUrl: base,
        note: configurable ? "可配置套餐，所列为基础价；默认资源及附加项以官网结算为准。" : "官方公开产品接口；计费周期分别列出。",
        evidence: `Official public product API; stock=${count ?? "not stated"}; available=${item.available ?? "not stated"}`,
        raw: { productId: itemId, planId, billingPeriod: plan.billing_period, billingUnit: plan.billing_unit, configurable }
      }));
    }
  }
  return records;
}

export function parseNodeMach(source, result, { baseRecord }) {
  const root = parse(result.html);
  const script = root.querySelector('script[data-page="app"][type="application/json"]');
  if (!script) throw new Error("NodeMach public product payload missing");
  const list = JSON.parse(script.text).props?.data?.data;
  if (!Array.isArray(list)) throw new Error("NodeMach public product list missing");
  return list.filter((p) => ["instance", "premium"].includes(p?.type)).map((p) => {
    const productId = parseStrictScalarId(p?.id);
    if (!productId || typeof p.name !== "string" || !clean(p.name) || typeof p.in_stock !== "boolean" || typeof p.payable !== "boolean" || !Number.isFinite(p.display)) throw new Error("NodeMach product schema changed");
    const spec = Object.fromEntries((p.description ?? []).map((s) => [s.key, s.value]));
    const specText = Object.entries(spec).map(([k, v]) => `${k}: ${v}`).join(" ");
    const specRoute = extractRouteClausesFromText(specText);
    const status = p.in_stock && p.payable ? "available" : "unavailable";
    return baseRecord(source, result, {
      id: `${source.id}:plan:${productId}`, name: clean(p.name), category: p.type === "premium" ? "vps" : "unclassified",
      region: "美国",
      route: hasExplicitUnoptimizedReturn(specText)
        ? (specRoute || "No direct route to mainland China")
        : [...new Set([p.type === "premium" ? "CN2 GIA" : "", specRoute].filter(Boolean).flatMap((s) => s.split(" / ")))].join(" / ") || null,
      hardware: [spec.CPU, spec["内存"], spec["硬盘"]].filter(Boolean).join(" / "),
      bandwidth: [spec["带宽"], spec["流量"], spec.IP].filter(Boolean).join(" / "),
      price: `USD ${p.display}/月起`, priceValue: p.display, currency: "USD",
      status, statusLabel: status === "available" ? "官方标注可用" : "不可订购", stockCount: null,
      orderUrl: source.url, note: "原 VIRCS 已迁移至 NodeMach；页面为起步配置，最终价格以选配为准。",
      evidence: `Official NodeMach products; in_stock=${p.in_stock}; payable=${p.payable}`,
      raw: { productId: p.id, type: p.type }
    });
  });
}

const jdidcCycleLabels = {
  monthly: "月",
  quarterly: "季",
  semiannually: "半年",
  annually: "年",
  biennially: "两年",
  triennially: "三年",
  onetime: "一次性"
};

function jdidcOverseasRegion(text) {
  const choices = [
    ["香港", /香港|HKG/i],
    ["台湾", /台湾|台灣|台北/i],
    ["日本", /日本|东京|大阪/i],
    ["新加坡", /新加坡/i],
    ["韩国", /韩国|首尔/i],
    ["美国", /美国|洛杉矶|圣何塞|芝加哥|纽约|西雅图|达拉斯|硅谷/i],
    ["英国", /英国|伦敦/i],
    ["德国", /德国|法兰克福/i],
    ["荷兰", /荷兰|阿姆斯特丹/i],
    ["法国", /法国|巴黎/i],
    ["澳大利亚", /澳洲|澳大利亚|悉尼/i],
    ["加拿大", /加拿大|多伦多/i],
    ["越南", /越南/i],
    ["泰国", /泰国/i],
    ["马来西亚", /马来/i]
  ];
  return choices.find(([, re]) => re.test(text))?.[0] || null;
}

function jdidcRegion(text) {
  return jdidcOverseasRegion(text) || (isMainlandDomesticText(text) ? "中国内地" : null);
}

const JDIDC_NON_VPS_FG_RE = /物理机|面板服|SCDN|实名认证|云电脑|挂机宝/i;
const JDIDC_NON_VPS_GROUP_RE = /物理机|面板服|CDN|实名认证|云电脑|挂机宝/i;
const JDIDC_DOMESTIC_GROUP_RE = /大陆|国内|中国内地|中国大陆|三方资源/i;

function isJdidcDomesticGroup(name) {
  const stripped = stripChinaCrossBorderContext(name);
  if (jdidcOverseasRegion(stripped)) return false;
  return JDIDC_DOMESTIC_GROUP_RE.test(stripped) || isMainlandDomesticText(stripped);
}

export function parseJdidcApi(source, result, { baseRecord }) {
  const payload = JSON.parse(result.html);
  const fgs = payload?.data?.fgs;
  if (!Array.isArray(fgs)) throw new Error("JDIDC public product API schema changed: fgs missing");
  const baseOrigin = new URL(source.website || source.url).origin;
  const records = [];
  for (const fg of fgs) {
    const fgName = clean(fg?.name);
    if (JDIDC_NON_VPS_FG_RE.test(fgName) || isJdidcDomesticGroup(fgName)) continue;
    for (const group of Array.isArray(fg?.group) ? fg.group : []) {
      const groupName = clean(group?.name);
      if (JDIDC_NON_VPS_GROUP_RE.test(groupName) || isJdidcDomesticGroup(groupName)) continue;
      for (const item of Array.isArray(group?.products) ? group.products : []) {
        if (!["dcimcloud", "cloud"].includes(item?.type)) continue;
        const productId = parseStrictPositiveId(item?.id);
        if (productId === null) {
          throw new Error("JDIDC public product API schema changed: invalid product id");
        }
        if (typeof item?.name !== "string" || !clean(item.name)) continue;
        const amount = parseStrictFiniteNumber(item.product_price);
        if (amount === null || amount <= 0) continue;
        const itemName = clean(item.name);
        const itemRegion = jdidcRegion(itemName) || jdidcRegion(groupName) || jdidcRegion(fgName);
        if (itemRegion === "中国内地") continue;
        const cycleKey = String(item.billingcycle || "").toLowerCase();
        const cycleLabel = clean(item.billingcycle_zh) || jdidcCycleLabels[cycleKey] || "";
        const stockControl = parseStrictInt(item.stock_control);
        const controlled = stockControl === 1;
        const qty = parseStrictInt(item.qty);
        let status = stockControl === 0 ? "available" : "unknown";
        let stockCount = null;
        if (controlled) {
          status = "unknown";
          if (qty !== null && qty <= 0) {
            status = "unavailable";
            stockCount = 0;
          } else if (qty !== null) {
            status = "available";
            stockCount = qty;
          }
        }
        const descLines = parse(String(item.description || "")).structuredText.split(/\r?\n/).map(clean).filter(Boolean);
        const resolvedRegion = itemRegion || jdidcRegion(descLines.join(" "));
        if (resolvedRegion === "中国内地") continue;
        const features = {};
        for (const line of descLines) {
          const m = line.match(/^([^:：]{1,12})[:：]\s*(.+)$/);
          if (m) features[clean(m[1])] = clean(m[2]);
        }
        const hardware = [
          features.CPU || features["核心"],
          features["内存"],
          features["硬盘"] || features["系统盘"]
        ].filter(Boolean).join(" / ") || descLines.filter((l) => /CPU|核心|内存|硬盘|SSD|NVMe/i.test(l)).slice(0, 3).join(" / ") || null;
        const bandwidth = [
          features["带宽"],
          features["流量"]
        ].filter(Boolean).join(" / ") || descLines.filter((l) => /带宽|流量|Mbps|Gbps/i.test(l)).slice(0, 2).join(" / ") || null;
        const blob = `${fgName} ${groupName} ${itemName} ${descLines.join(" ")}`;
        const routes = extractRouteClausesFromText(blob);
        const explicitLine = features["路线"] || features["线路"] || "";
        const route = explicitLine || routes || null;
        const isHome = !hasExplicitNonResidential(blob) && /双\s*ISP|家宽|住宅/i.test(blob);
        const orderUrl = `${baseOrigin}/user/product-config.php?id=${encodeURIComponent(productId)}`;
        records.push(baseRecord(source, result, {
          id: `${source.id}:plan:${productId}`,
          sourceUrl: source.url,
          name: itemName,
          category: isHome ? "home" : "vps",
          region: resolvedRegion,
          route,
          hardware,
          bandwidth,
          price: `CNY ${amount}${cycleLabel ? `/${cycleLabel}` : ""}`,
          priceValue: amount,
          currency: "CNY",
          status,
          statusLabel: status === "unknown" ? "库存待核验" : status === "unavailable" ? "不可订购" : stockCount !== null ? `库存 ${stockCount}` : "可订购入口",
          stockCount,
          orderUrl,
          note: `${fgName}${groupName && groupName !== fgName ? ` · ${groupName}` : ""}`,
          evidence: `Official JDIDC public API; id=${productId}; stock_control=${stockControl ?? "invalid"}; qty=${qty !== null ? qty : "unstated"}`,
          raw: {
            productId: Number(productId),
            groupId: item.gid ?? group?.id ?? null,
            groupName,
            firstGroupName: fgName,
            billingCycle: cycleLabel || cycleKey || null,
            features
          }
        }));
      }
    }
  }
  return [...new Map(records.map((r) => [r.id, r])).values()];
}

const blossomTermLabels = { 1: "月", 3: "季", 6: "半年", 12: "年" };

export function parseBlossomHostApi(source, result, { baseRecord }) {
  const pageUrl = result.finalUrl || source.url;
  const page = new URL(pageUrl);
  if (!["https://blossomhost.us", "https://www.blossomhost.us"].includes(page.origin) || page.pathname !== "/api/catalog") {
    throw new Error("BlossomHost parser requires the official https://blossomhost.us/api/catalog endpoint");
  }
  let payload;
  try {
    payload = JSON.parse(result.html);
  } catch {
    throw new Error("BlossomHost public catalog API response is not JSON");
  }
  if (!Array.isArray(payload?.plans) || payload.plans.length === 0) {
    throw new Error("BlossomHost public catalog API schema changed: plans missing");
  }
  const seen = new Set();
  const records = [];
  for (const plan of payload.plans) {
    if (!plan || typeof plan !== "object" || typeof plan.physical !== "boolean") {
      throw new Error("BlossomHost public catalog API schema changed: invalid plan object");
    }
    if (plan.physical === true || plan.family !== "isp") continue;
    const key = parseStrictScalarId(plan.key);
    const name = typeof plan.name === "string" ? clean(plan.name) : "";
    const location = typeof plan.location === "string" ? clean(plan.location) : "";
    const carrier = typeof plan.carrier === "string" ? clean(plan.carrier) : "";
    const vcpu = parseStrictInt(plan.vcpu);
    const ramGb = parseStrictFiniteNumber(plan.ram_gb);
    const diskGb = parseStrictFiniteNumber(plan.disk_gb);
    const hddGb = plan.hdd_gb == null ? 0 : parseStrictFiniteNumber(plan.hdd_gb);
    const transferGb = parseStrictFiniteNumber(plan.transfer_gb);
    if (
      !key ||
      seen.has(key) ||
      !name ||
      !location ||
      !carrier ||
      vcpu === null ||
      vcpu <= 0 ||
      ramGb === null ||
      ramGb <= 0 ||
      diskGb === null ||
      diskGb <= 0 ||
      hddGb === null ||
      hddGb < 0 ||
      transferGb === null ||
      transferGb <= 0 ||
      typeof plan.in_stock !== "boolean" ||
      typeof plan.coming_soon !== "boolean" ||
      !plan.term_prices ||
      typeof plan.term_prices !== "object" ||
      Array.isArray(plan.term_prices)
    ) {
      throw new Error(`BlossomHost public catalog API schema changed: plan ${String(plan.key ?? "?")}`);
    }
    seen.add(key);

    const declaredTerms = Object.keys(plan.term_prices)
      .map((k) => (/^[1-9]\d*$/.test(k) ? Number(k) : NaN))
      .filter((n) => Number.isSafeInteger(n) && n > 0)
      .sort((a, b) => a - b);
    if (declaredTerms.length === 0) {
      throw new Error(`BlossomHost public catalog API schema changed: missing term_prices for ${key}`);
    }
    const minTerm = declaredTerms[0];
    const amount = parseStrictFiniteNumber(plan.term_prices[String(minTerm)]);
    if (amount === null || amount <= 0) {
      throw new Error(`BlossomHost public catalog API schema changed: invalid min term price for ${key}`);
    }
    const cycleLabel = blossomTermLabels[minTerm] || `${minTerm}个月`;

    const rawStock = plan.stock_count == null ? null : parseStrictInt(plan.stock_count);
    if (plan.stock_count != null && (rawStock === null || rawStock < 0)) {
      throw new Error(`BlossomHost public catalog API schema changed: invalid stock_count for ${key}`);
    }
    const hasPreorder = Boolean(plan.preorder && typeof plan.preorder === "object");
    const availStatus = typeof plan.availability_status === "string" ? clean(plan.availability_status) : "";
    const fulfillment = typeof plan.fulfillment === "string" ? clean(plan.fulfillment).toLowerCase() : "";
    const preorderClosed =
      hasPreorder &&
      (availStatus === "preorder_closed" ||
        plan.preorder.available === false ||
        plan.preorder.remaining === 0);
    let status;
    let statusLabel;
    let stockCount;
    if (hasPreorder) {
      status = "unknown";
      statusLabel = "预售待交付";
      stockCount = null;
    } else if (availStatus === "checking") {
      status = "unknown";
      statusLabel = "库存核验中";
      stockCount = null;
    } else if (availStatus === "reserved" || plan.queue_required === true) {
      status = "unknown";
      statusLabel = "排队候选";
      stockCount = null;
    } else if (plan.coming_soon) {
      status = "unavailable";
      statusLabel = "即将上线";
      stockCount = 0;
    } else if (!plan.in_stock || availStatus === "sold_out" || rawStock === 0) {
      status = "unavailable";
      statusLabel = "已售罄";
      stockCount = 0;
    } else if (
      availStatus === "available" &&
      plan.in_stock === true &&
      fulfillment === "automatic" &&
      plan.queue_required === false &&
      rawStock !== null &&
      Number.isSafeInteger(rawStock) &&
      rawStock > 0
    ) {
      status = "available";
      stockCount = rawStock;
      statusLabel = `库存 ${stockCount}`;
    } else {
      status = "unknown";
      statusLabel = "库存待核验";
      stockCount = null;
    }

    const primaryStorage = typeof plan.storage_label === "string" ? clean(plan.storage_label.split("+")[0]) : "";
    const mediaMatch = primaryStorage.match(/\b(NVMe|SSD|HDD)\b/i);
    const diskKind = mediaMatch
      ? mediaMatch[1].toLowerCase() === "nvme"
        ? "NVMe"
        : mediaMatch[1].toUpperCase()
      : "";
    const diskText = `${diskGb} GB${diskKind ? ` ${diskKind}` : ""}${hddGb > 0 ? ` + ${hddGb} GB HDD` : ""}`;
    const networkLabel = typeof plan.network_label === "string" ? clean(plan.network_label) : "";
    const linuxImage = Array.isArray(plan.os_images)
      ? plan.os_images.find((o) => o?.key === "ubuntu-22") || plan.os_images.find((o) => o?.kind === "linux") || plan.os_images[0]
      : null;
    const osQuery = linuxImage?.key ? `&os=${encodeURIComponent(String(linuxImage.key))}` : "";
    const orderUrl = `https://blossomhost.us/#/buy/${encodeURIComponent(key)}?term=${minTerm}${osQuery}`;
    const preorderNotice =
      hasPreorder && typeof plan.preorder?.notice === "string" ? clean(plan.preorder.notice) : null;
    const note = hasPreorder
      ? [preorderNotice || "官方预售套餐，尚未交付现货。", preorderClosed ? "当前预售名额已关闭。" : null]
          .filter(Boolean)
          .join(" ")
      : fulfillment === "automatic"
        ? "官方公开 ISP 目录接口；自动交付美国原生 ISP IPv4。"
        : fulfillment === "manual"
          ? "官方公开 ISP 目录接口；人工交付套餐，请以官网交付说明为准。"
          : "官方公开 ISP 目录接口；交付方式与实时库存请以官网下单页为准。";

    records.push(
      baseRecord(source, result, {
        id: `${source.id}:plan:${key}`,
        sourceUrl: "https://blossomhost.us/",
        name: `${name} · ${location} (${carrier})`,
        category: "home",
        region: "美国",
        route: carrier,
        hardware: `${vcpu} vCPU / ${ramGb} GB RAM / ${diskText}`,
        bandwidth: [networkLabel || (plan.bandwidth_gbps ? `${plan.bandwidth_gbps} Gbps` : null), `${transferGb} GB/月`].filter(Boolean).join(" / "),
        price: `USD ${amount.toFixed(2)}/${cycleLabel}`,
        priceValue: amount,
        currency: "USD",
        status,
        statusLabel,
        stockCount,
        orderUrl: status === "available" || (status === "unknown" && (!hasPreorder || !preorderClosed)) ? orderUrl : null,
        note,
        evidence: `Official BlossomHost /api/catalog; key=${key}; availability_status=${availStatus}; fulfillment=${fulfillment || "unspecified"}; queue_required=${String(plan.queue_required ?? "unspecified")}; in_stock=${plan.in_stock}; stock_count=${rawStock ?? "not stated"}; preorder=${hasPreorder}`,
        raw: {
          key,
          offerKey: plan.offer_key ?? null,
          location,
          carrier,
          minTermMonths: minTerm,
          availabilityStatus: availStatus,
          fulfillment: fulfillment || null,
          preorder: hasPreorder,
          preorderClosed
        }
      })
    );
  }
  if (!records.length) {
    throw new Error("BlossomHost public catalog API returned no ISP plans");
  }
  return records;
}

export function parseHkcloudxOrder(source, result, { baseRecord }) {
  const pageUrl = result.finalUrl || source.url;
  const page = new URL(pageUrl);
  if (page.origin !== "https://my.hkcloudx.com" || page.pathname !== "/order") {
    throw new Error("HKCloudX parser requires the official https://my.hkcloudx.com/order storefront");
  }
  const root = parse(result.html);
  const cards = root.querySelectorAll("li.plan");
  if (!cards.length) {
    throw new Error("HKCloudX public order page schema changed: plan cards missing");
  }
  const seenNames = new Set();
  const records = [];
  for (const card of cards) {
    const name = clean(card.querySelector(".plan__name")?.text);
    const tag = clean(card.querySelector(".plan__tag")?.text);
    if (!name) {
      throw new Error("HKCloudX public order page schema changed: plan name missing");
    }
    if (/独立服务器|獨立伺服器|独服|獨服|站群服务器|宿主机|物理机|物理服务器|裸金属|dedicated\s*server|bare\s*metal/i.test(`${name} ${tag}`)) continue;
    if (seenNames.has(name)) {
      throw new Error(`HKCloudX duplicate plan name: ${name}`);
    }
    seenNames.add(name);

    const priceRaw = clean(card.querySelector(".plan__price")?.text);
    const priceMatch = priceRaw.match(/^\$\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*\/\s*(月付|年付|季付)$/);
    if (!priceMatch) {
      throw new Error(`HKCloudX price schema changed on ${name}: ${priceRaw}`);
    }
    const amount = Number(priceMatch[1].replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`HKCloudX invalid price on ${name}`);
    }
    const cycleMap = { 月付: "月", 季付: "季", 年付: "年" };
    const cycleLabel = cycleMap[priceMatch[2]];

    const specs = card.querySelectorAll(".plan__specs li").map((li) => clean(li.text)).filter(Boolean);
    const hardware = specs.filter((s) => /CPU|核|内存|硬盘|SSD|NVMe/i.test(s)).join(" / ") || null;
    const bandwidth = specs.filter((s) => /带宽|流量|Mbps|Gbps|IP/i.test(s)).join(" / ") || null;

    const stockText = clean(card.querySelector(".plan__stock")?.text);
    if (!stockText) {
      throw new Error(`HKCloudX stock schema changed on ${name}: empty stock`);
    }
    const explicitSoldOut = /^(?:已售罄|售罄|已售完|缺货|无库存|無庫存|无货|Sold Out|Out of Stock)$/i.test(stockText);
    const stockMatch = stockText.match(/^库存\s*(\d+)\s*台$/);
    const parsedQty = stockMatch ? Number(stockMatch[1]) : null;
    const buyHref = card.querySelector("a.plan__buy[href]")?.getAttribute("href");
    let orderUrl = null;
    if (!explicitSoldOut && parsedQty !== null && parsedQty > 0 && buyHref) {
      const resolved = new URL(buyHref, pageUrl);
      if (resolved.origin !== "https://my.hkcloudx.com" || !/^\/order\/\d+$/.test(resolved.pathname)) {
        throw new Error(`HKCloudX unexpected order link on ${name}: ${buyHref}`);
      }
      orderUrl = resolved.href;
    }
    const status =
      explicitSoldOut || parsedQty === 0
        ? "unavailable"
        : parsedQty !== null && parsedQty > 0 && orderUrl
          ? "available"
          : "unknown";
    const stockCount = status === "unavailable" ? 0 : status === "available" ? parsedQty : null;
    const region = /香港/i.test(name) ? "香港" : /美国/i.test(name) ? "美国" : null;
    const route = /CloudFlare/i.test(`${name} ${tag}`) ? "Cloudflare 高防" : null;
    const idHash = createHash("sha256").update(name).digest("hex").slice(0, 16);

    records.push(
      baseRecord(source, result, {
        id: `${source.id}:plan:${idHash}`,
        sourceUrl: pageUrl,
        name,
        category: "vps",
        region,
        route,
        hardware,
        bandwidth,
        price: `USD ${amount.toFixed(2)}/${cycleLabel}`,
        priceValue: amount,
        currency: "USD",
        status,
        statusLabel: status === "unavailable" ? "已售罄" : status === "available" ? `库存 ${stockCount}` : "库存待核验",
        stockCount,
        orderUrl: status === "available" ? orderUrl : null,
        note: tag ? `官方公开订购目录（${tag}）。` : "官方公开订购目录。",
        evidence: `Official HKCloudX order catalog; stockText=${stockText}; orderUrl=${Boolean(orderUrl)}`,
        raw: { name, tag: tag || null, stockText }
      })
    );
  }
  if (!records.length) {
    throw new Error("HKCloudX public order page returned no VPS plans");
  }
  return records;
}

function pqsRegionFromCard(countryCode, regionTag) {
  const code = String(countryCode || "").toUpperCase();
  const tag = clean(regionTag || "");
  const parts = tag.split(/[·•]/).map(clean).filter(Boolean);
  const rawCity = parts.length >= 2 ? parts[1] : "";
  const normalizeCity = (c) =>
    c
      .replace(/^臺北$/, "台北")
      .replace(/^東京$/, "东京")
      .replace(/^河內$/, "河内")
      .replace(/^廣東$/, "广东")
      .replace(/^專線$/, "");

  if (code === "TW" || /台灣|台湾/.test(tag)) {
    const city = normalizeCity(rawCity);
    return { region: "台湾", regions: [city && city !== "台湾" ? `台湾 · ${city}` : "台湾"] };
  }
  if (code === "HK" || /香港/.test(tag)) {
    return { region: "香港", regions: ["香港"] };
  }
  if (code === "JP" || /日本/.test(tag)) {
    const city = normalizeCity(rawCity);
    return { region: "日本", regions: [city && city !== "日本" ? `日本 · ${city}` : "日本"] };
  }
  if (code === "VN" || /越南/.test(tag)) {
    const city = normalizeCity(rawCity);
    return { region: "越南", regions: [city && city !== "越南" ? `越南 · ${city}` : "越南"] };
  }
  if (code === "CNX" || /中國大陸|中国大陆/.test(tag)) {
    const city = normalizeCity(rawCity);
    return { region: "中国内地", regions: [city ? `中国内地 · ${city}` : "中国内地"] };
  }
  return { region: null, regions: [] };
}

export function parsePqsOrderform(source, result, { baseRecord }) {
  const pageUrl = result.finalUrl || source.url;
  const page = new URL(pageUrl);
  if (
    page.origin !== "https://www.pqs.pw" ||
    page.pathname !== "/index.php" ||
    page.search !== "?m=pqs_orderform"
  ) {
    throw new Error("PQS parser requires the official https://www.pqs.pw/index.php?m=pqs_orderform endpoint");
  }
  const root = parse(result.html);
  const cards = root.querySelectorAll(".pqs-product-col");
  if (!cards.length) {
    throw new Error("PQS orderform schema changed: product cards missing");
  }
  const seenPids = new Set();
  const records = [];
  for (const card of cards) {
    const dataType = clean(card.getAttribute("data-type") || "");
    if (/^dedicated$/i.test(dataType)) {
      continue;
    }
    const pidRaw = clean(card.querySelector(".pqs-pid")?.text || "");
    const pidMatch = pidRaw.match(/^PID\s+(\d+)$/i);
    if (!pidMatch) {
      throw new Error(`PQS orderform schema changed: missing PID (${pidRaw})`);
    }
    const pid = pidMatch[1];
    if (seenPids.has(pid)) {
      throw new Error(`PQS duplicate PID: ${pid}`);
    }
    seenPids.add(pid);

    const h3 = clean(card.querySelector(".pqs-card-title-wrap h3, h3")?.text || "");
    const series = clean(card.querySelector(".pqs-card-series")?.text || "");
    if (!h3) {
      throw new Error(`PQS orderform schema changed: missing plan name for PID ${pid}`);
    }
    if (
      /獨立服務器|独立服务器|獨服|独服|物理機|物理机|裸金屬|裸金属|dedicated\s*server|bare\s*metal/i.test(`${h3} ${series}`)
    ) {
      continue;
    }

    const name = series && !h3.toLowerCase().includes(series.toLowerCase()) ? `${series} · ${h3}` : h3;

    const priceStrong = clean(card.querySelector(".pqs-price strong")?.text || "");
    const priceSpan = clean(card.querySelector(".pqs-price span")?.text || "");
    const priceFull = clean(card.querySelector(".pqs-price")?.text || "");
    const priceMatch = priceStrong.match(/^\$\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s+(TWD|USD|CNY|HKD)$/i);
    const cycleMatch = priceSpan.match(/^\/\s*(月|季|半年|年)$/);
    if (!priceMatch || !cycleMatch) {
      throw new Error(`PQS price schema changed on PID ${pid}: ${priceFull}`);
    }
    const amount = Number(priceMatch[1].replace(/,/g, ""));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`PQS invalid price on PID ${pid}: ${priceFull}`);
    }
    const currency = priceMatch[2].toUpperCase();
    const cycleLabel = cycleMatch[1];
    const startingFrom = /(?:starting\s+(?:from|at)|从开始|起價|起价|(?:\d|元|月|年)\s*起(?:\s|$))/i.test(priceFull);
    const amountText = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);

    const specMap = {};
    for (const item of card.querySelectorAll(".pqs-spec-item")) {
      const label = clean(item.querySelector("small")?.text || "");
      const val = clean(item.querySelector("strong")?.text || "");
      if (label && val) specMap[label] = val;
    }
    const cpu = specMap["CPU"] || null;
    const ramRaw = specMap["內存"] || specMap["内存"] || specMap["RAM"] || null;
    const ram = ramRaw ? (/RAM/i.test(ramRaw) ? ramRaw : `${ramRaw} RAM`) : null;
    const disk = specMap["硬盤"] || specMap["硬盘"] || specMap["Storage"] || null;
    const bw = specMap["寬帶"] || specMap["带宽"] || specMap["Bandwidth"] || null;
    const quickNet = card.querySelectorAll(".pqs-quick-network span").map((s) => clean(s.text)).filter(Boolean);
    const hardware = [cpu, ram, disk].filter(Boolean).join(" / ") || null;
    const bandwidth = [bw, ...quickNet].filter(Boolean).join(" / ") || null;

    const stockText = clean(card.querySelector(".pqs-stock-status")?.text || "");
    if (!stockText) {
      throw new Error(`PQS stock schema changed on PID ${pid}: missing stock badge`);
    }
    const dataSoldOut = clean(card.getAttribute("data-soldout") || "");
    const orderAnchor = card
      .querySelectorAll("a[href]")
      .map((a) => (a.rawAttributes?.href ?? a.getAttribute("href") ?? "").replace(/&amp;/gi, "&"))
      .find((href) => {
        if (!href) return false;
        try {
          const u = new URL(href, pageUrl);
          return u.origin === "https://www.pqs.pw" && u.pathname === "/cart.php" && u.searchParams.get("a") === "add" && u.searchParams.get("pid") === pid;
        } catch {
          return false;
        }
      });
    const canonicalOrderUrl = orderAnchor ? `https://www.pqs.pw/cart.php?a=add&pid=${encodeURIComponent(pid)}` : null;

    const qtyMatch = stockText.match(/^(?:有庫存|有库存|庫存|库存)\s*[:：]?\s*([+-]?\d+)$/);
    const explicitSoldOut = /^(?:暫時售罄|暂时售罄|已售罄|售罄|無庫存|无库存|缺貨|缺货|Sold Out|Out of Stock)$/i.test(stockText);
    const explicitOrderable = /^(?:可訂購|可订购|有貨|有货|In Stock)$/i.test(stockText);

    let status;
    let statusLabel;
    let stockCount;
    if (qtyMatch) {
      const qty = Number(qtyMatch[1]);
      if (!Number.isSafeInteger(qty) || qty < 0) {
        status = "unknown";
        statusLabel = "库存待核验";
        stockCount = null;
      } else if (qty === 0) {
        status = "unavailable";
        statusLabel = "已售罄";
        stockCount = 0;
      } else if (dataSoldOut === "1" || !canonicalOrderUrl) {
        status = "unknown";
        statusLabel = "库存待核验";
        stockCount = null;
      } else {
        status = "available";
        statusLabel = `库存 ${qty}`;
        stockCount = qty;
      }
    } else if (explicitSoldOut) {
      status = "unavailable";
      statusLabel = "已售罄";
      stockCount = 0;
    } else if (explicitOrderable) {
      if (dataSoldOut === "1" || !canonicalOrderUrl) {
        status = "unknown";
        statusLabel = "库存待核验";
        stockCount = null;
      } else {
        status = "available";
        statusLabel = "可订购入口";
        stockCount = null;
      }
    } else {
      status = "unknown";
      statusLabel = "库存待核验";
      stockCount = null;
    }

    const regionTag = clean(card.querySelector(".pqs-region-tag")?.text || "");
    const { region, regions } = pqsRegionFromCard(card.getAttribute("data-country"), regionTag);
    const dataNetwork = clean(card.getAttribute("data-network") || "").toLowerCase();
    const policyTags = card.querySelectorAll(".pqs-policy-tag").map((el) => clean(el.text)).filter(Boolean);
    const blob = `${series} ${h3} ${policyTags.join(" ")} ${bandwidth || ""}`;
    const isHome =
      !hasExplicitNonResidential(blob) &&
      (["dynamic", "business"].includes(dataNetwork) ||
        /動態家寬|动态家宽|靜態商寬|静态商宽|HKT|HiNet|SeedNet|FPT|家寬|家宽|商寬|商宽|住宅/i.test(blob));
    const extractedRoute = extractRouteClausesFromText(blob);
    const route =
      extractedRoute ||
      (dataNetwork === "iplc" ? "IPLC" : dataNetwork === "cn2" ? "CN2" : dataNetwork === "dia" ? "DIA" : null);
    const noteEl = card.querySelector(".pqs-plan-note");
    const noteText = noteEl ? clean(noteEl.text) : "";

    records.push(
      baseRecord(source, result, {
        id: `${source.id}:pid:${pid}`,
        sourceUrl: "https://www.pqs.pw/index.php?m=pqs_orderform",
        name,
        category: isHome ? "home" : "vps",
        region,
        ...(regions.length ? { regions } : {}),
        route,
        hardware,
        bandwidth,
        price: `${startingFrom ? "起价 " : ""}${currency} ${amountText}/${cycleLabel}`,
        priceValue: amount,
        currency,
        status,
        statusLabel,
        stockCount,
        orderUrl: status === "available" ? canonicalOrderUrl : null,
        note: noteText || "官方 PQS 商店实时方案目录。",
        evidence: `Official PQS orderform PID=${pid}; type=${dataType || "unknown"}; soldout=${dataSoldOut || "unspecified"}; stockText=${stockText}; orderLink=${Boolean(canonicalOrderUrl)}`,
        raw: {
          pid,
          gid: clean(card.getAttribute("data-gid") || "") || null,
          type: dataType || null,
          series: series || null,
          country: clean(card.getAttribute("data-country") || "") || null,
          network: dataNetwork || null,
          policyTags,
          stockText
        }
      })
    );
  }
  if (!records.length) {
    throw new Error("PQS orderform returned no VPS plans");
  }
  return records;
}
