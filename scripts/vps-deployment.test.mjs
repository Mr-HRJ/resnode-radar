import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";

const execFileAsync = promisify(execFile);
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildVps } from "./build-vps.mjs";
import { validateV2PublishedData } from "../apps/collector/src/validate.js";

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));

test("VPS assets use the production origin, stage immutable Vite chunks, and leave collection data outside the public build", () => {
  const output = mkdtempSync(join(tmpdir(), "resnode-vps-test-"));
  try {
    const first = buildVps(output);
    assert.match(first.revision, /^[a-f0-9]{16}$/);
    for (const file of ["index.html", "reviews/aaitr.html", "reviews/lisahost.html", "sitemap.xml", "robots.txt"]) {
      const body = readFileSync(join(output, file), "utf8");
      assert.match(body, /https:\/\/vpsld\.com\//, file);
      assert.doesNotMatch(body, /majiayu000\.github\.io|haorenjie1997\.workers\.dev/, file);
    }
    for (const file of [".git", ".env", "data", "scripts", "monitor", "deploy", "node_modules"]) {
      assert.equal(existsSync(join(output, file)), false, file);
      assert.equal(existsSync(join(output, "static", first.revision, file)), false, file);
    }
    for (const page of ["index.html", "reviews/aaitr.html", "reviews/lisahost.html"]) {
      const html = readFileSync(join(output, page), "utf8");
      const references = [...html.matchAll(/(?:src|href)="(\/static\/[^"?#]+)"/g)].map(
        (match) => match[1]
      );
      assert.ok(references.length >= 3, page);
      for (const reference of references) {
        assert.ok(existsSync(join(output, reference)), reference);
      }
    }
    const stagedStatic = join(output, "static", first.revision, "static");
    const jsBundles = readdirSync(stagedStatic).filter((n) => n.endsWith(".js"));
    assert.ok(jsBundles.length >= 2, "Vite JS chunks staged inside immutable revision directory");
    assert.ok(existsSync(join(output, "static", first.revision, "favicon.svg")));

    const second = buildVps(output, "https://radar.example/");
    assert.equal(second.revision, first.revision, "origin changes do not invalidate unchanged assets");
    assert.match(readFileSync(join(output, "index.html"), "utf8"), /https:\/\/radar\.example\//);
    assert.throws(() => buildVps(output, "http://radar.example/"), /HTTPS origin/);

    const nginxHttps = readFileSync(new URL("../deploy/vps/nginx-https.conf", import.meta.url), "utf8");
    assert.match(nginxHttps, /gzip_static on;/);
    assert.match(
      nginxHttps,
      /location = \/data\/products\.json\s*\{[^}]*gzip_static off;[^}]*\}/s,
      "Mutable /data/products.json must disable gzip_static so rollback never serves stale v2 .gz"
    );
    assert.match(nginxHttps, /location = \/api\/v1\/pulse\b/);
    assert.match(nginxHttps, /location = \/api\/v1\/stats\b/);
    assert.match(nginxHttps, /location = \/api\/stats\b/);
    assert.match(nginxHttps, /location = \/data\/v2\/latest\.json\b/);
    assert.match(nginxHttps, /location \/data\/snapshots\/\s*\{/);
    assert.doesNotMatch(nginxHttps, /location \^~ \/data\/(?:snapshots|community)\//);
    assert.match(nginxHttps, /proxy_pass http:\/\/127\.0\.0\.1:18920;/);
    const statsService = readFileSync(new URL("../deploy/vps/resnode-radar-stats.service", import.meta.url), "utf8");
    assert.match(statsService, /scripts\/visit-stats-server\.mjs/);
    assert.doesNotMatch(statsService, /STATS_BOOST/);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("cutover.sh and rollback.sh replace real checkout data/ directory with shared symlink and honor MONITOR_DATA_DIR from any caller cwd", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "resnode-cutover-rb-"));
  try {
    const sharedData = join(sandbox, "var-lib/data");
    const sharedStatic = join(sandbox, "var-lib/static");
    const currentLink = join(sandbox, "opt/current");
    const v2Release = join(sandbox, "opt/releases/v2-new");
    const v1Release = join(sandbox, "opt/releases/v1-prev");
    const unrelatedCwd = join(sandbox, "caller-cwd");
    const mockBin = join(sandbox, "mock-bin");
    const opsLog = join(sandbox, "ops.log");

    mkdirSync(sharedData, { recursive: true });
    mkdirSync(sharedStatic, { recursive: true });
    mkdirSync(unrelatedCwd, { recursive: true });
    mkdirSync(mockBin, { recursive: true });
    chmodSync(unrelatedCwd, 0o555); // Read-only caller cwd proves scripts never write to caller cwd!

    // Mock systemctl and nginx
    const mockSystemctl = join(mockBin, "systemctl");
    writeFileSync(
      mockSystemctl,
      `#!/usr/bin/env bash\necho "systemctl $*" >> "${opsLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; fi\n`,
      { mode: 0o755 }
    );
    const mockNginx = join(mockBin, "nginx");
    writeFileSync(
      mockNginx,
      `#!/usr/bin/env bash\necho "nginx $*" >> "${opsLog}"\n`,
      { mode: 0o755 }
    );
    // Mock sudo -u resnode-radar <cmd...> so default production RUN_AS_USER=resnode-radar branch is verified too!
    const mockSudo = join(mockBin, "sudo");
    writeFileSync(
      mockSudo,
      `#!/usr/bin/env bash\nif [[ "$1" == "-u" ]]; then shift 2; fi\nexec "$@"\n`,
      { mode: 0o755 }
    );

    const makeSamplePayload = (markerName, generatedAt) => ({
      schemaVersion: 1,
      generatedAt,
      publishedAt: generatedAt,
      sourceCount: 1,
      summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
      events: [],
      exchangeRates: {
        base: "CNY",
        date: "2026-11-25",
        source: "ECB",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.6 }
      },
      products: [
        {
          id: "cutover-test-1",
          sourceId: "src-1",
          provider: "DMIT",
          providerId: "dmit",
          category: "vps",
          adapter: "public_catalog",
          sourceUrl: "https://www.dmit.io/",
          fetchedAt: generatedAt,
          status: "available",
          statusLabel: "有货",
          stockCount: 3,
          price: "$36.90 / Year",
          priceValue: 36.9,
          currency: "USD",
          name: markerName,
          region: "Los Angeles",
          orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
          evidence: "official",
          evidenceLevel: { value: "stock-count", label: "精确库存 3", className: "is-count", rank: 1 },
          riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
        }
      ]
    });

    // Persistent shared data holds the live production snapshot
    writeFileSync(
      join(sharedData, "products.json"),
      `${JSON.stringify(makeSamplePayload("PERSISTENT-SHARED-LIVE-SKU", "2026-11-25T10:00:00.000Z"))}\n`
    );

    // Populate v2Release like a real git checkout (including a real non-symlink data/ directory!)
    for (const rel of ["package.json", "scripts", "apps", "packages", "deploy"]) {
      cpSync(join(repoRoot, rel), join(v2Release, rel), {
        recursive: true,
        filter: (src) => !src.includes("node_modules") && !src.includes("/dist")
      });
    }
    symlinkSync(join(repoRoot, "node_modules"), join(v2Release, "node_modules"));
    mkdirSync(join(v2Release, "data"), { recursive: true });
    writeFileSync(
      join(v2Release, "data/products.json"),
      `${JSON.stringify(makeSamplePayload("STALE-CHECKOUT-BUNDLE-SKU", "2026-11-20T00:00:00.000Z"))}\n`
    );
    writeFileSync(join(v2Release, "data/fx.json"), `{"base":"CNY","date":"2026-11-20","rates":{"USD":7.1}}\n`);
    buildVps(join(v2Release, "dist"));

    // Populate v1Release with real bc4488d v1 entrypoint (when git history present) or offline v1 entrypoint that ignores --v1-fallback and rewrites products.json if ever executed!
    mkdirSync(join(v1Release, "data"), { recursive: true });
    mkdirSync(join(v1Release, "dist"), { recursive: true });
    writeFileSync(join(v1Release, "data/products.json"), "{}\n");
    writeFileSync(join(v1Release, "dist/index.html"), "<!doctype html><title>v1 dist</title>\n");
    let populatedFromGit = false;
    try {
      execFileSync(
        "sh",
        [
          "-c",
          `git -C "${repoRoot}" archive bc4488d package.json index.html providers.js pricing.js saved.js scripts | tar -x -C "${v1Release}"`
        ],
        { stdio: "pipe" }
      );
      symlinkSync(join(repoRoot, "node_modules"), join(v1Release, "node_modules"));
      populatedFromGit = existsSync(join(v1Release, "scripts/monitor.mjs"));
    } catch {
      populatedFromGit = false;
    }
    if (!populatedFromGit) {
      mkdirSync(join(v1Release, "scripts"), { recursive: true });
      writeFileSync(join(v1Release, "index.html"), "<!doctype html><title>v1</title>\n");
      writeFileSync(join(v1Release, "scripts/monitor-daemon.mjs"), "export {};\n");
      writeFileSync(join(v1Release, "scripts/visit-stats-server.mjs"), "export {};\n");
      writeFileSync(
        join(v1Release, "scripts/monitor.mjs"),
        `import { writeFileSync } from "node:fs";\nwriteFileSync("data/products.json", '{"corruptedByV1Crawl":true}\\n");\nprocess.exit(1);\n`
      );
    }
    const offlineSourcesPath = join(sandbox, "offline-sources.json");
    writeFileSync(
      offlineSourcesPath,
      JSON.stringify([
        {
          id: "offline-probe",
          provider: "Offline",
          category: "vps",
          adapter: "whmcs_group",
          url: "http://127.0.0.1:1/cart.php?gid=1"
        }
      ])
    );

    const baseEnv = {
      ...process.env,
      PATH: `${mockBin}:${process.env.PATH || "/usr/bin:/bin"}`,
      NODE_BIN: process.execPath,
      SHARED_DATA: sharedData,
      SHARED_STATIC: sharedStatic,
      CURRENT_LINK: currentLink,
      SYSTEMCTL_BIN: mockSystemctl,
      NGINX_BIN: mockNginx,
      STATS_HEALTH_URL: ""
    };

    // 1) Run cutover.sh from unrelated read-only cwd
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: unrelatedCwd,
      env: baseEnv
    });

    const cutoverOps = readFileSync(opsLog, "utf8").trim().split("\n");
    assert.deepEqual(cutoverOps, [
      "nginx -t",
      "systemctl stop resnode-radar",
      "systemctl show -p ActiveState --value resnode-radar",
      "systemctl restart resnode-radar-stats",
      "systemctl start resnode-radar",
      "systemctl is-active --quiet resnode-radar-stats",
      "systemctl is-active --quiet resnode-radar",
      "nginx -t",
      "systemctl reload nginx"
    ]);

    assert.equal(lstatSync(join(v2Release, "data")).isSymbolicLink(), true, "v2Release/data must be replaced with a symlink");
    assert.equal(realpathSync(join(v2Release, "data")), realpathSync(sharedData));
    assert.equal(existsSync(join(sharedData, "data")), false, "Must NEVER create nested sharedData/data symlink");
    assert.equal(existsSync(join(unrelatedCwd, "data")), false, "Must never write to caller cwd");
    assert.equal(realpathSync(currentLink), realpathSync(v2Release));

    const seededPointer = JSON.parse(readFileSync(join(sharedData, "v2/latest.json"), "utf8"));
    assert.equal(seededPointer.mode, "v2");
    assert.equal(seededPointer.generatedAt, "2026-11-25T10:00:00.000Z", "Must seed from persistent sharedData, not stale bundle");
    const seededSnap = JSON.parse(readFileSync(join(sharedData, seededPointer.snapshotPath.replace(/^data\//, "")), "utf8"));
    assert.equal(seededSnap.products[0].name, "PERSISTENT-SHARED-LIVE-SKU");

    // 2) Preflight failure in rollback.sh (missing shared data) MUST fail BEFORE stopping resnode-radar
    writeFileSync(opsLog, "");
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/rollback.sh"), v1Release], {
        cwd: unrelatedCwd,
        env: { ...baseEnv, SHARED_DATA: join(sandbox, "nonexistent-shared-data") },
        stdio: "pipe"
      });
    });
    assert.equal(readFileSync(opsLog, "utf8"), "", "Failed preflight must not stop resnode-radar");

    // 3) Simulate rollback failing at final `reload nginx`: MUST cleanly roll back BOTH `current` AND `v2/latest.json` to v2,
    //    then retry v2Release/deploy/vps/rollback.sh cleanly AND verify an idempotent second retry while `current` ALREADY points
    //    to v1Release NEVER invokes v1Release/scripts/monitor.mjs or touches products.json!
    const productsBeforeRollback = readFileSync(join(sharedData, "products.json"), "utf8");
    const reloadFailOnceSystemctl = join(mockBin, "systemctl-fail-reload-once");
    const reloadFailMarker = join(sandbox, "reload-failed-once");
    writeFileSync(
      reloadFailOnceSystemctl,
      `#!/usr/bin/env bash\necho "systemctl $*" >> "${opsLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\nif [[ "$1" == "reload" && "$2" == "nginx" && ! -f "${reloadFailMarker}" ]]; then\n  touch "${reloadFailMarker}"\n  exit 1\nfi\n`,
      { mode: 0o755 }
    );

    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
        cwd: unrelatedCwd,
        env: {
          ...baseEnv,
          SYSTEMCTL_BIN: reloadFailOnceSystemctl,
          MONITOR_SOURCES: offlineSourcesPath
        },
        stdio: "pipe"
      });
    });
    // Failed final `reload nginx` MUST atomically revert BOTH `current` AND `v2/latest.json` back to v2Release / v2!
    assert.equal(realpathSync(currentLink), realpathSync(v2Release), "Failed final nginx reload must restore current -> v2Release");
    assert.equal(readFileSync(join(sharedData, "products.json"), "utf8"), productsBeforeRollback);
    const pointerAfterReloadFail = JSON.parse(readFileSync(join(sharedData, "v2/latest.json"), "utf8"));
    assert.equal(pointerAfterReloadFail.mode, "v2", "Failed final nginx reload must restore prior v2 pointer");

    // Clean retry succeeds and switches to v1Release + v1-fallback
    writeFileSync(opsLog, "");
    execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
      cwd: unrelatedCwd,
      env: {
        ...baseEnv,
        SYSTEMCTL_BIN: reloadFailOnceSystemctl,
        MONITOR_SOURCES: offlineSourcesPath
      }
    });
    assert.equal(realpathSync(currentLink), realpathSync(v1Release));
    assert.equal(JSON.parse(readFileSync(join(sharedData, "v2/latest.json"), "utf8")).mode, "v1-fallback");

    // Idempotent second retry from v2Release/deploy/vps/rollback.sh while `current` ALREADY points to v1Release (with real v1 scripts/monitor.mjs!)
    writeFileSync(opsLog, "");
    execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
      cwd: unrelatedCwd,
      env: {
        ...baseEnv,
        SYSTEMCTL_BIN: reloadFailOnceSystemctl,
        MONITOR_SOURCES: offlineSourcesPath
      }
    });
    assert.equal(
      readFileSync(join(sharedData, "products.json"), "utf8"),
      productsBeforeRollback,
      "Retried rollback while current already points to v1 must NEVER invoke v1 monitor.mjs or rewrite products.json"
    );

    const rbPointer = JSON.parse(readFileSync(join(sharedData, "v2/latest.json"), "utf8"));
    assert.equal(rbPointer.mode, "v1-fallback");
    assert.equal(realpathSync(currentLink), realpathSync(v1Release));
    assert.equal(lstatSync(join(v1Release, "data")).isSymbolicLink(), true);
    assert.equal(realpathSync(join(v1Release, "data")), realpathSync(sharedData));

    const ops = readFileSync(opsLog, "utf8").trim().split("\n");
    assert.deepEqual(ops, [
      "nginx -t",
      "systemctl stop resnode-radar",
      "systemctl show -p ActiveState --value resnode-radar",
      "systemctl restart resnode-radar-stats",
      "systemctl start resnode-radar",
      "systemctl is-active --quiet resnode-radar-stats",
      "systemctl is-active --quiet resnode-radar",
      "nginx -t",
      "systemctl reload nginx"
    ]);

    // 3b) Empty/unusable rollback release directory AND overlapping SHARED_DATA path MUST fail preflight cleanly!
    const emptyRelease = join(sandbox, "opt/releases/empty-bad");
    mkdirSync(emptyRelease, { recursive: true });
    writeFileSync(opsLog, "");
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), emptyRelease], {
        cwd: unrelatedCwd,
        env: baseEnv,
        stdio: "pipe"
      });
    });
    assert.equal(readFileSync(opsLog, "utf8"), "", "Empty rollback target must fail before stopping services");

    const nestedShared = join(v1Release, "data-nested-inside-release");
    mkdirSync(nestedShared, { recursive: true });
    writeFileSync(join(nestedShared, "products.json"), "{}\n");
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
        cwd: unrelatedCwd,
        env: { ...baseEnv, SHARED_DATA: nestedShared },
        stdio: "pipe"
      });
    });
    assert.equal(existsSync(join(nestedShared, "products.json")), true, "Nested SHARED_DATA must never be deleted");

    // 4) Failing `nginx -t` in BOTH cutover.sh and rollback.sh MUST exit non-zero BEFORE touching current/services and NEVER echo completion!
    const failingNginx = join(mockBin, "nginx-fail");
    writeFileSync(
      failingNginx,
      `#!/usr/bin/env bash\necho "nginx: configuration file test failed" >&2\nexit 1\n`,
      { mode: 0o755 }
    );
    writeFileSync(opsLog, "");

    let cutoverErr = null;
    try {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
        cwd: unrelatedCwd,
        env: { ...baseEnv, NGINX_BIN: failingNginx },
        stdio: "pipe"
      });
    } catch (err) {
      cutoverErr = err;
    }
    assert.ok(cutoverErr && cutoverErr.status !== 0, "cutover.sh must fail non-zero when nginx -t fails");
    assert.doesNotMatch(String(cutoverErr.stdout || ""), /Cutover complete/);
    assert.equal(realpathSync(currentLink), realpathSync(v1Release), "Failed nginx -t in cutover must not switch current");
    assert.equal(readFileSync(opsLog, "utf8"), "", "Failed nginx -t preflight must not restart services");

    let rollbackErr = null;
    try {
      execFileSync("bash", [join(repoRoot, "deploy/vps/rollback.sh"), v2Release], {
        cwd: unrelatedCwd,
        env: { ...baseEnv, NGINX_BIN: failingNginx },
        stdio: "pipe"
      });
    } catch (err) {
      rollbackErr = err;
    }
    assert.ok(rollbackErr && rollbackErr.status !== 0, "rollback.sh must fail non-zero when nginx -t fails");
    assert.doesNotMatch(String(rollbackErr.stdout || ""), /Rollback complete/);
    assert.equal(realpathSync(currentLink), realpathSync(v1Release), "Failed nginx -t in rollback must not switch current");
    assert.equal(readFileSync(opsLog, "utf8"), "", "Failed nginx -t preflight must not stop resnode-radar");
  } finally {
    try {
      chmodSync(join(sandbox, "caller-cwd"), 0o755);
    } catch {
      // ignore
    }
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("cutover.sh stops active legacy collector and child processes before v2 seed, preserves v1/v2 parity, and recovers service on failure", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "resnode-cutover-race-"));
  let legacyPid = null;
  try {
    const sharedData = join(sandbox, "var-lib/data");
    const sharedStatic = join(sandbox, "var-lib/static");
    const currentLink = join(sandbox, "opt/current");
    const v1Release = join(sandbox, "opt/releases/v1-prev");
    const v2Release = join(sandbox, "opt/releases/v2-new");
    const mockBin = join(sandbox, "mock-bin");
    const opsLog = join(sandbox, "ops.log");
    const readyFile = join(sandbox, "legacy.ready");
    const pidFile = join(sandbox, "legacy.pids");

    mkdirSync(sharedData, { recursive: true });
    mkdirSync(sharedStatic, { recursive: true });
    mkdirSync(join(sandbox, "opt"), { recursive: true });
    mkdirSync(join(v1Release, "scripts"), { recursive: true });
    mkdirSync(join(v1Release, "dist"), { recursive: true });
    writeFileSync(join(v1Release, "dist/index.html"), "<!doctype html><title>v1</title>\n");
    writeFileSync(join(v1Release, "scripts/monitor.mjs"), "export {};\n");
    writeFileSync(join(v1Release, "scripts/monitor-daemon.mjs"), "export {};\n");
    writeFileSync(join(v1Release, "scripts/visit-stats-server.mjs"), "export {};\n");
    mkdirSync(mockBin, { recursive: true });

    for (const rel of ["package.json", "scripts", "apps", "packages", "deploy"]) {
      cpSync(join(repoRoot, rel), join(v2Release, rel), {
        recursive: true,
        filter: (src) => !src.includes("node_modules") && !src.includes("/dist")
      });
    }
    symlinkSync(join(repoRoot, "node_modules"), join(v2Release, "node_modules"));
    buildVps(join(v2Release, "dist"));
    symlinkSync(v1Release, currentLink);

    const makePayload = (names, generatedAt) => ({
      schemaVersion: 1,
      generatedAt,
      publishedAt: generatedAt,
      sourceCount: 1,
      summary: { total: names.length, available: names.length, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
      events: [],
      exchangeRates: {
        base: "CNY",
        date: "2026-11-25",
        source: "ECB",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.6 }
      },
      products: names.map((name, idx) => ({
        id: `race-sku-${idx + 1}`,
        sourceId: "src-1",
        provider: "DMIT",
        providerId: "dmit",
        category: "vps",
        adapter: "public_catalog",
        sourceUrl: "https://www.dmit.io/",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "有货",
        stockCount: 3,
        price: "$36.90 / Year",
        priceValue: 36.9,
        currency: "USD",
        name,
        region: "Los Angeles",
        orderUrl: `https://www.dmit.io/cart.php?a=add&pid=${idx + 1}`,
        evidence: "official",
        evidenceLevel: { value: "stock-count", label: "精确库存 3", className: "is-count", rank: 1 },
        riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
      }))
    });

    const initialPayload = makePayload(["INITIAL-LEGACY-SKU"], "2026-11-25T10:00:00.000Z");
    const midflightFinalPayload = makePayload(
      ["INITIAL-LEGACY-SKU", "LEGACY-MIDFLIGHT-FINAL-COMMIT"],
      "2026-11-25T10:15:00.000Z"
    );
    const rogueOverwritePayload = makePayload(
      ["ROGUE-POST-SEED-OVERWRITE"],
      "2026-11-25T10:16:00.000Z"
    );

    writeFileSync(join(sharedData, "products.json"), `${JSON.stringify(initialPayload)}\n`);

    const legacyScript = join(sandbox, "legacy-collector.mjs");
    writeFileSync(
      legacyScript,
      `
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sharedData = ${JSON.stringify(sharedData)};
const pidFile = ${JSON.stringify(pidFile)};
const readyFile = ${JSON.stringify(readyFile)};
const finalPayload = ${JSON.stringify(midflightFinalPayload)};
const roguePayload = ${JSON.stringify(rogueOverwritePayload)};

if (process.argv[2] === "--child") {
  // Unlocked child writer simulating an active legacy scraper process inside the unit control-group
  setInterval(() => {
    const tmp = join(sharedData, "products.json.rogue.tmp");
    writeFileSync(tmp, JSON.stringify(roguePayload) + "\\n");
    renameSync(tmp, join(sharedData, "products.json"));
  }, 60);
  process.on("SIGTERM", () => process.exit(0));
} else {
  const child = spawn(process.execPath, [import.meta.filename, "--child"], { stdio: "ignore" });
  const childExited = new Promise((resolveExit) => child.once("exit", resolveExit));
  writeFileSync(pidFile, JSON.stringify({ parentPid: process.pid, childPid: child.pid }));
  writeFileSync(readyFile, "ready");
  // Simulate slow unlocked graceful flush of an in-flight batch on SIGTERM
  let stopping = false;
  process.on("SIGTERM", async () => {
    if (stopping) return;
    stopping = true;
    child.kill("SIGTERM");
    await Promise.all([
      childExited,
      new Promise((r) => setTimeout(r, 120))
    ]);
    const tmp = join(sharedData, "products.json.legacy.tmp");
    writeFileSync(tmp, JSON.stringify(finalPayload) + "\\n");
    renameSync(tmp, join(sharedData, "products.json"));
    process.exit(0);
  });
  setInterval(() => {}, 1000);
}
`
    );

    const legacyProc = spawn(process.execPath, [legacyScript], {
      detached: true,
      stdio: "ignore"
    });
    legacyPid = legacyProc.pid;
    legacyProc.unref();

    const deadline = Date.now() + 5000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(existsSync(readyFile), true, "Legacy collector process group must be ready before cutover");
    const pids = JSON.parse(readFileSync(pidFile, "utf8"));

    // Stateful systemctl stub mimicking KillMode=control-group: signals -$pgid and reports deactivating until both parent and child exit
    const mockSystemctl = join(mockBin, "systemctl");
    writeFileSync(
      mockSystemctl,
      `#!/usr/bin/env bash
set -euo pipefail
echo "systemctl $*" >> "${opsLog}"
case "$1" in
  stop)
    if [[ -f "${pidFile}" ]]; then
      kill -TERM -- "-${pids.parentPid}" 2>/dev/null || true
    fi
    ;;
  show)
    if kill -0 "${pids.parentPid}" 2>/dev/null || kill -0 "${pids.childPid}" 2>/dev/null; then
      echo "deactivating"
    else
      echo "inactive"
    fi
    ;;
esac
`,
      { mode: 0o755 }
    );
    const mockNginx = join(mockBin, "nginx");
    writeFileSync(mockNginx, `#!/usr/bin/env bash\necho "nginx $*" >> "${opsLog}"\n`, { mode: 0o755 });
    const mockSudo = join(mockBin, "sudo");
    writeFileSync(mockSudo, `#!/usr/bin/env bash\nif [[ "$1" == "-u" ]]; then shift 2; fi\nexec "$@"\n`, { mode: 0o755 });

    const env = {
      ...process.env,
      PATH: `${mockBin}:${process.env.PATH || "/usr/bin:/bin"}`,
      NODE_BIN: process.execPath,
      SHARED_DATA: sharedData,
      SHARED_STATIC: sharedStatic,
      CURRENT_LINK: currentLink,
      SYSTEMCTL_BIN: mockSystemctl,
      NGINX_BIN: mockNginx,
      STATS_HEALTH_URL: ""
    };

    await execFileAsync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env
    });

    // Wait past legacy intervals to prove neither parent nor child survives past stop to corrupt products.json
    await new Promise((r) => setTimeout(r, 200));
    for (const deadPid of [pids.parentPid, pids.childPid]) {
      assert.throws(() => process.kill(deadPid, 0), { code: "ESRCH" });
    }

    const finalV1Bytes = readFileSync(join(sharedData, "products.json"));
    const finalV1 = JSON.parse(finalV1Bytes.toString("utf8"));
    const finalPointer = JSON.parse(readFileSync(join(sharedData, "v2/latest.json"), "utf8"));
    assert.equal(finalV1.products.length, 2);
    assert.equal(finalV1.products[1].name, "LEGACY-MIDFLIGHT-FINAL-COMMIT");
    assert.equal(
      finalPointer.v1Sha256,
      createHash("sha256").update(finalV1Bytes).digest("hex"),
      "Seeded v2 pointer must match the post-stop settled v1 products.json"
    );
    assert.deepEqual(
      validateV2PublishedData({ dataDir: sharedData, fullPayload: finalV1, v1Bytes: finalV1Bytes }),
      []
    );

    const ops = readFileSync(opsLog, "utf8").trim().split("\n");
    const stopIdx = ops.indexOf("systemctl stop resnode-radar");
    const showIdx = ops.indexOf("systemctl show -p ActiveState --value resnode-radar");
    const startIdx = ops.indexOf("systemctl start resnode-radar");
    assert.ok(stopIdx >= 0 && showIdx > stopIdx && startIdx > showIdx, `Unexpected ops sequence: ${ops.join(", ")}`);

    // Failure recovery: if --seed-v2-from-v1 fails after stopping collector, cutover keeps old `current` link and restarts `resnode-radar`
    execFileSync("ln", ["-sfn", v1Release, currentLink]);
    assert.equal(realpathSync(currentLink), realpathSync(v1Release));
    writeFileSync(opsLog, "");
    writeFileSync(join(sharedData, "products.json"), "{corrupt-json\n");

    let failErr = null;
    try {
      await execFileAsync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
        cwd: sandbox,
        env
      });
    } catch (err) {
      failErr = err;
    }
    assert.ok(failErr && failErr.status !== 0, "Corrupt baseline seed must fail cutover cleanly");
    assert.doesNotMatch(String(failErr.stdout || ""), /Cutover complete/);
    assert.equal(realpathSync(currentLink), realpathSync(v1Release), "Failed seed must NOT switch current symlink");
    const recoveryOps = readFileSync(opsLog, "utf8").trim().split("\n");
    assert.ok(
      recoveryOps.includes("systemctl stop resnode-radar") &&
        recoveryOps.at(-1) === "systemctl start resnode-radar",
      `Expected automatic start recovery after failed seed, got: ${recoveryOps.join(", ")}`
    );
  } finally {
    if (legacyPid) {
      try {
        process.kill(-legacyPid, "SIGKILL");
      } catch {
        // already exited
      }
    }
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("v2 cutover -> rollback -> legacy v1 continuous updates serve fresh batches for both gzip and identity requests", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "resnode-rollback-gz-"));
  let httpServer = null;
  try {
    const sharedData = join(sandbox, "var-lib/data");
    const sharedStatic = join(sandbox, "var-lib/static");
    const currentLink = join(sandbox, "opt/current");
    const v1Release = join(sandbox, "opt/releases/v1-prev");
    const v2Release = join(sandbox, "opt/releases/v2-new");
    const mockBin = join(sandbox, "mock-bin");

    mkdirSync(sharedData, { recursive: true });
    mkdirSync(sharedStatic, { recursive: true });
    mkdirSync(join(sandbox, "opt"), { recursive: true });
    mkdirSync(join(v1Release, "scripts"), { recursive: true });
    mkdirSync(join(v1Release, "dist"), { recursive: true });
    writeFileSync(join(v1Release, "dist/index.html"), "<!doctype html><title>v1</title>\n");
    writeFileSync(join(v1Release, "scripts/monitor.mjs"), "export {};\n");
    writeFileSync(join(v1Release, "scripts/monitor-daemon.mjs"), "export {};\n");
    writeFileSync(join(v1Release, "scripts/visit-stats-server.mjs"), "export {};\n");
    mkdirSync(mockBin, { recursive: true });

    for (const rel of ["package.json", "scripts", "apps", "packages", "deploy"]) {
      cpSync(join(repoRoot, rel), join(v2Release, rel), {
        recursive: true,
        filter: (src) => !src.includes("node_modules") && !src.includes("/dist")
      });
    }
    symlinkSync(join(repoRoot, "node_modules"), join(v2Release, "node_modules"));
    buildVps(join(v2Release, "dist"));
    symlinkSync(v1Release, currentLink);

    const makeBatch = (markerName, generatedAt) => ({
      schemaVersion: 1,
      generatedAt,
      publishedAt: generatedAt,
      sourceCount: 1,
      summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: generatedAt, retentionDays: 7, limit: 300 },
      events: [],
      exchangeRates: {
        base: "CNY",
        date: "2026-11-25",
        source: "ECB",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.6 }
      },
      products: [
        {
          id: "rb-gz-sku-1",
          sourceId: "src-1",
          provider: "DMIT",
          providerId: "dmit",
          category: "vps",
          adapter: "public_catalog",
          sourceUrl: "https://www.dmit.io/",
          fetchedAt: generatedAt,
          status: "available",
          statusLabel: "有货",
          stockCount: 5,
          price: "$36.90 / Year",
          priceValue: 36.9,
          currency: "USD",
          name: markerName,
          region: "Los Angeles",
          orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
          evidence: "official",
          evidenceLevel: { value: "stock-count", label: "精确库存 5", className: "is-count", rank: 1 },
          riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
        }
      ]
    });

    const mockSystemctl = join(mockBin, "systemctl");
    writeFileSync(mockSystemctl, `#!/usr/bin/env bash\nif [[ "$1" == "show" ]]; then echo "inactive"; fi\nexit 0\n`, { mode: 0o755 });
    const mockNginx = join(mockBin, "nginx");
    writeFileSync(mockNginx, `#!/usr/bin/env bash\nexit 0\n`, { mode: 0o755 });
    const mockSudo = join(mockBin, "sudo");
    writeFileSync(mockSudo, `#!/usr/bin/env bash\nif [[ "$1" == "-u" ]]; then shift 2; fi\nexec "$@"\n`, { mode: 0o755 });

    const env = {
      ...process.env,
      PATH: `${mockBin}:${process.env.PATH || "/usr/bin:/bin"}`,
      NODE_BIN: process.execPath,
      SHARED_DATA: sharedData,
      SHARED_STATIC: sharedStatic,
      CURRENT_LINK: currentLink,
      SYSTEMCTL_BIN: mockSystemctl,
      NGINX_BIN: mockNginx,
      STATS_HEALTH_URL: ""
    };

    // HTTP server faithfully mirroring Nginx `gzip_static on; gzip on;` behavior for /data/products.json
    httpServer = createServer((req, res) => {
      if (req.url !== "/data/products.json") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const jsonPath = join(sharedData, "products.json");
      const gzPath = `${jsonPath}.gz`;
      const acceptsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
      if (acceptsGzip) {
        const payload = existsSync(gzPath) ? readFileSync(gzPath) : gzipSync(readFileSync(jsonPath));
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "x-gz-source": existsSync(gzPath) ? "static" : "dynamic"
        });
        res.end(payload);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(readFileSync(jsonPath));
    });
    await new Promise((resolveListen) => httpServer.listen(0, "127.0.0.1", resolveListen));
    const { port } = httpServer.address();

    const fetchProducts = (acceptEncoding) =>
      new Promise((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: "/data/products.json",
            headers: { "accept-encoding": acceptEncoding }
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              const raw = Buffer.concat(chunks);
              const decoded =
                res.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
              resolveReq({
                status: res.statusCode,
                gzSource: res.headers["x-gz-source"] || null,
                json: JSON.parse(decoded.toString("utf8"))
              });
            });
          }
        );
        req.on("error", rejectReq);
        req.end();
      });

    // 1) Initial v2 cutover seeds products.json.gz alongside v2 snapshot
    writeFileSync(
      join(sharedData, "products.json"),
      `${JSON.stringify(makeBatch("V2-CUTOVER-BATCH-1", "2026-11-25T10:00:00.000Z"))}\n`
    );
    await execFileAsync("bash", [join(v2Release, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env
    });
    assert.equal(existsSync(join(sharedData, "products.json.gz")), true);
    const v2Gzip = await fetchProducts("gzip");
    const v2Identity = await fetchProducts("identity");
    assert.equal(v2Gzip.gzSource, "static");
    assert.equal(v2Gzip.json.products[0].name, "V2-CUTOVER-BATCH-1");
    assert.equal(v2Identity.json.products[0].name, "V2-CUTOVER-BATCH-1");

    // 2) Rollback to v1 must invalidate products.json.gz before legacy collector resumes
    await execFileAsync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
      cwd: sandbox,
      env
    });
    assert.equal(existsSync(join(sharedData, "products.json.gz")), false);

    // 3) Legacy v1 collector continuously updates ONLY products.json (never .gz) -> both gzip & identity see every new batch!
    for (const [name, ts] of [
      ["V1-LEGACY-UPDATE-BATCH-2", "2026-11-25T10:20:00.000Z"],
      ["V1-LEGACY-UPDATE-BATCH-3", "2026-11-25T10:40:00.000Z"]
    ]) {
      const tmp = join(sharedData, "products.json.v1.tmp");
      writeFileSync(tmp, `${JSON.stringify(makeBatch(name, ts))}\n`);
      execFileSync("mv", ["-f", tmp, join(sharedData, "products.json")]);

      const gzRes = await fetchProducts("gzip");
      const idRes = await fetchProducts("identity");
      assert.equal(gzRes.gzSource, "dynamic");
      assert.equal(gzRes.json.products[0].name, name, `gzip request must return fresh ${name}`);
      assert.equal(idRes.json.products[0].name, name, `identity request must return fresh ${name}`);
    }
  } finally {
    if (httpServer) await new Promise((r) => httpServer.close(r));
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("cutover.sh and rollback.sh enforce systemd/Nginx preflight, v1 /api/stats probe, fail-closed locking, data backup restore, and clean mixed-release recovery", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "resnode-deploy-harden-"));
  try {
    const sharedParent = join(sandbox, "var-lib");
    const sharedData = join(sharedParent, "data");
    const sharedStatic = join(sharedParent, "static");
    const currentLink = join(sandbox, "opt/current");
    const v1Release = join(sandbox, "opt/releases/v1-prev");
    const v2Release = join(sandbox, "opt/releases/v2-new");
    const mockBin = join(sandbox, "mock-bin");
    const opsLog = join(sandbox, "ops.log");

    mkdirSync(sharedData, { recursive: true });
    mkdirSync(sharedStatic, { recursive: true });
    mkdirSync(join(sandbox, "opt"), { recursive: true });
    mkdirSync(mockBin, { recursive: true });

    for (const rel of ["package.json", "scripts", "apps", "packages", "deploy"]) {
      cpSync(join(repoRoot, rel), join(v2Release, rel), {
        recursive: true,
        filter: (src) => !src.includes("node_modules") && !src.includes("/dist")
      });
    }
    symlinkSync(join(repoRoot, "node_modules"), join(v2Release, "node_modules"));
    buildVps(join(v2Release, "dist"));

    mkdirSync(join(v1Release, "scripts"), { recursive: true });
    mkdirSync(join(v1Release, "dist"), { recursive: true });
    writeFileSync(join(v1Release, "dist/index.html"), "<!doctype html><title>v1</title>\n");
    writeFileSync(join(v1Release, "scripts/monitor.mjs"), "export {};\n");
    writeFileSync(join(v1Release, "scripts/monitor-daemon.mjs"), "export {};\n");
    writeFileSync(join(v1Release, "scripts/visit-stats-server.mjs"), "export {};\n");
    symlinkSync(v1Release, currentLink);

    const samplePayload = {
      schemaVersion: 1,
      generatedAt: "2026-11-25T10:00:00.000Z",
      publishedAt: "2026-11-25T10:00:00.000Z",
      sourceCount: 1,
      summary: { total: 1, available: 1, unavailable: 0, unknown: 0, blocked: 0, error: 0 },
      eventTracking: { startedAt: "2026-11-25T10:00:00.000Z", retentionDays: 7, limit: 300 },
      events: [],
      exchangeRates: {
        base: "CNY",
        date: "2026-11-25",
        source: "ECB",
        sourceUrl: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
        rates: { CNY: 1, USD: 7.2, EUR: 7.6 }
      },
      products: [
        {
          id: "harden-sku-1",
          sourceId: "src-1",
          provider: "DMIT",
          providerId: "dmit",
          category: "vps",
          adapter: "public_catalog",
          sourceUrl: "https://www.dmit.io/",
          fetchedAt: "2026-11-25T10:00:00.000Z",
          status: "available",
          statusLabel: "有货",
          stockCount: 2,
          price: "$36.90 / Year",
          priceValue: 36.9,
          currency: "USD",
          name: "LAX Pro",
          region: "Los Angeles",
          orderUrl: "https://www.dmit.io/cart.php?a=add&pid=1",
          evidence: "official",
          evidenceLevel: { value: "stock-count", label: "精确库存 2", className: "is-count", rank: 1 },
          riskTags: [{ value: "no-extra-risk", label: "未见额外风险", severity: "low" }]
        }
      ]
    };
    writeFileSync(join(sharedData, "products.json"), `${JSON.stringify(samplePayload)}\n`);

    const mockNginx = join(mockBin, "nginx");
    writeFileSync(mockNginx, `#!/usr/bin/env bash\necho "nginx $*" >> "${opsLog}"\n`, { mode: 0o755 });
    const mockSudo = join(mockBin, "sudo");
    writeFileSync(mockSudo, `#!/usr/bin/env bash\nif [[ "$1" == "-u" ]]; then shift 2; fi\nexec "$@"\n`, { mode: 0o755 });
    const mockSystemctl = join(mockBin, "systemctl");
    writeFileSync(mockSystemctl, `#!/usr/bin/env bash\necho "systemctl $*" >> "${opsLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; fi\n`, { mode: 0o755 });

    const baseEnv = {
      ...process.env,
      PATH: `${mockBin}:${process.env.PATH || "/usr/bin:/bin"}`,
      NODE_BIN: process.execPath,
      SHARED_DATA: sharedData,
      SHARED_STATIC: sharedStatic,
      CURRENT_LINK: currentLink,
      SYSTEMCTL_BIN: mockSystemctl,
      NGINX_BIN: mockNginx,
      STATS_HEALTH_URL: ""
    };

    // 1) Rollback default readiness probe targets /api/stats unconditionally (not gated on SYSTEMCTL_BIN)
    const rollbackSrc = readFileSync(join(repoRoot, "deploy/vps/rollback.sh"), "utf8");
    assert.match(rollbackSrc, /STATS_HEALTH_URL="\$\{STATS_HEALTH_URL-http:\/\/127\.0\.0\.1:18920\/api\/stats\}"/);
    const cutoverSrc = readFileSync(join(repoRoot, "deploy/vps/cutover.sh"), "utf8");
    assert.match(cutoverSrc, /STATS_HEALTH_URL="\$\{STATS_HEALTH_URL-http:\/\/127\.0\.0\.1:18920\/api\/v1\/pulse\}"/);

    // 2) Preflight rejects releases missing dist/index.html or monitor-daemon.mjs before touching services
    const rootOnlyRelease = join(sandbox, "opt/releases/root-only");
    mkdirSync(join(rootOnlyRelease, "scripts"), { recursive: true });
    writeFileSync(join(rootOnlyRelease, "index.html"), "<!doctype html>\n");
    writeFileSync(join(rootOnlyRelease, "scripts/monitor.mjs"), "export {};\n");
    writeFileSync(join(rootOnlyRelease, "scripts/monitor-daemon.mjs"), "export {};\n");
    writeFileSync(join(rootOnlyRelease, "scripts/visit-stats-server.mjs"), "export {};\n");
    writeFileSync(opsLog, "");
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), rootOnlyRelease], {
        cwd: sandbox,
        env: baseEnv,
        stdio: "pipe"
      });
    });
    assert.equal(readFileSync(opsLog, "utf8"), "", "Root-only index.html without dist/index.html must fail preflight");

    const noDaemonRelease = join(sandbox, "opt/releases/no-daemon");
    mkdirSync(join(noDaemonRelease, "scripts"), { recursive: true });
    mkdirSync(join(noDaemonRelease, "dist"), { recursive: true });
    writeFileSync(join(noDaemonRelease, "dist/index.html"), "<!doctype html>\n");
    writeFileSync(join(noDaemonRelease, "scripts/monitor.mjs"), "export {};\n");
    writeFileSync(join(noDaemonRelease, "scripts/visit-stats-server.mjs"), "export {};\n");
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), noDaemonRelease], {
        cwd: sandbox,
        env: baseEnv,
        stdio: "pipe"
      });
    });
    assert.equal(readFileSync(opsLog, "utf8"), "", "Release missing monitor-daemon.mjs must fail preflight");

    // 3) Readiness failure during cutover (with NO prior latest.json) restores v1 current, deletes new latest.json, and restarts BOTH services
    const failReadySystemctl = join(mockBin, "systemctl-fail-ready");
    writeFileSync(
      failReadySystemctl,
      `#!/usr/bin/env bash\necho "systemctl $*" >> "${opsLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\nif [[ "$1" == "is-active" ]]; then exit 1; fi\n`,
      { mode: 0o755 }
    );
    writeFileSync(opsLog, "");
    assert.equal(existsSync(join(sharedData, "v2/latest.json")), false);
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
        cwd: sandbox,
        env: { ...baseEnv, SYSTEMCTL_BIN: failReadySystemctl },
        stdio: "pipe"
      });
    });
    assert.equal(realpathSync(currentLink), realpathSync(v1Release), "Readiness failure must restore previous current symlink");
    assert.equal(existsSync(join(sharedData, "v2/latest.json")), false, "Readiness failure with no prior pointer must remove newly seeded latest.json");
    const recoveryLines = readFileSync(opsLog, "utf8").trim().split("\n");
    const lastStopIdx = recoveryLines.lastIndexOf("systemctl stop resnode-radar");
    const lastShowIdx = recoveryLines.lastIndexOf("systemctl show -p ActiveState --value resnode-radar");
    assert.ok(
      lastStopIdx > recoveryLines.indexOf("systemctl is-active --quiet resnode-radar-stats") &&
        lastShowIdx > lastStopIdx,
      `Readiness failure recovery must stop & await candidate collector BEFORE restoring latest.json: ${recoveryLines.join(", ")}`
    );
    assert.equal(recoveryLines.at(-2), "systemctl restart resnode-radar-stats");
    assert.equal(recoveryLines.at(-1), "systemctl restart resnode-radar");

    // 4) Failed ln -s during cutover restores real data/ AND preserves an already-valid data symlink on retry!
    const lnFailRelease = join(sandbox, "opt/releases/v2-ln-fail");
    cpSync(v2Release, lnFailRelease, { recursive: true, verbatimSymlinks: true });
    rmSync(join(lnFailRelease, "data"), { recursive: true, force: true });
    mkdirSync(join(lnFailRelease, "data"), { recursive: true });
    writeFileSync(join(lnFailRelease, "data/original-sentinel.txt"), "keep-me\n");
    const failLnDir = join(sandbox, "fail-ln-bin");
    mkdirSync(failLnDir, { recursive: true });
    writeFileSync(
      join(failLnDir, "ln"),
      `#!/usr/bin/env bash\necho "simulated ln failure" >&2\nexit 1\n`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), lnFailRelease], {
        cwd: sandbox,
        env: { ...baseEnv, PATH: `${failLnDir}:${baseEnv.PATH}` },
        stdio: "pipe"
      });
    });
    assert.equal(
      readFileSync(join(lnFailRelease, "data/original-sentinel.txt"), "utf8"),
      "keep-me\n",
      "Failed ln -s must restore original release data/ directory from DATA_BACKUP"
    );

    // Retry against release that ALREADY has a valid symlink to sharedData -> failing ln must NOT remove it!
    rmSync(join(lnFailRelease, "data"), { recursive: true, force: true });
    symlinkSync(sharedData, join(lnFailRelease, "data"));
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), lnFailRelease], {
        cwd: sandbox,
        env: { ...baseEnv, PATH: `${failLnDir}:${baseEnv.PATH}` },
        stdio: "pipe"
      });
    });
    assert.equal(lstatSync(join(lnFailRelease, "data")).isSymbolicLink(), true);
    assert.equal(
      realpathSync(join(lnFailRelease, "data")),
      realpathSync(sharedData),
      "Retrying active release with valid data symlink must NEVER remove data symlink on failure"
    );

    // 5) Fail-closed locking: refuse to run unlocked even if caller sets _RESNODE_DEPLOY_LOCKED=1!
    const noLockBin = join(sandbox, "no-lock-bin");
    mkdirSync(noLockBin, { recursive: true });
    for (const cmd of ["dirname", "basename", "mkdir", "cp", "mv", "rm", "ln", "readlink", "id", "grep", "test", "sleep"]) {
      const target = ["/bin/" + cmd, "/usr/bin/" + cmd].find((p) => existsSync(p));
      if (target) symlinkSync(target, join(noLockBin, cmd));
    }
    symlinkSync(mockSudo, join(noLockBin, "sudo"));
    let lockErr = null;
    try {
      execFileSync("/bin/bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
        cwd: sandbox,
        env: {
          ...baseEnv,
          PATH: noLockBin,
          _RESNODE_DEPLOY_LOCKED: "1"
        },
        stdio: "pipe"
      });
    } catch (err) {
      lockErr = err;
    }
    assert.ok(lockErr && lockErr.status !== 0, "cutover.sh must fail closed even when _RESNODE_DEPLOY_LOCKED=1 is inherited");
    assert.match(String(lockErr.stderr || ""), /requires either flock or python3/i);

    // 6) Fresh cutover succeeds even when SHARED_DATA and its parent directory do not exist yet
    const freshRoot = join(sandbox, "brand-new-root/nested/data");
    const freshCurrent = join(sandbox, "brand-new-opt/current");
    const freshRelease = join(sandbox, "opt/releases/v2-fresh");
    cpSync(v2Release, freshRelease, { recursive: true, verbatimSymlinks: true });
    rmSync(join(freshRelease, "data"), { recursive: true, force: true });
    mkdirSync(join(freshRelease, "data"), { recursive: true });
    writeFileSync(join(freshRelease, "data/products.json"), `${JSON.stringify(samplePayload)}\n`);
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), freshRelease], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: freshRoot, CURRENT_LINK: freshCurrent }
    });
    assert.equal(existsSync(join(freshRoot, "products.json")), true);
    assert.equal(existsSync(join(freshRoot, "v2/latest.json")), true);

    // 7) Symlinked SHARED_DATA resolves to the EXACT SAME lock file between cutover.sh and rollback.sh
    const symlinkShared = join(sandbox, "alt-dir/link-to-shared");
    mkdirSync(join(sandbox, "alt-dir"), { recursive: true });
    symlinkSync(freshRoot, symlinkShared);
    const lockPath = join(realpathSync(join(sandbox, "brand-new-root/nested")), ".data.deploy.lock");
    assert.equal(existsSync(lockPath), true, "Canonical lock file must exist next to canonical SHARED_DATA");
    // Run rollback via symlinkShared -> must NOT create a separate lock under alt-dir!
    execFileSync("bash", [join(freshRelease, "deploy/vps/rollback.sh"), v1Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: symlinkShared, CURRENT_LINK: freshCurrent }
    });
    assert.equal(
      existsSync(join(sandbox, "alt-dir/.link-to-shared.deploy.lock")),
      false,
      "Rollback via symlinked SHARED_DATA must lock canonical target, not symlink parent"
    );

    // 8) Missing-parent path with `..` resolving inside release must be rejected BEFORE creating any dir or lock inside release
    const dotdotOverlap = join(freshRelease, "nonexistent-parent", "..", "nested-overlap", "data");
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), freshRelease], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: dotdotOverlap, CURRENT_LINK: freshCurrent },
        stdio: "pipe"
      });
    });
    assert.equal(
      existsSync(join(freshRelease, "nested-overlap")),
      false,
      "Overlapping missing-parent `..` path must never create directory or lock inside release"
    );

    // 9) Cutover recovery removes seeded products.json.gz even when prior pointer was already v1-fallback
    assert.equal(JSON.parse(readFileSync(join(freshRoot, "v2/latest.json"), "utf8")).mode, "v1-fallback");
    assert.equal(existsSync(join(freshRoot, "products.json.gz")), false);
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), freshRelease], {
        cwd: sandbox,
        env: {
          ...baseEnv,
          SHARED_DATA: freshRoot,
          CURRENT_LINK: freshCurrent,
          SYSTEMCTL_BIN: failReadySystemctl
        },
        stdio: "pipe"
      });
    });
    assert.equal(
      JSON.parse(readFileSync(join(freshRoot, "v2/latest.json"), "utf8")).mode,
      "v1-fallback"
    );
    assert.equal(
      existsSync(join(freshRoot, "products.json.gz")),
      false,
      "Cutover recovery back to v1-fallback must remove seeded products.json.gz"
    );

    // 10) Rollback recovery re-seeds v2 latest.json when candidate v1 updated products.json before readiness failed
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), freshRelease], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: freshRoot, CURRENT_LINK: freshCurrent }
    });
    const updatedProducts = {
      ...samplePayload,
      generatedAt: "2026-11-25T11:00:00.000Z",
      publishedAt: "2026-11-25T11:00:00.000Z",
      products: [
        {
          ...samplePayload.products[0],
          fetchedAt: "2026-11-25T11:00:00.000Z",
          name: "V1-CANDIDATE-UPDATED-SKU",
          stockCount: 7,
          evidenceLevel: { value: "stock-count", label: "精确库存 7", className: "is-count", rank: 1 }
        }
      ]
    };
    const updatedProductsFile = join(sandbox, "v1-candidate-updated-products.json");
    writeFileSync(updatedProductsFile, `${JSON.stringify(updatedProducts)}\n`);
    const v1MutateAndFailSystemctl = join(mockBin, "systemctl-v1-mutate-fail");
    writeFileSync(
      v1MutateAndFailSystemctl,
      `#!/usr/bin/env bash
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  cp "${updatedProductsFile}" "${freshRoot}/products.json"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(freshRelease, "deploy/vps/rollback.sh"), v1Release], {
        cwd: sandbox,
        env: {
          ...baseEnv,
          SHARED_DATA: freshRoot,
          CURRENT_LINK: freshCurrent,
          SYSTEMCTL_BIN: v1MutateAndFailSystemctl
        },
        stdio: "pipe"
      });
    });
    const recoveredPointer = JSON.parse(readFileSync(join(freshRoot, "v2/latest.json"), "utf8"));
    const settledProductsSha = createHash("sha256")
      .update(readFileSync(join(freshRoot, "products.json")))
      .digest("hex");
    assert.equal(recoveredPointer.mode, "v2");
    assert.equal(
      recoveredPointer.v1Sha256,
      settledProductsSha,
      "Rollback recovery must re-seed v2 pointer to match products.json mutated by v1 candidate"
    );

    // 11) Fresh cutover with LITERAL `$release/never-created/../../shared/data` (not path.join!) must NOT create `never-created` inside release,
    //     AND cutover with an EXISTING canonical shared directory must succeed even when the release has NO bundled data/products.json!
    const freshReleaseSub = join(sandbox, "opt/releases/v2-dotdot-out");
    cpSync(v2Release, freshReleaseSub, { recursive: true, verbatimSymlinks: true });
    rmSync(join(freshReleaseSub, "data"), { recursive: true, force: true });
    mkdirSync(join(freshReleaseSub, "data"), { recursive: true });
    writeFileSync(join(freshReleaseSub, "data/products.json"), `${JSON.stringify(samplePayload)}\n`);
    const dotdotOutsideLiteral = `${freshReleaseSub}/never-created/../../../outside-shared-clean/data`;
    const outsideCurrent = join(sandbox, "opt/current-outside");
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), freshReleaseSub], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: dotdotOutsideLiteral, CURRENT_LINK: outsideCurrent }
    });
    assert.equal(
      existsSync(join(freshReleaseSub, "never-created")),
      false,
      "cutover.sh must use canonical path for mkdir and never create never-created inside release"
    );
    assert.equal(existsSync(join(sandbox, "opt/outside-shared-clean/data/products.json")), true);

    // Second release WITHOUT bundled data/products.json targeting the same existing canonical shared dir via literal `never-created/..` traversal
    const freshReleaseNoData = join(sandbox, "opt/releases/v2-no-bundled-data");
    cpSync(v2Release, freshReleaseNoData, { recursive: true, verbatimSymlinks: true });
    rmSync(join(freshReleaseNoData, "data"), { recursive: true, force: true });
    const existingViaNeverCreated = `${freshReleaseNoData}/never-created/../../../outside-shared-clean/data`;
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), freshReleaseNoData], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: existingViaNeverCreated, CURRENT_LINK: outsideCurrent }
    });
    assert.equal(
      existsSync(join(freshReleaseNoData, "never-created")),
      false,
      "cutover.sh must accept existing canonical shared dir via traversal without bundled baseline or creating never-created"
    );

    // 12) Cutover recovery after candidate published a valid newer snapshot must NOT restore stale LATEST_BACKUP!
    const v2PublishedProducts = {
      ...samplePayload,
      generatedAt: "2026-11-25T12:00:00.000Z",
      publishedAt: "2026-11-25T12:00:00.000Z",
      products: [
        {
          ...samplePayload.products[0],
          fetchedAt: "2026-11-25T12:00:00.000Z",
          name: "V2-CANDIDATE-NEW-PUBLISH",
          stockCount: 9,
          evidenceLevel: { value: "stock-count", label: "精确库存 9", className: "is-count", rank: 1 }
        }
      ]
    };
    const v2NewFile = join(sandbox, "v2-candidate-published.json");
    writeFileSync(v2NewFile, `${JSON.stringify(v2PublishedProducts)}\n`);
    const cutoverMutateFailSystemctl = join(mockBin, "systemctl-cutover-mutate-fail");
    writeFileSync(
      cutoverMutateFailSystemctl,
      `#!/usr/bin/env bash
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  cp "${v2NewFile}" "${freshRoot}/products.json"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), freshRelease], {
        cwd: sandbox,
        env: {
          ...baseEnv,
          SHARED_DATA: freshRoot,
          CURRENT_LINK: freshCurrent,
          SYSTEMCTL_BIN: cutoverMutateFailSystemctl
        },
        stdio: "pipe"
      });
    });
    const cutoverRecoveredPtr = JSON.parse(readFileSync(join(freshRoot, "v2/latest.json"), "utf8"));
    const cutoverSettledSha = createHash("sha256")
      .update(readFileSync(join(freshRoot, "products.json")))
      .digest("hex");
    assert.equal(cutoverRecoveredPtr.mode, "v2");
    assert.equal(
      cutoverRecoveredPtr.v1Sha256,
      cutoverSettledSha,
      "Cutover recovery must match settled products.json after candidate publish instead of restoring stale backup"
    );

    // 13) Rollback recovery MUST fail closed (not restart services with v1-fallback) when v2 re-seed fails with EACCES
    const v1MutatedFreshPayload = {
      ...samplePayload,
      generatedAt: "2026-11-25T13:00:00.000Z",
      publishedAt: "2026-11-25T13:00:00.000Z",
      products: [
        {
          ...samplePayload.products[0],
          fetchedAt: "2026-11-25T13:00:00.000Z",
          name: "V1-CANDIDATE-EACCES-RESEED",
          stockCount: 5,
          evidenceLevel: { value: "stock-count", label: "精确库存 5", className: "is-count", rank: 1 }
        }
      ]
    };
    const v1MutatedFreshFile = join(sandbox, "v1-mutated-fresh.json");
    writeFileSync(v1MutatedFreshFile, `${JSON.stringify(v1MutatedFreshPayload)}\n`);
    const roOpsLog = join(sandbox, "ro-recovery-ops.log");
    const roFailSystemctl = join(mockBin, "systemctl-ro-reseed-fail");
    writeFileSync(
      roFailSystemctl,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${roOpsLog}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  cp "${v1MutatedFreshFile}" "${freshRoot}/products.json"
  chmod 0555 "${freshRoot}/snapshots"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    try {
      assert.throws(() => {
        execFileSync("bash", [join(freshRelease, "deploy/vps/rollback.sh"), v1Release], {
          cwd: sandbox,
          env: {
            ...baseEnv,
            SHARED_DATA: freshRoot,
            CURRENT_LINK: freshCurrent,
            SYSTEMCTL_BIN: roFailSystemctl
          },
          stdio: "pipe"
        });
      });
      const roLines = readFileSync(roOpsLog, "utf8").trim().split("\n");
      assert.equal(
        roLines.at(-1),
        "systemctl show -p ActiveState --value resnode-radar",
        `Failed v2 re-seed during rollback recovery must abort WITHOUT restarting services, got: ${roLines.join(", ")}`
      );
    } finally {
      chmodSync(join(freshRoot, "snapshots"), 0o755);
    }

    // 14) Inherited DEPLOY_LOCK_FILE must be ignored: two launches for the same SHARED_DATA ALWAYS share one canonical lock!
    const lockTestData = join(sandbox, "lock-env-test/data");
    mkdirSync(lockTestData, { recursive: true });
    writeFileSync(join(lockTestData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const lockTestCurrent = join(sandbox, "lock-env-test/current");
    const lockTestRelease = join(sandbox, "lock-env-test/rel-v2");
    cpSync(v2Release, lockTestRelease, { recursive: true, verbatimSymlinks: true });
    const lockStartMarker = join(sandbox, "lock-env-first-entered");
    const lockReleaseFlag = join(sandbox, "lock-env-release");
    const lockOrderLog = join(sandbox, "lock-env-order.log");
    const holdSystemctl = join(mockBin, "systemctl-lock-hold");
    writeFileSync(
      holdSystemctl,
      `#!/usr/bin/env bash
if [[ "$1" == "stop" && "$2" == "resnode-radar" ]]; then
  echo "enter:$LOCK_TAG" >> "${lockOrderLog}"
  if [[ "$LOCK_TAG" == "first" ]]; then
    touch "${lockStartMarker}"
    while [[ ! -f "${lockReleaseFlag}" ]]; do sleep 0.05; done
  fi
  echo "leave:$LOCK_TAG" >> "${lockOrderLog}"
fi
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    const p1 = spawn("bash", [join(repoRoot, "deploy/vps/cutover.sh"), lockTestRelease], {
      cwd: sandbox,
      env: {
        ...baseEnv,
        SHARED_DATA: lockTestData,
        CURRENT_LINK: lockTestCurrent,
        SYSTEMCTL_BIN: holdSystemctl,
        LOCK_TAG: "first",
        DEPLOY_LOCK_FILE: join(sandbox, "custom-lock-a.lock")
      },
      stdio: "pipe"
    });
    for (let i = 0; i < 100 && !existsSync(lockStartMarker); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(existsSync(lockStartMarker), true, "First cutover must enter critical section");
    const p2 = spawn("bash", [join(repoRoot, "deploy/vps/cutover.sh"), lockTestRelease], {
      cwd: sandbox,
      env: {
        ...baseEnv,
        SHARED_DATA: lockTestData,
        CURRENT_LINK: lockTestCurrent,
        SYSTEMCTL_BIN: holdSystemctl,
        LOCK_TAG: "second",
        DEPLOY_LOCK_FILE: join(sandbox, "custom-lock-b.lock")
      },
      stdio: "pipe"
    });
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(
      readFileSync(lockOrderLog, "utf8").trim(),
      "enter:first",
      "Second launch with a different inherited DEPLOY_LOCK_FILE must still block on the canonical shared lock"
    );
    writeFileSync(lockReleaseFlag, "go");
    const [rc1, rc2] = await Promise.all([
      new Promise((r) => p1.once("exit", (c) => r(c))),
      new Promise((r) => p2.once("exit", (c) => r(c)))
    ]);
    assert.equal(rc1, 0);
    assert.equal(rc2, 0);
    assert.deepEqual(
      readFileSync(lockOrderLog, "utf8").trim().split("\n"),
      ["enter:first", "leave:first", "enter:second", "leave:second"]
    );
    assert.equal(existsSync(join(sandbox, "custom-lock-a.lock")), false);
    assert.equal(existsSync(join(sandbox, "custom-lock-b.lock")), false);

    // 15) Cancelled deployment (SIGTERM & SIGKILL) must immediately kill child publisher (never publish latest.json post-cancel),
    //     leave zero orphan child holding the deployment lock, and on SIGTERM restore the collector!
    for (const sig of ["SIGTERM", "SIGKILL"]) {
      const cancelData = join(sandbox, `cancel-${sig}/data`);
      mkdirSync(join(cancelData, "v2"), { recursive: true });
      writeFileSync(join(cancelData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
      const origPtr = JSON.stringify({
        schemaVersion: 2,
        mode: "v1-fallback",
        updatedAt: "2026-11-25T09:00:00.000Z",
        fallbackPath: "data/products.json"
      });
      writeFileSync(join(cancelData, "v2/latest.json"), `${origPtr}\n`);
      const cancelRel = join(sandbox, `cancel-${sig}/rel-v2`);
      cpSync(v2Release, cancelRel, { recursive: true, verbatimSymlinks: true });
      const childStartedFile = join(sandbox, `cancel-${sig}/child-started`);
      const childPidFile = join(sandbox, `cancel-${sig}/child.pid`);
      const childFinishedFile = join(sandbox, `cancel-${sig}/child-published`);
      const slowNode = join(mockBin, `node-slow-${sig}`);
      writeFileSync(
        slowNode,
        `#!/usr/bin/env bash
if [[ "$*" == *"--seed-v2-from-v1"* ]]; then
  echo $$ > "${childPidFile}"
  touch "${childStartedFile}"
  sleep 0.6
  echo '{"mode":"v2","stale":"post-cancel-publish"}' > "${cancelData}/v2/latest.json"
  touch "${childFinishedFile}"
  exit 0
fi
exec "${process.execPath}" "$@"
`,
        { mode: 0o755 }
      );
      const cancelSysLog = join(sandbox, `cancel-${sig}/sys.log`);
      const cancelSys = join(mockBin, `sys-cancel-${sig}`);
      writeFileSync(
        cancelSys,
        `#!/usr/bin/env bash
echo "systemctl $*" >> "${cancelSysLog}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
        { mode: 0o755 }
      );
      const child = spawn("bash", [join(repoRoot, "deploy/vps/cutover.sh"), cancelRel], {
        cwd: sandbox,
        env: {
          ...baseEnv,
          SHARED_DATA: cancelData,
          CURRENT_LINK: join(sandbox, `cancel-${sig}/current`),
          NODE_BIN: slowNode,
          SYSTEMCTL_BIN: cancelSys
        },
        stdio: "pipe"
      });
      for (let i = 0; i < 150 && !existsSync(childStartedFile); i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(childStartedFile), true, `Slow publisher must start before ${sig}`);
      const pubPid = Number(readFileSync(childPidFile, "utf8").trim());
      child.kill(sig);
      await new Promise((r) => child.once("exit", r));
      // Wait past the child's 0.6s sleep to prove it was killed and NEVER published post-cancel
      await new Promise((r) => setTimeout(r, 800));
      assert.equal(
        existsSync(childFinishedFile),
        false,
        `Cancelled deployment (${sig}) child must NOT survive and publish latest.json`
      );
      let pubAlive = true;
      try {
        process.kill(pubPid, 0);
      } catch {
        pubAlive = false;
      }
      assert.equal(pubAlive, false, `Cancelled deployment (${sig}) child PID ${pubPid} must be dead`);
      assert.equal(
        readFileSync(join(cancelData, "v2/latest.json"), "utf8").trim(),
        origPtr,
        `Cancelled deployment (${sig}) must not mutate latest.json`
      );
      if (sig === "SIGTERM") {
        const sysLines = readFileSync(cancelSysLog, "utf8").trim().split("\n");
        assert.ok(
          sysLines.includes("systemctl start resnode-radar"),
          `SIGTERM cancel must recover stopped collector, got: ${sysLines.join(", ")}`
        );
      }
      // Verify the canonical deployment lock is NOT stranded by an orphan after cancel
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), cancelRel], {
        cwd: sandbox,
        env: {
          ...baseEnv,
          SHARED_DATA: cancelData,
          CURRENT_LINK: join(sandbox, `cancel-${sig}/current`),
          SYSTEMCTL_BIN: cancelSys
        },
        timeout: 10_000
      });
    }

    // 16) Cutover recovery MUST rebuild a missing snapshot body instead of trusting a dangling snapshotPath,
    //     AND missing backup / read-only current parent MUST abort WITHOUT restarting services!
    const danglingData = join(sandbox, "dangling-snap/data");
    mkdirSync(danglingData, { recursive: true });
    writeFileSync(join(danglingData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const danglingCurrent = join(sandbox, "dangling-snap/current");
    const danglingRel = join(sandbox, "dangling-snap/rel-v2");
    cpSync(v2Release, danglingRel, { recursive: true, verbatimSymlinks: true });
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), danglingRel], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: danglingData, CURRENT_LINK: danglingCurrent }
    });
    const danglingSys = join(mockBin, "sys-dangling-snap");
    writeFileSync(
      danglingSys,
      `#!/usr/bin/env bash
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  cp "${v2NewFile}" "${danglingData}/products.json"
  MONITOR_DATA_DIR="${danglingData}" "${process.execPath}" "${danglingRel}/scripts/monitor.mjs" --seed-v2-from-v1 >/dev/null
  # Delete the published snapshot.json body while keeping latest.json matching v1Sha256!
  rm -f "${danglingData}"/snapshots/*/snapshot.json
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), danglingRel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: danglingData, CURRENT_LINK: danglingCurrent, SYSTEMCTL_BIN: danglingSys },
        stdio: "pipe"
      });
    });
    const rebuiltPtr = JSON.parse(readFileSync(join(danglingData, "v2/latest.json"), "utf8"));
    const rebuiltSnapAbs = join(danglingData, "..", rebuiltPtr.snapshotPath.replace(/^data\//, "data/"));
    assert.equal(
      existsSync(rebuiltSnapAbs),
      true,
      `Cutover recovery must rebuild missing snapshot body at ${rebuiltSnapAbs}`
    );

    // 17) Missing LATEST_BACKUP during recovery MUST abort WITHOUT restarting services!
    const missingBkOps = join(sandbox, "missing-bk.log");
    const missingBkSys = join(mockBin, "sys-missing-bk");
    writeFileSync(
      missingBkSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${missingBkOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  rm -f "${danglingData}"/v2/.latest.pre-*
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(danglingRel, "deploy/vps/rollback.sh"), v1Release], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: danglingData, CURRENT_LINK: danglingCurrent, SYSTEMCTL_BIN: missingBkSys },
        stdio: "pipe"
      });
    });
    const missingBkLines = readFileSync(missingBkOps, "utf8").trim().split("\n");
    assert.equal(
      missingBkLines.at(-1),
      "systemctl show -p ActiveState --value resnode-radar",
      `Missing LATEST_BACKUP during recovery must abort WITHOUT restarting services, got: ${missingBkLines.join(", ")}`
    );

    // 18) Read-only parent of CURRENT_LINK (ln -sfn fails with EACCES) MUST abort WITHOUT restarting services!
    const roLinkDir = join(sandbox, "ro-current-parent");
    mkdirSync(roLinkDir, { recursive: true });
    const roLink = join(roLinkDir, "current");
    const roLinkOps = join(sandbox, "ro-link.log");
    const roLinkSys = join(mockBin, "sys-ro-link");
    // First establish roLink -> danglingRel and v2 pointer cleanly
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), danglingRel], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: danglingData, CURRENT_LINK: roLink }
    });
    writeFileSync(
      roLinkSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${roLinkOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  chmod 0555 "${roLinkDir}"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    try {
      assert.throws(() => {
        execFileSync("bash", [join(danglingRel, "deploy/vps/rollback.sh"), v1Release], {
          cwd: sandbox,
          env: { ...baseEnv, SHARED_DATA: danglingData, CURRENT_LINK: roLink, SYSTEMCTL_BIN: roLinkSys },
          stdio: "pipe"
        });
      });
      const roLinkLines = readFileSync(roLinkOps, "utf8").trim().split("\n");
      assert.equal(
        roLinkLines.at(-1),
        "systemctl show -p ActiveState --value resnode-radar",
        `Failed current symlink restore must abort WITHOUT restarting services, got: ${roLinkLines.join(", ")}`
      );
    } finally {
      chmodSync(roLinkDir, 0o755);
    }

    // 19) Symlinked scripts/ directory must still run monitor.mjs (both --seed-v2-from-v1 and --v1-fallback)!
    const symScriptsRel = join(sandbox, "sym-scripts-rel");
    cpSync(v2Release, symScriptsRel, { recursive: true, verbatimSymlinks: true });
    rmSync(join(symScriptsRel, "scripts"), { recursive: true, force: true });
    symlinkSync(join(v2Release, "scripts"), join(symScriptsRel, "scripts"));
    const symData = join(sandbox, "sym-scripts-data/data");
    mkdirSync(join(symData, "v2"), { recursive: true });
    writeFileSync(join(symData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    writeFileSync(
      join(symData, "v2/latest.json"),
      `${JSON.stringify({ schemaVersion: 2, mode: "v1-fallback", updatedAt: "2026-11-25T09:00:00.000Z", fallbackPath: "data/products.json" })}\n`
    );
    const symCurrent = join(sandbox, "sym-scripts-data/current");
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), symScriptsRel], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: symData, CURRENT_LINK: symCurrent }
    });
    assert.equal(
      JSON.parse(readFileSync(join(symData, "v2/latest.json"), "utf8")).mode,
      "v2",
      "Symlinked scripts/ cutover must actually publish mode=v2 (not silently retain v1-fallback)"
    );
    execFileSync("bash", [join(symScriptsRel, "deploy/vps/rollback.sh"), v1Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: symData, CURRENT_LINK: symCurrent }
    });
    assert.equal(
      JSON.parse(readFileSync(join(symData, "v2/latest.json"), "utf8")).mode,
      "v1-fallback",
      "Symlinked scripts/ rollback must actually publish mode=v1-fallback (not silently retain v2)"
    );

    // 20) Making shared parent 0555 while cutover holds .data.deploy.lock must keep rollback blocked on the SAME lock (never split into data/.deploy.lock)!
    const splitParent = join(sandbox, "ro-parent-lock");
    const splitData = join(splitParent, "data");
    mkdirSync(splitData, { recursive: true });
    writeFileSync(join(splitData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const splitCurrent = join(sandbox, "ro-parent-current");
    const splitEntered = join(sandbox, "ro-parent-entered");
    const splitRelease = join(sandbox, "ro-parent-release");
    const splitOrderLog = join(sandbox, "ro-parent-order.log");
    const splitHoldSys = join(mockBin, "sys-split-hold");
    writeFileSync(
      splitHoldSys,
      `#!/usr/bin/env bash
if [[ "$1" == "stop" && "$2" == "resnode-radar" ]]; then
  echo "enter:$LOCK_TAG" >> "${splitOrderLog}"
  if [[ "$LOCK_TAG" == "cutover" ]]; then
    touch "${splitEntered}"
    while [[ ! -f "${splitRelease}" ]]; do sleep 0.05; done
  fi
  echo "leave:$LOCK_TAG" >> "${splitOrderLog}"
fi
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    const spCut = spawn("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: splitData, CURRENT_LINK: splitCurrent, SYSTEMCTL_BIN: splitHoldSys, LOCK_TAG: "cutover" },
      stdio: "pipe"
    });
    for (let i = 0; i < 100 && !existsSync(splitEntered); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(existsSync(splitEntered), true);
    chmodSync(splitParent, 0o555);
    let spRb;
    try {
      spRb = spawn("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: splitData, CURRENT_LINK: splitCurrent, SYSTEMCTL_BIN: splitHoldSys, LOCK_TAG: "rollback" },
        stdio: "pipe"
      });
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(
        readFileSync(splitOrderLog, "utf8").trim(),
        "enter:cutover",
        "Rollback must still block on parent .data.deploy.lock even after parent becomes 0555"
      );
      assert.equal(existsSync(join(splitData, ".deploy.lock")), false, "Must NEVER create secondary data/.deploy.lock");
    } finally {
      writeFileSync(splitRelease, "go");
      await new Promise((r) => spCut.once("exit", r));
      if (spRb) await new Promise((r) => spRb.once("exit", r));
      chmodSync(splitParent, 0o755);
    }
    assert.deepEqual(
      readFileSync(splitOrderLog, "utf8").trim().split("\n"),
      ["enter:cutover", "leave:cutover", "enter:rollback", "leave:rollback"]
    );

    // 21) Retargeting a SHARED_DATA symlink from A -> B while waiting for A's lock must fail closed without touching B!
    const retargetRoot = join(sandbox, "retarget-test");
    const dirA = join(retargetRoot, "dirA/data");
    const dirB = join(retargetRoot, "dirB/data");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    writeFileSync(join(dirA, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    writeFileSync(join(dirB, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const symTarget = join(retargetRoot, "active-data");
    symlinkSync(dirA, symTarget);
    const rtEntered = join(sandbox, "rt-entered");
    const rtRelease = join(sandbox, "rt-release");
    const rtHoldSys = join(mockBin, "sys-rt-hold");
    writeFileSync(
      rtHoldSys,
      `#!/usr/bin/env bash
if [[ "$1" == "stop" && "$2" == "resnode-radar" ]]; then
  if [[ "$RT_HOLD" == "1" ]]; then
    touch "${rtEntered}"
    while [[ ! -f "${rtRelease}" ]]; do sleep 0.05; done
  fi
fi
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    const rtFirst = spawn("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: dirA, CURRENT_LINK: join(retargetRoot, "curA"), SYSTEMCTL_BIN: rtHoldSys, RT_HOLD: "1" },
      stdio: "pipe"
    });
    for (let i = 0; i < 100 && !existsSync(rtEntered); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const rtSecond = spawn("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: symTarget, CURRENT_LINK: join(retargetRoot, "curB"), SYSTEMCTL_BIN: rtHoldSys },
      stdio: "pipe"
    });
    // Asset validation can take over a second before the shared path is resolved. Wait for
    // the second process to open A's lock while the first one still holds it.
    const lock = join(realpathSync(join(retargetRoot, "dirA")), ".data.deploy.lock");
    const waitingForA = () => {
      if (process.platform !== "linux") {
        return spawnSync("lsof", ["-nP", "-a", "-p", String(rtSecond.pid), lock]).status === 0;
      }
      const dir = `/proc/${rtSecond.pid}/fd`;
      try {
        return readdirSync(dir).some((fd) => readlinkSync(join(dir, fd)) === lock);
      } catch (err) {
        if (err.code === "ENOENT") return false; // A descriptor closed between the two reads.
        throw err;
      }
    };
    const rtDone = Promise.all([rtFirst, rtSecond].map((child) => new Promise((r) => child.once("exit", r))));
    let rtRc1, rtRc2;
    try {
      const deadline = Date.now() + 10_000;
      while (rtSecond.exitCode === null && Date.now() < deadline && !(existsSync(rtEntered) && waitingForA())) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(existsSync(rtEntered) && waitingForA(), "Second deployment must wait for A's lock");
      rmSync(symTarget);
      symlinkSync(dirB, symTarget);
    } finally {
      writeFileSync(rtRelease, "go");
      [rtRc1, rtRc2] = await rtDone;
    }
    assert.equal(rtRc1, 0);
    assert.notEqual(rtRc2, 0, "Deployment whose SHARED_DATA symlink was retargeted while waiting for lock must fail closed");
    assert.equal(existsSync(join(dirB, "v2/latest.json")), false, "Retargeted target dirB must remain completely untouched");

    // 22) Turning v2/latest.json into a directory during failed readiness MUST abort WITHOUT moving backup inside or restarting services!
    const dirPtrData = join(sandbox, "dir-ptr-test/data");
    mkdirSync(dirPtrData, { recursive: true });
    writeFileSync(join(dirPtrData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const dirPtrCurrent = join(sandbox, "dir-ptr-test/current");
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: dirPtrData, CURRENT_LINK: dirPtrCurrent }
    });
    const dirPtrOps = join(sandbox, "dir-ptr.log");
    const dirPtrSys = join(mockBin, "sys-dir-ptr");
    writeFileSync(
      dirPtrSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${dirPtrOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  rm -f "${dirPtrData}/v2/latest.json"
  mkdir -p "${dirPtrData}/v2/latest.json"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: dirPtrData, CURRENT_LINK: dirPtrCurrent, SYSTEMCTL_BIN: dirPtrSys },
        stdio: "pipe"
      });
    });
    assert.equal(
      readFileSync(dirPtrOps, "utf8").trim().split("\n").at(-1),
      "systemctl show -p ActiveState --value resnode-radar",
      "Recovery must abort WITHOUT restarting services when latest.json became a directory"
    );
    assert.deepEqual(readdirSync(join(dirPtrData, "v2/latest.json")), [], "Backup must NEVER be moved inside latest.json directory");

    // 23) With UNCHANGED products.json, moving aside snapshot.json during failed readiness must rebuild it (never restore dangling pointer)!
    const unchData = join(sandbox, "unchanged-dangling/data");
    mkdirSync(unchData, { recursive: true });
    writeFileSync(join(unchData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const unchCurrent = join(sandbox, "unchanged-dangling/current");
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: unchData, CURRENT_LINK: unchCurrent }
    });
    const unchSys = join(mockBin, "sys-unch-dangling");
    writeFileSync(
      unchSys,
      `#!/usr/bin/env bash
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  rm -f "${unchData}"/snapshots/*/snapshot.json
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: unchData, CURRENT_LINK: unchCurrent, SYSTEMCTL_BIN: unchSys },
        stdio: "pipe"
      });
    });
    const unchPtr = JSON.parse(readFileSync(join(unchData, "v2/latest.json"), "utf8"));
    assert.equal(
      existsSync(join(unchData, "snapshots", unchPtr.snapshotId, "snapshot.json")),
      true,
      "Rollback recovery with unchanged products.json must rebuild missing snapshot.json instead of restoring a dangling pointer"
    );

    // 24) Short static copy under exact 1 KiB ulimit -f inside copy helper itself must NEVER truncate an existing 16 KiB live asset!
    const fsizeStatic = join(sandbox, "fsize-static");
    const fsizeData = join(sandbox, "fsize-static-data/data");
    const fsizeRel = join(sandbox, "fsize-static-rel");
    cpSync(v2Release, fsizeRel, { recursive: true, verbatimSymlinks: true });
    mkdirSync(fsizeStatic, { recursive: true });
    mkdirSync(fsizeData, { recursive: true });
    writeFileSync(join(fsizeData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const liveBundlePath = join(fsizeStatic, "active-bundle.js");
    const liveBundleContent = Buffer.alloc(16384, 0x41);
    writeFileSync(liveBundlePath, liveBundleContent);
    writeFileSync(join(fsizeRel, "dist/static/active-bundle.js"), Buffer.alloc(16384, 0x42));
    const staticFsizeHit = join(sandbox, "fsize-static-hit.log");
    const staticFsizeNode = join(mockBin, "node-fsize-static");
    writeFileSync(
      staticFsizeNode,
      `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == *".tmp-asset."* ]]; then
    echo "hit-static-copy" >> "${staticFsizeHit}"
    exec python3 -c 'import os, resource, sys; resource.setrlimit(resource.RLIMIT_FSIZE, (1024, 1024)); os.execv(sys.argv[1], sys.argv[1:])' "${process.execPath}" "$@"
  fi
done
exec "${process.execPath}" "$@"
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), fsizeRel], {
        cwd: sandbox,
        env: {
          ...baseEnv,
          NODE_BIN: staticFsizeNode,
          SHARED_DATA: fsizeData,
          SHARED_STATIC: fsizeStatic,
          CURRENT_LINK: join(sandbox, "fsize-static-cur")
        },
        stdio: "pipe"
      });
    });
    assert.equal(
      readFileSync(staticFsizeHit, "utf8").includes("hit-static-copy"),
      true,
      "Static short-copy test MUST actually reach atomic_copy_static_tree under exact 1,024-byte RLIMIT_FSIZE"
    );
    assert.equal(
      readFileSync(liveBundlePath).equals(liveBundleContent),
      true,
      "Failed static copy under 1,024-byte RLIMIT_FSIZE must NEVER truncate existing 16 KiB live bundle"
    );
    assert.equal(
      readdirSync(fsizeStatic).some((n) => n.startsWith(".tmp-asset.")),
      false,
      "Failed static copy must clean up temp asset files"
    );

    // 25) Short bootstrap copy under exact 1,024-byte RLIMIT_FSIZE inside bootstrap helper itself must NOT leave partial persistent products.json, AND retry after FX-only failure must still copy fx.json!
    const fsizeBootData = join(sandbox, "fsize-boot/data");
    const fsizeBootRel = join(sandbox, "fsize-boot/rel");
    cpSync(v2Release, fsizeBootRel, { recursive: true, verbatimSymlinks: true });
    rmSync(join(fsizeBootRel, "data"), { recursive: true, force: true });
    mkdirSync(join(fsizeBootRel, "data"), { recursive: true });
    const bigBaseline = {
      ...samplePayload,
      summary: { ...samplePayload.summary, total: 12, available: 12 },
      products: Array.from({ length: 12 }, (_, idx) => ({
        ...samplePayload.products[0],
        id: `bwh:plan:boot-${idx}`,
        name: `Bootstrap Plan ${idx} ${"Z".repeat(200)}`
      }))
    };
    writeFileSync(join(fsizeBootRel, "data/products.json"), `${JSON.stringify(bigBaseline, null, 2)}\n`);
    writeFileSync(
      join(fsizeBootRel, "data/fx.json"),
      `${JSON.stringify({ base: "CNY", date: "2026-11-28", rates: { USD: 7.2, EUR: 7.8 }, note: "F".repeat(2048) })}\n`
    );
    const bootFsizeHit = join(sandbox, "fsize-boot-hit.log");
    const bootFsizeNode = join(mockBin, "node-fsize-boot");
    writeFileSync(
      bootFsizeNode,
      `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == *".tmp-bootstrap."* ]]; then
    echo "hit-bootstrap-copy:$*" >> "${bootFsizeHit}"
    exec python3 -c 'import os, resource, sys; resource.setrlimit(resource.RLIMIT_FSIZE, (1024, 1024)); os.execv(sys.argv[1], sys.argv[1:])' "${process.execPath}" "$@"
  fi
done
exec "${process.execPath}" "$@"
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), fsizeBootRel], {
        cwd: sandbox,
        env: { ...baseEnv, NODE_BIN: bootFsizeNode, SHARED_DATA: fsizeBootData, CURRENT_LINK: join(sandbox, "fsize-boot/cur") },
        stdio: "pipe"
      });
    });
    assert.equal(
      readFileSync(bootFsizeHit, "utf8").includes("hit-bootstrap-copy"),
      true,
      "Bootstrap short-copy test MUST actually reach atomic_bootstrap_json under exact 1,024-byte RLIMIT_FSIZE"
    );
    assert.equal(existsSync(join(fsizeBootData, "products.json")), false, "Short bootstrap copy must never leave truncated products.json");

    // 25b) Now let products.json succeed while ONLY fx.json fails under exact 1,024-byte RLIMIT_FSIZE; unrestricted retry MUST copy fx.json!
    const fxFsizeNode = join(mockBin, "node-fsize-fx-only");
    writeFileSync(
      fxFsizeNode,
      `#!/usr/bin/env bash
is_boot=0
is_fx=0
for arg in "$@"; do
  if [[ "$arg" == *".tmp-bootstrap."* ]]; then is_boot=1; fi
  if [[ "$arg" == *"/fx.json" ]]; then is_fx=1; fi
done
if [[ "$is_boot" -eq 1 && "$is_fx" -eq 1 ]]; then
  exec python3 -c 'import os, resource, sys; resource.setrlimit(resource.RLIMIT_FSIZE, (1024, 1024)); os.execv(sys.argv[1], sys.argv[1:])' "${process.execPath}" "$@"
fi
exec "${process.execPath}" "$@"
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), fsizeBootRel], {
        cwd: sandbox,
        env: { ...baseEnv, NODE_BIN: fxFsizeNode, SHARED_DATA: fsizeBootData, CURRENT_LINK: join(sandbox, "fsize-boot/cur") },
        stdio: "pipe"
      });
    });
    assert.equal(existsSync(join(fsizeBootData, "products.json")), true, "products.json succeeded on partial bootstrap run");
    assert.equal(existsSync(join(fsizeBootData, "fx.json")), false, "Failed fx.json bootstrap must not leave partial fx.json");
    // Unrestricted retry MUST bootstrap missing fx.json AND exit 0!
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), fsizeBootRel], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: fsizeBootData, CURRENT_LINK: join(sandbox, "fsize-boot/cur") }
    });
    assert.equal(JSON.parse(readFileSync(join(fsizeBootData, "v2/latest.json"), "utf8")).mode, "v2");
    assert.equal(existsSync(join(fsizeBootData, "fx.json")), true, "Bootstrap retry MUST still copy fx.json even after products.json already existed");
    assert.equal(JSON.parse(readFileSync(join(fsizeBootData, "fx.json"), "utf8")).base, "CNY");

    // 26) Multi-source snapshot with 1 of 2 audit shards removed during failed readiness must be detected (rebuilt, or abort if read-only)!
    const twoSrcData = join(sandbox, "two-src-audit/data");
    mkdirSync(twoSrcData, { recursive: true });
    const twoSrcPayload = {
      ...samplePayload,
      sourceCount: 2,
      summary: { ...samplePayload.summary, total: 2, available: 2 },
      products: [
        samplePayload.products[0],
        {
          ...samplePayload.products[0],
          id: "dmit:plan:lax-pro",
          sourceId: "catalog-dmit",
          provider: "DMIT",
          providerId: "dmit",
          name: "DMIT LAX Pro"
        }
      ]
    };
    writeFileSync(join(twoSrcData, "products.json"), `${JSON.stringify(twoSrcPayload)}\n`);
    const twoSrcCurrent = join(sandbox, "two-src-audit/current");
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: twoSrcData, CURRENT_LINK: twoSrcCurrent }
    });
    const twoSrcPtr = JSON.parse(readFileSync(join(twoSrcData, "v2/latest.json"), "utf8"));
    const twoSrcAuditDir = join(twoSrcData, "snapshots", twoSrcPtr.snapshotId, "audit");
    const missingShardOps = join(sandbox, "missing-shard.log");
    const missingShardSys = join(mockBin, "sys-missing-shard");
    writeFileSync(
      missingShardSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${missingShardOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  rm -f "${twoSrcAuditDir}/catalog-dmit.json" "${twoSrcAuditDir}/catalog-dmit.json.gz"
  chmod 0555 "${twoSrcAuditDir}" "${twoSrcData}/snapshots"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    try {
      assert.throws(() => {
        execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
          cwd: sandbox,
          env: { ...baseEnv, SHARED_DATA: twoSrcData, CURRENT_LINK: twoSrcCurrent, SYSTEMCTL_BIN: missingShardSys },
          stdio: "pipe"
        });
      });
      assert.equal(
        readFileSync(missingShardOps, "utf8").trim().split("\n").at(-1),
        "systemctl show -p ActiveState --value resnode-radar",
        "Missing 1-of-2 required audit shard must abort service restart when unrepairable"
      );
    } finally {
      chmodSync(join(twoSrcData, "snapshots"), 0o755);
      chmodSync(twoSrcAuditDir, 0o755);
    }

    // 27) Malformed backup containing only {"mode":"v1-fallback"} must be REJECTED (never restarted into ZodError)!
    const badFbData = join(sandbox, "bad-fallback-bk/data");
    mkdirSync(join(badFbData, "v2"), { recursive: true });
    writeFileSync(join(badFbData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    writeFileSync(join(badFbData, "v2/latest.json"), `{"mode":"v1-fallback"}\n`);
    const badFbCurrent = join(sandbox, "bad-fallback-bk/current");
    symlinkSync(v1Release, badFbCurrent);
    const badFbOps = join(sandbox, "bad-fb.log");
    const badFbSys = join(mockBin, "sys-bad-fb");
    writeFileSync(
      badFbSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${badFbOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: badFbData, CURRENT_LINK: badFbCurrent, SYSTEMCTL_BIN: badFbSys },
        stdio: "pipe"
      });
    });
    assert.equal(
      readFileSync(badFbOps, "utf8").trim().split("\n").at(-1),
      "systemctl show -p ActiveState --value resnode-radar",
      "Malformed {\"mode\":\"v1-fallback\"} backup missing schemaVersion/updatedAt/fallbackPath must abort WITHOUT restarting services"
    );

    // 28) HAD_PRIOR_LATEST=0 with an unexpected symlink at v2/latest.json must abort WITHOUT removing the symlink or restarting services!
    const symNoPriorData = join(sandbox, "sym-no-prior/data");
    mkdirSync(symNoPriorData, { recursive: true });
    writeFileSync(join(symNoPriorData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const decoyTarget = join(sandbox, "sym-no-prior/decoy.json");
    writeFileSync(decoyTarget, "keep-me\n");
    const symNoPriorCur = join(sandbox, "sym-no-prior/current");
    symlinkSync(v1Release, symNoPriorCur);
    const symNoPriorOps = join(sandbox, "sym-no-prior.log");
    const symNoPriorSys = join(mockBin, "sys-sym-no-prior");
    writeFileSync(
      symNoPriorSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${symNoPriorOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  rm -f "${symNoPriorData}/v2/latest.json"
  ln -s "${decoyTarget}" "${symNoPriorData}/v2/latest.json"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: symNoPriorData, CURRENT_LINK: symNoPriorCur, SYSTEMCTL_BIN: symNoPriorSys },
        stdio: "pipe"
      });
    });
    assert.equal(
      lstatSync(join(symNoPriorData, "v2/latest.json")).isSymbolicLink(),
      true,
      "HAD_PRIOR_LATEST=0 must NOT unlink an unexpected latest.json symlink"
    );
    assert.equal(
      readFileSync(symNoPriorOps, "utf8").trim().split("\n").at(-1),
      "systemctl show -p ActiveState --value resnode-radar",
      "HAD_PRIOR_LATEST=0 with unexpected latest.json symlink must abort WITHOUT restarting services"
    );

    // 29) Multiline JSON formatting (newline after v1Sha256:) AND unicode-escaped v1\u002dfallback MUST be parsed structurally (never grep)!
    const fmtData = join(sandbox, "json-fmt/data");
    mkdirSync(fmtData, { recursive: true });
    writeFileSync(join(fmtData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const fmtCur = join(sandbox, "json-fmt/current");
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: fmtData, CURRENT_LINK: fmtCur }
    });
    // Rewrite latest.json with a newline between "v1Sha256": and its matching sha256 string, delete products.json.gz, and fail before switching current!
    const fmtPtrRaw = JSON.parse(readFileSync(join(fmtData, "v2/latest.json"), "utf8"));
    const multilinePtr = `{\n  "schemaVersion": 2,\n  "dictVersion": 1,\n  "mode": "v2",\n  "snapshotId": ${JSON.stringify(fmtPtrRaw.snapshotId)},\n  "v1Sha256":\n    ${JSON.stringify(fmtPtrRaw.v1Sha256)},\n  "generatedAt": ${JSON.stringify(fmtPtrRaw.generatedAt)},\n  "publishedAt": ${JSON.stringify(fmtPtrRaw.publishedAt)},\n  "snapshotPath": ${JSON.stringify(fmtPtrRaw.snapshotPath)},\n  "auditDirPath": ${JSON.stringify(fmtPtrRaw.auditDirPath)}\n}\n`;
    writeFileSync(join(fmtData, "v2/latest.json"), multilinePtr);
    rmSync(join(fmtData, "products.json.gz"), { force: true });
    // Fail seed step on first invocation while making recovery seed fail too (broken monitor.mjs in candidate release)
    const fmtBadRel = join(sandbox, "json-fmt/bad-rel");
    cpSync(v2Release, fmtBadRel, { recursive: true, verbatimSymlinks: true });
    writeFileSync(join(fmtBadRel, "scripts/monitor.mjs"), "process.exit(1);\n");
    const fmtOps = join(sandbox, "json-fmt.log");
    const fmtSys = join(mockBin, "sys-fmt");
    writeFileSync(
      fmtSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${fmtOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), fmtBadRel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: fmtData, CURRENT_LINK: fmtCur, SYSTEMCTL_BIN: fmtSys },
        stdio: "pipe"
      });
    });
    assert.equal(
      readFileSync(fmtOps, "utf8").includes("systemctl start resnode-radar"),
      false,
      "Multiline v1Sha256 matching products.json MUST enforce v1 parity and abort restart when products.json.gz is missing"
    );

    // 29b) Unicode-escaped "v1\u002dfallback" MUST stay v1-fallback on failed cutover AND failed rollback recovery!
    for (const kind of ["cutover", "rollback"]) {
      const escData = join(sandbox, `esc-fb-${kind}/data`);
      mkdirSync(join(escData, "v2"), { recursive: true });
      writeFileSync(join(escData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
      writeFileSync(
        join(escData, "v2/latest.json"),
        `{"schemaVersion":2,"mode":"v1\\u002dfallback","updatedAt":"2026-11-28T00:00:00.000Z","fallbackPath":"data/products.json"}\n`
      );
      const escCur = join(sandbox, `esc-fb-${kind}/current`);
      symlinkSync(v1Release, escCur);
      const escSys = join(mockBin, `sys-esc-${kind}`);
      writeFileSync(
        escSys,
        `#!/usr/bin/env bash
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
        { mode: 0o755 }
      );
      assert.throws(() => {
        execFileSync(
          "bash",
          [join(kind === "cutover" ? repoRoot : v2Release, `deploy/vps/${kind}.sh`), kind === "cutover" ? v2Release : v1Release],
          {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: escData, CURRENT_LINK: escCur, SYSTEMCTL_BIN: escSys },
            stdio: "pipe"
          }
        );
      });
      const recoveredPtr = JSON.parse(readFileSync(join(escData, "v2/latest.json"), "utf8"));
      assert.equal(
        recoveredPtr.mode,
        "v1-fallback",
        `${kind}.sh recovery MUST recognize unicode-escaped v1\\u002dfallback and NOT convert pointer to v2`
      );
      assert.equal(existsSync(join(escData, "products.json.gz")), false, `${kind}.sh v1-fallback recovery must remove stale products.json.gz`);
    }

    // 30) Fresh cutover & rollback under umask 077 MUST produce Nginx-readable 0755 dirs (shared parent, data, v2, snapshots, audit, static) & 0644 files (latest.json, snapshot.json{,.gz}, products.json{,.gz}, audit, bundles) AND retry must repair 0700/0600!
    const umaskFreshParent = join(sandbox, "umask-fresh-parent");
    const umaskStatic = join(umaskFreshParent, "static");
    const umaskData = join(umaskFreshParent, "data");
    const umaskCur = join(umaskFreshParent, "current");
    const umaskRel = join(sandbox, "umask-fresh-rel");
    cpSync(v2Release, umaskRel, { recursive: true, verbatimSymlinks: true });
    rmSync(join(umaskRel, "data"), { recursive: true, force: true });
    mkdirSync(join(umaskRel, "data"), { recursive: true });
    writeFileSync(join(umaskRel, "data/products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
    mkdirSync(join(umaskRel, "dist/static/chunks"), { recursive: true });
    writeFileSync(join(umaskRel, "dist/static/chunks/app-bundle.js"), "console.log('ok');\n", { mode: 0o644 });
    chmodSync(join(umaskRel, "dist/static/chunks"), 0o755);
    execFileSync("bash", ["-c", `umask 077; bash "${join(repoRoot, "deploy/vps/cutover.sh")}" "${umaskRel}"`], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: umaskData, SHARED_STATIC: umaskStatic, CURRENT_LINK: umaskCur }
    });
    const umaskPtr = JSON.parse(readFileSync(join(umaskData, "v2/latest.json"), "utf8"));
    const umaskSnapDir = join(umaskData, "snapshots", umaskPtr.snapshotId);
    assert.equal(statSync(umaskFreshParent).mode & 0o777, 0o755, "Fresh shared parent must be 0755 even under umask 077");
    assert.equal(statSync(umaskData).mode & 0o777, 0o755, "Fresh SHARED_DATA must be 0755 even under umask 077");
    assert.equal(statSync(join(umaskData, "v2")).mode & 0o777, 0o755, "data/v2 must be 0755 even under umask 077");
    assert.equal(statSync(join(umaskData, "snapshots")).mode & 0o777, 0o755, "data/snapshots must be 0755 even under umask 077");
    assert.equal(statSync(umaskSnapDir).mode & 0o777, 0o755, "snapshot dir must be 0755 even under umask 077");
    assert.equal(statSync(join(umaskSnapDir, "audit")).mode & 0o777, 0o755, "audit dir must be 0755 even under umask 077");
    assert.equal(statSync(join(umaskData, "products.json")).mode & 0o777, 0o644, "products.json must be 0644 even under umask 077");
    assert.equal(statSync(join(umaskData, "products.json.gz")).mode & 0o777, 0o644, "products.json.gz must be 0644 even under umask 077");
    assert.equal(statSync(join(umaskData, "v2/latest.json")).mode & 0o777, 0o644, "v2/latest.json must be 0644 even under umask 077");
    assert.equal(statSync(join(umaskSnapDir, "snapshot.json")).mode & 0o777, 0o644, "snapshot.json must be 0644 even under umask 077");
    assert.equal(statSync(join(umaskSnapDir, "snapshot.json.gz")).mode & 0o777, 0o644, "snapshot.json.gz must be 0644 even under umask 077");
    assert.equal(statSync(umaskStatic).mode & 0o777, 0o755, "SHARED_STATIC must be 0755 even under umask 077");
    assert.equal(statSync(join(umaskStatic, "chunks")).mode & 0o777, 0o755, "Static subdir must be 0755 even under umask 077");
    assert.equal(
      statSync(join(umaskStatic, "chunks/app-bundle.js")).mode & 0o777,
      0o644,
      "Published bundle must be 0644 even under umask 077"
    );
    // Corrupt existing permissions to 0700 / 0600 (including shared parent AND retained snapshot tree!) -> MUST repair back to 0755 / 0644 on BOTH cutover retry AND rollback!
    chmodSync(umaskFreshParent, 0o700);
    chmodSync(join(umaskStatic, "chunks/app-bundle.js"), 0o600);
    chmodSync(join(umaskStatic, "chunks"), 0o700);
    chmodSync(join(umaskData, "v2"), 0o700);
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), umaskRel], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: umaskData, SHARED_STATIC: umaskStatic, CURRENT_LINK: umaskCur }
    });
    assert.equal(statSync(umaskFreshParent).mode & 0o777, 0o755, "Retry must repair pre-existing 0700 shared parent to 0755");
    assert.equal(statSync(join(umaskData, "v2")).mode & 0o777, 0o755, "Retry must repair existing 0700 data/v2 to 0755");
    assert.equal(statSync(join(umaskStatic, "chunks")).mode & 0o777, 0o755, "Retry must repair existing 0700 static dir to 0755");
    assert.equal(
      statSync(join(umaskStatic, "chunks/app-bundle.js")).mode & 0o777,
      0o644,
      "Retry must repair existing identical 0600 bundle to 0644"
    );
    // Restrict shared parent AND all retained snapshot directories/files to 0700/0600, then run rollback under umask 077 -> MUST repair ALL to 0755/0644!
    const umaskSnapAfterRetry = JSON.parse(readFileSync(join(umaskData, "v2/latest.json"), "utf8")).snapshotId;
    const umaskSnapDirAfterRetry = join(umaskData, "snapshots", umaskSnapAfterRetry);
    const umaskAuditDirAfterRetry = join(umaskSnapDirAfterRetry, "audit");
    for (const f of readdirSync(umaskAuditDirAfterRetry)) {
      chmodSync(join(umaskAuditDirAfterRetry, f), 0o600);
    }
    chmodSync(join(umaskSnapDirAfterRetry, "snapshot.json"), 0o600);
    chmodSync(join(umaskSnapDirAfterRetry, "snapshot.json.gz"), 0o600);
    chmodSync(umaskAuditDirAfterRetry, 0o700);
    chmodSync(umaskSnapDirAfterRetry, 0o700);
    chmodSync(join(umaskData, "snapshots"), 0o700);
    chmodSync(umaskFreshParent, 0o700);
    execFileSync("bash", ["-c", `umask 077; bash "${join(umaskRel, "deploy/vps/rollback.sh")}" "${v1Release}"`], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: umaskData, CURRENT_LINK: umaskCur }
    });
    assert.equal(statSync(umaskFreshParent).mode & 0o777, 0o755, "Rollback must repair pre-existing 0700 shared parent to 0755");
    assert.equal(statSync(join(umaskData, "v2")).mode & 0o777, 0o755, "Rollback under umask 077 must keep data/v2 as 0755");
    assert.equal(statSync(join(umaskData, "v2/latest.json")).mode & 0o777, 0o644, "Rollback under umask 077 must publish 0644 fallback pointer");
    assert.equal(statSync(join(umaskData, "snapshots")).mode & 0o777, 0o755, "Rollback must repair retained snapshots dir to 0755");
    assert.equal(statSync(umaskSnapDirAfterRetry).mode & 0o777, 0o755, "Rollback must repair retained snapshot subdir to 0755");
    assert.equal(statSync(umaskAuditDirAfterRetry).mode & 0o777, 0o755, "Rollback must repair retained audit dir to 0755");
    assert.equal(statSync(join(umaskSnapDirAfterRetry, "snapshot.json")).mode & 0o777, 0o644, "Rollback must repair retained snapshot.json to 0644");
    assert.equal(statSync(join(umaskSnapDirAfterRetry, "snapshot.json.gz")).mode & 0o777, 0o644, "Rollback must repair retained snapshot.json.gz to 0644");
    for (const f of readdirSync(umaskAuditDirAfterRetry)) {
      assert.equal(statSync(join(umaskAuditDirAfterRetry, f)).mode & 0o777, 0o644, `Rollback must repair retained audit file ${f} to 0644`);
    }

    // 31) Verifiers MUST reject ALL Zod contract AND dictionary decode violations (empty products, ev: 42, ev: "zz_unknown", missing events, null audit record, verification: {}, non-ISO "0")!
    for (const defect of ["empty-products", "invalid-ev", "unknown-ev-code", "missing-events", "null-audit-record", "empty-verification", "non-iso-fallback"]) {
      const defData = join(sandbox, `verifier-${defect}/data`);
      mkdirSync(defData, { recursive: true });
      writeFileSync(join(defData, "products.json"), `${JSON.stringify(twoSrcPayload)}\n`);
      const defCur = join(sandbox, `verifier-${defect}/current`);
      if (defect === "non-iso-fallback") {
        mkdirSync(join(defData, "v2"), { recursive: true });
        writeFileSync(
          join(defData, "v2/latest.json"),
          `${JSON.stringify({ schemaVersion: 2, mode: "v1-fallback", updatedAt: "0", fallbackPath: "data/products.json" })}\n`
        );
        symlinkSync(v1Release, defCur);
      } else {
        execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
          cwd: sandbox,
          env: { ...baseEnv, SHARED_DATA: defData, CURRENT_LINK: defCur }
        });
      }
      const defOps = join(sandbox, `verifier-${defect}.log`);
      const defSys = join(mockBin, `sys-verifier-${defect}`);
      const defPtr = defect === "non-iso-fallback" ? null : JSON.parse(readFileSync(join(defData, "v2/latest.json"), "utf8"));
      const defSnapDir = defPtr ? join(defData, "snapshots", defPtr.snapshotId) : "";
      const mutateSnippet =
        defect === "empty-products"
          ? `node -e '
const fs=require("fs"),zlib=require("zlib");
const p=${JSON.stringify(join(defSnapDir, "snapshot.json"))};
const doc=JSON.parse(fs.readFileSync(p,"utf8"));
doc.products=[];
doc.summary={total:0,available:0,unavailable:0,unknown:0,blocked:0,error:0};
const raw=Buffer.from(JSON.stringify(doc)+"\\n");
fs.writeFileSync(p,raw);
fs.writeFileSync(p+".gz",zlib.gzipSync(raw));
'
chmod 0555 "${defData}/snapshots"`
          : defect === "invalid-ev"
            ? `node -e '
const fs=require("fs"),zlib=require("zlib");
const p=${JSON.stringify(join(defSnapDir, "snapshot.json"))};
const doc=JSON.parse(fs.readFileSync(p,"utf8"));
doc.products[0].ev=42;
const raw=Buffer.from(JSON.stringify(doc)+"\\n");
fs.writeFileSync(p,raw);
fs.writeFileSync(p+".gz",zlib.gzipSync(raw));
'
chmod 0555 "${defData}/snapshots"`
            : defect === "unknown-ev-code"
              ? `node -e '
const fs=require("fs"),zlib=require("zlib");
const p=${JSON.stringify(join(defSnapDir, "snapshot.json"))};
const doc=JSON.parse(fs.readFileSync(p,"utf8"));
doc.products[0].ev="zz_unknown";
const raw=Buffer.from(JSON.stringify(doc)+"\\n");
fs.writeFileSync(p,raw);
fs.writeFileSync(p+".gz",zlib.gzipSync(raw));
'
chmod 0555 "${defData}/snapshots"`
              : defect === "missing-events"
              ? `node -e '
const fs=require("fs"),zlib=require("zlib");
const p=${JSON.stringify(join(defSnapDir, "snapshot.json"))};
const doc=JSON.parse(fs.readFileSync(p,"utf8"));
delete doc.events;
const raw=Buffer.from(JSON.stringify(doc)+"\\n");
fs.writeFileSync(p,raw);
fs.writeFileSync(p+".gz",zlib.gzipSync(raw));
'
chmod 0555 "${defData}/snapshots"`
              : defect === "null-audit-record"
                ? `node -e '
const fs=require("fs"),zlib=require("zlib");
const p=${JSON.stringify(join(defSnapDir, "audit/catalog-dmit.json"))};
const doc=JSON.parse(fs.readFileSync(p,"utf8"));
doc.records["dmit:plan:lax-pro"]=null;
const raw=Buffer.from(JSON.stringify(doc)+"\\n");
fs.writeFileSync(p,raw);
fs.writeFileSync(p+".gz",zlib.gzipSync(raw));
'
chmod 0555 "${defData}/snapshots"`
                : defect === "empty-verification"
                  ? `node -e '
const fs=require("fs"),zlib=require("zlib");
const p=${JSON.stringify(join(defSnapDir, "audit/catalog-dmit.json"))};
const doc=JSON.parse(fs.readFileSync(p,"utf8"));
doc.records["dmit:plan:lax-pro"].verification={};
const raw=Buffer.from(JSON.stringify(doc)+"\\n");
fs.writeFileSync(p,raw);
fs.writeFileSync(p+".gz",zlib.gzipSync(raw));
'
chmod 0555 "${defData}/snapshots"`
                  : ":";
      writeFileSync(
        defSys,
        `#!/usr/bin/env bash
echo "systemctl $*" >> "${defOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  ${mutateSnippet}
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
        { mode: 0o755 }
      );
      try {
        assert.throws(() => {
          execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: defData, CURRENT_LINK: defCur, SYSTEMCTL_BIN: defSys },
            stdio: "pipe"
          });
        });
        assert.equal(
          readFileSync(defOps, "utf8").trim().split("\n").at(-1),
          "systemctl show -p ActiveState --value resnode-radar",
          `Verifier defect ${defect} MUST abort WITHOUT restarting services`
        );
      } finally {
        if (existsSync(join(defData, "snapshots"))) {
          chmodSync(join(defData, "snapshots"), 0o755);
        }
      }
    }

    // 32) Final Nginx failure (2nd nginx -t OR systemctl reload nginx exit 38) MUST roll back current, pointer & services in BOTH cutover & rollback!
    for (const kind of ["cutover", "rollback"]) {
      for (const failAt of ["second-nginx-t", "reload-nginx"]) {
        const ngData = join(sandbox, `final-ng-${kind}-${failAt}/data`);
        mkdirSync(ngData, { recursive: true });
        writeFileSync(join(ngData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
        const ngCur = join(sandbox, `final-ng-${kind}-${failAt}/current`);
        if (kind === "cutover") {
          symlinkSync(v1Release, ngCur);
        } else {
          execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: ngData, CURRENT_LINK: ngCur }
          });
        }
        const preTarget = readlinkSync(ngCur);
        const ngCountFile = join(sandbox, `ng-count-${kind}-${failAt}`);
        const ngBin = join(mockBin, `nginx-${kind}-${failAt}`);
        writeFileSync(
          ngBin,
          `#!/usr/bin/env bash
c=0
if [[ -f "${ngCountFile}" ]]; then c=$(cat "${ngCountFile}"); fi
c=$((c + 1))
echo "$c" > "${ngCountFile}"
if [[ "${failAt}" == "second-nginx-t" && "$c" -ge 2 ]]; then exit 38; fi
exit 0
`,
          { mode: 0o755 }
        );
        const ngSys = join(mockBin, `sys-ng-${kind}-${failAt}`);
        writeFileSync(
          ngSys,
          `#!/usr/bin/env bash
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "${failAt}" == "reload-nginx" && "$1" == "reload" && "$2" == "nginx" ]]; then exit 38; fi
exit 0
`,
          { mode: 0o755 }
        );
        let exitStatus = 0;
        try {
          execFileSync(
            "bash",
            [join(kind === "cutover" ? repoRoot : v2Release, `deploy/vps/${kind}.sh`), kind === "cutover" ? v2Release : v1Release],
            {
              cwd: sandbox,
              env: { ...baseEnv, SHARED_DATA: ngData, CURRENT_LINK: ngCur, NGINX_BIN: ngBin, SYSTEMCTL_BIN: ngSys },
              stdio: "pipe"
            }
          );
        } catch (err) {
          exitStatus = err.status;
        }
        assert.equal(exitStatus, 38, `${kind}.sh failing at ${failAt} must propagate exit 38`);
        assert.equal(readlinkSync(ngCur), preTarget, `${kind}.sh failing at ${failAt} MUST restore previous current symlink`);
        if (kind === "cutover") {
          assert.equal(existsSync(join(ngData, "v2/latest.json")), false, "Failed cutover at final Nginx must remove new v2/latest.json");
        } else {
          assert.equal(
            JSON.parse(readFileSync(join(ngData, "v2/latest.json"), "utf8")).mode,
            "v2",
            "Failed rollback at final Nginx must restore prior v2 pointer"
          );
        }
      }
    }

    // 33) Pre-existing dangling latest.json symlink MUST be rejected (non-zero exit, symlink untouched) by BOTH cutover.sh & rollback.sh!
    for (const kind of ["cutover", "rollback"]) {
      const dangData = join(sandbox, `dangling-ptr-${kind}/data`);
      mkdirSync(join(dangData, "v2"), { recursive: true });
      writeFileSync(join(dangData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
      symlinkSync(join(sandbox, `does-not-exist-${kind}.json`), join(dangData, "v2/latest.json"));
      const dangCur = join(sandbox, `dangling-ptr-${kind}/current`);
      symlinkSync(v1Release, dangCur);
      assert.throws(() => {
        execFileSync(
          "bash",
          [join(kind === "cutover" ? repoRoot : v2Release, `deploy/vps/${kind}.sh`), kind === "cutover" ? v2Release : v1Release],
          {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: dangData, CURRENT_LINK: dangCur },
            stdio: "pipe"
          }
        );
      });
      assert.equal(
        lstatSync(join(dangData, "v2/latest.json")).isSymbolicLink(),
        true,
        `${kind}.sh MUST refuse and preserve pre-existing dangling v2/latest.json symlink`
      );
    }

    // 34) Recovery helpers (readlink, cleanup rm, cleanup mv) MUST NOT inherit FDs 7/8/9, AND SIGKILL during stalled cleanup mv MUST immediately release the deployment lock!
    const fdWrapBin = join(sandbox, "fd-wrap-bin");
    mkdirSync(fdWrapBin, { recursive: true });
    const fdLeakLog = join(sandbox, "fd-leak.log");
    const mvStallStarted = join(sandbox, "mv-stall-started");
    const realReadlink = execFileSync("which", ["readlink"], { encoding: "utf8" }).trim();
    const realMv = execFileSync("which", ["mv"], { encoding: "utf8" }).trim();
    const realRm = execFileSync("which", ["rm"], { encoding: "utf8" }).trim();
    for (const [name, realBin] of [
      ["readlink", realReadlink],
      ["rm", realRm],
      ["mv", realMv]
    ]) {
      writeFileSync(
        join(fdWrapBin, name),
        `#!/usr/bin/env bash
for fd in 7 8 9; do
  if (true <&"$fd") 2>/dev/null; then
    echo "LEAK:${name}:fd=$fd:$*" >> "${fdLeakLog}"
  fi
done
if [[ "${name}" == "mv" && "$1" == *".data-pre-link."* ]]; then
  echo "$$" > "${mvStallStarted}"
  sleep 10
fi
exec "${realBin}" "$@"
`,
        { mode: 0o755 }
      );
    }
    const fdData = join(sandbox, "fd-clean/data");
    mkdirSync(fdData, { recursive: true });
    writeFileSync(join(fdData, "products.json"), `${JSON.stringify(samplePayload)}\n`);
    const fdCur = join(sandbox, "fd-clean/current");
    symlinkSync(v1Release, fdCur);
    const fdRel = join(sandbox, "fd-clean/rel");
    cpSync(v2Release, fdRel, { recursive: true, verbatimSymlinks: true });
    rmSync(join(fdRel, "data"), { recursive: true, force: true });
    mkdirSync(join(fdRel, "data"), { recursive: true });
    // Trigger cleanup_on_error right after linking (by failing ln verification via read-only static dir or failing mv into stalled restore!)
    // Make dist/static fail? Even simpler: make release/data link fail AFTER mv into DATA_BACKUP by placing a failing `ln` wrapper!
    const fdRelReal = realpathSync(fdRel);
    const realLn = execFileSync("which", ["ln"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(fdWrapBin, "ln"),
      `#!/usr/bin/env bash
for fd in 7 8 9; do
  if (true <&"$fd") 2>/dev/null; then
    echo "LEAK:ln:fd=$fd:$*" >> "${fdLeakLog}"
  fi
done
if [[ "$*" == *"${fdRelReal}/data"* || "$*" == *"${fdRel}/data"* ]]; then
  exit 1
fi
exec "${realLn}" "$@"
`,
      { mode: 0o755 }
    );
    const stalledProc = spawn("bash", [join(repoRoot, "deploy/vps/cutover.sh"), fdRel], {
      cwd: sandbox,
      env: { ...baseEnv, PATH: `${fdWrapBin}:${baseEnv.PATH}`, SHARED_DATA: fdData, CURRENT_LINK: fdCur },
      stdio: "pipe"
    });
    const waitStart = Date.now();
    while (!existsSync(mvStallStarted) && Date.now() - waitStart < 8000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(mvStallStarted), true, "Stalled cleanup mv should have started");
    const stalledMvPid = Number(readFileSync(mvStallStarted, "utf8").trim());
    process.kill(stalledProc.pid, "SIGKILL");
    await new Promise((r) => stalledProc.once("exit", r));
    // Verify lock is immediately acquirable within <1.5s AND stalled mv itself was killed (not orphaned!)
    const lockFile = join(sandbox, "fd-clean/.data.deploy.lock");
    const lockAcquireStart = Date.now();
    execFileSync(
      "python3",
      [
        "-c",
        `import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o644)
deadline = time.time() + 1.5
while True:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sys.exit(0)
    except BlockingIOError:
        if time.time() >= deadline:
            sys.exit(2)
        time.sleep(0.02)
`,
        lockFile
      ],
      { stdio: "pipe" }
    );
    assert.ok(Date.now() - lockAcquireStart < 1500, "Deployment lock MUST release immediately after SIGKILL during stalled cleanup mv");
    let mvStillAlive = true;
    try {
      process.kill(stalledMvPid, 0);
    } catch (err) {
      if (err?.code === "ESRCH") mvStillAlive = false;
    }
    assert.equal(mvStillAlive, false, "Stalled cleanup mv must be killed before deployment lock releases");
    assert.equal(existsSync(fdLeakLog), false, `No helper (readlink/rm/mv/ln) may inherit FDs 7/8/9: ${existsSync(fdLeakLog) ? readFileSync(fdLeakLog, "utf8") : ""}`);

    // 35) scripts/macos-service.mjs invoked via symlinked path still executes CLI cleanly!
    const symMacosLink = join(sandbox, "macos-service-link.mjs");
    symlinkSync(join(repoRoot, "scripts/macos-service.mjs"), symMacosLink);
    const macosOut = execFileSync(process.execPath, [symMacosLink, "status"], { encoding: "utf8" });
    assert.match(macosOut, /LaunchAgent plist:/, "Symlinked scripts/macos-service.mjs must recognize direct execution");

    // 36) Recovery after readiness failure with a pre-existing 0600 v2/latest.json MUST repair it to 0644 (Nginx-readable) before restarting services on BOTH cutover AND rollback retry!
    for (const kind of ["cutover", "rollback"]) {
      const rec0600Data = join(sandbox, `rec-0600-${kind}/data`);
      mkdirSync(join(rec0600Data, "v2"), { recursive: true });
      writeFileSync(join(rec0600Data, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      writeFileSync(
        join(rec0600Data, "v2/latest.json"),
        `${JSON.stringify({ schemaVersion: 2, mode: "v1-fallback", updatedAt: "2026-11-28T00:00:00.000Z", fallbackPath: "data/products.json" })}\n`,
        { mode: 0o600 }
      );
      chmodSync(join(rec0600Data, "v2/latest.json"), 0o600);
      const rec0600Cur = join(sandbox, `rec-0600-${kind}/current`);
      symlinkSync(v1Release, rec0600Cur);
      const rec0600Ops = join(sandbox, `rec-0600-${kind}.log`);
      const rec0600Sys = join(mockBin, `sys-rec-0600-${kind}`);
      writeFileSync(
        rec0600Sys,
        `#!/usr/bin/env bash
echo "systemctl $*" >> "${rec0600Ops}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
        { mode: 0o755 }
      );
      assert.throws(() => {
        execFileSync(
          "bash",
          [join(kind === "cutover" ? repoRoot : v2Release, `deploy/vps/${kind}.sh`), kind === "cutover" ? v2Release : v1Release],
          {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: rec0600Data, CURRENT_LINK: rec0600Cur, SYSTEMCTL_BIN: rec0600Sys },
            stdio: "pipe"
          }
        );
      });
      assert.equal(
        statSync(join(rec0600Data, "v2/latest.json")).mode & 0o777,
        0o644,
        `${kind}.sh recovery MUST repair restored 0600 v2/latest.json to 0644 (Nginx-readable) before restarting services`
      );
      assert.match(
        readFileSync(rec0600Ops, "utf8"),
        /systemctl restart resnode-radar/,
        `${kind}.sh recovery should restart services once restored pointer is repaired to 0644`
      );
    }

    // 37) Deployer-owned 0700 shared parent with a separate collector user enforcing parent traversal MUST be repaired to 0755 BEFORE collector write check on cutover, retry, AND rollback!
    const sepParent = join(sandbox, "sep-parent-0700");
    const sepData = join(sepParent, "data");
    const sepStatic = join(sepParent, "static");
    const sepCur = join(sepParent, "current");
    mkdirSync(sepData, { recursive: true, mode: 0o755 });
    writeFileSync(join(sepData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
    const sepSudoBin = join(sandbox, "sep-sudo-bin");
    mkdirSync(sepSudoBin, { recursive: true });
    // Mock sudo that enforces real separate-user o+x traversal on sepParent for resnode-radar!
    writeFileSync(
      join(sepSudoBin, "sudo"),
      `#!/usr/bin/env bash
if [[ "$1" == "-u" ]]; then shift 2; fi
"${process.execPath}" -e '
const fs = require("node:fs");
const m = fs.statSync(process.argv[1]).mode & 0o777;
if ((m & 0o001) === 0) process.exit(1);
' "${sepParent}" || exit 1
exec "$@"
`,
      { mode: 0o755 }
    );
    const sepEnv = {
      ...baseEnv,
      RUN_AS_USER: "resnode-radar",
      PATH: `${sepSudoBin}:${baseEnv.PATH}`,
      SHARED_DATA: sepData,
      SHARED_STATIC: sepStatic,
      CURRENT_LINK: sepCur
    };
    // Initial cutover with 0700 parent
    chmodSync(sepParent, 0o700);
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], { cwd: sandbox, env: sepEnv });
    assert.equal(statSync(sepParent).mode & 0o777, 0o755, "Cutover must repair 0700 shared parent BEFORE collector check");
    // Retry cutover with 0700 parent
    chmodSync(sepParent, 0o700);
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], { cwd: sandbox, env: sepEnv });
    assert.equal(statSync(sepParent).mode & 0o777, 0o755, "Cutover retry must repair 0700 shared parent BEFORE collector check");
    // Rollback with 0700 parent
    chmodSync(sepParent, 0o700);
    execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], { cwd: sandbox, env: sepEnv });
    assert.equal(statSync(sepParent).mode & 0o777, 0o755, "Rollback must repair 0700 shared parent BEFORE collector check");

    // 38) With NO prior v2/latest.json (HAD_PRIOR_LATEST=0), if shared parent becomes unrepairably 0750 (no o+x for Nginx) before recovery runs, BOTH cutover.sh and rollback.sh MUST abort WITHOUT restarting services!
    for (const kind of ["cutover", "rollback"]) {
      const immParent = join(sandbox, `imm-parent-0750-${kind}`);
      const immData = join(immParent, "data");
      const immCur = join(immParent, "current");
      mkdirSync(immData, { recursive: true, mode: 0o755 });
      writeFileSync(join(immData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      symlinkSync(v1Release, immCur);
      const immOps = join(sandbox, `imm-parent-${kind}.log`);
      const immSys = join(mockBin, `sys-imm-parent-${kind}`);
      const immNode = join(mockBin, `node-imm-parent-${kind}`);
      const immParentReal = realpathSync(immParent);
      // Wrapper NODE_BIN that simulates an immutable 0750 parent (chmodSync on immParent throws EPERM once readiness fails!)
      const immFlag = join(sandbox, `imm-parent-lock-${kind}`);
      const immPreload = join(sandbox, `imm-preload-${kind}.cjs`);
      writeFileSync(
        immPreload,
        `const fs = require("node:fs");
const origChmod = fs.chmodSync.bind(fs);
const target = ${JSON.stringify(immParentReal)};
fs.chmodSync = function(p, mode) {
  if (fs.realpathSync(p) === target) {
    const e = new Error("EPERM: operation not permitted");
    e.code = "EPERM";
    throw e;
  }
  return origChmod(p, mode);
};
`
      );
      writeFileSync(
        immNode,
        `#!/usr/bin/env bash
if [[ -f "${immFlag}" ]]; then
  exec "${process.execPath}" --require "${immPreload}" "$@"
fi
exec "${process.execPath}" "$@"
`,
        { mode: 0o755 }
      );
      writeFileSync(
        immSys,
        `#!/usr/bin/env bash
echo "systemctl $*" >> "${immOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  chmod 0750 "${immParent}"
  touch "${immFlag}"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
        { mode: 0o755 }
      );
      try {
        assert.throws(() => {
          execFileSync(
            "bash",
            [join(kind === "cutover" ? repoRoot : v2Release, `deploy/vps/${kind}.sh`), kind === "cutover" ? v2Release : v1Release],
            {
              cwd: sandbox,
              env: { ...baseEnv, NODE_BIN: immNode, SHARED_DATA: immData, CURRENT_LINK: immCur, SYSTEMCTL_BIN: immSys },
              stdio: "pipe"
            }
          );
        });
        assert.equal(
          readFileSync(immOps, "utf8").trim().split("\n").at(-1),
          "systemctl show -p ActiveState --value resnode-radar",
          `${kind}.sh HAD_PRIOR_LATEST=0 recovery MUST propagate unrepairable 0750 shared-parent failure and abort WITHOUT restarting services`
        );
      } finally {
        chmodSync(immParent, 0o755);
      }
    }

    // 39) Unreadable target release homepage (dist/index.html mode 0000 or 0600) MUST fail preflight BEFORE stopping services or switching current in BOTH cutover.sh & rollback.sh!
    for (const kind of ["cutover", "rollback"]) {
      for (const badMode of [0o000, 0o600]) {
        const modeTag = badMode.toString(8).padStart(4, "0");
        const badRel = join(sandbox, `unreadable-home-${kind}-${modeTag}-rel`);
        cpSync(kind === "cutover" ? v2Release : v1Release, badRel, { recursive: true, verbatimSymlinks: true });
        const badData = join(sandbox, `unreadable-home-${kind}-${modeTag}/data`);
        const badCur = join(sandbox, `unreadable-home-${kind}-${modeTag}/current`);
        mkdirSync(badData, { recursive: true, mode: 0o755 });
        writeFileSync(join(badData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
        symlinkSync(kind === "cutover" ? v1Release : v2Release, badCur);
        const badOps = join(sandbox, `unreadable-home-${kind}-${modeTag}.log`);
        const badSys = join(mockBin, `sys-unreadable-home-${kind}-${modeTag}`);
        writeFileSync(
          badSys,
          `#!/usr/bin/env bash
echo "systemctl $*" >> "${badOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
          { mode: 0o755 }
        );
        const badIndex = join(badRel, "dist/index.html");
        chmodSync(badIndex, badMode);
        try {
          assert.throws(() => {
            execFileSync(
              "bash",
              [join(kind === "cutover" ? repoRoot : v2Release, `deploy/vps/${kind}.sh`), badRel],
              {
                cwd: sandbox,
                env: { ...baseEnv, SHARED_DATA: badData, CURRENT_LINK: badCur, SYSTEMCTL_BIN: badSys },
                stdio: "pipe"
              }
            );
          });
          assert.equal(
            existsSync(badOps),
            false,
            `${kind}.sh MUST reject mode ${modeTag} dist/index.html in preflight BEFORE touching systemctl`
          );
          assert.equal(
            realpathSync(badCur),
            realpathSync(kind === "cutover" ? v1Release : v2Release),
            `${kind}.sh MUST leave current symlink untouched when dist/index.html has mode ${modeTag}`
          );
        } finally {
          chmodSync(badIndex, 0o644);
        }
      }
    }

    // 40) With NO prior v2/latest.json (HAD_PRIOR_LATEST=0), truncating products.json at readiness failure MUST abort recovery WITHOUT restarting services in BOTH cutover.sh & rollback.sh!
    for (const kind of ["cutover", "rollback"]) {
      const truncParent = join(sandbox, `trunc-v1-rec-${kind}`);
      const truncData = join(truncParent, "data");
      const truncCur = join(truncParent, "current");
      mkdirSync(truncData, { recursive: true, mode: 0o755 });
      writeFileSync(join(truncData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      symlinkSync(v1Release, truncCur);
      const truncOps = join(sandbox, `trunc-v1-rec-${kind}.log`);
      const truncSys = join(mockBin, `sys-trunc-v1-rec-${kind}`);
      writeFileSync(
        truncSys,
        `#!/usr/bin/env bash
echo "systemctl $*" >> "${truncOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  printf '{"schemaVersion":1,"products":[{"id":"cut' > "${truncData}/products.json"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
        { mode: 0o755 }
      );
      assert.throws(() => {
        execFileSync(
          "bash",
          [join(kind === "cutover" ? repoRoot : v2Release, `deploy/vps/${kind}.sh`), kind === "cutover" ? v2Release : v1Release],
          {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: truncData, CURRENT_LINK: truncCur, SYSTEMCTL_BIN: truncSys },
            stdio: "pipe"
          }
        );
      });
      assert.equal(
        existsSync(join(truncData, "v2/latest.json")),
        false,
        `${kind}.sh HAD_PRIOR_LATEST=0 recovery must still remove new v2/latest.json`
      );
      assert.equal(
        readFileSync(truncOps, "utf8").trim().split("\n").at(-1),
        "systemctl show -p ActiveState --value resnode-radar",
        `${kind}.sh HAD_PRIOR_LATEST=0 recovery MUST abort WITHOUT restarting services when products.json is truncated JSON`
      );
    }

    // 41) Duplicate product IDs in products.json (rejected by browser validV1Snapshot with SCHEMA) MUST abort HAD_PRIOR_LATEST=0 recovery WITHOUT restarting services in BOTH cutover & rollback, AND reject an ordinary rollback BEFORE stopping services!
    const dupIdPayload = {
      ...twoSrcPayload,
      products: [
        twoSrcPayload.products[0],
        { ...twoSrcPayload.products[1], id: twoSrcPayload.products[0].id }
      ]
    };
    const dupIdFile = join(sandbox, "dup-id-products.json");
    writeFileSync(dupIdFile, `${JSON.stringify(dupIdPayload)}\n`);
    for (const kind of ["cutover", "rollback"]) {
      const dupParent = join(sandbox, `dup-v1-rec-${kind}`);
      const dupData = join(dupParent, "data");
      const dupCur = join(dupParent, "current");
      mkdirSync(dupData, { recursive: true, mode: 0o755 });
      writeFileSync(join(dupData, "products.json"), `${JSON.stringify(twoSrcPayload)}\n`, { mode: 0o644 });
      symlinkSync(v1Release, dupCur);
      const dupOps = join(sandbox, `dup-v1-rec-${kind}.log`);
      const dupSys = join(mockBin, `sys-dup-v1-rec-${kind}`);
      writeFileSync(
        dupSys,
        `#!/usr/bin/env bash
echo "systemctl $*" >> "${dupOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  cp "${dupIdFile}" "${dupData}/products.json"
  exit 0
fi
if [[ "$1" == "is-active" ]]; then exit 1; fi
exit 0
`,
        { mode: 0o755 }
      );
      assert.throws(() => {
        execFileSync(
          "bash",
          [join(kind === "cutover" ? repoRoot : v2Release, `deploy/vps/${kind}.sh`), kind === "cutover" ? v2Release : v1Release],
          {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: dupData, CURRENT_LINK: dupCur, SYSTEMCTL_BIN: dupSys },
            stdio: "pipe"
          }
        );
      });
      assert.equal(existsSync(join(dupData, "v2/latest.json")), false, `${kind}.sh recovery must remove new v2/latest.json`);
      assert.equal(
        readFileSync(dupOps, "utf8").trim().split("\n").at(-1),
        "systemctl show -p ActiveState --value resnode-radar",
        `${kind}.sh HAD_PRIOR_LATEST=0 recovery MUST abort WITHOUT restarting services when products.json has duplicate product IDs`
      );
    }
    // Ordinary rollback with duplicate-ID products.json already on disk MUST fail closed in preflight BEFORE touching systemctl!
    const dupOrdParent = join(sandbox, "dup-ordinary-rb");
    const dupOrdData = join(dupOrdParent, "data");
    const dupOrdCur = join(dupOrdParent, "current");
    mkdirSync(dupOrdData, { recursive: true, mode: 0o755 });
    writeFileSync(join(dupOrdData, "products.json"), `${JSON.stringify(dupIdPayload)}\n`, { mode: 0o644 });
    symlinkSync(v2Release, dupOrdCur);
    const dupOrdOps = join(sandbox, "dup-ordinary-rb.log");
    const dupOrdSys = join(mockBin, "sys-dup-ordinary-rb");
    writeFileSync(
      dupOrdSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${dupOrdOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v1Release], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: dupOrdData, CURRENT_LINK: dupOrdCur, SYSTEMCTL_BIN: dupOrdSys },
        stdio: "pipe"
      });
    });
    assert.equal(existsSync(dupOrdOps), false, "Ordinary rollback MUST reject duplicate-ID products.json BEFORE touching systemctl");

    // 42) Missing homepage JS entry module referenced by dist/index.html MUST be rejected by BOTH cutover.sh (missing in release dist/static OR missing in SHARED_STATIC before reload) AND rollback.sh (missing in SHARED_STATIC even when release dist/static is intact)!
    const v2IndexHtml = readFileSync(join(v2Release, "dist/index.html"), "utf8");
    const entryMatch = v2IndexHtml.match(/<script\b[^>]*\bsrc="(\/static\/[^"]+)"/i);
    assert.ok(entryMatch, "Built v2 dist/index.html must reference a /static/ JS entry module");
    const entryRelSubpath = entryMatch[1].slice("/static/".length);
    // 42a) Cutover with JS entry removed from release dist/static -> fails preflight BEFORE systemctl
    const missingEntryRel = join(sandbox, "missing-entry-rel");
    cpSync(v2Release, missingEntryRel, { recursive: true, verbatimSymlinks: true });
    rmSync(join(missingEntryRel, "dist/static", entryRelSubpath));
    const missingEntryData = join(sandbox, "missing-entry-cutover/data");
    const missingEntryStatic = join(sandbox, "missing-entry-cutover/static");
    const missingEntryCur = join(sandbox, "missing-entry-cutover/current");
    mkdirSync(missingEntryData, { recursive: true, mode: 0o755 });
    mkdirSync(missingEntryStatic, { recursive: true, mode: 0o755 });
    writeFileSync(join(missingEntryData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
    symlinkSync(v1Release, missingEntryCur);
    const missingEntryOps = join(sandbox, "missing-entry-cutover.log");
    const missingEntrySys = join(mockBin, "sys-missing-entry-cutover");
    writeFileSync(
      missingEntrySys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${missingEntryOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), missingEntryRel], {
        cwd: sandbox,
        env: {
          ...baseEnv,
          SHARED_DATA: missingEntryData,
          SHARED_STATIC: missingEntryStatic,
          CURRENT_LINK: missingEntryCur,
          SYSTEMCTL_BIN: missingEntrySys
        },
        stdio: "pipe"
      });
    });
    assert.equal(existsSync(missingEntryOps), false, "Cutover MUST reject missing JS entry in release dist/static BEFORE touching systemctl");
    assert.equal(realpathSync(missingEntryCur), realpathSync(v1Release));

    // 42b) Rollback to built VPS release when release dist/static is INTACT but its counterpart JS entry is MISSING from SHARED_STATIC -> fails preflight BEFORE touching systemctl!
    const rbStaticParent = join(sandbox, "missing-entry-rb");
    const rbStaticData = join(rbStaticParent, "data");
    const rbStaticDir = join(rbStaticParent, "static");
    const rbStaticCur = join(rbStaticParent, "current");
    mkdirSync(rbStaticData, { recursive: true, mode: 0o755 });
    mkdirSync(rbStaticDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(rbStaticData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
    // Stage normally via cutover first so rbStaticDir has the full static tree, then delete ONLY the JS entry in rbStaticDir!
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v2Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: rbStaticData, SHARED_STATIC: rbStaticDir, CURRENT_LINK: rbStaticCur }
    });
    const stagedEntryPath = join(rbStaticDir, entryRelSubpath);
    const stagedEntryBackup = readFileSync(stagedEntryPath);
    rmSync(stagedEntryPath);
    assert.equal(existsSync(join(v2Release, "dist/static", entryRelSubpath)), true, "Release dist/static remains intact");
    const rbMissingOps = join(sandbox, "missing-entry-rb.log");
    const rbMissingSys = join(mockBin, "sys-missing-entry-rb");
    writeFileSync(
      rbMissingSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${rbMissingOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v2Release], {
        cwd: sandbox,
        env: {
          ...baseEnv,
          SHARED_DATA: rbStaticData,
          SHARED_STATIC: rbStaticDir,
          CURRENT_LINK: rbStaticCur,
          SYSTEMCTL_BIN: rbMissingSys
        },
        stdio: "pipe"
      });
    });
    assert.equal(existsSync(rbMissingOps), false, "Rollback MUST reject missing homepage JS entry in SHARED_STATIC BEFORE touching systemctl");
    // Restoring the staged JS entry allows rollback to succeed cleanly
    writeFileSync(stagedEntryPath, stagedEntryBackup, { mode: 0o644 });
    execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v2Release], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: rbStaticData, SHARED_STATIC: rbStaticDir, CURRENT_LINK: rbStaticCur }
    });

    // 43) Missing transitive ES module dependency (bootstrap.js -> ./app.js -> ../providers.js, mirroring legacy bc4488d) in SHARED_STATIC MUST fail rollback in preflight BEFORE touching systemctl, AND missing in release dist/static MUST fail cutover in preflight!
    const depRel = join(sandbox, "dep-chain-rel");
    cpSync(v1Release, depRel, { recursive: true, verbatimSymlinks: true });
    mkdirSync(join(depRel, "dist/static/revdep/src"), { recursive: true });
    writeFileSync(
      join(depRel, "dist/index.html"),
      '<!doctype html><script type="module" src="/static/revdep/src/bootstrap.js"></script>\n',
      { mode: 0o644 }
    );
    writeFileSync(join(depRel, "dist/static/revdep/src/bootstrap.js"), 'import "./app.js";\n', { mode: 0o644 });
    writeFileSync(join(depRel, "dist/static/revdep/src/app.js"), 'import { p } from "../providers.js";\nexport const x = p;\n', { mode: 0o644 });
    writeFileSync(join(depRel, "dist/static/revdep/providers.js"), "export const p = 1;\n", { mode: 0o644 });
    const depParent = join(sandbox, "dep-chain-env");
    const depData = join(depParent, "data");
    const depStatic = join(depParent, "static");
    const depCur = join(depParent, "current");
    mkdirSync(depData, { recursive: true, mode: 0o755 });
    mkdirSync(join(depStatic, "revdep/src"), { recursive: true, mode: 0o755 });
    writeFileSync(join(depData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
    cpSync(join(depRel, "dist/static/revdep"), join(depStatic, "revdep"), { recursive: true });
    symlinkSync(v2Release, depCur);
    // Remove ONLY SHARED_STATIC/revdep/src/app.js while leaving depRel and bootstrap.js intact!
    const stagedAppJs = join(depStatic, "revdep/src/app.js");
    const stagedAppBackup = readFileSync(stagedAppJs);
    rmSync(stagedAppJs);
    const depRbOps = join(sandbox, "dep-chain-rb.log");
    const depRbSys = join(mockBin, "sys-dep-chain-rb");
    writeFileSync(
      depRbSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${depRbOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), depRel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: depData, SHARED_STATIC: depStatic, CURRENT_LINK: depCur, SYSTEMCTL_BIN: depRbSys },
        stdio: "pipe"
      });
    });
    assert.equal(existsSync(depRbOps), false, "Rollback MUST reject missing transitive JS import (./app.js) in SHARED_STATIC BEFORE touching systemctl");
    // Restoring staged app.js allows rollback to succeed cleanly
    writeFileSync(stagedAppJs, stagedAppBackup, { mode: 0o644 });
    execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), depRel], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: depData, SHARED_STATIC: depStatic, CURRENT_LINK: depCur }
    });
    // Removing app.js from release dist/static also fails cutover in preflight BEFORE touching systemctl
    rmSync(join(depRel, "dist/static/revdep/src/app.js"));
    const depCutOps = join(sandbox, "dep-chain-cut.log");
    const depCutSys = join(mockBin, "sys-dep-chain-cut");
    writeFileSync(
      depCutSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${depCutOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), depRel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: depData, SHARED_STATIC: depStatic, CURRENT_LINK: depCur, SYSTEMCTL_BIN: depCutSys },
        stdio: "pipe"
      });
    });
    assert.equal(existsSync(depCutOps), false, "Cutover MUST reject missing transitive JS import in release dist/static BEFORE touching systemctl");

    // 44) Relative `./static/<rev>/...` homepage entry URL resolves to Nginx `/static/` alias (SHARED_STATIC) in BOTH rollback preflight AND post-stage cutover pre-reload!
    const relStaticRel = join(sandbox, "rel-static-url-rel");
    cpSync(v2Release, relStaticRel, { recursive: true, verbatimSymlinks: true });
    const relStaticHtml = v2IndexHtml.replace(entryMatch[1], `.${entryMatch[1]}`);
    assert.ok(relStaticHtml.includes(`src=".${entryMatch[1]}"`), "Homepage must use relative ./static/... entry URL");
    writeFileSync(join(relStaticRel, "dist/index.html"), relStaticHtml, { mode: 0o644 });
    const relStaticParent = join(sandbox, "rel-static-env");
    const relStaticData = join(relStaticParent, "data");
    const relStaticDir = join(relStaticParent, "static");
    const relStaticCur = join(relStaticParent, "current");
    mkdirSync(relStaticData, { recursive: true, mode: 0o755 });
    mkdirSync(relStaticDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(relStaticData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
    // Stage normally via cutover first
    execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), relStaticRel], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: relStaticData, SHARED_STATIC: relStaticDir, CURRENT_LINK: relStaticCur }
    });
    // 44a) Remove ONLY SHARED_STATIC entry (release dist/static still intact) -> rollback MUST fail in preflight BEFORE touching systemctl!
    rmSync(join(relStaticDir, entryRelSubpath));
    const relRbOps = join(sandbox, "rel-static-rb.log");
    const relRbSys = join(mockBin, "sys-rel-static-rb");
    writeFileSync(
      relRbSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${relRbOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), relStaticRel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: relStaticData, SHARED_STATIC: relStaticDir, CURRENT_LINK: relStaticCur, SYSTEMCTL_BIN: relRbSys },
        stdio: "pipe"
      });
    });
    assert.equal(existsSync(relRbOps), false, "Rollback MUST map ./static/... to SHARED_STATIC and fail BEFORE touching systemctl");
    // 44b) Cutover where SHARED_STATIC entry disappears immediately after staging (during start resnode-radar) -> MUST fail before nginx reload and restore current!
    symlinkSync(v1Release, join(relStaticParent, "current-cut"));
    const relCutCur = join(relStaticParent, "current-cut");
    const relCutOps = join(sandbox, "rel-static-cut.log");
    const relCutSys = join(mockBin, "sys-rel-static-cut");
    writeFileSync(
      relCutSys,
      `#!/usr/bin/env bash
echo "systemctl $*" >> "${relCutOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  rm -f "${join(relStaticDir, entryRelSubpath)}"
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );
    assert.throws(() => {
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), relStaticRel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: relStaticData, SHARED_STATIC: relStaticDir, CURRENT_LINK: relCutCur, SYSTEMCTL_BIN: relCutSys },
        stdio: "pipe"
      });
    });
    assert.doesNotMatch(readFileSync(relCutOps, "utf8"), /reload nginx/, "Cutover MUST NOT reload nginx when ./static/... entry is missing from SHARED_STATIC");
    assert.equal(realpathSync(relCutCur), realpathSync(v1Release), "Cutover recovery must restore previous current symlink");

    // 45) Dynamic template-literal JS import (`import(\`./app.js\`)`) AND compact CSS `@import"./audit-imported.css";` MUST be enforced by BOTH cutover.sh & rollback.sh!
    const tplRel = join(sandbox, "tpl-css-rel");
    cpSync(v1Release, tplRel, { recursive: true, verbatimSymlinks: true });
    mkdirSync(join(tplRel, "dist/static/revtpl/src"), { recursive: true });
    writeFileSync(
      join(tplRel, "dist/index.html"),
      '<!doctype html><link rel="stylesheet" href="/static/revtpl/src/main.css"><script type="module" src="/static/revtpl/src/bootstrap.js"></script>\n',
      { mode: 0o644 }
    );
    writeFileSync(
      join(tplRel, "dist/static/revtpl/src/bootstrap.js"),
      "const { mountApp } = await import(`./app.js`); mountApp();\n",
      { mode: 0o644 }
    );
    writeFileSync(join(tplRel, "dist/static/revtpl/src/app.js"), "export function mountApp() {}\n", { mode: 0o644 });
    writeFileSync(join(tplRel, "dist/static/revtpl/src/main.css"), '@import"./audit-imported.css";body{color:#fff}\n', { mode: 0o644 });
    writeFileSync(join(tplRel, "dist/static/revtpl/src/audit-imported.css"), ".ok{display:block}\n", { mode: 0o644 });
    const tplEnvDir = join(sandbox, "tpl-css-env");
    const tplData = join(tplEnvDir, "data");
    const tplStatic = join(tplEnvDir, "static");
    const tplCur = join(tplEnvDir, "current");
    mkdirSync(tplData, { recursive: true, mode: 0o755 });
    mkdirSync(tplStatic, { recursive: true, mode: 0o755 });
    writeFileSync(join(tplData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
    cpSync(join(tplRel, "dist/static/revtpl"), join(tplStatic, "revtpl"), { recursive: true });
    symlinkSync(v2Release, tplCur);
    for (const [tag, relTarget] of [
      ["tpl-import", "revtpl/src/app.js"],
      ["compact-css-import", "revtpl/src/audit-imported.css"]
    ]) {
      const sharedTarget = join(tplStatic, relTarget);
      const savedShared = readFileSync(sharedTarget);
      rmSync(sharedTarget);
      const rbLog = join(sandbox, `tpl-rb-${tag}.log`);
      const rbSys = join(mockBin, `sys-tpl-rb-${tag}`);
      writeFileSync(rbSys, `#!/usr/bin/env bash\necho "systemctl $*" >> "${rbLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\n`, { mode: 0o755 });
      assert.throws(() => {
        execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), tplRel], {
          cwd: sandbox,
          env: { ...baseEnv, SHARED_DATA: tplData, SHARED_STATIC: tplStatic, CURRENT_LINK: tplCur, SYSTEMCTL_BIN: rbSys },
          stdio: "pipe"
        });
      });
      assert.equal(existsSync(rbLog), false, `Rollback MUST reject missing ${tag} in SHARED_STATIC BEFORE systemctl`);
      writeFileSync(sharedTarget, savedShared, { mode: 0o644 });

      const relLocalTarget = join(tplRel, "dist/static", relTarget);
      const savedLocal = readFileSync(relLocalTarget);
      rmSync(relLocalTarget);
      const cutLog = join(sandbox, `tpl-cut-${tag}.log`);
      const cutSys = join(mockBin, `sys-tpl-cut-${tag}`);
      writeFileSync(cutSys, `#!/usr/bin/env bash\necho "systemctl $*" >> "${cutLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\n`, { mode: 0o755 });
      assert.throws(() => {
        execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), tplRel], {
          cwd: sandbox,
          env: { ...baseEnv, SHARED_DATA: tplData, SHARED_STATIC: tplStatic, CURRENT_LINK: tplCur, SYSTEMCTL_BIN: cutSys },
          stdio: "pipe"
        });
      });
      assert.equal(existsSync(cutLog), false, `Cutover MUST reject missing ${tag} in release dist/static BEFORE systemctl`);
      writeFileSync(relLocalTarget, savedLocal, { mode: 0o644 });
    }
    // Restored files allow rollback to succeed cleanly
    execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), tplRel], {
      cwd: sandbox,
      env: { ...baseEnv, SHARED_DATA: tplData, SHARED_STATIC: tplStatic, CURRENT_LINK: tplCur }
    });

    // 46) Absolute same-origin homepage entry URL (`https://vpsld.com/static/...` and `//vpsld.com/static/...`) MUST be resolved and enforced against dist/static (cutover) and SHARED_STATIC (rollback)!
    for (const [originTag, originPrefix] of [
      ["https-same-origin", "https://vpsld.com"],
      ["proto-rel-same-origin", "//vpsld.com"]
    ]) {
      const absRel = join(sandbox, `abs-origin-${originTag}-rel`);
      cpSync(v1Release, absRel, { recursive: true, verbatimSymlinks: true });
      mkdirSync(join(absRel, "dist/static/revabs/src"), { recursive: true });
      writeFileSync(
        join(absRel, "dist/index.html"),
        `<!doctype html><script type="module" src="${originPrefix}/static/revabs/src/bootstrap.js"></script>\n`,
        { mode: 0o644 }
      );
      writeFileSync(join(absRel, "dist/static/revabs/src/bootstrap.js"), "console.log('ok');\n", { mode: 0o644 });
      const absEnvDir = join(sandbox, `abs-origin-${originTag}-env`);
      const absData = join(absEnvDir, "data");
      const absStatic = join(absEnvDir, "static");
      const absCur = join(absEnvDir, "current");
      mkdirSync(absData, { recursive: true, mode: 0o755 });
      mkdirSync(absStatic, { recursive: true, mode: 0o755 });
      writeFileSync(join(absData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      cpSync(join(absRel, "dist/static/revabs"), join(absStatic, "revabs"), { recursive: true });
      symlinkSync(v2Release, absCur);

      // Remove ONLY SHARED_STATIC bootstrap -> rollback MUST fail BEFORE touching systemctl
      const sharedBoot = join(absStatic, "revabs/src/bootstrap.js");
      const savedSharedBoot = readFileSync(sharedBoot);
      rmSync(sharedBoot);
      const rbLog = join(sandbox, `abs-rb-${originTag}.log`);
      const rbSys = join(mockBin, `sys-abs-rb-${originTag}`);
      writeFileSync(rbSys, `#!/usr/bin/env bash\necho "systemctl $*" >> "${rbLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\n`, { mode: 0o755 });
      assert.throws(() => {
        execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), absRel], {
          cwd: sandbox,
          env: { ...baseEnv, SHARED_DATA: absData, SHARED_STATIC: absStatic, CURRENT_LINK: absCur, SYSTEMCTL_BIN: rbSys },
          stdio: "pipe"
        });
      });
      assert.equal(existsSync(rbLog), false, `Rollback MUST reject missing ${originTag} bootstrap in SHARED_STATIC BEFORE systemctl`);
      writeFileSync(sharedBoot, savedSharedBoot, { mode: 0o644 });

      // Remove ONLY release dist/static bootstrap -> cutover MUST fail BEFORE touching systemctl
      const localBoot = join(absRel, "dist/static/revabs/src/bootstrap.js");
      const savedLocalBoot = readFileSync(localBoot);
      rmSync(localBoot);
      const cutLog = join(sandbox, `abs-cut-${originTag}.log`);
      const cutSys = join(mockBin, `sys-abs-cut-${originTag}`);
      writeFileSync(cutSys, `#!/usr/bin/env bash\necho "systemctl $*" >> "${cutLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\n`, { mode: 0o755 });
      assert.throws(() => {
        execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), absRel], {
          cwd: sandbox,
          env: { ...baseEnv, SHARED_DATA: absData, SHARED_STATIC: absStatic, CURRENT_LINK: absCur, SYSTEMCTL_BIN: cutSys },
          stdio: "pipe"
        });
      });
      assert.equal(existsSync(cutLog), false, `Cutover MUST reject missing ${originTag} bootstrap in dist/static BEFORE systemctl`);
      writeFileSync(localBoot, savedLocalBoot, { mode: 0o644 });

      // Restored file succeeds cleanly on rollback
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), absRel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: absData, SHARED_STATIC: absStatic, CURRENT_LINK: absCur }
      });
    }

    // 47) Domain 1 v18 regressions:
    //   (a) Inline <script type="module"> importing a missing same-origin module (and inline <style> @import) MUST fail closed on BOTH cutover.sh and rollback.sh!
    //   (b) External CDN <base href="https://cdn.example.com/assets/"> with relative src="bootstrap.js" MUST succeed on BOTH cutover.sh and rollback.sh without demanding local dist/bootstrap.js!
    {
      const inlRel = join(sandbox, "inline-mod-rel");
      cpSync(v1Release, inlRel, { recursive: true, verbatimSymlinks: true });
      mkdirSync(join(inlRel, "dist/static/revinl/src"), { recursive: true });
      writeFileSync(
        join(inlRel, "dist/index.html"),
        '<!doctype html><head><style>@import "/static/revinl/src/theme.css";</style></head><body><script type="module">import "/static/revinl/src/bootstrap.js";</script></body>\n',
        { mode: 0o644 }
      );
      writeFileSync(join(inlRel, "dist/static/revinl/src/bootstrap.js"), "console.log('ok');\n", { mode: 0o644 });
      writeFileSync(join(inlRel, "dist/static/revinl/src/theme.css"), "body{color:#fff}\n", { mode: 0o644 });
      const inlEnvDir = join(sandbox, "inline-mod-env");
      const inlData = join(inlEnvDir, "data");
      const inlStatic = join(inlEnvDir, "static");
      const inlCur = join(inlEnvDir, "current");
      mkdirSync(inlData, { recursive: true, mode: 0o755 });
      mkdirSync(inlStatic, { recursive: true, mode: 0o755 });
      writeFileSync(join(inlData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      cpSync(join(inlRel, "dist/static/revinl"), join(inlStatic, "revinl"), { recursive: true });
      symlinkSync(v2Release, inlCur);

      for (const [tag, relSub] of [
        ["inline-js-module", "revinl/src/bootstrap.js"],
        ["inline-style-import", "revinl/src/theme.css"]
      ]) {
        const shTarget = join(inlStatic, relSub);
        const savedSh = readFileSync(shTarget);
        rmSync(shTarget);
        const rbLog = join(sandbox, `inl-rb-${tag}.log`);
        const rbSys = join(mockBin, `sys-inl-rb-${tag}`);
        writeFileSync(rbSys, `#!/usr/bin/env bash\necho "systemctl $*" >> "${rbLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\n`, { mode: 0o755 });
        assert.throws(() => {
          execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), inlRel], {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: inlData, SHARED_STATIC: inlStatic, CURRENT_LINK: inlCur, SYSTEMCTL_BIN: rbSys },
            stdio: "pipe"
          });
        });
        assert.equal(existsSync(rbLog), false, `Rollback MUST reject missing ${tag} BEFORE systemctl`);
        writeFileSync(shTarget, savedSh, { mode: 0o644 });

        const locTarget = join(inlRel, "dist/static", relSub);
        const savedLoc = readFileSync(locTarget);
        rmSync(locTarget);
        const cutLog = join(sandbox, `inl-cut-${tag}.log`);
        const cutSys = join(mockBin, `sys-inl-cut-${tag}`);
        writeFileSync(cutSys, `#!/usr/bin/env bash\necho "systemctl $*" >> "${cutLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\n`, { mode: 0o755 });
        assert.throws(() => {
          execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), inlRel], {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: inlData, SHARED_STATIC: inlStatic, CURRENT_LINK: inlCur, SYSTEMCTL_BIN: cutSys },
            stdio: "pipe"
          });
        });
        assert.equal(existsSync(cutLog), false, `Cutover MUST reject missing ${tag} BEFORE systemctl`);
        writeFileSync(locTarget, savedLoc, { mode: 0o644 });
      }

      // Restored inline module & style pass cleanly
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), inlRel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: inlData, SHARED_STATIC: inlStatic, CURRENT_LINK: inlCur }
      });

      // (b) External CDN <base href> with relative src="bootstrap.js" MUST NOT block cutover or rollback
      const cdnBaseRel = join(sandbox, "cdn-base-rel");
      cpSync(v1Release, cdnBaseRel, { recursive: true, verbatimSymlinks: true });
      writeFileSync(
        join(cdnBaseRel, "dist/index.html"),
        '<!doctype html><head><base href="https://cdn.example.com/assets/"></head><body><script type="module" src="bootstrap.js"></script></body>\n',
        { mode: 0o644 }
      );
      const cdnEnvDir = join(sandbox, "cdn-base-env");
      const cdnData = join(cdnEnvDir, "data");
      const cdnStatic = join(cdnEnvDir, "static");
      const cdnCur = join(cdnEnvDir, "current");
      mkdirSync(cdnData, { recursive: true, mode: 0o755 });
      mkdirSync(cdnStatic, { recursive: true, mode: 0o755 });
      writeFileSync(join(cdnData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      symlinkSync(v2Release, cdnCur);

      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), cdnBaseRel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: cdnData, SHARED_STATIC: cdnStatic, CURRENT_LINK: cdnCur }
      });

      // Also verify cutover.sh accepts CDN <base href> on a v2 release candidate
      const cdnV2Rel = join(sandbox, "cdn-base-v2-rel");
      cpSync(v2Release, cdnV2Rel, { recursive: true, verbatimSymlinks: true });
      writeFileSync(
        join(cdnV2Rel, "dist/index.html"),
        '<!doctype html><head><base href="https://cdn.example.com/assets/"></head><body><script type="module" src="bootstrap.js"></script></body>\n',
        { mode: 0o644 }
      );
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), cdnV2Rel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: cdnData, SHARED_STATIC: cdnStatic, CURRENT_LINK: cdnCur }
      });
    }

    // 48) Domain 1 v19 regressions & live SEO cache invalidation:
    //   (a) Inline <script type="module"> closed by `</script >` (whitespace before `>`) MUST still be scanned and fail closed when its import is missing.
    //   (b) Inert `<template><base href="https://cdn.example.com/assets/"></template>` MUST be ignored so relative local scripts are still verified.
    //   (c) Inline CSS `content: "url(example.png)"` MUST NOT trigger false-positive missing asset errors.
    //   (d) Stale `$SHARED_DATA/seo` cache MUST be cleared on successful cutover/rollback so Nginx falls back cleanly to the new release's dist/.
    {
      const v19Rel = join(sandbox, "v19-html5-rel");
      cpSync(v1Release, v19Rel, { recursive: true, verbatimSymlinks: true });
      mkdirSync(join(v19Rel, "dist/static/revv19/src"), { recursive: true });
      writeFileSync(join(v19Rel, "dist/static/revv19/src/bootstrap.js"), "console.log('ok');\n", { mode: 0o644 });
      const v19EnvDir = join(sandbox, "v19-html5-env");
      const v19Data = join(v19EnvDir, "data");
      const v19Static = join(v19EnvDir, "static");
      const v19Cur = join(v19EnvDir, "current");
      mkdirSync(v19Data, { recursive: true, mode: 0o755 });
      mkdirSync(v19Static, { recursive: true, mode: 0o755 });
      writeFileSync(join(v19Data, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      cpSync(join(v19Rel, "dist/static/revv19"), join(v19Static, "revv19"), { recursive: true });
      symlinkSync(v2Release, v19Cur);

      const failCases = [
        [
          "spaced-close-script",
          '<!doctype html><body><script type="module">import "/static/revv19/src/bootstrap.js";</script ></body>\n'
        ],
        [
          "template-inert-base",
          '<!doctype html><head><template><base href="https://cdn.example.com/assets/"></template></head><body><script type="module" src="static/revv19/src/bootstrap.js"></script></body>\n'
        ]
      ];
      for (const [tag, htmlBody] of failCases) {
        writeFileSync(join(v19Rel, "dist/index.html"), htmlBody, { mode: 0o644 });

        const shBoot = join(v19Static, "revv19/src/bootstrap.js");
        const savedSh = readFileSync(shBoot);
        rmSync(shBoot);
        const rbLog = join(sandbox, `v19-rb-${tag}.log`);
        const rbSys = join(mockBin, `sys-v19-rb-${tag}`);
        writeFileSync(rbSys, `#!/usr/bin/env bash\necho "systemctl $*" >> "${rbLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\n`, { mode: 0o755 });
        assert.throws(() => {
          execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v19Rel], {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: v19Data, SHARED_STATIC: v19Static, CURRENT_LINK: v19Cur, SYSTEMCTL_BIN: rbSys },
            stdio: "pipe"
          });
        });
        assert.equal(existsSync(rbLog), false, `Rollback MUST reject missing module for ${tag} BEFORE systemctl`);
        writeFileSync(shBoot, savedSh, { mode: 0o644 });

        const locBoot = join(v19Rel, "dist/static/revv19/src/bootstrap.js");
        const savedLoc = readFileSync(locBoot);
        rmSync(locBoot);
        const cutLog = join(sandbox, `v19-cut-${tag}.log`);
        const cutSys = join(mockBin, `sys-v19-cut-${tag}`);
        writeFileSync(cutSys, `#!/usr/bin/env bash\necho "systemctl $*" >> "${cutLog}"\nif [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi\n`, { mode: 0o755 });
        assert.throws(() => {
          execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v19Rel], {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: v19Data, SHARED_STATIC: v19Static, CURRENT_LINK: v19Cur, SYSTEMCTL_BIN: cutSys },
            stdio: "pipe"
          });
        });
        assert.equal(existsSync(cutLog), false, `Cutover MUST reject missing module for ${tag} BEFORE systemctl`);
        writeFileSync(locBoot, savedLoc, { mode: 0o644 });
      }

      // (c) Inline CSS content: "url(example.png)" MUST NOT block valid release, AND (d) stale data/seo cache is cleared on rollback & cutover
      writeFileSync(
        join(v19Rel, "dist/index.html"),
        '<!doctype html><head><style>.badge::after{content:"url(example.png)";color:#fff}</style></head><body><script type="module">import "/static/revv19/src/bootstrap.js";</script ></body>\n',
        { mode: 0o644 }
      );
      mkdirSync(join(v19Data, "seo/vps/qqpw"), { recursive: true, mode: 0o755 });
      writeFileSync(join(v19Data, "seo/vps/qqpw/index.html"), "stale-v2-seo", { mode: 0o644 });
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v19Rel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: v19Data, SHARED_STATIC: v19Static, CURRENT_LINK: v19Cur }
      });
      assert.equal(existsSync(join(v19Data, "seo")), false, "Rollback MUST clear stale shared data/seo cache");

      const v19V2Rel = join(sandbox, "v19-css-v2-rel");
      cpSync(v2Release, v19V2Rel, { recursive: true, verbatimSymlinks: true });
      writeFileSync(
        join(v19V2Rel, "dist/index.html"),
        '<!doctype html><head><style>.badge::after{content:"url(example.png)"}</style></head><body>ok</body>\n',
        { mode: 0o644 }
      );
      mkdirSync(join(v19Data, "seo/vps/qqpw"), { recursive: true, mode: 0o755 });
      writeFileSync(join(v19Data, "seo/vps/qqpw/index.html"), "stale-prev-seo", { mode: 0o644 });
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v19V2Rel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: v19Data, SHARED_STATIC: v19Static, CURRENT_LINK: v19Cur }
      });
      assert.equal(existsSync(join(v19Data, "seo")), false, "Cutover MUST clear stale shared data/seo cache");

      const nginxConf = readFileSync(join(repoRoot, "deploy/vps/nginx-https.conf"), "utf8");
      assert.match(nginxConf, /location = \/sitemap\.xml\s*\{[\s\S]*?root \/var\/lib\/resnode-radar\/data\/seo;[\s\S]*?try_files \/sitemap\.xml @dist_fallback;/);
      assert.match(nginxConf, /location ~ "\^\/\[a-zA-Z0-9-\]\{8,128\}\\\.txt\$"\s*\{[\s\S]*?root \/var\/lib\/resnode-radar\/data\/seo;[\s\S]*?try_files \$uri @dist_fallback;/);
      assert.match(nginxConf, /location ~ \^\/\(\?:vps\|topic\|vs\|en\)\(\?:\/\.\*\)\?\$\s*\{[\s\S]*?root \/var\/lib\/resnode-radar\/data\/seo;[\s\S]*?try_files \$uri \$uri\/ @dist_fallback;/);
    }

    // 49) Domain 1 v20 regressions:
    //   (a) Unquoted CSS hex escape `url(brand\2d avatar.png)` resolves to `brand-avatar.png` on BOTH cutover.sh and rollback.sh.
    //   (b) Failed cutover/rollback AFTER candidate writes new data/seo + data/llms*.txt MUST stop candidate, discard candidate SEO/GEO, and restore prior SEO/GEO (or absence).
    //   (c) Successful rollback to legacy release MUST clear stale v2 data/llms.txt & data/llms-full.txt alongside data/seo.
    {
      const v20Data = join(sandbox, "v20-data");
      const v20Static = join(sandbox, "v20-static");
      const v20Cur = join(sandbox, "v20-current");
      mkdirSync(v20Data, { recursive: true, mode: 0o755 });
      mkdirSync(v20Static, { recursive: true, mode: 0o755 });
      writeFileSync(join(v20Data, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });

      const v20Rel = join(sandbox, "v20-css-hex-rel");
      cpSync(v2Release, v20Rel, { recursive: true, verbatimSymlinks: true });
      writeFileSync(join(v20Rel, "dist/brand-avatar.png"), "png-bytes", { mode: 0o644 });
      writeFileSync(
        join(v20Rel, "dist/index.html"),
        '<!doctype html><head><style>.logo{background:url(brand\\2d avatar.png)}</style></head><body>ok</body>\n',
        { mode: 0o644 }
      );
      symlinkSync(v1Release, v20Cur);

      // (a) Unquoted CSS hex escape passes cutover
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v20Rel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: v20Data, SHARED_STATIC: v20Static, CURRENT_LINK: v20Cur }
      });

      // (b) Failed rollback & cutover where candidate writes new seo/ + llms*.txt before nginx reload fails
      for (const withPrior of [true, false]) {
        rmSync(join(v20Data, "seo"), { recursive: true, force: true });
        rmSync(join(v20Data, "llms.txt"), { force: true });
        rmSync(join(v20Data, "llms-full.txt"), { force: true });
        if (withPrior) {
          mkdirSync(join(v20Data, "seo/vps/qqpw"), { recursive: true, mode: 0o755 });
          writeFileSync(join(v20Data, "seo/vps/qqpw/index.html"), "PRIOR-SEO", { mode: 0o644 });
          writeFileSync(join(v20Data, "llms.txt"), "PRIOR-LLMS", { mode: 0o644 });
          writeFileSync(join(v20Data, "llms-full.txt"), "PRIOR-LLMS-FULL", { mode: 0o644 });
        }
        const failReloadSys = join(mockBin, `sys-v20-cand-seo-${withPrior ? "prior" : "none"}`);
        writeFileSync(
          failReloadSys,
          `#!/usr/bin/env bash
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  mkdir -p "${v20Data}/seo/vps/qqpw"
  printf '%s' "CANDIDATE-SEO" > "${v20Data}/seo/vps/qqpw/index.html"
  printf '%s' "CANDIDATE-LLMS" > "${v20Data}/llms.txt"
  printf '%s' "CANDIDATE-LLMS-FULL" > "${v20Data}/llms-full.txt"
  exit 0
fi
if [[ "$1" == "reload" && "$2" == "nginx" ]]; then
  exit 1
fi
exit 0
`,
          { mode: 0o755 }
        );
        assert.throws(() => {
          execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v20Rel], {
            cwd: sandbox,
            env: { ...baseEnv, SHARED_DATA: v20Data, SHARED_STATIC: v20Static, CURRENT_LINK: v20Cur, SYSTEMCTL_BIN: failReloadSys },
            stdio: "pipe"
          });
        });
        if (withPrior) {
          assert.equal(readFileSync(join(v20Data, "seo/vps/qqpw/index.html"), "utf8"), "PRIOR-SEO");
          assert.equal(readFileSync(join(v20Data, "llms.txt"), "utf8"), "PRIOR-LLMS");
          assert.equal(readFileSync(join(v20Data, "llms-full.txt"), "utf8"), "PRIOR-LLMS-FULL");
        } else {
          assert.equal(existsSync(join(v20Data, "seo")), false);
          assert.equal(existsSync(join(v20Data, "llms.txt")), false);
          assert.equal(existsSync(join(v20Data, "llms-full.txt")), false);
        }
      }

      // (c) Successful rollback to legacy v1 clears stale v2 llms.txt & llms-full.txt alongside data/seo
      mkdirSync(join(v20Data, "seo/vps/qqpw"), { recursive: true, mode: 0o755 });
      writeFileSync(join(v20Data, "seo/vps/qqpw/index.html"), "V2-SEO", { mode: 0o644 });
      writeFileSync(join(v20Data, "llms.txt"), "V2-LLMS-WITH-PULSE", { mode: 0o644 });
      writeFileSync(join(v20Data, "llms-full.txt"), "V2-LLMS-FULL-WITH-PULSE", { mode: 0o644 });
      const v20Legacy = join(sandbox, "v20-legacy-hex");
      cpSync(v1Release, v20Legacy, { recursive: true, verbatimSymlinks: true });
      writeFileSync(join(v20Legacy, "dist/brand-avatar.png"), "png-bytes", { mode: 0o644 });
      writeFileSync(
        join(v20Legacy, "dist/index.html"),
        '<!doctype html><head><style>.logo{background:url(brand\\2d avatar.png)}</style></head><body>ok</body>\n',
        { mode: 0o644 }
      );
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v20Legacy], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: v20Data, SHARED_STATIC: v20Static, CURRENT_LINK: v20Cur }
      });
      assert.equal(existsSync(join(v20Data, "seo")), false);
      assert.equal(existsSync(join(v20Data, "llms.txt")), false);
      assert.equal(existsSync(join(v20Data, "llms-full.txt")), false);

      // 50) Domain 1 v21 regressions:
      //   (a) Symlinked live caches (seo, llms.txt, llms-full.txt) MUST be cleared on legacy rollback (leaving targets untouched).
      //   (b) Partial stash failure on llms.txt MUST preserve untouched llms-full.txt and restore stashed seo.
      //   (c) Unconfirmed candidate stop MUST preserve latest + all 3 cache backups without deleting them.
      //   (d) Failed llms.txt restore rename MUST abort BEFORE restarting prior services.
      const symTargetDir = join(sandbox, "v21-sym-targets");
      mkdirSync(join(symTargetDir, "seo-real"), { recursive: true, mode: 0o755 });
      writeFileSync(join(symTargetDir, "llms-real.txt"), "V2-SYM-LLMS", { mode: 0o644 });
      writeFileSync(join(symTargetDir, "llms-full-real.txt"), "V2-SYM-LLMS-FULL", { mode: 0o644 });
      symlinkSync(join(symTargetDir, "seo-real"), join(v20Data, "seo"));
      symlinkSync(join(symTargetDir, "llms-real.txt"), join(v20Data, "llms.txt"));
      symlinkSync(join(symTargetDir, "llms-full-real.txt"), join(v20Data, "llms-full.txt"));
      execFileSync("bash", [join(v2Release, "deploy/vps/rollback.sh"), v20Legacy], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: v20Data, SHARED_STATIC: v20Static, CURRENT_LINK: v20Cur }
      });
      assert.equal(readdirSync(v20Data).some((n) => n === "seo" || n === "llms.txt" || n === "llms-full.txt"), false, "Symlinked caches MUST be cleared on legacy rollback");
      assert.equal(readFileSync(join(symTargetDir, "llms-real.txt"), "utf8"), "V2-SYM-LLMS", "Symlink target file MUST remain intact");

      // (b) Partial stash failure on llms.txt preserves untouched llms-full.txt (canonical path avoids /var vs /private/var mismatch)
      const v21Data = join(sandbox, "v21-partial-data");
      mkdirSync(join(v21Data, "seo"), { recursive: true, mode: 0o755 });
      const v21RealData = realpathSync(v21Data);
      writeFileSync(join(v21Data, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      writeFileSync(join(v21Data, "seo/sitemap.xml"), "PRIOR-SITEMAP", { mode: 0o644 });
      writeFileSync(join(v21Data, "llms.txt"), "PRIOR-LLMS", { mode: 0o644 });
      writeFileSync(join(v21Data, "llms-full.txt"), "UNTOUCHED-LLMS-FULL", { mode: 0o644 });
      const v21Cur = join(sandbox, "v21-cur");
      symlinkSync(v2Release, v21Cur);
      const failLlmsStashBin = join(sandbox, "v21-mv-fail-bin");
      mkdirSync(failLlmsStashBin, { recursive: true, mode: 0o755 });
      writeFileSync(
        join(failLlmsStashBin, "mv"),
        `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == "${v21Data}/llms.txt" || "$arg" == "${v21RealData}/llms.txt" ]]; then
    exit 1
  fi
done
exec /bin/mv "$@"
`,
        { mode: 0o755 }
      );
      assert.throws(() => {
        execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v20Rel], {
          cwd: sandbox,
          env: {
            ...baseEnv,
            PATH: `${failLlmsStashBin}:${baseEnv.PATH || process.env.PATH}`,
            SHARED_DATA: v21Data,
            SHARED_STATIC: v20Static,
            CURRENT_LINK: v21Cur
          },
          stdio: "pipe"
        });
      });
      assert.equal(readFileSync(join(v21Data, "seo/sitemap.xml"), "utf8"), "PRIOR-SITEMAP", "Stashed seo MUST be restored on partial stash failure");
      assert.equal(readFileSync(join(v21Data, "llms.txt"), "utf8"), "PRIOR-LLMS");
      assert.equal(readFileSync(join(v21Data, "llms-full.txt"), "utf8"), "UNTOUCHED-LLMS-FULL", "Untouched llms-full.txt MUST NOT be deleted on partial stash failure");

      // (c) Unconfirmed candidate stop preserves latest + all 3 cache backups
      const stopFailSys = join(mockBin, "sys-v21-stop-fail");
      const stopCountFile = join(sandbox, "v21-stop-count");
      writeFileSync(
        stopFailSys,
        `#!/usr/bin/env bash
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "stop" && "$2" == "resnode-radar" ]]; then
  c=0; [[ -f "${stopCountFile}" ]] && c=$(cat "${stopCountFile}")
  c=$((c + 1)); echo "$c" > "${stopCountFile}"
  if (( c >= 2 )); then exit 1; fi
  exit 0
fi
if [[ "$1" == "reload" && "$2" == "nginx" ]]; then exit 1; fi
exit 0
`,
        { mode: 0o755 }
      );
      // Seed a prior v2/latest.json first
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v20Rel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: v21Data, SHARED_STATIC: v20Static, CURRENT_LINK: v21Cur }
      });
      mkdirSync(join(v21Data, "seo"), { recursive: true, mode: 0o755 });
      writeFileSync(join(v21Data, "seo/sitemap.xml"), "KEEP-BACKUP-SEO", { mode: 0o644 });
      writeFileSync(join(v21Data, "llms.txt"), "KEEP-BACKUP-LLMS", { mode: 0o644 });
      writeFileSync(join(v21Data, "llms-full.txt"), "KEEP-BACKUP-FULL", { mode: 0o644 });
      assert.throws(() => {
        execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v20Rel], {
          cwd: sandbox,
          env: { ...baseEnv, SHARED_DATA: v21Data, SHARED_STATIC: v20Static, CURRENT_LINK: v21Cur, SYSTEMCTL_BIN: stopFailSys },
          stdio: "pipe"
        });
      });
      assert.equal(readdirSync(join(v21Data, "v2")).some((n) => n.startsWith(".latest.pre-cutover.")), true, "Unconfirmed stop MUST preserve latest backup");
      assert.equal(readdirSync(v21Data).some((n) => n.startsWith(".seo.pre-cutover.")), true, "Unconfirmed stop MUST preserve seo backup");
      assert.equal(readdirSync(v21Data).some((n) => n.startsWith(".llms.txt.pre-cutover.")), true, "Unconfirmed stop MUST preserve llms.txt backup");
      assert.equal(readdirSync(v21Data).some((n) => n.startsWith(".llms-full.txt.pre-cutover.")), true, "Unconfirmed stop MUST preserve llms-full.txt backup");

      // (d) Domain 1 v22 & Domain 2 v20: SIGTERM immediately after mv seo completes (before STASHED_SEO=1) MUST still restore seo & preserve llms*.txt!
      const v22Data = join(sandbox, "v22-sigterm-data");
      mkdirSync(join(v22Data, "seo"), { recursive: true, mode: 0o755 });
      const v22RealData = realpathSync(v22Data);
      writeFileSync(join(v22Data, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      writeFileSync(join(v22Data, "seo/sitemap.xml"), "SIG-PRIOR-SITEMAP", { mode: 0o644 });
      writeFileSync(join(v22Data, "llms.txt"), "SIG-PRIOR-LLMS", { mode: 0o644 });
      writeFileSync(join(v22Data, "llms-full.txt"), "SIG-PRIOR-FULL", { mode: 0o644 });
      const v22Cur = join(sandbox, "v22-cur");
      symlinkSync(v2Release, v22Cur);
      const sigtermAfterSeoMvBin = join(sandbox, "v22-sigterm-mv-bin");
      mkdirSync(sigtermAfterSeoMvBin, { recursive: true, mode: 0o755 });
      const sigMarker = join(sandbox, "v22-seo-renamed.marker");
      writeFileSync(
        join(sigtermAfterSeoMvBin, "mv"),
        `#!/usr/bin/env bash
is_seo_stash=0
if [[ "$1" == "${v22Data}/seo" || "$1" == "${v22RealData}/seo" ]]; then
  is_seo_stash=1
fi
/bin/mv "$@"
rc=$?
if [[ "$is_seo_stash" -eq 1 && "$rc" -eq 0 ]]; then
  echo "renamed" > "${sigMarker}"
  sleep 5
fi
exit "$rc"
`,
        { mode: 0o755 }
      );
      const sigExit = await new Promise((resolveExit, rejectExit) => {
        const child = spawn("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v20Rel], {
          cwd: sandbox,
          env: {
            ...baseEnv,
            PATH: `${sigtermAfterSeoMvBin}:${baseEnv.PATH || process.env.PATH}`,
            SHARED_DATA: v22Data,
            SHARED_STATIC: v20Static,
            CURRENT_LINK: v22Cur
          },
          stdio: "pipe"
        });
        let sentSig = false;
        const timer = setInterval(() => {
          if (!sentSig && existsSync(sigMarker)) {
            sentSig = true;
            child.kill("SIGTERM");
          }
        }, 20);
        const deadline = setTimeout(() => {
          clearInterval(timer);
          child.kill("SIGKILL");
          rejectExit(new Error("Timed out waiting for cutover SIGTERM after seo mv"));
        }, 30_000);
        child.once("exit", (code, signal) => {
          clearInterval(timer);
          clearTimeout(deadline);
          resolveExit({ code, signal, sentSig });
        });
      });
      assert.equal(sigExit.sentSig, true, "Test must deliver SIGTERM immediately after seo mv");
      assert.ok(sigExit.code !== 0 || sigExit.signal !== null, `Expected non-zero exit after SIGTERM, got ${JSON.stringify(sigExit)}`);
      assert.equal(readFileSync(join(v22Data, "seo/sitemap.xml"), "utf8"), "SIG-PRIOR-SITEMAP", "SIGTERM right after mv seo MUST restore prior seo/");
      assert.equal(readFileSync(join(v22Data, "llms.txt"), "utf8"), "SIG-PRIOR-LLMS");
      assert.equal(readFileSync(join(v22Data, "llms-full.txt"), "utf8"), "SIG-PRIOR-FULL");
      assert.equal(readdirSync(v22Data).some((n) => n.startsWith(".seo.pre-")), false, "Restored seo MUST NOT leave stranded .seo.pre-* backup");

      // (e) Domain 1 v22: Failed pointer restore (e.g. mv latest backup fails) MUST preserve .latest.pre-* backup & abort service restart!
      const v22PtrData = join(sandbox, "v22-ptr-data");
      mkdirSync(v22PtrData, { recursive: true, mode: 0o755 });
      const v22PtrReal = realpathSync(v22PtrData);
      writeFileSync(join(v22PtrData, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      const v22PtrCur = join(sandbox, "v22-ptr-cur");
      symlinkSync(v2Release, v22PtrCur);
      execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v20Rel], {
        cwd: sandbox,
        env: { ...baseEnv, SHARED_DATA: v22PtrData, SHARED_STATIC: v20Static, CURRENT_LINK: v22PtrCur }
      });
      const failPtrRestoreBin = join(sandbox, "v22-ptr-mv-fail-bin");
      mkdirSync(failPtrRestoreBin, { recursive: true, mode: 0o755 });
      writeFileSync(
        join(failPtrRestoreBin, "mv"),
        `#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == "${v22PtrData}/v2/latest.json" || "$arg" == "${v22PtrReal}/v2/latest.json" ]]; then
    exit 1
  fi
done
exec /bin/mv "$@"
`,
        { mode: 0o755 }
      );
      const v22PtrOps = join(sandbox, "v22-ptr-ops.log");
      const v22PtrSys = join(mockBin, "sys-v22-ptr-fail");
      writeFileSync(
        v22PtrSys,
        `#!/usr/bin/env bash
echo "systemctl $*" >> "${v22PtrOps}"
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "reload" && "$2" == "nginx" ]]; then exit 1; fi
exit 0
`,
        { mode: 0o755 }
      );
      assert.throws(() => {
        execFileSync("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v20Rel], {
          cwd: sandbox,
          env: {
            ...baseEnv,
            PATH: `${failPtrRestoreBin}:${baseEnv.PATH || process.env.PATH}`,
            SHARED_DATA: v22PtrData,
            SHARED_STATIC: v20Static,
            CURRENT_LINK: v22PtrCur,
            SYSTEMCTL_BIN: v22PtrSys
          },
          stdio: "pipe"
        });
      });
      assert.equal(
        readdirSync(join(v22PtrData, "v2")).some((n) => n.startsWith(".latest.pre-cutover.")),
        true,
        "Failed pointer restore MUST preserve .latest.pre-cutover.* backup on disk"
      );
      const ptrOpsTail = readFileSync(v22PtrOps, "utf8").trim().split("\n").at(-1);
      assert.equal(
        ptrOpsTail,
        "systemctl show -p ActiveState --value resnode-radar",
        `Failed pointer restore MUST abort WITHOUT restarting prior services, got tail: ${ptrOpsTail}`
      );

      // (f) Domain 1 v23 & Domain 2 v21: SIGTERM during post-commit backup deletion MUST NOT restore old llms/seo over committed release!
      const v23Data = join(sandbox, "v23-postcommit-data");
      mkdirSync(join(v23Data, "seo"), { recursive: true, mode: 0o755 });
      writeFileSync(join(v23Data, "products.json"), `${JSON.stringify(samplePayload)}\n`, { mode: 0o644 });
      writeFileSync(join(v23Data, "seo/sitemap.xml"), "OLD-POSTCOMMIT-SITEMAP", { mode: 0o644 });
      writeFileSync(join(v23Data, "llms.txt"), "OLD-POSTCOMMIT-LLMS", { mode: 0o644 });
      writeFileSync(join(v23Data, "llms-full.txt"), "OLD-POSTCOMMIT-FULL", { mode: 0o644 });
      const v23Cur = join(sandbox, "v23-cur");
      symlinkSync(v2Release, v23Cur);
      const v23Sys = join(mockBin, "sys-v23-postcommit");
      writeFileSync(
        v23Sys,
        `#!/usr/bin/env bash
if [[ "$1" == "show" ]]; then echo "inactive"; exit 0; fi
if [[ "$1" == "start" && "$2" == "resnode-radar" ]]; then
  mkdir -p "${v23Data}/seo"
  printf 'CANDIDATE-SITEMAP' > "${v23Data}/seo/sitemap.xml"
  printf 'CANDIDATE-LLMS' > "${v23Data}/llms.txt"
  printf 'CANDIDATE-FULL' > "${v23Data}/llms-full.txt"
  exit 0
fi
exit 0
`,
        { mode: 0o755 }
      );
      const v23RmBin = join(sandbox, "v23-rm-bin");
      mkdirSync(v23RmBin, { recursive: true, mode: 0o755 });
      const v23RmMarker = join(sandbox, "v23-seo-backup-deleted.marker");
      writeFileSync(
        join(v23RmBin, "rm"),
        `#!/usr/bin/env bash
is_seo_bk=0
for arg in "$@"; do
  if [[ "$arg" == *".seo.pre-cutover."* ]]; then
    is_seo_bk=1
  fi
done
/bin/rm "$@"
rc=$?
if [[ "$is_seo_bk" -eq 1 && "$rc" -eq 0 && ! -f "${v23RmMarker}" ]]; then
  echo "deleted" > "${v23RmMarker}"
  sleep 5
fi
exit "$rc"
`,
        { mode: 0o755 }
      );
      const postCommitExit = await new Promise((resolveExit, rejectExit) => {
        const child = spawn("bash", [join(repoRoot, "deploy/vps/cutover.sh"), v20Rel], {
          cwd: sandbox,
          env: {
            ...baseEnv,
            PATH: `${v23RmBin}:${baseEnv.PATH || process.env.PATH}`,
            SHARED_DATA: v23Data,
            SHARED_STATIC: v20Static,
            CURRENT_LINK: v23Cur,
            SYSTEMCTL_BIN: v23Sys
          },
          stdio: "pipe"
        });
        let sentSig = false;
        const timer = setInterval(() => {
          if (!sentSig && existsSync(v23RmMarker)) {
            sentSig = true;
            child.kill("SIGTERM");
          }
        }, 20);
        const deadline = setTimeout(() => {
          clearInterval(timer);
          child.kill("SIGKILL");
          rejectExit(new Error("Timed out waiting for post-commit SIGTERM"));
        }, 30_000);
        child.once("exit", (code, signal) => {
          clearInterval(timer);
          clearTimeout(deadline);
          resolveExit({ code, signal, sentSig });
        });
      });
      assert.equal(postCommitExit.sentSig, true, "Test must send SIGTERM during post-commit backup cleanup");
      assert.equal(readFileSync(join(v23Data, "seo/sitemap.xml"), "utf8"), "CANDIDATE-SITEMAP");
      assert.equal(readFileSync(join(v23Data, "llms.txt"), "utf8"), "CANDIDATE-LLMS", "Post-commit SIGTERM MUST NOT restore old llms.txt over committed release");
      assert.equal(readFileSync(join(v23Data, "llms-full.txt"), "utf8"), "CANDIDATE-FULL", "Post-commit SIGTERM MUST NOT restore old llms-full.txt over committed release");
      assert.equal(readdirSync(v23Data).some((n) => n.startsWith(".seo.pre-") || n.startsWith(".llms")), false, "Post-commit cleanup MUST remove remaining .pre-* backups");
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
