import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const selfPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const LOCK_STAMP_FILE = ".t3-lock-sha256";
const LOCK_COMPARABLE_DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const VALID_NPM_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const GUARD_SELF_PATHS = new Set([
  "scripts/pre-commit-guard.mjs",
  "scripts/t3-worktree-setup.mjs",
  "scripts/nightly-audit.mjs",
  ".githooks/pre-commit",
  ".githooks/pre-merge-commit"
]);

export function shouldRunGuardSelfTests(entries) {
  return entries.some((e) => GUARD_SELF_PATHS.has(e.path) || Boolean(e.oldPath && GUARD_SELF_PATHS.has(e.oldPath)));
}

const GIT_LOCAL_ENV_KEYS = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_SUPER_PREFIX",
  "GIT_WORK_TREE"
]);
try {
  const localVars = execFileSync("git", ["rev-parse", "--local-env-vars"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  for (const k of localVars.split(/\r?\n/)) {
    if (k.trim()) GIT_LOCAL_ENV_KEYS.add(k.trim());
  }
} catch {
  // Static set above covers standard Git repository-local variables
}

export function createSanitizedGitEnv(baseEnv = process.env, extra = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined || GIT_LOCAL_ENV_KEYS.has(k) || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(k)) continue;
    clean[k] = v;
  }
  return { ...clean, ...extra };
}

const VERIFY_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SHELL",
  "SYSTEMROOT",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "PNPM_HOME",
  "NPM_CONFIG_CACHE",
  "npm_config_cache",
  "COREPACK_HOME",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "PLAYWRIGHT_BROWSERS_PATH"
];

export function createCleanVerifyEnv(baseEnv = process.env, extra = {}) {
  const clean = { CI: "1" };
  for (const key of VERIFY_ENV_ALLOWLIST) {
    const val = baseEnv?.[key];
    if (typeof val === "string" && !GIT_LOCAL_ENV_KEYS.has(key)) {
      clean[key] = val;
    }
  }
  return { ...clean, ...extra };
}

export function isForbiddenStagedPath(relPath) {
  if (!relPath) return false;
  const norm = relPath.replace(/\\/g, "/");
  const base = posix.basename(norm);
  if (/^\.env(?:$|\.(?!example$|sample$|template$).+)/i.test(base) || base === ".env.") return true;
  if (/^\.dev\.vars(?:$|\.(?!example$|sample$|template$).+)/i.test(base) || base === ".dev.vars.") return true;
  if (/\.(?:pem|key)$/i.test(base) || /^id_(?:rsa|ed25519)(?:$|\.)/i.test(base)) return true;
  if (/^\.local(?:\/|$)/.test(norm) || norm === "docs/server-connection.md") return true;
  if (/^data\/.*\.(?:sqlite.*|lock)$/i.test(norm)) return true;
  return false;
}

