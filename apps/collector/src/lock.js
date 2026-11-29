import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { threadId } from "node:worker_threads";

const DEFAULT_WORKER_HEARTBEAT_STALE_MS = 2_000;
const IN_PROCESS_LOCK_CHAINS = new Map();
const PENDING_RELEASES = new Map();
const ACTIVE_OWNED_TOKENS = new Map();
const ACTIVE_LIVENESS_GUARDS = new Map();
const LIVENESS_GUARD_PREFIX = ".lock-guard.";
const LIVENESS_GUARD_SUFFIX = ".sqlite";
const UNINITIALIZED_GUARD_ORPHAN_AGE_MS = 2_000;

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

function parseGuardPid(filename) {
  const match = String(filename || "").match(/^\.lock-guard\.(\d+)\.\d+\..+\.sqlite$/);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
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
function openLivenessGuard(guardDir, token, nonce) {
  const safeNonce = String(
    nonce || `${Date.now()}.${Math.random().toString(16).slice(2, 10)}`
  ).replace(/[^a-zA-Z0-9._-]/g, "_");
  const guardPath = join(
    guardDir,
    `${LIVENESS_GUARD_PREFIX}${process.pid}.${threadId}.${safeNonce}${LIVENESS_GUARD_SUFFIX}`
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
 * Synchronously probes the state of a per-holder SQLite EXCLUSIVE liveness sentinel.
 * Uses `{ readOnly: true }` so probing a removed sentinel never recreates a ghost file.
 * Returns:
 * - `"invalid"` when `guardPath` is outside `expectedDir` or malformed,
 * - `"absent"` on `ENOENT`,
 * - `"alive"` when locked (`SQLITE_BUSY`) or on non-ENOENT I/O errors,
 * - `"unlocked_initialized"` when `SELECT 1 FROM g LIMIT 1` succeeds (proves table `g`
 *   was created and the holder's EXCLUSIVE lock has been released),
 * - `"uninitialized"` when `no such table: g` (brand-new live contender mid-init or crash).
 */
function probeLivenessGuardState(guardPath, expectedDir) {
  if (!isValidLivenessGuardPath(guardPath, expectedDir)) return "invalid";
  const resolvedGuard = resolve(guardPath);
  try {
    statSync(resolvedGuard);
  } catch (err) {
    if (err?.code === "ENOENT") return "absent";
    return "alive";
  }
  let probeDb = null;
  try {
    probeDb = new DatabaseSync(resolvedGuard, { readOnly: true });
    probeDb.exec("PRAGMA busy_timeout = 0;");
    probeDb.prepare("SELECT 1 FROM g LIMIT 1").get();
    return "unlocked_initialized";
  } catch (err) {
    const msg = String(err?.message || "");
    if (/locked|busy/i.test(msg)) {
      return "alive";
    }
    if (/no such table/i.test(msg)) {
      return "uninitialized";
    }
    if (/unable to open|ENOENT|no such file/i.test(msg)) {
      try {
        statSync(resolvedGuard);
        return "alive";
      } catch (statErr) {
        return statErr?.code === "ENOENT" ? "absent" : "alive";
      }
    }
    return "alive";
  } finally {
    try {
      probeDb?.close();
    } catch {
      // ignore close failure
    }
  }
}

/**
 * Synchronously probes whether the lock holder owning `guardPath` (same-PID sibling
 * worker_thread OR another live OS process) is still alive.
 * Returns `true` when locked/alive (or on non-ENOENT I/O errors), `false` when absent or
 * unlocked (dead), or `null` when `guardPath` is invalid/outside `expectedDir`.
 */
function isLivenessGuardAlive(guardPath, expectedDir) {
  const state = probeLivenessGuardState(guardPath, expectedDir);
  if (state === "invalid") return null;
  return state === "alive";
}

function collectReferencedGuards(db, tableName) {
  const referenced = new Set();
  if (!db) return referenced;
  try {
    const rows = db
      .prepare(`SELECT liveness_guard FROM ${tableName} WHERE liveness_guard IS NOT NULL`)
      .all();
    for (const row of rows) {
      if (typeof row?.liveness_guard === "string" && row.liveness_guard) {
        referenced.add(resolve(row.liveness_guard));
      }
    }
  } catch {
    // Ignore transient busy/closed errors; probeLivenessGuardState protects live guards via OS lock.
  }
  return referenced;
}

/**
 * Safely prunes orphaned `.lock-guard.*.sqlite` files left behind when a waiting
 * worker/process was terminated after opening its guard and before recording it in SQLite.
 */
function pruneOrphanLivenessGuards(guardDir, excludePaths = new Set()) {
  if (!guardDir) return 0;
  let entries;
  try {
    entries = readdirSync(guardDir);
  } catch {
    return 0;
  }
  const excluded = new Set();
  for (const p of excludePaths) {
    if (typeof p === "string" && p) excluded.add(resolve(p));
  }
  for (const activeGuard of ACTIVE_LIVENESS_GUARDS.values()) {
    if (activeGuard?.path) excluded.add(resolve(activeGuard.path));
  }

  let pruned = 0;
  for (const name of entries) {
    if (!name.startsWith(LIVENESS_GUARD_PREFIX) || !name.endsWith(LIVENESS_GUARD_SUFFIX)) {
      continue;
    }
    const candidatePath = resolve(join(guardDir, name));
    if (excluded.has(candidatePath)) continue;

    const embeddedPid = parseGuardPid(name);
    if (embeddedPid !== null && !isPidAlive(embeddedPid)) {
      cleanupLivenessGuardFiles(candidatePath, guardDir);
      pruned += 1;
      continue;
    }

    const state = probeLivenessGuardState(candidatePath, guardDir);
    if (state === "unlocked_initialized") {
      cleanupLivenessGuardFiles(candidatePath, guardDir);
      pruned += 1;
    } else if (state === "uninitialized") {
      try {
        const st = statSync(candidatePath);
        if (Date.now() - st.mtimeMs > UNINITIALIZED_GUARD_ORPHAN_AGE_MS) {
          cleanupLivenessGuardFiles(candidatePath, guardDir);
          pruned += 1;
        }
      } catch {
        // already disappeared or inaccessible
      }
    }
  }
  return pruned;
}

function extractHolderThreadId(holder) {
  if (holder && typeof holder === "object") {
    const rawTid = holder.thread_id ?? holder.threadId;
    if (rawTid !== undefined && rawTid !== null && rawTid !== "") {
      const parsed = Number(rawTid);
      if (Number.isInteger(parsed) && parsed >= 0) return parsed;
    }
  }
  const token = typeof holder === "string" ? holder : holder?.token;
  const match = String(token || "").match(/(?:^|:)tid=(\d+)(?::|$)/);
  if (match) return Number(match[1]);
  return null;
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

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error(`Short write while creating lock file (${offset}/${buf.length} bytes)`);
    }
    offset += written;
  }
}

function openPublishLockDb(dbPath, busyTimeoutMs = 500) {
  const safeBusy = Math.max(50, Math.min(5000, Math.round(busyTimeoutMs)));
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA busy_timeout = ${safeBusy};
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS publish_locks (
        name TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        thread_id INTEGER,
        token TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        heartbeat_at INTEGER,
        liveness_guard TEXT
      );
    `);
    const cols = db.prepare("PRAGMA table_info(publish_locks)").all();
    for (const [colName, colType] of [
      ["thread_id", "INTEGER"],
      ["heartbeat_at", "INTEGER"],
      ["liveness_guard", "TEXT"]
    ]) {
      if (!cols.some((c) => c.name === colName)) {
        try {
          db.exec(`ALTER TABLE publish_locks ADD COLUMN ${colName} ${colType};`);
        } catch (alterErr) {
          if (!/duplicate column name/i.test(String(alterErr?.message || ""))) {
            throw alterErr;
          }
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

/**
 * Inspects a legacy/external lock file at `lockPath`.
 * Never evicts a live external PID based on age; only dead PIDs, same-PID
 * dead-incarnation leftovers, exited/terminated sibling worker_threads whose
 * heartbeat expired (or whose SQLite lock token was already reclaimed), or
 * corrupt/empty files older than `initGraceMs` are marked reclaimable.
 */
function inspectExternalLockFile(
  lockPath,
  initGraceMs,
  activeToken,
  {
    workerHeartbeatStaleMs = DEFAULT_WORKER_HEARTBEAT_STALE_MS,
    reclaimedTokens = null,
    guardDir = null
  } = {}
) {
  let st;
  try {
    st = lstatSync(lockPath);
  } catch (err) {
    if (err?.code === "ENOENT") return { absent: true, reclaimable: false, ino: null };
    throw err;
  }

  if (!st.isFile()) {
    return { absent: false, reclaimable: false, ino: st.ino };
  }

  let raw;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { absent: true, reclaimable: false, ino: null };
    // Fail closed on EACCES / EIO / EMFILE etc.: NEVER evict an unreadable lock file by age!
    return { absent: false, reclaimable: false, ino: st.ino };
  }

  try {
    if (!raw.trim()) {
      // Empty file may be an external caller still initializing; never evict within initGraceMs!
      const fileAge = Date.now() - st.mtimeMs;
      return { absent: false, reclaimable: fileAge > initGraceMs, ino: st.ino };
    }
    const existing = JSON.parse(raw);
    const rawPid = existing?.pid;
    const holderPid =
      typeof rawPid === "number"
        ? rawPid
        : typeof rawPid === "string" && /^[1-9]\d*$/.test(rawPid.trim())
          ? Number(rawPid.trim())
          : NaN;
    if (
      !existing ||
      typeof existing !== "object" ||
      Array.isArray(existing) ||
      !Number.isInteger(holderPid) ||
      holderPid <= 0
    ) {
      const fileAge = Date.now() - st.mtimeMs;
      return { absent: false, reclaimable: fileAge > initGraceMs, ino: st.ino };
    }
    const holderToken = existing?.token ?? null;
    const holderTid = extractHolderThreadId(existing);
    const holderGuard = typeof existing?.livenessGuard === "string" ? existing.livenessGuard : null;
    const isDeadPid = !isPidAlive(holderPid);
    const isSameThread = holderTid !== null ? holderTid === threadId : threadId === 0;
    const isDeadSamePidIncarnation =
      holderPid === process.pid && isSameThread && holderToken !== activeToken;
    const isReclaimedHolder = Boolean(holderToken && reclaimedTokens?.has(holderToken));
    const lastBeat = Math.max(
      Number(existing?.heartbeatAt) || 0,
      Number(existing?.acquiredAt) || 0,
      Number(st.mtimeMs) || 0
    );
    let isDeadWorker = false;
    if (holderPid === process.pid && !isSameThread) {
      const guardAlive =
        holderGuard && guardDir ? isLivenessGuardAlive(holderGuard, guardDir) : null;
      if (guardAlive !== null) {
        isDeadWorker = !guardAlive;
      } else {
        isDeadWorker = lastBeat > 0 && Date.now() - lastBeat > workerHeartbeatStaleMs;
      }
    } else if (holderPid !== process.pid && holderGuard && guardDir) {
      const guardAlive = isLivenessGuardAlive(holderGuard, guardDir);
      if (guardAlive !== null) {
        isDeadWorker = !guardAlive;
      }
    }
    return {
      absent: false,
      reclaimable:
        isDeadPid || isDeadSamePidIncarnation || isReclaimedHolder || isDeadWorker,
      ino: st.ino,
      token: holderToken,
      livenessGuard: holderGuard
    };
  } catch {
    // Partial write or malformed JSON: wait out initGraceMs before treating as abandoned corrupt file
    const fileAge = Date.now() - st.mtimeMs;
    return { absent: false, reclaimable: fileAge > initGraceMs, ino: st.ino };
  }
}

async function acquireSqlitePublishLock(
  dbPath,
  lockName,
  {
    timeoutMs = 60_000,
    retryMs = 50,
    workerHeartbeatStaleMs = DEFAULT_WORKER_HEARTBEAT_STALE_MS
  } = {}
) {
  const safeWorkerStaleMs = Math.max(
    100,
    Number(workerHeartbeatStaleMs) || DEFAULT_WORKER_HEARTBEAT_STALE_MS
  );
  const heartbeatIntervalMs = Math.max(20, Math.min(500, Math.floor(safeWorkerStaleMs / 4)));
  const resolvedDbPath = resolve(dbPath);
  const dbDir = dirname(resolvedDbPath);
  mkdirSync(dbDir, { recursive: true });
  const canonicalDbDir = realpathSync(dbDir);
  const canonicalDbPath = join(canonicalDbDir, basename(resolvedDbPath));
  const mutexKey = `${canonicalDbPath}::${lockName}`;
  const deadline = Date.now() + timeoutMs;

  const drainPendingRelease = async () => {
    while (PENDING_RELEASES.has(mutexKey)) {
      const pending = PENDING_RELEASES.get(mutexKey);
      const remaining = Math.max(50, deadline - Date.now());
      if (!pending || pending.tryRelease(Math.min(200, remaining), 1)) {
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for single-writer publish lock: ${lockName}`);
      }
      await delay(retryMs);
    }
  };

  await drainPendingRelease();

  // Serialize contending callers within the same Node process first so same-PID
  // concurrent runs never race on PID-liveness or same-PID incarnation reclamation.
  const priorChain = IN_PROCESS_LOCK_CHAINS.get(mutexKey);
  let nextResolve;
  const myGate = new Promise((res) => {
    nextResolve = res;
  });
  const chained = (priorChain || Promise.resolve()).then(() => myGate);
  IN_PROCESS_LOCK_CHAINS.set(mutexKey, chained);

  if (priorChain) {
    const remainingMs = Math.max(0, deadline - Date.now());
    let waitTimer;
    const waited = await Promise.race([
      priorChain.then(() => "ok"),
      new Promise((res) => {
        waitTimer = setTimeout(() => res("timeout"), remainingMs);
      })
    ]);
    clearTimeout(waitTimer);
    if (waited === "timeout") {
      nextResolve();
      if (IN_PROCESS_LOCK_CHAINS.get(mutexKey) === chained) {
        IN_PROCESS_LOCK_CHAINS.delete(mutexKey);
      }
      throw new Error(`Timed out waiting for single-writer publish lock: ${lockName}`);
    }
  }

  let releasedInProcess = false;
  const releaseInProcess = () => {
    if (releasedInProcess) return;
    releasedInProcess = true;
    nextResolve();
    if (IN_PROCESS_LOCK_CHAINS.get(mutexKey) === chained) {
      IN_PROCESS_LOCK_CHAINS.delete(mutexKey);
    }
  };

  const nonce = `${process.pid}.${threadId}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}`;
  const token = `pid=${process.pid}:tid=${threadId}:${nonce}`;
  const reclaimedTokens = new Set();
  let db = null;
  let selectStmt = null;
  let upsertStmt = null;
  let livenessGuard = null;
  let acquired = false;

  const isRowReclaimable = (row) => {
    if (!row) return true;
    const rowPid = Number(row.pid);
    if (!isPidAlive(rowPid)) return true;
    // After passing IN_PROCESS_LOCK_CHAINS and draining PENDING_RELEASES:
    // 1. A leftover row with our own PID AND THIS EXACT threadId whose token is not actively
    //    held here is a dead prior incarnation and may be reclaimed immediately.
    // 2. Any other live holder (sibling worker_thread in this PID OR a worker_thread/holder in
    //    another live OS process) carries a kernel-backed SQLite EXCLUSIVE `liveness_guard` that
    //    stays locked even during synchronous Atomics.wait/CPU work and is released immediately
    //    by Node C++ Environment teardown on normal exit, process.exit(), or worker.terminate().
    // 3. Legacy rows without `liveness_guard`: same-PID siblings fall back safely to `heartbeat_at`
    //    expiry; live external PIDs without `liveness_guard` are NEVER evicted by age/heartbeat.
    if (rowPid === process.pid) {
      const holderTid = extractHolderThreadId(row);
      const isSameThread = holderTid !== null ? holderTid === threadId : threadId === 0;
      if (isSameThread) {
        return row.token !== ACTIVE_OWNED_TOKENS.get(mutexKey);
      }
      if (typeof row.liveness_guard === "string" && row.liveness_guard) {
        const guardAlive = isLivenessGuardAlive(row.liveness_guard, canonicalDbDir);
        if (guardAlive !== null) {
          return !guardAlive;
        }
      }
      const lastBeat = Number(row.heartbeat_at ?? row.acquired_at ?? 0);
      if (Number.isFinite(lastBeat) && Date.now() - lastBeat > safeWorkerStaleMs) {
        return true;
      }
      return false;
    }
    if (typeof row.liveness_guard === "string" && row.liveness_guard) {
      const guardAlive = isLivenessGuardAlive(row.liveness_guard, canonicalDbDir);
      if (guardAlive !== null) {
        return !guardAlive;
      }
    }
    return false;
  };

  try {
    await drainPendingRelease();

    while (!acquired) {
      const remaining = Math.max(50, deadline - Date.now());
      if (!db) {
        try {
          db = openPublishLockDb(canonicalDbPath, Math.min(500, remaining));
          selectStmt = db.prepare(
            "SELECT pid, thread_id, token, acquired_at, heartbeat_at, liveness_guard FROM publish_locks WHERE name = ?"
          );
          upsertStmt = db.prepare(
            "INSERT OR REPLACE INTO publish_locks (name, pid, thread_id, token, acquired_at, heartbeat_at, liveness_guard) VALUES (?, ?, ?, ?, ?, ?, ?)"
          );
        } catch (err) {
          const msg = String(err?.message || "");
          if (!/locked|busy/i.test(msg)) throw err;
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for single-writer publish lock: ${lockName}`);
          }
          await delay(retryMs);
          continue;
        }
      }

      let candidateFree = false;
      try {
        const peek = selectStmt.get(lockName);
        candidateFree = isRowReclaimable(peek);
      } catch (err) {
        const msg = String(err?.message || "");
        if (!/locked|busy/i.test(msg)) throw err;
      }

      if (candidateFree) {
        if (!livenessGuard) {
          livenessGuard = openLivenessGuard(canonicalDbDir, token, nonce);
        }
        let inTx = false;
        let reclaimedGuardPath = null;
        try {
          db.exec("BEGIN IMMEDIATE");
          inTx = true;
          const existing = selectStmt.get(lockName);
          if (isRowReclaimable(existing)) {
            if (existing?.token) {
              reclaimedTokens.add(existing.token);
            }
            if (existing?.liveness_guard && existing.liveness_guard !== livenessGuard.path) {
              reclaimedGuardPath = existing.liveness_guard;
            }
            const now = Date.now();
            upsertStmt.run(lockName, process.pid, threadId, token, now, now, livenessGuard.path);
            db.exec("COMMIT");
            inTx = false;
            ACTIVE_OWNED_TOKENS.set(mutexKey, token);
            acquired = true;
            if (reclaimedGuardPath) {
              cleanupLivenessGuardFiles(reclaimedGuardPath, canonicalDbDir);
            }
            const referencedAfterAcquire = collectReferencedGuards(db, "publish_locks");
            referencedAfterAcquire.add(resolve(livenessGuard.path));
            pruneOrphanLivenessGuards(canonicalDbDir, referencedAfterAcquire);
            break;
          }
          db.exec("ROLLBACK");
          inTx = false;
        } catch (err) {
          if (inTx) {
            try {
              db.exec("ROLLBACK");
            } catch {
              // ignore rollback failure
            }
          }
          const msg = String(err?.message || "");
          if (!/locked|busy/i.test(msg)) throw err;
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for single-writer publish lock: ${lockName}`);
      }
      await delay(retryMs);
    }
  } catch (acquireErr) {
    livenessGuard?.close({ unlink: true });
    try {
      db?.close();
    } catch {
      // ignore close failure
    }
    releaseInProcess();
    throw acquireErr;
  }

  const deleteOwnedStmt = db.prepare("DELETE FROM publish_locks WHERE name = ? AND token = ?");
  const heartbeatStmt = db.prepare(
    "UPDATE publish_locks SET heartbeat_at = ? WHERE name = ? AND token = ?"
  );
  let released = false;
  let retryTimer = null;
  let heartbeatTimer = null;
  let retryCount = 0;
  let lastReleaseErr = null;
  let mirrorHooks = null;

  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  heartbeatTimer = setInterval(() => {
    if (released) return;
    try {
      const now = Date.now();
      heartbeatStmt.run(now, lockName, token);
      mirrorHooks?.touch?.(now);
    } catch {
      // Ignore transient busy/closed errors; next interval retries.
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  const onProcessExit = () => {
    if (released) return;
    stopHeartbeat();
    try {
      mirrorHooks?.cleanup?.();
    } catch {
      // ignore mirror cleanup failure during exit
    }
    pendingEntry.tryRelease(500, 3);
    livenessGuard?.close({ unlink: released });
  };
  process.once("exit", onProcessExit);

  const pendingEntry = {
    tryRelease(busyMs = 50, attempts = 1) {
      if (released) return true;
      stopHeartbeat();
      const safeBusy = Math.max(50, Math.min(5_000, Math.round(busyMs)));
      const maxTries = Math.max(1, Math.round(attempts));
      let committed = false;
      lastReleaseErr = null;
      try {
        db.exec(`PRAGMA busy_timeout = ${safeBusy};`);
        for (let attempt = 0; attempt < maxTries; attempt += 1) {
          let inTx = false;
          try {
            db.exec("BEGIN IMMEDIATE");
            inTx = true;
            deleteOwnedStmt.run(lockName, token);
            db.exec("COMMIT");
            inTx = false;
            committed = true;
            break;
          } catch (err) {
            lastReleaseErr = err;
            if (inTx) {
              try {
                db.exec("ROLLBACK");
              } catch {
                // ignore
              }
            }
            if (!/locked|busy/i.test(String(err?.message || ""))) {
              break;
            }
          }
        }
      } catch (err) {
        lastReleaseErr = err;
      }

      if (!committed) return false;

      released = true;
      process.off("exit", onProcessExit);
      if (ACTIVE_OWNED_TOKENS.get(mutexKey) === token) {
        ACTIVE_OWNED_TOKENS.delete(mutexKey);
      }
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (PENDING_RELEASES.get(mutexKey) === pendingEntry) {
        PENDING_RELEASES.delete(mutexKey);
      }
      livenessGuard?.close({ unlink: true });
      const referencedAfterRelease = collectReferencedGuards(db, "publish_locks");
      pruneOrphanLivenessGuards(canonicalDbDir, referencedAfterRelease);
      try {
        db.close();
      } catch {
        // ignore
      }
      releaseInProcess();
      return true;
    }
  };

  const scheduleDeferredRelease = () => {
    if (released || retryTimer) return;
    PENDING_RELEASES.set(mutexKey, pendingEntry);
    const delayMs = retryCount < 10 ? 100 : 200;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (released) return;
      retryCount += 1;
      if (pendingEntry.tryRelease(50, 1)) return;
      if (/locked|busy/i.test(String(lastReleaseErr?.message || ""))) {
        scheduleDeferredRelease();
      }
    }, delayMs);
    retryTimer.unref?.();
  };

  const release = () => {
    if (released) return;
    stopHeartbeat();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (pendingEntry.tryRelease(1_000, 5)) return;
    if (/locked|busy/i.test(String(lastReleaseErr?.message || ""))) {
      scheduleDeferredRelease();
    } else {
      PENDING_RELEASES.set(mutexKey, pendingEntry);
    }
  };

  const setMirrorHooks = (hooksObj) => {
    mirrorHooks = hooksObj;
  };

  return {
    token,
    nonce,
    livenessGuardPath: livenessGuard?.path || null,
    release,
    deadline,
    reclaimedTokens,
    setMirrorHooks
  };
}

