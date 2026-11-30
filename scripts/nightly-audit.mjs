import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const stateDir = join(repoRoot, ".local");
const lockDir = join(stateDir, "nightly-audit.lock.d");
const reapLockDir = join(stateDir, "nightly-audit.reap.d");
const watermarkFile = join(stateDir, "nightly-audit-watermark.json");

const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SHELL"
];

function buildHermeticEnv(extra = {}) {
  const env = { CI: "1" };
  for (const key of ENV_ALLOWLIST) {
    if (typeof process.env[key] === "string") {
      env[key] = process.env[key];
    }
  }
  return { ...env, ...extra };
}

function git(args, cwd = repoRoot) {
  return execFileSync("git", args, {
    cwd,
    env: buildHermeticEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  }).trim();
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readLockOwner() {
  const ownerPath = join(lockDir, "owner.json");
  if (!existsSync(ownerPath)) return null;
  try {
    return JSON.parse(readFileSync(ownerPath, "utf8"));
  } catch {
    return null;
  }
}

function withReapMutex(fn) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      mkdirSync(reapLockDir);
      writeFileSync(join(reapLockDir, "pid"), `${process.pid}\n`);
      try {
        return fn();
      } finally {
        rmSync(reapLockDir, { recursive: true, force: true });
      }
    } catch {
      try {
        const st = statSync(reapLockDir);
        const reaperPidRaw = existsSync(join(reapLockDir, "pid"))
          ? Number.parseInt(readFileSync(join(reapLockDir, "pid"), "utf8").trim(), 10)
          : NaN;
        if (Date.now() - st.mtimeMs > 15000 && !isPidAlive(reaperPidRaw)) {
          rmSync(reapLockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Concurrent release; retry
      }
      sleepSync(25);
    }
  }
  throw new Error("Timed out acquiring nightly-audit reaper mutex.");
}

function acquireLock() {
  mkdirSync(stateDir, { recursive: true });
  const token = randomUUID();
  const stageDir = join(stateDir, `.lock-stage.${process.pid}.${token}`);
  mkdirSync(stageDir, { recursive: true });
  writeFileSync(
    join(stageDir, "owner.json"),
    `${JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() })}\n`
  );

  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        renameSync(stageDir, lockDir);
        return token;
      } catch {
        const holder = readLockOwner();
        if (holder && isPidAlive(holder.pid)) {
          throw new Error(`Nightly audit already running (PID ${holder.pid}, started ${holder.startedAt})`);
        }
        const observedToken = holder?.token || null;
        withReapMutex(() => {
          if (!existsSync(lockDir)) return;
          const recheck = readLockOwner();
          if (recheck && isPidAlive(recheck.pid)) return;
          if (observedToken && recheck?.token && recheck.token !== observedToken) return;
          const st = statSync(lockDir);
          if (!recheck && Date.now() - st.mtimeMs < 2000) return;
          const trashDir = join(stateDir, `.lock-trash.${process.pid}.${randomUUID()}`);
          try {
            renameSync(lockDir, trashDir);
            rmSync(trashDir, { recursive: true, force: true });
          } catch {
            // Another reaper already handled it
          }
        });
        sleepSync(20);
      }
    }
    throw new Error("Unable to acquire nightly-audit lock after contending with concurrent runs.");
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

function releaseLock(token) {
  if (!token) return;
  try {
    withReapMutex(() => {
      const current = readLockOwner();
      if (current?.token !== token) return;
      const releaseDir = join(stateDir, `.lock-release.${token}`);
      renameSync(lockDir, releaseDir);
      rmSync(releaseDir, { recursive: true, force: true });
    });
  } catch {
    // Ignore if lock was not held
  }
}

function isCommitPresent(sha) {
  return (
    Boolean(sha && /^[0-9a-f]{40}$/i.test(sha)) &&
    spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: repoRoot, env: buildHermeticEnv() })
      .status === 0
  );
}

function isAncestor(ancestorSha, descendantSha) {
  if (!ancestorSha || !descendantSha) return false;
  return (
    spawnSync("git", ["merge-base", "--is-ancestor", ancestorSha, descendantSha], {
      cwd: repoRoot,
      env: buildHermeticEnv()
    }).status === 0
  );
}

function readWatermarks() {
  if (!existsSync(watermarkFile)) return {};
  try {
    return JSON.parse(readFileSync(watermarkFile, "utf8")) || {};
  } catch {
    return {};
  }
}

