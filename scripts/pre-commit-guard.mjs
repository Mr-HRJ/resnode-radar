import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const LOCK_STAMP_FILE = ".t3-lock-sha256";
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides"];

class GuardBlockedError extends Error {}

function fail(msg) {
  throw new GuardBlockedError(msg);
}

function git(args, options = {}) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    ...options
  });
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function readStamp(modulesDir) {
  const p = join(modulesDir, LOCK_STAMP_FILE);
  try {
    const lst = lstatSync(p);
    if (lst.isSymbolicLink() || !lst.isFile()) return "";
    return readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
}

function extractDepSpec(pkgJsonText) {
  const parsed = JSON.parse(pkgJsonText);
  const spec = {};
  for (const field of DEP_FIELDS) {
    if (parsed[field]) spec[field] = parsed[field];
  }
  return JSON.stringify(spec);
}

let tempStageDir = null;

try {
  // 1. Parse all staged entries with NUL delimiter (handles spaces, renames, AND pure deletions)
  const rawNameStatus = git(["diff", "--cached", "--name-status", "-z"]);
  if (rawNameStatus) {
    const tokens = rawNameStatus.split("\0").filter(Boolean);
    const entries = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const status = tokens[i];
      const code = status[0];
      if (code === "R" || code === "C") {
        const oldPath = tokens[++i];
        const newPath = tokens[++i];
        entries.push({ code, path: newPath, oldPath });
      } else {
        const filePath = tokens[++i];
        entries.push({ code, path: filePath, oldPath: null });
      }
    }

    // 2. Block sensitive, secret, or runtime state paths
    const forbiddenPathRe =
      /^(\.local\/|docs\/server-connection\.md$|.*\.pem$|.*\.key$|\.env($|\.(?!example$|sample$|template$))|data\/.*\.sqlite|data\/.*\.lock$)/;
    for (const entry of entries) {
      if (entry.code !== "D" && forbiddenPathRe.test(entry.path)) {
        fail(`Refusing to commit sensitive or local runtime file: ${entry.path}`);
      }
    }

    // 3. Full-buffer staged diff scan
    const fullDiff = git(["diff", "--cached", "-U0", "--no-ext-diff"]);
    const secretContentRe =
      /^\+(?!\+\+).*(?:BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY|\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|AKIA[0-9A-Z]{16}|sk-(?:proj|live|svcacct)-[A-Za-z0-9_-]{24,}|sk-ant-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_-]{24,}|sbp_[a-f0-9]{40})\b)/m;
    if (secretContentRe.test(fullDiff)) {
      fail("Private key or high-confidence API/cloud credential detected in staged diff.");
    }

    // 4. Anti-Reward-Hacking Test Guard (exact npm test glob rules; forbids dot-hidden filenames like .foo.test.mjs)
    const isNodeUnitTestPath = (p) =>
      Boolean(
        p &&
          /^(?:packages\/contracts\/test|apps\/collector\/test|apps\/server\/test|scripts)\/[^./][^/]*\.test\.mjs$/.test(p)
      );
    const isWebVitestPath = (p) =>
      Boolean(p && /^apps\/web\/test\/(?:[^./][^/]*\/)*[^./][^/]*\.test\.m?js$/.test(p));
    const isBrowserE2ePath = (p) => p === "apps/web/e2e/browser-e2e.mjs";
    const isDiscoveredTestPath = (p) =>
      Boolean(p && (isNodeUnitTestPath(p) || isWebVitestPath(p) || isBrowserE2ePath(p)));

    if (process.env.ALLOW_TEST_SHRINK !== "1") {
      const touchedTestPaths = [];
      for (const entry of entries) {
        if (entry.code === "D" && isDiscoveredTestPath(entry.path)) {
          fail(
            `Deleting discovered test file '${entry.path}' is blocked by anti-reward-hacking guard (set ALLOW_TEST_SHRINK=1 if intentionally retiring obsolete tests).`
          );
        }
        if (entry.code === "R" && isDiscoveredTestPath(entry.oldPath) && !isDiscoveredTestPath(entry.path)) {
          fail(
            `Moving discovered test file '${entry.oldPath}' outside npm test discovery scope ('${entry.path}') is blocked.`
          );
        }
        if (isDiscoveredTestPath(entry.path)) touchedTestPaths.push(entry.path);
        if (entry.oldPath && isDiscoveredTestPath(entry.oldPath)) touchedTestPaths.push(entry.oldPath);
      }

      if (touchedTestPaths.length > 0) {
        const testDiff = git(["diff", "--cached", "-U0", "--no-ext-diff", "--", ...new Set(touchedTestPaths)]);
        const skipRe =
          /^\+(?!\+\+).*(?:\b(?:it|test|describe)(?:\.[A-Za-z0-9_$]+)*\.(?:skip|only|todo|fixme)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*(?:\(|\.|`))/m;
        if (skipRe.test(testDiff)) {
          fail("Added skip/only/todo/fixme modifier in test files. Fix the underlying bug instead of bypassing tests.");
        }
        const assertTokenRe = /\b(?:assert\.|assert\(|expect\()/;
        let removedAsserts = 0;
        let addedAsserts = 0;
        for (const line of testDiff.split("\n")) {
          if (line.startsWith("-") && !line.startsWith("---")) {
            if (assertTokenRe.test(line.slice(1))) removedAsserts += 1;
          } else if (line.startsWith("+") && !line.startsWith("+++")) {
            if (assertTokenRe.test(line.slice(1))) addedAsserts += 1;
          }
        }
        if (removedAsserts > addedAsserts) {
          fail(
            `Staged test diff removes more assertions (${removedAsserts}) than it adds (${addedAsserts}). Fix the implementation rather than weakening tests (or set ALLOW_TEST_SHRINK=1 when retiring obsolete specs).`
          );
        }
      }
    }

    // 5. Materialize exact staged index tree (git write-tree) AND verify lockfile-stamped dependencies
    tempStageDir = mkdtempSync(join(tmpdir(), "resnode-staged-tree-"));
    const treeSha = git(["write-tree"]).trim();
    const archive = spawnSync("git", ["archive", "--format=tar", treeSha], {
      cwd: repoRoot,
      maxBuffer: 256 * 1024 * 1024
    });
    if (archive.status !== 0) {
      fail(`Failed to archive staged index tree ${treeSha}`);
    }
    const untar = spawnSync("tar", ["-x", "-C", tempStageDir], {
      input: archive.stdout,
      maxBuffer: 256 * 1024 * 1024
    });
    if (untar.status !== 0) {
      fail("Failed to unpack staged index tree for isolated verification.");
    }

    // Check if any staged package.json altered dependency specs without staging package-lock.json
    const lockfileStaged = entries.some((e) => e.path === "package-lock.json");
    if (!lockfileStaged) {
      const stagedManifests = entries
        .filter((e) => e.code !== "D" && (e.path === "package.json" || /^(?:packages|apps)\/[^/]+\/package\.json$/.test(e.path)))
        .map((e) => e.path);
      for (const manifestPath of stagedManifests) {
        const headProbe = spawnSync("git", ["show", `HEAD:${manifestPath}`], { cwd: repoRoot, encoding: "utf8" });
        if (headProbe.status === 0) {
          const stagedSpec = extractDepSpec(readFileSync(join(tempStageDir, manifestPath), "utf8"));
          const headSpec = extractDepSpec(headProbe.stdout);
          if (stagedSpec !== headSpec) {
            fail(`Staged '${manifestPath}' modifies dependency declarations without staging an updated package-lock.json.`);
          }
        }
      }
    }

    const stagedLockPath = join(tempStageDir, "package-lock.json");
    const stagedLockHash = existsSync(stagedLockPath) ? sha256File(stagedLockPath) : "";
    const repoModules = join(repoRoot, "node_modules");

    if (
      stagedLockHash &&
      existsSync(repoModules) &&
      !lstatSync(repoModules).isSymbolicLink() &&
      readStamp(repoModules) === stagedLockHash
    ) {
      const stageModules = join(tempStageDir, "node_modules");
      mkdirSync(stageModules, { recursive: true });
      for (const item of readdirSync(repoModules)) {
        if (item === "@resnode-radar") continue;
        symlinkSync(join(repoModules, item), join(stageModules, item));
      }
      const scopeDir = join(stageModules, "@resnode-radar");
      mkdirSync(scopeDir, { recursive: true });
      symlinkSync("../../packages/contracts", join(scopeDir, "contracts"), "dir");
      symlinkSync("../../apps/collector", join(scopeDir, "collector"), "dir");
      symlinkSync("../../apps/server", join(scopeDir, "server"), "dir");
      symlinkSync("../../apps/web", join(scopeDir, "web"), "dir");
    } else {
      console.log("[git-guard] Staged lockfile differs from stamped workspace node_modules; running isolated npm ci...");
      execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
        cwd: tempStageDir,
        stdio: "inherit"
      });
    }

    console.log("[git-guard] Verifying materialized staged index tree (npm run check)...");
    execFileSync("npm", ["run", "check"], { cwd: tempStageDir, stdio: "inherit" });

    // 6. Run staged Node unit & Vitest files against tempStageDir
    const stagedNodeTests = entries
      .filter((e) => e.code !== "D" && isNodeUnitTestPath(e.path))
      .map((e) => e.path);
    if (stagedNodeTests.length > 0) {
      console.log(`[git-guard] Running ${stagedNodeTests.length} staged Node test file(s)...`);
      execFileSync(process.execPath, ["--test", ...stagedNodeTests], {
        cwd: tempStageDir,
        stdio: "inherit"
      });
    }

    const stagedWebTests = entries
      .filter((e) => e.code !== "D" && isWebVitestPath(e.path))
      .map((e) => e.path);
    if (stagedWebTests.length > 0) {
      console.log("[git-guard] Running apps/web Vitest suite...");
      execFileSync("npm", ["--workspace", "@resnode-radar/web", "run", "test"], {
        cwd: tempStageDir,
        stdio: "inherit"
      });
    }
  }
} catch (err) {
  if (err instanceof GuardBlockedError) {
    console.error(`BLOCKED [git-guard]: ${err.message}`);
  } else {
    console.error(`BLOCKED [git-guard]: Verification failed — ${err?.message || err}`);
  }
  process.exitCode = 1;
} finally {
  if (tempStageDir) {
    rmSync(tempStageDir, { recursive: true, force: true });
  }
}
