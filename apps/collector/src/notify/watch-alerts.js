import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { escapeHtml, formatEventDelta, formatPriceLabel, hasStableWatchId, plain, watchCode } from "@resnode-radar/contracts";
import { TelegramWatchStore, isBusyError } from "@resnode-radar/server/tg-watch-store";
import { EVENT_HISTORY_PATH, isIntactHistory } from "../events/event-history.js";
import { comparableQuote, isTrackablePlan } from "../events/radar-events.js";
import { buildOutboundTelegramBuyUrl, sendTelegramApiMessage } from "./telegram-broadcaster.js";

const MAX_EVENT_AGE_MS = 2 * 3600_000;
// A plan that keeps flipping would otherwise message its watchers every round.
const REPEAT_GAP_MS = 3600_000;
const SEND_GAP_MS = 50;
// Well inside the 30 seconds systemd allows for stopping.
const SEND_BUDGET_MS = 20_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_REQUEST_MS = 1_000;
const DEFAULT_PAUSE_MS = 60_000;
const MAX_NAME_CHARS = 60;
// Telegram allows 4,096 visible characters.
const MAX_TEXT_CHARS = 3_900;

function isWorthAlerting(event) {
  return event?.type === "restock" || (event?.type === "price" && formatEventDelta(event)?.direction === "down");
}

/** The full list of this round's changes: the snapshot alone keeps only the newest 300. */
export function readRoundEvents(dataDir, payload) {
  try {
    const history = JSON.parse(readFileSync(join(dataDir, EVENT_HISTORY_PATH), "utf8"));
    if (history?.generatedAt === payload.generatedAt && isIntactHistory(history)) {
      return { events: history.events, renames: history.renames };
    }
  } catch {
    // Missing or unreadable: fall back to what the snapshot itself carries.
  }
  return { events: payload.events || [], renames: [] };
}

const short = (value) => {
  const chars = Array.from(plain(value));
  return chars.length > MAX_NAME_CHARS ? `${chars.slice(0, MAX_NAME_CHARS - 1).join("")}…` : chars.join("");
};

// true or false once the plan's current price can be compared with the event's; null while it cannot.
function priceStillHolds(product, event) {
  const quote = comparableQuote(product);
  if (!quote) return null;
  // The label also carries the billing cycle, which the event does not store separately.
  return quote.amount === event.priceValue && quote.currency === event.currency && product.price === event.price;
}

/**
 * Turns a chat's waiting alerts into one entry per plan, judged by the plan as it is now.
 * `ended` lists alerts known to be over; anything in neither list simply keeps waiting.
 */
function selectEntries(store, chatId, productsById, nowMs) {
  const byProduct = new Map();
  const ended = [];
  for (const alert of store.waitingAlerts(chatId, nowMs)) {
    if (nowMs - alert.eventMs > MAX_EVENT_AGE_MS) ended.push(alert.eventId);
    else byProduct.set(alert.productId, [...(byProduct.get(alert.productId) || []), alert]);
  }
  const entries = [];
  for (const [productId, alerts] of byProduct) {
    const product = productsById.get(productId);
    // A failed request or third-party snapshot can neither confirm nor end a queued alert.
    if (!isTrackablePlan(product) || !hasStableWatchId(product)) continue;
    if (product.status === "unavailable") {
      ended.push(...alerts.map((alert) => alert.eventId));
      continue;
    }
    if (product.stockCount === 0) continue;
    const valid = [];
    for (const alert of alerts) {
      // A queued change may outlive the offer that owned its id.
      const { name, providerId, provider } = alert.event;
      if (plain(product.name) !== plain(name) || (providerId ? product.providerId !== providerId : plain(product.provider) !== plain(provider))) {
        ended.push(alert.eventId);
        continue;
      }
      const holds = alert.event.type === "price" ? priceStillHolds(product, alert.event) : true;
      if (holds === false) ended.push(alert.eventId);
      else if (holds) valid.push(alert);
    }
    if (valid.length === 0 || nowMs - store.lastSentMs(chatId, productId) < REPEAT_GAP_MS) continue;
    entries.push({
      product,
      restocked: valid.some((alert) => alert.event.type === "restock"),
      priceDrop: valid.findLast((alert) => alert.event.type === "price")?.event ?? null,
      event: valid.at(-1).event,
      eventIds: valid.map((alert) => alert.eventId)
    });
  }
  // Restocks sell out first, so they lead the message.
  entries.sort((a, b) => Number(b.restocked) - Number(a.restocked));
  return { entries, ended };
}

function formatEntry({ product, restocked, priceDrop, event }, siteOrigin) {
  const changes = [];
  if (restocked) {
    const left = Number.isInteger(product.stockCount) && product.stockCount > 0 ? ` · 余 ${product.stockCount}` : "";
    changes.push(`🟢 补货${left}`);
  }
  if (priceDrop) changes.push(`📉 降价 ${formatEventDelta(priceDrop).label}`);
  const url = buildOutboundTelegramBuyUrl(event, product, siteOrigin);
  return (
    `\n${changes.join(" ｜ ")}\n<b>[${escapeHtml(short(product.provider))}] ${escapeHtml(short(product.name))}</b>\n` +
    `💰 <code>${escapeHtml(formatPriceLabel(product))}</code> ｜ <a href="${escapeHtml(url)}">前往官网</a>\n` +
    `取消：/u_${watchCode(product.id)}`
  );
}

const visibleLength = (html) => html.replace(/<[^>]+>/g, "").length;

