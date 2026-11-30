import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const LOCK_STAMP_FILE = ".t3-lock-sha256";
const LOCK_COMPARABLE_DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const VALID_NPM_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

// Entire source existence, non-symlink, stamp verification, and APFS CoW copy run atomically under LOCK_SH.
// Exits 10 cleanly if repoModules is absent/modified/mismatched so private npm ci fallback runs without ENOENT races.
const ATOMIC_SH_SNAPSHOT_PY = [
  "import fcntl, os, shutil, subprocess, sys",
  "lock_path, repo_modules, stage_modules, expected_hash, stamp_name = sys.argv[1:]",
  "fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)",
  "fcntl.flock(fd, fcntl.LOCK_SH)",
  "if not os.path.exists(repo_modules) or os.path.islink(repo_modules) or not os.path.isdir(repo_modules):",
  "    sys.exit(10)",
  "stamp_path = os.path.join(repo_modules, stamp_name)",
  "if not os.path.isfile(stamp_path) or os.path.islink(stamp_path):",
  "    sys.exit(10)",
  "with open(stamp_path, 'r', encoding='utf-8') as fh:",
  "    if fh.read().strip() != expected_hash:",
  "        sys.exit(10)",
  "rc = subprocess.call(['/bin/cp', '-Rc', repo_modules, stage_modules])",
  "if rc != 0:",
  "    shutil.rmtree(stage_modules, ignore_errors=True)",
  "    sys.exit(10)",
  "copied_stamp = os.path.join(stage_modules, stamp_name)",
  "if not os.path.isfile(copied_stamp) or os.path.islink(copied_stamp):",
  "    shutil.rmtree(stage_modules, ignore_errors=True)",
  "    sys.exit(10)",
  "with open(copied_stamp, 'r', encoding='utf-8') as fh:",
  "    if fh.read().strip() != expected_hash:",
  "        shutil.rmtree(stage_modules, ignore_errors=True)",
  "        sys.exit(10)",
  "sys.exit(0)"
].join("\n");

class GuardBlockedError extends Error {}

function fail(msg) {
  throw new GuardBlockedError(msg);
}

function lstatOrNull(filePath) {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

function git(args, options = {}) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    ...options
  });
}

