import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  deduplicateRootHomepageRecords,
  isHistoricalPlanSuperseded,
  isRootHomepageUrl,
  isRootMirrorOfSubpage,
  normalizePlanName,
  subpageSupersedesRoot
} from "../plan-dedup.js";

const product = (row) => !row.diagnostic && !["blocked", "error"].includes(row.status);
const known = (row) =>
  product(row) &&
  ["available", "unavailable"].includes(row.status) &&
  !row.raw?.historical &&
  row.raw?.strategy !== "reader_snapshot";
const parse = (value) => (value ? JSON.parse(value) : null);
const iso = (ms) => new Date(ms).toISOString();
const sleepState = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => {
  if (ms > 0) Atomics.wait(sleepState, 0, 0, Math.round(ms));
};

function appendRetainedHistory(
  current,
  historicalRows,
  { attemptedAt, cycleAt, preserveAttemptedAt, productPlans = null }
) {
  const ids = new Set(current.map((r) => r.id));
  const acceptedByName = new Map();
  const trackAccepted = (record) => {
    if (!product(record)) return;
    const key = normalizePlanName(record.name);
    if (!key) return;
    const bucket = acceptedByName.get(key);
    if (bucket) bucket.push(record);
    else acceptedByName.set(key, [record]);
  };
  const replacedRootIds = new Set();
  const removeAccepted = (dropIdSet) => {
    if (!dropIdSet.size) return;
    for (const id of dropIdSet) replacedRootIds.add(id);
    for (let i = current.length - 1; i >= 0; i -= 1) {
      if (dropIdSet.has(current[i].id)) current.splice(i, 1);
    }
    if (Array.isArray(productPlans)) {
      for (let i = productPlans.length - 1; i >= 0; i -= 1) {
        if (dropIdSet.has(productPlans[i]?.record?.id)) productPlans.splice(i, 1);
      }
    }
    for (const [k, bucket] of acceptedByName.entries()) {
      const next = bucket.filter((r) => !dropIdSet.has(r.id));
      if (next.length) acceptedByName.set(k, next);
      else acceptedByName.delete(k);
    }
  };
  for (const rec of current) trackAccepted(rec);

  const candidates = historicalRows
    .map((old) => ({ old, row: parse(old.record) }))
    .filter(({ old, row }) => row && !ids.has(old.id))
    .sort((a, b) => {
      const aRoot = Number(isRootHomepageUrl(a.row.sourceUrl || a.row.raw?.catalogPage || ""));
      const bRoot = Number(isRootHomepageUrl(b.row.sourceUrl || b.row.raw?.catalogPage || ""));
      return (
        aRoot - bRoot ||
        String(b.old.last_seen || "").localeCompare(String(a.old.last_seen || "")) ||
        Number(Boolean(b.row.orderUrl)) - Number(Boolean(a.row.orderUrl)) ||
        String(a.old.id).localeCompare(String(b.old.id))
      );
    });

  for (const { old, row } of candidates) {
    if (ids.has(old.id)) continue;
    const key = normalizePlanName(row.name);
    const existing = key ? acceptedByName.get(key) : null;
    if (existing && isHistoricalPlanSuperseded(row, existing)) {
      continue;
    }
    const rowPage = row.sourceUrl || row.raw?.catalogPage || "";
    const rowIsSubpage = Boolean(rowPage) && !isRootHomepageUrl(rowPage);
    if (rowIsSubpage && existing?.length) {
      const rootMirrors = existing.filter((rec) => isRootMirrorOfSubpage(rec, row));
      if (rootMirrors.length) {
        if (rootMirrors.every((rec) => subpageSupersedesRoot(rec, row))) {
          removeAccepted(new Set(rootMirrors.map((rec) => rec.id)));
        } else {
          continue;
        }
      }
    }
    const retained = {
      ...row,
      fetchedAt: cycleAt,
      status: "unknown",
      statusLabel: "历史资料·本轮未核验",
      stockCount: null,
      evidence: "保留历史套餐资料；本轮未取得有效结果，当前库存无法确认。",
      error: null,
      verification: {
        ...row.verification,
        state: "historical",
        priceKind: "historical",
        observedAt: old.last_seen,
        attemptedAt: preserveAttemptedAt ? (row.verification?.attemptedAt ?? null) : attemptedAt
      },
      raw: { ...row.raw, historical: true, referencePrice: true, inventoryChecked: false },
      collection: {
        ...row.collection,
        failedPages: Math.max(1, row.collection?.failedPages || 0),
        retainedHistory: true
      }
    };
    current.push(retained);
    ids.add(old.id);
    trackAccepted(retained);
  }
  return replacedRootIds;
}

