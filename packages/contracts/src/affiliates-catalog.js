import { providers } from "./providers-catalog.js";
import { resolveProvider } from "./catalog.js";
import { safeUrl } from "./format.js";

/**
 * Additional verified billing / mirror hostnames per providerId that differ from `provider.website`.
 * Used by `/go/:providerId` strict domain allowlist to block open-redirect abuse while allowing official carts.
 */
export const EXTRA_TRUSTED_HOSTS = Object.freeze({
  bwh: Object.freeze(["bwh81.net", "bwh88.net", "bwh89.net", "bwh1.net", "bandwagonhost.com"]),
  spartan: Object.freeze(["billing.spartanhost.net", "spartanhost.org", "spartanhost.net"]),
  halocloud: Object.freeze(["my.halocloud.net", "halocloud.net"]),
  vps: Object.freeze(["vps.hosting", "v.ps"]),
  greencloud: Object.freeze(["greencloudvps.com"]),
  rfc: Object.freeze(["my.rfchost.com", "rfchost.com"]),
  saltyfish: Object.freeze(["portal.saltyfish.io", "saltyfish.io"]),
  zorocloud: Object.freeze(["my.zorocloud.com", "zorocloud.com"])
});

/**
 * Public-safe affiliate & coupon catalog keyed by `provider.id`.
 * - `affId`: populated via `scripts/affiliate-helper.mjs` (never stores passwords or private tokens).
 * - `affParam`: query parameter appended on `/go/:providerId` redirect (`aff` for WHMCS/ZJMF, `affid` for HostBill).
 * - `promoCode`: public/partner checkout discount or invite code shown as a 1-click copy chip in UI.
 */
export const AFFILIATE_PROFILES = {
  bwh: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "BWHCGLUKKB",
    promoLabel: "官方循环 6.77% 折扣码",
    registerUrl: "https://bwh81.net/register.php",
    affiliatePortalUrl: "https://bwh81.net/affiliates.php"
  },
  lisahost: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "TS-CBP205DQJE",
    promoLabel: "全场 9 折循环优惠码",
    registerUrl: "https://lisahost.com/register.php",
    affiliatePortalUrl: "https://lisahost.com/affiliates.php"
  },
  dmit: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.dmit.io/register.php",
    affiliatePortalUrl: "https://www.dmit.io/affiliates.php"
  },
  greencloud: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://greencloudvps.com/billing/register.php",
    affiliatePortalUrl: "https://greencloudvps.com/billing/affiliates.php"
  },
  racknerd: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.racknerd.com/register.php",
    affiliatePortalUrl: "https://my.racknerd.com/affiliates.php"
  },
  vps: {
    panelType: "hostbill",
    affParam: "affid",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://vps.hosting/?cmd=signup",
    affiliatePortalUrl: "https://vps.hosting/?cmd=affiliates"
  },
  zgovps: {
    panelType: "hostbill",
    affParam: "affid",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://clients.zgovps.com/?cmd=signup",
    affiliatePortalUrl: "https://clients.zgovps.com/?cmd=affiliates"
  },
  saltyfish: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://portal.saltyfish.io/register.php",
    affiliatePortalUrl: "https://portal.saltyfish.io/affiliates.php"
  },
  rfc: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.rfchost.com/register.php",
    affiliatePortalUrl: "https://my.rfchost.com/affiliates.php"
  },
  zorocloud: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.zorocloud.com/register.php",
    affiliatePortalUrl: "https://my.zorocloud.com/affiliates.php"
  },
  spartan: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://billing.spartanhost.net/register.php",
    affiliatePortalUrl: "https://billing.spartanhost.net/affiliates.php"
  },
  aaitr: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.aaitr.com/register.php",
    affiliatePortalUrl: "https://www.aaitr.com/affiliates.php"
  },
  usvps24: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://usvps24.com/register.php",
    affiliatePortalUrl: "https://usvps24.com/affiliates.php"
  },
  pqs: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.pqs.pw/register.php",
    affiliatePortalUrl: "https://www.pqs.pw/affiliates.php"
  },
  lightlayer: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://lightlayer.net/register.php",
    affiliatePortalUrl: "https://lightlayer.net/affiliates.php"
  },
  synexvm: {
    panelType: "whmcs",
    affParam: "aff",
    affId: "82",
    affUrl: "https://www.synexvm.com/aff.php?aff=82",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://www.synexvm.com/register.php",
    affiliatePortalUrl: "https://www.synexvm.com/affiliates.php"
  },
  nobrand: {
    panelType: "custom",
    affParam: "ref",
    affId: "vpsld",
    affUrl: "https://cloud.nbdnet.com?ref=vpsld",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://cloud.nbdnet.com/register",
    affiliatePortalUrl: "https://cloud.nbdnet.com/account/affiliate"
  },
  dataonline: {
    panelType: "hostbill",
    affParam: "affid",
    affId: "548",
    affUrl: "https://my.dataonline.vn/?affid=548",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.dataonline.vn/?cmd=signup",
    affiliatePortalUrl: "https://my.dataonline.vn/affiliates/"
  },
  hkcloudx: {
    panelType: "custom",
    affParam: "aff",
    affId: "",
    promoCode: "",
    promoLabel: "",
    registerUrl: "https://my.hkcloudx.com/register",
    affiliatePortalUrl: "https://my.hkcloudx.com/"
  }
};

