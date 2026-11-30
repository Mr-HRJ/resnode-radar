import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import net from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const selfPath = fileURLToPath(import.meta.url);
const scriptRoot = realpathSync(resolve(fileURLToPath(new URL("../", import.meta.url))));
const cwd = process.env.T3_TARGET_WORKTREE ? realpathSync(resolve(process.env.T3_TARGET_WORKTREE)) : scriptRoot;
const mapsOnly = process.argv.includes("--maps-only");
const LOCK_STAMP_FILE = ".t3-lock-sha256";

const FLOCK_EXEC_PY = [
  "import fcntl, os, sys",
  "lock_path, mode, *cmd = sys.argv[1:]",
  "fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)",
  "flags = fcntl.LOCK_SH if mode == 'sh' else fcntl.LOCK_EX",
  "if mode.endswith('_nb'): flags |= fcntl.LOCK_NB",
  "try:",
  "    fcntl.flock(fd, flags)",
  "except BlockingIOError:",
  "    sys.exit(75)",
  "if fd != 4:",
  "    os.dup2(fd, 4)",
  "    os.close(fd)",
  "os.set_inheritable(4, True)",
  "try:",
  "    os.set_inheritable(3, True)",
  "except OSError:",
  "    pass",
  "os.execvp(cmd[0], cmd)"
].join("\n");

function isFdOpen(fdNum) {
  try {
    fstatSync(fdNum);
    return true;
  } catch {
    return false;
  }
}

