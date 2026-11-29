import { z } from "zod";
import { safeUrl } from "./format.js";
import { getAffiliateMeta } from "./affiliates-catalog.js";

/**
 * Restrained native sponsorship configuration.
 * Principle: Commercial partnerships NEVER fabricate stock, alter ECB CNY math, or hide risk tags.
 * Featured cards bind strictly to live `available` plans in the current verified snapshot.
 */
export const SPONSORS_CONFIG = Object.freeze({
  featuredSlots: Object.freeze([
    // Populated when paid native slots are active, e.g.:
    // {
    //   id: "slot-1",
    //   providerId: "lisahost",
    //   badgeLabel: "合作精选",
    //   headline: "美西 9929 / 4837 双 ISP 住宅原生段",
    //   note: "支持支付宝直付 · 48h 退换保障",
    //   expiresAt: "2027-12-31T23:59:59Z"
    // }
  ]),
  partnerBadges: Object.freeze({
    // Keyed by providerId when active:
    // lisahost: { badgeLabel: "官方合作", verifiedNote: "专属 9 折循环优惠码已收录", expiresAt: "2027-12-31T23:59:59Z" }
  })
});

export const MEDIA_KIT_TIERS = Object.freeze([
  Object.freeze({
    id: "free-inclusion",
    badge: "免费开放",
    title: "公开源免费收录巡检",
    priceHint: "¥0 / 永久免费",
    features: Object.freeze([
      "具备公开透明套餐页（WHMCS / HostBill / 魔方财务 / 标准 API）即可申请",
      "每 20 分钟自动巡检真实库存、账单周期与折算价格",
      "免费生成品牌专属库存监控落地页并纳入全网补货异动流"
    ])
  }),
  Object.freeze({
    id: "affiliate-partner",
    badge: "CPS 分成 / 联名码",
    title: "专属优惠码 & 官方合作认证",
    priceHint: "AFF 佣金合作 / 联名让利",
    features: Object.freeze([
      "选机列表、详情抽屉与商家名录全链路挂载「专属优惠码一键复制」胶囊",
      "商家名录点亮「官方合作」标识，提升真实买家信任转化",
      "补货触发 Telegram 频道推送时同步附带专属折扣口令"
    ])
  }),
  Object.freeze({
    id: "featured-slot",
    badge: "稀缺席位（限 2 席）",
    title: "选机台顶部「合作精选」原生推荐位",
    priceHint: "按月包段合作 · 详询站长",
    features: Object.freeze([
      "展示于首页选机工作台黄金首屏（显式标注『合作』角标，杜绝牛皮癣弹窗）",
      "实时绑定采集器核验的真实在售套餐与起步价（缺货自动下沉，保障口碑）",
      "配套赠送 Telegram 异动频道置顶推荐与每日社群早报露出"
    ])
  }),
  Object.freeze({
    id: "review-dossier",
    badge: "深度背书",
    title: "独立一手实测档案页（Dossier）",
    priceHint: "提供测试机 + 定制归档",
    features: Object.freeze([
      "独立静态长尾测评页（如 vpsld.com/reviews/xxx.html），长期承接 Google 与 AI 搜索流量",
      "客观披露 bgp.tools 上游 ASN、IPinfo 双字段属性及三网晚高峰回程实测证据",
      "双向打通选机终端实时现货组件，实现「看测速即下单」闭环"
    ])
  })
]);

export const SUBMISSION_TYPES = ["inclusion", "affiliate", "sponsor", "review"];
export const CONTACT_CHANNELS = ["email", "telegram", "wechat", "x"];

