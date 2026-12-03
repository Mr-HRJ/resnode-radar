import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { CollectionState } from "../src/state/collection-db.js";
import { buildSourceLanes, enrichProductSignals, runCollection } from "../src/runner.js";
import {
  mergeLegacyTelegramStateIfNeeded,
  migrateLegacyStateFilesIfNeeded,
  resolveDaemonStateDir,
  startMonitorDaemon
} from "../src/daemon.js";
import { broadcastSnapshotEvents } from "../src/notify/telegram-broadcaster.js";
import {
  DEFAULT_MAX_SNAPSHOTS,
  DEFAULT_SNAPSHOT_RETAIN_HOURS,
  collectGarbageUnlocked,
  publishBatch,
  readInventorySnapshotFromDir,
  reconcilePublishedState,
  resolveSnapshotRetentionOptions,
  writeV1FallbackPointer
} from "../src/publisher/index.js";
import { generateSeoAndGeoAssets, refreshLiveGeoFiles } from "../../../scripts/build-seo-pages.mjs";
import { runCommunityOpsMaintenance } from "../../../scripts/community-ops-maintain.mjs";

const silent = { log() {}, warn() {}, error() {} };

function makeSampleProduct(overrides = {}) {
  const now = overrides.fetchedAt || "2026-12-01T10:00:00.000Z";
  return enrichProductSignals({
    id: overrides.id || "src-opt-plan-1",
    sourceId: overrides.sourceId || "src-opt",
    provider: overrides.provider || "OptHost",
    providerId: overrides.providerId || "opthost",
    category: "vps",
    adapter: "whmcs_group",
    sourceUrl: "https://opthost.example/store",
    fetchedAt: now,
    observedAt: overrides.observedAt || now,
    status: overrides.status || "available",
    statusLabel: overrides.statusLabel || "有货",
    stockCount: overrides.stockCount ?? 5,
    price: overrides.price || "$12/月",
    priceValue: overrides.priceValue ?? 12,
    currency: "USD",
    name: overrides.name || "Opt Plan 1",
    region: "Los Angeles",
    hardware: "2 vCPU / 2 GB RAM",
    bandwidth: "1 TB @ 1 Gbps",
    orderUrl: overrides.orderUrl || "https://opthost.example/cart.php?a=add&pid=1",
    evidence: "official page",
    raw: overrides.raw || { pid: "1" }
  });
}

test("SQLite collection-db creates performance indexes, enables WAL+NORMAL sync, and bounds observations via window top-K", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-opt-sqlite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbPath = join(dir, "collection.sqlite");
  const db = new CollectionState(dbPath);
  t.after(() => db.close());

  const indexes = db.db
    .prepare("SELECT name FROM sqlite_master WHERE type='index'")
    .all()
    .map((r) => r.name);
  for (const expectedIndex of [
    "products_source_last_seen",
    "products_last_seen",
    "jobs_source_state_updated",
    "observations_at",
    "announcements_last_seen",
    "observations_product_source",
    "observations_null_source"
  ]) {
    assert.ok(indexes.includes(expectedIndex), `Missing expected index: ${expectedIndex}`);
  }

  assert.equal(db.db.prepare("PRAGMA journal_mode").get().journal_mode.toLowerCase(), "wal");
  assert.equal(db.db.prepare("PRAGMA synchronous").get().synchronous, 1);

  const source = { id: "src-opt", provider: "OptHost" };
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
  for (let i = 0; i < 20; i += 1) {
    const at = new Date(baseMs + i * 60_000).toISOString();
    const row = makeSampleProduct({
      id: "plan-topk",
      sourceId: "src-opt",
      fetchedAt: at,
      observedAt: at,
      price: `$${10 + i}/月`,
      priceValue: 10 + i
    });
    const plan = db.planSource(source, [row], at, at, { durationMs: 1234 });
    db.commitBatch([plan], { startedAt: at, summary: { total: 1, available: 1 } });
  }

  // Inject an unrelated prior-owner observation to ensure owner isolation still holds under window SQL.
  db.db
    .prepare("INSERT INTO observations (product_id, at, record, source_id) VALUES (?, ?, ?, ?)")
    .run("plan-topk", "2026-12-02T00:00:00.000Z", JSON.stringify({ status: "available", priceValue: 999 }), "other-src");

  const recent5 = db.recentObservationsByProduct(5).get("plan-topk");
  assert.equal(recent5.length, 5);
  assert.deepEqual(
    recent5.map((r) => r.priceValue),
    [29, 28, 27, 26, 25],
    "recentObservationsByProduct must return exact newest 5 owned observations descending"
  );

  const nextAt = "2026-12-01T01:00:00.000Z";
  const nextPlan = db.planSource(
    source,
    [makeSampleProduct({ id: "plan-topk", sourceId: "src-opt", fetchedAt: nextAt, observedAt: nextAt, price: "$50/月", priceValue: 50 })],
    nextAt,
    nextAt,
    { durationMs: 2500 }
  );
  const preview5 = db.previewRecentObservationsByProduct([nextPlan], 5).get("plan-topk");
  assert.equal(preview5.length, 5);
  assert.deepEqual(
    preview5.map((r) => r.priceValue),
    [50, 29, 28, 27, 26],
    "previewRecentObservationsByProduct must merge planned observation cleanly with top-K window rows"
  );
  assert.equal(nextPlan.health.lastDurationMs, 2500);
});

test("buildSourceLanes schedules slowest historical or high-budget lanes first (LPT)", () => {
  const sources = [
    { id: "fast-a1", url: "https://fast-a.example/1" },
    { id: "fast-a2", url: "https://fast-a.example/2" },
    { id: "fast-a3", url: "https://fast-a.example/3" },
    { id: "slow-budget", url: "https://dmit.example/store", timeBudgetMs: 300_000 },
    { id: "slow-hist", url: "https://hist.example/store" }
  ];
  const healthMap = new Map([
    ["fast-a1", { id: "fast-a1", lastDurationMs: 2_000 }],
    ["fast-a2", { id: "fast-a2", lastDurationMs: 2_000 }],
    ["fast-a3", { id: "fast-a3", lastDurationMs: 2_000 }],
    ["slow-hist", { id: "slow-hist", lastDurationMs: 180_000 }]
  ]);

  const lanes = buildSourceLanes(sources, { sourceHealthMap: healthMap, defaultBudgetMs: 150_000 });
  assert.deepEqual(
    lanes.map((lane) => lane[0].source.id),
    ["slow-budget", "slow-hist", "fast-a1"],
    "Single-source slow lanes must launch before faster multi-source lanes"
  );
});

