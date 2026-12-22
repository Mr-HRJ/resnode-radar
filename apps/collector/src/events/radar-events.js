import { isExcludedDomesticEvent, isExcludedNonVpsRecord } from "@resnode-radar/contracts";
import { priceQuote } from "@resnode-radar/contracts/pricing";

// A missing plan is not a sellout. A newly discovered plan is not a restock.
// Only consecutive, identifiable observations with known stock states qualify.
export const eventTypes = ["restock", "soldout", "price"];
export const retentionDays = 7;
export const eventLimit = 300;
const eventWindowMs = retentionDays * 24 * 60 * 60 * 1000;
// Runs are 20 minutes apart. After a longer silence, changes in between were never observed.
export const maxObservationGapMs = 2 * 60 * 60 * 1000;
const text = (value) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "");
const amount = (value) => Number.isFinite(value) && value >= 0;

export function timestampMs(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value
    )
  ) {
    return NaN;
  }
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    return NaN;
  }
  return Date.parse(value);
}

function publicUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    if (!/^#\/[^\s]+$/.test(url.hash)) url.hash = "";
    url.searchParams.sort();
    return url.href;
  } catch {
    return null;
  }
}

export function isTrackablePlan(record) {
  return (
    record &&
    !record.diagnostic &&
    !record.error &&
    !isExcludedNonVpsRecord(record) &&
    ["available", "unavailable"].includes(record.status) &&
    !["blocked", "error", "snapshot"].includes(record.evidenceLevel?.value) &&
    record.raw?.strategy !== "reader_snapshot" &&
    (record.httpStatus == null || (record.httpStatus >= 200 && record.httpStatus < 300)) &&
    text(record.id) &&
    text(record.provider) &&
    text(record.name)
  );
}

function fallbackKey(record) {
  const page = publicUrl(
    record?.raw?.catalogPage ?? record?.raw?.sourcePageUrl ?? record?.sourceUrl
  );
  const source = text(record?.sourceId);
  const name = text(record?.name);
  return source && page && name ? JSON.stringify([source, page, name]) : null;
}

function uniqueIndex(records, keyFor) {
  const result = new Map();
  for (const record of records) {
    const key = keyFor(record);
    if (key) result.set(key, result.has(key) ? null : record);
  }
  return result;
}

