import { safeUrl } from "./format.js";

/**
 * Default community & official contact matrix for VPS雷达 (vpsld.com).
 * Can be hot-overridden at runtime via `/data/community/config.json` on the VPS without rebuilding frontend assets.
 */
export const DEFAULT_COMMUNITY_CONFIG = Object.freeze({
  telegramChannelUrl: "https://t.me/vpsld_radar",
  telegramChannelHandle: "@vpsld_radar",
  telegramGroupUrl: "https://t.me/+kjSSz1n-L4U0NDc1",
  telegramGroupHandle: "VPS雷达交流总群",
  telegramBotHandle: "@vpsld_bot",
  telegramTopics: Object.freeze([
    "🔥 补货与降价热议",
    "🏠 真家宽 / 双ISP 核验",
    "⚡ CN2 / 9929 / CMIN2 回国线",
    "💬 跨境运维吹水避坑"
  ]),
  telegramMatrixGroups: Object.freeze([
    Object.freeze({ title: "📢 全网补货与变价禁言播报频道", url: "https://t.me/vpsld_radar", tag: "主频道" }),
    Object.freeze({ title: "💬 跨境选机与测评交流总群", url: "https://t.me/+kjSSz1n-L4U0NDc1", tag: "交流群" })
  ]),
  wechatId: "vpsld_radar",
  wechatGroupCount: 10,
  wechatNote: "已开通 10 个微信合规运维交流群（1～10 群满员自动分流），添加站长微信备注「雷达」立即拉群",
  wechatQrUrl: "/data/community/wechat-qr.svg",
  qqGroupNumber: "待建群公布（优先进 TG 或加微信拉群）",
  qqGroupUrl: "",
  qqQrUrl: "/data/community/qq-qr.svg",
  contactEmail: "haorenjie1997@gmail.com",
  xHandle: "@vpsld_com",
  xUrl: "https://x.com/vpsld_com",
  complianceNotice:
    "合规公约：微信交流群仅限跨境电商网络基础设施、海外服务器硬件跑分与正规 Linux 运维交流，严禁讨论任何违规翻墙/代理话题，违者秒踢。"
});

function cleanStr(val, fallback, maxLen = 160) {
  if (typeof val !== "string") return fallback;
  const trimmed = val.trim();
  return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

function cleanOptionalUrl(val, fallback) {
  if (typeof val !== "string" || !val.trim()) return fallback;
  const trimmed = val.trim();
  if (trimmed.startsWith("/data/community/") && !trimmed.includes("..")) {
    return trimmed;
  }
  return safeUrl(trimmed) || fallback;
}

export function normalizeCommunityConfig(raw = null) {
  if (!raw || typeof raw !== "object") {
    return {
      ...DEFAULT_COMMUNITY_CONFIG,
      telegramTopics: [...DEFAULT_COMMUNITY_CONFIG.telegramTopics],
      telegramMatrixGroups: [...DEFAULT_COMMUNITY_CONFIG.telegramMatrixGroups]
    };
  }
  const topics = Array.isArray(raw.telegramTopics)
    ? raw.telegramTopics
        .filter((t) => typeof t === "string" && t.trim())
        .map((t) => t.trim().slice(0, 40))
        .slice(0, 8)
    : [...DEFAULT_COMMUNITY_CONFIG.telegramTopics];

  const matrixGroups = Array.isArray(raw.telegramMatrixGroups)
    ? raw.telegramMatrixGroups
        .filter((g) => g && typeof g === "object" && safeUrl(g.url) && typeof g.title === "string")
        .map((g) => ({
          title: cleanStr(g.title, "Telegram 交流群", 60),
          url: safeUrl(g.url),
          tag: cleanStr(g.tag, "社群", 16)
        }))
        .slice(0, 12)
    : [...DEFAULT_COMMUNITY_CONFIG.telegramMatrixGroups];

  return {
    telegramChannelUrl: cleanOptionalUrl(
      raw.telegramChannelUrl,
      DEFAULT_COMMUNITY_CONFIG.telegramChannelUrl
    ),
    telegramChannelHandle: cleanStr(
      raw.telegramChannelHandle,
      DEFAULT_COMMUNITY_CONFIG.telegramChannelHandle,
      64
    ),
    telegramGroupUrl: cleanOptionalUrl(
      raw.telegramGroupUrl,
      DEFAULT_COMMUNITY_CONFIG.telegramGroupUrl
    ),
    telegramGroupHandle: cleanStr(
      raw.telegramGroupHandle,
      DEFAULT_COMMUNITY_CONFIG.telegramGroupHandle,
      64
    ),
    telegramBotHandle: cleanStr(
      raw.telegramBotHandle,
      DEFAULT_COMMUNITY_CONFIG.telegramBotHandle,
      64
    ),
    telegramTopics: topics.length ? topics : [...DEFAULT_COMMUNITY_CONFIG.telegramTopics],
    telegramMatrixGroups: matrixGroups.length
      ? matrixGroups
      : [...DEFAULT_COMMUNITY_CONFIG.telegramMatrixGroups],
    wechatId: cleanStr(raw.wechatId, DEFAULT_COMMUNITY_CONFIG.wechatId, 64),
    wechatGroupCount:
      Number.isInteger(raw.wechatGroupCount) && raw.wechatGroupCount >= 1 && raw.wechatGroupCount <= 50
        ? raw.wechatGroupCount
        : DEFAULT_COMMUNITY_CONFIG.wechatGroupCount,
    wechatNote: cleanStr(raw.wechatNote, DEFAULT_COMMUNITY_CONFIG.wechatNote, 200),
    wechatQrUrl: cleanOptionalUrl(raw.wechatQrUrl, DEFAULT_COMMUNITY_CONFIG.wechatQrUrl),
    qqGroupNumber: cleanStr(raw.qqGroupNumber, DEFAULT_COMMUNITY_CONFIG.qqGroupNumber, 64),
    qqGroupUrl: cleanOptionalUrl(raw.qqGroupUrl, DEFAULT_COMMUNITY_CONFIG.qqGroupUrl),
    qqQrUrl: cleanOptionalUrl(raw.qqQrUrl, DEFAULT_COMMUNITY_CONFIG.qqQrUrl),
    contactEmail: cleanStr(raw.contactEmail, DEFAULT_COMMUNITY_CONFIG.contactEmail, 120),
    xHandle: cleanStr(raw.xHandle, DEFAULT_COMMUNITY_CONFIG.xHandle, 64),
    xUrl: cleanOptionalUrl(raw.xUrl, DEFAULT_COMMUNITY_CONFIG.xUrl),
    complianceNotice: cleanStr(
      raw.complianceNotice,
      DEFAULT_COMMUNITY_CONFIG.complianceNotice,
      300
    )
  };
}