test("tiered pollIntervalMinutes reuses verified cached records without network fetch while preserving honest verifiedAt", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-opt-tiered-"));
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(join(dir, "data"), { recursive: true });
  const dbPath = join(dir, "state/collection.sqlite");
  const sources = [
    {
      id: "src-slow-tier",
      providerId: "slowtier",
      provider: "SlowTierHost",
      category: "vps",
      adapter: "whmcs_group",
      url: "https://slowtier.example/store",
      pollIntervalMinutes: 60
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));

  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(
      '<div id="products"><div class="card"><h4>Tiered Plan</h4><span class="price-cls">$19/mo</span><a href="/cart.php?a=add&pid=77">Order Now</a></div></div>',
      { status: 200 }
    );
  };

  // Run 1: initial crawl hits network and persists verified product
  const run1 = await runCollection({
    cwd: dir,
    env: {
      MONITOR_STATE_DB: dbPath,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(fetchCalls, 1);
  assert.equal(run1.products.length, 1);
  const firstVerifiedAt = run1.products[0].verification.verifiedAt;
  assert.ok(firstVerifiedAt);

  // Run 2: within 60m interval -> skips network fetch, preserves honest verifiedAt
  const run2 = await runCollection({
    cwd: dir,
    env: {
      MONITOR_STATE_DB: dbPath,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(fetchCalls, 1, "Source within pollIntervalMinutes must not trigger a network crawl");
  assert.equal(run2.products.length, 1);
  assert.equal(run2.products[0].status, "available");
  assert.equal(run2.products[0].raw?.reusedFromCache, true);
  assert.equal(
    run2.products[0].verification.verifiedAt,
    firstVerifiedAt,
    "Cached reuse must preserve original verifiedAt rather than fabricating a newer verification timestamp"
  );

  // Run 3 (R2 P2 #1): Second consecutive cached run after cold-start seed MUST STILL reuse cache!
  const run3 = await runCollection({
    cwd: dir,
    env: {
      MONITOR_STATE_DB: dbPath,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(
    fetchCalls,
    1,
    "Second consecutive cached run after cold-start must still reuse cache (seedUnlocked must not clobber last_seen)"
  );
  assert.equal(run3.products[0].raw?.reusedFromCache, true);

  // Run 4: MONITOR_IGNORE_POLL_INTERVAL=1 forces fresh crawl
  await runCollection({
    cwd: dir,
    env: {
      MONITOR_STATE_DB: dbPath,
      MONITOR_IGNORE_POLL_INTERVAL: "1",
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(fetchCalls, 2, "MONITOR_IGNORE_POLL_INTERVAL=1 must bypass tiered cache reuse");
});

test("publishBatch emits compact v1 JSON, enforces 6h/24 default retention, and readInventorySnapshotFromDir prefers v2 with v1 fallback", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-opt-pub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const v1Path = join(dataDir, "products.json");

  assert.equal(DEFAULT_SNAPSHOT_RETAIN_HOURS, 6);
  assert.equal(DEFAULT_MAX_SNAPSHOTS, 24);

  const makePayload = (atIso, priceValue) => ({
    schemaVersion: 1,
    generatedAt: atIso,
    publishedAt: atIso,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: atIso, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      makeSampleProduct({
        fetchedAt: atIso,
        observedAt: atIso,
        price: `$${priceValue}/月`,
        priceValue
      })
    ]
  });

  const nowMs = Date.now();
  const t1 = new Date(nowMs - 8 * 3600_000).toISOString();
  const t2 = new Date(nowMs - 2 * 3600_000).toISOString();
  const t3 = new Date(nowMs - 1 * 3600_000).toISOString();
  // First two publishes with 24h retention so pub1 stays on disk until default 6h GC runs
  const pub1 = await publishBatch({ fullPayload: makePayload(t1, 10), dataDir, v1OutputPath: v1Path, expectedSourceIds: ["src-opt"], retainHours: 24, logger: silent });
  const pub2 = await publishBatch({ fullPayload: makePayload(t2, 11), dataDir, v1OutputPath: v1Path, expectedSourceIds: ["src-opt"], retainHours: 24, logger: silent });
  assert.equal(existsSync(join(dataDir, "snapshots", pub1.snapshotId)), true);

  // Third publish uses default 6h/24 retention -> automatically prunes pub1 (>6h old) while keeping newest 2 (pub2, pub3)
  const pub3 = await publishBatch({ fullPayload: makePayload(t3, 12), dataDir, v1OutputPath: v1Path, expectedSourceIds: ["src-opt"], logger: silent });

  const v1Raw = readFileSync(v1Path, "utf8");
  assert.equal(v1Raw.includes("\n  "), false, "products.json should be emitted as compact JSON");
  assert.equal(gunzipSync(readFileSync(`${v1Path}.gz`)).toString("utf8"), v1Raw);

  assert.equal(existsSync(join(dataDir, "snapshots", pub1.snapshotId)), false, "Default 6h GC must prune 8h-old snapshot");
  assert.equal(existsSync(join(dataDir, "snapshots", pub2.snapshotId)), true, "2h-old snapshot must be retained");
  assert.equal(existsSync(join(dataDir, "snapshots", pub3.snapshotId)), true, "Active snapshot must be retained");

  // Explicit collectGarbageUnlocked on already-pruned dir is a clean no-op
  const gc = collectGarbageUnlocked(dataDir, { nowMs });
  assert.equal(gc.removedSnapshots, 0);

  // readInventorySnapshotFromDir prefers v2 compact decode
  const fromV2 = readInventorySnapshotFromDir(dataDir, { v1Path });
  assert.equal(fromV2.source, "v2");
  assert.equal(fromV2.snapshotId, pub3.snapshotId);
  assert.equal(fromV2.payload.products[0].priceValue, 12);

  // In v1-fallback mode it falls back seamlessly to products.json
  await writeV1FallbackPointer({ dataDir, v1OutputPath: v1Path, logger: silent });
  const fromV1 = readInventorySnapshotFromDir(dataDir, { v1Path });
  assert.equal(fromV1.source, "v1");
  assert.equal(fromV1.payload.products[0].priceValue, 12);
});

test("resolveDaemonStateDir honors MONITOR_STATE_DIR and SEO diff-write skips unchanged files preserving mtime & inode", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-opt-seo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(
    resolveDaemonStateDir("/opt/app", "/var/lib/resnode-radar/data", {}),
    "/var/lib/resnode-radar/data/state"
  );
  assert.equal(
    resolveDaemonStateDir("/opt/app", "/var/lib/resnode-radar/data", {
      MONITOR_STATE_DIR: "/var/lib/resnode-radar/state"
    }),
    "/var/lib/resnode-radar/state"
  );

  const dataDir = join(dir, "data");
  const liveSeoDir = join(dataDir, "seo");
  mkdirSync(dataDir, { recursive: true });
  const inventory = {
    schemaVersion: 1,
    generatedAt: "2026-12-01T10:00:00.000Z",
    publishedAt: "2026-12-01T10:00:00.000Z",
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: "2026-12-01T10:00:00.000Z", retentionDays: 7, limit: 300 },
    events: [],
    products: [makeSampleProduct({ providerId: "dmit", provider: "DMIT", sourceId: "catalog-dmit" })]
  };

  generateSeoAndGeoAssets(liveSeoDir, {
    siteUrl: "https://vpsld.com/",
    inventory,
    dataDir
  });
  refreshLiveGeoFiles(dataDir, {
    siteUrl: "https://vpsld.com/",
    inventory,
    liveSeoDir,
    dataDir
  });

  const robotsPath = join(liveSeoDir, "robots.txt");
  const llmsPath = join(dataDir, "llms.txt");
  const pastTime = new Date("2025-01-01T00:00:00.000Z");
  utimesSync(robotsPath, pastTime, pastTime);
  utimesSync(llmsPath, pastTime, pastTime);
  const robotsBefore = statSync(robotsPath);
  const llmsBefore = statSync(llmsPath);

  // Re-run with identical inventory: diff-write must leave unchanged files untouched (same inode & mtime)
  refreshLiveGeoFiles(dataDir, {
    siteUrl: "https://vpsld.com/",
    inventory,
    liveSeoDir,
    dataDir
  });
  const robotsAfter = statSync(robotsPath);
  const llmsAfter = statSync(llmsPath);
  assert.equal(robotsAfter.ino, robotsBefore.ino, "Unchanged robots.txt should keep same inode");
  assert.equal(robotsAfter.mtimeMs, robotsBefore.mtimeMs, "Unchanged robots.txt should skip rewrite");
  assert.equal(llmsAfter.ino, llmsBefore.ino, "Unchanged llms.txt should keep same inode");
  assert.equal(llmsAfter.mtimeMs, llmsBefore.mtimeMs, "Unchanged llms.txt should skip rewrite");

  // P2 #10: Identical content with permissive mode 0666 MUST NOT be skipped; permissions must be repaired to 0644
  chmodSync(robotsPath, 0o666);
  chmodSync(llmsPath, 0o666);
  refreshLiveGeoFiles(dataDir, {
    siteUrl: "https://vpsld.com/",
    inventory,
    liveSeoDir,
    dataDir
  });
  assert.equal(statSync(robotsPath).mode & 0o7777, 0o644, "Permissive 0666 robots.txt must be repaired to 0644");
  assert.equal(statSync(llmsPath).mode & 0o7777, 0o644, "Permissive 0666 llms.txt must be repaired to 0644");
});

test("R1 fixes (P0 #1, P1 #5, P1 #6, P1 #8, P2 #11): reconcile honors configured retention, preserves gz audit observations, blocks mid-path symlinks, validates v2 metadata, and preserves raw.reusedFromCache", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-opt-r1-pub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const v1Path = join(dataDir, "products.json");

  const retention24 = resolveSnapshotRetentionOptions({
    MONITOR_SNAPSHOT_RETAIN_HOURS: "24",
    MONITOR_MAX_SNAPSHOTS: "96"
  });
  assert.deepEqual(retention24, { retainHours: 24, maxSnapshots: 96 });

  const nowMs = Date.now();
  const t1 = new Date(nowMs - 8 * 3600_000).toISOString();
  const t2 = new Date(nowMs - 2 * 3600_000).toISOString();
  const t3 = new Date(nowMs - 1 * 3600_000).toISOString();

  const makePayload = (atIso, priceValue, extraRaw = {}) => ({
    schemaVersion: 1,
    generatedAt: atIso,
    publishedAt: atIso,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: atIso, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      makeSampleProduct({
        fetchedAt: atIso,
        observedAt: atIso,
        price: `$${priceValue}/月`,
        priceValue,
        raw: { pid: "1", ...extraRaw }
      })
    ]
  });

  const obsMap = new Map([["src-opt-plan-1", [{ at: t3, status: "available", priceValue: 12 }]]]);
  const pub1 = await publishBatch({ fullPayload: makePayload(t1, 10), dataDir, v1OutputPath: v1Path, expectedSourceIds: ["src-opt"], ...retention24, logger: silent });
  const pub2 = await publishBatch({ fullPayload: makePayload(t2, 11), dataDir, v1OutputPath: v1Path, expectedSourceIds: ["src-opt"], ...retention24, logger: silent });
  const pub3 = await publishBatch({
    fullPayload: makePayload(t3, 12, { reusedFromCache: true }),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-opt"],
    observationsByProduct: obsMap,
    ...retention24,
    logger: silent
  });

  // P0 #1: reconcilePublishedState with 24h/96 MUST retain the 8h-old snapshot!
  const recClean = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    ...retention24,
    logger: silent
  });
  assert.equal(recClean.action, "clean");
  assert.equal(existsSync(join(dataDir, "snapshots", pub1.snapshotId)), true, "8h snapshot must survive 24h reconcile GC");

  // P1 #5: Corrupt plain audit .json while fsync'd .json.gz stays intact -> reconcile repairs & preserves observations
  const auditJsonPath = join(dataDir, "snapshots", pub3.snapshotId, "audit/src-opt.json");
  writeFileSync(auditJsonPath, "{corrupt-plain-json");
  const recRepair = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    ...retention24,
    logger: silent
  });
  assert.equal(recRepair.action, "repaired");
  const repairedAudit = JSON.parse(readFileSync(auditJsonPath, "utf8"));
  assert.deepEqual(
    repairedAudit.records["src-opt-plan-1"].observations.map((o) => o.priceValue),
    [12],
    "Reconcile must preserve observations from fsync'd .json.gz sidecar"
  );
  assert.equal(existsSync(join(dataDir, "snapshots", pub1.snapshotId)), true, "8h snapshot must survive repaired reconcile GC under 24h config");

  // P1 #8: raw.reusedFromCache survives v1 -> v2 projection and v2 decode identically
  const v1Read = readInventorySnapshotFromDir(dataDir, { v1Path, preferV2: false });
  const v2Read = readInventorySnapshotFromDir(dataDir, { v1Path, preferV2: true });
  assert.equal(v1Read.payload.products[0].raw?.reusedFromCache, true);
  assert.equal(v2Read.source, "v2");
  assert.equal(v2Read.payload.products[0].raw?.reusedFromCache, true, "v2 decoded record must preserve raw.reusedFromCache");

  // P2 #11: Mismatched pointer metadata (v1Sha256 / generatedAt) falls back to v1 cleanly
  const latestPath = join(dataDir, "v2/latest.json");
  const validLatestRaw = readFileSync(latestPath, "utf8");
  const tamperedLatest = { ...JSON.parse(validLatestRaw), v1Sha256: "0".repeat(64) };
  writeFileSync(latestPath, JSON.stringify(tamperedLatest));
  const fallbackOnMismatch = readInventorySnapshotFromDir(dataDir, { v1Path });
  assert.equal(fallbackOnMismatch.source, "v1", "Mismatched pointer v1Sha256 must fall back to v1");
  writeFileSync(latestPath, validLatestRaw);

  // P1 #6: Intermediate symlink at snapshots/<id> MUST throw RESNODE_SYMLINK_FORBIDDEN (never traverse or swallow)
  const outsideDir = join(dir, "outside");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, "snapshot.json"), readFileSync(join(dataDir, "snapshots", pub3.snapshotId, "snapshot.json")));
  const snapDir = join(dataDir, "snapshots", pub3.snapshotId);
  rmSync(snapDir, { recursive: true, force: true });
  symlinkSync(outsideDir, snapDir);
  assert.throws(
    () => readInventorySnapshotFromDir(dataDir, { v1Path }),
    (err) => err?.code === "RESNODE_SYMLINK_FORBIDDEN",
    "Mid-path symlink in snapshots/<id> must fail closed with RESNODE_SYMLINK_FORBIDDEN"
  );
  rmSync(snapDir, { force: true });

  // Also test v1 symlink rejection
  const symV1 = join(dataDir, "products-sym.json");
  symlinkSync(v1Path, symV1);
  assert.throws(
    () => readInventorySnapshotFromDir(dataDir, { v1Path: symV1, preferV2: false }),
    (err) => err?.code === "RESNODE_SYMLINK_FORBIDDEN"
  );
});