const ATOMIC_SH_SNAPSHOT_PY = [
  "import fcntl, os, shutil, subprocess, sys, uuid",
  "lock_path, repo_modules, stage_modules, expected_hash, stamp_name = sys.argv[1:]",
  "fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)",
  "fcntl.flock(fd, fcntl.LOCK_SH)",
  "os.set_inheritable(fd, True)",
  "if not os.path.exists(repo_modules) or os.path.islink(repo_modules) or not os.path.isdir(repo_modules):",
  "    sys.exit(10)",
  "stamp_path = os.path.join(repo_modules, stamp_name)",
  "if not os.path.isfile(stamp_path) or os.path.islink(stamp_path):",
  "    sys.exit(10)",
  "with open(stamp_path, 'r', encoding='utf-8') as fh:",
  "    if fh.read().strip() != expected_hash:",
  "        sys.exit(10)",
  "candidate = f'{stage_modules}.cow.{os.getpid()}.{uuid.uuid4().hex[:8]}'",
  "rc = subprocess.call(['/bin/cp', '-Rc', repo_modules, candidate], close_fds=False)",
  "if rc != 0:",
  "    shutil.rmtree(candidate, ignore_errors=True)",
  "    sys.exit(10)",
  "copied_stamp = os.path.join(candidate, stamp_name)",
  "if not os.path.isfile(copied_stamp) or os.path.islink(copied_stamp):",
  "    shutil.rmtree(candidate, ignore_errors=True)",
  "    sys.exit(10)",
  "with open(copied_stamp, 'r', encoding='utf-8') as fh:",
  "    if fh.read().strip() != expected_hash:",
  "        shutil.rmtree(candidate, ignore_errors=True)",
  "        sys.exit(10)",
  "os.rename(candidate, stage_modules)",
  "sys.exit(0)"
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
    const mmPath = join(base, "minimatch");
    if (existsSync(mwPath) && existsSync(mmPath)) {
      const mmMod = require(mmPath);
      return {
        mapWorkspaces: require(mwPath),
        minimatch: mmMod.minimatch,
        Minimatch: mmMod.Minimatch
      };
    }
  }
  throw new Error("Unable to locate bundled @npmcli/map-workspaces and minimatch from Node/npm installation.");
}

const { mapWorkspaces, minimatch, Minimatch } = loadBundledNpmHelpers();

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

// Preserves exact `workspaces` array order (never pre-sorting!) while sorting dependency object keys.
function pickLockComparableFields(manifestObj, { includeWorkspaces = false } = {}) {
  const out = {
    name: typeof manifestObj?.name === "string" ? manifestObj.name : "",
    version: typeof manifestObj?.version === "string" ? manifestObj.version : ""
  };
  if (includeWorkspaces && manifestObj?.workspaces !== undefined) {
    out.workspaces = manifestObj.workspaces;
  }
  for (const field of LOCK_COMPARABLE_DEP_FIELDS) {
    const val = manifestObj?.[field];
    if (val && typeof val === "object" && Object.keys(val).length > 0) {
      out[field] = val;
    }
  }
  return out;
}

// Returns true ONLY when `stripped` is a pure literal directory path (no glob magic AND no bracket/escape metacharacters like `apps/[w]eb`).
function isPureLiteralWorkspacePath(stripped) {
  const mm = new Minimatch(stripped, { magicalBraces: true, windowsPathsNoEscape: true });
  if (mm.hasMagic()) return false;
  if (mm.set.length !== 1 || !mm.set[0].every((seg) => typeof seg === "string")) return false;
  return mm.set[0].join("/") === stripped;
}

function collectActiveLiteralWorkspaces(rawList) {
  const literals = [];
  const negations = [];
  for (const pat of rawList) {
    if (typeof pat !== "string" || !pat.trim()) {
      fail(`Invalid workspace entry '${String(pat)}' in package.json.`);
    }
    const trimmed = pat.trim();
    const excl = trimmed.match(/^!+/);
    const stripped = (excl ? trimmed.slice(excl[0].length) : trimmed).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!stripped || stripped.startsWith("/") || stripped.split("/").includes("..")) {
      fail(`Unsafe workspace pattern '${pat}' in package.json.`);
    }
    const isNegated = Boolean(excl && excl[0].length % 2 === 1);
    if (isNegated) {
      negations.push(stripped);
    } else {
      for (let i = negations.length - 1; i >= 0; i -= 1) {
        if (minimatch(stripped, negations[i])) negations.splice(i, 1);
      }
      if (isPureLiteralWorkspacePath(stripped)) {
        literals.push({ raw: pat, stripped });
      }
    }
  }
  return literals.filter(({ stripped }) => !negations.some((neg) => minimatch(stripped, neg)));
}

function extractWorkspacePatternsList(workspacesField) {
  if (Array.isArray(workspacesField)) return workspacesField;
  if (Array.isArray(workspacesField?.packages)) return workspacesField.packages;
  return null;
}

function addLinkTarget(map, key, target) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(target);
}

