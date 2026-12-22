import { positionalId } from "./identity.js";

// A subscription follows the product id between runs. A card position or a Reader fallback
// can disappear or point at another offer as soon as the official catalogue returns.
export function hasStableWatchId(plan) {
  const id = plan?.id;
  if (typeof id !== "string" || !id.trim() || plan.diagnostic || plan.error) return false;
  return (
    plan.evidenceLevel?.value !== "snapshot" &&
    plan.raw?.strategy !== "reader_snapshot" &&
    plan.rawFlags?.strategy !== "reader_snapshot" &&
    !positionalId(plan, String(plan.sourceId || plan.providerId || plan.provider || ""), id)
  );
}

/**
 * Short, stable code for a product id, usable in Telegram commands (`/w_<code>`) and deep links
 * (`?start=w_<code>`), which allow only letters, digits and underscores. 53-bit hash, base 36.
 */
export function watchCode(productId) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (const ch of String(productId)) {
    const code = ch.codePointAt(0);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function telegramWatchUrl(botHandle, productId) {
  const bot = String(botHandle || "").trim().replace(/^@/, "");
  return /^[A-Za-z0-9_]{5,32}$/.test(bot) ? `https://t.me/${bot}?start=w_${watchCode(productId)}` : "";
}
