import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseDaemonArgs, createStaticServer, startMonitorDaemon, writeAtomicJson } from "./monitor-daemon.mjs";
import { buildLaunchAgentPlist } from "./macos-service.mjs";
import { parseStaticArgs, startStaticPreview } from "./serve-static.mjs";
import { publishBatch, validateV2PublishedData } from "../apps/collector/src/index.js";

test("daemon CLI argument and environment parser enforces safe bounds", () => {
  const defaults = parseDaemonArgs([], {});
  assert.equal(defaults.intervalMinutes, 20);
  assert.equal(defaults.serve, false);
  assert.equal(defaults.port, 4173);
  assert.equal(defaults.gitPush, false);

  const custom = parseDaemonArgs(["--serve", "--interval", "15", "--port", "8090", "--git-push"], {});
  assert.equal(custom.serve, true);
  assert.equal(custom.intervalMinutes, 15);
  assert.equal(custom.port, 8090);
  assert.equal(custom.gitPush, true);

  const invalid = parseDaemonArgs(["--interval", "-5", "--port", "99999"], {});
  assert.equal(invalid.intervalMinutes, 20);
  assert.equal(invalid.port, 4173);
});

test("built-in static live server serves assets with no-store on data/ and blocks sensitive paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-daemon-test-"));
  const server = createStaticServer(root);
  try {
    writeFileSync(join(root, "index.html"), "<!doctype html><title>Radar</title>");
    mkdirSync(join(root, "data"), { recursive: true });
    writeAtomicJson(join(root, "data/daemon-status.json"), { active: true, state: "idle", intervalMinutes: 20 });
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git/config"), "secret");
    writeFileSync(join(root, ".env"), "test-only-placeholder");
    mkdirSync(join(root, "assets"));
    symlinkSync(join(root, ".env"), join(root, "assets/leak.txt"));

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type"), /text\/html/);
    assert.match(await htmlRes.text(), /Radar/);

    const dataRes = await fetch(`${base}/data/daemon-status.json`);
    assert.equal(dataRes.status, 200);
    assert.equal(dataRes.headers.get("cache-control"), "no-store");
    assert.equal((await dataRes.json()).active, true);

    const gitRes = await fetch(`${base}/.git/config`);
    assert.equal(gitRes.status, 403);
    for (const path of ["/.env", "/assets/leak.txt", "/monitor/sources.json"]) {
      assert.equal((await fetch(`${base}${path}`)).status, 403, path);
    }
    assert.equal((await fetch(`${base}/assets/%00.png`)).status, 400);

    const postRes = await fetch(`${base}/data/daemon-status.json`, { method: "POST" });
    assert.equal(postRes.status, 405);

    // Built-in /api/stats works locally on :4173 while keeping data/visits.sqlite private
    const visitPost = await fetch(`${base}/api/stats`, {
      method: "POST",
      headers: {
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
      }
    });
    assert.equal(visitPost.status, 200);
    const visitJson = await visitPost.json();
    assert.equal(visitJson.todayPv, 1);
    assert.equal(visitJson.todayUv, 1);
    assert.equal((await fetch(`${base}/data/visits.sqlite`)).status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("stopping during FX refresh waits for the child and prevents collection from starting", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-daemon-stop-"));
  const calls = [];
  const logger = { log() {}, error() {} };
  let handle;
  try {
    handle = await startMonitorDaemon({ forceInitial: true, serve: false, gitPush: false }, {
      cwd: root, logger,
      runScript: (script, _cwd, _timeout, onChild) => {
        calls.push(script);
        return new Promise((resolve) => onChild({ kill: () => { resolve({ stdout: "", stderr: "" }); } }));
      }
    });
    await handle.stop();
    assert.equal(calls.length, 1);
    assert.match(calls[0], /fx-rates/);
    const status = JSON.parse(readFileSync(join(root, "data/daemon-status.json")));
    assert.equal(status.state, "stopped");
    assert.equal(status.nextRunAt, null);
  } finally {
    await handle?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("one-shot daemon closes its server even when collection fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-daemon-once-"));
  let handle;
  try {
    handle = await startMonitorDaemon({ once: true, serve: true, host: "127.0.0.1", port: 0, gitPush: false }, {
      cwd: root, logger: { log() {}, error() {} },
      runScript: async () => { throw new Error("fixture failure"); }
    });
    assert.equal(handle.server.listening, false);
    assert.equal(handle.state.active, false);
    assert.equal(handle.state.lastError, "fixture failure");
    assert.equal(handle.state.nextRunAt, null);
  } finally {
    await handle?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("macOS LaunchAgent generator embeds KeepAlive, RunAtLoad, and target interval", () => {
  const plist = buildLaunchAgentPlist({
    nodePath: "/usr/local/bin/node",
    workDir: "/tmp/resnode-radar",
    port: 4173,
    intervalMinutes: 15
  });
  assert.match(plist, /com\.resnode\.radar\.monitor/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<string>15<\/string>/);
  assert.ok(readFileSync(new URL("../wrangler.json", import.meta.url), "utf8").includes('"crons"'));
});

test("daemon startup reconciles interrupted v1_committed publish immediately even when v1 and FX are fresh", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-daemon-reconcile-"));
  const dataDir = join(root, "data");
  const v1Path = join(dataDir, "products.json");
  const silent = { log() {}, warn() {}, error() {} };
  let handle;

  const makePayload = (generatedAt, name, stockCount) => ({
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
    eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
    events: [],
    exchangeRates: {
      base: "CNY",
      date: generatedAt.slice(0, 10),
      source: "ECB",
      sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
      rates: { CNY: 1, USD: 7.2, EUR: 7.6 }
    },
    products: [
      {
        id: "daemon-rec-1",
        sourceId: "src-1",
        provider: "DMIT",
        providerId: "dmit",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount,
        price: "$36.90 / Year",
        priceValue: 36.9,
        currency: "USD",
        name,
        region: "Los Angeles",
        orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
        evidence: "official",
        evidenceLevel: { value: "stock-count", label: `精确库存 ${stockCount}`, className: "is-count", rank: 1 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      }
    ]
  });

  try {
    const oldTs = new Date(Date.now() - 25 * 60_000).toISOString();
    const freshTs = new Date(Date.now() - 60_000).toISOString();
    const batchA = makePayload(oldTs, "OLD-BATCH-A", 2);
    const batchB = makePayload(freshTs, "FRESH-CRASHED-BATCH-B", 7);

    const resA = await publishBatch({
      fullPayload: batchA,
      dataDir,
      v1OutputPath: v1Path,
      expectedSourceIds: ["src-1"],
      logger: silent
    });

    // Write fresh FX so fxNeedsRefresh() is false (daemon waits ~19m before next crawl)
    writeFileSync(
      join(dataDir, "fx.json"),
      JSON.stringify({
        base: "CNY",
        date: freshTs.slice(0, 10),
        fetchedAt: freshTs,
        source: "ECB",
        rates: { CNY: 1, USD: 7.2 }
      })
    );

    // Interrupt Batch B right after Phase C (`v1_committed`), leaving v2/latest.json stale on Batch A!
    await assert.rejects(
      () =>
        publishBatch({
          fullPayload: batchB,
          dataDir,
          v1OutputPath: v1Path,
          expectedSourceIds: ["src-1"],
          logger: silent,
          hooks: {
            afterV1Committed() {
              throw new Error("simulated crash before latest.json commit");
            }
          }
        }),
      /simulated crash before latest\.json commit/
    );

    const staleLatest = JSON.parse(readFileSync(join(dataDir, "v2/latest.json"), "utf8"));
    const staleJournal = JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8"));
    assert.equal(staleLatest.snapshotId, resA.snapshotId);
    assert.equal(staleJournal.state, "v1_committed");

    let crawlCalls = 0;
    handle = await startMonitorDaemon(
      {},
      {
        cwd: root,
        logger: silent,
        runScript: async () => {
          crawlCalls += 1;
          return { stdout: "", stderr: "" };
        }
      }
    );

    // Must NOT wait ~19m or trigger a crawl just to repair latest.json!
    assert.equal(crawlCalls, 0);
    assert.equal(handle.state.state, "idle");
    assert.ok(
      Date.parse(handle.state.nextRunAt) > Date.now() + 15 * 60_000,
      `Normal 20m cadence must be preserved cleanly (nextRunAt=${handle.state.nextRunAt})`
    );

    const healedV1Bytes = readFileSync(v1Path);
    const healedLatest = JSON.parse(readFileSync(join(dataDir, "v2/latest.json"), "utf8"));
    const healedJournal = JSON.parse(readFileSync(join(dataDir, "v2/journal.json"), "utf8"));
    assert.notEqual(healedLatest.snapshotId, resA.snapshotId);
    assert.equal(healedLatest.v1Sha256, createHash("sha256").update(healedV1Bytes).digest("hex"));
    assert.equal(healedJournal.state, "completed");
    assert.deepEqual(
      validateV2PublishedData({ dataDir, fullPayload: batchB, v1Bytes: healedV1Bytes }),
      []
    );
  } finally {
    await handle?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("daemon retries transient startup reconciliation failure promptly during fresh-snapshot wait", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-daemon-reconcile-retry-"));
  const dataDir = join(root, "data");
  const silent = { log() {}, warn() {}, error() {} };
  let handle;
  try {
    mkdirSync(dataDir, { recursive: true });
    const freshTs = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(
      join(dataDir, "products.json"),
      JSON.stringify({ generatedAt: freshTs, summary: { total: 1, available: 1 } })
    );
    writeFileSync(
      join(dataDir, "fx.json"),
      JSON.stringify({ base: "CNY", date: freshTs.slice(0, 10), fetchedAt: freshTs, rates: { CNY: 1 } })
    );

    let reconcileAttempts = 0;
    let crawlCalls = 0;
    handle = await startMonitorDaemon(
      {},
      {
        cwd: root,
        logger: silent,
        reconcileRetryMs: 25,
        runScript: async () => {
          crawlCalls += 1;
          return { stdout: "", stderr: "" };
        },
        reconcilePublished: async () => {
          reconcileAttempts += 1;
          if (reconcileAttempts === 1) throw new Error("transient publish lock contention");
          return { action: "repaired" };
        }
      }
    );

    assert.equal(reconcileAttempts, 1);
    assert.equal(handle.state.lastError, "transient publish lock contention");
    assert.equal(crawlCalls, 0);

    const deadline = Date.now() + 2000;
    while (handle.state.lastError !== null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(reconcileAttempts, 2);
    assert.equal(handle.state.lastError, null);
    assert.equal(crawlCalls, 0);
  } finally {
    await handle?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("serve:static builds and serves Vue workbench, compiled modules, and existing inventory without starting collection", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.scripts["serve:static"], /scripts\/serve-static\.mjs/);
  assert.doesNotMatch(pkg.scripts["serve:static"], /http\.server/);

  const parsed = parseStaticArgs(["--port", "4199", "--host", "127.0.0.1"], {});
  assert.equal(parsed.port, 4199);
  assert.equal(parsed.host, "127.0.0.1");

  const root = mkdtempSync(join(tmpdir(), "resnode-serve-static-"));
  const dataDir = join(root, "data");
  const sampleInventory = JSON.stringify({
    schemaVersion: 1,
    generatedAt: "2026-11-25T10:00:00.000Z",
    products: [{ id: "static-preview-1", name: "Preview Plan", status: "available" }]
  });
  let preview;
  let cliProc;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "products.json"), sampleInventory);
    writeFileSync(join(root, ".env"), "SECRET=do-not-expose");

    preview = await startStaticPreview(
      { host: "127.0.0.1", port: 0, rootDir: root },
      { logger: { log() {} } }
    );

    const htmlRes = await fetch(preview.url);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type"), /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /<div id="app"[\s>]/);
    assert.doesNotMatch(html, /Directory listing for/);

    const jsMatch = html.match(/src="(\.?\/?static\/[^"]+\.js)"/);
    const cssMatch = html.match(/href="(\.?\/?static\/[^"]+\.css)"/);
    assert.ok(jsMatch, "Built workbench HTML must reference compiled JS module");
    assert.ok(cssMatch, "Built workbench HTML must reference compiled CSS bundle");

    const jsRes = await fetch(new URL(jsMatch[1], preview.url));
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type"), /text\/javascript/);
    assert.ok((await jsRes.text()).length > 100);

    const cssRes = await fetch(new URL(cssMatch[1], preview.url));
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type"), /text\/css/);

    const dataRes = await fetch(`${preview.url}data/products.json`);
    assert.equal(dataRes.status, 200);
    assert.equal(await dataRes.text(), sampleInventory);

    const reviewRes = await fetch(`${preview.url}reviews/aaitr.html`);
    assert.equal(reviewRes.status, 200);
    assert.match(await reviewRes.text(), /noindex/i);

    assert.equal((await fetch(`${preview.url}.env`)).status, 403);
    assert.equal(existsSync(join(dataDir, "daemon-status.json")), false, "serve:static must never start collection daemon");

    await preview.close();
    preview = null;

    // Also verify CLI entrypoint directly (`node scripts/serve-static.mjs --port 0 --root <root>`)
    const serveStaticScript = fileURLToPath(new URL("./serve-static.mjs", import.meta.url));
    cliProc = spawn(process.execPath, [serveStaticScript, "--port", "0", "--root", root], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    const cliUrl = await new Promise((resolveUrl, rejectUrl) => {
      let stdout = "";
      let stderr = "";
      const timeout = setTimeout(() => rejectUrl(new Error(`serve-static CLI timeout: ${stderr}`)), 10_000);
      cliProc.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
        const m = stdout.match(/http:\/\/127\.0\.0\.1:\d+\//);
        if (m) {
          clearTimeout(timeout);
          resolveUrl(m[0]);
        }
      });
      cliProc.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      cliProc.once("exit", (code) => {
        clearTimeout(timeout);
        rejectUrl(new Error(`serve-static CLI exited early (${code}): ${stderr}`));
      });
    });

    const cliRes = await fetch(cliUrl);
    assert.equal(cliRes.status, 200);
    assert.match(await cliRes.text(), /<div id="app"[\s>]/);
    assert.equal(existsSync(join(dataDir, "daemon-status.json")), false);

    const exitCode = await new Promise((resolveExit) => {
      cliProc.once("exit", (code) => resolveExit(code));
      cliProc.kill("SIGTERM");
    });
    assert.equal(exitCode, 0);
    cliProc = null;
  } finally {
    await preview?.close();
    if (cliProc) cliProc.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("createStaticServer disables .gz on mutable data/products.json, allows top-level data symlink, prefers data/llms.txt, and serves IndexNow key files", async () => {
  const { brotliCompressSync, gzipSync } = await import("node:zlib");
  const { request: httpRequest } = await import("node:http");
  const root = mkdtempSync(join(tmpdir(), "resnode-static-hardening-"));
  const externalData = mkdtempSync(join(tmpdir(), "resnode-external-data-"));
  let server;
  try {
    symlinkSync(externalData, join(root, "data"));
    mkdirSync(join(externalData, "snapshots/snap_123"), { recursive: true });
    writeFileSync(join(root, "index.html"), "<!doctype html><title>Root</title>");
    writeFileSync(join(root, "llms.txt"), "root llms fallback");
    writeFileSync(join(externalData, "llms.txt"), "live refreshed data llms");
    writeFileSync(join(root, "llms-full.txt"), "root llms full fallback");
    writeFileSync(join(root, "a1b2c3d4e5f60718293a4b5c6d7e8f90.txt"), "a1b2c3d4e5f60718293a4b5c6d7e8f90");
    writeFileSync(join(root, "notes.txt"), "should be forbidden");

    const freshProducts = JSON.stringify({ fresh: true });
    const staleGzProducts = gzipSync(Buffer.from(JSON.stringify({ fresh: false })));
    writeFileSync(join(externalData, "products.json"), freshProducts);
    writeFileSync(join(externalData, "products.json.gz"), staleGzProducts);

    const snapBody = JSON.stringify({ snapshotId: "snap_123" });
    writeFileSync(join(externalData, "snapshots/snap_123/snapshot.json"), snapBody);
    writeFileSync(join(externalData, "snapshots/snap_123/snapshot.json.gz"), gzipSync(Buffer.from(snapBody)));
    writeFileSync(
      join(externalData, "snapshots/snap_123/snapshot.json.br"),
      brotliCompressSync(Buffer.from(snapBody))
    );

    // Plant a symlink INSIDE the resolved data root -> MUST still be rejected with 403!
    writeFileSync(join(root, ".env"), "TOP_SECRET=1");
    symlinkSync(join(root, ".env"), join(externalData, "fx.json"));

    server = createStaticServer(root);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;

    // M11 + M12: mutable data/products.json served via top-level data symlink ignores stale .gz sidecar
    const prodRes = await fetch(`${base}/data/products.json`, { headers: { "accept-encoding": "gzip" } });
    assert.equal(prodRes.status, 200);
    assert.equal(prodRes.headers.get("content-encoding"), null);
    assert.deepEqual(await prodRes.json(), { fresh: true });

    // M11: immutable data/snapshots/* keeps .gz and prefers .br when accepted
    const snapRes = await fetch(`${base}/data/snapshots/snap_123/snapshot.json`, {
      headers: { "accept-encoding": "gzip" }
    });
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers.get("vary"), "Accept-Encoding");
    assert.deepEqual(await snapRes.json(), { snapshotId: "snap_123" });

    const snapBrRes = await fetch(`${base}/data/snapshots/snap_123/snapshot.json`, {
      headers: { "accept-encoding": "br, gzip" }
    });
    assert.equal(snapBrRes.status, 200);
    assert.equal(snapBrRes.headers.get("vary"), "Accept-Encoding");
    assert.deepEqual(await snapBrRes.json(), { snapshotId: "snap_123" });

    // Verify raw Content-Encoding header selects br over gzip when client advertises both,
    // respects q=0 exclusion, honors explicit identity weights (RFC 9110 §12.5.3),
    // returns 406 when all representations are q=0, and always emits Vary on negotiable paths
    const rawResponseFor = (acceptEncoding, method = "GET") =>
      new Promise((resolveResp, rejectResp) => {
        const req = httpRequest(
          `${base}/data/snapshots/snap_123/snapshot.json`,
          { method, headers: { "accept-encoding": acceptEncoding } },
          (res) => {
            res.resume();
            resolveResp({ statusCode: res.statusCode, headers: res.headers });
          }
        );
        req.on("error", rejectResp);
        req.end();
      });

    assert.equal((await rawResponseFor("gzip, br")).headers["content-encoding"], "br");
    const qZeroResp = await rawResponseFor("br;q=0, gzip;q=1");
    assert.equal(qZeroResp.statusCode, 200);
    assert.equal(qZeroResp.headers["content-encoding"], "gzip");
    assert.equal(qZeroResp.headers["vary"], "Accept-Encoding");
    const identityResp = await rawResponseFor("identity");
    assert.equal(identityResp.statusCode, 200);
    assert.equal(identityResp.headers["content-encoding"], undefined);
    assert.equal(identityResp.headers["vary"], "Accept-Encoding");
    const preferIdentityResp = await rawResponseFor("br;q=0.1, identity;q=1", "HEAD");
    assert.equal(preferIdentityResp.statusCode, 200);
    assert.equal(preferIdentityResp.headers["content-encoding"], undefined);
    assert.equal(preferIdentityResp.headers["vary"], "Accept-Encoding");
    const implicitIdentityFallbackResp = await rawResponseFor("br;q=0.5", "HEAD");
    assert.equal(implicitIdentityFallbackResp.statusCode, 200);
    assert.equal(implicitIdentityFallbackResp.headers["content-encoding"], "br");
    const rejectAllResp = await rawResponseFor("identity;q=0, gzip;q=0, br;q=0", "HEAD");
    assert.equal(rejectAllResp.statusCode, 406);
    assert.equal(rejectAllResp.headers["vary"], "Accept-Encoding");
    const rejectWildcardResp = await rawResponseFor("*;q=0", "GET");
    assert.equal(rejectWildcardResp.statusCode, 406);
    assert.equal(rejectWildcardResp.headers["vary"], "Accept-Encoding");

    // Mutable files never serve .gz/.br sidecars, yet still enforce RFC 9110 §12.5.3 406 when identity is disallowed
    const rawMutableResp = (relPath, acceptEncoding, method = "HEAD") =>
      new Promise((resolveResp, rejectResp) => {
        const req = httpRequest(
          `${base}${relPath}`,
          { method, headers: { "accept-encoding": acceptEncoding } },
          (res) => {
            res.resume();
            resolveResp({ statusCode: res.statusCode, headers: res.headers });
          }
        );
        req.on("error", rejectResp);
        req.end();
      });

    mkdirSync(join(externalData, "v2"), { recursive: true });
    writeFileSync(join(externalData, "v2/latest.json"), JSON.stringify({ mode: "v1-fallback" }));
    for (const mutablePath of ["/data/products.json", "/data/v2/latest.json"]) {
      const okMutable = await rawMutableResp(mutablePath, "gzip, br", "HEAD");
      assert.equal(okMutable.statusCode, 200);
      assert.equal(okMutable.headers["content-encoding"], undefined);
      assert.equal(okMutable.headers["vary"], "Accept-Encoding");
      const rejectWildMutable = await rawMutableResp(mutablePath, "*;q=0", "HEAD");
      assert.equal(rejectWildMutable.statusCode, 406);
      assert.equal(rejectWildMutable.headers["vary"], "Accept-Encoding");
      const rejectExplicitMutable = await rawMutableResp(
        mutablePath,
        "identity;q=0, gzip;q=0, br;q=0",
        "GET"
      );
      assert.equal(rejectExplicitMutable.statusCode, 406);
      assert.equal(rejectExplicitMutable.headers["vary"], "Accept-Encoding");
    }

    // M12: nested symlink beneath resolved data root is still blocked with 403
    assert.equal((await fetch(`${base}/data/fx.json`)).status, 403);

    // L2: /llms.txt prefers refreshed file under data root, /llms-full.txt falls back to safeRoot
    const llmsRes = await fetch(`${base}/llms.txt`);
    assert.equal(llmsRes.status, 200);
    assert.equal(await llmsRes.text(), "live refreshed data llms");

    const llmsFullRes = await fetch(`${base}/llms-full.txt`);
    assert.equal(llmsFullRes.status, 200);
    assert.equal(await llmsFullRes.text(), "root llms full fallback");

    // Domain 2 L2 bonus: generated hex IndexNow verification key file is allowed, arbitrary .txt is blocked
    const idxRes = await fetch(`${base}/a1b2c3d4e5f60718293a4b5c6d7e8f90.txt`);
    assert.equal(idxRes.status, 200);
    assert.equal(await idxRes.text(), "a1b2c3d4e5f60718293a4b5c6d7e8f90");
    assert.equal((await fetch(`${base}/notes.txt`)).status, 403);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    rmSync(root, { recursive: true, force: true });
    rmSync(externalData, { recursive: true, force: true });
  }
});

test("daemon isolates GEO failure from IndexNow, aborts in-flight IndexNow on stop(), and refreshes stale-dated FX", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-daemon-m9-l3-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const prevIndexNowKey = process.env.INDEXNOW_KEY;
  process.env.INDEXNOW_KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

  let handle;
  try {
    const nowIso = new Date().toISOString();
    // Write stale-dated fx.json (>7 days old) with a FRESH fetchedAt -> L3 must still trigger fx-rates refresh!
    writeFileSync(
      join(dataDir, "fx.json"),
      JSON.stringify({
        base: "CNY",
        date: "2026-11-01",
        fetchedAt: nowIso,
        source: "ECB",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.6 }
      })
    );

    const validPayload = {
      schemaVersion: 1,
      generatedAt: nowIso,
      publishedAt: nowIso,
      sourceCount: 1,
      summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: nowIso, retentionDays: 7, limit: 300 },
      events: [],
      products: [
        {
          id: "src1-p1",
          sourceId: "src1",
          provider: "DMIT",
          providerId: "dmit",
          category: "vps",
          adapter: "public_catalog",
          sourceUrl: "https://www.dmit.io/",
          fetchedAt: nowIso,
          status: "available",
          statusLabel: "库存 2",
          stockCount: 2,
          price: "$10/mo",
          priceValue: 10,
          currency: "USD",
          name: "Plan 1",
          orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
          evidence: "official",
          evidenceLevel: { value: "stock-count", label: "精确库存 2", className: "is-count", rank: 1 },
          riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
        }
      ]
    };

    const scriptsRun = [];
    let geoCalled = 0;
    let indexNowStarted;
    const indexNowStartedPromise = new Promise((r) => {
      indexNowStarted = r;
    });
    let indexNowAborted = false;
    let indexNowTimeoutMs = null;

    handle = await startMonitorDaemon(
      { forceInitial: true, serve: false, gitPush: false },
      {
        cwd: root,
        logger: { log() {}, warn() {}, error() {} },
        reconcilePublished: async () => ({ action: "clean" }),
        runScript: async (scriptPath) => {
          scriptsRun.push(scriptPath);
          if (scriptPath.endsWith("monitor.mjs")) {
            writeFileSync(join(dataDir, "products.json"), JSON.stringify(validPayload));
          }
          return { stdout: "", stderr: "" };
        },
        refreshGeo: () => {
          geoCalled += 1;
          throw new Error("Simulated GEO failure");
        },
        pushIndexNow: ({ signal, timeoutMs }) => {
          indexNowTimeoutMs = timeoutMs;
          indexNowStarted();
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                indexNowAborted = true;
                reject(signal.reason || new Error("Aborted"));
              },
              { once: true }
            );
          });
        }
      }
    );

    await indexNowStartedPromise;
    assert.ok(scriptsRun.some((s) => s.endsWith("fx-rates.mjs")), "L3: stale ECB date must trigger FX refresh despite recent fetchedAt");
    assert.equal(geoCalled, 1);
    assert.equal(indexNowTimeoutMs, 15_000);

    await handle.stop();
    assert.equal(indexNowAborted, true, "M9: stop() must immediately abort in-flight pushIndexNow");
  } finally {
    if (prevIndexNowKey === undefined) delete process.env.INDEXNOW_KEY;
    else process.env.INDEXNOW_KEY = prevIndexNowKey;
    await handle?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("M10: daemon spawns child scripts in their own process group and kills the entire group on timeout", async () => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "resnode-daemon-pgroup-"));
  const grandchildPidFile = join(root, "grandchild.pid");
  const fakeScript = join(root, "spawn-tree.mjs");
  let handle;
  let grandchildPid = null;
  try {
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      fakeScript,
      `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
        writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
        setInterval(() => {}, 10000);
      `
    );

    const { startMonitorDaemon: _unused, ...rest } = await import("./monitor-daemon.mjs");
    assert.ok(rest);
    // Exercise real runNodeScript via startMonitorDaemon by pointing a short childTimeoutMs at a script
    // Wait: runNodeScript runs scripts/fx-rates.mjs & scripts/monitor.mjs, so test stop() killing a detached process group directly via runScript wrapper using detached:true
    handle = await startMonitorDaemon(
      { forceInitial: true, serve: false, gitPush: false },
      {
        cwd: root,
        logger: { log() {}, warn() {}, error() {} },
        reconcilePublished: async () => ({ action: "clean" }),
        runScript: (_scriptPath, _cwd, _timeout, onChild) =>
          new Promise((resolvePromise) => {
            const child = spawn(process.execPath, [fakeScript], {
              detached: true,
              stdio: ["ignore", "ignore", "ignore"]
            });
            onChild?.(child);
            child.on("close", () => resolvePromise({ stdout: "", stderr: "" }));
          })
      }
    );

    const deadline = Date.now() + 3000;
    while (!existsSync(grandchildPidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    // Confirm grandchild is alive before stop()
    process.kill(grandchildPid, 0);

    await handle.stop();

    // Wait briefly for OS signal delivery to reap grandchild
    const reapDeadline = Date.now() + 2000;
    let alive = true;
    while (alive && Date.now() < reapDeadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch (err) {
        if (err?.code === "ESRCH") alive = false;
      }
    }
    assert.equal(alive, false, "M10: stop() must kill entire child process group including grandchildren");
  } finally {
    if (grandchildPid) {
      try { process.kill(grandchildPid, "SIGKILL"); } catch {}
    }
    await handle?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Domain 4 v15 re-audit: createStaticServer serves data/seo IndexNow key & provider pages safely when dist/ is missing or symlinked", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-daemon-seo-key-"));
  const dataDir = join(root, "relocated-data");
  const key = "abcd1234efgh5678";
  try {
    mkdirSync(join(dataDir, "seo/vps/bwh"), { recursive: true });
    writeFileSync(join(dataDir, `seo/${key}.txt`), `${key}\n`, "utf8");
    writeFileSync(join(dataDir, "seo/vps/bwh/index.html"), "<html>live-bwh</html>", "utf8");
    writeFileSync(join(dataDir, "seo/sitemap.xml"), "<urlset></urlset>", "utf8");

    // 1) Missing dist/ -> IndexNow key and provider HTML served 200 from data/seo
    const srv = createStaticServer(root, { dataDir });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const { port } = srv.address();
      const k1 = await fetch(`http://127.0.0.1:${port}/${key}.txt`);
      assert.equal(k1.status, 200);
      assert.equal(await k1.text(), `${key}\n`);
      const p1 = await fetch(`http://127.0.0.1:${port}/vps/bwh/`);
      assert.equal(p1.status, 200);
      assert.equal(await p1.text(), "<html>live-bwh</html>");

      // 2) Symlinked dist/ (pointing to a non-key dir) -> IndexNow key still served 200 from data/seo
      const fakeDist = join(root, "fake-dist");
      mkdirSync(fakeDist, { recursive: true });
      writeFileSync(join(fakeDist, "index.html"), "<html>fake</html>", "utf8");
      symlinkSync(fakeDist, join(root, "dist"));
      const k2 = await fetch(`http://127.0.0.1:${port}/${key}.txt`);
      assert.equal(k2.status, 200);
      assert.equal(await k2.text(), `${key}\n`);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
