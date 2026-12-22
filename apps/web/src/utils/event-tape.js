const BATCH_PREVIEW = 3;
const FLIP_MIN = 2;
const providerOf = (ev) => ev.providerId || ev.provider;

// Walk from the current snapshot back in time. Each target then already names the final
// product, including when the same offer alternates between two catalogue ids.
export function resolveRenames(renames, snapshotMs) {
  const ids = new Map();
  const resolved = [];
  for (let i = renames.length - 1; i >= 0; i--) {
    const { from, to, at } = renames[i];
    const ms = Date.parse(at);
    if (ms > snapshotMs) continue;
    const target = ids.get(to) ?? to;
    ids.set(from, target);
    resolved.push({ from, to: target, ms });
  }
  return resolved;
}

// Both lists are newest first. An event at or after a rename may already be a reuse of the id.
export function followEventRenames(events, changes) {
  if (!changes.length) return events;
  const ids = new Map();
  let next = 0;
  return events.map((event) => {
    const at = Date.parse(event.at);
    while (next < changes.length && changes[next].ms > at) {
      const { from, to } = changes[next++];
      ids.set(from, to);
    }
    const target = ids.get(event.productId);
    return target && target !== event.productId ? { ...event, productId: target } : event;
  });
}

// How often each product switched between in stock and sold out, newest event first.
function countFlips(events) {
  const state = new Map();
  for (const { type, productId } of events) {
    if (type === "price") continue;
    const cur = state.get(productId);
    if (!cur) state.set(productId, { type, flips: 0 });
    else if (cur.type !== type) state.set(productId, { type, flips: cur.flips + 1 });
  }
  return state;
}

/**
 * Turns a newest-first event list into tape rows. A product that keeps switching state keeps only
 * its newest row, and one provider's bulk change in a single run shows a few rows plus a toggle.
 */
export function foldEventTape(events, { allEvents = events, expanded = new Set() } = {}) {
  const flips = countFlips(allEvents);
  const shown = new Set();
  const batches = new Map();
  const kept = events.filter((ev) => {
    const unstable = ev.type !== "price" && flips.get(ev.productId)?.flips >= FLIP_MIN;
    if (unstable && shown.has(ev.productId)) return false;
    if (unstable) shown.add(ev.productId);
    const key = `${ev.at}|${ev.type}|${providerOf(ev)}`;
    batches.set(key, (batches.get(key) || 0) + 1);
    return true;
  });
  const position = new Map();
  const rows = [];
  for (const ev of kept) {
    const batchKey = `${ev.at}|${ev.type}|${providerOf(ev)}`;
    const size = batches.get(batchKey);
    const index = position.get(batchKey) || 0;
    position.set(batchKey, index + 1);
    // Folding a single leftover row would save nothing.
    const foldable = size > BATCH_PREVIEW + 1;
    const open = expanded.has(batchKey);
    if (foldable && !open && index >= BATCH_PREVIEW) continue;
    const flipCount = ev.type === "price" ? 0 : flips.get(ev.productId)?.flips || 0;
    rows.push({
      ev,
      flips: flipCount >= FLIP_MIN ? flipCount : 0,
      batch:
        foldable && index === BATCH_PREVIEW - 1
          ? { key: batchKey, hidden: size - BATCH_PREVIEW, open }
          : null
    });
  }
  return rows;
}

// Lets quieter providers show up in short highlight lists; order is otherwise kept.
export function spreadByProvider(events, limit, perProvider) {
  const used = new Map();
  const picked = [];
  const overflow = [];
  for (const ev of events) {
    const key = providerOf(ev);
    const n = used.get(key) || 0;
    if (n < perProvider) {
      used.set(key, n + 1);
      picked.push(ev);
      if (picked.length === limit) return picked;
    } else {
      overflow.push(ev);
    }
  }
  return [...picked, ...overflow.slice(0, limit - picked.length)];
}