function updateWatermarkLocked(refKey, nextSha, { expectedPrev = null, allowDiverged = false, initOnly = false, force = false } = {}) {
  if (!isCommitPresent(nextSha)) {
    throw new Error(`Invalid or unknown commit SHA for watermark update: '${nextSha}'`);
  }
  mkdirSync(stateDir, { recursive: true });
  const current = readWatermarks();
  const existingSha = current[refKey]?.sha || "";

  if (initOnly) {
    if (existingSha && !force) {
      throw new Error(`Watermark for '${refKey}' already initialized at ${existingSha} (pass --force to reset).`);
    }
  } else {
    if (expectedPrev !== null && existingSha !== expectedPrev) {
      throw new Error(
        `Watermark CAS mismatch for '${refKey}': expected '${expectedPrev}', found '${existingSha || "<unset>"}'.`
      );
    }
    if (existingSha && existingSha !== nextSha && !allowDiverged) {
      if (isAncestor(nextSha, existingSha)) {
        throw new Error(
          `Refusing to regress watermark for '${refKey}' backwards from ${existingSha} to ancestor ${nextSha}.`
        );
      }
      if (!isAncestor(existingSha, nextSha)) {
        throw new Error(
          `Target ${nextSha} is not a fast-forward descendant of ${existingSha} for '${refKey}' (pass --allow-diverged after reviewing merge-base..target).`
        );
      }
    }
  }

  current[refKey] = { sha: nextSha, verifiedAt: new Date().toISOString() };
  const tmp = `${watermarkFile}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`);
  renameSync(tmp, watermarkFile);
}

function diffPathsBothSidesNul(range) {
  const raw = execFileSync("git", ["diff", "--name-status", "-z", range], {
    cwd: repoRoot,
    env: buildHermeticEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  });
  if (!raw) return [];
  const tokens = raw.split("\0").filter(Boolean);
  const paths = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i][0];
    if (code === "R" || code === "C") {
      paths.add(tokens[++i]);
      paths.add(tokens[++i]);
    } else {
      paths.add(tokens[++i]);
    }
  }
  return [...paths];
}

const args = process.argv.slice(2);
const initIdx = args.indexOf("--init-baseline");
if (initIdx !== -1) {
  const refKey = args[initIdx + 1];
  const initSha = args[initIdx + 2];
  const force = args.includes("--force");
  if (!refKey || !initSha) {
    console.error("Usage: node scripts/nightly-audit.mjs --init-baseline <refKey> <40-char-sha> [--force]");
    process.exit(1);
  }
  const lockToken = acquireLock();
  try {
    const resolved = git(["rev-parse", `${initSha}^{commit}`]);
    updateWatermarkLocked(refKey, resolved, { initOnly: true, force });
    console.log(JSON.stringify({ initialized: true, refKey, sha: resolved }));
  } finally {
    releaseLock(lockToken);
  }
  process.exit(0);
}

const markIdx = args.indexOf("--mark-reviewed");
if (markIdx !== -1) {
  const refKey = args[markIdx + 1] || "main";
  const reviewedSha = args[markIdx + 2];
  const expIdx = args.indexOf("--expected-prev");
  const expectedPrev = expIdx !== -1 ? args[expIdx + 1] || "" : null;
  const allowDiverged = args.includes("--allow-diverged");
  if (!reviewedSha || !/^[0-9a-f]{40}$/i.test(reviewedSha)) {
    console.error(
      "Usage: node scripts/nightly-audit.mjs --mark-reviewed <refKey> <40-char-sha> [--expected-prev <sha>] [--allow-diverged]"
    );
    process.exit(1);
  }
  const lockToken = acquireLock();
  try {
    updateWatermarkLocked(refKey, reviewedSha, { expectedPrev, allowDiverged });
    console.log(JSON.stringify({ marked: true, refKey, sha: reviewedSha, expectedPrev, allowDiverged }));
  } finally {
    releaseLock(lockToken);
  }
  process.exit(0);
}

const targetRef = args[0] || "main";
const lockToken = acquireLock();
let tempWorktree = null;

