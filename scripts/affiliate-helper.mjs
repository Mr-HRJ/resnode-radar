import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { randomBytes, randomInt } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { threadId } from "node:worker_threads";
import { parse as parseHtml } from "node-html-parser";
import {
  AFFILIATE_PROFILES,
  EXTRA_TRUSTED_HOSTS,
  classifyProduct,
  isTrustedProviderUrl,
  providerBaseWeight,
  providers,
  safeUrl
} from "@resnode-radar/contracts";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const DEFAULT_RUNTIME_OVERRIDES_REL = "data/community/affiliate-overrides.json";
const DEFAULT_CATALOG_JS_REL = "packages/contracts/src/affiliates-catalog.js";
const DEFAULT_LOCAL_PROFILE_REL = ".local/affiliate-profile.json";
const LOCK_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function defaultRuntimeOverridesPath(projectRootDir = projectRoot, env = process.env) {
  if (env?.AFFILIATE_OVERRIDES_PATH && String(env.AFFILIATE_OVERRIDES_PATH).trim()) {
    return resolve(String(env.AFFILIATE_OVERRIDES_PATH).trim());
  }
  return join(projectRootDir, DEFAULT_RUNTIME_OVERRIDES_REL);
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

const inProcessFileLocks = new Map();
const ACTIVE_OWNED_TOKENS = new Set();
const ACTIVE_LIVENESS_GUARDS = new Map();
const ACTIVE_EXIT_CLEANUPS = new Map();
const LIVENESS_GUARD_PREFIX = ".lock-guard.";
const LIVENESS_GUARD_SUFFIX = ".sqlite";
let exitHookRegistered = false;

function isValidLivenessGuardPath(guardPath, expectedDir) {
  if (typeof guardPath !== "string" || !guardPath || !expectedDir) return false;
  const resolvedGuard = resolve(guardPath);
  const name = basename(resolvedGuard);
  return (
    dirname(resolvedGuard) === expectedDir &&
    name.startsWith(LIVENESS_GUARD_PREFIX) &&
    name.endsWith(LIVENESS_GUARD_SUFFIX)
  );
}

function cleanupLivenessGuardFiles(guardPath, expectedDir) {
  if (!isValidLivenessGuardPath(guardPath, expectedDir)) return;
  const resolvedGuard = resolve(guardPath);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    try {
      unlinkSync(`${resolvedGuard}${suffix}`);
    } catch {
      // already removed or absent
    }
  }
}

/**
 * Acquires a per-lock-holder SQLite `locking_mode = EXCLUSIVE` sentinel inside `guardDir`.
 * SQLite retains the OS/in-process EXCLUSIVE file lock for the entire lifetime of this
 * handle—even while the owning worker_thread is blocked synchronously in `Atomics.wait()`
 * or CPU work—and Node.js C++ environment teardown closes the handle immediately on normal
 * exit, `process.exit()`, uncaught error, or abrupt `worker.terminate()`.
 */
function openLivenessGuard(guardDir, token) {
  const nonce = randomBytes(8).toString("hex");
  const guardPath = join(
    guardDir,
    `${LIVENESS_GUARD_PREFIX}${process.pid}.${threadId}.${nonce}${LIVENESS_GUARD_SUFFIX}`
  );
  let guardDb = null;
  try {
    guardDb = new DatabaseSync(guardPath);
    guardDb.exec(`
      PRAGMA busy_timeout = 2000;
      PRAGMA journal_mode = MEMORY;
      PRAGMA locking_mode = EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS g (k INTEGER);
      INSERT INTO g VALUES (1);
    `);
    let closed = false;
    const guard = {
      path: guardPath,
      close({ unlink = false } = {}) {
        if (!closed) {
          closed = true;
          try {
            guardDb.close();
          } catch {
            // ignore close failure
          }
        }
        if (ACTIVE_LIVENESS_GUARDS.get(token) === guard) {
          ACTIVE_LIVENESS_GUARDS.delete(token);
        }
        if (unlink) {
          cleanupLivenessGuardFiles(guardPath, guardDir);
        }
      }
    };
    ACTIVE_LIVENESS_GUARDS.set(token, guard);
    return guard;
  } catch (err) {
    try {
      guardDb?.close();
    } catch {
      // ignore close failure
    }
    cleanupLivenessGuardFiles(guardPath, guardDir);
    throw err;
  }
}

/**
 * Synchronously probes whether the thread/process holding `guardPath` is alive.
 * Uses `{ readOnly: true }` so probing a removed sentinel never recreates a ghost file.
 * Returns `true` when locked/alive (or on non-ENOENT I/O errors), `false` when absent or
 * unlocked (dead), or `null` when `guardPath` is invalid/outside `expectedDir`.
 */
function isLivenessGuardAlive(guardPath, expectedDir) {
  if (!isValidLivenessGuardPath(guardPath, expectedDir)) return null;
  const resolvedGuard = resolve(guardPath);
  for (const activeGuard of ACTIVE_LIVENESS_GUARDS.values()) {
    if (activeGuard?.path === resolvedGuard) return true;
  }
  try {
    statSync(resolvedGuard);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    return true;
  }
  let probeDb = null;
  try {
    probeDb = new DatabaseSync(resolvedGuard, { readOnly: true });
    probeDb.exec("PRAGMA busy_timeout = 0;");
    probeDb.prepare("SELECT 1 FROM g LIMIT 1").get();
    return false;
  } catch (err) {
    const msg = String(err?.message || "");
    if (/locked|busy/i.test(msg)) {
      return true;
    }
    if (/no such table/i.test(msg)) {
      return false;
    }
    if (/unable to open|ENOENT|no such file/i.test(msg)) {
      try {
        statSync(resolvedGuard);
        return true;
      } catch (statErr) {
        return statErr?.code !== "ENOENT";
      }
    }
    return true;
  } finally {
    try {
      probeDb?.close();
    } catch {
      // ignore close failure
    }
  }
}

function isOrphanGuardPrunable(guardPath, expectedDir) {
  if (!isValidLivenessGuardPath(guardPath, expectedDir)) return false;
  const resolvedGuard = resolve(guardPath);
  for (const activeGuard of ACTIVE_LIVENESS_GUARDS.values()) {
    if (activeGuard?.path === resolvedGuard) return false;
  }
  let st;
  try {
    st = lstatSync(resolvedGuard);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  const pidMatch = basename(resolvedGuard).match(/^\.lock-guard\.(\d+)\.\d+\./);
  if (pidMatch) {
    const ownerPid = Number.parseInt(pidMatch[1], 10);
    if (Number.isInteger(ownerPid) && ownerPid > 0 && !isPidAlive(ownerPid)) {
      return true;
    }
  }
  if (st.size === 0 && Date.now() - st.mtimeMs < 2_000) {
    return false;
  }
  let probeDb = null;
  try {
    probeDb = new DatabaseSync(resolvedGuard, { readOnly: true });
    probeDb.exec("PRAGMA busy_timeout = 0;");
    const row = probeDb.prepare("SELECT 1 FROM g LIMIT 1").get();
    return Boolean(row);
  } catch {
    // Locked (alive), uninitialized (mid-create `no such table`), or transient I/O -> keep
    return false;
  } finally {
    try {
      probeDb?.close();
    } catch {
      // ignore close failure
    }
  }
}

function pruneOrphanLivenessGuards(guardDir, excludePath = null) {
  if (!guardDir) return;
  let entries;
  try {
    entries = readdirSync(guardDir);
  } catch {
    return;
  }
  const resolvedExclude = excludePath ? resolve(excludePath) : null;
  for (const name of entries) {
    if (!name.startsWith(LIVENESS_GUARD_PREFIX) || !name.endsWith(LIVENESS_GUARD_SUFFIX)) {
      continue;
    }
    const candidatePath = join(guardDir, name);
    if (resolvedExclude && resolve(candidatePath) === resolvedExclude) {
      continue;
    }
    if (isOrphanGuardPrunable(candidatePath, guardDir)) {
      cleanupLivenessGuardFiles(candidatePath, guardDir);
    }
  }
}

function runActiveExitCleanups() {
  exitHookRegistered = false;
  for (const [token, cleanup] of [...ACTIVE_EXIT_CLEANUPS.entries()]) {
    ACTIVE_EXIT_CLEANUPS.delete(token);
    try {
      cleanup();
    } catch {
      // Best-effort synchronous release during process exit
    }
  }
}

function registerLockExitCleanup(token, cleanupFn) {
  ACTIVE_EXIT_CLEANUPS.set(token, cleanupFn);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", runActiveExitCleanups);
  }
}

function unregisterLockExitCleanup(token) {
  ACTIVE_EXIT_CLEANUPS.delete(token);
  if (exitHookRegistered && ACTIVE_EXIT_CLEANUPS.size === 0) {
    exitHookRegistered = false;
    process.off("exit", runActiveExitCleanups);
  }
}

function canonicalLockPath(filePath) {
  const absPath = resolve(filePath);
  const dir = dirname(absPath);
  mkdirSync(dir, { recursive: true });
  let realDir = dir;
  try {
    realDir = realpathSync(dir);
  } catch {
    realDir = dir;
  }
  return join(realDir, basename(absPath));
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || "");
  const code = String(err?.errstr || err?.code || "");
  return /locked|busy/i.test(msg) || /busy|locked/i.test(code);
}

function openFileLockDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS file_locks (
        lock_key TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        token TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        liveness_guard TEXT
      );
    `);
    const cols = db.prepare("PRAGMA table_info(file_locks)").all();
    if (!cols.some((c) => c.name === "liveness_guard")) {
      try {
        db.exec("ALTER TABLE file_locks ADD COLUMN liveness_guard TEXT;");
      } catch (alterErr) {
        if (!/duplicate column name/i.test(String(alterErr?.message || ""))) {
          throw alterErr;
        }
      }
    }
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
    throw err;
  }
}

function isLockRowReclaimable(row, expectedDir) {
  if (!row) return true;
  if (row.token && ACTIVE_OWNED_TOKENS.has(row.token)) {
    return false;
  }
  const holderPid = Number(row.pid);
  if (!isPidAlive(holderPid)) return true;
  // Probe per-acquisition SQLite EXCLUSIVE liveness_guard for ANY live PID (catches terminated
  // worker_threads BOTH in the same PID AND in other live processes!).
  if (typeof row.liveness_guard === "string" && row.liveness_guard && expectedDir) {
    const guardAlive = isLivenessGuardAlive(row.liveness_guard, expectedDir);
    if (guardAlive !== null) {
      return !guardAlive;
    }
  }
  if (holderPid === process.pid) {
    const tidMatch = String(row.token || "").match(/^tid=(\d+):/);
    const isSameThread = tidMatch ? Number(tidMatch[1]) === threadId : true;
    if (isSameThread && !ACTIVE_OWNED_TOKENS.has(row.token)) {
      return true;
    }
  }
  return false;
}

function tryAcquireSqliteRow(db, lockKey, lockToken, expectedDir, ensureGuard) {
  const selectStmt = db.prepare(
    "SELECT pid, token, liveness_guard FROM file_locks WHERE lock_key = ?"
  );
  try {
    const peek = selectStmt.get(lockKey);
    if (peek && !isLockRowReclaimable(peek, expectedDir)) {
      return { acquired: false, reclaimedGuardPath: null };
    }
  } catch (err) {
    if (isSqliteBusyError(err)) return { acquired: false, reclaimedGuardPath: null };
    throw err;
  }

  const guard = ensureGuard();
  let inTx = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    inTx = true;
    const existing = selectStmt.get(lockKey);
    if (!existing) {
      db.prepare(
        "INSERT INTO file_locks (lock_key, pid, token, acquired_at, liveness_guard) VALUES (?, ?, ?, ?, ?)"
      ).run(lockKey, process.pid, lockToken, Date.now(), guard.path);
      db.exec("COMMIT");
      inTx = false;
      return { acquired: true, reclaimedGuardPath: null };
    }
    if (isLockRowReclaimable(existing, expectedDir)) {
      const reclaimedGuardPath =
        existing.liveness_guard && existing.liveness_guard !== guard.path
          ? existing.liveness_guard
          : null;
      db.prepare(
        "UPDATE file_locks SET pid = ?, token = ?, acquired_at = ?, liveness_guard = ? WHERE lock_key = ?"
      ).run(process.pid, lockToken, Date.now(), guard.path, lockKey);
      db.exec("COMMIT");
      inTx = false;
      return { acquired: true, reclaimedGuardPath };
    }
    db.exec("ROLLBACK");
    inTx = false;
    return { acquired: false, reclaimedGuardPath: null };
  } catch (err) {
    if (inTx) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
    }
    if (isSqliteBusyError(err)) {
      return { acquired: false, reclaimedGuardPath: null };
    }
    throw err;
  }
}

function releaseSqliteLockRow(db, lockKey, lockToken) {
  const deleteStmt = db.prepare("DELETE FROM file_locks WHERE lock_key = ? AND token = ?");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let inTx = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      inTx = true;
      deleteStmt.run(lockKey, lockToken);
      db.exec("COMMIT");
      inTx = false;
      return true;
    } catch (err) {
      if (inTx) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback failure
        }
      }
      if (!isSqliteBusyError(err) || attempt === 4) {
        throw err;
      }
    }
  }
  return false;
}

function parseLegacyLockOwner(raw) {
  const text = String(raw || "").trim();
  if (!text) return { hasValidPid: false, holderPid: NaN, token: "", livenessGuard: "" };
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (isPlainObject(parsed)) {
        const pid = Number(parsed.pid);
        const token = typeof parsed.token === "string" ? parsed.token : "";
        const livenessGuard =
          typeof parsed.livenessGuard === "string" ? parsed.livenessGuard : "";
        if (Number.isInteger(pid) && pid > 0) {
          return { hasValidPid: true, holderPid: pid, token, livenessGuard };
        }
        return { hasValidPid: false, holderPid: NaN, token, livenessGuard };
      }
    } catch {
      // Fall through to legacy plain-text parser
    }
  }
  const lines = text.split(/\r?\n/);
  const firstLine = (lines[0] || "").trim();
  const hasValidPid = /^\d+$/.test(firstLine);
  const holderPid = hasValidPid ? Number.parseInt(firstLine, 10) : NaN;
  const token = (lines[2] || "").trim();
  return { hasValidPid, holderPid, token, livenessGuard: "" };
}

// Interoperate safely with any external/legacy `<file>.lock` file ONLY while already holding
// the kernel-atomic SQLite lock row (zero `.reclaim` files, zero userland unlink race among SQLite writers).
// Fail closed on empty/unparseable `.lock` files (NEVER evict by age, preventing collision with a live
// legacy writer paused between openSync("wx") and writing its PID).
function reconcileLegacyLockFileUnderSqliteLock(legacyLockPath, expectedDir, myGuardPath = null) {
  let st;
  try {
    st = lstatSync(legacyLockPath);
  } catch (err) {
    if (err?.code === "ENOENT") return "clear";
    return "busy";
  }
  if (!st.isFile()) return "busy";
  try {
    const raw = readFileSync(legacyLockPath, "utf8");
    const { hasValidPid, holderPid, livenessGuard } = parseLegacyLockOwner(raw);
    if (!hasValidPid || holderPid <= 0) {
      // Never evict an unknown/initializing/empty legacy `.lock` file solely by age.
      return "busy";
    }
    if (isPidAlive(holderPid)) {
      // Live OS PID: ONLY reclaim if a valid livenessGuard explicitly proves the owning worker_thread terminated.
      const guardAlive =
        livenessGuard && expectedDir ? isLivenessGuardAlive(livenessGuard, expectedDir) : null;
      if (guardAlive !== false) {
        return "busy";
      }
    }
    const recheck = lstatSync(legacyLockPath);
    if (!recheck.isFile() || recheck.ino !== st.ino || recheck.dev !== st.dev) {
      return "busy";
    }
    unlinkSync(legacyLockPath);
    if (livenessGuard && livenessGuard !== myGuardPath && expectedDir) {
      cleanupLivenessGuardFiles(livenessGuard, expectedDir);
    }
    return "clear";
  } catch (err) {
    if (err?.code === "ENOENT") return "clear";
    return "busy";
  }
}

function tryAcquireLegacyLockFileUnderSqliteLock(
  legacyLockPath,
  lockToken,
  expectedDir,
  livenessGuardPath
) {
  const payload = Buffer.from(
    `${JSON.stringify({
      pid: process.pid,
      threadId,
      token: lockToken,
      acquiredAt: Date.now(),
      livenessGuard: livenessGuardPath || null
    })}\n`,
    "utf8"
  );
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd = null;
    let created = false;
    try {
      fd = openSync(legacyLockPath, "wx", 0o600);
      created = true;
      const st = fstatSync(fd);
      let written = 0;
      while (written < payload.length) {
        written += writeSync(fd, payload, written, payload.length - written);
      }
      closeSync(fd);
      fd = null;
      return { acquired: true, ino: st.ino, dev: st.dev, token: lockToken };
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close failure
        }
        fd = null;
      }
      if (created) {
        try {
          unlinkSync(legacyLockPath);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
      if (err?.code !== "EEXIST") {
        throw err;
      }
    }

    const legacyState = reconcileLegacyLockFileUnderSqliteLock(
      legacyLockPath,
      expectedDir,
      livenessGuardPath
    );
    if (legacyState !== "clear") {
      return { acquired: false };
    }
  }
  return { acquired: false };
}

function releaseLegacyLockFile(legacyLockPath, ownedLegacy) {
  if (!ownedLegacy) return;
  let st;
  try {
    st = lstatSync(legacyLockPath);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    return;
  }
  if (!st.isFile() || st.ino !== ownedLegacy.ino || st.dev !== ownedLegacy.dev) {
    return;
  }
  try {
    const raw = readFileSync(legacyLockPath, "utf8");
    const parsed = parseLegacyLockOwner(raw);
    if (parsed.token !== ownedLegacy.token || parsed.holderPid !== process.pid) {
      return;
    }
  } catch {
    return;
  }
  try {
    const recheck = lstatSync(legacyLockPath);
    if (recheck.isFile() && recheck.ino === ownedLegacy.ino && recheck.dev === ownedLegacy.dev) {
      unlinkSync(legacyLockPath);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }
}

function releaseInProcessSlot(key) {
  const state = inProcessFileLocks.get(key);
  if (!state) return;
  const next = state.waiters.shift();
  if (next) {
    state.active = true;
    next.grant();
  } else {
    state.active = false;
    inProcessFileLocks.delete(key);
  }
}

function acquireInProcessSlot(key, deadline) {
  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseInProcessSlot(key);
    };
  };

  let state = inProcessFileLocks.get(key);
  if (!state) {
    state = { active: true, waiters: [] };
    inProcessFileLocks.set(key, state);
    return Promise.resolve(makeRelease());
  }
  if (!state.active) {
    state.active = true;
    return Promise.resolve(makeRelease());
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return Promise.reject(new Error(`Timed out waiting for exclusive file lock on ${key}`));
  }
  return new Promise((resolveSlot, rejectSlot) => {
    const waiter = {
      timer: null,
      grant() {
        if (waiter.timer !== null) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        resolveSlot(makeRelease());
      }
    };
    waiter.timer = setTimeout(() => {
      waiter.timer = null;
      const cur = inProcessFileLocks.get(key);
      if (cur) {
        const idx = cur.waiters.indexOf(waiter);
        if (idx >= 0) cur.waiters.splice(idx, 1);
        if (!cur.active && cur.waiters.length === 0) {
          inProcessFileLocks.delete(key);
        }
      }
      rejectSlot(new Error(`Timed out waiting for exclusive file lock on ${key}`));
    }, remainingMs);
    waiter.timer.unref?.();
    state.waiters.push(waiter);
  });
}

export async function acquireFileLock(filePath, { timeoutMs = 10_000 } = {}) {
  const absPath = canonicalLockPath(filePath);
  const lockDir = dirname(absPath);
  const dbPath = `${absPath}.sqlite`;
  const legacyLockPath = `${absPath}.lock`;
  const deadline = Date.now() + timeoutMs;
  const releaseSlot = await acquireInProcessSlot(absPath, deadline);
  const lockToken = `tid=${threadId}:${randomBytes(12).toString("hex")}`;

  let db = null;
  let livenessGuard = null;
  const ensureGuard = () => {
    if (!livenessGuard) {
      livenessGuard = openLivenessGuard(lockDir, lockToken);
    }
    return livenessGuard;
  };

  try {
    while (true) {
      if (!db) {
        try {
          db = openFileLockDb(dbPath);
        } catch (err) {
          if (!isSqliteBusyError(err)) throw err;
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for exclusive file lock on ${absPath}`);
          }
          const waitMs = Math.min(15, Math.max(1, deadline - Date.now()));
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
      }

      const rowRes = tryAcquireSqliteRow(db, absPath, lockToken, lockDir, ensureGuard);
      if (rowRes.acquired) {
        ACTIVE_OWNED_TOKENS.add(lockToken);
        if (rowRes.reclaimedGuardPath) {
          cleanupLivenessGuardFiles(rowRes.reclaimedGuardPath, lockDir);
        }
        let ownedLegacy = null;
        let handoffSucceeded = false;
        try {
          const legacyRes = tryAcquireLegacyLockFileUnderSqliteLock(
            legacyLockPath,
            lockToken,
            lockDir,
            livenessGuard?.path || null
          );
          if (legacyRes.acquired) {
            ownedLegacy = legacyRes;
            const heldDb = db;
            const heldGuard = livenessGuard;
            livenessGuard = null;
            pruneOrphanLivenessGuards(lockDir, heldGuard?.path || null);
            let sqliteReleased = false;
            const releaseSqliteAndLegacy = () => {
              if (sqliteReleased) return;
              sqliteReleased = true;
              unregisterLockExitCleanup(lockToken);
              try {
                releaseLegacyLockFile(legacyLockPath, ownedLegacy);
              } finally {
                try {
                  releaseSqliteLockRow(heldDb, absPath, lockToken);
                } finally {
                  ACTIVE_OWNED_TOKENS.delete(lockToken);
                  try {
                    heldGuard?.close({ unlink: true });
                  } finally {
                    try {
                      heldDb.close();
                    } catch {
                      // ignore close failure
                    }
                    pruneOrphanLivenessGuards(lockDir);
                  }
                }
              }
            };
            registerLockExitCleanup(lockToken, releaseSqliteAndLegacy);
            handoffSucceeded = true;
            let outerReleased = false;
            return () => {
              if (outerReleased) return;
              outerReleased = true;
              try {
                releaseSqliteAndLegacy();
              } finally {
                releaseSlot();
              }
            };
          }
        } finally {
          if (!handoffSucceeded) {
            try {
              if (ownedLegacy) {
                releaseLegacyLockFile(legacyLockPath, ownedLegacy);
              }
            } catch {
              // ignore cleanup failure on rollback
            }
            try {
              releaseSqliteLockRow(db, absPath, lockToken);
            } finally {
              ACTIVE_OWNED_TOKENS.delete(lockToken);
              if (livenessGuard) {
                livenessGuard.close({ unlink: true });
                livenessGuard = null;
              }
            }
          }
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for exclusive file lock on ${absPath}`);
      }
      const waitMs = Math.min(15, Math.max(1, deadline - Date.now()));
      await new Promise((r) => setTimeout(r, waitMs));
    }
  } catch (err) {
    if (livenessGuard) {
      livenessGuard.close({ unlink: true });
      livenessGuard = null;
    }
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close failure
      }
    }
    releaseSlot();
    throw err;
  }
}

export function acquireFileLockSync(filePath, { timeoutMs = 10_000 } = {}) {
  const absPath = canonicalLockPath(filePath);
  const lockDir = dirname(absPath);
  const dbPath = `${absPath}.sqlite`;
  const legacyLockPath = `${absPath}.lock`;
  const deadline = Date.now() + timeoutMs;
  const lockToken = `tid=${threadId}:${randomBytes(12).toString("hex")}`;

  let db = null;
  let livenessGuard = null;
  const ensureGuard = () => {
    if (!livenessGuard) {
      livenessGuard = openLivenessGuard(lockDir, lockToken);
    }
    return livenessGuard;
  };

  try {
    while (true) {
      if (!db) {
        try {
          db = openFileLockDb(dbPath);
        } catch (err) {
          if (!isSqliteBusyError(err)) throw err;
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for exclusive file lock on ${absPath}`);
          }
          const waitMs = Math.min(15, Math.max(1, deadline - Date.now()));
          Atomics.wait(LOCK_WAIT_BUF, 0, 0, waitMs);
          continue;
        }
      }

      const rowRes = tryAcquireSqliteRow(db, absPath, lockToken, lockDir, ensureGuard);
      if (rowRes.acquired) {
        ACTIVE_OWNED_TOKENS.add(lockToken);
        if (rowRes.reclaimedGuardPath) {
          cleanupLivenessGuardFiles(rowRes.reclaimedGuardPath, lockDir);
        }
        let ownedLegacy = null;
        let handoffSucceeded = false;
        try {
          const legacyRes = tryAcquireLegacyLockFileUnderSqliteLock(
            legacyLockPath,
            lockToken,
            lockDir,
            livenessGuard?.path || null
          );
          if (legacyRes.acquired) {
            ownedLegacy = legacyRes;
            const heldDb = db;
            const heldGuard = livenessGuard;
            livenessGuard = null;
            pruneOrphanLivenessGuards(lockDir, heldGuard?.path || null);
            let released = false;
            const releaseLock = () => {
              if (released) return;
              released = true;
              unregisterLockExitCleanup(lockToken);
              try {
                releaseLegacyLockFile(legacyLockPath, ownedLegacy);
              } finally {
                try {
                  releaseSqliteLockRow(heldDb, absPath, lockToken);
                } finally {
                  ACTIVE_OWNED_TOKENS.delete(lockToken);
                  try {
                    heldGuard?.close({ unlink: true });
                  } finally {
                    try {
                      heldDb.close();
                    } catch {
                      // ignore close failure
                    }
                    pruneOrphanLivenessGuards(lockDir);
                  }
                }
              }
            };
            registerLockExitCleanup(lockToken, releaseLock);
            handoffSucceeded = true;
            return releaseLock;
          }
        } finally {
          if (!handoffSucceeded) {
            try {
              if (ownedLegacy) {
                releaseLegacyLockFile(legacyLockPath, ownedLegacy);
              }
            } catch {
              // ignore cleanup failure on rollback
            }
            try {
              releaseSqliteLockRow(db, absPath, lockToken);
            } finally {
              ACTIVE_OWNED_TOKENS.delete(lockToken);
              if (livenessGuard) {
                livenessGuard.close({ unlink: true });
                livenessGuard = null;
              }
            }
          }
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for exclusive file lock on ${absPath}`);
      }
      const waitMs = Math.min(15, Math.max(1, deadline - Date.now()));
      Atomics.wait(LOCK_WAIT_BUF, 0, 0, waitMs);
    }
  } catch (err) {
    if (livenessGuard) {
      livenessGuard.close({ unlink: true });
      livenessGuard = null;
    }
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close failure
      }
    }
    throw err;
  }
}

function withFileLockSync(filePath, fn, lockOptions = undefined) {
  const release = acquireFileLockSync(filePath, lockOptions);
  try {
    return fn();
  } finally {
    release();
  }
}

export async function withFileLock(filePath, fn, lockOptions = undefined) {
  const release = await acquireFileLock(filePath, lockOptions);
  try {
    return await fn();
  } finally {
    release();
  }
}

const withFileLockAsync = withFileLock;

function writeAtomicFile(filePath, content, mode = undefined) {
  const absPath = resolve(filePath);
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(
      tmpPath,
      content,
      mode !== undefined ? { encoding: "utf8", flag: "wx", mode } : { encoding: "utf8", flag: "wx" }
    );
    if (mode !== undefined) {
      chmodSync(tmpPath, mode);
    }
    renameSync(tmpPath, absPath);
    if (mode !== undefined) {
      chmodSync(absPath, mode);
    }
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function readStrictJsonFile(filePath, defaultFactory, label = "JSON file") {
  if (!filePath) return defaultFactory();
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return defaultFactory();
    }
    const errClass = typeof err?.code === "string" ? err.code : err?.name || "ReadError";
    throw new Error(`Failed to read ${label} at ${filePath} (${errClass})`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    // M14: NEVER include raw file content or V8 JSON.parse snippet in thrown errors (may contain vault credentials).
    const errClass = err?.name || "SyntaxError";
    throw new Error(`Corrupt ${label} at ${filePath} (${errClass})`);
  }
}

function validateVaultDocument(doc, vaultPath) {
  if (!isPlainObject(doc)) {
    throw new Error(`Invalid affiliate vault document at ${vaultPath} (ValidationError: root must be an object)`);
  }
  if (!isPlainObject(doc.providers)) {
    throw new Error(
      `Invalid affiliate vault document at ${vaultPath} (ValidationError: "providers" must be an object)`
    );
  }
  for (const val of Object.values(doc.providers)) {
    if (!isPlainObject(val)) {
      throw new Error(
        `Invalid affiliate vault document at ${vaultPath} (ValidationError: provider entry must be an object)`
      );
    }
  }
  return doc;
}

const ALLOWED_OVERRIDE_STRING_FIELDS = [
  "affId",
  "affParam",
  "affUrl",
  "promoCode",
  "promoLabel",
  "updatedAt"
];

// Matches packages/contracts/src/affiliates-catalog.js applyAffiliateParams (`/^[a-zA-Z0-9][a-zA-Z0-9._=-]{0,63}$/`)
// while also forbidding leading `-` so CLI flags can never be stored as an affiliate ID (and permitting Base64 `=` padding used by Blesta).
const VALID_AFF_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._=-]{0,63}$/;
const VALID_AFF_PARAM_RE = /^[a-z0-9_.-]{1,32}$/i;

function validateCatalogPatch(cleanId, patch = {}, sourceLabel = "affiliate catalog update") {
  if (
    !cleanId ||
    cleanId === "__proto__" ||
    cleanId === "constructor" ||
    cleanId === "prototype"
  ) {
    throw new Error(`Invalid providerId "${cleanId}" in ${sourceLabel}`);
  }
  for (const field of ["affId", "affParam", "affUrl", "promoCode", "promoLabel"]) {
    if (patch[field] !== undefined && typeof patch[field] !== "string") {
      throw new Error(
        `Invalid ${field} for "${cleanId}" in ${sourceLabel} (ValidationError: expected a string)`
      );
    }
  }
  const normalized = {};
  if (patch.affId !== undefined) {
    const trimmed = patch.affId.trim();
    if (trimmed && !VALID_AFF_ID_RE.test(trimmed)) {
      throw new Error(
        `Invalid affId "${trimmed}" for "${cleanId}" (must match ${VALID_AFF_ID_RE})`
      );
    }
    normalized.affId = trimmed;
  }
  if (patch.affParam !== undefined) {
    const cleanParam = patch.affParam.trim();
    if (!cleanParam || !VALID_AFF_PARAM_RE.test(cleanParam)) {
      throw new Error(`Invalid affParam "${cleanParam}" for "${cleanId}"`);
    }
    normalized.affParam = cleanParam;
  }
  if (patch.affUrl !== undefined) {
    const trimmedAffUrl = patch.affUrl.trim();
    if (trimmedAffUrl) {
      const cleanedUrl = safeUrl(trimmedAffUrl);
      if (!cleanedUrl) {
        throw new Error(`Invalid referral URL for "${cleanId}" in ${sourceLabel}`);
      }
      if (resolveKnownProvider(cleanId) && !isTrustedHttpsProviderUrl(cleanedUrl, cleanId)) {
        throw new Error(
          `Refusing to save untrusted referral URL "${sanitizeUrlForError(cleanedUrl)}" for "${cleanId}"`
        );
      }
      normalized.affUrl = cleanedUrl;
    } else {
      normalized.affUrl = "";
    }
  }
  if (patch.promoCode !== undefined) {
    normalized.promoCode = patch.promoCode.trim();
  }
  if (patch.promoLabel !== undefined) {
    normalized.promoLabel = patch.promoLabel.trim();
  }
  return normalized;
}

function applyAffiliateCatalogPatch(prevEntry, normalizedPatch, providerId = null) {
  const prev = isPlainObject(prevEntry) ? prevEntry : {};
  const catalogBase =
    providerId && isPlainObject(AFFILIATE_PROFILES?.[providerId])
      ? AFFILIATE_PROFILES[providerId]
      : {};
  const prevAffParam = String(prev.affParam || catalogBase.affParam || "aff").trim() || "aff";
  const prevAffId = String(prev.affId || catalogBase.affId || "").trim();
  const prevAffUrl = safeUrl(prev.affUrl || catalogBase.affUrl || "");

  const nextEntry = { ...prev };
  if (normalizedPatch.affParam !== undefined) nextEntry.affParam = normalizedPatch.affParam;
  if (normalizedPatch.affId !== undefined) nextEntry.affId = normalizedPatch.affId;
  if (normalizedPatch.affUrl !== undefined) nextEntry.affUrl = normalizedPatch.affUrl;
  if (normalizedPatch.promoCode !== undefined) nextEntry.promoCode = normalizedPatch.promoCode;
  if (normalizedPatch.promoLabel !== undefined) nextEntry.promoLabel = normalizedPatch.promoLabel;

  const nextAffParam = String(nextEntry.affParam || catalogBase.affParam || "aff").trim() || "aff";
  const nextAffId = String(nextEntry.affId || "").trim();
  const affIdentityChanged =
    (normalizedPatch.affId !== undefined && nextAffId !== prevAffId) ||
    (normalizedPatch.affParam !== undefined && nextAffParam !== prevAffParam);

  // When affUrl is set/cleared without an explicit affId, reconcile affId from the new URL
  // (mirroring runtime getAffiliateMeta, including provider-specific affParam / path patterns like vcd & recommend)
  // so bundled catalogs and live overrides never stay pinned to an old or empty affiliate ID.
  if (normalizedPatch.affUrl !== undefined && normalizedPatch.affId === undefined) {
    if (!normalizedPatch.affUrl) {
      nextEntry.affId = "";
    } else {
      let extractedId = "";
      let extractedParam = null;
      try {
        const parsedNew = new URL(normalizedPatch.affUrl);
        const preferredParams =
          normalizedPatch.affParam !== undefined
            ? [nextAffParam]
            : Array.from(
                new Set([
                  nextAffParam,
                  prevAffParam,
                  String(catalogBase.affParam || "").trim(),
                  "aff",
                  "affid",
                  "ref",
                  "vcd",
                  "recommend",
                  "code",
                  "id",
                  "partner",
                  "a",
                  "via"
                ])
              );
        for (const candidateParam of preferredParams) {
          if (!candidateParam) continue;
          const qp = parsedNew.searchParams.get(candidateParam);
          if (qp !== null && qp.trim() !== "") {
            extractedId = qp.trim();
            extractedParam = candidateParam;
            break;
          }
        }
        if (!extractedId && prevAffId && prevAffUrl) {
          const parsedPrev = new URL(prevAffUrl);
          const suffix = `/${prevAffId}`;
          if (parsedPrev.pathname.endsWith(suffix)) {
            const prefix = parsedPrev.pathname.slice(0, -prevAffId.length);
            if (parsedNew.pathname.startsWith(prefix)) {
              const rest = parsedNew.pathname.slice(prefix.length).replace(/\/+$/, "");
              if (rest && !rest.includes("/")) {
                extractedId = decodeURIComponent(rest).trim();
                extractedParam = prevAffParam;
              }
            }
          }
        }
      } catch {
        extractedId = "";
      }
      if (extractedId && !VALID_AFF_ID_RE.test(extractedId)) {
        throw new Error(
          `Invalid affId "${extractedId}" extracted from affUrl (must match ${VALID_AFF_ID_RE})`
        );
      }
      nextEntry.affId = extractedId;
      if (normalizedPatch.affParam === undefined && extractedParam) {
        nextEntry.affParam = extractedParam;
      }
    }
  } else if (normalizedPatch.affUrl === undefined && affIdentityChanged && prevAffUrl) {
    // When affId or affParam changes without an explicit affUrl, reconcile prevAffUrl so redirects never stay pinned to the old affiliate.
    if (!nextAffId) {
      nextEntry.affUrl = "";
    } else {
      let reconciled = "";
      try {
        const rebuilt = new URL(prevAffUrl);
        if (rebuilt.searchParams.has(prevAffParam) || rebuilt.searchParams.has(nextAffParam)) {
          if (prevAffParam !== nextAffParam) rebuilt.searchParams.delete(prevAffParam);
          rebuilt.searchParams.set(nextAffParam, nextAffId);
          reconciled = rebuilt.href;
        } else if (prevAffId && rebuilt.pathname.endsWith(`/${prevAffId}`)) {
          rebuilt.pathname = `${rebuilt.pathname.slice(0, -prevAffId.length)}${encodeURIComponent(nextAffId)}`;
          reconciled = rebuilt.href;
        }
      } catch {
        reconciled = "";
      }
      nextEntry.affUrl = reconciled;
    }
  }
  return nextEntry;
}

function validateOverrideDocument(doc, filePath) {
  if (!isPlainObject(doc)) {
    throw new Error(
      `Invalid affiliate overrides JSON at ${filePath} (ValidationError: root must be an object)`
    );
  }
  for (const [providerId, val] of Object.entries(doc)) {
    const cleanId = String(providerId || "").trim();
    if (
      !cleanId ||
      cleanId === "__proto__" ||
      cleanId === "constructor" ||
      cleanId === "prototype"
    ) {
      throw new Error(
        `Invalid affiliate overrides JSON at ${filePath} (ValidationError: invalid provider key)`
      );
    }
    if (!isPlainObject(val)) {
      throw new Error(
        `Invalid affiliate overrides JSON at ${filePath} (ValidationError: provider entry for "${cleanId}" must be an object)`
      );
    }
    for (const field of ALLOWED_OVERRIDE_STRING_FIELDS) {
      if (Object.hasOwn(val, field) && val[field] !== undefined && typeof val[field] !== "string") {
        throw new Error(
          `Invalid affiliate overrides JSON at ${filePath} (ValidationError: "${cleanId}.${field}" must be a string)`
        );
      }
    }
  }
  return doc;
}

let cachedCuratedSourceOrigins = null;

function getCuratedSourceOriginsByProvider() {
  if (cachedCuratedSourceOrigins) return cachedCuratedSourceOrigins;
  const map = new Map();
  try {
    const sourcesPath = join(projectRoot, "apps/collector/config/sources.json");
    if (existsSync(sourcesPath)) {
      const parsed = JSON.parse(readFileSync(sourcesPath, "utf8"));
      if (Array.isArray(parsed)) {
        for (const src of parsed) {
          const pid = String(src?.providerId || "").trim();
          const cleaned = safeUrl(src?.url || "");
          if (!pid || !cleaned) continue;
          try {
            const u = new URL(cleaned);
            if (u.protocol === "https:" && !u.username && !u.password) {
              if (!map.has(pid)) map.set(pid, new Set());
              map.get(pid).add(u.origin);
            }
          } catch {
            // ignore invalid source url
          }
        }
      }
    }
  } catch {
    // ignore if static sources.json is unavailable
  }
  cachedCuratedSourceOrigins = map;
  return map;
}

function resolveKnownProvider(providerOrId) {
  if (!providerOrId) return null;
  if (typeof providerOrId === "string") {
    return providers.find((p) => p.id === providerOrId.trim()) || null;
  }
  if (typeof providerOrId === "object") {
    if (providerOrId.id) {
      return providers.find((p) => p.id === providerOrId.id) || providerOrId;
    }
    return providerOrId;
  }
  return null;
}

export function getAllowedRegistrationOrigins(providerOrId) {
  const prov = resolveKnownProvider(providerOrId);
  if (!prov) return new Set();
  const allowed = new Set();

  const addExactHttpsOrigin = (rawUrl, requireTrusted = false) => {
    const cleaned = safeUrl(rawUrl);
    if (!cleaned) return;
    let parsed;
    try {
      parsed = new URL(cleaned);
    } catch {
      return;
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return;
    if (requireTrusted && !isTrustedProviderUrl(parsed.href, prov)) return;
    allowed.add(parsed.origin);
  };

  addExactHttpsOrigin(prov.website, false);

  const profile = prov.id ? AFFILIATE_PROFILES?.[prov.id] : null;
  if (profile) {
    addExactHttpsOrigin(profile.registerUrl, true);
    addExactHttpsOrigin(profile.affiliatePortalUrl, true);
    addExactHttpsOrigin(profile.affUrl, true);
  }

  for (const host of (prov.id && EXTRA_TRUSTED_HOSTS?.[prov.id]) || []) {
    const cleanHost = String(host || "").trim().toLowerCase().replace(/\.$/, "");
    if (!cleanHost || /[/:@?#\s]/.test(cleanHost)) continue;
    addExactHttpsOrigin(`https://${cleanHost}/`, true);
  }

  if (prov.id) {
    const curatedOrigins = getCuratedSourceOriginsByProvider().get(prov.id);
    if (curatedOrigins) {
      for (const origin of curatedOrigins) {
        addExactHttpsOrigin(`${origin}/`, true);
      }
    }
  }

  return allowed;
}

export function isTrustedHttpsProviderUrl(rawUrl, providerOrId, { expectedUrl = null } = {}) {
  const cleaned = safeUrl(rawUrl);
  if (!cleaned) return false;
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return false;
  }
  const allowedOrigins = getAllowedRegistrationOrigins(providerOrId);
  if (!allowedOrigins.has(parsed.origin)) {
    return false;
  }
  if (expectedUrl !== null && expectedUrl !== undefined && String(expectedUrl).trim() !== "") {
    const expectedCleaned = safeUrl(expectedUrl);
    if (!expectedCleaned) return false;
    let expectedParsed;
    try {
      expectedParsed = new URL(expectedCleaned);
    } catch {
      return false;
    }
    if (
      expectedParsed.protocol !== "https:" ||
      expectedParsed.username ||
      expectedParsed.password ||
      !allowedOrigins.has(expectedParsed.origin) ||
      parsed.origin !== expectedParsed.origin
    ) {
      return false;
    }
  }
  return true;
}

