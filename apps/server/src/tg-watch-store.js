import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { watchCode } from "@resnode-radar/contracts";

export const MAX_WATCHES_PER_CHAT = 20;
const HOUR_MS = 3_600_000;
const SENT_RETENTION_MS = 24 * HOUR_MS;
const QUEUE_RETENTION_MS = 3 * HOUR_MS;
const COMMAND_RETENTION_MS = 48 * HOUR_MS;
// A row still marked as sending after this long was left behind by a crash or a lost answer.
const CLAIM_STALE_MS = 60_000;
const MAX_ATTEMPTS = 2;
const ALL_PLANS = "*";

/** The bot (server) and the collector are separate processes and must open the same file. */
export function resolveWatchDbPath(dataDir, env = process.env, cwd = process.cwd()) {
  const explicit = String(env?.TG_WATCH_DB || "").trim();
  if (explicit) return resolve(cwd, explicit);
  const stateDir = String(env?.MONITOR_STATE_DIR || "").trim();
  return join(stateDir ? resolve(cwd, stateDir) : join(dataDir, "state"), "tg-watches.sqlite");
}

export function isBusyError(err) {
  return err?.errcode === 5 || /database is (?:locked|busy)/i.test(String(err?.message || ""));
}

/**
 * Telegram plan subscriptions and the alerts waiting to be sent for them.
 *
 * Personal data per chat: the plans it follows, since when and in which catalogue; its alerts (a copy of the public
 * event, delivery state, attempts and times), kept about 3 hours unsent and 24 hours once sent; and
 * the number, time and cancellation flag of its last command per plan and of its last "unsubscribe from everything", even
 * if there was nothing to remove, kept about 48 hours. Unsubscribing from a plan
 * deletes its alerts at once. Expired rows go with the next collector round.
 */