function collectFileDependencyTargets(lockPackages) {
  const targetDirs = new Set();
  const linkEntries = new Map(); // `node_modules/<pkg>` or `<owner>/node_modules/<pkg>` -> Set<targetDir>
  for (const [ownerKey, ownerObj] of Object.entries(lockPackages || {})) {
    if (!ownerObj || typeof ownerObj !== "object" || ownerObj.link === true) continue;
    for (const depField of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const deps = ownerObj[depField];
      if (!deps || typeof deps !== "object") continue;
      for (const [depName, spec] of Object.entries(deps)) {
        if (typeof spec === "string" && (spec.startsWith("file:") || spec.startsWith("link:"))) {
          const relSpec = spec.replace(/^(?:file|link):/, "");
          const normTarget = posix.normalize(ownerKey ? posix.join(ownerKey, relSpec) : relSpec).replace(/\/+$/, "");
          targetDirs.add(normTarget);
          const linkPrefix = ownerKey ? `${ownerKey}/node_modules/${depName}` : `node_modules/${depName}`;
          addLinkTarget(linkEntries, linkPrefix, normTarget);
          addLinkTarget(linkEntries, `node_modules/${depName}`, normTarget);
        }
      }
    }
  }
  return { targetDirs, linkEntries };
}

async function resolveVerifiedWorkspaces(stageRoot) {
  const rootPkg = JSON.parse(readFileSync(join(stageRoot, "package.json"), "utf8"));
  if (rootPkg.workspaces === undefined) return [];

  const rawList = extractWorkspacePatternsList(rootPkg.workspaces);
  if (!rawList) {
    fail("package.json 'workspaces' must be an array or { packages: [...] }.");
  }
  const rootReal = realpathSync(stageRoot);
  for (const { raw, stripped } of collectActiveLiteralWorkspaces(rawList)) {
    const mLst = lstatOrNull(join(stageRoot, stripped, "package.json"));
    if (!mLst || mLst.isSymbolicLink() || !mLst.isFile()) {
      fail(`Workspace '${raw}' declared in package.json is missing '${stripped}/package.json' in staged tree.`);
    }
  }

  const wsMap = await mapWorkspaces({ cwd: stageRoot, pkg: rootPkg });
  const resolved = [];
  const seenNames = new Set();

  for (const [rawName, absDir] of wsMap.entries()) {
    const pkgName = typeof rawName === "string" ? rawName.trim() : "";
    if (!VALID_NPM_NAME_RE.test(pkgName)) {
      fail(`Invalid or unsafe workspace package name '${pkgName}'.`);
    }
    if (seenNames.has(pkgName)) {
      fail(`Duplicate workspace package name '${pkgName}'.`);
    }
    seenNames.add(pkgName);

    const dirLst = lstatOrNull(absDir);
    if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      fail(`Workspace '${pkgName}' directory must be a non-symlink directory.`);
    }
    const wsReal = realpathSync(absDir);
    if (!wsReal.startsWith(`${rootReal}/`)) {
      fail(`Workspace '${pkgName}' resolved outside staged root (${wsReal}).`);
    }
    const relPath = relative(rootReal, wsReal).split("\\").join("/");
    resolved.push({ pkgName, wsReal, relPath });
  }
  resolved.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return resolved;
}

