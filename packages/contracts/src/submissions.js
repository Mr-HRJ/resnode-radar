import { z } from "zod";

// Kept apart from sponsors-catalog.js: the home page needs that file, but only the partner form
// and the API need this one and its schema library.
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
