import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));

function git(args, options = {}) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    ...options
  });
}

function fail(msg) {
  console.error(`BLOCKED [git-guard]: ${msg}`);
  process.exit(1);
}

// 1. Parse all staged entries with NUL delimiter (handles spaces, renames, AND pure deletions)
const rawNameStatus = git(["diff", "--cached", "--name-status", "-z"]);
if (!rawNameStatus) {
  process.exit(0);
}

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

// 3. Full-buffer staged diff scan (immune to SIGPIPE + pipefail truncation)
const fullDiff = git(["diff", "--cached", "-U0", "--no-ext-diff"]);
const secretContentRe =
  /^\+(?!\+\+).*(?:BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY|\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|AKIA[0-9A-Z]{16}|sk-proj-[A-Za-z0-9_-]{40,}|sk-ant-api03-[A-Za-z0-9_-]{40,}|sbp_[a-f0-9]{40})\b)/m;
if (secretContentRe.test(fullDiff)) {
  fail("Private key or high-confidence API/cloud credential detected in staged diff.");
}

// 4. Anti-Reward-Hacking Test Guard (runs on BOTH pre-commit AND pre-merge-commit, matching exact npm test discovery)
const isNodeUnitTestPath = (p) =>
  Boolean(p && /^(?:packages\/contracts\/test|apps\/collector\/test|apps\/server\/test|scripts)\/[^/]+\.test\.mjs$/.test(p));
const isWebVitestPath = (p) => Boolean(p && /^apps\/web\/test\/(?:.+\/)?[^/]+\.test\.m?js$/.test(p));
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
    const skipRe = /^\+(?!\+\+).*\b(?:it|test|describe)\.(?:skip|only|todo|fixme)\s*\(/m;
    if (skipRe.test(testDiff)) {
      fail("Added .skip/.only/.todo/.fixme in test files. Fix the underlying bug instead of bypassing tests.");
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

// 5. ALWAYS materialize exact staged index tree (git write-tree) in an isolated temp dir
// so neither unstaged edits NOR forgotten untracked files in the working tree can mask broken commits.
const tempStageDir = mkdtempSync(join(tmpdir(), "resnode-staged-tree-"));

try {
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
  if (existsSync(join(repoRoot, "node_modules"))) {
    const stageModules = join(tempStageDir, "node_modules");
    mkdirSync(stageModules, { recursive: true });
    for (const item of readdirSync(join(repoRoot, "node_modules"))) {
      if (item === "@resnode-radar") continue;
      symlinkSync(join(repoRoot, "node_modules", item), join(stageModules, item));
    }
    const scopeDir = join(stageModules, "@resnode-radar");
    mkdirSync(scopeDir, { recursive: true });
    symlinkSync("../../packages/contracts", join(scopeDir, "contracts"), "dir");
    symlinkSync("../../apps/collector", join(scopeDir, "collector"), "dir");
    symlinkSync("../../apps/server", join(scopeDir, "server"), "dir");
    symlinkSync("../../apps/web", join(scopeDir, "web"), "dir");
  }

  console.log("[git-guard] Verifying materialized staged index tree (npm run check)...");
  execFileSync("npm", ["run", "check"], { cwd: tempStageDir, stdio: "inherit" });

  // 6. Run staged Node unit & Vitest files using literal argument arrays against tempStageDir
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
} finally {
  rmSync(tempStageDir, { recursive: true, force: true });
}
