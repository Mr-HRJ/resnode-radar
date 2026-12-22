// Preserve the original quote. Exchange-rate estimates never replace the bill.
export const SUPPORTED_CURRENCIES = [
  "USD",
  "CNY",
  "EUR",
  "GBP",
  "JPY",
  "HKD",
  "CAD",
  "AUD",
  "TWD",
  "SGD",
  "KRW",
  "VND"
];

export const FX_MAX_AGE_MS = 7 * 86_400_000;

const periods = [
  [/小时|hour/i, /小时|hour/gi, null, "小时"],
  [/一次性|onetime|one[- ]time/i, /一次性|onetime|one[- ]time/gi, null, "一次性"],
  [/每日|每天|\/\s*天|\/\s*day|daily/i, /每日|每天|\/\s*天|\/\s*day|daily/gi, null, "天"],
  [/三年|triennial/i, /三年|triennial/gi, 36, "三年"],
  [/两年|兩年|二年|biennial/i, /两年|兩年|二年|biennial/gi, 24, "两年"],
  [/半年|semi[-_ ]?annual/i, /半年|semi[-_ ]?annual/gi, 6, "半年"],
  [/季度|季付|季缴|季繳|quarterly|每季|\/\s*季/i, /季度|季付|季缴|季繳|quarterly|每季|\/\s*季/gi, 3, "季"],
  [/annual|year|\/\s*yr\b|\/\s*年|年付|年缴|年繳|每年/i, /annual|year|\/\s*yr\b|\/\s*年|年付|年缴|年繳|每年/gi, 12, "年"],
  [/month|\/\s*mo\b|\/\s*月|月付|月缴|月繳|每月|月額/i, /month|\/\s*mo\b|\/\s*月|月付|月缴|月繳|每月|月額/gi, 1, "月"]
];

const CURRENCY_CODE_RE =
  /(?<![a-z])(USD|CNY|EUR|GBP|CAD|AUD|HKD|JPY|TWD|SGD|KRW|VND)(?![a-z])/gi;
const CURRENCY_CONFLICT_SYMBOLS = [
  [/NT\$/, "TWD"],
  [/HK\$/, "HKD"],
  [/(?:CA|C)\$/, "CAD"],
  [/(?<![A-Z])A\$/, "AUD"],
  [/US\$/, "USD"],
  [/€/, "EUR"],
  [/£/, "GBP"],
  [/\bRMB\b|人民币|人民幣|(?<![美日欧歐加澳港新韩韓台臺])元/i, "CNY"]
];

function dayBillingPeriod(days) {
  // Bound day counts to roughly ten years; they never imply calendar months.
  return Number.isInteger(days) && days > 0 && days <= 3660
    ? [null, days === 1 ? "天" : `${days}天`]
    : null;
}

function monthBillingPeriod(n) {
  if (!Number.isInteger(n) || n <= 0 || n > 120) return null;
  if (n === 1) return [1, "月"];
  if (n === 3) return [3, "季"];
  if (n === 6) return [6, "半年"];
  if (n === 12) return [12, "年"];
  if (n === 24) return [24, "两年"];
  if (n === 36) return [36, "三年"];
  return [n, `${n}个月`];
}

function yearBillingPeriod(n) {
  if (!Number.isInteger(n) || n <= 0 || n > 10) return null;
  if (n === 1) return [12, "年"];
  if (n === 2) return [24, "两年"];
  if (n === 3) return [36, "三年"];
  return [n * 12, `${n}年`];
}

const AMOUNT_PREFIX_RE = new RegExp(`(?:[$€£¥￥₫]|(?<![\\d.,]\\s*)\\b(?:${SUPPORTED_CURRENCIES.join("|")}|RMB))\\s*$`, "i");

function billingPeriod(value, billingDays) {
  const rawDays = dayBillingPeriod(billingDays);
  const found = rawDays ? [rawDays] : [];
  // Strip contract commitment clauses (e.g. "12 months contract period, from monthly")
  // so minimum contract duration is not confused with the billing cycle.
  let remaining = String(value || "").replace(
    /(?:^|[^\w.,+−-])\d+\s*(?:months?\b|mos?\b|years?\b|yrs?\b|days?\b)\s+(?:min(?:imum)?\s+)?(?:contract(?:\s+(?:period|term))?|commitment)/gi,
    " "
  );
  remaining = remaining.replace(/(?:^|[^\w.,+−-])(\d+)\s*(?:days?\b|Tage?\b|天)/gi, (match, days) => {
    const period = dayBillingPeriod(Number(days));
    if (period) found.push(period);
    return "";
  });
  remaining = remaining.replace(/(?:^|[^\w.,+−-])(\d+)\s*(?:weeks?\b|wks?\b|周|週)/gi, (match, weeks) => {
    const n = Number(weeks);
    if (Number.isInteger(n) && n > 0 && n <= 520) {
      found.push([null, n === 1 ? "周" : `${n}周`]);
    }
    return "";
  });
  remaining = remaining.replace(/(?:^|[^\w.,+−-])(\d+)\s*(?:months?\b|mos?\b|个月|個月)/gi, (match, months) => {
    const period = monthBillingPeriod(Number(months));
    if (period) found.push(period);
    return "";
  });
  remaining = remaining.replace(/(?:^|[^\w.,+−-])(\d+)\s*(?:years?\b|yrs?\b|年)/gi, (match, years, offset, whole) => {
    // In "$36 年付" or "USD 36 年付" the number is the amount; leave "年付" for the cycle patterns below.
    if (AMOUNT_PREFIX_RE.test(whole.slice(0, offset + match.indexOf(years)))) return match;
    const period = yearBillingPeriod(Number(years));
    if (period) found.push(period);
    return "";
  });
  for (const [pattern, globalPattern, months, period] of periods) {
    if (pattern.test(remaining)) {
      found.push([months, period]);
      remaining = remaining.replace(globalPattern, "");
    }
  }
  if (found.length <= 1) return found[0] || [null, "周期未注明"];
  if (new Set(found.map(([, period]) => period)).size > 1) return [null, "周期待核对"];
  return found[0];
}