function resolveGitCommonDir() {
  const raw = git(["rev-parse", "--git-common-dir"]).trim();
  return resolve(repoRoot, raw);
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function pickLockComparableFields(manifestObj, { includeWorkspaces = false } = {}) {
  const out = {
    name: typeof manifestObj?.name === "string" ? manifestObj.name : "",
    version: typeof manifestObj?.version === "string" ? manifestObj.version : ""
  };
  if (includeWorkspaces) {
    out.workspaces = Array.isArray(manifestObj?.workspaces) ? [...manifestObj.workspaces].sort() : [];
  }
  for (const field of LOCK_COMPARABLE_DEP_FIELDS) {
    const val = manifestObj?.[field];
    if (val && typeof val === "object" && Object.keys(val).length > 0) {
      out[field] = val;
    }
  }
  return out;
}

// Expands npm workspace patterns (literal paths, `packages/*`, `apps/**`) matching npm workspace semantics.
function expandWorkspacePatterns(rootDir, rawPatterns) {
  if (!Array.isArray(rawPatterns)) {
    fail("package.json 'workspaces' must be an array.");
  }
  const rootReal = realpathSync(rootDir);
  const results = new Set();

  function walkSegments(curRel, segments, idx) {
    if (idx >= segments.length) {
      const fullDir = join(rootDir, curRel);
      const dirLst = lstatOrNull(fullDir);
      if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) return;
      const pkgLst = lstatOrNull(join(fullDir, "package.json"));
      if (pkgLst && !pkgLst.isSymbolicLink() && pkgLst.isFile()) {
        const realDir = realpathSync(fullDir);
        if (realDir.startsWith(`${rootReal}/`)) {
          results.add(curRel);
        }
      }
      return;
    }

    const seg = segments[idx];
    const baseDir = curRel ? join(rootDir, curRel) : rootDir;
    const baseLst = lstatOrNull(baseDir);
    if (!baseLst || baseLst.isSymbolicLink() || !baseLst.isDirectory()) return;

    if (seg === "*") {
      for (const child of readdirSync(baseDir).sort()) {
        if (child.startsWith(".") || child === "node_modules") continue;
        const nextRel = curRel ? `${curRel}/${child}` : child;
        const childLst = lstatOrNull(join(rootDir, nextRel));
        if (childLst && !childLst.isSymbolicLink() && childLst.isDirectory()) {
          walkSegments(nextRel, segments, idx + 1);
        }
      }
    } else if (seg === "**") {
      walkSegments(curRel, segments, idx + 1);
      for (const child of readdirSync(baseDir).sort()) {
        if (child.startsWith(".") || child === "node_modules") continue;
        const nextRel = curRel ? `${curRel}/${child}` : child;
        const childLst = lstatOrNull(join(rootDir, nextRel));
        if (childLst && !childLst.isSymbolicLink() && childLst.isDirectory()) {
          walkSegments(nextRel, segments, idx);
        }
      }
    } else {
      const nextRel = curRel ? `${curRel}/${seg}` : seg;
      walkSegments(nextRel, segments, idx + 1);
    }
  }

  for (const raw of rawPatterns) {
    if (typeof raw !== "string") {
      fail(`Invalid non-string workspace pattern in package.json: ${String(raw)}`);
    }
    const cleaned = raw.trim().replace(/\/+$/, "");
    if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\\")) {
      fail(`Unsafe workspace pattern '${raw}' in package.json`);
    }
    const segs = cleaned.split("/");
    if (segs.some((s) => !s || s === "." || s === "..")) {
      fail(`Unsafe workspace path traversal '${raw}' in package.json`);
    }
    if (cleaned.includes("*")) {
      walkSegments("", segs, 0);
    } else {
      const manifestPath = join(rootDir, cleaned, "package.json");
      const mLst = lstatOrNull(manifestPath);
      if (!mLst || mLst.isSymbolicLink() || !mLst.isFile()) {
        fail(`Workspace '${cleaned}' declared in package.json is missing '${cleaned}/package.json' in staged tree.`);
      }
      walkSegments("", segs, 0);
    }
  }
  return [...results].sort();
}

