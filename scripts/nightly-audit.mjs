import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const stateDir = join(repoRoot, ".local");
const lockFile = join(stateDir, "nightly-audit.lock");
const watermarkFile = join(stateDir, "nightly-audit-watermark.json");

function git(args, cwd = repoRoot) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireLock() {
  mkdirSync(stateDir, { recursive: true });
  if (existsSync(lockFile)) {
    try {
      const holder = JSON.parse(readFileSync(lockFile, "utf8"));
      if (isPidAlive(holder.pid)) {
        throw new Error(`Nightly audit already running (PID ${holder.pid}, started ${holder.startedAt})`);
      }
    } catch (err) {
      if (String(err.message).includes("already running")) throw err;
    }
    rmSync(lockFile, { force: true });
  }
  writeFileSync(
    lockFile,
    `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
    { flag: "wx" }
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

function writeWatermarkAtomically(refKey, sha) {
  mkdirSync(stateDir, { recursive: true });
  const current = readWatermarks();
  current[refKey] = { sha, verifiedAt: new Date().toISOString() };
  const tmp = `${watermarkFile}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`);
  renameSync(tmp, watermarkFile);
}

function isAncestor(ancestorSha, descendantSha) {
  if (!ancestorSha) return false;
  return (
    spawnSync("git", ["merge-base", "--is-ancestor", ancestorSha, descendantSha], { cwd: repoRoot })
      .status === 0
  );
}

const args = process.argv.slice(2);
const markIdx = args.indexOf("--mark-reviewed");
if (markIdx !== -1) {
  const refKey = args[markIdx + 1] || "HEAD";
  const reviewedSha = args[markIdx + 2];
  if (!reviewedSha || !/^[0-9a-f]{40}$/i.test(reviewedSha)) {
    console.error("Usage: node scripts/nightly-audit.mjs --mark-reviewed <refKey> <40-char-sha>");
    process.exit(1);
  }
  writeWatermarkAtomically(refKey, reviewedSha);
  console.log(JSON.stringify({ marked: true, refKey, sha: reviewedSha }));
  process.exit(0);
}

const targetRef = args[0] || "HEAD";
acquireLock();

let tempWorktree = null;
try {
  execFileSync("git", ["worktree", "prune"], { cwd: repoRoot, stdio: "ignore" });
  const pinnedSha = git(["rev-parse", `${targetRef}^{commit}`]);
  const watermarks = readWatermarks();
  const prevSha = watermarks[targetRef]?.sha || "";
  const validRange = prevSha && isAncestor(prevSha, pinnedSha);

  let codeChangedFiles = [];
  let mode = "full-initial";
  if (validRange) {
    if (prevSha === pinnedSha) {
      mode = "short-circuit-unchanged";
    } else {
      const diffNames = git(["diff", "--name-only", `${prevSha}..${pinnedSha}`])
        .split("\n")
        .filter(Boolean);
      codeChangedFiles = diffNames.filter((f) => !f.startsWith("data/"));
      mode = codeChangedFiles.length === 0 ? "short-circuit-data-only" : "full-delta";
    }
  }

  tempWorktree = mkdtempSync(join(tmpdir(), "resnode-nightly-audit-"));
  execFileSync("git", ["worktree", "add", "--detach", tempWorktree, pinnedSha], {
    cwd: repoRoot,
    stdio: "inherit"
  });

  const cleanEnv = {
    ...process.env,
    MONITOR_DATA_DIR: join(tempWorktree, "data"),
    MONITOR_OUTPUT: join(tempWorktree, "data", "products.json")
  };

  execFileSync(process.execPath, [join(tempWorktree, "scripts", "t3-worktree-setup.mjs")], {
    cwd: tempWorktree,
    env: cleanEnv,
    stdio: "inherit"
  });

  // Explicitly assert v2 latest pointer exists and is not v1 fallback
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
    writeWatermarkAtomically(targetRef, pinnedSha);
  } else {
    execFileSync("npm", ["run", "check"], { cwd: tempWorktree, env: cleanEnv, stdio: "inherit" });
    execFileSync("npm", ["test"], { cwd: tempWorktree, env: cleanEnv, stdio: "inherit" });
    execFileSync("npm", ["run", "monitor:validate"], {
      cwd: tempWorktree,
      env: cleanEnv,
      stdio: "inherit"
    });
  }

  const parentProbe = spawnSync("git", ["rev-parse", "--verify", `${pinnedSha}~1`], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  const fallbackParentSha =
    parentProbe.status === 0
      ? parentProbe.stdout.trim()
      : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  const reviewBaseSha = validRange ? prevSha : fallbackParentSha;

  console.log(
    JSON.stringify({
      ok: true,
      mode,
      targetRef,
      baseSha: validRange ? prevSha : null,
      reviewBaseSha,
      reviewRange: `${reviewBaseSha}..${pinnedSha}`,
      pinnedSha,
      codeChangedFiles,
      needsCodexReview: !mode.startsWith("short-circuit")
    })
  );
} finally {
  if (tempWorktree) {
    spawnSync("git", ["worktree", "remove", "--force", tempWorktree], { cwd: repoRoot });
    rmSync(tempWorktree, { recursive: true, force: true });
    spawnSync("git", ["worktree", "prune"], { cwd: repoRoot });
  }
  rmSync(lockFile, { force: true });
}
