import { resolveSiteAssetUrl } from "@resnode-radar/contracts";

const EVENT_TYPES = ["restock", "soldout", "price"];

/**
 * Loads the rolling 7-day event file. Returns null when this deployment does not publish one
 * (or it is malformed); callers then keep the shorter list from the snapshot and say so.
 */
export async function fetchEventHistory({ doc, locationHref, fetchImpl, signal } = {}) {
  const url = resolveSiteAssetUrl("data/v2/events.json", { doc, locationHref });
  const res = await fetchImpl(url, {
    cache: "no-cache",
    signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    headers: { accept: "application/json" }
  });
  if (!res.ok) return null;
  const body = await res.json();
  if (
    body?.schemaVersion !== 1 ||
    !Number.isFinite(Date.parse(body.generatedAt)) ||
    !Number.isFinite(Date.parse(body.coverageFrom)) ||
    !Array.isArray(body.events)
  ) {
    return null;
  }
  // One bad row means others may be missing too, and then `coverageFrom` cannot be believed.
  const intact = body.events.every(
    (ev) =>
      typeof ev?.id === "string" &&
      typeof ev.productId === "string" &&
      EVENT_TYPES.includes(ev.type) &&
      Number.isFinite(Date.parse(ev.at))
  );
  if (!intact) return null;
  const renames = body.renames ?? [];
  if (!Array.isArray(renames)) return null;
  let previous = -Infinity;
  for (const rename of renames) {
    const at = Date.parse(rename?.at);
    if (![rename?.from, rename?.to].every((id) => typeof id === "string" && id.trim()) ||
        rename.from === rename.to || !(at >= previous && at <= Date.parse(body.generatedAt))) return null;
    previous = at;
  }
  return {
    startedAt: body.startedAt,
    generatedAt: body.generatedAt,
    coverageFrom: body.coverageFrom,
    renames,
    events: body.events
  };
}
