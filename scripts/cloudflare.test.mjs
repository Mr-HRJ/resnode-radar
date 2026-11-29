import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import worker from "../cloudflare/worker.mjs";
import { buildCloudflare, normalizePublicTreePermissions } from "./build-cloudflare.mjs";
import { buildVps } from "./build-vps.mjs";

const env = { DATA_REPOSITORY: "Mr-HRJ/resnode-radar" };

function walkJsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) results.push(...walkJsFiles(full));
    else if (entry.endsWith(".js") || entry.endsWith(".mjs")) results.push(full);
  }
  return results;
}

test("inventory uses only our repository and does not forward visitor credentials or query strings", async (t) => {
  const body = '{"generatedAt":"2026-11-10T00:00:00Z","products":[]}';
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://raw.githubusercontent.com/Mr-HRJ/resnode-radar/data/data/products.json");
    assert.deepEqual(options.headers, { accept: "application/json" });
    assert.equal(options.redirect, "manual");
    assert.equal(options.cf.cacheTtlByStatus["200"], 60);
    return new Response(body);
  });
  const response = await worker.fetch(new Request("https://radar.example/data/products.json?t=123&url=https://example.invalid", {
    headers: { cookie: "private=value", authorization: "Bearer private" }
  }), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.equal(await response.text(), body);
});

test("upstream redirects and errors stay unavailable rather than returning an old bundled snapshot", async (t) => {
  for (const status of [301, 302, 307, 404, 429, 503]) {
    t.mock.method(globalThis, "fetch", async () => new Response("error page", { status }));
    const response = await worker.fetch(new Request("https://radar.example/data/products.json"), env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match((await response.json()).error, new RegExp(String(status)));
  }
});

test("transport errors and timeouts return a controlled unavailable response", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("network failed"); });
  const response = await worker.fetch(new Request("https://radar.example/data/products.json"), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "Inventory source could not be reached" });
});

test("HEAD returns inventory headers with an empty body", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response('{"products":[]}'));
  const response = await worker.fetch(new Request("https://radar.example/data/products.json", { method: "HEAD" }), env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "");
});

test("inventory writes are rejected before any upstream request", async (t) => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected fetch"));
  const response = await worker.fetch(new Request("https://radar.example/data/products.json", { method: "POST" }), env);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
});

test("missing repository configuration cannot fall back to another owner's data", async (t) => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected fetch"));
  const response = await worker.fetch(new Request("https://radar.example/data/products.json"), {});
  assert.equal(response.status, 503);
});

test("other paths use the static asset binding and retain its status", async () => {
  const request = new Request("https://radar.example/missing");
  const response = await worker.fetch(request, {
    ASSETS: { fetch: async (received) => {
      assert.equal(received, request);
      return new Response("Not found", { status: 404 });
    } }
  });
  assert.equal(response.status, 404);
});

test("deployment package contains new modular browser assets, excludes legacy files, and resolves every import", () => {
  const output = mkdtempSync(join(tmpdir(), "resnode-cloudflare-test-"));
  try {
    buildCloudflare(output);
    const files = readdirSync(output);
    for (const excluded of [
      ".git", "node_modules", "scripts", "monitor", "data", "wrangler.json", "package.json",
      "styles.css", "radar.css", "app.js", "directory.js", "discovery.js", "product-view.js"
    ]) {
      assert.ok(!files.includes(excluded), `Excluded or legacy file leaked: ${excluded}`);
    }
    assert.ok(files.includes("LICENSE"));
    assert.ok(files.includes("static"));
    assert.ok(files.includes("reviews"));

    // Verify every relative ES module import inside dist/ resolves to a packaged file
    for (const jsPath of walkJsFiles(output)) {
      const code = readFileSync(jsPath, "utf8");
      for (const [, spec] of code.matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g)) {
        const resolved = resolve(dirname(jsPath), spec);
        assert.ok(existsSync(resolved), `${jsPath} requires missing packaged module ${spec}`);
      }
    }

    // Verify HTML stylesheet & module references exist in dist/
    for (const htmlRel of ["index.html", "reviews/aaitr.html", "reviews/lisahost.html"]) {
      const htmlPath = join(output, htmlRel);
      const html = readFileSync(htmlPath, "utf8");
      for (const [, ref] of html.matchAll(/(?:href|src)=["']((?!https?:|#|\/)[^"']+\.(?:css|js|svg))["']/g)) {
        const resolved = resolve(dirname(htmlPath), ref);
        assert.ok(existsSync(resolved), `${htmlRel} references missing asset ${ref}`);
      }
    }

    const html = readFileSync(join(output, "index.html"), "utf8");
    assert.match(html, /https:\/\/resnode-radar\.haorenjie1997\.workers\.dev\//);
    assert.match(html, /https:\/\/github\.com\/Mr-HRJ\/resnode-radar/);
    assert.doesNotMatch(html, /majiayu000\.github\.io/);
    assert.match(readFileSync(join(output, "reviews/aaitr.html"), "utf8"), /noindex/);
    assert.match(readFileSync(join(output, "reviews/lisahost.html"), "utf8"), /noindex/);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

test("Cloudflare Cron scheduled handler dispatches GitHub Actions monitor workflow when token is set", async (t) => {
  await assert.rejects(worker.scheduled({}, env), /configure GITHUB_DISPATCH_TOKEN/);

  let dispatchedUrl = null;
  let dispatchedBody = null;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    dispatchedUrl = url;
    dispatchedBody = JSON.parse(options.body);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, "Bearer ghp_test_token");
    return new Response(null, { status: 204 });
  });

  const ok = await worker.scheduled({}, { ...env, GITHUB_DISPATCH_TOKEN: "ghp_test_token" });
  assert.equal(ok.dispatched, true);
  assert.equal(dispatchedUrl, "https://api.github.com/repos/Mr-HRJ/resnode-radar/actions/workflows/monitor.yml/dispatches");
  assert.deepEqual(dispatchedBody, { ref: "main" });
});