const BARE_DOMAIN_URL_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?(?:\/[^\s]*)?$/i;
const EMAIL_ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeMerchantWebsiteUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw || /\s/.test(raw)) return "";
  let candidate = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    if (!BARE_DOMAIN_URL_RE.test(raw)) return "";
    candidate = `https://${raw}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    if (!parsed.hostname || !parsed.hostname.includes(".")) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

export const SubmissionInputSchema = z
  .object({
    type: z.enum(SUBMISSION_TYPES),
    providerName: z.string().trim().min(2, "请填写商家或项目名称").max(80, "名称过长"),
    websiteUrl: z
      .string()
      .trim()
      .min(4, "请填写官方网站地址")
      .max(240, "网址过长")
      .refine((v) => Boolean(normalizeMerchantWebsiteUrl(v)), "请填写合法的 http(s) 官方网站链接"),
    contactChannel: z.enum(CONTACT_CHANNELS),
    contactValue: z.string().trim().min(2, "请填写您的联系方式").max(120, "联系方式过长"),
    panelType: z.string().trim().max(40).optional().default(""),
    promoInfo: z.string().trim().max(160).optional().default(""),
    message: z.string().trim().max(1000, "补充说明请控制在 1000 字以内").optional().default(""),
    idempotencyKey: z
      .string()
      .trim()
      .max(128)
      .regex(/^[a-zA-Z0-9._:-]*$/)
      .optional()
      .default(""),
    // Honeypot field: must remain empty for real human submissions
    companyFax: z.string().max(200).optional().default("")
  })
  .superRefine((val, ctx) => {
    if (val.contactChannel === "email" && !EMAIL_ADDRESS_RE.test(val.contactValue)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contactValue"],
        message: "请填写有效的电子邮箱地址"
      });
    }
  });

export function validateSubmissionPayload(rawInput) {
  if (!rawInput || typeof rawInput !== "object") {
    return { ok: false, error: "请求体格式无效", honeypot: false, data: null };
  }
  const parsed = SubmissionInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues?.[0]?.message || "提交字段校验未通过";
    return { ok: false, error: firstIssue, honeypot: false, data: null };
  }
  const val = parsed.data;
  if (val.companyFax && val.companyFax.trim().length > 0) {
    return { ok: false, error: "Spam rejected", honeypot: true, data: null };
  }
  const normalizedUrl = normalizeMerchantWebsiteUrl(val.websiteUrl);
  if (!normalizedUrl) {
    return { ok: false, error: "请填写合法的 http(s) 官方网站链接", honeypot: false, data: null };
  }
  return {
    ok: true,
    honeypot: false,
    error: null,
    data: {
      type: val.type,
      providerName: val.providerName,
      websiteUrl: normalizedUrl,
      contactChannel: val.contactChannel,
      contactValue: val.contactValue,
      panelType: val.panelType || "",
      promoInfo: val.promoInfo || "",
      message: val.message || "",
      idempotencyKey: val.idempotencyKey || ""
    }
  };
}

function isNotExpired(expiresAt, nowMs = Date.now()) {
  if (expiresAt === undefined || expiresAt === null || expiresAt === "") return true;
  const ms = Date.parse(String(expiresAt));
  return Number.isFinite(ms) ? ms > nowMs : false;
}

export function getProviderPartnerBadge(providerId, nowMs = Date.now(), overrides = null) {
  if (!providerId) return null;
  const map = overrides?.partnerBadges || SPONSORS_CONFIG.partnerBadges || {};
  const entry = map[providerId];
  if (!entry || !isNotExpired(entry.expiresAt, nowMs)) return null;
  return {
    providerId,
    badgeLabel: String(entry.badgeLabel || "官方合作"),
    verifiedNote: String(entry.verifiedNote || "")
  };
}

function isPlanLiveVerified(plan) {
  if (!plan) return false;
  if (
    plan._isSnapshot ||
    plan.evidenceLevel?.value === "snapshot" ||
    plan.evidenceLevel?.value === "unverified"
  ) {
    return false;
  }
  if (plan.verification && typeof plan.verification === "object") {
    if (plan.verification.state && plan.verification.state !== "verified") return false;
    if ("verifiedAt" in plan.verification && !plan.verification.verifiedAt) return false;
  }
  return true;
}

export function getActiveFeaturedSponsors(plans = [], nowMs = Date.now(), overrides = null) {
  const slots = overrides?.featuredSlots || SPONSORS_CONFIG.featuredSlots || [];
  if (!Array.isArray(slots) || slots.length === 0) return [];

  const result = [];
  for (const slot of slots) {
    if (!slot?.providerId || !isNotExpired(slot.expiresAt, nowMs)) continue;
    const availPlans = plans.filter(
      (p) => p._providerId === slot.providerId && p.status === "available"
    );
    // Strict honesty rule: never render a featured stock card if the provider currently has 0 verified available plans
    if (availPlans.length === 0) continue;

    let bestPlan = availPlans[0];
    for (const p of availPlans) {
      if (
        Number.isFinite(p._pricing?.cnyMonthly) &&
        (!Number.isFinite(bestPlan._pricing?.cnyMonthly) ||
          p._pricing.cnyMonthly < bestPlan._pricing.cnyMonthly)
      ) {
        bestPlan = p;
      }
    }
    const affMeta = getAffiliateMeta(slot.providerId);
    const liveAvailCount = availPlans.filter((p) => isPlanLiveVerified(p)).length;
    const hasSnapshotEvidence = availPlans.some((p) => Boolean(p._isSnapshot));
    const hasUnverifiedEvidence = liveAvailCount < availPlans.length;
    result.push({
      id: slot.id || `sponsor-${slot.providerId}`,
      providerId: slot.providerId,
      providerName: bestPlan._providerName || slot.providerId,
      badgeLabel: slot.badgeLabel || "合作精选",
      headline: slot.headline || bestPlan.name,
      note: slot.note || "",
      availCount: availPlans.length,
      liveAvailCount,
      hasSnapshotEvidence,
      hasUnverifiedEvidence,
      bestPlan,
      promoCode: slot.promoCode || affMeta.promoCode || "",
      promoLabel: slot.promoLabel || affMeta.promoLabel || ""
    });
    if (result.length >= 2) break;
  }
  return result;
}
