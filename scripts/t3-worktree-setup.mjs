import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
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
const VALID_NPM_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

const FLOCK_EXEC_PY = [
  "import fcntl, os, sys",
  "lock_path, mode, target_fd_str, *cmd = sys.argv[1:]",
  "target_fd = int(target_fd_str)",
  "fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)",
  "flags = fcntl.LOCK_SH if mode == 'sh' else fcntl.LOCK_EX",
  "if mode.endswith('_nb'): flags |= fcntl.LOCK_NB",
  "try:",
  "    fcntl.flock(fd, flags)",
  "except BlockingIOError:",
  "    sys.exit(75)",
  "if fd != target_fd:",
  "    os.dup2(fd, target_fd)",
  "    os.close(fd)",
  "os.set_inheritable(target_fd, True)",
  "audit_fd = os.environ.get('T3_AUDIT_LOCK_FD', '')",
  "if audit_fd.isdigit():",
  "    try:",
  "        os.set_inheritable(int(audit_fd), True)",
  "    except OSError:",
  "        pass",
  "st = os.fstat(target_fd)",
  "os.environ['T3_DEPS_LOCK_FD'] = str(target_fd)",
  "os.environ['T3_DEPS_LOCK_ID'] = f'{st.st_dev}:{st.st_ino}'",
  "os.execvp(cmd[0], cmd)"
].join("\n");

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

// Verify explicit env-advertised regular-file lock FD (never touches Node's internal kqueue FD 3!)
function getVerifiedLockFd(fdEnvKey, idEnvKey) {
  const rawFd = process.env[fdEnvKey];
  const expectedId = process.env[idEnvKey];
  if (!rawFd || !/^[34]$/.test(rawFd) || !expectedId) return null;
  const fdNum = Number(rawFd);
  try {
    const st = fstatSync(fdNum);
    if (!st.isFile()) return null;
    return `${st.dev}:${st.ino}` === expectedId ? fdNum : null;
  } catch {
    return null;
  }
}

function buildInheritedStdio(stdoutMode = "ignore") {
  const auditFd = getVerifiedLockFd("T3_AUDIT_LOCK_FD", "T3_AUDIT_LOCK_ID");
  const depsFd = getVerifiedLockFd("T3_DEPS_LOCK_FD", "T3_DEPS_LOCK_ID");
  if (auditFd === null && depsFd === null) {
    return ["ignore", stdoutMode, "inherit"];
  }
  const stdio = ["ignore", stdoutMode, "inherit", "ignore", "ignore"];
  if (auditFd !== null) stdio[auditFd] = auditFd;
  if (depsFd !== null) stdio[depsFd] = depsFd;
  while (stdio.length > 3 && stdio[stdio.length - 1] === "ignore") {
    stdio.pop();
  }
  return stdio;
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
      encoding: "utf8",
      stdio: buildInheritedStdio("pipe")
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
    const raw = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: buildInheritedStdio("pipe")
    }).trim();
    return resolve(cwd, raw);
  } catch {
    return join(cwd, ".git");
  }
}

// Expands npm workspace patterns (literal paths, `packages/*`, `apps/**`) safely within rootDir.
function expandWorkspacePatterns(rootDir, rawPatterns) {
  if (!Array.isArray(rawPatterns)) return [];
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
      throw new Error(`Invalid non-string workspace pattern: ${String(raw)}`);
    }
    const cleaned = raw.trim().replace(/\/+$/, "");
    if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\\")) {
      throw new Error(`Unsafe workspace pattern '${raw}'`);
    }
    const segs = cleaned.split("/");
    if (segs.some((s) => !s || s === "." || s === "..")) {
      throw new Error(`Unsafe workspace path traversal in '${raw}'`);
    }
    if (cleaned.includes("*")) {
      walkSegments("", segs, 0);
    } else {
      const fullDir = join(rootDir, cleaned);
      if (existsSync(join(fullDir, "package.json"))) {
        walkSegments("", segs, 0);
      }
    }
  }
  return [...results].sort();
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

