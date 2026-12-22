import {
  DICT_VERSION,
  decodeEvidenceLevel,
  decodeRiskTags,
  encodeEvidenceLevel,
  encodeRiskTags
} from "./dictionaries.js";
import { savedKey } from "./identity.js";
import { monthlyCny, priceQuote } from "./pricing.js";
import { ROUTE_OPTIONS, isIsoInstant, matchesRoute } from "./format.js";
import {
  SORT_OPTIONS,
  buildEventIndex,
  normalizeProduct,
  providerHealth,
  rankProvidersByPopularity,
  sortProducts
} from "./catalog.js";
import { providers } from "./providers-catalog.js";

const VALID_STATUS_SET = new Set(["available", "unavailable", "unknown", "blocked", "error"]);
const VALID_EVIDENCE_VALUE_SET = new Set([
  "error",
  "unavailable",
  "stock-count",
  "snapshot",
  "blocked",
  "official-order",
  "unverified"
]);
const VALID_EVENT_TYPE_SET = new Set(["restock", "soldout", "price"]);
const VALID_VERIFICATION_STATE_SET = new Set(["verified", "unverified", "historical"]);
const VALID_PRICE_KIND_SET = new Set(["observed", "reference", "historical"]);
const HEX64_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_SNAPSHOT_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const SAFE_SNAPSHOT_PATH_RE = /^data\/snapshots\/[A-Za-z0-9._-]{1,120}\/snapshot\.json$/;
const SAFE_AUDIT_DIR_PATH_RE = /^data\/snapshots\/[A-Za-z0-9._-]{1,120}\/audit$/;

function isPlainRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isSafeInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isNonNegativeInt(value) {
  return isSafeInt(value) && value >= 0;
}

function isOptionalString(value) {
  return value === undefined || typeof value === "string";
}

function isOptionalBoolean(value) {
  return value === undefined || typeof value === "boolean";
}

function isOptionalNullableString(value) {
  return value === undefined || value === null || typeof value === "string";
}

function isOptionalNullableNumber(value) {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isOptionalNullableNonNegativeNumber(value) {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isFinite(value) && value >= 0)
  );
}