// ALWAYS verifies staged root & workspace manifests against staged package-lock.json (even when package-lock.json is staged!).
function verifyStagedManifestsAndLockfile(stageRoot, entries) {
  const rootPkg = JSON.parse(readFileSync(join(stageRoot, "package.json"), "utf8"));
  const lockPath = join(stageRoot, "package-lock.json");
  if (!existsSync(lockPath)) {
    fail("Missing package-lock.json in staged commit tree.");
  }
  const lockJson = JSON.parse(readFileSync(lockPath, "utf8"));
  const lockPackages = lockJson.packages || {};
  const lockRoot = lockPackages[""];
  if (!lockRoot || typeof lockRoot !== "object") {
    fail("package-lock.json is missing root packages[''] entry.");
  }

  if (
    canonicalJson(pickLockComparableFields(rootPkg, { includeWorkspaces: true })) !==
    canonicalJson(pickLockComparableFields(lockRoot, { includeWorkspaces: true }))
  ) {
    fail(
      "Root package.json (name/version/workspaces/dependencies) is out of sync with package-lock.json packages['']."
    );
  }

  // Also check `overrides` (not echoed in lock.packages['']) when package-lock.json was not staged
  const lockfileStaged = entries.some((e) => e.path === "package-lock.json");
  if (!lockfileStaged) {
    const headProbe = spawnSync("git", ["show", "HEAD:package.json"], { cwd: repoRoot, encoding: "utf8" });
    if (headProbe.status === 0) {
      const headPkg = JSON.parse(headProbe.stdout);
      if (canonicalJson(rootPkg.overrides || {}) !== canonicalJson(headPkg.overrides || {})) {
        fail("Staged package.json modifies 'overrides' without staging an updated package-lock.json.");
      }
    }
  }

  const workspaceRels = expandWorkspacePatterns(stageRoot, rootPkg.workspaces || []);
  const declaredSet = new Set(workspaceRels);
  const expectedLinkKeys = new Set();

  for (const wsRel of workspaceRels) {
    const wsPkg = JSON.parse(readFileSync(join(stageRoot, wsRel, "package.json"), "utf8"));
    const pkgName = typeof wsPkg.name === "string" ? wsPkg.name.trim() : "";
    if (!VALID_NPM_NAME_RE.test(pkgName)) {
      fail(`Invalid or unsafe workspace package name '${pkgName}' in ${wsRel}/package.json.`);
    }
    const lockMember = lockPackages[wsRel];
    if (!lockMember || typeof lockMember !== "object") {
      fail(`Workspace '${wsRel}' is missing from package-lock.json packages.`);
    }
    const normalizedLockMember = {
      ...lockMember,
      name: typeof lockMember.name === "string" ? lockMember.name : pkgName
    };
    if (
      canonicalJson(pickLockComparableFields(wsPkg)) !==
      canonicalJson(pickLockComparableFields(normalizedLockMember))
    ) {
      fail(
        `Staged '${wsRel}/package.json' dependency/version declarations do not match package-lock.json packages['${wsRel}']. Run npm install --package-lock-only and stage package-lock.json.`
      );
    }

    const linkKey = `node_modules/${pkgName}`;
    expectedLinkKeys.add(linkKey);
    const lockLink = lockPackages[linkKey];
    if (!lockLink || lockLink.link !== true || lockLink.resolved !== wsRel) {
      fail(`package-lock.json is missing workspace link '${linkKey} -> ${wsRel}'.`);
    }
  }

  for (const [pkgKey, pkgVal] of Object.entries(lockPackages)) {
    if (!pkgKey) continue;
    if (!pkgKey.includes("node_modules")) {
      if (!declaredSet.has(pkgKey)) {
        fail(
          `package-lock.json still contains workspace entry '${pkgKey}' which is no longer matched by package.json workspaces.`
        );
      }
    } else if (pkgVal && pkgVal.link === true && !expectedLinkKeys.has(pkgKey)) {
      fail(`package-lock.json contains stale workspace symlink entry '${pkgKey}'.`);
    }
  }

  return workspaceRels;
}

// Safely links declared workspaces inside stageModules after validating boundaries (never calls recursive rmSync).
function linkDeclaredWorkspaces(modulesDir, stageRoot, workspaceRels) {
  const modLst = lstatOrNull(modulesDir);
  if (!modLst || modLst.isSymbolicLink() || !modLst.isDirectory()) {
    fail(`Invalid stage node_modules directory: ${modulesDir}`);
  }
  const modulesReal = realpathSync(modulesDir);
  const rootReal = realpathSync(stageRoot);

  const plannedLinks = [];
  const seenNames = new Set();
  const touchedScopes = new Set(["@resnode-radar"]);

  for (const wsRel of workspaceRels) {
    const wsDir = join(stageRoot, wsRel);
    const wsReal = realpathSync(wsDir);
    if (!wsReal.startsWith(`${rootReal}/`)) {
      fail(`Workspace '${wsRel}' escaped staged tree (${wsReal}).`);
    }
    const wsPkg = JSON.parse(readFileSync(join(wsDir, "package.json"), "utf8"));
    const pkgName = typeof wsPkg.name === "string" ? wsPkg.name.trim() : "";
    if (!VALID_NPM_NAME_RE.test(pkgName)) {
      fail(`Invalid workspace package name '${pkgName}' in ${wsRel}/package.json.`);
    }
    if (seenNames.has(pkgName)) {
      fail(`Duplicate workspace package name '${pkgName}'.`);
    }
    seenNames.add(pkgName);

    const parts = pkgName.split("/");
    if (parts.length === 2) {
      touchedScopes.add(parts[0]);
      const scopePath = join(modulesDir, parts[0]);
      const scopeLst = lstatOrNull(scopePath);
      if (scopeLst && (scopeLst.isSymbolicLink() || !scopeLst.isDirectory())) {
        fail(`Scope path '${scopePath}' in node_modules is not a real directory.`);
      }
    }

    const linkPath = join(modulesDir, ...parts);
    const existingLst = lstatOrNull(linkPath);
    if (existingLst && !existingLst.isSymbolicLink()) {
      fail(`Workspace link path '${linkPath}' is occupied by a non-symlink directory/file.`);
    }
    plannedLinks.push({ wsReal, linkPath });
  }

  for (const scope of touchedScopes) {
    const scopePath = join(modulesDir, scope);
    const scopeLst = lstatOrNull(scopePath);
    if (!scopeLst) continue;
    if (scopeLst.isSymbolicLink()) {
      fail(`Refusing to unlink inside symlinked scope directory '${scopePath}'.`);
    }
    if (scopeLst.isDirectory()) {
      const scopeReal = realpathSync(scopePath);
      if (!scopeReal.startsWith(`${modulesReal}/`)) {
        fail(`Scope directory '${scopePath}' escaped stage node_modules.`);
      }
      for (const entry of readdirSync(scopePath)) {
        const entryPath = join(scopePath, entry);
        if (lstatOrNull(entryPath)?.isSymbolicLink()) {
          unlinkSync(entryPath);
        }
      }
    }
  }

  for (const { wsReal, linkPath } of plannedLinks) {
    const parentDir = dirname(linkPath);
    mkdirSync(parentDir, { recursive: true });
    const parentReal = realpathSync(parentDir);
    if (parentReal !== modulesReal && !parentReal.startsWith(`${modulesReal}/`)) {
      fail(`Link parent '${parentDir}' escaped stage node_modules.`);
    }
    if (lstatOrNull(linkPath)?.isSymbolicLink()) {
      unlinkSync(linkPath);
    }
    symlinkSync(relative(parentReal, wsReal), linkPath, "dir");
    if (realpathSync(linkPath) !== wsReal) {
      fail(`Workspace symlink '${linkPath}' failed target verification.`);
    }
  }
}