// Validate ALL package names, real boundaries, and existing entries BEFORE unlinking any workspace symlink.
// Never recursively deletes directories (only unlinkSync on verified symlinks inside node_modules).
function rebindWorkspaceLinks(modulesDir, targetRoot) {
  const modLst = lstatOrNull(modulesDir);
  if (!modLst || modLst.isSymbolicLink() || !modLst.isDirectory()) {
    throw new Error(`Refusing to rebind workspace links inside invalid/symlinked node_modules: ${modulesDir}`);
  }
  const modulesReal = realpathSync(modulesDir);
  const rootReal = realpathSync(targetRoot);

  const rootPkgPath = join(targetRoot, "package.json");
  if (!existsSync(rootPkgPath)) return;
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
  const workspaceRels = expandWorkspacePatterns(targetRoot, rootPkg.workspaces || []);

  const plannedLinks = [];
  const seenNames = new Set();
  const touchedScopes = new Set(["@resnode-radar"]);

  for (const wsRel of workspaceRels) {
    const wsDir = join(targetRoot, wsRel);
    const wsReal = realpathSync(wsDir);
    if (!wsReal.startsWith(`${rootReal}/`)) {
      throw new Error(`Workspace '${wsRel}' resolved outside target root (${wsReal})`);
    }
    const wsPkg = JSON.parse(readFileSync(join(wsDir, "package.json"), "utf8"));
    const pkgName = typeof wsPkg.name === "string" ? wsPkg.name.trim() : "";
    if (!VALID_NPM_NAME_RE.test(pkgName)) {
      throw new Error(`Invalid or unsafe workspace package name '${pkgName}' in ${wsRel}/package.json`);
    }
    if (seenNames.has(pkgName)) {
      throw new Error(`Duplicate workspace package name '${pkgName}'`);
    }
    seenNames.add(pkgName);

    const parts = pkgName.split("/");
    if (parts.length === 2) {
      touchedScopes.add(parts[0]);
      const scopePath = join(modulesDir, parts[0]);
      const scopeLst = lstatOrNull(scopePath);
      if (scopeLst && (scopeLst.isSymbolicLink() || !scopeLst.isDirectory())) {
        throw new Error(`Scope path '${scopePath}' is a symlink or non-directory; refusing to modify.`);
      }
    }

    const linkPath = join(modulesDir, ...parts);
    const existingLst = lstatOrNull(linkPath);
    if (existingLst && !existingLst.isSymbolicLink()) {
      throw new Error(`Existing workspace path '${linkPath}' is a real directory/file, not a symlink; aborting.`);
    }
    plannedLinks.push({ pkgName, wsReal, linkPath });
  }

  // Phase 2: Safely unlink ONLY existing symlinks inside touched @scope directories
  for (const scope of touchedScopes) {
    const scopePath = join(modulesDir, scope);
    const scopeLst = lstatOrNull(scopePath);
    if (!scopeLst) continue;
    if (scopeLst.isSymbolicLink()) {
      throw new Error(`Refusing to unlink inside symlinked scope directory: ${scopePath}`);
    }
    if (scopeLst.isDirectory()) {
      const scopeReal = realpathSync(scopePath);
      if (!scopeReal.startsWith(`${modulesReal}/`)) {
        throw new Error(`Scope directory '${scopePath}' escaped node_modules (${scopeReal})`);
      }
      for (const entry of readdirSync(scopePath)) {
        const entryPath = join(scopePath, entry);
        const entryLst = lstatOrNull(entryPath);
        if (entryLst?.isSymbolicLink()) {
          unlinkSync(entryPath);
        }
      }
    }
  }

  // Phase 3: Create validated relative workspace symlinks
  for (const { wsReal, linkPath } of plannedLinks) {
    const parentDir = dirname(linkPath);
    mkdirSync(parentDir, { recursive: true });
    const parentReal = realpathSync(parentDir);
    if (parentReal !== modulesReal && !parentReal.startsWith(`${modulesReal}/`)) {
      throw new Error(`Link parent '${parentDir}' escaped node_modules (${parentReal})`);
    }
    if (lstatOrNull(linkPath)?.isSymbolicLink()) {
      unlinkSync(linkPath);
    }
    symlinkSync(relative(parentReal, wsReal), linkPath, "dir");
    if (realpathSync(linkPath) !== wsReal) {
      throw new Error(`Workspace symlink '${linkPath}' failed target verification.`);
    }
  }
}