test("R1 fixes (P1 #2, P1 #3, P1 #4, P1 #7, P2 #9): exact batch cache avoids resurrecting dropped plans or false restock, enforces FULL sync on publish, migrates legacy state, and fixes obs tie-breaking/dedupe", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-opt-r1-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbPath = join(dir, "collection.sqlite");
  const db = new CollectionState(dbPath);
  t.after(() => db.close());

  const src = { id: "src-tier", provider: "TierHost", pollIntervalMinutes: 60 };
  const t1 = "2026-12-01T10:00:00.000Z";
  const t2 = "2026-12-01T10:00:30.000Z"; // 30s later: plan B dropped!
  const t3 = "2026-12-01T10:20:00.000Z"; // 20m later: cache reuse cycle

  const planA = (at) => makeSampleProduct({ id: "tier-A", sourceId: "src-tier", fetchedAt: at, observedAt: at });
  const planB = (at) => makeSampleProduct({ id: "tier-B", sourceId: "src-tier", fetchedAt: at, observedAt: at, orderUrl: "https://opthost.example/cart.php?a=add&pid=2", raw: { pid: "2" } });

  // Batch 1 (t1): A & B both available
  const p1 = db.planSource(src, [planA(t1), planB(t1)], t1, t1);
  db.commitBatch([p1], { startedAt: t1, summary: { total: 2, available: 2 } });

  // Batch 2 (t2, 30s later): only A returned -> B becomes historical/unknown
  const p2 = db.planSource(src, [planA(t2)], t2, t2);
  assert.equal(p2.records.find((r) => r.id === "tier-B")?.status, "unknown");
  db.commitBatch([p2], {
    startedAt: t2,
    summary: { total: 2, available: 1, unknown: 1 },
    publishMeta: { snapshotId: "snap_test_1", v1Sha256: "a".repeat(64) }
  });
  // P1 #4: After publishMeta commitBatch, synchronous is restored to NORMAL (1)
  assert.equal(db.db.prepare("PRAGMA synchronous").get().synchronous, 1);

  // P1 #3: Cache reuse at t3 MUST ONLY reuse A (exact lastSuccessAt batch), NEVER resurrect B as available,
  // and planSource(reusedFromCache: true) MUST retain B as historical/unknown via 7d projection!
  const reusable = db.reusableProductsForSource(src, t3);
  assert.ok(reusable);
  assert.deepEqual(reusable.records.map((r) => r.id), ["tier-A"], "Dropped plan B must NOT be resurrected from 30s-prior batch");
  const p3 = db.planSource(src, reusable.records, t3, t3, { reusedFromCache: true });
  const recA = p3.records.find((r) => r.id === "tier-A");
  const recB = p3.records.find((r) => r.id === "tier-B");
  assert.equal(recA?.status, "available");
  assert.equal(recA?.raw?.reusedFromCache, true);
  assert.equal(recB?.status, "unknown", "Absent 7d plan B must be preserved as historical/unknown on cached cycle");
  assert.equal(recB?.verification?.state, "historical");

  // P1 #3b: Source with ONLY unverified products must NOT skip network via cache
  const unvSrc = { id: "src-unv", provider: "UnvHost", pollIntervalMinutes: 60 };
  const unvRow = makeSampleProduct({ id: "unv-1", sourceId: "src-unv", status: "unknown", statusLabel: "未知", fetchedAt: t2, observedAt: t2 });
  const pUnv = db.planSource(unvSrc, [unvRow], t2, t2);
  db.commitBatch([pUnv], { startedAt: t2, summary: { total: 1, unknown: 1 } });
  assert.equal(db.reusableProductsForSource(unvSrc, t3), null, "Unverified-only source must never skip network crawl");

  // P2 #9: Tie-breaking order (same timestamp -> newest insertion first) and whitespace-insensitive dedupe
  const tieAt = "2026-12-01T12:00:00.000Z";
  const earlierAt = "2026-12-01T11:00:00.000Z";
  db.db.prepare("INSERT INTO observations (product_id, at, record, source_id) VALUES (?, ?, ?, ?)").run("tier-A", tieAt, JSON.stringify({ status: "available", priceValue: 20 }), "src-tier");
  db.db.prepare("INSERT INTO observations (product_id, at, record, source_id) VALUES (?, ?, ?, ?)").run("tier-A", tieAt, JSON.stringify({ status: "available", priceValue: 30 }), "src-tier");
  db.db.prepare("INSERT INTO observations (product_id, at, record, source_id) VALUES (?, ?, ?, ?)").run("tier-A", tieAt, JSON.stringify({ status: "available", priceValue: 40 }), "src-tier");
  const tiePreview = db.previewRecentObservationsByProduct([], 2).get("tier-A");
  assert.deepEqual(
    tiePreview.map((o) => o.priceValue),
    [40, 30],
    "Same-timestamp observations must keep newest insertions first ([40, 30])"
  );

  // Whitespace-equivalent duplicate JSON rows must deduplicate BEFORE slicing to limit=2
  const wsAt = "2026-12-01T13:00:00.000Z";
  db.db.prepare("DELETE FROM observations WHERE product_id=?").run("tier-A");
  db.db.prepare("INSERT INTO observations (product_id, at, record, source_id) VALUES (?, ?, ?, ?)").run("tier-A", earlierAt, '{"status":"available","priceValue":1}', "src-tier");
  db.db.prepare("INSERT INTO observations (product_id, at, record, source_id) VALUES (?, ?, ?, ?)").run("tier-A", wsAt, '{"status":"available","priceValue":2}', "src-tier");
  db.db.prepare("INSERT INTO observations (product_id, at, record, source_id) VALUES (?, ?, ?, ?)").run("tier-A", wsAt, '{ "status" : "available" , "priceValue" : 2 }', "src-tier");
  const wsPreview = db.previewRecentObservationsByProduct([], 2).get("tier-A");
  assert.deepEqual(
    wsPreview.map((o) => o.priceValue),
    [2, 1],
    "Whitespace-equivalent observation JSON must dedupe before top-K truncation ([2, 1])"
  );

  // P1 #7: Legacy state migration copies missing dedupe files without overwriting target files
  const legacyDir = join(dir, "legacy-state");
  const targetDir = join(dir, "isolated-state");
  mkdirSync(legacyDir, { recursive: true });
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(join(legacyDir, "tg-pushed-events.json"), '{"pushed":["ev1"]}\n');
  writeFileSync(join(legacyDir, "indexnow-last-day.txt"), "2026-12-01\n");
  writeFileSync(join(targetDir, "indexnow-last-day.txt"), "2026-12-02\n");
  const mig = migrateLegacyStateFilesIfNeeded(legacyDir, targetDir);
  assert.deepEqual(mig.migrated, ["tg-pushed-events.json"]);
  assert.equal(readFileSync(join(targetDir, "tg-pushed-events.json"), "utf8"), '{"pushed":["ev1"]}\n');
  assert.equal(readFileSync(join(targetDir, "indexnow-last-day.txt"), "utf8"), "2026-12-02\n", "Existing target file must not be overwritten");

  // P1 #2: Concurrent baseline change invalidates stale pre-lock cache and prevents false restock!
  const raceDir = join(dir, "race-cache");
  mkdirSync(join(raceDir, "monitor"), { recursive: true });
  mkdirSync(join(raceDir, "data"), { recursive: true });
  const raceDbPath = join(raceDir, "state/collection.sqlite");
  const raceSources = [
    {
      id: "src-race",
      providerId: "racehost",
      provider: "RaceHost",
      category: "vps",
      adapter: "whmcs_group",
      url: "https://racehost.example/store",
      pollIntervalMinutes: 60
    },
    {
      id: "src-slow",
      providerId: "slowhost",
      provider: "SlowHost",
      category: "vps",
      adapter: "whmcs_group",
      url: "https://slowhost.example/store"
    }
  ];
  writeFileSync(join(raceDir, "monitor/sources.json"), JSON.stringify(raceSources));

  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  let raceStockHtml = '<div id="products"><div class="card"><h4>Race Plan</h4><span class="price-cls">$15/mo</span><a href="/cart.php?a=add&pid=9">Order Now</a></div></div>';
  globalThis.fetch = async (url) => {
    if (String(url).includes("racehost.example")) {
      return new Response(raceStockHtml, { status: 200 });
    }
    return new Response(
      '<div id="products"><div class="card"><h4>Slow Plan</h4><span class="price-cls">$10/mo</span><a href="/cart.php?a=add&pid=1">Order Now</a></div></div>',
      { status: 200 }
    );
  };

  // Seed run 1: src-race is available
  await runCollection({
    cwd: raceDir,
    env: { MONITOR_STATE_DB: raceDbPath, MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "2" },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });

  // Now simulate Codex's exact race:
  // Worker A (forced crawl, earlier generatedAt) starts first and pauses mid-crawl;
  // Worker B (cached crawl, strictly newer generatedAt) starts 30ms later, caches `available` before lock, and pauses;
  // Worker A finishes first and commits `unavailable` to BOTH products.json and SQLite;
  // Worker B resumes with strictly newer generatedAt -> enters rebuildOnBaselineChange inside publish lock!
  raceStockHtml = '<div id="products"><div class="card"><h4>Race Plan</h4><span class="price-cls">$15/mo</span><span>Out of Stock</span></div></div>';
  let releaseWorkerA;
  let releaseWorkerB;
  let workerAAtBarrier;
  let workerBAtBarrier;
  const workerABarrierReady = new Promise((r) => { workerAAtBarrier = r; });
  const workerBBarrierReady = new Promise((r) => { workerBAtBarrier = r; });
  const workerAGate = new Promise((r) => { releaseWorkerA = r; });
  const workerBGate = new Promise((r) => { releaseWorkerB = r; });
  let slowCallNum = 0;

  globalThis.fetch = async (url) => {
    if (String(url).includes("racehost.example")) {
      return new Response(raceStockHtml, { status: 200 });
    }
    slowCallNum += 1;
    const callIdx = slowCallNum;
    if (callIdx === 1) {
      workerAAtBarrier();
      await workerAGate;
    } else if (callIdx === 2) {
      workerBAtBarrier();
      await workerBGate;
    }
    return new Response(
      '<div id="products"><div class="card"><h4>Slow Plan</h4><span class="price-cls">$10/mo</span><a href="/cart.php?a=add&pid=1">Order Now</a></div></div>',
      { status: 200 }
    );
  };

  // Start Worker A (earlier generatedAt, forced live crawl -> will commit unavailable)
  const workerAPromise = runCollection({
    cwd: raceDir,
    env: {
      MONITOR_STATE_DB: raceDbPath,
      MONITOR_IGNORE_POLL_INTERVAL: "1",
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "2"
    },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  await workerABarrierReady;
  await new Promise((r) => setTimeout(r, 30));

  // Start Worker B (strictly newer generatedAt, uses pollIntervalMinutes cache -> pre-lock sees `available`)
  const workerBPromise = runCollection({
    cwd: raceDir,
    env: {
      MONITOR_STATE_DB: raceDbPath,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "2"
    },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  await workerBBarrierReady;

  // Let Worker A commit `unavailable` first
  releaseWorkerA();
  await workerAPromise;

  // Now release Worker B -> hits rebuildOnBaselineChange inside publish lock!
  releaseWorkerB();
  const workerBRes = await workerBPromise;
  const raceProd = workerBRes.products.find((p) => p.sourceId === "src-race");
  assert.equal(raceProd?.status, "unavailable", "Rebuilt cached batch must re-read latest committed unavailable status inside lock");
  assert.equal(
    (workerBRes.events || []).some((ev) => ev.type === "restock" && ev.productId === raceProd?.id),
    false,
    "Stale pre-lock cache must NEVER emit a false restock event"
  );
  const finalPublished = JSON.parse(readFileSync(join(raceDir, "data/products.json"), "utf8"));
  const finalRaceProd = finalPublished.products.find((p) => p.sourceId === "src-race");
  assert.equal(finalRaceProd?.status, "unavailable", "Published inventory must remain unavailable");
  assert.equal(
    (finalPublished.events || []).some((ev) => ev.type === "restock" && ev.productId === finalRaceProd?.id),
    false,
    "Published inventory must contain zero false restock events"
  );
});

test("R2 fixes (P0 #1, P1 #1-#6, P2 #2): subset daemon zero state write, DB-less baseline alignment, same-ms batch membership, external v1 symlink containment, atomic migration failure gating, inside-tx FULL sync & audit gz fsync proof, and 5x-indent refill", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-opt-r2-"));
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) P1 #6: Verify PRAGMA synchronous=2 INSIDE publishMeta transaction, and audit .json.gz receives fsyncSync
  const syncDb = new CollectionState(join(dir, "sync-probe.sqlite"));
  t.after(() => syncDb.close());
  const syncSrc = { id: "src-sync", provider: "SyncHost", pollIntervalMinutes: 60 };
  const tSync = "2026-12-01T14:00:00.000Z";
  const syncPlan = syncDb.planSource(syncSrc, [makeSampleProduct({ id: "sync-1", sourceId: "src-sync", fetchedAt: tSync, observedAt: tSync })], tSync, tSync);
  let insideSyncMode = null;
  syncDb.commitBatch([syncPlan], {
    startedAt: tSync,
    summary: { total: 1, available: 1 },
    publishMeta: { snapshotId: "snap_sync_1", v1Sha256: "b".repeat(64) },
    onInsideTransaction: (rawDb) => {
      insideSyncMode = rawDb.prepare("PRAGMA synchronous").get().synchronous;
    }
  });
  assert.equal(insideSyncMode, 2, "PRAGMA synchronous MUST be FULL (2) inside publishMeta commitBatch transaction");
  assert.equal(syncDb.db.prepare("PRAGMA synchronous").get().synchronous, 1, "PRAGMA synchronous must restore to NORMAL (1) after publishMeta commitBatch");

  const pubDir = join(dir, "pub-fsync/data");
  mkdirSync(pubDir, { recursive: true });
  // P1 #6: Intercept actual kernel fs.openSync + fs.fsyncSync calls to verify real FD-level durability
  const fdToPath = new Map();
  const syncedFiles = [];
  const origOpenSync = fs.openSync;
  const origFsyncSync = fs.fsyncSync;
  const origCloseSync = fs.closeSync;
  const openMock = t.mock.method(fs, "openSync", (p, ...rest) => {
    const fd = origOpenSync.call(fs, p, ...rest);
    fdToPath.set(fd, String(p));
    return fd;
  });
  const fsyncMock = t.mock.method(fs, "fsyncSync", (fd) => {
    if (fdToPath.has(fd)) syncedFiles.push(fdToPath.get(fd));
    return origFsyncSync.call(fs, fd);
  });
  const closeMock = t.mock.method(fs, "closeSync", (fd) => {
    fdToPath.delete(fd);
    return origCloseSync.call(fs, fd);
  });
  try {
    await publishBatch({
      fullPayload: {
        schemaVersion: 1,
        generatedAt: tSync,
        publishedAt: tSync,
        sourceCount: 1,
        summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
        eventTracking: { startedAt: tSync, retentionDays: 7, limit: 300 },
        events: [],
        products: [makeSampleProduct({ id: "sync-1", sourceId: "src-sync", fetchedAt: tSync, observedAt: tSync })]
      },
      dataDir: pubDir,
      v1OutputPath: join(pubDir, "products.json"),
      expectedSourceIds: ["src-sync"],
      logger: silent
    });
  } finally {
    openMock.mock.restore();
    fsyncMock.mock.restore();
    closeMock.mock.restore();
  }
  assert.ok(syncedFiles.some((p) => p.endsWith("snapshot.json")), "snapshot.json FD must receive real fsyncSync");
  assert.ok(syncedFiles.some((p) => p.endsWith("snapshot.json.gz")), "snapshot.json.gz FD must receive real fsyncSync");
  assert.ok(syncedFiles.some((p) => p.endsWith("audit/src-sync.json.gz")), "audit .json.gz FD must receive real fsyncSync");
  assert.equal(syncedFiles.some((p) => p.endsWith("audit/src-sync.json")), false, "plain audit .json skips redundant fsyncSync");

  // 2) P1 #2: Same-millisecond overlapping batches (A+B then A) NEVER resurrect dropped B
  const msDb = new CollectionState(join(dir, "same-ms.sqlite"));
  t.after(() => msDb.close());
  const msSrc = { id: "src-ms", provider: "MsHost", pollIntervalMinutes: 60 };
  const sameMs = "2026-12-01T15:00:00.123Z";
  const rowA = makeSampleProduct({ id: "ms-A", sourceId: "src-ms", fetchedAt: sameMs, observedAt: sameMs });
  const rowB = makeSampleProduct({ id: "ms-B", sourceId: "src-ms", fetchedAt: sameMs, observedAt: sameMs, orderUrl: "https://opthost.example/cart.php?a=add&pid=2", raw: { pid: "2" } });
  msDb.commitBatch([msDb.planSource(msSrc, [rowA, rowB], sameMs, sameMs)], { startedAt: sameMs, summary: { total: 2, available: 2 } });
  msDb.commitBatch([msDb.planSource(msSrc, [rowA], sameMs, sameMs)], { startedAt: sameMs, summary: { total: 2, available: 1, unknown: 1 } });
  const msReuse = msDb.reusableProductsForSource(msSrc, "2026-12-01T15:20:00.000Z");
  assert.ok(msReuse);
  assert.deepEqual(msReuse.records.map((r) => r.id), ["ms-A"], "Same-millisecond batch membership must exclude dropped ms-B");
  assert.equal(msDb.sourceHealth().some((h) => Object.hasOwn(h, "_lastSuccessProductIds")), false, "Internal membership array must not leak into public sourceHealth");

  // 3) P2 #2: 10 distinct timestamps x 5 JSON indentation variants (50 rows > 4x window) -> both readers still return all 10!
  const indentDb = new CollectionState(join(dir, "indent-refill.sqlite"));
  t.after(() => indentDb.close());
  const indentSrc = { id: "src-ind", provider: "IndHost" };
  const baseTs = Date.parse("2026-12-01T16:00:00.000Z");
  const initAt = new Date(baseTs).toISOString();
  indentDb.commitBatch(
    [indentDb.planSource(indentSrc, [makeSampleProduct({ id: "ind-1", sourceId: "src-ind", fetchedAt: initAt, observedAt: initAt })], initAt, initAt)],
    { startedAt: initAt, summary: { total: 1, available: 1 } }
  );
  indentDb.db.prepare("DELETE FROM observations WHERE product_id=?").run("ind-1");
  for (let i = 1; i <= 10; i += 1) {
    const at = new Date(baseTs + i * 60_000).toISOString();
    const obj = { status: "available", priceValue: i };
    const variants = [
      JSON.stringify(obj),
      JSON.stringify(obj, null, 1),
      JSON.stringify(obj, null, 2),
      JSON.stringify(obj, null, 3),
      JSON.stringify(obj, null, 4)
    ];
    for (const v of variants) {
      indentDb.db.prepare("INSERT INTO observations (product_id, at, record, source_id) VALUES (?, ?, ?, ?)").run("ind-1", at, v, "src-ind");
    }
  }
  const expectedPrices = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
  assert.deepEqual(
    indentDb.recentObservationsByProduct(10).get("ind-1").map((o) => o.priceValue),
    expectedPrices,
    "recentObservationsByProduct must refill beyond 4x window when duplicate whitespace variants exist"
  );
  assert.deepEqual(
    indentDb.previewRecentObservationsByProduct([], 10).get("ind-1").map((o) => o.priceValue),
    expectedPrices,
    "previewRecentObservationsByProduct must refill beyond 4x window when duplicate whitespace variants exist"
  );

  // 4) P1 #3 + P2 #3: External v1Path without trustedV1Root fails closed EVEN WHILE v2 IS ACTIVE (preferV2: true),
  // and parent-dir symlink under trustedV1Root fails closed immediately
  const extRoot = join(dir, "ext-root");
  const realExtSub = join(extRoot, "real-sub");
  const symExtSub = join(extRoot, "sym-sub");
  mkdirSync(realExtSub, { recursive: true });
  writeFileSync(join(realExtSub, "products.json"), readFileSync(join(pubDir, "products.json")));
  symlinkSync(realExtSub, symExtSub);
  assert.throws(
    () => readInventorySnapshotFromDir(pubDir, { v1Path: join(realExtSub, "products.json") }),
    (err) => err?.code === "RESNODE_SYMLINK_FORBIDDEN",
    "External v1Path without trustedV1Root must fail closed immediately even when v2 is healthy"
  );
  assert.throws(
    () => readInventorySnapshotFromDir(pubDir, { v1Path: join(symExtSub, "products.json"), preferV2: true, trustedV1Root: extRoot }),
    (err) => err?.code === "RESNODE_SYMLINK_FORBIDDEN",
    "External v1Path traversing a symlinked parent dir under trustedV1Root must fail closed even when v2 is healthy"
  );
  const trustedRead = readInventorySnapshotFromDir(pubDir, {
    v1Path: join(realExtSub, "products.json"),
    preferV2: false,
    trustedV1Root: extRoot
  });
  assert.equal(trustedRead.source, "v1");

  // 5) P1 #1 (Concurrent DB-less race on IDENTICAL SKU pid=3):
  // Worker A (NO MONITOR_STATE_DB) starts first and pauses; Worker B (DB-backed, cached `available`) starts 30ms later and pauses;
  // Worker A commits `unavailable` for pid=3 (SQLite still holds `available`);
  // Worker B enters rebuildOnBaselineChange inside publish lock -> lock-side SHA check MUST abort Worker B so disk stays unavailable with 0 restock!
  const lagDir = join(dir, "dbless-lag");
  mkdirSync(join(lagDir, "monitor"), { recursive: true });
  mkdirSync(join(lagDir, "data"), { recursive: true });
  const lagDbPath = join(lagDir, "state/collection.sqlite");
  writeFileSync(
    join(lagDir, "monitor/sources.json"),
    JSON.stringify([
      {
        id: "src-lag",
        providerId: "laghost",
        provider: "LagHost",
        category: "vps",
        adapter: "whmcs_group",
        url: "https://laghost.example/store",
        pollIntervalMinutes: 60
      },
      {
        id: "src-lag-slow",
        providerId: "lagslow",
        provider: "LagSlow",
        category: "vps",
        adapter: "whmcs_group",
        url: "https://lagslow.example/store"
      }
    ])
  );
  const availHtmlPid3 =
    '<div id="products"><div class="card"><h4>Lag Plan</h4><span class="price-cls">$15/mo</span><a href="/cart.php?a=add&pid=3">Order Now</a></div></div>';
  const soldOutHtmlPid3 =
    '<div id="products"><div class="card"><h4>Lag Plan</h4><span class="price-cls">$15/mo</span><a href="/cart.php?a=add&pid=3" class="disabled">Out of Stock</a><span>Out of Stock</span></div></div>';
  const slowHtml =
    '<div id="products"><div class="card"><h4>Slow Plan</h4><span class="price-cls">$10/mo</span><a href="/cart.php?a=add&pid=9">Order Now</a></div></div>';
  globalThis.fetch = async (url) =>
    new Response(String(url).includes("laghost.example") ? availHtmlPid3 : slowHtml, { status: 200 });
  const seedLag = await runCollection({
    cwd: lagDir,
    env: { MONITOR_STATE_DB: lagDbPath, MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "2" },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  const lagSkuId = seedLag.products.find((p) => p.sourceId === "src-lag")?.id;
  assert.equal(lagSkuId, "src-lag-pid-3");

  let releaseDbLessA;
  let releaseDbB;
  let dbLessAAtBarrier;
  let dbBAtBarrier;
  const dbLessAReady = new Promise((r) => { dbLessAAtBarrier = r; });
  const dbBReady = new Promise((r) => { dbBAtBarrier = r; });
  const dbLessAGate = new Promise((r) => { releaseDbLessA = r; });
  const dbBGate = new Promise((r) => { releaseDbB = r; });
  let lagSlowCalls = 0;

  globalThis.fetch = async (url) => {
    if (String(url).includes("laghost.example")) {
      return new Response(soldOutHtmlPid3, { status: 200 });
    }
    lagSlowCalls += 1;
    const idx = lagSlowCalls;
    if (idx === 1) {
      dbLessAAtBarrier();
      await dbLessAGate;
    } else if (idx === 2) {
      dbBAtBarrier();
      await dbBGate;
    }
    return new Response(slowHtml, { status: 200 });
  };

  // Worker A: DB-less run commits `unavailable` for exact same SKU `src-lag-pid-3`
  const dbLessWorkerA = runCollection({
    cwd: lagDir,
    env: { MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "2" },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  await dbLessAReady;
  await new Promise((r) => setTimeout(r, 30));

  // Worker B: DB-backed run starts 30ms later (strictly newer generatedAt), hits pre-lock cache (`available`)
  const dbWorkerB = runCollection({
    cwd: lagDir,
    env: { MONITOR_STATE_DB: lagDbPath, MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "2" },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  await dbBReady;

  releaseDbLessA();
  const resA = await dbLessWorkerA;
  assert.equal(resA.products.find((p) => p.id === lagSkuId)?.status, "unavailable");

  // Release Worker B -> enters rebuildOnBaselineChange inside publish lock -> MUST abort on SHA lag!
  releaseDbB();
  await assert.rejects(
    () => dbWorkerB,
    /SQLite state lags committed v1 baseline/i,
    "Lock-side SHA alignment check must abort cached batch when DB-less worker advanced v1 baseline"
  );
  const lagDiskAfter = JSON.parse(readFileSync(join(lagDir, "data/products.json"), "utf8"));
  assert.equal(
    lagDiskAfter.products.find((p) => p.id === lagSkuId)?.status,
    "unavailable",
    "On-disk products.json must remain unavailable for exact same SKU after aborted cached batch"
  );
  assert.equal(
    (lagDiskAfter.events || []).some((e) => e.type === "restock" && e.productId === lagSkuId),
    false,
    "On-disk products.json must contain ZERO false restock events"
  );

  // 6) P0 #1 + P1 #4 + P1 #5: Subset daemon writes ZERO files to prod MONITOR_STATE_DIR,
  // default systemd service matches default ops stateDir, and migration failure gates notifications without leaving empty files!
  const serviceText = readFileSync(new URL("../../../deploy/vps/resnode-radar.service", import.meta.url), "utf8");
  assert.equal(
    /Environment=MONITOR_STATE_DIR=/m.test(serviceText),
    false,
    "resnode-radar.service must not unilaterally override MONITOR_STATE_DIR away from direct ops scripts"
  );

  const subCwd = join(dir, "subset-daemon");
  const subData = join(subCwd, "data");
  const prodStateDir = join(dir, "prod-state-dir");
  mkdirSync(join(subData, "state"), { recursive: true });
  mkdirSync(prodStateDir, { recursive: true });
  writeFileSync(join(subData, "state/tg-pushed-events.json"), '{"pushed":["subset-leak"]}\n');
  const altOut = join(dir, "subset-out/products.json");
  mkdirSync(join(dir, "subset-out"), { recursive: true });
  const validFixture = {
    schemaVersion: 1,
    generatedAt: tSync,
    publishedAt: tSync,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: tSync, retentionDays: 7, limit: 300 },
    events: [],
    products: [makeSampleProduct({ id: "sub-1", sourceId: "src-sync", fetchedAt: tSync, observedAt: tSync })]
  };
  writeFileSync(join(subData, "fx.json"), JSON.stringify({ base: "CNY", date: "2026-12-01", fetchedAt: new Date().toISOString(), rates: { USD: 7.2 } }));
  const daemonHandle = await startMonitorDaemon(
    { once: true, forceInitial: true },
    {
      cwd: subCwd,
      dataDir: subData,
      env: {
        MONITOR_ONLY: "src-sync",
        MONITOR_OUTPUT: altOut,
        MONITOR_STATE_DIR: prodStateDir,
        TG_BOT_TOKEN: "dummy-token",
        TG_CHANNEL_ID: "@dummy",
        INDEXNOW_KEY: "dummykey1234"
      },
      logger: silent,
      runScript: async () => {
        writeFileSync(altOut, JSON.stringify(validFixture));
        return { stdout: "", stderr: "" };
      },
      broadcastEvents: async () => {
        throw new Error("Subset run must never call broadcastEvents");
      },
      pushIndexNow: async () => {
        throw new Error("Subset run must never call pushIndexNow");
      }
    }
  );
  await daemonHandle.stop();
  assert.equal(
    existsSync(join(prodStateDir, "tg-pushed-events.json")),
    false,
    "Non-production subset daemon must NEVER migrate or write to production MONITOR_STATE_DIR"
  );

  // Migration failure leaves ZERO empty files in target dir AND skips notifications for that cycle
  const failCwd = join(dir, "mig-fail-daemon");
  const failData = join(failCwd, "data");
  const roStateDir = join(dir, "ro-state-dir");
  mkdirSync(join(failData, "state"), { recursive: true });
  mkdirSync(roStateDir, { recursive: true });
  writeFileSync(join(failData, "state/tg-pushed-events.json"), '{"pushed":["existing"]}\n');
  writeFileSync(join(failData, "fx.json"), JSON.stringify({ base: "CNY", date: "2026-12-01", fetchedAt: new Date().toISOString(), rates: { USD: 7.2 } }));
  chmodSync(roStateDir, 0o555);
  let notifyCalled = false;
  let indexNowCalled = false;
  try {
    const failDaemon = await startMonitorDaemon(
      { once: true, forceInitial: true },
      {
        cwd: failCwd,
        dataDir: failData,
        env: {
          MONITOR_STATE_DIR: roStateDir,
          TG_BOT_TOKEN: "dummy-token",
          TG_CHANNEL_ID: "@dummy",
          INDEXNOW_KEY: "dummykey1234"
        },
        logger: silent,
        reconcilePublished: async () => null,
        refreshGeo: () => null,
        runScript: async () => {
          writeFileSync(join(failData, "products.json"), JSON.stringify(validFixture));
          return { stdout: "", stderr: "" };
        },
        broadcastEvents: async () => {
          notifyCalled = true;
        },
        pushIndexNow: async () => {
          indexNowCalled = true;
        }
      }
    );
    await failDaemon.stop();
  } finally {
    chmodSync(roStateDir, 0o755);
  }
  assert.equal(existsSync(join(roStateDir, "tg-pushed-events.json")), false, "Failed migration must not leave a 0-byte target file");
  assert.equal(notifyCalled, false, "Daemon must skip Telegram notifications when state migration fails");
  assert.equal(indexNowCalled, false, "Daemon must skip IndexNow ping when state migration fails");

  // P1 #5b: Unreadable legacy state dir (lstat=EACCES) MUST propagate and gate daemon notifications
  const eaccesCwd = join(dir, "eacces-daemon");
  const eaccesData = join(eaccesCwd, "data");
  const eaccesTarget = join(dir, "eacces-target-state");
  mkdirSync(join(eaccesData, "state"), { recursive: true });
  mkdirSync(eaccesTarget, { recursive: true });
  writeFileSync(join(eaccesData, "state/tg-pushed-events.json"), '{"pushed":["secret"]}\n');
  writeFileSync(join(eaccesData, "fx.json"), JSON.stringify({ base: "CNY", date: "2026-12-01", fetchedAt: new Date().toISOString(), rates: { USD: 7.2 } }));
  chmodSync(join(eaccesData, "state"), 0o000);
  let eaccesNotify = false;
  let eaccesIndexNow = false;
  try {
    const eaccesDaemon = await startMonitorDaemon(
      { once: true, forceInitial: true },
      {
        cwd: eaccesCwd,
        dataDir: eaccesData,
        env: {
          MONITOR_STATE_DIR: eaccesTarget,
          TG_BOT_TOKEN: "dummy-token",
          TG_CHANNEL_ID: "@dummy",
          INDEXNOW_KEY: "dummykey1234"
        },
        logger: silent,
        reconcilePublished: async () => null,
        refreshGeo: () => null,
        runScript: async () => {
          writeFileSync(join(eaccesData, "products.json"), JSON.stringify(validFixture));
          return { stdout: "", stderr: "" };
        },
        broadcastEvents: async () => { eaccesNotify = true; },
        pushIndexNow: async () => { eaccesIndexNow = true; }
      }
    );
    await eaccesDaemon.stop();
  } finally {
    chmodSync(join(eaccesData, "state"), 0o755);
  }
  assert.equal(eaccesNotify, false, "Daemon must gate Telegram when legacy state dir hits EACCES");
  assert.equal(eaccesIndexNow, false, "Daemon must gate IndexNow when legacy state dir hits EACCES");

  // P1 #5c: Mid-write failure (simulated ENOSPC after temp file creation) leaves ZERO target file and succeeds on retry
  const enospcSrc = join(dir, "enospc-src");
  const enospcDst = join(dir, "enospc-dst");
  mkdirSync(enospcSrc, { recursive: true });
  mkdirSync(enospcDst, { recursive: true });
  writeFileSync(join(enospcSrc, "tg-pushed-events.json"), '{"pushed":["ok-1"]}\n');
  const writeMock = t.mock.method(fs, "writeSync", () => {
    const err = new Error("No space left on device");
    err.code = "ENOSPC";
    throw err;
  });
  try {
    assert.throws(() => migrateLegacyStateFilesIfNeeded(enospcSrc, enospcDst), (e) => e?.code === "ENOSPC");
  } finally {
    writeMock.mock.restore();
  }
  assert.equal(existsSync(join(enospcDst, "tg-pushed-events.json")), false, "Mid-write ENOSPC must leave ZERO empty target file");
  const retryMig = migrateLegacyStateFilesIfNeeded(enospcSrc, enospcDst);
  assert.deepEqual(retryMig.migrated, ["tg-pushed-events.json"]);
  assert.equal(readFileSync(join(enospcDst, "tg-pushed-events.json"), "utf8"), '{"pushed":["ok-1"]}\n');

  // P1 #4 + P2 (clock-independent Beijing noon + external /data/community QR + external malformed affiliate overrides):
  // Real startMonitorDaemon + runCommunityOpsMaintenance using ONLY the same MONITOR_DATA_DIR
  const sharedOpsRoot = join(dir, "shared-ops-root");
  const customDataDir = join(dir, "external-data-dir");
  const customCommunityDir = join(customDataDir, "community");
  const testQrDir = join(sharedOpsRoot, "apps/web/public/community");
  mkdirSync(join(sharedOpsRoot, "data"), { recursive: true });
  mkdirSync(testQrDir, { recursive: true });
  mkdirSync(customCommunityDir, { recursive: true });

  // Pin broadcast clock to Beijing noon (UTC 04:00 on the current Beijing day) so this test NEVER flakes
  // during Beijing 00:00-07:59, while QR expiry uses a wide future window around both Date.now() and testNowMs.
  const currentBjDay = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const testNowMs = Date.parse(`${currentBjDay}T04:00:00.000Z`);
  const qrExportedIso = new Date(Math.min(Date.now(), testNowMs) - 3600_000).toISOString();
  const qrExpiresIso = new Date(Math.max(Date.now(), testNowMs) + 5 * 86_400_000).toISOString();
  const repoQrRoot = join(process.cwd(), "apps/web/public/community");

  // Place external active.png + manifest + config pointing to /data/community/active.png under MONITOR_DATA_DIR
  const activePngBytes = readFileSync(join(repoQrRoot, "wechat-group-1.png"));
  writeFileSync(join(customCommunityDir, "active.png"), activePngBytes);
  writeFileSync(
    join(customCommunityDir, "wechat-qr-meta.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        exportedAt: qrExportedIso,
        expiresAt: qrExpiresIso,
        groups: {
          "1": {
            file: "active.png",
            groupName: "VPS雷达交流1群",
            sha256: createHash("sha256").update(activePngBytes).digest("hex"),
            exportedAt: qrExportedIso,
            expiresAt: qrExpiresIso
          }
        }
      },
      null,
      2
    )
  );
  writeFileSync(
    join(customCommunityDir, "config.json"),
    JSON.stringify(
      {
        wechatQrUrl: "/data/community/active.png",
        wechatGroupCount: 1,
        wechatGroupQrUrls: ["/data/community/active.png"]
      },
      null,
      2
    )
  );

  const freshNowIso = new Date(testNowMs).toISOString();
  const sharedPayload = {
    ...validFixture,
    generatedAt: freshNowIso,
    publishedAt: freshNowIso,
    products: [makeSampleProduct({ id: "ops-1", sourceId: "catalog-dmit", provider: "DMIT", providerId: "dmit", fetchedAt: freshNowIso, observedAt: freshNowIso })]
  };
  const sharedProductsPath = join(customDataDir, "products.json");
  writeFileSync(
    join(customDataDir, "fx.json"),
    JSON.stringify({ base: "CNY", date: freshNowIso.slice(0, 10), fetchedAt: new Date().toISOString(), rates: { USD: 7.2 } })
  );
  let tgMockSends = 0;
  const mockTgFetch = async () => {
    tgMockSends += 1;
    return new Response(JSON.stringify({ ok: true, result: { message_id: tgMockSends } }), { status: 200 });
  };
  const sharedEnv = {
    MONITOR_DATA_DIR: customDataDir,
    TG_BOT_TOKEN: "123:test",
    TG_CHANNEL_ID: "@vpsld_test",
    TG_PUBLIC_DAILY_DIGEST: "1"
  };

  // Step 1: Run real startMonitorDaemon({ once: true }) with external MONITOR_DATA_DIR/community/active.png -> sends daily digest #1
  const sharedDaemon = await startMonitorDaemon(
    { once: true, forceInitial: true },
    {
      cwd: sharedOpsRoot,
      env: sharedEnv,
      logger: silent,
      reconcilePublished: async () => null,
      refreshGeo: () => null,
      runScript: async () => {
        writeFileSync(sharedProductsPath, JSON.stringify(sharedPayload));
        return { stdout: "", stderr: "" };
      },
      broadcastEvents: (pl, opts) =>
        broadcastSnapshotEvents(pl, { ...opts, nowMs: testNowMs, fetchImpl: mockTgFetch })
    }
  );
  await sharedDaemon.stop();
  assert.equal(tgMockSends, 1, "First public daily digest via real daemon with external /data/community/active.png should send once");

  // Step 2: Run community-ops-maintain with ONLY rootDir + env: { MONITOR_DATA_DIR } -> resolves external active.png & shared dedupe state!
  const opsRes = await runCommunityOpsMaintenance({
    rootDir: sharedOpsRoot,
    pushTgDigest: true,
    forcePublicDigest: false,
    botToken: "123:test",
    channelId: "@vpsld_test",
    env: sharedEnv,
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: mockTgFetch
  });
  assert.deepEqual(opsRes.errors, [], "community-ops-maintain preflight must resolve external /data/community/active.png with zero errors");
  assert.equal(opsRes.broadcastSkippedReason, null);
  assert.equal(opsRes.telegramResult?.publicDigestSent, false, "community-ops-maintain must share MONITOR_DATA_DIR dedupe state with daemon");
  assert.equal(
    opsRes.telegramResult?.stateFilePath,
    join(resolveDaemonStateDir(sharedOpsRoot, customDataDir, sharedEnv), "tg-pushed-events.json")
  );
  assert.equal(tgMockSends, 1, "Same-day non-forced digest across daemon and ops script must send only once");

  // Step 3: Malformed JSON in <MONITOR_DATA_DIR>/community/affiliate-overrides.json MUST fail preflight & block broadcast!
  writeFileSync(join(customCommunityDir, "affiliate-overrides.json"), "{broken-json");
  const badAffRes = await runCommunityOpsMaintenance({
    rootDir: sharedOpsRoot,
    pushTgDigest: true,
    forcePublicDigest: true,
    botToken: "123:test",
    channelId: "@vpsld_test",
    env: sharedEnv,
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: mockTgFetch
  });
  assert.ok(
    badAffRes.errors.some((e) => /malformed JSON/i.test(e)),
    `Malformed overrides in MONITOR_DATA_DIR must fail preflight: ${JSON.stringify(badAffRes.errors)}`
  );
  assert.equal(badAffRes.broadcastSkippedReason, "preflight_errors");
  assert.equal(tgMockSends, 1, "Preflight failure on malformed MONITOR_DATA_DIR overrides must block Telegram broadcast");

  // Step 4 (R6 P1 #3): When implicit external overrides file is absent (ENOENT), fallback to <rootDir>/data/community/affiliate-overrides.json
  rmSync(join(customCommunityDir, "affiliate-overrides.json"), { force: true });
  mkdirSync(join(sharedOpsRoot, "data/community"), { recursive: true });
  writeFileSync(join(sharedOpsRoot, "data/community/affiliate-overrides.json"), "{broken-legacy-json");
  const fallbackBadAffRes = await runCommunityOpsMaintenance({
    rootDir: sharedOpsRoot,
    pushTgDigest: true,
    forcePublicDigest: true,
    botToken: "123:test",
    channelId: "@vpsld_test",
    env: sharedEnv,
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: mockTgFetch
  });
  assert.ok(
    fallbackBadAffRes.errors.some((e) => /malformed JSON/i.test(e)),
    `Malformed legacy fallback overrides under <rootDir>/data/community must fail preflight: ${JSON.stringify(fallbackBadAffRes.errors)}`
  );
  assert.equal(fallbackBadAffRes.broadcastSkippedReason, "preflight_errors");
  assert.equal(tgMockSends, 1, "Preflight failure on legacy fallback overrides must block Telegram broadcast");
  rmSync(join(sharedOpsRoot, "data/community/affiliate-overrides.json"), { force: true });

  // Step 5 (R6 P1 #1): Subset mode (MONITOR_ONLY / MONITOR_OUTPUT) must NOT consume official daily digest dedupe state
  const subsetOpsDataDir = join(dir, "subset-official-data");
  const subsetCommunityDir = join(subsetOpsDataDir, "community");
  mkdirSync(subsetCommunityDir, { recursive: true });
  writeFileSync(join(subsetCommunityDir, "active.png"), activePngBytes);
  writeFileSync(
    join(subsetCommunityDir, "wechat-qr-meta.json"),
    readFileSync(join(customCommunityDir, "wechat-qr-meta.json"))
  );
  writeFileSync(
    join(subsetCommunityDir, "config.json"),
    readFileSync(join(customCommunityDir, "config.json"))
  );
  writeFileSync(join(subsetOpsDataDir, "products.json"), JSON.stringify(sharedPayload));
  const subsetOnlyOutputPath = join(dir, "subset-only-products.json");
  writeFileSync(
    subsetOnlyOutputPath,
    JSON.stringify({
      ...sharedPayload,
      products: [makeSampleProduct({ id: "subset-only-sku", sourceId: "catalog-dmit", provider: "DMIT", providerId: "dmit", fetchedAt: freshNowIso, observedAt: freshNowIso })]
    })
  );
  let subsetSends = 0;
  const mockSubsetFetch = async () => {
    subsetSends += 1;
    return new Response(JSON.stringify({ ok: true, result: { message_id: subsetSends } }), { status: 200 });
  };
  const subsetBlockedRes = await runCommunityOpsMaintenance({
    rootDir: sharedOpsRoot,
    pushTgDigest: true,
    forcePublicDigest: false,
    botToken: "123:test",
    channelId: "@vpsld_subset_test",
    env: {
      MONITOR_DATA_DIR: subsetOpsDataDir,
      MONITOR_OUTPUT: subsetOnlyOutputPath,
      MONITOR_ONLY: "catalog-dmit",
      TG_BOT_TOKEN: "123:test",
      TG_CHANNEL_ID: "@vpsld_subset_test"
    },
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: mockSubsetFetch
  });
  assert.equal(subsetBlockedRes.ok, false);
  assert.equal(subsetBlockedRes.broadcastSkippedReason, "subset_mode");
  assert.equal(subsetSends, 0, "MONITOR_ONLY subset run must NOT send official Telegram digest");
  assert.equal(
    existsSync(join(subsetOpsDataDir, "state/tg-pushed-events.json")),
    false,
    "MONITOR_ONLY subset run must NOT write official dedupe state"
  );
  const fullAfterSubsetRes = await runCommunityOpsMaintenance({
    rootDir: sharedOpsRoot,
    pushTgDigest: true,
    forcePublicDigest: false,
    botToken: "123:test",
    channelId: "@vpsld_subset_test",
    env: {
      MONITOR_DATA_DIR: subsetOpsDataDir,
      MONITOR_OUTPUT: subsetOnlyOutputPath,
      TG_BOT_TOKEN: "123:test",
      TG_CHANNEL_ID: "@vpsld_subset_test"
    },
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: mockSubsetFetch
  });
  assert.deepEqual(fullAfterSubsetRes.errors, []);
  assert.equal(fullAfterSubsetRes.telegramResult?.publicDigestSent, true, "Full run after blocked subset run must still send official digest");
  assert.equal(subsetSends, 1);

  // Step 6 (R6 P1 #2): Upgrading from baseline <rootDir>/data/state with external MONITOR_DATA_DIR preserves same-day sent status
  // Subcase A: target <MONITOR_DATA_DIR>/state absent -> copied from <rootDir>/data/state
  const upgradeRootA = join(dir, "upgrade-root-a");
  const upgradeExtDataA = join(dir, "upgrade-ext-data-a");
  mkdirSync(join(upgradeRootA, "data/state"), { recursive: true });
  mkdirSync(join(upgradeRootA, "apps/web/public/community"), { recursive: true });
  mkdirSync(join(upgradeExtDataA, "community"), { recursive: true });
  writeFileSync(join(upgradeExtDataA, "community/active.png"), activePngBytes);
  writeFileSync(
    join(upgradeExtDataA, "community/wechat-qr-meta.json"),
    readFileSync(join(customCommunityDir, "wechat-qr-meta.json"))
  );
  writeFileSync(
    join(upgradeExtDataA, "community/config.json"),
    readFileSync(join(customCommunityDir, "config.json"))
  );
  writeFileSync(join(upgradeExtDataA, "products.json"), JSON.stringify(sharedPayload));
  // Baseline ops script recorded today's send in <rootDir>/data/state/tg-pushed-events.json
  writeFileSync(
    join(upgradeRootA, "data/state/tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: freshNowIso,
      eventBaselineInitialized: true,
      pushedEventIds: ["legacy-ops-ev"],
      lastDailyBriefDay: null,
      lastPublicDigestDay: currentBjDay,
      lastPublicDigestDays: { "@vpsld_upgrade": currentBjDay }
    })
  );
  let upgradeSends = 0;
  const mockUpgradeFetch = async () => {
    upgradeSends += 1;
    return new Response(JSON.stringify({ ok: true, result: { message_id: upgradeSends } }), { status: 200 });
  };
  const upgradeResA = await runCommunityOpsMaintenance({
    rootDir: upgradeRootA,
    pushTgDigest: true,
    forcePublicDigest: false,
    botToken: "123:test",
    channelId: "@vpsld_upgrade",
    env: {
      MONITOR_DATA_DIR: upgradeExtDataA,
      TG_BOT_TOKEN: "123:test",
      TG_CHANNEL_ID: "@vpsld_upgrade"
    },
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: mockUpgradeFetch
  });
  assert.deepEqual(upgradeResA.errors, []);
  assert.equal(upgradeResA.telegramResult?.publicDigestSent, false, "Upgrade Subcase A must NOT re-send same-day digest recorded in legacy <rootDir>/data/state");
  assert.equal(upgradeSends, 0);

  // Subcase B: target <MONITOR_DATA_DIR>/state ALREADY exists (e.g. daemon wrote pushedEventIds) while baseline ops recorded today's digest in <rootDir>/data/state
  const upgradeRootB = join(dir, "upgrade-root-b");
  const upgradeExtDataB = join(dir, "upgrade-ext-data-b");
  mkdirSync(join(upgradeRootB, "data/state"), { recursive: true });
  mkdirSync(join(upgradeRootB, "apps/web/public/community"), { recursive: true });
  mkdirSync(join(upgradeExtDataB, "community"), { recursive: true });
  mkdirSync(join(upgradeExtDataB, "state"), { recursive: true });
  writeFileSync(join(upgradeExtDataB, "community/active.png"), activePngBytes);
  writeFileSync(
    join(upgradeExtDataB, "community/wechat-qr-meta.json"),
    readFileSync(join(customCommunityDir, "wechat-qr-meta.json"))
  );
  writeFileSync(
    join(upgradeExtDataB, "community/config.json"),
    readFileSync(join(customCommunityDir, "config.json"))
  );
  writeFileSync(join(upgradeExtDataB, "products.json"), JSON.stringify(sharedPayload));
  writeFileSync(
    join(upgradeExtDataB, "state/tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: freshNowIso,
      eventBaselineInitialized: true,
      pushedEventIds: ["daemon-ev-1"],
      lastDailyBriefDay: null,
      lastPublicDigestDay: null,
      lastPublicDigestDays: {}
    })
  );
  writeFileSync(
    join(upgradeRootB, "data/state/tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: freshNowIso,
      eventBaselineInitialized: true,
      pushedEventIds: ["legacy-ops-ev-2"],
      lastDailyBriefDay: null,
      lastPublicDigestDay: currentBjDay,
      lastPublicDigestDays: { "@vpsld_upgrade_b": currentBjDay }
    })
  );
  const upgradeResB = await runCommunityOpsMaintenance({
    rootDir: upgradeRootB,
    pushTgDigest: true,
    forcePublicDigest: false,
    botToken: "123:test",
    channelId: "@vpsld_upgrade_b",
    env: {
      MONITOR_DATA_DIR: upgradeExtDataB,
      TG_BOT_TOKEN: "123:test",
      TG_CHANNEL_ID: "@vpsld_upgrade_b"
    },
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: mockUpgradeFetch
  });
  assert.deepEqual(upgradeResB.errors, []);
  assert.equal(upgradeResB.telegramResult?.publicDigestSent, false, "Upgrade Subcase B must merge legacy <rootDir>/data/state sent date into existing external state and NOT re-send");
  assert.equal(upgradeSends, 0);
  const mergedStateB = JSON.parse(readFileSync(join(upgradeExtDataB, "state/tg-pushed-events.json"), "utf8"));
  assert.equal(mergedStateB.lastPublicDigestDays?.["@vpsld_upgrade_b"], currentBjDay);
  assert.ok(mergedStateB.pushedEventIds.includes("daemon-ev-1"), "Merge must preserve existing daemon pushedEventIds");
  assert.ok(mergedStateB.pushedEventIds.includes("legacy-ops-ev-2"), "Merge must preserve legacy pushedEventIds");

  // Step 7 (R7 P1 #2a): Scalar-only today merged with per-target yesterday in BOTH directions never re-sends channel or group
  const yesterdayBjDay = new Date(testNowMs + 8 * 3600_000 - 86_400_000).toISOString().slice(0, 10);
  const scalarDir1Legacy = join(dir, "scalar-d1-legacy");
  const scalarDir1Target = join(dir, "scalar-d1-target");
  mkdirSync(scalarDir1Legacy, { recursive: true });
  mkdirSync(scalarDir1Target, { recursive: true });
  // Direction 1: target has scalar-only today; legacy has per-target yesterday for channel + group
  writeFileSync(
    join(scalarDir1Target, "tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      eventBaselineInitialized: true,
      pushedEventIds: [],
      lastDailyBriefDay: null,
      lastPublicDigestDay: currentBjDay,
      lastPublicDigestDays: {}
    })
  );
  writeFileSync(
    join(scalarDir1Legacy, "tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      eventBaselineInitialized: true,
      pushedEventIds: [],
      lastDailyBriefDay: null,
      lastPublicDigestDay: yesterdayBjDay,
      lastPublicDigestDays: { "@ch_d1": yesterdayBjDay, "@grp_d1": yesterdayBjDay }
    })
  );
  await mergeLegacyTelegramStateIfNeeded([scalarDir1Legacy], scalarDir1Target);
  let scalarSends = 0;
  const mockScalarFetch = async () => {
    scalarSends += 1;
    return new Response(JSON.stringify({ ok: true, result: { message_id: scalarSends } }), { status: 200 });
  };
  const d1Res = await broadcastSnapshotEvents(sharedPayload, {
    stateDir: scalarDir1Target,
    botToken: "123:test",
    channelId: "@ch_d1",
    groupId: "@grp_d1",
    publicDailyDigest: true,
    digestOnly: true,
    nowMs: testNowMs,
    fetchImpl: mockScalarFetch
  });
  assert.equal(d1Res.publicDigestSent, false, "Direction 1 (target scalar today + legacy per-target yesterday) must NOT re-send");
  assert.equal(scalarSends, 0);

  // Direction 2: target has per-target yesterday for channel only (no group); legacy has scalar-only today
  const scalarDir2Legacy = join(dir, "scalar-d2-legacy");
  const scalarDir2Target = join(dir, "scalar-d2-target");
  mkdirSync(scalarDir2Legacy, { recursive: true });
  mkdirSync(scalarDir2Target, { recursive: true });
  writeFileSync(
    join(scalarDir2Target, "tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      eventBaselineInitialized: true,
      pushedEventIds: [],
      lastDailyBriefDay: null,
      lastPublicDigestDay: yesterdayBjDay,
      lastPublicDigestDays: { "@ch_d2": yesterdayBjDay }
    })
  );
  writeFileSync(
    join(scalarDir2Legacy, "tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      eventBaselineInitialized: true,
      pushedEventIds: [],
      lastDailyBriefDay: null,
      lastPublicDigestDay: currentBjDay,
      lastPublicDigestDays: {}
    })
  );
  await mergeLegacyTelegramStateIfNeeded([scalarDir2Legacy], scalarDir2Target);
  const d2Res = await broadcastSnapshotEvents(sharedPayload, {
    stateDir: scalarDir2Target,
    botToken: "123:test",
    channelId: "@ch_d2",
    groupId: "@grp_d2",
    publicDailyDigest: true,
    digestOnly: true,
    nowMs: testNowMs,
    fetchImpl: mockScalarFetch
  });
  assert.equal(d2Res.publicDigestSent, false, "Direction 2 (target per-target yesterday + legacy scalar today) must NOT re-send channel OR unlisted group");
  assert.equal(scalarSends, 0);

  // Step 8 (R7 P1 #2b): Full-capacity (2000) legacy pushedEventIds must NEVER evict target's current pushedEventId
  const capLegacy = join(dir, "cap-legacy");
  const capTarget = join(dir, "cap-target");
  mkdirSync(capLegacy, { recursive: true });
  mkdirSync(capTarget, { recursive: true });
  const twoThousandOldIds = Array.from({ length: 2000 }, (_, i) => `old-ev-${i}`);
  writeFileSync(
    join(capLegacy, "tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      eventBaselineInitialized: true,
      pushedEventIds: twoThousandOldIds,
      lastDailyBriefDay: null,
      lastPublicDigestDay: null,
      lastPublicDigestDays: {}
    })
  );
  writeFileSync(
    join(capTarget, "tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      eventBaselineInitialized: true,
      pushedEventIds: ["current-restock-ev"],
      lastDailyBriefDay: null,
      lastPublicDigestDay: null,
      lastPublicDigestDays: {}
    })
  );
  await mergeLegacyTelegramStateIfNeeded([capLegacy], capTarget);
  const capMerged = JSON.parse(readFileSync(join(capTarget, "tg-pushed-events.json"), "utf8"));
  assert.equal(capMerged.pushedEventIds.length, 2000);
  assert.equal(capMerged.pushedEventIds.at(-1), "current-restock-ev", "Target's current event ID must NEVER be evicted by 2000 legacy IDs");
  assert.ok(capMerged.pushedEventIds.includes("old-ev-1999"), "Newest legacy IDs should fill remaining capacity");
  const restockPayload = {
    ...sharedPayload,
    events: [
      {
        id: "current-restock-ev",
        productId: "ops-1",
        provider: "DMIT",
        providerId: "dmit",
        name: "OptHost Plan",
        type: "restock",
        stockState: "available",
        at: freshNowIso,
        priceCny: 99,
        priceOriginal: 13.75,
        currency: "USD",
        billingCycle: "monthly",
        orderUrl: "https://example.com/order"
      }
    ]
  };
  // Positive control: without current-restock-ev in pushedEventIds, the exact same payload sends 1 message
  const capControlDir = join(dir, "cap-control");
  mkdirSync(capControlDir, { recursive: true });
  writeFileSync(
    join(capControlDir, "tg-pushed-events.json"),
    JSON.stringify({
      schemaVersion: 1,
      eventBaselineInitialized: true,
      pushedEventIds: [],
      lastDailyBriefDay: null,
      lastPublicDigestDay: null,
      lastPublicDigestDays: {}
    })
  );
  let controlSends = 0;
  const controlBroadcast = await broadcastSnapshotEvents(restockPayload, {
    stateDir: capControlDir,
    botToken: "123:test",
    channelId: "@ch_cap",
    publicDailyDigest: false,
    nowMs: testNowMs,
    fetchImpl: async () => {
      controlSends += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: controlSends } }), { status: 200 });
    }
  });
  assert.equal(controlBroadcast.sentChannelMessages, 1, "Positive control without dedupe ID must send 1 restock alert");
  assert.equal(controlSends, 1);

  let capSends = 0;
  const capBroadcast = await broadcastSnapshotEvents(restockPayload, {
    stateDir: capTarget,
    botToken: "123:test",
    channelId: "@ch_cap",
    publicDailyDigest: false,
    nowMs: testNowMs,
    fetchImpl: async () => {
      capSends += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: capSends } }), { status: 200 });
    }
  });
  assert.equal(capBroadcast.sentChannelMessages, 0, "Retained current-restock-ev must NOT be re-sent after 2000-ID merge");
  assert.equal(capSends, 0);

  // Step 9 (R7 P1 #2c): Truncated/corrupt JSON in legacy OR target tg-pushed-events.json fails closed & blocks broadcast
  const corruptMigRoot = join(dir, "corrupt-mig-root");
  const corruptMigExt = join(dir, "corrupt-mig-ext");
  mkdirSync(join(corruptMigRoot, "data/state"), { recursive: true });
  mkdirSync(join(corruptMigRoot, "apps/web/public/community"), { recursive: true });
  mkdirSync(join(corruptMigExt, "community"), { recursive: true });
  writeFileSync(join(corruptMigExt, "community/active.png"), activePngBytes);
  writeFileSync(
    join(corruptMigExt, "community/wechat-qr-meta.json"),
    readFileSync(join(customCommunityDir, "wechat-qr-meta.json"))
  );
  writeFileSync(
    join(corruptMigExt, "community/config.json"),
    readFileSync(join(customCommunityDir, "config.json"))
  );
  writeFileSync(join(corruptMigExt, "products.json"), JSON.stringify(sharedPayload));
  writeFileSync(join(corruptMigRoot, "data/state/tg-pushed-events.json"), '{"lastPublicDigestDay":"2026-');
  assert.throws(
    () => migrateLegacyStateFilesIfNeeded(join(corruptMigRoot, "data/state"), join(corruptMigExt, "state")),
    /Corrupt Telegram broadcaster state/i
  );
  assert.equal(
    existsSync(join(corruptMigExt, "state/tg-pushed-events.json")),
    false,
    "Truncated legacy state JSON must NOT be installed into target state dir"
  );
  let corruptSends = 0;
  const corruptOpsRes = await runCommunityOpsMaintenance({
    rootDir: corruptMigRoot,
    pushTgDigest: true,
    forcePublicDigest: false,
    botToken: "123:test",
    channelId: "@vpsld_corrupt",
    env: {
      MONITOR_DATA_DIR: corruptMigExt,
      TG_BOT_TOKEN: "123:test",
      TG_CHANNEL_ID: "@vpsld_corrupt"
    },
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: async () => {
      corruptSends += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: corruptSends } }), { status: 200 });
    }
  });
  assert.equal(corruptOpsRes.ok, false);
  assert.equal(corruptOpsRes.broadcastSkippedReason, "state_migration_error");
  assert.equal(corruptSends, 0, "Corrupt legacy state JSON must block Telegram broadcast");

  // Step 9b (R8 P1 #2c): Legacy dir has ONLY indexnow-last-day.txt while target dir has truncated tg-pushed-events.json
  const corruptTargetRoot = join(dir, "corrupt-target-root");
  const corruptTargetExt = join(dir, "corrupt-target-ext");
  mkdirSync(join(corruptTargetRoot, "data/state"), { recursive: true });
  mkdirSync(join(corruptTargetRoot, "apps/web/public/community"), { recursive: true });
  mkdirSync(join(corruptTargetExt, "community"), { recursive: true });
  mkdirSync(join(corruptTargetExt, "state"), { recursive: true });
  writeFileSync(join(corruptTargetExt, "community/active.png"), activePngBytes);
  writeFileSync(
    join(corruptTargetExt, "community/wechat-qr-meta.json"),
    readFileSync(join(customCommunityDir, "wechat-qr-meta.json"))
  );
  writeFileSync(
    join(corruptTargetExt, "community/config.json"),
    readFileSync(join(customCommunityDir, "config.json"))
  );
  writeFileSync(join(corruptTargetExt, "products.json"), JSON.stringify(sharedPayload));
  writeFileSync(join(corruptTargetRoot, "data/state/indexnow-last-day.txt"), `${currentBjDay}\n`);
  const truncatedTargetBytes = '{"lastPublicDigestDay":"2026-';
  const corruptTargetStatePath = join(corruptTargetExt, "state/tg-pushed-events.json");
  writeFileSync(corruptTargetStatePath, truncatedTargetBytes);
  let corruptTargetSends = 0;
  const corruptTargetRes = await runCommunityOpsMaintenance({
    rootDir: corruptTargetRoot,
    pushTgDigest: true,
    forcePublicDigest: false,
    botToken: "123:test",
    channelId: "@vpsld_corrupt_target",
    env: {
      MONITOR_DATA_DIR: corruptTargetExt,
      TG_BOT_TOKEN: "123:test",
      TG_CHANNEL_ID: "@vpsld_corrupt_target"
    },
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: async () => {
      corruptTargetSends += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: corruptTargetSends } }), { status: 200 });
    }
  });
  assert.equal(corruptTargetRes.ok, false);
  assert.equal(corruptTargetRes.broadcastSkippedReason, "state_migration_error");
  assert.equal(corruptTargetSends, 0, "Truncated target state JSON must block Telegram broadcast even when legacy dir has no tg-pushed-events.json");
  assert.equal(
    readFileSync(corruptTargetStatePath, "utf8"),
    truncatedTargetBytes,
    "Original truncated target state file must remain untouched"
  );

  // Step 10 (R7 P2 #1): MONITOR_ONLY subset push returns structured subset_mode report even when official products.json does not exist
  const emptyOfficialDataDir = join(dir, "empty-official-data");
  mkdirSync(emptyOfficialDataDir, { recursive: true });
  const missingOfficialSubsetRes = await runCommunityOpsMaintenance({
    rootDir: sharedOpsRoot,
    pushTgDigest: true,
    forcePublicDigest: false,
    botToken: "123:test",
    channelId: "@vpsld_subset_empty",
    env: {
      MONITOR_DATA_DIR: emptyOfficialDataDir,
      MONITOR_OUTPUT: subsetOnlyOutputPath,
      MONITOR_ONLY: "catalog-dmit",
      TG_BOT_TOKEN: "123:test",
      TG_CHANNEL_ID: "@vpsld_subset_empty"
    },
    nowMs: testNowMs,
    jsonOnly: true,
    decodeQr: (pngPath) => `https://weixin.qq.com/g/${pngPath}`,
    fetchImpl: mockSubsetFetch
  });
  assert.equal(missingOfficialSubsetRes.ok, false);
  assert.equal(missingOfficialSubsetRes.broadcastSkippedReason, "subset_mode");
  assert.equal(existsSync(join(emptyOfficialDataDir, "state")), false);
  assert.equal(subsetSends, 1, "Subset-only push with absent official products.json must return subset_mode without sending");
});