const PROVIDER_BY_ID = new Map(providers.map((p) => [p.id, p]));

function normalizeHost(hostname) {
  return String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
}

function resolveProviderRecord(providerOrId) {
  if (!providerOrId) return null;
  if (typeof providerOrId === "string") {
    return PROVIDER_BY_ID.get(providerOrId) || resolveProvider({ providerId: providerOrId, provider: providerOrId });
  }
  if (typeof providerOrId === "object") {
    if (providerOrId.id && PROVIDER_BY_ID.has(providerOrId.id)) {
      return PROVIDER_BY_ID.get(providerOrId.id);
    }
    return resolveProvider(providerOrId);
  }
  return null;
}

export function trustedHostsForProvider(providerOrId) {
  const prov = resolveProviderRecord(providerOrId);
  if (!prov) return [];
  const set = new Set();
  try {
    const u = new URL(prov.website);
    const h = normalizeHost(u.hostname);
    if (h) {
      set.add(h);
      const parts = h.split(".");
      if (parts.length > 2) {
        set.add(parts.slice(-2).join("."));
      }
    }
  } catch {
    // ignore invalid website
  }
  for (const extra of EXTRA_TRUSTED_HOSTS[prov.id] || []) {
    const h = normalizeHost(extra);
    if (h) set.add(h);
  }
  const prof = AFFILIATE_PROFILES[prov.id];
  for (const candidate of [prof?.registerUrl, prof?.affiliatePortalUrl, prof?.affUrl]) {
    if (!candidate) continue;
    try {
      const h = normalizeHost(new URL(candidate).hostname);
      if (h) set.add(h);
    } catch {
      // ignore
    }
  }
  return [...set];
}

export function isTrustedProviderUrl(rawUrl, providerOrId) {
  const cleaned = safeUrl(rawUrl);
  if (!cleaned) return false;
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return false;
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    return false;
  }
  const targetHost = normalizeHost(parsed.hostname);
  if (!targetHost) return false;
  const trustedRoots = trustedHostsForProvider(providerOrId);
  return trustedRoots.some((root) => targetHost === root || targetHost.endsWith(`.${root}`));
}

export function getAffiliateMeta(providerOrId, overrides = null) {
  const prov = resolveProviderRecord(providerOrId);
  const providerId = prov?.id || (typeof providerOrId === "string" ? providerOrId : null);
  if (!providerId) {
    return {
      providerId: null,
      panelType: "unknown",
      affParam: "aff",
      affId: "",
      affUrl: "",
      promoCode: "",
      promoLabel: "",
      hasAff: false,
      hasPromo: false
    };
  }
  const base = AFFILIATE_PROFILES[providerId] || {};
  const over = (overrides && overrides[providerId]) || {};
  const affParam = String(over.affParam || base.affParam || "aff").trim() || "aff";
  const affId = String(over.affId ?? base.affId ?? "").trim();
  const affUrl = safeUrl(over.affUrl ?? base.affUrl ?? "");
  const promoCode = String(over.promoCode ?? base.promoCode ?? "").trim();
  const promoLabel = String(over.promoLabel ?? base.promoLabel ?? "").trim();
  const panelType = String(over.panelType || base.panelType || "whmcs").trim();
  return {
    providerId,
    panelType,
    affParam,
    affId,
    affUrl,
    promoCode,
    promoLabel: promoLabel || (promoCode ? "结账可用优惠码" : ""),
    registerUrl: safeUrl(over.registerUrl ?? base.registerUrl ?? ""),
    affiliatePortalUrl: safeUrl(over.affiliatePortalUrl ?? base.affiliatePortalUrl ?? ""),
    hasAff: Boolean(affId || affUrl),
    hasPromo: Boolean(promoCode)
  };
}

