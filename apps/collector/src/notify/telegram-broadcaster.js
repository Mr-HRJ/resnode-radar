import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyProduct,
  describePricing,
  escapeHtml,
  formatCny,
  formatEventDelta,
  getAffiliateMeta,
  isTrustedProviderUrl,
  monthlyCny,
  providerBaseWeight,
  resolveProvider,
  safeUrl
} from "@resnode-radar/contracts";

const projectRoot = fileURLToPath(new URL("../../../../", import.meta.url));

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_PUSHED_IDS = 2_000;
const INITIAL_WINDOW_MS = 35 * 60 * 1000;
const INITIAL_MAX_ITEMS = 6;
const SINGLE_CARD_THRESHOLD = 5;

const SENSITIVE_TERMS_RE =
  /翻墙|科学上网|梯子|机场|shadowsocks|v2ray|vmess|vless|trojan|clash|hysteria|tuic|ssr|\bvpn\b|gfw|绕过封锁|破网|穿墙/gi;

export function beijingDayKey(nowMs = Date.now()) {
  const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(ts + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function sanitizeComplianceText(input) {
  return String(input ?? "")
    .replace(SENSITIVE_TERMS_RE, "跨境网络")
    .replace(/\s+/g, " ")
    .trim();
}

function writeAtomicStateJson(filePath, data) {
  mkdirSync(dirname(resolve(filePath)), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

function loadBroadcasterState(stateFilePath) {
  if (!existsSync(stateFilePath)) {
    return {
      exists: false,
      pushedEventIds: [],
      lastDailyBriefDay: null
    };
  }
  try {
    const raw = JSON.parse(readFileSync(stateFilePath, "utf8"));
    return {
      exists: true,
      pushedEventIds: Array.isArray(raw?.pushedEventIds)
        ? raw.pushedEventIds.filter((id) => typeof id === "string" && id.length > 0)
        : [],
      lastDailyBriefDay:
        typeof raw?.lastDailyBriefDay === "string" ? raw.lastDailyBriefDay : null
    };
  } catch {
    return {
      exists: false,
      pushedEventIds: [],
      lastDailyBriefDay: null
    };
  }
}

function normalizeSiteOrigin(siteOrigin = "https://vpsld.com") {
  const cleaned = safeUrl(siteOrigin) || "https://vpsld.com/";
  return cleaned.replace(/\/+$/, "");
}

function buildOutboundTelegramBuyUrl(ev, product, siteOrigin) {
  const origin = normalizeSiteOrigin(siteOrigin);
  const rawOrderUrl = safeUrl(ev?.orderUrl || product?.orderUrl || "");
  const providerId = typeof ev?.providerId === "string" ? ev.providerId.trim() : "";

  if (!providerId) {
    return rawOrderUrl || `${origin}/`;
  }

  const params = new URLSearchParams();
  const knownProv = resolveProvider(providerId);
  if (rawOrderUrl) {
    if (!knownProv || isTrustedProviderUrl(rawOrderUrl, knownProv)) {
      if (!knownProv || rawOrderUrl !== safeUrl(knownProv.website)) {
        params.set("to", rawOrderUrl);
      }
    }
  }
  if (typeof ev?.productId === "string" && ev.productId.trim()) {
    params.set("plan", ev.productId.trim().slice(0, 120));
  }
  params.set("src", "tg");
  return `${origin}/go/${encodeURIComponent(providerId)}?${params.toString()}`;
}

function buildInspectUrl(productId, siteOrigin) {
  const origin = normalizeSiteOrigin(siteOrigin);
  if (!productId || typeof productId !== "string" || !productId.trim()) {
    return `${origin}/`;
  }
  return `${origin}/?inspect=${encodeURIComponent(productId.trim())}`;
}

export function selectHighSignalEvents(events = []) {
  if (!Array.isArray(events)) return [];
  const selected = [];
  const seen = new Set();
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const id = typeof ev.id === "string" ? ev.id.trim() : "";
    if (!id || seen.has(id)) continue;

    if (ev.type === "restock") {
      seen.add(id);
      selected.push(ev);
      continue;
    }

    if (ev.type === "price") {
      const delta = formatEventDelta(ev);
      if (delta?.direction === "down") {
        seen.add(id);
        selected.push(ev);
      }
    }
  }
  return selected;
}

export function scoreEventPriority(ev, productsById = new Map()) {
  const product = productsById.get(ev?.productId) || null;
  const profile = product ? classifyProduct(product) : null;
  const textBlob = `${ev?.name || ""} ${ev?.region || ""} ${product?.route || ""} ${product?.note || ""}`;

  let score = 0;
  const isRes =
    Boolean(profile?.isResidential) ||
    /家宽|住宅|双\s*isp|dual\s*isp|\bisp\b/i.test(textBlob);
  const isCnOpt =
    Boolean(profile?.hasCnOpt) ||
    /cn2|gia|9929|cmin2|4837|cmi|大陆优化|回国优化/i.test(textBlob);

  if (isRes) score += 1_000;
  if (isCnOpt) score += 280;

  const stock = Number.isInteger(ev?.stockCount)
    ? ev.stockCount
    : Number.isInteger(product?.stockCount)
      ? product.stockCount
      : null;
  if (stock !== null && stock > 0 && stock <= 5) {
    score += 420;
  } else if (stock !== null && stock > 5 && stock <= 15) {
    score += 150;
  }

  if (ev?.type === "price") {
    const delta = formatEventDelta(ev);
    if (delta?.direction === "down" && Math.abs(delta.pct) >= 15) {
      score += 180;
    }
  } else if (ev?.type === "restock") {
    score += 80;
  }

  score += providerBaseWeight(ev?.providerId) * 5;
  return score;
}

function sortEventsByPriority(events, productsById = new Map()) {
  return [...events].sort((a, b) => {
    const scoreDiff = scoreEventPriority(b, productsById) - scoreEventPriority(a, productsById);
    if (scoreDiff !== 0) return scoreDiff;
    const timeA = Date.parse(a?.at || "") || 0;
    const timeB = Date.parse(b?.at || "") || 0;
    if (timeB !== timeA) return timeB - timeA;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
}

export function formatTelegramRestockCard(
  ev,
  {
    productsById = new Map(),
    exchangeRates = null,
    siteOrigin = "https://vpsld.com",
    affiliateOverrides = null
  } = {}
) {
  const product = productsById.get(ev?.productId) || null;
  const profile = product ? classifyProduct(product) : null;
  const delta = ev?.type === "price" ? formatEventDelta(ev) : null;
  const affMeta = getAffiliateMeta(ev?.providerId || "", affiliateOverrides);

  const badgeParts = [];
  if (ev?.type === "price" && delta?.direction === "down") {
    badgeParts.push(`📉 <b>价格下调预警 (${escapeHtml(delta.label)})</b>`);
  } else {
    badgeParts.push("🟢 <b>现货补货预警</b>");
  }
  if (profile?.isResidential) {
    badgeParts.push(profile.isDualIsp ? "🏠 家宽·双ISP" : "🏠 真家宽·ISP");
  } else if (profile?.hasCnOpt) {
    badgeParts.push("⚡ 回国优化");
  }

  const stock = Number.isInteger(ev?.stockCount)
    ? ev.stockCount
    : Number.isInteger(product?.stockCount)
      ? product.stockCount
      : null;
  if (stock !== null && stock > 0 && stock <= 5) {
    badgeParts.push(`🔥 仅剩 ${stock} 台`);
  }

  const providerName = ev?.provider || product?.provider || ev?.providerId || "未知商家";
  const planName = ev?.name || product?.name || ev?.productId || "未命名套餐";
  const regionText = [ev?.region || product?.region, product?.route].filter(Boolean).join(" · ");

  let priceLine;
  if (ev?.type === "price" && delta?.direction === "down") {
    const prevLabel = ev.previousPrice || String(ev.previousPriceValue ?? "-");
    const currLabel = ev.price || product?.price || String(ev.priceValue ?? "-");
    priceLine = `💰 账单: <s>${escapeHtml(prevLabel)}</s> → <b>${escapeHtml(currLabel)}</b> (${escapeHtml(delta.label)})`;
  } else {
    const pricing = product && exchangeRates ? describePricing(product, exchangeRates) : null;
    const rawPrice = ev?.price || product?.price || "-";
    const cnyAddon =
      pricing?.cnyTone === "ok" && pricing.cnyLabel && !/^CNY|^￥|^¥/i.test(rawPrice.trim())
        ? ` (${escapeHtml(pricing.cnyLabel)})`
        : "";
    priceLine = `💰 账单: <b>${escapeHtml(rawPrice)}</b>${cnyAddon}`;
  }

  const lines = [
    badgeParts.join(" · "),
    `🏢 商家: <b>${escapeHtml(providerName)}</b>`,
    `📦 套餐: <b>${escapeHtml(planName)}</b>`
  ];
  if (regionText) {
    lines.push(`🌏 线路: ${escapeHtml(regionText)}`);
  }
  if (product?.hardware) {
    const specLine = [product.hardware, product.bandwidth].filter(Boolean).join(" · ");
    lines.push(`⚙️ 配置: ${escapeHtml(specLine)}`);
  }
  lines.push(priceLine);
  if (stock !== null && stock > 0) {
    lines.push(`📊 库存: ${stock} 台`);
  }
  if (affMeta.hasPromo && affMeta.promoCode) {
    const promoNote = affMeta.promoLabel ? ` (${escapeHtml(affMeta.promoLabel)})` : "";
    lines.push(`🎁 优惠码: <code>${escapeHtml(affMeta.promoCode)}</code>${promoNote}`);
  }

  const buyUrl = buildOutboundTelegramBuyUrl(ev, product, siteOrigin);
  const inspectUrl = buildInspectUrl(ev?.productId || product?.id || "", siteOrigin);

  return {
    text: lines.join("\n"),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    buyUrl,
    inspectUrl,
    promoCode: affMeta.promoCode || "",
    reply_markup: {
      inline_keyboard: [
        [{ text: "🛒 立即抢购（官方直达）", url: buyUrl }],
        [{ text: "📊 路由审计与平替对比", url: inspectUrl }]
      ]
    }
  };
}

export function formatTelegramBatchDigestCards(
  events,
  {
    productsById = new Map(),
    siteOrigin = "https://vpsld.com",
    affiliateOverrides = null
  } = {}
) {
  const prioritized = sortEventsByPriority(events, productsById);
  if (prioritized.length === 0) return [];

  const maxPerCard = Math.min(8, Math.max(4, Math.ceil(prioritized.length / 2)));
  const cardGroups = [prioritized.slice(0, maxPerCard)];
  if (prioritized.length > maxPerCard) {
    cardGroups.push(prioritized.slice(maxPerCard, maxPerCard * 2));
  }
  const omittedCount = Math.max(0, prioritized.length - maxPerCard * 2);
  const origin = normalizeSiteOrigin(siteOrigin);

  return cardGroups.map((group, idx) => {
    const totalCards = cardGroups.length;
    const header =
      totalCards > 1
        ? `📡 <b>VPS雷达 · 批量补货与降价精选 (${idx + 1}/${totalCards})</b>`
        : `📡 <b>VPS雷达 · 批量补货与降价精选 (共 ${prioritized.length} 款)</b>`;

    const itemLines = group.map((ev, itemIndex) => {
      const product = productsById.get(ev.productId) || null;
      const profile = product ? classifyProduct(product) : null;
      const delta = ev.type === "price" ? formatEventDelta(ev) : null;
      const affMeta = getAffiliateMeta(ev.providerId || "", affiliateOverrides);
      const buyUrl = buildOutboundTelegramBuyUrl(ev, product, origin);
      const tag = profile?.isResidential
        ? "[家宽]"
        : profile?.hasCnOpt
          ? "[优化]"
          : "[现货]";
      const eventBadge =
        ev.type === "price" && delta?.direction === "down" ? `📉${delta.label}` : "🟢补货";
      const promoSnippet =
        affMeta.hasPromo && affMeta.promoCode
          ? ` | 优惠码: <code>${escapeHtml(affMeta.promoCode)}</code>`
          : "";
      const regionPart = ev.region || product?.region ? ` · ${escapeHtml(ev.region || product.region)}` : "";
      return `${itemIndex + 1}. ${eventBadge} ${tag} <b>${escapeHtml(ev.provider || ev.providerId || "商家")}</b> · <a href="${escapeHtml(buyUrl)}">${escapeHtml(ev.name || ev.productId)}</a>${regionPart} · <b>${escapeHtml(ev.price || "-")}</b>${promoSnippet}`;
    });

    if (idx === cardGroups.length - 1 && omittedCount > 0) {
      itemLines.push(`\n➕ 另有 ${omittedCount} 款异动已同步至工作台实时看板。`);
    }

    const leadEvent = group[0];
    const leadProduct = productsById.get(leadEvent?.productId) || null;
    const buyUrl = buildOutboundTelegramBuyUrl(leadEvent, leadProduct, origin);
    const inspectUrl = buildInspectUrl(leadEvent?.productId || "", origin);

    return {
      text: `${header}\n\n${itemLines.join("\n")}`,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      buyUrl,
      inspectUrl,
      eventIds: group.map((ev) => ev.id),
      reply_markup: {
        inline_keyboard: [
          [{ text: "🛒 立即抢购（官方直达）", url: buyUrl }],
          [{ text: "📊 路由审计与平替对比", url: inspectUrl }]
        ]
      }
    };
  });
}

export function buildDailyCommunityBrief(
  payload,
  { siteOrigin = "https://vpsld.com", nowMs } = {}
) {
  const origin = normalizeSiteOrigin(siteOrigin);
  const products = Array.isArray(payload?.products) ? payload.products : [];
  const events = Array.isArray(payload?.events) ? payload.events : [];
  const exchangeRates = payload?.exchangeRates || null;
  const refNow = Number.isFinite(nowMs)
    ? nowMs
    : Number.isFinite(Date.parse(payload?.generatedAt || ""))
      ? Date.parse(payload.generatedAt)
      : Date.now();
  const dayLabel = beijingDayKey(refNow);

  const available = products.filter((p) => p?.status === "available");
  const withCny = available.map((p) => {
    const profile = classifyProduct(p);
    const cny = monthlyCny(p, exchangeRates, refNow);
    return { product: p, profile, cny };
  });

  const sortByPriceThenWeight = (a, b) => {
    const aHas = Number.isFinite(a.cny) && a.cny > 0;
    const bHas = Number.isFinite(b.cny) && b.cny > 0;
    if (aHas && bHas && Math.abs(a.cny - b.cny) > 0.01) return a.cny - b.cny;
    if (aHas !== bHas) return aHas ? -1 : 1;
    return providerBaseWeight(b.product.providerId) - providerBaseWeight(a.product.providerId);
  };

  const residentialInStock = withCny
    .filter((item) => item.profile.isResidential)
    .sort(sortByPriceThenWeight);
  const cnOptInStock = withCny
    .filter((item) => !item.profile.isResidential && item.profile.hasCnOpt)
    .sort(sortByPriceThenWeight);

  const dayAgoMs = refNow - 24 * 60 * 60 * 1000;
  const productsById = new Map(products.map((p) => [p.id, p]));
  const recentHighSignal = sortEventsByPriority(
    selectHighSignalEvents(events).filter((ev) => {
      const ts = Date.parse(ev?.at || "");
      return Number.isFinite(ts) ? ts >= dayAgoMs : true;
    }),
    productsById
  );

  const formatPlanBullet = (item, index) => {
    const p = item.product;
    const provider = sanitizeComplianceText(p.provider || p.providerId || "海外云商");
    const name = sanitizeComplianceText(p.name || "标准云主机");
    const region = sanitizeComplianceText(p.region || "海外节点");
    const priceLabel =
      Number.isFinite(item.cny) && item.cny > 0
        ? `${sanitizeComplianceText(p.price)} (约 ${formatCny(item.cny)}/月)`
        : sanitizeComplianceText(p.price || "按官网账单");
    return `${index + 1}. ${provider} · ${name} [${region}] — ${priceLabel}`;
  };

  const lines = [
    "【VPS雷达 · 今日海外跨境节点现货早报】",
    `日期：${dayLabel}（北京时间）`,
    `大盘快照：在售现货 ${available.length} 款 | 原生ISP家宽 ${residentialInStock.length} 款 | CN2/9929/CMIN2 直连优化 ${cnOptInStock.length} 款`,
    "",
    "一、跨境电商 / 店铺运营 ISP 住宅网络现货精选："
  ];

  if (residentialInStock.length === 0) {
    lines.push("暂无在售 ISP 住宅套餐，请留意频道补货提醒。");
  } else {
    for (const [idx, item] of residentialInStock.slice(0, 3).entries()) {
      lines.push(formatPlanBullet(item, idx));
    }
  }

  lines.push("", "二、远程开发 / 建站运维 CN2·9929 线路优化现货：");
  if (cnOptInStock.length === 0) {
    lines.push("暂无在售回国优化线路现货。");
  } else {
    for (const [idx, item] of cnOptInStock.slice(0, 3).entries()) {
      lines.push(formatPlanBullet(item, idx));
    }
  }

  lines.push("", "三、近 24 小时补货与价格下调动态：");
  if (recentHighSignal.length === 0) {
    lines.push("近 24 小时暂无新增补货或降价异动。");
  } else {
    for (const [idx, ev] of recentHighSignal.slice(0, 3).entries()) {
      const tag = ev.type === "price" ? "降价" : "补货";
      const prov = sanitizeComplianceText(ev.provider || ev.providerId || "云服务商");
      const name = sanitizeComplianceText(ev.name || ev.productId);
      const price = sanitizeComplianceText(ev.price || "-");
      lines.push(`${idx + 1}. [${tag}] ${prov} · ${name} — ${price}`);
    }
  }

  lines.push(
    "",
    "适用场景：跨境电商多店铺合规网络、海外社媒品牌运营、外贸独立站托管与开发测试。",
    `实时库存检索与平替对比：${origin}/`
  );

  return lines.join("\n");
}

async function sendTelegramApiMessage({
  botToken,
  chatId,
  text,
  parseMode = undefined,
  replyMarkup = undefined,
  disableWebPagePreview = true,
  fetchImpl = globalThis.fetch
}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable for Telegram Bot API");
  }
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const body = {
    chat_id: chatId,
    text,
    disable_web_page_preview: disableWebPagePreview
  };
  if (parseMode) body.parse_mode = parseMode;
  if (replyMarkup) body.reply_markup = replyMarkup;

  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body)
  });

  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok || parsed?.ok === false) {
    const desc = parsed?.description || `HTTP ${response.status}`;
    throw new Error(`Telegram sendMessage failed: ${desc}`);
  }
  return parsed;
}

