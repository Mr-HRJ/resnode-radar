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
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const selfPath = fileURLToPath(import.meta.url);
const scriptRoot = realpathSync(resolve(fileURLToPath(new URL("../", import.meta.url))));
const cwd = process.env.T3_TARGET_WORKTREE ? realpathSync(resolve(process.env.T3_TARGET_WORKTREE)) : scriptRoot;
const mapsOnly = process.argv.includes("--maps-only");
const LOCK_STAMP_FILE = ".t3-lock-sha256";
const MANAGED_LINKS_FILE = ".t3-managed-links.json";
const VALID_NPM_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

const FLOCK_EXEC_PY = [
  "import fcntl, os, sys",
  "lock_path, mode, target_fd_str, *cmd = sys.argv[1:]",
  "target_fd = int(target_fd_str)",
  "os.makedirs(os.path.dirname(lock_path), exist_ok=True)",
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

function loadBundledNpmHelpers() {
  const bases = [
    resolve(dirname(process.execPath), "../lib/node_modules/npm/node_modules"),
    "/Users/haorenjie/.hermes/node/lib/node_modules/npm/node_modules"
  ];
  try {
    const npmBin = execFileSync("which", ["npm"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (npmBin) {
      bases.splice(1, 0, resolve(dirname(realpathSync(npmBin)), "../node_modules"));
    }
  } catch {
    // Ignore
  }
  for (const base of bases) {
    const mwPath = join(base, "@npmcli/map-workspaces");
    const globPath = join(base, "glob");
    if (existsSync(mwPath) && existsSync(globPath)) {
      return {
        mapWorkspaces: require(mwPath),
        hasMagic: require(globPath).hasMagic
      };
    }
  }
  throw new Error("Unable to locate bundled @npmcli/map-workspaces and glob from Node/npm installation.");
}

const { mapWorkspaces } = loadBundledNpmHelpers();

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

function getVerifiedLockFd(fdEnvKey, idEnvKey, expectedLockPath = null) {
  const rawFd = process.env[fdEnvKey];
  const expectedId = process.env[idEnvKey];
  if (!rawFd || !/^[34]$/.test(rawFd) || !expectedId) return null;
  const fdNum = Number(rawFd);
  try {
    const st = fstatSync(fdNum);
    if (!st.isFile()) return null;
    const actualId = `${st.dev}:${st.ino}`;
    if (actualId !== expectedId) return null;
    if (expectedLockPath) {
      const targetSt = statSync(expectedLockPath);
      if (`${targetSt.dev}:${targetSt.ino}` !== actualId) return null;
    }
    return fdNum;
  } catch {
    return null;
  }
}

function resolveGitCommonDirBootstrap() {
  try {
    const raw = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return resolve(cwd, raw);
  } catch {
    return join(cwd, ".git");
  }
}

const repoDepsLockPath = join(resolveGitCommonDirBootstrap(), "t3-deps.flock");

function getVerifiedAuditPassthroughFd() {
  return getVerifiedLockFd("T3_AUDIT_LOCK_FD", "T3_AUDIT_LOCK_ID", null);
}

function getVerifiedRepoDepsLockFd() {
  return getVerifiedLockFd("T3_DEPS_LOCK_FD", "T3_DEPS_LOCK_ID", repoDepsLockPath);
}

function buildInheritedStdio(stdoutMode = "ignore") {
  const auditFd = getVerifiedAuditPassthroughFd();
  const depsFd = getVerifiedRepoDepsLockFd();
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
  try {
    writeFileSync(tmpPath, contentBufferOrStr, { mode });
    renameSync(tmpPath, dstPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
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

async function resolveVerifiedWorkspaces(targetRoot, fsp) {
  const rootPkgPath = join(targetRoot, "package.json");
  if (!fsp.existsSync(rootPkgPath)) return [];
  const rootPkg = JSON.parse(fsp.readFileSync(rootPkgPath, "utf8"));
  if (!rootPkg.workspaces) return [];

  const rootReal = fsp.realpathSync(targetRoot);
  const wsMap = await mapWorkspaces({ cwd: targetRoot, pkg: rootPkg });
  const resolved = [];
  const seenNames = new Set();

  for (const [rawName, absDir] of wsMap.entries()) {
    const pkgName = typeof rawName === "string" ? rawName.trim() : "";
    if (!VALID_NPM_NAME_RE.test(pkgName)) {
      throw new Error(`Invalid or unsafe workspace package name '${pkgName}'`);
    }
    if (seenNames.has(pkgName)) {
      throw new Error(`Duplicate workspace package name '${pkgName}'`);
    }
    seenNames.add(pkgName);

    const dirLst = fsp.lstatOrNull(absDir);
    if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      throw new Error(`Workspace directory '${absDir}' must be a non-symlink directory.`);
    }
    const wsReal = fsp.realpathSync(absDir);
    if (!wsReal.startsWith(`${rootReal}/`)) {
      throw new Error(`Workspace '${pkgName}' resolved outside repository root (${wsReal}).`);
    }
    const relPath = relative(rootReal, wsReal).split("\\").join("/");
    resolved.push({ pkgName, wsReal, relPath });
  }
  resolved.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return resolved;
}

function parseLockfileLinksObject(lockJson) {
  const workspaceLinks = new Map(); // pkgName -> resolvedRelDir
  const managedLinkTargets = new Map(); // pkgName -> resolvedRelDir (both workspace & file:/link: links)
  const packages = lockJson?.packages || {};

  const fileDepTargets = new Set();
  for (const [ownerKey, ownerObj] of Object.entries(packages)) {
    if (!ownerObj || typeof ownerObj !== "object" || ownerObj.link === true) continue;
    for (const depField of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const deps = ownerObj[depField];
      if (!deps || typeof deps !== "object") continue;
      for (const spec of Object.values(deps)) {
        if (typeof spec === "string" && (spec.startsWith("file:") || spec.startsWith("link:"))) {
          const relSpec = spec.replace(/^(?:file|link):/, "");
          const normTarget = posix.normalize(ownerKey ? posix.join(ownerKey, relSpec) : relSpec).replace(/\/+$/, "");
          fileDepTargets.add(normTarget);
        }
      }
    }
  }

  let virtualWsRelByPkg = new Map();
  try {
    const virtualWs = mapWorkspaces.virtual({ lockfile: lockJson, cwd: "/virtual-root" });
    for (const [wsPkgName, wsAbs] of virtualWs.entries()) {
      const rel = posix.relative("/virtual-root", wsAbs).replace(/^\.\//, "").replace(/\/+$/, "");
      if (rel && !fileDepTargets.has(rel)) {
        virtualWsRelByPkg.set(wsPkgName, rel);
      }
    }
  } catch {
    virtualWsRelByPkg = new Map();
  }

  for (const [key, val] of Object.entries(packages)) {
    if (!key.startsWith("node_modules/") || !val || val.link !== true) continue;
    const pkgName = key.slice("node_modules/".length);
    if (!VALID_NPM_NAME_RE.test(pkgName)) continue;
    const resolvedRel = typeof val.resolved === "string" ? val.resolved.replace(/^\.\//, "").replace(/\/+$/, "") : "";
    if (!resolvedRel) continue;
    managedLinkTargets.set(pkgName, resolvedRel);
    if (virtualWsRelByPkg.get(pkgName) === resolvedRel && !fileDepTargets.has(resolvedRel)) {
      workspaceLinks.set(pkgName, resolvedRel);
    }
  }

  return { workspaceLinks, managedLinkTargets };
}

function inspectLockfileLinks(lockPath, fsp) {
  if (!fsp.existsSync(lockPath)) {
    return { workspaceLinks: new Map(), managedLinkTargets: new Map() };
  }
  try {
    return parseLockfileLinksObject(JSON.parse(fsp.readFileSync(lockPath, "utf8")));
  } catch {
    return { workspaceLinks: new Map(), managedLinkTargets: new Map() };
  }
}

function addAllowedTarget(allowedMap, pkgName, absTarget) {
  if (!pkgName || !absTarget) return;
  let set = allowedMap.get(pkgName);
  if (!set) {
    set = new Set();
    allowedMap.set(pkgName, set);
  }
  set.add(absTarget);
}

function resolveTargetUnderRoot(baseRootReal, relTarget, fsp) {
  const candidate = resolve(baseRootReal, relTarget);
  try {
    return fsp.realpathSync(candidate);
  } catch {
    return candidate;
  }
}

function resolveSymlinkTargetAbs(symPath, fsp) {
  try {
    const rawLink = fsp.readlinkSync(symPath);
    const parentReal = fsp.realpathSync(dirname(symPath));
    const candidate = resolve(parentReal, rawLink);
    try {
      return fsp.realpathSync(candidate);
    } catch {
      return candidate;
    }
  } catch {
    try {
      return fsp.realpathSync(symPath);
    } catch {
      return null;
    }
  }
}

function collectAllowedEvictionLinkTargets(
  modulesDir,
  targetRoot,
  primaryRoot,
  workspaceItems,
  currentManagedTargets,
  oldStampHash,
  fsp,
  hasCustomFs
) {
  const allowed = new Map();
  const rootReal = fsp.realpathSync(targetRoot);
  const roots = [rootReal];
  if (primaryRoot && primaryRoot !== targetRoot) {
    try {
      const primReal = fsp.realpathSync(primaryRoot);
      if (primReal !== rootReal) roots.push(primReal);
    } catch {
      // Ignore if primaryRoot is unavailable in isolated test
    }
  }

  for (const { pkgName, wsReal, relPath } of workspaceItems) {
    addAllowedTarget(allowed, pkgName, wsReal);
    for (const r of roots) addAllowedTarget(allowed, pkgName, resolveTargetUnderRoot(r, relPath, fsp));
  }

  const registerRelMap = (relMap) => {
    for (const [pkgName, relDir] of relMap.entries()) {
      for (const r of roots) {
        addAllowedTarget(allowed, pkgName, resolveTargetUnderRoot(r, relDir, fsp));
      }
    }
  };

  registerRelMap(currentManagedTargets);

  // Previous installation's npm-recorded `.package-lock.json` inside `node_modules`
  const dotLockLinks = inspectLockfileLinks(join(modulesDir, ".package-lock.json"), fsp);
  registerRelMap(dotLockLinks.managedLinkTargets);

  // Previous setup's `.t3-managed-links.json` inside `node_modules`
  const managedJsonPath = join(modulesDir, MANAGED_LINKS_FILE);
  if (fsp.existsSync(managedJsonPath)) {
    try {
      const parsed = JSON.parse(fsp.readFileSync(managedJsonPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [pkgName, relDir] of Object.entries(parsed)) {
          if (typeof relDir === "string" && VALID_NPM_NAME_RE.test(pkgName)) {
            for (const r of roots) {
              addAllowedTarget(allowed, pkgName, resolveTargetUnderRoot(r, relDir, fsp));
            }
          }
        }
      }
    } catch {
      // Ignore malformed metadata
    }
  }

  // Historical lockfile match strictly verified against `oldStampHash` (never trusting unverified HEAD-only targets!)
  if (!hasCustomFs && /^[a-f0-9]{64}$/.test(oldStampHash || "")) {
    try {
      const revsProbe = spawnSync("git", ["log", "-n", "20", "--format=%H", "--", "package-lock.json"], {
        cwd: targetRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
      const candidateRevs = new Set(["HEAD"]);
      if (revsProbe.status === 0 && revsProbe.stdout) {
        for (const rev of revsProbe.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
          candidateRevs.add(rev);
        }
      }
      for (const rev of candidateRevs) {
        const blobProbe = spawnSync("git", ["show", `${rev}:package-lock.json`], {
          cwd: targetRoot,
          maxBuffer: 64 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"]
        });
        if (blobProbe.status === 0 && blobProbe.stdout) {
          const blobHash = createHash("sha256").update(blobProbe.stdout).digest("hex");
          if (blobHash === oldStampHash) {
            const histParsed = parseLockfileLinksObject(JSON.parse(blobProbe.stdout.toString("utf8")));
            registerRelMap(histParsed.managedLinkTargets);
            break;
          }
        }
      }
    } catch {
      // Ignore git history lookup errors
    }
  }

  return allowed;
}

function assertSymlinkMatchesAllowedTargets(pkgName, symPath, allowedLinkTargets, fsp) {
  const allowedSet = allowedLinkTargets.get(pkgName);
  if (!allowedSet || allowedSet.size === 0) {
    throw new Error(`Refusing to evict node_modules containing unmanaged symlink '${symPath}'.`);
  }
  const actualAbs = resolveSymlinkTargetAbs(symPath, fsp);
  if (!actualAbs || !allowedSet.has(actualAbs)) {
    throw new Error(
      `Refusing to evict node_modules containing custom-target symlink '${symPath}' (-> ${actualAbs ?? "unresolved"}).`
    );
  }
}

// Precheck BEFORE cache eviction or rebuild:
// 1. Scope parent directories for BOTH active workspaces and retired workspaces must be real directories inside `node_modules`.
// 2. Currently declared workspace paths occupied by a real directory/file abort immediately (`writes=[]`).
// 3. When `aboutToEvictModules === true`, EVERY symlink in `localModules` (top-level including `.foo`, and `@scope/*`,
//    excluding only a real `.bin` directory) must match both a managed package name AND its exact managed target path!
function assertModulesSafeBeforeAction(
  modulesDir,
  workspaceItems,
  retiredOrManagedNames,
  fsp,
  { aboutToEvictModules = false, allowedLinkTargets = null } = {}
) {
  const modLst = fsp.lstatOrNull(modulesDir);
  if (!modLst || modLst.isSymbolicLink() || !modLst.isDirectory()) return;
  const modulesReal = fsp.realpathSync(modulesDir);

  const scopeChecked = new Set();
  for (const pkgName of [...workspaceItems.map((w) => w.pkgName), ...retiredOrManagedNames]) {
    const parts = pkgName.split("/");
    if (parts.length === 2 && !scopeChecked.has(parts[0])) {
      scopeChecked.add(parts[0]);
      const scopePath = join(modulesDir, parts[0]);
      const scopeLst = fsp.lstatOrNull(scopePath);
      if (scopeLst) {
        if (scopeLst.isSymbolicLink() || !scopeLst.isDirectory()) {
          throw new Error(`Scope path '${scopePath}' is a symlink or non-directory; refusing to modify.`);
        }
        const scopeReal = fsp.realpathSync(scopePath);
        if (!scopeReal.startsWith(`${modulesReal}/`)) {
          throw new Error(`Scope path '${scopePath}' escaped node_modules (${scopeReal}).`);
        }
      }
    }
  }

  for (const { pkgName } of workspaceItems) {
    const linkPath = join(modulesDir, ...pkgName.split("/"));
    const existingLst = fsp.lstatOrNull(linkPath);
    if (existingLst && !existingLst.isSymbolicLink()) {
      throw new Error(`Workspace path '${linkPath}' is occupied by a real directory/file; aborting before any removal.`);
    }
  }

  if (aboutToEvictModules && allowedLinkTargets) {
    for (const rawTop of fsp.readdirSync(modulesDir)) {
      const topEntry = typeof rawTop === "string" ? rawTop : rawTop.name;
      if (!topEntry) continue;
      const topPath = join(modulesDir, topEntry);
      const topLst = fsp.lstatOrNull(topPath);
      if (!topLst) continue;
      if (topEntry === ".bin") {
        if (topLst.isSymbolicLink() || !topLst.isDirectory()) {
          throw new Error(`Refusing to evict node_modules with symlinked or non-directory .bin '${topPath}'.`);
        }
        continue;
      }
      if (topLst.isSymbolicLink()) {
        assertSymlinkMatchesAllowedTargets(topEntry, topPath, allowedLinkTargets, fsp);
      } else if (topEntry.startsWith("@") && topLst.isDirectory()) {
        for (const rawSub of fsp.readdirSync(topPath)) {
          const subEntry = typeof rawSub === "string" ? rawSub : rawSub.name;
          if (!subEntry) continue;
          const subPkg = `${topEntry}/${subEntry}`;
          const subPath = join(topPath, subEntry);
          const subLst = fsp.lstatOrNull(subPath);
          if (subLst?.isSymbolicLink()) {
            assertSymlinkMatchesAllowedTargets(subPkg, subPath, allowedLinkTargets, fsp);
          }
        }
      }
    }
  }
}

function syncMissingAgentMaps(primaryRoot) {
  if (cwd === primaryRoot) return "primary-checkout";
  const relCandidates = [
    "AGENTS.md",
    "CLAUDE.md",
    "GEMINI.md",
    "packages/contracts/AGENTS.md",
    "packages/contracts/CLAUDE.md",
    "packages/contracts/GEMINI.md",
    "apps/collector/AGENTS.md",
    "apps/collector/CLAUDE.md",
    "apps/collector/GEMINI.md",
    "apps/server/AGENTS.md",
    "apps/server/CLAUDE.md",
    "apps/server/GEMINI.md",
    "apps/web/AGENTS.md",
    "apps/web/CLAUDE.md",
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

// Rebinds ONLY declared workspace links; cleans ONLY retired workspace symlinks that still point to their old workspace dir;
// NEVER unlinks `file:` dependency links or unrelated custom symlinks (`@resnode-radar/local-tool`)!
async function rebindWorkspaceLinks(modulesDir, targetRoot, fsOverrides = null, { persistManifest = !fsOverrides } = {}) {
  const fsp = {
    existsSync,
    lstatOrNull,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    symlinkSync,
    unlinkSync,
    ...(fsOverrides || {})
  };

  const modLst = fsp.lstatOrNull(modulesDir);
  if (!modLst || modLst.isSymbolicLink() || !modLst.isDirectory()) {
    throw new Error(`Refusing to rebind workspace links inside invalid/symlinked node_modules: ${modulesDir}`);
  }
  const modulesReal = fsp.realpathSync(modulesDir);
  const rootReal = fsp.realpathSync(targetRoot);
  const workspaceItems = await resolveVerifiedWorkspaces(targetRoot, fsp);
  const { workspaceLinks, managedLinkTargets } = inspectLockfileLinks(join(targetRoot, "package-lock.json"), fsp);
  const dotLockLinks = inspectLockfileLinks(join(modulesDir, ".package-lock.json"), fsp);

  const combinedRetiredWs = new Map([...dotLockLinks.workspaceLinks, ...workspaceLinks]);

  assertModulesSafeBeforeAction(modulesDir, workspaceItems, combinedRetiredWs.keys(), fsp, {
    aboutToEvictModules: false
  });

  const plannedNames = new Set(workspaceItems.map((w) => w.pkgName));

  // Only unlink retired WORKSPACE symlinks (never active `file:`/`link:` deps, never real directories migrated to registry deps,
  // and always verifying parent realpath stays strictly inside `modulesReal`!)
  for (const [knownWsName, knownWsRel] of combinedRetiredWs.entries()) {
    if (plannedNames.has(knownWsName)) continue;
    // Skip if still declared as an active `file:`/`link:` link to the same target in current package-lock.json
    if (managedLinkTargets.get(knownWsName) === knownWsRel && !workspaceLinks.has(knownWsName)) {
      continue;
    }
    const retiredPath = join(modulesDir, ...knownWsName.split("/"));
    const parentDir = dirname(retiredPath);
    if (!fsp.existsSync(parentDir)) continue;
    const parentLst = fsp.lstatOrNull(parentDir);
    if (!parentLst || parentLst.isSymbolicLink() || !parentLst.isDirectory()) {
      throw new Error(`Retired workspace parent '${parentDir}' is not a real directory.`);
    }
    const parentReal = fsp.realpathSync(parentDir);
    if (parentReal !== modulesReal && !parentReal.startsWith(`${modulesReal}/`)) {
      throw new Error(`Retired workspace parent '${parentDir}' escaped node_modules (${parentReal}).`);
    }
    const retiredLst = fsp.lstatOrNull(retiredPath);
    if (retiredLst?.isSymbolicLink()) {
      const expectedOldTarget = resolveTargetUnderRoot(rootReal, knownWsRel, fsp);
      let shouldUnlink = false;
      try {
        const rawTarget = fsp.readlinkSync(retiredPath);
        const resolvedCandidate = resolveTargetUnderRoot(parentReal, rawTarget, fsp);
        if (resolvedCandidate === expectedOldTarget) {
          shouldUnlink = true;
        }
      } catch {
        try {
          if (fsp.realpathSync(retiredPath) === expectedOldTarget) {
            shouldUnlink = true;
          }
        } catch {
          shouldUnlink = true;
        }
      }
      if (shouldUnlink) {
        fsp.unlinkSync(retiredPath);
      }
    }
  }

  for (const { pkgName, wsReal } of workspaceItems) {
    const linkPath = join(modulesDir, ...pkgName.split("/"));
    const parentDir = dirname(linkPath);
    fsp.mkdirSync(parentDir, { recursive: true });
    const parentReal = fsp.realpathSync(parentDir);
    if (parentReal !== modulesReal && !parentReal.startsWith(`${modulesReal}/`)) {
      throw new Error(`Link parent '${parentDir}' escaped node_modules (${parentReal})`);
    }
    if (fsp.lstatOrNull(linkPath)?.isSymbolicLink()) {
      fsp.unlinkSync(linkPath);
    }
    fsp.symlinkSync(relative(parentReal, wsReal), linkPath, "dir");
    if (fsp.realpathSync(linkPath) !== wsReal) {
      throw new Error(`Workspace symlink '${linkPath}' failed target verification.`);
    }
  }

  if (persistManifest) {
    const record = {};
    for (const [pkgName, relDir] of managedLinkTargets.entries()) {
      record[pkgName] = relDir;
    }
    for (const { pkgName, relPath } of workspaceItems) {
      record[pkgName] = relPath;
    }
    writeAtomicRegularFile(join(modulesDir, MANAGED_LINKS_FILE), `${JSON.stringify(record, null, 2)}\n`, 0o644);
  }
}

function runWithDepsMutex(fnArgs) {
  const auditFd = getVerifiedAuditPassthroughFd();
  const targetDepsFd = auditFd === 3 ? "4" : "3";
  const spawnStdio = auditFd === 3 ? ["ignore", "pipe", "inherit", 3] : ["ignore", "pipe", "inherit"];

  const res = spawnSync(
    "/usr/bin/python3",
    ["-c", FLOCK_EXEC_PY, repoDepsLockPath, "ex", targetDepsFd, process.execPath, selfPath, ...fnArgs],
    {
      cwd,
      env: { ...process.env, T3_TARGET_WORKTREE: cwd },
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

async function ensureNodeModulesLocked(primaryRoot, fsOverrides = null) {
  const fsp = {
    existsSync,
    lstatOrNull,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    ...(fsOverrides || {})
  };

  const localLock = join(cwd, "package-lock.json");
  const expectedHash = fsp.existsSync(localLock)
    ? createHash("sha256").update(fsp.readFileSync(localLock)).digest("hex")
    : "";
  const localModules = join(cwd, "node_modules");
  const viteBin = join(localModules, "vite", "bin", "vite.js");
  const stampPath = join(localModules, LOCK_STAMP_FILE);

  const readStampWithFs = (dir) => {
    const p = join(dir, LOCK_STAMP_FILE);
    const lst = fsp.lstatOrNull(p);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) return "";
    try {
      return String(fsp.readFileSync(p, "utf8")).trim();
    } catch {
      return "";
    }
  };

  const workspaceItems = await resolveVerifiedWorkspaces(cwd, fsp);
  const { managedLinkTargets } = inspectLockfileLinks(localLock, fsp);

  const localLst = fsp.lstatOrNull(localModules);
  const existingStamp = localLst && !localLst.isSymbolicLink() ? readStampWithFs(localModules) : "";
  const cacheHit =
    Boolean(localLst && !localLst.isSymbolicLink() && fsp.existsSync(viteBin) && expectedHash && existingStamp === expectedHash);
  const willRebuildLocalModules = Boolean(localLst && !localLst.isSymbolicLink() && !cacheHit);
  const allowedLinkTargets =
    willRebuildLocalModules && localLst.isDirectory()
      ? collectAllowedEvictionLinkTargets(
          localModules,
          cwd,
          primaryRoot,
          workspaceItems,
          managedLinkTargets,
          existingStamp,
          fsp,
          Boolean(fsOverrides)
        )
      : null;

  // Precheck BEFORE any unlink/rmSync/npm ci: checks scope containment, real-dir workspace collisions, AND custom/dot symlinks!
  assertModulesSafeBeforeAction(
    localModules,
    workspaceItems,
    allowedLinkTargets ? allowedLinkTargets.keys() : managedLinkTargets.keys(),
    fsp,
    {
      aboutToEvictModules: willRebuildLocalModules,
      allowedLinkTargets
    }
  );

  const shouldPersistManifest = !fsOverrides;

  if (localLst) {
    if (localLst.isSymbolicLink()) {
      fsp.unlinkSync(localModules);
    } else if (cacheHit) {
      await rebindWorkspaceLinks(localModules, cwd, fsp, { persistManifest: shouldPersistManifest });
      return "present-verified";
    } else if (cwd !== primaryRoot) {
      fsp.rmSync(localModules, { recursive: true, force: true });
    }
  }

  const primaryLock = join(primaryRoot, "package-lock.json");
  const primaryModules = join(primaryRoot, "node_modules");
  const primaryLst = fsp.lstatOrNull(primaryModules);

  if (
    primaryRoot !== cwd &&
    process.platform === "darwin" &&
    expectedHash &&
    primaryLst &&
    !primaryLst.isSymbolicLink() &&
    primaryLst.isDirectory() &&
    fsp.existsSync(primaryLock) &&
    createHash("sha256").update(fsp.readFileSync(primaryLock)).digest("hex") === expectedHash &&
    readStampWithFs(primaryModules) === expectedHash
  ) {
    const stageModules = join(cwd, `.node_modules.stage.${process.pid}`);
    fsp.rmSync(stageModules, { recursive: true, force: true });
    try {
      execFileSync("cp", ["-Rc", primaryModules, stageModules], { stdio: buildInheritedStdio("ignore") });
      if (readStampWithFs(stageModules) !== expectedHash || readStampWithFs(primaryModules) !== expectedHash) {
        throw new Error("Copied node_modules stamp mismatch; discarding stage.");
      }
      await rebindWorkspaceLinks(stageModules, cwd, fsp, { persistManifest: shouldPersistManifest });
      fsp.renameSync(stageModules, localModules);
      return "cloned-apfs-cow";
    } catch {
      fsp.rmSync(stageModules, { recursive: true, force: true });
      fsp.rmSync(localModules, { recursive: true, force: true });
    }
  }

  execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
    cwd,
    stdio: buildInheritedStdio("ignore")
  });
  await rebindWorkspaceLinks(localModules, cwd, fsp, { persistManifest: shouldPersistManifest });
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
      if (parsed?.mode === "v1-fallback") {
        return "preserved-explicit-v1-fallback";
      }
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
    const globalHooksVal = globalProbe.stdout.trim();
    spawnSync("git", ["config", "--local", "--unset-all", "core.hooksPath", "^\\.githooks/?$"], {
      cwd,
      stdio: buildInheritedStdio("ignore")
    });
    spawnSync("git", ["config", "--worktree", "--unset-all", "core.hooksPath", "^\\.githooks/?$"], {
      cwd,
      stdio: buildInheritedStdio("ignore")
    });
    const effectiveProbe = spawnSync("git", ["config", "--get", "core.hooksPath"], {
      cwd,
      encoding: "utf8",
      stdio: buildInheritedStdio("pipe")
    });
    if (effectiveProbe.status !== 0 || effectiveProbe.stdout.trim() !== globalHooksVal) {
      throw new Error(
        `Effective git core.hooksPath ('${(effectiveProbe.stdout || "").trim()}') does not match global hooksPath ('${globalHooksVal}').`
      );
    }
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
  spawnSync("git", ["config", "--local", "t3.trustRepoHooks", "true"], { cwd, stdio: buildInheritedStdio("ignore") });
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
if (process.argv.includes("--deps-locked-worker") && getVerifiedRepoDepsLockFd() !== null) {
  console.log(await ensureNodeModulesLocked(primaryRoot));
  process.exit(0);
}

ensureGitHooksConfigured();
const mapsMode = syncMissingAgentMaps(primaryRoot);
if (mapsOnly) {
  console.log(`[t3-worktree-setup] Maps-only pass complete: maps=${mapsMode} (${cwd})`);
  process.exit(0);
}

const depsMode =
  getVerifiedRepoDepsLockFd() !== null
    ? await ensureNodeModulesLocked(primaryRoot)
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