export function sanitizeUrlForError(rawUrl) {
  const text = String(rawUrl ?? "").trim();
  if (!text) return "[redacted-url]";
  try {
    const parsed = new URL(text);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return `${parsed.protocol}//[redacted]`;
  } catch {
    return "[redacted-url]";
  }
}

export function assertTrustedRegistrationUrl(
  rawUrl,
  providerOrId,
  stage = "navigation",
  { expectedUrl = null } = {}
) {
  if (!isTrustedHttpsProviderUrl(rawUrl, providerOrId, { expectedUrl })) {
    const label = typeof providerOrId === "object" ? providerOrId?.id : providerOrId;
    const safeDisplayUrl = sanitizeUrlForError(rawUrl);
    const expectedHint = expectedUrl
      ? ` (expected exact origin of "${sanitizeUrlForError(expectedUrl)}")`
      : "";
    throw new Error(
      `Refusing credential operation at ${stage}: URL "${safeDisplayUrl}" is not an exact provider-approved HTTPS origin for "${label || "unknown"}"${expectedHint}`
    );
  }
  return safeUrl(rawUrl);
}

export function redactContactEmail(email) {
  const raw = String(email || "").trim();
  const at = raw.lastIndexOf("@");
  if (at <= 0 || at === raw.length - 1) return "[unconfigured]";
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  const visible = local.length <= 2 ? local[0] : `${local.slice(0, 2)}`;
  return `${visible}***@${domain}`;
}

export function redactPhone(phone) {
  const digits = String(phone || "").replace(/\s+/g, "");
  if (!digits) return "[blank]";
  if (digits.length <= 4) return "****";
  return `***${digits.slice(-4)}`;
}

export function generatePlusEmail(baseEmail = "", providerId = "") {
  const rawEmail = String(baseEmail || "").trim();
  const atIndex = rawEmail.lastIndexOf("@");
  if (atIndex <= 0 || atIndex === rawEmail.length - 1) {
    throw new Error("Invalid base email: pass --email, set AFFILIATE_CONTACT_EMAIL, or configure .local/affiliate-profile.json");
  }
  const localRaw = rawEmail.slice(0, atIndex).split("+")[0];
  const domain = rawEmail.slice(atIndex + 1);
  const cleanTag = String(providerId || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "");
  if (!cleanTag) {
    return `${localRaw}@${domain}`;
  }
  return `${localRaw}+${cleanTag}@${domain}`;
}

export function generateVaultPassword(length = 20) {
  const targetLen = Math.max(16, Number.isInteger(length) ? length : 20);
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^&*-_=+";
  const all = upper + lower + digits + symbols;

  const chars = [
    upper[randomInt(upper.length)],
    lower[randomInt(lower.length)],
    digits[randomInt(digits.length)],
    symbols[randomInt(symbols.length)]
  ];

  while (chars.length < targetLen) {
    chars.push(all[randomInt(all.length)]);
  }

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

const IGNORED_REFERRAL_HOST_RE =
  /(?:doubleclick\.net|googleads|googlesyndication|googletagmanager|google-analytics|facebook\.com|cloudflare\.com|gravatar\.com|w3\.org|schema\.org)/i;
const REFERRAL_CONTROL_HINT_RE = /\b(?:aff|affid|aff_id|ref|referral|invite|share|partner|promo|link|url)\b/i;
const AFFILIATE_PARAM_ORDER = ["aff", "affid", "aff_id", "vcd", "ref"];
const REF_NOISE_VALUES = new Set([
  "http",
  "https",
  "www",
  "none",
  "null",
  "undefined",
  "login",
  "register",
  "signup",
  "dashboard",
  "affiliates",
  "home"
]);
const TWO_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "com.cn",
  "net.cn",
  "org.cn",
  "com.hk",
  "com.tw",
  "com.sg",
  "co.jp",
  "co.kr",
  "com.vn",
  "com.my"
]);

function registrableSiteKey(hostname) {
  const clean = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 2) return clean;
  const lastTwo = parts.slice(-2).join(".");
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

function isSameSiteHostname(hostA, hostB) {
  const a = String(hostA || "").trim().toLowerCase();
  const b = String(hostB || "").trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.endsWith(`.${b}`) || b.endsWith(`.${a}`)) return true;
  return registrableSiteKey(a) === registrableSiteKey(b);
}

function isDashboardPathWithoutReferralEndpoint(pathname) {
  const p = String(pathname || "").toLowerCase();
  return /\/(?:affiliates\.php|account\/affiliate|clientarea\.php|dashboard)\/?$/i.test(p);
}

function parseReferralCandidateUrl(rawCandidate, { pageUrlObj = null, provider = null, priority = 3 } = {}) {
  const trimmed = String(rawCandidate || "")
    .replaceAll("&amp;", "&")
    .replaceAll("&#38;", "&")
    .trim()
    .replace(/[),.;]+$/, "");
  if (!trimmed) return null;

  let resolved = null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      resolved = new URL(trimmed);
    } catch {
      return null;
    }
  } else if (pageUrlObj && (trimmed.startsWith("/") || trimmed.startsWith("?") || trimmed.startsWith("./") || /^[a-z0-9._-]+\.(?:php|html)\?/i.test(trimmed))) {
    try {
      resolved = new URL(trimmed, pageUrlObj);
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (!["http:", "https:"].includes(resolved.protocol) || resolved.username || resolved.password) {
    return null;
  }
  if (IGNORED_REFERRAL_HOST_RE.test(resolved.hostname)) {
    return null;
  }

  // M7: Enforce exact provider-approved HTTPS origin INCLUDING port (or matching page origin/site when provider is omitted)
  if (provider) {
    if (!isTrustedHttpsProviderUrl(resolved.href, provider)) {
      return null;
    }
  } else if (pageUrlObj) {
    if (
      !isSameSiteHostname(resolved.hostname, pageUrlObj.hostname) ||
      (resolved.port !== pageUrlObj.port && resolved.port !== "")
    ) {
      return null;
    }
  }

  let matchedParam = "";
  let matchedId = "";
  for (const targetKey of AFFILIATE_PARAM_ORDER) {
    for (const [actualKey, actualVal] of resolved.searchParams.entries()) {
      if (actualKey.toLowerCase() === targetKey) {
        const cleanVal = String(actualVal || "").trim();
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(cleanVal)) continue;
        if (targetKey === "ref" && REF_NOISE_VALUES.has(cleanVal.toLowerCase())) continue;
        matchedParam = actualKey;
        matchedId = cleanVal;
        break;
      }
    }
    if (matchedParam) break;
  }

  if (!matchedParam || !matchedId) return null;

  // Never emit a private dashboard URL (like /affiliates.php or /account/affiliate) as the landing affUrl;
  // if a relative ?aff=... was resolved onto the dashboard page itself, normalize to root/empty instead.
  let finalAffUrl = resolved.href;
  if (
    isDashboardPathWithoutReferralEndpoint(resolved.pathname) &&
    !trimmed.startsWith("http://") &&
    !trimmed.startsWith("https://")
  ) {
    finalAffUrl = "";
  }

  return {
    affParam: matchedParam,
    affId: matchedId,
    affUrl: finalAffUrl,
    priority,
    isHttps: resolved.protocol === "https:",
    isExplicitAffParam: matchedParam.toLowerCase() !== "ref",
    isNumeric: /^\d+$/.test(matchedId)
  };
}