export function priceQuote(product) {
  const label = String(product?.price ?? "");
  const codes = [...label.matchAll(CURRENCY_CODE_RE)].map((match) => match[1].toUpperCase());
  const field = typeof product?.currency === "string" ? product.currency.toUpperCase() : null;
  let currency =
    field ||
    codes[0] ||
    (/NT\$/.test(label)
      ? "TWD"
      : /HK\$/.test(label)
        ? "HKD"
        : /(?:CA|C)\$/.test(label)
          ? "CAD"
          : /A\$/.test(label)
            ? "AUD"
            : /€/.test(label)
              ? "EUR"
              : /£/.test(label)
                ? "GBP"
                : /[¥￥]|元|RMB/.test(label)
                  ? "CNY"
                  : /\$/.test(label)
                    ? "USD"
                    : null);
  if (
    codes.some((code) => code !== currency) ||
    CURRENCY_CONFLICT_SYMBOLS.some(([pattern, code]) => pattern.test(label) && code !== currency)
  ) {
    currency = null;
  }
  const amount =
    Number.isFinite(product?.priceValue) && product.priceValue >= 0 ? product.priceValue : null;
  const rawBillingCycle = product?.raw?.billingCycle ?? product?.rawFlags?.billingCycle ?? "";
  const rawBillingDays = product?.raw?.billingDays ?? product?.rawFlags?.billingDays;
  const rawConfigurable = product?.raw?.configurable ?? product?.rawFlags?.configurable;
  const labelPeriod = billingPeriod(label);
  const rawPeriod = billingPeriod(String(rawBillingCycle), rawBillingDays);
  let [months, period] = labelPeriod[1] === "周期未注明" ? rawPeriod : labelPeriod;
  if (
    labelPeriod[1] !== "周期未注明" &&
    rawPeriod[1] !== "周期未注明" &&
    labelPeriod[1] !== rawPeriod[1]
  ) {
    [months, period] = [null, "周期待核对"];
  }
  if (period === "周期未注明") [months, period] = billingPeriod(String(product?.name ?? ""));
  const baseOnly = /起|\bfrom\b|starting|基础价/i.test(label) || Boolean(rawConfigurable);
  return {
    currency,
    amount,
    months,
    period,
    baseOnly,
    monthly: amount !== null && months && !baseOnly ? amount / months : null
  };
}

const CURRENCY_RANK_MAP = new Map(SUPPORTED_CURRENCIES.map((c, idx) => [c, idx]));

export function comparePrices(a, b) {
  const x = a?._pricing?.quote ?? priceQuote(a);
  const y = b?._pricing?.quote ?? priceQuote(b);
  const rx = CURRENCY_RANK_MAP.get(x.currency) ?? 99;
  const ry = CURRENCY_RANK_MAP.get(y.currency) ?? 99;
  return (
    rx - ry ||
    (x.monthly ?? Infinity) - (y.monthly ?? Infinity) ||
    (x.amount ?? Infinity) - (y.amount ?? Infinity)
  );
}

let cachedFxDateStr = null;
let cachedFxDateMs = NaN;
function parseFxDateMs(dateStr) {
  if (typeof dateStr !== "string") return NaN;
  if (dateStr === cachedFxDateStr) return cachedFxDateMs;
  cachedFxDateStr = dateStr;
  cachedFxDateMs = Date.parse(`${dateStr}T00:00:00Z`);
  return cachedFxDateMs;
}

export function fxExpiresAtMs(snapshot) {
  if (!snapshot || snapshot.base !== "CNY" || typeof snapshot.date !== "string") return null;
  const dateMs = parseFxDateMs(snapshot.date);
  return Number.isFinite(dateMs) ? dateMs + FX_MAX_AGE_MS : null;
}

export function monthlyCnyFromQuote(quote, snapshot, now = Date.now()) {
  if (!quote || quote.monthly === null || !quote.currency) return null;
  if (quote.currency === "CNY") return quote.monthly;
  const date = parseFxDateMs(snapshot?.date);
  const age = now - date;
  const rate = snapshot?.rates?.[quote.currency];
  if (
    snapshot?.base !== "CNY" ||
    !Number.isFinite(age) ||
    age < -86_400_000 ||
    age > FX_MAX_AGE_MS ||
    !Number.isFinite(rate) ||
    rate <= 0
  ) {
    return null;
  }
  return quote.monthly * rate;
}

export function monthlyCny(product, snapshot, now = Date.now()) {
  return monthlyCnyFromQuote(priceQuote(product), snapshot, now);
}
