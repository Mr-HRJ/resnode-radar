import { FullProductSchema } from "@resnode-radar/contracts/schemas";
import { timestampMs } from "../events/radar-events.js";

export const REGISTERED_ADAPTERS = Object.freeze([
  "aaitr_store",
  "lagom_product_list",
  "public_catalog",
  "racknerd_kvm",
  "vircs_inertia_product",
  "whmcs_group",
  "whmcs_pid_watch",
  "zlidc_product_wrap"
]);

export const REGISTERED_CATALOG_FORMATS = Object.freeze([
  "100tb",
  "berohost",
  "blossomhost",
  "breacloud",
  "bwh",
  "dmit",
  "evoxt",
  "flawlessnode",
  "goldcloud",
  "greencloud",
  "halocloud",
  "hhost",
  "hkcloudx",
  "hostbill-onestep",
  "hosthatch",
  "jdidc",
  "kfchost",
  "lazycat",
  "lightnode",
  "miraigrid",
  "misaka",
  "moonvm",
  "neburst",
  "nmcloud",
  "nodemach",
  "nosla",
  "panstar",
  "paymenter",
  "pqs",
  "shandun",
  "sixclouds",
  "skyline",
  "spartan",
  "usvps24",
  "vmiss",
  "vps",
  "zgovps"
]);

const ADAPTER_SET = new Set(REGISTERED_ADAPTERS);
const FORMAT_SET = new Set(REGISTERED_CATALOG_FORMATS);

/**
 * Verifies that every configured source in sources.json maps to a registered
 * top-level adapter and (if specified) a registered catalogFormat handler.
 */
export function verifySourcesCoverage(sources) {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new Error("Sources configuration must be a non-empty array");
  }
  const seenIds = new Set();
  for (const source of sources) {
    if (!source?.id || seenIds.has(source.id)) {
      throw new Error(`Duplicate or missing source id: ${String(source?.id)}`);
    }
    seenIds.add(source.id);
    if (!ADAPTER_SET.has(source.adapter)) {
      throw new Error(`Source ${source.id} uses unregistered adapter: ${String(source.adapter)}`);
    }
    if (source.catalogFormat && !FORMAT_SET.has(source.catalogFormat)) {
      throw new Error(
        `Source ${source.id} uses unregistered catalogFormat: ${String(source.catalogFormat)}`
      );
    }
  }
  return {
    sourceCount: sources.length,
    adapters: [...new Set(sources.map((s) => s.adapter))].sort(),
    catalogFormats: [...new Set(sources.map((s) => s.catalogFormat).filter(Boolean))].sort()
  };
}

function checkSourceRecordInvariants(record, source, { expectedFetchedAtMs, seenIds }) {
  if (record.sourceId !== source.id) {
    return `sourceId mismatch (${String(record.sourceId)} !== ${source.id})`;
  }
  if (seenIds.has(record.id)) {
    return `duplicate product id ${record.id}`;
  }
  seenIds.add(record.id);

  if (Number.isFinite(expectedFetchedAtMs) && timestampMs(record.fetchedAt) !== expectedFetchedAtMs) {
    return `fetchedAt (${String(record.fetchedAt)}) does not match current collection`;
  }

  if (
    record.stockCount != null &&
    (!Number.isSafeInteger(record.stockCount) || record.stockCount < 0)
  ) {
    return `invalid stockCount (${String(record.stockCount)})`;
  }
  if (record.status === "available" && record.stockCount === 0) {
    return "available product has zero stock";
  }
  if (record.status === "available" && !record.orderUrl) {
    return "available product must include orderUrl";
  }
  if (
    record.status !== "available" &&
    record.status !== "unavailable" &&
    !record.error &&
    !record.evidence
  ) {
    return "non-available product must include evidence or error";
  }
  if (record.verification) {
    const v = record.verification;
    if (!["verified", "unverified", "historical"].includes(v.state)) {
      return `invalid verification state (${String(v.state)})`;
    }
    if (!["observed", "reference", "historical"].includes(v.priceKind)) {
      return `invalid verification priceKind (${String(v.priceKind)})`;
    }
    if (
      v.state === "verified" &&
      (!v.verifiedAt || !["available", "unavailable"].includes(record.status))
    ) {
      return "verification state contradicts stock status";
    }
    if (
      v.state === "historical" &&
      (record.status !== "unknown" || record.stockCount != null || !record.raw?.historical)
    ) {
      return "historical record must not claim live stock";
    }
  }
  return null;
}

/**
 * Enforces per-source Zod + shared stock/order/duplicate-ID invariant validation
 * at the source boundary BEFORE persisting to SQLite or merging into the global batch,
 * so a broken adapter converts cleanly into an isolated diagnostic error record without
 * poisoning SQLite state or aborting the remaining healthy sources.
 */
export function validateSourceRecords(
  source,
  records,
  enrichFn,
  makeErrorRecord,
  { expectedFetchedAt = null } = {}
) {
  const makeDiagnostic = (message) => [
    enrichFn({
      ...makeErrorRecord(source, new Error(message)),
      id: `${source.id}:schema-diagnostic`,
      diagnostic: true
    })
  ];

  if (!Array.isArray(records) || records.length === 0) {
    return [enrichFn(makeErrorRecord(source, new Error(`Adapter ${source.adapter} returned 0 records`)))];
  }

  const expectedFetchedAtMs = expectedFetchedAt ? timestampMs(expectedFetchedAt) : NaN;
  const seenIds = new Set();
  const validated = [];

  for (const rawRecord of records) {
    if (!rawRecord || typeof rawRecord !== "object") {
      return makeDiagnostic(`Adapter invariant violation on ${source.id}: record must be an object`);
    }
    const enriched = enrichFn(rawRecord);
    const parsed = FullProductSchema.safeParse(enriched);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return makeDiagnostic(
        `Adapter schema violation on ${String(rawRecord?.id ?? source.id)}: ${issue?.path?.join(".") || "record"} ${issue?.message || "invalid"}`
      );
    }
    const invariantViolation = checkSourceRecordInvariants(enriched, source, {
      expectedFetchedAtMs,
      seenIds
    });
    if (invariantViolation) {
      return makeDiagnostic(
        `Adapter invariant violation on ${String(enriched.id ?? source.id)}: ${invariantViolation}`
      );
    }
    validated.push(enriched);
  }
  return validated;
}