function isNullableFiniteNumber(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function validateQuoteShape(q, pathPrefix) {
  if (
    !isPlainRecord(q) ||
    !(q.currency === null || typeof q.currency === "string") ||
    !isNullableFiniteNumber(q.amount) ||
    !isNullableFiniteNumber(q.months) ||
    typeof q.period !== "string" ||
    typeof q.baseOnly !== "boolean" ||
    !isNullableFiniteNumber(q.monthly)
  ) {
    throw new Error(`${pathPrefix} is not a valid quote object`);
  }
}

function validateVerificationShape(v, pathPrefix) {
  if (!isPlainRecord(v)) throw new Error(`${pathPrefix} must be an object`);
  if (!VALID_VERIFICATION_STATE_SET.has(v.state)) {
    throw new Error(`${pathPrefix}.state is invalid`);
  }
  if (!VALID_PRICE_KIND_SET.has(v.priceKind)) {
    throw new Error(`${pathPrefix}.priceKind is invalid`);
  }
  if (
    !isOptionalNullableString(v.observedAt) ||
    !isOptionalNullableString(v.attemptedAt) ||
    !isOptionalNullableString(v.verifiedAt) ||
    !isOptionalNullableString(v.lastKnownStatus)
  ) {
    throw new Error(`${pathPrefix} timestamp/status fields must be strings or null`);
  }
  if (v.lastVerifiedQuote !== undefined && v.lastVerifiedQuote !== null) {
    if (!isPlainRecord(v.lastVerifiedQuote)) {
      throw new Error(`${pathPrefix}.lastVerifiedQuote must be an object or null`);
    }
    const lvq = v.lastVerifiedQuote;
    if (
      !isOptionalNullableString(lvq.price) ||
      !isOptionalNullableNumber(lvq.priceValue) ||
      !isOptionalNullableString(lvq.currency) ||
      !isOptionalNullableString(lvq.at)
    ) {
      throw new Error(`${pathPrefix}.lastVerifiedQuote has invalid field types`);
    }
  }
}

function validateEvidenceObjectShape(ev, pathPrefix) {
  if (
    !isPlainRecord(ev) ||
    !VALID_EVIDENCE_VALUE_SET.has(ev.value) ||
    !isNonEmptyString(ev.label) ||
    !isNonEmptyString(ev.className) ||
    (ev.rank !== undefined && !isSafeInt(ev.rank))
  ) {
    throw new Error(`${pathPrefix} is not a valid EvidenceLevel object`);
  }
}

function validateRiskTagObjectShape(rt, pathPrefix) {
  if (
    !isPlainRecord(rt) ||
    !isNonEmptyString(rt.value) ||
    !isNonEmptyString(rt.label) ||
    !isNonEmptyString(rt.severity)
  ) {
    throw new Error(`${pathPrefix} is not a valid RiskTag object`);
  }
}

/**
 * Strict fail-closed validator for `/api/v1/pulse` and `data/v2/latest.json` pointers
 * without pulling Zod into the browser runtime bundle.
 */
export function parseLatestPointerStrict(raw) {
  if (!isPlainRecord(raw)) {
    return { success: false, detail: "root: LatestPointer must be an object" };
  }
  if (raw.schemaVersion !== 2) {
    return { success: false, detail: "schemaVersion: Expected 2" };
  }
  if (raw.mode === "v2") {
    if (raw.dictVersion !== DICT_VERSION) {
      return { success: false, detail: `dictVersion: Expected ${DICT_VERSION}` };
    }
    if (
      typeof raw.snapshotId !== "string" ||
      !SAFE_SNAPSHOT_ID_RE.test(raw.snapshotId) ||
      raw.snapshotId.includes("..")
    ) {
      return { success: false, detail: "snapshotId: Invalid snapshotId" };
    }
    if (typeof raw.v1Sha256 !== "string" || !HEX64_RE.test(raw.v1Sha256)) {
      return { success: false, detail: "v1Sha256: Invalid 64-char hex digest" };
    }
    if (!isNonEmptyString(raw.generatedAt)) {
      return { success: false, detail: "generatedAt: Must be non-empty string" };
    }
    if (!isNonEmptyString(raw.publishedAt)) {
      return { success: false, detail: "publishedAt: Must be non-empty string" };
    }
    if (
      typeof raw.snapshotPath !== "string" ||
      !SAFE_SNAPSHOT_PATH_RE.test(raw.snapshotPath) ||
      raw.snapshotPath.includes("..")
    ) {
      return { success: false, detail: "snapshotPath: Invalid snapshotPath" };
    }
    if (
      typeof raw.auditDirPath !== "string" ||
      !SAFE_AUDIT_DIR_PATH_RE.test(raw.auditDirPath) ||
      raw.auditDirPath.includes("..")
    ) {
      return { success: false, detail: "auditDirPath: Invalid auditDirPath" };
    }
    return {
      success: true,
      data: {
        schemaVersion: 2,
        dictVersion: DICT_VERSION,
        mode: "v2",
        snapshotId: raw.snapshotId,
        v1Sha256: raw.v1Sha256,
        generatedAt: raw.generatedAt,
        publishedAt: raw.publishedAt,
        snapshotPath: raw.snapshotPath,
        auditDirPath: raw.auditDirPath
      }
    };
  }
  if (raw.mode === "v1-fallback") {
    if (!isNonEmptyString(raw.updatedAt)) {
      return { success: false, detail: "updatedAt: Must be non-empty string" };
    }
    if (raw.fallbackPath !== "data/products.json") {
      return { success: false, detail: "fallbackPath: Expected data/products.json" };
    }
    return {
      success: true,
      data: {
        schemaVersion: 2,
        mode: "v1-fallback",
        updatedAt: raw.updatedAt,
        fallbackPath: "data/products.json"
      }
    };
  }
  return { success: false, detail: "mode: Expected 'v2' or 'v1-fallback'" };
}

/**
 * Strict fail-closed validator for per-source `audit/<sourceId>.json` shards
 * without pulling Zod into the browser runtime bundle.
 */
export function parseSourceAuditStrict(raw) {
  if (!isPlainRecord(raw)) throw new Error("SourceAudit payload must be an object");
  if (raw.schemaVersion !== 2) throw new Error("SourceAudit schemaVersion must be 2");
  if (!isNonEmptyString(raw.snapshotId)) throw new Error("SourceAudit snapshotId required");
  if (!isNonEmptyString(raw.sourceId)) throw new Error("SourceAudit sourceId required");
  if (!isNonEmptyString(raw.generatedAt)) throw new Error("SourceAudit generatedAt required");
  if (raw.sourceHealth !== undefined && raw.sourceHealth !== null && !isPlainRecord(raw.sourceHealth)) {
    throw new Error("SourceAudit sourceHealth must be object or null");
  }
  if (!isPlainRecord(raw.records)) throw new Error("SourceAudit records must be an object");

  const records = Object.create(null);
  for (const key of Object.keys(raw.records)) {
    const entry = raw.records[key];
    if (!isPlainRecord(entry)) throw new Error(`SourceAudit record ${key} must be an object`);
    if (!isNonEmptyString(entry.id)) throw new Error(`SourceAudit record ${key} missing id`);
    if (!VALID_STATUS_SET.has(entry.status)) throw new Error(`SourceAudit record ${key} invalid status`);
    if (typeof entry.evidence !== "string") throw new Error(`SourceAudit record ${key} invalid evidence`);
    if (!isOptionalNullableString(entry.name) || !isOptionalNullableString(entry.error)) {
      throw new Error(`SourceAudit record ${key} invalid name/error`);
    }
    if (
      entry.httpStatus !== undefined &&
      entry.httpStatus !== null &&
      !isSafeInt(entry.httpStatus)
    ) {
      throw new Error(`SourceAudit record ${key} invalid httpStatus`);
    }
    if (entry.verification !== undefined && entry.verification !== null) {
      validateVerificationShape(entry.verification, `records.${key}.verification`);
    }
    if (entry.collection !== undefined && entry.collection !== null && !isPlainRecord(entry.collection)) {
      throw new Error(`SourceAudit record ${key} invalid collection`);
    }
    if (entry.raw !== undefined && entry.raw !== null && !isPlainRecord(entry.raw)) {
      throw new Error(`SourceAudit record ${key} invalid raw`);
    }
    if (entry.observations !== undefined) {
      if (!Array.isArray(entry.observations) || !entry.observations.every(isPlainRecord)) {
        throw new Error(`SourceAudit record ${key} invalid observations`);
      }
    }
    records[key] = {
      id: entry.id,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      status: entry.status,
      ...(entry.httpStatus !== undefined ? { httpStatus: entry.httpStatus } : {}),
      evidence: entry.evidence,
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.verification !== undefined ? { verification: entry.verification } : {}),
      ...(entry.collection !== undefined ? { collection: entry.collection } : {}),
      ...(entry.raw !== undefined ? { raw: entry.raw } : {}),
      ...(entry.observations !== undefined ? { observations: entry.observations } : {})
    };
  }

  return {
    schemaVersion: 2,
    snapshotId: raw.snapshotId,
    sourceId: raw.sourceId,
    generatedAt: raw.generatedAt,
    ...(raw.sourceHealth !== undefined ? { sourceHealth: raw.sourceHealth } : {}),
    records
  };
}