/**
 * Single-writer exclusive lock protecting publish transactions,
 * pre-cycle reconciliation, --seed-v2-from-v1, and snapshot GC.
 *
 * Uses kernel-serialized SQLite `BEGIN IMMEDIATE` PID-liveness locking with
 * in-process mutex serialization, same-PID incarnation reclamation, process-exit
 * cleanup, and sibling worker_thread heartbeats so a live publishing process or
 * worker thread can NEVER lose its lock due to age while exited/terminated
 * workers never strand locks.
 */
export async function withPublishLock(
  lockPath,
  action,
  {
    timeoutMs = 60_000,
    retryMs = 50,
    staleMs = 15 * 60_000,
    initGraceMs = Math.min(staleMs, 10_000),
    workerHeartbeatStaleMs = DEFAULT_WORKER_HEARTBEAT_STALE_MS,
    hooks = null
  } = {}
) {
  const safeWorkerStaleMs = Math.max(
    100,
    Number(workerHeartbeatStaleMs) || DEFAULT_WORKER_HEARTBEAT_STALE_MS
  );
  const rawLockPath = resolve(lockPath);
  const rawLockDir = dirname(rawLockPath);
  mkdirSync(rawLockDir, { recursive: true });
  const lockDir = realpathSync(rawLockDir);
  const lockName = basename(rawLockPath);
  const resolvedLockPath = join(lockDir, lockName);

  const dbPath = join(lockDir, ".publish-locks.sqlite");
  const sqliteLock = await acquireSqlitePublishLock(dbPath, lockName, {
    timeoutMs,
    retryMs,
    workerHeartbeatStaleMs: safeWorkerStaleMs
  });
  const { token, nonce, livenessGuardPath, deadline, reclaimedTokens } = sqliteLock;

  let acquiredIno = null;
  let linkedMirrorFile = false;

  const cleanupMirrorFile = () => {
    if (!linkedMirrorFile) return;
    linkedMirrorFile = false;
    try {
      const st = statSync(resolvedLockPath);
      if (st.ino === acquiredIno) {
        const current = JSON.parse(readFileSync(resolvedLockPath, "utf8"));
        if (current?.token === token) {
          unlinkSync(resolvedLockPath);
        }
      }
    } catch {
      // Already cleaned or absent
    }
  };

  const touchMirrorFile = (nowMs) => {
    if (!linkedMirrorFile) return;
    try {
      const st = statSync(resolvedLockPath);
      if (st.ino === acquiredIno) {
        const d = new Date(nowMs);
        utimesSync(resolvedLockPath, d, d);
      }
    } catch {
      // ignore transient stat/utimes error
    }
  };

  try {
    // Coordinate with any external/legacy caller holding `lockPath` directly,
    // then mirror our lock token via tmp + atomic link(2) while holding the SQLite lock.
    while (!linkedMirrorFile) {
      const tmpPath = `${resolvedLockPath}.tmp.${nonce}`;
      try {
        const fd = openSync(tmpPath, "wx", 0o600);
        try {
          const now = Date.now();
          const body = Buffer.from(
            JSON.stringify({
              pid: process.pid,
              threadId,
              token,
              acquiredAt: now,
              heartbeatAt: now,
              livenessGuard: livenessGuardPath
            }),
            "utf8"
          );
          writeAllSync(fd, body);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }

        if (hooks?.beforeLink) {
          await hooks.beforeLink({ tmpPath, lockPath: resolvedLockPath });
        }

        linkSync(tmpPath, resolvedLockPath);
        acquiredIno = statSync(resolvedLockPath).ino;
        linkedMirrorFile = true;
        sqliteLock.setMirrorHooks({ cleanup: cleanupMirrorFile, touch: touchMirrorFile });
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;

        const observed = inspectExternalLockFile(resolvedLockPath, initGraceMs, token, {
          workerHeartbeatStaleMs: safeWorkerStaleMs,
          reclaimedTokens,
          guardDir: lockDir
        });
        if (observed.absent) continue;

        if (observed.reclaimable) {
          try {
            const st = lstatSync(resolvedLockPath);
            if (st.isFile() && st.ino === observed.ino) {
              unlinkSync(resolvedLockPath);
              if (observed.livenessGuard && observed.livenessGuard !== livenessGuardPath) {
                cleanupLivenessGuardFiles(observed.livenessGuard, lockDir);
              }
            }
          } catch (unlinkErr) {
            if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
          }
          continue;
        }

        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for single-writer publish lock: ${lockPath}`);
        }
        await delay(retryMs);
      } finally {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Temp staging file already removed
        }
      }
    }

    if (hooks?.afterAcquire) {
      await hooks.afterAcquire({ lockPath: resolvedLockPath, token, ino: acquiredIno });
    }

    return await action();
  } finally {
    cleanupMirrorFile();
    sqliteLock.release();
  }
}
