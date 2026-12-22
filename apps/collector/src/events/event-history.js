import {
  diffRuns,
  eventsCompleteSince,
  isRadarEvent,
  justAfter,
  maxObservationGapMs,
  mergeEvents,
  renamedPlans,
  retentionDays,
  timestampMs
} from "./radar-events.js";
import { isExcludedNonVpsRecord } from "@resnode-radar/contracts";

// The snapshot carries only the newest `eventLimit` events, which busy days fill in hours.
// This derived file accumulates every published run so the 7-day views show seven days.
export const EVENT_HISTORY_PATH = "v2/events.json";
export const eventHistoryLimit = 5_000;
const windowMs = retentionDays * 86_400_000;

// A file with even one bad row has lost something; its coverage can no longer be trusted.
export function isIntactHistory(history, now = Infinity) {
  const generatedAt = timestampMs(history?.generatedAt);
  const coverageFrom = timestampMs(history?.coverageFrom);
  if (history?.schemaVersion !== 1 || !(generatedAt <= now) || !Number.isFinite(coverageFrom)) return false;
  if (!Array.isArray(history.events) || !Array.isArray(history.renames)) return false;
  let lastRename = -Infinity;
  for (const rename of history.renames) {
    const at = timestampMs(rename?.at);
    const named = [rename?.from, rename?.to].every((id) => typeof id === "string" && id.trim());
    if (!named || rename.from === rename.to || !(at >= lastRename && at <= generatedAt)) return false;
    if (rename.publishedAt !== undefined && !(timestampMs(rename.publishedAt) >= at)) return false;
    lastRename = at;
  }
  let last = Infinity;
  for (const event of history.events) {
    const at = timestampMs(event?.at);
    if (!isRadarEvent(event) || at > last || at > generatedAt) return false;
    last = at;
  }
  return true;
}

/**
 * Merges a published payload into the rolling history. `previousPayload` is the inventory this one
 * replaced: with it, changes beyond the snapshot's 300-row cut are kept as well.
 */
export function buildEventHistory(previous, payload, { excludedProductIds = null, previousPayload = null } = {}) {
  const now = timestampMs(payload?.generatedAt);
  if (!Number.isFinite(now) || !Array.isArray(payload.events)) {
    throw new Error("Event history needs a published payload with generatedAt and events");
  }
  const startedAt = payload.eventTracking?.startedAt ?? payload.generatedAt;
  // A new baseline starts a new timeline; nothing from the old one may be passed off as part of it.
  const intact = isIntactHistory(previous, now) && previous.startedAt === startedAt;
  const lastRun = timestampMs(previousPayload?.generatedAt);
  // Comparable only when this run was tracked against that inventory, not started as a new baseline.
  const comparable =
    lastRun < now &&
    timestampMs(payload.eventTracking?.startedAt) <= lastRun &&
    Array.isArray(previousPayload.products);
  const fresh = comparable
    ? diffRuns(previousPayload.products, payload.products, payload.generatedAt, previousPayload.generatedAt)
    : [];

  // `coverageFrom` promises that no recorded change at or after it is missing from `events`.
  const payloadFrom = eventsCompleteSince(payload);
  const historyEnd = intact ? timestampMs(previous.generatedAt) : NaN;
  const linked = payloadFrom <= historyEnd + 1 || (comparable && lastRun <= historyEnd);
  let from = Number.isFinite(payloadFrom) ? payloadFrom : now;
  if (linked) from = Math.min(from, timestampMs(previous.coverageFrom));
  else if (comparable) from = Math.min(from, lastRun + 1);
  if (now - (comparable ? lastRun : historyEnd) > maxObservationGapMs) from = Math.max(from, now);
  from = Math.max(from, now - windowMs);

  // Plans still listed were judged with their specs above; for vanished ones only the name is left.
  const currentIds = new Set((payload.products || []).map((product) => product.id));
  const merged = mergeEvents(
    intact ? previous.events : [],
    [...fresh, ...payload.events],
    payload.generatedAt,
    null,
    { excludedProductIds, limit: Infinity }
  ).filter((event) => currentIds.has(event.productId) || !isExcludedNonVpsRecord(event));
  // Alerts read this run's changes from here, so the size cap only ever drops older ones.
  const thisRun = merged.findIndex((event) => timestampMs(event.at) < now);
  const events = merged.slice(0, Math.max(eventHistoryLimit, thisRun < 0 ? merged.length : thisRun));
  if (merged.length > events.length) from = Math.max(from, justAfter(events.at(-1)));

  const renames = [
    ...(intact ? previous.renames : []),
    ...(comparable
      ? renamedPlans(previousPayload.products, payload.products).map((rename) => ({
          ...rename,
          at: payload.generatedAt,
          // The previous id was still on screen while the collector was running.
          ...(payload.publishedAt ? { publishedAt: payload.publishedAt } : {})
        }))
      : [])
  ].filter((rename) => timestampMs(rename?.at) >= now - windowMs);

  return {
    schemaVersion: 1,
    generatedAt: payload.generatedAt,
    retentionDays,
    // Identifies the timeline this file belongs to; a rolled-back snapshot may belong to another.
    startedAt,
    coverageFrom: new Date(from).toISOString(),
    events,
    renames
  };
}
