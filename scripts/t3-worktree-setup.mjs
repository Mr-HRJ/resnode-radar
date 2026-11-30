import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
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
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = realpathSync(resolve(fileURLToPath(new URL("../", import.meta.url))));
const LOCK_STAMP_FILE = ".t3-lock-sha256";

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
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

function rebindWorkspaceLinks(modulesDir, targetRoot) {
  if (lstatSync(modulesDir).isSymbolicLink()) {
    throw new Error(`Refusing to rebind workspace links inside symlinked node_modules: ${modulesDir}`);
  }
  const scopeDir = join(modulesDir, "@resnode-radar");
  if (existsSync(scopeDir) && lstatSync(scopeDir).isSymbolicLink()) {
    rmSync(scopeDir, { force: true });
  }
  mkdirSync(scopeDir, { recursive: true });

  const links = [
    ["contracts", "../../packages/contracts", join(targetRoot, "packages/contracts")],
    ["collector", "../../apps/collector", join(targetRoot, "apps/collector")],
    ["server", "../../apps/server", join(targetRoot, "apps/server")],
    ["web", "../../apps/web", join(targetRoot, "apps/web")]
  ];
  for (const [name, relTarget, expectedReal] of links) {
    const linkPath = join(scopeDir, name);
    rmSync(linkPath, { recursive: true, force: true });
    symlinkSync(relTarget, linkPath, "dir");
    if (existsSync(expectedReal)) {
      const resolved = realpathSync(linkPath);
      const want = realpathSync(expectedReal);
      if (resolved !== want) {
        throw new Error(`Workspace link ${linkPath} resolved to ${resolved}, expected ${want}`);
      }
    }
  }
}

function ensureNodeModules(primaryRoot) {
  const localLock = join(cwd, "package-lock.json");
  const expectedHash = existsSync(localLock) ? sha256File(localLock) : "";
  const localModules = join(cwd, "node_modules");
  const viteBin = join(localModules, "vite", "bin", "vite.js");
  const stampPath = join(localModules, LOCK_STAMP_FILE);

  if (existsSync(localModules)) {
    const st = lstatSync(localModules);
    if (st.isSymbolicLink()) {
      rmSync(localModules, { force: true });
    } else if (existsSync(viteBin)) {
      const currentStamp = existsSync(stampPath) ? readFileSync(stampPath, "utf8").trim() : "";
      if (!expectedHash || currentStamp === expectedHash || cwd === primaryRoot) {
        rebindWorkspaceLinks(localModules, cwd);
        if (expectedHash && currentStamp !== expectedHash) {
          writeFileSync(stampPath, `${expectedHash}\n`);
        }
        return "present";
      }
      rmSync(localModules, { recursive: true, force: true });
    } else {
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
    sha256File(primaryLock) === expectedHash
  ) {
    const stageModules = join(cwd, `.node_modules.stage.${process.pid}`);
    rmSync(stageModules, { recursive: true, force: true });
    try {
      execFileSync("cp", ["-Rc", primaryModules, stageModules], { stdio: "inherit" });
      rebindWorkspaceLinks(stageModules, cwd);
      writeFileSync(join(stageModules, LOCK_STAMP_FILE), `${expectedHash}\n`);
      renameSync(stageModules, localModules);
      return "cloned-apfs-cow";
    } catch {
      rmSync(stageModules, { recursive: true, force: true });
      rmSync(localModules, { recursive: true, force: true });
    }
  }

  execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
    cwd,
    stdio: "inherit"
  });
  rebindWorkspaceLinks(localModules, cwd);
  if (expectedHash) {
    writeFileSync(stampPath, `${expectedHash}\n`);
  }
  return "npm-ci";
}

function ensureV2SeedData() {
  const dataDir = join(cwd, "data");
  const v2Latest = join(dataDir, "v2", "latest.json");
  const v1Products = join(dataDir, "products.json");
  if (!existsSync(v1Products)) return "no-v1-products";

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

  // Pin MONITOR_DATA_DIR & MONITOR_OUTPUT strictly to this worktree so inherited env never leaks outside.
  const cleanEnv = {
    ...process.env,
    MONITOR_DATA_DIR: dataDir,
    MONITOR_OUTPUT: v1Products
  };
  execFileSync(process.execPath, [join(cwd, "scripts", "monitor.mjs"), "--seed-v2-from-v1"], {
    cwd,
    env: cleanEnv,
    stdio: "inherit"
  });
  return "seeded-from-v1";
}

function ensureGitHooksConfigured() {
  execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd, stdio: "inherit" });
  const configured = execFileSync("git", ["config", "--get", "core.hooksPath"], {
    cwd,
    encoding: "utf8"
  }).trim();
  if (configured !== ".githooks") {
    throw new Error(`Expected core.hooksPath=.githooks, got '${configured}'`);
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

ensureGitHooksConfigured();
const primaryRoot = findPrimaryWorktreeRoot();
const depsMode = ensureNodeModules(primaryRoot);
const seedMode = ensureV2SeedData();
const assignedPort = await pickSuggestedPort(primaryRoot);

if (cwd !== primaryRoot) {
  mkdirSync(join(cwd, ".local"), { recursive: true });
  writeFileSync(
    join(cwd, ".local", "worktree-env.json"),
    `${JSON.stringify({ cwd, primaryRoot, port: assignedPort, updatedAt: new Date().toISOString() }, null, 2)}\n`
  );
}

console.log(
  `[t3-worktree-setup] Ready: deps=${depsMode}, snapshot=${seedMode}, suggestedPort=${assignedPort} (${cwd})`
);
