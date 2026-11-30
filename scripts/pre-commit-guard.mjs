import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const LOCK_STAMP_FILE = ".t3-lock-sha256";
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides"];

const FLOCK_SH_CP_PY = [
  "import fcntl, os, sys",
  "lock_path, *cmd = sys.argv[1:]",
  "fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)",
  "fcntl.flock(fd, fcntl.LOCK_SH)",
  "os.set_inheritable(fd, True)",
  "os.execvp(cmd[0], cmd)"
].join("\n");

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

function resolveGitCommonDir() {
  const raw = git(["rev-parse", "--git-common-dir"]).trim();
  return resolve(repoRoot, raw);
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

// Order-independent canonical JSON serialization so key reordering does not trigger false lockfile mismatch.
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

function pickManifestFields(pkg) {
  const out = { name: pkg.name || "", version: pkg.version || "" };
  for (const field of DEP_FIELDS) {
    if (pkg[field] && Object.keys(pkg[field]).length > 0) {
      out[field] = pkg[field];
    }
  }
  return out;
}

// Captures root deps, full workspaces membership, AND each workspace member's name/version/deps.
function extractFullWorkspaceSpec(readRelTextFn) {
  const rootRaw = readRelTextFn("package.json");
  if (rootRaw === null) return null;
  const rootPkg = JSON.parse(rootRaw);
  const workspaces = Array.isArray(rootPkg.workspaces) ? [...rootPkg.workspaces].sort() : [];
  const members = {};
  for (const wsRel of workspaces) {
    const wsRaw = readRelTextFn(`${wsRel}/package.json`);
    if (wsRaw === null) {
      members[wsRel] = "__MISSING_WORKSPACE_MANIFEST__";
    } else {
      members[wsRel] = pickManifestFields(JSON.parse(wsRaw));
    }
  }
  return canonicalJson({
    root: pickManifestFields(rootPkg),
    workspaces,
    members
  });
}

function verifyStagedWorkspacesMatchLockfile(stageRoot) {
  const rootPkg = JSON.parse(readFileSync(join(stageRoot, "package.json"), "utf8"));
  const lockPath = join(stageRoot, "package-lock.json");
  if (!existsSync(lockPath)) {
    fail("Missing package-lock.json in staged commit tree.");
  }
  const lockJson = JSON.parse(readFileSync(lockPath, "utf8"));
  const lockPackages = lockJson.packages || {};
  const declaredSet = new Set(Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : []);

  for (const wsRel of declaredSet) {
    const wsManifestPath = join(stageRoot, wsRel, "package.json");
    if (!existsSync(wsManifestPath)) {
      fail(`Workspace '${wsRel}' declared in package.json is missing '${wsRel}/package.json' in staged tree.`);
    }
    if (!Object.prototype.hasOwnProperty.call(lockPackages, wsRel)) {
      fail(`Workspace '${wsRel}' declared in package.json is missing from package-lock.json packages.`);
    }
  }

  for (const pkgKey of Object.keys(lockPackages)) {
    if (!pkgKey || pkgKey.includes("node_modules")) continue;
    if (!declaredSet.has(pkgKey)) {
      fail(
        `package-lock.json still contains workspace entry '${pkgKey}' which is no longer declared in package.json workspaces.`
      );
    }
  }
}

function linkDeclaredWorkspaces(modulesDir, stageRoot) {
  rmSync(join(modulesDir, "@resnode-radar"), { recursive: true, force: true });
  const rootPkg = JSON.parse(readFileSync(join(stageRoot, "package.json"), "utf8"));
  const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  for (const wsRel of workspaces) {
    const wsDir = join(stageRoot, wsRel);
    const wsPkg = JSON.parse(readFileSync(join(wsDir, "package.json"), "utf8"));
    const pkgName = typeof wsPkg.name === "string" ? wsPkg.name : "";
    if (!pkgName) continue;
    const linkPath = join(modulesDir, ...pkgName.split("/"));
    mkdirSync(dirname(linkPath), { recursive: true });
    rmSync(linkPath, { recursive: true, force: true });
    symlinkSync(relative(dirname(linkPath), wsDir), linkPath, "dir");
    if (realpathSync(linkPath) !== realpathSync(wsDir)) {
      fail(`Workspace symlink '${linkPath}' failed to resolve to staged workspace '${wsDir}'.`);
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

    // Materialize exact staged index tree AND an independent APFS CoW dependency snapshot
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

    verifyStagedWorkspacesMatchLockfile(tempStageDir);

    const lockfileStaged = entries.some((e) => e.path === "package-lock.json");
    if (!lockfileStaged) {
      const stagedSpec = extractFullWorkspaceSpec((rel) => {
        const p = join(tempStageDir, rel);
        return existsSync(p) ? readFileSync(p, "utf8") : null;
      });
      const headSpec = extractFullWorkspaceSpec((rel) => {
        const res = spawnSync("git", ["show", `HEAD:${rel}`], { cwd: repoRoot, encoding: "utf8" });
        return res.status === 0 ? res.stdout : null;
      });
      if (headSpec !== null && stagedSpec !== headSpec) {
        fail("Staged workspace/dependency declarations changed without staging an updated package-lock.json.");
      }
    }

    const stagedLockPath = join(tempStageDir, "package-lock.json");
    const stagedLockHash = sha256File(stagedLockPath);
    const repoModules = join(repoRoot, "node_modules");
    const stageModules = join(tempStageDir, "node_modules");
    const depsLock = join(resolveGitCommonDir(), "t3-deps.flock");

    let snapshotReady = false;
    if (
      process.platform === "darwin" &&
      existsSync(repoModules) &&
      !lstatSync(repoModules).isSymbolicLink() &&
      readStamp(repoModules) === stagedLockHash
    ) {
      const cpRes = spawnSync(
        "/usr/bin/python3",
        ["-c", FLOCK_SH_CP_PY, depsLock, "/bin/cp", "-Rc", repoModules, stageModules],
        { cwd: repoRoot, stdio: ["ignore", "ignore", "pipe"] }
      );
      if (cpRes.status === 0 && readStamp(stageModules) === stagedLockHash) {
        linkDeclaredWorkspaces(stageModules, tempStageDir);
        snapshotReady = true;
      } else {
        rmSync(stageModules, { recursive: true, force: true });
      }
    }

    if (!snapshotReady) {
      console.log("[git-guard] Running isolated npm ci for staged lockfile...");
      execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
        cwd: tempStageDir,
        stdio: "inherit"
      });
      linkDeclaredWorkspaces(stageModules, tempStageDir);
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
