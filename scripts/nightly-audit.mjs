import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  fstatSync,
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

const selfPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const stateDir = join(repoRoot, ".local");
const kernelLockFile = join(stateDir, "nightly-audit.flock");
const watermarkFile = join(stateDir, "nightly-audit-watermark.json");

const ENV_ALLOWLIST = [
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
  "XDG_CACHE_HOME",
  "NPM_CONFIG_CACHE",
  "npm_config_cache",
  "PLAYWRIGHT_BROWSERS_PATH",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR"
];

const KNOWN_DATA_ONLY_PATHS = new Set(["data/products.json", "data/fx.json"]);

function validateFxSnapshot(worktreeRoot) {
  const fxPath = join(worktreeRoot, "data", "fx.json");
  const fx = JSON.parse(readFileSync(fxPath, "utf8"));
  const rates = fx?.rates;
  const allPositiveFinite =
    rates &&
    typeof rates === "object" &&
    !Array.isArray(rates) &&
    Object.keys(rates).length > 0 &&
    Object.values(rates).every((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
  if (
    !fx ||
    typeof fx !== "object" ||
    fx.base !== "CNY" ||
    typeof fx.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(fx.date) ||
    !allPositiveFinite ||
    typeof rates.USD !== "number" ||
    typeof rates.EUR !== "number" ||
    rates.CNY !== 1
  ) {
    throw new Error(`Invalid data/fx.json schema in nightly audit: ${fxPath}`);
  }
}

const FLOCK_EXEC_NB_PY = [
  "import fcntl, os, sys",
  "lock_path, *cmd = sys.argv[1:]",
  "fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)",
  "try:",
  "    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "except BlockingIOError:",
  "    sys.exit(75)",
  "if fd != 3:",
  "    os.dup2(fd, 3)",
  "    os.close(fd)",
  "os.set_inheritable(3, True)",
  "st = os.fstat(3)",
  "os.environ['T3_AUDIT_LOCK_FD'] = '3'",
  "os.environ['T3_AUDIT_LOCK_ID'] = f'{st.st_dev}:{st.st_ino}'",
  "os.execvp(cmd[0], cmd)"
].join("\n");

function buildHermeticEnv(extra = {}) {
  const env = { CI: "1" };
  for (const key of ENV_ALLOWLIST) {
    if (typeof process.env[key] === "string") {
      env[key] = process.env[key];
    }
  }
  return { ...env, ...extra };
}

function getVerifiedAuditLockFd() {
  const rawFd = process.env.T3_AUDIT_LOCK_FD;
  const expectedId = process.env.T3_AUDIT_LOCK_ID;
  if (rawFd !== "3" || !expectedId) return null;
  try {
    const st = fstatSync(3);
    if (!st.isFile()) return null;
    const actualId = `${st.dev}:${st.ino}`;
    if (actualId !== expectedId) return null;
    const targetSt = statSync(kernelLockFile);
    return `${targetSt.dev}:${targetSt.ino}` === actualId ? 3 : null;
  } catch {
    return null;
  }
}

function auditChildStdio(stdoutMode = "inherit", stderrMode = "inherit") {
  // Explicitly close inherited non-CLOEXEC FD 3 in all child processes while parent retains kernel flock until exit.
  return ["ignore", stdoutMode, stderrMode, "ignore"];
}

// Acquire kernel flock(2) via python3 os.execvp with verified regular-file FD 3:
// The re-exec'd parent nightly-audit.mjs process retains FD 3 until exit without leaking it to child processes.
if (getVerifiedAuditLockFd() === null) {
  mkdirSync(stateDir, { recursive: true });
  const res = spawnSync(
    "/usr/bin/python3",
    ["-c", FLOCK_EXEC_NB_PY, kernelLockFile, process.execPath, selfPath, ...process.argv.slice(2)],
    {
      cwd: repoRoot,
      env: buildHermeticEnv(),
      stdio: ["ignore", "inherit", "inherit"]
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
    maxBuffer: 64 * 1024 * 1024,
    stdio: auditChildStdio("pipe", "pipe")
  }).trim();
}

function isCommitPresent(sha) {
  return (
    Boolean(sha && /^[0-9a-f]{40}$/i.test(sha)) &&
    spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: repoRoot,
      env: buildHermeticEnv(),
      stdio: auditChildStdio("ignore", "ignore")
    }).status === 0
  );
}

function checkIsAncestorStrict(ancestorSha, descendantSha) {
  if (!isCommitPresent(ancestorSha)) {
    throw new Error(`Commit object '${ancestorSha}' does not exist in repository.`);
  }
  if (!isCommitPresent(descendantSha)) {
    throw new Error(`Commit object '${descendantSha}' does not exist in repository.`);
  }
  const res = spawnSync("git", ["merge-base", "--is-ancestor", ancestorSha, descendantSha], {
    cwd: repoRoot,
    env: buildHermeticEnv(),
    encoding: "utf8",
    stdio: auditChildStdio("pipe", "pipe")
  });
  if (res.status === 0) return true;
  if (res.status === 1) return false;
  throw new Error(
    `git merge-base --is-ancestor failed with status ${res.status}: ${(res.stderr || "").trim()}`
  );
}

function findRequiredMergeBase(shaA, shaB) {
  if (!isCommitPresent(shaA) || !isCommitPresent(shaB)) {
    throw new Error(`Cannot compute merge-base for missing commit object (${shaA}, ${shaB}).`);
  }
  const res = spawnSync("git", ["merge-base", shaA, shaB], {
    cwd: repoRoot,
    env: buildHermeticEnv(),
    encoding: "utf8",
    stdio: auditChildStdio("pipe", "pipe")
  });
  const mb = res.status === 0 ? res.stdout.trim() : "";
  if (res.status !== 0 || !isCommitPresent(mb)) {
    throw new Error(
      `Commits ${shaA} and ${shaB} share no common ancestor (merge-base status ${res.status}); use --init-baseline --force only if intentionally switching unrelated histories.`
    );
  }
  return mb;
}