let tempStageDir = null;

try {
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

    const forbiddenPathRe =
      /^(\.local\/|docs\/server-connection\.md$|.*\.pem$|.*\.key$|\.env($|\.(?!example$|sample$|template$))|data\/.*\.sqlite|data\/.*\.lock$)/;
    for (const entry of entries) {
      if (entry.code !== "D" && forbiddenPathRe.test(entry.path)) {
        fail(`Refusing to commit sensitive or local runtime file: ${entry.path}`);
      }
    }

    const fullDiff = git(["diff", "--cached", "-U0", "--no-ext-diff"]);
    const secretContentRe =
      /^\+(?!\+\+).*(?:BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY|\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|AKIA[0-9A-Z]{16}|sk-(?:proj|live|svcacct)-[A-Za-z0-9_-]{24,}|sk-ant-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_-]{24,}|sbp_[a-f0-9]{40})\b)/m;
    if (secretContentRe.test(fullDiff)) {
      fail("Private key or high-confidence API/cloud credential detected in staged diff.");
    }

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

    const workspaceRels = verifyStagedManifestsAndLockfile(tempStageDir, entries);
    const stagedLockHash = sha256File(join(tempStageDir, "package-lock.json"));
    const repoModules = join(repoRoot, "node_modules");
    const stageModules = join(tempStageDir, "node_modules");
    const depsLock = join(resolveGitCommonDir(), "t3-deps.flock");

    let snapshotReady = false;
    if (process.platform === "darwin") {
      const snapRes = spawnSync(
        "/usr/bin/python3",
        ["-c", ATOMIC_SH_SNAPSHOT_PY, depsLock, repoModules, stageModules, stagedLockHash, LOCK_STAMP_FILE],
        { cwd: repoRoot, stdio: ["ignore", "ignore", "pipe"] }
      );
      if (snapRes.status === 0) {
        linkDeclaredWorkspaces(stageModules, tempStageDir, workspaceRels);
        snapshotReady = true;
      }
    }

    if (!snapshotReady) {
      rmSync(stageModules, { recursive: true, force: true });
      console.log("[git-guard] Running isolated npm ci for staged lockfile...");
      execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
        cwd: tempStageDir,
        stdio: "inherit"
      });
      linkDeclaredWorkspaces(stageModules, tempStageDir, workspaceRels);
    }

    console.log("[git-guard] Verifying materialized staged index tree (npm run check)...");
    execFileSync("npm", ["run", "check"], { cwd: tempStageDir, stdio: "inherit" });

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