export class TelegramWatchStore {
  constructor(dbPath, { busyTimeoutMs = 2_000 } = {}) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout=${Math.max(0, Math.floor(busyTimeoutMs))};
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS watches (
        chat_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        label TEXT NOT NULL,
        since_ms INTEGER NOT NULL,
        catalog_ms INTEGER,
        PRIMARY KEY (chat_id, product_id)
      );
      CREATE INDEX IF NOT EXISTS watches_product ON watches (product_id);
      CREATE TABLE IF NOT EXISTS alerts (
        chat_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        event_ms INTEGER NOT NULL,
        event TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        claimed_ms INTEGER,
        sent_ms INTEGER,
        PRIMARY KEY (chat_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS commands (
        chat_id TEXT NOT NULL,
        code TEXT NOT NULL,
        update_id INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL,
        cancelled INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (chat_id, code)
      );
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
    `);
  }

  transaction(work) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // --- Subscriptions (bot) -------------------------------------------------------------------

  list(chatId) {
    return this.db
      .prepare("SELECT product_id AS productId, label FROM watches WHERE chat_id = ? ORDER BY since_ms, product_id")
      .all(String(chatId));
  }

  /** Returns "added", "exists" or "full". */
  add(chatId, productId, label, nowMs = Date.now(), catalogMs = null) {
    const chat = String(chatId);
    const current = this.list(chat);
    if (current.some((watch) => watch.productId === productId)) return "exists";
    if (current.length >= MAX_WATCHES_PER_CHAT) return "full";
    this.db
      .prepare("INSERT INTO watches (chat_id, product_id, label, since_ms, catalog_ms) VALUES (?, ?, ?, ?, ?)")
      .run(chat, productId, label, nowMs, Number.isFinite(catalogMs) ? catalogMs : null);
    return "added";
  }

  remove(chatId, productId) {
    const args = [String(chatId), productId];
    this.db.prepare("DELETE FROM alerts WHERE chat_id = ? AND product_id = ?").run(...args);
    return this.db.prepare("DELETE FROM watches WHERE chat_id = ? AND product_id = ?").run(...args).changes > 0;
  }

  removeChat(chatId) {
    const chat = String(chatId);
    this.db.prepare("DELETE FROM alerts WHERE chat_id = ?").run(chat);
    return Number(this.db.prepare("DELETE FROM watches WHERE chat_id = ?").run(chat).changes);
  }

  // Telegram may deliver commands twice or out of order, so the newest one per plan decides. Plans
  // are named by their code: an unsubscribe is remembered even when there was nothing to remove.
  #lastCommand(chatId, code) {
    const row = this.db.prepare("SELECT update_id AS id FROM commands WHERE chat_id = ? AND code = ?").get(String(chatId), code);
    return row?.id ?? -1;
  }

  #isOutdated(chatId, code, updateId) {
    if (!Number.isSafeInteger(updateId)) return false;
    return updateId <= Math.max(this.#lastCommand(chatId, code), this.#lastCommand(chatId, ALL_PLANS));
  }

  #recordCommand(chatId, code, updateId, nowMs, cancelled = false) {
    if (!Number.isSafeInteger(updateId)) return;
    this.db
      .prepare(
        `INSERT INTO commands (chat_id, code, update_id, updated_ms, cancelled) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (chat_id, code) DO UPDATE SET update_id = excluded.update_id,
           updated_ms = excluded.updated_ms, cancelled = excluded.cancelled`
      )
      .run(String(chatId), code, updateId, nowMs, Number(cancelled));
  }

  /** Returns "added", "exists", "full" or "outdated". */
  subscribe(chatId, productId, label, { updateId, nowMs = Date.now(), catalogMs } = {}) {
    return this.transaction(() => {
      const code = watchCode(productId);
      if (this.#isOutdated(chatId, code, updateId)) return "outdated";
      this.#recordCommand(chatId, code, updateId, nowMs);
      return this.add(chatId, productId, label, nowMs, catalogMs);
    });
  }

  /** Returns the subscription that was removed, null when there was none, or "outdated". */
  unsubscribe(chatId, code, { updateId, nowMs = Date.now() } = {}) {
    return this.transaction(() => {
      if (this.#isOutdated(chatId, code, updateId)) return "outdated";
      this.#recordCommand(chatId, code, updateId, nowMs, true);
      const watch = this.list(chatId).find((item) => watchCode(item.productId) === code) ?? null;
      if (watch) this.remove(chatId, watch.productId);
      return watch;
    });
  }

  /** Removes every subscription made before this command. Returns `{ removed, kept }` or "outdated". */
  unsubscribeAll(chatId, { updateId, nowMs = Date.now() } = {}) {
    return this.transaction(() => {
      if (!Number.isSafeInteger(updateId)) return { removed: this.removeChat(chatId), kept: 0 };
      if (updateId <= this.#lastCommand(chatId, ALL_PLANS)) return "outdated";
      this.#recordCommand(chatId, ALL_PLANS, updateId, nowMs, true);
      const all = this.list(chatId);
      const older = all.filter((item) => this.#lastCommand(chatId, watchCode(item.productId)) < updateId);
      for (const { productId } of older) this.remove(chatId, productId);
      return { removed: older.length, kept: all.length - older.length };
    });
  }

  // --- Alert queue (collector) ---------------------------------------------------------------

  /**
   * Follows plans whose id changed. `renames` is ordered oldest first, so chains resolve. Only rows
   * older than the change move: afterwards the old id may belong to a different plan.
   */
  applyRenames(renames) {
    if (renames.length === 0) return;
    // The bot can still read the old pointer after publishedAt. Use its actual catalogue
    // generation for identity, and keep since_ms exclusively for the alert boundary when known.
    const older = "COALESCE(w.catalog_ms < ?, w.since_ms < ?)";
    this.transaction(() => {
      for (const { from, to, at, publishedAt } of renames) {
        const atMs = Date.parse(publishedAt ?? at);
        const cutoff = [Date.parse(at), atMs];
        // The bot may already have shown the new id and accepted a cancellation before this pass.
        const cancelled = this.db.prepare(
          `SELECT w.chat_id FROM watches w
           JOIN commands dest ON dest.chat_id = w.chat_id AND dest.code = ?
           LEFT JOIN commands src ON src.chat_id = w.chat_id AND src.code = ?
           WHERE w.product_id = ? AND ${older} AND dest.cancelled = 1
             AND dest.updated_ms >= ? AND dest.update_id > COALESCE(src.update_id, -1)`
        ).all(watchCode(to), watchCode(from), from, ...cutoff, atMs);
        for (const row of cancelled) this.remove(row.chat_id, from);
        // The new id inherits the last command, so one that arrives late is still recognised.
        this.db
          .prepare(
            `INSERT INTO commands (chat_id, code, update_id, updated_ms)
             SELECT c.chat_id, ?, c.update_id, c.updated_ms FROM commands c
             JOIN watches w ON w.chat_id = c.chat_id AND w.product_id = ? AND ${older}
             WHERE c.code = ?
             ON CONFLICT (chat_id, code) DO UPDATE SET update_id = excluded.update_id,
               updated_ms = excluded.updated_ms, cancelled = 0 WHERE excluded.update_id > commands.update_id`
          )
          .run(watchCode(to), from, ...cutoff, watchCode(from));
        // Someone may already follow the new id as well: keep the longer-standing subscription.
        this.db
          .prepare(
            `INSERT INTO watches (chat_id, product_id, label, since_ms, catalog_ms)
             SELECT chat_id, ?, label, since_ms, ? FROM watches w WHERE product_id = ? AND ${older}
             ON CONFLICT (chat_id, product_id) DO UPDATE SET since_ms = MIN(since_ms, excluded.since_ms),
               catalog_ms = MAX(COALESCE(catalog_ms, 0), excluded.catalog_ms)`
          )
          .run(to, Date.parse(at), from, ...cutoff);
        this.db.prepare(`DELETE FROM watches AS w WHERE product_id = ? AND ${older}`).run(from, ...cutoff);
        this.db.prepare("UPDATE alerts SET product_id = ? WHERE product_id = ? AND event_ms <= ?").run(to, from, atMs);
      }
    });
  }

  /** Queues each event for the chats that already followed the plan when it happened. */
  enqueue(events) {
    if (events.length === 0) return;
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO alerts (chat_id, event_id, product_id, event_ms, event)
       SELECT chat_id, ?, product_id, ?, ? FROM watches WHERE product_id = ? AND since_ms < ?`
    );
    this.transaction(() => {
      for (const event of events) {
        const eventMs = Date.parse(event.at);
        insert.run(event.id, eventMs, JSON.stringify(event), event.productId, eventMs);
      }
    });
  }

