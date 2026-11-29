import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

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

function isBusySqliteError(error) {
  return /locked|busy/i.test(String(error?.message || ""));
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, pid TEXT,
    record TEXT NOT NULL, last_seen TEXT NOT NULL, last_attempt TEXT, last_verified TEXT, last_known_status TEXT);
  CREATE INDEX IF NOT EXISTS products_source ON products(source_id);
  CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, state TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS feeds (id TEXT PRIMARY KEY, state TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS announcements (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, item_key TEXT NOT NULL,
    content_hash TEXT NOT NULL, record TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
    UNIQUE(source_id,item_key));
  CREATE TABLE IF NOT EXISTS jobs (url TEXT PRIMARY KEY, source_id TEXT NOT NULL, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', result TEXT);
  CREATE TABLE IF NOT EXISTS runs (started_at TEXT PRIMARY KEY, finished_at TEXT, summary TEXT);
  CREATE TABLE IF NOT EXISTS observations (product_id TEXT NOT NULL, at TEXT NOT NULL, record TEXT NOT NULL,
    source_id TEXT, UNIQUE(product_id,at,record));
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
  // Never blindly backfill observations.source_id from products.source_id, because a
  // pre-upgrade ownership transfer would falsely attribute the prior owner's observations
  // to the new owner. Only backfill rows whose own observation JSON explicitly carries a
  // sourceId; leave unattributed legacy rows with source_id = NULL so readers exclude them.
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
  const indexes = db.prepare("PRAGMA index_list(observations)").all();
  if (!indexes.some((idx) => idx.name === "observations_product_source")) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS observations_product_source ON observations(product_id, source_id, at DESC);"
    );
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
  }
  close() {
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
    return Boolean(this.db.prepare("SELECT value FROM meta WHERE key='seeded'").get());
  }
  activeSeedOverlay(seedPlan = null) {
    return seedPlan && !this.isSeeded() ? seedPlan : null;
  }
  getProductRow(id, seedPlan = null) {
    const overlay = this.activeSeedOverlay(seedPlan);
    if (overlay?.productsById?.has(id)) {
      return overlay.productsById.get(id);
    }
    return this.db.prepare("SELECT * FROM products WHERE id=?").get(id) ?? null;
  }
  hasAttributedObservation(productId, sourceId, seedPlan = null) {
    if (!productId || !sourceId) return false;
    const overlay = this.activeSeedOverlay(seedPlan);
    const seedObs = overlay?.observationsByProduct?.get(productId);
    if (seedObs?.some((obs) => obs.source_id === sourceId)) {
      return true;
    }
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM observations WHERE product_id=? AND source_id=? LIMIT 1")
        .get(productId, sourceId)
    );
  }
  getProductsForSourceSince(sourceId, cutoff, seedPlan = null) {
    const byId = new Map();
    for (const row of this.db
      .prepare("SELECT * FROM products WHERE source_id=? AND last_seen>=?")
      .all(sourceId, cutoff)) {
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
      const existing =
        productsById.get(w.id) ?? this.db.prepare("SELECT * FROM products WHERE id=?").get(w.id);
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
      if (product(row)) this.saveProduct(row, row.fetchedAt, true);
    }
    this.db.prepare("INSERT OR IGNORE INTO meta VALUES('seeded','1')").run();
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
    this.db
      .prepare("DELETE FROM observations WHERE product_id=? AND (source_id IS NULL OR source_id!=?)")
      .run(w.id, w.sourceId);
    if (plan.observation) {
      this.db
        .prepare("INSERT OR IGNORE INTO observations (product_id, at, record, source_id) VALUES(?,?,?,?)")
        .run(
          plan.observation.productId,
          plan.observation.at,
          plan.observation.summaryJson,
          plan.observation.sourceId ?? w.sourceId
        );
    }
    this.db
      .prepare(
        `INSERT INTO products VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      source_id=excluded.source_id,pid=excluded.pid,record=excluded.record,last_seen=excluded.last_seen,
      last_attempt=CASE WHEN products.source_id=excluded.source_id THEN coalesce(excluded.last_attempt,products.last_attempt) ELSE excluded.last_attempt END,
      last_verified=excluded.last_verified,last_known_status=excluded.last_known_status`
      )
      .run(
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
    for (const row of this.db.prepare("SELECT id, source_id, record FROM products").all()) {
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
    return parse(this.db.prepare("SELECT state FROM sources WHERE id=?").get(id)?.state);
  }
  due(id, at) {
    return !(Date.parse(this.sourceState(id)?.cooldownUntil) > Date.parse(at));
  }
  priorityPids(id, announcementPlan = null, seedPlan = null) {
    const queued = this.pendingJobs(id, announcementPlan)
      .map((job) => new URL(job.url).searchParams.get("pid"))
      .filter(Boolean);
    const byId = new Map();
    for (const row of this.db
      .prepare("SELECT id, pid, last_attempt FROM products WHERE source_id=? AND pid IS NOT NULL")
      .all(id)) {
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
      return this.db.prepare("SELECT * FROM jobs WHERE source_id=?").all(id);
    }
    const byUrl = new Map();
    for (const row of this.db.prepare("SELECT * FROM jobs").all()) {
      byUrl.set(row.url, row);
    }
    for (const job of announcementPlan.enqueuedJobs) {
      const existing = byUrl.get(job.url);
      byUrl.set(job.url, {
        url: job.url,
        source_id: job.sourceId,
        created_at: existing?.created_at ?? job.at,
        updated_at: job.at,
        state: "pending",
        result: null
      });
    }
    return [...byUrl.values()].filter((row) => row.source_id === id);
  }
  pendingJobs(id, announcementPlan = null) {
    if (!announcementPlan?.enqueuedJobs?.length) {
      return this.db
        .prepare(
          "SELECT * FROM jobs WHERE source_id=? AND state IN ('pending','blocked','unmatched') ORDER BY CASE state WHEN 'pending' THEN 0 ELSE 1 END, updated_at LIMIT 30"
        )
        .all(id);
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
    this.db
      .prepare(
        `INSERT INTO jobs(url,source_id,created_at,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(url) DO UPDATE SET source_id=excluded.source_id,updated_at=excluded.updated_at,state='pending',result=NULL`
      )
      .run(url, sourceId, at, at);
  }
  planSource(
    source,
    records,
    attemptedAt,
    cycleAt,
    { skipped = false, includeHistory = true, announcementPlan = null, seedPlan = null } = {}
  ) {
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
    let nextMs = Date.parse(attemptedAt) + 20 * 60_000;
    if (limited) {
      nextMs = Date.parse(attemptedAt) + Math.min(120, 20 * 2 ** Math.min(streak - 1, 3)) * 60_000;
    }
    for (const attempt of failure?.raw?.attempts ?? []) {
      if (Number.isFinite(Date.parse(attempt.retryAfterAt))) {
        nextMs = Math.max(nextMs, Date.parse(attempt.retryAfterAt));
      }
    }
    const health = skipped
      ? prior
      : {
          id: source.id,
          provider: source.provider,
          status: failure ? (records.some(product) ? "partial" : failure.status) : "ok",
          lastAttemptAt: attemptedAt,
          lastSuccessAt: failure ? (prior?.lastSuccessAt ?? null) : attemptedAt,
          nextAttemptAt: limited ? iso(nextMs) : iso(Date.parse(cycleAt) + 20 * 60_000),
          cooldownUntil: limited ? iso(nextMs) : null,
          failureStreak: streak,
          error: failure?.error || failure?.evidence || null,
          products: records.filter(product).length,
          collection: records.find((p) => p.collection)?.collection ?? null
        };

    const productPlans = [];
    const current = records.map((row) => {
      if (!product(row)) return row;
      const plan = this.planProduct(row, attemptedAt, false, seedPlan);
      productPlans.push(plan);
      return plan.record;
    });

    if (includeHistory) {
      const ids = new Set(current.map((r) => r.id));
      const cutoff = iso(Date.parse(attemptedAt) - 7 * 86_400_000);
      for (const old of this.getProductsForSourceSince(source.id, cutoff, seedPlan)) {
        if (ids.has(old.id)) continue;
        const row = parse(old.record);
        current.push({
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
            attemptedAt: skipped ? (row.verification?.attemptedAt ?? null) : attemptedAt
          },
          raw: { ...row.raw, historical: true, referencePrice: true, inventoryChecked: false },
          collection: {
            ...row.collection,
            failedPages: Math.max(1, row.collection?.failedPages || 0),
            retainedHistory: true
          }
        });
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
    if (!plan.skipped && plan.health) {
      this.db
        .prepare(
          "INSERT INTO sources VALUES(?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state"
        )
        .run(plan.sourceId, JSON.stringify(plan.health));
    }
    for (const productPlan of plan.productPlans ?? []) {
      this.writeProductPlan(productPlan);
    }
    for (const jobWrite of plan.jobWrites ?? []) {
      this.db
        .prepare("UPDATE jobs SET state=?,updated_at=?,result=? WHERE url=?")
        .run(jobWrite.state, jobWrite.updatedAt, JSON.stringify(jobWrite.result), jobWrite.url);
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
    this.db
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
      .run(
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
    return parse(
      this.db.prepare("SELECT value FROM meta WHERE key='last_committed_publish'").get()?.value
    );
  }
  commitBatch(
    plans,
    { startedAt = null, summary = null, announcementPlan = null, seedPayload = null, publishMeta = null } = {}
  ) {
    return this.transaction(() => {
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
  }
  sourceHealth(activeSourceIds = null) {
    const allowed = activeSourceIds ? new Set(activeSourceIds) : null;
    return this.db
      .prepare("SELECT id, state FROM sources ORDER BY id")
      .all()
      .filter((r) => !allowed || allowed.has(r.id))
      .map((r) => parse(r.state))
      .filter((state) => state && (!allowed || allowed.has(state.id)));
  }
  previewSourceHealth(plans = [], activeSourceIds = null) {
    const allowed = activeSourceIds ? new Set(activeSourceIds) : null;
    const byId = new Map();
    for (const state of this.sourceHealth(activeSourceIds)) {
      byId.set(state.id, state);
    }
    for (const plan of plans) {
      if (!plan || plan.skipped || !plan.health) continue;
      if (allowed && !allowed.has(plan.sourceId)) continue;
      byId.set(plan.sourceId, plan.health);
    }
    return [...byId.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, state]) => state);
  }
  recentObservationsByProduct(limitPerProduct = 10) {
    const out = new Map();
    const rows = this.db
      .prepare(
        `SELECT o.product_id, o.at, o.record
         FROM observations o
         INNER JOIN products p ON p.id = o.product_id
         WHERE o.source_id IS NOT NULL AND o.source_id = p.source_id
         ORDER BY o.at DESC`
      )
      .all();
    for (const r of rows) {
      const list = out.get(r.product_id) || [];
      if (list.length < limitPerProduct) {
        const parsed = parse(r.record);
        if (parsed) list.push({ at: r.at, ...parsed });
        out.set(r.product_id, list);
      }
    }
    return out;
  }
  previewRecentObservationsByProduct(plans = [], limitPerProduct = 10, seedPlan = null) {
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
    const addEntry = (productId, entry) => {
      const existing = out.get(productId) || [];
      const dup = existing.some(
        (item) => item.at === entry.at && JSON.stringify(item) === JSON.stringify(entry)
      );
      if (dup) return;
      const merged = [entry, ...existing]
        .sort((a, b) => String(b.at).localeCompare(String(a.at)))
        .slice(0, limitPerProduct);
      out.set(productId, merged);
    };

    const rows = this.db
      .prepare(
        `SELECT o.product_id, o.source_id, o.at, o.record, p.source_id AS current_owner
         FROM observations o
         LEFT JOIN products p ON p.id = o.product_id
         ORDER BY o.at DESC`
      )
      .all();
    for (const r of rows) {
      const seedOwner = overlay?.productsById?.get(r.product_id)?.source_id ?? null;
      const effectiveOwner = plannedOwnerByProduct.get(r.product_id) ?? seedOwner ?? r.current_owner;
      if (!effectiveOwner || !r.source_id || r.source_id !== effectiveOwner) continue;
      const parsed = parse(r.record);
      if (parsed) addEntry(r.product_id, { at: r.at, ...parsed });
    }

    if (overlay?.observationsByProduct) {
      for (const [productId, seedObsList] of overlay.observationsByProduct.entries()) {
        const seedOwner = overlay.productsById?.get(productId)?.source_id ?? null;
        const effectiveOwner = plannedOwnerByProduct.get(productId) ?? seedOwner;
        if (!effectiveOwner) continue;
        for (const r of seedObsList) {
          if (!r.source_id || r.source_id !== effectiveOwner) continue;
          const parsed = parse(r.record);
          if (parsed) addEntry(productId, { at: r.at, ...parsed });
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
        addEntry(obs.productId, { at: obs.at, ...obs.parsedSummary });
      }
    }
    return out;
  }
  feedState(id) {
    return parse(this.db.prepare("SELECT state FROM feeds WHERE id=?").get(id)?.state);
  }
  saveFeed(id, state) {
    this.db
      .prepare("INSERT INTO feeds VALUES(?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state")
      .run(id, JSON.stringify(state));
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
        : this.db
            .prepare("SELECT * FROM announcements WHERE source_id=? AND item_key=?")
            .get(source.id, item.key);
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
    this.db
      .prepare(
        `INSERT INTO announcements VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id,item_key) DO UPDATE SET
      content_hash=excluded.content_hash,record=excluded.record,last_seen=excluded.last_seen`
      )
      .run(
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
    for (const row of this.db
      .prepare("SELECT source_id, item_key, record, first_seen, last_seen FROM announcements WHERE last_seen>=?")
      .all(cutoff)) {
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
              const job = this.db.prepare("SELECT result FROM jobs WHERE url=?").get(c.url);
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
    for (const { id, state } of this.db.prepare("SELECT id,state FROM feeds ORDER BY id").all()) {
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
    this.db
      .prepare("INSERT OR REPLACE INTO runs VALUES(?,?,?)")
      .run(startedAt, new Date().toISOString(), JSON.stringify(summary));
    const cutoff = iso(Date.parse(startedAt) - 30 * 86_400_000);
    this.db.prepare("DELETE FROM runs WHERE started_at<?").run(cutoff);
    this.db.prepare("DELETE FROM announcements WHERE last_seen<?").run(cutoff);
    this.db.prepare("DELETE FROM jobs WHERE updated_at<?").run(cutoff);
    this.db.prepare("DELETE FROM observations WHERE at<?").run(cutoff);
    this.db
      .prepare("DELETE FROM products WHERE last_seen<?")
      .run(iso(Date.parse(startedAt) - 7 * 86_400_000));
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
