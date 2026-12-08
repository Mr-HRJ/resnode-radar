import { parse } from "node-html-parser";
import { catalogUrlAllowed, cleanPublicUrl } from "./catalog-pages.js";
import {
  MAX_FETCH_RESPONSE_BYTES,
  fetchSafeHttp,
  isNativeNodeFetch,
  readResponseTextWithCap,
  validateSafeFetchDestination,
  validateSafeFetchUrl
} from "../transport/safe-fetch.js";

const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const outOfStockRe = /\bOut of Stock\b|\bSold Out\b|已售罄|售罄|缺货|无库存|無庫存/i;
const inviteInputNameRe = /^invit(?:e|ation)[_-]?code$/i;
const negatedInviteRe =
  /\b(?:no|not|without|never|(?:(?:do|does|did)\s+not|don'?t|doesn'?t|didn'?t|never)\s+(?:need|require)s?)\s+(?:an?\s+)?invit(?:e|ation)\s+code\b|\binvit(?:e|ation)\s+code\s+(?:is\s+)?(?:not|never)\s+(?:required|needed)\b|无需邀请码|不需要邀请码|免邀请码|無需邀請碼|不需要邀請碼/i;
const affirmativeInviteRe = /\binvit(?:e|ation)\s+code\s+(?:is\s+)?(?:required|needed|only)\b|\brequires?\s+(?:an?\s+)?invit(?:e|ation)\s+code\b|\benter\s+(?:your\s+)?invit(?:e|ation)\s+code\b|\bvalidate\s+invit(?:e|ation)\b|\binvit(?:e|ation)[-\s]?only\b|(?:需要|需|必须|必須|仅限|僅限|请输入|請輸入|填写|填寫)[^。；\n]{0,8}(?:邀请码|邀請碼)|(?:邀请码|邀請碼)[^。；\n]{0,6}(?:必填|才可|方可|购买|購買|下单|下單)/i;
const cartEmptyRe = /\byour\s+shopping\s+cart\s+is\s+empty\b|购物车为空|購物車為空/i;

function normalizePlanTitle(value) {
  return clean(value)
    .replace(/^VPS\s*-\s*Self-managed\s*-\s*/i, "")
    .replace(/\s+VPS$/i, "")
    .toLowerCase();
}

function parseVisibleHtml(html) {
  const root = parse(String(html ?? ""));
  root.querySelectorAll("script, style, noscript, template").forEach((node) => node.remove());
  // Strip HTML comments before parsing visible product details so commented-out copy never leaks.
  const visibleHtml = root.toString().replace(/<!--[\s\S]*?-->/g, "");
  return parse(visibleHtml);
}

function hasInviteGate(cleanRoot, text) {
  const hasInviteInput = cleanRoot.querySelectorAll("input").some((input) => {
    const type = clean(input.getAttribute("type")).toLowerCase();
    if (["hidden", "submit", "button", "reset"].includes(type)) return false;
    return inviteInputNameRe.test(clean(input.getAttribute("name")));
  });
  if (hasInviteInput) return true;
  const clauses = String(text ?? "")
    .split(/[.\r\n;!?。；！？]+/)
    .map(clean)
    .filter(Boolean);
  return clauses.some((clause) => !negatedInviteRe.test(clause) && affirmativeInviteRe.test(clause));
}

export function parseWhmcsCartView(html, expectedPlanName = "", expectedPid = "") {
  const cleanRoot = parseVisibleHtml(html);
  const text = clean(cleanRoot.structuredText);

  if (hasInviteGate(cleanRoot, text)) {
    return "invite_required";
  }

  if (!text) return "unrecognized";

  const hasCartShell = Boolean(
    cleanRoot.querySelector(
      '#order-web20cart, form[action*="cart.php"], input[name="promocode"], input[name="validatepromo"], a[href*="a=checkout"], [onclick*="a=checkout"]'
    ) || /\border\s+summary\b|\breview\s*&\s*checkout\b/i.test(text)
  );
  if (!hasCartShell) {
    return "unrecognized";
  }

  if (cartEmptyRe.test(text)) {
    return "empty_cart";
  }

  const expectedNorm = normalizePlanTitle(expectedPlanName);
  const pidStr = clean(expectedPid);
  const pidRe = /^\d+$/.test(pidStr) ? new RegExp(`(?:[?&]|\\b)pid=${pidStr}\\b`, "i") : null;
  const itemNodes = cleanRoot.querySelectorAll(
    'table.data tr, .view-cart-items .item, .cart-item, #order-web20cart table tr, #order-web20cart td'
  );
  const matchesTargetItem = itemNodes.some((node) => {
    const titleEl = node.querySelector("strong, .item-title, h3, h4");
    const firstLine = node.structuredText.split(/\r?\n/).map(clean).find(Boolean) || "";
    const candidateNorm = normalizePlanTitle(titleEl ? titleEl.structuredText : firstLine);
    if (expectedNorm.length >= 3 && candidateNorm === expectedNorm) return true;
    if (pidRe && pidRe.test(node.toString())) return true;
    return false;
  });
  if (matchesTargetItem) {
    return "open_cart";
  }
  return "unrecognized";
}

export function parseWhmcsCartViewInvite(html) {
  return parseWhmcsCartView(html) === "invite_required";
}

function extractConfProductForm(html, pageUrl, expectedOrigin) {
  const cleanRoot = parseVisibleHtml(html);
  const form = cleanRoot
    .querySelectorAll("form")
    .find((el) => clean(el.getAttribute("method")).toLowerCase() === "post");
  if (!form) return null;
  const rawAction = clean(form.getAttribute("action")) || pageUrl;
  const actionUrl = cleanPublicUrl(rawAction, pageUrl);
  if (!actionUrl) return null;
  const parsedAction = new URL(actionUrl);
  if (parsedAction.origin !== expectedOrigin) return null;
  if (parsedAction.searchParams.get("a") === "checkout") return null;
  if (!/confproduct/i.test(actionUrl)) return null;

  const params = new URLSearchParams();
  for (const input of form.querySelectorAll("input")) {
    const name = clean(input.getAttribute("name"));
    if (!name) continue;
    const type = clean(input.getAttribute("type")).toLowerCase();
    if (["submit", "button", "reset", "image", "file"].includes(type)) continue;
    if ((type === "checkbox" || type === "radio") && !input.hasAttribute("checked")) continue;
    params.append(name, input.getAttribute("value") ?? "");
  }
  for (const select of form.querySelectorAll("select")) {
    const name = clean(select.getAttribute("name"));
    if (!name) continue;
    const options = select.querySelectorAll("option");
    const chosen = options.find((opt) => opt.hasAttribute("selected")) || options[0];
    if (chosen) params.append(name, chosen.getAttribute("value") ?? "");
  }
  return { actionUrl, body: params.toString() };
}

const PREFIX_CURRENCY_MAP = {
  "CA$": "CAD",
  "C$": "CAD",
  "AU$": "AUD",
  "A$": "AUD",
  "HK$": "HKD",
  "NT$": "TWD",
  "US$": "USD",
  "S$": "SGD",
  "€": "EUR",
  "£": "GBP",
  "¥": "CNY",
  "￥": "CNY",
  RMB: "CNY",
  $: "USD"
};

function resolveCurrency(prefixRaw, suffixRaw) {
  if (suffixRaw) {
    const code = suffixRaw.toUpperCase();
    return code === "RMB" ? "CNY" : code;
  }
  const prefix = String(prefixRaw ?? "").trim().toUpperCase();
  if (Object.hasOwn(PREFIX_CURRENCY_MAP, prefix)) return PREFIX_CURRENCY_MAP[prefix];
  if (/^[A-Z]{3}$/.test(prefix)) return prefix;
  return "USD";
}

export function parseWhmcsConfProduct(html, plan = {}) {
  const cleanRoot = parseVisibleHtml(html);
  const text = clean(cleanRoot.structuredText);
  const lines = cleanRoot.structuredText.split(/\r?\n/).map(clean).filter(Boolean);

  const rawTitle = clean(
    cleanRoot.querySelector(".cartbox strong, .product-info strong, .orderrow strong, h2, h3")?.text
  ).replace(/^VPS\s*-\s*Self-managed\s*-\s*/i, "");
  const name = rawTitle && !/^Product\/Service$|^Shopping Cart$/i.test(rawTitle) ? rawTitle : clean(plan.name);

  const field = (prefix) => lines.find((line) => new RegExp(`^${prefix}\\s*:`, "i").test(line)) || null;
  const hardware = [field("CPU"), field("RAM"), field("SSD") || field("NVMe") || field("Disk")].filter(Boolean).join(" / ") || null;
  const bandwidth = [field("Link speed") || field("Bandwidth"), field("Transfer") || field("Traffic"), field("IPv4")].filter(Boolean).join(" / ") || null;
  const locLine = field("Location") || "";

  const priceMatches = [
    ...text.matchAll(
      /(?:(?<![A-Z])(US\$|CA\$|C\$|AU\$|A\$|HK\$|NT\$|S\$)|([¥￥$€£])|\b(USD|CNY|RMB|EUR|GBP|CAD|AUD|HKD|JPY|TWD|SGD)\b)\s*([\d,]+(?:\.\d+)?)\s*(USD|CNY|RMB|EUR|GBP|CAD|AUD|HKD|JPY|TWD|SGD)?\s*(Monthly|Quarterly|Semi-Annually|Annually|Biennially|Triennially|月付|季付|半年付|年付)?/gi
    )
  ]
    .map((m) => {
      const prefix = m[1] || m[2] || m[3] || "$";
      const amount = Number(m[4].replace(/,/g, ""));
      const currency = resolveCurrency(prefix, m[5]);
      const period = clean(m[6]);
      if (!Number.isFinite(amount) || amount <= 0 || !period) return null;
      return { amount, currency, period, label: `${currency} ${amount} ${period}` };
    })
    .filter(Boolean);

  const primaryPrice = priceMatches[0] || null;
  const blob = `${name} ${locLine} ${text}`;
  const region = plan.region || (
    /Amsterdam|Netherlands/i.test(blob) ? "荷兰"
      : /Hong Kong/i.test(blob) ? "香港"
        : /Singapore/i.test(blob) ? "新加坡"
          : /Tokyo|Osaka|Japan/i.test(blob) ? "日本"
            : /Sydney|Australia/i.test(blob) ? "澳大利亚"
              : /Los Angeles|Fremont|San Jose|New York|United States/i.test(blob) ? "美国" : null
  );
  const routes = [...new Set(blob.match(/CN2\s*GIA|CN2\s*GT|CN2|CMIN2|CMI|AS10099|9929|4837|HE\b/gi) || [])].join(" / ");
  const route = plan.route || routes || null;
  const inviteRequired = hasInviteGate(cleanRoot, text);
  const soldOut = outOfStockRe.test(text);

  return {
    name,
    hardware,
    bandwidth,
    region,
    route,
    price: primaryPrice?.label || null,
    priceValue: primaryPrice?.amount ?? null,
    currency: primaryPrice?.currency || null,
    billingCycle: primaryPrice?.period || null,
    inviteRequired,
    soldOut,
    location: locLine || null
  };
}

function mergeCookieHeaders(...responses) {
  const jar = new Map();
  for (const response of responses) {
    if (!response) continue;
    const list = typeof response.headers?.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers?.get?.("set-cookie")].filter(Boolean);
    for (const entry of list) {
      const pair = String(entry).split(";")[0].trim();
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

export async function monitorWhmcsPidWatch(source, helpers) {
  const {
    waitForRequestSlot,
    userAgent,
    isAntiBotResult,
    baseRecord,
    blockedRecord,
    errorRecord,
    fetchImpl = fetch,
    lookupImpl,
    allowUnresolvedForMockFetch
  } = helpers;
  const usesRealNetwork = isNativeNodeFetch(fetchImpl);
  const allowUnresolved = Boolean(
    allowUnresolvedForMockFetch === true &&
      !usesRealNetwork &&
      typeof fetchImpl === "function" &&
      fetchImpl !== globalThis.fetch
  );
  const validateTarget = async (url, initialUrl = undefined) => {
    if (lookupImpl || usesRealNetwork) {
      await validateSafeFetchDestination(url, {
        initialUrl,
        source,
        allowLoopback: false,
        allowUnresolvedForMockFetch: allowUnresolved,
        ...(lookupImpl ? { lookupImpl } : {})
      });
    } else {
      validateSafeFetchUrl(url, { initialUrl, source, allowLoopback: false });
    }
  };
  const plans = Array.isArray(source.plans) ? source.plans : [];
  if (plans.length === 0) {
    return [errorRecord(source, new Error("whmcs_pid_watch source has no configured plans"))];
  }

  const primaryCartUrl = cleanPublicUrl(source.url);
  if (!primaryCartUrl) {
    return [errorRecord(source, new Error("whmcs_pid_watch source url is invalid"))];
  }

  const candidateCartUrls = [
    primaryCartUrl,
    ...(Array.isArray(source.fallbackUrls) ? source.fallbackUrls : [])
      .map((u) => cleanPublicUrl(u))
      .filter((u) => u && catalogUrlAllowed(u, source))
  ].filter((u, idx, arr) => arr.indexOf(u) === idx);

  let lastRecords = [];
  for (let mirrorIdx = 0; mirrorIdx < candidateCartUrls.length; mirrorIdx += 1) {
    const baseCartUrl = candidateCartUrls[mirrorIdx];
    const records = [];
    for (const plan of plans) {
    const pid = String(plan?.pid ?? "").trim();
    if (!pid) continue;
    const addUrlObj = new URL(baseCartUrl);
    addUrlObj.searchParams.set("a", "add");
    addUrlObj.searchParams.set("pid", pid);
    const addUrl = addUrlObj.href;

    try {
      await validateTarget(addUrl);
      await waitForRequestSlot(addUrl, source.requestIntervalMs ?? 2000, source.signal);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);
      let res;
      let html = "";
      try {
        const requestSignal = source.signal
          ? AbortSignal.any([controller.signal, source.signal])
          : controller.signal;
        res = usesRealNetwork
          ? await fetchSafeHttp(addUrl, {
              source,
              allowLoopback: false,
              ...(lookupImpl ? { lookupImpl } : {}),
              maxBytes: MAX_FETCH_RESPONSE_BYTES,
              headers: {
                "user-agent": userAgent,
                accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
              },
              signal: requestSignal
            })
          : await fetchImpl(addUrl, {
              headers: {
                "user-agent": userAgent,
                accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
              },
              redirect: "manual",
              signal: requestSignal
            });
        html = await readResponseTextWithCap(res);
      } finally {
        clearTimeout(timeout);
      }

      const fetchMeta = {
        ok: res.ok,
        statusCode: res.status,
        finalUrl: addUrl,
        headers: Object.fromEntries(res.headers.entries()),
        html
      };

      const title = clean(parse(html).querySelector("title")?.text).slice(0, 140);
      if (
        res.status === 403 ||
        res.status === 429 ||
        fetchMeta.headers["cf-mitigated"] === "challenge" ||
        (!res.ok && isAntiBotResult?.(fetchMeta)) ||
        /Just a moment|Attention Required.*Cloudflare|Security Check|滑动验证/i.test(title)
      ) {
        records.push({
          ...blockedRecord(source, fetchMeta, `公开 pid 监控入口受限（HTTP ${res.status}${title ? `，${title}` : ""}），库存无法确认`),
          id: `${source.id}:diagnostic`,
          diagnostic: true
        });
        break;
      }

      const location = res.headers.get("location");
      if ([301, 302, 303, 307, 308].includes(res.status) && location) {
        const nextUrl = cleanPublicUrl(location, addUrl);
        if (!nextUrl || !catalogUrlAllowed(nextUrl, source)) {
          throw new Error(`WHMCS pid=${pid} redirected outside configured official hosts`);
        }

        if (/confproduct/i.test(nextUrl)) {
          const addOrigin = new URL(addUrl).origin;
          if (new URL(nextUrl).origin !== addOrigin) {
            records.push(baseRecord(source, fetchMeta, {
              id: `${source.id}:pid:${pid}`,
              sourceUrl: addUrl,
              finalUrl: nextUrl,
              name: clean(plan.name) || `${source.provider} PID ${pid}`,
              category: plan.category || source.category || "vps",
              region: plan.region || null,
              route: plan.route || null,
              hardware: null,
              bandwidth: null,
              price: null,
              priceValue: null,
              currency: source.currency || null,
              status: "unknown",
              statusLabel: "跨源重定向未核验",
              stockCount: null,
              orderUrl: addUrl,
              note: "官方入口发生跨源重定向，出于会话安全未透传 Cookie，库存无法确认。",
              evidence: `Official WHMCS pid=${pid} redirected cross-origin to ${nextUrl}; session cookies withheld`,
              raw: { pid, catalogPage: addUrl, redirectLocation: nextUrl, crossOriginRedirect: true }
            }));
            continue;
          }

          const fetchSameOriginStep = async (
            targetUrl,
            { method = "GET", body = undefined, cookieHeader = "", referer = undefined } = {}
          ) => {
            if (!catalogUrlAllowed(targetUrl, source)) {
              throw new Error(`WHMCS pid=${pid} step URL outside configured official hosts`);
            }
            if (new URL(targetUrl).origin !== addOrigin) {
              return { crossOrigin: true, url: targetUrl };
            }
            await validateTarget(targetUrl, addUrl);
            await waitForRequestSlot(targetUrl, source.requestIntervalMs ?? 2000, source.signal);
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 20000);
            let stepRes;
            let stepHtml = "";
            try {
              const stepSignal = source.signal
                ? AbortSignal.any([ctrl.signal, source.signal])
                : ctrl.signal;
              const headers = {
                "user-agent": userAgent,
                accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                ...(cookieHeader ? { cookie: cookieHeader } : {}),
                ...(referer ? { referer } : {}),
                ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {})
              };
              stepRes = usesRealNetwork
                ? await fetchSafeHttp(targetUrl, {
                    method,
                    ...(body !== undefined ? { body } : {}),
                    initialUrl: addUrl,
                    source,
                    allowLoopback: false,
                    ...(lookupImpl ? { lookupImpl } : {}),
                    maxBytes: MAX_FETCH_RESPONSE_BYTES,
                    headers,
                    signal: stepSignal
                  })
                : await fetchImpl(targetUrl, {
                    ...(method !== "GET" ? { method } : {}),
                    ...(body !== undefined ? { body } : {}),
                    headers,
                    redirect: "manual",
                    signal: stepSignal
                  });
              stepHtml = await readResponseTextWithCap(stepRes);
            } finally {
              clearTimeout(timer);
            }
            const meta = {
              ok: stepRes.ok,
              statusCode: stepRes.status,
              finalUrl: targetUrl,
              headers: Object.fromEntries(stepRes.headers.entries()),
              html: stepHtml
            };
            const stepTitle = clean(parse(stepHtml).querySelector("title")?.text).slice(0, 140);
            const blocked =
              [401, 403, 429].includes(stepRes.status) ||
              meta.headers["cf-mitigated"] === "challenge" ||
              isAntiBotResult?.(meta) ||
              /Just a moment|Attention Required.*Cloudflare|Security Check|滑动验证/i.test(stepTitle);
            return { crossOrigin: false, blocked, title: stepTitle, res: stepRes, html: stepHtml, meta };
          };

          const cookieResponses = [res];
          const confStep = await fetchSameOriginStep(nextUrl, {
            cookieHeader: mergeCookieHeaders(...cookieResponses)
          });
          if (confStep.blocked) {
            records.push({
              ...blockedRecord(source, confStep.meta, `公开配置页访问受限（HTTP ${confStep.res.status}），库存无法确认`),
              id: `${source.id}:diagnostic`,
              diagnostic: true
            });
            break;
          }
          const confRes = confStep.res;
          const confHtml = confStep.html;
          const confMeta = confStep.meta;
          if (!confRes.ok) throw new Error(`WHMCS configuration page returned HTTP ${confRes.status}`);
          cookieResponses.push(confRes);

          if (confRes.ok) {
            const parsed = parseWhmcsConfProduct(confHtml, plan);
            const hasPlan = parsed.priceValue !== null && Boolean(parsed.hardware);
            let cartViewChecked = false;
            let cartViewState = null;

            if (!parsed.soldOut && !parsed.inviteRequired && hasPlan) {
              const viewUrlObj = new URL(nextUrl);
              viewUrlObj.search = "";
              viewUrlObj.hash = "";
              viewUrlObj.searchParams.set("a", "view");
              const viewUrl = viewUrlObj.href;

              const expectedName = parsed.name || plan.name || "";
              const confForm = extractConfProductForm(confHtml, nextUrl, addOrigin);
              if (confForm) {
                // Submit the anonymous same-origin confproduct form BEFORE reading cart.php?a=view so WHMCS
                // commits the configured item into the session without clobbering the pending slot.
                let step = await fetchSameOriginStep(confForm.actionUrl, {
                  method: "POST",
                  body: confForm.body,
                  cookieHeader: mergeCookieHeaders(...cookieResponses),
                  referer: nextUrl
                });
                let abortedForBlock = false;
                let hops = 0;
                while (!step.crossOrigin && !step.blocked && [301, 302, 303, 307, 308].includes(step.res.status) && hops < 2) {
                  cookieResponses.push(step.res);
                  const hopLoc = step.res.headers.get("location");
                  const hopUrl = hopLoc ? cleanPublicUrl(hopLoc, step.meta.finalUrl) : null;
                  if (!hopUrl || new URL(hopUrl).origin !== addOrigin || new URL(hopUrl).searchParams.get("a") === "checkout") {
                    step = { crossOrigin: true, url: hopUrl || "" };
                    break;
                  }
                  hops += 1;
                  step = await fetchSameOriginStep(hopUrl, {
                    cookieHeader: mergeCookieHeaders(...cookieResponses)
                  });
                }
                if (step.blocked) {
                  records.push({
                    ...blockedRecord(source, step.meta, `公开购物车核验页访问受限（HTTP ${step.res.status}${step.title ? `，${step.title}` : ""}），库存无法确认`),
                    id: `${source.id}:diagnostic`,
                    diagnostic: true
                  });
                  abortedForBlock = true;
                } else if (!step.crossOrigin && step.res.status === 200) {
                  cookieResponses.push(step.res);
                  const landedAction = new URL(step.meta.finalUrl).searchParams.get("a");
                  if (landedAction === "view") {
                    cartViewChecked = true;
                    cartViewState = parseWhmcsCartView(step.html, expectedName, pid);
                  } else {
                    // POST returned HTTP 200 on confproduct (e.g. validation error) without redirecting to a=view;
                    // explicitly verify the actual cart.php?a=view page before accepting availability.
                    const recheckStep = await fetchSameOriginStep(viewUrl, {
                      cookieHeader: mergeCookieHeaders(...cookieResponses)
                    });
                    if (recheckStep.blocked) {
                      records.push({
                        ...blockedRecord(source, recheckStep.meta, `公开购物车核验页访问受限（HTTP ${recheckStep.res.status}${recheckStep.title ? `，${recheckStep.title}` : ""}），库存无法确认`),
                        id: `${source.id}:diagnostic`,
                        diagnostic: true
                      });
                      abortedForBlock = true;
                    } else if (!recheckStep.crossOrigin && recheckStep.res.status === 200) {
                      cartViewChecked = true;
                      cartViewState = parseWhmcsCartView(recheckStep.html, expectedName, pid);
                    } else {
                      cartViewChecked = true;
                      cartViewState = "unrecognized";
                    }
                  }
                } else {
                  cartViewChecked = true;
                  cartViewState = "unrecognized";
                }
                if (abortedForBlock) break;
              } else {
                const viewStep = await fetchSameOriginStep(viewUrl, {
                  cookieHeader: mergeCookieHeaders(...cookieResponses)
                });
                if (viewStep.blocked) {
                  records.push({
                    ...blockedRecord(source, viewStep.meta, `公开购物车核验页访问受限（HTTP ${viewStep.res.status}${viewStep.title ? `，${viewStep.title}` : ""}），库存无法确认`),
                    id: `${source.id}:diagnostic`,
                    diagnostic: true
                  });
                  break;
                }
                if (viewStep.res.status !== 200) {
                  throw new Error(`WHMCS cart view returned HTTP ${viewStep.res.status}`);
                }
                cookieResponses.push(viewStep.res);
                cartViewChecked = true;
                cartViewState = parseWhmcsCartView(viewStep.html, expectedName, pid);
              }
            }

            const cartViewInviteRequired = cartViewState === "invite_required";
            const cartViewVerifiedOpen = cartViewState === "open_cart";
            const inviteRequired = parsed.inviteRequired || cartViewInviteRequired;
            const inviteDetectedAt = parsed.inviteRequired
              ? "confproduct"
              : cartViewInviteRequired
                ? "cart_view"
                : null;
            const status = parsed.soldOut
              ? "unavailable"
              : inviteRequired || !hasPlan || !cartViewVerifiedOpen
                ? "unknown"
                : "available";
            const statusLabel = status === "unavailable"
              ? "已售罄"
              : inviteRequired
                ? "需邀请码"
                : !hasPlan
                  ? "配置页未解析到套餐"
                  : cartViewVerifiedOpen
                    ? "可订购入口"
                    : "购物车核验异常";
            records.push(baseRecord(source, confMeta, {
              id: `${source.id}:pid:${pid}`,
              sourceUrl: addUrl,
              finalUrl: nextUrl,
              name: parsed.name || plan.name,
              category: plan.category || source.category || "vps",
              region: parsed.region || plan.region || null,
              route: parsed.route || plan.route || null,
              hardware: parsed.hardware,
              bandwidth: parsed.bandwidth,
              price: parsed.price,
              priceValue: parsed.priceValue,
              currency: parsed.currency || source.currency || null,
              status,
              statusLabel,
              stockCount: status === "unavailable" ? 0 : null,
              orderUrl: addUrl,
              note: inviteRequired
                ? "限量款官方下单流程要求输入邀请码（Invite Code）才可结账，非公开自由购买库存。"
                : status === "available"
                  ? "官方公开配置页与购物车核验通过；仅在解析到配置与价格并确认公开可结账时标记可订购入口，库存数量未公开。"
                  : "官方购物车核验页未确认当前套餐为公开可结账状态，暂不标为可订购。",
              evidence: `Official WHMCS pid=${pid} redirected to confproduct; inviteRequired=${inviteRequired}${cartViewInviteRequired ? " (cart_view)" : ""}; cartView=${cartViewState ?? "skipped"}; soldOut=${parsed.soldOut}`,
              raw: {
                pid,
                catalogPage: addUrl,
                billingCycle: parsed.billingCycle,
                inviteRequired,
                inviteDetectedAt,
                cartViewChecked,
                cartViewState,
                location: parsed.location
              }
            }));
            continue;
          }
        }

        // Redirected back to plain cart.php (or non-confproduct) -> retired / inactive pid
        records.push(baseRecord(source, fetchMeta, {
          id: `${source.id}:pid:${pid}`,
          sourceUrl: addUrl,
          finalUrl: nextUrl,
          name: clean(plan.name) || `${source.provider} PID ${pid}`,
          category: plan.category || source.category || "vps",
          region: plan.region || null,
          route: plan.route || null,
          hardware: null,
          bandwidth: null,
          price: null,
          priceValue: null,
          currency: source.currency || null,
          status: "unknown",
          statusLabel: "入口未开放",
          stockCount: null,
          orderUrl: addUrl,
          note: "该官方 pid 当前未进入配置页（已重定向回目录页），可能已下线或暂未开放。",
          evidence: `Official WHMCS pid=${pid} redirected to ${nextUrl} without confproduct`,
          raw: { pid, catalogPage: addUrl, redirectLocation: nextUrl }
        }));
        continue;
      }

      if (res.ok && parseWhmcsConfProduct(html).soldOut) {
        records.push(baseRecord(source, fetchMeta, {
          id: `${source.id}:pid:${pid}`,
          sourceUrl: addUrl,
          name: clean(plan.name) || `${source.provider} PID ${pid}`,
          category: plan.category || source.category || "vps",
          region: plan.region || null,
          route: plan.route || null,
          hardware: plan.hardware || null,
          bandwidth: plan.bandwidth || null,
          price: null,
          priceValue: null,
          currency: source.currency || null,
          status: "unavailable",
          statusLabel: "已售罄",
          stockCount: 0,
          orderUrl: addUrl,
          note: "限量款官方直链实时监测；官网当前显示 Out of Stock，补货时将在异动雷达触发提醒。",
          evidence: `Official WHMCS pid=${pid} returned Out of Stock`,
          raw: { pid, catalogPage: addUrl, outOfStock: true }
        }));
        continue;
      }

      records.push(baseRecord(source, fetchMeta, {
        id: `${source.id}:pid:${pid}`,
        sourceUrl: addUrl,
        name: clean(plan.name) || `${source.provider} PID ${pid}`,
        category: plan.category || source.category || "vps",
        region: plan.region || null,
        route: plan.route || null,
        hardware: null,
        bandwidth: null,
        price: null,
        priceValue: null,
        currency: source.currency || null,
        status: "unknown",
        statusLabel: "库存未确认",
        stockCount: null,
        orderUrl: addUrl,
        note: "官方直链返回 HTTP 200 但未包含明确的缺货或配置页信号。",
        evidence: `Official WHMCS pid=${pid} returned HTTP ${res.status} without confproduct or Out of Stock`,
        raw: { pid, catalogPage: addUrl }
      }));
    } catch (error) {
      records.push(errorRecord(source, error, {
        id: `${source.id}:pid:${pid}:error`,
        sourceUrl: addUrl,
        name: clean(plan.name) || `${source.provider} PID ${pid}`,
        diagnostic: true
      }));
      if (source.signal?.aborted) break;
    }
    }

    lastRecords = records;
    const nonDiagnosticCount = records.filter((r) => !r.diagnostic).length;
    const hostBlocked = records.length > 0 && nonDiagnosticCount === 0 && records.every((r) => r.status === "blocked");
    if (!hostBlocked || source.signal?.aborted) {
      return records;
    }
  }

  return lastRecords;
}