test("Cron dispatch failures reject so the invocation cannot be reported as successful", async (t) => {
  for (const status of [200, 302, 401, 403, 404, 429, 500]) {
    t.mock.method(globalThis, "fetch", async () => new Response("upstream detail", { status }));
    await assert.rejects(worker.scheduled({}, { ...env, GITHUB_DISPATCH_TOKEN: "test" }), new RegExp(`HTTP ${status}`));
  }
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network timeout"); });
  await assert.rejects(worker.scheduled({}, { ...env, GITHUB_DISPATCH_TOKEN: "test" }), /network timeout/);
  await assert.rejects(worker.scheduled({}, { ...env, GITHUB_DISPATCH_TOKEN: "test", WORKFLOW_REF: "../main" }), /invalid workflow/);
});

test("inventory reads the configured data branch and rejects unsafe branch names", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, "https://raw.githubusercontent.com/Mr-HRJ/resnode-radar/snapshots/data/products.json");
    return new Response("{}");
  });
  assert.equal((await worker.fetch(new Request("https://radar.example/data/products.json"), { ...env, DATA_BRANCH: "snapshots" })).status, 200);
  for (const branch of ["../main", "a b", "main?x=1"]) {
    const response = await worker.fetch(new Request("https://radar.example/data/products.json"), { ...env, DATA_BRANCH: branch });
    assert.equal(response.status, 503);
  }
});

test("Cloudflare cron config and manual-only GitHub monitor workflow stay aligned", () => {
  const config = JSON.parse(readFileSync(new URL("../wrangler.json", import.meta.url), "utf8"));
  assert.deepEqual(config.triggers.crons, ["*/10 * * * *"]);
  assert.equal(config.vars.DATA_BRANCH, "data");
  const workflow = readFileSync(new URL("../.github/workflows/monitor.yml", import.meta.url), "utf8");
  assert.match(workflow, /^\s*workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s*schedule:/m);
  assert.match(workflow, /DATA_BRANCH: data/);
  assert.match(workflow, /timeout-minutes: 12/);
});

test("Cloudflare Worker serves validated /go/:providerId redirects and blocks open redirects", async () => {
  const okRes = await worker.fetch(
    new Request("https://vpsld.com/go/bwh?to=https%3A%2F%2Fbwh81.net%2Fcart.php%3Fa%3Dadd%26pid%3D151&src=seo"),
    env
  );
  assert.equal(okRes.status, 302);
  assert.match(okRes.headers.get("location") || "", /^https:\/\/bwh81\.net\/cart\.php\?/);
  assert.equal(okRes.headers.get("x-robots-tag"), "noindex, nofollow");

  const badRes = await worker.fetch(
    new Request("https://vpsld.com/go/bwh?to=https%3A%2F%2Fevil.example%2Fphish"),
    env
  );
  assert.equal(badRes.status, 400);

  const postRes = await worker.fetch(
    new Request("https://vpsld.com/go/bwh", { method: "POST" }),
    env
  );
  assert.equal(postRes.status, 405);
});