function isBusySqliteError(error) {
  return /locked|busy/i.test(String(error?.message || ""));
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, pid TEXT,
    record TEXT NOT NULL, last_seen TEXT NOT NULL, last_attempt TEXT, last_verified TEXT, last_known_status TEXT);
  CREATE INDEX IF NOT EXISTS products_source ON products(source_id);
  CREATE INDEX IF NOT EXISTS products_source_last_seen ON products(source_id, last_seen);
  CREATE INDEX IF NOT EXISTS products_last_seen ON products(last_seen);
  CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, state TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS feeds (id TEXT PRIMARY KEY, state TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS announcements (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, item_key TEXT NOT NULL,
    content_hash TEXT NOT NULL, record TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
    UNIQUE(source_id,item_key));
  CREATE INDEX IF NOT EXISTS announcements_last_seen ON announcements(last_seen);
  CREATE TABLE IF NOT EXISTS jobs (url TEXT PRIMARY KEY, source_id TEXT NOT NULL, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', result TEXT);
  CREATE INDEX IF NOT EXISTS jobs_source_state_updated ON jobs(source_id, state, updated_at);
  CREATE TABLE IF NOT EXISTS runs (started_at TEXT PRIMARY KEY, finished_at TEXT, summary TEXT);
  CREATE TABLE IF NOT EXISTS observations (product_id TEXT NOT NULL, at TEXT NOT NULL, record TEXT NOT NULL,
    source_id TEXT, UNIQUE(product_id,at,record));
  CREATE INDEX IF NOT EXISTS observations_at ON observations(at);
`;

function migrateObservationsSchema(db) {
  const columns = db.prepare("PRAGMA table_info(observations)").all();
  if (!columns.some((col) => col.name === "source_id")) {
    try {
      db.exec("ALTER TABLE observations ADD COLUMN source_id TEXT;");
    } catch (error) {
      if (!/duplicate column name/i.test(String(error?.message || ""))) {
        throw error;
      }
    }
  }
  const indexes = db.prepare("PRAGMA index_list(observations)").all();
  if (!indexes.some((idx) => idx.name === "observations_product_source")) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS observations_product_source ON observations(product_id, source_id, at DESC);"
    );
  }
  if (!indexes.some((idx) => idx.name === "observations_null_source")) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS observations_null_source ON observations(product_id) WHERE source_id IS NULL;"
    );
  }
  // Never blindly backfill observations.source_id from products.source_id, because a
  // pre-upgrade ownership transfer would falsely attribute the prior owner's observations
  // to the new owner. Only backfill rows whose own observation JSON explicitly carries a
  // sourceId; leave unattributed legacy rows with source_id = NULL so readers exclude them.
  // Because `observations_null_source` is a partial index, normal migrated DBs hit 0 rows in O(1).
  const nullRows = db
    .prepare("SELECT rowid, record FROM observations WHERE source_id IS NULL")
    .all();
  if (nullRows.length > 0) {
    const updateStmt = db.prepare("UPDATE observations SET source_id = ? WHERE rowid = ? AND source_id IS NULL");
    for (const row of nullRows) {
      let explicitSourceId = null;
      try {
        const parsed = parse(row.record);
        if (typeof parsed?.sourceId === "string" && parsed.sourceId.trim()) {
          explicitSourceId = parsed.sourceId.trim();
        }
      } catch {
        explicitSourceId = null;
      }
      if (explicitSourceId) {
        updateStmt.run(explicitSourceId, row.rowid);
      }
    }
  }
}

function openCollectionDatabase(path, maxAttempts = 20) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let db = null;
    try {
      db = new DatabaseSync(path);
      // Set busy_timeout BEFORE switching journal_mode=WAL so concurrent first-time
      // workers opening a brand-new database wait cleanly instead of failing with SQLITE_BUSY.
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec("PRAGMA temp_store = MEMORY;");
      db.exec(SCHEMA_SQL);
      migrateObservationsSchema(db);
      return db;
    } catch (error) {
      lastError = error;
      try {
        db?.close();
      } catch {
        // ignore close failure
      }
      if (!isBusySqliteError(error) || attempt === maxAttempts - 1) {
        throw error;
      }
      sleepSync(Math.min(200, 20 * (attempt + 1)) + Math.floor(Math.random() * 25));
    }
  }
  throw lastError;
}

export class CollectionState {
  constructor(path) {
    this.path = path === ":memory:" ? ":memory:" : resolve(path);
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = openCollectionDatabase(path);
    this.stmts = {
      getMeta: this.db.prepare("SELECT value FROM meta WHERE key=?"),
      setMeta: this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),
      insertMetaIgnore: this.db.prepare("INSERT OR IGNORE INTO meta VALUES(?,?)"),
      getProductById: this.db.prepare("SELECT * FROM products WHERE id=?"),
      getAllProductsLite: this.db.prepare("SELECT id, source_id, record FROM products"),
      getProductsForSourceSince: this.db.prepare(
        "SELECT * FROM products WHERE source_id=? AND last_seen>=?"
      ),
      getProductsForSourceExactLastSeen: this.db.prepare(
        "SELECT * FROM products WHERE source_id=? AND last_seen=?"
      ),
      getProductPidsForSource: this.db.prepare(
        "SELECT id, pid, last_attempt FROM products WHERE source_id=? AND pid IS NOT NULL"
      ),
      upsertProduct: this.db.prepare(
        `INSERT INTO products VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      source_id=excluded.source_id,pid=excluded.pid,record=excluded.record,last_seen=excluded.last_seen,
      last_attempt=CASE WHEN products.source_id=excluded.source_id THEN coalesce(excluded.last_attempt,products.last_attempt) ELSE excluded.last_attempt END,
      last_verified=excluded.last_verified,last_known_status=excluded.last_known_status`
      ),
      hasAttributedObs: this.db.prepare(
        "SELECT 1 FROM observations WHERE product_id=? AND source_id=? LIMIT 1"
      ),
      deleteOtherOwnerObs: this.db.prepare(
        "DELETE FROM observations WHERE product_id=? AND (source_id IS NULL OR source_id!=?)"
      ),
      insertObs: this.db.prepare(
        "INSERT OR IGNORE INTO observations (product_id, at, record, source_id) VALUES(?,?,?,?)"
      ),
      recentObsTopK: this.db.prepare(
        `SELECT product_id, at, record FROM (
           SELECT o.product_id, o.at, o.record, o.rowid AS rid,
                  ROW_NUMBER() OVER (PARTITION BY o.product_id ORDER BY o.at DESC, o.rowid DESC) AS rn
           FROM observations o
           INNER JOIN products p ON p.id = o.product_id
           WHERE o.source_id IS NOT NULL AND o.source_id = p.source_id
         ) WHERE rn <= ?
         ORDER BY product_id, at DESC, rid DESC`
      ),
      previewObsTopK: this.db.prepare(
        `SELECT product_id, source_id, at, record, current_owner FROM (
           SELECT o.product_id, o.source_id, o.at, o.record, o.rowid AS rid, p.source_id AS current_owner,
                  ROW_NUMBER() OVER (PARTITION BY o.product_id, o.source_id ORDER BY o.at DESC, o.rowid DESC) AS rn
           FROM observations o
           LEFT JOIN products p ON p.id = o.product_id
           WHERE o.source_id IS NOT NULL
         ) WHERE rn <= ?
         ORDER BY product_id, at DESC, rid DESC`
      ),
      getObsForProductSource: this.db.prepare(
        `SELECT at, record FROM observations
         WHERE product_id = ? AND source_id = ?
         ORDER BY at DESC, rowid DESC`
      ),
      getSourceState: this.db.prepare("SELECT state FROM sources WHERE id=?"),
      getAllSources: this.db.prepare("SELECT id, state FROM sources ORDER BY id"),
      upsertSourceState: this.db.prepare(
        "INSERT INTO sources VALUES(?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state"
      ),
      getJobsForSource: this.db.prepare("SELECT * FROM jobs WHERE source_id=?"),
      getAllJobs: this.db.prepare("SELECT * FROM jobs"),
      getAllJobResults: this.db.prepare("SELECT url, result FROM jobs"),
      getPendingJobs: this.db.prepare(
        "SELECT * FROM jobs WHERE source_id=? AND state IN ('pending','blocked','unmatched') ORDER BY CASE state WHEN 'pending' THEN 0 ELSE 1 END, updated_at LIMIT 30"
      ),
      upsertJob: this.db.prepare(
        `INSERT INTO jobs(url,source_id,created_at,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(url) DO UPDATE SET source_id=excluded.source_id,updated_at=excluded.updated_at,state='pending',result=NULL`
      ),
      updateJobResult: this.db.prepare("UPDATE jobs SET state=?,updated_at=?,result=? WHERE url=?"),
      getFeedState: this.db.prepare("SELECT state FROM feeds WHERE id=?"),
      getAllFeeds: this.db.prepare("SELECT id,state FROM feeds ORDER BY id"),
      upsertFeedState: this.db.prepare(
        "INSERT INTO feeds VALUES(?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state"
      ),
      getAnnouncement: this.db.prepare(
        "SELECT * FROM announcements WHERE source_id=? AND item_key=?"
      ),
      getAnnouncementsSince: this.db.prepare(
        "SELECT source_id, item_key, record, first_seen, last_seen FROM announcements WHERE last_seen>=?"
      ),
      upsertAnnouncement: this.db.prepare(
        `INSERT INTO announcements VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id,item_key) DO UPDATE SET
      content_hash=excluded.content_hash,record=excluded.record,last_seen=excluded.last_seen`
      ),
      upsertRun: this.db.prepare("INSERT OR REPLACE INTO runs VALUES(?,?,?)"),
      deleteRunsBefore: this.db.prepare("DELETE FROM runs WHERE started_at<?"),
      deleteAnnouncementsBefore: this.db.prepare("DELETE FROM announcements WHERE last_seen<?"),
      deleteJobsBefore: this.db.prepare("DELETE FROM jobs WHERE updated_at<?"),
      deleteObservationsBefore: this.db.prepare("DELETE FROM observations WHERE at<?"),
      deleteProductsBefore: this.db.prepare("DELETE FROM products WHERE last_seen<?")
    };
  }
  close() {
    try {
      this.db.exec("PRAGMA optimize;");
    } catch {
      // ignore optimize failure on read-only or closed handles
    }
    this.db.close();
  }
  transaction(action) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }
  isSeeded() {
    return Boolean(this.stmts.getMeta.get("seeded"));
  }
  activeSeedOverlay(seedPlan = null) {
    return seedPlan && !this.isSeeded() ? seedPlan : null;
  }
  getProductRow(id, seedPlan = null) {
    const overlay = this.activeSeedOverlay(seedPlan);
    if (overlay?.productsById?.has(id)) {
      return overlay.productsById.get(id);
    }
    return this.stmts.getProductById.get(id) ?? null;
  }
  hasAttributedObservation(productId, sourceId, seedPlan = null) {
    if (!productId || !sourceId) return false;
    const overlay = this.activeSeedOverlay(seedPlan);
    const seedObs = overlay?.observationsByProduct?.get(productId);
    if (seedObs?.some((obs) => obs.source_id === sourceId)) {
      return true;
    }
    return Boolean(this.stmts.hasAttributedObs.get(productId, sourceId));
  }
  getProductsForSourceSince(sourceId, cutoff, seedPlan = null) {
    const byId = new Map();
    for (const row of this.stmts.getProductsForSourceSince.all(sourceId, cutoff)) {
      byId.set(row.id, row);
    }
    const overlay = this.activeSeedOverlay(seedPlan);
    if (overlay?.productsById) {
      for (const row of overlay.productsById.values()) {
        if (row.source_id === sourceId && row.last_seen >= cutoff) {
          byId.set(row.id, row);
        } else if (byId.has(row.id) && (row.source_id !== sourceId || row.last_seen < cutoff)) {
          byId.delete(row.id);
        }
      }
    }
    return [...byId.values()];
  }
  planSeed(payload) {
    if (!payload?.products?.length || this.isSeeded()) return null;
    const productsById = new Map();
    const observationsByProduct = new Map();
    const virtualSeed = { payload, productsById, observationsByProduct };
    for (const row of payload.products) {
      if (!product(row)) continue;
      const plan = this.planProduct(row, row.fetchedAt, true, virtualSeed);
      const w = plan.write;
      const existing = productsById.get(w.id) ?? this.stmts.getProductById.get(w.id);
      const lastAttempt =
        existing && existing.source_id === w.sourceId
          ? (w.lastAttempt ?? existing.last_attempt)
          : w.lastAttempt;
      productsById.set(w.id, {
        id: w.id,
        source_id: w.sourceId,
        pid: w.pid,
        record: w.recordJson,
        last_seen: w.seenAt,
        last_attempt: lastAttempt,
        last_verified: w.verifiedAt,
        last_known_status: w.lastKnownStatus
      });
      const prevObs = observationsByProduct.get(w.id) || [];
      const keptObs = prevObs.filter((obs) => obs.source_id === w.sourceId);
      if (plan.observation) {
        const entry = {
          product_id: plan.observation.productId,
          source_id: plan.observation.sourceId ?? w.sourceId,
          at: plan.observation.at,
          record: plan.observation.summaryJson
        };
        if (
          !keptObs.some(
            (o) => o.at === entry.at && o.record === entry.record && o.source_id === entry.source_id
          )
        ) {
          keptObs.push(entry);
        }
      }
      observationsByProduct.set(w.id, keptObs);
    }
    return virtualSeed;
  }
  seedUnlocked(payload) {
    if (this.isSeeded()) return;
    for (const row of payload?.products ?? []) {
      if (!product(row)) continue;
      // Preserve rows already committed by a real crawl so their exact last_seen
      // timestamp is never overwritten with an older v1 fetchedAt from seedPayload.
      if (this.stmts.getProductById.get(row.id)) continue;
      this.saveProduct(row, row.fetchedAt, true);
    }
    this.stmts.insertMetaIgnore.run("seeded", "1");
  }
  seed(payload) {
    if (this.isSeeded()) return;
    this.transaction(() => {
      this.seedUnlocked(payload);
    });
  }
  planProduct(row, seenAt, seed = false, seedPlan = null) {
    const existingRow = this.getProductRow(row.id, seedPlan);
    const ownershipChanged = Boolean(existingRow && existingRow.source_id !== row.sourceId);
    const previous = existingRow && !ownershipChanged ? existingRow : null;
    const isDmit = row.sourceId === "catalog-dmit";
    const checked = known(row) && (!isDmit || row.raw?.inventoryChecked || row.raw?.catalogSoldOut);
    const verifiedAt = checked
      ? row.raw?.inventoryCheckedAt || row.observedAt || seenAt
      : previous?.last_verified ?? null;
    const attemptedAt = isDmit ? row.raw?.inventoryAttemptedAt || null : seenAt;
    const verification = {
      observedAt: row.observedAt || seenAt,
      attemptedAt,
      verifiedAt,
      lastKnownStatus: checked ? row.status : previous?.last_known_status ?? null,
      lastVerifiedQuote:
        checked && !row.raw?.referencePrice && Number.isFinite(row.priceValue)
          ? {
              price: row.price,
              priceValue: row.priceValue,
              currency: row.currency || null,
              at: verifiedAt
            }
          : parse(previous?.record)?.verification?.lastVerifiedQuote ?? null,
      state: checked ? "verified" : "unverified",
      priceKind: row.raw?.referencePrice ? "reference" : "observed"
    };
    const record = { ...row, verification };
    const summary = (r) =>
      JSON.stringify({
        status: r.status,
        stockCount: r.stockCount,
        price: r.price,
        priceValue: r.priceValue,
        priceKind: r.verification?.priceKind,
        hardware: r.hardware,
        orderUrl: r.orderUrl
      });
    const summaryJson = summary(record);
    const missingOwnerObservation =
      Boolean(previous) && !this.hasAttributedObservation(row.id, row.sourceId, seedPlan);
    const observation =
      checked &&
      (!previous || missingOwnerObservation || summary(parse(previous.record)) !== summaryJson)
        ? {
            productId: row.id,
            sourceId: row.sourceId,
            at: seenAt,
            summaryJson,
            parsedSummary: JSON.parse(summaryJson)
          }
        : null;
    return {
      record,
      observation,
      ownershipChanged,
      write: {
        id: row.id,
        sourceId: row.sourceId,
        pid: row.raw?.pid ? String(row.raw.pid) : null,
        recordJson: JSON.stringify(record),
        seenAt,
        lastAttempt: seed && isDmit && row.raw?.inventoryChecked ? seenAt : attemptedAt,
        verifiedAt,
        lastKnownStatus: verification.lastKnownStatus
      }
    };
  }
  writeProductPlan(plan) {
    const w = plan.write;
    // Always purge observations owned by a different source (or untagged legacy rows)
    // when writing a product so ownership transfers never bleed prior-owner history.
    this.stmts.deleteOtherOwnerObs.run(w.id, w.sourceId);
    if (plan.observation) {
      this.stmts.insertObs.run(
        plan.observation.productId,
        plan.observation.at,
        plan.observation.summaryJson,
        plan.observation.sourceId ?? w.sourceId
      );
    }
    this.stmts.upsertProduct.run(
      w.id,
      w.sourceId,
      w.pid,
      w.recordJson,
      w.seenAt,
      w.lastAttempt,
      w.verifiedAt,
      w.lastKnownStatus
    );
    return plan.record;
  }
  saveProduct(row, seenAt, seed = false) {
    return this.writeProductPlan(this.planProduct(row, seenAt, seed));
  }
  knownOrderUrlsBySource(seedPlan = null) {
    const rowsById = new Map();
    for (const row of this.stmts.getAllProductsLite.all()) {
      rowsById.set(row.id, row);
    }
    const overlay = this.activeSeedOverlay(seedPlan);
    if (overlay?.productsById) {
      for (const [id, row] of overlay.productsById.entries()) {
        rowsById.set(id, row);
      }
    }
    const out = new Map();
    for (const row of rowsById.values()) {
      const parsed = parse(row.record);
      const normalized = parsed?.orderUrl ? normalizeOrder(parsed.orderUrl) : null;
      if (!normalized) continue;
      if (!out.has(row.source_id)) out.set(row.source_id, new Set());
      out.get(row.source_id).add(normalized);
    }
    return out;
  }
  sourceState(id) {
    return parse(this.stmts.getSourceState.get(id)?.state);
  }
  due(id, at) {
    return !(Date.parse(this.sourceState(id)?.cooldownUntil) > Date.parse(at));
  }
  getProductsForSourceExactLastSeen(sourceId, exactLastSeen, seedPlan = null) {
    const byId = new Map();
    for (const row of this.stmts.getProductsForSourceExactLastSeen.all(sourceId, exactLastSeen)) {
      byId.set(row.id, row);
    }
    const overlay = this.activeSeedOverlay(seedPlan);
    if (overlay?.productsById) {
      for (const row of overlay.productsById.values()) {
        if (row.source_id === sourceId && row.last_seen === exactLastSeen) {
          byId.set(row.id, row);
        } else if (byId.has(row.id) && (row.source_id !== sourceId || row.last_seen !== exactLastSeen)) {
          byId.delete(row.id);
        }
      }
    }
    return [...byId.values()];
  }
  reusableProductsForSource(source, cycleAt, { announcementPlan = null, seedPlan = null } = {}) {
    const intervalMin = Number(source?.pollIntervalMinutes);
    if (!Number.isFinite(intervalMin) || intervalMin <= 20) return null;
    const prior = this.sourceState(source.id);
    if (!prior || prior.status !== "ok" || !prior.lastSuccessAt) return null;
    const expectedIds = Array.isArray(prior._lastSuccessProductIds)
      ? prior._lastSuccessProductIds.filter((id) => typeof id === "string" && id.length > 0)
      : null;
    if (!expectedIds || expectedIds.length === 0) return null;
    const lastOkMs = Date.parse(prior.lastSuccessAt);
    const cycleMs = Date.parse(cycleAt);
    if (!Number.isFinite(lastOkMs) || !Number.isFinite(cycleMs)) return null;
    const intervalMs = Math.round(intervalMin * 60_000);
    // Allow a 60s jitter grace so a source due at the current 20m boundary crawls on time.
    if (cycleMs < lastOkMs || cycleMs - lastOkMs >= intervalMs - 60_000) return null;
    if (this.pendingJobs(source.id, announcementPlan).length > 0) return null;
    // Match the exact committed batch membership (_lastSuccessProductIds + last_seen === lastSuccessAt)
    // directly from SQLite so even same-millisecond overlapping runs can NEVER resurrect dropped plans.
    const expectedIdSet = new Set(expectedIds);
    const cachedRows = this.stmts.getProductsForSourceExactLastSeen
      .all(source.id, prior.lastSuccessAt)
      .filter((row) => expectedIdSet.has(row.id));
    if (cachedRows.length !== expectedIdSet.size) return null;
    const records = [];
    let hasVerifiedRecord = false;
    for (const old of cachedRows) {
      const parsed = parse(old.record);
      if (!parsed || !product(parsed) || parsed.raw?.historical) continue;
      if (parsed.verification?.state === "verified" && known(parsed)) {
        hasVerifiedRecord = true;
      }
      records.push({
        ...parsed,
        fetchedAt: cycleAt,
        observedAt: parsed.observedAt || old.last_seen,
        raw: {
          ...(parsed.raw && typeof parsed.raw === "object" ? parsed.raw : {}),
          reusedFromCache: true
        }
      });
    }
    if (!hasVerifiedRecord || records.length !== expectedIdSet.size) return null;
    return { records, prior, nextDueAt: iso(lastOkMs + intervalMs) };
  }
  priorityPids(id, announcementPlan = null, seedPlan = null) {
    const queued = this.pendingJobs(id, announcementPlan)
      .map((job) => new URL(job.url).searchParams.get("pid"))
      .filter(Boolean);
    const byId = new Map();
    for (const row of this.stmts.getProductPidsForSource.all(id)) {
      byId.set(row.id, row);
    }
    const overlay = this.activeSeedOverlay(seedPlan);
    if (overlay?.productsById) {
      for (const row of overlay.productsById.values()) {
        if (row.source_id === id && row.pid !== null && row.pid !== undefined) {
          byId.set(row.id, { id: row.id, pid: row.pid, last_attempt: row.last_attempt });
        } else if (byId.has(row.id)) {
          byId.delete(row.id);
        }
      }
    }
    const stale = [...byId.values()]
      .sort(
        (a, b) =>
          String(a.last_attempt || "").localeCompare(String(b.last_attempt || "")) ||
          String(a.id).localeCompare(String(b.id))
      )
      .map((p) => p.pid);
    return [...new Set([...queued, ...stale])].slice(0, 200);
  }
  jobsForSource(id, announcementPlan = null) {
    if (!announcementPlan?.enqueuedJobs?.length) {
      return this.stmts.getJobsForSource.all(id);
    }
    const byUrl = new Map();
    for (const row of this.stmts.getJobsForSource.all(id)) {
      byUrl.set(row.url, row);
    }
    for (const job of announcementPlan.enqueuedJobs) {
      if (job.sourceId === id) {
        const existing = byUrl.get(job.url);
        byUrl.set(job.url, {
          url: job.url,
          source_id: job.sourceId,
          created_at: existing?.created_at ?? job.at,
          updated_at: job.at,
          state: "pending",
          result: null
        });
      } else {
        // Job ownership reassigned to a different source in this announcement plan.
        byUrl.delete(job.url);
      }
    }
    return [...byUrl.values()];
  }
  pendingJobs(id, announcementPlan = null) {
    if (!announcementPlan?.enqueuedJobs?.length) {
      return this.stmts.getPendingJobs.all(id);
    }
    return this.jobsForSource(id, announcementPlan)
      .filter((job) => ["pending", "blocked", "unmatched"].includes(job.state))
      .sort((a, b) => {
        const rankA = a.state === "pending" ? 0 : 1;
        const rankB = b.state === "pending" ? 0 : 1;
        if (rankA !== rankB) return rankA - rankB;
        return String(a.updated_at || "").localeCompare(String(b.updated_at || ""));
      })
      .slice(0, 30);
  }
  enqueue(url, sourceId, at) {
    this.stmts.upsertJob.run(url, sourceId, at, at);
  }
  planSource(
    source,
    records,
    attemptedAt,
    cycleAt,
    {
      skipped = false,
      reusedFromCache = false,
      durationMs = null,
      includeHistory = true,
      announcementPlan = null,
      seedPlan = null
    } = {}
  ) {
    if (reusedFromCache) {
      const prior = this.sourceState(source.id);
      const intervalMin = Number(source?.pollIntervalMinutes);
      const lastOkMs = Date.parse(prior?.lastSuccessAt || attemptedAt);
      const nextMs =
        Number.isFinite(intervalMin) && intervalMin > 20 && Number.isFinite(lastOkMs)
          ? lastOkMs + Math.round(intervalMin * 60_000)
          : Date.parse(cycleAt) + 20 * 60_000;
      const current = [...deduplicateRootHomepageRecords(records)];
      let replacedRootIds = new Set();
      if (includeHistory) {
        const cutoff = iso(Date.parse(attemptedAt) - 7 * 86_400_000);
        replacedRootIds = appendRetainedHistory(
          current,
          this.getProductsForSourceSince(source.id, cutoff, seedPlan),
          {
            attemptedAt,
            cycleAt,
            preserveAttemptedAt: true
          }
        );
      }
      const remainingLiveIds = current
        .filter((r) => product(r) && !r.raw?.historical)
        .map((r) => r.id);
      const allLiveReplaced = replacedRootIds.size > 0 && remainingLiveIds.length === 0;
      const health = prior
        ? {
            ...prior,
            status: allLiveReplaced ? "partial" : prior.status,
            nextAttemptAt: allLiveReplaced ? iso(Date.parse(cycleAt) + 20 * 60_000) : iso(nextMs),
            cooldownUntil: null,
            products: remainingLiveIds.length
          }
        : {
            id: source.id,
            provider: source.provider,
            status: allLiveReplaced ? "partial" : "ok",
            lastAttemptAt: attemptedAt,
            lastSuccessAt: allLiveReplaced ? null : attemptedAt,
            nextAttemptAt: allLiveReplaced ? iso(Date.parse(cycleAt) + 20 * 60_000) : iso(nextMs),
            cooldownUntil: null,
            failureStreak: 0,
            error: null,
            products: remainingLiveIds.length,
            collection: current.find((p) => p.collection)?.collection ?? null
          };
      if (replacedRootIds.size > 0) {
        if (remainingLiveIds.length > 0) {
          health._lastSuccessProductIds = remainingLiveIds;
        } else {
          delete health._lastSuccessProductIds;
        }
      }
      return {
        sourceId: source.id,
        skipped: true,
        reusedFromCache: true,
        ...(replacedRootIds.size > 0 ? { persistHealth: true } : {}),
        health,
        records: current,
        productPlans: [],
        jobWrites: []
      };
    }
    records = records.map((row) =>
      !product(row) && this.getProductRow(row.id, seedPlan)
        ? { ...row, id: `${row.id}:diagnostic`, diagnostic: true }
        : row
    );
    const prior = this.sourceState(source.id);
    const failures = records.filter(
      (r) => r.diagnostic || ["error", "blocked"].includes(r.status)
    );
    const failure = failures[0];
    const streak = skipped ? (prior?.failureStreak ?? 0) : failure ? (prior?.failureStreak ?? 0) + 1 : 0;
    const limited = failure && (failure.status === "blocked" || failure.httpStatus === 429);
    const pollIntervalMin =
      Number.isFinite(Number(source?.pollIntervalMinutes)) && Number(source?.pollIntervalMinutes) > 20
        ? Math.round(Number(source.pollIntervalMinutes))
        : 20;
    let nextMs = Date.parse(attemptedAt) + 20 * 60_000;
    if (limited) {
      nextMs = Date.parse(attemptedAt) + Math.min(120, 20 * 2 ** Math.min(streak - 1, 3)) * 60_000;
    }
    for (const attempt of failure?.raw?.attempts ?? []) {
      if (Number.isFinite(Date.parse(attempt.retryAfterAt))) {
        nextMs = Math.max(nextMs, Date.parse(attempt.retryAfterAt));
      }
    }
    const measuredDurationMs =
      Number.isFinite(durationMs) && durationMs >= 0
        ? Math.round(durationMs)
        : prior?.lastDurationMs ?? null;
    const successProductIds = !skipped && !failure ? records.filter(product).map((r) => r.id) : null;
    const health = skipped
      ? prior
      : {
          id: source.id,
          provider: source.provider,
          status: failure ? (records.some(product) ? "partial" : failure.status) : "ok",
          lastAttemptAt: attemptedAt,
          lastSuccessAt: failure ? (prior?.lastSuccessAt ?? null) : attemptedAt,
          nextAttemptAt: limited
            ? iso(nextMs)
            : iso(Date.parse(cycleAt) + (failure ? 20 : pollIntervalMin) * 60_000),
          cooldownUntil: limited ? iso(nextMs) : null,
          failureStreak: streak,
          error: failure?.error || failure?.evidence || null,
          products: records.filter(product).length,
          collection: records.find((p) => p.collection)?.collection ?? null,
          ...(measuredDurationMs !== null ? { lastDurationMs: measuredDurationMs } : {}),
          ...(successProductIds !== null
            ? { _lastSuccessProductIds: successProductIds }
            : Array.isArray(prior?._lastSuccessProductIds)
              ? { _lastSuccessProductIds: prior._lastSuccessProductIds }
              : {})
        };

    const productPlans = [];
    const current = records.map((row) => {
      if (!product(row)) return row;
      const plan = this.planProduct(row, attemptedAt, false, seedPlan);
      productPlans.push(plan);
      return plan.record;
    });

    if (includeHistory) {
      const cutoff = iso(Date.parse(attemptedAt) - 7 * 86_400_000);
      const replacedRootIds = appendRetainedHistory(
        current,
        this.getProductsForSourceSince(source.id, cutoff, seedPlan),
        {
          attemptedAt,
          cycleAt,
          preserveAttemptedAt: skipped,
          productPlans
        }
      );
      if (replacedRootIds.size > 0 && health && !skipped) {
        const committedLiveIds = productPlans.map((p) => p.record.id);
        health.products = committedLiveIds.length;
        if (!failure) {
          if (committedLiveIds.length > 0) {
            health._lastSuccessProductIds = committedLiveIds;
          } else {
            // All live rows in this round were unverified root mirrors replaced by historical subpages.
            health.status = "partial";
            health.lastSuccessAt = prior?.lastSuccessAt ?? null;
            health.nextAttemptAt = iso(Date.parse(cycleAt) + 20 * 60_000);
            if (Array.isArray(prior?._lastSuccessProductIds)) {
              health._lastSuccessProductIds = prior._lastSuccessProductIds;
            } else {
              delete health._lastSuccessProductIds;
            }
          }
        }
      }
    }

    const scheduled = new Set(this.pendingJobs(source.id, announcementPlan).map((job) => job.url));
    const jobWrites = [];
    for (const job of this.jobsForSource(source.id, announcementPlan)) {
      const match = current.find(
        (r) =>
          product(r) &&
          r.orderUrl &&
          normalizeOrder(r.orderUrl) === normalizeOrder(job.url) &&
          !r.raw?.historical
      );
      if (!match && !scheduled.has(job.url) && job.state !== "verified") continue;
      const state = match && known(match) ? "verified" : failure ? "blocked" : "unmatched";
      const result = {
        state,
        checkedAt: skipped ? (parse(job.result)?.checkedAt ?? null) : attemptedAt,
        productId: match?.id ?? null,
        status: state === "verified" ? match.status : "unknown",
        message:
          state === "verified"
            ? match.statusLabel
            : failure?.error || "尚未匹配可核验的公开 SKU"
      };
      jobWrites.push({
        url: job.url,
        state,
        updatedAt: attemptedAt,
        result
      });
    }

    return {
      sourceId: source.id,
      skipped,
      health,
      records: current,
      productPlans,
      jobWrites
    };
  }
  applySourcePlan(plan) {
    if (!plan) return;
    if ((!plan.skipped || plan.persistHealth) && plan.health) {
      this.stmts.upsertSourceState.run(plan.sourceId, JSON.stringify(plan.health));
    }
    for (const productPlan of plan.productPlans ?? []) {
      this.writeProductPlan(productPlan);
    }
    for (const jobWrite of plan.jobWrites ?? []) {
      this.stmts.updateJobResult.run(
        jobWrite.state,
        jobWrite.updatedAt,
        JSON.stringify(jobWrite.result),
        jobWrite.url
      );
    }
  }
  saveSource(source, records, attemptedAt, cycleAt, { skipped = false } = {}) {
    return this.transaction(() => {
      const plan = this.planSource(source, records, attemptedAt, cycleAt, { skipped });
      this.applySourcePlan(plan);
      return plan.records;
    });
  }
  recordCommittedPublishUnlocked(publishMeta) {
    if (!publishMeta?.snapshotId || !publishMeta?.v1Sha256) return;
    this.stmts.setMeta.run(
      "last_committed_publish",
      JSON.stringify({
        snapshotId: publishMeta.snapshotId,
        v1Sha256: publishMeta.v1Sha256,
        snapshotSha256: publishMeta.snapshotSha256 ?? null,
        generatedAt: publishMeta.generatedAt ?? null,
        committedAt: new Date().toISOString()
      })
    );
  }
  lastCommittedPublish() {
    return parse(this.stmts.getMeta.get("last_committed_publish")?.value);
  }
  commitBatch(
    plans,
    {
      startedAt = null,
      summary = null,
      announcementPlan = null,
      seedPayload = null,
      publishMeta = null,
      onInsideTransaction = null
    } = {}
  ) {
    const effectivePublishMeta =
      publishMeta && publishMeta.snapshotId && publishMeta.v1Sha256
        ? publishMeta
        : summary && typeof summary === "object" && summary.snapshotId && summary.v1Sha256
          ? {
              snapshotId: summary.snapshotId,
              v1Sha256: summary.v1Sha256,
              snapshotSha256: summary.snapshotSha256 ?? null,
              generatedAt: startedAt ?? null
            }
          : null;
    // Enforce crash/power-loss durability (PRAGMA synchronous = FULL) whenever committing
    // a 2PC publish batch linked to `.pending-commit.json` (`state_committed`), then restore NORMAL.
    const needsFullSync = Boolean(effectivePublishMeta);
    if (needsFullSync) {
      this.db.exec("PRAGMA synchronous = FULL;");
    }
    try {
      return this.transaction(() => {
        if (typeof onInsideTransaction === "function") {
          onInsideTransaction(this.db);
        }
        const seenProductIds = new Set();
        for (const plan of plans ?? []) {
          for (const p of plan?.productPlans ?? []) {
            const id = p.write.id;
            if (seenProductIds.has(id)) {
              throw new Error(`Refusing to commit duplicate product id across sources: ${id}`);
            }
            seenProductIds.add(id);
          }
        }
        if (seedPayload?.products?.length) {
          this.seedUnlocked(seedPayload);
        }
        if (announcementPlan) {
          this.applyAnnouncementPlanUnlocked(announcementPlan);
        }
        for (const plan of plans ?? []) {
          this.applySourcePlan(plan);
        }
        if (effectivePublishMeta) {
          this.recordCommittedPublishUnlocked(effectivePublishMeta);
        }
        if (startedAt && summary) {
          const runSummary = effectivePublishMeta
            ? {
                ...summary,
                snapshotId: effectivePublishMeta.snapshotId,
                v1Sha256: effectivePublishMeta.v1Sha256
              }
            : summary;
          this.finishRunUnlocked(startedAt, runSummary);
        }
      });
    } finally {
      if (needsFullSync) {
        try {
          this.db.exec("PRAGMA synchronous = NORMAL;");
        } catch {
          // ignore restore failure if handle closed
        }
      }
    }
  }
  sourceHealth(activeSourceIds = null) {
    const allowed = activeSourceIds ? new Set(activeSourceIds) : null;
    return this.stmts.getAllSources
      .all()
      .filter((r) => !allowed || allowed.has(r.id))
      .map((r) => parse(r.state))
      .filter((state) => state && (!allowed || allowed.has(state.id)))
      .map((state) => {
        if (!Object.hasOwn(state, "_lastSuccessProductIds")) return state;
        const { _lastSuccessProductIds: _internal, ...publicState } = state;
        return publicState;
      });
  }
  previewSourceHealth(plans = [], activeSourceIds = null) {
    const allowed = activeSourceIds ? new Set(activeSourceIds) : null;
    const byId = new Map();
    for (const state of this.sourceHealth(activeSourceIds)) {
      byId.set(state.id, state);
    }
    for (const plan of plans) {
      if (!plan || (plan.skipped && !plan.reusedFromCache) || !plan.health) continue;
      if (allowed && !allowed.has(plan.sourceId)) continue;
      const { _lastSuccessProductIds: _internal, ...publicHealth } = plan.health;
      byId.set(plan.sourceId, publicHealth);
    }
    return [...byId.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, state]) => state);
  }
  recentObservationsByProduct(limitPerProduct = 10) {
    const safeLimit = Math.max(1, Math.floor(Number(limitPerProduct) || 10));
    const windowLimit = Math.max(safeLimit * 4, safeLimit + 16);
    const out = new Map();
    const seenByProduct = new Map();
    const rawCountByProduct = new Map();
    const ownerByProduct = new Map();
    const rows = this.stmts.recentObsTopK.all(windowLimit);
    for (const r of rows) {
      rawCountByProduct.set(r.product_id, (rawCountByProduct.get(r.product_id) || 0) + 1);
      const parsed = parse(r.record);
      if (!parsed) continue;
      let list = out.get(r.product_id);
      if (list && list.length >= safeLimit) continue;
      const entry = { at: r.at, ...parsed };
      const key = JSON.stringify(entry);
      let seen = seenByProduct.get(r.product_id);
      if (!seen) {
        seen = new Set();
        seenByProduct.set(r.product_id, seen);
      }
      if (seen.has(key)) continue;
      seen.add(key);
      if (!list) {
        list = [];
        out.set(r.product_id, list);
      }
      list.push(entry);
    }
    // If a product filled the SQL window with whitespace-duplicate JSON rows and still has < safeLimit
    // unique entries, refill cleanly using the (product_id, source_id, at DESC) index.
    for (const [productId, rawCount] of rawCountByProduct.entries()) {
      const list = out.get(productId) || [];
      if (rawCount < windowLimit || list.length >= safeLimit) continue;
      let owner = ownerByProduct.get(productId);
      if (owner === undefined) {
        owner = this.stmts.getProductById.get(productId)?.source_id ?? null;
        ownerByProduct.set(productId, owner);
      }
      if (!owner) continue;
      const seen = seenByProduct.get(productId) || new Set();
      seenByProduct.set(productId, seen);
      if (!out.has(productId)) out.set(productId, list);
      for (const extra of this.stmts.getObsForProductSource.all(productId, owner)) {
        if (list.length >= safeLimit) break;
        const parsed = parse(extra.record);
        if (!parsed) continue;
        const entry = { at: extra.at, ...parsed };
        const key = JSON.stringify(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(entry);
      }
    }
    return out;
  }
  previewRecentObservationsByProduct(plans = [], limitPerProduct = 10, seedPlan = null) {
    const safeLimit = Math.max(1, Math.floor(Number(limitPerProduct) || 10));
    const windowLimit = Math.max(safeLimit * 4, safeLimit + 16);
    const plannedOwnerByProduct = new Map();
    for (const plan of plans ?? []) {
      for (const productPlan of plan?.productPlans ?? []) {
        if (productPlan?.write?.id && productPlan?.write?.sourceId) {
          plannedOwnerByProduct.set(productPlan.write.id, productPlan.write.sourceId);
        }
      }
    }

    const overlay = this.activeSeedOverlay(seedPlan);
    const out = new Map();
    const seenKeysByProduct = new Map();
    const rawCountByOwnerGroup = new Map();
    const addEntry = (productId, entry, { preferIncomingOnTie = true } = {}) => {
      const dedupeKey = JSON.stringify(entry);
      let seenKeys = seenKeysByProduct.get(productId);
      if (!seenKeys) {
        seenKeys = new Set();
        seenKeysByProduct.set(productId, seenKeys);
      }
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);
      const existing = out.get(productId);
      if (!existing) {
        out.set(productId, [entry]);
        return;
      }
      // Rows from indexed SQLite query arrive in (at DESC, rowid DESC) order: append older ties cleanly.
      if (
        !preferIncomingOnTie &&
        existing.length < safeLimit &&
        String(existing[existing.length - 1].at) >= String(entry.at)
      ) {
        existing.push(entry);
        return;
      }
      if (!preferIncomingOnTie && existing.length >= safeLimit && String(existing[existing.length - 1].at) >= String(entry.at)) {
        return;
      }
      const combined = preferIncomingOnTie ? [entry, ...existing] : [...existing, entry];
      const merged = combined
        .sort((a, b) => String(b.at).localeCompare(String(a.at)))
        .slice(0, safeLimit);
      out.set(productId, merged);
    };

    // Bounded top-K per (product_id, source_id) ordered by (at DESC, rowid DESC), with automatic
    // per-product indexed refill whenever whitespace-equivalent JSON duplicates fill the window.
    const rows = this.stmts.previewObsTopK.all(windowLimit);
    for (const r of rows) {
      const seedOwner = overlay?.productsById?.get(r.product_id)?.source_id ?? null;
      const effectiveOwner = plannedOwnerByProduct.get(r.product_id) ?? seedOwner ?? r.current_owner;
      if (!effectiveOwner || !r.source_id || r.source_id !== effectiveOwner) continue;
      const groupKey = `${r.product_id}\0${r.source_id}`;
      rawCountByOwnerGroup.set(groupKey, (rawCountByOwnerGroup.get(groupKey) || 0) + 1);
      const parsed = parse(r.record);
      if (parsed) addEntry(r.product_id, { at: r.at, ...parsed }, { preferIncomingOnTie: false });
    }

    for (const [groupKey, rawCount] of rawCountByOwnerGroup.entries()) {
      if (rawCount < windowLimit) continue;
      const sepIdx = groupKey.indexOf("\0");
      const productId = groupKey.slice(0, sepIdx);
      const sourceId = groupKey.slice(sepIdx + 1);
      if ((out.get(productId)?.length || 0) >= safeLimit) continue;
      for (const extra of this.stmts.getObsForProductSource.all(productId, sourceId)) {
        if ((out.get(productId)?.length || 0) >= safeLimit) break;
        const parsed = parse(extra.record);
        if (parsed) addEntry(productId, { at: extra.at, ...parsed }, { preferIncomingOnTie: false });
      }
    }

    if (overlay?.observationsByProduct) {
      for (const [productId, seedObsList] of overlay.observationsByProduct.entries()) {
        const seedOwner = overlay.productsById?.get(productId)?.source_id ?? null;
        const effectiveOwner = plannedOwnerByProduct.get(productId) ?? seedOwner;
        if (!effectiveOwner) continue;
        for (const r of seedObsList) {
          if (!r.source_id || r.source_id !== effectiveOwner) continue;
          const parsed = parse(r.record);
          if (parsed) addEntry(productId, { at: r.at, ...parsed }, { preferIncomingOnTie: true });
        }
      }
    }

    for (const plan of plans ?? []) {
      for (const productPlan of plan?.productPlans ?? []) {
        const obs = productPlan?.observation;
        if (!obs) continue;
        const effectiveOwner = plannedOwnerByProduct.get(obs.productId);
        const obsSourceId = obs.sourceId ?? productPlan?.write?.sourceId ?? plan?.sourceId ?? null;
        if (effectiveOwner && obsSourceId && obsSourceId !== effectiveOwner) continue;
        addEntry(obs.productId, { at: obs.at, ...obs.parsedSummary }, { preferIncomingOnTie: true });
      }
    }
    return out;
  }
  feedState(id) {
    return parse(this.stmts.getFeedState.get(id)?.state);
  }
  saveFeed(id, state) {
    this.stmts.upsertFeedState.run(id, JSON.stringify(state));
  }
  planAnnouncement(
    source,
    item,
    at,
    { previousAnnouncement = undefined, previousFeedState = undefined } = {}
  ) {
    const old =
      previousAnnouncement !== undefined
        ? previousAnnouncement
        : this.stmts.getAnnouncement.get(source.id, item.key);
    const oldRecord = old
      ? typeof old.record === "string"
        ? parse(old.record)
        : old.record
      : null;
    const oldHash = old?.content_hash ?? old?.contentHash ?? null;
    const oldFirstSeen = old?.first_seen ?? old?.firstSeenAt ?? null;
    const feedState =
      previousFeedState !== undefined ? previousFeedState : this.feedState(source.id);
    const record = {
      ...item,
      id: old?.id || `${source.id}:${item.key}`,
      sourceId: source.id,
      source: source.name,
      providerId: source.providerId || null,
      trust: source.trust,
      firstSeenAt: oldFirstSeen || at,
      updatedAt: oldHash === item.hash ? oldRecord.updatedAt : at,
      baseline: old ? oldRecord.baseline : !feedState?.initialized
    };
    return {
      record,
      created: !old,
      changed: !old || oldHash !== item.hash,
      write: {
        id: record.id,
        sourceId: source.id,
        itemKey: item.key,
        contentHash: item.hash,
        record,
        firstSeenAt: record.firstSeenAt,
        lastSeenAt: at
      }
    };
  }
  writeAnnouncementPlan(write) {
    this.stmts.upsertAnnouncement.run(
      write.id,
      write.sourceId,
      write.itemKey,
      write.contentHash,
      typeof write.record === "string" ? write.record : JSON.stringify(write.record),
      write.firstSeenAt,
      write.lastSeenAt
    );
  }
  applyAnnouncementPlanUnlocked(announcementPlan) {
    if (!announcementPlan) return;
    for (const write of announcementPlan.announcements ?? []) {
      this.writeAnnouncementPlan(write);
    }
    for (const job of announcementPlan.enqueuedJobs ?? []) {
      this.enqueue(job.url, job.sourceId, job.at);
    }
    for (const feed of announcementPlan.feeds ?? []) {
      this.saveFeed(feed.id, feed.state);
    }
  }
  applyAnnouncementPlan(announcementPlan) {
    if (!announcementPlan) return;
    this.transaction(() => this.applyAnnouncementPlanUnlocked(announcementPlan));
  }
  ingestAnnouncement(source, item, at) {
    const planned = this.planAnnouncement(source, item, at);
    this.writeAnnouncementPlan(planned.write);
    return { record: planned.record, created: planned.created, changed: planned.changed };
  }
  announcementPayload(
    at,
    activeSourceIds = null,
    pendingJobResults = null,
    announcementPlan = null
  ) {
    const allowed = activeSourceIds ? new Set(activeSourceIds) : null;
    const cutoff = iso(Date.parse(at) - 30 * 86_400_000);
    const byKey = new Map();
    for (const row of this.stmts.getAnnouncementsSince.all(cutoff)) {
      byKey.set(`${row.source_id}\0${row.item_key}`, {
        record: parse(row.record),
        firstSeen: row.first_seen,
        lastSeen: row.last_seen
      });
    }
    for (const write of announcementPlan?.announcements ?? []) {
      if (write.lastSeenAt < cutoff) continue;
      const key = `${write.sourceId}\0${write.itemKey}`;
      const existing = byKey.get(key);
      byKey.set(key, {
        record: typeof write.record === "string" ? parse(write.record) : write.record,
        firstSeen: existing?.firstSeen ?? write.firstSeenAt,
        lastSeen: write.lastSeenAt
      });
    }
    // Preload job results once to eliminate N+1 per-candidate queries.
    const jobsByUrl = new Map();
    for (const job of this.stmts.getAllJobResults.all()) {
      jobsByUrl.set(job.url, job);
    }
    const plannedEnqueued = new Set((announcementPlan?.enqueuedJobs ?? []).map((j) => j.url));
    const items = [...byKey.values()]
      .sort((a, b) => String(b.firstSeen || "").localeCompare(String(a.firstSeen || "")))
      .slice(0, 100)
      .map(({ record: item }) => ({
        ...item,
        candidates: (item.candidates ?? [])
          .filter((c) => !allowed || allowed.has(c.sourceId))
          .map((c) => ({
            ...c,
            verification: (() => {
              if (pendingJobResults && pendingJobResults.has(c.url)) {
                return pendingJobResults.get(c.url);
              }
              if (plannedEnqueued.has(c.url)) {
                return { state: "pending", message: "等待目录及 SKU 核验" };
              }
              const job = jobsByUrl.get(c.url);
              return (
                parse(job?.result) ||
                (job
                  ? { state: "pending", message: "等待目录及 SKU 核验" }
                  : { state: "unmatched", message: "历史线索未加入优先核验队列" })
              );
            })()
          }))
      }))
      .sort(
        (a, b) =>
          (Date.parse(b.publishedAt || b.firstSeenAt) || 0) -
          (Date.parse(a.publishedAt || a.firstSeenAt) || 0)
      );

    const feedsById = new Map();
    for (const { id, state } of this.stmts.getAllFeeds.all()) {
      feedsById.set(id, parse(state));
    }
    for (const feed of announcementPlan?.feeds ?? []) {
      feedsById.set(feed.id, feed.state);
    }
    return {
      items,
      sources: [...feedsById.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, state]) => {
          const { name, url, kind, trust, status, checkedAt, lastSuccessAt, error, items: cnt } =
            state;
          return { id, name, url, kind, trust, status, checkedAt, lastSuccessAt, error, items: cnt };
        })
    };
  }
  previewAnnouncementPayload(plans = [], at, activeSourceIds = null, announcementPlan = null) {
    const pendingJobResults = new Map();
    for (const plan of plans) {
      for (const jobWrite of plan?.jobWrites ?? []) {
        pendingJobResults.set(jobWrite.url, jobWrite.result);
      }
    }
    return this.announcementPayload(at, activeSourceIds, pendingJobResults, announcementPlan);
  }
  finishRunUnlocked(startedAt, summary) {
    this.stmts.upsertRun.run(startedAt, new Date().toISOString(), JSON.stringify(summary));
    const cutoff = iso(Date.parse(startedAt) - 30 * 86_400_000);
    this.stmts.deleteRunsBefore.run(cutoff);
    this.stmts.deleteAnnouncementsBefore.run(cutoff);
    this.stmts.deleteJobsBefore.run(cutoff);
    this.stmts.deleteObservationsBefore.run(cutoff);
    this.stmts.deleteProductsBefore.run(iso(Date.parse(startedAt) - 7 * 86_400_000));
  }
  finishRun(startedAt, summary) {
    this.transaction(() => this.finishRunUnlocked(startedAt, summary));
  }
}

export function normalizeOrder(value) {
  try {
    const u = new URL(value);
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|aff|ref)/i.test(key)) u.searchParams.delete(key);
    }
    u.searchParams.sort();
    return u.href;
  } catch {
    return null;
  }
}
