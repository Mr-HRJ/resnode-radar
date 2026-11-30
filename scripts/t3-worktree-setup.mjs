import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = realpathSync(resolve(fileURLToPath(new URL("../", import.meta.url))));

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function findPrimaryWorktreeRoot() {
  try {
    const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd,
      encoding: "utf8"
    });
    const first = out
      .split("\n")
      .find((line) => line.startsWith("worktree "));
    if (!first) return cwd;
    return realpathSync(first.slice("worktree ".length).trim());
  } catch {
    return cwd;
  }
}

function rebindWorkspaceLinks(targetRoot) {
  const scopeDir = join(targetRoot, "node_modules", "@resnode-radar");
  mkdirSync(scopeDir, { recursive: true });
  const links = [
    ["contracts", "../../packages/contracts"],
    ["collector", "../../apps/collector"],
    ["server", "../../apps/server"],
    ["web", "../../apps/web"]
  ];
  for (const [name, relTarget] of links) {
    const linkPath = join(scopeDir, name);
    rmSync(linkPath, { recursive: true, force: true });
    symlinkSync(relTarget, linkPath, "dir");
  }
}

function ensureNodeModules(primaryRoot) {
  const viteBin = join(cwd, "node_modules", "vite", "bin", "vite.js");
  if (existsSync(viteBin)) {
    rebindWorkspaceLinks(cwd);
    return "present";
  }

  const primaryLock = join(primaryRoot, "package-lock.json");
  const localLock = join(cwd, "package-lock.json");
  const primaryModules = join(primaryRoot, "node_modules");

  if (
    primaryRoot !== cwd &&
    process.platform === "darwin" &&
    existsSync(primaryModules) &&
    existsSync(primaryLock) &&
    existsSync(localLock) &&
    sha256File(primaryLock) === sha256File(localLock)
  ) {
    try {
      // Instant APFS copy-on-write clone (0 extra disk blocks, offline-safe),
      // followed by rebinding @resnode-radar/* symlinks to THIS worktree's packages.
      execFileSync("cp", ["-Rc", primaryModules, join(cwd, "node_modules")], {
        stdio: "inherit"
      });
      rebindWorkspaceLinks(cwd);
      return "cloned-apfs-cow";
    } catch {
      rmSync(join(cwd, "node_modules"), { recursive: true, force: true });
    }
  }

  execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
    cwd,
    stdio: "inherit"
  });
  return "npm-ci";
}

function ensureV2SeedData() {
  const v2Latest = join(cwd, "data", "v2", "latest.json");
  const v1Products = join(cwd, "data", "products.json");
  if (existsSync(v2Latest) || !existsSync(v1Products)) {
    return "already-seeded";
  }
  // Never symlink data/: local-data-middleware.js & serve-static.mjs reject symlinks with HTTP 403.
  execFileSync(process.execPath, [join(cwd, "scripts", "monitor.mjs"), "--seed-v2-from-v1"], {
    cwd,
    stdio: "inherit"
  });
  return "seeded-from-v1";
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

async function pickWorktreePort(primaryRoot) {
  if (cwd === primaryRoot) return 4173;
  const hashNum = createHash("sha256").update(cwd).digest().readUInt16BE(0);
  const basePort = 4210 + (hashNum % 650);
  for (let offset = 0; offset < 30; offset += 1) {
    const candidate = basePort + offset;
    if (await isPortFree(candidate)) return candidate;
  }
  return basePort;
}

// 1. Activate shared .githooks across main checkout and all linked worktrees
try {
  execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd, stdio: "ignore" });
} catch {
  // Ignore if git config is locked
}

const primaryRoot = findPrimaryWorktreeRoot();
const depsMode = ensureNodeModules(primaryRoot);
const seedMode = ensureV2SeedData();
const assignedPort = await pickWorktreePort(primaryRoot);

if (cwd !== primaryRoot) {
  mkdirSync(join(cwd, ".local"), { recursive: true });
  writeFileSync(
    join(cwd, ".local", "worktree-env.json"),
    `${JSON.stringify({ cwd, primaryRoot, port: assignedPort, updatedAt: new Date().toISOString() }, null, 2)}\n`
  );
}

console.log(
  `[t3-worktree-setup] Ready: deps=${depsMode}, snapshot=${seedMode}, previewPort=${assignedPort} (${cwd})`
);
