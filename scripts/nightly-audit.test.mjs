import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createSanitizedGitEnv } from "./pre-commit-guard.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const realAuditScript = join(repoRoot, "scripts", "nightly-audit.mjs");

function createFakeAuditRepo(baseDir) {
  const fakeRepo = join(baseDir, "repo");
  mkdirSync(join(fakeRepo, "scripts"), { recursive: true });
  mkdirSync(join(fakeRepo, "data"), { recursive: true });

  copyFileSync(realAuditScript, join(fakeRepo, "scripts", "nightly-audit.mjs"));

  // Fake t3-worktree-setup.mjs: asserts setup receives T3_TARGET_WORKTREE + MONITOR_* and seeds v2/latest.json
  writeFileSync(
    join(fakeRepo, "scripts", "t3-worktree-setup.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { join, resolve } from "node:path";',
      "const target = process.env.T3_TARGET_WORKTREE;",
      'assert.ok(target, "t3-worktree-setup must receive T3_TARGET_WORKTREE");',
      'assert.equal(resolve(process.env.MONITOR_DATA_DIR || ""), resolve(join(target, "data")));',
      'assert.equal(resolve(process.env.MONITOR_OUTPUT || ""), resolve(join(target, "data", "products.json")));',
      'assert.equal("T3_AUDIT_LOCK_FD" in process.env, false, "setup must not inherit T3_AUDIT_LOCK_FD");',
      'mkdirSync(join(target, "data", "v2"), { recursive: true });',
      'writeFileSync(join(target, "data", "v2", "latest.json"), JSON.stringify({ mode: "v2", snapshotId: "snap_test_1" }));'
    ].join("\n"),
    "utf8"
  );

  const assertLockFdNotInheritedLines = [
    'import { fstatSync, statSync } from "node:fs";',
    `const lockSt = statSync(${JSON.stringify(join(fakeRepo, ".local", "nightly-audit.flock"))});`,
    "try {",
    "  const fd3St = fstatSync(3);",
    '  assert.notEqual(`${fd3St.dev}:${fd3St.ino}`, `${lockSt.dev}:${lockSt.ino}`, "FD 3 still points to nightly-audit.flock!");',
    "} catch (err) {",
    '  assert.equal(err.code, "EBADF");',
    "}"
  ];

  // Fake check, test, and monitor:validate scripts verifying strict environment & FD isolation
  writeFileSync(
    join(fakeRepo, "scripts", "fake-check.mjs"),
    [
      'import assert from "node:assert/strict";',
      ...assertLockFdNotInheritedLines,
      'assert.equal(process.env.MONITOR_DATA_DIR, undefined, "npm run check must NOT inherit MONITOR_DATA_DIR");',
      'assert.equal(process.env.MONITOR_OUTPUT, undefined, "npm run check must NOT inherit MONITOR_OUTPUT");',
      'assert.equal(process.env.T3_TARGET_WORKTREE, undefined, "npm run check must NOT inherit T3_TARGET_WORKTREE");',
      'assert.equal(process.env.T3_AUDIT_LOCK_FD, undefined, "npm run check must NOT inherit T3_AUDIT_LOCK_FD");',
      'assert.equal(process.env.T3_AUDIT_LOCK_ID, undefined, "npm run check must NOT inherit T3_AUDIT_LOCK_ID");'
    ].join("\n"),
    "utf8"
  );

  writeFileSync(
    join(fakeRepo, "scripts", "fake-test.mjs"),
    [
      'import assert from "node:assert/strict";',
      ...assertLockFdNotInheritedLines,
      'assert.equal(process.env.MONITOR_DATA_DIR, undefined, "npm test must NOT inherit MONITOR_DATA_DIR");',
      'assert.equal(process.env.MONITOR_OUTPUT, undefined, "npm test must NOT inherit MONITOR_OUTPUT");',
      'assert.equal(process.env.T3_TARGET_WORKTREE, undefined, "npm test must NOT inherit T3_TARGET_WORKTREE");',
      'assert.equal(process.env.T3_AUDIT_LOCK_FD, undefined, "npm test must NOT inherit T3_AUDIT_LOCK_FD");',
      'assert.equal(process.env.T3_AUDIT_LOCK_ID, undefined, "npm test must NOT inherit T3_AUDIT_LOCK_ID");',
      'assert.equal(process.env.SECRET_TOKEN, undefined, "npm test must strip non-allowlisted secrets");'
    ].join("\n"),
    "utf8"
  );

  writeFileSync(
    join(fakeRepo, "scripts", "fake-validate.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { realpathSync } from "node:fs";',
      'import { join } from "node:path";',
      ...assertLockFdNotInheritedLines,
      'assert.equal(realpathSync(process.env.MONITOR_DATA_DIR), realpathSync(join(process.cwd(), "data")));',
      'assert.equal(realpathSync(process.env.MONITOR_OUTPUT), realpathSync(join(process.cwd(), "data", "products.json")));',
      'assert.equal(process.env.T3_AUDIT_LOCK_FD, undefined, "monitor:validate must NOT inherit T3_AUDIT_LOCK_FD");'
    ].join("\n"),
    "utf8"
  );

  writeFileSync(
    join(fakeRepo, "package.json"),
    JSON.stringify(
      {
        name: "fake-audit-repo",
        version: "1.0.0",
        private: true,
        type: "module",
        scripts: {
          check: "node scripts/fake-check.mjs",
          test: "node scripts/fake-test.mjs",
          "monitor:validate": "node scripts/fake-validate.mjs"
        }
      },
      null,
      2
    ),
    "utf8"
  );

  writeFileSync(
    join(fakeRepo, "data", "fx.json"),
    JSON.stringify({
      base: "CNY",
      date: "2026-12-03",
      rates: { CNY: 1, USD: 7.2, EUR: 7.8 }
    }),
    "utf8"
  );

  writeFileSync(
    join(fakeRepo, "data", "products.json"),
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: "2026-12-03T00:00:00.000Z",
      products: []
    }),
    "utf8"
  );

  const gitEnv = createSanitizedGitEnv(process.env, {
    GIT_AUTHOR_NAME: "AuditTest",
    GIT_AUTHOR_EMAIL: "audit@example.com",
    GIT_COMMITTER_NAME: "AuditTest",
    GIT_COMMITTER_EMAIL: "audit@example.com"
  });

  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: fakeRepo, env: gitEnv });
  execFileSync("git", ["add", "-A"], { cwd: fakeRepo, env: gitEnv });
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "baseline"], {
    cwd: fakeRepo,
    env: gitEnv
  });

  return { fakeRepo, gitEnv };
}