export function extractAffiliateIdFromHtml(htmlOrText = "", pageUrl = "", { provider = null } = {}) {
  const rawHtml = String(htmlOrText || "");
  const cleanPageUrl = safeUrl(pageUrl);
  let pageUrlObj = null;
  if (cleanPageUrl) {
    try {
      pageUrlObj = new URL(cleanPageUrl);
    } catch {
      pageUrlObj = null;
    }
  }

  const rawCandidates = [];
  const pushCandidate = (value, priority) => {
    const parsed = parseReferralCandidateUrl(value, { pageUrlObj, provider, priority });
    if (parsed) rawCandidates.push(parsed);
  };

  // 1. Parse DOM referral controls FIRST (<input>, <textarea>, clipboard attrs, <a>)
  try {
    const root = parseHtml(rawHtml);

    for (const el of root.querySelectorAll("input, textarea")) {
      const val =
        el.tagName === "TEXTAREA"
          ? el.textContent || el.getAttribute("value") || ""
          : el.getAttribute("value") || "";
      if (!val || !/[?=]/.test(val)) continue;
      const attrsMeta = [
        el.getAttribute("id"),
        el.getAttribute("name"),
        el.getAttribute("class"),
        el.getAttribute("placeholder"),
        el.getAttribute("aria-label")
      ]
        .filter(Boolean)
        .join(" ");
      const isReadonly = el.hasAttribute("readonly");
      const hinted = isReadonly || REFERRAL_CONTROL_HINT_RE.test(attrsMeta);
      pushCandidate(val, hinted ? 1 : 2);
    }

    for (const el of root.querySelectorAll(
      "[data-clipboard-text], [data-copy], [data-referral], [data-aff-url], [data-url]"
    )) {
      for (const attr of ["data-clipboard-text", "data-copy", "data-referral", "data-aff-url", "data-url"]) {
        const val = el.getAttribute(attr);
        if (val) pushCandidate(val, 1);
      }
    }

    for (const el of root.querySelectorAll("a[href]")) {
      const href = el.getAttribute("href");
      if (!href) continue;
      const label = `${el.textContent || ""} ${el.getAttribute("class") || ""} ${el.getAttribute("id") || ""}`;
      const hinted = REFERRAL_CONTROL_HINT_RE.test(label);
      pushCandidate(href, hinted ? 2 : 3);
    }
  } catch {
    // Fallback to text scanning below if HTML parser fails
  }

  // 2. Scan plain text / inline full http(s) URLs (lower priority than explicit DOM referral controls)
  const decodedText = rawHtml.replaceAll("&amp;", "&").replaceAll("&#38;", "&");
  const fullUrlRegex = /https?:\/\/[^\s"'<>\\]+?\?(?:[^\s"'<>\\]*?&)?(?:aff|affid|aff_id|vcd|ref)=[A-Za-z0-9._-]{1,64}[^\s"'<>\\]*/gi;
  let match;
  while ((match = fullUrlRegex.exec(decodedText)) !== null) {
    pushCandidate(match[0], 4);
  }

  // 3. Also inspect pageUrl itself ONLY if it directly contains a referral parameter
  if (cleanPageUrl) {
    pushCandidate(cleanPageUrl, 5);
  }

  if (rawCandidates.length > 0) {
    // Deduplicate by (affParam lowercase, affId), keeping best priority + HTTPS + non-empty affUrl
    const dedupMap = new Map();
    const compareCandidate = (a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.isHttps !== b.isHttps) return a.isHttps ? -1 : 1;
      if (a.isExplicitAffParam !== b.isExplicitAffParam) return a.isExplicitAffParam ? -1 : 1;
      if (Boolean(a.affUrl) !== Boolean(b.affUrl)) return a.affUrl ? -1 : 1;
      if (a.isNumeric !== b.isNumeric) return a.isNumeric ? -1 : 1;
      return a.affUrl.localeCompare(b.affUrl);
    };

    for (const cand of rawCandidates) {
      const key = `${cand.affParam.toLowerCase()}=${cand.affId}`;
      const prev = dedupMap.get(key);
      if (!prev || compareCandidate(cand, prev) < 0) {
        dedupMap.set(key, cand);
      }
    }

    const sorted = [...dedupMap.values()].sort(compareCandidate);
    const bestPriority = sorted[0].priority;
    const topTierCandidates = sorted.filter((c) => c.priority === bestPriority);
    const chosen = sorted[0];

    return {
      found: true,
      affId: chosen.affId,
      affParam: chosen.affParam,
      affUrl: chosen.affUrl,
      ambiguous: topTierCandidates.length > 1,
      candidates: sorted.map(({ affParam, affId, affUrl, priority }) => ({
        affParam,
        affId,
        affUrl,
        priority
      }))
    };
  }

  // 4. Relative query/assignment fallback when no full/resolvable URL matched:
  //    NEVER accept a rejected third-party URL or save bare dashboard pageUrl!
  const relHrefRe =
    /(?:href|value)\s*=\s*["']([^"']*?[?&](aff|affid|aff_id|vcd|ref)=([A-Za-z0-9._-]{1,64})[^"']*)["']/gi;
  for (const relHrefMatch of decodedText.matchAll(relHrefRe)) {
    const rawAttr = String(relHrefMatch[1] || "").trim();
    const actualParam = relHrefMatch[2];
    const affId = relHrefMatch[3];
    if (actualParam.toLowerCase() === "ref" && REF_NOISE_VALUES.has(affId.toLowerCase())) {
      continue;
    }

    const isExplicitUrl =
      /^https?:\/\//i.test(rawAttr) ||
      /^\/\//.test(rawAttr) ||
      /^[a-z][a-z0-9+.-]*:/i.test(rawAttr);

    if (isExplicitUrl) {
      // M7: Explicit/third-party URL MUST pass origin & provider trust checks; NEVER fall through on rejection!
      const normalizedAttr = rawAttr.startsWith("//")
        ? `${pageUrlObj ? pageUrlObj.protocol : "https:"}${rawAttr}`
        : rawAttr;
      const parsed = parseReferralCandidateUrl(normalizedAttr, {
        pageUrlObj,
        provider,
        priority: 4
      });
      if (!parsed) {
        continue;
      }
      return {
        found: true,
        affId: parsed.affId,
        affParam: parsed.affParam,
        affUrl: parsed.affUrl,
        ambiguous: false,
        candidates: [
          { affParam: parsed.affParam, affId: parsed.affId, affUrl: parsed.affUrl, priority: 4 }
        ]
      };
    }

    if (pageUrlObj) {
      // M7: Relative link on a page MUST pass parseReferralCandidateUrl (including provider check on pageUrlObj).
      const parsed = parseReferralCandidateUrl(rawAttr, { pageUrlObj, provider, priority: 4 });
      if (!parsed) {
        continue;
      }
      return {
        found: true,
        affId: parsed.affId,
        affParam: parsed.affParam,
        affUrl: parsed.affUrl,
        ambiguous: false,
        candidates: [
          { affParam: parsed.affParam, affId: parsed.affId, affUrl: parsed.affUrl, priority: 4 }
        ]
      };
    }

    return {
      found: true,
      affId,
      affParam: actualParam,
      affUrl: "",
      ambiguous: false,
      candidates: [{ affParam: actualParam, affId, affUrl: "", priority: 4 }]
    };
  }

  // 5. Plain-text key/value fallback (only when current page itself is exact trusted HTTPS origin;
  //    strip ALL HTML tags/attributes AND ALL URLs/query strings/encoded params before matching!)
  const pageOriginTrusted =
    !provider || !pageUrlObj || isTrustedHttpsProviderUrl(pageUrlObj.href, provider);
  if (pageOriginTrusted) {
    let visibleText = "";
    try {
      const textRoot = parseHtml(rawHtml);
      // M7: Strip entire <a href="...">...</a> elements so untrusted/search/bad-port anchor text
      // NEVER leaks into plain-text key/value fallback (trusted hrefs were already extracted above).
      for (const noisy of textRoot.querySelectorAll("script, style, noscript, template, a[href]")) {
        noisy.remove();
      }
      visibleText = String(textRoot.textContent || "");
    } catch {
      visibleText = rawHtml
        .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<a\b[^>]*\bhref\b[^>]*>[\s\S]*?<\/a>/gi, " ")
        .replace(/<[^>]*>/g, " ");
    }
    const nonUrlText = visibleText
      .replace(/(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>\\]+/gi, " ")
      .replace(/[a-z][a-z0-9+.-]*:[^\s"'<>\\]*[?&%][^\s"'<>\\]*/gi, " ")
      .replace(/(?:^|[\s([{"'])(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+)?\/[^\s"'<>\\]+/gi, " ")
      .replace(/(?:^|[\s([{"'])\?[^\s"'<>\\]+/gi, " ")
      .replace(/[A-Za-z0-9._-]+\?[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g, " ");
    const kvMatch = nonUrlText.match(
      /(?<![?&=/%A-Za-z0-9._-])\b(aff|affid|aff_id)\s*[:=]\s*["']?(\d{1,16})["']?(?![A-Za-z0-9._-])/i
    );
    if (kvMatch) {
      return {
        found: true,
        affId: kvMatch[2],
        affParam: kvMatch[1],
        affUrl: "",
        ambiguous: false,
        candidates: [{ affParam: kvMatch[1], affId: kvMatch[2], affUrl: "", priority: 5 }]
      };
    }
  }

  return {
    found: false,
    affId: "",
    affParam: "",
    affUrl: "",
    ambiguous: false,
    candidates: []
  };
}

function extractWhmcsBasePrefix(urlObj) {
  const path = urlObj.pathname || "/";
  const prefixMatch = path.match(
    /^(\/(?:billing|client|clients|portal|my|shop|whmcs|account))(?=\/(?:cart\.php|index\.php|store|register\.php|affiliates\.php|$))/i
  );
  return prefixMatch ? `${urlObj.origin}${prefixMatch[1]}` : urlObj.origin;
}

export function inferBillingPanelAndUrls(provider, sampleRecords = [], profileOverride = {}) {
  const website = safeUrl(provider?.website || "");
  const urls = sampleRecords
    .map((r) => safeUrl(typeof r === "string" ? r : r?.url || r?.orderUrl || r?.sourceUrl || ""))
    .filter((u) => u && isTrustedHttpsProviderUrl(u, provider));
  const adapters = new Set(
    sampleRecords
      .map((r) => (typeof r === "object" && r?.adapter ? String(r.adapter) : ""))
      .filter(Boolean)
  );

  let panelType = "";
  let billingBase = "";

  if (
    profileOverride?.panelType &&
    ["whmcs", "hostbill", "zjmf", "custom"].includes(profileOverride.panelType)
  ) {
    panelType = profileOverride.panelType;
  }

  for (const u of urls) {
    let parsed;
    try {
      parsed = new URL(u);
    } catch {
      continue;
    }
    const fullLower = u.toLowerCase();
    const pathLower = parsed.pathname.toLowerCase();
    const searchLower = parsed.search.toLowerCase();

    if (
      searchLower.includes("cmd=cart") ||
      searchLower.includes("cmd=signup") ||
      searchLower.includes("cmd=affiliates") ||
      searchLower.startsWith("?/cart") ||
      fullLower.includes("index.php?/cart")
    ) {
      if (!panelType) panelType = "hostbill";
      if (!billingBase) billingBase = parsed.origin;
      break;
    }

    if (
      adapters.has("zlidc_product_wrap") ||
      (pathLower === "/cart" &&
        (searchLower.includes("action=configureproduct") || searchLower.includes("fid=")))
    ) {
      if (!panelType) panelType = "zjmf";
      if (!billingBase) billingBase = parsed.origin;
      break;
    }

    if (
      adapters.has("whmcs_group") ||
      adapters.has("whmcs_pid_watch") ||
      adapters.has("lagom_product_list") ||
      pathLower.endsWith("/cart.php") ||
      pathLower.endsWith("/register.php") ||
      pathLower.endsWith("/affiliates.php") ||
      searchLower.includes("rp=/store") ||
      searchLower.includes("rp=%2fstore") ||
      pathLower.includes("/index.php/store/") ||
      /\/store\/[a-z0-9_-]+/i.test(pathLower)
    ) {
      if (!panelType) panelType = "whmcs";
      if (!billingBase) billingBase = extractWhmcsBasePrefix(parsed);
    }
  }

  if (!billingBase) {
    const candidate = urls[0] || website;
    if (candidate) {
      try {
        const parsed = new URL(candidate);
        billingBase = panelType === "whmcs" ? extractWhmcsBasePrefix(parsed) : parsed.origin;
      } catch {
        billingBase = "";
      }
    }
  }

  if (!panelType) {
    panelType = "custom";
  }

  let defaultAffParam = "aff";
  let defaultRegisterUrl = website;
  let defaultPortalUrl = website;

  if (billingBase) {
    if (panelType === "whmcs") {
      defaultAffParam = "aff";
      defaultRegisterUrl = `${billingBase}/register.php`;
      defaultPortalUrl = `${billingBase}/affiliates.php`;
    } else if (panelType === "hostbill") {
      defaultAffParam = "affid";
      defaultRegisterUrl = `${billingBase}/?cmd=signup`;
      defaultPortalUrl = `${billingBase}/?cmd=affiliates`;
    } else if (panelType === "zjmf") {
      defaultAffParam = "aff";
      defaultRegisterUrl = `${billingBase}/register`;
      defaultPortalUrl = `${billingBase}/affiliates`;
    } else {
      defaultAffParam = "aff";
      defaultRegisterUrl = `${billingBase}/register`;
      defaultPortalUrl = `${billingBase}/affiliates`;
    }
  }

  const overrideRegister = isTrustedHttpsProviderUrl(profileOverride?.registerUrl, provider)
    ? safeUrl(profileOverride.registerUrl)
    : "";
  const overridePortal = isTrustedHttpsProviderUrl(profileOverride?.affiliatePortalUrl, provider)
    ? safeUrl(profileOverride.affiliatePortalUrl)
    : "";

  const registerUrl = overrideRegister || defaultRegisterUrl;
  const affiliatePortalUrl = overridePortal || defaultPortalUrl;
  const affParam = String(profileOverride?.affParam || defaultAffParam).trim() || defaultAffParam;

  return {
    panelType,
    affParam,
    registerUrl,
    affiliatePortalUrl
  };
}

export function loadMergedAffiliateOverrides({
  projectRootDir = projectRoot,
  overridesPath = null
} = {}) {
  const legacyPath = join(projectRootDir, ".local/affiliate-overrides.json");
  const runtimePath = overridesPath
    ? resolve(overridesPath)
    : defaultRuntimeOverridesPath(projectRootDir);

  const legacyDoc = validateOverrideDocument(
    readStrictJsonFile(legacyPath, () => ({}), "legacy affiliate overrides"),
    legacyPath
  );
  const runtimeDoc =
    runtimePath === legacyPath
      ? {}
      : validateOverrideDocument(
          readStrictJsonFile(runtimePath, () => ({}), "runtime affiliate overrides"),
          runtimePath
        );

  const merged = { ...legacyDoc };
  for (const [key, val] of Object.entries(runtimeDoc)) {
    merged[key] = merged[key] ? { ...merged[key], ...val } : { ...val };
  }
  return merged;
}

export function buildAffiliateTargets({
  providersList = providers,
  affiliateProfiles = AFFILIATE_PROFILES,
  affiliateOverrides = null,
  overridesPath = null,
  sources = null,
  productsPayload = null,
  projectRootDir = projectRoot
} = {}) {
  const resolvedSources =
    sources ??
    readStrictJsonFile(
      join(projectRootDir, "apps/collector/config/sources.json"),
      () => [],
      "collector sources"
    );
  const resolvedPayload =
    productsPayload ??
    readStrictJsonFile(
      join(projectRootDir, "data/products.json"),
      () => ({ products: [] }),
      "inventory snapshot"
    );
  const localOverrides =
    affiliateOverrides ?? loadMergedAffiliateOverrides({ projectRootDir, overridesPath });

  const recordsByProvider = new Map();
  const pushRecord = (providerId, rec) => {
    if (!providerId) return;
    if (!recordsByProvider.has(providerId)) {
      recordsByProvider.set(providerId, []);
    }
    recordsByProvider.get(providerId).push(rec);
  };

  if (Array.isArray(resolvedSources)) {
    for (const src of resolvedSources) {
      pushRecord(src?.providerId, { adapter: src?.adapter, url: src?.url });
    }
  }

  const skuStatsByProvider = new Map();
  const productList = Array.isArray(resolvedPayload?.products) ? resolvedPayload.products : [];
  for (const prod of productList) {
    const pid = prod?.providerId;
    if (!pid) continue;
    pushRecord(pid, {
      adapter: prod?.adapter,
      orderUrl: prod?.orderUrl,
      sourceUrl: prod?.sourceUrl
    });

    const stat = skuStatsByProvider.get(pid) || {
      totalSkus: 0,
      availableSkus: 0,
      residentialAvailableSkus: 0
    };
    stat.totalSkus += 1;
    if (prod.status === "available") {
      stat.availableSkus += 1;
      if (classifyProduct(prod).isResidential) {
        stat.residentialAvailableSkus += 1;
      }
    }
    skuStatsByProvider.set(pid, stat);
  }

  const targets = providersList.map((prov) => {
    const baseProfile = affiliateProfiles?.[prov.id] || {};
    const overrideProfile = localOverrides?.[prov.id] || {};
    const mergedProfile = { ...baseProfile, ...overrideProfile };

    const inferred = inferBillingPanelAndUrls(
      prov,
      recordsByProvider.get(prov.id) || [],
      mergedProfile
    );

    const skuStat = skuStatsByProvider.get(prov.id) || {
      totalSkus: 0,
      availableSkus: 0,
      residentialAvailableSkus: 0
    };

    const baseWeight = providerBaseWeight(prov.id);
    const availableBonus =
      Math.min(60, skuStat.availableSkus * 2) +
      (skuStat.residentialAvailableSkus > 0 ? 25 : 0);
    const priorityScore = baseWeight + availableBonus;

    const affId = String(mergedProfile.affId ?? "").trim();
    const affUrl = safeUrl(mergedProfile.affUrl ?? "");
    const promoCode = String(mergedProfile.promoCode ?? "").trim();
    const promoLabel = String(mergedProfile.promoLabel ?? "").trim();

    return {
      providerId: prov.id,
      name: prov.name,
      website: prov.website,
      panelType: inferred.panelType,
      affParam: inferred.affParam,
      registerUrl: inferred.registerUrl,
      affiliatePortalUrl: inferred.affiliatePortalUrl,
      affId,
      affUrl,
      promoCode,
      promoLabel,
      hasAff: Boolean(affId || affUrl),
      hasPromo: Boolean(promoCode),
      totalSkus: skuStat.totalSkus,
      availableSkus: skuStat.availableSkus,
      residentialAvailableSkus: skuStat.residentialAvailableSkus,
      baseWeight,
      availableBonus,
      priorityScore
    };
  });

  targets.sort((a, b) => {
    if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
    if (b.availableSkus !== a.availableSkus) return b.availableSkus - a.availableSkus;
    return a.providerId.localeCompare(b.providerId);
  });

  return targets.map((item, idx) => ({
    rank: idx + 1,
    ...item
  }));
}

/**
 * Locate the exact `{ ... }` object literal span of `export const AFFILIATE_PROFILES = ...`
 * (supporting both plain object literals and `Object.freeze({ ... })`) while skipping comments
 * and string literals. Returns `null` if the declaration is missing or has an unexpected shape.
 */
export function findAffiliateProfilesObjectSpan(source) {
  const text = String(source || "");
  const len = text.length;
  let i = 0;

  const skipWsAndComments = (pos) => {
    let p = pos;
    while (p < len) {
      if (/\s/.test(text[p])) {
        p += 1;
        continue;
      }
      if (text[p] === "/" && text[p + 1] === "/") {
        p += 2;
        while (p < len && text[p] !== "\n") p += 1;
        continue;
      }
      if (text[p] === "/" && text[p + 1] === "*") {
        const end = text.indexOf("*/", p + 2);
        if (end === -1) return len;
        p = end + 2;
        continue;
      }
      break;
    }
    return p;
  };

  const skipString = (pos, quote) => {
    let p = pos + 1;
    while (p < len) {
      if (text[p] === "\\") {
        p += 2;
        continue;
      }
      if (text[p] === quote) {
        return p + 1;
      }
      p += 1;
    }
    return len;
  };

  while (i < len) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      while (i < len && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipString(i, ch);
      continue;
    }

    if (
      text.startsWith("export", i) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1])) &&
      !/[A-Za-z0-9_$]/.test(text[i + 6] || "")
    ) {
      let p = skipWsAndComments(i + 6);
      if (text.startsWith("const", p) && !/[A-Za-z0-9_$]/.test(text[p + 5] || "")) {
        p = skipWsAndComments(p + 5);
        if (
          text.startsWith("AFFILIATE_PROFILES", p) &&
          !/[A-Za-z0-9_$]/.test(text[p + 18] || "")
        ) {
          p = skipWsAndComments(p + 18);
          if (text[p] === "=") {
            p = skipWsAndComments(p + 1);
            let wrappedInFreeze = false;
            if (text.startsWith("Object", p) && !/[A-Za-z0-9_$]/.test(text[p + 6] || "")) {
              let fp = skipWsAndComments(p + 6);
              if (text[fp] === ".") {
                fp = skipWsAndComments(fp + 1);
                if (text.startsWith("freeze", fp) && !/[A-Za-z0-9_$]/.test(text[fp + 6] || "")) {
                  fp = skipWsAndComments(fp + 6);
                  if (text[fp] === "(") {
                    wrappedInFreeze = true;
                    p = skipWsAndComments(fp + 1);
                  }
                }
              }
            }

            if (text[p] !== "{") {
              return null;
            }
            const objStart = p;
            let depth = 0;
            while (p < len) {
              const c = text[p];
              if (c === "/" && text[p + 1] === "/") {
                while (p < len && text[p] !== "\n") p += 1;
                continue;
              }
              if (c === "/" && text[p + 1] === "*") {
                const end = text.indexOf("*/", p + 2);
                if (end === -1) return null;
                p = end + 2;
                continue;
              }
              if (c === "'" || c === '"' || c === "`") {
                p = skipString(p, c);
                continue;
              }
              if (c === "{") {
                depth += 1;
              } else if (c === "}") {
                depth -= 1;
                if (depth === 0) {
                  const objEnd = p + 1;
                  if (wrappedInFreeze) {
                    const afterObj = skipWsAndComments(objEnd);
                    if (text[afterObj] !== ")") return null;
                  }
                  return { start: objStart, end: objEnd, wrappedInFreeze };
                }
              }
              p += 1;
            }
            return null;
          }
        }
      }
    }
    i += 1;
  }
  return null;
}

export function sanitizeVerifiedAffiliateResult(chosen, providerId) {
  if (!chosen || typeof chosen !== "object") {
    return { accepted: false, reason: "missing_result", result: null };
  }
  const rawAffUrl = String(chosen.affUrl || "").trim();
  const rawAffId = String(chosen.affId || "").trim();
  const rawAffParam = String(chosen.affParam || "aff").trim() || "aff";

  if (rawAffUrl) {
    // M7: If a referral URL is rejected/untrusted, discard the ENTIRE extracted result —
    // NEVER retain or save an affId extracted from an untrusted URL!
    if (!isTrustedHttpsProviderUrl(rawAffUrl, providerId)) {
      return { accepted: false, reason: "untrusted_aff_url", result: null };
    }
    return {
      accepted: true,
      reason: "ok",
      result: {
        affId: rawAffId,
        affParam: rawAffParam,
        affUrl: safeUrl(rawAffUrl)
      }
    };
  }

  if (!rawAffId) {
    return { accepted: false, reason: "empty_aff_id", result: null };
  }
  return {
    accepted: true,
    reason: "ok",
    result: {
      affId: rawAffId,
      affParam: rawAffParam,
      affUrl: ""
    }
  };
}

async function updateAffiliateCatalogEntryLocked(targetPath, cleanId, normalizedPatch) {
  if (/\.(?:m?js)$/i.test(targetPath)) {
    let existingMap = {};
    let rawContent = null;
    let span = null;

    if (existsSync(targetPath)) {
      rawContent = readFileSync(targetPath, "utf8");
      span = findAffiliateProfilesObjectSpan(rawContent);
      if (!span) {
        throw new Error(
          `Refusing to modify ${targetPath}: could not locate expected "export const AFFILIATE_PROFILES = { ... }" initializer`
        );
      }
      const modUrl = `${pathToFileURL(targetPath).href}?t=${Date.now()}-${randomBytes(4).toString("hex")}`;
      const imported = await import(modUrl);
      const importedProfiles = imported.AFFILIATE_PROFILES ?? imported.default;
      if (!isPlainObject(importedProfiles)) {
        throw new Error(`Invalid AFFILIATE_PROFILES export in ${targetPath}`);
      }
      existingMap = structuredClone(importedProfiles);
    }

    const nextEntry = applyAffiliateCatalogPatch(existingMap[cleanId], normalizedPatch, cleanId);
    existingMap[cleanId] = nextEntry;

    const serializedObj = JSON.stringify(existingMap, null, 2);
    const updatedSource =
      rawContent !== null && span
        ? `${rawContent.slice(0, span.start)}${serializedObj}${rawContent.slice(span.end)}`
        : `export const AFFILIATE_PROFILES = ${serializedObj};\n`;
    writeAtomicFile(targetPath, updatedSource);
    return { targetPath, entry: nextEntry };
  }

  const jsonMap = validateOverrideDocument(
    readStrictJsonFile(targetPath, () => ({}), "affiliate overrides"),
    targetPath
  );
  const nextEntry = {
    ...applyAffiliateCatalogPatch(jsonMap[cleanId], normalizedPatch, cleanId),
    updatedAt: new Date().toISOString()
  };
  jsonMap[cleanId] = nextEntry;
  writeAtomicFile(targetPath, `${JSON.stringify(jsonMap, null, 2)}\n`);
  return { targetPath, entry: nextEntry };
}

export async function updateAffiliateCatalogEntry({
  catalogFile,
  providerId,
  affId,
  affParam,
  promoCode,
  promoLabel,
  affUrl
}) {
  const cleanId = String(providerId || "").trim();
  if (!cleanId) {
    throw new Error("providerId is required for --set");
  }
  const normalizedPatch = validateCatalogPatch(cleanId, {
    affId,
    affParam,
    promoCode,
    promoLabel,
    affUrl
  });
  const targetPath = resolve(catalogFile || defaultRuntimeOverridesPath());

  return withFileLockAsync(targetPath, () =>
    updateAffiliateCatalogEntryLocked(targetPath, cleanId, normalizedPatch)
  );
}

async function withCanonicalTwoFileLocksAsync(pathA, pathB, fn) {
  const resolvedA = resolve(pathA);
  const resolvedB = resolve(pathB);
  if (resolvedA === resolvedB) {
    return withFileLockAsync(resolvedA, fn);
  }
  const [first, second] = resolvedA < resolvedB ? [resolvedA, resolvedB] : [resolvedB, resolvedA];
  return withFileLockAsync(first, () => withFileLockAsync(second, fn));
}

export async function syncOverridesToCatalog({
  overridesPath = defaultRuntimeOverridesPath(),
  catalogFile = join(projectRoot, DEFAULT_CATALOG_JS_REL)
} = {}) {
  const resolvedOverridesPath = resolve(overridesPath);
  const resolvedCatalogFile = resolve(catalogFile);

  return withCanonicalTwoFileLocksAsync(resolvedOverridesPath, resolvedCatalogFile, async () => {
    const overrides = validateOverrideDocument(
      readStrictJsonFile(resolvedOverridesPath, () => ({}), "affiliate overrides"),
      resolvedOverridesPath
    );

    // Validate EVERY provider entry upfront BEFORE touching the target catalog (atomic all-or-nothing batch sync).
    const validatedBatch = [];
    for (const [providerId, entry] of Object.entries(overrides)) {
      const cleanId = String(providerId || "").trim();
      const normalizedPatch = validateCatalogPatch(
        cleanId,
        {
          affId: entry.affId,
          affParam: entry.affParam,
          affUrl: entry.affUrl,
          promoCode: entry.promoCode,
          promoLabel: entry.promoLabel
        },
        resolvedOverridesPath
      );
      validatedBatch.push({ providerId: cleanId, normalizedPatch });
    }

    if (validatedBatch.length === 0) {
      return { overridesPath: resolvedOverridesPath, catalogFile: resolvedCatalogFile, synced: [] };
    }

    if (/\.(?:m?js)$/i.test(resolvedCatalogFile)) {
      let existingMap = {};
      let rawContent = null;
      let span = null;

      if (existsSync(resolvedCatalogFile)) {
        rawContent = readFileSync(resolvedCatalogFile, "utf8");
        span = findAffiliateProfilesObjectSpan(rawContent);
        if (!span) {
          throw new Error(
            `Refusing to modify ${resolvedCatalogFile}: could not locate expected "export const AFFILIATE_PROFILES = { ... }" initializer`
          );
        }
        const modUrl = `${pathToFileURL(resolvedCatalogFile).href}?t=${Date.now()}-${randomBytes(4).toString("hex")}`;
        const imported = await import(modUrl);
        const importedProfiles = imported.AFFILIATE_PROFILES ?? imported.default;
        if (!isPlainObject(importedProfiles)) {
          throw new Error(`Invalid AFFILIATE_PROFILES export in ${resolvedCatalogFile}`);
        }
        existingMap = structuredClone(importedProfiles);
      }

      for (const { providerId, normalizedPatch } of validatedBatch) {
        existingMap[providerId] = applyAffiliateCatalogPatch(
          existingMap[providerId],
          normalizedPatch,
          providerId
        );
      }

      const serializedObj = JSON.stringify(existingMap, null, 2);
      const updatedSource =
        rawContent !== null && span
          ? `${rawContent.slice(0, span.start)}${serializedObj}${rawContent.slice(span.end)}`
          : `export const AFFILIATE_PROFILES = ${serializedObj};\n`;
      writeAtomicFile(resolvedCatalogFile, updatedSource);
      return {
        overridesPath: resolvedOverridesPath,
        catalogFile: resolvedCatalogFile,
        synced: validatedBatch.map((item) => item.providerId)
      };
    }

    const jsonMap = validateOverrideDocument(
      readStrictJsonFile(resolvedCatalogFile, () => ({}), "affiliate overrides"),
      resolvedCatalogFile
    );
    const nowIso = new Date().toISOString();
    for (const { providerId, normalizedPatch } of validatedBatch) {
      jsonMap[providerId] = {
        ...applyAffiliateCatalogPatch(jsonMap[providerId], normalizedPatch, providerId),
        updatedAt: nowIso
      };
    }
    writeAtomicFile(resolvedCatalogFile, `${JSON.stringify(jsonMap, null, 2)}\n`);
    return {
      overridesPath: resolvedOverridesPath,
      catalogFile: resolvedCatalogFile,
      synced: validatedBatch.map((item) => item.providerId)
    };
  });
}

export function loadOrCreateVaultCredentials(
  vaultPath,
  providerId,
  { email, phone = "", lockTimeoutMs = undefined, lockStaleMs = undefined } = {}
) {
  const lockOptions =
    lockTimeoutMs !== undefined || lockStaleMs !== undefined
      ? {
          ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}),
          ...(lockStaleMs !== undefined ? { staleMs: lockStaleMs } : {})
        }
      : undefined;
  return withFileLockSync(
    vaultPath,
    () => {
      const vault = validateVaultDocument(
        readStrictJsonFile(
          vaultPath,
          () => ({ schemaVersion: 1, providers: {} }),
          "affiliate vault"
        ),
        vaultPath
      );
      const existing = isPlainObject(vault.providers[providerId]) ? vault.providers[providerId] : {};
      const password = existing.password || generateVaultPassword(20);
      const entry = {
        ...existing,
        providerId,
        email,
        password,
        phone: phone || "",
        updatedAt: new Date().toISOString()
      };
      vault.providers[providerId] = entry;
      writeAtomicFile(vaultPath, `${JSON.stringify(vault, null, 2)}\n`, 0o600);
      return { vault, entry };
    },
    lockOptions
  );
}

export function saveVaultAffiliateResult(vaultPath, providerId, extracted) {
  const rawAffUrl = String(extracted?.affUrl || "").trim();
  if (rawAffUrl && resolveKnownProvider(providerId) && !isTrustedHttpsProviderUrl(rawAffUrl, providerId)) {
    throw new Error(
      `Refusing to save untrusted referral URL "${sanitizeUrlForError(rawAffUrl)}" for "${providerId}"`
    );
  }
  return withFileLockSync(vaultPath, () => {
    const vault = validateVaultDocument(
      readStrictJsonFile(
        vaultPath,
        () => ({ schemaVersion: 1, providers: {} }),
        "affiliate vault"
      ),
      vaultPath
    );
    vault.providers[providerId] = {
      ...(isPlainObject(vault.providers[providerId]) ? vault.providers[providerId] : {}),
      providerId,
      affId: extracted.affId || "",
      affParam: extracted.affParam || "aff",
      affUrl: extracted.affUrl || "",
      capturedAt: new Date().toISOString()
    };
    writeAtomicFile(vaultPath, `${JSON.stringify(vault, null, 2)}\n`, 0o600);
    return vault.providers[providerId];
  });
}

function loadLocalProfileConfig(profilePath) {
  const doc = readStrictJsonFile(profilePath, () => ({}), "local affiliate profile");
  if (!isPlainObject(doc)) {
    throw new Error(
      `Invalid local affiliate profile at ${profilePath} (ValidationError: root must be an object)`
    );
  }
  return doc;
}

const AFFILIATE_BOOLEAN_FLAGS = new Set([
  "--scan",
  "--list",
  "--sync-catalog",
  "--use-plus-alias",
  "--no-plus-alias",
  "--allow-phone",
  "-h",
  "--help"
]);

const AFFILIATE_REQUIRED_VALUE_FLAGS = new Set([
  "--set",
  "--param",
  "--catalog-file",
  "--out",
  "--email",
  "--profile",
  "--limit"
]);

const AFFILIATE_CLEARABLE_VALUE_FLAGS = new Set([
  "--aff",
  "--aff-url",
  "--promo",
  "--label",
  "--phone"
]);

const AFFILIATE_CLI_USAGE = [
  "Usage: node scripts/affiliate-helper.mjs [options]",
  "",
  "Options:",
  "  --scan | --list            Audit provider affiliate targets (default)",
  "  --set <providerId>         Update a provider entry in runtime overrides / catalog",
  "  --assist [providerId]      Launch interactive Playwright affiliate enrollment helper",
  "  --sync-catalog             Sync runtime overrides into packages/contracts/src/affiliates-catalog.js",
  "  --aff <id>                 Affiliate ID (use empty string \"\" to clear)",
  "  --param <name>             Affiliate query parameter name (e.g. aff, affid)",
  "  --aff-url <url>            Official referral landing URL",
  "  --promo <code>             Public coupon / promo code",
  "  --label <text>             Promo badge label",
  "  --catalog-file <path>      Target runtime overrides JSON or catalog JS file",
  "  --out <path>               Output manifest path for --scan",
  "  --profile <path>           Local contact profile JSON path",
  "  --email <addr>             Contact email for --assist",
  "  --phone <number>           Contact phone for --assist",
  "  --use-plus-alias           Enable +provider email alias (default)",
  "  --no-plus-alias            Disable +provider email alias",
  "  --allow-phone              Allow autofilling phone field",
  "  --limit <n>                Max rows printed by --scan (default: 40)",
  "  -h, --help                 Show this help message and exit"
].join("\n");

export function parseAffiliateCliArgs(argv = process.argv.slice(2), env = process.env) {
  const defaultProfilePath = env.AFFILIATE_PROFILE_PATH
    ? resolve(env.AFFILIATE_PROFILE_PATH)
    : join(projectRoot, DEFAULT_LOCAL_PROFILE_REL);
  let profilePath = defaultProfilePath;
  let helpRequested = false;

  const readFlagValue = (flag, rawVal, { allowEmpty = false } = {}) => {
    if (rawVal === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    const str = String(rawVal);
    const trimmed = str.trim();
    if (!allowEmpty && !trimmed) {
      throw new Error(`Missing value for ${flag}`);
    }
    if (trimmed.startsWith("-")) {
      throw new Error(
        `Invalid value for ${flag}: "${str}" (values starting with "-" are not allowed)`
      );
    }
    return str;
  };

  // Pre-scan --profile / --help (validating --profile syntax strictly before reading disk)
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === "-h" || arg === "--help") {
      helpRequested = true;
      continue;
    }
    if (arg === "--profile") {
      const val = readFlagValue("--profile", argv[i + 1], { allowEmpty: false });
      profilePath = resolve(val.trim());
      i += 1;
    } else if (arg.startsWith("--profile=")) {
      const val = readFlagValue("--profile", arg.slice("--profile=".length), { allowEmpty: false });
      profilePath = resolve(val.trim());
    }
  }

  const localProfile = helpRequested ? {} : loadLocalProfileConfig(profilePath);

  const opts = {
    mode: "scan",
    help: false,
    providerId: "",
    outPath: join(projectRoot, ".local/affiliate-targets.json"),
    catalogFile: defaultRuntimeOverridesPath(projectRoot, env),
    sourceCatalogFile: join(projectRoot, DEFAULT_CATALOG_JS_REL),
    syncCatalog: false,
    vaultPath: join(projectRoot, ".local/affiliate-vault.json"),
    profilePath,
    affId: undefined,
    affParam: undefined,
    affUrl: undefined,
    promoCode: undefined,
    promoLabel: undefined,
    email: String(env.AFFILIATE_CONTACT_EMAIL || localProfile.email || "").trim(),
    usePlusAlias: true,
    phone: String(env.AFFILIATE_CONTACT_PHONE || localProfile.phone || "").trim(),
    firstName: String(env.AFFILIATE_FIRST_NAME || localProfile.firstName || "").trim(),
    lastName: String(env.AFFILIATE_LAST_NAME || localProfile.lastName || "").trim(),
    address1: String(env.AFFILIATE_ADDRESS1 || localProfile.address1 || "").trim(),
    city: String(env.AFFILIATE_CITY || localProfile.city || "").trim(),
    postcode: String(env.AFFILIATE_POSTCODE || localProfile.postcode || "").trim(),
    allowPhone: false,
    limit: 40
  };

  let explicitModeSet = false;
  const assignFlagValue = (flag, rawVal) => {
    if (flag === "--set") {
      opts.mode = "set";
      opts.providerId = rawVal.trim();
      explicitModeSet = true;
    } else if (flag === "--aff") {
      opts.affId = rawVal;
    } else if (flag === "--param") {
      opts.affParam = rawVal.trim();
    } else if (flag === "--aff-url") {
      opts.affUrl = rawVal;
    } else if (flag === "--promo") {
      opts.promoCode = rawVal;
    } else if (flag === "--label") {
      opts.promoLabel = rawVal;
    } else if (flag === "--catalog-file") {
      opts.catalogFile = resolve(rawVal.trim());
    } else if (flag === "--out") {
      opts.outPath = resolve(rawVal.trim());
    } else if (flag === "--email") {
      opts.email = rawVal.trim();
    } else if (flag === "--phone") {
      opts.phone = rawVal.trim();
    } else if (flag === "--profile") {
      // Already handled above
    } else if (flag === "--limit") {
      const trimmed = rawVal.trim();
      if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) {
        throw new Error(`Invalid value for --limit: "${rawVal}" (expected a positive integer)`);
      }
      opts.limit = Number(trimmed);
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--scan" || arg === "--list") {
      opts.mode = "scan";
      explicitModeSet = true;
      continue;
    }
    if (arg === "--sync-catalog") {
      opts.syncCatalog = true;
      if (!explicitModeSet) opts.mode = "sync-catalog";
      continue;
    }
    if (arg === "--use-plus-alias") {
      opts.usePlusAlias = true;
      continue;
    }
    if (arg === "--no-plus-alias") {
      opts.usePlusAlias = false;
      continue;
    }
    if (arg === "--allow-phone") {
      opts.allowPhone = true;
      continue;
    }
    if (arg === "--assist") {
      opts.mode = "assist";
      explicitModeSet = true;
      if (argv[i + 1] !== undefined && !String(argv[i + 1]).trim().startsWith("-")) {
        const prov = String(argv[++i]).trim();
        if (prov) opts.providerId = prov;
      }
      continue;
    }
    if (arg.startsWith("--assist=")) {
      const val = readFlagValue("--assist", arg.slice("--assist=".length), { allowEmpty: false });
      opts.mode = "assist";
      opts.providerId = val.trim();
      explicitModeSet = true;
      continue;
    }

    if (arg.startsWith("--") && arg.includes("=")) {
      const eqIdx = arg.indexOf("=");
      const flag = arg.slice(0, eqIdx);
      const rawVal = arg.slice(eqIdx + 1);
      if (AFFILIATE_BOOLEAN_FLAGS.has(flag)) {
        throw new Error(`Flag ${flag} does not accept a value`);
      }
      if (AFFILIATE_REQUIRED_VALUE_FLAGS.has(flag)) {
        assignFlagValue(flag, readFlagValue(flag, rawVal, { allowEmpty: false }));
        continue;
      }
      if (AFFILIATE_CLEARABLE_VALUE_FLAGS.has(flag)) {
        assignFlagValue(flag, readFlagValue(flag, rawVal, { allowEmpty: true }));
        continue;
      }
      throw new Error(`Unknown argument: ${arg}`);
    }

    if (AFFILIATE_REQUIRED_VALUE_FLAGS.has(arg)) {
      const val = readFlagValue(arg, argv[i + 1], { allowEmpty: false });
      assignFlagValue(arg, val);
      i += 1;
      continue;
    }
    if (AFFILIATE_CLEARABLE_VALUE_FLAGS.has(arg)) {
      const val = readFlagValue(arg, argv[i + 1], { allowEmpty: true });
      assignFlagValue(arg, val);
      i += 1;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function printRankedTable(targets, limit = 40) {
  const configuredCount = targets.filter((t) => t.hasAff).length;
  const promoCount = targets.filter((t) => t.hasPromo).length;
  console.log(
    `[affiliate-helper] Audited ${targets.length} providers | active aff: ${configuredCount} | promo codes: ${promoCount}`
  );
  console.log(
    "Rank | Provider ID        | Panel    | Stock | Score | Status     | Portal URL"
  );
  console.log("-".repeat(96));
  for (const row of targets.slice(0, limit)) {
    const status = row.hasAff
      ? `AFF:${row.affId || "url"}`
      : row.hasPromo
        ? `PROMO`
        : "PENDING";
    console.log(
      `${String(row.rank).padStart(4)} | ${row.providerId.padEnd(18).slice(0, 18)} | ${row.panelType.padEnd(8)} | ${String(row.availableSkus).padStart(5)} | ${String(row.priorityScore).padStart(5)} | ${status.padEnd(10).slice(0, 10)} | ${row.affiliatePortalUrl}`
    );
  }
  if (targets.length > limit) {
    console.log(`... (${targets.length - limit} more providers written to JSON target manifest)`);
  }
}

async function launchHeadedBrowser(chromium) {
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (existsSync(macChrome)) {
    return chromium.launch({ headless: false, executablePath: macChrome });
  }
  try {
    return await chromium.launch({ headless: false, channel: "chrome" });
  } catch {
    return chromium.launch({ headless: false });
  }
}

function extractRefreshTargets(headerValue) {
  const raw = String(headerValue || "").trim();
  if (!raw) return [];
  const match = raw.match(/^\s*\d+(?:\.\d+)?\s*[;,]\s*(?:url\s*=\s*)?(?:"([^"]*)"|'([^']*)'|([^\r\n]+))/i);
  if (!match) return [];
  const candidate = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  return candidate ? [candidate] : [];
}

async function getResponseHeaderValues(response, headerName) {
  const target = headerName.toLowerCase();
  const values = [];
  if (typeof response?.headersArray === "function") {
    try {
      const arr = await response.headersArray();
      if (Array.isArray(arr)) {
        for (const entry of arr) {
          if (String(entry?.name || "").toLowerCase() === target && entry?.value !== undefined) {
            const val = String(entry.value).trim();
            if (val) values.push(val);
          }
        }
        if (values.length > 0) return values;
      }
    } catch {
      // Fall back to headers() / headerValue()
    }
  }
  const headers = typeof response?.headers === "function" ? response.headers() : {};
  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && v !== undefined && v !== null) {
        const val = String(v).trim();
        if (val) values.push(val);
      }
    }
  }
  if (values.length === 0 && typeof response?.headerValue === "function") {
    try {
      const single = await response.headerValue(target);
      if (single && String(single).trim()) {
        values.push(String(single).trim());
      }
    } catch {
      // ignore
    }
  }
  return values;
}

const ALLOWED_CAPTCHA_EXACT_HOSTS = new Set([
  "challenges.cloudflare.com",
  "newassets.hcaptcha.com",
  "assets.hcaptcha.com",
  "hcaptcha.com",
  "js.hcaptcha.com"
]);
const ALLOWED_RECAPTCHA_HOSTS = new Set(["www.google.com", "www.recaptcha.net"]);

export function isAllowedCaptchaChildFrameUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  // Require default HTTPS port (443 -> parsed.port === "")
  if (parsed.port !== "") return false;
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_CAPTCHA_EXACT_HOSTS.has(host)) return true;
  if (ALLOWED_RECAPTCHA_HOSTS.has(host)) {
    return parsed.pathname.startsWith("/recaptcha/");
  }
  return false;
}

function escapeHtmlAttr(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function decodeHtmlEntities(value) {
  const str = String(value ?? "");
  if (!str.includes("&")) return str;
  return str.replace(
    /&(?:#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (entity) => {
      try {
        const el = parseHtml(`<a v="${entity}"></a>`).querySelector("a");
        return el ? (el.getAttribute("v") ?? entity) : entity;
      } catch {
        return entity;
      }
    }
  );
}

function stripHtmlAsciiWhitespace(value) {
  return String(value ?? "").replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");
}

const RAW_TEXT_HTML_CONTAINERS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "noscript"
]);

const SVG_HTML_INTEGRATION_TAGS = new Set(["foreignobject", "desc", "title"]);
const MATHML_TEXT_INTEGRATION_TAGS = new Set(["mi", "mo", "mn", "ms", "mtext"]);
const FOREIGN_BREAKOUT_TAGS = new Set([
  "b",
  "big",
  "blockquote",
  "body",
  "br",
  "center",
  "code",
  "dd",
  "div",
  "dl",
  "dt",
  "em",
  "embed",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "hr",
  "i",
  "img",
  "li",
  "listing",
  "menu",
  "meta",
  "nobr",
  "ol",
  "p",
  "pre",
  "ruby",
  "s",
  "small",
  "span",
  "strong",
  "strike",
  "sub",
  "sup",
  "table",
  "tt",
  "u",
  "ul",
  "var"
]);

function findHtmlTagEnd(html, start) {
  let quote = "";
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

function isHtmlWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

export function parseHtmlTagAttributes(tagText) {
  const nameMatch = tagText.match(/^<([a-zA-Z][a-zA-Z0-9:-]*)/);
  if (!nameMatch) {
    return { tagNameEnd: 0, attrs: [], isSelfClosing: false };
  }
  const tagNameEnd = nameMatch[0].length;
  const hasCloseBracket = tagText.endsWith(">");
  const end = hasCloseBracket ? tagText.length - 1 : tagText.length;
  const attrs = [];
  let pos = tagNameEnd;
  let isSelfClosing = false;

  while (pos < end) {
    while (pos < end && isHtmlWhitespace(tagText[pos])) {
      pos += 1;
    }
    if (pos >= end) break;

    if (tagText[pos] === "/") {
      // HTML5 self-closing start tag state: a solidus sets self-closing ONLY when immediately followed by '>'.
      if (hasCloseBracket && pos + 1 === end) {
        isSelfClosing = true;
        break;
      }
      pos += 1;
      continue;
    }

    const nameStart = pos;
    while (
      pos < end &&
      !isHtmlWhitespace(tagText[pos]) &&
      tagText[pos] !== "=" &&
      tagText[pos] !== "/" &&
      tagText[pos] !== ">"
    ) {
      pos += 1;
    }
    const nameEnd = pos;
    if (nameEnd === nameStart) {
      pos += 1;
      continue;
    }
    const name = tagText.slice(nameStart, nameEnd).toLowerCase();

    while (pos < end && isHtmlWhitespace(tagText[pos])) {
      pos += 1;
    }
    if (pos >= end || tagText[pos] !== "=") {
      attrs.push({
        name,
        start: nameStart,
        end: nameEnd,
        hasValue: false,
        valueStart: nameEnd,
        valueEnd: nameEnd,
        rawValue: ""
      });
      continue;
    }

    pos += 1; // skip '='
    while (pos < end && isHtmlWhitespace(tagText[pos])) {
      pos += 1;
    }
    if (pos >= end) {
      attrs.push({
        name,
        start: nameStart,
        end: pos,
        hasValue: true,
        valueStart: pos,
        valueEnd: pos,
        rawValue: ""
      });
      break;
    }

    const ch = tagText[pos];
    if (ch === '"' || ch === "'") {
      const valueStart = pos + 1;
      const closeIdx = tagText.indexOf(ch, valueStart);
      const valueEnd = closeIdx !== -1 && closeIdx <= end ? closeIdx : end;
      const attrEnd = closeIdx !== -1 && closeIdx < end ? closeIdx + 1 : end;
      attrs.push({
        name,
        start: nameStart,
        end: attrEnd,
        hasValue: true,
        valueStart,
        valueEnd,
        rawValue: tagText.slice(valueStart, valueEnd)
      });
      pos = attrEnd;
    } else {
      const valueStart = pos;
      while (pos < end && !isHtmlWhitespace(tagText[pos]) && tagText[pos] !== ">") {
        pos += 1;
      }
      const valueEnd = pos;
      attrs.push({
        name,
        start: nameStart,
        end: valueEnd,
        hasValue: true,
        valueStart,
        valueEnd,
        rawValue: tagText.slice(valueStart, valueEnd)
      });
    }
  }

  return { tagNameEnd, attrs, isSelfClosing };
}

function findRawTextContainerEnd(source, tagName, afterOpenTag) {
  const closeRe = new RegExp(`</${tagName}(?:[\\s/][^>]*)?>`, "ig");
  closeRe.lastIndex = afterOpenTag;
  const closeMatch = closeRe.exec(source);
  return closeMatch ? closeMatch.index + closeMatch[0].length : source.length;
}

function detectUtf16Encoding(contentType, bodyBuffer) {
  if (bodyBuffer.length >= 2) {
    if (bodyBuffer[0] === 0xff && bodyBuffer[1] === 0xfe) {
      return { encoding: "utf-16le", hasBom: true };
    }
    if (bodyBuffer[0] === 0xfe && bodyBuffer[1] === 0xff) {
      return { encoding: "utf-16be", hasBom: true };
    }
  }
  const match = String(contentType || "").match(/charset\s*=\s*["']?\s*(utf-?16(?:le|be)?)\b/i);
  if (match) {
    const norm = match[1].toLowerCase().replace(/^utf16/, "utf-16");
    return { encoding: norm === "utf-16be" ? "utf-16be" : "utf-16le", hasBom: false };
  }
  return null;
}

function encodeUtf16Buffer(text, encoding, hasBom) {
  const le = Buffer.from(text, "utf16le");
  if (encoding === "utf-16be") {
    le.swap16();
    return hasBom ? Buffer.concat([Buffer.from([0xfe, 0xff]), le]) : le;
  }
  return hasBom ? Buffer.concat([Buffer.from([0xff, 0xfe]), le]) : le;
}

function decodeBufferSliceForAttr(bodyBuffer, start, end, contentType) {
  const slice = bodyBuffer.subarray(start, end);
  let hasHighByte = false;
  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i] >= 0x80) {
      hasHighByte = true;
      break;
    }
  }
  if (!hasHighByte) return slice.toString("ascii");
  const m = String(contentType || "").match(/charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)\b/i);
  const declared = m ? m[1].toLowerCase() : "";
  if (declared) {
    try {
      return new TextDecoder(declared).decode(slice);
    } catch {
      // Fallback below
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(slice);
  } catch {
    return new TextDecoder("windows-1252").decode(slice);
  }
}

function computeRedirectHtmlEdits(
  source,
  finalUrl,
  { minInsertAt = 0, decodeAttrRange = null } = {}
) {
  let cleanFinalUrl = String(finalUrl || "").trim();
  if (!cleanFinalUrl) return [];
  try {
    cleanFinalUrl = new URL(cleanFinalUrl).href;
  } catch {
    // Keep trimmed string for non-standard test inputs
  }

  let doctypeEnd = -1;
  let htmlOpenEnd = -1;
  let headOpenEnd = -1;
  let firstBaseTag = null;
  let firstBaseWithHref = null;
  const formEdits = [];
  let templateDepth = 0;
  const scopeStack = [];

  const topScope = () => (scopeStack.length > 0 ? scopeStack[scopeStack.length - 1] : null);
  const inForeignContent = () => {
    const top = topScope();
    return top !== null && (top.kind === "svg" || top.kind === "math");
  };

  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt === -1) break;

    if (source.startsWith("<!--", lt)) {
      const commentEnd = source.indexOf("-->", lt + 4);
      if (commentEnd === -1) break;
      i = commentEnd + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const cdataEnd = source.indexOf("]]>", lt + 9);
      if (cdataEnd === -1) break;
      i = cdataEnd + 3;
      continue;
    }
    if (source.startsWith("<?", lt)) {
      const piEnd = source.indexOf("?>", lt + 2);
      if (piEnd === -1) break;
      i = piEnd + 2;
      continue;
    }
    if (/^<!doctype\b/i.test(source.slice(lt, lt + 12))) {
      const end = findHtmlTagEnd(source, lt + 9);
      if (end === -1) break;
      if (templateDepth === 0 && !inForeignContent() && doctypeEnd === -1) doctypeEnd = end;
      i = end;
      continue;
    }
    if (source[lt + 1] === "/") {
      const closeNameMatch = source.slice(lt + 2).match(/^([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/);
      const end = findHtmlTagEnd(source, lt + 2);
      if (end === -1) break;
      if (closeNameMatch) {
        const closeTag = closeNameMatch[1].toLowerCase();
        if (closeTag === "template" && templateDepth > 0) {
          templateDepth -= 1;
          while (
            scopeStack.length > 0 &&
            scopeStack[scopeStack.length - 1].templateDepth > templateDepth
          ) {
            scopeStack.pop();
          }
        } else if (scopeStack.length > 0) {
          for (let s = scopeStack.length - 1; s >= 0; s -= 1) {
            if (scopeStack[s].templateDepth !== templateDepth) break;
            if (scopeStack[s].tag === closeTag) {
              scopeStack.length = s;
              break;
            }
          }
        }
      }
      i = end;
      continue;
    }
    if (source[lt + 1] === "!") {
      const end = findHtmlTagEnd(source, lt + 2);
      if (end === -1) break;
      i = end;
      continue;
    }

    const nameMatch = source.slice(lt + 1).match(/^([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/);
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const tagName = nameMatch[1].toLowerCase();
    const tagEnd = findHtmlTagEnd(source, lt + 1 + nameMatch[1].length);
    if (tagEnd === -1) break;

    // HTML5 foreign content (<svg>, <math>): XML self-closing syntax closes elements
    // (including <title />, <style />, <script />, <svg />, <math />), and raw-text HTML
    // rules do not apply until entering an HTML integration point or breaking out to HTML.
    if (inForeignContent()) {
      const parsedForeign = parseHtmlTagAttributes(source.slice(lt, tagEnd));
      const breaksOutToHtml =
        FOREIGN_BREAKOUT_TAGS.has(tagName) ||
        (tagName === "font" &&
          parsedForeign.attrs.some(
            (a) => a.name === "color" || a.name === "face" || a.name === "size"
          ));
      if (breaksOutToHtml) {
        while (inForeignContent()) {
          scopeStack.pop();
        }
        // Fall through to process this start tag in HTML mode below.
      } else {
        if (!parsedForeign.isSelfClosing) {
          if (tagName === "svg" || tagName === "math") {
            scopeStack.push({ kind: tagName, tag: tagName, templateDepth });
          } else if (topScope().kind === "svg" && SVG_HTML_INTEGRATION_TAGS.has(tagName)) {
            scopeStack.push({ kind: "html-integration", tag: tagName, templateDepth });
          } else if (topScope().kind === "math") {
            if (MATHML_TEXT_INTEGRATION_TAGS.has(tagName)) {
              scopeStack.push({ kind: "html-integration", tag: tagName, templateDepth });
            } else if (tagName === "annotation-xml") {
              const encAttr = parsedForeign.attrs.find((a) => a.name === "encoding");
              const enc = encAttr
                ? stripHtmlAsciiWhitespace(decodeHtmlEntities(encAttr.rawValue)).toLowerCase()
                : "";
              if (enc === "text/html" || enc === "application/xhtml+xml") {
                scopeStack.push({ kind: "html-integration", tag: tagName, templateDepth });
              }
            }
          }
        }
        i = tagEnd;
        continue;
      }
    }

    if (tagName === "svg" || tagName === "math") {
      const { isSelfClosing } = parseHtmlTagAttributes(source.slice(lt, tagEnd));
      if (!isSelfClosing) {
        scopeStack.push({ kind: tagName, tag: tagName, templateDepth });
      }
      i = tagEnd;
      continue;
    }

    if (RAW_TEXT_HTML_CONTAINERS.has(tagName)) {
      // HTML5 raw-text / RCDATA elements (<script>, <style>, <textarea>, <title>, <noscript>)
      // are NEVER self-closing in HTML mode: always scan until the matching closing tag.
      i = findRawTextContainerEnd(source, tagName, tagEnd);
      continue;
    }

    if (tagName === "template") {
      const { isSelfClosing } = parseHtmlTagAttributes(source.slice(lt, tagEnd));
      if (!isSelfClosing) {
        templateDepth += 1;
      }
      i = tagEnd;
      continue;
    }

    if (templateDepth > 0) {
      i = tagEnd;
      continue;
    }

    if (tagName === "html" && htmlOpenEnd === -1) {
      htmlOpenEnd = tagEnd;
    } else if (tagName === "head" && headOpenEnd === -1) {
      headOpenEnd = tagEnd;
    } else if (tagName === "base") {
      const raw = source.slice(lt, tagEnd);
      const parsed = parseHtmlTagAttributes(raw);
      if (!firstBaseTag) {
        firstBaseTag = { start: lt, end: tagEnd, raw, parsed };
      }
      if (!firstBaseWithHref) {
        const hrefAttr = parsed.attrs.find((a) => a.name === "href");
        if (hrefAttr) {
          firstBaseWithHref = { start: lt, end: tagEnd, raw, parsed, hrefAttr };
        }
      }
    } else if (tagName === "form") {
      const raw = source.slice(lt, tagEnd);
      const parsed = parseHtmlTagAttributes(raw);
      const actionAttr = parsed.attrs.find((a) => a.name === "action");
      if (!actionAttr) {
        formEdits.push({
          start: lt + parsed.tagNameEnd,
          end: lt + parsed.tagNameEnd,
          replacement: ` action="${escapeHtmlAttr(cleanFinalUrl)}"`
        });
      } else {
        const rawActionText = decodeAttrRange
          ? decodeAttrRange(lt + actionAttr.valueStart, lt + actionAttr.valueEnd)
          : actionAttr.rawValue;
        const decodedAction = stripHtmlAsciiWhitespace(decodeHtmlEntities(rawActionText));
        if (!decodedAction) {
          formEdits.push({
            start: lt + actionAttr.start,
            end: lt + actionAttr.end,
            replacement: `action="${escapeHtmlAttr(cleanFinalUrl)}"`
          });
        }
      }
    } else if (tagName === "button" || tagName === "input") {
      const raw = source.slice(lt, tagEnd);
      const parsed = parseHtmlTagAttributes(raw);
      const formActionAttr = parsed.attrs.find((a) => a.name === "formaction");
      if (formActionAttr) {
        const rawFormActionText = decodeAttrRange
          ? decodeAttrRange(lt + formActionAttr.valueStart, lt + formActionAttr.valueEnd)
          : formActionAttr.rawValue;
        const decodedFormAction = stripHtmlAsciiWhitespace(decodeHtmlEntities(rawFormActionText));
        if (!decodedFormAction) {
          formEdits.push({
            start: lt + formActionAttr.start,
            end: lt + formActionAttr.end,
            replacement: `formaction="${escapeHtmlAttr(cleanFinalUrl)}"`
          });
        }
      }
    }

    i = tagEnd;
  }

  let baseEdit;
  if (firstBaseWithHref) {
    const { start, hrefAttr } = firstBaseWithHref;
    const rawHrefText = decodeAttrRange
      ? decodeAttrRange(start + hrefAttr.valueStart, start + hrefAttr.valueEnd)
      : hrefAttr.rawValue;
    const rawHref = stripHtmlAsciiWhitespace(decodeHtmlEntities(rawHrefText));
    let resolvedHref = cleanFinalUrl;
    try {
      resolvedHref = rawHref ? new URL(rawHref, cleanFinalUrl).href : cleanFinalUrl;
    } catch {
      resolvedHref = cleanFinalUrl;
    }
    baseEdit = {
      start: start + hrefAttr.start,
      end: start + hrefAttr.end,
      replacement: `href="${escapeHtmlAttr(resolvedHref)}"`
    };
  } else if (firstBaseTag) {
    const insertAt = firstBaseTag.start + firstBaseTag.parsed.tagNameEnd;
    baseEdit = {
      start: insertAt,
      end: insertAt,
      replacement: ` href="${escapeHtmlAttr(cleanFinalUrl)}"`
    };
  } else {
    const insertAt =
      headOpenEnd !== -1
        ? headOpenEnd
        : htmlOpenEnd !== -1
          ? htmlOpenEnd
          : doctypeEnd !== -1
            ? doctypeEnd
            : minInsertAt;
    baseEdit = {
      start: insertAt,
      end: insertAt,
      replacement: `<base href="${escapeHtmlAttr(cleanFinalUrl)}" />`
    };
  }

  return [baseEdit, ...formEdits].sort((a, b) => a.start - b.start);
}

export function injectOrRewriteHtmlBaseHref(html, finalUrl, { contentType = "" } = {}) {
  const cleanFinalUrl = String(finalUrl || "").trim();
  const isBinary = Buffer.isBuffer(html) || html instanceof Uint8Array;

  if (isBinary) {
    const bodyBuffer = Buffer.isBuffer(html)
      ? html
      : Buffer.from(html.buffer, html.byteOffset, html.byteLength);
    if (!cleanFinalUrl) return bodyBuffer;

    const utf16 = detectUtf16Encoding(contentType, bodyBuffer);
    if (utf16) {
      try {
        const decoded = new TextDecoder(utf16.encoding).decode(bodyBuffer);
        const rewrittenStr = injectOrRewriteHtmlBaseHref(decoded, cleanFinalUrl, { contentType });
        return encodeUtf16Buffer(rewrittenStr, utf16.encoding, utf16.hasBom);
      } catch {
        return bodyBuffer;
      }
    }

    const hasUtf8Bom =
      bodyBuffer.length >= 3 &&
      bodyBuffer[0] === 0xef &&
      bodyBuffer[1] === 0xbb &&
      bodyBuffer[2] === 0xbf;
    const latin1View = bodyBuffer.toString("latin1");
    const edits = computeRedirectHtmlEdits(latin1View, cleanFinalUrl, {
      minInsertAt: hasUtf8Bom ? 3 : 0,
      decodeAttrRange: (start, end) => decodeBufferSliceForAttr(bodyBuffer, start, end, contentType)
    });
    if (edits.length === 0) return bodyBuffer;

    const chunks = [];
    let cursor = 0;
    for (const edit of edits) {
      if (edit.start > cursor) {
        chunks.push(bodyBuffer.subarray(cursor, edit.start));
      }
      chunks.push(Buffer.from(edit.replacement, "utf8"));
      cursor = edit.end;
    }
    if (cursor < bodyBuffer.length) {
      chunks.push(bodyBuffer.subarray(cursor));
    }
    return Buffer.concat(chunks);
  }

  const source = String(html ?? "");
  if (!cleanFinalUrl) return source;
  const edits = computeRedirectHtmlEdits(source, cleanFinalUrl);
  if (edits.length === 0) return source;

  let out = "";
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start > cursor) {
      out += source.slice(cursor, edit.start);
    }
    out += edit.replacement;
    cursor = edit.end;
  }
  if (cursor < source.length) {
    out += source.slice(cursor);
  }
  return out;
}

export async function installRegistrationNavGuard(
  page,
  providerId,
  expectedUrl = null,
  options = {}
) {
  let guardBroken = false;
  const guardErrors = [];
  const childCommandTimeoutMs =
    Number.isFinite(Number(options?.childCommandTimeoutMs)) &&
    Number(options.childCommandTimeoutMs) > 0
      ? Number(options.childCommandTimeoutMs)
      : 5_000;
  const onGuardError =
    typeof options?.onGuardError === "function" ? options.onGuardError : null;

  const attachGuardInspection = (cleanupFn) => {
    cleanupFn.isGuardBroken = () => guardBroken;
    cleanupFn.getGuardErrors = () => guardErrors.slice();
    cleanupFn.assertHealthy = (stage = "navigation guard") => {
      if (guardBroken) {
        const firstMsg = guardErrors[0]?.message || "child CDP setup failed";
        throw new Error(
          `Refusing credential operation at ${stage}: navigation guard failed closed (${firstMsg})`
        );
      }
    };
    return cleanupFn;
  };

  if (!page) {
    return attachGuardInspection(async () => {});
  }
  const isTrustedOrigin = (url) => isTrustedHttpsProviderUrl(url, providerId, { expectedUrl });
  const isBenignInternalFrameUrl = (url) => {
    const lower = String(url || "").trim().toLowerCase();
    return lower === "about:blank" || lower === "about:srcdoc";
  };
  const isAllowedNavTarget = (url, isChildFrame) =>
    isTrustedOrigin(url) || (Boolean(isChildFrame) && isAllowedCaptchaChildFrameUrl(url));

  const hasUntrustedRefreshTarget = (refreshValues, baseUrl, isChildFrame = false) => {
    for (const refreshHeader of refreshValues) {
      for (const rawTarget of extractRefreshTargets(refreshHeader)) {
        let refreshTarget = "";
        try {
          refreshTarget = new URL(rawTarget, baseUrl).href;
        } catch {
          refreshTarget = "";
        }
        if (!refreshTarget || !isAllowedNavTarget(refreshTarget, isChildFrame)) {
          return true;
        }
      }
    }
    return false;
  };

  const hasUntrustedLocationTarget = (locationValues, baseUrl, isChildFrame = false) => {
    for (const location of locationValues) {
      let nextUrl = "";
      try {
        nextUrl = new URL(location, baseUrl).href;
      } catch {
        nextUrl = "";
      }
      if (!nextUrl || !isAllowedNavTarget(nextUrl, isChildFrame)) {
        return true;
      }
    }
    return false;
  };

  const MAX_REDIRECT_HOPS = 10;
  const fulfillRouteWithSafeRedirects = async (route, req, isChildFrame) => {
    const initialUrl = typeof req.url === "function" ? req.url() : "";
    let currentUrl = initialUrl;
    if (isBenignInternalFrameUrl(currentUrl)) {
      if (typeof route.fallback === "function") {
        await route.fallback();
      } else {
        await route.continue();
      }
      return;
    }
    if (!isAllowedNavTarget(currentUrl, isChildFrame)) {
      await route.abort("blockedbyclient");
      return;
    }
    if (typeof route.fetch !== "function" || typeof route.fulfill !== "function") {
      if (typeof route.fallback === "function") {
        await route.fallback();
      } else {
        await route.continue();
      }
      return;
    }

    let currentMethod = (
      typeof req.method === "function" ? String(req.method() || "GET") : "GET"
    ).toUpperCase();
    let currentPostData =
      typeof req.postDataBuffer === "function"
        ? req.postDataBuffer()
        : typeof req.postData === "function"
          ? req.postData()
          : undefined;
    const originalHadBody =
      currentPostData !== undefined &&
      currentPostData !== null &&
      (typeof currentPostData === "string"
        ? currentPostData.length > 0
        : Buffer.isBuffer(currentPostData)
          ? currentPostData.length > 0
          : true);
    let currentHeaders =
      typeof req.headers === "function" && req.headers() && typeof req.headers() === "object"
        ? { ...req.headers() }
        : null;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (!isAllowedNavTarget(currentUrl, isChildFrame)) {
        await route.abort("blockedbyclient");
        return;
      }
      const fetchOpts = {
        url: currentUrl,
        method: currentMethod,
        maxRedirects: 0
      };
      if (hop > 0) {
        const isBodyless = currentMethod === "GET" || currentMethod === "HEAD";
        if (isBodyless) {
          if (originalHadBody) {
            // Explicitly clear inherited POST body so Playwright never leaks credentials onto GET
            fetchOpts.postData = "";
          }
        } else if (currentPostData !== undefined && currentPostData !== null) {
          fetchOpts.postData = currentPostData;
        }
        if (currentHeaders) {
          const hopHeaders = {};
          for (const [k, v] of Object.entries(currentHeaders)) {
            const lower = k.toLowerCase();
            if (lower === "host" || lower === "cookie") continue;
            if (isBodyless && (lower === "content-type" || lower === "content-length")) {
              continue;
            }
            hopHeaders[k] = v;
          }
          fetchOpts.headers = hopHeaders;
        }
      }

      const response = await route.fetch(fetchOpts);
      const disposeResponse = async () => {
        if (typeof response?.dispose === "function") {
          await response.dispose().catch(() => {});
        }
      };
      const abortWithDispose = async () => {
        await disposeResponse();
        await route.abort("blockedbyclient");
      };

      const status = typeof response?.status === "function" ? response.status() : 0;
      const refreshValues = await getResponseHeaderValues(response, "refresh");
      if (hasUntrustedRefreshTarget(refreshValues, currentUrl, isChildFrame)) {
        await abortWithDispose();
        return;
      }

      if (status >= 300 && status < 400 && status !== 304) {
        const locationValues = await getResponseHeaderValues(response, "location");
        if (
          locationValues.length === 0 ||
          hasUntrustedLocationTarget(locationValues, currentUrl, isChildFrame) ||
          hop >= MAX_REDIRECT_HOPS
        ) {
          await abortWithDispose();
          return;
        }
        let nextUrl = "";
        try {
          nextUrl = new URL(locationValues[0], currentUrl).href;
        } catch {
          nextUrl = "";
        }
        if (!nextUrl || !isAllowedNavTarget(nextUrl, isChildFrame)) {
          await abortWithDispose();
          return;
        }

        // Standard HTTP redirect semantics:
        // - 303: switch to GET (unless HEAD) and drop request body
        // - 301/302: switch POST -> GET and drop request body
        // - 307/308: preserve original method and body
        if (status === 303 && currentMethod !== "HEAD") {
          currentMethod = "GET";
          currentPostData = undefined;
        } else if ((status === 301 || status === 302) && currentMethod === "POST") {
          currentMethod = "GET";
          currentPostData = undefined;
        }

        if (currentHeaders) {
          try {
            if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
              const stripped = {};
              for (const [k, v] of Object.entries(currentHeaders)) {
                const lower = k.toLowerCase();
                if (lower === "authorization" || lower === "cookie") continue;
                stripped[k] = v;
              }
              currentHeaders = stripped;
            }
          } catch {
            // ignore URL parse error
          }
        }

        await disposeResponse();
        currentUrl = nextUrl;
        continue;
      }

      // If trusted redirect(s) changed the final document URL, inject/rewrite <base href>
      // and omitted/empty <form action> on HTML/XHTML responses (preserving raw byte encoding)
      // so relative links and forms resolve against the final redirected URL.
      if (currentUrl !== initialUrl) {
        const ctValues = await getResponseHeaderValues(response, "content-type");
        const contentType = ctValues[0] || "";
        const isHtmlResponse = /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType);
        const canReadBody =
          typeof response?.body === "function" || typeof response?.text === "function";
        if (isHtmlResponse && canReadBody) {
          const rawBody =
            typeof response.body === "function"
              ? await response.body()
              : await response.text();
          const rewrittenBody = injectOrRewriteHtmlBaseHref(rawBody, currentUrl, {
            contentType
          });
          const rawHeaders =
            typeof response.headers === "function" && response.headers()
              ? response.headers()
              : {};
          const fulfillHeaders = {};
          for (const [k, v] of Object.entries(rawHeaders)) {
            const lower = k.toLowerCase();
            if (
              lower === "content-encoding" ||
              lower === "content-length" ||
              lower === "transfer-encoding"
            ) {
              continue;
            }
            fulfillHeaders[k] = v;
          }
          try {
            await route.fulfill({
              status: status || 200,
              headers: fulfillHeaders,
              body: rewrittenBody
            });
          } finally {
            await disposeResponse();
          }
          return;
        }
      }

      // Fulfill ONLY the final verified non-3xx response
      await route.fulfill({ response });
      return;
    }

    await route.abort("blockedbyclient");
  };

  let ctx = null;
  if (typeof page.context === "function") {
    try {
      ctx = page.context();
    } catch {
      ctx = null;
    }
  }

  // Prefer Chromium CDP Fetch interception across the ENTIRE BrowserContext:
  // - Root page AND every popup/tab opened in the context get CDP Fetch.enable + recursive
  //   Target.setAutoAttach({ flatten: false }) so OOPIF (out-of-process cross-origin iframe)
  //   targets are guarded across ALL subsequent navigations and nested OOPIFs.
  // - Context-level ctx.route("**/*", ...) also guards brand-new popups BEFORE their first
  //   request even leaves Chrome (before the popup Frame/Page exists for CDP attachment).
  // - Main frames (including popups) strictly allow ONLY provider-approved HTTPS origins;
  //   child frames additionally allow the minimal official CAPTCHA/Turnstile allowlist.
  if (ctx && typeof ctx.newCDPSession === "function") {
    let disposed = false;
    let nextChildMsgId = 1;
    const cdpSessions = new Map();
    const cdpReadyPages = new Set();

    const recordGuardFailure = (err, detail = {}) => {
      const normalizedErr =
        err instanceof Error ? err : new Error(String(err || "Child CDP setup failed"));
      guardBroken = true;
      guardErrors.push({
        error: normalizedErr,
        message: normalizedErr.message,
        ...detail
      });
      cdpReadyPages.clear();
      if (onGuardError) {
        try {
          onGuardError(normalizedErr, detail);
        } catch {
          // Never mask a guard failure if an observer callback throws
        }
      }
    };

    const detachPageCdp = async (record) => {
      if (!record || record.detached) return;
      record.detached = true;
      if (typeof record.disposeChildren === "function") {
        try {
          record.disposeChildren("CDP session detached");
        } catch {
          // ignore cleanup failure
        }
      }
      const { cdp, listeners } = record;
      if (!cdp) return;
      if (typeof cdp.off === "function" && listeners) {
        for (const [eventName, fn] of Object.entries(listeners)) {
          try {
            cdp.off(eventName, fn);
          } catch {
            // ignore listener removal failure
          }
        }
      }
      try {
        await cdp.send("Target.setAutoAttach", {
          autoAttach: false,
          waitForDebuggerOnStart: false
        });
      } catch {
        // ignore disable failure if target already closed
      }
      try {
        await cdp.send("Fetch.disable");
      } catch {
        // ignore disable failure if target already closed
      }
      try {
        await cdp.detach();
      } catch {
        // ignore detach failure if target already closed
      }
    };

    const attachCdpToPage = (targetPage) => {
      if (!targetPage || disposed) return Promise.resolve(null);
      if (cdpSessions.has(targetPage)) {
        return cdpSessions.get(targetPage).promise;
      }
      const record = {
        cdp: null,
        listeners: null,
        disposeChildren: null,
        detached: false,
        promise: null
      };
      const promise = (async () => {
        let cdp = null;
        try {
          cdp = await ctx.newCDPSession(targetPage);
          if (disposed) {
            await cdp.detach().catch(() => {});
            return null;
          }
          record.cdp = cdp;

          let pageMainFrameId = "";
          try {
            const tree = await cdp.send("Page.getFrameTree");
            pageMainFrameId = String(tree?.frameTree?.frame?.id || "");
          } catch {
            pageMainFrameId = "";
          }

          const handlePaused = async (ev, sendFn, { isChildTarget, rootFrameId }) => {
            const isResponseStage =
              ev?.responseStatusCode !== undefined || ev?.responseErrorReason !== undefined;
            const isDoc = ev?.resourceType === "Document";
            const sendNoReply = (m, p) => sendFn(m, p, { awaitReply: false });
            try {
              if (ev?.responseErrorReason) {
                await sendNoReply("Fetch.failRequest", {
                  requestId: ev.requestId,
                  errorReason: ev.responseErrorReason
                });
                return;
              }
              if (!isDoc) {
                if (isResponseStage) {
                  await sendNoReply("Fetch.continueResponse", { requestId: ev.requestId });
                } else {
                  await sendNoReply("Fetch.continueRequest", { requestId: ev.requestId });
                }
                return;
              }
              if (guardBroken) {
                await sendNoReply("Fetch.failRequest", {
                  requestId: ev.requestId,
                  errorReason: "BlockedByClient"
                });
                return;
              }
              // On an OOPIF iframe target, every frame is a child frame.
              // On a page target, fail closed as main frame unless ev.frameId proves a non-root child frame.
              const isChildFrame =
                Boolean(isChildTarget) ||
                (Boolean(rootFrameId) && Boolean(ev?.frameId) && ev.frameId !== rootFrameId);

              const reqUrl = String(ev?.request?.url || "");
              if (isBenignInternalFrameUrl(reqUrl)) {
                if (isResponseStage) {
                  await sendNoReply("Fetch.continueResponse", { requestId: ev.requestId });
                } else {
                  await sendNoReply("Fetch.continueRequest", { requestId: ev.requestId });
                }
                return;
              }
              if (!isAllowedNavTarget(reqUrl, isChildFrame)) {
                await sendNoReply("Fetch.failRequest", {
                  requestId: ev.requestId,
                  errorReason: "BlockedByClient"
                });
                return;
              }
              if (!isResponseStage) {
                await sendNoReply("Fetch.continueRequest", { requestId: ev.requestId });
                return;
              }
              const status = Number(ev?.responseStatusCode || 0);
              const rawHeaders = Array.isArray(ev?.responseHeaders) ? ev.responseHeaders : [];
              const refreshValues = [];
              const locationValues = [];
              for (const h of rawHeaders) {
                const name = String(h?.name || "").toLowerCase();
                const val = String(h?.value ?? "").trim();
                if (!val) continue;
                if (name === "refresh") refreshValues.push(val);
                else if (name === "location") locationValues.push(val);
              }
              if (hasUntrustedRefreshTarget(refreshValues, reqUrl, isChildFrame)) {
                await sendNoReply("Fetch.failRequest", {
                  requestId: ev.requestId,
                  errorReason: "BlockedByClient"
                });
                return;
              }
              if (
                status >= 300 &&
                status < 400 &&
                status !== 304 &&
                hasUntrustedLocationTarget(locationValues, reqUrl, isChildFrame)
              ) {
                await sendNoReply("Fetch.failRequest", {
                  requestId: ev.requestId,
                  errorReason: "BlockedByClient"
                });
                return;
              }
              await sendNoReply("Fetch.continueResponse", { requestId: ev.requestId });
            } catch {
              try {
                if (isDoc) {
                  await sendNoReply("Fetch.failRequest", {
                    requestId: ev.requestId,
                    errorReason: "BlockedByClient"
                  });
                } else if (isResponseStage) {
                  await sendNoReply("Fetch.continueResponse", { requestId: ev.requestId });
                } else {
                  await sendNoReply("Fetch.continueRequest", { requestId: ev.requestId });
                }
              } catch {
                // Ignore secondary CDP errors if request already resolved or session closed
              }
            }
          };

          const makeSessionDispatcher = (sendFn, { isChildTarget, rootFrameId }) => {
            const childSessions = new Map();

            const teardownChildSession = (sessionState, reason) => {
              if (!sessionState || sessionState.detached) return;
              sessionState.detached = true;
              sessionState.dispatch = null;
              for (const [pendingId, pending] of sessionState.pendingReplies.entries()) {
                clearTimeout(pending.timer);
                sessionState.pendingReplies.delete(pendingId);
                pending.reject(new Error(reason));
              }
              if (typeof sessionState.disposeChildren === "function") {
                sessionState.disposeChildren(reason);
              }
            };

            const disposeChildren = (reason) => {
              for (const [sid, sessionState] of childSessions.entries()) {
                childSessions.delete(sid);
                teardownChildSession(sessionState, reason);
              }
            };

            const dispatch = (method, params) => {
              if (method === "Fetch.requestPaused") {
                void handlePaused(params, sendFn, { isChildTarget, rootFrameId }).catch(() => {});
                return;
              }
              if (method === "Target.attachedToTarget") {
                const sid = params?.sessionId;
                if (!sid) return;
                const childType = String(params?.targetInfo?.type || "");
                const targetId = String(params?.targetInfo?.targetId || "");
                const isIframeTarget = childType === "iframe";
                const isPageTarget = childType === "page";

                const sessionState = {
                  sessionId: sid,
                  targetId,
                  targetType: childType,
                  detached: false,
                  failed: false,
                  pendingReplies: new Map(),
                  dispatch: null,
                  disposeChildren: null
                };
                childSessions.set(sid, sessionState);

                const childSend = (
                  m,
                  p = {},
                  { awaitReply = true, timeoutMs = childCommandTimeoutMs } = {}
                ) => {
                  const id = nextChildMsgId++;
                  const payload = JSON.stringify({ id, method: m, params: p });
                  if (!awaitReply) {
                    return sendFn(
                      "Target.sendMessageToTarget",
                      { sessionId: sid, message: payload },
                      { awaitReply: false }
                    );
                  }
                  return new Promise((resolveReply, rejectReply) => {
                    if (sessionState.detached || disposed) {
                      rejectReply(new Error(`Child CDP session ${sid} is closed before sending ${m}`));
                      return;
                    }
                    const timer = setTimeout(() => {
                      if (sessionState.pendingReplies.delete(id)) {
                        rejectReply(
                          new Error(
                            `Child CDP command ${m} (id=${id}, session=${sid}) timed out after ${timeoutMs}ms`
                          )
                        );
                      }
                    }, timeoutMs);
                    if (typeof timer.unref === "function") timer.unref();
                    sessionState.pendingReplies.set(id, {
                      method: m,
                      resolve: resolveReply,
                      reject: rejectReply,
                      timer
                    });
                    try {
                      Promise.resolve(
                        sendFn(
                          "Target.sendMessageToTarget",
                          { sessionId: sid, message: payload },
                          { awaitReply: false }
                        )
                      ).catch((transportErr) => {
                        const pending = sessionState.pendingReplies.get(id);
                        if (pending) {
                          clearTimeout(pending.timer);
                          sessionState.pendingReplies.delete(id);
                          rejectReply(transportErr);
                        }
                      });
                    } catch (syncErr) {
                      const pending = sessionState.pendingReplies.get(id);
                      if (pending) {
                        clearTimeout(pending.timer);
                        sessionState.pendingReplies.delete(id);
                        rejectReply(syncErr);
                      }
                    }
                  });
                };

                if (isIframeTarget || isPageTarget) {
                  const childRootFrameId = isPageTarget ? targetId : "";
                  const sub = makeSessionDispatcher(childSend, {
                    isChildTarget: isIframeTarget,
                    rootFrameId: childRootFrameId
                  });
                  sessionState.dispatch = sub.dispatch;
                  sessionState.disposeChildren = sub.disposeChildren;
                }

                void (async () => {
                  if (!(isIframeTarget || isPageTarget)) {
                    if (params?.waitingForDebugger && !disposed && !guardBroken) {
                      await childSend("Runtime.runIfWaitingForDebugger", {}, { awaitReply: false }).catch(
                        () => {}
                      );
                    }
                    return;
                  }
                  try {
                    await childSend("Fetch.enable", {
                      patterns: [
                        { urlPattern: "*", resourceType: "Document", requestStage: "Request" },
                        { urlPattern: "*", resourceType: "Document", requestStage: "Response" }
                      ]
                    });
                    await childSend("Target.setAutoAttach", {
                      autoAttach: true,
                      waitForDebuggerOnStart: true,
                      flatten: false
                    });
                  } catch (setupErr) {
                    // Fail closed: NEVER resume an unguarded child target via Runtime.runIfWaitingForDebugger!
                    sessionState.failed = true;
                    sessionState.dispatch = null;
                    if (!disposed && !sessionState.detached) {
                      recordGuardFailure(setupErr, {
                        sessionId: sid,
                        targetId,
                        targetType: childType
                      });
                      if (isPageTarget && targetId) {
                        await sendFn(
                          "Target.closeTarget",
                          { targetId },
                          { awaitReply: false }
                        ).catch(() => {});
                      }
                    }
                    return;
                  }
                  if (disposed || sessionState.detached || guardBroken) return;
                  if (params?.waitingForDebugger) {
                    await childSend("Runtime.runIfWaitingForDebugger", {}, { awaitReply: false }).catch(
                      () => {}
                    );
                  }
                })();
                return;
              }
              if (method === "Target.detachedFromTarget") {
                const sid = params?.sessionId;
                if (sid && childSessions.has(sid)) {
                  const sessionState = childSessions.get(sid);
                  childSessions.delete(sid);
                  teardownChildSession(sessionState, `Child CDP target detached (${sid})`);
                }
                return;
              }
              if (method === "Target.receivedMessageFromTarget") {
                const child = params?.sessionId ? childSessions.get(params.sessionId) : null;
                if (!child || typeof params?.message !== "string") return;
                let msg;
                try {
                  msg = JSON.parse(params.message);
                } catch {
                  // Ignore malformed CDP message
                  return;
                }
                if (
                  msg &&
                  Object.prototype.hasOwnProperty.call(msg, "id") &&
                  msg.id !== undefined &&
                  msg.id !== null
                ) {
                  const pending = child.pendingReplies.get(msg.id);
                  if (pending) {
                    clearTimeout(pending.timer);
                    child.pendingReplies.delete(msg.id);
                    if (msg.error) {
                      const errCode =
                        msg.error?.code !== undefined ? ` (code ${msg.error.code})` : "";
                      const errMsg =
                        typeof msg.error?.message === "string"
                          ? msg.error.message
                          : JSON.stringify(msg.error);
                      pending.reject(
                        new Error(`Child CDP ${pending.method} failed${errCode}: ${errMsg}`)
                      );
                    } else {
                      pending.resolve(msg.result);
                    }
                  }
                  return;
                }
                if (msg?.method && child.dispatch) {
                  child.dispatch(msg.method, msg.params);
                }
              }
            };

            return { dispatch, disposeChildren };
          };

          const rootSession = makeSessionDispatcher((m, p) => cdp.send(m, p), {
            isChildTarget: false,
            rootFrameId: pageMainFrameId
          });
          record.disposeChildren = rootSession.disposeChildren;
          const rootDispatch = rootSession.dispatch;
          const listeners = {
            "Fetch.requestPaused": (ev) => rootDispatch("Fetch.requestPaused", ev),
            "Target.attachedToTarget": (ev) => rootDispatch("Target.attachedToTarget", ev),
            "Target.detachedFromTarget": (ev) => rootDispatch("Target.detachedFromTarget", ev),
            "Target.receivedMessageFromTarget": (ev) =>
              rootDispatch("Target.receivedMessageFromTarget", ev)
          };
          record.listeners = listeners;
          for (const [eventName, fn] of Object.entries(listeners)) {
            cdp.on(eventName, fn);
          }

          await cdp.send("Fetch.enable", {
            patterns: [
              { urlPattern: "*", resourceType: "Document", requestStage: "Request" },
              { urlPattern: "*", resourceType: "Document", requestStage: "Response" }
            ]
          });
          try {
            await cdp.send("Target.setAutoAttach", {
              autoAttach: true,
              waitForDebuggerOnStart: true,
              flatten: false
            });
          } catch (autoAttachErr) {
            const targetClosed =
              typeof targetPage?.isClosed === "function" && targetPage.isClosed();
            if (!disposed && !targetClosed) {
              const normalizedErr =
                autoAttachErr instanceof Error
                  ? autoAttachErr
                  : new Error(String(autoAttachErr || "Target.setAutoAttach failed"));
              const scope = targetPage === page ? "root" : "popup";
              recordGuardFailure(
                new Error(
                  `CDP Target.setAutoAttach failed on ${scope} page: ${normalizedErr.message}`
                ),
                {
                  scope,
                  method: "Target.setAutoAttach",
                  cause: normalizedErr
                }
              );
            }
          }

          if (disposed) {
            await detachPageCdp(record);
            return null;
          }
          if (!guardBroken) {
            cdpReadyPages.add(targetPage);
          }
          if (typeof targetPage.once === "function") {
            targetPage.once("close", () => {
              cdpReadyPages.delete(targetPage);
              cdpSessions.delete(targetPage);
            });
          }
          return cdp;
        } catch (err) {
          cdpReadyPages.delete(targetPage);
          cdpSessions.delete(targetPage);
          if (cdp) {
            await cdp.detach().catch(() => {});
          }
          throw err;
        }
      })();
      record.promise = promise;
      cdpSessions.set(targetPage, record);
      return promise;
    };

    try {
      await attachCdpToPage(page);

      if (typeof ctx.pages === "function") {
        const existingPages = ctx.pages();
        if (Array.isArray(existingPages)) {
          await Promise.all(
            existingPages
              .filter((p) => p && p !== page)
              .map((p) => attachCdpToPage(p).catch(() => {}))
          );
        }
      }

      const onNewPage = (newPage) => {
        if (disposed) return;
        void attachCdpToPage(newPage).catch(() => {});
      };
      let pageListenerAttached = false;
      if (typeof ctx.on === "function") {
        ctx.on("page", onNewPage);
        pageListenerAttached = true;
      }

      let ctxRouteHandler = null;
      if (typeof ctx.route === "function") {
        ctxRouteHandler = async (route) => {
          const req = typeof route.request === "function" ? route.request() : null;
          const isNav = typeof req?.isNavigationRequest === "function" && req.isNavigationRequest();
          if (!isNav) {
            if (typeof route.fallback === "function") {
              await route.fallback();
            } else {
              await route.continue();
            }
            return;
          }

          let frame = null;
          try {
            frame = typeof req.frame === "function" ? req.frame() : null;
          } catch {
            // Playwright throws req.frame() for brand-new popup navigations issued before the
            // popup Frame is created — treat fail-closed as top-level main frame (isChildFrame=false).
            frame = null;
          }
          const isChildFrame = Boolean(
            frame && typeof frame.parentFrame === "function" && frame.parentFrame()
          );
          let reqPage = null;
          try {
            reqPage = typeof frame?.page === "function" ? frame.page() : null;
          } catch {
            reqPage = null;
          }

          try {
            if (guardBroken) {
              await route.abort("blockedbyclient");
              return;
            }
            const url = typeof req.url === "function" ? req.url() : "";
            if (isBenignInternalFrameUrl(url)) {
              if (typeof route.fallback === "function") {
                await route.fallback();
              } else {
                await route.continue();
              }
              return;
            }
            if (!isAllowedNavTarget(url, isChildFrame)) {
              await route.abort("blockedbyclient");
              return;
            }
            if (reqPage && !cdpReadyPages.has(reqPage)) {
              await attachCdpToPage(reqPage).catch(() => {});
            }
            if (guardBroken) {
              await route.abort("blockedbyclient");
              return;
            }
            // If this is a brand-new popup whose Frame/Page doesn't exist yet (or CDP is not
            // attached to reqPage), enforce the full redirect chain right here before releasing.
            if (!reqPage || !cdpReadyPages.has(reqPage)) {
              await fulfillRouteWithSafeRedirects(route, req, isChildFrame);
              return;
            }
            if (typeof route.fallback === "function") {
              await route.fallback();
            } else {
              await route.continue();
            }
          } catch {
            try {
              await route.abort("blockedbyclient");
            } catch {
              // Ignore secondary abort failure
            }
          }
        };
        await ctx.route("**/*", ctxRouteHandler);
      }

      return attachGuardInspection(async () => {
        disposed = true;
        if (pageListenerAttached) {
          try {
            if (typeof ctx.off === "function") {
              ctx.off("page", onNewPage);
            } else if (typeof ctx.removeListener === "function") {
              ctx.removeListener("page", onNewPage);
            }
          } catch {
            // ignore listener removal failure
          }
        }
        if (ctxRouteHandler && typeof ctx.unroute === "function") {
          try {
            await ctx.unroute("**/*", ctxRouteHandler);
          } catch {
            // ignore unroute failure if context already closed
          }
        }
        const records = [...cdpSessions.values()];
        cdpSessions.clear();
        cdpReadyPages.clear();
        await Promise.all(
          records.map(async (rec) => {
            try {
              await rec.promise.catch(() => {});
            } catch {
              // ignore attach error
            }
            await detachPageCdp(rec);
          })
        );
      });
    } catch {
      disposed = true;
      const records = [...cdpSessions.values()];
      cdpSessions.clear();
      cdpReadyPages.clear();
      await Promise.all(records.map((rec) => detachPageCdp(rec)));
    }
  }

  const routeTarget =
    ctx && typeof ctx.route === "function"
      ? ctx
      : typeof page.route === "function"
        ? page
        : null;
  if (!routeTarget) {
    return attachGuardInspection(async () => {});
  }

  // Fallback for non-Chromium engines or lightweight test mocks without CDP sessions.
  // Prefers BrowserContext.route (covering ALL pages and popups) and handles ALL navigation
  // requests (main-frame AND child-frame), resolving 3xx redirects iteratively inside the handler
  // and injecting/rewriting <base href> on HTML responses when redirects change the document URL.
  const handler = async (route) => {
    const req = typeof route.request === "function" ? route.request() : null;
    const isNav = typeof req?.isNavigationRequest === "function" && req.isNavigationRequest();

    try {
      if (isNav) {
        if (guardBroken) {
          await route.abort("blockedbyclient");
          return;
        }
        let frame = null;
        try {
          frame = typeof req.frame === "function" ? req.frame() : null;
        } catch {
          frame = null;
        }
        const isChildFrame = frame
          ? typeof frame.parentFrame === "function"
            ? Boolean(frame.parentFrame())
            : typeof page.mainFrame === "function"
              ? frame !== page.mainFrame()
              : false
          : false;
        await fulfillRouteWithSafeRedirects(route, req, isChildFrame);
        return;
      }
    } catch {
      try {
        if (isNav) {
          await route.abort("blockedbyclient");
          return;
        }
      } catch {
        // Ignore secondary abort failure
      }
    }
    if (typeof route.fallback === "function") {
      await route.fallback();
    } else {
      await route.continue();
    }
  };
  await routeTarget.route("**/*", handler);
  return attachGuardInspection(async () => {
    if (typeof routeTarget.unroute === "function") {
      try {
        await routeTarget.unroute("**/*", handler);
      } catch {
        // Ignore teardown errors if page/context already closed
      }
    }
  });
}

async function stampVerifiedDocument(page, expectedOrigin, stage) {
  if (!page || typeof page.evaluate !== "function") {
    return null;
  }
  const stampProp = `__resnodeDocGuard_${randomBytes(16).toString("hex")}`;
  let res;
  try {
    res = await page.evaluate(
      ({ prop, expected }) => {
        const actualOrigin = window.location?.origin || "";
        if (actualOrigin !== expected) {
          return { ok: false, reason: "origin_mismatch" };
        }
        if (document[prop] !== true) {
          Object.defineProperty(document, prop, {
            value: true,
            configurable: false,
            enumerable: false,
            writable: false
          });
        }
        return { ok: true };
      },
      { prop: stampProp, expected: expectedOrigin }
    );
  } catch {
    throw new Error(
      `Refusing credential operation at ${stage}: verified registration document navigated before bind`
    );
  }
  if (!res?.ok) {
    throw new Error(
      `Refusing credential operation at ${stage}: verified document origin changed before bind (${res?.reason || "origin_mismatch"})`
    );
  }
  return { stampProp, expectedOrigin };
}

async function assertBoundDocumentIntact(page, docGuard, stage) {
  if (!docGuard || !page || typeof page.evaluate !== "function") return;
  let status;
  try {
    status = await page.evaluate(
      ({ prop, expected }) => ({
        ok: (window.location?.origin || "") === expected && document[prop] === true,
        originMatches: (window.location?.origin || "") === expected,
        tokenMatches: document[prop] === true
      }),
      { prop: docGuard.stampProp, expected: docGuard.expectedOrigin }
    );
  } catch {
    throw new Error(
      `Refusing credential operation at ${stage}: verified registration document navigated or execution context closed`
    );
  }
  if (!status?.ok) {
    const reason = !status?.originMatches ? "origin_mismatch" : "document_changed";
    throw new Error(
      `Refusing credential operation at ${stage}: verified registration document changed (${reason})`
    );
  }
}

function atomicFillElementInDocument(el, { val, expected, prop }) {
  const doc = el?.ownerDocument;
  const win = doc?.defaultView;
  if (!doc || !win || doc !== win.document) {
    return { ok: false, security: true, reason: "document_mismatch" };
  }
  if (typeof window !== "undefined" && doc !== window.document) {
    return { ok: false, security: true, reason: "document_mismatch" };
  }
  if ((win.location?.origin || "") !== expected) {
    return { ok: false, security: true, reason: "origin_mismatch" };
  }
  if (prop && doc[prop] !== true) {
    return { ok: false, security: true, reason: "document_changed" };
  }
  if (el.isConnected === false) {
    return { ok: false, security: false, reason: "disconnected" };
  }
  const tag = String(el.tagName || "").toUpperCase();
  if (tag !== "INPUT" && tag !== "TEXTAREA") {
    return { ok: false, security: false, reason: "not_input" };
  }
  if (el.disabled || el.readOnly || String(el.type || "").toLowerCase() === "hidden") {
    return { ok: false, security: false, reason: "not_editable" };
  }
  const proto =
    tag === "TEXTAREA"
      ? win.HTMLTextAreaElement?.prototype
      : win.HTMLInputElement?.prototype;
  const setter = proto && Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (typeof el.focus === "function") el.focus();
  if (typeof setter === "function") {
    setter.call(el, val);
  } else {
    el.value = val;
  }
  if (typeof el.dispatchEvent === "function") {
    const EventCtor = typeof win.Event === "function" ? win.Event : typeof Event === "function" ? Event : null;
    if (EventCtor) {
      el.dispatchEvent(new EventCtor("input", { bubbles: true }));
      el.dispatchEvent(new EventCtor("change", { bubbles: true }));
    }
  }
  return { ok: true, security: false, reason: "filled" };
}

export async function safeFillFirstMatching(
  page,
  selectors,
  value,
  {
    providerId,
    expectedUrl = null,
    fieldLabel = "registration field",
    _docGuard = null,
    _navGuardInstalled = false
  } = {}
) {
  if (!value) return false;
  if (!providerId) {
    throw new Error(`Refusing credential operation at pre-fill ${fieldLabel}: missing providerId`);
  }
  const stage = `pre-fill ${fieldLabel}`;
  // H3: Verify exact trusted origin before even probing selectors (NEVER inside a swallowing catch).
  const verifiedInitialUrl = assertTrustedRegistrationUrl(page.url(), providerId, stage, {
    expectedUrl
  });
  const expectedOrigin = new URL(verifiedInitialUrl).origin;

  const cleanupNavGuard = _navGuardInstalled
    ? async () => {}
    : await installRegistrationNavGuard(page, providerId, expectedUrl ?? verifiedInitialUrl);

  try {
    cleanupNavGuard.assertHealthy?.(stage);
    const docGuard = _docGuard || (await stampVerifiedDocument(page, expectedOrigin, stage));

    for (const selector of selectors) {
      // H3: Re-verify exact trusted HTTPS origin AND bound document BEFORE probing EVERY selector!
      assertTrustedRegistrationUrl(page.url(), providerId, stage, { expectedUrl });
      await assertBoundDocumentIntact(page, docGuard, stage);

      let locator = null;
      let visible = false;
      try {
        locator = page.locator(selector).first();
        visible = (await locator.count()) > 0 && (await locator.isVisible());
      } catch {
        // Never silently swallow a navigation/origin-drift error during selector probing
        assertTrustedRegistrationUrl(page.url(), providerId, stage, { expectedUrl });
        await assertBoundDocumentIntact(page, docGuard, stage);
        continue;
      }
      if (!visible) continue;

      // H3: Re-verify exact trusted HTTPS origin AND bound document immediately BEFORE filling!
      assertTrustedRegistrationUrl(page.url(), providerId, stage, { expectedUrl });
      await assertBoundDocumentIntact(page, docGuard, stage);

      // H3: Bind credential fill atomically to the verified document in the browser JS execution context.
      if (docGuard && typeof locator.elementHandle === "function") {
        let handle = null;
        try {
          handle = await locator.elementHandle({ timeout: 2_000 });
          if (!handle) {
            assertTrustedRegistrationUrl(page.url(), providerId, stage, { expectedUrl });
            await assertBoundDocumentIntact(page, docGuard, stage);
            continue;
          }
          const fillRes = await handle.evaluate(atomicFillElementInDocument, {
            val: value,
            expected: docGuard.expectedOrigin,
            prop: docGuard.stampProp
          });
          if (fillRes?.ok) return true;
          if (fillRes?.security) {
            throw new Error(
              `Refusing credential operation at ${stage}: bound registration document or origin changed (${fillRes.reason})`
            );
          }
        } catch (err) {
          if (/Refusing credential operation/.test(err?.message || "")) {
            throw err;
          }
          assertTrustedRegistrationUrl(page.url(), providerId, stage, { expectedUrl });
          await assertBoundDocumentIntact(page, docGuard, stage);
        } finally {
          if (handle && typeof handle.dispose === "function") {
            await handle.dispose().catch(() => {});
          }
        }
        continue;
      }

      if (typeof locator.evaluate === "function") {
        try {
          const fillRes = await locator.evaluate(
            atomicFillElementInDocument,
            {
              val: value,
              expected: expectedOrigin,
              prop: docGuard ? docGuard.stampProp : ""
            },
            { timeout: 2_000 }
          );
          if (fillRes?.ok) return true;
          if (fillRes?.security) {
            throw new Error(
              `Refusing credential operation at ${stage}: bound registration document or origin changed (${fillRes.reason})`
            );
          }
        } catch (err) {
          if (/Refusing credential operation/.test(err?.message || "")) {
            throw err;
          }
          assertTrustedRegistrationUrl(page.url(), providerId, stage, { expectedUrl });
          await assertBoundDocumentIntact(page, docGuard, stage);
        }
        continue;
      }

      // Fallback only for minimal test mocks lacking JS evaluation support
      try {
        await locator.fill(value);
        return true;
      } catch {
        assertTrustedRegistrationUrl(page.url(), providerId, stage, { expectedUrl });
        await assertBoundDocumentIntact(page, docGuard, stage);
      }
    }
    return false;
  } finally {
    await cleanupNavGuard();
  }
}

export async function fillRegistrationFields(
  page,
  { providerId, registerUrl, fields = [], _navGuardInstalled = false, _navGuard = null }
) {
  _navGuard?.assertHealthy?.("post-redirect registration page");
  // H3: Re-verify final document URL AFTER navigation & redirects BEFORE autofilling ANY field!
  const verifiedUrl = assertTrustedRegistrationUrl(page.url(), providerId, "post-redirect registration page", {
    expectedUrl: registerUrl
  });
  const expectedOrigin = new URL(verifiedUrl).origin;

  const cleanupNavGuard = _navGuardInstalled
    ? async () => {}
    : await installRegistrationNavGuard(page, providerId, registerUrl ?? verifiedUrl);
  const activeGuard = _navGuard || cleanupNavGuard;
  try {
    const docGuard = await stampVerifiedDocument(
      page,
      expectedOrigin,
      "post-redirect registration page"
    );
    for (const field of fields) {
      if (!field?.value) continue;
      activeGuard?.assertHealthy?.(`pre-fill ${field.label || "registration field"}`);
      await safeFillFirstMatching(page, field.selectors, field.value, {
        providerId,
        expectedUrl: registerUrl,
        fieldLabel: field.label || "registration field",
        _docGuard: docGuard,
        _navGuardInstalled: true
      });
    }
  } finally {
    await cleanupNavGuard();
  }
}

export async function runInteractiveAssist(opts, targets, deps = {}) {
  const candidate = opts.providerId
    ? targets.find((t) => t.providerId === opts.providerId)
    : targets.find((t) => !t.hasAff);

  if (!candidate) {
    console.log("[affiliate-helper] No matching target provider found.");
    return;
  }

  if (!opts.email) {
    throw new Error(
      "Missing registration email. Provide --email <addr>, set AFFILIATE_CONTACT_EMAIL, or configure .local/affiliate-profile.json"
    );
  }

  // H3: Verify exact provider-approved HTTPS origin BEFORE launching browser or writing credentials
  assertTrustedRegistrationUrl(candidate.registerUrl, candidate.providerId, "initial registration URL");

  const registrationEmail = opts.usePlusAlias
    ? generatePlusEmail(opts.email, candidate.providerId)
    : opts.email;
  const phoneToFill = opts.allowPhone ? String(opts.phone || "").trim() : "";

  const { entry } = loadOrCreateVaultCredentials(opts.vaultPath, candidate.providerId, {
    email: registrationEmail,
    phone: phoneToFill
  });

  console.log(`\n[affiliate-helper] Assisting provider: ${candidate.name} (${candidate.providerId})`);
  console.log(`  Panel Type   : ${candidate.panelType}`);
  console.log(`  Register URL : ${candidate.registerUrl}`);
  console.log(`  Portal URL   : ${candidate.affiliatePortalUrl}`);
  console.log(`  Email        : ${redactContactEmail(registrationEmail)}`);
  console.log(
    `  Phone Policy : ${
      opts.allowPhone && phoneToFill
        ? `allowed (${redactPhone(phoneToFill)})`
        : "BLANK (privacy protected)"
    }`
  );
  console.log(`  Overrides    : ${opts.catalogFile}`);
  console.log(`  Vault File   : ${opts.vaultPath} (0600)\n`);

  const browser =
    typeof deps.launchBrowser === "function"
      ? await deps.launchBrowser()
      : await (async () => {
          const { chromium } = await import("playwright-core");
          return launchHeadedBrowser(chromium);
        })();
  const contextOptions = {
    viewport: { width: 1280, height: 860 },
    ...(deps.contextOptions || {})
  };
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();

  const rl =
    typeof deps.createReadline === "function"
      ? deps.createReadline({ page, context, browser, candidate })
      : createInterface({ input: process.stdin, output: process.stdout });
  let cleanupInitialNavGuard = async () => {};
  try {
    // Keep navigation guard ACTIVE across the ENTIRE interactive `--assist` session
    // (initial goto, credential autofill, manual CAPTCHA/form submission, AND optional
    // navigation to candidate.affiliatePortalUrl), allowing ALL exact provider-approved
    // HTTPS origins for candidate.providerId while blocking untrusted origins/redirects.
    cleanupInitialNavGuard = await installRegistrationNavGuard(
      page,
      candidate.providerId,
      null
    );
    await page.goto(candidate.registerUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });

    // H3: Re-verify exact trusted HTTPS origin after redirect AND immediately before EACH field fill!
    // Pre-fill ONLY explicitly configured registration fields; NEVER submit or touch CAPTCHA / Turnstile!
    await fillRegistrationFields(page, {
      providerId: candidate.providerId,
      registerUrl: candidate.registerUrl,
      _navGuardInstalled: true,
      _navGuard: cleanupInitialNavGuard,
      fields: [
        {
          label: "firstName",
          selectors: ['input[name="firstname"]', "#inputFirstName", 'input[name="first_name"]'],
          value: opts.firstName
        },
        {
          label: "lastName",
          selectors: ['input[name="lastname"]', "#inputLastName", 'input[name="last_name"]'],
          value: opts.lastName
        },
        {
          label: "email",
          selectors: ['input[name="email"]', "#inputEmail", 'input[type="email"]'],
          value: entry.email
        },
        {
          label: "password",
          selectors: ['input[name="password"]', "#inputNewPassword1", 'input[type="password"]'],
          value: entry.password
        },
        {
          label: "password2",
          selectors: ['input[name="password2"]', "#inputNewPassword2", 'input[name="password_confirmation"]'],
          value: entry.password
        },
        {
          label: "address1",
          selectors: ['input[name="address1"]', "#inputAddress1"],
          value: opts.address1
        },
        {
          label: "city",
          selectors: ['input[name="city"]', "#inputCity"],
          value: opts.city
        },
        {
          label: "postcode",
          selectors: ['input[name="postcode"]', "#inputPostcode"],
          value: opts.postcode
        },
        {
          label: "phone",
          selectors: ['input[name="phonenumber"]', "#inputPhone", 'input[type="tel"]'],
          value: opts.allowPhone ? phoneToFill : ""
        }
      ]
    });

    console.log("=========================================================================");
    console.log("MANUAL HUMAN VERIFICATION STEP (CAPTCHA / EMAIL OTP NEVER AUTO-BYPASSED):");
    console.log("1. Complete any CAPTCHA / Turnstile, submit registration, and verify OTP.");
    console.log(`2. Open & activate the affiliate portal: ${candidate.affiliatePortalUrl}`);
    console.log("3. Once the referral link (?aff=... or ?affid=...) is visible, press ENTER.");
    console.log("=========================================================================");
    await rl.question("Press ENTER when affiliate portal is open and activated > ");

    const readPageHtmlSafely = async () => {
      try {
        return await page.content();
      } catch {
        if (typeof page.waitForLoadState === "function") {
          await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
        }
        try {
          return await page.content();
        } catch {
          return "";
        }
      }
    };

    let html = await readPageHtmlSafely();
    let extracted = extractAffiliateIdFromHtml(html, page.url(), { provider: candidate.providerId });
    if (
      !extracted.found &&
      candidate.affiliatePortalUrl &&
      page.url() !== candidate.affiliatePortalUrl &&
      isTrustedHttpsProviderUrl(candidate.affiliatePortalUrl, candidate.providerId)
    ) {
      await page.goto(candidate.affiliatePortalUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000
      });
      await rl.question(
        "Navigated to affiliatePortalUrl. Activate if needed, then press ENTER to extract > "
      );
      html = await readPageHtmlSafely();
      extracted = extractAffiliateIdFromHtml(html, page.url(), { provider: candidate.providerId });
    }

    if (extracted.found) {
      let chosen = extracted;
      if (extracted.ambiguous && extracted.candidates.length > 1) {
        console.log("\n[affiliate-helper] Multiple referral candidates found on page:");
        extracted.candidates.forEach((c, idx) => {
          console.log(`  [${idx + 1}] ${c.affParam}=${c.affId} (${c.affUrl || "no landing URL"})`);
        });
        const answer = (
          await rl.question("Select candidate number to save (or 0 to skip) [1] > ")
        ).trim();
        if (answer === "0") {
          console.log("[affiliate-helper] Skipped saving ambiguous affiliate result.");
          return;
        }
        const idx = answer ? Number.parseInt(answer, 10) - 1 : 0;
        if (!Number.isInteger(idx) || idx < 0 || idx >= extracted.candidates.length) {
          console.log("[affiliate-helper] Invalid selection; nothing saved.");
          return;
        }
        chosen = { ...extracted, ...extracted.candidates[idx] };
      }

      // M7: If a referral URL fails exact HTTPS provider-origin trust, discard the ENTIRE extracted result
      // (NEVER retain or save an affId extracted from a rejected/untrusted referral URL!).
      const checked = sanitizeVerifiedAffiliateResult(chosen, candidate.providerId);
      if (!checked.accepted || !checked.result) {
        console.log(
          `[affiliate-helper] Discarded extracted affiliate result (${checked.reason}); nothing saved.`
        );
        return;
      }
      const verifiedResult = checked.result;

      saveVaultAffiliateResult(opts.vaultPath, candidate.providerId, verifiedResult);
      await updateAffiliateTargetsAtomically({
        catalogFile: opts.catalogFile,
        sourceCatalogFile: opts.sourceCatalogFile,
        syncCatalog: opts.syncCatalog,
        patch: {
          providerId: candidate.providerId,
          affId: verifiedResult.affId,
          affParam: verifiedResult.affParam,
          affUrl: verifiedResult.affUrl
        }
      });
      console.log(
        `[affiliate-helper] Extracted ${verifiedResult.affParam}=${verifiedResult.affId}${verifiedResult.affUrl ? ` (${verifiedResult.affUrl})` : ""} and saved to vault + overrides${opts.syncCatalog ? " + source catalog" : ""}!`
      );
    } else {
      console.log(
        "[affiliate-helper] Could not auto-detect trusted ?aff= / ?affid= on current page. Use --set manually if custom."
      );
    }
  } finally {
    try {
      await cleanupInitialNavGuard();
    } catch {
      // ignore nav guard teardown error
    }
    rl.close();
    await browser.close();
  }
}