/** One message with as many entries as fit; the rest keep waiting for the next round. */
function composeMessage(entries, siteOrigin) {
  const lines = ["<b>🔔 你订阅的套餐有变化</b>"];
  const footer = "\n库存以官网为准。";
  let length = visibleLength(lines[0]) + footer.length;
  const eventIds = [];
  for (const entry of entries) {
    const block = formatEntry(entry, siteOrigin);
    length += visibleLength(block) + 1;
    if (length > MAX_TEXT_CHARS && eventIds.length > 0) break;
    lines.push(block);
    eventIds.push(...entry.eventIds);
  }
  return { text: [...lines, footer].join("\n"), eventIds };
}

// Deleting someone's subscriptions needs Telegram's own word that the chat is closed for good. A 403
// from a proxy or gateway, or for any other reason, is just a failed delivery.
const isGone = (err) =>
  err?.refused === true &&
  [400, 403].includes(err.status) &&
  /bot was blocked by the user|user is deactivated|chat not found|peer_id_invalid|bot can't initiate conversation/i.test(String(err.message));

/**
 * Messages each chat about the plans it follows, at most one message per chat and round.
 *
 * Delivery: alerts wait in SQLite until Telegram confirms them, they expire after two hours, or they
 * stop being true. A refusal costs nothing. When the outcome is unknown (no answer, a gateway error, a
 * crash after claiming) the alert is tried once more and then given up: at most one duplicate, and a
 * loss only if both attempts end that way.
 */
export async function deliverWatchAlerts(payload, options) {
  const {
    dbPath, botToken, siteOrigin, events = payload?.events || [], renames = [], signal = null,
    logger = console, fetchImpl = globalThis.fetch, clock = Date.now
  } = options;
  const result = { sent: 0, removedChats: 0, failed: 0, pausedUntil: 0 };
  // The bot creates the file with the first subscription.
  if (!existsSync(dbPath)) return result;

  const products = Array.isArray(payload?.products) ? payload.products : [];
  const productsById = new Map(products.map((product) => [product.id, product]));
  const store = new TelegramWatchStore(dbPath);
  try {
    result.pausedUntil = store.pausedUntil();
    const paused = result.pausedUntil > clock();
    try {
      store.cleanup(clock());
      store.applyRenames(renames);
      store.enqueue(
        events.filter((event) => isWorthAlerting(event) && clock() - Date.parse(event.at) <= MAX_EVENT_AGE_MS)
      );
    } catch (err) {
      // The caller still has to learn about a pause that is already known.
      if (!paused) throw err;
      logger.error?.(`[watch-alerts] Queue upkeep failed during a pause: ${err?.message || err}`);
    }
    if (paused) return result;

    const deadline = clock() + SEND_BUDGET_MS;
    for (const chatId of store.waitingChats()) {
      if (signal?.aborted || clock() >= deadline) break;
      const { entries, ended } = selectEntries(store, chatId, productsById, clock());
      store.dismiss(chatId, ended);
      if (entries.length === 0) continue;
      const { text, eventIds } = composeMessage(entries, siteOrigin);
      // Whatever changed in the meantime is looked at again next round.
      if (!store.claim(chatId, eventIds, { clock, maxAgeMs: MAX_EVENT_AGE_MS, repeatGapMs: REPEAT_GAP_MS })) continue;
      const timeoutMs = Math.min(REQUEST_TIMEOUT_MS, deadline - clock());
      if (signal?.aborted || timeoutMs < MIN_REQUEST_MS) {
        store.requeue(chatId, eventIds);
        break;
      }
      try {
        await sendTelegramApiMessage({ botToken, chatId, text, parseMode: "HTML", fetchImpl, timeoutMs });
      } catch (err) {
        if (isGone(err)) {
          store.transaction(() => store.removeChat(chatId));
          result.removedChats += 1;
          continue;
        }
        result.failed += 1;
        logger.error?.(`[watch-alerts] Delivery failed (${err?.status ?? "no answer"}): ${err?.name || "Error"}`);
        if (err?.status === 429) {
          // Told to the caller even if it cannot be stored: the channel shares this bot's limit.
          result.pausedUntil = clock() + (Number.isFinite(err.retryAfter) ? err.retryAfter * 1000 : DEFAULT_PAUSE_MS);
          try {
            store.pauseUntil(result.pausedUntil);
            if (err.refused) store.requeue(chatId, eventIds);
          } catch (storeErr) {
            logger.error?.(`[watch-alerts] Could not record the rate limit: ${storeErr?.message || storeErr}`);
          }
          break;
        }
        if (err?.refused) store.requeue(chatId, eventIds);
        if (err?.status === 401) break;
        continue;
      }
      confirmSent(store, chatId, eventIds, clock(), logger);
      result.sent += 1;
      await new Promise((done) => setTimeout(done, SEND_GAP_MS));
    }
  } finally {
    store.close();
  }
  if (result.sent || result.removedChats) {
    logger.log?.(`[watch-alerts] Sent ${result.sent} alert(s), removed ${result.removedChats} unreachable chat(s).`);
  }
  return result;
}

function confirmSent(store, chatId, eventIds, nowMs, logger) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      store.markSent(chatId, eventIds, nowMs);
      return;
    } catch (err) {
      if (attempt < 3 && isBusyError(err)) continue;
      logger.error?.(`[watch-alerts] Sent, but could not record it: ${err?.message || err}`);
      return;
    }
  }
}