function validateCompactSnapshotFast(raw) {
  if (!isPlainRecord(raw)) throw new Error("CompactSnapshot payload must be an object");
  if (raw.schemaVersion !== 2) {
    throw new Error(`Unsupported CompactSnapshot schemaVersion: ${raw.schemaVersion}`);
  }
  if (raw.dictVersion !== DICT_VERSION) {
    throw new Error(`Unsupported CompactSnapshot dictVersion: ${raw.dictVersion}`);
  }
  if (!isNonEmptyString(raw.snapshotId)) throw new Error("CompactSnapshot missing snapshotId");
  if (typeof raw.v1Sha256 !== "string" || !HEX64_RE.test(raw.v1Sha256)) {
    throw new Error("CompactSnapshot invalid v1Sha256");
  }
  if (!isNonEmptyString(raw.generatedAt) || !isNonEmptyString(raw.publishedAt)) {
    throw new Error("CompactSnapshot missing generatedAt or publishedAt");
  }
  if (!(isSafeInt(raw.sourceCount) && raw.sourceCount > 0)) {
    throw new Error("CompactSnapshot sourceCount must be a positive safe integer");
  }
  const s = raw.summary;
  if (
    !isPlainRecord(s) ||
    !isNonNegativeInt(s.total) ||
    !isNonNegativeInt(s.available) ||
    !isNonNegativeInt(s.unavailable) ||
    !isNonNegativeInt(s.unknown) ||
    !isNonNegativeInt(s.blocked) ||
    !isNonNegativeInt(s.error)
  ) {
    throw new Error("CompactSnapshot summary is invalid");
  }
  const et = raw.eventTracking;
  if (
    !isPlainRecord(et) ||
    !isNonEmptyString(et.startedAt) ||
    et.retentionDays !== 7 ||
    et.limit !== 300 ||
    (et.completeSince !== undefined && !isIsoInstant(et.completeSince))
  ) {
    throw new Error("CompactSnapshot eventTracking is invalid");
  }
  if (!Array.isArray(raw.events)) throw new Error("CompactSnapshot events must be an array");
  for (let i = 0; i < raw.events.length; i += 1) {
    const ev = raw.events[i];
    if (
      !isPlainRecord(ev) ||
      !isNonEmptyString(ev.id) ||
      !VALID_EVENT_TYPE_SET.has(ev.type) ||
      !isNonEmptyString(ev.at) ||
      !isNonEmptyString(ev.productId) ||
      !isNonEmptyString(ev.provider) ||
      !(ev.providerId === null || typeof ev.providerId === "string") ||
      !isNonEmptyString(ev.name) ||
      !(ev.region === null || typeof ev.region === "string") ||
      !(ev.price === null || typeof ev.price === "string") ||
      !(ev.priceValue === null || (typeof ev.priceValue === "number" && Number.isFinite(ev.priceValue) && ev.priceValue >= 0)) ||
      !isOptionalNullableString(ev.previousPrice) ||
      !isOptionalNullableNonNegativeNumber(ev.previousPriceValue) ||
      !(ev.currency === null || typeof ev.currency === "string") ||
      !(ev.stockCount === null || isNonNegativeInt(ev.stockCount)) ||
      !(ev.orderUrl === null || typeof ev.orderUrl === "string")
    ) {
      throw new Error(`CompactSnapshot events[${i}] is invalid`);
    }
    if (ev.type === "price") {
      if (typeof ev.priceValue !== "number" || !Number.isFinite(ev.priceValue)) {
        throw new Error(`CompactSnapshot events[${i}] price event requires finite numeric priceValue`);
      }
      if (typeof ev.previousPriceValue !== "number" || !Number.isFinite(ev.previousPriceValue) || ev.previousPriceValue <= 0) {
        throw new Error(`CompactSnapshot events[${i}] price event requires positive numeric previousPriceValue`);
      }
    }
  }
  if (raw.exchangeRates !== undefined) {
    const fx = raw.exchangeRates;
    if (
      !isPlainRecord(fx) ||
      fx.base !== "CNY" ||
      typeof fx.date !== "string" ||
      !ISO_DATE_RE.test(fx.date) ||
      !isOptionalString(fx.fetchedAt) ||
      !isOptionalString(fx.source) ||
      !isPlainRecord(fx.rates)
    ) {
      throw new Error("CompactSnapshot exchangeRates is invalid");
    }
    for (const rateKey of Object.keys(fx.rates)) {
      const rateVal = fx.rates[rateKey];
      if (typeof rateVal !== "number" || !Number.isFinite(rateVal) || rateVal <= 0) {
        throw new Error(`CompactSnapshot exchangeRates.rates.${rateKey} must be a positive number`);
      }
    }
  }
  if (raw.sourceHealth !== undefined) {
    if (!Array.isArray(raw.sourceHealth) || !raw.sourceHealth.every(isPlainRecord)) {
      throw new Error("CompactSnapshot sourceHealth must be an array of objects");
    }
  }
  if (raw.announcements !== undefined && !isPlainRecord(raw.announcements)) {
    throw new Error("CompactSnapshot announcements must be an object");
  }
  if (!isPlainRecord(raw.sources)) throw new Error("CompactSnapshot sources must be an object");
  for (const srcKey of Object.keys(raw.sources)) {
    const src = raw.sources[srcKey];
    if (
      !isPlainRecord(src) ||
      !isNonEmptyString(src.id) ||
      !isNonEmptyString(src.provider) ||
      !(src.providerId === null || typeof src.providerId === "string") ||
      !isNonEmptyString(src.adapter) ||
      !isNonEmptyString(src.defaultSourceUrl)
    ) {
      throw new Error(`CompactSnapshot sources.${srcKey} is invalid`);
    }
  }
  if (!Array.isArray(raw.products) || raw.products.length === 0) {
    throw new Error("CompactSnapshot products must be a non-empty array");
  }
  for (let i = 0; i < raw.products.length; i += 1) {
    const c = raw.products[i];
    if (
      !isPlainRecord(c) ||
      !isNonEmptyString(c.id) ||
      !isNonEmptyString(c.sourceId) ||
      !isNonEmptyString(c.savedKey) ||
      !isNonEmptyString(c.category) ||
      !VALID_STATUS_SET.has(c.status) ||
      !isNonEmptyString(c.statusLabel) ||
      !isNonEmptyString(c.evidence)
    ) {
      throw new Error(`CompactSnapshot products[${i}] missing or invalid required fields`);
    }
    if (typeof c.ev === "string") {
      if (!c.ev.length) throw new Error(`CompactSnapshot products[${i}].ev must be non-empty`);
    } else {
      validateEvidenceObjectShape(c.ev, `products[${i}].ev`);
    }
    if (!Array.isArray(c.rk) || c.rk.length === 0) {
      throw new Error(`CompactSnapshot products[${i}].rk must be a non-empty array`);
    }
    for (let j = 0; j < c.rk.length; j += 1) {
      const item = c.rk[j];
      if (typeof item === "string") {
        if (!item.length) throw new Error(`CompactSnapshot products[${i}].rk[${j}] must be non-empty`);
      } else {
        validateRiskTagObjectShape(item, `products[${i}].rk[${j}]`);
      }
    }
    if (
      !isOptionalString(c.provider) ||
      !isOptionalNullableString(c.providerId) ||
      !isOptionalString(c.adapter) ||
      !isOptionalString(c.sourceUrl) ||
      !isOptionalNullableString(c.finalUrl) ||
      !isOptionalBoolean(c.sameFinalUrl) ||
      !isOptionalString(c.fetchedAt) ||
      !isOptionalNullableString(c.observedAt) ||
      !isOptionalNullableString(c.price) ||
      !isOptionalNullableNonNegativeNumber(c.priceValue) ||
      !isOptionalNullableString(c.currency) ||
      !isOptionalNullableString(c.name) ||
      !isOptionalNullableString(c.region) ||
      !isOptionalNullableString(c.route) ||
      !isOptionalNullableString(c.carrier) ||
      !isOptionalNullableString(c.ipType) ||
      !isOptionalNullableString(c.hardware) ||
      !isOptionalNullableString(c.bandwidth) ||
      !isOptionalNullableString(c.orderUrl) ||
      !isOptionalNullableString(c.productUrl) ||
      !isOptionalNullableString(c.note) ||
      !isOptionalNullableString(c.error) ||
      !isOptionalBoolean(c.diagnostic)
    ) {
      throw new Error(`CompactSnapshot products[${i}] has invalid optional scalar field type`);
    }
    if (c.stockCount !== undefined && c.stockCount !== null && !isNonNegativeInt(c.stockCount)) {
      throw new Error(`CompactSnapshot products[${i}].stockCount must be a non-negative integer or null`);
    }
    if (c.httpStatus !== undefined && c.httpStatus !== null && !isSafeInt(c.httpStatus)) {
      throw new Error(`CompactSnapshot products[${i}].httpStatus must be a safe integer or null`);
    }
    if (c.regions !== undefined) {
      if (!Array.isArray(c.regions) || !c.regions.every((r) => typeof r === "string")) {
        throw new Error(`CompactSnapshot products[${i}].regions must be an array of strings`);
      }
    }
    if (c.quote !== undefined) {
      validateQuoteShape(c.quote, `products[${i}].quote`);
    }
    if (c.verification !== undefined) {
      validateVerificationShape(c.verification, `products[${i}].verification`);
    }
    if (c.collection !== undefined && c.collection !== null && !isPlainRecord(c.collection)) {
      throw new Error(`CompactSnapshot products[${i}].collection must be an object or null`);
    }
    if (c.rawFlags !== undefined && !isPlainRecord(c.rawFlags)) {
      throw new Error(`CompactSnapshot products[${i}].rawFlags must be an object`);
    }
  }
  return raw;
}