export function applyAffiliateParams(rawUrl, providerOrId, overrides = null) {
  const cleaned = safeUrl(rawUrl);
  if (!cleaned) return "";
  const meta = getAffiliateMeta(providerOrId, overrides);
  if (!meta.hasAff) return cleaned;

  try {
    const parsed = new URL(cleaned);
    // If landing on bare homepage and an explicit affiliate landing URL exists, prefer affUrl
    const isBareRoot = (parsed.pathname === "/" || parsed.pathname === "") && !parsed.search && !parsed.hash;
    if (isBareRoot && meta.affUrl && isTrustedProviderUrl(meta.affUrl, providerOrId)) {
      return meta.affUrl;
    }
    if (meta.affId && /^[a-zA-Z0-9._-]{1,64}$/.test(meta.affId)) {
      if (!parsed.searchParams.has(meta.affParam)) {
        parsed.searchParams.set(meta.affParam, meta.affId);
      }
    }
    return parsed.href;
  } catch {
    return cleaned;
  }
}

/**
 * Builds a first-party `/go/<providerId>` redirect link so outbound clicks are counted in SQLite
 * and affiliate parameters are dynamically attached on the server without mutating snapshot evidence.
 */
export function buildGoUrl(
  providerOrId,
  { targetUrl = "", productId = "", src = "web", basePath = "/go" } = {}
) {
  const prov = resolveProviderRecord(providerOrId);
  const cleanTarget = safeUrl(targetUrl);
  if (!prov) {
    return cleanTarget;
  }
  const prefix = String(basePath || "/go").replace(/\/+$/, "");
  const params = new URLSearchParams();

  if (cleanTarget && cleanTarget !== safeUrl(prov.website) && isTrustedProviderUrl(cleanTarget, prov)) {
    params.set("to", cleanTarget);
  } else if (cleanTarget && !isTrustedProviderUrl(cleanTarget, prov)) {
    // Untrusted external mirror (e.g. reader proxy): if caller explicitly asked for targetUrl, only return safeUrl directly
    // when it is not a redirectable vendor host, otherwise fall back to vendor homepage via /go
    return cleanTarget;
  }

  if (productId && typeof productId === "string" && productId.trim()) {
    params.set("plan", productId.trim().slice(0, 120));
  }
  if (src && typeof src === "string" && /^[a-z0-9_-]{1,24}$/i.test(src.trim())) {
    params.set("src", src.trim().toLowerCase());
  }
  const qs = params.toString();
  return qs ? `${prefix}/${encodeURIComponent(prov.id)}?${qs}` : `${prefix}/${encodeURIComponent(prov.id)}`;
}

/**
 * Server-side resolver for `GET /go/:providerId`.
 * Enforces strict domain allowlist against open-redirect attacks and attaches affiliate parameters.
 */
export function resolveSafeGoRedirect(providerId, searchParams, { overrides = null } = {}) {
  const id = String(providerId || "").trim().toLowerCase();
  const prov = PROVIDER_BY_ID.get(id);
  if (!prov) {
    return {
      ok: false,
      status: 404,
      error: "Unknown provider identifier",
      location: null,
      providerId: id || null
    };
  }

  const sp =
    searchParams instanceof URLSearchParams
      ? searchParams
      : new URLSearchParams(searchParams || "");
  const rawTo = sp.get("to") || "";
  const rawPlan = (sp.get("plan") || "").trim().slice(0, 120);
  const rawSrc = (sp.get("src") || "web").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "web";

  let baseTarget = safeUrl(prov.website);
  let targetKind = "website";

  if (rawTo) {
    if (!isTrustedProviderUrl(rawTo, prov)) {
      return {
        ok: false,
        status: 400,
        error: "Redirect target host does not match official provider domain",
        location: null,
        providerId: prov.id
      };
    }
    baseTarget = safeUrl(rawTo);
    targetKind = "order";
  }

  if (!baseTarget) {
    return {
      ok: false,
      status: 404,
      error: "Provider website unavailable",
      location: null,
      providerId: prov.id
    };
  }

  const location = applyAffiliateParams(baseTarget, prov, overrides);
  return {
    ok: true,
    status: 302,
    location,
    providerId: prov.id,
    providerName: prov.name,
    productId: rawPlan || null,
    src: rawSrc,
    targetKind
  };
}