function readWatermarksStrict() {
  let raw;
  try {
    raw = readFileSync(watermarkFile, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return {};
    throw err;
  }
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
    if (!isCommitPresent(existingSha)) {
      throw new Error(
        `Existing watermark commit '${existingSha}' for '${refKey}' is missing from git object database; reset explicitly via --init-baseline --force.`
      );
    }
    if (existingSha !== nextSha) {
      if (checkIsAncestorStrict(nextSha, existingSha)) {
        throw new Error(
          `Refusing to regress watermark for '${refKey}' backwards from ${existingSha} to ancestor ${nextSha} (use --init-baseline --force only for intentional history rewind).`
        );
      }
      if (!checkIsAncestorStrict(existingSha, nextSha)) {
        if (!allowDiverged) {
          throw new Error(
            `Target ${nextSha} is diverged from ${existingSha} for '${refKey}' (pass --allow-diverged only after reviewing merge-base..target).`
          );
        }
        const mb = findRequiredMergeBase(existingSha, nextSha);
        if (mb === nextSha) {
          throw new Error(`Target ${nextSha} resolved as merge-base ancestor of ${existingSha}; refusing rollback.`);
        }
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
    maxBuffer: 64 * 1024 * 1024,
    stdio: auditChildStdio("pipe", "pipe")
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
  execFileSync("git", ["worktree", "prune"], {
    cwd: repoRoot,
    env: buildHermeticEnv(),
    stdio: auditChildStdio("ignore", "ignore")
  });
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
  } else if (checkIsAncestorStrict(prevSha, pinnedSha)) {
    const allTouchedPaths = diffPathsBothSidesNul(`${prevSha}..${pinnedSha}`);
    codeChangedFiles = allTouchedPaths.filter((f) => !KNOWN_DATA_ONLY_PATHS.has(f));
    mode = codeChangedFiles.length === 0 ? "short-circuit-data-only" : "full-delta";
  } else if (checkIsAncestorStrict(pinnedSha, prevSha)) {
    throw new Error(
      `Target '${targetRef}' (${pinnedSha}) moved backwards to an ancestor of watermark ${prevSha}; refusing automatic rollback. Reset explicitly via --init-baseline ${targetRef} ${pinnedSha} --force if intentional.`
    );
  } else {
    const mergeBaseSha = findRequiredMergeBase(prevSha, pinnedSha);
    diverged = true;
    reviewBaseSha = mergeBaseSha;
    const allTouchedPaths = diffPathsBothSidesNul(`${reviewBaseSha}..${pinnedSha}`);
    codeChangedFiles = allTouchedPaths.filter((f) => !KNOWN_DATA_ONLY_PATHS.has(f));
    mode = "full-diverged";
  }

  tempWorktree = mkdtempSync(join(tmpdir(), "resnode-nightly-audit-"));
  execFileSync("git", ["worktree", "add", "--detach", tempWorktree, pinnedSha], {
    cwd: repoRoot,
    env: buildHermeticEnv(),
    stdio: auditChildStdio("inherit", "inherit")
  });

  const verifyEnv = buildHermeticEnv();
  const validateEnv = buildHermeticEnv({
    MONITOR_DATA_DIR: join(tempWorktree, "data"),
    MONITOR_OUTPUT: join(tempWorktree, "data", "products.json")
  });
  const setupEnv = {
    ...validateEnv,
    T3_TARGET_WORKTREE: tempWorktree
  };

  execFileSync(process.execPath, [join(repoRoot, "scripts", "t3-worktree-setup.mjs")], {
    cwd: tempWorktree,
    env: setupEnv,
    stdio: auditChildStdio("inherit", "inherit")
  });

  const v2LatestPath = join(tempWorktree, "data", "v2", "latest.json");
  const v2Latest = JSON.parse(readFileSync(v2LatestPath, "utf8"));
  if (!v2Latest?.snapshotId || v2Latest?.fallback === "v1") {
    throw new Error(`Invalid v2 snapshot state in nightly audit: ${JSON.stringify(v2Latest)}`);
  }

  validateFxSnapshot(tempWorktree);

  if (mode.startsWith("short-circuit")) {
    execFileSync("npm", ["run", "monitor:validate"], {
      cwd: tempWorktree,
      env: validateEnv,
      stdio: auditChildStdio("inherit", "inherit")
    });
    if (mode === "short-circuit-data-only" && pinnedSha !== prevSha) {
      updateWatermarkLocked(targetRef, pinnedSha, { expectedPrev: prevSha });
    }
  } else {
    execFileSync("npm", ["run", "check"], {
      cwd: tempWorktree,
      env: verifyEnv,
      stdio: auditChildStdio("inherit", "inherit")
    });
    execFileSync("npm", ["test"], {
      cwd: tempWorktree,
      env: verifyEnv,
      stdio: auditChildStdio("inherit", "inherit")
    });
    execFileSync("npm", ["run", "monitor:validate"], {
      cwd: tempWorktree,
      env: validateEnv,
      stdio: auditChildStdio("inherit", "inherit")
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
      env: buildHermeticEnv(),
      stdio: auditChildStdio("ignore", "ignore")
    });
    rmSync(tempWorktree, { recursive: true, force: true });
    spawnSync("git", ["worktree", "prune"], {
      cwd: repoRoot,
      env: buildHermeticEnv(),
      stdio: auditChildStdio("ignore", "ignore")
    });
  }
}