function lockedChildStdio(stdoutMode = "ignore") {
  const fd3 = isFdOpen(3) ? 3 : "ignore";
  const fd4 = isFdOpen(4) ? 4 : "ignore";
  return ["ignore", stdoutMode, "inherit", fd3, fd4];
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function lstatOrNull(filePath) {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

function writeAtomicRegularFile(dstPath, contentBufferOrStr, mode = 0o644) {
  mkdirSync(dirname(dstPath), { recursive: true });
  const tmpPath = `${dstPath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmpPath, contentBufferOrStr, { mode });
  renameSync(tmpPath, dstPath);
}

function readStamp(modulesDir) {
  const stampPath = join(modulesDir, LOCK_STAMP_FILE);
  const lst = lstatOrNull(stampPath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return "";
  try {
    return readFileSync(stampPath, "utf8").trim();
  } catch {
    return "";
  }
}

function findPrimaryWorktreeRoot() {
  try {
    const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd,
      encoding: "utf8"
    });
    const first = out.split("\n").find((line) => line.startsWith("worktree "));
    if (!first) return cwd;
    return realpathSync(first.slice("worktree ".length).trim());
  } catch {
    return cwd;
  }
}

function resolveGitCommonDir() {
  try {
    const raw = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8" }).trim();
    return resolve(cwd, raw);
  } catch {
    return join(cwd, ".git");
  }
}

function syncMissingAgentMaps(primaryRoot) {
  if (cwd === primaryRoot) return "primary-checkout";
  const relCandidates = [
    "AGENTS.md",
    "GEMINI.md",
    "packages/contracts/AGENTS.md",
    "packages/contracts/GEMINI.md",
    "apps/collector/AGENTS.md",
    "apps/collector/GEMINI.md",
    "apps/server/AGENTS.md",
    "apps/server/GEMINI.md",
    "apps/web/AGENTS.md",
    "apps/web/GEMINI.md"
  ];
  let copied = 0;
  for (const rel of relCandidates) {
    const src = join(primaryRoot, rel);
    const dst = join(cwd, rel);
    if (!existsSync(src) || !existsSync(dirname(dst))) continue;
    const dstLst = lstatOrNull(dst);
    if (dstLst && !dstLst.isSymbolicLink()) continue;
    writeAtomicRegularFile(dst, readFileSync(src), 0o644);
    copied += 1;
  }
  return copied > 0 ? `seeded-${copied}-maps` : "maps-present";
}

function rebindWorkspaceLinks(modulesDir, targetRoot) {
  if (lstatSync(modulesDir).isSymbolicLink()) {
    throw new Error(`Refusing to rebind workspace links inside symlinked node_modules: ${modulesDir}`);
  }
  const scopeDir = join(modulesDir, "@resnode-radar");
  rmSync(scopeDir, { recursive: true, force: true });

  const rootPkgPath = join(targetRoot, "package.json");
  if (!existsSync(rootPkgPath)) return;
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
  const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];

  for (const wsRel of workspaces) {
    const wsDir = join(targetRoot, wsRel);
    const wsPkgPath = join(wsDir, "package.json");
    if (!existsSync(wsPkgPath)) continue;
    const wsPkg = JSON.parse(readFileSync(wsPkgPath, "utf8"));
    const pkgName = typeof wsPkg.name === "string" ? wsPkg.name : "";
    if (!pkgName) continue;
    const linkPath = join(modulesDir, ...pkgName.split("/"));
    mkdirSync(dirname(linkPath), { recursive: true });
    rmSync(linkPath, { recursive: true, force: true });
    const relTarget = relative(dirname(linkPath), wsDir);
    symlinkSync(relTarget, linkPath, "dir");
    const resolved = realpathSync(linkPath);
    const want = realpathSync(wsDir);
    if (resolved !== want) {
      throw new Error(`Workspace link ${linkPath} resolved to ${resolved}, expected ${want}`);
    }
  }
}

// Execute worker in-place via python3 os.execv with inheritable flock FD (zero separate wrapper process).
function runWithDepsMutex(fnArgs) {
  const depsLock = join(resolveGitCommonDir(), "t3-deps.flock");
  const res = spawnSync(
    "/usr/bin/python3",
    ["-c", FLOCK_EXEC_PY, depsLock, "ex", process.execPath, selfPath, ...fnArgs],
    {
      cwd,
      env: { ...process.env, T3_TARGET_WORKTREE: cwd, T3_DEPS_LOCK_HELD: "1" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit", isFdOpen(3) ? 3 : "ignore"]
    }
  );
  if (res.status !== 0) {
    throw new Error(`Locked dependency setup failed with status ${res.status}`);
  }
  return res.stdout.trim().split("\n").pop() || "npm-ci";
}

function ensureNodeModulesLocked(primaryRoot) {
  const localLock = join(cwd, "package-lock.json");
  const expectedHash = existsSync(localLock) ? sha256File(localLock) : "";
  const localModules = join(cwd, "node_modules");
  const viteBin = join(localModules, "vite", "bin", "vite.js");
  const stampPath = join(localModules, LOCK_STAMP_FILE);

  const localLst = lstatOrNull(localModules);
  if (localLst) {
    if (localLst.isSymbolicLink()) {
      rmSync(localModules, { force: true });
    } else if (existsSync(viteBin) && expectedHash && readStamp(localModules) === expectedHash) {
      rebindWorkspaceLinks(localModules, cwd);
      return "present-verified";
    } else if (cwd !== primaryRoot) {
      rmSync(localModules, { recursive: true, force: true });
    }
  }

  const primaryLock = join(primaryRoot, "package-lock.json");
  const primaryModules = join(primaryRoot, "node_modules");

  if (
    primaryRoot !== cwd &&
    process.platform === "darwin" &&
    expectedHash &&
    existsSync(primaryModules) &&
    !lstatSync(primaryModules).isSymbolicLink() &&
    existsSync(primaryLock) &&
    sha256File(primaryLock) === expectedHash &&
    readStamp(primaryModules) === expectedHash
  ) {
    const stageModules = join(cwd, `.node_modules.stage.${process.pid}`);
    rmSync(stageModules, { recursive: true, force: true });
    try {
      execFileSync("cp", ["-Rc", primaryModules, stageModules], { stdio: lockedChildStdio("ignore") });
      if (readStamp(stageModules) !== expectedHash || readStamp(primaryModules) !== expectedHash) {
        throw new Error("Copied node_modules stamp mismatch; discarding stage.");
      }
      rebindWorkspaceLinks(stageModules, cwd);
      renameSync(stageModules, localModules);
      return "cloned-apfs-cow";
    } catch {
      rmSync(stageModules, { recursive: true, force: true });
      rmSync(localModules, { recursive: true, force: true });
    }
  }

  execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
    cwd,
    stdio: lockedChildStdio("ignore")
  });
  rebindWorkspaceLinks(localModules, cwd);
  if (expectedHash) {
    writeAtomicRegularFile(stampPath, `${expectedHash}\n`, 0o644);
  }
  return "npm-ci";
}

function ensureV2SeedData() {
  const dataDir = join(cwd, "data");
  const v2Latest = join(dataDir, "v2", "latest.json");
  const v1Products = join(dataDir, "products.json");
  const monitorScript = join(cwd, "scripts", "monitor.mjs");
  if (!existsSync(v1Products) || !existsSync(monitorScript)) return "skipped-no-seed-inputs";

  let needsSeed = !existsSync(v2Latest);
  if (!needsSeed) {
    try {
      const parsed = JSON.parse(readFileSync(v2Latest, "utf8"));
      if (!parsed?.snapshotId || parsed?.fallback === "v1") needsSeed = true;
    } catch {
      needsSeed = true;
    }
  }
  if (!needsSeed) return "already-seeded";

  const cleanEnv = {
    ...process.env,
    MONITOR_DATA_DIR: dataDir,
    MONITOR_OUTPUT: v1Products
  };
  execFileSync(process.execPath, [monitorScript, "--seed-v2-from-v1"], {
    cwd,
    env: cleanEnv,
    stdio: "inherit"
  });
  return "seeded-from-v1";
}

function ensureGitHooksConfigured() {
  const globalProbe = spawnSync("git", ["config", "--global", "--get", "core.hooksPath"], {
    cwd,
    encoding: "utf8"
  });
  const hasGlobalHooks = globalProbe.status === 0 && Boolean(globalProbe.stdout.trim());

  if (hasGlobalHooks) {
    spawnSync("git", ["config", "--local", "--unset-all", "core.hooksPath"], { cwd });
  } else if (existsSync(join(cwd, ".githooks", "pre-commit"))) {
    execFileSync("git", ["config", "extensions.worktreeConfig", "true"], { cwd, stdio: "inherit" });
    execFileSync("git", ["config", "--worktree", "core.hooksPath", ".githooks"], { cwd, stdio: "inherit" });
  }

  for (const hookName of ["pre-commit", "pre-merge-commit"]) {
    const hookPath = join(cwd, ".githooks", hookName);
    if (existsSync(hookPath)) {
      accessSync(hookPath, constants.X_OK);
    }
  }
}

function isPortFree(port) {
  return new Promise((resolveFree) => {
    const srv = net.createServer();
    srv.once("error", () => resolveFree(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolveFree(true));
    });
  });
}

async function pickSuggestedPort(primaryRoot) {
  if (cwd === primaryRoot) return 4173;
  const hashNum = createHash("sha256").update(cwd).digest().readUInt16BE(0);
  const basePort = 4210 + (hashNum % 650);
  for (let offset = 0; offset < 50; offset += 1) {
    const candidate = basePort + offset;
    if (await isPortFree(candidate)) return candidate;
  }
  return 0;
}

const primaryRoot = findPrimaryWorktreeRoot();
if (process.argv.includes("--deps-locked-worker")) {
  console.log(ensureNodeModulesLocked(primaryRoot));
  process.exit(0);
}

ensureGitHooksConfigured();
const mapsMode = syncMissingAgentMaps(primaryRoot);
if (mapsOnly) {
  console.log(`[t3-worktree-setup] Maps-only pass complete: maps=${mapsMode} (${cwd})`);
  process.exit(0);
}

const depsMode =
  process.env.T3_DEPS_LOCK_HELD === "1"
    ? ensureNodeModulesLocked(primaryRoot)
    : runWithDepsMutex(["--deps-locked-worker"]);
const seedMode = ensureV2SeedData();
const assignedPort = await pickSuggestedPort(primaryRoot);

if (cwd !== primaryRoot) {
  mkdirSync(join(cwd, ".local"), { recursive: true });
  writeAtomicRegularFile(
    join(cwd, ".local", "worktree-env.json"),
    `${JSON.stringify({ cwd, primaryRoot, port: assignedPort, updatedAt: new Date().toISOString() }, null, 2)}\n`,
    0o644
  );
}

console.log(
  `[t3-worktree-setup] Ready: maps=${mapsMode}, deps=${depsMode}, snapshot=${seedMode}, suggestedPort=${assignedPort} (${cwd})`
);