export async function broadcastSnapshotEvents(payload, options = {}) {
  const stateDir = resolve(options.stateDir || join(projectRoot, "data/state"));
  const stateFilePath = join(stateDir, "tg-pushed-events.json");
  const botToken = String(options.botToken ?? process.env.TG_BOT_TOKEN ?? "").trim();
  const channelId = String(options.channelId ?? process.env.TG_CHANNEL_ID ?? "").trim();
  const adminChatId = String(options.adminChatId ?? process.env.TG_ADMIN_CHAT_ID ?? "").trim();
  const siteOrigin = normalizeSiteOrigin(
    options.siteOrigin || process.env.SITE_ORIGIN || "https://vpsld.com"
  );
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const logger = options.logger || console;
  const affiliateOverrides = options.affiliateOverrides || null;

  const refNowMs = Number.isFinite(options.nowMs)
    ? options.nowMs
    : Number.isFinite(Date.parse(payload?.generatedAt || ""))
      ? Date.parse(payload.generatedAt)
      : Date.now();

  const allEvents = Array.isArray(payload?.events) ? payload.events : [];
  const products = Array.isArray(payload?.products) ? payload.products : [];
  const productsById = new Map(products.filter((p) => p?.id).map((p) => [p.id, p]));
  const highSignalEvents = selectHighSignalEvents(allEvents);

  const priorState = loadBroadcasterState(stateFilePath);
  const pushedSet = new Set(priorState.pushedEventIds);

  let candidateEvents = [];
  const baselineIdsToRecord = [];

  if (!priorState.exists) {
    for (const ev of allEvents) {
      if (typeof ev?.id === "string" && ev.id.trim()) {
        baselineIdsToRecord.push(ev.id.trim());
      }
    }
    const recentInitial = highSignalEvents.filter((ev) => {
      const eventMs = Date.parse(ev?.at || "");
      if (!Number.isFinite(eventMs)) return false;
      const ageMs = refNowMs - eventMs;
      return ageMs >= -5 * 60 * 1000 && ageMs <= INITIAL_WINDOW_MS;
    });
    candidateEvents = sortEventsByPriority(recentInitial, productsById).slice(
      0,
      INITIAL_MAX_ITEMS
    );
  } else {
    const unseen = highSignalEvents.filter((ev) => !pushedSet.has(ev.id));
    candidateEvents = sortEventsByPriority(unseen, productsById);
  }

  const candidateIdSet = new Set(candidateEvents.map((ev) => ev.id));
  const nextPushedIds = [...priorState.pushedEventIds];
  const appendUniqueIds = (ids) => {
    for (const id of ids) {
      if (!id || pushedSet.has(id)) continue;
      pushedSet.add(id);
      nextPushedIds.push(id);
    }
  };

  if (!priorState.exists) {
    // Always record skipped older baseline IDs so first boot never floods historical events
    appendUniqueIds(baselineIdsToRecord.filter((id) => !candidateIdSet.has(id)));
  }

  let sentChannelMessages = 0;
  const pushedCandidateIds = [];

  if (botToken && channelId && candidateEvents.length > 0) {
    if (candidateEvents.length <= SINGLE_CARD_THRESHOLD) {
      for (const ev of candidateEvents) {
        const card = formatTelegramRestockCard(ev, {
          productsById,
          exchangeRates: payload?.exchangeRates || null,
          siteOrigin,
          affiliateOverrides
        });
        await sendTelegramApiMessage({
          botToken,
          chatId: channelId,
          text: card.text,
          parseMode: card.parse_mode,
          replyMarkup: card.reply_markup,
          fetchImpl
        });
        sentChannelMessages += 1;
        pushedCandidateIds.push(ev.id);
      }
    } else {
      const digestCards = formatTelegramBatchDigestCards(candidateEvents, {
        productsById,
        siteOrigin,
        affiliateOverrides
      });
      for (const card of digestCards) {
        await sendTelegramApiMessage({
          botToken,
          chatId: channelId,
          text: card.text,
          parseMode: card.parse_mode,
          replyMarkup: card.reply_markup,
          fetchImpl
        });
        sentChannelMessages += 1;
      }
      for (const ev of candidateEvents) {
        pushedCandidateIds.push(ev.id);
      }
    }
    appendUniqueIds(pushedCandidateIds);
  } else if (!channelId && !priorState.exists) {
    // If only admin brief is configured with no public channel, baseline all current events cleanly
    appendUniqueIds(candidateEvents.map((ev) => ev.id));
  }

  let dailyBriefSent = false;
  let lastDailyBriefDay = priorState.lastDailyBriefDay;
  const todayKey = beijingDayKey(refNowMs);

  if (botToken && adminChatId && lastDailyBriefDay !== todayKey) {
    const briefText = buildDailyCommunityBrief(payload, {
      siteOrigin,
      nowMs: refNowMs
    });
    await sendTelegramApiMessage({
      botToken,
      chatId: adminChatId,
      text: briefText,
      disableWebPagePreview: true,
      fetchImpl
    });
    dailyBriefSent = true;
    lastDailyBriefDay = todayKey;
  }

  const trimmedIds = nextPushedIds.slice(-MAX_PUSHED_IDS);
  writeAtomicStateJson(stateFilePath, {
    schemaVersion: 1,
    updatedAt: new Date(refNowMs).toISOString(),
    pushedEventIds: trimmedIds,
    lastDailyBriefDay
  });

  if (sentChannelMessages > 0 || dailyBriefSent) {
    logger.log?.(
      `[tg-broadcaster] Sent ${sentChannelMessages} channel message(s) (${pushedCandidateIds.length} event(s)), dailyBrief=${dailyBriefSent}.`
    );
  }

  return {
    initialBaseline: !priorState.exists,
    qualifyingCount: candidateEvents.length,
    pushedEventCount: pushedCandidateIds.length,
    sentChannelMessages,
    dailyBriefSent,
    stateFilePath
  };
}