test("verifyPublishedSnapDir and validateV2PublishedData reject dangling or valid-target snapshot.json.br symlinks", async () => {
  const { symlinkSync, unlinkSync } = await import("node:fs");
  const { verifyPublishedSnapDir } = await import("../src/publisher/index.js");
  const { validateV2PublishedData } = await import("../src/validate.js");
  const dir = mkdtempSync(join(tmpdir(), "resnode-br-symlink-"));
  try {
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const nowIso = "2026-12-03T02:00:00.000Z";
    const prod = makeSampleProduct({ id: "br-1", sourceId: "src-br", fetchedAt: nowIso });
    const payload = {
      schemaVersion: 1,
      generatedAt: nowIso,
      publishedAt: nowIso,
      sourceCount: 1,
      summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: nowIso, retentionDays: 7, limit: 300 },
      events: [],
      products: [prod]
    };
    const pub = await publishBatch({ fullPayload: payload, dataDir, v1OutputPath: join(dataDir, "products.json") });
    const snapDir = join(dataDir, "snapshots", pub.snapshotId);
    const brPath = join(snapDir, "snapshot.json.br");
    assert.equal(existsSync(brPath), true, "publishBatch must emit snapshot.json.br");

    // 1) Replace snapshot.json.br with a symlink to a valid outside .br copy -> MUST fail both checks
    const outsideBr = join(dir, "outside.br");
    writeFileSync(outsideBr, readFileSync(brPath));
    unlinkSync(brPath);
    symlinkSync(outsideBr, brPath);
    assert.equal(verifyPublishedSnapDir(snapDir, pub.snapshotId), false);
    const validTargetErrs = validateV2PublishedData({ dataDir, fullPayload: payload });
    assert.ok(
      validTargetErrs.some((e) => /regular non-symlink/i.test(e)),
      `Expected symlink rejection error, got: ${JSON.stringify(validTargetErrs)}`
    );

    // 2) Replace snapshot.json.br with a dangling symlink -> MUST ALSO fail (never treated as ENOENT)
    unlinkSync(brPath);
    symlinkSync(join(dir, "does-not-exist.br"), brPath);
    assert.equal(verifyPublishedSnapDir(snapDir, pub.snapshotId), false);
    const danglingErrs = validateV2PublishedData({ dataDir, fullPayload: payload });
    assert.ok(
      danglingErrs.some((e) => /regular non-symlink/i.test(e)),
      `Expected dangling symlink rejection error, got: ${JSON.stringify(danglingErrs)}`
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