async function verifyStagedManifestsAndLockfile(stageRoot, entries) {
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

  const workspaceItems = await resolveVerifiedWorkspaces(stageRoot);
  const declaredSet = new Set(workspaceItems.map((w) => w.relPath));
  const expectedWsLinks = new Set();
  const { targetDirs: fileDepDirs, linkEntries: fileDepLinks } = collectFileDependencyTargets(lockPackages);

  for (const { pkgName, relPath: wsRel } of workspaceItems) {
    const wsPkg = JSON.parse(readFileSync(join(stageRoot, wsRel, "package.json"), "utf8"));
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
        `Staged '${wsRel}/package.json' dependency/version declarations do not match package-lock.json packages['${wsRel}'].`
      );
    }

    const linkKey = `node_modules/${pkgName}`;
    expectedWsLinks.add(linkKey);
    const lockLink = lockPackages[linkKey];
    if (!lockLink || lockLink.link !== true || lockLink.resolved !== wsRel) {
      fail(`package-lock.json is missing workspace link '${linkKey} -> ${wsRel}'.`);
    }
  }

  for (const [pkgKey, pkgVal] of Object.entries(lockPackages)) {
    if (!pkgKey) continue;
    if (!pkgKey.includes("node_modules")) {
      if (!declaredSet.has(pkgKey) && !fileDepDirs.has(pkgKey)) {
        fail(
          `package-lock.json still contains workspace entry '${pkgKey}' which is no longer matched by package.json workspaces.`
        );
      }
    } else if (pkgVal && pkgVal.link === true) {
      const resolvedRel = typeof pkgVal.resolved === "string" ? pkgVal.resolved.replace(/^\.\//, "").replace(/\/+$/, "") : "";
      const isLegitFileDepLink = Boolean(fileDepLinks.get(pkgKey)?.has(resolvedRel));
      if (!expectedWsLinks.has(pkgKey) && !isLegitFileDepLink) {
        fail(`package-lock.json contains stale workspace symlink entry '${pkgKey}'.`);
      }
    }
  }

  return workspaceItems;
}

function readStageActiveFileDepLinks(stageRoot) {
  const lockPath = join(stageRoot, "package-lock.json");
  if (!existsSync(lockPath)) return new Map();
  try {
    const lockJson = JSON.parse(readFileSync(lockPath, "utf8"));
    return collectFileDependencyTargets(lockJson?.packages || {}).linkEntries;
  } catch {
    return new Map();
  }
}