const RAW_SEMANTIC_KEYS = [
  "billingCycle",
  "billingDays",
  "configurable",
  "historical",
  "referencePrice",
  "strategy",
  "sourceCardIndex",
  "inventoryChecked",
  "inventoryCheckedAt",
  "inventoryAttemptedAt",
  "catalogSoldOut",
  "snapshotStatus",
  "egress",
  "pid",
  "productId",
  "stockLabel",
  "reusedFromCache"
];

export function formatSnapshotId(generatedAt, v1Sha256) {
  const epochMs = Date.parse(generatedAt);
  if (!Number.isFinite(epochMs)) {
    throw new Error(`Invalid generatedAt timestamp for snapshotId: ${String(generatedAt)}`);
  }
  if (typeof v1Sha256 !== "string" || !/^[0-9a-f]{64}$/.test(v1Sha256)) {
    throw new Error("v1Sha256 must be a 64-character lowercase hex digest");
  }
  return `snap_${epochMs}_${v1Sha256.slice(0, 12)}`;
}

function extractRawFlags(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const flags = {};
  let hasAny = false;
  for (const key of RAW_SEMANTIC_KEYS) {
    if (raw[key] !== undefined) {
      flags[key] = raw[key];
      hasAny = true;
    }
  }
  return hasAny ? flags : undefined;
}