  waitingChats() {
    return this.db
      .prepare("SELECT chat_id AS chatId FROM alerts WHERE state IN ('queued', 'sending') GROUP BY chat_id ORDER BY MIN(event_ms)")
      .all()
      .map((row) => row.chatId);
  }

  /** Unsent alerts of plans the chat still follows, oldest first. */
  waitingAlerts(chatId, nowMs) {
    return this.db
      .prepare(
        `SELECT a.event_id AS eventId, a.product_id AS productId, a.event_ms AS eventMs, a.event AS event FROM alerts a
         JOIN watches w ON w.chat_id = a.chat_id AND w.product_id = a.product_id AND w.since_ms < a.event_ms
         WHERE a.chat_id = ? AND (a.state = 'queued'
           OR (a.state = 'sending' AND a.attempts < ${MAX_ATTEMPTS} AND a.claimed_ms <= ?))
         ORDER BY a.event_ms`
      )
      .all(String(chatId), nowMs - CLAIM_STALE_MS)
      .map((row) => ({ ...row, event: JSON.parse(row.event) }));
  }

  lastSentMs(chatId, productId) {
    const row = this.db
      .prepare("SELECT MAX(sent_ms) AS ms FROM alerts WHERE chat_id = ? AND product_id = ?")
      .get(String(chatId), productId);
    return row?.ms ?? 0;
  }

  #updateAlerts(chatId, eventIds, assignment, ...values) {
    const update = this.db.prepare(`UPDATE alerts SET ${assignment} WHERE chat_id = ? AND event_id = ?`);
    let changed = 0;
    for (const eventId of eventIds) changed += Number(update.run(...values, String(chatId), eventId).changes);
    return changed;
  }

  /**
   * Marks alerts as going out now. Everything that may have changed since they were chosen is checked
   * again under the write lock: subscription, age, and what was sent or claimed for the same plan.
   */
  claim(chatId, eventIds, { clock, maxAgeMs, repeatGapMs }) {
    return this.transaction(() => {
      const nowMs = clock();
      const waiting = new Map(this.waitingAlerts(chatId, nowMs).map((alert) => [alert.eventId, alert]));
      const chosen = eventIds.map((id) => waiting.get(id));
      if (!chosen.every((alert) => alert && nowMs - alert.eventMs <= maxAgeMs)) return false;
      const inFlight = this.db.prepare(
        "SELECT 1 FROM alerts WHERE chat_id = ? AND product_id = ? AND state = 'sending' AND claimed_ms > ?"
      );
      for (const productId of new Set(chosen.map((alert) => alert.productId))) {
        if (nowMs - this.lastSentMs(chatId, productId) < repeatGapMs) return false;
        if (inFlight.get(String(chatId), productId, nowMs - CLAIM_STALE_MS)) return false;
      }
      this.#updateAlerts(chatId, eventIds, "state = 'sending', attempts = attempts + 1, claimed_ms = ?", nowMs);
      return true;
    });
  }

  markSent(chatId, eventIds, nowMs) {
    this.transaction(() => this.#updateAlerts(chatId, eventIds, "state = 'sent', sent_ms = ?", nowMs));
  }

  /** For messages that certainly were not delivered: refused by Telegram, or never sent. */
  requeue(chatId, eventIds) {
    this.transaction(() => this.#updateAlerts(chatId, eventIds, "state = 'queued', attempts = attempts - 1"));
  }

  /** Ends alerts that stopped being true. The rows stay, so the same event is not queued again. */
  dismiss(chatId, eventIds) {
    if (eventIds.length === 0) return;
    this.transaction(() => this.#updateAlerts(chatId, eventIds, "state = 'dismissed'"));
  }

  pausedUntil() {
    return this.db.prepare("SELECT value FROM settings WHERE name = 'paused_until'").get()?.value ?? 0;
  }

  pauseUntil(ms) {
    this.db
      .prepare("INSERT INTO settings (name, value) VALUES ('paused_until', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value")
      .run(ms);
  }

  /** Runs every round, whether or not anything was sent. */
  cleanup(nowMs) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM alerts WHERE state = 'sent' AND sent_ms < ?").run(nowMs - SENT_RETENTION_MS);
      this.db.prepare("DELETE FROM alerts WHERE state <> 'sent' AND event_ms < ?").run(nowMs - QUEUE_RETENTION_MS);
      this.db.prepare("DELETE FROM commands WHERE updated_ms < ?").run(nowMs - COMMAND_RETENTION_MS);
    });
  }

  close() {
    this.db.close();
  }
}