export async function updateAffiliateTargetsAtomically({
  catalogFile,
  sourceCatalogFile,
  syncCatalog = false,
  patch
}) {
  const resolvedOverrides = resolve(catalogFile);
  if (!syncCatalog || !sourceCatalogFile) {
    return updateAffiliateCatalogEntry({
      catalogFile: resolvedOverrides,
      ...patch
    });
  }
  const resolvedSource = resolve(sourceCatalogFile);
  if (resolvedOverrides === resolvedSource) {
    return updateAffiliateCatalogEntry({
      catalogFile: resolvedOverrides,
      ...patch
    });
  }

  const cleanId = String(patch?.providerId || "").trim();
  if (!cleanId) {
    throw new Error("providerId is required for --set");
  }
  const normalizedPatch = validateCatalogPatch(cleanId, {
    affId: patch.affId,
    affParam: patch.affParam,
    promoCode: patch.promoCode,
    promoLabel: patch.promoLabel,
    affUrl: patch.affUrl
  });

  // Acquire BOTH locks in strict canonical path order so no concurrent writer can interleave
  // or be clobbered by rollback if either lock acquisition or file write fails.
  return withCanonicalTwoFileLocksAsync(resolvedOverrides, resolvedSource, async () => {
    // Validate existing overrides JSON BEFORE mutating the bundled source catalog.
    validateOverrideDocument(
      readStrictJsonFile(resolvedOverrides, () => ({}), "affiliate overrides"),
      resolvedOverrides
    );
    const sourceExisted = existsSync(resolvedSource);
    const priorSourceBytes = sourceExisted ? readFileSync(resolvedSource, "utf8") : null;
    await updateAffiliateCatalogEntryLocked(resolvedSource, cleanId, normalizedPatch);
    try {
      return await updateAffiliateCatalogEntryLocked(resolvedOverrides, cleanId, normalizedPatch);
    } catch (err) {
      // Restore prior source snapshot while STILL holding both locks.
      try {
        if (sourceExisted && priorSourceBytes !== null) {
          writeAtomicFile(resolvedSource, priorSourceBytes);
        } else {
          rmSync(resolvedSource, { force: true });
        }
      } catch {
        // Best-effort rollback if source restore itself fails
      }
      throw err;
    }
  });
}