function runWithDepsMutex(fnArgs) {
  const depsLock = join(resolveGitCommonDir(), "t3-deps.flock");
  const auditFd = getVerifiedLockFd("T3_AUDIT_LOCK_FD", "T3_AUDIT_LOCK_ID");
  const targetDepsFd = auditFd === 3 ? "4" : "3";
  const spawnStdio = auditFd === 3 ? ["ignore", "pipe", "inherit", 3] : ["ignore", "pipe", "inherit"];

  const res = spawnSync(
    "/usr/bin/python3",
    ["-c", FLOCK_EXEC_PY, depsLock, "ex", targetDepsFd, process.execPath, selfPath, ...fnArgs],
    {
      cwd,
      env: { ...process.env, T3_TARGET_WORKTREE: cwd, T3_DEPS_LOCK_HELD: "1" },
      encoding: "utf8",
      stdio: spawnStdio
    }
  );
  if (res.error) {
    throw new Error(`Failed starting locked dependency worker: ${res.error.message}`);
  }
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
      unlinkSync(localModules);
    } else if (existsSync(viteBin) && expectedHash && readStamp(localModules) === expectedHash) {
      rebindWorkspaceLinks(localModules, cwd);
      return "present-verified";
    } else if (cwd !== primaryRoot) {
      rmSync(localModules, { recursive: true, force: true });
    }
  }

  const primaryLock = join(primaryRoot, "package-lock.json");
  const primaryModules = join(primaryRoot, "node_modules");
  const primaryLst = lstatOrNull(primaryModules);

  if (
    primaryRoot !== cwd &&
    process.platform === "darwin" &&
    expectedHash &&
    primaryLst &&
    !primaryLst.isSymbolicLink() &&
    primaryLst.isDirectory() &&
    existsSync(primaryLock) &&
    sha256File(primaryLock) === expectedHash &&
    readStamp(primaryModules) === expectedHash
  ) {
    const stageModules = join(cwd, `.node_modules.stage.${process.pid}`);
    rmSync(stageModules, { recursive: true, force: true });
    try {
      execFileSync("cp", ["-Rc", primaryModules, stageModules], { stdio: buildInheritedStdio("ignore") });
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
    stdio: buildInheritedStdio("ignore")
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
    stdio: buildInheritedStdio("inherit")
  });
  return "seeded-from-v1";
}

function ensureGitHooksConfigured() {
  const globalProbe = spawnSync("git", ["config", "--global", "--get", "core.hooksPath"], {
    cwd,
    encoding: "utf8",
    stdio: buildInheritedStdio("pipe")
  });
  const hasGlobalHooks = globalProbe.status === 0 && Boolean(globalProbe.stdout.trim());

  if (hasGlobalHooks) {
    spawnSync("git", ["config", "--local", "--unset-all", "core.hooksPath"], {
      cwd,
      stdio: buildInheritedStdio("ignore")
    });
  } else if (existsSync(join(cwd, ".githooks", "pre-commit"))) {
    execFileSync("git", ["config", "extensions.worktreeConfig", "true"], {
      cwd,
      stdio: buildInheritedStdio("inherit")
    });
    execFileSync("git", ["config", "--worktree", "core.hooksPath", ".githooks"], {
      cwd,
      stdio: buildInheritedStdio("inherit")
    });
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
if (process.argv.includes("--deps-locked-worker") && getVerifiedLockFd("T3_DEPS_LOCK_FD", "T3_DEPS_LOCK_ID") !== null) {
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
  getVerifiedLockFd("T3_DEPS_LOCK_FD", "T3_DEPS_LOCK_ID") !== null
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