/**
 * Projects a validated v1 FullPayload into:
 * - `snapshot`: lossless CompactSnapshot (v2)
 * - `audits`: Map<sourceId, SourceAudit> containing full `raw` and recent `observations`
 */
export function projectToCompact(
  fullPayload,
  { v1Sha256, snapshotId, observationsByProduct = new Map() } = {}
) {
  if (!fullPayload || !Array.isArray(fullPayload.products) || !fullPayload.products.length) {
    throw new Error("Cannot project empty or invalid FullPayload");
  }
  const resolvedSnapId = snapshotId || formatSnapshotId(fullPayload.generatedAt, v1Sha256);
  const publishedAt = fullPayload.publishedAt || fullPayload.generatedAt;
  const sources = Object.create(null);
  const healthMap = new Map(
    (Array.isArray(fullPayload.sourceHealth) ? fullPayload.sourceHealth : []).map((h) => [h.id, h])
  );
  const audits = new Map();

  const compactProducts = fullPayload.products.map((record) => {
    const sourceId = record.sourceId;
    if (!Object.hasOwn(sources, sourceId)) {
      sources[sourceId] = {
        id: sourceId,
        provider: record.provider,
        providerId: record.providerId ?? null,
        adapter: record.adapter,
        defaultSourceUrl: record.sourceUrl
      };
    }
    const src = sources[sourceId];

    if (!audits.has(sourceId)) {
      audits.set(sourceId, {
        schemaVersion: 2,
        snapshotId: resolvedSnapId,
        sourceId,
        generatedAt: fullPayload.generatedAt,
        sourceHealth: healthMap.get(sourceId) ?? null,
        records: Object.create(null)
      });
    }

    audits.get(sourceId).records[record.id] = {
      id: record.id,
      name: record.name ?? null,
      status: record.status,
      httpStatus: record.httpStatus ?? null,
      evidence: record.evidence,
      error: record.error ?? null,
      verification: record.verification ?? null,
      collection: record.collection ?? null,
      raw: record.raw ?? null,
      observations: observationsByProduct.get(record.id) ?? []
    };

    const computedSavedKey = savedKey(record);
    const rawFlags = extractRawFlags(record.raw);
    const effectiveSourceUrl = record.sourceUrl;

    const compact = {
      id: record.id,
      sourceId,
      savedKey: computedSavedKey,
      category: record.category,
      status: record.status,
      statusLabel: record.statusLabel,
      evidence: record.evidence,
      ev: encodeEvidenceLevel(record.evidenceLevel, record.stockCount ?? null),
      rk: encodeRiskTags(record.riskTags)
    };

    if (record.provider !== src.provider) compact.provider = record.provider;
    if ((record.providerId ?? null) !== src.providerId) {
      compact.providerId = record.providerId ?? null;
    }
    if (record.adapter !== src.adapter) compact.adapter = record.adapter;
    if (effectiveSourceUrl !== src.defaultSourceUrl) compact.sourceUrl = effectiveSourceUrl;
    if (record.finalUrl !== undefined) {
      if (record.finalUrl === effectiveSourceUrl) compact.sameFinalUrl = true;
      else compact.finalUrl = record.finalUrl;
    }
    if (record.fetchedAt && record.fetchedAt !== fullPayload.generatedAt) {
      compact.fetchedAt = record.fetchedAt;
    }
    if (record.observedAt !== undefined) compact.observedAt = record.observedAt;
    if (record.stockCount !== undefined) compact.stockCount = record.stockCount;
    if (record.price !== undefined) compact.price = record.price;
    if (record.priceValue !== undefined) compact.priceValue = record.priceValue;
    if (record.currency !== undefined) compact.currency = record.currency;
    if (record.name !== undefined) compact.name = record.name;
    if (record.region !== undefined) compact.region = record.region;
    if (Array.isArray(record.regions) && record.regions.length > 0) {
      compact.regions = record.regions;
    }
    if (record.route !== undefined) compact.route = record.route;
    if (record.carrier !== undefined) compact.carrier = record.carrier;
    if (record.ipType !== undefined) compact.ipType = record.ipType;
    if (record.hardware !== undefined) compact.hardware = record.hardware;
    if (record.bandwidth !== undefined) compact.bandwidth = record.bandwidth;
    if (record.orderUrl !== undefined) compact.orderUrl = record.orderUrl;
    if (record.productUrl !== undefined) compact.productUrl = record.productUrl;
    if (record.note !== undefined) compact.note = record.note;
    if (record.error !== undefined) compact.error = record.error;
    if (record.diagnostic) compact.diagnostic = true;
    if (record.httpStatus !== undefined) compact.httpStatus = record.httpStatus;
    const recordFeatures = record.features !== undefined ? record.features : record.raw?.features;
    if (recordFeatures !== undefined) compact.features = recordFeatures;
    if (rawFlags) compact.rawFlags = rawFlags;
    if (record.verification && typeof record.verification === "object") {
      const v = record.verification;
      const hasVerifiedAt = Object.hasOwn(v, "verifiedAt");
      compact.verification = {
        state: v.state,
        priceKind: v.priceKind,
        ...(hasVerifiedAt ? { verifiedAt: v.verifiedAt } : {})
      };
    }
    if (record.collection?.pageLimitReached) {
      compact.collection = { pageLimitReached: true };
    }

    return compact;
  });

  const snapshot = {
    schemaVersion: 2,
    dictVersion: DICT_VERSION,
    snapshotId: resolvedSnapId,
    v1Sha256,
    generatedAt: fullPayload.generatedAt,
    publishedAt,
    sourceCount: fullPayload.sourceCount,
    summary: { ...fullPayload.summary },
    eventTracking: { ...fullPayload.eventTracking },
    events: fullPayload.events ?? [],
    ...(fullPayload.exchangeRates !== undefined
      ? { exchangeRates: fullPayload.exchangeRates }
      : {}),
    ...(fullPayload.sourceHealth !== undefined ? { sourceHealth: fullPayload.sourceHealth } : {}),
    ...(fullPayload.announcements !== undefined
      ? { announcements: fullPayload.announcements }
      : {}),
    sources,
    products: compactProducts
  };

  return { snapshot, audits };
}