export async function runAffiliateCli(argv = process.argv.slice(2)) {
  const opts = parseAffiliateCliArgs(argv);

  if (opts.help) {
    console.log(AFFILIATE_CLI_USAGE);
    return { help: true };
  }

  if (opts.mode === "sync-catalog") {
    const syncRes = await syncOverridesToCatalog({
      overridesPath: opts.catalogFile,
      catalogFile: opts.sourceCatalogFile
    });
    console.log(
      `[affiliate-helper] Synced ${syncRes.synced.length} provider override(s) from ${syncRes.overridesPath} -> ${syncRes.catalogFile}`
    );
    return syncRes;
  }

  if (opts.mode === "set") {
    const result = await updateAffiliateTargetsAtomically({
      catalogFile: opts.catalogFile,
      sourceCatalogFile: opts.sourceCatalogFile,
      syncCatalog: opts.syncCatalog,
      patch: {
        providerId: opts.providerId,
        affId: opts.affId,
        affParam: opts.affParam,
        affUrl: opts.affUrl,
        promoCode: opts.promoCode,
        promoLabel: opts.promoLabel
      }
    });
    console.log(
      `[affiliate-helper] Updated ${opts.providerId} in ${result.targetPath}${opts.syncCatalog ? ` + ${opts.sourceCatalogFile}` : ""}: ${JSON.stringify(result.entry)}`
    );
    return result;
  }

  const targets = buildAffiliateTargets({ overridesPath: opts.catalogFile });
  writeAtomicFile(
    opts.outPath,
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        totalProviders: targets.length,
        targets
      },
      null,
      2
    )}\n`
  );

  if (opts.mode === "assist") {
    await runInteractiveAssist(opts, targets);
    return targets;
  }

  printRankedTable(targets, opts.limit);
  console.log(`[affiliate-helper] Wrote ${targets.length} targets to ${opts.outPath}`);
  return targets;
}

function isDirectEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === metaUrl;
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  runAffiliateCli().catch((err) => {
    console.error(`[affiliate-helper] Fatal error: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