function orderIdentity(record) {
  const order = publicUrl(record.orderUrl);
  if (!order) return null;
  const url = new URL(order);
  const identifiers = [...url.searchParams].filter(([key]) =>
    ["pid", "product_id", "productid", "plan_id", "package_id"].includes(key)
  );
  if (identifiers.length) {
    return JSON.stringify([
      url.origin,
      url.pathname,
      ...(url.hash.startsWith("#/") ? [url.hash] : []),
      identifiers
    ]);
  }
  const pages = [record.sourceUrl, record.raw?.catalogPage, record.raw?.sourcePageUrl].map(
    publicUrl
  );
  if (url.hash.startsWith("#/")) {
    const hashRoute = url.hash.slice(1);
    const qIndex = hashRoute.indexOf("?");
    if (qIndex !== -1) {
      const routePart = hashRoute.slice(0, qIndex);
      const hashParams = new URLSearchParams(hashRoute.slice(qIndex + 1));
      hashParams.sort();
      const hashIdentifiers = [...hashParams].filter(([key]) =>
        ["pid", "product_id", "productid", "plan_id", "package_id"].includes(key)
      );
      if (hashIdentifiers.length) {
        return JSON.stringify([url.origin, url.pathname, routePart, hashIdentifiers]);
      }
      const normalizedHashOrder = `${url.origin}${url.pathname}${url.search}#${routePart}?${hashParams.toString()}`;
      if (pages.includes(order) && !/^#\/(?:buy|order|configure)\//i.test(url.hash)) return null;
      return normalizedHashOrder;
    }
    if (pages.includes(order) && !/^#\/(?:buy|order|configure)\//i.test(url.hash)) return null;
    return order;
  }
  if (pages.includes(order) && !/\/order\/[^/]+\/?$/i.test(url.pathname)) return null;
  return order;
}

function samePlan(before, after) {
  if (!fallbackKey(before) || fallbackKey(before) !== fallbackKey(after)) return false;
  const oldOrder = orderIdentity(before);
  const newOrder = orderIdentity(after);
  if (oldOrder && newOrder && oldOrder !== newOrder) return false;
  for (const field of ["providerId", "provider", "adapter", "region", "hardware", "bandwidth"]) {
    if (text(before[field]) && text(after[field]) && text(before[field]) !== text(after[field])) {
      return false;
    }
  }
  for (const field of ["pid", "productId"]) {
    if (
      before.raw?.[field] != null &&
      after.raw?.[field] != null &&
      String(before.raw[field]) !== String(after.raw[field])
    ) {
      return false;
    }
  }
  return true;
}

/** The price a record can currently be held to; null for reference, historical or ambiguous quotes. */
export function comparableQuote(record) {
  if (
    record.raw?.referencePrice ||
    record.raw?.historical ||
    ["reference", "historical"].includes(record.verification?.priceKind)
  ) {
    return null;
  }
  const quote = priceQuote(record);
  const label = String(record.price ?? "");
  const explicit = [
    ...label.matchAll(/(?<![a-z])(USD|CNY|EUR|GBP|CAD|AUD|HKD|JPY|TWD|SGD|KRW|VND)(?![a-z])/gi)
  ].map((match) => match[1].toUpperCase());
  const symbols = [
    [/€/, "EUR"],
    [/£/, "GBP"],
    [/HK\$/, "HKD"],
    [/(?:CA|C)\$/, "CAD"],
    [/(?<![A-Z])A\$/, "AUD"],
    [/NT\$/, "TWD"],
    [/RMB|元/i, "CNY"]
  ];
  if (
    !/^[A-Z]{3}$/.test(quote.currency ?? "") ||
    explicit.some((currency) => currency !== quote.currency) ||
    symbols.some(([pattern, currency]) => pattern.test(label) && currency !== quote.currency) ||
    !amount(quote.amount) ||
    !Number.isFinite(quote.months) ||
    quote.months <= 0 ||
    quote.baseOnly
  ) {
    return null;
  }
  const labelQuote = priceQuote({ ...record, name: "", raw: {} });
  const cycleQuote = priceQuote({ ...record, name: "", price: "" });
  for (const declared of [labelQuote, cycleQuote]) {
    if (declared.period !== "周期未注明" && declared.months !== quote.months) return null;
  }
  return quote;
}

function eventFor(type, record, at, extra = {}) {
  const currency = priceQuote(record).currency;
  return {
    id: `${at}|${type}|${record.id}`,
    type,
    at,
    productId: record.id,
    provider: text(record.provider),
    providerId: text(record.providerId) || null,
    name: text(record.name),
    region: text(record.region) || null,
    price: typeof record.price === "string" ? record.price : null,
    priceValue: amount(record.priceValue) ? record.priceValue : null,
    currency: /^[A-Z]{3}$/.test(currency ?? "") ? currency : null,
    stockCount:
      Number.isSafeInteger(record.stockCount) && record.stockCount >= 0 ? record.stockCount : null,
    orderUrl: publicUrl(record.orderUrl),
    ...extra
  };
}

/** Pairs each identifiable current plan with the same plan in the previous run. */
function* pairRuns(previousProducts, currentProducts) {
  const byId = uniqueIndex(previousProducts, (record) => text(record?.id) || null);
  const currentById = uniqueIndex(currentProducts, (record) => text(record?.id) || null);
  const byFallback = uniqueIndex(previousProducts, fallbackKey);
  const currentByFallback = uniqueIndex(currentProducts, fallbackKey);

  for (const record of currentProducts) {
    if (!isTrackablePlan(record) || currentById.get(record.id) !== record) continue;
    let before = byId.get(record.id);
    if (!byId.has(record.id)) {
      const key = fallbackKey(record);
      const candidate = byFallback.get(key);
      if (
        candidate &&
        byId.get(candidate.id) === candidate &&
        currentByFallback.get(key) === record &&
        !currentById.has(candidate.id)
      ) {
        before = candidate;
      }
    }
    if (!isTrackablePlan(before) || !samePlan(before, record)) continue;
    yield [before, record];
  }
}

/** Plans that kept their identity but received a new id, e.g. after a catalogue was renumbered. */
export function renamedPlans(previousProducts, currentProducts) {
  if (!Array.isArray(previousProducts) || !Array.isArray(currentProducts)) return [];
  const renames = [];
  for (const [before, record] of pairRuns(previousProducts, currentProducts)) {
    if (before.id !== record.id) renames.push({ from: before.id, to: record.id });
  }
  return renames;
}

export function diffRuns(previousProducts, currentProducts, observedAt, previousAt) {
  const now = timestampMs(observedAt);
  if (
    !Number.isFinite(now) ||
    !Array.isArray(previousProducts) ||
    !Array.isArray(currentProducts)
  ) {
    return [];
  }
  const events = [];
  for (const [before, record] of pairRuns(previousProducts, currentProducts)) {
    const previousTime = timestampMs(before.fetchedAt);
    const currentTime = timestampMs(record.fetchedAt);
    if (
      !Number.isFinite(previousTime) ||
      currentTime !== now ||
      previousTime >= currentTime ||
      (previousAt !== undefined && previousTime !== timestampMs(previousAt))
    ) {
      continue;
    }
    if (before.status === "unavailable" && record.status === "available") {
      events.push(eventFor("restock", record, observedAt));
    } else if (before.status === "available" && record.status === "unavailable") {
      events.push(eventFor("soldout", record, observedAt));
    }
    const oldQuote = comparableQuote(before);
    const newQuote = comparableQuote(record);
    if (
      oldQuote &&
      newQuote &&
      oldQuote.currency === newQuote.currency &&
      oldQuote.months === newQuote.months &&
      Math.abs(oldQuote.amount - newQuote.amount) >
        Number.EPSILON * Math.max(1, oldQuote.amount, newQuote.amount) * 8
    ) {
      events.push(
        eventFor("price", record, observedAt, {
          previousPrice: typeof before.price === "string" ? before.price : null,
          previousPriceValue: before.priceValue
        })
      );
    }
  }
  return events;
}

export function isRadarEvent(event) {
  if (
    !event ||
    typeof event !== "object" ||
    !eventTypes.includes(event.type) ||
    !Number.isFinite(timestampMs(event.at)) ||
    !text(event.productId) ||
    event.id !== `${event.at}|${event.type}|${event.productId}` ||
    !text(event.provider) ||
    !text(event.name)
  ) {
    return false;
  }
  for (const field of ["providerId", "region", "price", "currency", "orderUrl"]) {
    if (event[field] !== null && typeof event[field] !== "string") return false;
  }
  if (event.currency !== null && !/^[A-Z]{3}$/.test(event.currency)) return false;
  if (event.priceValue !== null && !amount(event.priceValue)) return false;
  if (
    event.stockCount !== null &&
    !(Number.isSafeInteger(event.stockCount) && event.stockCount >= 0)
  ) {
    return false;
  }
  if (event.orderUrl !== null && !publicUrl(event.orderUrl)) return false;
  if (
    event.type === "price" &&
    (!event.currency ||
      !amount(event.priceValue) ||
      !amount(event.previousPriceValue) ||
      event.priceValue === event.previousPriceValue ||
      (event.previousPrice !== null && typeof event.previousPrice !== "string"))
  ) {
    return false;
  }
  return true;
}

export function isEventTracking(value, at) {
  const started = timestampMs(value?.startedAt);
  return (
    Number.isFinite(started) &&
    started <= timestampMs(at) &&
    value.retentionDays === retentionDays &&
    value.limit === eventLimit &&
    (value.completeSince === undefined ||
      (timestampMs(value.completeSince) >= started &&
        timestampMs(value.completeSince) <= timestampMs(at) + 1))
  );
}

/** When a list was cut, changes sharing its oldest instant may be among the lost ones. */
export const justAfter = (event) => timestampMs(event.at) + 1;

/** The instant from which a payload's own event list misses no recorded change. */
export function eventsCompleteSince(payload) {
  const tracking = payload.eventTracking;
  if (tracking?.completeSince) return timestampMs(tracking.completeSince);
  // Payloads written before `completeSince` existed: a full list was probably cut.
  const started = timestampMs(tracking?.startedAt);
  return payload.events?.length >= eventLimit
    ? Math.max(started, justAfter(payload.events.at(-1)))
    : started;
}

export function mergeEvents(
  existing,
  fresh,
  at,
  startedAt,
  { excludedProductIds = null, limit = eventLimit } = {}
) {
  const now = timestampMs(at);
  if (!Number.isFinite(now)) return [];
  const cutoff = Math.max(
    now - eventWindowMs,
    Number.isFinite(timestampMs(startedAt)) ? timestampMs(startedAt) : -Infinity
  );
  const seen = new Set();
  return [...(Array.isArray(fresh) ? fresh : []), ...(Array.isArray(existing) ? existing : [])]
    .filter(
      (event) =>
        isRadarEvent(event) &&
        !(excludedProductIds && excludedProductIds.has(event.productId)) &&
        !isExcludedDomesticEvent(event) &&
        timestampMs(event.at) >= cutoff &&
        timestampMs(event.at) <= now
    )
    .sort((a, b) => timestampMs(b.at) - timestampMs(a.at) || a.id.localeCompare(b.id))
    .filter((event) => {
      const key = `${timestampMs(event.at)}|${event.type}|${event.productId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}

export function trackEvents(previous, current) {
  const now = timestampMs(current?.generatedAt);
  if (!Number.isFinite(now) || !Array.isArray(current?.products)) {
    throw new Error("Current monitor snapshot must have a valid generatedAt and products");
  }
  const previousTime = timestampMs(previous?.generatedAt);
  if (Number.isFinite(previousTime) && previousTime > now) {
    throw new Error("Monitor snapshot cannot precede the persisted snapshot");
  }
  const tracked =
    previous?.schemaVersion === 1 &&
    Array.isArray(previous.products) &&
    isEventTracking(previous.eventTracking, previous.generatedAt);
  const eventTracking = {
    startedAt: tracked ? previous.eventTracking.startedAt : current.generatedAt,
    retentionDays,
    limit: eventLimit
  };
  const fresh =
    tracked && now > previousTime
      ? diffRuns(previous.products, current.products, current.generatedAt, previous.generatedAt)
      : [];
  const excludedProductIds = new Set();
  for (const list of [previous?.products, current.products]) {
    if (!Array.isArray(list)) continue;
    for (const record of list) {
      if (record?.id && isExcludedNonVpsRecord(record)) {
        excludedProductIds.add(record.id);
      }
    }
  }
  const merged = mergeEvents(
    tracked ? previous.events : [],
    fresh,
    current.generatedAt,
    eventTracking.startedAt,
    { excludedProductIds, limit: Infinity }
  );
  const events = merged.slice(0, eventLimit);
  const completeSince = Math.max(
    tracked ? eventsCompleteSince(previous) : now,
    tracked && now - previousTime > maxObservationGapMs ? now : -Infinity,
    merged.length > events.length ? justAfter(events.at(-1)) : -Infinity
  );
  // Omitted while nothing has ever been lost, which is what readers of older payloads assume.
  if (completeSince > timestampMs(eventTracking.startedAt)) {
    eventTracking.completeSince = new Date(completeSince).toISOString();
  }
  return { events, eventTracking };
}
