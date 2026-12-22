import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  CollectionState,
  acquireStateLock,
  applyAnnouncementUpdates,
  assertIsolatedSubsetStateDbPath,
  assertSafeMonitorOutputPath,
  broadcastSnapshotEvents,
  candidatesFromLinks,
  collectGarbageUnlocked,
  createOriginPacer,
  createStaticServer,
  diffRuns,
  enrichProductSignals,
  isHardLinkAliasToPath,
  isRadarEvent,
  isSameDirectoryEntryPath,
  isSameFileOrCanonicalPath,
  planAnnouncementUpdates,
  publishBatch,
  reconcilePublishedState,
  refreshAnnouncements,
  runCollection,
  runNodeScript,
  seedV2FromV1,
  sha256Hex,
  startMonitorDaemon,
  trackEvents,
  updateRates,
  validateMonitorPayload,
  validateSourceRecords,
  validateV2PublishedData,
  verifySourcesCoverage,
  withPublishLock,
  writeAllSync,
  writeV1FallbackPointer
} from "../src/index.js";
import { parseZlidcProductWrap } from "../src/adapters/zlidc-product-wrap.js";
import { parseShandunCatalog } from "../src/adapters/billing-portal-catalogs.js";
import { parseCatalogApi, parseJdidcApi, parseNodeMach } from "../src/adapters/catalog-api.js";
import { parseBreaCloud, parseHHost, parseKfcHost } from "../src/adapters/spa-consoles.js";
import { monitorWhmcsPidWatch } from "../src/adapters/whmcs-pid-watch.js";
import {
  isPrivateOrInternalHost,
  validateSafeFetchDestination
} from "../src/transport/safe-fetch.js";

test("all 161 configured sources (7 adapters x 37 catalogFormats) map cleanly in registry", () => {
  const sources = JSON.parse(
    readFileSync(new URL("../config/sources.json", import.meta.url), "utf8")
  );
  const report = verifySourcesCoverage(sources);
  assert.equal(report.sourceCount, 161);
  assert.equal(report.adapters.length, 7);
  assert.equal(report.catalogFormats.length, 37);
});

test("OriginPacer guarantees strict >= intervalMs spacing after delayed wakeup and skips aborted waiters", async () => {
  let clock = 0;
  const launches = [];
  let callIndex = 0;

  const pacer = createOriginPacer({
    now: () => clock,
    sleep: async (ms, signal) => {
      signal?.throwIfAborted();
      callIndex += 1;
      // Simulate heavy OS/event-loop stall on the first sleep: requested 8000ms, actually wakes at 20000ms
      if (callIndex === 1) {
        clock += 20_000;
      } else {
        clock += ms;
      }
    }
  });

  // Sequential / queued requests on same origin with 8000ms minimum spacing
  await pacer("https://www.dmit.io/pages/pricing", 8000);
  launches.push(clock); // 0ms

  await pacer("https://www.dmit.io/cart.php?a=add&pid=1", 8000);
  launches.push(clock); // 20000ms (delayed wakeup)

  // Aborted waiter must NOT advance slot
  const abortCtrl = new AbortController();
  abortCtrl.abort(new Error("cancelled"));
  await assert.rejects(
    () => pacer("https://www.dmit.io/cart.php?a=add&pid=2", 8000, abortCtrl.signal),
    /cancelled/
  );

  await pacer("https://www.dmit.io/cart.php?a=add&pid=3", 8000);
  launches.push(clock); // MUST be 28000ms (20000 + 8000), NEVER 20000ms!

  assert.deepEqual(launches, [0, 20_000, 28_000]);
});

test("OriginPacer preserves strict FIFO order when a middle queued waiter aborts while predecessor wakes late", async () => {
  let clock = 0;
  let activeSleepers = 0;
  let maxConcurrentSleepers = 0;
  let releaseDelayedA = null;
  const order = [];

  const pacer = createOriginPacer({
    now: () => clock,
    sleep: async (ms, signal) => {
      signal?.throwIfAborted();
      activeSleepers += 1;
      maxConcurrentSleepers = Math.max(maxConcurrentSleepers, activeSleepers);
      try {
        if (!releaseDelayedA) {
          await new Promise((resolve) => {
            releaseDelayedA = () => {
              clock += 20_000;
              resolve();
            };
          });
        } else {
          clock += ms;
        }
      } finally {
        activeSleepers -= 1;
      }
    }
  });

  // Initial request at t=0 sets nextAllowedAt = 8000
  await pacer("https://www.dmit.io/pages/pricing", 8000);
  assert.equal(clock, 0);

  // Queue A, B, C behind the 8000ms window; A enters sleep and stalls
  const abortB = new AbortController();
  const runA = pacer("https://www.dmit.io/cart.php?a=add&pid=10", 8000).then(() => {
    order.push(["A", clock]);
  });
  const runB = pacer("https://www.dmit.io/cart.php?a=add&pid=11", 8000, abortB.signal).then(() => {
    order.push(["B", clock]);
  });
  const runC = pacer("https://www.dmit.io/cart.php?a=add&pid=12", 8000).then(() => {
    order.push(["C", clock]);
  });

  // Let microtasks settle so A is inside sleep
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(activeSleepers, 1);

  // Cancel B in the middle of the queue BEFORE A wakes up!
  abortB.abort(new Error("mid-queue abort"));
  await assert.rejects(runB, /mid-queue abort/);

  // C MUST still be waiting behind A (never starting a concurrent sleeper or overtaking A)
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(activeSleepers, 1);
  assert.deepEqual(order, []);

  // Now wake A late at t=20000 -> A releases at 20000, then C sleeps 8000ms and releases at 28000
  releaseDelayedA();
  await Promise.all([runA, runC]);

  assert.equal(maxConcurrentSleepers, 1, "Never more than one active sleeper per origin");
  assert.deepEqual(order, [
    ["A", 20_000],
    ["C", 28_000]
  ]);
});

test("withPublishLock never evicts an initializing or active lock across contending OS child processes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-lock-mp-"));
  const lockPath = join(dir, ".publish.lock");
  const lockModuleUrl = new URL("../src/lock.js", import.meta.url).href;
  const eventsLog = join(dir, "events.jsonl");

  function spawnContender(script, args = []) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += d.toString();
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`Child exited ${code}: ${stderr}`));
        else resolve(stdout.trim());
      });
    });
  }

  try {
    // 1) Pause Process 1 right after creating an empty 0-byte lock file (before writing JSON),
    //    then contend from Process 2 via withPublishLock -> Process 2 MUST wait, NEVER delete Process 1's lock!
    const holderReady = new Promise((resolve, reject) => {
      const holderScript = `
        import { appendFileSync, closeSync, fsyncSync, openSync, unlinkSync, writeSync } from "node:fs";
        const [lockPath, eventsLog] = process.argv.slice(1);
        const createdAt = Date.now();
        const fd = openSync(lockPath, "wx", 0o600);
        process.stdout.write("CREATED\\n");
        await new Promise((r) => setTimeout(r, 450));
        const initDoneAt = Date.now();
        writeSync(fd, JSON.stringify({ pid: process.pid, token: "init-holder", acquiredAt: initDoneAt }));
        fsyncSync(fd);
        closeSync(fd);
        await new Promise((r) => setTimeout(r, 140));
        const exitAt = Date.now();
        appendFileSync(eventsLog, JSON.stringify({ role: "holder", createdAt, initDoneAt, enterAt: initDoneAt, exitAt }) + "\\n");
        unlinkSync(lockPath);
      `;
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", holderScript, lockPath, eventsLog],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      let resolvedCreated = false;
      let errOut = "";
      child.stderr.on("data", (d) => {
        errOut += d.toString();
      });
      child.stdout.on("data", (d) => {
        if (!resolvedCreated && d.toString().includes("CREATED")) {
          resolvedCreated = true;
          // Wrap waitDone inside an object so Promise.resolve does NOT flatten and wait for child exit!
          resolve({
            waitDone: new Promise((done, fail) => {
              child.on("close", (code) =>
                code === 0 ? done() : fail(new Error(`Holder failed ${code}: ${errOut}`))
              );
            })
          });
        }
      });
      child.on("error", reject);
    });

    const { waitDone: waitHolderDone } = await holderReady;
    // Right now lockPath is 0 bytes on disk while holder is still sleeping 220ms before writeSync!
    assert.equal(readFileSync(lockPath).length, 0, "Lock file must still be 0 bytes when contenders launch");

    const contenderScript = `
      import { appendFileSync } from "node:fs";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      const [lockPath, eventsLog, label] = process.argv.slice(1);
      const contendStartAt = Date.now();
      await withPublishLock(lockPath, async () => {
        const enterAt = Date.now();
        await new Promise((r) => setTimeout(r, 60));
        const exitAt = Date.now();
        appendFileSync(eventsLog, JSON.stringify({ role: label, contendStartAt, enterAt, exitAt }) + "\\n");
      }, { retryMs: 15, timeoutMs: 5000 });
    `;
    await Promise.all([
      waitHolderDone,
      spawnContender(contenderScript, [lockPath, eventsLog, "contender-A"]),
      spawnContender(contenderScript, [lockPath, eventsLog, "contender-B"])
    ]);

    const records = readFileSync(eventsLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 3);
    assert.equal(records[0].role, "holder", "Initializing holder must enter and finish first");
    // Prove contenders actually contended DURING the 0-byte initialization window (before holder wrote JSON)
    assert.ok(
      records[1].contendStartAt < records[0].initDoneAt &&
        records[2].contendStartAt < records[0].initDoneAt,
      `Contenders must contend during holder initialization window: ${JSON.stringify(records)}`
    );
    for (let i = 1; i < records.length; i += 1) {
      assert.ok(
        records[i].enterAt >= records[i - 1].exitAt,
        `Overlapping critical sections detected: ${JSON.stringify(records)}`
      );
    }
    assert.equal(existsSync(lockPath), false, "Lock file must be cleaned up after release");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("published v1 baseline prevents false soldout across available -> fetch failure -> unavailable", () => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-baseline-"));
  try {
    const db = new CollectionState(join(dir, "collection.sqlite"));
    const source = { id: "demo-src", provider: "Demo", category: "vps", adapter: "whmcs_group", url: "https://example.com/store" };

    const t1 = "2026-11-25T10:00:00.000Z";
    const t2 = "2026-11-25T10:20:00.000Z";
    const t3 = "2026-11-25T10:40:00.000Z";

    const makePlan = (status, at) =>
      enrichProductSignals({
        id: "demo-src-pid-1",
        sourceId: "demo-src",
        provider: "Demo",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: source.url,
        fetchedAt: at,
        status,
        statusLabel: status === "available" ? "有货" : "售罄",
        price: "$10/月",
        priceValue: 10,
        currency: "USD",
        name: "KVM-1G",
        orderUrl: "https://example.com/cart.php?a=add&pid=1",
        evidence: "official page",
        raw: { pid: "1" }
      });

    // Cycle 1: available
    const r1 = db.saveSource(source, [makePlan("available", t1)], t1, t1).map(enrichProductSignals);
    const pub1 = {
      schemaVersion: 1,
      generatedAt: t1,
      ...trackEvents(null, { generatedAt: t1, products: r1 }),
      products: r1
    };
    assert.equal(pub1.events.length, 0);

    // Cycle 2: upstream fetch error -> public payload receives diagnostic + synthesized `unknown` historical row
    const errRow = enrichProductSignals({
      id: "demo-src",
      sourceId: "demo-src",
      provider: "Demo",
      category: "vps",
      adapter: "whmcs_group",
      sourceUrl: source.url,
      fetchedAt: t2,
      diagnostic: true,
      status: "error",
      statusLabel: "HTTP 502",
      evidence: "HTTP 502",
      error: "HTTP 502"
    });
    const r2 = db.saveSource(source, [errRow], t2, t2).map(enrichProductSignals);
    const pub2 = {
      schemaVersion: 1,
      generatedAt: t2,
      ...trackEvents(pub1, { generatedAt: t2, products: r2 }),
      products: r2
    };
    assert.equal(pub2.events.length, 0);
    assert.equal(r2.find((p) => p.id === "demo-src-pid-1")?.status, "unknown");

    // Cycle 3: unavailable -> comparing against pub2 (unknown) MUST NOT fabricate a soldout event
    const r3 = db.saveSource(source, [makePlan("unavailable", t3)], t3, t3).map(enrichProductSignals);
    const pub3 = {
      schemaVersion: 1,
      generatedAt: t3,
      ...trackEvents(pub2, { generatedAt: t3, products: r3 }),
      products: r3
    };
    assert.equal(pub3.events.length, 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publishBatch, reconcilePublishedState, non-empty corrupt dir .quarantine recovery, and 24h GC work atomically", async () => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-pub-v2-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const silent = { log() {}, warn() {} };

  const makePayload = (generatedAt, stockCount = 5) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    exchangeRates: {
      base: "CNY",
      date: "2026-11-24",
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.6 }
    },
    products: [
      enrichProductSignals({
        id: "src1-plan1",
        sourceId: "src1",
        provider: "DMIT",
        providerId: "dmit",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: `库存 ${stockCount}`,
        stockCount,
        price: "$36.90 / Year",
        priceValue: 36.9,
        currency: "USD",
        name: "LAX.Pro.WEE",
        region: "Los Angeles",
        route: "CN2 GIA",
        hardware: "1 vCPU / 1 GB RAM / 20 GB SSD",
        bandwidth: "500 Mbps / 500 GB",
        orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
        evidence: "exact stock",
        raw: { pid: "1", features: { Route: "CN2 GIA" } }
      })
    ]
  });

  try {
    const p1 = makePayload("2026-11-23T00:00:00.000Z", 5);
    const res1 = await publishBatch({
      fullPayload: p1,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src1"],
      logger: silent
    });

    const v1Bytes = readFileSync(v1Path);
    assert.equal(existsSync(`${v1Path}.gz`), true, "publishBatch must emit products.json.gz");
    assert.equal(
      gunzipSync(readFileSync(`${v1Path}.gz`)).equals(v1Bytes),
      true,
      "products.json.gz must decompress byte-identically to products.json"
    );
    assert.deepEqual(validateV2PublishedData({ dataDir, fullPayload: p1, v1Bytes }), []);

    // Verify validateV2PublishedData catches stale/corrupt or missing products.json.gz, and reconcile restores it
    writeFileSync(`${v1Path}.gz`, Buffer.from("stale-gz"));
    const staleErrors = validateV2PublishedData({ dataDir, fullPayload: p1, v1Bytes });
    assert.ok(staleErrors.length > 0, "Stale/corrupt products.json.gz must fail v2 validation");
    const gzRepaired = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(gzRepaired.action, "repaired");
    assert.equal(gunzipSync(readFileSync(`${v1Path}.gz`)).equals(v1Bytes), true);
    assert.deepEqual(validateV2PublishedData({ dataDir, fullPayload: p1, v1Bytes }), []);

    // Inject non-empty corrupt snapshot directory + corrupt latest.json AND simulate crash right after quarantine!
    const snapDir = join(dataDir, "snapshots", res1.snapshotId);
    writeFileSync(join(snapDir, "snapshot.json"), "{corrupted-json");
    writeFileSync(join(dataDir, "v2/latest.json"), "{corrupted-pointer");

    await assert.rejects(
      () =>
        reconcilePublishedState({
          dataDir,
          v1OutputPath: v1Path,
          logger: silent,
          hooks: {
            onQuarantined() {
              throw new Error("Simulated crash immediately after moving corrupt dir to .quarantine");
            }
          }
        }),
      /Simulated crash/
    );

    // Corrupt dir was moved into .quarantine, and re-running reconcilePublishedState must succeed cleanly without ENOTEMPTY!
    assert.ok(readdirSync(join(dataDir, ".quarantine")).length >= 1);
    const repaired = await reconcilePublishedState({
      dataDir,
      v1OutputPath: v1Path,
      logger: silent
    });
    assert.equal(repaired.action, "repaired");
    assert.equal(repaired.snapshotId, res1.snapshotId);
    assert.deepEqual(
      validateV2PublishedData({ dataDir, fullPayload: p1, v1Bytes: readFileSync(v1Path) }),
      []
    );

    // Verify v1-fallback rollback pointer invalidates products.json.gz inside .publish.lock
    await writeV1FallbackPointer({ dataDir, v1OutputPath: v1Path, logger: silent });
    const fb = JSON.parse(readFileSync(join(dataDir, "v2/latest.json"), "utf8"));
    assert.equal(fb.mode, "v1-fallback");
    assert.equal(existsSync(`${v1Path}.gz`), false, "writeV1FallbackPointer must invalidate stale products.json.gz");

    // Reconcile respects intentional v1-fallback mode and purges any leftover .gz sidecar instead of recreating it
    writeFileSync(`${v1Path}.gz`, Buffer.from("stale-leftover-gz"));
    const kept = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(kept.action, "v1_fallback_preserved");
    assert.equal(existsSync(`${v1Path}.gz`), false, "reconcile in v1-fallback must not keep or recreate products.json.gz");

    // Seed restores v2 mode AND generates missing products.json.gz preserving original generatedAt
    assert.equal(existsSync(`${v1Path}.gz`), false);
    const seeded = await seedV2FromV1({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(seeded.pointer.generatedAt, p1.generatedAt);
    assert.equal(seeded.pointer.mode, "v2");
    assert.equal(existsSync(`${v1Path}.gz`), true, "seedV2FromV1 must generate missing products.json.gz");
    assert.equal(gunzipSync(readFileSync(`${v1Path}.gz`)).equals(readFileSync(v1Path)), true);
    assert.deepEqual(validateV2PublishedData({ dataDir, fullPayload: p1, v1Bytes: readFileSync(v1Path) }), []);

    // Validate rejects missing products.json.gz in active v2 mode
    unlinkSync(`${v1Path}.gz`);
    const missingGzErrors = validateV2PublishedData({ dataDir, fullPayload: p1, v1Bytes: readFileSync(v1Path) });
    assert.ok(missingGzErrors.some((e) => /products\.json\.gz/.test(e)), missingGzErrors.join("; "));
    const restoredGz = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(restoredGz.action, "repaired");
    assert.equal(gunzipSync(readFileSync(`${v1Path}.gz`)).equals(readFileSync(v1Path)), true);

    // Publish 2 newer snapshots >24h later -> test crash interruptions at afterStage, afterSnapPublished, and afterV1Committed!
    const p2 = makePayload("2026-11-25T10:00:00.000Z", 4);

    // (a) Crash right after Phase A (`afterStage`, before snapshot dir or v1 is committed)
    await assert.rejects(
      () =>
        publishBatch({
          fullPayload: p2,
          dataDir,
          v1OutputPath: v1Path,
          logger: silent,
          hooks: {
            afterStage() {
              throw new Error("Crash after Phase A (staged)");
            }
          }
        }),
      /Crash after Phase A/
    );
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8")).state, "staged");
    const recAfterStage = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(recAfterStage.snapshotId, seeded.snapshotId, "Uncommitted stage must roll forward/stay on p1");
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8")).state, "completed");
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8")).snapId, seeded.snapshotId);

    // (b) Crash right after Phase B (`afterSnapPublished`, before v1 products.json is committed)
    await assert.rejects(
      () =>
        publishBatch({
          fullPayload: p2,
          dataDir,
          v1OutputPath: v1Path,
          logger: silent,
          hooks: {
            afterSnapPublished() {
              throw new Error("Crash after Phase B (snapshot_published)");
            }
          }
        }),
      /Crash after Phase B/
    );
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8")).state, "snapshot_published");
    const recAfterSnap = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(recAfterSnap.snapshotId, seeded.snapshotId, "v1 is still p1 so latest.json stays consistent on p1");
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/latest.json"), "utf8")).snapshotId, seeded.snapshotId);
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8")).state, "completed");

    // (c) Crash right after Phase C (`afterV1Committed`, products.json is now p2 while latest.json still points to p1!)
    let expectedP2SnapId = null;
    await assert.rejects(
      () =>
        publishBatch({
          fullPayload: p2,
          dataDir,
          v1OutputPath: v1Path,
          logger: silent,
          hooks: {
            afterV1Committed({ snapId }) {
              expectedP2SnapId = snapId;
              throw new Error("Crash after Phase C (v1_committed)");
            }
          }
        }),
      /Crash after Phase C/
    );
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8")).state, "v1_committed");
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/latest.json"), "utf8")).snapshotId, seeded.snapshotId);

    // Reconcile converges latest.json + journal.json forward to p2 while preserving p1 as immediate predecessor!
    const recAfterV1 = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(recAfterV1.action, "repaired");
    assert.equal(recAfterV1.snapshotId, expectedP2SnapId);
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/latest.json"), "utf8")).snapshotId, expectedP2SnapId);
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8")).state, "completed");
    assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8")).snapId, expectedP2SnapId);
    assert.deepEqual(validateV2PublishedData({ dataDir, fullPayload: p2, v1Bytes: readFileSync(v1Path) }), []);
    assert.equal(existsSync(join(dataDir, "snapshots", res1.snapshotId)), true, "Immediate predecessor res1 protected from 24h GC");

    // Publishing p3 after interrupted write right between products.json and products.json.gz -> reconcile repairs BOTH!
    const p3 = makePayload("2026-11-25T10:20:00.000Z", 3);
    await assert.rejects(
      () =>
        publishBatch({
          fullPayload: p3,
          dataDir,
          v1OutputPath: v1Path,
          logger: silent,
          hooks: {
            afterV1PlainCommitted() {
              throw new Error("Crash between products.json and products.json.gz");
            }
          }
        }),
      /Crash between products\.json and products\.json\.gz/
    );
    // products.json now holds p3 while products.json.gz still holds p2 -> reconcile must repair products.json.gz & latest.json!
    assert.equal(gunzipSync(readFileSync(`${v1Path}.gz`)).equals(readFileSync(v1Path)), false);
    const healedMidPhaseC = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(healedMidPhaseC.action, "repaired");
    const p3Bytes = readFileSync(v1Path);
    assert.equal(gunzipSync(readFileSync(`${v1Path}.gz`)).equals(p3Bytes), true);
    assert.deepEqual(validateV2PublishedData({ dataDir, fullPayload: p3, v1Bytes: p3Bytes }), []);

    assert.equal(existsSync(join(dataDir, "snapshots", res1.snapshotId)), false);
    assert.equal(existsSync(join(dataDir, "snapshots", expectedP2SnapId)), true);
    assert.equal(existsSync(join(dataDir, "snapshots", healedMidPhaseC.snapshotId)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H1: publishBatch rejects stale batches older than committed inventory and recomputes events when baseline advances mid-crawl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-h1-baseline-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };

  const makePayload = (generatedAt, status, stockCount, previous = null) => {
    const products = [
      enrichProductSignals({
        id: "src1-plan1",
        sourceId: "src1",
        provider: "DMIT",
        providerId: "dmit",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: generatedAt,
        status,
        statusLabel: status === "available" ? `库存 ${stockCount}` : "售罄",
        stockCount,
        price: "$36.90 / Year",
        priceValue: 36.9,
        currency: "USD",
        name: "LAX.Pro.WEE",
        region: "Los Angeles",
        orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ];
    return {
      schemaVersion: 1,
      generatedAt,
      publishedAt: generatedAt,
      sourceCount: 1,
      summary: {
        total: 1,
        available: status === "available" ? 1 : 0,
        unavailable: status === "unavailable" ? 1 : 0,
        unknown: 0,
        blocked: 0,
        error: 0
      },
      ...trackEvents(previous, { generatedAt, products }),
      products
    };
  };

  try {
    const t1 = "2026-11-26T10:00:00.000Z";
    const t2 = "2026-11-26T10:20:00.000Z";
    const t3 = "2026-11-26T10:40:00.000Z";

    // Worker 1 publishes t1 (available)
    const p1 = makePayload(t1, "available", 5, null);
    const res1 = await publishBatch({ fullPayload: p1, dataDir, v1OutputPath: v1Path, expectedSourceIds: ["src1"], logger: silent });

    // Worker 2 publishes t2 (unavailable -> emits soldout event)
    const p2 = makePayload(t2, "unavailable", 0, p1);
    assert.equal(p2.events.length, 1);
    assert.equal(p2.events[0].type, "soldout");
    await publishBatch({
      fullPayload: p2,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src1"],
      baselineGeneratedAt: t1,
      baselineV1Sha256: res1.v1Sha256,
      logger: silent
    });

    // Reject stale batch with generatedAt OLDER than committed t2
    const staleOlder = makePayload("2026-11-26T10:10:00.000Z", "available", 2, p1);
    await assert.rejects(
      () =>
        publishBatch({
          fullPayload: staleOlder,
          dataDir,
          v1OutputPath: v1Path,
          expectedSourceIds: ["src1"],
          baselineGeneratedAt: t1,
          baselineV1Sha256: res1.v1Sha256,
          logger: silent
        }),
      /cannot precede/i
    );

    // Worker 3 started crawling against p1 (baselineV1Sha256 = res1.v1Sha256) and finished at t3 (available).
    // Against p1 (available -> available) it had 0 events, but committed baseline moved to p2 (unavailable + soldout)!
    // Under publish lock, publishBatch MUST recompute events against p2 -> keeps soldout AND adds restock!
    const p3AgainstStaleP1 = makePayload(t3, "available", 4, p1);
    assert.equal(p3AgainstStaleP1.events.length, 0);
    const res3 = await publishBatch({
      fullPayload: p3AgainstStaleP1,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src1"],
      baselineGeneratedAt: t1,
      baselineV1Sha256: res1.v1Sha256,
      logger: silent
    });
    assert.equal(res3.eventsRecomputed, true);
    const committedP3 = JSON.parse(readFileSync(v1Path, "utf8"));
    assert.deepEqual(
      committedP3.events.map((e) => e.type),
      ["restock", "soldout"],
      "Must retain intervening soldout event and emit fresh restock event"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H2: withPublishLock never evicts a live holder by age and reclaims dead-incarnation same-PID SQLite rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-h2-lock-"));
  const lockPath = join(dir, ".publish.lock");
  const lockModuleUrl = new URL("../src/lock.js", import.meta.url).href;
  const { DatabaseSync } = await import("node:sqlite");
  let holderChild = null;
  try {
    // 1) Spawn a live child holding withPublishLock for 350ms, then contend with staleMs=10 -> MUST NOT evict!
    let holderAcquired;
    const holderReady = new Promise((r) => {
      holderAcquired = r;
    });
    const holderDone = new Promise((resolve, reject) => {
      const script = `
        import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
        await withPublishLock(process.argv[1], async () => {
          process.stdout.write("LOCKED\\n");
          await new Promise((r) => setTimeout(r, 300));
        }, { timeoutMs: 5000, staleMs: 10 });
      `;
      holderChild = spawn(process.execPath, ["--input-type=module", "-e", script, lockPath], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      let err = "";
      holderChild.stderr.on("data", (d) => { err += d.toString(); });
      holderChild.stdout.on("data", (d) => {
        if (d.toString().includes("LOCKED")) holderAcquired();
      });
      holderChild.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err || `exit ${code}`))));
    });

    await holderReady;
    await new Promise((r) => setTimeout(r, 40)); // Exceed staleMs=10
    await assert.rejects(
      () => withPublishLock(lockPath, async () => "stolen", { timeoutMs: 120, retryMs: 20, staleMs: 10 }),
      /Timed out waiting for single-writer publish lock/
    );
    await holderDone;

    // 2) Same-PID dead-incarnation leftover row in .publish-locks.sqlite is reclaimed atomically
    const db = new DatabaseSync(join(dir, ".publish-locks.sqlite"));
    db.prepare("INSERT OR REPLACE INTO publish_locks (name, pid, token, acquired_at) VALUES (?, ?, ?, ?)").run(
      ".publish.lock",
      process.pid,
      "dead-prior-incarnation-token",
      Date.now() - 10_000
    );
    db.close();
    const res = await withPublishLock(lockPath, async () => "reclaimed-ok", { timeoutMs: 1000 });
    assert.equal(res, "reclaimed-ok");
  } finally {
    holderChild?.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H3 & H4: reconcilePublishedState catches tampered latest paths, parity drift, and missing audit shards; writeAllSync handles partial writes", async () => {
  const { gzipSync } = await import("node:zlib");
  const dir = mkdtempSync(join(tmpdir(), "resnode-h3-h4-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };

  // H4: writeAllSync loops over partial writes and throws on zero progress
  const chunks = [];
  const written = writeAllSync(99, Buffer.from("abcdefghij"), (_fd, buf, offset, len) => {
    const step = Math.min(3, len);
    chunks.push(buf.subarray(offset, offset + step).toString("utf8"));
    return step;
  });
  assert.equal(written, 10);
  assert.deepEqual(chunks, ["abc", "def", "ghi", "j"]);
  assert.throws(() => writeAllSync(99, Buffer.from("abc"), () => 0), /zero progress/i);

  const generatedAt = "2026-11-26T12:00:00.000Z";
  const payload = {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "src1-plan1",
        sourceId: "src1",
        provider: "DMIT",
        providerId: "dmit",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "库存 5",
        stockCount: 5,
        price: "$36.90 / Year",
        priceValue: 36.9,
        currency: "USD",
        name: "LAX.Pro.WEE",
        orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
        evidence: "exact stock",
        raw: { pid: "1" }
      })
    ]
  };

  try {
    const pub = await publishBatch({ fullPayload: payload, dataDir, v1OutputPath: v1Path, expectedSourceIds: ["src1"], logger: silent });
    const cleanCheck = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(cleanCheck.action, "clean");

    // 1) Tamper latest.json snapshotPath to point elsewhere -> reconcile MUST repair, not return clean!
    const latestPath = join(dataDir, "v2/latest.json");
    const tamperedLatest = JSON.parse(readFileSync(latestPath, "utf8"));
    tamperedLatest.snapshotPath = "data/snapshots/snap_other/snapshot.json";
    writeFileSync(latestPath, JSON.stringify(tamperedLatest, null, 2));
    const repairedPath = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(repairedPath.action, "repaired");
    assert.equal(JSON.parse(readFileSync(latestPath, "utf8")).snapshotPath, `data/snapshots/${pub.snapshotId}/snapshot.json`);

    // 2) Tamper snapshot.json product price (keeping valid JSON & matching .gz) -> parity/digest mismatch MUST trigger rebuild!
    const snapJsonPath = join(dataDir, "snapshots", pub.snapshotId, "snapshot.json");
    const tamperedSnap = JSON.parse(readFileSync(snapJsonPath, "utf8"));
    tamperedSnap.products[0].priceValue = 999.99;
    const tamperedBytes = Buffer.from(`${JSON.stringify(tamperedSnap)}\n`, "utf8");
    writeFileSync(snapJsonPath, tamperedBytes);
    writeFileSync(`${snapJsonPath}.gz`, gzipSync(tamperedBytes));
    const repairedSnap = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(repairedSnap.action, "repaired");
    assert.equal(JSON.parse(readFileSync(snapJsonPath, "utf8")).products[0].priceValue, 36.9);

    // 3) Remove audit shard -> reconcile MUST detect missing shard and repair!
    const auditPath = join(dataDir, "snapshots", pub.snapshotId, "audit/src1.json");
    unlinkSync(auditPath);
    const repairedAudit = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
    assert.equal(repairedAudit.action, "repaired");
    assert.equal(existsSync(auditPath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H6 & M3/M13: validateSourceRecords enforces stock/order/duplicate invariants at source boundary and ZLIDC prioritizes sold-out/disabled + providerId", () => {
  const source = {
    id: "zlidc-test",
    providerId: "zlidc",
    provider: "ZLIDC",
    category: "home",
    adapter: "zlidc_product_wrap",
    url: "https://zlidc.net/cart.php"
  };
  const at = "2026-11-26T12:00:00.000Z";
  const makeError = (s, err) => ({
    id: s.id,
    sourceId: s.id,
    providerId: s.providerId,
    provider: s.provider,
    category: s.category,
    adapter: s.adapter,
    sourceUrl: s.url,
    fetchedAt: at,
    diagnostic: true,
    status: "error",
    statusLabel: "抓取失败",
    evidence: err.message,
    error: err.message
  });

  // H6: available without orderUrl -> converted into isolated per-source diagnostic
  const noOrder = validateSourceRecords(
    source,
    [{
      id: "zlidc-test-pid-1",
      sourceId: source.id,
      providerId: source.providerId,
      provider: source.provider,
      category: source.category,
      adapter: source.adapter,
      sourceUrl: source.url,
      fetchedAt: at,
      status: "available",
      statusLabel: "3 可用",
      stockCount: 3,
      orderUrl: null,
      evidence: "missing link"
    }],
    enrichProductSignals,
    makeError,
    { expectedFetchedAt: at }
  );
  assert.equal(noOrder.length, 1);
  assert.equal(noOrder[0].diagnostic, true);
  assert.match(noOrder[0].error, /orderUrl/i);

  // H6: duplicate IDs within one source -> isolated diagnostic
  const dup = {
    id: "zlidc-test-pid-1",
    sourceId: source.id,
    providerId: source.providerId,
    provider: source.provider,
    category: source.category,
    adapter: source.adapter,
    sourceUrl: source.url,
    fetchedAt: at,
    status: "available",
    statusLabel: "可订购",
    orderUrl: "https://zlidc.net/cart.php?a=add&pid=1",
    evidence: "ok"
  };
  const dupChecked = validateSourceRecords(source, [dup, { ...dup }], enrichProductSignals, makeError, { expectedFetchedAt: at });
  assert.equal(dupChecked.length, 1);
  assert.equal(dupChecked[0].diagnostic, true);
  assert.match(dupChecked[0].error, /duplicate product id/i);

  // M3 + M13: ZLIDC sold-out & disabled controls precedence + providerId
  const zlidcHtml = `
    <div class="product-wrap-box">
      <div class="product-wrap-title">US ISP Sold Out</div>
      <div class="product-wrap-price">$9.99</div>
      <p>Sold Out</p>
      <a class="disabled" href="/cart.php?a=add&pid=11">Order Now</a>
    </div>
    <div class="product-wrap-box">
      <div class="product-wrap-title">US ISP Disabled Only</div>
      <div class="product-wrap-price">$12.99</div>
      <a aria-disabled="true" href="/cart.php?a=add&pid=12">Order Now</a>
    </div>
    <div class="product-wrap-box">
      <div class="product-wrap-title">US ISP Active</div>
      <div class="product-wrap-price">$15.99</div>
      <a href="/cart.php?a=add&pid=13">Order Now</a>
    </div>
  `;
  const parsed = parseZlidcProductWrap(source, { html: zlidcHtml, finalUrl: source.url, statusCode: 200 }, at, {
    absoluteUrl: (base, href) => (href ? new URL(href, base).href : null),
    cleanText: (v) => String(v ?? "").replace(/\s+/g, " ").trim(),
    parsePriceValue: (p) => Number(String(p).replace(/[^0-9.]/g, "")) || null
  });
  assert.equal(parsed.length, 3);
  assert.ok(parsed.every((r) => r.providerId === "zlidc"));
  assert.equal(parsed[0].status, "unavailable");
  assert.equal(parsed[0].stockCount, 0);
  assert.equal(parsed[1].status, "unknown");
  assert.equal(parsed[1].orderUrl, null);
  assert.equal(parsed[2].status, "available");
  assert.equal(parsed[2].orderUrl, "https://zlidc.net/cart.php?a=add&pid=13");
});

test("M6, M7, M8 & digestOnly: Telegram broadcaster filters stale/sold-out alerts, isolates destination failures, reclaims same-PID locks, and supports digestOnly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-tg-m678-"));
  const { DatabaseSync } = await import("node:sqlite");
  try {
    const nowIso = "2026-11-28T02:00:00.000Z"; // 10:00 Beijing
    const payload = {
      schemaVersion: 1,
      generatedAt: nowIso,
      publishedAt: nowIso,
      products: [
        {
          id: "bwh:soldout-now",
          providerId: "bwh",
          provider: "BandwagonHost",
          name: "Already Gone Plan",
          price: "$49.99 / Year",
          priceValue: 49.99,
          currency: "USD",
          status: "unavailable",
          stockCount: 0,
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=10"
        },
        {
          id: "lisahost:live-now",
          providerId: "lisahost",
          provider: "LisaHost",
          category: "home",
          region: "美国",
          route: "双ISP",
          name: "US Live Plan",
          price: "¥68 /月",
          priceValue: 68,
          currency: "CNY",
          status: "available",
          stockCount: 4,
          orderUrl: "https://lisahost.com/cart.php?a=add&pid=20"
        }
      ],
      events: [
        {
          id: "ev-stale-3h",
          type: "restock",
          at: "2026-11-27T22:30:00.000Z", // 3.5h old -> exceeds 2h freshness window
          productId: "lisahost:live-now",
          providerId: "lisahost",
          provider: "LisaHost",
          name: "US Live Plan",
          price: "¥68 /月"
        },
        {
          id: "ev-reverted-soldout",
          type: "restock",
          at: "2026-11-28T01:55:00.000Z", // fresh, but product is already unavailable!
          productId: "bwh:soldout-now",
          providerId: "bwh",
          provider: "BandwagonHost",
          name: "Already Gone Plan",
          price: "$49.99 / Year"
        },
        {
          id: "ev-live-fresh",
          type: "restock",
          at: "2026-11-28T01:58:00.000Z",
          productId: "lisahost:live-now",
          providerId: "lisahost",
          provider: "LisaHost",
          name: "US Live Plan",
          price: "¥68 /月",
          stockCount: 4
        }
      ]
    };

    // M8: Seed a leftover same-PID lock row from a dead prior incarnation -> acquireStateLock MUST reclaim it!
    const m8Dir = join(dir, "m8");
    const initialLock = await acquireStateLock(m8Dir, { lockName: ".m8.lock", timeoutMs: 1000 });
    initialLock.release();
    const seedDb = new DatabaseSync(join(m8Dir, ".state-locks.sqlite"));
    seedDb
      .prepare("INSERT OR REPLACE INTO state_locks (name, pid, token, acquired_at) VALUES (?, ?, ?, ?)")
      .run(".m8.lock", process.pid, "dead-incarnation-same-pid", Date.now() - 5_000);
    seedDb.close();
    const reclaimed = await acquireStateLock(m8Dir, { lockName: ".m8.lock", timeoutMs: 1000 });
    assert.equal(reclaimed.isOwned(), true);
    reclaimed.release();

    // Cross-domain digestOnly: skips channel event alerts AND admin brief, ONLY sends public daily digest,
    // and leaves eventBaselineInitialized=false so subsequent normal run still processes fresh live events!
    const digestStateDir = join(dir, "digest-only");
    const digestSent = [];
    const digestRes = await broadcastSnapshotEvents(payload, {
      stateDir: digestStateDir,
      botToken: "tok",
      channelId: "@vpsld_channel",
      groupId: "-100123",
      adminChatId: "admin-1",
      publicDailyDigest: true,
      digestOnly: true,
      nowMs: Date.parse(nowIso),
      fetchImpl: async (_url, init) => {
        digestSent.push(JSON.parse(init.body));
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      },
      logger: { log() {}, error() {} }
    });
    assert.equal(digestRes.sentChannelMessages, 0);
    assert.equal(digestRes.dailyBriefSent, false);
    assert.equal(digestRes.publicDigestSent, true);
    assert.deepEqual(digestSent.map((m) => m.chat_id), ["@vpsld_channel", "-100123"]);

    // M6 + M7: Normal run on the same stateDir where admin returns 403 ->
    // ONLY the fresh live event (ev-live-fresh) is delivered (NOT stale 3.5h event, NOT already-sold-out event),
    // and admin 403 NEVER suppresses channel/group deliveries!
    const m67Dir = join(dir, "m67");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(m67Dir, { recursive: true });
    writeFileSync(
      join(m67Dir, "tg-pushed-events.json"),
      JSON.stringify({ schemaVersion: 1, eventBaselineInitialized: true, pushedEventIds: [] })
    );
    const m67Sent = [];
    await assert.rejects(
      () =>
        broadcastSnapshotEvents(payload, {
          stateDir: m67Dir,
          botToken: "tok",
          channelId: "@vpsld_channel",
          groupId: "-100123",
          adminChatId: "admin-403",
          publicDailyDigest: true,
          nowMs: Date.parse(nowIso),
          fetchImpl: async (_url, init) => {
            const body = JSON.parse(init.body);
            m67Sent.push(body);
            if (body.chat_id === "admin-403") {
              return {
                ok: false,
                status: 403,
                async json() {
                  return { ok: false, description: "Forbidden: bot was blocked by the user" };
                }
              };
            }
            return { ok: true, status: 200, async json() { return { ok: true }; } };
          },
          logger: { log() {}, error() {} }
        }),
      /Forbidden: bot was blocked/
    );
    // Verify channel received ONLY ev-live-fresh (1 event card) + public digest to BOTH channel & group despite admin 403!
    const channelMsgs = m67Sent.filter((m) => m.chat_id === "@vpsld_channel");
    const groupMsgs = m67Sent.filter((m) => m.chat_id === "-100123");
    assert.equal(channelMsgs.length, 2, "1 live event alert + 1 public daily digest");
    assert.match(channelMsgs[0].text, /US Live Plan/);
    assert.doesNotMatch(channelMsgs[0].text, /Already Gone Plan/);
    assert.equal(groupMsgs.length, 1, "Public group digest must still be delivered despite admin 403");
    const savedState = JSON.parse(readFileSync(join(m67Dir, "tg-pushed-events.json"), "utf8"));
    assert.equal(savedState.lastPublicDigestDays["@vpsld_channel"], "2026-11-28");
    assert.equal(savedState.lastPublicDigestDays["-100123"], "2026-11-28");
    assert.equal(savedState.lastDailyBriefDay, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Re-Audit 4/4 (1 & 2): cooldown records are enriched cleanly, cross-source dup IDs and rejected stale crawls never diverge SQLite", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-reaudit-h1-h6-"));
  const silent = { log() {}, warn() {}, error() {} };
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) Cooldown 429 diagnostic record gets full enrichment (evidenceLevel + riskTags) and never blocks publish
  const coolDir = join(dir, "cool");
  mkdirSync(join(coolDir, "monitor"), { recursive: true });
  const coolDbPath = join(coolDir, "data/state.sqlite");
  const coolSources = [
    {
      id: "src-cool",
      providerId: "cool",
      provider: "CoolHost",
      category: "vps",
      adapter: "whmcs_group",
      url: "https://cool.example/store"
    },
    {
      id: "src-ok",
      providerId: "ok",
      provider: "OkHost",
      category: "vps",
      adapter: "whmcs_group",
      url: "https://ok.example/store"
    }
  ];
  writeFileSync(join(coolDir, "monitor/sources.json"), JSON.stringify(coolSources));

  // Pre-seed SQLite with src-cool in 429 cooldown + one historical product
  const preDb = new CollectionState(coolDbPath);
  const pastAt = new Date(Date.now() - 60_000).toISOString();
  preDb.saveSource(
    coolSources[0],
    [
      enrichProductSignals({
        id: "src-cool-pid-1",
        sourceId: "src-cool",
        providerId: "cool",
        provider: "CoolHost",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: coolSources[0].url,
        fetchedAt: pastAt,
        observedAt: pastAt,
        status: "available",
        statusLabel: "可订购入口",
        name: "Cool Plan",
        price: "$5/月",
        priceValue: 5,
        currency: "USD",
        orderUrl: "https://cool.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ],
    pastAt,
    pastAt
  );
  preDb.saveSource(
    coolSources[0],
    [
      enrichProductSignals({
        id: "src-cool:diagnostic",
        sourceId: "src-cool",
        providerId: "cool",
        provider: "CoolHost",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: coolSources[0].url,
        fetchedAt: pastAt,
        observedAt: pastAt,
        diagnostic: true,
        status: "blocked",
        statusLabel: "被阻断",
        httpStatus: 429,
        evidence: "HTTP 429",
        error: "HTTP 429"
      })
    ],
    pastAt,
    pastAt
  );
  preDb.close();

  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://ok.example/store", "Cooled-down source must not be fetched");
    return new Response(
      '<div id="products"><div class="card"><h4>Ok Plan</h4><span class="price-cls">$8</span><a href="/cart.php?a=add&pid=1">Order Now</a></div></div>',
      { status: 200 }
    );
  };

  const coolPayload = await runCollection({
    cwd: coolDir,
    env: { MONITOR_STATE_DB: coolDbPath, MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "2" },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.deepEqual(
    validateMonitorPayload(coolPayload, { expectedSourceIds: ["src-cool", "src-ok"] }),
    []
  );
  const coolDiag = coolPayload.products.find((p) => p.id === "src-cool:diagnostic");
  assert.equal(coolDiag?.status, "blocked");
  assert.equal(coolDiag?.statusLabel, "冷却中");
  assert.equal(coolDiag?.evidenceLevel?.value, "blocked");
  assert.ok(Array.isArray(coolDiag?.riskTags) && coolDiag.riskTags.length > 0);
  const coolHist = coolPayload.products.find((p) => p.id === "src-cool-pid-1");
  assert.equal(coolHist?.status, "unknown");
  assert.equal(coolHist?.evidenceLevel?.value, "unverified");
  assert.ok(coolPayload.products.some((p) => p.sourceId === "src-ok" && p.status === "available"));

  // 2a) Cross-source duplicate product ID isolation happens BEFORE SQLite commit
  const dupDir = join(dir, "dup");
  mkdirSync(join(dupDir, "monitor"), { recursive: true });
  const dupDbPath = join(dupDir, "data/state.sqlite");
  const dupSources = [
    {
      id: "v",
      providerId: "v1",
      provider: "VendorOne",
      category: "vps",
      adapter: "whmcs_group",
      url: "https://v1.example/store"
    },
    {
      id: "v-pid-2",
      providerId: "v2",
      provider: "VendorTwo",
      category: "vps",
      adapter: "whmcs_group",
      url: "https://v2.example/store"
    }
  ];
  writeFileSync(join(dupDir, "monitor/sources.json"), JSON.stringify(dupSources));

  globalThis.fetch = async (url) => {
    if (String(url).includes("v1.example")) {
      // Produces id = "v-pid-2-pid-1"
      return new Response(
        '<div id="products"><div class="card"><h4>V1 Plan</h4><span class="price-cls">$10</span><a href="/cart.php?a=add&pid=2-pid-1">Order Now</a></div></div>',
        { status: 200 }
      );
    }
    // Produces identical colliding id = "v-pid-2-pid-1"
    return new Response(
      '<div id="products"><div class="card"><h4>V2 Colliding Plan</h4><span class="price-cls">$99</span><a href="/cart.php?a=add&pid=1">Order Now</a></div></div>',
      { status: 200 }
    );
  };

  const dupPayload = await runCollection({
    cwd: dupDir,
    env: { MONITOR_STATE_DB: dupDbPath, MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "2" },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  const publishedOwner = dupPayload.products.find((p) => p.id === "v-pid-2-pid-1");
  assert.equal(publishedOwner?.sourceId, "v");
  assert.ok(dupPayload.products.some((p) => p.id === "v-pid-2:duplicate-id-diagnostic"));

  const dupCheckDb = new CollectionState(dupDbPath);
  const storedRow = dupCheckDb.db
    .prepare("SELECT source_id, record FROM products WHERE id = ?")
    .get("v-pid-2-pid-1");
  assert.equal(storedRow?.source_id, "v", "Colliding source must NEVER overwrite owner in SQLite");
  assert.equal(JSON.parse(storedRow.record).priceValue, 10);
  assert.equal(dupCheckDb.sourceState("v")?.status, "ok");
  assert.equal(dupCheckDb.sourceState("v-pid-2")?.status, "error");
  dupCheckDb.close();

  // 2b) Rejected stale crawl NEVER writes to SQLite when a newer crawl commits first
  const raceDir = join(dir, "race");
  mkdirSync(join(raceDir, "monitor"), { recursive: true });
  const raceDbPath = join(raceDir, "data/state.sqlite");
  writeFileSync(
    join(raceDir, "monitor/sources.json"),
    JSON.stringify([
      {
        id: "src-race",
        providerId: "race",
        provider: "RaceHost",
        category: "vps",
        adapter: "whmcs_group",
        url: "https://race.example/store"
      }
    ])
  );

  let worker1EnteredFetch;
  const worker1InFetch = new Promise((r) => {
    worker1EnteredFetch = r;
  });
  let releaseWorker1;
  const worker1Gate = new Promise((r) => {
    releaseWorker1 = r;
  });
  let fetchCount = 0;

  globalThis.fetch = async () => {
    fetchCount += 1;
    const callIdx = fetchCount;
    if (callIdx === 1) {
      // Worker 1 (older generatedAt) pauses mid-crawl and returns stale $11
      worker1EnteredFetch();
      await worker1Gate;
      return new Response(
        '<div id="products"><div class="card"><h4>Race Plan</h4><span class="price-cls">$11</span><a href="/cart.php?a=add&pid=1">Order Now</a></div></div>',
        { status: 200 }
      );
    }
    // Worker 2 (newer generatedAt) completes first with $20
    return new Response(
      '<div id="products"><div class="card"><h4>Race Plan</h4><span class="price-cls">$20</span><a href="/cart.php?a=add&pid=1">Order Now</a></div></div>',
      { status: 200 }
    );
  };

  const worker1Promise = runCollection({
    cwd: raceDir,
    env: { MONITOR_STATE_DB: raceDbPath, MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "1" },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  await worker1InFetch;
  await new Promise((r) => setTimeout(r, 15));

  // Worker 2 starts later (strictly newer generatedAt) and commits $20 to BOTH products.json & SQLite
  const worker2Payload = await runCollection({
    cwd: raceDir,
    env: { MONITOR_STATE_DB: raceDbPath, MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "1" },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(worker2Payload.products[0].priceValue, 20);

  // Release older Worker 1 -> publishBatch MUST reject it AND SQLite MUST still hold $20 (not $11)!
  releaseWorker1();
  await assert.rejects(() => worker1Promise, /cannot precede/i);

  const committedJson = JSON.parse(readFileSync(join(raceDir, "data/products.json"), "utf8"));
  assert.equal(committedJson.products[0].priceValue, 20);
  const raceCheckDb = new CollectionState(raceDbPath);
  const storedRace = raceCheckDb.db
    .prepare("SELECT record FROM products WHERE id = ?")
    .get("src-race-pid-1");
  assert.equal(
    JSON.parse(storedRace.record).priceValue,
    20,
    "Rejected older crawl must NEVER overwrite SQLite with stale $11"
  );
  raceCheckDb.close();
});

test("Re-Audit 4/4 (3): withPublishLock and acquireStateLock canonicalize symlinked directories so same-PID callers share one mutex", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-reaudit-symlink-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const realDir = join(dir, "real-data");
  const linkDir = join(dir, "link-data");
  mkdirSync(realDir, { recursive: true });
  symlinkSync(realDir, linkDir);

  // 1) withPublishLock through real path vs symlink must serialize cleanly without overlapping/stealing
  const timeline = [];
  let releaseFirst;
  const firstEntered = new Promise((res) => {
    void withPublishLock(
      join(realDir, ".publish.lock"),
      async () => {
        timeline.push("first-enter");
        res();
        await new Promise((r) => {
          releaseFirst = r;
        });
        timeline.push("first-exit");
      },
      { timeoutMs: 2000, retryMs: 15 }
    );
  });
  await firstEntered;

  const secondPromise = withPublishLock(
    join(linkDir, ".publish.lock"),
    async () => {
      timeline.push("second-enter");
      timeline.push("second-exit");
    },
    { timeoutMs: 2000, retryMs: 15 }
  );
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(timeline, ["first-enter"], "Symlink caller must wait behind active real-path holder");
  releaseFirst();
  await secondPromise;
  assert.deepEqual(timeline, ["first-enter", "first-exit", "second-enter", "second-exit"]);

  // 2) acquireStateLock through real path vs symlink must NOT reclaim active same-PID holder
  const held = await acquireStateLock(realDir, { lockName: ".sym.lock", timeoutMs: 1000 });
  try {
    await assert.rejects(
      () => acquireStateLock(linkDir, { lockName: ".sym.lock", timeoutMs: 120 }),
      /Timed out waiting for exclusive state lock/
    );
    assert.equal(held.isOwned(), true);
  } finally {
    held.release();
  }
});

test("Re-Audit 4/4 (4): reconcilePublishedState repairs completed journal missing snapshotSha256 and atomically rebuilds missing audit product records", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-reaudit-h3-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const generatedAt = "2026-11-28T12:00:00.000Z";
  const payload = {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "src1-plan1",
        sourceId: "src1",
        provider: "DMIT",
        providerId: "dmit",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "库存 5",
        stockCount: 5,
        price: "$36.90 / Year",
        priceValue: 36.9,
        currency: "USD",
        name: "Plan 1",
        orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
        evidence: "exact stock",
        raw: { pid: "1" }
      }),
      enrichProductSignals({
        id: "src1-plan2",
        sourceId: "src1",
        provider: "DMIT",
        providerId: "dmit",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "库存 2",
        stockCount: 2,
        price: "$49.90 / Year",
        priceValue: 49.9,
        currency: "USD",
        name: "Plan 2",
        orderUrl: "https://www.dmit.io/cart.php?a=add&pid=2",
        evidence: "exact stock",
        raw: { pid: "2" }
      })
    ]
  };

  const pub = await publishBatch({
    fullPayload: payload,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src1"],
    logger: silent
  });

  // (a) Remove snapshotSha256 from completed journal -> must return "repaired" and repopulate snapshotSha256
  const journalPath = join(dataDir, "v2/journal.json");
  const strippedJournal = JSON.parse(readFileSync(journalPath, "utf8"));
  delete strippedJournal.snapshotSha256;
  writeFileSync(journalPath, `${JSON.stringify(strippedJournal, null, 2)}\n`);

  const recJournal = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
  assert.equal(recJournal.action, "repaired", "Missing snapshotSha256 in completed journal must trigger repair");
  const healedJournal = JSON.parse(readFileSync(journalPath, "utf8"));
  assert.match(healedJournal.snapshotSha256, /^[0-9a-f]{64}$/);
  assert.equal(
    (await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent })).action,
    "clean"
  );

  // (b) Strip src1-plan2 from audit/src1.json (+ matching .gz) while leaving snapshot.json untouched ->
  // reconcilePublishedState MUST quarantine & rebuild from authoritative v1 so src1-plan2 is restored!
  const auditPath = join(dataDir, "snapshots", pub.snapshotId, "audit/src1.json");
  const strippedAudit = JSON.parse(readFileSync(auditPath, "utf8"));
  delete strippedAudit.records["src1-plan2"];
  const strippedBytes = Buffer.from(`${JSON.stringify(strippedAudit)}\n`, "utf8");
  writeFileSync(auditPath, strippedBytes);
  writeFileSync(`${auditPath}.gz`, gzipSync(strippedBytes));

  const recAudit = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
  assert.equal(recAudit.action, "repaired");
  const restoredAudit = JSON.parse(readFileSync(auditPath, "utf8"));
  assert.ok(Object.hasOwn(restoredAudit.records, "src1-plan1"));
  assert.ok(
    Object.hasOwn(restoredAudit.records, "src1-plan2"),
    "Reconcile must NEVER return repaired with missing audit product records"
  );
  assert.equal(gunzipSync(readFileSync(`${auditPath}.gz`)).equals(readFileSync(auditPath)), true);
  assert.deepEqual(
    validateV2PublishedData({ dataDir, fullPayload: payload, v1Bytes: readFileSync(v1Path) }),
    []
  );
});

test("Re-Audit 4/4 (5): validateSafeFetchDestination, runner, and whmcs-pid-watch fail closed on DNS errors and private/reserved IPs (including 198.18.0.0/15)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-reaudit-h7-"));
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  // Direct unit tests of validateSafeFetchDestination (including RFC 2544 198.18.0.0/15 with zero TUN carve-out)
  for (const forbiddenIp of [
    "127.0.0.1",
    "169.254.169.254",
    "10.0.0.5",
    "172.16.0.10",
    "192.168.1.1",
    "100.64.0.1",
    "198.18.0.1",
    "198.18.2.15",
    "198.19.255.1",
    "::1",
    "fe80::1%en0",
    "fc00::1",
    "::ffff:127.0.0.1"
  ]) {
    await assert.rejects(
      () =>
        validateSafeFetchDestination("https://rebind.example/store", {
          lookupImpl: async () => [
            { address: "93.184.216.34", family: 4 },
            { address: forbiddenIp, family: forbiddenIp.includes(":") ? 6 : 4 }
          ]
        }),
      /Blocked DNS resolution to private or internal IP/,
      `Must block DNS resolution containing ${forbiddenIp}`
    );
  }

  // Fail closed by default on ALL DNS errors (ESERVFAIL, ETIMEOUT, EREFUSED, EAI_AGAIN, ENOTFOUND, empty result)
  for (const code of ["ESERVFAIL", "ETIMEOUT", "EREFUSED", "EAI_AGAIN", "ENOTFOUND"]) {
    await assert.rejects(
      () =>
        validateSafeFetchDestination("https://vendor.example/store", {
          lookupImpl: async () => {
            const err = new Error(`getaddrinfo ${code} vendor.example`);
            err.code = code;
            throw err;
          }
        }),
      /DNS validation failed/,
      `Default validateSafeFetchDestination must fail closed on ${code}`
    );
  }
  await assert.rejects(
    () =>
      validateSafeFetchDestination("https://vendor.example/store", {
        lookupImpl: async () => []
      }),
    /no valid addresses/
  );

  // Explicit test-only allowUnresolvedForMockFetch permits ONLY ENOTFOUND, STILL failing closed on ESERVFAIL/ETIMEOUT/198.18.x.x
  const enotfoundHref = await validateSafeFetchDestination("https://vendor.example/store", {
    allowUnresolvedForMockFetch: true,
    lookupImpl: async () => {
      const err = new Error("getaddrinfo ENOTFOUND vendor.example");
      err.code = "ENOTFOUND";
      throw err;
    }
  });
  assert.equal(enotfoundHref, "https://vendor.example/store");

  for (const code of ["ESERVFAIL", "ETIMEOUT", "EREFUSED", "EAI_AGAIN"]) {
    await assert.rejects(
      () =>
        validateSafeFetchDestination("https://vendor.example/store", {
          allowUnresolvedForMockFetch: true,
          lookupImpl: async () => {
            const err = new Error(`getaddrinfo ${code} vendor.example`);
            err.code = code;
            throw err;
          }
        }),
      /DNS validation failed/,
      `Even with allowUnresolvedForMockFetch, ${code} must fail closed`
    );
  }

  // Public IP passes cleanly
  const publicHref = await validateSafeFetchDestination("https://vendor.example/store", {
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(publicHref, "https://vendor.example/store");

  // runner.js blocks DNS rebinding on a redirect hop BEFORE calling fetch on the redirect target
  mkdirSync(join(dir, "monitor"), { recursive: true });
  writeFileSync(
    join(dir, "monitor/sources.json"),
    JSON.stringify([
      {
        id: "dns-rebind-src",
        providerId: "rebind",
        provider: "RebindHost",
        category: "vps",
        adapter: "whmcs_group",
        url: "https://www.rebind.example/store"
      }
    ])
  );
  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    fetchedUrls.push(String(url));
    return new Response("", {
      status: 302,
      headers: { location: "https://billing.rebind.example/secret" }
    });
  };
  const payload = await runCollection({
    cwd: dir,
    env: { MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "1" },
    logger: { log() {}, warn() {}, error() {} },
    lookupImpl: async (hostname) =>
      hostname === "billing.rebind.example"
        ? [{ address: "169.254.169.254", family: 4 }]
        : [{ address: "93.184.216.34", family: 4 }]
  });
  assert.deepEqual(fetchedUrls, ["https://www.rebind.example/store"]);
  assert.equal(payload.products[0].status, "error");
  assert.match(payload.products[0].error, /Blocked DNS resolution to private or internal IP/);

  // runner.js fails closed on ESERVFAIL DNS errors BEFORE calling fetch
  const servfailFetched = [];
  const servfailPayload = await runCollection({
    cwd: dir,
    env: { MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "1" },
    logger: { log() {}, warn() {}, error() {} },
    fetchImpl: async (url) => {
      servfailFetched.push(String(url));
      return new Response("should not be reached", { status: 200 });
    },
    lookupImpl: async () => {
      const err = new Error("queryA ESERVFAIL www.rebind.example");
      err.code = "ESERVFAIL";
      throw err;
    }
  });
  assert.deepEqual(servfailFetched, []);
  assert.equal(servfailPayload.products[0].status, "error");
  assert.match(servfailPayload.products[0].error, /DNS validation failed.*ESERVFAIL/);

  // whmcs-pid-watch.js blocks DNS resolution to loopback BEFORE calling fetchImpl
  let pidFetchCalls = 0;
  const pidRecords = await monitorWhmcsPidWatch(
    {
      id: "pid-dns-test",
      providerId: "bwh",
      provider: "BWH",
      category: "vps",
      adapter: "whmcs_pid_watch",
      url: "https://bandwagonhost.com/cart.php",
      requestIntervalMs: 0,
      plans: [{ pid: "159", name: "Test Plan" }]
    },
    {
      waitForRequestSlot: async () => {},
      userAgent: "TestAgent",
      isAntiBotResult: () => false,
      baseRecord: (s, _r, e) => ({ sourceId: s.id, ...e }),
      blockedRecord: (s, _r, reason) => ({ sourceId: s.id, status: "blocked", error: reason }),
      errorRecord: (s, err, e) => ({ sourceId: s.id, status: "error", error: err.message, ...e }),
      fetchImpl: async () => {
        pidFetchCalls += 1;
        return new Response("", { status: 200 });
      },
      lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }]
    }
  );
  assert.equal(pidFetchCalls, 0);
  assert.equal(pidRecords[0].status, "error");
  assert.match(pidRecords[0].error, /Blocked DNS resolution to private or internal IP/);
});

test("Re-Audit 4/4 (6): daemon initializes state before startup reconciliation (no TDZ on abort) and SIGKILLs surviving grandchildren that ignore SIGTERM", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-reaudit-m10-"));
  let grandchildPid = null;
  let handleA = null;
  let handleB = null;
  t.after(async () => {
    if (grandchildPid) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // already dead
      }
    }
    await handleA?.stop?.();
    await handleB?.stop?.();
    rmSync(dir, { recursive: true, force: true });
  });

  // (a) Abort shutdownSignal mid-startup reconciliation -> zero TDZ error
  const dirA = join(dir, "startup-abort");
  mkdirSync(join(dirA, "data"), { recursive: true });
  writeFileSync(join(dirA, "data/products.json"), JSON.stringify({ generatedAt: new Date().toISOString() }));
  const abortCtrl = new AbortController();
  let releaseReconcile;
  let enteredReconcile;
  const reconcileEntered = new Promise((r) => {
    enteredReconcile = r;
  });

  const startPromise = startMonitorDaemon(
    { serve: false, gitPush: false },
    {
      cwd: dirA,
      logger: { log() {}, warn() {}, error() {} },
      shutdownSignal: abortCtrl.signal,
      reconcilePublished: async () => {
        enteredReconcile();
        await new Promise((r) => {
          releaseReconcile = r;
        });
        return { action: "clean" };
      }
    }
  );
  await reconcileEntered;
  abortCtrl.abort(new Error("SIGTERM during startup reconciliation"));
  await new Promise((r) => setTimeout(r, 20));
  releaseReconcile();
  handleA = await startPromise;
  assert.equal(handleA.state.state, "stopped");
  assert.equal(handleA.state.active, false);
  const savedStatus = JSON.parse(readFileSync(join(dirA, "data/daemon-status.json"), "utf8"));
  assert.equal(savedStatus.state, "stopped");

  // (b) Detached child leader exits immediately on SIGTERM while grandchild ignores SIGTERM ->
  // stop() MUST NOT cancel SIGKILL escalation and MUST terminate the surviving grandchild!
  if (process.platform === "win32") return;
  const dirB = join(dir, "sigterm-ignoring-gc");
  mkdirSync(join(dirB, "data"), { recursive: true });
  const gcPidFile = join(dirB, "gc.pid");
  const leaderScript = join(dirB, "leader.mjs");
  writeFileSync(
    leaderScript,
    `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const gc = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
        { stdio: "ignore" }
      );
      writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
      // Leader exits IMMEDIATELY on SIGTERM while grandchild stays alive in same process group!
      process.on("SIGTERM", () => process.exit(0));
      setInterval(() => {}, 10000);
    `
  );

  handleB = await startMonitorDaemon(
    { forceInitial: true, serve: false, gitPush: false },
    {
      cwd: dirB,
      logger: { log() {}, warn() {}, error() {} },
      shutdownGraceMs: 120,
      reconcilePublished: async () => ({ action: "clean" }),
      runScript: (_script, _cwd, _timeout, onChild) =>
        new Promise((resolvePromise) => {
          const child = spawn(process.execPath, [leaderScript], {
            detached: true,
            stdio: ["ignore", "ignore", "ignore"]
          });
          onChild?.(child);
          child.on("close", () => resolvePromise({ stdout: "", stderr: "" }));
        })
    }
  );

  const deadline = Date.now() + 3000;
  while (!existsSync(gcPidFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  grandchildPid = Number(readFileSync(gcPidFile, "utf8").trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  // Give grandchild a brief moment to register its SIGTERM handler
  await new Promise((r) => setTimeout(r, 80));
  process.kill(grandchildPid, 0);

  await handleB.stop();

  let gcAlive = true;
  const checkDeadline = Date.now() + 1000;
  while (gcAlive && Date.now() < checkDeadline) {
    try {
      process.kill(grandchildPid, 0);
      await new Promise((r) => setTimeout(r, 20));
    } catch (err) {
      if (err?.code === "ESRCH") gcAlive = false;
    }
  }
  assert.equal(
    gcAlive,
    false,
    "Grandchild ignoring SIGTERM must be terminated via SIGKILL group escalation after leader exits"
  );
});

test("Re-Audit 4/4 (7, 8, 9, 10, 11, 12): ShanDun absent qty, announcements SQLite URL routing, SPA hash routes, TG wall-clock freshness, concurrent SQLite open, IndexNow/llms serving, and obsolete FX stale:true", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-reaudit-rest-"));
  const origFetch = globalThis.fetch;
  let server = null;
  t.after(async () => {
    globalThis.fetch = origFetch;
    if (server) await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  // 7) M3: ShanDun absent qty property -> status unknown without throwing or dropping healthy siblings
  const shandunSource = {
    id: "catalog-shandun",
    providerId: "shandun",
    provider: "ShanDun",
    url: "https://www.shandun.net/console/v1/product?id=12&page=1&limit=12",
    catalogFormat: "shandun"
  };
  const shandunBody = JSON.stringify({
    status: 200,
    data: {
      list: [
        {
          id: 31,
          name: "Absent Qty Plan",
          price: "4.99",
          stock_control: 1,
          product_group_id_first: 1,
          product_group_id_second: 12,
          product_group_name_second: "美國",
          description: ""
        },
        {
          id: 32,
          name: "Healthy Sibling Plan",
          price: "5.99",
          stock_control: 1,
          qty: 4,
          product_group_id_first: 1,
          product_group_id_second: 12,
          product_group_name_second: "美國",
          description: ""
        }
      ]
    }
  });
  const shandunRows = parseShandunCatalog(
    shandunSource,
    { ok: true, statusCode: 200, finalUrl: shandunSource.url, html: shandunBody },
    { baseRecord: (s, r, v) => ({ sourceId: s.id, finalUrl: r.finalUrl, ...v }) }
  );
  assert.equal(shandunRows.length, 2);
  assert.equal(shandunRows[0].status, "unknown");
  assert.equal(shandunRows[0].stockCount, null);
  assert.equal(shandunRows[1].status, "available");
  assert.equal(shandunRows[1].stockCount, 4);

  // 8a) M4: announcements.js consults known order URLs from SQLite state BEFORE hostname fallback
  const annDb = new CollectionState(":memory:");
  t.after(() => annDb.close());
  const sharedHostSources = [
    { id: "zoro-uk", provider: "ZoroCloud", url: "https://my.zorocloud.com/store/isp-4837" },
    { id: "zoro-hk", provider: "ZoroCloud", url: "https://my.zorocloud.com/store/hk-bgp-isp" }
  ];
  const annAt = "2026-11-28T10:00:00.000Z";
  annDb.saveSource(
    sharedHostSources[1],
    [
      {
        id: "zoro-hk-pid-202",
        sourceId: "zoro-hk",
        status: "available",
        statusLabel: "可下单",
        fetchedAt: annAt,
        orderUrl: "https://my.zorocloud.com/cart.php?a=add&pid=202",
        raw: { pid: "202" }
      }
    ],
    annAt,
    annAt
  );
  const directCandidates = candidatesFromLinks(
    ["https://my.zorocloud.com/cart.php?a=add&pid=202&utm_source=tg"],
    sharedHostSources,
    annDb
  );
  assert.equal(directCandidates.length, 1);
  assert.equal(directCandidates[0].sourceId, "zoro-hk");

  const rssXml = `<rss version="2.0"><channel><item><guid>hk202</guid><title>HK Restock</title><link>https://news.example/hk202</link><pubDate>Sat, 28 Nov 2026 09:50:00 GMT</pubDate><description><![CDATA[<a href="https://my.zorocloud.com/cart.php?a=add&amp;pid=202">Buy HK</a>]]></description></item></channel></rss>`;
  globalThis.fetch = async () => new Response(rssXml, { status: 200 });
  const annPayload = await refreshAnnouncements(
    annDb,
    [
      {
        id: "news",
        name: "Official",
        trust: "official",
        kind: "rss",
        url: "https://news.example/feed",
        linkHosts: ["news.example"]
      }
    ],
    sharedHostSources,
    annAt
  );
  assert.equal(annPayload.items[0].candidates[0].sourceId, "zoro-hk");
  assert.equal(annDb.pendingJobs("zoro-hk").length, 1);
  assert.equal(annDb.pendingJobs("zoro-uk").length, 0);

  // 8b) M5: radar-events.js preserves SPA hash-route fragments (including HHost #/affCloud?type=1&pid=...)
  const t1 = "2026-11-28T10:00:00.000Z";
  const t2 = "2026-11-28T10:20:00.000Z";
  const hhostBase = {
    sourceId: "catalog-hhost",
    providerId: "hhost",
    provider: "HHost",
    sourceUrl: "https://www.hhost.com/#pricing",
    name: "HK Cloud 1C/1G",
    region: "香港",
    price: "USD 5.00/月",
    priceValue: 5,
    currency: "USD",
    stockCount: null
  };
  // Different PIDs in hash fragments under the same row ID MUST NOT emit false restock/price events
  assert.deepEqual(
    diffRuns(
      [
        {
          ...hhostBase,
          id: "hhost:row:1",
          status: "unavailable",
          fetchedAt: t1,
          orderUrl: "https://members.hhost.com/index.html#/affCloud?type=1&pid=101&cycle=0"
        }
      ],
      [
        {
          ...hhostBase,
          id: "hhost:row:1",
          status: "available",
          price: "USD 4.00/月",
          priceValue: 4,
          fetchedAt: t2,
          orderUrl: "https://members.hhost.com/index.html#/affCloud?type=1&pid=202&cycle=0"
        }
      ],
      t2
    ),
    []
  );
  // Same PID in hash fragment emits valid restock event preserving full hash checkout URL
  const hhostEvents = diffRuns(
    [
      {
        ...hhostBase,
        id: "hhost:plan:101",
        status: "unavailable",
        fetchedAt: t1,
        orderUrl: "https://members.hhost.com/index.html#/affCloud?type=1&pid=101&cycle=0"
      }
    ],
    [
      {
        ...hhostBase,
        id: "hhost:plan:101",
        status: "available",
        fetchedAt: t2,
        orderUrl: "https://members.hhost.com/index.html#/affCloud?type=1&pid=101&cycle=0"
      }
    ],
    t2
  );
  assert.equal(hhostEvents.length, 1);
  assert.equal(
    hhostEvents[0].orderUrl,
    "https://members.hhost.com/index.html#/affCloud?type=1&pid=101&cycle=0"
  );
  assert.equal(isRadarEvent(hhostEvents[0]), true);

  // 9) M6: broadcastSnapshotEvents measures live freshness against wall-clock Date.now(), NOT payload.generatedAt
  const threeDaysAgoMs = Date.now() - 3 * 24 * 60 * 60 * 1000;
  const staleSnapIso = new Date(threeDaysAgoMs).toISOString();
  const staleEventIso = new Date(threeDaysAgoMs - 2 * 60 * 1000).toISOString();
  const oldSnapshotPayload = {
    schemaVersion: 1,
    generatedAt: staleSnapIso,
    publishedAt: staleSnapIso,
    products: [
      {
        id: "lisahost:stale-snap-plan",
        providerId: "lisahost",
        provider: "LisaHost",
        name: "3-Day-Old Snapshot Plan",
        price: "¥68 /月",
        priceValue: 68,
        currency: "CNY",
        status: "available",
        stockCount: 5,
        orderUrl: "https://lisahost.com/cart.php?a=add&pid=99"
      }
    ],
    events: [
      {
        id: "ev-3-days-old",
        type: "restock",
        at: staleEventIso,
        productId: "lisahost:stale-snap-plan",
        providerId: "lisahost",
        provider: "LisaHost",
        name: "3-Day-Old Snapshot Plan",
        price: "¥68 /月",
        stockCount: 5
      }
    ]
  };
  const tgStaleDir = join(dir, "tg-stale");
  mkdirSync(tgStaleDir, { recursive: true });
  writeFileSync(
    join(tgStaleDir, "tg-pushed-events.json"),
    JSON.stringify({ schemaVersion: 1, eventBaselineInitialized: true, pushedEventIds: [] })
  );
  const tgStaleSent = [];
  const tgStaleRes = await broadcastSnapshotEvents(oldSnapshotPayload, {
    stateDir: tgStaleDir,
    botToken: "tok",
    channelId: "@vpsld_channel",
    fetchImpl: async (_url, init) => {
      tgStaleSent.push(JSON.parse(init.body));
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    },
    logger: { log() {}, error() {} }
  });
  assert.equal(tgStaleRes.sentChannelMessages, 0, "3-day-old snapshot event must NEVER pass as live");
  assert.equal(tgStaleSent.length, 0);

  // 10) L1: 4 concurrent first-time OS workers opening brand-new CollectionState DB all succeed
  const concurrentDbPath = join(dir, "concurrent-l1/collection.sqlite");
  const dbModuleUrl = new URL("../src/state/collection-db.js", import.meta.url).href;
  const workerScript = `
    import { CollectionState } from ${JSON.stringify(dbModuleUrl)};
    const [dbPath, idx] = process.argv.slice(1);
    const db = new CollectionState(dbPath);
    const at = new Date().toISOString();
    db.saveSource(
      { id: "src-" + idx, provider: "P" + idx },
      [{ id: "p-" + idx, sourceId: "src-" + idx, status: "available", statusLabel: "ok", fetchedAt: at, raw: {} }],
      at,
      at
    );
    db.close();
  `;
  await Promise.all(
    [1, 2, 3, 4].map(
      (idx) =>
        new Promise((resolveProc, rejectProc) => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", workerScript, concurrentDbPath, String(idx)],
            { stdio: ["ignore", "pipe", "pipe"] }
          );
          let stderr = "";
          child.stderr.on("data", (d) => {
            stderr += d.toString();
          });
          child.on("error", rejectProc);
          child.on("close", (code) =>
            code === 0 ? resolveProc() : rejectProc(new Error(`Worker ${idx} failed (${code}): ${stderr}`))
          );
        })
    )
  );
  const verifyConcurrentDb = new CollectionState(concurrentDbPath);
  assert.equal(verifyConcurrentDb.db.prepare("SELECT COUNT(*) AS c FROM products").get().c, 4);
  verifyConcurrentDb.close();

  // 11) Low Serving: accept valid alphanumeric/hyphen IndexNow keys and disable .gz on /llms.txt & /llms-full.txt
  const serveRoot = join(dir, "serve");
  mkdirSync(join(serveRoot, "data"), { recursive: true });
  writeFileSync(join(serveRoot, "index.html"), "<!doctype html><title>Test</title>");
  writeFileSync(join(serveRoot, "my-indexnow-key-2026.txt"), "my-indexnow-key-2026\n");
  writeFileSync(join(serveRoot, "abcd1234.txt"), "abcd1234\n");
  writeFileSync(join(serveRoot, "notes.txt"), "forbidden short");
  writeFileSync(join(serveRoot, "requirements.txt"), "forbidden reserved");
  writeFileSync(join(serveRoot, "data/llms.txt"), "FRESH LLMS");
  writeFileSync(join(serveRoot, "data/llms.txt.gz"), gzipSync(Buffer.from("STALE GZIP LLMS")));
  writeFileSync(join(serveRoot, "data/llms-full.txt"), "FRESH LLMS FULL");
  writeFileSync(join(serveRoot, "data/llms-full.txt.gz"), gzipSync(Buffer.from("STALE GZIP FULL")));

  globalThis.fetch = origFetch;
  server = createStaticServer(serveRoot);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const hyphenKeyRes = await fetch(`${base}/my-indexnow-key-2026.txt`);
  assert.equal(hyphenKeyRes.status, 200);
  assert.equal((await hyphenKeyRes.text()).trim(), "my-indexnow-key-2026");

  const shortKeyRes = await fetch(`${base}/abcd1234.txt`);
  assert.equal(shortKeyRes.status, 200);
  assert.equal((await shortKeyRes.text()).trim(), "abcd1234");

  assert.equal((await fetch(`${base}/notes.txt`)).status, 403);
  assert.equal((await fetch(`${base}/requirements.txt`)).status, 403);

  for (const [path, expected] of [
    ["/llms.txt", "FRESH LLMS"],
    ["/llms-full.txt", "FRESH LLMS FULL"]
  ]) {
    const res = await fetch(`${base}${path}`, { headers: { "accept-encoding": "gzip" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-encoding"), null, `${path} must disable stale .gz sidecar`);
    assert.equal(await res.text(), expected);
  }

  // 12) L3: ECB response with date older than cached preserves cache AND returns stale: true
  const fxPath = join(dir, "fx/fx.json");
  const ecbXml = (date) =>
    `<gesmes:Envelope><Cube><Cube time='${date}'><Cube currency='USD' rate='1.25'/><Cube currency='CNY' rate='10.0'/></Cube></Cube></gesmes:Envelope>`;
  const quiet = { log() {}, warn() {} };
  const initialFx = await updateRates({
    filePath: fxPath,
    now: "2026-11-10T12:00:00.000Z",
    logger: quiet,
    fetchImpl: async () => new Response(ecbXml("2026-11-09"))
  });
  assert.equal(initialFx.updated, true);
  assert.equal(initialFx.stale, false);
  const cachedFxRaw = readFileSync(fxPath, "utf8");

  const olderThanCached = await updateRates({
    filePath: fxPath,
    now: "2026-11-10T13:00:00.000Z",
    logger: quiet,
    fetchImpl: async () => new Response(ecbXml("2026-11-08"))
  });
  assert.equal(olderThanCached.updated, false);
  assert.equal(olderThanCached.stale, true, "Older-than-cached ECB date must report stale: true");
  assert.equal(olderThanCached.snapshot.date, "2026-11-09");
  assert.equal(readFileSync(fxPath, "utf8"), cachedFxRaw);

  const olderAndObsolete = await updateRates({
    filePath: fxPath,
    now: "2026-11-10T13:00:00.000Z",
    logger: quiet,
    fetchImpl: async () => new Response(ecbXml("2026-10-01"))
  });
  assert.equal(olderAndObsolete.updated, false);
  assert.equal(olderAndObsolete.stale, true);
  assert.equal(readFileSync(fxPath, "utf8"), cachedFxRaw);
});

test("Final Go Re-Audit (1): publishBatch aborts before writing products.json/latest.json on commitState failure and scopes observations per source_id without cross-owner bleed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-final-h1-h6-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "shared-plan-1",
        sourceId: "src-owner",
        provider: "OwnerHost",
        providerId: "owner",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: "https://owner.example/store",
        fetchedAt: generatedAt,
        observedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "Owner Plan",
        orderUrl: "https://owner.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ]
  });

  // 1a) Initial commit succeeds cleanly at $10
  const t1 = "2026-11-28T10:00:00.000Z";
  const t2 = "2026-11-28T10:20:00.000Z";
  const pub1 = await publishBatch({
    fullPayload: makePayload(t1, 10),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-owner"],
    logger: silent
  });
  const v1BeforeFail = readFileSync(v1Path, "utf8");
  const latestBeforeFail = readFileSync(join(dataDir, "v2/latest.json"), "utf8");

  // Competing SQLite writer failure during commitState MUST abort BEFORE products.json / latest.json / journal(completed) are modified!
  await assert.rejects(
    () =>
      publishBatch({
        fullPayload: makePayload(t2, 25),
        dataDir,
        v1OutputPath: v1Path,
        expectedSourceIds: ["src-owner"],
        logger: silent,
        commitState() {
          throw new Error("SQLITE_BUSY: database is locked by competing writer");
        }
      }),
    /SQLITE_BUSY/
  );
  assert.equal(readFileSync(v1Path, "utf8"), v1BeforeFail, "products.json must remain untouched when commitState fails");
  assert.equal(readFileSync(join(dataDir, "v2/latest.json"), "utf8"), latestBeforeFail, "latest.json must remain untouched when commitState fails");
  const journalAfterFail = JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8"));
  assert.notEqual(journalAfterFail.state, "completed", "journal must NOT be marked completed on failed commitState");
  const reconciled = await reconcilePublishedState({ dataDir, v1OutputPath: v1Path, logger: silent });
  assert.equal(reconciled.snapshotId, pub1.snapshotId, "Reconcile must converge back to committed pub1");
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 10);

  // 1b) Legacy 3-column observations table migrates WITHOUT blindly backfilling source_id,
  // preventing pre-upgrade ownership transfers from falsely attributing prior owner's $99 observation!
  const legacyDbPath = join(dir, "legacy-obs.sqlite");
  const rawLegacy = new DatabaseSync(legacyDbPath);
  rawLegacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE products (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, pid TEXT,
      record TEXT NOT NULL, last_seen TEXT NOT NULL, last_attempt TEXT, last_verified TEXT, last_known_status TEXT);
    CREATE TABLE sources (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE feeds (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE announcements (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, item_key TEXT NOT NULL,
      content_hash TEXT NOT NULL, record TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
      UNIQUE(source_id,item_key));
    CREATE TABLE jobs (url TEXT PRIMARY KEY, source_id TEXT NOT NULL, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', result TEXT);
    CREATE TABLE runs (started_at TEXT PRIMARY KEY, finished_at TEXT, summary TEXT);
    CREATE TABLE observations (product_id TEXT NOT NULL, at TEXT NOT NULL, record TEXT NOT NULL,
      UNIQUE(product_id,at,record));
  `);
  // Simulate pre-upgrade ownership transfer: products.source_id already switched to src-new,
  // while legacy 3-column observations still holds prior owner's $99 row without source_id!
  rawLegacy
    .prepare("INSERT INTO products VALUES(?,?,?,?,?,?,?,?)")
    .run(
      "shared-plan-1",
      "src-new",
      "1",
      JSON.stringify({ id: "shared-plan-1", sourceId: "src-new", status: "available", priceValue: 10, price: "$10/月" }),
      t1,
      t1,
      t1,
      "available"
    );
  rawLegacy
    .prepare("INSERT INTO observations VALUES(?,?,?)")
    .run(
      "shared-plan-1",
      t1,
      JSON.stringify({ status: "available", stockCount: 3, price: "$99/月", priceValue: 99 })
    );
  rawLegacy.close();

  const db = new CollectionState(legacyDbPath);
  t.after(() => db.close());

  // Legacy unattributed row MUST remain source_id IS NULL and NEVER bleed into src-new!
  const legacyRow = db.db
    .prepare("SELECT source_id FROM observations WHERE product_id=?")
    .get("shared-plan-1");
  assert.equal(legacyRow.source_id, null, "Legacy pre-migration observation must NOT be blindly backfilled from products.source_id");
  assert.equal(
    db.recentObservationsByProduct(10).get("shared-plan-1"),
    undefined,
    "Unattributed legacy observations must be excluded from recentObservationsByProduct"
  );
  assert.equal(
    db.previewRecentObservationsByProduct([], 10).get("shared-plan-1"),
    undefined,
    "Unattributed legacy observations must be excluded from previewRecentObservationsByProduct"
  );

  // Post-upgrade: src-old writes an attributed $99 observation, then src-new takes over with $10
  const oldSource = { id: "src-old", provider: "OldHost" };
  db.saveSource(
    oldSource,
    [
      {
        id: "shared-plan-2",
        sourceId: "src-old",
        provider: "OldHost",
        status: "available",
        statusLabel: "有货",
        stockCount: 3,
        price: "$99/月",
        priceValue: 99,
        fetchedAt: t1,
        observedAt: t1,
        orderUrl: "https://old.example/cart.php?a=add&pid=2",
        raw: { pid: "2" }
      }
    ],
    t1,
    t1
  );
  assert.deepEqual(
    db.recentObservationsByProduct(10).get("shared-plan-2")?.map((o) => o.priceValue),
    [99]
  );

  const newSource = { id: "src-new", provider: "NewHost" };
  const newPlan = db.planSource(
    newSource,
    [
      {
        id: "shared-plan-2",
        sourceId: "src-new",
        provider: "NewHost",
        status: "available",
        statusLabel: "有货",
        stockCount: 2,
        price: "$10/月",
        priceValue: 10,
        fetchedAt: t2,
        observedAt: t2,
        orderUrl: "https://new.example/cart.php?a=add&pid=2",
        raw: { pid: "2" }
      }
    ],
    t2,
    t2
  );
  const previewObs = db.previewRecentObservationsByProduct([newPlan], 10).get("shared-plan-2") || [];
  assert.deepEqual(
    previewObs.map((o) => o.priceValue),
    [10],
    "Preview audit observations for new owner MUST NOT include prior owner's $99 observation"
  );

  db.commitBatch([newPlan], { startedAt: t2, summary: { total: 1 } });
  const committedObs = db.recentObservationsByProduct(10).get("shared-plan-2") || [];
  assert.deepEqual(
    committedObs.map((o) => o.priceValue),
    [10],
    "Committed observations for new owner MUST purge prior owner's $99 observation"
  );
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS c FROM observations WHERE product_id=? AND source_id='src-old'").get("shared-plan-2").c,
    0
  );
});

test("Final Go Re-Audit (2): rejected stale crawl with MONITOR_ANNOUNCEMENTS=1 performs ZERO SQLite writes to products, sources, announcements, feeds, or jobs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-final-stale-ann-"));
  const origFetch = globalThis.fetch;
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(join(dir, "monitor"), { recursive: true });
  const dbPath = join(dir, "data/state.sqlite");
  const sources = [
    {
      id: "src-ann-race",
      providerId: "annrace",
      provider: "AnnRaceHost",
      category: "vps",
      adapter: "whmcs_group",
      url: "https://annrace.example/store"
    }
  ];
  const annConfig = [
    {
      id: "feed-race",
      name: "Race Official",
      trust: "official",
      kind: "rss",
      url: "https://news.annrace.example/feed.xml",
      linkHosts: ["news.annrace.example"]
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));
  writeFileSync(join(dir, "monitor/announcements.json"), JSON.stringify(annConfig));

  const staleRss = `<rss version="2.0"><channel><item><guid>stale-ann-1</guid><title>Stale Crawl Offer</title><link>https://news.annrace.example/stale-1</link><pubDate>${new Date().toUTCString()}</pubDate><description><![CDATA[<a href="https://annrace.example/cart.php?a=add&amp;pid=101">Buy Stale</a>]]></description></item></channel></rss>`;
  const freshRss = `<rss version="2.0"><channel><item><guid>fresh-ann-2</guid><title>Fresh Crawl Offer</title><link>https://news.annrace.example/fresh-2</link><pubDate>${new Date().toUTCString()}</pubDate><description><![CDATA[<a href="https://annrace.example/cart.php?a=add&amp;pid=202">Buy Fresh</a>]]></description></item></channel></rss>`;

  let crawl1AtStore;
  const crawl1ReachedStore = new Promise((r) => {
    crawl1AtStore = r;
  });
  let releaseCrawl1;
  const crawl1Gate = new Promise((r) => {
    releaseCrawl1 = r;
  });
  let feedCalls = 0;
  let storeCalls = 0;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("news.annrace.example")) {
      feedCalls += 1;
      return new Response(feedCalls === 1 ? staleRss : freshRss, {
        status: 200,
        headers: { etag: feedCalls === 1 ? '"stale-etag"' : '"fresh-etag"' }
      });
    }
    storeCalls += 1;
    if (storeCalls === 1) {
      crawl1AtStore();
      await crawl1Gate;
      return new Response(
        '<div id="products"><div class="card"><h4>Race Plan</h4><span class="price-cls">$11</span><a href="/cart.php?a=add&pid=101">Order Now</a></div></div>',
        { status: 200 }
      );
    }
    return new Response(
      '<div id="products"><div class="card"><h4>Race Plan</h4><span class="price-cls">$22</span><a href="/cart.php?a=add&pid=202">Order Now</a></div></div>',
      { status: 200 }
    );
  };

  // Start Crawl 1 (older generatedAt): it plans stale-ann-1 + pid=101 in memory, then pauses at store fetch!
  const crawl1Promise = runCollection({
    cwd: dir,
    env: {
      MONITOR_STATE_DB: dbPath,
      MONITOR_ANNOUNCEMENTS: "1",
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  await crawl1ReachedStore;

  // Verify Crawl 1 has written ZERO announcements, feeds, or jobs to SQLite before publish!
  const midDb = new CollectionState(dbPath);
  assert.equal(midDb.db.prepare("SELECT COUNT(*) AS c FROM announcements").get().c, 0);
  assert.equal(midDb.db.prepare("SELECT COUNT(*) AS c FROM jobs").get().c, 0);
  assert.equal(midDb.db.prepare("SELECT COUNT(*) AS c FROM feeds").get().c, 0);
  midDb.close();

  await new Promise((r) => setTimeout(r, 15));

  // Crawl 2 (strictly newer generatedAt) finishes first and commits fresh-ann-2 + pid=202 + $22!
  const crawl2Payload = await runCollection({
    cwd: dir,
    env: {
      MONITOR_STATE_DB: dbPath,
      MONITOR_ANNOUNCEMENTS: "1",
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(crawl2Payload.products[0].priceValue, 22);
  assert.equal(crawl2Payload.announcements.items.length, 1);
  assert.equal(crawl2Payload.announcements.items[0].title, "Fresh Crawl Offer");

  // Release stale Crawl 1 -> MUST reject AND leave ZERO stale writes in SQLite!
  releaseCrawl1();
  await assert.rejects(() => crawl1Promise, /cannot precede/i);

  const checkDb = new CollectionState(dbPath);
  t.after(() => checkDb.close());
  const anns = checkDb.db.prepare("SELECT record FROM announcements").all().map((r) => JSON.parse(r.record));
  assert.deepEqual(anns.map((a) => a.title), ["Fresh Crawl Offer"]);
  const jobs = checkDb.db.prepare("SELECT url, source_id, state FROM jobs").all();
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].url, /pid=202/);
  assert.equal(jobs[0].state, "verified");
  assert.equal(checkDb.feedState("feed-race")?.etag, '"fresh-etag"');
  const storedProds = checkDb.db.prepare("SELECT id, record FROM products").all();
  assert.equal(storedProds.length, 1);
  assert.equal(JSON.parse(storedProds[0].record).priceValue, 22);
});

test("Final Go Re-Audit (4): same-PID worker_threads never steal each other's live publish lock or Telegram state lock", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-final-workers-lock-"));
  const lockModuleUrl = new URL("../src/lock.js", import.meta.url).href;
  const tgModuleUrl = new URL("../src/notify/telegram-broadcaster.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runWorker = (code, workerData) =>
    new Promise((resolve, reject) => {
      const w = new Worker(code, { eval: true, workerData });
      let lastMsg = null;
      w.on("message", (msg) => {
        lastMsg = msg;
      });
      w.on("error", reject);
      w.on("exit", (exitCode) => {
        if (exitCode !== 0) reject(new Error(`Worker exited with code ${exitCode}`));
        else resolve(lastMsg);
      });
    });

  // 4a) withPublishLock across two concurrent worker_threads in THIS SAME OS PID
  const pubLockPath = join(dir, ".publish.lock");
  const pubHolderCode = `
    import { readFileSync } from "node:fs";
    import { parentPort, threadId, workerData } from "node:worker_threads";
    import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
    let enterAt = 0;
    let exitAt = 0;
    let fileMeta = null;
    await withPublishLock(workerData.lockPath, async () => {
      enterAt = Date.now();
      fileMeta = JSON.parse(readFileSync(workerData.lockPath, "utf8"));
      parentPort.postMessage({ phase: "acquired", pid: process.pid, threadId, enterAt });
      await new Promise((r) => setTimeout(r, 220));
      exitAt = Date.now();
    }, { timeoutMs: 3000, retryMs: 15 });
    parentPort.postMessage({ phase: "done", pid: process.pid, threadId, enterAt, exitAt, fileMeta });
  `;
  const pubContenderCode = `
    import { parentPort, threadId, workerData } from "node:worker_threads";
    import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
    let timedOutAsExpected = false;
    try {
      await withPublishLock(workerData.lockPath, async () => {}, { timeoutMs: 90, retryMs: 15 });
    } catch (err) {
      timedOutAsExpected = /Timed out waiting for single-writer publish lock/.test(err.message);
    }
    let enterAt = 0;
    let exitAt = 0;
    await withPublishLock(workerData.lockPath, async () => {
      enterAt = Date.now();
      await new Promise((r) => setTimeout(r, 40));
      exitAt = Date.now();
    }, { timeoutMs: 3000, retryMs: 15 });
    parentPort.postMessage({ pid: process.pid, threadId, timedOutAsExpected, enterAt, exitAt });
  `;

  let holderAcquired;
  const holderReady = new Promise((r) => {
    holderAcquired = r;
  });
  const holderWorker = new Worker(pubHolderCode, {
    eval: true,
    workerData: { lockPath: pubLockPath }
  });
  const holderDone = new Promise((resolve, reject) => {
    let finalMsg = null;
    holderWorker.on("message", (msg) => {
      if (msg.phase === "acquired") holderAcquired(msg);
      else finalMsg = msg;
    });
    holderWorker.on("error", reject);
    holderWorker.on("exit", (code) =>
      code === 0 ? resolve(finalMsg) : reject(new Error(`Holder exited ${code}`))
    );
  });

  await holderReady;
  const contenderRes = await runWorker(pubContenderCode, { lockPath: pubLockPath });
  const holderRes = await holderDone;

  assert.equal(holderRes.pid, process.pid);
  assert.equal(contenderRes.pid, process.pid);
  assert.notEqual(holderRes.threadId, contenderRes.threadId);
  assert.equal(holderRes.fileMeta.threadId, holderRes.threadId, "Lock file must record holder threadId");
  assert.equal(contenderRes.timedOutAsExpected, true, "Sibling worker_thread MUST NOT steal live publish lock");
  assert.ok(
    contenderRes.enterAt >= holderRes.exitAt,
    `Critical sections must not overlap across worker_threads: holder=${holderRes.enterAt}..${holderRes.exitAt}, contender=${contenderRes.enterAt}..${contenderRes.exitAt}`
  );

  // 4b) acquireStateLock across two concurrent worker_threads in THIS SAME OS PID
  const tgDir = join(dir, "tg-state");
  const tgHolderCode = `
    import { parentPort, threadId, workerData } from "node:worker_threads";
    import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
    const lock = await acquireStateLock(workerData.stateDir, { lockName: ".tg-wt.lock", timeoutMs: 3000 });
    const enterAt = Date.now();
    const releaseSignal = new Promise((resolve) => {
      parentPort.once("message", (msg) => {
        if (msg === "release") resolve();
      });
    });
    parentPort.postMessage({ phase: "acquired", pid: process.pid, threadId });
    await releaseSignal;
    const ownedAtEnd = lock.isOwned();
    const exitAt = Date.now();
    lock.release();
    parentPort.postMessage({ phase: "done", pid: process.pid, threadId, enterAt, exitAt, ownedAtEnd, ownedAfterRelease: lock.isOwned() });
  `;
  const tgContenderCode = `
    import { parentPort, threadId, workerData } from "node:worker_threads";
    import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
    let timedOutAsExpected = false;
    try {
      const stolen = await acquireStateLock(workerData.stateDir, { lockName: ".tg-wt.lock", timeoutMs: 120 });
      stolen.release();
    } catch (err) {
      timedOutAsExpected = /Timed out waiting for exclusive state lock/.test(err.message);
    }
    parentPort.postMessage({ phase: "probed", timedOutAsExpected });
    const lock = await acquireStateLock(workerData.stateDir, { lockName: ".tg-wt.lock", timeoutMs: 3000 });
    const enterAt = Date.now();
    const owned = lock.isOwned();
    lock.release();
    parentPort.postMessage({ phase: "done", pid: process.pid, threadId, timedOutAsExpected, enterAt, owned });
  `;

  let tgHolderAcquired;
  const tgHolderReady = new Promise((r) => {
    tgHolderAcquired = r;
  });
  const tgHolderWorker = new Worker(tgHolderCode, { eval: true, workerData: { stateDir: tgDir } });
  const tgHolderDone = new Promise((resolve, reject) => {
    let finalMsg = null;
    tgHolderWorker.on("message", (msg) => {
      if (msg.phase === "acquired") tgHolderAcquired(msg);
      else finalMsg = msg;
    });
    tgHolderWorker.on("error", reject);
    tgHolderWorker.on("exit", (code) =>
      code === 0 ? resolve(finalMsg) : reject(new Error(`TG holder exited ${code}`))
    );
  });

  await tgHolderReady;
  const tgContenderWorker = new Worker(tgContenderCode, { eval: true, workerData: { stateDir: tgDir } });
  const tgContenderDone = new Promise((resolve, reject) => {
    let finalMsg = null;
    tgContenderWorker.on("message", (msg) => {
      if (msg.phase === "probed") {
        tgHolderWorker.postMessage("release");
      } else {
        finalMsg = msg;
      }
    });
    tgContenderWorker.on("error", reject);
    tgContenderWorker.on("exit", (code) =>
      code === 0 ? resolve(finalMsg) : reject(new Error(`TG contender exited ${code}`))
    );
  });
  const [tgContenderRes, tgHolderRes] = await Promise.all([tgContenderDone, tgHolderDone]);

  assert.equal(tgHolderRes.pid, process.pid);
  assert.equal(tgContenderRes.pid, process.pid);
  assert.notEqual(tgHolderRes.threadId, tgContenderRes.threadId);
  assert.equal(tgContenderRes.timedOutAsExpected, true, "Sibling worker_thread MUST NOT steal live Telegram state lock");
  assert.equal(tgHolderRes.ownedAtEnd, true, "Holder lock.isOwned() must stay true until release");
  assert.equal(tgHolderRes.ownedAfterRelease, false);
  assert.equal(tgContenderRes.owned, true);
  assert.ok(tgContenderRes.enterAt >= tgHolderRes.exitAt);
});

test("Final Go Re-Audit (5): reconcilePublishedState performs zero-downtime in-place audit & snapshot repair without quarantine while preserving sibling observation history", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-final-h3-zero-downtime-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const generatedAt = "2026-11-28T14:00:00.000Z";
  const payload = {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 2,
    summary: { total: 3, available: 3, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "src1-plan1",
        sourceId: "src1",
        provider: "ProviderOne",
        providerId: "p1",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://p1.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "库存 5",
        stockCount: 5,
        price: "$10/月",
        priceValue: 10,
        currency: "USD",
        name: "Src1 Healthy Sibling",
        orderUrl: "https://p1.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      }),
      enrichProductSignals({
        id: "src1-plan2",
        sourceId: "src1",
        provider: "ProviderOne",
        providerId: "p1",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://p1.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "库存 2",
        stockCount: 2,
        price: "$20/月",
        priceValue: 20,
        currency: "USD",
        name: "Src1 Missing Audit Record",
        orderUrl: "https://p1.example/cart.php?a=add&pid=2",
        evidence: "official",
        raw: { pid: "2" }
      }),
      enrichProductSignals({
        id: "src2-plan1",
        sourceId: "src2",
        provider: "ProviderTwo",
        providerId: "p2",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://p2.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "库存 9",
        stockCount: 9,
        price: "$15/月",
        priceValue: 15,
        currency: "USD",
        name: "Src2 Healthy Plan",
        orderUrl: "https://p2.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ]
  };

  const obsMap = new Map([
    [
      "src1-plan1",
      [
        { at: "2026-11-28T14:00:00.000Z", status: "available", priceValue: 10, stockCount: 5 },
        { at: "2026-11-28T13:40:00.000Z", status: "available", priceValue: 12, stockCount: 4 }
      ]
    ],
    [
      "src2-plan1",
      [{ at: "2026-11-28T14:00:00.000Z", status: "available", priceValue: 15, stockCount: 9 }]
    ]
  ]);

  const pub = await publishBatch({
    fullPayload: payload,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src1", "src2"],
    observationsByProduct: obsMap,
    logger: silent
  });

  const snapDir = join(dataDir, "snapshots", pub.snapshotId);
  const snapJsonPath = join(snapDir, "snapshot.json");
  const audit1Path = join(snapDir, "audit/src1.json");
  const audit2Path = join(snapDir, "audit/src2.json");

  // (a) Strip src1-plan2 from audit/src1.json while latest.json actively points to snapDir
  const strippedAudit = JSON.parse(readFileSync(audit1Path, "utf8"));
  delete strippedAudit.records["src1-plan2"];
  const strippedBytes = Buffer.from(`${JSON.stringify(strippedAudit)}\n`, "utf8");
  writeFileSync(audit1Path, strippedBytes);
  writeFileSync(`${audit1Path}.gz`, gzipSync(strippedBytes));

  let quarantineCalls = 0;
  let shardRepairSeen = false;
  let snapPresentDuringRepair = false;

  const recAudit = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    logger: silent,
    hooks: {
      onQuarantined() {
        quarantineCalls += 1;
      },
      beforeShardRepair({ shardFile }) {
        shardRepairSeen = shardRepairSeen || shardFile === "src1.json";
        snapPresentDuringRepair = existsSync(snapJsonPath);
      }
    }
  });
  assert.equal(recAudit.action, "repaired");
  assert.equal(quarantineCalls, 0, "Active snapshot audit repair MUST NOT quarantine the active snapshot directory");
  assert.equal(shardRepairSeen, true);
  assert.equal(snapPresentDuringRepair, true, "snapshot.json must remain present throughout audit repair");
  assert.equal(
    existsSync(join(dataDir, ".quarantine")) ? readdirSync(join(dataDir, ".quarantine")).length : 0,
    0
  );

  const repairedAudit1 = JSON.parse(readFileSync(audit1Path, "utf8"));
  const repairedAudit2 = JSON.parse(readFileSync(audit2Path, "utf8"));
  assert.ok(Object.hasOwn(repairedAudit1.records, "src1-plan2"), "Missing audit record must be restored");
  assert.deepEqual(
    repairedAudit1.records["src1-plan1"].observations,
    obsMap.get("src1-plan1"),
    "Healthy sibling in repaired shard MUST preserve full observation history"
  );
  assert.deepEqual(
    repairedAudit2.records["src2-plan1"].observations,
    obsMap.get("src2-plan1"),
    "Healthy sibling shard MUST preserve full observation history"
  );

  // (b) Corrupt snapshot.json itself while latest.json actively points to snapDir -> atomic in-place replacement!
  writeFileSync(snapJsonPath, "{corrupt-active-snapshot");
  let snapRepairHookCalled = false;
  let snapStillPresentBeforeReplace = false;
  const recSnap = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    logger: silent,
    hooks: {
      onQuarantined() {
        quarantineCalls += 1;
      },
      beforeSnapshotRepair() {
        snapRepairHookCalled = true;
        snapStillPresentBeforeReplace = existsSync(snapJsonPath);
      }
    }
  });
  assert.equal(recSnap.action, "repaired");
  assert.equal(quarantineCalls, 0, "Active snapshot.json repair must use atomic renameSync, never quarantining active snapDir");
  assert.equal(snapRepairHookCalled, true);
  assert.equal(snapStillPresentBeforeReplace, true);
  assert.deepEqual(
    JSON.parse(readFileSync(audit1Path, "utf8")).records["src1-plan1"].observations,
    obsMap.get("src1-plan1")
  );
  assert.deepEqual(
    validateV2PublishedData({ dataDir, fullPayload: payload, v1Bytes: readFileSync(v1Path) }),
    []
  );
});

test("Final Go Re-Audit (6): daemon & runNodeScript reap SIGTERM-ignoring grandchildren after normal code-0 exit, timeout deadline, and stop()", async (t) => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "resnode-final-m10-gc-"));
  const spawnedPids = [];
  let daemonHandle = null;
  t.after(async () => {
    await daemonHandle?.stop?.();
    for (const pid of spawnedPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const isPidAliveNow = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  };

  // (a) runNodeScript: leader spawns stdio-closed SIGTERM-ignoring grandchild, then exits normally (code 0) BEFORE deadline!
  const normalExitGcFile = join(dir, "normal-gc.pid");
  const normalExitScript = join(dir, "normal-exit-leader.mjs");
  writeFileSync(
    normalExitScript,
    `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const gc = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
        { stdio: "ignore" }
      );
      writeFileSync(${JSON.stringify(normalExitGcFile)}, String(gc.pid));
      // Brief pause so grandchild installs its SIGTERM handler before leader exits normally with code 0
      setTimeout(() => process.exit(0), 60);
    `
  );
  await runNodeScript(normalExitScript, dir, 5_000, null, { killGraceMs: 80 });
  const normalGcPid = Number(readFileSync(normalExitGcFile, "utf8").trim());
  spawnedPids.push(normalGcPid);
  assert.equal(
    isPidAliveNow(normalGcPid),
    false,
    "SIGTERM-ignoring grandchild MUST NOT survive normal code-0 leader exit"
  );

  // (b) runNodeScript timeout: both leader and grandchild ignore SIGTERM -> deadline kills entire group!
  const timeoutGcFile = join(dir, "timeout-gc.pid");
  const timeoutScript = join(dir, "timeout-leader.mjs");
  writeFileSync(
    timeoutScript,
    `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {});
      const gc = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
        { stdio: "ignore" }
      );
      writeFileSync(${JSON.stringify(timeoutGcFile)}, String(gc.pid));
      setInterval(() => {}, 10000);
    `
  );
  await assert.rejects(
    () => runNodeScript(timeoutScript, dir, 150, null, { killGraceMs: 80 }),
    /timed out/i
  );
  if (existsSync(timeoutGcFile)) {
    const timeoutGcPid = Number(readFileSync(timeoutGcFile, "utf8").trim());
    spawnedPids.push(timeoutGcPid);
    assert.equal(
      isPidAliveNow(timeoutGcPid),
      false,
      "SIGTERM-ignoring grandchild MUST NOT survive timeout deadline"
    );
  }

  // (c) startMonitorDaemon: leader exits normally with code 0 leaving a stdio-closed SIGTERM-ignoring grandchild -> reaped before cycle & stop() finish!
  const daemonDir = join(dir, "daemon-normal-exit");
  mkdirSync(join(daemonDir, "data"), { recursive: true });
  const daemonGcFile = join(daemonDir, "daemon-gc.pid");
  const daemonLeader = join(daemonDir, "daemon-leader.mjs");
  writeFileSync(
    daemonLeader,
    `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const gc = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
        { stdio: "ignore" }
      );
      writeFileSync(${JSON.stringify(daemonGcFile)}, String(gc.pid));
      setTimeout(() => process.exit(0), 60);
    `
  );
  let scriptResolved;
  const scriptDone = new Promise((r) => {
    scriptResolved = r;
  });
  daemonHandle = await startMonitorDaemon(
    { forceInitial: true, serve: false, gitPush: false },
    {
      cwd: daemonDir,
      logger: { log() {}, warn() {}, error() {} },
      shutdownGraceMs: 100,
      reconcilePublished: async () => ({ action: "clean" }),
      runScript: (_script, _cwd, _timeout, onChild) =>
        new Promise((resolvePromise) => {
          const child = spawn(process.execPath, [daemonLeader], {
            detached: true,
            stdio: ["ignore", "ignore", "ignore"]
          });
          onChild?.(child);
          child.on("close", () => {
            scriptResolved();
            resolvePromise({ stdout: "", stderr: "" });
          });
        })
    }
  );
  await scriptDone;
  await daemonHandle.stop();
  const daemonGcPid = Number(readFileSync(daemonGcFile, "utf8").trim());
  spawnedPids.push(daemonGcPid);
  assert.equal(
    isPidAliveNow(daemonGcPid),
    false,
    "Grandchild surviving normal code-0 child exit MUST be reaped before daemon stop() resolves"
  );
});

test("Final Go Re-Audit (7): stored checkout URL routing beats config hostname filter and enqueue() updates verification job owner on conflict", (t) => {
  const db = new CollectionState(":memory:");
  t.after(() => db.close());

  const at = "2026-11-28T15:00:00.000Z";
  const later = "2026-11-28T15:20:00.000Z";
  // Source B configures shared-checkout.example, while Source A configures store-a.example
  // BUT SQLite records Source A as the exact owner of checkout URLs on shared-checkout.example and checkout-only.example!
  const sourceB = { id: "source-b", provider: "VendorB", url: "https://shared-checkout.example/store" };
  const sourceA = { id: "source-a", provider: "VendorA", url: "https://store-a.example/plans" };

  db.saveSource(
    sourceA,
    [
      {
        id: "source-a-pid-404",
        sourceId: "source-a",
        status: "available",
        statusLabel: "可下单",
        fetchedAt: at,
        orderUrl: "https://shared-checkout.example/cart.php?a=add&pid=404",
        raw: { pid: "404" }
      },
      {
        id: "source-a-pid-505",
        sourceId: "source-a",
        status: "available",
        statusLabel: "可下单",
        fetchedAt: at,
        orderUrl: "https://checkout-only.example/cart.php?a=add&pid=505",
        raw: { pid: "505" }
      }
    ],
    at,
    at
  );

  // Exact stored checkout URL owned by source-a MUST route to source-a BEFORE filtering by config hostname (source-b)!
  const crossHostMatches = candidatesFromLinks(
    [
      "https://shared-checkout.example/cart.php?a=add&pid=404&utm_source=tg",
      "https://checkout-only.example/cart.php?a=add&pid=505",
      "https://shared-checkout.example/cart.php?a=add&pid=999"
    ],
    [sourceB, sourceA],
    db
  );
  const byUrl = new Map(crossHostMatches.map((m) => [m.url, m.sourceId]));
  assert.equal(
    byUrl.get("https://shared-checkout.example/cart.php?a=add&pid=404"),
    "source-a",
    "Stored checkout URL owner MUST win even when another source configures that hostname"
  );
  assert.equal(
    byUrl.get("https://checkout-only.example/cart.php?a=add&pid=505"),
    "source-a",
    "Stored checkout URL owner MUST match even when no source configures that checkout hostname"
  );
  assert.equal(
    byUrl.get("https://shared-checkout.example/cart.php?a=add&pid=999"),
    "source-b",
    "Unknown URL on source-b's configured hostname still falls back to source-b"
  );

  // Enqueueing an existing verification job URL under a new owner MUST update jobs.source_id on conflict!
  const jobUrl = "https://shared-checkout.example/cart.php?a=add&pid=404";
  db.enqueue(jobUrl, "source-b", at);
  assert.equal(db.pendingJobs("source-b").length, 1);
  assert.equal(db.pendingJobs("source-a").length, 0);

  db.enqueue(jobUrl, "source-a", later);
  assert.equal(db.pendingJobs("source-b").length, 0, "Stale prior owner must no longer own reassigned job");
  assert.equal(db.pendingJobs("source-a").length, 1, "New owner must receive reassigned job");
  const row = db.db.prepare("SELECT source_id, state, updated_at FROM jobs WHERE url=?").get(jobUrl);
  assert.equal(row.source_id, "source-a");
  assert.equal(row.state, "pending");
  assert.equal(row.updated_at, later);
});

test("Final Go Re-Audit v3 (1): 2-phase write-ahead publish recovery rolls forward after crash immediately post-SQLite commit (both state_committed and pre-marker windows) and rolls back uncommitted crashes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v3-h1-2pc-"));
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-2pc-1",
        sourceId: "src-2pc",
        provider: "TwoPhaseHost",
        providerId: "twophase",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: "https://twophase.example/store",
        fetchedAt: generatedAt,
        observedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "2PC Plan",
        orderUrl: "https://twophase.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ]
  });

  const t1 = "2026-11-28T16:00:00.000Z";
  const t2 = "2026-11-28T16:20:00.000Z";
  const t3 = "2026-11-28T16:40:00.000Z";
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;

  // (a) Crash right after state_committed marker (before renaming products.json / latest.json)
  const dataDirA = join(dir, "case-a/data");
  const v1PathA = join(dataDirA, "products.json");
  const dbPathA = join(dataDirA, "state.sqlite");
  const dbA = new CollectionState(dbPathA);
  t.after(() => dbA.close());

  const srcObj = { id: "src-2pc", provider: "TwoPhaseHost" };
  const p1 = makePayload(t1, 10);
  await publishBatch({
    fullPayload: p1,
    dataDir: dataDirA,
    v1OutputPath: v1PathA,
    expectedSourceIds: ["src-2pc"],
    stateDbPath: dbPathA,
    logger: silent,
    commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
      const plan = dbA.planSource(srcObj, payload.products, t1, t1);
      dbA.commitBatch([plan], {
        startedAt: t1,
        summary: payload.summary,
        publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
      });
    }
  });
  assert.equal(JSON.parse(readFileSync(v1PathA, "utf8")).products[0].priceValue, 10);

  const p2 = makePayload(t2, 25);
  let p2SnapId = null;
  await assert.rejects(
    () =>
      publishBatch({
        fullPayload: p2,
        dataDir: dataDirA,
        v1OutputPath: v1PathA,
        expectedSourceIds: ["src-2pc"],
        stateDbPath: dbPathA,
        logger: silent,
        commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
          const plan = dbA.planSource(srcObj, payload.products, t2, t2);
          dbA.commitBatch([plan], {
            startedAt: t2,
            summary: payload.summary,
            publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t2 }
          });
        },
        hooks: {
          afterStateCommitted({ snapId }) {
            p2SnapId = snapId;
            throw new Error("Simulated crash immediately post-commitState");
          }
        }
      }),
    /Simulated crash immediately post-commitState/
  );
  // Before reconcile: SQLite is at $25 while products.json is still at $10
  assert.equal(JSON.parse(dbA.db.prepare("SELECT record FROM products WHERE id='plan-2pc-1'").get().record).priceValue, 25);
  assert.equal(JSON.parse(readFileSync(v1PathA, "utf8")).products[0].priceValue, 10);

  // Reconcile MUST roll forward products.json, products.json.gz, latest.json, and journal.json to $25!
  const recA = await reconcilePublishedState({ dataDir: dataDirA, v1OutputPath: v1PathA, logger: silent });
  assert.equal(recA.action, "repaired");
  assert.equal(recA.rolledForward, true);
  assert.equal(recA.snapshotId, p2SnapId);
  assert.equal(JSON.parse(readFileSync(v1PathA, "utf8")).products[0].priceValue, 25);
  assert.equal(JSON.parse(gunzipSync(readFileSync(`${v1PathA}.gz`)).toString("utf8")).products[0].priceValue, 25);
  assert.equal(JSON.parse(readFileSync(join(dataDirA, "v2/latest.json"), "utf8")).snapshotId, p2SnapId);
  assert.equal(JSON.parse(readFileSync(join(dataDirA, "v2/journal.json"), "utf8")).state, "completed");
  assert.equal(JSON.parse(readFileSync(join(dataDirA, "v2/journal.json"), "utf8")).snapId, p2SnapId);
  assert.equal(existsSync(join(dataDirA, "v2/.pending-commit.json")), false);
  assert.deepEqual(validateV2PublishedData({ dataDir: dataDirA, fullPayload: p2, v1Bytes: readFileSync(v1PathA) }), []);

  // (b) Real child-process crash (process.exit(1)) in the tiny window AFTER SQLite COMMIT
  // and BEFORE commitStateHook returns / BEFORE .pending-commit.json updates from "prepared" -> "state_committed"!
  const p3 = makePayload(t3, 35);
  const crashScript = `
    import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
    const [dataDir, v1Path, dbPath, mode, payloadJson] = process.argv.slice(1);
    const payload = JSON.parse(payloadJson);
    const db = new CollectionState(dbPath);
    const srcObj = { id: "src-2pc", provider: "TwoPhaseHost" };
    await publishBatch({
      fullPayload: payload,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-2pc"],
      stateDbPath: dbPath,
      logger: { log() {}, warn() {}, error() {} },
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
        if (mode === "exit-before-sqlite-commit") {
          process.exit(1);
        }
        const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
        db.commitBatch([plan], {
          startedAt: committed.generatedAt,
          summary: committed.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
        });
        // Exit IMMEDIATELY after SQLite COMMIT (without db.close(), leaving WAL uncheckpointed,
        // and before returning to publishBatch so .pending-commit.json stays in "prepared"!).
        process.exit(1);
      }
    });
  `;
  const runCrashChild = (args) =>
    new Promise((resolveProc, rejectProc) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", crashScript, ...args], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stderr = "";
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      child.on("error", rejectProc);
      child.on("close", (code) => resolveProc({ code, stderr }));
    });

  // First test exit BEFORE SQLite commit -> pending marker stays "prepared", SQLite still at $25 -> reconcile rolls back to $25!
  const beforeRes = await runCrashChild([
    dataDirA,
    v1PathA,
    dbPathA,
    "exit-before-sqlite-commit",
    JSON.stringify(p3)
  ]);
  assert.equal(beforeRes.code, 1);
  assert.equal(JSON.parse(readFileSync(join(dataDirA, "v2/.pending-commit.json"), "utf8")).state, "prepared");
  const recUncommitted = await reconcilePublishedState({ dataDir: dataDirA, v1OutputPath: v1PathA, logger: silent });
  assert.equal(recUncommitted.snapshotId, p2SnapId, "Uncommitted prepared marker must keep prior $25 baseline");
  assert.equal(JSON.parse(readFileSync(v1PathA, "utf8")).products[0].priceValue, 25);
  assert.equal(JSON.parse(dbA.db.prepare("SELECT record FROM products WHERE id='plan-2pc-1'").get().record).priceValue, 25);
  assert.equal(existsSync(join(dataDirA, "v2/.pending-commit.json")), false);

  // Now test exit IMMEDIATELY AFTER SQLite COMMIT (before returning -> pending marker is STILL "prepared"!)
  const afterRes = await runCrashChild([
    dataDirA,
    v1PathA,
    dbPathA,
    "exit-after-sqlite-commit",
    JSON.stringify(p3)
  ]);
  assert.equal(afterRes.code, 1);
  const pendingMidWindow = JSON.parse(readFileSync(join(dataDirA, "v2/.pending-commit.json"), "utf8"));
  assert.equal(pendingMidWindow.state, "prepared", "Marker must still be in prepared state before reconcile");
  assert.equal(JSON.parse(readFileSync(v1PathA, "utf8")).products[0].priceValue, 25, "products.json still at $25 before reconcile");
  assert.equal(JSON.parse(dbA.db.prepare("SELECT record FROM products WHERE id='plan-2pc-1'").get().record).priceValue, 35, "SQLite already committed $35");

  // Reconcile (even without explicit stateDbPath!) detects committed SQLite meta and rolls forward to $35!
  const recAfterCommit = await reconcilePublishedState({ dataDir: dataDirA, v1OutputPath: v1PathA, logger: silent });
  assert.equal(recAfterCommit.action, "repaired");
  assert.equal(recAfterCommit.rolledForward, true);
  assert.equal(recAfterCommit.snapshotId, pendingMidWindow.snapId);
  assert.equal(JSON.parse(readFileSync(v1PathA, "utf8")).products[0].priceValue, 35);
  assert.equal(JSON.parse(gunzipSync(readFileSync(`${v1PathA}.gz`)).toString("utf8")).products[0].priceValue, 35);
  assert.equal(JSON.parse(readFileSync(join(dataDirA, "v2/latest.json"), "utf8")).snapshotId, pendingMidWindow.snapId);
  assert.equal(JSON.parse(readFileSync(join(dataDirA, "v2/journal.json"), "utf8")).state, "completed");
  assert.equal(existsSync(join(dataDirA, "v2/.pending-commit.json")), false);
  assert.deepEqual(validateV2PublishedData({ dataDir: dataDirA, fullPayload: p3, v1Bytes: readFileSync(v1PathA) }), []);

  // (c) First-ever publish (no prior products.json) crashing right after SQLite commit MUST still roll forward!
  const dataDirFirst = join(dir, "case-first/data");
  const v1PathFirst = join(dataDirFirst, "products.json");
  const dbPathFirst = join(dataDirFirst, "state.sqlite");
  const firstRes = await runCrashChild([
    dataDirFirst,
    v1PathFirst,
    dbPathFirst,
    "exit-after-sqlite-commit",
    JSON.stringify(p1)
  ]);
  assert.equal(firstRes.code, 1);
  assert.equal(existsSync(v1PathFirst), false);
  const recFirst = await reconcilePublishedState({ dataDir: dataDirFirst, v1OutputPath: v1PathFirst, logger: silent });
  assert.equal(recFirst.action, "repaired");
  assert.equal(recFirst.rolledForward, true);
  assert.equal(JSON.parse(readFileSync(v1PathFirst, "utf8")).products[0].priceValue, 10);
  assert.deepEqual(validateV2PublishedData({ dataDir: dataDirFirst, fullPayload: p1, v1Bytes: readFileSync(v1PathFirst) }), []);
});

test("Final Go Re-Audit v3 (3): rejected stale crawl on completely unseeded SQLite DB with existing products.json performs ZERO SQLite writes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v3-unseeded-stale-"));
  const origFetch = globalThis.fetch;
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(join(dir, "data"), { recursive: true });
  const dbPath = join(dir, "data/state.sqlite");
  const v1Path = join(dir, "data/products.json");
  const sources = [
    {
      id: "src-unseeded",
      providerId: "unseeded",
      provider: "UnseededHost",
      category: "vps",
      adapter: "whmcs_group",
      url: "https://unseeded.example/store"
    }
  ];
  const annConfig = [
    {
      id: "feed-unseeded",
      name: "Unseeded Feed",
      trust: "official",
      kind: "rss",
      url: "https://news.unseeded.example/feed.xml",
      linkHosts: ["news.unseeded.example"]
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));
  writeFileSync(join(dir, "monitor/announcements.json"), JSON.stringify(annConfig));

  // Existing committed products.json has a strictly newer timestamp than our stale crawl!
  const futureIso = new Date(Date.now() + 120_000).toISOString();
  const futurePayload = {
    schemaVersion: 1,
    generatedAt: futureIso,
    publishedAt: futureIso,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: futureIso, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "src-unseeded-plan-1",
        sourceId: "src-unseeded",
        provider: "UnseededHost",
        providerId: "unseeded",
        category: "vps",
        adapter: "whmcs_group",
        sourceUrl: "https://unseeded.example/store",
        fetchedAt: futureIso,
        observedAt: futureIso,
        status: "available",
        statusLabel: "有货",
        stockCount: 3,
        price: "$42/月",
        priceValue: 42,
        currency: "USD",
        name: "Future Plan",
        orderUrl: "https://unseeded.example/cart.php?a=add&pid=42",
        evidence: "official",
        raw: { pid: "42" }
      })
    ]
  };
  await publishBatch({
    fullPayload: futurePayload,
    dataDir: join(dir, "data"),
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-unseeded"],
    logger: silent
  });

  // Pre-create completely empty/unseeded SQLite DB
  const initDb = new CollectionState(dbPath);
  initDb.close();

  const rssXml = `<rss version="2.0"><channel><item><guid>u-1</guid><title>Restock</title><link>https://news.unseeded.example/u1</link><pubDate>${new Date().toUTCString()}</pubDate><description><![CDATA[<a href="https://unseeded.example/cart.php?a=add&amp;pid=42">Buy</a>]]></description></item></channel></rss>`;
  globalThis.fetch = async (url) => {
    if (String(url).includes("news.unseeded.example")) {
      return new Response(rssXml, { status: 200 });
    }
    return new Response(
      '<div id="products"><div class="card"><h4>Stale Plan</h4><span class="price-cls">$15</span><a href="/cart.php?a=add&pid=42">Order Now</a></div></div>',
      { status: 200 }
    );
  };

  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: {
          MONITOR_STATE_DB: dbPath,
          MONITOR_ANNOUNCEMENTS: "1",
          MONITOR_FETCH_RETRIES: "0",
          MONITOR_CONCURRENCY: "1"
        },
        logger: silent,
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
      }),
    /cannot precede/i
  );

  // EVERY SINGLE TABLE in the unseeded DB MUST still have ZERO rows!
  const verifyDb = new CollectionState(dbPath);
  for (const table of ["meta", "products", "observations", "sources", "feeds", "announcements", "jobs", "runs"]) {
    assert.equal(
      verifyDb.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c,
      0,
      `Rejected stale crawl must write ZERO rows to unseeded SQLite table "${table}"`
    );
  }
  verifyDb.close();

  // Now verify a fresh crawl on a separate unseeded DB with an older existing products.json ->
  // MUST atomically commit seed + new batch + last_committed_publish inside commitBatch!
  const freshDir = join(dir, "fresh-unseeded");
  mkdirSync(join(freshDir, "monitor"), { recursive: true });
  mkdirSync(join(freshDir, "data"), { recursive: true });
  writeFileSync(join(freshDir, "monitor/sources.json"), JSON.stringify(sources));
  writeFileSync(join(freshDir, "monitor/announcements.json"), JSON.stringify(annConfig));
  const freshDbPath = join(freshDir, "data/state.sqlite");
  const freshV1Path = join(freshDir, "data/products.json");

  const pastIso = new Date(Date.now() - 120_000).toISOString();
  const pastPayload = {
    ...futurePayload,
    generatedAt: pastIso,
    publishedAt: pastIso,
    eventTracking: { startedAt: pastIso, retentionDays: 7, limit: 300 },
    products: futurePayload.products.map((p) => ({ ...p, fetchedAt: pastIso, observedAt: pastIso }))
  };
  await publishBatch({
    fullPayload: pastPayload,
    dataDir: join(freshDir, "data"),
    v1OutputPath: freshV1Path,
    expectedSourceIds: ["src-unseeded"],
    logger: silent
  });

  const freshPayload = await runCollection({
    cwd: freshDir,
    env: {
      MONITOR_STATE_DB: freshDbPath,
      MONITOR_ANNOUNCEMENTS: "1",
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(freshPayload.products.length >= 1, true);

  const seededDb = new CollectionState(freshDbPath);
  t.after(() => seededDb.close());
  assert.equal(seededDb.isSeeded(), true, "Fresh crawl must atomically mark DB seeded inside commitBatch");
  assert.ok(seededDb.lastCommittedPublish()?.snapshotId, "Fresh crawl must record last_committed_publish in meta");
  assert.ok(seededDb.db.prepare("SELECT COUNT(*) AS c FROM products").get().c >= 1);
  assert.ok(seededDb.db.prepare("SELECT COUNT(*) AS c FROM observations").get().c >= 1);
});

test("Final Go Re-Audit v3 (4): IPv6 IANA special-purpose blocks and strict allowUnresolvedForMockFetch in runner & whmcs-pid-watch", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v3-h7-ssrf-"));
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // (a) All IANA IPv6 special-purpose non-globally-routable ranges MUST be blocked
  const blockedIpv6 = [
    "::",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::127.0.0.1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:198.18.0.1",
    "::ffff:0:127.0.0.1",
    "64:ff9b::192.0.2.1",
    "64:ff9b:1::1",
    "100::1",
    "2001:0::1", // Teredo (2001::/23)
    "2001:2::1", // Benchmarking RFC 5180 (2001::/23)
    "2001:3::1", // AMT (2001::/23)
    "2001:4:112::1", // AS112 (2001::/23)
    "2001:10::1", // ORCHID (2001::/23)
    "2001:20::1", // ORCHIDv2 (2001::/23)
    "2001:1ff::1", // upper boundary of 2001::/23
    "2001:db8::1", // Documentation RFC 3849
    "2001:0db8:85a3::8a2e:370:7334",
    "2002:7f00:0001::1", // 6to4
    "3fff::1", // Documentation RFC 9637
    "3fff:0fff::1", // upper boundary of 3fff::/20
    "5f00::1", // SRv6
    "fc00::1", // ULA
    "fd12:3456:789a::1", // ULA
    "fe80::1", // Link-Local
    "fec0::1", // Site-Local
    "ff02::1" // Multicast
  ];
  for (const ip of blockedIpv6) {
    assert.equal(isPrivateOrInternalHost(ip), true, `IPv6 special-purpose address ${ip} MUST be blocked`);
    await assert.rejects(
      () =>
        validateSafeFetchDestination("https://v6check.example/store", {
          lookupImpl: async () => [{ address: ip, family: 6 }]
        }),
      /Blocked DNS resolution to private or internal IP/,
      `DNS resolving to ${ip} MUST be rejected`
    );
  }

  // Real public IPv6 addresses MUST remain allowed
  const allowedIpv6 = [
    "2001:200::1",
    "2001:470::1",
    "2001:4860:4860::8888",
    "2606:4700:4700::1111",
    "2a00:1450:4001:800::200e",
    "3fff:1000::1",
    "::ffff:93.184.216.34"
  ];
  for (const ip of allowedIpv6) {
    assert.equal(isPrivateOrInternalHost(ip), false, `Public IPv6 address ${ip} MUST remain allowed`);
    const okHref = await validateSafeFetchDestination("https://v6check.example/store", {
      lookupImpl: async () => [{ address: ip, family: 6 }]
    });
    assert.equal(okHref, "https://v6check.example/store");
  }

  // (b) runner.js MUST NOT auto-enable allowUnresolvedForMockFetch just because custom fetchImpl was passed,
  // AND MUST ignore allowUnresolvedForMockFetch: true when native globalThis.fetch is selected!
  mkdirSync(join(dir, "monitor"), { recursive: true });
  writeFileSync(
    join(dir, "monitor/sources.json"),
    JSON.stringify([
      {
        id: "src-enotfound",
        providerId: "enf",
        provider: "EnotfoundHost",
        category: "vps",
        adapter: "whmcs_group",
        url: "https://missing-host.example/store"
      }
    ])
  );
  const enotfoundLookup = async () => {
    const err = new Error("getaddrinfo ENOTFOUND missing-host.example");
    err.code = "ENOTFOUND";
    throw err;
  };

  let customFetchCalls = 0;
  const deniedPayload = await runCollection({
    cwd: dir,
    env: { MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "1" },
    logger: silent,
    fetchImpl: async () => {
      customFetchCalls += 1;
      return new Response('<div id="products"><div class="card"><h4>Plan</h4><span>$5</span><a href="/cart.php?a=add&pid=1">Order</a></div></div>', { status: 200 });
    },
    lookupImpl: enotfoundLookup
  });
  assert.equal(customFetchCalls, 0, "Custom fetchImpl WITHOUT allowUnresolvedForMockFetch: true MUST fail closed on ENOTFOUND");
  assert.equal(deniedPayload.products[0].status, "error");
  assert.match(deniedPayload.products[0].error, /ENOTFOUND/);

  // Explicit allowUnresolvedForMockFetch: true WITH native globalThis.fetch MUST STILL fail closed on ENOTFOUND!
  const nativeDeniedPayload = await runCollection({
    cwd: dir,
    env: { MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "1" },
    logger: silent,
    fetchImpl: globalThis.fetch,
    allowUnresolvedForMockFetch: true,
    lookupImpl: enotfoundLookup
  });
  assert.equal(nativeDeniedPayload.products[0].status, "error");
  assert.match(nativeDeniedPayload.products[0].error, /ENOTFOUND/);

  // Explicit allowUnresolvedForMockFetch: true WITH non-native mock fetchImpl permits ONLY ENOTFOUND
  let explicitMockCalls = 0;
  const allowedMockPayload = await runCollection({
    cwd: dir,
    env: { MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "1" },
    logger: silent,
    fetchImpl: async () => {
      explicitMockCalls += 1;
      return new Response(
        '<div id="products"><div class="card"><h4>Mock Plan</h4><span class="price-cls">$5</span><a href="/cart.php?a=add&pid=1">Order Now</a></div></div>',
        { status: 200 }
      );
    },
    allowUnresolvedForMockFetch: true,
    lookupImpl: enotfoundLookup
  });
  assert.equal(explicitMockCalls, 1);
  assert.equal(allowedMockPayload.products[0].status, "available");

  // (c) whmcs-pid-watch.js: custom fetchImpl without opt-in AND native fetch WITH opt-in BOTH fail closed on ENOTFOUND!
  const pidSource = {
    id: "pid-enotfound",
    providerId: "bwh",
    provider: "BWH",
    category: "vps",
    adapter: "whmcs_pid_watch",
    url: "https://missing-bwh.example/cart.php",
    requestIntervalMs: 0,
    plans: [{ pid: "159", name: "Test Plan" }]
  };
  const pidHelpersBase = {
    waitForRequestSlot: async () => {},
    userAgent: "TestAgent",
    isAntiBotResult: () => false,
    baseRecord: (s, _r, e) => ({ sourceId: s.id, ...e }),
    blockedRecord: (s, _r, reason) => ({ sourceId: s.id, status: "blocked", error: reason }),
    errorRecord: (s, err, e) => ({ sourceId: s.id, status: "error", error: err.message, ...e }),
    lookupImpl: enotfoundLookup
  };

  let pidCustomCalls = 0;
  const pidDeniedCustom = await monitorWhmcsPidWatch(pidSource, {
    ...pidHelpersBase,
    fetchImpl: async () => {
      pidCustomCalls += 1;
      return new Response("", { status: 200 });
    }
  });
  assert.equal(pidCustomCalls, 0);
  assert.equal(pidDeniedCustom[0].status, "error");
  assert.match(pidDeniedCustom[0].error, /ENOTFOUND/);

  const pidDeniedNative = await monitorWhmcsPidWatch(pidSource, {
    ...pidHelpersBase,
    fetchImpl: globalThis.fetch,
    allowUnresolvedForMockFetch: true
  });
  assert.equal(pidDeniedNative[0].status, "error");
  assert.match(pidDeniedNative[0].error, /ENOTFOUND/);
});

test("Final Go Re-Audit v3 (5): exited & terminated same-PID worker_threads never strand publish lock or Telegram state lock while live workers stay protected by heartbeat", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v3-worker-exit-locks-"));
  const lockModuleUrl = new URL("../src/lock.js", import.meta.url).href;
  const tgModuleUrl = new URL("../src/notify/telegram-broadcaster.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runWorker = (code, workerData) =>
    new Promise((resolve, reject) => {
      const w = new Worker(code, { eval: true, workerData });
      let lastMsg = null;
      w.on("message", (msg) => {
        lastMsg = msg;
      });
      w.on("error", reject);
      w.on("exit", (exitCode) => {
        if (exitCode !== 0) reject(new Error(`Worker exited with code ${exitCode}`));
        else resolve(lastMsg);
      });
    });

  // (a) process.exit(0) inside critical section AND normal worker return without release() ->
  // process.once("exit") IMMEDIATELY releases BOTH locks!
  const pubLockA = join(dir, "exit-case/.publish.lock");
  const tgDirA = join(dir, "exit-case/tg");
  await runWorker(
    `
      import { workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      await withPublishLock(workerData.pubLock, async () => {
        await acquireStateLock(workerData.tgDir, { lockName: ".tg-exit.lock", timeoutMs: 2000 });
        process.exit(0);
      }, { timeoutMs: 2000, retryMs: 15 });
    `,
    { pubLock: pubLockA, tgDir: tgDirA }
  );

  // Also test normal worker exit returning from module while still holding acquireStateLock (heartbeat timer must stay unref'd!)
  await runWorker(
    `
      import { workerData } from "node:worker_threads";
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      await acquireStateLock(workerData.tgDir, { lockName: ".tg-return.lock", timeoutMs: 2000, workerHeartbeatStaleMs: 5000 });
    `,
    { tgDir: tgDirA }
  );

  // Second worker reacquires ALL immediately (far faster than 5000ms heartbeat stale window!)
  const reacquiredExit = await runWorker(
    `
      import { parentPort, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      const started = Date.now();
      await withPublishLock(workerData.pubLock, async () => {
        const lock1 = await acquireStateLock(workerData.tgDir, { lockName: ".tg-exit.lock", timeoutMs: 1000, workerHeartbeatStaleMs: 5000 });
        const lock2 = await acquireStateLock(workerData.tgDir, { lockName: ".tg-return.lock", timeoutMs: 1000, workerHeartbeatStaleMs: 5000 });
        const owned = lock1.isOwned() && lock2.isOwned();
        lock2.release();
        lock1.release();
        parentPort.postMessage({ owned, elapsedMs: Date.now() - started });
      }, { timeoutMs: 1000, retryMs: 15, workerHeartbeatStaleMs: 5000 });
    `,
    { pubLock: pubLockA, tgDir: tgDirA }
  );
  assert.equal(reacquiredExit.owned, true);
  assert.ok(reacquiredExit.elapsedMs < 1000, `process.exit/return cleanup should release immediately (got ${reacquiredExit.elapsedMs}ms)`);

  // (b) Abrupt worker.terminate() inside critical section -> heartbeat stops -> second worker reclaims cleanly!
  const pubLockB = join(dir, "term-case/.publish.lock");
  const tgDirB = join(dir, "term-case/tg");
  let termAcquired;
  const termReady = new Promise((r) => {
    termAcquired = r;
  });
  const doomedWorker = new Worker(
    `
      import { parentPort, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      await withPublishLock(workerData.pubLock, async () => {
        await acquireStateLock(workerData.tgDir, { lockName: ".tg-term.lock", timeoutMs: 2000, workerHeartbeatStaleMs: 250 });
        parentPort.postMessage({ acquired: true });
        await new Promise(() => {});
      }, { timeoutMs: 2000, retryMs: 15, workerHeartbeatStaleMs: 250 });
    `,
    { eval: true, workerData: { pubLock: pubLockB, tgDir: tgDirB } }
  );
  doomedWorker.on("message", (m) => {
    if (m.acquired) termAcquired();
  });
  await termReady;
  await doomedWorker.terminate();

  const reacquiredTerm = await runWorker(
    `
      import { parentPort, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      await withPublishLock(workerData.pubLock, async () => {
        const lock = await acquireStateLock(workerData.tgDir, { lockName: ".tg-term.lock", timeoutMs: 2000, workerHeartbeatStaleMs: 250 });
        const owned = lock.isOwned();
        lock.release();
        parentPort.postMessage({ owned });
      }, { timeoutMs: 2000, retryMs: 20, workerHeartbeatStaleMs: 250 });
    `,
    { pubLock: pubLockB, tgDir: tgDirB }
  );
  assert.equal(reacquiredTerm.owned, true, "Terminated worker lock must be reclaimed after heartbeat expiry");

  // (c) LIVE sibling worker holding lock LONGER than workerHeartbeatStaleMs MUST keep refreshing heartbeat and NEVER be stolen!
  const pubLockC = join(dir, "live-hb-case/.publish.lock");
  const tgDirC = join(dir, "live-hb-case/tg");
  let liveReadyResolve;
  const liveReady = new Promise((r) => {
    liveReadyResolve = r;
  });
  const liveWorker = new Worker(
    `
      import { parentPort, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      await withPublishLock(workerData.pubLock, async () => {
        const lock = await acquireStateLock(workerData.tgDir, { lockName: ".tg-live.lock", timeoutMs: 2000, workerHeartbeatStaleMs: 180 });
        parentPort.postMessage({ phase: "acquired" });
        await new Promise((r) => setTimeout(r, 420));
        const stillOwned = lock.isOwned();
        const releaseAt = Date.now();
        lock.release();
        parentPort.postMessage({ phase: "done", stillOwned, releaseAt });
      }, { timeoutMs: 2000, retryMs: 15, workerHeartbeatStaleMs: 180 });
    `,
    { eval: true, workerData: { pubLock: pubLockC, tgDir: tgDirC } }
  );
  const liveDone = new Promise((resolve, reject) => {
    let finalMsg = null;
    liveWorker.on("message", (msg) => {
      if (msg.phase === "acquired") liveReadyResolve();
      else finalMsg = msg;
    });
    liveWorker.on("error", reject);
    liveWorker.on("exit", (code) => (code === 0 ? resolve(finalMsg) : reject(new Error(`Live worker exited ${code}`))));
  });

  await liveReady;
  const waiterRes = await runWorker(
    `
      import { parentPort, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      let acquiredAt = 0;
      await withPublishLock(workerData.pubLock, async () => {
        const lock = await acquireStateLock(workerData.tgDir, { lockName: ".tg-live.lock", timeoutMs: 2000, workerHeartbeatStaleMs: 180 });
        acquiredAt = Date.now();
        lock.release();
      }, { timeoutMs: 2000, retryMs: 20, workerHeartbeatStaleMs: 180 });
      parentPort.postMessage({ acquiredAt });
    `,
    { pubLock: pubLockC, tgDir: tgDirC }
  );
  const liveRes = await liveDone;
  assert.equal(liveRes.stillOwned, true, "Live worker refreshing heartbeat must keep lock ownership past workerHeartbeatStaleMs");
  assert.ok(waiterRes.acquiredAt >= liveRes.releaseAt, "Waiter must not enter critical section before live worker releases");
});

test("Final Go Re-Audit v3 (6): audit repair unions observations from BOTH audit/<source>.json AND audit/<source>.json.gz so .json.gz survivors are preserved", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v3-h3-gz-harvest-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const generatedAt = "2026-11-28T18:00:00.000Z";
  const payload = {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "src1-plan1",
        sourceId: "src1",
        provider: "ProviderOne",
        providerId: "p1",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://p1.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "库存 5",
        stockCount: 5,
        price: "$10/月",
        priceValue: 10,
        currency: "USD",
        name: "Plan 1",
        orderUrl: "https://p1.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      }),
      enrichProductSignals({
        id: "src1-plan2",
        sourceId: "src1",
        provider: "ProviderOne",
        providerId: "p1",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://p1.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "库存 2",
        stockCount: 2,
        price: "$20/月",
        priceValue: 20,
        currency: "USD",
        name: "Plan 2",
        orderUrl: "https://p1.example/cart.php?a=add&pid=2",
        evidence: "official",
        raw: { pid: "2" }
      })
    ]
  };

  const plan1Obs = [
    { at: "2026-11-28T18:00:00.000Z", status: "available", priceValue: 10, stockCount: 5 },
    { at: "2026-11-28T17:40:00.000Z", status: "available", priceValue: 11, stockCount: 4 }
  ];
  const plan2Obs = [
    { at: "2026-11-28T18:00:00.000Z", status: "available", priceValue: 20, stockCount: 2 },
    { at: "2026-11-28T17:40:00.000Z", status: "available", priceValue: 22, stockCount: 1 }
  ];

  const pub = await publishBatch({
    fullPayload: payload,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src1"],
    observationsByProduct: new Map([
      ["src1-plan1", plan1Obs],
      ["src1-plan2", plan2Obs]
    ]),
    logger: silent
  });

  const auditJsonPath = join(dataDir, "snapshots", pub.snapshotId, "audit/src1.json");
  const auditGzPath = `${auditJsonPath}.gz`;

  // Remove src1-plan2 ONLY from audit/src1.json while audit/src1.json.gz STILL has src1-plan2 and its 2 observations!
  const damaged = JSON.parse(readFileSync(auditJsonPath, "utf8"));
  delete damaged.records["src1-plan2"];
  writeFileSync(auditJsonPath, `${JSON.stringify(damaged)}\n`);

  const rec = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    logger: silent
  });
  assert.equal(rec.action, "repaired");

  const repairedJson = JSON.parse(readFileSync(auditJsonPath, "utf8"));
  const repairedGz = JSON.parse(gunzipSync(readFileSync(auditGzPath)).toString("utf8"));
  assert.deepEqual(
    repairedJson.records["src1-plan2"].observations,
    plan2Obs,
    "Repaired audit/<source>.json MUST preserve all 2 observations recovered from .json.gz"
  );
  assert.deepEqual(
    repairedGz.records["src1-plan2"].observations,
    plan2Obs,
    "Repaired audit/<source>.json.gz MUST preserve all 2 observations"
  );
  assert.deepEqual(repairedJson.records["src1-plan1"].observations, plan1Obs);
  assert.deepEqual(repairedGz.records["src1-plan1"].observations, plan1Obs);
});

test("Final Go Re-Audit v4 (1 / H1): locked SQLite during recovery with prepared .pending-commit.json fails closed without deleting staged files or completing journal, then rolls forward once unlocked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v4-h1-locked-recovery-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const dbPath = join(dataDir, "state.sqlite");
  const silent = { log() {}, warn() {}, error() {} };
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t1 = "2026-11-29T01:00:00.000Z";
  const t2 = "2026-11-29T01:20:00.000Z";
  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-h1-1",
        sourceId: "src-h1",
        provider: "H1Host",
        providerId: "h1host",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://h1.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "H1 Plan",
        orderUrl: "https://h1.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ]
  });

  // 1) Commit initial $10 baseline cleanly
  const p1 = makePayload(t1, 10);
  const dbInit = new CollectionState(dbPath);
  const srcObj = { id: "src-h1", provider: "H1Host" };
  await publishBatch({
    fullPayload: p1,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-h1"],
    stateDbPath: dbPath,
    logger: silent,
    commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
      const plan = dbInit.planSource(srcObj, payload.products, t1, t1);
      dbInit.commitBatch([plan], {
        startedAt: t1,
        summary: payload.summary,
        publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
      });
    }
  });
  dbInit.close();
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 10);

  // 2) Child process commits $25 to SQLite and exits IMMEDIATELY while .pending-commit.json is still "prepared"
  const p2 = makePayload(t2, 25);
  const crashScript = `
    import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
    const [dataDir, v1Path, dbPath, payloadJson] = process.argv.slice(1);
    const payload = JSON.parse(payloadJson);
    const db = new CollectionState(dbPath);
    const srcObj = { id: "src-h1", provider: "H1Host" };
    await publishBatch({
      fullPayload: payload,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-h1"],
      stateDbPath: dbPath,
      logger: { log() {}, warn() {}, error() {} },
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
        const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
        db.commitBatch([plan], {
          startedAt: committed.generatedAt,
          summary: committed.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
        });
        process.exit(1);
      }
    });
  `;
  const crashRes = await new Promise((resolveProc, rejectProc) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", crashScript, dataDir, v1Path, dbPath, JSON.stringify(p2)],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    child.on("error", rejectProc);
    child.on("close", (code) => resolveProc({ code }));
  });
  assert.equal(crashRes.code, 1);

  const pendingPath = join(dataDir, "v2/.pending-commit.json");
  const pendingBefore = JSON.parse(readFileSync(pendingPath, "utf8"));
  assert.equal(pendingBefore.state, "prepared");
  const stagedV1Path = join(dataDir, "v2", pendingBefore.stagedV1File);
  const stagedV1GzPath = `${stagedV1Path}.gz`;
  assert.equal(existsSync(stagedV1Path), true);
  assert.equal(existsSync(stagedV1GzPath), true);
  const journalBefore = JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8"));
  assert.notEqual(journalBefore.state, "completed");

  // 3) Hold an exclusive SQLite lock so checkSqliteCommittedPublish hits SQLITE_BUSY
  const locker = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      locker.exec("ROLLBACK;");
    } catch {
      // ignore if already rolled back
    }
    try {
      locker.close();
    } catch {
      // ignore
    }
  });
  locker.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  locker.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run("lock_probe", "1");

  // Reconcile MUST fail closed without deleting .pending-commit.json, staged $25 files, or completing journal.json!
  await assert.rejects(
    () =>
      reconcilePublishedState({
        dataDir,
        v1OutputPath: v1Path,
        stateDbPath: dbPath,
        sqliteBusyTimeoutMs: 120,
        logger: silent
      }),
    /Failed to verify SQLite commit record|locked|busy/i
  );
  assert.equal(existsSync(pendingPath), true, ".pending-commit.json MUST survive locked SQLite recovery error");
  assert.equal(JSON.parse(readFileSync(pendingPath, "utf8")).state, "prepared");
  assert.equal(existsSync(stagedV1Path), true, "Staged v1 JSON MUST survive locked SQLite recovery error");
  assert.equal(existsSync(stagedV1GzPath), true, "Staged v1 GZ MUST survive locked SQLite recovery error");
  const journalWhileLocked = JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8"));
  assert.equal(
    journalWhileLocked.state,
    journalBefore.state,
    "journal.json MUST NOT be overwritten with 'completed' when pending commit verification fails"
  );
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 10);

  // publishBatch MUST also fail closed while SQLite is locked without wiping pending files
  await assert.rejects(
    () =>
      publishBatch({
        fullPayload: makePayload("2026-11-29T01:40:00.000Z", 30),
        dataDir,
        v1OutputPath: v1Path,
        expectedSourceIds: ["src-h1"],
        stateDbPath: dbPath,
        sqliteBusyTimeoutMs: 120,
        logger: silent
      }),
    /Failed to verify SQLite commit record|locked|busy/i
  );
  assert.equal(existsSync(pendingPath), true);
  assert.equal(existsSync(stagedV1Path), true);

  // 4) Release exclusive SQLite lock -> next reconcile MUST roll forward cleanly to $25!
  locker.exec("ROLLBACK;");
  locker.close();

  const recAfterUnlock = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    stateDbPath: dbPath,
    logger: silent
  });
  assert.equal(recAfterUnlock.action, "repaired");
  assert.equal(recAfterUnlock.rolledForward, true);
  assert.equal(recAfterUnlock.snapshotId, pendingBefore.snapId);
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 25);
  assert.equal(JSON.parse(gunzipSync(readFileSync(`${v1Path}.gz`)).toString("utf8")).products[0].priceValue, 25);
  assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/latest.json"), "utf8")).snapshotId, pendingBefore.snapId);
  assert.equal(JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8")).state, "completed");
  assert.equal(existsSync(pendingPath), false);
  assert.equal(existsSync(stagedV1Path), false);
  assert.deepEqual(validateV2PublishedData({ dataDir, fullPayload: p2, v1Bytes: readFileSync(v1Path) }), []);

  // 5) Absent DB file (ENOENT) cleanly treats prepared marker as uncommitted without throwing
  const absentDir = join(dir, "absent-db/data");
  const absentV1Path = join(absentDir, "products.json");
  await publishBatch({
    fullPayload: p1,
    dataDir: absentDir,
    v1OutputPath: absentV1Path,
    expectedSourceIds: ["src-h1"],
    logger: silent
  });
  const fakeStagedFile = `.staged-v1-${pendingBefore.snapId}.json`;
  writeFileSync(join(absentDir, "v2", fakeStagedFile), `${JSON.stringify(p2, null, 2)}\n`);
  writeFileSync(
    join(absentDir, "v2/.pending-commit.json"),
    JSON.stringify({
      schemaVersion: 2,
      state: "prepared",
      snapId: pendingBefore.snapId,
      v1Sha256: pendingBefore.v1Sha256,
      generatedAt: t2,
      stagedV1File: fakeStagedFile,
      stateDbPath: join(dir, "does-not-exist.sqlite")
    })
  );
  const recAbsent = await reconcilePublishedState({
    dataDir: absentDir,
    v1OutputPath: absentV1Path,
    logger: silent
  });
  assert.equal(recAbsent.action, "clean");
  assert.equal(JSON.parse(readFileSync(absentV1Path, "utf8")).products[0].priceValue, 10);
  assert.equal(existsSync(join(absentDir, "v2/.pending-commit.json")), false);
});

test("Final Go Re-Audit v4 (2 / H6): legacy DB migration with pre-upgrade ownership transfer ([10, 99]) followed by unchanged verified $10 crawl publishes [$10] (never [] or [10, 99])", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v4-h6-legacy-obs-"));
  const legacyDbPath = join(dir, "legacy-transfer.sqlite");
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t0 = "2026-11-29T02:00:00.000Z";
  const t1 = "2026-11-29T02:10:00.000Z";
  const t2 = "2026-11-29T02:20:00.000Z";
  const t3 = "2026-11-29T02:40:00.000Z";

  const sharedHardware = "2 vCPU / 2GB RAM / 40GB NVMe";
  const sharedOrderUrl = "https://new-owner.example/cart.php?a=add&pid=77";

  const makeCurrentRow = (at) =>
    enrichProductSignals({
      id: "legacy-transfer-1",
      sourceId: "src-new",
      provider: "NewHost",
      providerId: "newhost",
      category: "vps",
      adapter: "public_catalog",
      sourceUrl: "https://new-owner.example/",
      fetchedAt: at,
      observedAt: at,
      status: "available",
      statusLabel: "库存 4",
      stockCount: 4,
      price: "$10/月",
      priceValue: 10,
      currency: "USD",
      name: "Shared Plan",
      hardware: sharedHardware,
      orderUrl: sharedOrderUrl,
      evidence: "official",
      raw: { pid: "77" }
    });

  // 1) Construct legacy 3-column SQLite DB (no source_id column in observations)
  //    where src-old wrote $99 at t0, then src-new took over at $10 at t1.
  const rawLegacy = new DatabaseSync(legacyDbPath);
  rawLegacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE products (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, pid TEXT,
      record TEXT NOT NULL, last_seen TEXT NOT NULL, last_attempt TEXT, last_verified TEXT, last_known_status TEXT);
    CREATE TABLE sources (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE feeds (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE announcements (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, item_key TEXT NOT NULL,
      content_hash TEXT NOT NULL, record TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
      UNIQUE(source_id,item_key));
    CREATE TABLE jobs (url TEXT PRIMARY KEY, source_id TEXT NOT NULL, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', result TEXT);
    CREATE TABLE runs (started_at TEXT PRIMARY KEY, finished_at TEXT, summary TEXT);
    CREATE TABLE observations (product_id TEXT NOT NULL, at TEXT NOT NULL, record TEXT NOT NULL,
      UNIQUE(product_id,at,record));
  `);
  const preUpgradeProductRecord = {
    ...makeCurrentRow(t1),
    verification: {
      observedAt: t1,
      attemptedAt: t1,
      verifiedAt: t1,
      lastKnownStatus: "available",
      lastVerifiedQuote: { price: "$10/月", priceValue: 10, currency: "USD", at: t1 },
      state: "verified",
      priceKind: "observed"
    }
  };
  rawLegacy
    .prepare("INSERT INTO products VALUES(?,?,?,?,?,?,?,?)")
    .run("legacy-transfer-1", "src-new", "77", JSON.stringify(preUpgradeProductRecord), t1, t1, t1, "available");
  rawLegacy.prepare("INSERT INTO observations VALUES(?,?,?)").run(
    "legacy-transfer-1",
    t0,
    JSON.stringify({
      status: "available",
      stockCount: 3,
      price: "$99/月",
      priceValue: 99,
      priceKind: "observed",
      hardware: sharedHardware,
      orderUrl: "https://old-owner.example/cart.php?a=add&pid=77"
    })
  );
  rawLegacy.prepare("INSERT INTO observations VALUES(?,?,?)").run(
    "legacy-transfer-1",
    t1,
    JSON.stringify({
      status: "available",
      stockCount: 4,
      price: "$10/月",
      priceValue: 10,
      priceKind: "observed",
      hardware: sharedHardware,
      orderUrl: sharedOrderUrl
    })
  );
  rawLegacy.close();

  // 2) Open migrated DB -> both legacy rows stay source_id IS NULL (no cross-owner bleed)
  const db = new CollectionState(legacyDbPath);
  t.after(() => db.close());
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS c FROM observations WHERE product_id=? AND source_id IS NULL").get("legacy-transfer-1").c,
    2
  );
  assert.equal(db.recentObservationsByProduct(10).get("legacy-transfer-1"), undefined);

  // 3) Next crawl: UNCHANGED verified $10 record for src-new at t2
  const newSource = { id: "src-new", provider: "NewHost" };
  const unchangedRowT2 = makeCurrentRow(t2);
  const planT2 = db.planSource(newSource, [unchangedRowT2], t2, t2);
  assert.ok(
    planT2.productPlans[0].observation,
    "Unchanged verified crawl for owner with 0 attributed observations MUST record a verified observation"
  );
  assert.equal(planT2.productPlans[0].observation.sourceId, "src-new");

  const previewObs = db.previewRecentObservationsByProduct([planT2], 10);
  assert.deepEqual(
    (previewObs.get("legacy-transfer-1") || []).map((o) => o.priceValue),
    [10],
    "Preview audit observations MUST publish [$10] (never [] and never [10, 99])"
  );

  // 4) Publish batch end-to-end and verify audit shard + SQLite both hold [$10] with 0 legacy NULL rows
  const payloadT2 = {
    schemaVersion: 1,
    generatedAt: t2,
    publishedAt: t2,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: t2, retentionDays: 7, limit: 300 },
    events: [],
    products: planT2.records
  };
  const pub = await publishBatch({
    fullPayload: payloadT2,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-new"],
    observationsByProduct: previewObs,
    stateDbPath: legacyDbPath,
    logger: silent,
    commitState({ snapshotId, v1Sha256, snapshotSha256 }) {
      db.commitBatch([planT2], {
        startedAt: t2,
        summary: payloadT2.summary,
        publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t2 }
      });
    }
  });

  const auditJson = JSON.parse(
    readFileSync(join(dataDir, "snapshots", pub.snapshotId, "audit/src-new.json"), "utf8")
  );
  assert.deepEqual(
    auditJson.records["legacy-transfer-1"].observations.map((o) => o.priceValue),
    [10],
    "Published audit shard MUST contain [$10]"
  );
  assert.deepEqual(
    (db.recentObservationsByProduct(10).get("legacy-transfer-1") || []).map((o) => o.priceValue),
    [10],
    "Committed SQLite observations MUST contain [$10]"
  );
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS c FROM observations WHERE product_id=? AND source_id IS NULL").get("legacy-transfer-1").c,
    0,
    "Legacy unattributed source_id IS NULL observations must be purged on write"
  );

  // 5) Subsequent unchanged verified $10 crawl at t3 MUST NOT spam duplicate observations
  const planT3 = db.planSource(newSource, [makeCurrentRow(t3)], t3, t3);
  assert.equal(planT3.productPlans[0].observation, null);
  db.commitBatch([planT3], { startedAt: t3, summary: payloadT2.summary });
  assert.deepEqual(
    (db.recentObservationsByProduct(10).get("legacy-transfer-1") || []).map((o) => o.priceValue),
    [10]
  );
});

test("Final Go Re-Audit v4 (3 / H2+M8): kernel-level liveness protects same-PID worker_threads during 3.5s synchronous Atomics.wait in BOTH publish & Telegram locks while process.exit(0) and worker.terminate() reclaim immediately", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v4-h2-kernel-liveness-"));
  const lockModuleUrl = new URL("../src/lock.js", import.meta.url).href;
  const tgModuleUrl = new URL("../src/notify/telegram-broadcaster.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runWorker = (code, workerData) =>
    new Promise((resolve, reject) => {
      const w = new Worker(code, { eval: true, workerData });
      let lastMsg = null;
      w.on("message", (msg) => {
        lastMsg = msg;
      });
      w.on("error", reject);
      w.on("exit", (exitCode) => {
        if (exitCode !== 0) reject(new Error(`Worker exited with code ${exitCode}`));
        else resolve(lastMsg);
      });
    });

  // (a) 3.5-second synchronous Atomics.wait (exceeding default 2,000ms heartbeat!) inside BOTH locks:
  //     contending sibling worker MUST wait full 3.5s, 0 overlap, holder isOwned() === true at end!
  const syncPubLock = join(dir, "sync-block/.publish.lock");
  const syncTgDir = join(dir, "sync-block/tg");
  let syncHolderAcquired;
  const syncHolderReady = new Promise((r) => {
    syncHolderAcquired = r;
  });
  const syncHolderWorker = new Worker(
    `
      import { parentPort, threadId, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      await withPublishLock(workerData.pubLock, async () => {
        const tgLock = await acquireStateLock(workerData.tgDir, {
          lockName: ".tg-sync-wait.lock",
          timeoutMs: 8000
        });
        parentPort.postMessage({ phase: "acquired", pid: process.pid, threadId });
        const sab = new Int32Array(new SharedArrayBuffer(4));
        const waitStart = Date.now();
        Atomics.wait(sab, 0, 0, 3500);
        const syncWaitMs = Date.now() - waitStart;
        const ownedAfterSyncWait = tgLock.isOwned();
        const exitAt = Date.now();
        tgLock.release();
        parentPort.postMessage({
          phase: "done",
          pid: process.pid,
          threadId,
          syncWaitMs,
          ownedAfterSyncWait,
          exitAt
        });
      }, { timeoutMs: 8000, retryMs: 15 });
    `,
    { eval: true, workerData: { pubLock: syncPubLock, tgDir: syncTgDir } }
  );
  const syncHolderDone = new Promise((resolve, reject) => {
    let finalMsg = null;
    syncHolderWorker.on("message", (msg) => {
      if (msg.phase === "acquired") syncHolderAcquired(msg);
      else finalMsg = msg;
    });
    syncHolderWorker.on("error", reject);
    syncHolderWorker.on("exit", (code) =>
      code === 0 ? resolve(finalMsg) : reject(new Error(`Sync holder exited ${code}`))
    );
  });

  await syncHolderReady;
  const syncContenderRes = await runWorker(
    `
      import { parentPort, threadId, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      const started = Date.now();
      let enterAt = 0;
      let owned = false;
      await withPublishLock(workerData.pubLock, async () => {
        const tgLock = await acquireStateLock(workerData.tgDir, {
          lockName: ".tg-sync-wait.lock",
          timeoutMs: 8000
        });
        enterAt = Date.now();
        owned = tgLock.isOwned();
        tgLock.release();
      }, { timeoutMs: 8000, retryMs: 15 });
      parentPort.postMessage({
        pid: process.pid,
        threadId,
        enterAt,
        waitedMs: enterAt - started,
        owned
      });
    `,
    { pubLock: syncPubLock, tgDir: syncTgDir }
  );
  const syncHolderRes = await syncHolderDone;

  assert.equal(syncHolderRes.pid, process.pid);
  assert.equal(syncContenderRes.pid, process.pid);
  assert.notEqual(syncHolderRes.threadId, syncContenderRes.threadId);
  assert.ok(syncHolderRes.syncWaitMs >= 3400, `Expected >=3400ms Atomics.wait, got ${syncHolderRes.syncWaitMs}ms`);
  assert.equal(
    syncHolderRes.ownedAfterSyncWait,
    true,
    "Holder tgLock.isOwned() MUST remain true after 3.5s synchronous Atomics.wait"
  );
  assert.equal(syncContenderRes.owned, true);
  assert.ok(
    syncContenderRes.enterAt >= syncHolderRes.exitAt,
    `ZERO overlap required across 3.5s Atomics.wait: holderExit=${syncHolderRes.exitAt}, contenderEnter=${syncContenderRes.enterAt}`
  );
  assert.ok(
    syncContenderRes.waitedMs >= 3200,
    `Contender must wait out the full 3.5s synchronous work (waited ${syncContenderRes.waitedMs}ms)`
  );
  assert.equal(
    readdirSync(join(dir, "sync-block")).filter((n) => n.startsWith(".lock-guard.")).length,
    0,
    "Publish lock guard files must be cleaned up on release"
  );
  assert.equal(
    readdirSync(syncTgDir).filter((n) => n.startsWith(".lock-guard.")).length,
    0,
    "Telegram lock guard files must be cleaned up on release"
  );

  // (b) Abrupt worker.terminate() mid-CPU-spin inside BOTH locks (with 10,000ms heartbeat fallback!) ->
  //     sibling worker detects closed liveness guard IMMEDIATELY and reclaims BOTH locks in <200ms!
  const termPubLock = join(dir, "term-fast/.publish.lock");
  const termTgDir = join(dir, "term-fast/tg");
  let termAcquired;
  const termReady = new Promise((r) => {
    termAcquired = r;
  });
  const spinningWorker = new Worker(
    `
      import { parentPort, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      await withPublishLock(workerData.pubLock, async () => {
        await acquireStateLock(workerData.tgDir, {
          lockName: ".tg-term-fast.lock",
          timeoutMs: 2000,
          workerHeartbeatStaleMs: 10000
        });
        parentPort.postMessage({ acquired: true });
        while (true) {}
      }, { timeoutMs: 2000, retryMs: 15, workerHeartbeatStaleMs: 10000 });
    `,
    { eval: true, workerData: { pubLock: termPubLock, tgDir: termTgDir } }
  );
  spinningWorker.on("message", (m) => {
    if (m.acquired) termAcquired();
  });
  await termReady;
  await spinningWorker.terminate();

  const fastReclaimTerm = await runWorker(
    `
      import { parentPort, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      const started = Date.now();
      let owned = false;
      let elapsedMs = 0;
      await withPublishLock(workerData.pubLock, async () => {
        const tgLock = await acquireStateLock(workerData.tgDir, {
          lockName: ".tg-term-fast.lock",
          timeoutMs: 2000,
          workerHeartbeatStaleMs: 10000
        });
        elapsedMs = Date.now() - started;
        owned = tgLock.isOwned();
        tgLock.release();
      }, { timeoutMs: 2000, retryMs: 15, workerHeartbeatStaleMs: 10000 });
      parentPort.postMessage({ owned, elapsedMs });
    `,
    { pubLock: termPubLock, tgDir: termTgDir }
  );
  assert.equal(fastReclaimTerm.owned, true);
  assert.ok(
    fastReclaimTerm.elapsedMs < 200,
    `worker.terminate() reclaim must happen immediately via kernel guard, not 10s heartbeat (took ${fastReclaimTerm.elapsedMs}ms)`
  );

  // (c) process.exit(0) inside critical section -> immediate reclaim (<200ms)
  const exitPubLock = join(dir, "exit-fast/.publish.lock");
  const exitTgDir = join(dir, "exit-fast/tg");
  await runWorker(
    `
      import { workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      await withPublishLock(workerData.pubLock, async () => {
        await acquireStateLock(workerData.tgDir, {
          lockName: ".tg-exit-fast.lock",
          timeoutMs: 2000,
          workerHeartbeatStaleMs: 10000
        });
        process.exit(0);
      }, { timeoutMs: 2000, retryMs: 15, workerHeartbeatStaleMs: 10000 });
    `,
    { pubLock: exitPubLock, tgDir: exitTgDir }
  );
  const fastReclaimExit = await runWorker(
    `
      import { parentPort, workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      const started = Date.now();
      let owned = false;
      let elapsedMs = 0;
      await withPublishLock(workerData.pubLock, async () => {
        const tgLock = await acquireStateLock(workerData.tgDir, {
          lockName: ".tg-exit-fast.lock",
          timeoutMs: 2000,
          workerHeartbeatStaleMs: 10000
        });
        elapsedMs = Date.now() - started;
        owned = tgLock.isOwned();
        tgLock.release();
      }, { timeoutMs: 2000, retryMs: 15, workerHeartbeatStaleMs: 10000 });
      parentPort.postMessage({ owned, elapsedMs });
    `,
    { pubLock: exitPubLock, tgDir: exitTgDir }
  );
  assert.equal(fastReclaimExit.owned, true);
  assert.ok(fastReclaimExit.elapsedMs < 200, `process.exit(0) reclaim took ${fastReclaimExit.elapsedMs}ms`);

  // (d) Legacy row without liveness_guard column populated safely falls back to heartbeat_at check!
  const legacyDir = join(dir, "legacy-fallback");
  const legacyPubLock = join(legacyDir, ".publish.lock");
  const legacyTgDir = join(legacyDir, "tg");
  mkdirSync(legacyTgDir, { recursive: true });
  const pubDb = new DatabaseSync(join(legacyDir, ".publish-locks.sqlite"));
  pubDb.exec(`
    CREATE TABLE publish_locks (
      name TEXT PRIMARY KEY,
      pid INTEGER NOT NULL,
      thread_id INTEGER,
      token TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      heartbeat_at INTEGER
    );
  `);
  const freshNow = Date.now();
  pubDb
    .prepare("INSERT INTO publish_locks VALUES (?, ?, ?, ?, ?, ?)")
    .run(".publish.lock", process.pid, 99999, `pid=${process.pid}:tid=99999:legacy-fresh`, freshNow, freshNow);
  pubDb.close();

  const tgDb = new DatabaseSync(join(legacyTgDir, ".state-locks.sqlite"));
  tgDb.exec(`
    CREATE TABLE state_locks (
      name TEXT PRIMARY KEY,
      pid INTEGER NOT NULL,
      thread_id INTEGER,
      token TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      heartbeat_at INTEGER
    );
  `);
  tgDb
    .prepare("INSERT INTO state_locks VALUES (?, ?, ?, ?, ?, ?)")
    .run(".tg-legacy.lock", process.pid, 99999, `pid=${process.pid}:tid=99999:legacy-fresh`, freshNow, freshNow);
  tgDb.close();

  // Fresh legacy row without liveness_guard MUST NOT be stolen before workerHeartbeatStaleMs!
  await assert.rejects(
    () =>
      withPublishLock(legacyPubLock, async () => {}, {
        timeoutMs: 120,
        retryMs: 20,
        workerHeartbeatStaleMs: 2_000
      }),
    /Timed out waiting for single-writer publish lock/
  );
  await assert.rejects(
    () =>
      acquireStateLock(legacyTgDir, {
        lockName: ".tg-legacy.lock",
        timeoutMs: 120,
        workerHeartbeatStaleMs: 2_000
      }),
    /Timed out waiting for exclusive state lock/
  );

  // Stale legacy row without liveness_guard IS safely reclaimed!
  let legacyPubRan = false;
  await withPublishLock(
    legacyPubLock,
    async () => {
      legacyPubRan = true;
    },
    { timeoutMs: 1000, retryMs: 20, workerHeartbeatStaleMs: 100 }
  );
  assert.equal(legacyPubRan, true);
  const reclaimedLegacyTg = await acquireStateLock(legacyTgDir, {
    lockName: ".tg-legacy.lock",
    timeoutMs: 1000,
    workerHeartbeatStaleMs: 100
  });
  assert.equal(reclaimedLegacyTg.isOwned(), true);
  reclaimedLegacyTg.release();
});

test("Final Go Re-Audit v5 (1): EACCES on .pending-commit.json, staged v1 JSON, or data/v2 fails closed without deleting recovery data and rolls forward $25 once permissions are restored", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v5-1-eacces-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const dbPath = join(dataDir, "state.sqlite");
  const silent = { log() {}, warn() {}, error() {} };
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;
  const v2Dir = join(dataDir, "v2");
  const pendingPath = join(v2Dir, ".pending-commit.json");
  let stagedV1Path = null;
  t.after(() => {
    for (const [p, mode] of [
      [v2Dir, 0o755],
      [pendingPath, 0o644],
      [stagedV1Path, 0o644]
    ]) {
      if (!p) continue;
      try {
        chmodSync(p, mode);
      } catch {
        // ignore if already removed
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const t1 = "2026-11-29T03:00:00.000Z";
  const t2 = "2026-11-29T03:20:00.000Z";
  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v5-1",
        sourceId: "src-v5",
        provider: "V5Host",
        providerId: "v5host",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v5.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V5 Plan",
        orderUrl: "https://v5.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ]
  });

  // 1) Commit initial $10 baseline
  const p1 = makePayload(t1, 10);
  const dbInit = new CollectionState(dbPath);
  const srcObj = { id: "src-v5", provider: "V5Host" };
  await publishBatch({
    fullPayload: p1,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v5"],
    stateDbPath: dbPath,
    logger: silent,
    commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
      const plan = dbInit.planSource(srcObj, payload.products, t1, t1);
      dbInit.commitBatch([plan], {
        startedAt: t1,
        summary: payload.summary,
        publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
      });
    }
  });
  dbInit.close();

  // 2) Child commits $25 to SQLite and exits while .pending-commit.json is "prepared"
  const p2 = makePayload(t2, 25);
  const crashScript = `
    import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
    const [dataDir, v1Path, dbPath, payloadJson] = process.argv.slice(1);
    const payload = JSON.parse(payloadJson);
    const db = new CollectionState(dbPath);
    const srcObj = { id: "src-v5", provider: "V5Host" };
    await publishBatch({
      fullPayload: payload,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-v5"],
      stateDbPath: dbPath,
      logger: { log() {}, warn() {}, error() {} },
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
        const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
        db.commitBatch([plan], {
          startedAt: committed.generatedAt,
          summary: committed.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
        });
        process.exit(1);
      }
    });
  `;
  const crashRes = await new Promise((resolveProc, rejectProc) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", crashScript, dataDir, v1Path, dbPath, JSON.stringify(p2)],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    child.on("error", rejectProc);
    child.on("close", (code) => resolveProc({ code }));
  });
  assert.equal(crashRes.code, 1);

  const pendingBefore = JSON.parse(readFileSync(pendingPath, "utf8"));
  assert.equal(pendingBefore.state, "prepared");
  stagedV1Path = join(v2Dir, pendingBefore.stagedV1File);
  const stagedV1GzPath = `${stagedV1Path}.gz`;
  const journalPath = join(v2Dir, "journal.json");
  const journalBefore = JSON.parse(readFileSync(journalPath, "utf8"));
  assert.notEqual(journalBefore.state, "completed");

  // 3a) chmod 0000 on .pending-commit.json -> MUST throw fail-closed without deleting anything!
  chmodSync(pendingPath, 0o000);
  await assert.rejects(
    () => reconcilePublishedState({ dataDir, v1OutputPath: v1Path, stateDbPath: dbPath, logger: silent }),
    /Failed to read pending commit marker|EACCES|permission denied/i
  );
  chmodSync(pendingPath, 0o644);
  assert.equal(existsSync(pendingPath), true, ".pending-commit.json MUST survive EACCES");
  assert.equal(existsSync(stagedV1Path), true, "Staged v1 JSON MUST survive marker EACCES");
  assert.equal(existsSync(stagedV1GzPath), true, "Staged v1 GZ MUST survive marker EACCES");
  assert.equal(JSON.parse(readFileSync(journalPath, "utf8")).state, journalBefore.state);
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 10);

  // 3b) chmod 0000 on data/v2 dir -> statSync(markerPath) MUST throw fail-closed without touching anything!
  chmodSync(v2Dir, 0o000);
  await assert.rejects(
    () => reconcilePublishedState({ dataDir, v1OutputPath: v1Path, stateDbPath: dbPath, logger: silent }),
    /Failed to stat pending commit marker|EACCES|permission denied/i
  );
  chmodSync(v2Dir, 0o755);
  assert.equal(existsSync(pendingPath), true, ".pending-commit.json MUST survive v2 dir EACCES");
  assert.equal(existsSync(stagedV1Path), true, "Staged v1 JSON MUST survive v2 dir EACCES");
  assert.equal(JSON.parse(readFileSync(journalPath, "utf8")).state, journalBefore.state);

  // 3c) chmod 0000 on staged v1 JSON -> MUST throw fail-closed without deleting marker or staged files!
  chmodSync(stagedV1Path, 0o000);
  await assert.rejects(
    () => reconcilePublishedState({ dataDir, v1OutputPath: v1Path, stateDbPath: dbPath, logger: silent }),
    /Failed to read staged v1 payload|EACCES|permission denied/i
  );
  chmodSync(stagedV1Path, 0o644);
  assert.equal(existsSync(pendingPath), true, ".pending-commit.json MUST survive staged v1 EACCES");
  assert.equal(existsSync(stagedV1Path), true, "Staged v1 JSON MUST survive staged v1 EACCES");
  assert.equal(existsSync(stagedV1GzPath), true, "Staged v1 GZ MUST survive staged v1 EACCES");
  assert.equal(JSON.parse(readFileSync(journalPath, "utf8")).state, journalBefore.state);
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 10);

  // 4) With permissions restored, next reconcile MUST roll forward cleanly to $25!
  const recovered = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    stateDbPath: dbPath,
    logger: silent
  });
  assert.equal(recovered.action, "repaired");
  assert.equal(recovered.rolledForward, true);
  assert.equal(recovered.snapshotId, pendingBefore.snapId);
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 25);
  assert.equal(JSON.parse(gunzipSync(readFileSync(`${v1Path}.gz`)).toString("utf8")).products[0].priceValue, 25);
  assert.equal(JSON.parse(readFileSync(join(v2Dir, "latest.json"), "utf8")).snapshotId, pendingBefore.snapId);
  assert.equal(JSON.parse(readFileSync(journalPath, "utf8")).state, "completed");
  assert.equal(existsSync(pendingPath), false);
  assert.equal(existsSync(stagedV1Path), false);
  assert.deepEqual(validateV2PublishedData({ dataDir, fullPayload: p2, v1Bytes: readFileSync(v1Path) }), []);
});

test("Final Go Re-Audit v5 (2): reconcilePublishedState with an alternate valid empty stateDbPath still verifies pending.stateDbPath first and rolls forward $25", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v5-2-alt-db-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const primaryDbPath = join(dataDir, "state.sqlite");
  const emptyAltDbPath = join(dataDir, "empty-replacement.sqlite");
  const silent = { log() {}, warn() {}, error() {} };
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t1 = "2026-11-29T03:30:00.000Z";
  const t2 = "2026-11-29T03:45:00.000Z";
  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v5-2",
        sourceId: "src-v5-2",
        provider: "V5AltHost",
        providerId: "v5althost",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v5alt.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 2,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V5 Alt Plan",
        orderUrl: "https://v5alt.example/cart.php?a=add&pid=2",
        evidence: "official",
        raw: { pid: "2" }
      })
    ]
  });

  // Commit $10 baseline in primaryDbPath
  const p1 = makePayload(t1, 10);
  const dbInit = new CollectionState(primaryDbPath);
  const srcObj = { id: "src-v5-2", provider: "V5AltHost" };
  await publishBatch({
    fullPayload: p1,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v5-2"],
    stateDbPath: primaryDbPath,
    logger: silent,
    commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
      const plan = dbInit.planSource(srcObj, payload.products, t1, t1);
      dbInit.commitBatch([plan], {
        startedAt: t1,
        summary: payload.summary,
        publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
      });
    }
  });
  dbInit.close();

  // Create a completely valid EMPTY replacement SQLite DB (contains meta/runs tables, no $25 commit!)
  const emptyDb = new CollectionState(emptyAltDbPath);
  emptyDb.close();

  // Commit $25 in primaryDbPath and crash immediately while marker is "prepared"
  const p2 = makePayload(t2, 25);
  const crashScript = `
    import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
    const [dataDir, v1Path, dbPath, payloadJson] = process.argv.slice(1);
    const payload = JSON.parse(payloadJson);
    const db = new CollectionState(dbPath);
    const srcObj = { id: "src-v5-2", provider: "V5AltHost" };
    await publishBatch({
      fullPayload: payload,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-v5-2"],
      stateDbPath: dbPath,
      logger: { log() {}, warn() {}, error() {} },
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
        const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
        db.commitBatch([plan], {
          startedAt: committed.generatedAt,
          summary: committed.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
        });
        process.exit(1);
      }
    });
  `;
  const crashRes = await new Promise((resolveProc, rejectProc) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", crashScript, dataDir, v1Path, primaryDbPath, JSON.stringify(p2)],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    child.on("error", rejectProc);
    child.on("close", (code) => resolveProc({ code }));
  });
  assert.equal(crashRes.code, 1);

  const pendingPath = join(dataDir, "v2/.pending-commit.json");
  const pendingBefore = JSON.parse(readFileSync(pendingPath, "utf8"));
  assert.equal(pendingBefore.state, "prepared");
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 10);

  // Pass the DIFFERENT valid empty replacement DB as stateDbPath -> MUST still check pending.stateDbPath first and roll forward $25!
  const recovered = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    stateDbPath: emptyAltDbPath,
    logger: silent
  });
  assert.equal(recovered.action, "repaired");
  assert.equal(recovered.rolledForward, true);
  assert.equal(recovered.snapshotId, pendingBefore.snapId);
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 25);
  assert.equal(existsSync(pendingPath), false);
  assert.deepEqual(validateV2PublishedData({ dataDir, fullPayload: p2, v1Bytes: readFileSync(v1Path) }), []);
});

test("Final Go Re-Audit v5 (3): malformed JSON in meta.last_committed_publish or runs.summary fails closed preserving staging and rolls forward $25 after repair", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v5-3-malformed-meta-"));
  const silent = { log() {}, warn() {}, error() {} };
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t1 = "2026-11-29T04:00:00.000Z";
  const t2 = "2026-11-29T04:20:00.000Z";
  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v5-3",
        sourceId: "src-v5-3",
        provider: "V5MetaHost",
        providerId: "v5metahost",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v5meta.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 3,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V5 Meta Plan",
        orderUrl: "https://v5meta.example/cart.php?a=add&pid=3",
        evidence: "official",
        raw: { pid: "3" }
      })
    ]
  });

  const setupPreparedCrash = async (subName) => {
    const dataDir = join(dir, subName, "data");
    const v1Path = join(dataDir, "products.json");
    const dbPath = join(dataDir, "state.sqlite");
    const p1 = makePayload(t1, 10);
    const p2 = makePayload(t2, 25);
    const dbInit = new CollectionState(dbPath);
    const srcObj = { id: "src-v5-3", provider: "V5MetaHost" };
    await publishBatch({
      fullPayload: p1,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-v5-3"],
      stateDbPath: dbPath,
      logger: silent,
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
        const plan = dbInit.planSource(srcObj, payload.products, t1, t1);
        dbInit.commitBatch([plan], {
          startedAt: t1,
          summary: payload.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
        });
      }
    });
    dbInit.close();

    const crashScript = `
      import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
      const [dataDir, v1Path, dbPath, payloadJson] = process.argv.slice(1);
      const payload = JSON.parse(payloadJson);
      const db = new CollectionState(dbPath);
      const srcObj = { id: "src-v5-3", provider: "V5MetaHost" };
      await publishBatch({
        fullPayload: payload,
        dataDir,
        v1OutputPath: v1Path,
        expectedSourceIds: ["src-v5-3"],
        stateDbPath: dbPath,
        logger: { log() {}, warn() {}, error() {} },
        commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
          const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
          db.commitBatch([plan], {
            startedAt: committed.generatedAt,
            summary: committed.summary,
            publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
          });
          process.exit(1);
        }
      });
    `;
    const crashRes = await new Promise((resolveProc, rejectProc) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", crashScript, dataDir, v1Path, dbPath, JSON.stringify(p2)],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      child.on("error", rejectProc);
      child.on("close", (code) => resolveProc({ code }));
    });
    assert.equal(crashRes.code, 1);
    const pendingPath = join(dataDir, "v2/.pending-commit.json");
    const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
    const stagedV1Path = join(dataDir, "v2", pending.stagedV1File);
    return { dataDir, v1Path, dbPath, p2, pendingPath, pending, stagedV1Path };
  };

  // Case A: Corrupt meta.last_committed_publish with invalid JSON AND missing-fields JSON (with no matching runs.summary) -> fails closed, then recovers after repair
  const caseA = await setupPreparedCrash("case-meta");
  const rawDbA = new DatabaseSync(caseA.dbPath);
  const originalMetaValue = rawDbA
    .prepare("SELECT value FROM meta WHERE key = 'last_committed_publish'")
    .get().value;
  rawDbA.prepare("DELETE FROM runs WHERE started_at = ?").run(t2);
  rawDbA
    .prepare("UPDATE meta SET value = ? WHERE key = 'last_committed_publish'")
    .run("{not-valid-json");
  rawDbA.close();

  await assert.rejects(
    () => reconcilePublishedState({ dataDir: caseA.dataDir, v1OutputPath: caseA.v1Path, stateDbPath: caseA.dbPath, logger: silent }),
    /Malformed JSON in meta\.last_committed_publish|Failed to verify SQLite commit record/i
  );
  assert.equal(existsSync(caseA.pendingPath), true);
  assert.equal(existsSync(caseA.stagedV1Path), true);
  assert.equal(JSON.parse(readFileSync(caseA.v1Path, "utf8")).products[0].priceValue, 10);

  // Also test structurally invalid meta.last_committed_publish (valid JSON object missing snapshotId/v1Sha256)
  const rawDbA2 = new DatabaseSync(caseA.dbPath);
  rawDbA2.prepare("UPDATE meta SET value = ? WHERE key = 'last_committed_publish'").run("{}");
  rawDbA2.close();
  await assert.rejects(
    () => reconcilePublishedState({ dataDir: caseA.dataDir, v1OutputPath: caseA.v1Path, stateDbPath: caseA.dbPath, logger: silent }),
    /Malformed meta\.last_committed_publish|Failed to verify SQLite commit record/i
  );
  assert.equal(existsSync(caseA.pendingPath), true);
  assert.equal(existsSync(caseA.stagedV1Path), true);

  // Repair meta.last_committed_publish -> rolls forward cleanly to $25!
  const rawDbA3 = new DatabaseSync(caseA.dbPath);
  rawDbA3
    .prepare("UPDATE meta SET value = ? WHERE key = 'last_committed_publish'")
    .run(originalMetaValue);
  rawDbA3.close();
  const recA = await reconcilePublishedState({
    dataDir: caseA.dataDir,
    v1OutputPath: caseA.v1Path,
    stateDbPath: caseA.dbPath,
    logger: silent
  });
  assert.equal(recA.action, "repaired");
  assert.equal(recA.rolledForward, true);
  assert.equal(JSON.parse(readFileSync(caseA.v1Path, "utf8")).products[0].priceValue, 25);
  assert.equal(existsSync(caseA.pendingPath), false);

  // Case B: meta.last_committed_publish absent while latest runs.summary has malformed JSON -> fails closed, then recovers after repair
  const caseB = await setupPreparedCrash("case-runs");
  const rawDbB = new DatabaseSync(caseB.dbPath);
  rawDbB.prepare("DELETE FROM meta WHERE key = 'last_committed_publish'").run();
  rawDbB.prepare("UPDATE runs SET summary = ? WHERE started_at = ?").run("{broken-run-summary", t2);
  rawDbB.close();

  await assert.rejects(
    () => reconcilePublishedState({ dataDir: caseB.dataDir, v1OutputPath: caseB.v1Path, stateDbPath: caseB.dbPath, logger: silent }),
    /Malformed JSON in runs\.summary|Failed to verify SQLite commit record/i
  );
  assert.equal(existsSync(caseB.pendingPath), true);
  assert.equal(existsSync(caseB.stagedV1Path), true);
  assert.equal(JSON.parse(readFileSync(caseB.v1Path, "utf8")).products[0].priceValue, 10);

  // Repair runs.summary with valid snapshotId/v1Sha256 -> rolls forward cleanly to $25!
  const rawDbB2 = new DatabaseSync(caseB.dbPath);
  rawDbB2
    .prepare("UPDATE runs SET summary = ? WHERE started_at = ?")
    .run(JSON.stringify({ snapshotId: caseB.pending.snapId, v1Sha256: caseB.pending.v1Sha256 }), t2);
  rawDbB2.close();

  const recB = await reconcilePublishedState({
    dataDir: caseB.dataDir,
    v1OutputPath: caseB.v1Path,
    stateDbPath: caseB.dbPath,
    logger: silent
  });
  assert.equal(recB.action, "repaired");
  assert.equal(recB.rolledForward, true);
  assert.equal(JSON.parse(readFileSync(caseB.v1Path, "utf8")).products[0].priceValue, 25);
  assert.equal(existsSync(caseB.pendingPath), false);

  // Case C: meta.last_committed_publish malformed JSON while runs.summary still positively matches -> rolls forward $25 immediately!
  const caseC = await setupPreparedCrash("case-meta-fallback-runs");
  const rawDbC = new DatabaseSync(caseC.dbPath);
  rawDbC
    .prepare("UPDATE meta SET value = ? WHERE key = 'last_committed_publish'")
    .run("{corrupt-meta-but-runs-matches");
  rawDbC.close();

  const recC = await reconcilePublishedState({
    dataDir: caseC.dataDir,
    v1OutputPath: caseC.v1Path,
    stateDbPath: caseC.dbPath,
    logger: silent
  });
  assert.equal(recC.action, "repaired");
  assert.equal(recC.rolledForward, true);
  assert.equal(JSON.parse(readFileSync(caseC.v1Path, "utf8")).products[0].priceValue, 25);
  assert.equal(existsSync(caseC.pendingPath), false);
});

test("Final Go Re-Audit v5 (4): cross-process reclamation of worker.terminate()'d publish & Telegram locks while parent host PID stays alive, while live frozen cross-process worker is NEVER evicted", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v5-4-xproc-guard-"));
  const lockModuleUrl = new URL("../src/lock.js", import.meta.url).href;
  const tgModuleUrl = new URL("../src/notify/telegram-broadcaster.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const spawnHostProcess = (script, args) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], {
      stdio: ["pipe", "pipe", "pipe"]
    });
    const lines = [];
    const waiters = [];
    let buf = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (waiters.length > 0) waiters.shift()(JSON.parse(line));
        else lines.push(JSON.parse(line));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    const nextMessage = (timeoutMs = 10_000) =>
      new Promise((resolve, reject) => {
        if (lines.length > 0) return resolve(lines.shift());
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for child message (stderr: ${stderr})`)),
          timeoutMs
        );
        waiters.push((msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    const stop = async () => {
      if (child.exitCode === null && !child.killed) {
        try {
          child.stdin.write("exit\n");
          child.stdin.end();
        } catch {
          // ignore
        }
        await new Promise((r) => {
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            r();
          }, 2000);
          child.once("close", () => {
            clearTimeout(timer);
            r();
          });
        });
      }
    };
    return { child, nextMessage, stop };
  };

  // (a) Live cross-process worker frozen in 2.4s synchronous Atomics.wait (far exceeding 250ms heartbeat)
  //     MUST NOT be evicted by this separate OS process!
  const freezePubLock = join(dir, "freeze/.publish.lock");
  const freezeTgDir = join(dir, "freeze/tg");
  const freezeHostScript = `
    import { Worker } from "node:worker_threads";
    const [pubLock, tgDir, lockUrl, tgUrl] = process.argv.slice(1);
    const w = new Worker(\`
      import { parentPort, threadId, workerData } from "node:worker_threads";
      import { withPublishLock } from \${JSON.stringify(lockUrl)};
      import { acquireStateLock } from \${JSON.stringify(tgUrl)};
      await withPublishLock(workerData.pubLock, async () => {
        const tgLock = await acquireStateLock(workerData.tgDir, {
          lockName: ".tg-xproc-freeze.lock",
          timeoutMs: 8000,
          workerHeartbeatStaleMs: 250
        });
        parentPort.postMessage({ phase: "acquired", pid: process.pid, threadId });
        const sab = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(sab, 0, 0, 2400);
        const ownedAfterWait = tgLock.isOwned();
        const exitAt = Date.now();
        tgLock.release();
        parentPort.postMessage({ phase: "released", pid: process.pid, threadId, ownedAfterWait, exitAt });
      }, { timeoutMs: 8000, retryMs: 15, workerHeartbeatStaleMs: 250 });
    \`, { eval: true, workerData: { pubLock, tgDir } });
    w.on("message", (msg) => process.stdout.write(JSON.stringify(msg) + "\\n"));
    w.on("error", (err) => { console.error(err); process.exit(1); });
    process.stdin.resume();
    process.stdin.on("data", () => process.exit(0));
  `;
  const freezeHost = spawnHostProcess(freezeHostScript, [freezePubLock, freezeTgDir, lockModuleUrl, tgModuleUrl]);
  t.after(() => freezeHost.stop());

  const freezeAcq = await freezeHost.nextMessage();
  assert.equal(freezeAcq.phase, "acquired");
  assert.notEqual(freezeAcq.pid, process.pid, "Host must be a distinct OS process");

  const freezeStart = Date.now();
  let contenderEnterAt = 0;
  let contenderOwned = false;
  await withPublishLock(
    freezePubLock,
    async () => {
      const tgLock = await acquireStateLock(freezeTgDir, {
        lockName: ".tg-xproc-freeze.lock",
        timeoutMs: 8_000,
        workerHeartbeatStaleMs: 250
      });
      contenderEnterAt = Date.now();
      contenderOwned = tgLock.isOwned();
      tgLock.release();
    },
    { timeoutMs: 8_000, retryMs: 20, workerHeartbeatStaleMs: 250 }
  );
  const freezeRel = await freezeHost.nextMessage();
  assert.equal(freezeRel.phase, "released");
  assert.equal(freezeRel.ownedAfterWait, true, "Cross-process live worker MUST retain lock ownership during Atomics.wait");
  assert.equal(contenderOwned, true);
  assert.ok(
    contenderEnterAt >= freezeRel.exitAt,
    `ZERO cross-process overlap required: holderExit=${freezeRel.exitAt}, contenderEnter=${contenderEnterAt}`
  );
  assert.ok(
    contenderEnterAt - freezeStart >= 2_100,
    `Contender must wait out the full 2.4s Atomics.wait (waited ${contenderEnterAt - freezeStart}ms)`
  );
  await freezeHost.stop();

  // (b) Abrupt worker.terminate() inside STILL-ALIVE host OS process -> separate OS process reclaims BOTH locks immediately!
  const termPubLock = join(dir, "term/.publish.lock");
  const termTgDir = join(dir, "term/tg");
  const termHostScript = `
    import { Worker } from "node:worker_threads";
    const [pubLock, tgDir, lockUrl, tgUrl] = process.argv.slice(1);
    const w = new Worker(\`
      import { parentPort, workerData } from "node:worker_threads";
      import { withPublishLock } from \${JSON.stringify(lockUrl)};
      import { acquireStateLock } from \${JSON.stringify(tgUrl)};
      await withPublishLock(workerData.pubLock, async () => {
        await acquireStateLock(workerData.tgDir, {
          lockName: ".tg-xproc-term.lock",
          timeoutMs: 4000,
          workerHeartbeatStaleMs: 10000
        });
        parentPort.postMessage({ acquired: true });
        while (true) {}
      }, { timeoutMs: 4000, retryMs: 15, workerHeartbeatStaleMs: 10000 });
    \`, { eval: true, workerData: { pubLock, tgDir } });
    w.on("message", async (msg) => {
      if (msg.acquired) {
        await w.terminate();
        process.stdout.write(JSON.stringify({ phase: "terminated", hostPid: process.pid }) + "\\n");
      }
    });
    w.on("error", (err) => { console.error(err); process.exit(1); });
    process.stdin.resume();
    process.stdin.on("data", () => process.exit(0));
  `;
  const termHost = spawnHostProcess(termHostScript, [termPubLock, termTgDir, lockModuleUrl, tgModuleUrl]);
  t.after(() => termHost.stop());

  const termDone = await termHost.nextMessage();
  assert.equal(termDone.phase, "terminated");
  assert.notEqual(termDone.hostPid, process.pid);
  // Confirm host OS process is STILL ALIVE!
  assert.doesNotThrow(() => process.kill(termDone.hostPid, 0));

  const reclaimStart = Date.now();
  let reclaimedPub = false;
  let reclaimedTgOwned = false;
  await withPublishLock(
    termPubLock,
    async () => {
      reclaimedPub = true;
      const tgLock = await acquireStateLock(termTgDir, {
        lockName: ".tg-xproc-term.lock",
        timeoutMs: 3_000,
        workerHeartbeatStaleMs: 10_000
      });
      reclaimedTgOwned = tgLock.isOwned();
      tgLock.release();
    },
    { timeoutMs: 3_000, retryMs: 15, workerHeartbeatStaleMs: 10_000 }
  );
  const reclaimElapsedMs = Date.now() - reclaimStart;

  // Host OS process is STILL ALIVE after we reclaimed & released both locks!
  assert.doesNotThrow(() => process.kill(termDone.hostPid, 0));
  assert.equal(reclaimedPub, true);
  assert.equal(reclaimedTgOwned, true);
  assert.ok(
    reclaimElapsedMs < 500,
    `Cross-process worker.terminate() reclaim must be immediate via kernel guard (took ${reclaimElapsedMs}ms)`
  );
  assert.equal(readdirSync(join(dir, "term")).filter((n) => n.startsWith(".lock-guard.")).length, 0);
  assert.equal(readdirSync(termTgDir).filter((n) => n.startsWith(".lock-guard.")).length, 0);
  await termHost.stop();
});

test("Final Go Re-Audit v5 (5): ShanDun and JDIDC reject malformed non-scalar/whitespace quantities without publishing definite stock", () => {
  const shandunSource = {
    id: "catalog-shandun-v5",
    providerId: "shandun",
    provider: "ShanDun Network",
    url: "https://www.shandun.net/console/v1/product?id=12&page=1&limit=12",
    catalogFormat: "shandun"
  };
  const baseItem = (over) => ({
    id: 100,
    name: "US Test Plan",
    price: "4.99",
    stock_control: 1,
    qty: 0,
    product_group_id_first: 1,
    product_group_id_second: 12,
    product_group_name_second: "美國",
    description: "",
    ...over
  });

  const malformedQtys = ["   ", "\t\n", [], [3], [0], true, false, {}, { valueOf: 3 }, 3.5, "3.5", "0x10", "abc", null, ""];
  const shandunList = [
    ...malformedQtys.map((qty, idx) => baseItem({ id: 200 + idx, name: `Malformed Qty ${idx}`, qty })),
    baseItem({ id: 300, name: "Valid String Zero", qty: " 0 " }),
    baseItem({ id: 301, name: "Valid String Positive", qty: " 7 " }),
    baseItem({ id: 302, name: "Valid Int Positive", qty: 4 }),
    baseItem({ id: 303, name: "Uncontrolled Plan", stock_control: "0", qty: [] })
  ];
  const shandunRows = parseShandunCatalog(
    shandunSource,
    {
      ok: true,
      statusCode: 200,
      finalUrl: shandunSource.url,
      html: JSON.stringify({ status: 200, data: { list: shandunList } })
    },
    { baseRecord: (s, r, v) => ({ sourceId: s.id, finalUrl: r.finalUrl, ...v }) }
  );
  assert.equal(shandunRows.length, shandunList.length);
  for (let i = 0; i < malformedQtys.length; i += 1) {
    assert.equal(
      shandunRows[i].status,
      "unknown",
      `ShanDun malformed qty ${JSON.stringify(malformedQtys[i])} must yield unknown`
    );
    assert.equal(
      shandunRows[i].stockCount,
      null,
      `ShanDun malformed qty ${JSON.stringify(malformedQtys[i])} must yield stockCount=null`
    );
  }
  assert.equal(shandunRows[malformedQtys.length].status, "unavailable");
  assert.equal(shandunRows[malformedQtys.length].stockCount, 0);
  assert.equal(shandunRows[malformedQtys.length + 1].status, "available");
  assert.equal(shandunRows[malformedQtys.length + 1].stockCount, 7);
  assert.equal(shandunRows[malformedQtys.length + 2].status, "available");
  assert.equal(shandunRows[malformedQtys.length + 2].stockCount, 4);
  assert.equal(shandunRows[malformedQtys.length + 3].status, "available");
  assert.equal(shandunRows[malformedQtys.length + 3].stockCount, null);

  // Malformed stock_control values must throw schema error instead of coercing [] -> 0 or [1] -> 1!
  for (const badControl of [[], [1], [0], "   ", true, false, {}, 2]) {
    assert.throws(
      () =>
        parseShandunCatalog(
          shandunSource,
          {
            ok: true,
            statusCode: 200,
            finalUrl: shandunSource.url,
            html: JSON.stringify({ status: 200, data: { list: [baseItem({ stock_control: badControl })] } })
          },
          { baseRecord: (s, r, v) => ({ sourceId: s.id, finalUrl: r.finalUrl, ...v }) }
        ),
      /stock fields/,
      `ShanDun malformed stock_control=${JSON.stringify(badControl)} must throw`
    );
  }

  // JDIDC strict parsing for malformed qty and malformed stock_control
  const jdidcSource = {
    id: "catalog-jdidc-v5",
    providerId: "jdidc",
    provider: "JDIDC",
    url: "https://www.jdidc.cn/api/common/prolist-proxy.php",
    website: "https://www.jdidc.cn/",
    catalogFormat: "jdidc"
  };
  const jdidcProducts = [
    ...malformedQtys.map((qty, idx) => ({
      id: 400 + idx,
      type: "cloud",
      name: `JDIDC Malformed ${idx}`,
      product_price: "28",
      billingcycle: "monthly",
      stock_control: 1,
      qty,
      description: ""
    })),
    {
      id: 500,
      type: "cloud",
      name: "JDIDC Malformed Control",
      product_price: "28",
      billingcycle: "monthly",
      stock_control: [],
      qty: 5,
      description: ""
    }
  ];
  const jdidcRows = parseJdidcApi(
    jdidcSource,
    {
      ok: true,
      statusCode: 200,
      finalUrl: jdidcSource.url,
      html: JSON.stringify({ data: { fgs: [{ name: "美国", group: [{ name: "9929", products: jdidcProducts }] }] } })
    },
    { baseRecord: (s, r, v) => ({ sourceId: s.id, finalUrl: r.finalUrl, ...v }) }
  );
  assert.equal(jdidcRows.length, jdidcProducts.length);
  for (const row of jdidcRows) {
    assert.equal(row.status, "unknown");
    assert.equal(row.stockCount, null);
  }
});

test("Final Go Re-Audit v5 (6): terminating a waiting worker blocked on BEGIN IMMEDIATE leaves zero orphan .lock-guard.*.sqlite files after next acquire & release", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v5-6-orphan-guard-"));
  const lockModuleUrl = new URL("../src/lock.js", import.meta.url).href;
  const tgModuleUrl = new URL("../src/notify/telegram-broadcaster.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const waitForGuardFile = async (targetDir, timeoutMs = 4_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const files = readdirSync(targetDir).filter(
        (n) => n.startsWith(".lock-guard.") && n.endsWith(".sqlite")
      );
      if (files.length > 0) return files;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for .lock-guard.*.sqlite in ${targetDir}`);
  };

  // (a) Publish lock: initialize DB, hold BEGIN IMMEDIATE so waiter creates livenessGuard then blocks on BEGIN IMMEDIATE
  const pubDir = join(dir, "pub");
  const pubLockPath = join(pubDir, ".publish.lock");
  await withPublishLock(pubLockPath, async () => {}, { timeoutMs: 2_000, retryMs: 15 });

  const pubBlocker = new DatabaseSync(join(pubDir, ".publish-locks.sqlite"));
  t.after(() => {
    try {
      pubBlocker.exec("ROLLBACK;");
    } catch {
      // ignore
    }
    try {
      pubBlocker.close();
    } catch {
      // ignore
    }
  });
  pubBlocker.exec("PRAGMA busy_timeout = 500; BEGIN IMMEDIATE;");

  const pubWaiter = new Worker(
    `
      import { workerData } from "node:worker_threads";
      import { withPublishLock } from ${JSON.stringify(lockModuleUrl)};
      await withPublishLock(workerData.pubLock, async () => {}, { timeoutMs: 10000, retryMs: 15 });
    `,
    { eval: true, workerData: { pubLock: pubLockPath } }
  );
  const pubGuardsBeforeTerm = await waitForGuardFile(pubDir);
  assert.equal(pubGuardsBeforeTerm.length, 1, "Waiting publish worker must have opened its guard before BEGIN IMMEDIATE");
  await pubWaiter.terminate();

  // Confirm orphan guard file is present immediately after worker.terminate()
  assert.equal(
    readdirSync(pubDir).filter((n) => n.startsWith(".lock-guard.") && n.endsWith(".sqlite")).length,
    1,
    "Orphan guard file exists on disk right after waiter termination"
  );

  pubBlocker.exec("ROLLBACK;");
  pubBlocker.close();

  // Next acquire & release MUST prune the orphan guard file cleanly!
  await withPublishLock(pubLockPath, async () => {}, { timeoutMs: 2_000, retryMs: 15 });
  assert.equal(
    readdirSync(pubDir).filter((n) => n.startsWith(".lock-guard.") && n.endsWith(".sqlite")).length,
    0,
    "ZERO orphan publish .lock-guard.*.sqlite files may remain after next acquire & release"
  );

  // (b) Telegram state lock: same BEGIN IMMEDIATE interruption scenario + verify live sibling lock guard is NEVER pruned!
  const tgDir = join(dir, "tg");
  const initTg = await acquireStateLock(tgDir, { lockName: ".tg-orphan.lock", timeoutMs: 2_000 });
  initTg.release();

  // Hold a separate live lock in the same tgDir to verify pruning NEVER touches a live lock's guard!
  const liveOtherLock = await acquireStateLock(tgDir, { lockName: ".tg-other-live.lock", timeoutMs: 2_000 });
  t.after(() => {
    try {
      liveOtherLock.release();
    } catch {
      // ignore
    }
  });
  const liveGuards = readdirSync(tgDir).filter(
    (n) => n.startsWith(".lock-guard.") && n.endsWith(".sqlite")
  );
  assert.equal(liveGuards.length, 1);

  const tgBlocker = new DatabaseSync(join(tgDir, ".state-locks.sqlite"));
  t.after(() => {
    try {
      tgBlocker.exec("ROLLBACK;");
    } catch {
      // ignore
    }
    try {
      tgBlocker.close();
    } catch {
      // ignore
    }
  });
  tgBlocker.exec("PRAGMA busy_timeout = 500; BEGIN IMMEDIATE;");

  const tgWaiter = new Worker(
    `
      import { workerData } from "node:worker_threads";
      import { acquireStateLock } from ${JSON.stringify(tgModuleUrl)};
      const lock = await acquireStateLock(workerData.tgDir, { lockName: ".tg-orphan.lock", timeoutMs: 10000 });
      lock.release();
    `,
    { eval: true, workerData: { tgDir } }
  );

  // Wait until waiter opens its own guard (2 guard files total: liveOtherLock + tgWaiter)
  const waitStart = Date.now();
  while (Date.now() - waitStart < 4_000) {
    const guards = readdirSync(tgDir).filter(
      (n) => n.startsWith(".lock-guard.") && n.endsWith(".sqlite")
    );
    if (guards.length >= 2) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(
    readdirSync(tgDir).filter((n) => n.startsWith(".lock-guard.") && n.endsWith(".sqlite")).length,
    2
  );
  await tgWaiter.terminate();

  tgBlocker.exec("ROLLBACK;");
  tgBlocker.close();

  // Next acquire & release of .tg-orphan.lock MUST prune tgWaiter's orphan while preserving liveOtherLock's guard!
  const nextTg = await acquireStateLock(tgDir, { lockName: ".tg-orphan.lock", timeoutMs: 2_000 });
  assert.equal(nextTg.isOwned(), true);
  assert.equal(liveOtherLock.isOwned(), true, "Live sibling lock MUST remain owned");
  nextTg.release();

  const remainingWhileLive = readdirSync(tgDir).filter(
    (n) => n.startsWith(".lock-guard.") && n.endsWith(".sqlite")
  );
  assert.deepEqual(
    remainingWhileLive,
    liveGuards,
    "Only the live sibling lock's guard should remain; orphan guard must be pruned"
  );
  assert.equal(liveOtherLock.isOwned(), true);
  liveOtherLock.release();

  assert.equal(
    readdirSync(tgDir).filter((n) => n.startsWith(".lock-guard.") && n.endsWith(".sqlite")).length,
    0,
    "ZERO orphan Telegram .lock-guard.*.sqlite files may remain once all locks are released"
  );
});

test("Final Go Re-Audit v6 (1): unreadable (EACCES) newer $40 products.json fails closed without overwriting with older pending $25 commit, then preserves $40 after chmod 0644", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v6-1-v1-eacces-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const dbPath = join(dataDir, "state.sqlite");
  const silent = { log() {}, warn() {}, error() {} };
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;
  t.after(() => {
    try {
      chmodSync(v1Path, 0o644);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const t1 = "2026-11-29T05:00:00.000Z";
  const t2 = "2026-11-29T05:20:00.000Z";
  const t3 = "2026-11-29T05:40:00.000Z";
  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v6-1",
        sourceId: "src-v6-1",
        provider: "V6V1Host",
        providerId: "v6v1host",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v6v1.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V6 V1 Plan",
        orderUrl: "https://v6v1.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ]
  });

  const p1 = makePayload(t1, 10);
  const p2 = makePayload(t2, 25);
  const p3 = makePayload(t3, 40);

  const dbInit = new CollectionState(dbPath);
  const srcObj = { id: "src-v6-1", provider: "V6V1Host" };
  await publishBatch({
    fullPayload: p1,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v6-1"],
    stateDbPath: dbPath,
    logger: silent,
    commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
      const plan = dbInit.planSource(srcObj, payload.products, t1, t1);
      dbInit.commitBatch([plan], {
        startedAt: t1,
        summary: payload.summary,
        publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
      });
    }
  });
  dbInit.close();

  // Crash immediately after SQLite commits $25 (t2), leaving .pending-commit.json + staged $25 v1
  const crashScript = `
    import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
    const [dataDir, v1Path, dbPath, payloadJson] = process.argv.slice(1);
    const payload = JSON.parse(payloadJson);
    const db = new CollectionState(dbPath);
    const srcObj = { id: "src-v6-1", provider: "V6V1Host" };
    await publishBatch({
      fullPayload: payload,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-v6-1"],
      stateDbPath: dbPath,
      logger: { log() {}, warn() {}, error() {} },
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
        const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
        db.commitBatch([plan], {
          startedAt: committed.generatedAt,
          summary: committed.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
        });
        process.exit(1);
      }
    });
  `;
  const crashRes = await new Promise((resolveProc, rejectProc) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", crashScript, dataDir, v1Path, dbPath, JSON.stringify(p2)],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    child.on("error", rejectProc);
    child.on("close", (code) => resolveProc({ code }));
  });
  assert.equal(crashRes.code, 1);

  const pendingPath = join(dataDir, "v2/.pending-commit.json");
  const journalPath = join(dataDir, "v2/journal.json");
  const pendingBefore = JSON.parse(readFileSync(pendingPath, "utf8"));
  const stagedV1Path = join(dataDir, "v2", pendingBefore.stagedV1File);
  const journalBefore = readFileSync(journalPath, "utf8");

  // Simulate strictly newer $40 (t3) baseline already present on disk, then make it unreadable (chmod 0000)
  writeFileSync(v1Path, `${JSON.stringify(p3, null, 2)}\n`, "utf8");
  chmodSync(v1Path, 0o000);

  await assert.rejects(
    () => reconcilePublishedState({ dataDir, v1OutputPath: v1Path, stateDbPath: dbPath, logger: silent }),
    /Failed to read v1 baseline|EACCES|permission denied/i
  );

  // Pending commit marker, staged $25 file, and journal MUST all be preserved untouched!
  assert.equal(existsSync(pendingPath), true);
  assert.equal(existsSync(stagedV1Path), true);
  assert.equal(readFileSync(journalPath, "utf8"), journalBefore);

  // publishBatch must ALSO fail closed on unreadable newer products.json (even without pending commit)
  await assert.rejects(
    () =>
      publishBatch({
        fullPayload: p2,
        dataDir,
        v1OutputPath: v1Path,
        expectedSourceIds: ["src-v6-1"],
        stateDbPath: dbPath,
        logger: silent
      }),
    /Failed to read (?:committed )?v1 baseline|EACCES|permission denied/i
  );

  // Restore readability -> confirm $40 was NEVER overwritten, and reconcile now skips older $25 cleanly!
  chmodSync(v1Path, 0o644);
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 40);

  const recAfterRestore = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    stateDbPath: dbPath,
    logger: silent
  });
  assert.equal(recAfterRestore.action, "repaired");
  assert.equal(recAfterRestore.rolledForward, undefined);
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 40);
  assert.equal(existsSync(pendingPath), false);
  assert.equal(existsSync(stagedV1Path), false);
  assert.deepEqual(
    validateV2PublishedData({ dataDir, fullPayload: p3, v1Bytes: readFileSync(v1Path) }),
    []
  );
});

test("Final Go Re-Audit v6 (2): unreadable (EACCES) v2/latest.json during v1-fallback fails closed without promoting pending commit or recreating products.json.gz", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v6-2-latest-eacces-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const dbPath = join(dataDir, "state.sqlite");
  const latestPath = join(dataDir, "v2/latest.json");
  const silent = { log() {}, warn() {}, error() {} };
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;
  t.after(() => {
    try {
      chmodSync(latestPath, 0o644);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const t1 = "2026-11-29T06:00:00.000Z";
  const t2 = "2026-11-29T06:20:00.000Z";
  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v6-2",
        sourceId: "src-v6-2",
        provider: "V6FallbackHost",
        providerId: "v6fallbackhost",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v6fb.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V6 Fallback Plan",
        orderUrl: "https://v6fb.example/cart.php?a=add&pid=2",
        evidence: "official",
        raw: { pid: "2" }
      })
    ]
  });

  const p1 = makePayload(t1, 10);
  const p2 = makePayload(t2, 25);

  const dbInit = new CollectionState(dbPath);
  const srcObj = { id: "src-v6-2", provider: "V6FallbackHost" };
  await publishBatch({
    fullPayload: p1,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v6-2"],
    stateDbPath: dbPath,
    logger: silent,
    commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
      const plan = dbInit.planSource(srcObj, payload.products, t1, t1);
      dbInit.commitBatch([plan], {
        startedAt: t1,
        summary: payload.summary,
        publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
      });
    }
  });
  dbInit.close();

  // Leave a committed pending $25 batch on disk
  const crashScript = `
    import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
    const [dataDir, v1Path, dbPath, payloadJson] = process.argv.slice(1);
    const payload = JSON.parse(payloadJson);
    const db = new CollectionState(dbPath);
    const srcObj = { id: "src-v6-2", provider: "V6FallbackHost" };
    await publishBatch({
      fullPayload: payload,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-v6-2"],
      stateDbPath: dbPath,
      logger: { log() {}, warn() {}, error() {} },
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
        const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
        db.commitBatch([plan], {
          startedAt: committed.generatedAt,
          summary: committed.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
        });
        process.exit(1);
      }
    });
  `;
  const crashRes = await new Promise((resolveProc, rejectProc) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", crashScript, dataDir, v1Path, dbPath, JSON.stringify(p2)],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    child.on("error", rejectProc);
    child.on("close", (code) => resolveProc({ code }));
  });
  assert.equal(crashRes.code, 1);

  const pendingPath = join(dataDir, "v2/.pending-commit.json");
  const pendingBefore = JSON.parse(readFileSync(pendingPath, "utf8"));
  const stagedV1Path = join(dataDir, "v2", pendingBefore.stagedV1File);

  // Switch explicitly to v1-fallback mode (also deletes products.json.gz)
  await writeV1FallbackPointer({ dataDir, v1OutputPath: v1Path, logger: silent });
  assert.equal(JSON.parse(readFileSync(latestPath, "utf8")).mode, "v1-fallback");
  assert.equal(existsSync(`${v1Path}.gz`), false);

  // Make v2/latest.json unreadable (chmod 0000) -> MUST fail closed!
  chmodSync(latestPath, 0o000);
  await assert.rejects(
    () => reconcilePublishedState({ dataDir, v1OutputPath: v1Path, stateDbPath: dbPath, logger: silent }),
    /Failed to read v2 latest pointer|EACCES|permission denied/i
  );

  // Pending $25 MUST NOT have been promoted, products.json.gz MUST NOT be recreated, staging MUST remain!
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 10);
  assert.equal(existsSync(`${v1Path}.gz`), false);
  assert.equal(existsSync(pendingPath), true);
  assert.equal(existsSync(stagedV1Path), true);

  // publishBatch MUST also fail closed while v2/latest.json is unreadable!
  await assert.rejects(
    () =>
      publishBatch({
        fullPayload: p2,
        dataDir,
        v1OutputPath: v1Path,
        expectedSourceIds: ["src-v6-2"],
        stateDbPath: dbPath,
        logger: silent
      }),
    /Failed to read v2 latest pointer|EACCES|permission denied/i
  );

  // Restore readability -> v1-fallback pointer MUST still be intact and preserved!
  chmodSync(latestPath, 0o644);
  assert.equal(JSON.parse(readFileSync(latestPath, "utf8")).mode, "v1-fallback");
  const kept = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    stateDbPath: dbPath,
    logger: silent
  });
  assert.equal(kept.action, "v1_fallback_preserved");
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 10);
  assert.equal(existsSync(`${v1Path}.gz`), false);
});

test("Final Go Re-Audit v6 (3): unreadable (EACCES) 60s-old live legacy .publish.lock (no guard) is NEVER evicted by initGraceMs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v6-3-lock-eacces-"));
  const lockPath = join(dir, ".publish.lock");

  // Spawn a live external holder process that stays alive until signalled
  const holder = spawn(
    process.execPath,
    ["-e", "process.stdout.write('READY\\n'); process.stdin.resume(); process.stdin.on('data', () => process.exit(0));"],
    { stdio: ["pipe", "pipe", "pipe"] }
  );
  const stopHolder = async () => {
    if (holder.exitCode === null && !holder.killed) {
      try {
        holder.stdin.write("stop\n");
        holder.stdin.end();
      } catch {
        // ignore
      }
      await new Promise((res) => {
        const timer = setTimeout(() => {
          try {
            holder.kill("SIGKILL");
          } catch {
            // ignore
          }
          res();
        }, 2000);
        holder.once("close", () => {
          clearTimeout(timer);
          res();
        });
      });
    }
  };

  t.after(async () => {
    try {
      chmodSync(lockPath, 0o644);
    } catch {
      // ignore
    }
    await stopHolder();
    rmSync(dir, { recursive: true, force: true });
  });

  await new Promise((resolveReady, rejectReady) => {
    holder.once("error", rejectReady);
    holder.stdout.on("data", (chunk) => {
      if (chunk.toString("utf8").includes("READY")) resolveReady();
    });
  });
  assert.ok(Number.isInteger(holder.pid) && holder.pid > 0);
  assert.doesNotThrow(() => process.kill(holder.pid, 0));

  // Create a 60s-old legacy .publish.lock (no livenessGuard) owned by the live child, then chmod 0000
  const sixtySecAgo = new Date(Date.now() - 60_000);
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: holder.pid, acquiredAt: sixtySecAgo.getTime(), token: "legacy-live-holder" }),
    "utf8"
  );
  utimesSync(lockPath, sixtySecAgo, sixtySecAgo);
  chmodSync(lockPath, 0o000);

  let entered = false;
  await assert.rejects(
    () =>
      withPublishLock(
        lockPath,
        async () => {
          entered = true;
        },
        { timeoutMs: 250, retryMs: 20, initGraceMs: 50 }
      ),
    /Timed out waiting for single-writer publish lock/
  );
  assert.equal(entered, false, "Contender must NOT enter callback when legacy .publish.lock returns EACCES");
  assert.equal(existsSync(lockPath), true, "Unreadable .publish.lock must NOT be unlinked");
  assert.doesNotThrow(() => process.kill(holder.pid, 0));

  // Restore read permissions while holder is STILL live -> still cannot enter or evict!
  chmodSync(lockPath, 0o644);
  await assert.rejects(
    () =>
      withPublishLock(
        lockPath,
        async () => {
          entered = true;
        },
        { timeoutMs: 200, retryMs: 20, initGraceMs: 50 }
      ),
    /Timed out waiting for single-writer publish lock/
  );
  assert.equal(entered, false);

  // Stop holder process -> dead legacy PID is now cleanly reclaimed!
  await stopHolder();
  const acquiredAfterExit = await withPublishLock(
    lockPath,
    async () => {
      entered = true;
      return "reclaimed";
    },
    { timeoutMs: 1_000, retryMs: 20, initGraceMs: 50 }
  );
  assert.equal(entered, true);
  assert.equal(acquiredAfterExit, "reclaimed");
});

test("Final Go Re-Audit v6 (4): checkSqliteCommittedPublish fails closed on empty-string runs.summary and scans past row #10 to roll forward row #12", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v6-4-runs-scan-"));
  const silent = { log() {}, warn() {}, error() {} };
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t1 = "2026-11-29T07:00:00.000Z";
  const t2 = "2026-11-29T07:20:00.000Z";
  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v6-4",
        sourceId: "src-v6-4",
        provider: "V6RunsHost",
        providerId: "v6runshost",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v6runs.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 3,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V6 Runs Plan",
        orderUrl: "https://v6runs.example/cart.php?a=add&pid=4",
        evidence: "official",
        raw: { pid: "4" }
      })
    ]
  });

  const setupPreparedCrash = async (subName) => {
    const dataDir = join(dir, subName, "data");
    const v1Path = join(dataDir, "products.json");
    const dbPath = join(dataDir, "state.sqlite");
    const p1 = makePayload(t1, 10);
    const p2 = makePayload(t2, 25);
    const dbInit = new CollectionState(dbPath);
    const srcObj = { id: "src-v6-4", provider: "V6RunsHost" };
    await publishBatch({
      fullPayload: p1,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-v6-4"],
      stateDbPath: dbPath,
      logger: silent,
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
        const plan = dbInit.planSource(srcObj, payload.products, t1, t1);
        dbInit.commitBatch([plan], {
          startedAt: t1,
          summary: payload.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
        });
      }
    });
    dbInit.close();

    const crashScript = `
      import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
      const [dataDir, v1Path, dbPath, payloadJson] = process.argv.slice(1);
      const payload = JSON.parse(payloadJson);
      const db = new CollectionState(dbPath);
      const srcObj = { id: "src-v6-4", provider: "V6RunsHost" };
      await publishBatch({
        fullPayload: payload,
        dataDir,
        v1OutputPath: v1Path,
        expectedSourceIds: ["src-v6-4"],
        stateDbPath: dbPath,
        logger: { log() {}, warn() {}, error() {} },
        commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
          const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
          db.commitBatch([plan], {
            startedAt: committed.generatedAt,
            summary: committed.summary,
            publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
          });
          process.exit(1);
        }
      });
    `;
    const crashRes = await new Promise((resolveProc, rejectProc) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", crashScript, dataDir, v1Path, dbPath, JSON.stringify(p2)],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      child.on("error", rejectProc);
      child.on("close", (code) => resolveProc({ code }));
    });
    assert.equal(crashRes.code, 1);
    const pendingPath = join(dataDir, "v2/.pending-commit.json");
    const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
    const stagedV1Path = join(dataDir, "v2", pending.stagedV1File);
    return { dataDir, v1Path, dbPath, p2, pendingPath, pending, stagedV1Path };
  };

  // (a) Missing meta.last_committed_publish + empty-string "" (and whitespace "   ") runs.summary -> MUST fail closed preserving staging!
  const caseEmpty = await setupPreparedCrash("case-empty-summary");
  for (const emptySummary of ["", "   \t\n"]) {
    const rawDb = new DatabaseSync(caseEmpty.dbPath);
    rawDb.prepare("DELETE FROM meta WHERE key = 'last_committed_publish'").run();
    rawDb.prepare("UPDATE runs SET summary = ? WHERE started_at = ?").run(emptySummary, t2);
    rawDb.close();

    await assert.rejects(
      () =>
        reconcilePublishedState({
          dataDir: caseEmpty.dataDir,
          v1OutputPath: caseEmpty.v1Path,
          stateDbPath: caseEmpty.dbPath,
          logger: silent
        }),
      /Malformed runs\.summary|empty summary|Failed to verify SQLite commit record/i
    );
    assert.equal(existsSync(caseEmpty.pendingPath), true);
    assert.equal(existsSync(caseEmpty.stagedV1Path), true);
    assert.equal(JSON.parse(readFileSync(caseEmpty.v1Path, "utf8")).products[0].priceValue, 10);
  }

  // (b) Missing meta.last_committed_publish + 11 newer non-matching rows in runs (matching $25 row is row #12, past LIMIT 10) -> MUST roll forward $25 cleanly!
  const caseDeep = await setupPreparedCrash("case-row-12");
  const rawDbDeep = new DatabaseSync(caseDeep.dbPath);
  rawDbDeep.prepare("DELETE FROM meta WHERE key = 'last_committed_publish'").run();
  const baseMs = Date.parse(t2);
  for (let i = 1; i <= 11; i += 1) {
    const newerTs = new Date(baseMs + i * 60_000).toISOString();
    rawDbDeep
      .prepare("INSERT OR REPLACE INTO runs (started_at, finished_at, summary) VALUES (?, ?, ?)")
      .run(
        newerTs,
        newerTs,
        JSON.stringify({ total: 1, snapshotId: `snap_other_${i}`, v1Sha256: "a".repeat(64) })
      );
  }
  rawDbDeep.close();

  const recDeep = await reconcilePublishedState({
    dataDir: caseDeep.dataDir,
    v1OutputPath: caseDeep.v1Path,
    stateDbPath: caseDeep.dbPath,
    logger: silent
  });
  assert.equal(recDeep.action, "repaired");
  assert.equal(recDeep.rolledForward, true);
  assert.equal(recDeep.snapshotId, caseDeep.pending.snapId);
  assert.equal(JSON.parse(readFileSync(caseDeep.v1Path, "utf8")).products[0].priceValue, 25);
  assert.equal(existsSync(caseDeep.pendingPath), false);
  assert.deepEqual(
    validateV2PublishedData({ dataDir: caseDeep.dataDir, fullPayload: caseDeep.p2, v1Bytes: readFileSync(caseDeep.v1Path) }),
    []
  );
});

test("Final Go Re-Audit v6 (5 & 6): KFCHost, HHost, and BreaCloud strictly reject malformed arrays/objects without emitting false available/unavailable/USD 0.00/月", () => {
  const helpers = { baseRecord: (_s, _r, rec) => rec };

  // 1) KFCHost
  const kfcSource = {
    id: "catalog-kfchost",
    providerId: "kfchost",
    provider: "kfchost",
    catalogFormat: "kfchost",
    url: "https://kfchost.com/api/front/get-ecs-products?region=jp"
  };
  const kfcBase = (over = {}) => ({
    id: 1325,
    name: "星火",
    name_en: "Micro Start",
    desc: "低价入口款",
    status: 1,
    product_group: "ecs",
    price_json: { 1: { price: 99, show_price: 199, is_show: true } },
    option_json: {
      flow: "2000",
      ecs_billing_mode: "fixedFlow",
      system_disk: "10",
      bandwidth_desc: "200M",
      ip: "1",
      memory: "512",
      cpu: "1",
      bandwidth: "200",
      region: "jp"
    },
    is_sell_out: 0,
    ...over
  });
  const runKfc = (items) =>
    parseKfcHost(
      kfcSource,
      { html: JSON.stringify({ code: 0, data: items }), finalUrl: kfcSource.url, statusCode: 200 },
      helpers
    );

  // is_sell_out: [1] and other malformed values MUST yield unknown (never available/unavailable)
  for (const badSellOut of [[1], [0], [], {}, "maybe", 2, "", "   "]) {
    const [row] = runKfc([kfcBase({ is_sell_out: badSellOut })]);
    assert.equal(row.status, "unknown", `KFCHost is_sell_out=${JSON.stringify(badSellOut)} must be unknown`);
    assert.equal(row.stockCount, null);
  }
  // status: [1] and other malformed values MUST yield unknown (never unavailable/available)
  for (const badStatus of [[1], [0], [], {}, "maybe", 2, "", "   "]) {
    const [row] = runKfc([kfcBase({ status: badStatus })]);
    assert.equal(row.status, "unknown", `KFCHost status=${JSON.stringify(badStatus)} must be unknown`);
    assert.equal(row.stockCount, null);
  }
  // price: [] and other malformed/non-positive prices MUST throw (never USD 0.00/月 or available!)
  for (const badPrice of [[], [99], "", "   ", true, false, {}, null, 0, -50, "abc"]) {
    assert.throws(
      () => runKfc([kfcBase({ price_json: { 1: { price: badPrice, show_price: 199 } } })]),
      /KFCHost price schema changed/,
      `KFCHost price=${JSON.stringify(badPrice)} must fail schema check`
    );
  }
  // show_price: [] must not coerce to 0
  const [cleanShowPrice] = runKfc([kfcBase({ price_json: { 1: { price: 99, show_price: [] } } })]);
  assert.equal(cleanShowPrice.price, "USD 0.99/月");
  assert.equal(cleanShowPrice.raw.showPriceCents, null);

  // 2) HHost
  const hhSource = {
    id: "catalog-hhost",
    providerId: "hhost",
    provider: "hhost",
    catalogFormat: "hhost",
    url: "https://members.hhost.com/Console/Cloud/getPlans"
  };
  const hhPlan = (over = {}) => ({
    id: 3,
    cpu: 2,
    memory: 4096,
    hdd_size: 20,
    price: 500,
    down_bandwidth: 750,
    up_bandwidth: 750,
    traffic: 750,
    os_limit: 1,
    nat_port_count: 0,
    stock: { unlimited: true },
    ...over
  });
  const runHHost = (groupOver = {}, planOver = {}) =>
    parseHHost(
      hhSource,
      {
        html: JSON.stringify({
          HK: {
            1: {
              name: "HK DC",
              ip_groups: [{ id: 1, group_name: "BGP", disabled: 0, plans: [hhPlan(planOver)], ...groupOver }]
            }
          }
        }),
        finalUrl: hhSource.url,
        statusCode: 200
      },
      helpers
    );

  for (const badDisabled of [[1], [0], [], {}, "yes", 2, "", "   "]) {
    const [row] = runHHost({ disabled: badDisabled });
    assert.equal(row.status, "unknown", `HHost disabled=${JSON.stringify(badDisabled)} must be unknown`);
    assert.equal(row.stockCount, null);
  }
  const [badSoldOut] = runHHost({}, { stock: { unlimited: false, available: 4, sold_out: [1] } });
  assert.equal(badSoldOut.status, "unknown");
  const [badUnlimited] = runHHost({}, { stock: { unlimited: [true], available: 4 } });
  assert.equal(badUnlimited.status, "unknown");
  const [badAvail] = runHHost({}, { stock: { unlimited: false, available: [0], sold_out: false } });
  assert.equal(badAvail.status, "unknown");
  assert.equal(badAvail.stockCount, null);

  // 3) BreaCloud
  const breaSource = {
    id: "catalog-breacloud",
    providerId: "breacloud",
    provider: "breacloud",
    catalogFormat: "breacloud",
    url: "https://brea.cloud/api/v1/products?currency=HKD"
  };
  const breaProduct = (over = {}) => ({
    id: 83,
    gid: 3,
    group_name: "特惠主机",
    name: "Standard-V1",
    slug: "standard-v1",
    description: "",
    status: "active",
    product_type: "vps",
    billing_mode: "periodic",
    cpu_cores: 1,
    memory_mb: 1024,
    disk_gb: 20,
    bandwidth_mbps: 100,
    traffic_quota_gb: 1000,
    traffic_unlimited: false,
    free_ipv4_count: 1,
    stock_limited: false,
    stock_count: 0,
    hourly_price: null,
    pricing: [{ cycle: "monthly", price: 16500000, setup_fee: 0 }],
    pve_pools: [
      { pool_id: 1, name: "洛杉矶 Pro", location: "洛杉矶", enabled: true, online: true, available: true }
    ],
    ...over
  });
  const runBrea = (over = {}) =>
    parseBreaCloud(
      breaSource,
      {
        html: JSON.stringify({ code: "OK", data: { products: [breaProduct(over)] } }),
        finalUrl: breaSource.url,
        statusCode: 200
      },
      helpers
    );

  // Stock-limited + malformed stock_left: [0] with NO pool.available flag -> MUST be unknown (never available!)
  const [breaNoPoolFlag] = runBrea({
    stock_limited: true,
    stock_left: [0],
    pve_pools: [{ pool_id: 1, name: "洛杉矶 Pro", location: "洛杉矶", enabled: true, online: true }]
  });
  assert.equal(breaNoPoolFlag.status, "unknown");
  assert.equal(breaNoPoolFlag.stockCount, null);

  // Stock-limited + malformed stock_left even WITH pool.available: true -> MUST still be unknown!
  for (const badLeft of [[0], [], "   ", true, false, {}, 1.5, "abc"]) {
    const [row] = runBrea({ stock_limited: true, stock_left: badLeft });
    assert.equal(row.status, "unknown", `BreaCloud stock_left=${JSON.stringify(badLeft)} must be unknown`);
    assert.equal(row.stockCount, null);
  }
  // Stock-limited with missing stock_left -> MUST be unknown!
  const [breaMissingLeft] = runBrea({ stock_limited: true, stock_left: undefined });
  assert.equal(breaMissingLeft.status, "unknown");
  assert.equal(breaMissingLeft.stockCount, null);
  // Missing or malformed pool.available flag -> MUST be unknown!
  const [breaMissingAvail] = runBrea({
    pve_pools: [{ pool_id: 1, name: "洛杉矶 Pro", location: "洛杉矶", enabled: true, online: true }]
  });
  assert.equal(breaMissingAvail.status, "unknown");
  const [breaArrayAvail] = runBrea({
    pve_pools: [{ pool_id: 1, name: "洛杉矶 Pro", location: "洛杉矶", enabled: true, online: true, available: [true] }]
  });
  assert.equal(breaArrayAvail.status, "unknown");
  // Malformed stock_limited flag -> MUST be unknown!
  const [breaBadLimited] = runBrea({ stock_limited: [1], stock_left: 5 });
  assert.equal(breaBadLimited.status, "unknown");
});

test("Final Go Re-Audit v6 (7): JDIDC, CatalogAPI, and NodeMach reject non-scalar IDs ([3], true, {}, etc.) cleanly", () => {
  const helpers = { baseRecord: (s, r, v) => ({ sourceId: s.id, finalUrl: r.finalUrl, ...v }) };
  const jdidcSource = {
    id: "catalog-jdidc-v6",
    providerId: "jdidc",
    provider: "JDIDC",
    url: "https://www.jdidc.cn/api/common/prolist-proxy.php",
    website: "https://www.jdidc.cn/",
    catalogFormat: "jdidc"
  };
  const makeJdidcItem = (id, name = "香港VPS") => ({
    id,
    type: "cloud",
    name,
    product_price: "28.00",
    billingcycle: "monthly",
    stock_control: 1,
    qty: 5,
    description: ""
  });
  const runJdidc = (products) =>
    parseJdidcApi(
      jdidcSource,
      {
        ok: true,
        statusCode: 200,
        finalUrl: jdidcSource.url,
        html: JSON.stringify({ data: { fgs: [{ name: "香港", group: [{ name: "HK", products }] }] } })
      },
      helpers
    );

  // Reject [3] (even alongside valid id=3 so it never collides), true, false, {}, null, "", "   ", 0, -1, 1.5
  for (const badId of [[3], true, false, {}, null, undefined, "", "   ", 0, -1, 1.5, "abc"]) {
    assert.throws(
      () => runJdidc([makeJdidcItem(3, "Real Plan 3"), makeJdidcItem(badId, "Malformed Plan")]),
      /invalid product id/i,
      `JDIDC must reject malformed id=${JSON.stringify(badId)}`
    );
  }

  // Valid numeric integer and positive integer string IDs still succeed
  const validRows = runJdidc([makeJdidcItem(3, "Plan 3"), makeJdidcItem("42", "Plan 42")]);
  assert.equal(validRows.length, 2);
  assert.equal(validRows[0].id, "catalog-jdidc-v6:plan:3");
  assert.equal(validRows[0].orderUrl, "https://www.jdidc.cn/user/product-config.php?id=3");
  assert.equal(validRows[1].id, "catalog-jdidc-v6:plan:42");
  assert.equal(validRows[1].orderUrl, "https://www.jdidc.cn/user/product-config.php?id=42");

  // CatalogApi and NodeMach also reject array/boolean IDs
  const apiSource = { id: "vendor", providerId: "vendor", provider: "Vendor", url: "https://vendor.example/api", catalogFormat: "100tb" };
  for (const badId of [[3], true, {}]) {
    assert.throws(
      () =>
        parseCatalogApi(
          apiSource,
          {
            ok: true,
            statusCode: 200,
            finalUrl: apiSource.url,
            html: JSON.stringify({
              data: {
                list: [
                  {
                    id: badId,
                    name: "KVM",
                    service_type: "compute",
                    is_active: true,
                    is_hidden: false,
                    stock: 2,
                    price: 10,
                    currency: "USD",
                    billing_cycle: "monthly",
                    specs: { cpu: 1, memory: 1024, disk: 20 }
                  }
                ]
              }
            })
          },
          helpers
        ),
      /product identity missing/i
    );
    assert.throws(
      () =>
        parseNodeMach(
          apiSource,
          {
            ok: true,
            statusCode: 200,
            finalUrl: apiSource.url,
            html: `<script data-page="app" type="application/json">${JSON.stringify({
              props: { data: { data: [{ id: badId, name: "Standard", type: "instance", in_stock: true, payable: true, display: 10, description: [] }] } }
            })}</script>`
          },
          helpers
        ),
      /NodeMach product schema changed/i
    );
  }
});

test("Final Go Re-Audit v7 (1): publishBatch while v2/latest.json is readable v1-fallback rejects WITHOUT promoting pending $25, overwriting v1-fallback, or recreating products.json.gz", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v7-1-publish-v1fb-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const dbPath = join(dataDir, "state.sqlite");
  const latestPath = join(dataDir, "v2/latest.json");
  const silent = { log() {}, warn() {}, error() {} };
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t0 = "2026-11-29T05:40:00.000Z";
  const t1 = "2026-11-29T06:00:00.000Z";
  const t2 = "2026-11-29T06:20:00.000Z";
  const t3 = "2026-11-29T06:40:00.000Z";
  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v7-1",
        sourceId: "src-v7-1",
        provider: "V7FallbackHost",
        providerId: "v7fallbackhost",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v7fb.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V7 Fallback Plan",
        orderUrl: "https://v7fb.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ]
  });

  const p0 = makePayload(t0, 5);
  const p1 = makePayload(t1, 10);
  const p2 = makePayload(t2, 25);
  const p3 = makePayload(t3, 30);

  const dbInit = new CollectionState(dbPath);
  const srcObj = { id: "src-v7-1", provider: "V7FallbackHost" };
  await publishBatch({
    fullPayload: p1,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v7-1"],
    stateDbPath: dbPath,
    logger: silent,
    commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
      const plan = dbInit.planSource(srcObj, payload.products, t1, t1);
      dbInit.commitBatch([plan], {
        startedAt: t1,
        summary: payload.summary,
        publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
      });
    }
  });
  dbInit.close();

  // Crash immediately after SQLite commits $25 so .pending-commit.json holds committed $25 while products.json still has $10
  const crashScript = `
    import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
    const [dataDir, v1Path, dbPath, payloadJson] = process.argv.slice(1);
    const payload = JSON.parse(payloadJson);
    const db = new CollectionState(dbPath);
    const srcObj = { id: "src-v7-1", provider: "V7FallbackHost" };
    await publishBatch({
      fullPayload: payload,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-v7-1"],
      stateDbPath: dbPath,
      logger: { log() {}, warn() {}, error() {} },
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
        const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
        db.commitBatch([plan], {
          startedAt: committed.generatedAt,
          summary: committed.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
        });
        process.exit(1);
      }
    });
  `;
  const crashRes = await new Promise((resolveProc, rejectProc) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", crashScript, dataDir, v1Path, dbPath, JSON.stringify(p2)],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    child.on("error", rejectProc);
    child.on("close", (code) => resolveProc({ code }));
  });
  assert.equal(crashRes.code, 1);

  const pendingPath = join(dataDir, "v2/.pending-commit.json");
  const pendingBefore = JSON.parse(readFileSync(pendingPath, "utf8"));
  const stagedV1Path = join(dataDir, "v2", pendingBefore.stagedV1File);

  // Switch explicitly to readable v1-fallback mode (deletes products.json.gz)
  await writeV1FallbackPointer({ dataDir, v1OutputPath: v1Path, logger: silent });
  assert.equal(JSON.parse(readFileSync(latestPath, "utf8")).mode, "v1-fallback");
  assert.equal(existsSync(`${v1Path}.gz`), false);

  // Stale batch (t0 < t1) AND fresh batch (t3 > t2) during explicit v1-fallback MUST both reject BEFORE mutating state!
  for (const candidate of [p0, p3]) {
    await assert.rejects(
      () =>
        publishBatch({
          fullPayload: candidate,
          dataDir,
          v1OutputPath: v1Path,
          expectedSourceIds: ["src-v7-1"],
          stateDbPath: dbPath,
          logger: silent
        }),
      /v1-fallback/i
    );
    assert.equal(
      JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue,
      10,
      "publishBatch during v1-fallback must NOT promote pending $25 or overwrite products.json"
    );
    assert.equal(
      JSON.parse(readFileSync(latestPath, "utf8")).mode,
      "v1-fallback",
      "publishBatch during v1-fallback must NOT overwrite v1-fallback with v2"
    );
    assert.equal(
      existsSync(`${v1Path}.gz`),
      false,
      "publishBatch during v1-fallback must NOT recreate products.json.gz"
    );
    assert.equal(existsSync(pendingPath), true);
    assert.equal(existsSync(stagedV1Path), true);
  }
});

test("Final Go Re-Audit v7 (2): checkSqliteCommittedPublish fails closed when meta is absent and runs.summary has matching snapshotId with v1Sha256: null", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v7-2-null-sha-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const dbPath = join(dataDir, "state.sqlite");
  const silent = { log() {}, warn() {}, error() {} };
  const indexModuleUrl = new URL("../src/index.js", import.meta.url).href;
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t1 = "2026-11-29T07:00:00.000Z";
  const t2 = "2026-11-29T07:20:00.000Z";
  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v7-2",
        sourceId: "src-v7-2",
        provider: "V7RunsHost",
        providerId: "v7runshost",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v7runs.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 3,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V7 Runs Plan",
        orderUrl: "https://v7runs.example/cart.php?a=add&pid=2",
        evidence: "official",
        raw: { pid: "2" }
      })
    ]
  });

  const p1 = makePayload(t1, 10);
  const p2 = makePayload(t2, 25);

  const dbInit = new CollectionState(dbPath);
  const srcObj = { id: "src-v7-2", provider: "V7RunsHost" };
  await publishBatch({
    fullPayload: p1,
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v7-2"],
    stateDbPath: dbPath,
    logger: silent,
    commitState({ snapshotId, v1Sha256, snapshotSha256, payload }) {
      const plan = dbInit.planSource(srcObj, payload.products, t1, t1);
      dbInit.commitBatch([plan], {
        startedAt: t1,
        summary: payload.summary,
        publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: t1 }
      });
    }
  });
  dbInit.close();

  const crashScript = `
    import { CollectionState, publishBatch } from ${JSON.stringify(indexModuleUrl)};
    const [dataDir, v1Path, dbPath, payloadJson] = process.argv.slice(1);
    const payload = JSON.parse(payloadJson);
    const db = new CollectionState(dbPath);
    const srcObj = { id: "src-v7-2", provider: "V7RunsHost" };
    await publishBatch({
      fullPayload: payload,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-v7-2"],
      stateDbPath: dbPath,
      logger: { log() {}, warn() {}, error() {} },
      commitState({ snapshotId, v1Sha256, snapshotSha256, payload: committed }) {
        const plan = db.planSource(srcObj, committed.products, committed.generatedAt, committed.generatedAt);
        db.commitBatch([plan], {
          startedAt: committed.generatedAt,
          summary: committed.summary,
          publishMeta: { snapshotId, v1Sha256, snapshotSha256, generatedAt: committed.generatedAt }
        });
        process.exit(1);
      }
    });
  `;
  const crashRes = await new Promise((resolveProc, rejectProc) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", crashScript, dataDir, v1Path, dbPath, JSON.stringify(p2)],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    child.on("error", rejectProc);
    child.on("close", (code) => resolveProc({ code }));
  });
  assert.equal(crashRes.code, 1);

  const pendingPath = join(dataDir, "v2/.pending-commit.json");
  const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
  const stagedV1Path = join(dataDir, "v2", pending.stagedV1File);

  const corruptedSummaries = [
    { total: 1, snapshotId: pending.snapId, v1Sha256: null },
    { total: 1, snapshotId: pending.snapId },
    { total: 1, snapshotId: pending.snapId, v1Sha256: "not-a-sha256" },
    { total: 1, snapshotId: null, v1Sha256: pending.v1Sha256 }
  ];

  for (const badSummary of corruptedSummaries) {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare("DELETE FROM meta WHERE key = 'last_committed_publish'").run();
    rawDb.prepare("UPDATE runs SET summary = ? WHERE started_at = ?").run(JSON.stringify(badSummary), t2);
    rawDb.close();

    await assert.rejects(
      () =>
        reconcilePublishedState({
          dataDir,
          v1OutputPath: v1Path,
          stateDbPath: dbPath,
          logger: silent
        }),
      /Malformed runs\.summary|Failed to verify SQLite commit record/i,
      `Corrupted runs.summary ${JSON.stringify(badSummary)} must fail closed`
    );
    assert.equal(existsSync(pendingPath), true, ".pending-commit.json must be preserved");
    assert.equal(existsSync(stagedV1Path), true, "staged v1 file must be preserved");
    assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 10);
  }

  // Repair runs.summary -> rolls forward $25 cleanly
  const repairDb = new DatabaseSync(dbPath);
  repairDb
    .prepare("UPDATE runs SET summary = ? WHERE started_at = ?")
    .run(JSON.stringify({ total: 1, snapshotId: pending.snapId, v1Sha256: pending.v1Sha256 }), t2);
  repairDb.close();

  const rec = await reconcilePublishedState({
    dataDir,
    v1OutputPath: v1Path,
    stateDbPath: dbPath,
    logger: silent
  });
  assert.equal(rec.action, "repaired");
  assert.equal(rec.rolledForward, true);
  assert.equal(JSON.parse(readFileSync(v1Path, "utf8")).products[0].priceValue, 25);
  assert.equal(existsSync(pendingPath), false);
});

test("Final Go Re-Audit v7 (3): collectGarbageUnlocked without activeSnapId fails closed on unreadable (EACCES) or corrupt v2/latest.json and preserves 3rd-newest active snapshot", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v7-3-gc-latest-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const latestPath = join(dataDir, "v2/latest.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => {
    try {
      chmodSync(latestPath, 0o644);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v7-3",
        sourceId: "src-v7-3",
        provider: "V7GcHost",
        providerId: "v7gchost",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v7gc.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 2,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V7 GC Plan",
        orderUrl: "https://v7gc.example/cart.php?a=add&pid=3",
        evidence: "official",
        raw: { pid: "3" }
      })
    ]
  });

  const nowMs = Date.now();
  const res0 = await publishBatch({
    fullPayload: makePayload(new Date(nowMs - 40 * 60_000).toISOString(), 8),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v7-3"],
    logger: silent
  });
  const res1 = await publishBatch({
    fullPayload: makePayload(new Date(nowMs - 30 * 60_000).toISOString(), 10),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v7-3"],
    logger: silent
  });
  const res2 = await publishBatch({
    fullPayload: makePayload(new Date(nowMs - 20 * 60_000).toISOString(), 15),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v7-3"],
    logger: silent
  });
  const res3 = await publishBatch({
    fullPayload: makePayload(new Date(nowMs - 10 * 60_000).toISOString(), 20),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v7-3"],
    logger: silent
  });

  // Point v2/latest.json at res1 (3rd-newest snapshot!)
  const activePointerJson = `${JSON.stringify(res1.pointer, null, 2)}\n`;
  writeFileSync(latestPath, activePointerJson, "utf8");

  const snap0Dir = join(dataDir, "snapshots", res0.snapshotId);
  const snap1Dir = join(dataDir, "snapshots", res1.snapshotId);
  const snap2Dir = join(dataDir, "snapshots", res2.snapshotId);
  const snap3Dir = join(dataDir, "snapshots", res3.snapshotId);

  // (a) Unreadable v2/latest.json (chmod 0000) + omitted activeSnapId -> MUST throw fail-closed without deleting any snapshot!
  chmodSync(latestPath, 0o000);
  assert.throws(
    () => collectGarbageUnlocked(dataDir, { maxSnapshots: 2, nowMs }),
    /Failed to read v2\/latest\.json|EACCES|permission denied/i
  );
  assert.equal(existsSync(snap1Dir), true, "Active 3rd-newest snapshot must survive unreadable latest.json");
  assert.equal(existsSync(snap0Dir), true, "No snapshots may be deleted when latest.json is unreadable");

  // (b) Corrupt v2/latest.json + omitted activeSnapId -> MUST throw fail-closed without deleting any snapshot!
  chmodSync(latestPath, 0o644);
  writeFileSync(latestPath, "{corrupt-latest-json", "utf8");
  assert.throws(
    () => collectGarbageUnlocked(dataDir, { maxSnapshots: 2, nowMs }),
    /corrupt v2\/latest\.json/i
  );
  assert.equal(existsSync(snap1Dir), true, "Active 3rd-newest snapshot must survive corrupt latest.json");
  assert.equal(existsSync(snap0Dir), true);

  // (c) Valid readable v2/latest.json pointing to res1 (3rd-newest) + omitted activeSnapId ->
  // MUST protect res1 (active) + res2/res3 (top 2 newest) and only remove inactive 4th-newest res0!
  writeFileSync(latestPath, activePointerJson, "utf8");
  const gcRes = collectGarbageUnlocked(dataDir, { maxSnapshots: 2, nowMs });
  assert.equal(gcRes.removedSnapshots, 1);
  assert.equal(existsSync(snap1Dir), true, "Active 3rd-newest snapshot from latest.json must be protected");
  assert.equal(existsSync(snap2Dir), true);
  assert.equal(existsSync(snap3Dir), true);
  assert.equal(existsSync(snap0Dir), false, "Inactive 4th-newest snapshot should be garbage-collected");
});

test("Final Go Re-Audit v7 (4): runCollection fails closed on unreadable (EACCES) MONITOR_OUTPUT at startup instead of resetting event history", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v7-4-runner-eacces-"));
  const customOutDir = join(dir, "custom");
  const customOutput = join(customOutDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => {
    try {
      chmodSync(customOutput, 0o644);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(customOutDir, { recursive: true });
  writeFileSync(
    join(dir, "monitor/sources.json"),
    JSON.stringify([
      {
        id: "src-v7-4",
        providerId: "v7host",
        provider: "V7Host",
        category: "vps",
        adapter: "whmcs_group",
        url: "https://v7host.example/store"
      }
    ])
  );

  const priorGeneratedAt = "2026-11-28T00:00:00.000Z";
  const priorPayload = {
    schemaVersion: 1,
    generatedAt: priorGeneratedAt,
    publishedAt: priorGeneratedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: "2026-11-20T00:00:00.000Z", retentionDays: 7, limit: 300 },
    events: [
      {
        id: "evt-prior-history-1",
        type: "restock",
        at: priorGeneratedAt,
        productId: "src-v7-4-pid-1",
        provider: "V7Host",
        name: "V7 Plan"
      }
    ],
    products: []
  };
  writeFileSync(customOutput, `${JSON.stringify(priorPayload, null, 2)}\n`, "utf8");
  chmodSync(customOutput, 0o000);

  let fetchCalled = false;
  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: {
          MONITOR_OUTPUT: customOutput,
          MONITOR_FETCH_RETRIES: "0",
          MONITOR_CONCURRENCY: "1"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("<html></html>", { status: 200 });
        }
      }),
    /Failed to read previous monitor snapshot|EACCES|permission denied/i
  );
  assert.equal(fetchCalled, false, "runCollection must fail closed before crawling when MONITOR_OUTPUT is unreadable");

  chmodSync(customOutput, 0o644);
  const preserved = JSON.parse(readFileSync(customOutput, "utf8"));
  assert.equal(preserved.events.length, 1);
  assert.equal(preserved.eventTracking.startedAt, "2026-11-20T00:00:00.000Z");
});

test("Final Go Re-Audit v7 (5 & 6): KFCHost rejects boolean is_sell_out / status (unknown) and fractional price cents (never USD 0.00/月)", () => {
  const helpers = { baseRecord: (_s, _r, rec) => rec };
  const kfcSource = {
    id: "catalog-kfchost-v7",
    providerId: "kfchost",
    provider: "kfchost",
    catalogFormat: "kfchost",
    url: "https://kfchost.com/api/front/get-ecs-products?region=jp"
  };
  const kfcBase = (over = {}) => ({
    id: 1325,
    name: "星火",
    name_en: "Micro Start",
    desc: "低价入口款",
    status: 1,
    product_group: "ecs",
    price_json: { 1: { price: 99, show_price: 199, is_show: true } },
    option_json: {
      flow: "2000",
      ecs_billing_mode: "fixedFlow",
      system_disk: "10",
      bandwidth_desc: "200M",
      ip: "1",
      memory: "512",
      cpu: "1",
      bandwidth: "200",
      region: "jp"
    },
    is_sell_out: 0,
    ...over
  });
  const runKfc = (items) =>
    parseKfcHost(
      kfcSource,
      { html: JSON.stringify({ code: 0, data: items }), finalUrl: kfcSource.url, statusCode: 200 },
      helpers
    );

  // Boolean and string-boolean is_sell_out / status MUST yield status: "unknown" (never available/unavailable)
  for (const boolVal of [false, true, "false", "true", "FALSE", "TRUE"]) {
    const [rowSellOut] = runKfc([kfcBase({ is_sell_out: boolVal })]);
    assert.equal(
      rowSellOut.status,
      "unknown",
      `KFCHost is_sell_out=${JSON.stringify(boolVal)} must yield unknown`
    );
    assert.equal(rowSellOut.stockCount, null);

    const [rowStatus] = runKfc([kfcBase({ status: boolVal })]);
    assert.equal(
      rowStatus.status,
      "unknown",
      `KFCHost status=${JSON.stringify(boolVal)} must yield unknown`
    );
    assert.equal(rowStatus.stockCount, null);
  }
  // Invalid boolean status alongside integer is_sell_out=1 must also stay unknown
  const [mixedBad] = runKfc([kfcBase({ is_sell_out: 1, status: false })]);
  assert.equal(mixedBad.status, "unknown");
  assert.equal(mixedBad.stockCount, null);

  // Valid numeric 0/1 and string "0"/"1" continue to work cleanly
  const [strOpen, strSold, strDelisted] = runKfc([
    kfcBase({ id: 2001, is_sell_out: "0", status: "1" }),
    kfcBase({ id: 2002, is_sell_out: "1", status: "1" }),
    kfcBase({ id: 2003, is_sell_out: "0", status: "0" })
  ]);
  assert.equal(strOpen.status, "available");
  assert.equal(strSold.status, "unavailable");
  assert.equal(strSold.stockCount, 0);
  assert.equal(strDelisted.status, "unavailable");
  assert.equal(strDelisted.stockCount, null);

  // Fractional cents (0.1, 0.5, 99.5, etc.) MUST throw schema error and NEVER emit USD 0.00/月
  for (const fractionalPrice of [0.1, 0.5, 0.99, 99.5, "0.1", "0.5", "99.5", 1e-3]) {
    assert.throws(
      () => runKfc([kfcBase({ price_json: { 1: { price: fractionalPrice, show_price: 199 } } })]),
      /KFCHost price schema changed/,
      `KFCHost price=${JSON.stringify(fractionalPrice)} must fail strict positive integer cents check`
    );
  }

  // Minimum valid integer cent (1) emits USD 0.01/月 and fractional show_price is ignored cleanly
  const [oneCent] = runKfc([kfcBase({ price_json: { 1: { price: 1, show_price: 0.1 } } })]);
  assert.equal(oneCent.price, "USD 0.01/月");
  assert.equal(oneCent.priceValue, 0.01);
  assert.equal(oneCent.raw.showPriceCents, null);
});

test("Final Go Re-Audit v7 (7): startMonitorDaemon writes daemon-status.json to active release data root with explicit cwd, MONITOR_DATA_DIR, and symlinked scripts/", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v7-7-daemon-paths-"));
  const silent = { log() {}, warn() {}, error() {} };
  const repoScriptsDir = fileURLToPath(new URL("../../../scripts", import.meta.url));
  const handles = [];
  const children = [];
  t.after(async () => {
    for (const h of handles) {
      try {
        await h.stop();
      } catch {
        // ignore
      }
    }
    for (const c of children) {
      if (c.exitCode === null && !c.killed) {
        try {
          c.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // (a) Explicit cwd with symlinked scripts/ -> writes daemon-status.json under releaseRoot/data and resolves scripts under releaseRoot/scripts
  const physicalRoot = join(dir, "physical-target");
  const releaseRoot = join(dir, "active-release");
  mkdirSync(join(physicalRoot, "scripts"), { recursive: true });
  mkdirSync(join(physicalRoot, "data"), { recursive: true });
  writeFileSync(join(physicalRoot, "scripts/fx-rates.mjs"), "// stub\n");
  writeFileSync(join(physicalRoot, "scripts/monitor.mjs"), "// stub\n");
  mkdirSync(join(releaseRoot, "data"), { recursive: true });
  symlinkSync(join(physicalRoot, "scripts"), join(releaseRoot, "scripts"));

  const seenScripts = [];
  const handleA = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: releaseRoot,
      env: { ...process.env, MONITOR_DATA_DIR: "" },
      logger: silent,
      runScript: async (scriptPath, scriptCwd) => {
        seenScripts.push({ scriptPath, scriptCwd });
        throw new Error("stop-after-script-capture");
      }
    }
  );
  handles.push(handleA);
  assert.equal(
    existsSync(join(releaseRoot, "data/daemon-status.json")),
    true,
    "daemon-status.json must be written to active release's data/ directory"
  );
  assert.equal(
    existsSync(join(physicalRoot, "data/daemon-status.json")),
    false,
    "daemon-status.json must NOT be written to physical scripts target's data/ directory"
  );
  assert.equal(seenScripts.length, 1);
  assert.equal(seenScripts[0].scriptPath, join(releaseRoot, "scripts/fx-rates.mjs"));
  assert.equal(seenScripts[0].scriptCwd, releaseRoot);

  // (b) Explicit MONITOR_DATA_DIR overrides data root for daemon-status.json and reconcilePublished
  const sharedDataDir = join(dir, "shared-data");
  mkdirSync(sharedDataDir, { recursive: true });
  const freshIso = new Date(Date.now() - 30_000).toISOString();
  writeFileSync(
    join(sharedDataDir, "products.json"),
    JSON.stringify({ generatedAt: freshIso, summary: { total: 1, available: 1 } })
  );
  writeFileSync(
    join(sharedDataDir, "fx.json"),
    JSON.stringify({ base: "CNY", date: freshIso.slice(0, 10), fetchedAt: freshIso, rates: { CNY: 1 } })
  );
  const reconcileCalls = [];
  const handleB = await startMonitorDaemon(
    { serve: false, gitPush: false },
    {
      cwd: releaseRoot,
      env: { ...process.env, MONITOR_DATA_DIR: sharedDataDir },
      logger: silent,
      reconcilePublished: async (opts) => {
        reconcileCalls.push(opts);
        return { action: "clean" };
      }
    }
  );
  handles.push(handleB);
  await handleB.stop();
  assert.equal(
    existsSync(join(sharedDataDir, "daemon-status.json")),
    true,
    "MONITOR_DATA_DIR must control daemon-status.json path"
  );
  assert.equal(reconcileCalls.length, 1);
  assert.equal(reconcileCalls[0].dataDir, sharedDataDir);
  assert.equal(reconcileCalls[0].v1OutputPath, join(sharedDataDir, "products.json"));

  // (c) Direct CLI launch via symlinked scripts/ directory (`node <symRelease>/scripts/monitor-daemon.mjs`)
  // MUST default cwd to logical <symRelease> (NOT physical repo target!) and write <symRelease>/data/daemon-status.json!
  const symRelease = join(dir, "symlinked-release");
  const symDataDir = join(symRelease, "data");
  mkdirSync(symDataDir, { recursive: true });
  symlinkSync(repoScriptsDir, join(symRelease, "scripts"));
  writeFileSync(
    join(symDataDir, "products.json"),
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: freshIso,
      publishedAt: freshIso,
      sourceCount: 1,
      summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: freshIso, retentionDays: 7, limit: 300 },
      events: [],
      products: []
    })
  );
  writeFileSync(
    join(symDataDir, "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: freshIso.slice(0, 10),
      fetchedAt: freshIso,
      source: "ECB",
      rates: { CNY: 1, USD: 7.2 }
    })
  );

  const symStatusPath = join(symDataDir, "daemon-status.json");
  const childEnv = { ...process.env };
  delete childEnv.MONITOR_DATA_DIR;
  delete childEnv.MONITOR_OUTPUT;
  delete childEnv.MONITOR_STATE_DB;
  const child = spawn(process.execPath, [join(symRelease, "scripts/monitor-daemon.mjs")], {
    cwd: dir,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(child);

  const waitDeadline = Date.now() + 8_000;
  while (!existsSync(symStatusPath) && child.exitCode === null && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(
    existsSync(symStatusPath),
    true,
    "Symlinked scripts/monitor-daemon.mjs must write daemon-status.json inside active release data dir"
  );
  const symStatus = JSON.parse(readFileSync(symStatusPath, "utf8"));
  assert.equal(symStatus.pid, child.pid);

  const exitCode = await new Promise((resolveExit) => {
    const tmr = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolveExit(-1);
    }, 5_000);
    child.once("exit", (code) => {
      clearTimeout(tmr);
      resolveExit(code);
    });
    child.kill("SIGTERM");
  });
  assert.equal(exitCode, 0);
});

test("Final Go Re-Audit v8 (1): startMonitorDaemon with MONITOR_ONLY or alternate MONITOR_OUTPUT never reconciles or overwrites production v2/latest.json", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v8-1-subset-reconcile-"));
  const dataDir = join(dir, "data");
  const prodV1Path = join(dataDir, "products.json");
  const subsetDir = join(dir, "subset");
  const subsetOutPath = join(subsetDir, "products.json");
  const altOutPath = join(dir, "alt/products.json");
  const silent = { log() {}, warn() {}, error() {} };
  const handles = [];
  t.after(async () => {
    for (const h of handles) {
      try {
        await h.stop();
      } catch {
        // ignore
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const makeProdPayload = (generatedAt, count) => {
    const products = Array.from({ length: count }, (_, idx) =>
      enrichProductSignals({
        id: `v8-1-plan-${idx + 1}`,
        sourceId: `src-${idx + 1}`,
        provider: `Provider${idx + 1}`,
        providerId: `provider${idx + 1}`,
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: `https://p${idx + 1}.example/`,
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: "$12.00/月",
        priceValue: 12,
        currency: "USD",
        name: `Plan ${idx + 1}`,
        orderUrl: `https://p${idx + 1}.example/cart.php?a=add&pid=${idx + 1}`,
        evidence: "official",
        raw: { pid: String(idx + 1) }
      })
    );
    return {
      schemaVersion: 1,
      generatedAt,
      publishedAt: generatedAt,
      sourceCount: count,
      summary: { total: count, available: count, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
      events: [],
      products
    };
  };

  const tProd = new Date(Date.now() - 2 * 60_000).toISOString();
  const prodPayload = makeProdPayload(tProd, 2);
  const pubRes = await publishBatch({
    fullPayload: prodPayload,
    dataDir,
    v1OutputPath: prodV1Path,
    expectedSourceIds: ["src-1", "src-2"],
    logger: silent
  });
  writeFileSync(
    join(dataDir, "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: tProd.slice(0, 10),
      fetchedAt: tProd,
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    })
  );

  const latestBefore = readFileSync(join(dataDir, "v2/latest.json"), "utf8");
  const prodV1Before = readFileSync(prodV1Path, "utf8");
  const snapshotsBefore = readdirSync(join(dataDir, "snapshots")).sort();

  // Pre-seed a 1-record subset file at subsetOutPath before running daemon --once with MONITOR_ONLY=src-1
  mkdirSync(subsetDir, { recursive: true });
  const tSub1 = new Date(Date.now() - 60_000).toISOString();
  const tSub2 = new Date().toISOString();
  writeFileSync(subsetOutPath, JSON.stringify(makeProdPayload(tSub1, 1)));

  const seenEnvs = [];
  const handleSubset = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: dir,
      env: {
        ...process.env,
        MONITOR_DATA_DIR: dataDir,
        MONITOR_ONLY: "src-1",
        MONITOR_OUTPUT: subsetOutPath
      },
      logger: silent,
      runScript: async (scriptPath, _cwd, _timeout, _onChild, opts) => {
        seenEnvs.push({ scriptPath, env: opts?.env });
        if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(opts.env.MONITOR_OUTPUT, JSON.stringify(makeProdPayload(tSub2, 1)));
        }
        return { stdout: "", stderr: "" };
      }
    }
  );
  handles.push(handleSubset);

  assert.equal(handleSubset.state.lastError, null);
  assert.equal(
    readFileSync(join(dataDir, "v2/latest.json"), "utf8"),
    latestBefore,
    "MONITOR_ONLY + separate MONITOR_OUTPUT must NOT touch production v2/latest.json"
  );
  assert.equal(
    JSON.parse(readFileSync(join(dataDir, "v2/latest.json"), "utf8")).snapshotId,
    pubRes.snapshotId
  );
  assert.equal(readFileSync(prodV1Path, "utf8"), prodV1Before);
  assert.deepEqual(readdirSync(join(dataDir, "snapshots")).sort(), snapshotsBefore);
  assert.equal(seenEnvs.length, 1);
  assert.equal(seenEnvs[0].env.MONITOR_ONLY, "src-1");
  assert.equal(seenEnvs[0].env.MONITOR_OUTPUT, subsetOutPath);

  // Also test alternate non-production MONITOR_OUTPUT WITHOUT MONITOR_ONLY -> still must NOT touch production v2/latest.json!
  mkdirSync(join(dir, "alt"), { recursive: true });
  writeFileSync(altOutPath, JSON.stringify(makeProdPayload(tSub1, 1)));
  const handleAlt = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: dir,
      env: {
        ...process.env,
        MONITOR_DATA_DIR: dataDir,
        MONITOR_ONLY: "",
        MONITOR_OUTPUT: altOutPath
      },
      logger: silent,
      runScript: async (scriptPath, _cwd, _timeout, _onChild, opts) => {
        if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(opts.env.MONITOR_OUTPUT, JSON.stringify(makeProdPayload(tSub2, 1)));
        }
        return { stdout: "", stderr: "" };
      }
    }
  );
  handles.push(handleAlt);

  assert.equal(handleAlt.state.lastError, null);
  assert.equal(
    readFileSync(join(dataDir, "v2/latest.json"), "utf8"),
    latestBefore,
    "Alternate non-production MONITOR_OUTPUT must NOT reconcile production v2/latest.json"
  );
  assert.deepEqual(readdirSync(join(dataDir, "snapshots")).sort(), snapshotsBefore);
});

test("Final Go Re-Audit v8 (2): startMonitorDaemon with explicit dataDir=A overrides inherited MONITOR_DATA_DIR=B for children and gitPush publishes $25 from A", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v8-2-daemon-datadir-"));
  const repoDir = join(dir, "work");
  const remoteDir = join(dir, "remote.git");
  const dirA = join(dir, "data-a");
  const dirB = join(dir, "data-b");
  const silent = { log() {}, warn() {}, error() {} };
  const handles = [];
  t.after(async () => {
    for (const h of handles) {
      try {
        await h.stop();
      } catch {
        // ignore
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(repoDir, "data"), { recursive: true });
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const git = (...args) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  git("init", "--bare", "-b", "main", remoteDir);
  git("remote", "add", "origin", remoteDir);
  writeFileSync(join(repoDir, "README.md"), "repo\n");
  git("add", "README.md");
  git("commit", "-m", "Init");
  git("push", "origin", "HEAD:refs/heads/main");

  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "v8-2-plan-1",
        sourceId: "src-v8-2",
        provider: "V8Host",
        providerId: "v8host",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v8host.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 4,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V8 Plan",
        orderUrl: "https://v8host.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ]
  });

  const tOld = "2026-11-28T01:00:00.000Z";
  const tNew = "2026-11-28T02:00:00.000Z";
  // Plant stale $10 snapshots in BOTH cwd/data and inherited MONITOR_DATA_DIR=B
  writeFileSync(join(repoDir, "data/products.json"), JSON.stringify(makePayload(tOld, 10)));
  writeFileSync(join(dirB, "products.json"), JSON.stringify(makePayload(tOld, 10)));

  const seenRuns = [];
  const cleanBaseEnv = { ...process.env };
  delete cleanBaseEnv.MONITOR_OUTPUT;
  delete cleanBaseEnv.MONITOR_FX_FILE;
  delete cleanBaseEnv.MONITOR_ONLY;

  const handle = await startMonitorDaemon(
    { once: true, serve: false, gitPush: true, dataBranch: "data" },
    {
      cwd: repoDir,
      dataDir: dirA,
      env: { ...cleanBaseEnv, MONITOR_DATA_DIR: dirB },
      logger: silent,
      runScript: async (scriptPath, scriptCwd, _timeout, _onChild, opts) => {
        seenRuns.push({ scriptPath, scriptCwd, env: opts?.env });
        if (scriptPath.endsWith("fx-rates.mjs")) {
          writeFileSync(
            opts.env.MONITOR_FX_FILE,
            JSON.stringify({
              base: "CNY",
              date: "2026-11-28",
              fetchedAt: tNew,
              source: "ECB",
              sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
              rates: { CNY: 1, USD: 7, EUR: 7.5 }
            })
          );
        } else if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(opts.env.MONITOR_OUTPUT, JSON.stringify(makePayload(tNew, 25)));
        }
        return { stdout: "", stderr: "" };
      }
    }
  );
  handles.push(handle);

  assert.equal(handle.state.lastError, null, `Daemon cycle must succeed: ${handle.state.lastError}`);
  assert.equal(seenRuns.length, 2, "Must run fx-rates.mjs and monitor.mjs");
  for (const run of seenRuns) {
    assert.equal(run.env.MONITOR_DATA_DIR, dirA, `${run.scriptPath} must receive explicit dataDir A`);
    assert.equal(run.env.MONITOR_OUTPUT, join(dirA, "products.json"));
    assert.equal(run.env.MONITOR_FX_FILE, join(dirA, "fx.json"));
  }
  assert.equal(existsSync(join(dirA, "daemon-status.json")), true);
  assert.equal(existsSync(join(dirB, "daemon-status.json")), false);
  assert.equal(JSON.parse(readFileSync(join(dirA, "products.json"), "utf8")).products[0].priceValue, 25);
  assert.equal(JSON.parse(readFileSync(join(dirB, "products.json"), "utf8")).products[0].priceValue, 10);

  // Verify real publishSnapshot pushed the exact validated $25 snapshot from dirA (NOT $10 from cwd/data or dirB)!
  const pushedProducts = JSON.parse(git("--git-dir", remoteDir, "show", "refs/heads/data:data/products.json"));
  const pushedFx = JSON.parse(git("--git-dir", remoteDir, "show", "refs/heads/data:data/fx.json"));
  assert.equal(pushedProducts.products[0].priceValue, 25);
  assert.equal(pushedFx.rates.USD, 7);
});

test("Final Go Re-Audit v8 (3): trailing '}' in products.json with valid products.json.gz fails closed without resetting events or overwriting products.json.gz", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v8-3-corrupt-v1-gz-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const v1GzPath = `${v1Path}.gz`;
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "monitor"), { recursive: true });
  const sourceUrl = "https://v8corrupt.example/product/basic";
  writeFileSync(
    join(dir, "monitor/sources.json"),
    JSON.stringify([
      {
        id: "src-v8-3",
        providerId: "v8corrupt",
        provider: "V8Corrupt",
        category: "vps",
        adapter: "vircs_inertia_product",
        url: sourceUrl
      }
    ])
  );

  const pageHtml = (available, total) =>
    `<script data-page="app" type="application/json">${JSON.stringify({
      props: { data: { available, total, data: { id: 77, name: "Corrupt Guard VPS", payable: true, description: [] } } }
    })}</script>`;

  const baseEnv = {
    MONITOR_DATA_DIR: dataDir,
    MONITOR_FETCH_RETRIES: "0",
    MONITOR_CONCURRENCY: "1"
  };

  // Cycle 1: unavailable (stock 0)
  const r1 = await runCollection({
    cwd: dir,
    env: baseEnv,
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml(0, 10), { status: 200 })
  });
  const startedAt = r1.eventTracking.startedAt;
  assert.equal(r1.events.length, 0);

  // Brief sleep so Cycle 2 has a strictly later generatedAt timestamp
  await new Promise((r) => setTimeout(r, 15));

  // Cycle 2: available (stock 5) -> emits restock event in BOTH products.json and products.json.gz
  const r2 = await runCollection({
    cwd: dir,
    env: baseEnv,
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml(5, 10), { status: 200 })
  });
  assert.equal(r2.events.length, 1);
  assert.equal(r2.events[0].type, "restock");
  assert.equal(r2.eventTracking.startedAt, startedAt);
  assert.equal(existsSync(v1GzPath), true);

  const validGzBytes = readFileSync(v1GzPath);
  const corruptPlainText = `${readFileSync(v1Path, "utf8")}}`;
  writeFileSync(v1Path, corruptPlainText, "utf8");

  // Cycle 3: corrupt products.json with valid products.json.gz MUST fail closed BEFORE crawling!
  let fetchCalled = false;
  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: baseEnv,
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response(pageHtml(5, 10), { status: 200 });
        }
      }),
    /Corrupt baseline JSON/i
  );
  assert.equal(fetchCalled, false, "Must fail closed before crawling when products.json is corrupt alongside .gz");
  assert.equal(
    readFileSync(v1GzPath).equals(validGzBytes),
    true,
    "Valid products.json.gz must NOT be overwritten"
  );
  const preservedFromGz = JSON.parse(gunzipSync(readFileSync(v1GzPath)).toString("utf8"));
  assert.equal(preservedFromGz.events.length, 1);
  assert.equal(preservedFromGz.events[0].type, "restock");
  assert.equal(preservedFromGz.eventTracking.startedAt, startedAt);
});

test("Final Go Re-Audit v8 (4): collectGarbageUnlocked fails closed without deleting 3rd-newest snapshot when latest.json snapshotPath/auditDirPath disagrees with snapshotId", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v8-4-gc-inconsistent-"));
  const dataDir = join(dir, "data");
  const v1Path = join(dataDir, "products.json");
  const latestPath = join(dataDir, "v2/latest.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const makePayload = (generatedAt, priceValue) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "plan-v8-4",
        sourceId: "src-v8-4",
        provider: "V8GcHost",
        providerId: "v8gchost",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v8gc.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 3,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V8 GC Plan",
        orderUrl: "https://v8gc.example/cart.php?a=add&pid=4",
        evidence: "official",
        raw: { pid: "4" }
      })
    ]
  });

  const nowMs = Date.now();
  const res0 = await publishBatch({
    fullPayload: makePayload(new Date(nowMs - 40 * 60_000).toISOString(), 8),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v8-4"],
    logger: silent
  });
  const res1 = await publishBatch({
    fullPayload: makePayload(new Date(nowMs - 30 * 60_000).toISOString(), 10),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v8-4"],
    logger: silent
  });
  const res2 = await publishBatch({
    fullPayload: makePayload(new Date(nowMs - 20 * 60_000).toISOString(), 15),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v8-4"],
    logger: silent
  });
  const res3 = await publishBatch({
    fullPayload: makePayload(new Date(nowMs - 10 * 60_000).toISOString(), 20),
    dataDir,
    v1OutputPath: v1Path,
    expectedSourceIds: ["src-v8-4"],
    logger: silent
  });

  const snapDirs = [res0, res1, res2, res3].map((r) => join(dataDir, "snapshots", r.snapshotId));

  // (a) snapshotId names newest (res3) while BOTH snapshotPath and auditDirPath name 3rd-newest (res1)
  writeFileSync(
    latestPath,
    JSON.stringify({
      ...res3.pointer,
      snapshotId: res3.snapshotId,
      snapshotPath: `data/snapshots/${res1.snapshotId}/snapshot.json`,
      auditDirPath: `data/snapshots/${res1.snapshotId}/audit`
    }),
    "utf8"
  );
  assert.throws(
    () => collectGarbageUnlocked(dataDir, { maxSnapshots: 2, nowMs }),
    /inconsistent v2\/latest\.json/i
  );
  for (const snapDir of snapDirs) {
    assert.equal(existsSync(snapDir), true, `Must delete ZERO snapshots when snapshotPath/auditDirPath disagree (${snapDir})`);
  }

  // (b) Only auditDirPath disagrees (naming 3rd-newest res1) while snapshotPath matches res3
  writeFileSync(
    latestPath,
    JSON.stringify({
      ...res3.pointer,
      snapshotId: res3.snapshotId,
      snapshotPath: `data/snapshots/${res3.snapshotId}/snapshot.json`,
      auditDirPath: `data/snapshots/${res1.snapshotId}/audit`
    }),
    "utf8"
  );
  assert.throws(
    () => collectGarbageUnlocked(dataDir, { maxSnapshots: 2, nowMs }),
    /inconsistent v2\/latest\.json/i
  );
  assert.throws(
    () => collectGarbageUnlocked(dataDir, { activeSnapId: res3.snapshotId, maxSnapshots: 2, nowMs }),
    /inconsistent v2\/latest\.json/i
  );
  for (const snapDir of snapDirs) {
    assert.equal(existsSync(snapDir), true, `3rd-newest snapshot must survive auditDirPath mismatch (${snapDir})`);
  }
});

test("Final Go Re-Audit v8 (5): fx-rates.js and runner.js read and write MONITOR_DATA_DIR/fx.json instead of cwd/data/fx.json", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v8-5-fx-datadir-"));
  const cwdDataDir = join(dir, "data");
  const customDataDir = join(dir, "custom-data");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(cwdDataDir, { recursive: true });
  mkdirSync(customDataDir, { recursive: true });
  mkdirSync(join(dir, "monitor"), { recursive: true });

  // Plant USD rate 8 in cwd/data/fx.json
  writeFileSync(
    join(cwdDataDir, "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: "2026-11-28",
      fetchedAt: "2026-11-28T10:00:00.000Z",
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 8, EUR: 10 }
    })
  );

  const envWithDataDir = { ...process.env, MONITOR_DATA_DIR: customDataDir };
  delete envWithDataDir.MONITOR_FX_FILE;
  delete envWithDataDir.MONITOR_OUTPUT;
  delete envWithDataDir.MONITOR_ONLY;

  // updateRates writes USD rate 7 into MONITOR_DATA_DIR/fx.json (leaving cwd/data/fx.json at 8)
  const ecbXmlRate7 = `<gesmes:Envelope><Cube><Cube time='2026-11-28'><Cube currency='CNY' rate='7.0'/><Cube currency='USD' rate='1.0'/></Cube></Cube></gesmes:Envelope>`;
  const fxRes = await updateRates({
    cwd: dir,
    env: envWithDataDir,
    now: "2026-11-28T12:00:00.000Z",
    logger: silent,
    fetchImpl: async () => new Response(ecbXmlRate7, { status: 200 })
  });
  assert.equal(fxRes.updated, true);
  assert.equal(JSON.parse(readFileSync(join(customDataDir, "fx.json"), "utf8")).rates.USD, 7);
  assert.equal(JSON.parse(readFileSync(join(cwdDataDir, "fx.json"), "utf8")).rates.USD, 8);

  // runner.js reads MONITOR_DATA_DIR/fx.json (USD rate 7), NOT cwd/data/fx.json (USD rate 8)
  const sourceUrl = "https://v8fx.example/product/basic";
  writeFileSync(
    join(dir, "monitor/sources.json"),
    JSON.stringify([
      {
        id: "src-v8-5",
        providerId: "v8fx",
        provider: "V8Fx",
        category: "vps",
        adapter: "vircs_inertia_product",
        url: sourceUrl
      }
    ])
  );
  const pageHtml = `<script data-page="app" type="application/json">${JSON.stringify({
    props: { data: { available: 2, total: 10, data: { id: 88, name: "FX Plan", payable: true, description: [] } } }
  })}</script>`;

  const payload = await runCollection({
    cwd: dir,
    env: {
      ...envWithDataDir,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml, { status: 200 })
  });
  assert.equal(payload.exchangeRates?.rates?.USD, 7, "runner.js must embed USD rate 7 from MONITOR_DATA_DIR/fx.json");
  assert.equal(
    JSON.parse(readFileSync(join(customDataDir, "products.json"), "utf8")).exchangeRates?.rates?.USD,
    7
  );
});

test("Final Go Re-Audit v8 (6): symlinked scripts/fx-rates.mjs, collection-guard.mjs, and validate-monitor-data.mjs execute normally", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v8-6-symlink-scripts-"));
  const repoScriptsDir = fileURLToPath(new URL("../../../scripts", import.meta.url));
  const symRelease = join(dir, "release-sym");
  const targetDataDir = join(dir, "target-data");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(symRelease, { recursive: true });
  mkdirSync(targetDataDir, { recursive: true });
  symlinkSync(repoScriptsDir, join(symRelease, "scripts"));

  // Preload mock fetch for symlinked scripts/fx-rates.mjs
  const fetchCountFile = join(dir, "fx-fetch-count.txt");
  const preloadPath = join(dir, "mock-ecb-fetch.mjs");
  const todayIso = new Date().toISOString().slice(0, 10);
  writeFileSync(
    preloadPath,
    `
      import { writeFileSync } from "node:fs";
      let count = 0;
      globalThis.fetch = async () => {
        count += 1;
        writeFileSync(${JSON.stringify(fetchCountFile)}, String(count));
        return new Response(
          "<gesmes:Envelope><Cube><Cube time='${todayIso}'><Cube currency='CNY' rate='7.0'/><Cube currency='USD' rate='1.0'/></Cube></Cube></gesmes:Envelope>",
          { status: 200 }
        );
      };
    `
  );

  const cleanEnv = { ...process.env, MONITOR_DATA_DIR: targetDataDir };
  delete cleanEnv.MONITOR_FX_FILE;
  delete cleanEnv.MONITOR_OUTPUT;
  delete cleanEnv.MONITOR_ONLY;

  // 1) Symlinked scripts/fx-rates.mjs must execute and write targetDataDir/fx.json (NOT silently exit 0!)
  const fxOut = execFileSync(
    process.execPath,
    ["--import", preloadPath, join(symRelease, "scripts/fx-rates.mjs")],
    { cwd: symRelease, env: cleanEnv, encoding: "utf8", timeout: 10_000 }
  );
  assert.match(fxOut, /Wrote .*fx\.json/);
  assert.equal(readFileSync(fetchCountFile, "utf8").trim(), "1");
  assert.equal(JSON.parse(readFileSync(join(targetDataDir, "fx.json"), "utf8")).rates.USD, 7);

  // 2) Symlinked scripts/collection-guard.mjs must execute and emit JSON decision
  const guardOut = execFileSync(
    process.execPath,
    [join(symRelease, "scripts/collection-guard.mjs")],
    { cwd: symRelease, env: cleanEnv, encoding: "utf8", timeout: 10_000 }
  );
  const decision = JSON.parse(guardOut.trim());
  assert.equal(typeof decision.collect, "boolean");
  assert.equal(decision.fxStale, false);

  // 3) Symlinked scripts/validate-monitor-data.mjs must execute (failing on missing products.json instead of silent exit 0)
  assert.throws(
    () =>
      execFileSync(process.execPath, [join(symRelease, "scripts/validate-monitor-data.mjs")], {
        cwd: symRelease,
        env: cleanEnv,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 10_000
      }),
    /Monitor data validation failed|ENOENT/
  );
});

test("Final Go Re-Audit v8 (7): createStaticServer serves new fx.json immediately after atomic data symlink swap while old target still exists", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v8-7-symlink-swap-"));
  const root = join(dir, "root");
  const dataOld = join(dir, "data-old");
  const dataNew = join(dir, "data-new");
  let server;
  t.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(root, { recursive: true });
  mkdirSync(dataOld, { recursive: true });
  mkdirSync(dataNew, { recursive: true });
  writeFileSync(join(root, "index.html"), "<!doctype html><title>Swap</title>");
  writeFileSync(join(root, ".env"), "SECRET=1");
  writeFileSync(join(dataOld, "fx.json"), JSON.stringify({ target: "old", rates: { USD: 8 } }));
  writeFileSync(join(dataNew, "fx.json"), JSON.stringify({ target: "new", rates: { USD: 7 } }));
  // Nested symlink inside dataNew must still be rejected with 403 after swap
  symlinkSync(join(root, ".env"), join(dataNew, "products.json"));
  symlinkSync(dataOld, join(root, "data"));

  server = createStaticServer(root);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const firstRes = await fetch(`${base}/data/fx.json`);
  assert.equal(firstRes.status, 200);
  assert.deepEqual(await firstRes.json(), { target: "old", rates: { USD: 8 } });

  // Atomic symlink swap while dataOld remains intact on disk
  const nextLink = join(root, "data.next");
  symlinkSync(dataNew, nextLink);
  renameSync(nextLink, join(root, "data"));
  assert.equal(existsSync(dataOld), true, "Old target directory must still exist during test");

  const swappedRes = await fetch(`${base}/data/fx.json`);
  assert.equal(swappedRes.status, 200);
  assert.deepEqual(await swappedRes.json(), { target: "new", rates: { USD: 7 } });

  // Nested symlink beneath swapped data root is still blocked with 403
  assert.equal((await fetch(`${base}/data/products.json`)).status, 403);
});

test("Final Go Re-Audit v8 (8): KFCHost rejects whitespace-padded ' 0 ' and ' 1 ' flags with unknown status and null stockCount", () => {
  const helpers = { baseRecord: (_s, _r, rec) => rec };
  const kfcSource = {
    id: "catalog-kfchost-v8",
    providerId: "kfchost",
    provider: "kfchost",
    catalogFormat: "kfchost",
    url: "https://kfchost.com/api/front/get-ecs-products?region=jp"
  };
  const kfcBase = (over = {}) => ({
    id: 1325,
    name: "星火",
    name_en: "Micro Start",
    desc: "低价入口款",
    status: 1,
    product_group: "ecs",
    price_json: { 1: { price: 99, show_price: 199, is_show: true } },
    option_json: {
      flow: "2000",
      ecs_billing_mode: "fixedFlow",
      system_disk: "10",
      bandwidth_desc: "200M",
      ip: "1",
      memory: "512",
      cpu: "1",
      bandwidth: "200",
      region: "jp"
    },
    is_sell_out: 0,
    ...over
  });
  const runKfc = (items) =>
    parseKfcHost(
      kfcSource,
      { html: JSON.stringify({ code: 0, data: items }), finalUrl: kfcSource.url, statusCode: 200 },
      helpers
    );

  for (const padded of [" 0 ", " 1 ", "0 ", " 1", "\t0\n", "\n1 "]) {
    const [rowSellOut] = runKfc([kfcBase({ is_sell_out: padded })]);
    assert.equal(rowSellOut.status, "unknown", `is_sell_out=${JSON.stringify(padded)} must yield unknown`);
    assert.equal(rowSellOut.stockCount, null);

    const [rowStatus] = runKfc([kfcBase({ status: padded })]);
    assert.equal(rowStatus.status, "unknown", `status=${JSON.stringify(padded)} must yield unknown`);
    assert.equal(rowStatus.stockCount, null);
  }

  const [mixedPadded] = runKfc([kfcBase({ is_sell_out: 1, status: " 1 " })]);
  assert.equal(mixedPadded.status, "unknown");
  assert.equal(mixedPadded.stockCount, null);

  // Exact "0"/"1" and 0/1 continue to work
  const [exactOpen, exactSold] = runKfc([
    kfcBase({ id: 3001, is_sell_out: "0", status: "1" }),
    kfcBase({ id: 3002, is_sell_out: "1", status: "1" })
  ]);
  assert.equal(exactOpen.status, "available");
  assert.equal(exactSold.status, "unavailable");
  assert.equal(exactSold.stockCount, 0);
});

test("Final Go Re-Audit v9 (1): canonicalized symlinked MONITOR_DATA_DIR vs physical MONITOR_OUTPUT refuses MONITOR_ONLY fail-closed in runner and monitor-daemon --once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v9-1-symlink-subset-guard-"));
  const repoScriptsDir = fileURLToPath(new URL("../../../scripts", import.meta.url));
  const releaseDir = join(dir, "release");
  const physicalDataDir = join(dir, "physical-data");
  const releaseDataLink = join(releaseDir, "data");
  const emptyReleaseDir = join(dir, "release-empty");
  const emptyPhysicalDataDir = join(dir, "physical-data-empty");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(releaseDir, "monitor"), { recursive: true });
  mkdirSync(physicalDataDir, { recursive: true });
  symlinkSync(physicalDataDir, releaseDataLink);
  symlinkSync(repoScriptsDir, join(releaseDir, "scripts"));

  mkdirSync(join(emptyReleaseDir, "monitor"), { recursive: true });
  mkdirSync(emptyPhysicalDataDir, { recursive: true });
  symlinkSync(emptyPhysicalDataDir, join(emptyReleaseDir, "data"));

  const sources = [
    {
      id: "v9-src-a",
      providerId: "v9a",
      provider: "V9Alpha",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v9a.example/product/a"
    },
    {
      id: "v9-src-b",
      providerId: "v9b",
      provider: "V9Beta",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v9b.example/product/b"
    }
  ];
  writeFileSync(join(releaseDir, "monitor/sources.json"), JSON.stringify(sources));
  writeFileSync(join(emptyReleaseDir, "monitor/sources.json"), JSON.stringify(sources));

  const tProd = new Date(Date.now() - 60_000).toISOString();
  const prodPayload = {
    schemaVersion: 1,
    generatedAt: tProd,
    publishedAt: tProd,
    sourceCount: 2,
    summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: tProd, retentionDays: 7, limit: 300 },
    events: [],
    products: sources.map((src, idx) =>
      enrichProductSignals({
        id: `${src.id}-plan`,
        sourceId: src.id,
        provider: src.provider,
        providerId: src.providerId,
        category: "vps",
        adapter: src.adapter,
        sourceUrl: src.url,
        fetchedAt: tProd,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${10 + idx}/月`,
        priceValue: 10 + idx,
        currency: "USD",
        name: `Plan ${idx + 1}`,
        orderUrl: `${src.url}?buy=1`,
        evidence: "official",
        raw: { pid: String(idx + 1) }
      })
    )
  };
  await publishBatch({
    fullPayload: prodPayload,
    dataDir: physicalDataDir,
    v1OutputPath: join(physicalDataDir, "products.json"),
    expectedSourceIds: ["v9-src-a", "v9-src-b"],
    logger: silent
  });
  writeFileSync(
    join(physicalDataDir, "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: tProd.slice(0, 10),
      fetchedAt: tProd,
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    })
  );

  const prodV1Before = readFileSync(join(physicalDataDir, "products.json"), "utf8");
  const latestBefore = readFileSync(join(physicalDataDir, "v2/latest.json"), "utf8");

  // (a) Direct runCollection: symlinked MONITOR_DATA_DIR + physical MONITOR_OUTPUT + MONITOR_ONLY -> rejected!
  let fetchCalled = false;
  await assert.rejects(
    () =>
      runCollection({
        cwd: releaseDir,
        env: {
          MONITOR_DATA_DIR: releaseDataLink,
          MONITOR_OUTPUT: join(physicalDataDir, "products.json"),
          MONITOR_ONLY: "v9-src-a",
          MONITOR_FETCH_RETRIES: "0"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("unexpected", { status: 200 });
        }
      }),
    /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/
  );
  assert.equal(fetchCalled, false, "Must fail closed before fetching");

  // (b) Direct runCollection: MONITOR_DATA_DIR unset (cwd/data is symlink) + physical MONITOR_OUTPUT + MONITOR_ONLY -> rejected!
  await assert.rejects(
    () =>
      runCollection({
        cwd: releaseDir,
        env: {
          MONITOR_OUTPUT: join(physicalDataDir, "products.json"),
          MONITOR_ONLY: "v9-src-a",
          MONITOR_FETCH_RETRIES: "0"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("unexpected", { status: 200 });
        }
      }),
    /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/
  );

  // (c) Non-existent target file inside symlinked MONITOR_DATA_DIR vs physical path -> still rejected!
  await assert.rejects(
    () =>
      runCollection({
        cwd: emptyReleaseDir,
        env: {
          MONITOR_DATA_DIR: join(emptyReleaseDir, "data"),
          MONITOR_OUTPUT: join(emptyPhysicalDataDir, "products.json"),
          MONITOR_ONLY: "v9-src-a",
          MONITOR_FETCH_RETRIES: "0"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("unexpected", { status: 200 });
        }
      }),
    /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/
  );
  assert.equal(fetchCalled, false);

  // (d) Real monitor-daemon.mjs --once CLI with symlinked MONITOR_DATA_DIR + physical MONITOR_OUTPUT + MONITOR_ONLY -> exits 1, zero writes!
  const preloadPath = join(dir, "mock-v9-1-fetch.mjs");
  const pageHtml = `<script data-page="app" type="application/json">${JSON.stringify({
    props: { data: { available: 1, total: 5, data: { id: 1, name: "Subset Plan", payable: true, description: [] } } }
  })}</script>`;
  writeFileSync(
    preloadPath,
    `globalThis.fetch = async () => new Response(${JSON.stringify(pageHtml)}, { status: 200 });\n`
  );
  const cliEnv = {
    ...process.env,
    NODE_OPTIONS: `--import=${preloadPath}`,
    MONITOR_DATA_DIR: releaseDataLink,
    MONITOR_OUTPUT: join(physicalDataDir, "products.json"),
    MONITOR_ONLY: "v9-src-a",
    MONITOR_FETCH_RETRIES: "0",
    MONITOR_CONCURRENCY: "1"
  };
  delete cliEnv.MONITOR_GIT_PUSH;
  delete cliEnv.INDEXNOW_KEY;
  delete cliEnv.MONITOR_STATE_DB;

  const cliRes = spawnSync(
    process.execPath,
    [join(releaseDir, "scripts/monitor-daemon.mjs"), "--once"],
    { cwd: releaseDir, env: cliEnv, encoding: "utf8", timeout: 15_000 }
  );
  assert.equal(cliRes.status, 1, `monitor-daemon --once must exit 1 on aliased subset output; stderr=${cliRes.stderr}`);
  assert.equal(
    readFileSync(join(physicalDataDir, "products.json"), "utf8"),
    prodV1Before,
    "Production products.json must remain untouched"
  );
  assert.equal(
    readFileSync(join(physicalDataDir, "v2/latest.json"), "utf8"),
    latestBefore,
    "Production v2/latest.json must remain untouched"
  );
  const statusAfter = JSON.parse(readFileSync(join(physicalDataDir, "daemon-status.json"), "utf8"));
  assert.match(String(statusAfter.lastError || ""), /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/);
  assert.equal(statusAfter.successCount, 0);
  assert.equal(statusAfter.consecutiveFailures, 1);

  // (e) Full run (no MONITOR_ONLY) with symlinked MONITOR_DATA_DIR + physical MONITOR_OUTPUT IS recognized as canonical production output!
  let reconcileCalls = 0;
  const fullHandle = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: releaseDir,
      env: {
        ...process.env,
        MONITOR_DATA_DIR: releaseDataLink,
        MONITOR_OUTPUT: join(physicalDataDir, "products.json"),
        MONITOR_ONLY: ""
      },
      logger: silent,
      reconcilePublished: async () => {
        reconcileCalls += 1;
        return { action: "clean" };
      },
      runScript: async () => ({ stdout: "", stderr: "" })
    }
  );
  t.after(() => fullHandle.stop());
  assert.equal(fullHandle.state.lastError, null);
  assert.ok(reconcileCalls >= 1, "Full run with symlink-aliased canonical output must recognize canReconcileProductionV2=true");
});

test("Final Go Re-Audit v9 (2): direct publishBatch rejects malformed JSON and [] when SQLite stateDbPath is the only surviving sibling", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v9-2-publishbatch-sqlite-"));
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t1 = "2026-11-28T10:00:00.000Z";
  const t2 = "2026-11-28T11:00:00.000Z";
  const makePayload = (generatedAt, priceValue = 15) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: [
      enrichProductSignals({
        id: "v9-2-plan-1",
        sourceId: "src-v9-2",
        provider: "V9TwoHost",
        providerId: "v9two",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://v9two.example/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 4,
        price: `$${priceValue}/月`,
        priceValue,
        currency: "USD",
        name: "V9-2 Plan",
        orderUrl: "https://v9two.example/cart.php?a=add&pid=1",
        evidence: "official",
        raw: { pid: "1" }
      })
    ]
  });

  const seedSqlite = (dbPath) => {
    const state = new CollectionState(dbPath);
    try {
      const p1 = makePayload(t1, 10);
      const plan = state.planSource({ id: "src-v9-2", provider: "V9TwoHost" }, p1.products, t1, t1);
      state.commitBatch([plan], { startedAt: t1, summary: p1.summary });
    } finally {
      state.close();
    }
  };

  // (a) Explicit stateDbPath as SOLE surviving sibling next to malformed JSON AND next to []
  for (const [label, corruptContent] of [
    ["malformed-json", '{"broken":'],
    ["array-json", "[]"]
  ]) {
    const caseDir = join(dir, `explicit-${label}`);
    const dataDir = join(caseDir, "data");
    const v1Path = join(dataDir, "products.json");
    const dbPath = join(caseDir, "custom-state.sqlite");
    mkdirSync(dataDir, { recursive: true });
    seedSqlite(dbPath);
    writeFileSync(v1Path, corruptContent, "utf8");

    await assert.rejects(
      () =>
        publishBatch({
          fullPayload: makePayload(t2, 20),
          dataDir,
          v1OutputPath: v1Path,
          expectedSourceIds: ["src-v9-2"],
          stateDbPath: dbPath,
          logger: silent
        }),
      /Corrupt baseline JSON/i,
      `publishBatch must reject ${label} when explicit stateDbPath is the sole surviving sibling`
    );

    assert.equal(readFileSync(v1Path, "utf8"), corruptContent, `${label} products.json must stay untouched`);
    assert.equal(existsSync(`${v1Path}.gz`), false, `${label} must NOT create products.json.gz`);
    assert.equal(existsSync(join(dataDir, "v2")), false, `${label} must NOT create v2/`);
    assert.equal(existsSync(join(dataDir, "snapshots")), false, `${label} must NOT create snapshots/`);
  }

  // (b) Default dataDir/state/collector.sqlite as SOLE surviving sibling even when stateDbPath option is omitted!
  for (const [label, corruptContent] of [
    ["default-db-malformed", '{"broken":'],
    ["default-db-array", "[]"]
  ]) {
    const dataDir = join(dir, `${label}/data`);
    const v1Path = join(dataDir, "products.json");
    const defaultDbPath = join(dataDir, "state/collector.sqlite");
    mkdirSync(dataDir, { recursive: true });
    seedSqlite(defaultDbPath);
    writeFileSync(v1Path, corruptContent, "utf8");

    await assert.rejects(
      () =>
        publishBatch({
          fullPayload: makePayload(t2, 20),
          dataDir,
          v1OutputPath: v1Path,
          expectedSourceIds: ["src-v9-2"],
          logger: silent
        }),
      /Corrupt baseline JSON/i,
      `publishBatch must reject ${label} when default state/collector.sqlite is sole sibling`
    );
    assert.equal(readFileSync(v1Path, "utf8"), corruptContent);
    assert.equal(existsSync(`${v1Path}.gz`), false);
    assert.equal(existsSync(join(dataDir, "v2")), false);
    assert.equal(existsSync(join(dataDir, "snapshots")), false);
  }

  // (c) Fresh directory with ONLY corrupt products.json and ZERO siblings still succeeds cleanly
  const freshDataDir = join(dir, "fresh-no-siblings/data");
  const freshV1Path = join(freshDataDir, "products.json");
  mkdirSync(freshDataDir, { recursive: true });
  writeFileSync(freshV1Path, '{"broken":', "utf8");
  const freshPub = await publishBatch({
    fullPayload: makePayload(t2, 22),
    dataDir: freshDataDir,
    v1OutputPath: freshV1Path,
    expectedSourceIds: ["src-v9-2"],
    logger: silent
  });
  assert.ok(freshPub.snapshotId);
  assert.equal(JSON.parse(readFileSync(freshV1Path, "utf8")).products[0].priceValue, 22);
});

test("Final Go Re-Audit v9 (3): subset writer final baseline check rejects mid-fetch mutation to [] with .gz and malformed JSON or [] with SQLite stateDbPath", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v9-3-subset-midfetch-corrupt-"));
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "monitor"), { recursive: true });
  const sources = [
    {
      id: "v9-sub-a",
      providerId: "v9suba",
      provider: "V9SubA",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v9suba.example/product/a"
    },
    {
      id: "v9-sub-b",
      providerId: "v9subb",
      provider: "V9SubB",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v9subb.example/product/b"
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));

  const pageHtml = (available) =>
    `<script data-page="app" type="application/json">${JSON.stringify({
      props: { data: { available, total: 10, data: { id: 93, name: "Subset Midfetch VPS", payable: true, description: [] } } }
    })}</script>`;

  // (a) Valid baseline + .gz -> mutated mid-fetch to "[]" -> MUST fail closed and preserve "[]" & .gz!
  const subDirA = join(dir, "case-a-gz");
  const subOutA = join(subDirA, "products.json");
  await runCollection({
    cwd: dir,
    env: {
      MONITOR_ONLY: "v9-sub-a",
      MONITOR_OUTPUT: subOutA,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml(2), { status: 200 })
  });
  const gzBytesA = gzipSync(readFileSync(subOutA));
  writeFileSync(`${subOutA}.gz`, gzBytesA);
  await new Promise((r) => setTimeout(r, 15));

  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: {
          MONITOR_ONLY: "v9-sub-a",
          MONITOR_OUTPUT: subOutA,
          MONITOR_FETCH_RETRIES: "0",
          MONITOR_CONCURRENCY: "1"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          writeFileSync(subOutA, "[]", "utf8");
          return new Response(pageHtml(7), { status: 200 });
        }
      }),
    /Corrupt baseline JSON/i
  );
  assert.equal(readFileSync(subOutA, "utf8"), "[]", "Subset writer must NOT overwrite mid-fetch [] when .gz exists");
  assert.equal(readFileSync(`${subOutA}.gz`).equals(gzBytesA), true);

  // (b) & (c) Valid baseline + SQLite stateDbPath (NO .gz) -> mutated mid-fetch to malformed JSON or "[]" -> MUST fail closed without committing SQLite!
  for (const [label, midFetchCorrupt] of [
    ["sqlite-malformed", '{"midfetch-corrupt":'],
    ["sqlite-array", "[]"]
  ]) {
    const subDir = join(dir, `case-${label}`);
    const subOut = join(subDir, "products.json");
    const subDb = join(subDir, "subset-state.sqlite");

    await runCollection({
      cwd: dir,
      env: {
        MONITOR_ONLY: "v9-sub-a",
        MONITOR_OUTPUT: subOut,
        MONITOR_STATE_DB: subDb,
        MONITOR_ALLOW_SUBSET_STATE: "1",
        MONITOR_FETCH_RETRIES: "0",
        MONITOR_CONCURRENCY: "1"
      },
      logger: silent,
      allowUnresolvedForMockFetch: true,
      fetchImpl: async () => new Response(pageHtml(3), { status: 200 })
    });
    assert.equal(existsSync(`${subOut}.gz`), false, "Test requires SQLite as sole surviving sibling (no .gz)");

    const dbBefore = new CollectionState(subDb);
    const runCountBefore = dbBefore.db.prepare("SELECT COUNT(*) AS c FROM runs").get().c;
    dbBefore.close();
    assert.equal(runCountBefore, 1);

    await new Promise((r) => setTimeout(r, 15));

    await assert.rejects(
      () =>
        runCollection({
          cwd: dir,
          env: {
            MONITOR_ONLY: "v9-sub-a",
            MONITOR_OUTPUT: subOut,
            MONITOR_STATE_DB: subDb,
            MONITOR_ALLOW_SUBSET_STATE: "1",
            MONITOR_FETCH_RETRIES: "0",
            MONITOR_CONCURRENCY: "1"
          },
          logger: silent,
          allowUnresolvedForMockFetch: true,
          fetchImpl: async () => {
            writeFileSync(subOut, midFetchCorrupt, "utf8");
            return new Response(pageHtml(9), { status: 200 });
          }
        }),
      /Corrupt baseline JSON/i
    );
    assert.equal(
      readFileSync(subOut, "utf8"),
      midFetchCorrupt,
      `Subset writer must NOT overwrite ${label} when SQLite stateDbPath exists`
    );
    const dbAfter = new CollectionState(subDb);
    const runCountAfter = dbAfter.db.prepare("SELECT COUNT(*) AS c FROM runs").get().c;
    dbAfter.close();
    assert.equal(runCountAfter, runCountBefore, `Rejected ${label} run must commit ZERO new runs to SQLite`);
  }
});

test("Final Go Re-Audit v9 (4): monitor-daemon --once with MONITOR_ONLY + separate MONITOR_OUTPUT + inherited MONITOR_GIT_PUSH=1 exits 0, skips git-push cleanly, and records successCount=1, consecutiveFailures=0", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v9-4-subset-gitpush-"));
  const repoDir = join(dir, "repo");
  const remoteDir = join(dir, "remote.git");
  const subsetDir = join(dir, "subset-out");
  const subsetOutPath = join(subsetDir, "products.json");
  const repoScriptsDir = fileURLToPath(new URL("../../../scripts", import.meta.url));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(repoDir, "monitor"), { recursive: true });
  mkdirSync(join(repoDir, "data"), { recursive: true });
  symlinkSync(repoScriptsDir, join(repoDir, "scripts"));

  const git = (...args) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  git("init", "--bare", "-b", "main", remoteDir);
  git("remote", "add", "origin", remoteDir);
  writeFileSync(join(repoDir, "README.md"), "repo\n");
  git("add", "README.md");
  git("commit", "-m", "Init");
  git("push", "origin", "HEAD:refs/heads/main");

  // Seed an existing production commit on origin/data so we can prove the branch SHA does NOT change
  const tNow = new Date().toISOString();
  const seedWorkDir = join(dir, "seed-data-branch");
  mkdirSync(join(seedWorkDir, "data"), { recursive: true });
  writeFileSync(join(seedWorkDir, "data/products.json"), JSON.stringify({ seeded: true }));
  execFileSync("git", ["init", "-b", "data"], { cwd: seedWorkDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: seedWorkDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@example.test"], { cwd: seedWorkDir, stdio: "pipe" });
  execFileSync("git", ["add", "data/products.json"], { cwd: seedWorkDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "Seed data branch"], { cwd: seedWorkDir, stdio: "pipe" });
  execFileSync("git", ["push", remoteDir, "HEAD:refs/heads/data"], { cwd: seedWorkDir, stdio: "pipe" });
  const dataRefBefore = git("--git-dir", remoteDir, "rev-parse", "refs/heads/data");

  const sources = [
    {
      id: "v9-git-a",
      providerId: "v9ga",
      provider: "V9GitA",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v9ga.example/product/a"
    },
    {
      id: "v9-git-b",
      providerId: "v9gb",
      provider: "V9GitB",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v9gb.example/product/b"
    }
  ];
  writeFileSync(join(repoDir, "monitor/sources.json"), JSON.stringify(sources));
  writeFileSync(
    join(repoDir, "data/fx.json"),
    JSON.stringify({
      base: "CNY",
      date: tNow.slice(0, 10),
      fetchedAt: tNow,
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    })
  );

  const preloadPath = join(dir, "mock-v9-4-fetch.mjs");
  const pageHtml = `<script data-page="app" type="application/json">${JSON.stringify({
    props: { data: { available: 4, total: 10, data: { id: 94, name: "Subset GitPush Plan", payable: true, description: [] } } }
  })}</script>`;
  writeFileSync(
    preloadPath,
    `globalThis.fetch = async () => new Response(${JSON.stringify(pageHtml)}, { status: 200 });\n`
  );

  const cliEnv = {
    ...process.env,
    NODE_OPTIONS: `--import=${preloadPath}`,
    MONITOR_DATA_DIR: join(repoDir, "data"),
    MONITOR_ONLY: "v9-git-a",
    MONITOR_OUTPUT: subsetOutPath,
    MONITOR_GIT_PUSH: "1",
    DATA_BRANCH: "data",
    MONITOR_FETCH_RETRIES: "0",
    MONITOR_CONCURRENCY: "1"
  };
  delete cliEnv.INDEXNOW_KEY;
  delete cliEnv.MONITOR_STATE_DB;

  const res = spawnSync(
    process.execPath,
    [join(repoDir, "scripts/monitor-daemon.mjs"), "--once"],
    { cwd: repoDir, env: cliEnv, encoding: "utf8", timeout: 15_000 }
  );
  assert.equal(res.status, 0, `Subset --once with inherited MONITOR_GIT_PUSH=1 must exit 0; stderr=${res.stderr}; stdout=${res.stdout}`);

  const subsetPayload = JSON.parse(readFileSync(subsetOutPath, "utf8"));
  assert.deepEqual(validateMonitorPayload(subsetPayload), []);
  assert.equal(subsetPayload.sourceCount, 1);
  assert.equal(subsetPayload.products[0].sourceId, "v9-git-a");

  const dataRefAfter = git("--git-dir", remoteDir, "rev-parse", "refs/heads/data");
  assert.equal(dataRefAfter, dataRefBefore, "Git data branch must remain completely unchanged on subset run");

  const daemonStatus = JSON.parse(readFileSync(join(repoDir, "data/daemon-status.json"), "utf8"));
  assert.equal(daemonStatus.successCount, 1, "Successful subset run must record successCount=1");
  assert.equal(daemonStatus.consecutiveFailures, 0, "Successful subset run must record consecutiveFailures=0");
  assert.equal(daemonStatus.lastError, null);
});

test("Final Go Re-Audit v9 (5): subset and alternate-output daemon --once runs skip IndexNow and leave daily stamp untouched so next full run submits all URLs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v9-5-indexnow-subset-"));
  const dataDir = join(dir, "data");
  const distDir = join(dir, "dist");
  const sitemapPath = join(distDir, "sitemap.xml");
  const indexNowStampPath = join(dataDir, "state/indexnow-last-day.txt");
  const subsetOutPath = join(dir, "subset/products.json");
  const altOutPath = join(dir, "alt/products.json");
  const prodOutPath = join(dataDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };
  const origFetch = globalThis.fetch;
  const handles = [];
  t.after(async () => {
    globalThis.fetch = origFetch;
    for (const h of handles) {
      try {
        await h.stop();
      } catch {
        // ignore
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });
  mkdirSync(join(dir, "subset"), { recursive: true });
  mkdirSync(join(dir, "alt"), { recursive: true });

  const tNow = new Date().toISOString();
  writeFileSync(
    join(dataDir, "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: tNow.slice(0, 10),
      fetchedAt: tNow,
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    })
  );

  // Initially 1 URL in dist/sitemap.xml
  writeFileSync(
    sitemapPath,
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://vpsld.com/vps/first</loc></url></urlset>\n`,
    "utf8"
  );

  const indexNowRequests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.includes("indexnow.org")) {
      indexNowRequests.push(JSON.parse(String(init.body || "{}")));
      return new Response("", { status: 200 });
    }
    throw new Error(`Unexpected outbound fetch in v9 (5): ${url}`);
  };

  const makePayload = (generatedAt, count) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: count,
    summary: { total: count, available: count, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: Array.from({ length: count }, (_, idx) =>
      enrichProductSignals({
        id: `v9-5-plan-${idx + 1}`,
        sourceId: `src-v9-5-${idx + 1}`,
        provider: `V9Five${idx + 1}`,
        providerId: `v9five${idx + 1}`,
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: `https://v9five${idx + 1}.example/`,
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${10 + idx}/月`,
        priceValue: 10 + idx,
        currency: "USD",
        name: `Plan ${idx + 1}`,
        orderUrl: `https://v9five${idx + 1}.example/cart.php?a=add&pid=${idx + 1}`,
        evidence: "official",
        raw: { pid: String(idx + 1) }
      })
    )
  });

  const baseEnv = {
    ...process.env,
    MONITOR_DATA_DIR: dataDir,
    INDEXNOW_KEY: "v9testindexnowkey1234",
    SITE_URL: "https://vpsld.com/"
  };
  delete baseEnv.MONITOR_GIT_PUSH;
  delete baseEnv.TG_BOT_TOKEN;

  // 1) Subset --once run (MONITOR_ONLY + separate MONITOR_OUTPUT): 0 IndexNow calls, stamp untouched!
  const subsetHandle = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: dir,
      env: { ...baseEnv, MONITOR_ONLY: "src-v9-5-1", MONITOR_OUTPUT: subsetOutPath },
      logger: silent,
      reconcilePublished: async () => ({ action: "clean" }),
      refreshGeo: () => {},
      runScript: async (scriptPath, _cwd, _timeout, _onChild, opts) => {
        if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(opts.env.MONITOR_OUTPUT, JSON.stringify(makePayload(new Date().toISOString(), 1)));
        }
        return { stdout: "", stderr: "" };
      }
    }
  );
  handles.push(subsetHandle);
  assert.equal(subsetHandle.state.lastError, null);
  assert.equal(subsetHandle.state.successCount, 1);
  assert.equal(indexNowRequests.length, 0, "Subset run must make ZERO IndexNow calls");
  assert.equal(existsSync(indexNowStampPath), false, "Subset run must NOT create production IndexNow daily stamp");

  // 2) Alternate MONITOR_OUTPUT run (without MONITOR_ONLY): ALSO 0 IndexNow calls, stamp untouched!
  const altHandle = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: dir,
      env: { ...baseEnv, MONITOR_ONLY: "", MONITOR_OUTPUT: altOutPath },
      logger: silent,
      reconcilePublished: async () => ({ action: "clean" }),
      refreshGeo: () => {},
      runScript: async (scriptPath, _cwd, _timeout, _onChild, opts) => {
        if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(opts.env.MONITOR_OUTPUT, JSON.stringify(makePayload(new Date().toISOString(), 1)));
        }
        return { stdout: "", stderr: "" };
      }
    }
  );
  handles.push(altHandle);
  assert.equal(altHandle.state.lastError, null);
  assert.equal(indexNowRequests.length, 0, "Alternate MONITOR_OUTPUT run must make ZERO IndexNow calls");
  assert.equal(existsSync(indexNowStampPath), false, "Alternate MONITOR_OUTPUT run must NOT create daily IndexNow stamp");

  // 3) Add a 2nd URL to sitemap, then run a full canonical production --once run -> submits BOTH URLs and writes stamp!
  writeFileSync(
    sitemapPath,
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://vpsld.com/vps/first</loc></url><url><loc>https://vpsld.com/vps/second</loc></url></urlset>\n`,
    "utf8"
  );
  const fullEnv = { ...baseEnv };
  delete fullEnv.MONITOR_ONLY;
  delete fullEnv.MONITOR_OUTPUT;

  const fullHandle = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: dir,
      env: fullEnv,
      logger: silent,
      reconcilePublished: async () => ({ action: "clean" }),
      refreshGeo: () => {},
      runScript: async (scriptPath, _cwd, _timeout, _onChild, opts) => {
        if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(opts.env.MONITOR_OUTPUT, JSON.stringify(makePayload(new Date().toISOString(), 2)));
        }
        return { stdout: "", stderr: "" };
      }
    }
  );
  handles.push(fullHandle);
  assert.equal(fullHandle.state.lastError, null);
  assert.equal(fullHandle.state.successCount, 1);
  assert.equal(existsSync(prodOutPath), true);
  assert.equal(indexNowRequests.length, 1, "Subsequent full production run must submit to IndexNow");
  assert.deepEqual(indexNowRequests[0].urlList, [
    "https://vpsld.com/vps/first",
    "https://vpsld.com/vps/second"
  ]);
  assert.equal(existsSync(indexNowStampPath), true, "Full production run must write daily IndexNow stamp");
});

test("Final Go Re-Audit v10 (1): case-variant MONITOR_OUTPUT=data/PRODUCTS.JSON subset --once is rejected fail-closed without mutating production products.json, .gz, or v2/latest.json", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v10-1-case-alias-"));
  const repoScriptsDir = fileURLToPath(new URL("../../../scripts", import.meta.url));
  const dataDir = join(dir, "data");
  const prodV1Path = join(dataDir, "products.json");
  const upperProdV1Path = join(dataDir, "PRODUCTS.JSON");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  symlinkSync(repoScriptsDir, join(dir, "scripts"));

  const sources = [
    {
      id: "v10-case-a",
      providerId: "v10ca",
      provider: "V10CaseA",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v10ca.example/product/a"
    },
    {
      id: "v10-case-b",
      providerId: "v10cb",
      provider: "V10CaseB",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v10cb.example/product/b"
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));

  const tProd = new Date(Date.now() - 60_000).toISOString();
  const prodPayload = {
    schemaVersion: 1,
    generatedAt: tProd,
    publishedAt: tProd,
    sourceCount: 2,
    summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: tProd, retentionDays: 7, limit: 300 },
    events: [],
    products: sources.map((src, idx) =>
      enrichProductSignals({
        id: `${src.id}-plan`,
        sourceId: src.id,
        provider: src.provider,
        providerId: src.providerId,
        category: "vps",
        adapter: src.adapter,
        sourceUrl: src.url,
        fetchedAt: tProd,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${10 + idx}/月`,
        priceValue: 10 + idx,
        currency: "USD",
        name: `Case Plan ${idx + 1}`,
        orderUrl: `${src.url}?buy=1`,
        evidence: "official",
        raw: { pid: String(idx + 1) }
      })
    )
  };
  await publishBatch({
    fullPayload: prodPayload,
    dataDir,
    v1OutputPath: prodV1Path,
    expectedSourceIds: ["v10-case-a", "v10-case-b"],
    logger: silent
  });
  writeFileSync(
    join(dataDir, "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: tProd.slice(0, 10),
      fetchedAt: tProd,
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    })
  );

  const prodV1Before = readFileSync(prodV1Path);
  const prodGzBefore = readFileSync(`${prodV1Path}.gz`);
  const latestBefore = readFileSync(join(dataDir, "v2/latest.json"), "utf8");

  // Hardlink identity MUST always match on every filesystem (Linux & macOS)
  const hardlinkPath = join(dir, "products-hardlink.json");
  linkSync(prodV1Path, hardlinkPath);
  assert.equal(
    isSameFileOrCanonicalPath(hardlinkPath, prodV1Path),
    true,
    "Hardlink to production products.json must be detected via dev:ino"
  );
  let hardlinkFetchCalled = false;
  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: {
          MONITOR_ONLY: "v10-case-a",
          MONITOR_OUTPUT: hardlinkPath,
          MONITOR_FETCH_RETRIES: "0"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          hardlinkFetchCalled = true;
          return new Response("unexpected", { status: 200 });
        }
      }),
    /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/
  );
  assert.equal(hardlinkFetchCalled, false);

  // Detect whether volume is case-insensitive (macOS default APFS is case-insensitive)
  const isCaseInsensitiveVolume = existsSync(upperProdV1Path);
  if (process.platform === "darwin" || isCaseInsensitiveVolume) {
    assert.equal(
      isSameFileOrCanonicalPath(upperProdV1Path, prodV1Path),
      true,
      "Existing data/PRODUCTS.JSON must match data/products.json on case-insensitive volume"
    );

    // Non-existent case-variant pair in an empty directory must ALSO match on case-insensitive volume
    const emptyDataDir = join(dir, "empty-data");
    mkdirSync(emptyDataDir, { recursive: true });
    assert.equal(
      isSameFileOrCanonicalPath(join(emptyDataDir, "PRODUCTS.JSON"), join(emptyDataDir, "products.json")),
      true,
      "Not-yet-created PRODUCTS.JSON must match products.json on case-insensitive volume"
    );

    // (a) Direct runCollection with MONITOR_ONLY + relative MONITOR_OUTPUT=data/PRODUCTS.JSON -> rejected before fetch!
    let fetchCalled = false;
    await assert.rejects(
      () =>
        runCollection({
          cwd: dir,
          env: {
            MONITOR_ONLY: "v10-case-a",
            MONITOR_OUTPUT: "data/PRODUCTS.JSON",
            MONITOR_FETCH_RETRIES: "0"
          },
          logger: silent,
          allowUnresolvedForMockFetch: true,
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response("unexpected", { status: 200 });
          }
        }),
      /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/
    );
    assert.equal(fetchCalled, false, "Case-variant subset run must fail closed before fetching");

    // (b) Direct runCollection with non-existent empty-data/PRODUCTS.JSON -> rejected before fetch!
    await assert.rejects(
      () =>
        runCollection({
          cwd: dir,
          env: {
            MONITOR_DATA_DIR: emptyDataDir,
            MONITOR_ONLY: "v10-case-a",
            MONITOR_OUTPUT: join(emptyDataDir, "PRODUCTS.JSON"),
            MONITOR_FETCH_RETRIES: "0"
          },
          logger: silent,
          allowUnresolvedForMockFetch: true,
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response("unexpected", { status: 200 });
          }
        }),
      /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/
    );
    assert.equal(fetchCalled, false);

    // (c) Real monitor-daemon.mjs --once CLI with MONITOR_ONLY + MONITOR_OUTPUT=data/PRODUCTS.JSON -> exits 1, zero mutations!
    const preloadPath = join(dir, "mock-v10-1-fetch.mjs");
    const pageHtml = `<script data-page="app" type="application/json">${JSON.stringify({
      props: { data: { available: 1, total: 5, data: { id: 101, name: "Case Subset Plan", payable: true, description: [] } } }
    })}</script>`;
    writeFileSync(
      preloadPath,
      `globalThis.fetch = async () => new Response(${JSON.stringify(pageHtml)}, { status: 200 });\n`
    );
    const cliEnv = {
      ...process.env,
      NODE_OPTIONS: `--import=${preloadPath}`,
      MONITOR_ONLY: "v10-case-a",
      MONITOR_OUTPUT: "data/PRODUCTS.JSON",
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    };
    delete cliEnv.MONITOR_DATA_DIR;
    delete cliEnv.MONITOR_GIT_PUSH;
    delete cliEnv.INDEXNOW_KEY;
    delete cliEnv.MONITOR_STATE_DB;
    delete cliEnv.TG_BOT_TOKEN;

    const cliRes = spawnSync(
      process.execPath,
      [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
      { cwd: dir, env: cliEnv, encoding: "utf8", timeout: 15_000 }
    );
    assert.equal(
      cliRes.status,
      1,
      `monitor-daemon --once with data/PRODUCTS.JSON subset must exit 1; stderr=${cliRes.stderr}`
    );
    assert.equal(readFileSync(prodV1Path).equals(prodV1Before), true, "Production products.json must keep both 2 products untouched");
    assert.equal(JSON.parse(readFileSync(prodV1Path, "utf8")).products.length, 2);
    assert.equal(readFileSync(`${prodV1Path}.gz`).equals(prodGzBefore), true, "Production products.json.gz must stay untouched");
    assert.equal(readFileSync(join(dataDir, "v2/latest.json"), "utf8"), latestBefore, "Production v2/latest.json must stay untouched");
    assert.deepEqual(
      validateV2PublishedData({ dataDir, fullPayload: prodPayload, v1Bytes: prodV1Before }),
      []
    );
    const statusAfter = JSON.parse(readFileSync(join(dataDir, "daemon-status.json"), "utf8"));
    assert.match(String(statusAfter.lastError || ""), /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/);
    assert.equal(statusAfter.successCount, 0);
    assert.equal(statusAfter.consecutiveFailures, 1);
  }
});

test("Final Go Re-Audit v10 (2): mid-fetch parent symlink switch from scratch dir to production dir during subset crawl is rejected fail-closed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v10-2-midfetch-parent-symlink-"));
  const dataDir = join(dir, "data");
  const prodV1Path = join(dataDir, "products.json");
  const scratchDir = join(dir, "scratch");
  const outLink = join(dir, "subset-parent-link");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  symlinkSync(scratchDir, outLink);

  const sources = [
    {
      id: "v10-pin-a",
      providerId: "v10pa",
      provider: "V10PinA",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v10pa.example/product/a"
    },
    {
      id: "v10-pin-b",
      providerId: "v10pb",
      provider: "V10PinB",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v10pb.example/product/b"
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));

  const tProd = new Date(Date.now() - 60_000).toISOString();
  const prodPayload = {
    schemaVersion: 1,
    generatedAt: tProd,
    publishedAt: tProd,
    sourceCount: 2,
    summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: tProd, retentionDays: 7, limit: 300 },
    events: [],
    products: sources.map((src, idx) =>
      enrichProductSignals({
        id: `${src.id}-plan`,
        sourceId: src.id,
        provider: src.provider,
        providerId: src.providerId,
        category: "vps",
        adapter: src.adapter,
        sourceUrl: src.url,
        fetchedAt: tProd,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${10 + idx}/月`,
        priceValue: 10 + idx,
        currency: "USD",
        name: `Pin Plan ${idx + 1}`,
        orderUrl: `${src.url}?buy=1`,
        evidence: "official",
        raw: { pid: String(idx + 1) }
      })
    )
  };
  await publishBatch({
    fullPayload: prodPayload,
    dataDir,
    v1OutputPath: prodV1Path,
    expectedSourceIds: ["v10-pin-a", "v10-pin-b"],
    logger: silent
  });

  const prodV1Before = readFileSync(prodV1Path);
  const prodGzBefore = readFileSync(`${prodV1Path}.gz`);
  const latestBefore = readFileSync(join(dataDir, "v2/latest.json"), "utf8");

  const pageHtml = `<script data-page="app" type="application/json">${JSON.stringify({
    props: { data: { available: 9, total: 10, data: { id: 102, name: "Switched Subset Plan", payable: true, description: [] } } }
  })}</script>`;

  // (a) Mid-fetch atomic retarget of <parent-symlink> from scratchDir -> production dataDir -> MUST reject fail-closed!
  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: {
          MONITOR_ONLY: "v10-pin-a",
          MONITOR_OUTPUT: join(outLink, "products.json"),
          MONITOR_FETCH_RETRIES: "0",
          MONITOR_CONCURRENCY: "1"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          const nextLink = join(dir, "subset-parent-link.next");
          symlinkSync(dataDir, nextLink);
          renameSync(nextLink, outLink);
          return new Response(pageHtml, { status: 200 });
        }
      }),
    /Subset output parent directory changed during crawl/i
  );

  assert.equal(readFileSync(prodV1Path).equals(prodV1Before), true, "Production products.json must stay completely untouched at 2 products");
  assert.equal(JSON.parse(readFileSync(prodV1Path, "utf8")).products.length, 2);
  assert.equal(readFileSync(`${prodV1Path}.gz`).equals(prodGzBefore), true, "Production .gz must stay untouched");
  assert.equal(readFileSync(join(dataDir, "v2/latest.json"), "utf8"), latestBefore, "Production v2/latest.json must stay untouched");
  assert.equal(
    readdirSync(dataDir).filter((f) => f.endsWith(".tmp")).length,
    0,
    "No leftover .tmp file may be written into production dataDir"
  );
  assert.equal(
    existsSync(join(scratchDir, "products.json")),
    false,
    "Rejected run must not commit partial output into scratchDir"
  );
  assert.deepEqual(
    validateV2PublishedData({ dataDir, fullPayload: prodPayload, v1Bytes: prodV1Before }),
    []
  );

  // (b) Not-yet-created subset parent turned into a symlink to production dataDir mid-fetch -> MUST reject fail-closed!
  const pendingParent = join(dir, "pending-parent");
  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: {
          MONITOR_ONLY: "v10-pin-a",
          MONITOR_OUTPUT: join(pendingParent, "products.json"),
          MONITOR_FETCH_RETRIES: "0",
          MONITOR_CONCURRENCY: "1"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          symlinkSync(dataDir, pendingParent);
          return new Response(pageHtml, { status: 200 });
        }
      }),
    /Subset output parent directory changed during crawl/i
  );
  assert.equal(readFileSync(prodV1Path).equals(prodV1Before), true);

  // (c) Untampered parent symlink pointing to scratchDir STILL succeeds cleanly!
  const stableLink = join(dir, "stable-parent-link");
  symlinkSync(scratchDir, stableLink);
  const okPayload = await runCollection({
    cwd: dir,
    env: {
      MONITOR_ONLY: "v10-pin-a",
      MONITOR_OUTPUT: join(stableLink, "products.json"),
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml, { status: 200 })
  });
  assert.equal(okPayload.products.length, 1);
  assert.equal(JSON.parse(readFileSync(join(scratchDir, "products.json"), "utf8")).products.length, 1);
  assert.equal(readFileSync(prodV1Path).equals(prodV1Before), true);
});

test("Final Go Re-Audit v10 (3): full publish through a file symlink (link.json -> data/products.json) is rejected fail-closed while directory symlink release/data still works", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v10-3-file-symlink-publish-"));
  const repoScriptsDir = fileURLToPath(new URL("../../../scripts", import.meta.url));
  const dataDir = join(dir, "data");
  const prodV1Path = join(dataDir, "products.json");
  const fileSymlinkPath = join(dir, "link.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  symlinkSync(repoScriptsDir, join(dir, "scripts"));

  const sources = [
    {
      id: "v10-sym-a",
      providerId: "v10sa",
      provider: "V10SymA",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v10sa.example/product/a"
    },
    {
      id: "v10-sym-b",
      providerId: "v10sb",
      provider: "V10SymB",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v10sb.example/product/b"
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));

  const tProd = new Date(Date.now() - 60_000).toISOString();
  const makeProdPayload = (generatedAt, stockCount) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 2,
    summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: sources.map((src, idx) =>
      enrichProductSignals({
        id: `${src.id}-plan`,
        sourceId: src.id,
        provider: src.provider,
        providerId: src.providerId,
        category: "vps",
        adapter: src.adapter,
        sourceUrl: src.url,
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount,
        price: `$${10 + idx}/月`,
        priceValue: 10 + idx,
        currency: "USD",
        name: `Sym Plan ${idx + 1}`,
        orderUrl: `${src.url}?buy=1`,
        evidence: "official",
        raw: { pid: String(idx + 1) }
      })
    )
  });

  const prodPayload = makeProdPayload(tProd, 2);
  await publishBatch({
    fullPayload: prodPayload,
    dataDir,
    v1OutputPath: prodV1Path,
    expectedSourceIds: ["v10-sym-a", "v10-sym-b"],
    logger: silent
  });
  writeFileSync(
    join(dataDir, "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: tProd.slice(0, 10),
      fetchedAt: tProd,
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    })
  );

  // Create file symlink link.json -> data/products.json
  symlinkSync(prodV1Path, fileSymlinkPath);

  const prodV1Before = readFileSync(prodV1Path);
  const prodGzBefore = readFileSync(`${prodV1Path}.gz`);
  const latestBefore = readFileSync(join(dataDir, "v2/latest.json"), "utf8");

  const assertUnchanged = (context) => {
    assert.equal(lstatSync(fileSymlinkPath).isSymbolicLink(), true, `${context}: link.json MUST remain a symlink (never replaced by a regular file)`);
    assert.equal(readlinkSync(fileSymlinkPath), prodV1Path, `${context}: link.json symlink target must stay unchanged`);
    assert.equal(readFileSync(prodV1Path).equals(prodV1Before), true, `${context}: canonical products.json must stay unchanged (stock=2)`);
    assert.equal(readFileSync(`${prodV1Path}.gz`).equals(prodGzBefore), true, `${context}: canonical products.json.gz must stay unchanged`);
    assert.equal(readFileSync(join(dataDir, "v2/latest.json"), "utf8"), latestBefore, `${context}: v2/latest.json must stay unchanged`);
    assert.deepEqual(
      validateV2PublishedData({ dataDir, fullPayload: prodPayload, v1Bytes: prodV1Before }),
      [],
      `${context}: v2 published data must remain valid and aligned`
    );
  };

  // (a) Direct runCollection (full run) with MONITOR_OUTPUT=link.json -> rejected BEFORE fetching!
  let fetchCalled = false;
  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: {
          MONITOR_OUTPUT: fileSymlinkPath,
          MONITOR_FETCH_RETRIES: "0",
          MONITOR_CONCURRENCY: "1"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("unexpected", { status: 200 });
        }
      }),
    /Refusing to write through symlinked output file/i
  );
  assert.equal(fetchCalled, false, "Full run with file symlink MONITOR_OUTPUT must fail closed before fetching");
  assertUnchanged("runCollection(fileSymlink)");

  // (b) Direct publishBatch with v1OutputPath=link.json -> rejected inside .publish.lock!
  const newerPayload = makeProdPayload(new Date().toISOString(), 9);
  await assert.rejects(
    () =>
      publishBatch({
        fullPayload: newerPayload,
        dataDir,
        v1OutputPath: fileSymlinkPath,
        expectedSourceIds: ["v10-sym-a", "v10-sym-b"],
        logger: silent
      }),
    /Refusing to write through symlinked output file/i
  );
  assertUnchanged("publishBatch(fileSymlink)");

  // (c) Real monitor-daemon.mjs --once CLI with MONITOR_OUTPUT=link.json -> exits 1, preserves symlink & canonical v1/.gz/v2!
  const preloadPath = join(dir, "mock-v10-3-fetch.mjs");
  const pageHtml = `<script data-page="app" type="application/json">${JSON.stringify({
    props: { data: { available: 11, total: 20, data: { id: 103, name: "Symlink Replacement Attempt", payable: true, description: [] } } }
  })}</script>`;
  writeFileSync(
    preloadPath,
    `globalThis.fetch = async () => new Response(${JSON.stringify(pageHtml)}, { status: 200 });\n`
  );
  const cliEnv = {
    ...process.env,
    NODE_OPTIONS: `--import=${preloadPath}`,
    MONITOR_OUTPUT: fileSymlinkPath,
    MONITOR_FETCH_RETRIES: "0",
    MONITOR_CONCURRENCY: "1"
  };
  delete cliEnv.MONITOR_DATA_DIR;
  delete cliEnv.MONITOR_ONLY;
  delete cliEnv.MONITOR_GIT_PUSH;
  delete cliEnv.INDEXNOW_KEY;
  delete cliEnv.MONITOR_STATE_DB;
  delete cliEnv.TG_BOT_TOKEN;

  const cliRes = spawnSync(
    process.execPath,
    [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
    { cwd: dir, env: cliEnv, encoding: "utf8", timeout: 15_000 }
  );
  assert.equal(cliRes.status, 1, `monitor-daemon --once with file-symlink MONITOR_OUTPUT must exit 1; stderr=${cliRes.stderr}`);
  assertUnchanged("monitor-daemon(fileSymlink)");

  // (d) Legitimate directory symlink (<release>/data -> <shared-data>) MUST continue to publish cleanly!
  const releaseDir = join(dir, "release");
  const sharedDataDir = join(dir, "shared-data");
  mkdirSync(join(releaseDir, "monitor"), { recursive: true });
  mkdirSync(sharedDataDir, { recursive: true });
  symlinkSync(sharedDataDir, join(releaseDir, "data"));
  writeFileSync(join(releaseDir, "monitor/sources.json"), JSON.stringify(sources));

  const dirSymPayload = await runCollection({
    cwd: releaseDir,
    env: {
      MONITOR_DATA_DIR: join(releaseDir, "data"),
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml, { status: 200 })
  });
  assert.equal(dirSymPayload.products.length, 2);
  assert.equal(lstatSync(join(sharedDataDir, "products.json")).isSymbolicLink(), false);
  assert.deepEqual(
    validateV2PublishedData({
      dataDir: sharedDataDir,
      fullPayload: dirSymPayload,
      v1Bytes: readFileSync(join(sharedDataDir, "products.json"))
    }),
    []
  );
});

test("Final Go Re-Audit v10 (4): subset crawl with MONITOR_ALLOW_SUBSET_STATE=1 blocks active production SQLite DB while allowing isolated non-production SQLite DB", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v10-4-subset-prod-sqlite-"));
  const dataDir = join(dir, "data");
  const prodV1Path = join(dataDir, "products.json");
  const prodDbPath = join(dataDir, "state/collector.sqlite");
  const scratchDir = join(dir, "scratch");
  const subsetOutPath = join(scratchDir, "subset.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });

  const sources = [
    {
      id: "v10-db-a",
      providerId: "v10dba",
      provider: "V10DbA",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v10dba.example/product/a"
    },
    {
      id: "v10-db-b",
      providerId: "v10dbb",
      provider: "V10DbB",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v10dbb.example/product/b"
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));

  const pageHtml = (available) =>
    `<script data-page="app" type="application/json">${JSON.stringify({
      props: { data: { available, total: 30, data: { id: 104, name: "Prod SQLite VPS", payable: true, description: [] } } }
    })}</script>`;

  // 1) Seed production inventory AND production SQLite DB via a real full production run (stock = 2)
  const initialProd = await runCollection({
    cwd: dir,
    env: {
      MONITOR_STATE_DB: prodDbPath,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml(2), { status: 200 })
  });
  assert.equal(initialProd.products.length, 2);
  assert.equal(initialProd.products[0].stockCount, 2);

  const readStoredStock = (dbFile) => {
    const st = new CollectionState(dbFile);
    try {
      const rows = st.db.prepare("SELECT record FROM products ORDER BY id").all();
      const runs = st.db.prepare("SELECT COUNT(*) AS c FROM runs").get().c;
      return { stocks: rows.map((r) => JSON.parse(r.record).stockCount), runs };
    } finally {
      st.close();
    }
  };
  assert.deepEqual(readStoredStock(prodDbPath), { stocks: [2, 2], runs: 1 });
  const prodV1Before = readFileSync(prodV1Path);

  // Also test an external production-committed SQLite DB living OUTSIDE data/ (like /var/lib/.../state/collection.sqlite)
  const extDir = join(dir, "external-prod-workspace");
  const extProdDbPath = join(dir, "external-prod-state.sqlite");
  mkdirSync(join(extDir, "monitor"), { recursive: true });
  writeFileSync(join(extDir, "monitor/sources.json"), JSON.stringify(sources));
  await runCollection({
    cwd: extDir,
    env: {
      MONITOR_STATE_DB: extProdDbPath,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml(2), { status: 200 })
  });
  assert.deepEqual(readStoredStock(extProdDbPath), { stocks: [2, 2], runs: 1 });

  // Prepare symlink & hardlink aliases to prodDbPath
  const dbSymlinkPath = join(scratchDir, "prod-db-symlink.sqlite");
  const dbHardlinkPath = join(scratchDir, "prod-db-hardlink.sqlite");
  symlinkSync(prodDbPath, dbSymlinkPath);
  linkSync(prodDbPath, dbHardlinkPath);

  // 2) Every production SQLite target MUST be rejected fail-closed even with MONITOR_ALLOW_SUBSET_STATE=1!
  const forbiddenTargets = [
    ["default production collector.sqlite", prodDbPath],
    ["relative data/state/collector.sqlite", "data/state/collector.sqlite"],
    ["data/state/collection.sqlite inside data/", join(dataDir, "state/collection.sqlite")],
    ["arbitrary db inside production data/", join(dataDir, "nested/subset.sqlite")],
    ["symlink pointing to production SQLite DB", dbSymlinkPath],
    ["hardlink pointing to production SQLite DB", dbHardlinkPath],
    ["external active production-committed SQLite DB", extProdDbPath]
  ];
  if (process.platform === "darwin" || existsSync(join(dataDir, "STATE/COLLECTOR.SQLITE"))) {
    forbiddenTargets.push(["case-variant data/STATE/COLLECTOR.SQLITE", "data/STATE/COLLECTOR.SQLITE"]);
  }

  for (const [label, targetDb] of forbiddenTargets) {
    let fetchCalled = false;
    await assert.rejects(
      () =>
        runCollection({
          cwd: dir,
          env: {
            MONITOR_ONLY: "v10-db-a",
            MONITOR_OUTPUT: subsetOutPath,
            MONITOR_STATE_DB: targetDb,
            MONITOR_ALLOW_SUBSET_STATE: "1",
            MONITOR_FETCH_RETRIES: "0",
            MONITOR_CONCURRENCY: "1"
          },
          logger: silent,
          allowUnresolvedForMockFetch: true,
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response(pageHtml(24), { status: 200 });
          }
        }),
      /Refusing to write subset collection state into production data directory\/SQLite DB/i,
      `Subset crawl with MONITOR_ALLOW_SUBSET_STATE=1 must reject ${label}`
    );
    assert.equal(fetchCalled, false, `${label}: must fail closed before fetching`);
  }

  // MONITOR_ALLOW_SUBSET_STATE=1 without explicit MONITOR_STATE_DB must ALSO reject fail-closed!
  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: {
          MONITOR_ONLY: "v10-db-a",
          MONITOR_OUTPUT: subsetOutPath,
          MONITOR_ALLOW_SUBSET_STATE: "1",
          MONITOR_FETCH_RETRIES: "0"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => new Response(pageHtml(24), { status: 200 })
      }),
    /MONITOR_ALLOW_SUBSET_STATE=1 requires MONITOR_STATE_DB/i
  );

  // Verify production SQLite DBs & production products.json still hold stock = 2 (NEVER mutated to 24)!
  assert.deepEqual(readStoredStock(prodDbPath), { stocks: [2, 2], runs: 1 });
  assert.deepEqual(readStoredStock(extProdDbPath), { stocks: [2, 2], runs: 1 });
  assert.equal(readFileSync(prodV1Path).equals(prodV1Before), true);

  // 3) Isolated non-production SQLite DB outside data/ AND :memory: MUST continue to succeed cleanly!
  const isolatedDbPath = join(scratchDir, "isolated-subset.sqlite");
  const okIsolated = await runCollection({
    cwd: dir,
    env: {
      MONITOR_ONLY: "v10-db-a",
      MONITOR_OUTPUT: subsetOutPath,
      MONITOR_STATE_DB: isolatedDbPath,
      MONITOR_ALLOW_SUBSET_STATE: "1",
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml(24), { status: 200 })
  });
  assert.equal(okIsolated.products.length, 1);
  assert.equal(okIsolated.products[0].stockCount, 24);
  assert.deepEqual(readStoredStock(isolatedDbPath), { stocks: [24], runs: 1 });
  assert.deepEqual(readStoredStock(prodDbPath), { stocks: [2, 2], runs: 1 });

  const memOutPath = join(scratchDir, "subset-mem.json");
  const okMemory = await runCollection({
    cwd: dir,
    env: {
      MONITOR_ONLY: "v10-db-a",
      MONITOR_OUTPUT: memOutPath,
      MONITOR_STATE_DB: ":memory:",
      MONITOR_ALLOW_SUBSET_STATE: "1",
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    },
    logger: silent,
    allowUnresolvedForMockFetch: true,
    fetchImpl: async () => new Response(pageHtml(17), { status: 200 })
  });
  assert.equal(okMemory.products[0].stockCount, 17);
  assert.deepEqual(readStoredStock(prodDbPath), { stocks: [2, 2], runs: 1 });
});

test("Final Go Re-Audit v10 (5): alternate-output daemon run with Telegram enabled makes 0 sendMessage/sendPhoto calls and leaves daily Telegram stamp untouched for following canonical run", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v10-5-telegram-alt-output-"));
  const dataDir = join(dir, "data");
  const altOutPath = join(dir, "alt/products.json");
  const subsetOutPath = join(dir, "subset/products.json");
  const prodOutPath = join(dataDir, "products.json");
  const cardStampPath = join(dataDir, "state/social-card-last-day.txt");
  const tgStatePath = join(dataDir, "state/tg-pushed-events.json");
  const socialDir = join(dataDir, "social");
  const silent = { log() {}, warn() {}, error() {} };
  const origFetch = globalThis.fetch;
  const handles = [];
  t.after(async () => {
    globalThis.fetch = origFetch;
    for (const h of handles) {
      try {
        await h.stop();
      } catch {
        // ignore
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dir, "alt"), { recursive: true });
  mkdirSync(join(dir, "subset"), { recursive: true });

  const tNow = new Date().toISOString();
  writeFileSync(
    join(dataDir, "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: tNow.slice(0, 10),
      fetchedAt: tNow,
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    })
  );

  const tgCalls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.includes("api.telegram.org")) {
      const methodMatch = url.match(/\/bot[^/]+\/([^?]+)/);
      tgCalls.push({
        method: methodMatch ? methodMatch[1] : url,
        url,
        hasBody: init.body !== undefined
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: tgCalls.length } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    throw new Error(`Unexpected outbound fetch in v10 (5): ${url}`);
  };

  const makePayloadWithRestock = (generatedAt) => {
    const prevAt = new Date(Date.parse(generatedAt) - 60_000).toISOString();
    const baseProd = (at, status, stockCount) =>
      enrichProductSignals({
        id: "dmit-plan-1",
        sourceId: "src-dmit",
        provider: "DMIT",
        providerId: "dmit",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: at,
        status,
        statusLabel: status === "available" ? "有货" : "缺货",
        stockCount,
        price: "$36.90/年",
        priceValue: 36.9,
        currency: "USD",
        name: "LAX.Pro.WEE",
        region: "Los Angeles",
        route: "CN2 GIA",
        hardware: "1 vCPU / 1GB RAM / 20GB SSD",
        bandwidth: "500GB @ 500Mbps",
        orderUrl: "https://www.dmit.io/cart.php?a=add&pid=183",
        evidence: "official",
        raw: { pid: "183" }
      });
    const prevPayload = {
      schemaVersion: 1,
      generatedAt: prevAt,
      publishedAt: prevAt,
      eventTracking: { startedAt: prevAt, retentionDays: 7, limit: 300 },
      events: [],
      products: [baseProd(prevAt, "unavailable", 0)]
    };
    const nextProducts = [baseProd(generatedAt, "available", 5)];
    const tracked = trackEvents(prevPayload, { generatedAt, products: nextProducts });
    return {
      schemaVersion: 1,
      generatedAt,
      publishedAt: generatedAt,
      sourceCount: 1,
      summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      ...tracked,
      exchangeRates: {
        base: "CNY",
        date: generatedAt.slice(0, 10),
        source: "ECB",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
      },
      products: nextProducts
    };
  };

  const baseEnv = {
    ...process.env,
    MONITOR_DATA_DIR: dataDir,
    TG_BOT_TOKEN: "123456:TEST_V10_TOKEN",
    TG_CHANNEL_ID: "@test_channel_v10",
    TG_ADMIN_CHAT_ID: "999888777",
    SITE_ORIGIN: "https://vpsld.com"
  };
  delete baseEnv.MONITOR_GIT_PUSH;
  delete baseEnv.INDEXNOW_KEY;
  delete baseEnv.MONITOR_STATE_DB;

  // 1) Alternate MONITOR_OUTPUT run WITHOUT MONITOR_ONLY -> ZERO sendMessage/sendPhoto, ZERO stamps!
  const altHandle = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: dir,
      env: { ...baseEnv, MONITOR_ONLY: "", MONITOR_OUTPUT: altOutPath },
      logger: silent,
      reconcilePublished: async () => ({ action: "clean" }),
      refreshGeo: () => {},
      runScript: async (scriptPath, _cwd, _timeout, _onChild, opts) => {
        if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(
            opts.env.MONITOR_OUTPUT,
            JSON.stringify(makePayloadWithRestock(new Date().toISOString()))
          );
        }
        return { stdout: "", stderr: "" };
      }
    }
  );
  handles.push(altHandle);
  assert.equal(altHandle.state.lastError, null);
  assert.equal(altHandle.state.successCount, 1);
  assert.equal(
    tgCalls.filter((c) => c.method === "sendMessage").length,
    0,
    "Alternate MONITOR_OUTPUT run must make ZERO Telegram sendMessage calls"
  );
  assert.equal(
    tgCalls.filter((c) => c.method === "sendPhoto").length,
    0,
    "Alternate MONITOR_OUTPUT run must make ZERO Telegram sendPhoto calls"
  );
  assert.equal(tgCalls.length, 0, "Alternate MONITOR_OUTPUT run must make ZERO Telegram API calls");
  assert.equal(existsSync(cardStampPath), false, "Alternate MONITOR_OUTPUT run must NOT write social-card-last-day.txt");
  assert.equal(existsSync(tgStatePath), false, "Alternate MONITOR_OUTPUT run must NOT write tg-pushed-events.json");
  assert.equal(existsSync(socialDir), false, "Alternate MONITOR_OUTPUT run must NOT generate production data/social files");

  // 2) Subset run (MONITOR_ONLY + separate MONITOR_OUTPUT) -> ALSO ZERO Telegram calls & stamps!
  const subsetHandle = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: dir,
      env: { ...baseEnv, MONITOR_ONLY: "src-dmit", MONITOR_OUTPUT: subsetOutPath },
      logger: silent,
      reconcilePublished: async () => ({ action: "clean" }),
      refreshGeo: () => {},
      runScript: async (scriptPath, _cwd, _timeout, _onChild, opts) => {
        if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(
            opts.env.MONITOR_OUTPUT,
            JSON.stringify(makePayloadWithRestock(new Date().toISOString()))
          );
        }
        return { stdout: "", stderr: "" };
      }
    }
  );
  handles.push(subsetHandle);
  assert.equal(subsetHandle.state.lastError, null);
  assert.equal(tgCalls.length, 0, "Subset run must make ZERO Telegram API calls");
  assert.equal(existsSync(cardStampPath), false);
  assert.equal(existsSync(tgStatePath), false);

  // 3) A private alert's retry_after must pause the channel and admin photo on the same bot.
  const fullEnv = { ...baseEnv };
  delete fullEnv.MONITOR_ONLY;
  delete fullEnv.MONITOR_OUTPUT;

  let alertRounds = 0;
  const paused = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: dir,
      env: fullEnv,
      logger: silent,
      reconcilePublished: async () => ({ action: "clean" }),
      refreshGeo: () => {},
      runScript: async (scriptPath, _cwd, _timeout, _onChild, opts) => {
        if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(opts.env.MONITOR_OUTPUT, JSON.stringify(makePayloadWithRestock(new Date().toISOString())));
        }
        return { stdout: "", stderr: "" };
      },
      sendWatchAlerts: async () => {
        alertRounds += 1;
        return { pausedUntil: Date.now() + 60_000 };
      }
    }
  );
  handles.push(paused);
  assert.equal(paused.state.lastError, null);
  assert.equal(alertRounds, 1);
  assert.deepEqual(tgCalls.map((call) => call.method), [], "No Telegram sends during retry_after");
  assert.equal(existsSync(cardStampPath), false);
  assert.equal(existsSync(tgStatePath), false);

  // 4) Following canonical production run MUST deliver its daily photo and record stamps!
  const fullHandle = await startMonitorDaemon(
    { once: true, serve: false, gitPush: false },
    {
      cwd: dir,
      env: fullEnv,
      logger: silent,
      reconcilePublished: async () => ({ action: "clean" }),
      refreshGeo: () => {},
      runScript: async (scriptPath, _cwd, _timeout, _onChild, opts) => {
        if (scriptPath.endsWith("monitor.mjs")) {
          writeFileSync(
            opts.env.MONITOR_OUTPUT,
            JSON.stringify(makePayloadWithRestock(new Date().toISOString()))
          );
        }
        return { stdout: "", stderr: "" };
      }
    }
  );
  handles.push(fullHandle);
  assert.equal(fullHandle.state.lastError, null);
  assert.equal(fullHandle.state.successCount, 1);
  assert.equal(existsSync(prodOutPath), true);
  assert.ok(
    tgCalls.filter((c) => c.method === "sendMessage").length >= 1,
    "Following canonical production run must deliver Telegram sendMessage alerts"
  );
  assert.equal(
    tgCalls.filter((c) => c.method === "sendPhoto").length,
    1,
    "Following canonical production run must deliver its daily Telegram sendPhoto digest"
  );
  assert.equal(existsSync(cardStampPath), true, "Canonical production run must write social-card-last-day.txt");
  assert.equal(existsSync(tgStatePath), true, "Canonical production run must write tg-pushed-events.json");
});

test("Final Go Re-Audit v11 (1): subset and alternate MONITOR_OUTPUT targeting production data paths (v2/latest.json, snapshots, state, fx.json) fails closed via CLI and runCollection", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v11-1-prod-data-guard-"));
  const repoScriptsDir = fileURLToPath(new URL("../../../scripts", import.meta.url));
  const dataDir = join(dir, "data");
  const prodV1Path = join(dataDir, "products.json");
  const latestPath = join(dataDir, "v2/latest.json");
  const fxPath = join(dataDir, "fx.json");
  const scratchDir = join(dir, "scratch");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, "state"), { recursive: true });
  mkdirSync(join(dataDir, "community"), { recursive: true });
  mkdirSync(join(dataDir, "social"), { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  symlinkSync(repoScriptsDir, join(dir, "scripts"));

  const sources = [
    {
      id: "west",
      providerId: "v11west",
      provider: "V11West",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v11west.example/product/west"
    },
    {
      id: "east",
      providerId: "v11east",
      provider: "V11East",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v11east.example/product/east"
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));

  const tProd = new Date(Date.now() - 60_000).toISOString();
  const prodPayload = {
    schemaVersion: 1,
    generatedAt: tProd,
    publishedAt: tProd,
    sourceCount: 2,
    summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: tProd, retentionDays: 7, limit: 300 },
    events: [],
    products: sources.map((src, idx) =>
      enrichProductSignals({
        id: `${src.id}-plan`,
        sourceId: src.id,
        provider: src.provider,
        providerId: src.providerId,
        category: "vps",
        adapter: src.adapter,
        sourceUrl: src.url,
        fetchedAt: tProd,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${10 + idx}/月`,
        priceValue: 10 + idx,
        currency: "USD",
        name: `V11 Plan ${idx + 1}`,
        orderUrl: `${src.url}?buy=1`,
        evidence: "official",
        raw: { pid: String(idx + 1) }
      })
    )
  };
  const pubRes = await publishBatch({
    fullPayload: prodPayload,
    dataDir,
    v1OutputPath: prodV1Path,
    expectedSourceIds: ["west", "east"],
    logger: silent
  });
  const activeSnapPath = join(dataDir, "snapshots", pubRes.snapshotId, "snapshot.json");
  writeFileSync(
    fxPath,
    JSON.stringify({
      base: "CNY",
      date: tProd.slice(0, 10),
      fetchedAt: tProd,
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    })
  );
  writeFileSync(join(dataDir, "community/config.json"), JSON.stringify({ groups: [] }));
  writeFileSync(join(dataDir, "social/daily.json"), JSON.stringify({ date: tProd.slice(0, 10) }));

  const prodV1Before = readFileSync(prodV1Path);
  const prodGzBefore = readFileSync(`${prodV1Path}.gz`);
  const latestBefore = readFileSync(latestPath, "utf8");
  const fxBefore = readFileSync(fxPath, "utf8");
  const snapBefore = readFileSync(activeSnapPath);
  const communityBefore = readFileSync(join(dataDir, "community/config.json"), "utf8");
  const socialBefore = readFileSync(join(dataDir, "social/daily.json"), "utf8");

  const runValidator = () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.MONITOR_DATA_DIR;
    delete cleanEnv.MONITOR_OUTPUT;
    delete cleanEnv.MONITOR_ONLY;
    return spawnSync(process.execPath, [join(dir, "scripts/validate-monitor-data.mjs")], {
      cwd: dir,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 15_000
    });
  };
  assert.equal(runValidator().status, 0, "Initial canonical production dataset must validate cleanly");

  const v2DirSymlink = join(dir, "outside-v2-link");
  symlinkSync(join(dataDir, "v2"), v2DirSymlink);
  const latestHardlink = join(dir, "hardlink-latest.json");
  linkSync(latestPath, latestHardlink);

  // (a) Direct runCollection with MONITOR_ONLY=west targeting ANY production data path -> rejected before fetch!
  const subsetForbiddenTargets = [
    ["data/v2/latest.json", "data/v2/latest.json"],
    ["data/snapshots/<snapId>/snapshot.json", activeSnapPath],
    ["data/state/subset.json", "data/state/subset.json"],
    ["data/fx.json", "data/fx.json"],
    ["data/products.json.gz", "data/products.json.gz"],
    ["data/community/config.json", "data/community/config.json"],
    ["data/social/daily.json", "data/social/daily.json"],
    ["data/v2/.pending-commit.json", "data/v2/.pending-commit.json"],
    ["symlinked parent into data/v2", join(v2DirSymlink, "latest.json")],
    ["hard link to data/v2/latest.json", latestHardlink]
  ];
  if (process.platform === "darwin" || existsSync(join(dataDir, "V2/LATEST.JSON"))) {
    subsetForbiddenTargets.push(["case-variant data/V2/LATEST.JSON", "data/V2/LATEST.JSON"]);
    subsetForbiddenTargets.push(["case-variant data/FX.JSON", "data/FX.JSON"]);
  }

  for (const [label, targetOut] of subsetForbiddenTargets) {
    let fetchCalled = false;
    await assert.rejects(
      () =>
        runCollection({
          cwd: dir,
          env: {
            MONITOR_ONLY: "west",
            MONITOR_OUTPUT: targetOut,
            MONITOR_FETCH_RETRIES: "0",
            MONITOR_CONCURRENCY: "1"
          },
          logger: silent,
          allowUnresolvedForMockFetch: true,
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response("unexpected", { status: 200 });
          }
        }),
      /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/,
      `Subset runCollection must fail closed for ${label}`
    );
    assert.equal(fetchCalled, false, `${label}: must reject before fetching`);
  }

  // (b) Direct runCollection WITHOUT MONITOR_ONLY targeting non-canonical production artifacts -> rejected before fetch!
  for (const [label, targetOut] of [
    ["data/v2/latest.json", "data/v2/latest.json"],
    ["data/snapshots/<snapId>/snapshot.json", activeSnapPath],
    ["data/state/alt.json", "data/state/alt.json"],
    ["data/fx.json", "data/fx.json"],
    ["data/products.json.gz", "data/products.json.gz"],
    ["hard link to data/v2/latest.json", latestHardlink]
  ]) {
    let fetchCalled = false;
    await assert.rejects(
      () =>
        runCollection({
          cwd: dir,
          env: {
            MONITOR_OUTPUT: targetOut,
            MONITOR_FETCH_RETRIES: "0",
            MONITOR_CONCURRENCY: "1"
          },
          logger: silent,
          allowUnresolvedForMockFetch: true,
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response("unexpected", { status: 200 });
          }
        }),
      /Refusing to write non-canonical MONITOR_OUTPUT inside production data directory/i,
      `Alternate non-subset runCollection must fail closed for ${label}`
    );
    assert.equal(fetchCalled, false, `Alternate ${label}: must reject before fetching`);
  }

  // (c) Mid-fetch hard-link creation at scratch/midfetch.json -> data/v2/latest.json must fail closed before renameSync!
  const midFetchOut = join(scratchDir, "midfetch-subset.json");
  const pageHtml = `<script data-page="app" type="application/json">${JSON.stringify({
    props: { data: { available: 1, total: 10, data: { id: 111, name: "Subset West VPS", payable: true, description: [] } } }
  })}</script>`;
  await assert.rejects(
    () =>
      runCollection({
        cwd: dir,
        env: {
          MONITOR_ONLY: "west",
          MONITOR_OUTPUT: midFetchOut,
          MONITOR_FETCH_RETRIES: "0",
          MONITOR_CONCURRENCY: "1"
        },
        logger: silent,
        allowUnresolvedForMockFetch: true,
        fetchImpl: async () => {
          linkSync(latestPath, midFetchOut);
          return new Response(pageHtml, { status: 200 });
        }
      }),
    /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/
  );
  assert.equal(readFileSync(latestPath, "utf8"), latestBefore);

  // (d) Real monitor-daemon.mjs --once CLI with MONITOR_ONLY=west & MONITOR_OUTPUT=data/v2/latest.json -> exits 1, zero mutations!
  const preloadPath = join(dir, "mock-v11-1-fetch.mjs");
  writeFileSync(
    preloadPath,
    `globalThis.fetch = async () => new Response(${JSON.stringify(pageHtml)}, { status: 200 });\n`
  );
  const makeCliEnv = (overrides) => {
    const env = {
      ...process.env,
      NODE_OPTIONS: `--import=${preloadPath}`,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1",
      ...overrides
    };
    delete env.MONITOR_DATA_DIR;
    delete env.MONITOR_GIT_PUSH;
    delete env.INDEXNOW_KEY;
    delete env.MONITOR_STATE_DB;
    delete env.TG_BOT_TOKEN;
    return env;
  };

  const cliSubsetRes = spawnSync(
    process.execPath,
    [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
    {
      cwd: dir,
      env: makeCliEnv({ MONITOR_ONLY: "west", MONITOR_OUTPUT: "data/v2/latest.json" }),
      encoding: "utf8",
      timeout: 15_000
    }
  );
  assert.equal(
    cliSubsetRes.status,
    1,
    `monitor-daemon --once with MONITOR_ONLY=west & MONITOR_OUTPUT=data/v2/latest.json must exit 1; stderr=${cliSubsetRes.stderr}`
  );
  const statusAfterSubset = JSON.parse(readFileSync(join(dataDir, "daemon-status.json"), "utf8"));
  assert.match(String(statusAfterSubset.lastError || ""), /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/);
  assert.equal(statusAfterSubset.successCount, 0);
  assert.equal(statusAfterSubset.consecutiveFailures, 1);

  // (e) Real monitor-daemon.mjs --once CLI with alternate non-subset MONITOR_OUTPUT=data/v2/latest.json -> exits 1, zero mutations!
  const altCliEnv = makeCliEnv({ MONITOR_OUTPUT: "data/v2/latest.json" });
  delete altCliEnv.MONITOR_ONLY;
  const cliAltRes = spawnSync(
    process.execPath,
    [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
    { cwd: dir, env: altCliEnv, encoding: "utf8", timeout: 15_000 }
  );
  assert.equal(
    cliAltRes.status,
    1,
    `monitor-daemon --once with alternate MONITOR_OUTPUT=data/v2/latest.json must exit 1; stderr=${cliAltRes.stderr}`
  );
  const statusAfterAlt = JSON.parse(readFileSync(join(dataDir, "daemon-status.json"), "utf8"));
  assert.match(
    String(statusAfterAlt.lastError || ""),
    /Refusing to write non-canonical MONITOR_OUTPUT inside production data directory/i
  );

  // Verify ALL production artifacts stayed 100% intact and canonical validator still exits 0!
  assert.equal(readFileSync(prodV1Path).equals(prodV1Before), true);
  assert.equal(readFileSync(`${prodV1Path}.gz`).equals(prodGzBefore), true);
  assert.equal(readFileSync(latestPath, "utf8"), latestBefore);
  assert.equal(readFileSync(fxPath, "utf8"), fxBefore);
  assert.equal(readFileSync(activeSnapPath).equals(snapBefore), true);
  assert.equal(readFileSync(join(dataDir, "community/config.json"), "utf8"), communityBefore);
  assert.equal(readFileSync(join(dataDir, "social/daily.json"), "utf8"), socialBefore);
  assert.equal(runValidator().status, 0, "Canonical validate-monitor-data.mjs must remain exit 0");

  // (f) Control: isolated subset MONITOR_OUTPUT outside data/ STILL succeeds cleanly and keeps production intact!
  const safeSubsetOut = join(scratchDir, "west-subset.json");
  const cliSafeRes = spawnSync(
    process.execPath,
    [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
    {
      cwd: dir,
      env: makeCliEnv({ MONITOR_ONLY: "west", MONITOR_OUTPUT: safeSubsetOut }),
      encoding: "utf8",
      timeout: 15_000
    }
  );
  assert.equal(
    cliSafeRes.status,
    0,
    `Isolated subset MONITOR_OUTPUT outside data/ must succeed; stderr=${cliSafeRes.stderr}`
  );
  assert.equal(JSON.parse(readFileSync(safeSubsetOut, "utf8")).products.length, 1);
  assert.equal(readFileSync(latestPath, "utf8"), latestBefore);
  assert.equal(runValidator().status, 0);
});

test("Final Go Re-Audit v11 (2): full publish through hard-linked MONITOR_OUTPUT alias fails closed while canonical products.json with external backup hardlink succeeds", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v11-2-hardlink-publish-"));
  const repoScriptsDir = fileURLToPath(new URL("../../../scripts", import.meta.url));
  const dataDir = join(dir, "data");
  const otherDir = join(dir, "other");
  const prodV1Path = join(dataDir, "products.json");
  const hardlinkPath = join(otherDir, "hardlink.json");
  const sameDirHardlinkPath = join(dataDir, "products-alias.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  symlinkSync(repoScriptsDir, join(dir, "scripts"));

  const sources = [
    {
      id: "v11-hl-a",
      providerId: "v11hla",
      provider: "V11HlA",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v11hla.example/product/a"
    },
    {
      id: "v11-hl-b",
      providerId: "v11hlb",
      provider: "V11HlB",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v11hlb.example/product/b"
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));

  const tProd = new Date(Date.now() - 120_000).toISOString();
  const makeProdPayload = (generatedAt, stockCount) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 2,
    summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    products: sources.map((src, idx) =>
      enrichProductSignals({
        id: `${src.id}-plan`,
        sourceId: src.id,
        provider: src.provider,
        providerId: src.providerId,
        category: "vps",
        adapter: src.adapter,
        sourceUrl: src.url,
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount,
        price: `$${10 + idx}/月`,
        priceValue: 10 + idx,
        currency: "USD",
        name: `HL Plan ${idx + 1}`,
        orderUrl: `${src.url}?buy=1`,
        evidence: "official",
        raw: { pid: String(idx + 1) }
      })
    )
  });

  const prodPayload = makeProdPayload(tProd, 5);
  await publishBatch({
    fullPayload: prodPayload,
    dataDir,
    v1OutputPath: prodV1Path,
    expectedSourceIds: ["v11-hl-a", "v11-hl-b"],
    logger: silent
  });
  writeFileSync(
    join(dataDir, "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: tProd.slice(0, 10),
      fetchedAt: tProd,
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    })
  );

  // Create cross-directory and same-directory hard-link aliases to canonical data/products.json
  linkSync(prodV1Path, hardlinkPath);
  linkSync(prodV1Path, sameDirHardlinkPath);

  // Verify path-identity helper semantics directly
  assert.equal(isSameFileOrCanonicalPath(hardlinkPath, prodV1Path), true);
  assert.equal(isSameDirectoryEntryPath(hardlinkPath, prodV1Path), false);
  assert.equal(isHardLinkAliasToPath(hardlinkPath, prodV1Path), true);
  assert.equal(isSameDirectoryEntryPath(sameDirHardlinkPath, prodV1Path), false);
  assert.equal(isHardLinkAliasToPath(sameDirHardlinkPath, prodV1Path), true);
  assert.equal(isSameDirectoryEntryPath(prodV1Path, prodV1Path), true);
  assert.equal(isHardLinkAliasToPath(prodV1Path, prodV1Path), false);

  const isCaseInsensitiveVolume = existsSync(join(dataDir, "PRODUCTS.JSON"));
  if (process.platform === "darwin" || isCaseInsensitiveVolume) {
    assert.equal(isSameDirectoryEntryPath(join(dataDir, "PRODUCTS.JSON"), prodV1Path), true);
    assert.equal(isHardLinkAliasToPath(join(dataDir, "PRODUCTS.JSON"), prodV1Path), false);
  }

  const origIno = lstatSync(prodV1Path).ino;
  const prodV1Before = readFileSync(prodV1Path);
  const prodGzBefore = readFileSync(`${prodV1Path}.gz`);
  const latestBefore = readFileSync(join(dataDir, "v2/latest.json"), "utf8");

  const assertUntouched = (ctx) => {
    assert.equal(readFileSync(prodV1Path).equals(prodV1Before), true, `${ctx}: canonical products.json must stay at stock=5`);
    assert.equal(JSON.parse(readFileSync(prodV1Path, "utf8")).products[0].stockCount, 5);
    assert.equal(JSON.parse(readFileSync(hardlinkPath, "utf8")).products[0].stockCount, 5);
    assert.equal(lstatSync(prodV1Path).ino, origIno, `${ctx}: canonical inode must stay untouched`);
    assert.equal(lstatSync(hardlinkPath).ino, origIno, `${ctx}: hardlink inode must stay linked to canonical`);
    assert.equal(readFileSync(`${prodV1Path}.gz`).equals(prodGzBefore), true, `${ctx}: .gz must stay untouched`);
    assert.equal(readFileSync(join(dataDir, "v2/latest.json"), "utf8"), latestBefore, `${ctx}: v2/latest.json must stay untouched`);
  };

  // (a) Direct runCollection (full run) through cross-dir & same-dir hard links -> rejected BEFORE fetching!
  for (const [label, targetPath] of [
    ["cross-dir hard link", hardlinkPath],
    ["same-dir hard link", sameDirHardlinkPath]
  ]) {
    let fetchCalled = false;
    await assert.rejects(
      () =>
        runCollection({
          cwd: dir,
          env: {
            MONITOR_OUTPUT: targetPath,
            MONITOR_FETCH_RETRIES: "0",
            MONITOR_CONCURRENCY: "1"
          },
          logger: silent,
          allowUnresolvedForMockFetch: true,
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response("unexpected", { status: 200 });
          }
        }),
      /Refusing to publish through hard-linked output alias/i,
      `runCollection must reject ${label}`
    );
    assert.equal(fetchCalled, false, `${label}: must fail closed before fetching`);
    assertUntouched(`runCollection(${label})`);
  }

  // (b) Direct publishBatch with v1OutputPath=hardlinkPath -> rejected inside .publish.lock!
  const newerPayload = makeProdPayload(new Date().toISOString(), 12);
  await assert.rejects(
    () =>
      publishBatch({
        fullPayload: newerPayload,
        dataDir,
        v1OutputPath: hardlinkPath,
        expectedSourceIds: ["v11-hl-a", "v11-hl-b"],
        logger: silent
      }),
    /Refusing to publish through hard-linked output alias/i
  );
  assertUntouched("publishBatch(hardlink)");

  // (c) Real monitor-daemon.mjs --once CLI with MONITOR_OUTPUT=hardlinkPath -> exits 1, leaves stock=5 & lastSuccessAt untouched!
  const preloadPath = join(dir, "mock-v11-2-fetch.mjs");
  const pageHtml = (available) =>
    `<script data-page="app" type="application/json">${JSON.stringify({
      props: { data: { available, total: 20, data: { id: 112, name: "HL Updated VPS", payable: true, description: [] } } }
    })}</script>`;
  writeFileSync(
    preloadPath,
    `globalThis.fetch = async () => new Response(${JSON.stringify(pageHtml(12))}, { status: 200 });\n`
  );
  const makeCliEnv = (overrides = {}) => {
    const env = {
      ...process.env,
      NODE_OPTIONS: `--import=${preloadPath}`,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1",
      ...overrides
    };
    delete env.MONITOR_DATA_DIR;
    delete env.MONITOR_ONLY;
    delete env.MONITOR_GIT_PUSH;
    delete env.INDEXNOW_KEY;
    delete env.MONITOR_STATE_DB;
    delete env.TG_BOT_TOKEN;
    return env;
  };

  const cliHardlinkRes = spawnSync(
    process.execPath,
    [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
    {
      cwd: dir,
      env: makeCliEnv({ MONITOR_OUTPUT: hardlinkPath }),
      encoding: "utf8",
      timeout: 15_000
    }
  );
  assert.equal(
    cliHardlinkRes.status,
    1,
    `monitor-daemon --once with hard-linked MONITOR_OUTPUT must exit 1; stderr=${cliHardlinkRes.stderr}`
  );
  assertUntouched("monitor-daemon(hardlink)");
  const statusAfterReject = JSON.parse(readFileSync(join(dataDir, "daemon-status.json"), "utf8"));
  assert.match(String(statusAfterReject.lastError || ""), /Refusing to publish through hard-linked output alias/i);
  assert.equal(statusAfterReject.successCount, 0);
  assert.equal(statusAfterReject.consecutiveFailures, 1);
  assert.equal(statusAfterReject.lastSuccessAt, tProd, "Rejected hardlink run must leave lastSuccessAt at prior canonical timestamp");

  // Remove same-dir alias before testing canonical publish with external operator backup hard link
  unlinkSync(sameDirHardlinkPath);
  assert.equal(lstatSync(prodV1Path).nlink, 2, "Canonical products.json must have nlink=2 due to external backup hard link");

  // (d) Control: normal canonical MONITOR_OUTPUT=data/products.json while external backup hardlink exists MUST succeed cleanly!
  const cliCanonicalRes = spawnSync(
    process.execPath,
    [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
    {
      cwd: dir,
      env: makeCliEnv({ MONITOR_OUTPUT: "data/products.json" }),
      encoding: "utf8",
      timeout: 15_000
    }
  );
  assert.equal(
    cliCanonicalRes.status,
    0,
    `Canonical MONITOR_OUTPUT=data/products.json with backup hardlink must exit 0; stderr=${cliCanonicalRes.stderr}`
  );
  const canonicalAfter = JSON.parse(readFileSync(prodV1Path, "utf8"));
  assert.equal(canonicalAfter.products.length, 2);
  assert.equal(canonicalAfter.products[0].stockCount, 12, "Canonical products.json must advance to stock=12");
  assert.ok(Date.parse(canonicalAfter.generatedAt) > Date.parse(tProd));
  assert.equal(
    JSON.parse(readFileSync(hardlinkPath, "utf8")).products[0].stockCount,
    5,
    "External operator backup hard link must preserve prior stock=5 snapshot"
  );
  assert.deepEqual(
    validateV2PublishedData({
      dataDir,
      fullPayload: canonicalAfter,
      v1Bytes: readFileSync(prodV1Path)
    }),
    [],
    "Canonical publish with backup hard link must keep v1/.gz/v2 fully valid"
  );
  const statusAfterOk = JSON.parse(readFileSync(join(dataDir, "daemon-status.json"), "utf8"));
  assert.equal(statusAfterOk.lastError, null);
  assert.equal(statusAfterOk.successCount, 1);
  assert.equal(statusAfterOk.consecutiveFailures, 0);
  assert.equal(statusAfterOk.lastSuccessAt, canonicalAfter.generatedAt);

  // (e) Control: on case-insensitive volumes, same-directory case alias data/PRODUCTS.JSON still publishes canonically!
  if (process.platform === "darwin" || isCaseInsensitiveVolume) {
    const casePayload = await runCollection({
      cwd: dir,
      env: {
        MONITOR_OUTPUT: "data/PRODUCTS.JSON",
        MONITOR_FETCH_RETRIES: "0",
        MONITOR_CONCURRENCY: "1"
      },
      logger: silent,
      allowUnresolvedForMockFetch: true,
      fetchImpl: async () => new Response(pageHtml(15), { status: 200 })
    });
    assert.equal(casePayload.products[0].stockCount, 15);
    assert.equal(JSON.parse(readFileSync(prodV1Path, "utf8")).products[0].stockCount, 15);
  }
});

test("Final Go Re-Audit v12 (1): rejected monitor-daemon --once (hardlink alias or MONITOR_ONLY targeting data/fx.json) preserves daemon-status.json lastSuccessAt", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v12-1-daemon-status-"));
  const repoScriptsDir = fileURLToPath(new URL("../../../scripts", import.meta.url));
  const dataDir = join(dir, "data");
  const otherDir = join(dir, "other");
  const prodV1Path = join(dataDir, "products.json");
  const fxPath = join(dataDir, "fx.json");
  const statusPath = join(dataDir, "daemon-status.json");
  const hardlinkPath = join(otherDir, "products-hardlink.json");
  const silent = { log() {}, warn() {}, error() {} };
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, "monitor"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  symlinkSync(repoScriptsDir, join(dir, "scripts"));

  const sources = [
    {
      id: "west",
      providerId: "v12west",
      provider: "V12West",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v12west.example/product/1"
    },
    {
      id: "east",
      providerId: "v12east",
      provider: "V12East",
      category: "vps",
      adapter: "vircs_inertia_product",
      url: "https://v12east.example/product/2"
    }
  ];
  writeFileSync(join(dir, "monitor/sources.json"), JSON.stringify(sources));

  const olderProdTs = "2026-11-28T10:08:57.511Z";
  const newerSavedStatusTs = "2026-11-29T08:48:58.803Z";
  const savedSummary = { total: 176, available: 12, unavailable: 164, unknown: 0, blocked: 0, error: 0 };

  const initialPayload = {
    schemaVersion: 1,
    generatedAt: olderProdTs,
    publishedAt: olderProdTs,
    sourceCount: 2,
    summary: { total: 2, available: 2, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: olderProdTs, retentionDays: 7, limit: 300 },
    events: [],
    products: sources.map((src, idx) =>
      enrichProductSignals({
        id: `${src.id}-plan`,
        sourceId: src.id,
        provider: src.provider,
        providerId: src.providerId,
        category: "vps",
        adapter: src.adapter,
        sourceUrl: src.url,
        fetchedAt: olderProdTs,
        status: "available",
        statusLabel: "有货",
        stockCount: 5,
        price: `$${10 + idx}/月`,
        priceValue: 10 + idx,
        currency: "USD",
        name: `V12 Plan ${idx + 1}`,
        orderUrl: `${src.url}?buy=1`,
        evidence: "official",
        raw: { pid: String(idx + 1) }
      })
    )
  };
  await publishBatch({
    fullPayload: initialPayload,
    dataDir,
    v1OutputPath: prodV1Path,
    expectedSourceIds: ["west", "east"],
    logger: silent
  });

  const fxNow = new Date().toISOString();
  const fxContent = JSON.stringify({
    base: "CNY",
    date: fxNow.slice(0, 10),
    fetchedAt: fxNow,
    source: "ECB",
    sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
    rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
  });
  writeFileSync(fxPath, fxContent);
  linkSync(prodV1Path, hardlinkPath);

  // Seed daemon-status.json with a newer lastSuccessAt than data/products.json (Repro 1)
  writeFileSync(
    statusPath,
    JSON.stringify(
      {
        active: false,
        pid: 99999,
        mode: "headless-daemon",
        state: "stopped",
        intervalMinutes: 20,
        startedAt: olderProdTs,
        lastRunStartedAt: newerSavedStatusTs,
        lastSuccessAt: newerSavedStatusTs,
        lastDurationMs: 1200,
        lastError: null,
        nextRunAt: null,
        runCount: 5,
        successCount: 5,
        consecutiveFailures: 0,
        summary: savedSummary
      },
      null,
      2
    )
  );

  const preloadPath = join(dir, "mock-v12-1-fetch.mjs");
  const pageHtml = `<script data-page="app" type="application/json">${JSON.stringify({
    props: { data: { available: 9, total: 20, data: { id: 121, name: "V12 Live VPS", payable: true, description: [] } } }
  })}</script>`;
  writeFileSync(
    preloadPath,
    `globalThis.fetch = async () => new Response(${JSON.stringify(pageHtml)}, { status: 200 });\n`
  );
  const makeCliEnv = (overrides = {}) => {
    const env = {
      ...process.env,
      NODE_OPTIONS: `--import=${preloadPath}`,
      MONITOR_FETCH_RETRIES: "0",
      MONITOR_CONCURRENCY: "1"
    };
    delete env.MONITOR_DATA_DIR;
    delete env.MONITOR_ONLY;
    delete env.MONITOR_OUTPUT;
    delete env.MONITOR_GIT_PUSH;
    delete env.INDEXNOW_KEY;
    delete env.MONITOR_STATE_DB;
    delete env.MONITOR_ALLOW_SUBSET_STATE;
    delete env.TG_BOT_TOKEN;
    return { ...env, ...overrides };
  };

  // (a) Repro 1: rejected hardlink alias must exit 1 and MUST NOT move lastSuccessAt backward from newerSavedStatusTs -> olderProdTs!
  const prodBytesBefore = readFileSync(prodV1Path);
  const hlRes = spawnSync(process.execPath, [join(dir, "scripts/monitor-daemon.mjs"), "--once"], {
    cwd: dir,
    env: makeCliEnv({ MONITOR_OUTPUT: hardlinkPath }),
    encoding: "utf8",
    timeout: 15_000
  });
  assert.equal(hlRes.status, 1, `Hardlink run must exit 1; stderr=${hlRes.stderr}`);
  assert.equal(readFileSync(prodV1Path).equals(prodBytesBefore), true);
  assert.equal(readFileSync(hardlinkPath).equals(prodBytesBefore), true);
  const statusAfterHl = JSON.parse(readFileSync(statusPath, "utf8"));
  assert.equal(
    statusAfterHl.lastSuccessAt,
    newerSavedStatusTs,
    "Rejected hardlink daemon run must never move lastSuccessAt backward"
  );
  assert.deepEqual(statusAfterHl.summary, savedSummary);
  assert.match(String(statusAfterHl.lastError || ""), /Refusing to publish through hard-linked output alias/i);

  // (b) Repro 2a: rejected MONITOR_ONLY=west targeting data/fx.json must exit 1 and MUST NOT clear lastSuccessAt to null!
  const fxRejectRes = spawnSync(
    process.execPath,
    [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
    {
      cwd: dir,
      env: makeCliEnv({ MONITOR_ONLY: "west", MONITOR_OUTPUT: "data/fx.json" }),
      encoding: "utf8",
      timeout: 15_000
    }
  );
  assert.equal(fxRejectRes.status, 1, `Subset run targeting data/fx.json must exit 1; stderr=${fxRejectRes.stderr}`);
  assert.equal(readFileSync(fxPath, "utf8"), fxContent);
  const statusAfterFxReject = JSON.parse(readFileSync(statusPath, "utf8"));
  assert.equal(
    statusAfterFxReject.lastSuccessAt,
    newerSavedStatusTs,
    "Rejected MONITOR_ONLY run targeting data/fx.json must never clear lastSuccessAt to null"
  );
  assert.deepEqual(statusAfterFxReject.summary, savedSummary);
  assert.match(String(statusAfterFxReject.lastError || ""), /MONITOR_ONLY requires a non-production MONITOR_OUTPUT/);

  // (c) Repro 2b: successful canonical publish followed by rejected MONITOR_ONLY=west targeting data/fx.json preserves canonical lastSuccessAt!
  unlinkSync(hardlinkPath);
  const okRes = spawnSync(process.execPath, [join(dir, "scripts/monitor-daemon.mjs"), "--once"], {
    cwd: dir,
    env: makeCliEnv(),
    encoding: "utf8",
    timeout: 15_000
  });
  assert.equal(okRes.status, 0, `Canonical publish must succeed; stderr=${okRes.stderr}`);
  const statusAfterCanonical = JSON.parse(readFileSync(statusPath, "utf8"));
  const canonicalTs = statusAfterCanonical.lastSuccessAt;
  assert.ok(typeof canonicalTs === "string" && canonicalTs.length > 0);
  assert.equal(statusAfterCanonical.lastError, null);

  const fxRejectAfterCanonical = spawnSync(
    process.execPath,
    [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
    {
      cwd: dir,
      env: makeCliEnv({ MONITOR_ONLY: "west", MONITOR_OUTPUT: "data/fx.json" }),
      encoding: "utf8",
      timeout: 15_000
    }
  );
  assert.equal(fxRejectAfterCanonical.status, 1);
  const statusFinal = JSON.parse(readFileSync(statusPath, "utf8"));
  assert.equal(
    statusFinal.lastSuccessAt,
    canonicalTs,
    "Canonical lastSuccessAt must stay intact (not null) after rejected subset run targeting data/fx.json"
  );

  // (d) Fresh daemon-status.json absent + rejected MONITOR_ONLY targeting data/fx.json seeds from canonical products.json, never fx.json!
  unlinkSync(statusPath);
  const fxRejectFresh = spawnSync(
    process.execPath,
    [join(dir, "scripts/monitor-daemon.mjs"), "--once"],
    {
      cwd: dir,
      env: makeCliEnv({ MONITOR_ONLY: "west", MONITOR_OUTPUT: "data/fx.json" }),
      encoding: "utf8",
      timeout: 15_000
    }
  );
  assert.equal(fxRejectFresh.status, 1);
  const statusFreshReject = JSON.parse(readFileSync(statusPath, "utf8"));
  assert.equal(
    statusFreshReject.lastSuccessAt,
    canonicalTs,
    "When daemon-status.json is absent, rejected fx.json run must seed lastSuccessAt from canonical products.json, not null"
  );
});

test("Final Go Re-Audit v12 (2): external hard link to deeply nested production file (depth >= 5) is rejected in both subset and full modes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-v12-2-deep-hardlink-"));
  const dataDir = join(dir, "data");
  const outsideDir = join(dir, "outside");
  const canonicalProductsPath = join(dataDir, "products.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const depth6Dir = join(dataDir, "a", "b", "c", "d", "e", "f");
  const depth10Dir = join(depth6Dir, "g", "h", "i", "j");
  mkdirSync(depth10Dir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(canonicalProductsPath, JSON.stringify({ generatedAt: "2026-11-29T00:00:00.000Z", products: [] }));
  const deepFile6 = join(depth6Dir, "deep.json");
  const deepFile10 = join(depth10Dir, "very-deep.json");
  const deepDb6 = join(depth6Dir, "deep.sqlite");
  writeFileSync(deepFile6, '{"protected":6}\n');
  writeFileSync(deepFile10, '{"protected":10}\n');
  writeFileSync(deepDb6, "");

  // Plant a directory symlink cycle inside data/ to prove traversal stays finite and still catches deep hard links
  symlinkSync(dataDir, join(dataDir, "a", "b", "cycle-link"));

  const externalHl6 = join(outsideDir, "deep-hl-6.json");
  const externalHl10 = join(outsideDir, "deep-hl-10.json");
  const externalDbHl6 = join(outsideDir, "deep-db-hl-6.sqlite");
  linkSync(deepFile6, externalHl6);
  linkSync(deepFile10, externalHl10);
  linkSync(deepDb6, externalDbHl6);

  // External hard link between two non-production files (nlink=2) must still be allowed (control)
  const unrelatedA = join(outsideDir, "unrelated-a.json");
  const unrelatedB = join(outsideDir, "unrelated-b.json");
  writeFileSync(unrelatedA, '{"ok":true}\n');
  linkSync(unrelatedA, unrelatedB);

  for (const [label, targetPath] of [
    ["depth-6 hard link", externalHl6],
    ["depth-10 hard link", externalHl10]
  ]) {
    assert.throws(
      () =>
        assertSafeMonitorOutputPath({
          outputPath: targetPath,
          rawOutput: targetPath,
          canonicalProductsPath,
          prodDataDirs: [dataDir],
          isSubsetCrawl: true
        }),
      /MONITOR_ONLY requires a non-production MONITOR_OUTPUT outside production data directory/,
      `Subset mode must reject ${label}`
    );

    assert.throws(
      () =>
        assertSafeMonitorOutputPath({
          outputPath: targetPath,
          rawOutput: targetPath,
          canonicalProductsPath,
          prodDataDirs: [dataDir],
          isSubsetCrawl: false
        }),
      /Refusing to write non-canonical MONITOR_OUTPUT inside production data directory/i,
      `Full mode must reject ${label}`
    );
  }

  assert.throws(
    () =>
      assertIsolatedSubsetStateDbPath({
        stateDbPath: externalDbHl6,
        prodDataDirs: [dataDir],
        runKind: "subset"
      }),
    /Refusing to write subset collection state into production data directory/i,
    "Subset state DB guard must reject depth-6 hard link into data/"
  );

  // Controls: non-production external hard-linked file (nlink=2) passes both subset and full modes
  assert.deepEqual(
    assertSafeMonitorOutputPath({
      outputPath: unrelatedB,
      rawOutput: unrelatedB,
      canonicalProductsPath,
      prodDataDirs: [dataDir],
      isSubsetCrawl: true
    }),
    { isCanonicalProductionOutput: false }
  );
  assert.deepEqual(
    assertSafeMonitorOutputPath({
      outputPath: unrelatedB,
      rawOutput: unrelatedB,
      canonicalProductsPath,
      prodDataDirs: [dataDir],
      isSubsetCrawl: false
    }),
    { isCanonicalProductionOutput: false }
  );
});

test("Domain 4 v23 re-audit: socket-level DNS validation blocks second-lookup DNS rebinding to 127.0.0.1 in BOTH runner.js and whmcs-pid-watch.js without contacting local server", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "resnode-dns-rebind-socket-"));
  const { createServer } = await import("node:http");
  let localHits = 0;
  const server = createServer((req, res) => {
    localHits += 1;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>INTERNAL SECRET</body></html>");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  t.after(async () => {
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) runner.js with real native network path: Call #1 (preflight) returns public IP; Call #2 (socket connect) rebinds to 127.0.0.1!
  mkdirSync(join(dir, "monitor"), { recursive: true });
  writeFileSync(
    join(dir, "monitor/sources.json"),
    JSON.stringify([
      {
        id: "socket-rebind-src",
        providerId: "rebind",
        provider: "RebindHost",
        category: "vps",
        adapter: "whmcs_group",
        url: `http://rebind.example:${port}/store`
      }
    ])
  );
  let runnerLookups = 0;
  const runnerPayload = await runCollection({
    cwd: dir,
    env: { MONITOR_FETCH_RETRIES: "0", MONITOR_CONCURRENCY: "1" },
    logger: { log() {}, warn() {}, error() {} },
    lookupImpl: async () => {
      runnerLookups += 1;
      if (runnerLookups === 1) {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      return [{ address: "127.0.0.1", family: 4 }];
    }
  });
  assert.equal(localHits, 0, "runner.js MUST NOT send any TCP/HTTP request to 127.0.0.1 on socket-time DNS rebinding");
  assert.ok(runnerLookups >= 2, `Expected both preflight and socket-time DNS lookups, got ${runnerLookups}`);
  assert.equal(runnerPayload.products[0].status, "error");
  assert.match(runnerPayload.products[0].error, /Blocked DNS resolution to private or internal IP/i);

  // 2) whmcs-pid-watch.js with real native network path: Call #1 (preflight) returns public IP; Call #2 (socket connect) rebinds to 127.0.0.1!
  let pidLookups = 0;
  const pidRecords = await monitorWhmcsPidWatch(
    {
      id: "pid-socket-rebind",
      providerId: "bwh",
      provider: "BWH",
      category: "vps",
      adapter: "whmcs_pid_watch",
      url: `http://rebind.example:${port}/cart.php`,
      plans: [{ pid: "101", name: "Test Plan" }]
    },
    {
      waitForRequestSlot: async () => {},
      userAgent: "ResNodeRadarTest/1.0",
      isAntiBotResult: () => false,
      baseRecord: (s) => ({ providerId: s.providerId, provider: s.provider, status: "available" }),
      blockedRecord: (s, _m, msg) => ({ providerId: s.providerId, status: "blocked", error: msg }),
      errorRecord: (s, err) => ({ providerId: s.providerId, status: "error", error: err?.message || String(err) }),
      lookupImpl: async () => {
        pidLookups += 1;
        if (pidLookups === 1) {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        return [{ address: "127.0.0.1", family: 4 }];
      }
    }
  );
  assert.equal(localHits, 0, "whmcs-pid-watch.js MUST NOT send any TCP/HTTP request to 127.0.0.1 on socket-time DNS rebinding");
  assert.ok(pidLookups >= 2, `Expected both preflight and socket-time DNS lookups in whmcs-pid-watch, got ${pidLookups}`);
  assert.equal(pidRecords[0].status, "error");
  assert.match(pidRecords[0].error, /Blocked DNS resolution to private or internal IP/i);

  // 3) Domain 4 v24 & v25 re-audit: RFC 9110 §8.6 HEAD 200, GET 304, GET 205 (with >6 MiB Content-Length, 0 body bytes)
  //    MUST succeed cleanly, and HTTP 101 Switching Protocols MUST fail promptly instead of hanging.
  const { fetchSafeHttp, readResponseTextWithCap, MAX_FETCH_RESPONSE_BYTES } = await import(
    "../src/transport/safe-fetch.js"
  );
  const metaServer = createServer((req, res) => {
    const bigLen = String(MAX_FETCH_RESPONSE_BYTES + 1);
    if (req.url === "/upgrade-101") {
      req.socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nContent-Length: ${bigLen}\r\n\r\n`
      );
      req.socket.end();
      return;
    }
    if (req.url === "/reset-205") {
      req.socket.write(
        `HTTP/1.1 205 Reset Content\r\nContent-Length: ${bigLen}\r\nConnection: close\r\n\r\n`
      );
      req.socket.end();
      return;
    }
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-type": "text/html", "content-length": bigLen });
      res.end();
      return;
    }
    res.writeHead(304, { "content-type": "text/html", "content-length": bigLen });
    res.end();
  });
  await new Promise((resolveListen) => metaServer.listen(0, "127.0.0.1", resolveListen));
  const metaPort = metaServer.address().port;
  try {
    const headRes = await fetchSafeHttp(`http://127.0.0.1:${metaPort}/big-page`, {
      method: "HEAD",
      allowLoopback: true
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-length"), String(MAX_FETCH_RESPONSE_BYTES + 1));
    assert.equal(await readResponseTextWithCap(headRes), "");

    const notModRes = await fetchSafeHttp(`http://127.0.0.1:${metaPort}/big-page`, {
      method: "GET",
      allowLoopback: true
    });
    assert.equal(notModRes.status, 304);
    assert.equal(notModRes.headers.get("content-length"), String(MAX_FETCH_RESPONSE_BYTES + 1));
    assert.equal(await readResponseTextWithCap(notModRes), "");

    const resetRes = await fetchSafeHttp(`http://127.0.0.1:${metaPort}/reset-205`, {
      method: "GET",
      allowLoopback: true
    });
    assert.equal(resetRes.status, 205);
    assert.equal(resetRes.headers.get("content-length"), String(MAX_FETCH_RESPONSE_BYTES + 1));
    assert.equal(await readResponseTextWithCap(resetRes), "");

    await assert.rejects(
      () =>
        fetchSafeHttp(`http://127.0.0.1:${metaPort}/upgrade-101`, {
          method: "GET",
          allowLoopback: true,
          signal: AbortSignal.timeout(2000)
        }),
      /Unsupported HTTP 101 protocol upgrade/i
    );
  } finally {
    await new Promise((resolveClose) => metaServer.close(resolveClose));
  }
});
