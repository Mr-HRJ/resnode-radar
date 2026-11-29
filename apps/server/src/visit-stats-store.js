import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeGoSource } from "@resnode-radar/contracts";

export const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;
export const BURST_WINDOW_MS = 500;
export const RETENTION_DAYS = 2;
export const MAX_BODY_BYTES = 1024;
export const SUBMISSION_WINDOW_MS = 3_600_000;
export const SUBMISSION_MAX_PER_WINDOW = 5;

const BOT_UA_PATTERN =
  /(?:[a-z0-9_-]*(?:bot|spider|crawler)\b|\b(?:slurp|archiver|curl|wget|python-requests|python-urllib|aiohttp|httpx|go-http-client|java\/|okhttp|axios|node-fetch|undici|headlesschrome|phantomjs|playwright|puppeteer|selenium|lighthouse|pagespeed|uptimerobot|pingdom|statuscake|datadog|newrelic|globalping|censys|shodan|zgrab|masscan|nmap|facebookexternalhit|bingpreview)\b)/i;

export function beijingDayKey(nowMs = Date.now()) {
  return new Date(nowMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function isBotUserAgent(userAgent) {
  const ua = typeof userAgent === "string" ? userAgent.trim() : "";
  if (ua.length < 8) return true;
  return BOT_UA_PATTERN.test(ua);
}

export function normalizeClientIp(rawIp) {
  const ip = typeof rawIp === "string" ? rawIp.trim() : "";
  if (!ip) return "0.0.0.0";
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

export function isLoopbackAddress(addr) {
  const normalized = normalizeClientIp(addr);
  return normalized === "127.0.0.1" || normalized === "::1";
}

export function stripInternalStatsFields(result) {
  if (!result || typeof result !== "object") return null;
  const { counted: _counted, reason: _reason, ...publicPayload } = result;
  return publicPayload;
}

export class VisitStatsStore {
  constructor(dbPath = ":memory:", options = {}) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.burstWindowMs = Number.isFinite(options.burstWindowMs)
      ? options.burstWindowMs
      : BURST_WINDOW_MS;
    const busyTimeoutMs = Number.isFinite(options.busyTimeoutMs) ? options.busyTimeoutMs : 250;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=${Math.max(10, Math.floor(busyTimeoutMs))};
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS daily_stats (
        day TEXT PRIMARY KEY,
        pv INTEGER NOT NULL DEFAULT 0,
        uv INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS daily_salts (
        day TEXT PRIMARY KEY,
        salt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS daily_visitors (
        day TEXT NOT NULL,
        visitor_hash TEXT NOT NULL,
        last_hit_ms INTEGER NOT NULL,
        PRIMARY KEY (day, visitor_hash)
      );
      CREATE TABLE IF NOT EXISTS outbound_clicks (
        day TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        product_id TEXT NOT NULL DEFAULT '',
        src TEXT NOT NULL DEFAULT 'web',
        clicks INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (day, provider_id, product_id, src)
      );
      CREATE TABLE IF NOT EXISTS submissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        website_url TEXT NOT NULL,
        contact_channel TEXT NOT NULL,
        contact_value TEXT NOT NULL,
        panel_type TEXT NOT NULL DEFAULT '',
        promo_info TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        ip_hash TEXT NOT NULL,
        idempotency_key TEXT,
        created_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_submissions_ip_created
        ON submissions (ip_hash, created_ms);
    `);

    // Backfill idempotency_key column on existing pre-migration databases cleanly
    try {
      this.db.exec("ALTER TABLE submissions ADD COLUMN idempotency_key TEXT;");
    } catch {
      // Column already exists
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_submissions_idempotency
        ON submissions (idempotency_key)
        WHERE idempotency_key IS NOT NULL;
    `);

    this.stmtGetSalt = this.db.prepare("SELECT salt FROM daily_salts WHERE day = ?");
    this.stmtInsertSalt = this.db.prepare(
      "INSERT OR IGNORE INTO daily_salts (day, salt) VALUES (?, ?)"
    );
    this.stmtPruneVisitors = this.db.prepare("DELETE FROM daily_visitors WHERE day < ?");
    this.stmtPruneSalts = this.db.prepare("DELETE FROM daily_salts WHERE day < ?");
    this.stmtGetVisitor = this.db.prepare(
      "SELECT last_hit_ms FROM daily_visitors WHERE day = ? AND visitor_hash = ?"
    );
    this.stmtInsertVisitor = this.db.prepare(
      "INSERT INTO daily_visitors (day, visitor_hash, last_hit_ms) VALUES (?, ?, ?)"
    );
    this.stmtTouchVisitor = this.db.prepare(
      "UPDATE daily_visitors SET last_hit_ms = ? WHERE day = ? AND visitor_hash = ?"
    );
    this.stmtEnsureDay = this.db.prepare(
      "INSERT OR IGNORE INTO daily_stats (day, pv, uv, updated_at) VALUES (?, 0, 0, ?)"
    );
    this.stmtIncPvAndUv = this.db.prepare(
      "UPDATE daily_stats SET pv = pv + 1, uv = uv + 1, updated_at = ? WHERE day = ?"
    );
    this.stmtIncPvOnly = this.db.prepare(
      "UPDATE daily_stats SET pv = pv + 1, updated_at = ? WHERE day = ?"
    );
    this.stmtGetDay = this.db.prepare("SELECT pv, uv, updated_at FROM daily_stats WHERE day = ?");
    this.stmtGetTotals = this.db.prepare(
      "SELECT COALESCE(SUM(pv), 0) AS totalPv, COALESCE(SUM(uv), 0) AS totalUv, MAX(updated_at) AS latestAt FROM daily_stats"
    );

    this.stmtUpsertClick = this.db.prepare(`
      INSERT INTO outbound_clicks (day, provider_id, product_id, src, clicks, updated_at)
      VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(day, provider_id, product_id, src)
      DO UPDATE SET clicks = clicks + 1, updated_at = excluded.updated_at
    `);
    this.stmtHasProductClickRow = this.db.prepare(
      "SELECT 1 AS ok FROM outbound_clicks WHERE day = ? AND provider_id = ? AND product_id = ? LIMIT 1"
    );
    this.stmtCountProviderDayProducts = this.db.prepare(
      "SELECT COUNT(DISTINCT product_id) AS cnt FROM outbound_clicks WHERE day = ? AND provider_id = ? AND product_id != ''"
    );
    this.stmtRollupOldClicks = this.db.prepare(`
      INSERT INTO outbound_clicks (day, provider_id, product_id, src, clicks, updated_at)
      SELECT day, provider_id, '', src, SUM(clicks), MAX(updated_at)
      FROM outbound_clicks
      WHERE day < ? AND product_id != ''
      GROUP BY day, provider_id, src
      ON CONFLICT(day, provider_id, product_id, src)
      DO UPDATE SET clicks = clicks + excluded.clicks, updated_at = MAX(updated_at, excluded.updated_at)
    `);
    this.stmtDeleteOldDetailClicks = this.db.prepare(
      "DELETE FROM outbound_clicks WHERE day < ? AND product_id != ''"
    );
    this.stmtGetTodayClicks = this.db.prepare(
      "SELECT COALESCE(SUM(clicks), 0) AS todayClicks FROM outbound_clicks WHERE day = ?"
    );
    this.stmtGetTotalClicks = this.db.prepare(
      "SELECT COALESCE(SUM(clicks), 0) AS totalClicks FROM outbound_clicks"
    );
    this.stmtGetTopProviders = this.db.prepare(`
      SELECT
        provider_id AS providerId,
        COALESCE(SUM(CASE WHEN day = ? THEN clicks ELSE 0 END), 0) AS todayClicks,
        COALESCE(SUM(clicks), 0) AS totalClicks
      FROM outbound_clicks
      GROUP BY provider_id
      ORDER BY totalClicks DESC, todayClicks DESC, provider_id ASC
      LIMIT 20
    `);

    this.stmtCountRecentSubmissions = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM submissions WHERE ip_hash = ? AND created_ms > ?"
    );
    this.stmtCountRecentSubmissionsDual = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM submissions WHERE ip_hash IN (?, ?) AND created_ms > ?"
    );
    this.stmtGetSubmissionByKey = this.db.prepare(
      "SELECT id, created_at FROM submissions WHERE idempotency_key = ?"
    );
    this.stmtInsertSubmission = this.db.prepare(`
      INSERT INTO submissions (
        type,
        provider_name,
        website_url,
        contact_channel,
        contact_value,
        panel_type,
        promo_info,
        message,
        ip_hash,
        idempotency_key,
        created_ms,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.lastPrunedMs = 0;
    try {
      this.pruneExpiredIdentityData(Date.now());
    } catch {
      // Non-fatal on startup if DB is momentarily read-only/busy
    }
  }

  close() {
    this.db.close();
  }

  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error if transaction already aborted
      }
      throw err;
    }
  }

  pruneExpiredIdentityData(nowMs = Date.now()) {
    const keepAfterDay = beijingDayKey(nowMs - RETENTION_DAYS * 86_400 * 1000);
    this.transaction(() => {
      this.stmtPruneVisitors.run(keepAfterDay);
      this.stmtPruneSalts.run(keepAfterDay);
      this.stmtRollupOldClicks.run(keepAfterDay);
      this.stmtDeleteOldDetailClicks.run(keepAfterDay);
    });
    this.lastPrunedMs = nowMs;
  }

  #ensureDailySalt(day, nowMs) {
    let saltRow = this.stmtGetSalt.get(day);
    if (!saltRow) {
      const keepAfterDay = beijingDayKey(nowMs - RETENTION_DAYS * 86_400 * 1000);
      this.stmtPruneVisitors.run(keepAfterDay);
      this.stmtPruneSalts.run(keepAfterDay);
      this.stmtRollupOldClicks.run(keepAfterDay);
      this.stmtDeleteOldDetailClicks.run(keepAfterDay);
      this.stmtInsertSalt.run(day, randomBytes(32).toString("hex"));
      saltRow = this.stmtGetSalt.get(day);
      this.lastPrunedMs = nowMs;
    }
    return saltRow.salt;
  }

  getSnapshot(nowMs = Date.now()) {
    if (nowMs - this.lastPrunedMs >= 3_600_000) {
      try {
        this.pruneExpiredIdentityData(nowMs);
      } catch {
        // Never block snapshot reads if pruning cannot acquire a write lock
      }
    }
    const day = beijingDayKey(nowMs);
    const today = this.stmtGetDay.get(day);
    const totals = this.stmtGetTotals.get();
    return {
      schemaVersion: 1,
      day,
      timezone: "Asia/Shanghai",
      todayPv: Number(today?.pv ?? 0),
      todayUv: Number(today?.uv ?? 0),
      totalPv: Number(totals?.totalPv ?? 0),
      totalUv: Number(totals?.totalUv ?? 0),
      updatedAt: today?.updated_at || totals?.latestAt || new Date(nowMs).toISOString()
    };
  }

  recordVisit({ ip, userAgent, nowMs = Date.now() } = {}) {
    if (isBotUserAgent(userAgent)) {
      return { ...this.getSnapshot(nowMs), counted: false, reason: "bot" };
    }

    const day = beijingDayKey(nowMs);
    const isoNow = new Date(nowMs).toISOString();
    const cleanIp = normalizeClientIp(ip);
    const cleanUa = String(userAgent ?? "").trim().slice(0, 240);

    const outcome = this.transaction(() => {
      const salt = this.#ensureDailySalt(day, nowMs);
      const visitorHash = createHmac("sha256", salt)
        .update(`${cleanIp}|${cleanUa}`)
        .digest("hex");
      const existing = this.stmtGetVisitor.get(day, visitorHash);
      this.stmtEnsureDay.run(day, isoNow);

      if (!existing) {
        this.stmtInsertVisitor.run(day, visitorHash, nowMs);
        this.stmtIncPvAndUv.run(isoNow, day);
        return { counted: true, reason: "unique" };
      }

      if (nowMs - Number(existing.last_hit_ms) >= this.burstWindowMs) {
        this.stmtTouchVisitor.run(nowMs, day, visitorHash);
        this.stmtIncPvOnly.run(isoNow, day);
        return { counted: true, reason: "repeat" };
      }

      return { counted: false, reason: "burst" };
    });

    return { ...this.getSnapshot(nowMs), ...outcome };
  }

  recordOutboundClick({
    providerId,
    productId = "",
    src = "web",
    userAgent = "",
    nowMs = Date.now()
  } = {}) {
    const day = beijingDayKey(nowMs);
    const cleanProviderId = String(providerId ?? "")
      .trim()
      .toLowerCase()
      .slice(0, 64);
    if (!cleanProviderId) {
      return { recorded: false, reason: "invalid_provider", day, providerId: "" };
    }
    if (isBotUserAgent(userAgent)) {
      return { recorded: false, reason: "bot", day, providerId: cleanProviderId };
    }

    let cleanProductId = String(productId ?? "").trim().slice(0, 120);
    const cleanSrc = normalizeGoSource(src);
    const isoNow = new Date(nowMs).toISOString();

    this.transaction(() => {
      if (cleanProductId) {
        const exists = this.stmtHasProductClickRow.get(day, cleanProviderId, cleanProductId);
        if (!exists) {
          const countRow = this.stmtCountProviderDayProducts.get(day, cleanProviderId);
          if (Number(countRow?.cnt ?? 0) >= 256) {
            cleanProductId = "";
          }
        }
      }
      this.stmtUpsertClick.run(day, cleanProviderId, cleanProductId, cleanSrc, isoNow);
    });
    return { recorded: true, day, providerId: cleanProviderId };
  }

  getClickSummary(nowMs = Date.now()) {
    if (nowMs - this.lastPrunedMs >= 3_600_000) {
      try {
        this.pruneExpiredIdentityData(nowMs);
      } catch {
        // Never block click summary reads if pruning cannot acquire a write lock
      }
    }
    const day = beijingDayKey(nowMs);
    const todayRow = this.stmtGetTodayClicks.get(day);
    const totalRow = this.stmtGetTotalClicks.get();
    const topRows = this.stmtGetTopProviders.all(day);
    return {
      day,
      todayClicks: Number(todayRow?.todayClicks ?? 0),
      totalClicks: Number(totalRow?.totalClicks ?? 0),
      topProviders: topRows.map((row) => ({
        providerId: String(row.providerId),
        clicks: Number(row.totalClicks ?? 0),
        todayClicks: Number(row.todayClicks ?? 0),
        totalClicks: Number(row.totalClicks ?? 0)
      }))
    };
  }

  createSubmission({ payload, ip, nowMs = Date.now(), idempotencyKey = "" } = {}) {
    const day = beijingDayKey(nowMs);
    const prevDay = beijingDayKey(nowMs - 86_400 * 1000);
    const isoNow = new Date(nowMs).toISOString();
    const cleanIp = normalizeClientIp(ip);
    const cutoffMs = nowMs - SUBMISSION_WINDOW_MS;
    const cleanKey = String(idempotencyKey || payload?.idempotencyKey || "").trim().slice(0, 128);

    return this.transaction(() => {
      if (cleanKey) {
        const existing = this.stmtGetSubmissionByKey.get(cleanKey);
        if (existing) {
          return {
            id: Number(existing.id),
            createdAt: String(existing.created_at),
            deduplicated: true
          };
        }
      }

      const salt = this.#ensureDailySalt(day, nowMs);
      const ipHash = createHmac("sha256", salt).update(`submission|${cleanIp}`).digest("hex");

      const prevSaltRow = prevDay !== day ? this.stmtGetSalt.get(prevDay) : null;
      const recent = prevSaltRow
        ? this.stmtCountRecentSubmissionsDual.get(
            ipHash,
            createHmac("sha256", prevSaltRow.salt).update(`submission|${cleanIp}`).digest("hex"),
            cutoffMs
          )
        : this.stmtCountRecentSubmissions.get(ipHash, cutoffMs);

      if (Number(recent?.cnt ?? 0) >= SUBMISSION_MAX_PER_WINDOW) {
        throw Object.assign(new Error("Submission rate limit exceeded"), {
          code: "RATE_LIMITED"
        });
      }

      const info = this.stmtInsertSubmission.run(
        String(payload?.type ?? ""),
        String(payload?.providerName ?? ""),
        String(payload?.websiteUrl ?? ""),
        String(payload?.contactChannel ?? ""),
        String(payload?.contactValue ?? ""),
        String(payload?.panelType ?? ""),
        String(payload?.promoInfo ?? ""),
        String(payload?.message ?? ""),
        ipHash,
        cleanKey || null,
        nowMs,
        isoNow
      );

      return {
        id: Number(info.lastInsertRowid),
        createdAt: isoNow,
        deduplicated: false
      };
    });
  }
}
