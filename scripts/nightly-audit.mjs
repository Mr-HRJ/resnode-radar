import { randomUUID } from "node:crypto";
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

const selfPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const stateDir = join(repoRoot, ".local");
const kernelLockFile = join(stateDir, "nightly-audit.flock");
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

// Acquire OS kernel flock(2) via `/usr/bin/lockf -k -t 0` for the entire process lifetime.
// `-k` keeps the lockfile permanently (zero rmSync / zero reaper race), and the Darwin kernel
// releases the lock automatically on normal exit or crash.
if (process.env.NIGHTLY_AUDIT_UNDER_LOCKF !== "1") {
  mkdirSync(stateDir, { recursive: true });
  const res = spawnSync(
    "/usr/bin/lockf",
    ["-k", "-t", "0", kernelLockFile, process.execPath, selfPath, ...process.argv.slice(2)],
    {
      cwd: repoRoot,
      env: buildHermeticEnv({ NIGHTLY_AUDIT_UNDER_LOCKF: "1" }),
      stdio: "inherit"
    }
  );
  if (res.status === 75) {
    console.error(`Nightly audit lock is currently held (${kernelLockFile}); exiting without mutating state.`);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

function git(args, cwd = repoRoot) {
  return execFileSync("git", args, {
    cwd,
    env: buildHermeticEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  }).trim();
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

// Strictly distinguish ENOENT (returns {}) from corrupted/invalid JSON (throws immediately to protect sibling refs).
function readWatermarksStrict() {
  if (!existsSync(watermarkFile)) return {};
  const raw = readFileSync(watermarkFile, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupted watermark JSON at ${watermarkFile}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid watermark root structure at ${watermarkFile}; expected plain JSON object.`);
  }
  return parsed;
}

function updateWatermarkLocked(
  refKey,
  nextSha,
  { expectedPrev = null, allowDiverged = false, initOnly = false, force = false } = {}
) {
  if (!isCommitPresent(nextSha)) {
    throw new Error(`Invalid or unknown commit SHA for watermark update: '${nextSha}'`);
  }
  mkdirSync(stateDir, { recursive: true });
  const current = readWatermarksStrict();
  const existingSha = typeof current[refKey]?.sha === "string" ? current[refKey].sha : "";

  if (initOnly) {
    if (existingSha && !force) {
      throw new Error(`Watermark for '${refKey}' already initialized at ${existingSha} (pass --force to reset).`);
    }
  } else {
    if (!expectedPrev || !/^[0-9a-f]{40}$/i.test(expectedPrev)) {
      throw new Error("--mark-reviewed requires a valid 40-char --expected-prev <sha> CAS argument.");
    }
    if (!existingSha) {
      throw new Error(`Watermark for '${refKey}' is not initialized; run --init-baseline first.`);
    }
    if (existingSha !== expectedPrev) {
      throw new Error(
        `Watermark CAS mismatch for '${refKey}': expected '${expectedPrev}', found '${existingSha}'.`
      );
    }
    if (existingSha !== nextSha) {
      // NEVER allow pure ancestor rollback via --mark-reviewed (even if --allow-diverged is set)
      if (isAncestor(nextSha, existingSha)) {
        throw new Error(
          `Refusing to regress watermark for '${refKey}' backwards from ${existingSha} to ancestor ${nextSha} (use --init-baseline --force only for intentional history rewind).`
        );
      }
      if (!isAncestor(existingSha, nextSha) && !allowDiverged) {
        throw new Error(
          `Target ${nextSha} is diverged from ${existingSha} for '${refKey}' (pass --allow-diverged only after reviewing merge-base..target).`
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
  const resolved = git(["rev-parse", `${initSha}^{commit}`]);
  updateWatermarkLocked(refKey, resolved, { initOnly: true, force });
  console.log(JSON.stringify({ initialized: true, refKey, sha: resolved }));
  process.exit(0);
}

const markIdx = args.indexOf("--mark-reviewed");
if (markIdx !== -1) {
  const refKey = args[markIdx + 1];
  const reviewedSha = args[markIdx + 2];
  const expIdx = args.indexOf("--expected-prev");
  const expectedPrev = expIdx !== -1 ? args[expIdx + 1] : null;
  const allowDiverged = args.includes("--allow-diverged");
  if (
    !refKey ||
    !reviewedSha ||
    !/^[0-9a-f]{40}$/i.test(reviewedSha) ||
    !expectedPrev ||
    !/^[0-9a-f]{40}$/i.test(expectedPrev)
  ) {
    console.error(
      "Usage: node scripts/nightly-audit.mjs --mark-reviewed <refKey> <40-char-sha> --expected-prev <40-char-sha> [--allow-diverged]"
    );
    process.exit(1);
  }
  updateWatermarkLocked(refKey, reviewedSha, { expectedPrev, allowDiverged });
  console.log(JSON.stringify({ marked: true, refKey, sha: reviewedSha, expectedPrev, allowDiverged }));
  process.exit(0);
}

const targetRef = args[0] || "main";
let tempWorktree = null;

try {
  execFileSync("git", ["worktree", "prune"], { cwd: repoRoot, env: buildHermeticEnv(), stdio: "ignore" });
  const pinnedSha = git(["rev-parse", `${targetRef}^{commit}`]);
  const watermarks = readWatermarksStrict();
  const prevSha = typeof watermarks[targetRef]?.sha === "string" ? watermarks[targetRef].sha : "";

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
  } else if (isAncestor(pinnedSha, prevSha)) {
    throw new Error(
      `Target '${targetRef}' (${pinnedSha}) moved backwards to an ancestor of watermark ${prevSha}; refusing automatic rollback. Reset explicitly via --init-baseline ${targetRef} ${pinnedSha} --force if intentional.`
    );
  } else {
    const mb = spawnSync("git", ["merge-base", prevSha, pinnedSha], {
      cwd: repoRoot,
      env: buildHermeticEnv(),
      encoding: "utf8"
    });
    const mergeBaseSha = mb.status === 0 ? mb.stdout.trim() : "";
    if (!mergeBaseSha || mergeBaseSha === pinnedSha) {
      throw new Error(
        `History for '${targetRef}' (${pinnedSha}) has no valid fork merge-base with watermark ${prevSha}; reset baseline explicitly via --init-baseline --force.`
      );
    }
    diverged = true;
    reviewBaseSha = mergeBaseSha;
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

  // ALWAYS execute the audited canonical initializer from repoRoot (never historical setup scripts from older commits).
  execFileSync(process.execPath, [join(repoRoot, "scripts", "t3-worktree-setup.mjs")], {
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
}