/**
 * Decodes a validated v2 CompactSnapshot back into full business-equivalent product records
 * without requiring any `audit/<sourceId>.json` request.
 */
export function decodeCompactSnapshot(compactInput) {
  const parsed = validateCompactSnapshotFast(compactInput);

  const products = parsed.products.map((c) => {
    const src = Object.hasOwn(parsed.sources, c.sourceId) ? parsed.sources[c.sourceId] : null;
    if (!src) {
      throw new Error(`Product ${c.id} references missing source ${c.sourceId}`);
    }
    const sourceUrl = c.sourceUrl ?? src.defaultSourceUrl;
    const finalUrl = c.sameFinalUrl ? sourceUrl : c.finalUrl;
    const rawReconstructed =
      c.features !== undefined || c.rawFlags !== undefined
        ? {
            ...(c.features !== undefined ? { features: c.features } : {}),
            ...(c.rawFlags || {})
          }
        : undefined;

    const record = {
      id: c.id,
      sourceId: c.sourceId,
      savedKey: c.savedKey,
      provider: c.provider ?? src.provider,
      ...(c.providerId !== undefined
        ? { providerId: c.providerId }
        : src.providerId !== null
          ? { providerId: src.providerId }
          : {}),
      category: c.category,
      adapter: c.adapter ?? src.adapter,
      sourceUrl,
      ...(finalUrl !== undefined ? { finalUrl } : {}),
      fetchedAt: c.fetchedAt ?? parsed.generatedAt,
      ...(c.observedAt !== undefined ? { observedAt: c.observedAt } : {}),
      status: c.status,
      statusLabel: c.statusLabel,
      ...(c.stockCount !== undefined ? { stockCount: c.stockCount } : {}),
      ...(c.price !== undefined ? { price: c.price } : {}),
      ...(c.priceValue !== undefined ? { priceValue: c.priceValue } : {}),
      ...(c.currency !== undefined ? { currency: c.currency } : {}),
      ...(c.name !== undefined ? { name: c.name } : {}),
      ...(c.region !== undefined ? { region: c.region } : {}),
      ...(c.regions !== undefined ? { regions: c.regions } : {}),
      ...(c.route !== undefined ? { route: c.route } : {}),
      ...(c.carrier !== undefined ? { carrier: c.carrier } : {}),
      ...(c.ipType !== undefined ? { ipType: c.ipType } : {}),
      ...(c.hardware !== undefined ? { hardware: c.hardware } : {}),
      ...(c.bandwidth !== undefined ? { bandwidth: c.bandwidth } : {}),
      ...(c.orderUrl !== undefined ? { orderUrl: c.orderUrl } : {}),
      ...(c.productUrl !== undefined ? { productUrl: c.productUrl } : {}),
      evidence: c.evidence,
      ...(c.note !== undefined ? { note: c.note } : {}),
      ...(c.error !== undefined ? { error: c.error } : {}),
      ...(c.diagnostic ? { diagnostic: true } : {}),
      ...(c.httpStatus !== undefined ? { httpStatus: c.httpStatus } : {}),
      evidenceLevel: decodeEvidenceLevel(c.ev, c.stockCount ?? null, parsed.dictVersion),
      riskTags: decodeRiskTags(c.rk, parsed.dictVersion),
      ...(c.verification !== undefined ? { verification: c.verification } : {}),
      ...(c.collection !== undefined ? { collection: c.collection } : {}),
      ...(rawReconstructed !== undefined ? { raw: rawReconstructed } : {})
    };
    return record;
  });

  return {
    schemaVersion: 1,
    v2SnapshotId: parsed.snapshotId,
    v1Sha256: parsed.v1Sha256,
    generatedAt: parsed.generatedAt,
    publishedAt: parsed.publishedAt,
    sourceCount: parsed.sourceCount,
    summary: parsed.summary,
    eventTracking: parsed.eventTracking,
    events: parsed.events,
    ...(parsed.exchangeRates !== undefined ? { exchangeRates: parsed.exchangeRates } : {}),
    ...(parsed.sourceHealth !== undefined ? { sourceHealth: parsed.sourceHealth } : {}),
    ...(parsed.announcements !== undefined ? { announcements: parsed.announcements } : {}),
    products
  };
}