try {
  execFileSync("git", ["worktree", "prune"], { cwd: repoRoot, env: buildHermeticEnv(), stdio: "ignore" });
  const pinnedSha = git(["rev-parse", `${targetRef}^{commit}`]);
  const watermarks = readWatermarks();
  const prevSha = watermarks[targetRef]?.sha || "";

  if (!prevSha || !isCommitPresent(prevSha)) {
    throw new Error(
      `Missing or invalid trusted watermark for '${targetRef}'. Initialize baseline explicitly via: node scripts/nightly-audit.mjs --init-baseline ${targetRef} <trusted-40-char-sha>`
    );
  }

  let mode;
  let diverged = false;
  let reviewBaseSha = prevSha;
  let codeChangedFiles = [];

  if (prevSha === pinnedSha) {
    mode = "short-circuit-unchanged";
  } else if (isAncestor(prevSha, pinnedSha)) {
    const allTouchedPaths = diffPathsBothSidesNul(`${prevSha}..${pinnedSha}`);
    codeChangedFiles = allTouchedPaths.filter((f) => !f.startsWith("data/"));
    mode = codeChangedFiles.length === 0 ? "short-circuit-data-only" : "full-delta";
  } else {
    const mb = spawnSync("git", ["merge-base", prevSha, pinnedSha], {
      cwd: repoRoot,
      env: buildHermeticEnv(),
      encoding: "utf8"
    });
    if (mb.status !== 0 || !mb.stdout.trim()) {
      throw new Error(
        `History for '${targetRef}' (${pinnedSha}) shares no merge-base with watermark ${prevSha}; reset baseline explicitly via --init-baseline --force.`
      );
    }
    diverged = true;
    reviewBaseSha = mb.stdout.trim();
    const allTouchedPaths = diffPathsBothSidesNul(`${reviewBaseSha}..${pinnedSha}`);
    codeChangedFiles = allTouchedPaths.filter((f) => !f.startsWith("data/"));
    mode = "full-diverged";
  }

  tempWorktree = mkdtempSync(join(tmpdir(), "resnode-nightly-audit-"));
  execFileSync("git", ["worktree", "add", "--detach", tempWorktree, pinnedSha], {
    cwd: repoRoot,
    env: buildHermeticEnv(),
    stdio: "inherit"
  });

  const cleanEnv = buildHermeticEnv({
    T3_TARGET_WORKTREE: tempWorktree,
    MONITOR_DATA_DIR: join(tempWorktree, "data"),
    MONITOR_OUTPUT: join(tempWorktree, "data", "products.json")
  });

  const setupScript = existsSync(join(tempWorktree, "scripts", "t3-worktree-setup.mjs"))
    ? join(tempWorktree, "scripts", "t3-worktree-setup.mjs")
    : join(repoRoot, "scripts", "t3-worktree-setup.mjs");

  execFileSync(process.execPath, [setupScript], {
    cwd: tempWorktree,
    env: cleanEnv,
    stdio: "inherit"
  });

  const v2LatestPath = join(tempWorktree, "data", "v2", "latest.json");
  const v2Latest = JSON.parse(readFileSync(v2LatestPath, "utf8"));
  if (!v2Latest?.snapshotId || v2Latest?.fallback === "v1") {
    throw new Error(`Invalid v2 snapshot state in nightly audit: ${JSON.stringify(v2Latest)}`);
  }

  if (mode.startsWith("short-circuit")) {
    execFileSync("npm", ["run", "monitor:validate"], {
      cwd: tempWorktree,
      env: cleanEnv,
      stdio: "inherit"
    });
    if (mode === "short-circuit-data-only" && pinnedSha !== prevSha) {
      updateWatermarkLocked(targetRef, pinnedSha, { expectedPrev: prevSha });
    }
  } else {
    execFileSync("npm", ["run", "check"], { cwd: tempWorktree, env: cleanEnv, stdio: "inherit" });
    execFileSync("npm", ["test"], { cwd: tempWorktree, env: cleanEnv, stdio: "inherit" });
    execFileSync("npm", ["run", "monitor:validate"], {
      cwd: tempWorktree,
      env: cleanEnv,
      stdio: "inherit"
    });
  }

  console.log(
    JSON.stringify({
      ok: true,
      mode,
      diverged,
      targetRef,
      prevSha,
      reviewBaseSha,
      reviewRange: `${reviewBaseSha}..${pinnedSha}`,
      pinnedSha,
      codeChangedFiles,
      needsCodexReview: !mode.startsWith("short-circuit")
    })
  );
} finally {
  if (tempWorktree) {
    spawnSync("git", ["worktree", "remove", "--force", tempWorktree], {
      cwd: repoRoot,
      env: buildHermeticEnv()
    });
    rmSync(tempWorktree, { recursive: true, force: true });
    spawnSync("git", ["worktree", "prune"], { cwd: repoRoot, env: buildHermeticEnv() });
  }
  releaseLock(lockToken);
}
