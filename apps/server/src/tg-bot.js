import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import * as contracts from "@resnode-radar/contracts";
import {
  buildEventIndex,
  buildGoUrl,
  comparePrices,
  escapeHtml,
  formatPriceLabel,
  getAffiliateMeta,
  isTrustedProviderUrl,
  matchesRegion,
  normalizeProduct,
  normalizeSearch,
  plain,
  providers
} from "@resnode-radar/contracts";

const decodeCompactToFull =
  contracts.decodeCompactToFull || contracts.decodeCompactSnapshot;

const DEFAULT_CACHE_TTL_MS = 15_000;
const inventoryCache = new Map();

const REGION_ALIASES = new Map([
  ["us", { code: "US", label: "美国" }],
  ["usa", { code: "US", label: "美国" }],
  ["美国", { code: "US", label: "美国" }],
  ["hk", { code: "HK", label: "香港" }],
  ["cnhk", { code: "HK", label: "香港" }],
  ["香港", { code: "HK", label: "香港" }],
  ["jp", { code: "JP", label: "日本" }],
  ["日本", { code: "JP", label: "日本" }],
  ["tw", { code: "TW", label: "台湾" }],
  ["cntw", { code: "TW", label: "台湾" }],
  ["台湾", { code: "TW", label: "台湾" }],
  ["sg", { code: "SG", label: "新加坡" }],
  ["新加坡", { code: "SG", label: "新加坡" }],
  ["uk", { code: "GB", label: "英国" }],
  ["gb", { code: "GB", label: "英国" }],
  ["英国", { code: "GB", label: "英国" }],
  ["de", { code: "DE", label: "德国" }],
  ["德国", { code: "DE", label: "德国" }],
  ["kr", { code: "KR", label: "韩国" }],
  ["韩国", { code: "KR", label: "韩国" }],
  ["eu", { code: "EU", label: "欧洲" }],
  ["欧洲", { code: "EU", label: "欧洲" }],
  ["apac", { code: "APAC", label: "亚太" }],
  ["亚太", { code: "APAC", label: "亚太" }]
]);

const SUBMISSION_TYPE_LABELS = {
  inclusion: "免费收录申请",
  affiliate: "Affiliate 对接",
  sponsor: "置顶赞助合作",
  review: "深度测评邀约"
};

export function clearTelegramInventoryCache() {
  inventoryCache.clear();
}