// Enforces scope-parent realpath containment on BOTH active and retired packages;
// checks real-directory collision ONLY on currently declared workspaces;
// cleans retired workspace symlinks ONLY when NOT retained as active `file:`/`link:` links in staged lockfile!
function linkDeclaredWorkspaces(
  modulesDir,
  stageRoot,
  workspaceItems,
  retiredWorkspaceMap = new Map(),
  activeFileDepLinks = null
) {
  const resolvedActiveFileDeps = activeFileDepLinks || readStageActiveFileDepLinks(stageRoot);
  const modLst = lstatOrNull(modulesDir);
  if (!modLst || modLst.isSymbolicLink() || !modLst.isDirectory()) {
    fail(`Invalid stage node_modules directory: ${modulesDir}`);
  }
  const modulesReal = realpathSync(modulesDir);
  const rootReal = realpathSync(stageRoot);
  const repoRootReal = realpathSync(repoRoot);
  const plannedNames = new Set(workspaceItems.map((w) => w.pkgName));

  // 1a. Verify `@scope` parent directory containment for BOTH active and retired scoped package names
  const checkedScopes = new Set();
  for (const pkgName of [...plannedNames, ...retiredWorkspaceMap.keys()]) {
    const parts = pkgName.split("/");
    if (parts.length === 2 && !checkedScopes.has(parts[0])) {
      checkedScopes.add(parts[0]);
      const scopePath = join(modulesDir, parts[0]);
      const scopeLst = lstatOrNull(scopePath);
      if (scopeLst) {
        if (scopeLst.isSymbolicLink() || !scopeLst.isDirectory()) {
          fail(`Scope path '${scopePath}' in node_modules is not a real directory.`);
        }
        const scopeReal = realpathSync(scopePath);
        if (!scopeReal.startsWith(`${modulesReal}/`)) {
          fail(`Scope path '${scopePath}' escaped stage node_modules (${scopeReal}).`);
        }
      }
    }
  }

  // 1b. Check real-directory collision strictly on CURRENTLY DECLARED workspaces only
  for (const { pkgName } of workspaceItems) {
    const linkPath = join(modulesDir, ...pkgName.split("/"));
    const existingLst = lstatOrNull(linkPath);
    if (existingLst && !existingLst.isSymbolicLink()) {
      fail(`Workspace link path '${linkPath}' is occupied by a non-symlink directory/file.`);
    }
  }

  // 2. Clean retired workspace symlinks ONLY when they still point to the retired workspace AND are NOT active `file:`/`link:` deps
  for (const [retiredName, retiredRel] of retiredWorkspaceMap.entries()) {
    if (plannedNames.has(retiredName)) continue;
    const activeRelTargets = resolvedActiveFileDeps.get(`node_modules/${retiredName}`);
    if (activeRelTargets?.has(retiredRel)) {
      continue;
    }
    const retiredPath = join(modulesDir, ...retiredName.split("/"));
    const parentDir = dirname(retiredPath);
    if (!existsSync(parentDir)) continue;
    const parentLst = lstatOrNull(parentDir);
    if (!parentLst || parentLst.isSymbolicLink() || !parentLst.isDirectory()) {
      fail(`Retired workspace parent '${parentDir}' is not a real directory.`);
    }
    const parentReal = realpathSync(parentDir);
    if (parentReal !== modulesReal && !parentReal.startsWith(`${modulesReal}/`)) {
      fail(`Retired workspace parent '${parentDir}' escaped stage node_modules.`);
    }
    const retiredLst = lstatOrNull(retiredPath);
    if (retiredLst?.isSymbolicLink()) {
      const linkTargetAbs = resolve(parentReal, readlinkSync(retiredPath));
      let normalizedLinkTarget = linkTargetAbs;
      try {
        normalizedLinkTarget = realpathSync(linkTargetAbs);
      } catch {
        // Keep lexical resolved path when target dir was removed
      }
      if (activeRelTargets) {
        let matchesActiveFileDep = false;
        for (const activeRel of activeRelTargets) {
          const stageActiveAbs = resolve(rootReal, activeRel);
          const repoActiveAbs = resolve(repoRootReal, activeRel);
          if (normalizedLinkTarget === stageActiveAbs || normalizedLinkTarget === repoActiveAbs) {
            matchesActiveFileDep = true;
            break;
          }
        }
        if (matchesActiveFileDep) continue;
      }
      if (
        normalizedLinkTarget === resolve(rootReal, retiredRel) ||
        normalizedLinkTarget === resolve(repoRootReal, retiredRel)
      ) {
        unlinkSync(retiredPath);
      }
    }
  }

  // 3. Create declared workspace symlinks
  for (const { pkgName, wsReal } of workspaceItems) {
    const linkPath = join(modulesDir, ...pkgName.split("/"));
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

function collectHeadWorkspaceLinks() {
  const wsLinks = new Map();
  const headLockProbe = spawnSync("git", ["show", "HEAD:package-lock.json"], { cwd: repoRoot, encoding: "utf8" });
  if (headLockProbe.status === 0) {
    try {
      const lockJson = JSON.parse(headLockProbe.stdout);
      const packages = lockJson.packages || {};
      const { targetDirs: fileDepDirs } = collectFileDependencyTargets(packages);
      const virtualWs = mapWorkspaces.virtual({ lockfile: lockJson, cwd: "/virtual-root" });
      const virtualWsRelByPkg = new Map();
      for (const [wsPkgName, wsAbs] of virtualWs.entries()) {
        const rel = posix.relative("/virtual-root", wsAbs).replace(/^\.\//, "").replace(/\/+$/, "");
        if (rel && !fileDepDirs.has(rel)) {
          virtualWsRelByPkg.set(wsPkgName, rel);
        }
      }
      for (const [k, v] of Object.entries(packages)) {
        if (!k.startsWith("node_modules/") || !v || v.link !== true) continue;
        const name = k.slice("node_modules/".length);
        const resolvedRel = typeof v.resolved === "string" ? v.resolved.replace(/^\.\//, "").replace(/\/+$/, "") : "";
        if (VALID_NPM_NAME_RE.test(name) && virtualWsRelByPkg.get(name) === resolvedRel && !fileDepDirs.has(resolvedRel)) {
          wsLinks.set(name, resolvedRel);
        }
      }
    } catch {
      // Ignore
    }
  }
  return wsLinks;
}

async function runGuard() {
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

      for (const entry of entries) {
        if (entry.code !== "D" && isForbiddenStagedPath(entry.path)) {
          fail(`Refusing to commit sensitive or local runtime file: ${entry.path}`);
        }
        if (entry.oldPath && isForbiddenStagedPath(entry.oldPath)) {
          fail(`Refusing to rename or copy sensitive or local runtime file: ${entry.oldPath} -> ${entry.path}`);
        }
      }

    const scannablePaths = [
      ...new Set(entries.filter((e) => e.code !== "D" && !isForbiddenStagedPath(e.path)).map((e) => e.path))
    ];
    const fullDiff =
      scannablePaths.length > 0
        ? git(["diff", "--cached", "--no-renames", "-U0", "--no-ext-diff", "--", ...scannablePaths])
        : "";
    const secretContentRe =
      /^\+(?!\+\+).*(?:BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY|\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}|AKIA[0-9A-Z]{16}|sk-(?:proj|live|svcacct)-[A-Za-z0-9_-]{24,}|sk-ant-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_-]{24,}|sbp_[a-f0-9]{40}|sb_secret_[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{24,}|\d{8,10}:AA[A-Za-z0-9_-]{33})\b|postgres(?:ql)?:\/\/[^/\s:@]+:(?![^@\s]*(?:password|pass|placeholder|example|changeme|xxx|\$\{|<))[^@\s]{8,}@(?!(?:localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal|postgres|db)\b)[^\s/"']+)/m;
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

    const workspaceItems = await verifyStagedManifestsAndLockfile(tempStageDir, entries);
    const retiredWorkspaceMap = collectHeadWorkspaceLinks();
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
        linkDeclaredWorkspaces(stageModules, tempStageDir, workspaceItems, retiredWorkspaceMap);
        snapshotReady = true;
      }
    }

    const safeEnv = createCleanVerifyEnv(process.env);

    if (!snapshotReady) {
      rmSync(stageModules, { recursive: true, force: true });
      console.log("[git-guard] Running isolated npm ci for staged lockfile...");
      execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
        cwd: tempStageDir,
        env: safeEnv,
        stdio: "inherit"
      });
      linkDeclaredWorkspaces(stageModules, tempStageDir, workspaceItems, retiredWorkspaceMap);
    }

    console.log("[git-guard] Verifying materialized staged index tree (npm run check)...");
    execFileSync("npm", ["run", "check"], { cwd: tempStageDir, env: safeEnv, stdio: "inherit" });

    const stagedNodeTests = [
      ...new Set(entries.filter((e) => e.code !== "D" && isNodeUnitTestPath(e.path)).map((e) => e.path))
    ];
    const guardSelfTouched = shouldRunGuardSelfTests(entries);
    for (const selfTestRel of ["scripts/pre-commit-guard.test.mjs", "scripts/nightly-audit.test.mjs"]) {
      if (guardSelfTouched && !stagedNodeTests.includes(selfTestRel) && existsSync(join(tempStageDir, selfTestRel))) {
        stagedNodeTests.push(selfTestRel);
      }
    }
    if (stagedNodeTests.length > 0) {
      console.log(`[git-guard] Running ${stagedNodeTests.length} staged Node test file(s)...`);
      execFileSync(process.execPath, ["--test", ...stagedNodeTests], {
        cwd: tempStageDir,
        env: safeEnv,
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
        env: safeEnv,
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
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  (() => {
    try {
      return realpathSync(process.argv[1]) === realpathSync(selfPath);
    } catch {
      return resolve(process.argv[1]) === selfPath;
    }
  })();

if (isDirectCli) {
  await runGuard();
}