test("M9: buildCloudflare fails closed on structurally invalid inventory (e.g. products:[{}]) before touching output", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-cf-m9-"));
  try {
    const outDir = join(work, "dist");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "sentinel.txt"), "intact\n", "utf8");

    for (const badInventory of [
      { generatedAt: "2026-11-28T00:00:00.000Z", products: [{}] },
      { generatedAt: "2026-11-28T00:00:00.000Z", products: [{ id: "only-id" }] },
      {
        generatedAt: "2026-11-28T00:00:00.000Z",
        products: [{ id: "bad-status", provider: "BWH", status: "bogus" }]
      },
      {
        generatedAt: "not-an-iso-date",
        products: [{ id: "p1", provider: "BWH", status: "available" }]
      }
    ]) {
      assert.throws(
        () => buildCloudflare(outDir, { inventory: badInventory }),
        /invalid|timestamp/i
      );
      assert.equal(readFileSync(join(outDir, "sentinel.txt"), "utf8"), "intact\n");
    }

    // Disk productsPath containing structurally invalid products:[{}] also fails closed upfront
    const badDiskProducts = join(work, "bad-products.json");
    writeFileSync(
      badDiskProducts,
      JSON.stringify({ generatedAt: "2026-11-28T00:00:00.000Z", products: [{}] }),
      "utf8"
    );
    assert.throws(
      () => buildCloudflare(outDir, { productsPath: badDiskProducts }),
      /structurally invalid product record/i
    );
    assert.equal(readFileSync(join(outDir, "sentinel.txt"), "utf8"), "intact\n");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v7 re-audit: Finding #1 & #8 buildCloudflare and buildVps fail closed on colliding final outputDir/publicDir IndexNow file while allowing matching publicDir key file", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-cf-v7-indexnow-"));
  try {
    const validInventory = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T12:00:00.000Z",
      publishedAt: "2026-11-28T12:00:00.000Z",
      exchangeRates: {
        base: "CNY",
        date: "2026-11-28",
        rates: { CNY: 1, USD: 7.2 }
      },
      events: [],
      products: [
        {
          id: "bwh:cn2-v7",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          status: "available",
          stockCount: 3,
          price: "$49.99 / quarter",
          priceValue: 49.99,
          currency: "USD",
          name: "CN2 GIA Plan",
          region: "Los Angeles",
          route: "CN2 GIA",
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=1"
        }
      ]
    };

    // 1) Pre-existing site-verification.txt with DIFFERENT content in final outputDir MUST fail closed
    //    for BOTH buildCloudflare and buildVps and preserve the file untouched!
    const cfOut = join(work, "cf-dist");
    mkdirSync(cfOut, { recursive: true });
    const existingContent = "other-service-verification\n";
    writeFileSync(join(cfOut, "site-verification.txt"), existingContent, "utf8");

    assert.throws(
      () =>
        buildCloudflare(cfOut, {
          inventory: validInventory,
          indexNowKey: "site-verification"
        }),
      /Refusing to overwrite existing static file/i
    );
    assert.equal(
      readFileSync(join(cfOut, "site-verification.txt"), "utf8"),
      existingContent,
      "buildCloudflare must preserve colliding site-verification.txt untouched"
    );

    assert.throws(
      () =>
        buildVps(cfOut, "https://vpsld.com/", {
          inventory: validInventory,
          indexNowKey: "site-verification"
        }),
      /Refusing to overwrite existing static file/i
    );
    assert.equal(
      readFileSync(join(cfOut, "site-verification.txt"), "utf8"),
      existingContent,
      "buildVps must preserve colliding site-verification.txt untouched"
    );

    // Case-insensitive collision in final outputDir (Site-Verification.txt) also fails closed
    const caseOut = join(work, "case-dist");
    mkdirSync(caseOut, { recursive: true });
    writeFileSync(join(caseOut, "Site-Verification.txt"), existingContent, "utf8");
    assert.throws(
      () =>
        buildCloudflare(caseOut, {
          inventory: validInventory,
          indexNowKey: "site-verification"
        }),
      /Refusing to overwrite existing static file/i
    );
    assert.throws(
      () =>
        buildVps(caseOut, "https://vpsld.com/", {
          inventory: validInventory,
          indexNowKey: "site-verification"
        }),
      /Refusing to overwrite existing static file/i
    );
    assert.equal(readFileSync(join(caseOut, "Site-Verification.txt"), "utf8"), existingContent);

    // 2) Colliding publicDir/site-verification.txt with DIFFERENT content fails closed for BOTH builders
    const collidingPublic = join(work, "colliding-public");
    mkdirSync(collidingPublic, { recursive: true });
    writeFileSync(join(collidingPublic, "site-verification.txt"), existingContent, "utf8");
    const freshOut = join(work, "fresh-dist");
    assert.throws(
      () =>
        buildCloudflare(freshOut, {
          inventory: validInventory,
          indexNowKey: "site-verification",
          publicDir: collidingPublic
        }),
      /Refusing to overwrite existing static file/i
    );
    assert.throws(
      () =>
        buildVps(freshOut, "https://vpsld.com/", {
          inventory: validInventory,
          indexNowKey: "site-verification",
          publicDir: collidingPublic
        }),
      /Refusing to overwrite existing static file/i
    );
    assert.equal(existsSync(freshOut), false, "Failed preflight must not create final outputDir");

    // 3) Matching publicDir/site-verification.txt (trimmed === cleanKey) MUST SUCCEED for BOTH builders!
    const matchingPublic = join(work, "matching-public");
    mkdirSync(matchingPublic, { recursive: true });
    writeFileSync(join(matchingPublic, "site-verification.txt"), "site-verification\n", "utf8");

    const okCfOut = join(work, "ok-cf-dist");
    buildCloudflare(okCfOut, {
      inventory: validInventory,
      indexNowKey: "site-verification",
      publicDir: matchingPublic
    });
    assert.equal(readFileSync(join(okCfOut, "site-verification.txt"), "utf8"), "site-verification\n");

    // Idempotent second rebuild into okCfOut (where site-verification.txt already holds matching key) also succeeds!
    const okVpsOut = join(work, "ok-vps-dist");
    mkdirSync(okVpsOut, { recursive: true });
    writeFileSync(join(okVpsOut, "site-verification.txt"), "site-verification\n", "utf8");
    const vpsRes = buildVps(okVpsOut, "https://vpsld.com/", {
      inventory: validInventory,
      indexNowKey: "site-verification",
      publicDir: matchingPublic
    });
    assert.ok(vpsRes.revision);
    assert.equal(readFileSync(join(okVpsOut, "site-verification.txt"), "utf8"), "site-verification\n");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v8 re-audit: Finding #1 unlistable (chmod 0111) outputDir and publicDir fail closed in buildCloudflare and buildVps", () => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    // Root bypasses POSIX 0111 read restrictions on local filesystems
    return;
  }
  const work = mkdtempSync(join(tmpdir(), "resnode-cf-v8-0111-"));
  const restrictedDirs = [];
  const restrictDir = (dir) => {
    chmodSync(dir, 0o111);
    restrictedDirs.push(dir);
  };
  try {
    const validInventory = {
      schemaVersion: 1,
      generatedAt: "2026-11-28T12:00:00.000Z",
      publishedAt: "2026-11-28T12:00:00.000Z",
      exchangeRates: {
        base: "CNY",
        date: "2026-11-28",
        rates: { CNY: 1, USD: 7.2 }
      },
      events: [],
      products: [
        {
          id: "bwh:cn2-v8",
          providerId: "bwh",
          provider: "BandwagonHost",
          category: "vps",
          status: "available",
          stockCount: 3,
          price: "$49.99 / quarter",
          priceValue: 49.99,
          currency: "USD",
          name: "CN2 GIA Plan",
          region: "Los Angeles",
          route: "CN2 GIA",
          orderUrl: "https://bwh81.net/cart.php?a=add&pid=1"
        }
      ]
    };

    // 1a) Traverse-only (0111) outputDir containing colliding site-verification.txt MUST fail closed
    //     and preserve the existing file untouched for BOTH buildCloudflare and buildVps!
    const collidingOut = join(work, "colliding-0111");
    mkdirSync(collidingOut, { recursive: true });
    const existingContent = "other-service-verification\n";
    writeFileSync(join(collidingOut, "site-verification.txt"), existingContent, "utf8");
    restrictDir(collidingOut);

    assert.throws(
      () =>
        buildCloudflare(collidingOut, {
          inventory: validInventory,
          indexNowKey: "site-verification"
        }),
      /Refusing to overwrite existing static file/i
    );
    assert.throws(
      () =>
        buildVps(collidingOut, "https://vpsld.com/", {
          inventory: validInventory,
          indexNowKey: "site-verification"
        }),
      /Refusing to overwrite existing static file/i
    );

    chmodSync(collidingOut, 0o755);
    assert.equal(
      readFileSync(join(collidingOut, "site-verification.txt"), "utf8"),
      existingContent,
      "Unlistable outputDir collision guard must preserve site-verification.txt untouched"
    );

    // 1b) Empty traverse-only (0111) outputDir MUST still fail closed (cannot verify case-insensitive collisions)
    const empty0111Out = join(work, "empty-0111");
    mkdirSync(empty0111Out, { recursive: true });
    restrictDir(empty0111Out);

    assert.throws(
      () =>
        buildCloudflare(empty0111Out, {
          inventory: validInventory,
          indexNowKey: "site-verification"
        }),
      /Cannot verify IndexNow key collision in unreadable directory/i
    );
    assert.throws(
      () =>
        buildVps(empty0111Out, "https://vpsld.com/", {
          inventory: validInventory,
          indexNowKey: "site-verification"
        }),
      /Cannot verify IndexNow key collision in unreadable directory/i
    );

    // 1c) Traverse-only (0111) publicDir MUST also fail closed before touching fresh outputDir
    const empty0111Public = join(work, "public-0111");
    mkdirSync(empty0111Public, { recursive: true });
    restrictDir(empty0111Public);
    const freshOut = join(work, "fresh-out");

    assert.throws(
      () =>
        buildCloudflare(freshOut, {
          inventory: validInventory,
          indexNowKey: "site-verification",
          publicDir: empty0111Public
        }),
      /Cannot verify IndexNow key collision in unreadable directory/i
    );
    assert.throws(
      () =>
        buildVps(freshOut, "https://vpsld.com/", {
          inventory: validInventory,
          indexNowKey: "site-verification",
          publicDir: empty0111Public
        }),
      /Cannot verify IndexNow key collision in unreadable directory/i
    );
    assert.equal(existsSync(freshOut), false);
  } finally {
    for (const dir of restrictedDirs) {
      try {
        chmodSync(dir, 0o755);
      } catch {
        // ignore cleanup error
      }
    }
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v11 re-audit: Finding #1 buildVps/buildCloudflare normalize 0755/0644 permissions (including under umask 077) & Finding #4 Cloudflare omits /api/v1/pulse while VPS documents it", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-cf-v11-"));
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const validInventory = {
    schemaVersion: 1,
    generatedAt: "2026-11-29T08:00:00.000Z",
    publishedAt: "2026-11-29T08:00:00.000Z",
    exchangeRates: {
      base: "CNY",
      date: "2026-11-29",
      rates: { CNY: 1, USD: 7.2 }
    },
    events: [],
    products: [
      {
        id: "bwh:cn2-v11",
        providerId: "bwh",
        provider: "BandwagonHost",
        category: "vps",
        status: "available",
        stockCount: 5,
        price: "$49.99 / quarter",
        priceValue: 49.99,
        currency: "USD",
        name: "CN2 GIA Plan",
        region: "Los Angeles",
        route: "CN2 GIA",
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=1"
      }
    ]
  };

  function assertPublicTreeModes(rootDir, label) {
    const rootStat = lstatSync(rootDir);
    assert.equal(
      rootStat.mode & 0o777,
      0o755,
      `${label}: root dir ${rootDir} must be 0755, got ${(rootStat.mode & 0o777).toString(8)}`
    );
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        const mode = lstatSync(full).mode & 0o777;
        if (entry.isDirectory()) {
          assert.equal(mode, 0o755, `${label}: dir ${full} must be 0755, got ${mode.toString(8)}`);
          walk(full);
        } else if (entry.isFile()) {
          assert.equal(mode, 0o644, `${label}: file ${full} must be 0644, got ${mode.toString(8)}`);
        }
      }
    };
    walk(rootDir);
  }

  try {
    const invPath = join(work, "products.json");
    writeFileSync(invPath, JSON.stringify(validInventory), "utf8");

    // 1) Direct buildVps replacing an existing 0755 dist/ AND fresh dist/
    const vpsExisting = join(work, "vps-existing");
    mkdirSync(vpsExisting, { recursive: true });
    chmodSync(vpsExisting, 0o755);
    const vpsExistingRes = buildVps(vpsExisting, "https://vpsld.com/", { inventory: validInventory });
    assert.ok(vpsExistingRes.revision);
    assertPublicTreeModes(vpsExisting, "buildVps(existing 0755)");
    assert.equal(statSync(join(vpsExisting, "en")).mode & 0o777, 0o755);
    assert.equal(statSync(join(vpsExisting, "static")).mode & 0o777, 0o755);
    assert.equal(statSync(join(vpsExisting, "static", vpsExistingRes.revision)).mode & 0o777, 0o755);
    for (const rel of ["index.html", "en/index.html", "llms.txt", "llms-full.txt", "sitemap.xml", "robots.txt"]) {
      assert.equal(statSync(join(vpsExisting, rel)).mode & 0o777, 0o644, `buildVps ${rel} must be 0644`);
    }

    const vpsFresh = join(work, "vps-fresh");
    const vpsFreshRes = buildVps(vpsFresh, "https://vpsld.com/", { inventory: validInventory });
    assert.ok(vpsFreshRes.revision);
    assertPublicTreeModes(vpsFresh, "buildVps(fresh)");

    // 2) Direct buildCloudflare replacing an existing 0755 dist/ AND fresh dist/
    const cfExisting = join(work, "cf-existing");
    mkdirSync(cfExisting, { recursive: true });
    chmodSync(cfExisting, 0o755);
    buildCloudflare(cfExisting, { inventory: validInventory });
    assertPublicTreeModes(cfExisting, "buildCloudflare(existing 0755)");

    const cfFresh = join(work, "cf-fresh");
    buildCloudflare(cfFresh, { inventory: validInventory });
    assertPublicTreeModes(cfFresh, "buildCloudflare(fresh)");

    // 3) Both buildVps and buildCloudflare run under strict `umask 077` STILL emit 0755 dirs & 0644 files!
    const vpsUmask077 = join(work, "vps-umask-077");
    const cfUmask077 = join(work, "cf-umask-077");
    mkdirSync(vpsUmask077, { recursive: true });
    chmodSync(vpsUmask077, 0o755);
    const buildVpsUrl = pathToFileURL(join(repoRoot, "scripts/build-vps.mjs")).href;
    const buildCfUrl = pathToFileURL(join(repoRoot, "scripts/build-cloudflare.mjs")).href;
    const runnerScript = join(work, "umask077-runner.mjs");
    writeFileSync(
      runnerScript,
      `import { buildVps } from ${JSON.stringify(buildVpsUrl)};
import { buildCloudflare } from ${JSON.stringify(buildCfUrl)};
buildVps(process.argv[2], "https://vpsld.com/", { productsPath: process.argv[4] });
buildCloudflare(process.argv[3], { productsPath: process.argv[4] });
`,
      "utf8"
    );
    const umaskRun = spawnSync(
      "sh",
      ["-c", 'umask 077 && "$1" "$2" "$3" "$4" "$5"', "_", process.execPath, runnerScript, vpsUmask077, cfUmask077, invPath],
      { encoding: "utf8" }
    );
    assert.equal(umaskRun.status, 0, `umask 077 build failed: ${umaskRun.stderr}`);
    assertPublicTreeModes(vpsUmask077, "buildVps(umask 077)");
    assertPublicTreeModes(cfUmask077, "buildCloudflare(umask 077)");

    // Also unit-check normalizePublicTreePermissions repairing a 0700/0600 tree
    const restrictedTree = join(work, "restricted-tree");
    mkdirSync(join(restrictedTree, "sub"), { recursive: true });
    writeFileSync(join(restrictedTree, "sub/page.html"), "<!doctype html>\n", "utf8");
    chmodSync(join(restrictedTree, "sub/page.html"), 0o600);
    chmodSync(join(restrictedTree, "sub"), 0o700);
    chmodSync(restrictedTree, 0o700);
    normalizePublicTreePermissions(restrictedTree);
    assertPublicTreeModes(restrictedTree, "normalizePublicTreePermissions");

    // 4) Finding #4: Legacy Cloudflare build omits /api/v1/pulse while pointing to /data/products.json;
    //    VPS build accurately documents BOTH /data/products.json and /api/v1/pulse (v2 + v1-fallback + stats)!
    for (const rel of ["en/index.html", "llms.txt", "llms-full.txt"]) {
      const cfBody = readFileSync(join(cfFresh, rel), "utf8");
      assert.doesNotMatch(
        cfBody,
        /api\/v1\/pulse/i,
        `Cloudflare ${rel} must NOT advertise /api/v1/pulse (legacy Worker returns 404)`
      );
      assert.match(cfBody, /\/data\/products\.json/, `Cloudflare ${rel} must point to /data/products.json`);
      assert.doesNotMatch(cfBody, /跨境选机/);

      const vpsBody = readFileSync(join(vpsFresh, rel), "utf8");
      assert.match(vpsBody, /https:\/\/vpsld\.com\/data\/products\.json/, `VPS ${rel} must point to /data/products.json`);
      assert.match(vpsBody, /https:\/\/vpsld\.com\/api\/v1\/pulse/, `VPS ${rel} must document /api/v1/pulse`);
      assert.match(
        vpsBody,
        /snapshotPath.*publishedAt.*v2.*fallbackPath.*updatedAt.*v1-fallback.*stats/i,
        `VPS ${rel} must document both v2 and v1-fallback modes plus stats`
      );
      assert.doesNotMatch(vpsBody, /跨境选机/);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Domain 2 v13 re-audit: Finding #2 buildVps & buildCloudflare fail closed on missing/non-regular explicit AFFILIATE_OVERRIDES_PATH without stripping coupons or touching existing dist", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-cf-v13-aff-overrides-"));
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const originalEnvOverride = process.env.AFFILIATE_OVERRIDES_PATH;
  const qqpwInventory = {
    schemaVersion: 1,
    generatedAt: "2026-11-29T09:00:00.000Z",
    publishedAt: "2026-11-29T09:00:00.000Z",
    exchangeRates: {
      base: "CNY",
      date: "2026-11-29",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    },
    events: [],
    products: [
      {
        id: "qqpw:hawaii-isp-v13",
        sourceId: "src-qqpw",
        providerId: "qqpw",
        provider: "qqpw(夏威夷家宽)",
        category: "home",
        status: "available",
        stockCount: 4,
        price: "$14.99 / mo",
        priceValue: 14.99,
        currency: "USD",
        name: "Hawaii Dual-ISP Residential VPS",
        region: "美国夏威夷",
        route: "原生双ISP家宽",
        orderUrl: "https://qq.pw/index.php?rp=%2Fstore%2Fresidential-vds-with-dedicated-ip"
      }
    ]
  };

  try {
    const validOverridesPath = join(work, "qqpw-overrides.json");
    const missingOverridesPath = join(work, "missing-overrides.json");
    const dirOverridesPath = join(work, "overrides-dir");
    const notDirChildPath = join(validOverridesPath, "child.json");
    const corruptOverridesPath = join(work, "corrupt-overrides.json");
    mkdirSync(dirOverridesPath, { recursive: true });
    writeFileSync(
      validOverridesPath,
      JSON.stringify({
        qqpw: {
          affParam: "aff",
          affId: "88990",
          promoCode: "QQPW-V13-VERIFIED",
          promoLabel: "实测8折码"
        }
      }),
      "utf8"
    );
    writeFileSync(corruptOverridesPath, "{broken-json", "utf8");

    // 1) Codex exact repro for buildVps: build with valid AFFILIATE_OVERRIDES_PATH -> qqpw coupon present
    const vpsOut = join(work, "vps-dist");
    process.env.AFFILIATE_OVERRIDES_PATH = validOverridesPath;
    const vpsRes = buildVps(vpsOut, "https://vpsld.com/", { inventory: qqpwInventory });
    assert.ok(vpsRes.revision);
    const vpsQqpwBefore = readFileSync(join(vpsOut, "vps/qqpw/index.html"), "utf8");
    const vpsLlmsBefore = readFileSync(join(vpsOut, "llms-full.txt"), "utf8");
    assert.match(vpsQqpwBefore, /QQPW-V13-VERIFIED/);
    assert.match(vpsLlmsBefore, /QQPW-V13-VERIFIED/);

    // Rebuild VPS with missing, ENOTDIR, directory, and corrupt AFFILIATE_OVERRIDES_PATH -> MUST throw
    // AND preserve existing outDir (with qqpw coupon intact)!
    for (const [badPath, errRe] of [
      [missingOverridesPath, /Explicit affiliate overrides file not found/i],
      [notDirChildPath, /Explicit affiliate overrides file not found/i],
      [dirOverridesPath, /Explicit affiliate overrides path is not a regular file/i],
      [corruptOverridesPath, /Corrupt affiliate overrides JSON/i]
    ]) {
      process.env.AFFILIATE_OVERRIDES_PATH = badPath;
      assert.throws(
        () => buildVps(vpsOut, "https://vpsld.com/", { inventory: qqpwInventory }),
        errRe,
        `buildVps MUST fail closed for AFFILIATE_OVERRIDES_PATH=${badPath}`
      );
      assert.equal(readFileSync(join(vpsOut, "vps/qqpw/index.html"), "utf8"), vpsQqpwBefore);
      assert.equal(readFileSync(join(vpsOut, "llms-full.txt"), "utf8"), vpsLlmsBefore);
    }

    // 2) Same valid -> missing/non-regular fail-closed preservation for buildCloudflare (both env and option!)
    const cfOut = join(work, "cf-dist");
    process.env.AFFILIATE_OVERRIDES_PATH = validOverridesPath;
    buildCloudflare(cfOut, { inventory: qqpwInventory });
    const cfQqpwBefore = readFileSync(join(cfOut, "vps/qqpw/index.html"), "utf8");
    const cfLlmsBefore = readFileSync(join(cfOut, "llms-full.txt"), "utf8");
    assert.match(cfQqpwBefore, /QQPW-V13-VERIFIED/);
    assert.match(cfLlmsBefore, /QQPW-V13-VERIFIED/);

    process.env.AFFILIATE_OVERRIDES_PATH = missingOverridesPath;
    assert.throws(
      () => buildCloudflare(cfOut, { inventory: qqpwInventory }),
      /Explicit affiliate overrides file not found/i
    );
    delete process.env.AFFILIATE_OVERRIDES_PATH;
    assert.throws(
      () =>
        buildCloudflare(cfOut, {
          inventory: qqpwInventory,
          affiliateOverridesPath: missingOverridesPath
        }),
      /Explicit affiliate overrides file not found/i
    );
    assert.throws(
      () =>
        buildCloudflare(cfOut, {
          inventory: qqpwInventory,
          affiliateOverridesPath: dirOverridesPath
        }),
      /Explicit affiliate overrides path is not a regular file/i
    );
    assert.equal(readFileSync(join(cfOut, "vps/qqpw/index.html"), "utf8"), cfQqpwBefore);
    assert.equal(readFileSync(join(cfOut, "llms-full.txt"), "utf8"), cfLlmsBefore);

    // 3) Direct CLI entrypoints (build-vps.mjs, build-cloudflare.mjs, build-seo-pages.mjs) ALL exit non-zero
    //    when AFFILIATE_OVERRIDES_PATH points to a missing file!
    for (const relScript of [
      "scripts/build-vps.mjs",
      "scripts/build-cloudflare.mjs",
      "scripts/build-seo-pages.mjs"
    ]) {
      const cliRes = spawnSync(process.execPath, [join(repoRoot, relScript)], {
        encoding: "utf8",
        env: { ...process.env, AFFILIATE_OVERRIDES_PATH: missingOverridesPath }
      });
      assert.notEqual(
        cliRes.status,
        0,
        `${relScript} CLI MUST exit non-zero when AFFILIATE_OVERRIDES_PATH is missing`
      );
      assert.match(cliRes.stderr, /Explicit affiliate overrides file not found/i);
    }
    // 4) Domain 2 v14 re-audit: malformed provider entries ({"qqpw":null}, {"qqpw":[]}, {"qqpw":{"promoCode":123}})
    //    MUST fail closed across buildVps, buildCloudflare, and direct CLIs without stripping existing qqpw coupon!
    const nullEntryPath = join(work, "null-entry-overrides.json");
    writeFileSync(nullEntryPath, `${JSON.stringify({ qqpw: null })}\n`, "utf8");
    const nonStringFieldPath = join(work, "bad-field-overrides.json");
    writeFileSync(nonStringFieldPath, `${JSON.stringify({ qqpw: { promoCode: 123 } })}\n`, "utf8");
    for (const badOverrideFile of [nullEntryPath, nonStringFieldPath]) {
      process.env.AFFILIATE_OVERRIDES_PATH = badOverrideFile;
      assert.throws(() => buildVps(vpsOut), /Invalid affiliate overrides JSON/i);
      assert.throws(() => buildCloudflare(cfOut, { inventory: qqpwInventory }), /Invalid affiliate overrides JSON/i);
      assert.equal(readFileSync(join(vpsOut, "vps/qqpw/index.html"), "utf8"), vpsQqpwBefore);
      assert.equal(readFileSync(join(vpsOut, "llms-full.txt"), "utf8"), vpsLlmsBefore);
      assert.equal(readFileSync(join(cfOut, "vps/qqpw/index.html"), "utf8"), cfQqpwBefore);
      assert.equal(readFileSync(join(cfOut, "llms-full.txt"), "utf8"), cfLlmsBefore);
      for (const relScript of [
        "scripts/build-vps.mjs",
        "scripts/build-cloudflare.mjs",
        "scripts/build-seo-pages.mjs"
      ]) {
        const cliRes = spawnSync(process.execPath, [join(repoRoot, relScript)], {
          encoding: "utf8",
          env: { ...process.env, AFFILIATE_OVERRIDES_PATH: badOverrideFile }
        });
        assert.notEqual(cliRes.status, 0, `${relScript} CLI MUST fail closed on ${badOverrideFile}`);
        assert.match(cliRes.stderr, /Invalid affiliate overrides JSON/i);
      }
    }
  } finally {
    if (originalEnvOverride === undefined) {
      delete process.env.AFFILIATE_OVERRIDES_PATH;
    } else {
      process.env.AFFILIATE_OVERRIDES_PATH = originalEnvOverride;
    }
    rmSync(work, { recursive: true, force: true });
  }
});