function runAudit(fakeRepo, args, extraEnv = {}) {
  const env = createSanitizedGitEnv(process.env, {
    SECRET_TOKEN: "must-never-leak-into-sandbox",
    MONITOR_DATA_DIR: "/tmp/outer-polluted-data-dir",
    MONITOR_OUTPUT: "/tmp/outer-polluted-products.json",
    ...extraEnv
  });
  return spawnSync(process.execPath, [join(fakeRepo, "scripts", "nightly-audit.mjs"), ...args], {
    cwd: fakeRepo,
    env,
    encoding: "utf8"
  });
}

test("nightly-audit isolates npm check/test from MONITOR_DATA_DIR/MONITOR_OUTPUT/FD3 leaks and enforces CAS watermarks", () => {
  const work = mkdtempSync(join(tmpdir(), "resnode-nightly-test-"));
  try {
    const { fakeRepo, gitEnv } = createFakeAuditRepo(work);
    const sha1 = execFileSync("git", ["rev-parse", "main"], { cwd: fakeRepo, env: gitEnv, encoding: "utf8" }).trim();

    // 1. Missing watermark fails closed
    const missingRes = runAudit(fakeRepo, ["main"]);
    assert.notEqual(missingRes.status, 0);
    assert.match(missingRes.stderr, /Missing or invalid trusted watermark/);

    // 2. Initialize baseline watermark
    const initRes = runAudit(fakeRepo, ["--init-baseline", "main", sha1]);
    assert.equal(initRes.status, 0, initRes.stderr);
    const initJson = JSON.parse(initRes.stdout.trim().split("\n").pop());
    assert.equal(initJson.initialized, true);
    assert.equal(initJson.sha, sha1);

    // 3. Unchanged commit short-circuits without running Codex review
    const unchangedRes = runAudit(fakeRepo, ["main"]);
    assert.equal(unchangedRes.status, 0, unchangedRes.stderr);
    const unchangedJson = JSON.parse(unchangedRes.stdout.trim().split("\n").pop());
    assert.equal(unchangedJson.mode, "short-circuit-unchanged");
    assert.equal(unchangedJson.needsCodexReview, false);

    // 4. Data-only commit (data/products.json + data/fx.json) short-circuits and auto-advances watermark
    writeFileSync(
      join(fakeRepo, "data", "products.json"),
      JSON.stringify({ schemaVersion: 1, generatedAt: "2026-12-04T00:00:00.000Z", products: [] }),
      "utf8"
    );
    execFileSync("git", ["add", "data/products.json"], { cwd: fakeRepo, env: gitEnv });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "data refresh"], {
      cwd: fakeRepo,
      env: gitEnv
    });
    const sha2 = execFileSync("git", ["rev-parse", "main"], { cwd: fakeRepo, env: gitEnv, encoding: "utf8" }).trim();

    const dataOnlyRes = runAudit(fakeRepo, ["main"]);
    assert.equal(dataOnlyRes.status, 0, dataOnlyRes.stderr);
    const dataOnlyJson = JSON.parse(dataOnlyRes.stdout.trim().split("\n").pop());
    assert.equal(dataOnlyJson.mode, "short-circuit-data-only");
    assert.equal(dataOnlyJson.needsCodexReview, false);
    const wmAfterData = JSON.parse(readFileSync(join(fakeRepo, ".local", "nightly-audit-watermark.json"), "utf8"));
    assert.equal(wmAfterData.main.sha, sha2);

    // 5. Code delta commit runs check + test (with clean env & no FD 3 leak!) + monitor:validate, keeping watermark until --mark-reviewed
    writeFileSync(join(fakeRepo, "feature.js"), "export const ok = true;\n", "utf8");
    execFileSync("git", ["add", "feature.js"], { cwd: fakeRepo, env: gitEnv });
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "code change"], {
      cwd: fakeRepo,
      env: gitEnv
    });
    const sha3 = execFileSync("git", ["rev-parse", "main"], { cwd: fakeRepo, env: gitEnv, encoding: "utf8" }).trim();

    const deltaRes = runAudit(fakeRepo, ["main"]);
    assert.equal(deltaRes.status, 0, `full-delta failed:\nstdout=${deltaRes.stdout}\nstderr=${deltaRes.stderr}`);
    const deltaJson = JSON.parse(deltaRes.stdout.trim().split("\n").pop());
    assert.equal(deltaJson.ok, true);
    assert.equal(deltaJson.mode, "full-delta");
    assert.equal(deltaJson.prevSha, sha2);
    assert.equal(deltaJson.pinnedSha, sha3);
    assert.equal(deltaJson.needsCodexReview, true);
    assert.deepEqual(deltaJson.codeChangedFiles, ["feature.js"]);

    // Watermark must remain at sha2 before explicit --mark-reviewed
    const wmBeforeMark = JSON.parse(readFileSync(join(fakeRepo, ".local", "nightly-audit-watermark.json"), "utf8"));
    assert.equal(wmBeforeMark.main.sha, sha2);

    // Wrong --expected-prev must fail CAS check
    const badCasRes = runAudit(fakeRepo, ["--mark-reviewed", "main", sha3, "--expected-prev", sha1]);
    assert.notEqual(badCasRes.status, 0);
    assert.match(badCasRes.stderr, /Watermark CAS mismatch/);

    // Matching --expected-prev advances watermark atomically, and backward rollback to sha2 is refused
    const okCasRes = runAudit(fakeRepo, ["--mark-reviewed", "main", sha3, "--expected-prev", sha2]);
    assert.equal(okCasRes.status, 0, okCasRes.stderr);
    const wmAfterMark = JSON.parse(readFileSync(join(fakeRepo, ".local", "nightly-audit-watermark.json"), "utf8"));
    assert.equal(wmAfterMark.main.sha, sha3);

    const rollbackRes = runAudit(fakeRepo, ["--mark-reviewed", "main", sha2, "--expected-prev", sha3]);
    assert.notEqual(rollbackRes.status, 0);
    assert.match(rollbackRes.stderr, /Refusing to regress watermark/);
    assert.equal(existsSync(join(fakeRepo, ".local", "nightly-audit.flock")), true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