/**
 * Verifies on actual serialized CompactSnapshot JSON bytes (re-parsed & decoded) that
 * EVERY product's identity, savedKey (?cmp=), pricing, CNY conversion, route matching,
 * full-text search, evidence rank/label, 7+8 tag evaluation, sort order, and provider health
 * match the source v1 FullPayload with zero divergence.
 */
export function assertLosslessParity(fullPayload, serializedCompactJson, nowMs = Date.now()) {
  const text =
    typeof serializedCompactJson === "string"
      ? serializedCompactJson
      : Buffer.from(serializedCompactJson).toString("utf8");
  const decodedPayload = decodeCompactSnapshot(JSON.parse(text));

  if (decodedPayload.products.length !== fullPayload.products.length) {
    throw new Error(
      `Parity failure: product count ${decodedPayload.products.length} !== ${fullPayload.products.length}`
    );
  }

  const eventIndex = buildEventIndex(fullPayload.events || []);
  const normFullAll = fullPayload.products.map((r, i) =>
    normalizeProduct(r, i, fullPayload.exchangeRates, eventIndex, nowMs)
  );
  const normDecAll = decodedPayload.products.map((r, i) =>
    normalizeProduct(r, i, decodedPayload.exchangeRates, eventIndex, nowMs)
  );

  for (let i = 0; i < normFullAll.length; i += 1) {
    const f = normFullAll[i];
    const d = normDecAll[i];
    const orig = fullPayload.products[i];
    const decRaw = decodedPayload.products[i];

    // Check raw savedKey calculation (ignoring cached property) as well as normalized _key (?cmp=)
    const recomputedKey = savedKey({ ...decRaw, savedKey: undefined });
    if (f._key !== d._key || savedKey(orig) !== recomputedKey) {
      throw new Error(`Parity failure [${f.id}]: savedKey mismatch (${f._key} vs ${d._key})`);
    }
    if (JSON.stringify(priceQuote(orig)) !== JSON.stringify(priceQuote(decRaw))) {
      throw new Error(`Parity failure [${f.id}]: priceQuote mismatch`);
    }
    if (
      monthlyCny(orig, fullPayload.exchangeRates, nowMs) !==
      monthlyCny(decRaw, decodedPayload.exchangeRates, nowMs)
    ) {
      throw new Error(`Parity failure [${f.id}]: monthlyCny mismatch`);
    }
    if (f._declaredRouteText !== d._declaredRouteText) {
      throw new Error(`Parity failure [${f.id}]: declaredRouteText mismatch`);
    }
    for (const opt of ROUTE_OPTIONS) {
      if (matchesRoute(f, opt.value) !== matchesRoute(d, opt.value)) {
        throw new Error(`Parity failure [${f.id}]: matchesRoute(${opt.value}) mismatch`);
      }
    }
    if (f._search !== d._search) {
      throw new Error(`Parity failure [${f.id}]: search text mismatch`);
    }
    if (
      f._evidenceRank !== d._evidenceRank ||
      JSON.stringify(f.evidenceLevel) !== JSON.stringify(d.evidenceLevel)
    ) {
      throw new Error(`Parity failure [${f.id}]: evidenceLevel/rank mismatch`);
    }
    if (JSON.stringify(f.riskTags) !== JSON.stringify(d.riskTags)) {
      throw new Error(`Parity failure [${f.id}]: riskTags mismatch`);
    }
    const origCheckout = orig.orderUrl || orig.productUrl || orig.sourceUrl || "";
    const decCheckout = decRaw.orderUrl || decRaw.productUrl || decRaw.sourceUrl || "";
    if (origCheckout !== decCheckout) {
      throw new Error(`Parity failure [${f.id}]: checkout URL mismatch (${origCheckout} vs ${decCheckout})`);
    }
    if ((orig.productUrl ?? null) !== (decRaw.productUrl ?? null)) {
      throw new Error(
        `Parity failure [${f.id}]: productUrl mismatch (${orig.productUrl ?? null} vs ${decRaw.productUrl ?? null})`
      );
    }
    if (JSON.stringify(f._planTags) !== JSON.stringify(d._planTags)) {
      throw new Error(`Parity failure [${f.id}]: planTags mismatch`);
    }
    if (Boolean(f._excludedNonVps) !== Boolean(d._excludedNonVps)) {
      throw new Error(`Parity failure [${f.id}]: excludedNonVps mismatch`);
    }
  }

  const fullPlans = normFullAll.filter((p) => !p.diagnostic && !p._excludedNonVps);
  const decPlans = normDecAll.filter((p) => !p.diagnostic && !p._excludedNonVps);

  for (const opt of SORT_OPTIONS) {
    const idsF = sortProducts(fullPlans, opt.value).map((p) => p.id);
    const idsD = sortProducts(decPlans, opt.value).map((p) => p.id);
    if (idsF.length !== idsD.length || idsF.some((id, idx) => id !== idsD[idx])) {
      throw new Error(`Parity failure: sortProducts(${opt.value}) order mismatch`);
    }
  }

  const rankedF = rankProvidersByPopularity(fullPlans).map((x) => ({
    id: x.provider.id,
    shopTags: x.shopTags
  }));
  const rankedD = rankProvidersByPopularity(decPlans).map((x) => ({
    id: x.provider.id,
    shopTags: x.shopTags
  }));
  if (JSON.stringify(rankedF) !== JSON.stringify(rankedD)) {
    throw new Error("Parity failure: rankProvidersByPopularity / shopTags mismatch");
  }

  for (const prov of providers) {
    const hf = providerHealth(prov, normFullAll);
    const hd = providerHealth(prov, normDecAll);
    if (
      hf.state !== hd.state ||
      hf.available !== hd.available ||
      hf.unavailable !== hd.unavailable ||
      hf.blocked !== hd.blocked ||
      hf.error !== hd.error ||
      hf.pageLimitReached !== hd.pageLimitReached
    ) {
      throw new Error(`Parity failure: providerHealth(${prov.id}) mismatch`);
    }
  }

  return true;
}