function candidateSnapshotPaths(latestJsonPath, snapshotPath, dataRoot = "") {
  if (!snapshotPath || typeof snapshotPath !== "string") return [];
  if (isAbsolute(snapshotPath)) return [snapshotPath];
  const stripped = snapshotPath.replace(/^data\//, "");
  const latestDir = dirname(latestJsonPath);
  const candidates = [];
  if (dataRoot) {
    candidates.push(resolve(dataRoot, snapshotPath));
    candidates.push(resolve(dataRoot, stripped));
  }
  candidates.push(resolve(latestDir, snapshotPath));
  candidates.push(resolve(latestDir, "..", stripped));
  candidates.push(resolve(latestDir, "..", "..", snapshotPath));
  candidates.push(resolve(process.cwd(), snapshotPath));
  return [...new Set(candidates)];
}

async function readFirstJson(paths) {
  let lastErr = null;
  for (const p of paths) {
    try {
      const raw = await readFile(p, "utf8");
      return JSON.parse(raw);
    } catch (err) {
      lastErr = err;
      if (err?.code !== "ENOENT") throw err;
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

function normalizeInventoryDocument(doc, nowMs) {
  if (!doc || typeof doc !== "object") return { products: [], generatedAt: null };
  const fullDoc = doc.schemaVersion === 2 ? decodeCompactToFull(doc) : doc;
  const exchangeRates = fullDoc.exchangeRates || null;
  const eventIndex = buildEventIndex(fullDoc.events || []);
  const rawProducts = Array.isArray(fullDoc.products) ? fullDoc.products : [];
  const products = rawProducts.map((item, index) =>
    normalizeProduct(item, index, exchangeRates, eventIndex, nowMs)
  );
  return {
    products,
    generatedAt: fullDoc.generatedAt || fullDoc.publishedAt || null
  };
}

async function loadInventory(options = {}) {
  const nowMs = typeof options.now === "function" ? options.now() : Date.now();
  const ttlMs = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const explicitProductsPath = options.productsJsonPath || "";
  const explicitLatestPath = options.latestJsonPath || "";

  const cacheKey = `${explicitLatestPath}|${explicitProductsPath}`;
  const cached = inventoryCache.get(cacheKey);
  if (cached && nowMs < cached.expiresAt) {
    return cached.data;
  }

  let doc = null;

  // Prefer explicit productsJsonPath when directly supplied without latestJsonPath
  if (explicitProductsPath && !explicitLatestPath) {
    try {
      const raw = await readFile(explicitProductsPath, "utf8");
      doc = JSON.parse(raw);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  } else {
    const latestPath =
      explicitLatestPath || process.env.PULSE_LATEST_JSON || "data/v2/latest.json";
    try {
      const pointerRaw = await readFile(latestPath, "utf8");
      const pointer = JSON.parse(pointerRaw);
      const snapCandidates = candidateSnapshotPaths(
        latestPath,
        pointer?.snapshotPath,
        options.dataRoot
      );
      const compactDoc = await readFirstJson(snapCandidates);
      if (compactDoc) {
        doc = decodeCompactToFull(compactDoc);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }

    if (!doc) {
      const fallbackProducts = [];
      if (explicitProductsPath) fallbackProducts.push(explicitProductsPath);
      if (explicitLatestPath) {
        fallbackProducts.push(resolve(dirname(explicitLatestPath), "..", "products.json"));
        fallbackProducts.push(resolve(dirname(explicitLatestPath), "products.json"));
      } else {
        fallbackProducts.push(process.env.PRODUCTS_JSON || "data/products.json");
      }
      try {
        doc = await readFirstJson(fallbackProducts);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }
  }

  const normalized = normalizeInventoryDocument(doc, nowMs);
  if (inventoryCache.size > 16) inventoryCache.clear();
  inventoryCache.set(cacheKey, {
    expiresAt: nowMs + Math.max(0, ttlMs),
    data: normalized
  });
  return normalized;
}

function sortBotPlans(plans) {
  return [...plans].sort((a, b) => {
    const exactA = a._isExactStock ? 1 : 0;
    const exactB = b._isExactStock ? 1 : 0;
    if (exactA !== exactB) return exactB - exactA;
    const cnyA = Number.isFinite(a._pricing?.cnyMonthly) ? a._pricing.cnyMonthly : Infinity;
    const cnyB = Number.isFinite(b._pricing?.cnyMonthly) ? b._pricing.cnyMonthly : Infinity;
    if (cnyA !== cnyB) return cnyA - cnyB;
    return comparePrices(a, b) || a._idx - b._idx;
  });
}

function buildPlanGoLink(plan, siteOrigin) {
  const providerId = plan._providerId;
  const rawTarget = plan.productUrl || plan.sourceUrl || "";
  const trustedTarget =
    rawTarget && isTrustedProviderUrl(rawTarget, providerId) ? rawTarget : "";
  const goUrl = buildGoUrl(providerId, {
    targetUrl: trustedTarget,
    productId: plan.id || "",
    src: "tg",
    basePath: `${siteOrigin}/go`
  });
  if (goUrl && /^https?:\/\//i.test(goUrl)) return goUrl;
  return `${siteOrigin}/?view=terminal&q=${encodeURIComponent(plan._providerName || plan.id || "")}`;
}

function formatPlanListReply({
  headerTitle,
  subtitle,
  plans,
  totalMatched,
  siteOrigin,
  terminalUrl,
  affiliateOverrides
}) {
  const topPlans = sortBotPlans(plans).slice(0, 5);
  const lines = [`<b>${escapeHtml(headerTitle)}</b>`, subtitle];

  const keyboardRows = [];
  topPlans.forEach((plan, idx) => {
    const goUrl = buildPlanGoLink(plan, siteOrigin);
    const affMeta = getAffiliateMeta(plan._providerId, affiliateOverrides);
    const priceLabel = plan._pricing?.displayLabel || formatPriceLabel(plan);
    const cnyLabel = plan._pricing?.cnyLabel || "原币种计费";
    const stockLabel = plan._isExactStock
      ? `现货 ${plan.stockCount} 台`
      : `有货 (${plain(plan.evidenceLevel?.label) || "已核验"})`;
    const locLabel =
      plan._location?.shortLabel ||
      (plan._regions?.length ? plan._regions.join("/") : plain(plan.region)) ||
      "多地区";
    const planTitle = plain(plan.name) || plan.id || "套餐";

    let block =
      `\n${idx + 1}. <b>[${escapeHtml(plan._providerName)}] ${escapeHtml(planTitle)}</b>\n` +
      `   📍 ${escapeHtml(locLabel)} ｜ 💰 <code>${escapeHtml(priceLabel)}</code>（${escapeHtml(cnyLabel)}）｜ 📦 ${escapeHtml(stockLabel)}`;

    if (affMeta?.hasPromo && affMeta.promoCode) {
      block += `\n   🎟 优惠码: <code>${escapeHtml(affMeta.promoCode)}</code>`;
    }
    block += `\n   🔗 <a href="${escapeHtml(goUrl)}">直达购买</a>`;
    lines.push(block);

    keyboardRows.push([
      {
        text: `🛒 ${plan._providerName} · ${planTitle} (${priceLabel})`.slice(0, 62),
        url: goUrl
      }
    ]);
  });

  if (totalMatched > topPlans.length) {
    lines.push(
      `\n📊 共匹配 <b>${totalMatched}</b> 款在售方案，展示前 ${topPlans.length} 款优选结果。`
    );
  }
  lines.push(`\n🖥 <a href="${escapeHtml(terminalUrl)}">在 ResNode Radar 终端查看完整参数</a>`);

  keyboardRows.push([
    {
      text: "📡 打开终端完整筛选",
      url: terminalUrl
    }
  ]);

  return {
    text: lines.filter(Boolean).join("\n"),
    reply_markup: {
      inline_keyboard: keyboardRows
    }
  };
}

function matchStockQuery(products, rawQuery) {
  const qNorm = normalizeSearch(rawQuery);
  const tokens = qNorm.split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];

  const matchedProviderIds = new Set();
  for (const prov of providers) {
    const provBlob = normalizeSearch(
      [prov.id, prov.name, ...(prov.aliases || []), ...(prov.inventoryNames || [])].join(" ")
    );
    if (tokens.every((t) => provBlob.includes(t))) {
      matchedProviderIds.add(prov.id);
    }
  }

  return products.filter((p) => {
    if (p.diagnostic || p.status !== "available") return false;
    if (matchedProviderIds.has(p._providerId)) return true;
    const haystack = `${p._providerId} ${normalizeSearch(p._providerName)} ${p._search || ""}`;
    return tokens.every((t) => haystack.includes(t));
  });
}

function buildHelpReply(siteOrigin) {
  const terminalUrl = `${siteOrigin}/?view=terminal`;
  const homeUrl = `${siteOrigin}/?view=terminal&track=home`;
  const text = [
    "<b>📡 ResNode Radar · 实时库存与家宽雷达</b>",
    "专注真家宽双ISP、CN2 GIA / 9929 / CMIN2 回国优化与高性价比 VPS 实时库存核验。",
    "",
    "<b>可用指令：</b>",
    "• <code>/stock &lt;商家或关键词&gt;</code> — 查询在售现货（例：<code>/stock dmit</code>、<code>/stock 9929</code>）",
    "• <code>/home [地区]</code> — 查询真家宽/ISP现货（例：<code>/home</code>、<code>/home US</code>、<code>/home HK</code>、<code>/home UK</code>）",
    "• <code>/help</code> — 查看指令说明",
    "",
    `🌐 网页终端：<a href="${escapeHtml(terminalUrl)}">${escapeHtml(siteOrigin)}</a>`
  ].join("\n");

  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: "📡 打开实时库存终端", url: terminalUrl },
          { text: "🏠 真家宽专区", url: homeUrl }
        ]
      ]
    }
  };
}

async function postTelegramMessage(botToken, payload, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "fetch unavailable" };
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 4000;
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  });
  return { ok: response.ok, status: response.status };
}

export async function handleTelegramUpdate(update, options = {}) {
  const msg = update?.message || update?.edited_message;
  const chatId = msg?.chat?.id;
  const rawText = typeof msg?.text === "string" ? msg.text.trim() : "";

  if (!chatId || !rawText.startsWith("/")) {
    return { ok: true, ignored: true };
  }

  const cmdMatch = rawText.match(/^\/([a-z0-9_]+)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!cmdMatch) {
    return { ok: true, ignored: true };
  }

  const command = cmdMatch[1].toLowerCase();
  const targetBot = (cmdMatch[2] || "").toLowerCase();
  const expectedBot = String(options.botUsername ?? process.env.TG_BOT_USERNAME ?? "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
  if (targetBot && expectedBot && targetBot !== expectedBot) {
    return { ok: true, ignored: true };
  }

  if (!["start", "help", "stock", "home"].includes(command)) {
    return { ok: true, ignored: true };
  }

  const argText = (cmdMatch[3] || "").trim();
  const siteOrigin = String(
    options.siteOrigin || process.env.SITE_ORIGIN || "https://vpsld.com"
  ).replace(/\/+$/, "");

  let formatted;

  if (command === "start" || command === "help") {
    formatted = buildHelpReply(siteOrigin);
  } else if (command === "stock") {
    if (!argText) {
      const terminalUrl = `${siteOrigin}/?view=terminal`;
      formatted = {
        text: [
          "<b>🔎 请输入商家名称、线路或地区关键词</b>",
          "用法示例：<code>/stock dmit</code> ｜ <code>/stock gia</code> ｜ <code>/stock hk</code>",
          `也可直接打开 <a href="${escapeHtml(terminalUrl)}">ResNode Radar 终端</a> 组合筛选。`
        ].join("\n"),
        reply_markup: {
          inline_keyboard: [[{ text: "📡 打开实时库存终端", url: terminalUrl }]]
        }
      };
    } else {
      const { products } = await loadInventory(options);
      const matched = matchStockQuery(products, argText);
      const terminalUrl = `${siteOrigin}/?view=terminal&q=${encodeURIComponent(argText)}`;
      if (matched.length === 0) {
        formatted = {
          text: [
            `<b>📡 库存查询：<code>${escapeHtml(argText)}</code></b>`,
            "当前暂无匹配的<b>有货 (available)</b> 方案，可能已售罄或关键词未命中。",
            `前往 <a href="${escapeHtml(terminalUrl)}">网页终端查看补货动态与全部归档套餐</a>。`
          ].join("\n"),
          reply_markup: {
            inline_keyboard: [[{ text: "📡 查看完整库存与补货历史", url: terminalUrl }]]
          }
        };
      } else {
        formatted = formatPlanListReply({
          headerTitle: `📡 现货雷达 · "${argText}"`,
          subtitle: `筛选条件：<code>status=available</code> ｜ 按精确余量与月均人民币优选`,
          plans: matched,
          totalMatched: matched.length,
          siteOrigin,
          terminalUrl,
          affiliateOverrides: options.affiliateOverrides
        });
      }
    }
  } else if (command === "home") {
    const { products } = await loadInventory(options);
    const rawRegion = argText.trim();
    const aliasInfo = rawRegion ? REGION_ALIASES.get(rawRegion.toLowerCase()) : null;

    const availableHome = products.filter((p) => {
      if (p.diagnostic || p.status !== "available") return false;
      const isHome = Boolean(p._classify?.isResidential || p.category === "home");
      if (!isHome) return false;
      if (!rawRegion || rawRegion.toLowerCase() === "all") return true;
      if (aliasInfo) return matchesRegion(p, aliasInfo.code);
      if (matchesRegion(p, rawRegion.toUpperCase())) return true;
      const normArg = normalizeSearch(rawRegion);
      return Boolean(normArg && (p._search || "").includes(normArg));
    });

    const terminalParams = new URLSearchParams({ view: "terminal", track: "home" });
    if (aliasInfo) terminalParams.set("region", aliasInfo.code);
    else if (rawRegion && rawRegion.toLowerCase() !== "all") terminalParams.set("q", rawRegion);
    const terminalUrl = `${siteOrigin}/?${terminalParams.toString()}`;
    const regionTitle = aliasInfo
      ? `${aliasInfo.label} (${aliasInfo.code})`
      : rawRegion
        ? rawRegion.toUpperCase()
        : "全部地区";

    if (availableHome.length === 0) {
      formatted = {
        text: [
          `<b>🏠 真家宽 / ISP 现货 · ${escapeHtml(regionTitle)}</b>`,
          `当前暂无 <code>${escapeHtml(regionTitle)}</code> 在售家宽方案。`,
          `可尝试 <code>/home US</code>、<code>/home HK</code>、<code>/home TW</code> 或打开 <a href="${escapeHtml(terminalUrl)}">网页终端</a> 查看补货事件。`
        ].join("\n"),
        reply_markup: {
          inline_keyboard: [[{ text: "🏠 打开真家宽筛选终端", url: terminalUrl }]]
        }
      };
    } else {
      formatted = formatPlanListReply({
        headerTitle: `🏠 真家宽 / 双ISP 现货 · ${regionTitle}`,
        subtitle: `筛选条件：<code>track=home</code>${aliasInfo ? ` · <code>region=${escapeHtml(aliasInfo.code)}</code>` : ""}`,
        plans: availableHome,
        totalMatched: availableHome.length,
        siteOrigin,
        terminalUrl,
        affiliateOverrides: options.affiliateOverrides
      });
    }
  }

  const webhookPayload = {
    method: "sendMessage",
    chat_id: chatId,
    text: formatted.text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: formatted.reply_markup
  };

  const botToken = String(options.botToken ?? process.env.TG_BOT_TOKEN ?? "").trim();
  const shouldSendViaApi = Boolean(botToken) && options.sendViaApi !== false;

  if (shouldSendViaApi) {
    const apiBody = {
      chat_id: chatId,
      text: formatted.text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: formatted.reply_markup
    };
    try {
      await postTelegramMessage(botToken, apiBody, options);
      if (options.webhookMode) {
        return { ok: true, sentViaApi: true, chat_id: chatId };
      }
    } catch (err) {
      console.error("Telegram sendMessage API failed, falling back to webhook payload:", err?.message || "UNKNOWN");
    }
  }

  return webhookPayload;
}

export async function notifyAdminSubmission(submission, options = {}) {
  const botToken = String(options.botToken ?? process.env.TG_BOT_TOKEN ?? "").trim();
  const adminChatId = String(options.adminChatId ?? process.env.TG_ADMIN_CHAT_ID ?? "").trim();
  if (!botToken || !adminChatId) {
    return { ok: false, skipped: true, reason: "missing_config" };
  }

  const typeLabel = SUBMISSION_TYPE_LABELS[submission?.type] || submission?.type || "未知类型";
  const lines = [
    `<b>📬 新商务/收录提交 #${escapeHtml(String(submission?.id ?? "-"))}</b>`,
    `• 类型：<code>${escapeHtml(typeLabel)}</code>`,
    `• 商家：<b>${escapeHtml(submission?.providerName || "-")}</b>`,
    `• 官网：<a href="${escapeHtml(submission?.websiteUrl || "")}">${escapeHtml(submission?.websiteUrl || "-")}</a>`,
    `• 联系：<code>${escapeHtml(submission?.contactChannel || "-")}: ${escapeHtml(submission?.contactValue || "-")}</code>`
  ];
  if (submission?.panelType) {
    lines.push(`• 面板：<code>${escapeHtml(submission.panelType)}</code>`);
  }
  if (submission?.promoInfo) {
    lines.push(`• 优惠/佣金：${escapeHtml(submission.promoInfo)}`);
  }
  if (submission?.message) {
    lines.push(`• 备注：${escapeHtml(submission.message)}`);
  }
  if (submission?.createdAt) {
    lines.push(`• 时间：<code>${escapeHtml(submission.createdAt)}</code>`);
  }

  try {
    return await postTelegramMessage(
      botToken,
      {
        chat_id: adminChatId,
        text: lines.join("\n"),
        parse_mode: "HTML",
        disable_web_page_preview: true
      },
      options
    );
  } catch (err) {
    return { ok: false, error: err?.message || "TG_SEND_FAILED" };
  }
}
