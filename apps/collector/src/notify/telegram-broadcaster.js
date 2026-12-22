import { randomBytes } from "node:crypto";
import fs, {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { threadId } from "node:worker_threads";
import {
  DEFAULT_COMMUNITY_CONFIG,
  classifyProduct,
  describePricing,
  escapeHtml,
  formatCny,
  formatEventDelta,
  getAffiliateMeta,
  isExcludedDomesticEvent,
  isExcludedNonVpsRecord,
  isTrustedProviderUrl,
  monthlyCny,
  providerBaseWeight,
  resolveProvider,
  safeUrl
} from "@resnode-radar/contracts";

const projectRoot = fileURLToPath(new URL("../../../../", import.meta.url));

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_PUSHED_IDS = 2_000;
const INITIAL_WINDOW_MS = 35 * 60 * 1000;
const DEFAULT_MAX_EVENT_AGE_MS = 2 * 60 * 60 * 1000;
const INITIAL_MAX_ITEMS = 6;
const SINGLE_CARD_THRESHOLD = 5;

const SENSITIVE_TERMS_RE =
  /翻墙|科学上网|梯子|机场|shadowsocks|v2ray|vmess|vless|trojan|clash|hysteria|tuic|ssr|\bvpn\b|gfw|绕过封锁|破网|穿墙/gi;

export function beijingDayKey(nowMs = Date.now()) {
  const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(ts + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function sanitizeComplianceText(input) {
  return String(input ?? "")
    .replace(/[\uFEFF\uFFFE\uFFFF\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(SENSITIVE_TERMS_RE, "网络服务")
    .replace(/\s+/g, " ")
    .trim();
}

function writeAtomicStateJson(filePath, data) {
  mkdirSync(dirname(resolve(filePath)), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

export function beijingClockLabel(nowMs = Date.now()) {
  const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(ts + SHANGHAI_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

export function beijingHour(nowMs = Date.now()) {
  const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(ts + SHANGHAI_OFFSET_MS).getUTCHours();
}

function normalizeBroadcasterStateObject(raw) {
  const perTarget = {};
  if (raw?.lastPublicDigestDays && typeof raw.lastPublicDigestDays === "object" && !Array.isArray(raw.lastPublicDigestDays)) {
    for (const [k, v] of Object.entries(raw.lastPublicDigestDays)) {
      if (typeof k === "string" && k && typeof v === "string" && v) {
        perTarget[k] = v;
      }
    }
  }
  return {
    exists: true,
    eventBaselineInitialized: raw?.eventBaselineInitialized !== false,
    pushedEventIds: Array.isArray(raw?.pushedEventIds)
      ? raw.pushedEventIds.filter((id) => typeof id === "string" && id.length > 0)
      : [],
    lastDailyBriefDay:
      typeof raw?.lastDailyBriefDay === "string" ? raw.lastDailyBriefDay : null,
    lastPublicDigestDay:
      typeof raw?.lastPublicDigestDay === "string" ? raw.lastPublicDigestDay : null,
    legacyScalarPublicDigestDay:
      typeof raw?.legacyScalarPublicDigestDay === "string" ? raw.legacyScalarPublicDigestDay : null,
    lastPublicDigestDays: perTarget
  };
}

function parseStrictTelegramStateJson(filePath, rawInput) {
  const text = Buffer.isBuffer(rawInput) ? rawInput.toString("utf8") : String(rawInput ?? "");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Corrupt Telegram broadcaster state ${filePath}: malformed JSON (${err?.message || err})`,
      { cause: err }
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Corrupt Telegram broadcaster state ${filePath}: expected a JSON object`);
  }
  return normalizeBroadcasterStateObject(parsed);
}

function loadBroadcasterState(stateFilePath) {
  let rawText;
  try {
    rawText = readFileSync(stateFilePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        exists: false,
        eventBaselineInitialized: false,
        pushedEventIds: [],
        lastDailyBriefDay: null,
        lastPublicDigestDay: null,
        legacyScalarPublicDigestDay: null,
        lastPublicDigestDays: {}
      };
    }
    throw new Error(
      `Failed to read Telegram broadcaster state ${stateFilePath}: ${err?.message || err}`,
      { cause: err }
    );
  }
  try {
    const raw = JSON.parse(rawText);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Expected JSON object");
    }
    return normalizeBroadcasterStateObject(raw);
  } catch {
    return {
      exists: false,
      eventBaselineInitialized: false,
      pushedEventIds: [],
      lastDailyBriefDay: null,
      lastPublicDigestDay: null,
      legacyScalarPublicDigestDay: null,
      lastPublicDigestDays: {}
    };
  }
}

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

function openStateLockDb(dbPath, busyTimeoutMs = 500) {
  const safeBusy = Math.max(50, Math.min(5000, Math.round(busyTimeoutMs)));
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA busy_timeout = ${safeBusy};
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS state_locks (
        name TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        thread_id INTEGER,
        token TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        heartbeat_at INTEGER,
        liveness_guard TEXT
      );
    `);
    const cols = db.prepare("PRAGMA table_info(state_locks)").all();
    for (const [colName, colType] of [
      ["thread_id", "INTEGER"],
      ["heartbeat_at", "INTEGER"],
      ["liveness_guard", "TEXT"]
    ]) {
      if (!cols.some((c) => c.name === colName)) {
        try {
          db.exec(`ALTER TABLE state_locks ADD COLUMN ${colName} ${colType};`);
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
 * Kernel-serialized process-lifetime exclusive lock backed by SQLite `BEGIN IMMEDIATE`
 * (POSIX fcntl locking inside libsqlite3) plus an in-process async mutex.
 *
 * Eliminates user-space stat+unlink TOCTOU races completely:
 * - Never evicts a lock whose owning OS PID is alive.
 * - Dead-PID reclamation and release compare-and-delete run inside atomic transactions.
 * - Process exit hooks release locks immediately on normal/process.exit() worker exit,
 *   and sibling worker_thread heartbeats reclaim locks after abrupt worker.terminate()
 *   without ever evicting a live worker thread.
 */
export async function acquireStateLock(
  stateDir,
  {
    lockName = ".tg-broadcast.lock",
    timeoutMs = 5_000,
    workerHeartbeatStaleMs = DEFAULT_WORKER_HEARTBEAT_STALE_MS
  } = {}
) {
  const safeWorkerStaleMs = Math.max(
    100,
    Number(workerHeartbeatStaleMs) || DEFAULT_WORKER_HEARTBEAT_STALE_MS
  );
  const heartbeatIntervalMs = Math.max(20, Math.min(500, Math.floor(safeWorkerStaleMs / 4)));
  const resolvedStateDir = resolve(stateDir);
  mkdirSync(resolvedStateDir, { recursive: true });
  const canonicalStateDir = realpathSync(resolvedStateDir);
  const dbPath = join(canonicalStateDir, ".state-locks.sqlite");
  const mutexKey = `${dbPath}::${lockName}`;
  const deadline = Date.now() + timeoutMs;

  const drainPendingRelease = async () => {
    while (PENDING_RELEASES.has(mutexKey)) {
      const pending = PENDING_RELEASES.get(mutexKey);
      const remaining = Math.max(50, deadline - Date.now());
      if (!pending || pending.tryRelease(Math.min(200, remaining), 1)) {
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for exclusive state lock ${lockName}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  // If a prior lock holder in this process threw during release() due to transient
  // SQLite contention, proactively finish its pending DELETE before waiting in line.
  await drainPendingRelease();

  // Serialize contending callers within the same Node process first so same-PID
  // concurrent runs never compete on PID-liveness checks or overtake an in-flight send.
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
      throw new Error(`Timed out waiting for exclusive state lock ${lockName}`);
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

  const nonce = `${Date.now()}.${Math.random().toString(16).slice(2, 10)}`;
  const token = `pid=${process.pid}:tid=${threadId}:${nonce}`;
  let db = null;
  let selectStmt = null;
  let upsertStmt = null;
  let livenessGuard = null;
  let acquired = false;

  const isRowReclaimable = (row) => {
    if (!row) return true;
    const rowPid = Number(row.pid);
    if (!isPidAlive(rowPid)) return true;
    // Once a caller has passed IN_PROCESS_LOCK_CHAINS and drained PENDING_RELEASES:
    // 1. A leftover row with our own PID AND THIS EXACT threadId whose token is not held
    //    here is a dead prior incarnation and may be reclaimed immediately.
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
        const guardAlive = isLivenessGuardAlive(row.liveness_guard, canonicalStateDir);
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
      const guardAlive = isLivenessGuardAlive(row.liveness_guard, canonicalStateDir);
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
          db = openStateLockDb(dbPath, Math.min(500, remaining));
          selectStmt = db.prepare(
            "SELECT pid, thread_id, token, acquired_at, heartbeat_at, liveness_guard FROM state_locks WHERE name = ?"
          );
          upsertStmt = db.prepare(
            "INSERT OR REPLACE INTO state_locks (name, pid, thread_id, token, acquired_at, heartbeat_at, liveness_guard) VALUES (?, ?, ?, ?, ?, ?, ?)"
          );
        } catch (err) {
          const msg = String(err?.message || "");
          if (!/locked|busy/i.test(msg)) throw err;
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for exclusive state lock ${lockName}`);
          }
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
      }

      // Fast read-only check before acquiring a write transaction so polling waiters
      // never contend with an active holder's release().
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
          livenessGuard = openLivenessGuard(canonicalStateDir, token, nonce);
        }
        let inTx = false;
        let reclaimedGuardPath = null;
        try {
          db.exec("BEGIN IMMEDIATE");
          inTx = true;
          const existing = selectStmt.get(lockName);
          if (isRowReclaimable(existing)) {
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
              cleanupLivenessGuardFiles(reclaimedGuardPath, canonicalStateDir);
            }
            const referencedAfterAcquire = collectReferencedGuards(db, "state_locks");
            referencedAfterAcquire.add(resolve(livenessGuard.path));
            pruneOrphanLivenessGuards(canonicalStateDir, referencedAfterAcquire);
            break;
          }
          db.exec("ROLLBACK");
          inTx = false;
        } catch (err) {
          if (inTx) {
            try {
              db.exec("ROLLBACK");
            } catch {
              // ignore rollback error
            }
          }
          const msg = String(err?.message || "");
          if (!/locked|busy/i.test(msg)) {
            throw err;
          }
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for exclusive state lock ${lockName}`);
      }
      await new Promise((r) => setTimeout(r, 50));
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

  const checkStmt = db.prepare("SELECT pid, thread_id, token FROM state_locks WHERE name = ?");
  const deleteOwnedStmt = db.prepare("DELETE FROM state_locks WHERE name = ? AND token = ?");
  const heartbeatStmt = db.prepare(
    "UPDATE state_locks SET heartbeat_at = ? WHERE name = ? AND token = ?"
  );
  let released = false;
  let retryTimer = null;
  let heartbeatTimer = null;
  let retryCount = 0;

  const stopHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  heartbeatTimer = setInterval(() => {
    if (released) return;
    try {
      heartbeatStmt.run(Date.now(), lockName, token);
    } catch {
      // Ignore transient busy/closed errors; next interval retries.
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  const onProcessExit = () => {
    if (released) return;
    stopHeartbeat();
    pendingEntry.tryRelease(500, 3);
    livenessGuard?.close({ unlink: released });
  };
  process.once("exit", onProcessExit);

  const isOwned = () => {
    if (released) return false;
    if (ACTIVE_OWNED_TOKENS.get(mutexKey) !== token) return false;
    try {
      const row = checkStmt.get(lockName);
      return (
        row?.token === token &&
        Number(row?.pid) === process.pid &&
        extractHolderThreadId(row) === threadId
      );
    } catch {
      return false;
    }
  };
  const assertOwned = () => {
    if (!isOwned()) {
      throw new Error(`Lost exclusive state lock ${lockName}; aborting to prevent duplicate delivery`);
    }
  };

  let lastReleaseErr = null;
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
      const referencedAfterRelease = collectReferencedGuards(db, "state_locks");
      pruneOrphanLivenessGuards(canonicalStateDir, referencedAfterRelease);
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

  const release = ({ busyTimeoutMs = 1_000, maxAttempts = 5 } = {}) => {
    if (released) return;
    stopHeartbeat();
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (pendingEntry.tryRelease(busyTimeoutMs, maxAttempts)) {
      return;
    }
    if (/locked|busy/i.test(String(lastReleaseErr?.message || ""))) {
      scheduleDeferredRelease();
    } else {
      PENDING_RELEASES.set(mutexKey, pendingEntry);
    }
    throw new Error(
      `Failed to release exclusive state lock ${lockName}: ${lastReleaseErr?.message || "database busy"}`,
      { cause: lastReleaseErr }
    );
  };

  return { token, isOwned, assertOwned, release };
}

function normalizeSiteOrigin(siteOrigin = "https://vpsld.com") {
  const cleaned = safeUrl(siteOrigin) || "https://vpsld.com/";
  return cleaned.replace(/\/+$/, "");
}

export function buildOutboundTelegramBuyUrl(ev, product, siteOrigin) {
  const origin = normalizeSiteOrigin(siteOrigin);
  const rawOrderUrl = safeUrl(ev?.orderUrl || product?.orderUrl || product?.productUrl || "");
  const providerId = typeof ev?.providerId === "string" ? ev.providerId.trim() : "";

  if (!providerId) {
    return buildInspectUrl(ev?.productId || product?.id || "", origin);
  }

  const params = new URLSearchParams();
  const knownProv = resolveProvider({ providerId, provider: ev?.provider || product?.provider || "" });
  if (!knownProv) {
    return buildInspectUrl(ev?.productId || product?.id || "", origin);
  }
  if (rawOrderUrl && isTrustedProviderUrl(rawOrderUrl, knownProv)) {
    if (rawOrderUrl !== safeUrl(knownProv.website)) {
      params.set("to", rawOrderUrl);
    }
  }
  if (typeof ev?.productId === "string" && ev.productId.trim()) {
    params.set("plan", ev.productId.trim().slice(0, 120));
  }
  params.set("src", "tg");
  return `${origin}/go/${encodeURIComponent(knownProv.id)}?${params.toString()}`;
}

function buildInspectUrl(productId, siteOrigin) {
  const origin = normalizeSiteOrigin(siteOrigin);
  if (!productId || typeof productId !== "string" || !productId.trim()) {
    return `${origin}/`;
  }
  return `${origin}/?inspect=${encodeURIComponent(productId.trim())}`;
}

export function selectHighSignalEvents(events = []) {
  if (!Array.isArray(events)) return [];
  const selected = [];
  const seen = new Set();
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (isExcludedDomesticEvent(ev)) continue;
    const id = typeof ev.id === "string" ? ev.id.trim() : "";
    if (!id || seen.has(id)) continue;

    if (ev.type === "restock") {
      seen.add(id);
      selected.push(ev);
      continue;
    }

    if (ev.type === "price") {
      const delta = formatEventDelta(ev);
      if (delta?.direction === "down") {
        seen.add(id);
        selected.push(ev);
      }
    }
  }
  return selected;
}

export function scoreEventPriority(ev, productsById = new Map()) {
  const product = productsById.get(ev?.productId) || null;
  const profile = product ? classifyProduct(product) : null;
  const textBlob = `${ev?.name || ""} ${ev?.region || ""} ${product?.route || ""} ${product?.note || ""}`;

  let score = 0;
  const isRes = profile
    ? Boolean(profile.isResidential)
    : /家宽|住宅|双\s*isp|dual\s*isp/i.test(textBlob);
  const isCnOpt = profile
    ? Boolean(profile.hasCnOpt)
    : /cn2|gia|9929|cmin2|4837|cmi|大陆优化|回国优化/i.test(textBlob);

  if (isRes) score += 1_000;
  if (isCnOpt) score += 280;

  const stock = Number.isInteger(ev?.stockCount)
    ? ev.stockCount
    : Number.isInteger(product?.stockCount)
      ? product.stockCount
      : null;
  if (stock !== null && stock > 0 && stock <= 5) {
    score += 420;
  } else if (stock !== null && stock > 5 && stock <= 15) {
    score += 150;
  }

  if (ev?.type === "price") {
    const delta = formatEventDelta(ev);
    if (delta?.direction === "down" && Math.abs(delta.pct) >= 15) {
      score += 180;
    }
  } else if (ev?.type === "restock") {
    score += 80;
  }

  score += providerBaseWeight(ev?.providerId) * 5;
  return score;
}

function sortEventsByPriority(events, productsById = new Map()) {
  return [...events].sort((a, b) => {
    const scoreDiff = scoreEventPriority(b, productsById) - scoreEventPriority(a, productsById);
    if (scoreDiff !== 0) return scoreDiff;
    const timeA = Date.parse(a?.at || "") || 0;
    const timeB = Date.parse(b?.at || "") || 0;
    if (timeB !== timeA) return timeB - timeA;
    return String(a?.id || "").localeCompare(String(b?.id || ""));
  });
}

export function formatTelegramRestockCard(
  ev,
  {
    productsById = new Map(),
    exchangeRates = null,
    siteOrigin = "https://vpsld.com",
    affiliateOverrides = null
  } = {}
) {
  const product = productsById.get(ev?.productId) || null;
  const profile = product ? classifyProduct(product) : null;
  const delta = ev?.type === "price" ? formatEventDelta(ev) : null;
  const affMeta = getAffiliateMeta(ev?.providerId || "", affiliateOverrides);

  const badgeParts = [];
  if (ev?.type === "price" && delta?.direction === "down") {
    badgeParts.push(`📉 <b>价格下调预警 (${escapeHtml(delta.label)})</b>`);
  } else {
    badgeParts.push("🟢 <b>现货补货预警</b>");
  }
  if (profile?.isResidential) {
    badgeParts.push(`🏠 ${profile.ipTier?.label || (profile.isDualIsp ? "家宽·双ISP" : "真家宽·ISP")}`);
  } else if (profile?.hasCnOpt) {
    badgeParts.push(`⚡ ${profile.ipTier?.label || "回国优化"}`);
  }

  const stock = Number.isInteger(ev?.stockCount)
    ? ev.stockCount
    : Number.isInteger(product?.stockCount)
      ? product.stockCount
      : null;
  if (stock !== null && stock > 0 && stock <= 5) {
    badgeParts.push(`🔥 仅剩 ${stock} 台`);
  }

  const providerName = ev?.provider || product?.provider || ev?.providerId || "未知商家";
  const planName = ev?.name || product?.name || ev?.productId || "未命名套餐";
  const regionText = [ev?.region || product?.region, product?.route].filter(Boolean).join(" · ");

  let priceLine;
  if (ev?.type === "price" && delta?.direction === "down") {
    const prevLabel = ev.previousPrice || String(ev.previousPriceValue ?? "-");
    const currLabel = ev.price || product?.price || String(ev.priceValue ?? "-");
    priceLine = `💰 账单: <s>${escapeHtml(prevLabel)}</s> → <b>${escapeHtml(currLabel)}</b> (${escapeHtml(delta.label)})`;
  } else {
    const pricing = product && exchangeRates ? describePricing(product, exchangeRates) : null;
    const rawPrice = ev?.price || product?.price || "-";
    const cnyAddon =
      pricing?.cnyTone === "ok" && pricing.cnyLabel && !/^CNY|^￥|^¥/i.test(rawPrice.trim())
        ? ` (${escapeHtml(pricing.cnyLabel)})`
        : "";
    priceLine = `💰 账单: <b>${escapeHtml(rawPrice)}</b>${cnyAddon}`;
  }

  const lines = [
    badgeParts.join(" · "),
    `🏢 商家: <b>${escapeHtml(providerName)}</b>`,
    `📦 套餐: <b>${escapeHtml(planName)}</b>`
  ];
  if (regionText) {
    lines.push(`🌏 线路: ${escapeHtml(regionText)}`);
  }
  if (product?.hardware) {
    const specLine = [product.hardware, product.bandwidth].filter(Boolean).join(" · ");
    lines.push(`⚙️ 配置: ${escapeHtml(specLine)}`);
  }
  lines.push(priceLine);
  if (stock !== null && stock > 0) {
    lines.push(`📊 库存: ${stock} 台`);
  }
  if (affMeta.hasPromo && affMeta.promoCode) {
    const promoNote = affMeta.promoLabel ? ` (${escapeHtml(affMeta.promoLabel)})` : "";
    lines.push(`🎁 优惠码: <code>${escapeHtml(affMeta.promoCode)}</code>${promoNote}`);
  }
  const eventTs = Date.parse(ev?.at || "");
  if (Number.isFinite(eventTs)) {
    lines.push(`🕒 观测: ${escapeHtml(beijingClockLabel(eventTs))} (北京时间)`);
  }
  const normOrigin = normalizeSiteOrigin(siteOrigin);
  lines.push(
    `📡 大盘: <a href="${escapeHtml(normOrigin)}/">vpsld.com</a> ｜ 群内查机: <code>@vpsld_bot</code>`
  );

  const buyUrl = buildOutboundTelegramBuyUrl(ev, product, siteOrigin);
  const inspectUrl = buildInspectUrl(ev?.productId || product?.id || "", siteOrigin);
  const groupUrl = DEFAULT_COMMUNITY_CONFIG.telegramGroupUrl || "https://t.me/+kjSSz1n-L4U0NDc1";

  return {
    text: lines.join("\n"),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    buyUrl,
    inspectUrl,
    promoCode: affMeta.promoCode || "",
    reply_markup: {
      inline_keyboard: [
        [{ text: "🛒 立即抢购（官方直达）", url: buyUrl }],
        [
          { text: "📊 路由审计与平替对比", url: inspectUrl },
          { text: "💬 官方交流总群", url: groupUrl }
        ]
      ]
    }
  };
}

export function formatTelegramBatchDigestCards(
  events,
  {
    productsById = new Map(),
    siteOrigin = "https://vpsld.com",
    affiliateOverrides = null
  } = {}
) {
  const prioritized = sortEventsByPriority(events, productsById);
  if (prioritized.length === 0) return [];

  const maxPerCard = Math.min(8, Math.max(4, Math.ceil(prioritized.length / 2)));
  const cardGroups = [prioritized.slice(0, maxPerCard)];
  if (prioritized.length > maxPerCard) {
    cardGroups.push(prioritized.slice(maxPerCard, maxPerCard * 2));
  }
  const omittedCount = Math.max(0, prioritized.length - maxPerCard * 2);
  const origin = normalizeSiteOrigin(siteOrigin);

  return cardGroups.map((group, idx) => {
    const totalCards = cardGroups.length;
    const header =
      totalCards > 1
        ? `📡 <b>VPS雷达 · 批量补货与降价精选 (${idx + 1}/${totalCards})</b>`
        : `📡 <b>VPS雷达 · 批量补货与降价精选 (共 ${prioritized.length} 款)</b>`;

    const itemLines = group.map((ev, itemIndex) => {
      const product = productsById.get(ev.productId) || null;
      const profile = product ? classifyProduct(product) : null;
      const delta = ev.type === "price" ? formatEventDelta(ev) : null;
      const affMeta = getAffiliateMeta(ev.providerId || "", affiliateOverrides);
      const buyUrl = buildOutboundTelegramBuyUrl(ev, product, origin);
      const tag = profile?.isResidential
        ? "[家宽]"
        : profile?.hasCnOpt
          ? "[优化]"
          : "[现货]";
      const eventBadge =
        ev.type === "price" && delta?.direction === "down" ? `📉${delta.label}` : "🟢补货";
      const promoSnippet =
        affMeta.hasPromo && affMeta.promoCode
          ? ` | 优惠码: <code>${escapeHtml(affMeta.promoCode)}</code>`
          : "";
      const regionPart = ev.region || product?.region ? ` · ${escapeHtml(ev.region || product.region)}` : "";
      return `${itemIndex + 1}. ${eventBadge} ${tag} <b>${escapeHtml(ev.provider || ev.providerId || "商家")}</b> · <a href="${escapeHtml(buyUrl)}">${escapeHtml(ev.name || ev.productId)}</a>${regionPart} · <b>${escapeHtml(ev.price || "-")}</b>${promoSnippet}`;
    });

    if (idx === cardGroups.length - 1 && omittedCount > 0) {
      itemLines.push(`\n➕ 另有 ${omittedCount} 款异动已同步至工作台实时看板。`);
    }

    const leadEvent = group[0];
    const leadProduct = productsById.get(leadEvent?.productId) || null;
    const buyUrl = buildOutboundTelegramBuyUrl(leadEvent, leadProduct, origin);
    const inspectUrl = buildInspectUrl(leadEvent?.productId || "", origin);
    const groupUrl = DEFAULT_COMMUNITY_CONFIG.telegramGroupUrl || "https://t.me/+kjSSz1n-L4U0NDc1";
    const brandFooter = `\n📡 大盘: <a href="${escapeHtml(origin)}/">vpsld.com</a> ｜ 群内查机: <code>@vpsld_bot</code>`;

    return {
      text: `${header}\n\n${itemLines.join("\n")}\n${brandFooter}`,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      buyUrl,
      inspectUrl,
      eventIds: group.map((ev) => ev.id),
      reply_markup: {
        inline_keyboard: [
          [{ text: "🛒 立即抢购（官方直达）", url: buyUrl }],
          [
            { text: "📊 路由审计与平替对比", url: inspectUrl },
            { text: "💬 官方交流总群", url: groupUrl }
          ]
        ]
      }
    };
  });
}

export function buildDailyCommunityBrief(
  payload,
  { siteOrigin = "https://vpsld.com", nowMs, affiliateOverrides = null } = {}
) {
  const origin = normalizeSiteOrigin(siteOrigin);
  const products = Array.isArray(payload?.products) ? payload.products : [];
  const events = Array.isArray(payload?.events) ? payload.events : [];
  const exchangeRates = payload?.exchangeRates || null;
  const refNow = Number.isFinite(nowMs)
    ? nowMs
    : Number.isFinite(Date.parse(payload?.generatedAt || ""))
      ? Date.parse(payload.generatedAt)
      : Date.now();
  const dayLabel = beijingDayKey(refNow);

  const available = products.filter(
    (p) => p?.status === "available" && !p?.diagnostic && !isExcludedNonVpsRecord(p)
  );
  const withCny = available.map((p) => {
    const profile = classifyProduct(p);
    const cny = monthlyCny(p, exchangeRates, refNow);
    return { product: p, profile, cny };
  });

  const sortByPriceThenWeight = (a, b) => {
    const natDiff = Number(Boolean(a.profile?.isNat)) - Number(Boolean(b.profile?.isNat));
    if (natDiff !== 0) return natDiff;
    const aHas = Number.isFinite(a.cny) && a.cny > 0;
    const bHas = Number.isFinite(b.cny) && b.cny > 0;
    if (aHas && bHas && Math.abs(a.cny - b.cny) > 0.01) return a.cny - b.cny;
    if (aHas !== bHas) return aHas ? -1 : 1;
    return providerBaseWeight(b.product.providerId) - providerBaseWeight(a.product.providerId);
  };

  const residentialInStock = withCny
    .filter((item) => item.profile.isResidential)
    .sort(sortByPriceThenWeight);
  const cnOptInStock = withCny
    .filter((item) => !item.profile.isResidential && item.profile.hasCnOpt)
    .sort(sortByPriceThenWeight);

  const dayAgoMs = refNow - 24 * 60 * 60 * 1000;
  const productsById = new Map(products.map((p) => [p.id, p]));
  const recentHighSignal = sortEventsByPriority(
    selectHighSignalEvents(events).filter((ev) => {
      const prod = productsById.get(ev.productId);
      if (prod && isExcludedNonVpsRecord(prod)) return false;
      const rawAt = typeof ev?.at === "string" ? ev.at.trim() : "";
      if (!rawAt) return false;
      const ts = Date.parse(rawAt);
      return Number.isFinite(ts) && ts >= dayAgoMs && ts <= refNow;
    }),
    productsById
  );

  const formatPlanBullet = (item, index) => {
    const p = item.product;
    const provider = sanitizeComplianceText(p.provider || p.providerId || "海外云商");
    const name = sanitizeComplianceText(p.name || "标准云主机");
    const region = sanitizeComplianceText(p.region || "海外节点");
    const priceLabel =
      Number.isFinite(item.cny) && item.cny > 0
        ? `${sanitizeComplianceText(p.price)} (约 ${formatCny(item.cny)}/月)`
        : sanitizeComplianceText(p.price || "按官网账单");
    return `${index + 1}. ${provider} · ${name} [${region}] — ${priceLabel}`;
  };

  const lines = [
    "【VPS雷达 · 今日云服务器现货早报】",
    `日期：${dayLabel}（北京时间）`,
    `大盘快照：在售现货 ${available.length} 款 | 原生ISP家宽 ${residentialInStock.length} 款 | CN2/9929/CMIN2 直连优化 ${cnOptInStock.length} 款`,
    "",
    "一、原生 ISP / 双ISP 住宅网络现货精选："
  ];

  if (residentialInStock.length === 0) {
    lines.push("暂无在售 ISP 住宅套餐，请留意频道补货提醒。");
  } else {
    for (const [idx, item] of residentialInStock.slice(0, 3).entries()) {
      lines.push(formatPlanBullet(item, idx));
    }
  }

  lines.push("", "二、远程开发 / 建站运维 CN2·9929 线路优化现货：");
  if (cnOptInStock.length === 0) {
    lines.push("暂无在售回国优化线路现货。");
  } else {
    for (const [idx, item] of cnOptInStock.slice(0, 3).entries()) {
      lines.push(formatPlanBullet(item, idx));
    }
  }

  lines.push("", "三、近 24 小时补货与价格下调动态：");
  if (recentHighSignal.length === 0) {
    lines.push("近 24 小时暂无新增补货或降价异动。");
  } else {
    for (const [idx, ev] of recentHighSignal.slice(0, 3).entries()) {
      const tag = ev.type === "price" ? "降价" : "补货";
      const prov = sanitizeComplianceText(ev.provider || ev.providerId || "云服务商");
      const name = sanitizeComplianceText(ev.name || ev.productId);
      const price = sanitizeComplianceText(ev.price || "-");
      lines.push(`${idx + 1}. [${tag}] ${prov} · ${name} — ${price}`);
    }
  }

  const bwhMeta = getAffiliateMeta("bwh", affiliateOverrides);
  const lisaMeta = getAffiliateMeta("lisahost", affiliateOverrides);
  const featuredPromoLines = [];
  if (bwhMeta.hasPromo && bwhMeta.promoCode) {
    const label = sanitizeComplianceText(bwhMeta.promoLabel || "循环折扣");
    featuredPromoLines.push(`• 搬瓦工 BandwagonHost：${bwhMeta.promoCode}（${label}）`);
  }
  if (lisaMeta.hasPromo && lisaMeta.promoCode) {
    const label = sanitizeComplianceText(lisaMeta.promoLabel || "循环优惠");
    featuredPromoLines.push(`• 丽萨主机 LisaHost（双ISP家宽）：${lisaMeta.promoCode}（${label}）`);
  }
  if (featuredPromoLines.length > 0) {
    lines.push("", "四、官方常驻折扣口令（结账输入立减）：", ...featuredPromoLines);
  }
  lines.push(
    "",
    "适用场景：外贸独立站托管、海外业务环境测试、远程开发与 Linux 运维学习。",
    `实时库存检索与平替对比：${origin}/`
  );

  return lines.join("\n");
}

export function formatTelegramPublicDailyDigest(
  payload,
  { siteOrigin = "https://vpsld.com", nowMs, affiliateOverrides = null } = {}
) {
  const origin = normalizeSiteOrigin(siteOrigin);
  const products = Array.isArray(payload?.products) ? payload.products : [];
  const events = Array.isArray(payload?.events) ? payload.events : [];
  const exchangeRates = payload?.exchangeRates || null;
  const refNow = Number.isFinite(nowMs)
    ? nowMs
    : Number.isFinite(Date.parse(payload?.generatedAt || ""))
      ? Date.parse(payload.generatedAt)
      : Date.now();
  const dayLabel = beijingDayKey(refNow);

  const available = products.filter(
    (p) => p?.status === "available" && !p?.diagnostic && !isExcludedNonVpsRecord(p)
  );
  const withCny = available.map((p) => ({
    product: p,
    profile: classifyProduct(p),
    cny: monthlyCny(p, exchangeRates, refNow)
  }));
  const sortBest = (a, b) => {
    const aHas = Number.isFinite(a.cny) && a.cny > 0;
    const bHas = Number.isFinite(b.cny) && b.cny > 0;
    if (aHas && bHas && Math.abs(a.cny - b.cny) > 0.01) return a.cny - b.cny;
    if (aHas !== bHas) return aHas ? -1 : 1;
    return providerBaseWeight(b.product.providerId) - providerBaseWeight(a.product.providerId);
  };
  const resPlans = withCny.filter((x) => x.profile.isResidential).sort(sortBest);
  const optPlans = withCny.filter((x) => !x.profile.isResidential && x.profile.hasCnOpt).sort(sortBest);
  const dayAgoMs = refNow - 24 * 60 * 60 * 1000;
  const productsById = new Map(products.filter((p) => p?.id).map((p) => [p.id, p]));
  const highSignal24h = sortEventsByPriority(
    selectHighSignalEvents(events).filter((ev) => {
      const prod = productsById.get(ev.productId);
      if (prod && isExcludedNonVpsRecord(prod)) return false;
      const rawAt = typeof ev?.at === "string" ? ev.at.trim() : "";
      if (!rawAt) return false;
      const ts = Date.parse(rawAt);
      return Number.isFinite(ts) && ts >= dayAgoMs && ts <= refNow;
    }),
    productsById
  );

  const renderPlanLine = (item, idx) => {
    const p = item.product;
    const buyUrl = buildOutboundTelegramBuyUrl(
      { providerId: p.providerId, productId: p.id, orderUrl: p.orderUrl || p.productUrl || "" },
      p,
      origin
    );
    const affMeta = getAffiliateMeta(p.providerId || "", affiliateOverrides);
    const cnyStr = Number.isFinite(item.cny) && item.cny > 0 ? ` (~${formatCny(item.cny)}/月)` : "";
    const promoStr =
      affMeta.hasPromo && affMeta.promoCode ? ` · 码:<code>${escapeHtml(affMeta.promoCode)}</code>` : "";
    return `${idx + 1}. <b>${escapeHtml(p.provider || p.providerId || "商家")}</b> · <a href="${escapeHtml(buyUrl)}">${escapeHtml(p.name || p.id)}</a> [${escapeHtml(p.region || "海外")}] — <b>${escapeHtml(p.price || "-")}</b>${escapeHtml(cnyStr)}${promoStr}`;
  };

  const bwhFooterMeta = getAffiliateMeta("bwh", affiliateOverrides);
  const lisaFooterMeta = getAffiliateMeta("lisahost", affiliateOverrides);
  const footerPromos = [];
  if (bwhFooterMeta.hasPromo && bwhFooterMeta.promoCode) {
    footerPromos.push(`搬瓦工 <code>${escapeHtml(bwhFooterMeta.promoCode)}</code>`);
  }
  if (lisaFooterMeta.hasPromo && lisaFooterMeta.promoCode) {
    footerPromos.push(`丽萨主机 <code>${escapeHtml(lisaFooterMeta.promoCode)}</code>`);
  }

  const lines = [
    `🌅 <b>VPS雷达 · 每日全网现货与真家宽大盘早报 (${escapeHtml(dayLabel)})</b>`,
    `📊 <b>实时快照</b>：在售 <b>${available.length}</b> 款 ｜ 🏠 真家宽/ISP <b>${resPlans.length}</b> 款 ｜ ⚡️ 回国优化 <b>${optPlans.length}</b> 款 ｜ 🔔 24h异动 <b>${highSignal24h.length}</b> 条`,
    "",
    "🏠 <b>真家宽 / 双ISP 热门在售精选：</b>",
    ...(resPlans.length > 0
      ? resPlans.slice(0, 3).map(renderPlanLine)
      : ["• 当前暂无在售真家宽现货，补货将第一时间自动播报。"]),
    "",
    "⚡️ <b>CN2 GIA / 9929 / CMIN2 回国优化精选：</b>",
    ...(optPlans.length > 0
      ? optPlans.slice(0, 3).map(renderPlanLine)
      : ["• 当前暂无在售回国优化线路现货。"]),
    "",
    ...(footerPromos.length > 0 ? [`🎁 <b>常驻官方优惠码</b>：${footerPromos.join(" ｜ ")}`] : []),
    "🤖 <b>群内实时查机</b>：在交流群发送 <code>/stock 商家名</code>、<code>/home US</code>、<code>/hot</code>"
  ];

  const channelUrl = DEFAULT_COMMUNITY_CONFIG.telegramChannelUrl || "https://t.me/vpsld_radar";
  const groupUrl = DEFAULT_COMMUNITY_CONFIG.telegramGroupUrl || "https://t.me/+kjSSz1n-L4U0NDc1";

  return {
    text: lines.join("\n"),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [
        [
          { text: "🌐 打开 VPS雷达 实时大盘", url: `${origin}/` },
          { text: "🏠 真家宽现货专区", url: `${origin}/?view=terminal&track=home` }
        ],
        [
          { text: "📢 订阅补货频道", url: channelUrl },
          { text: "💬 加入官方交流总群", url: groupUrl }
        ]
      ]
    }
  };
}

export async function sendTelegramApiMessage({
  botToken,
  chatId,
  text,
  parseMode = undefined,
  replyMarkup = undefined,
  disableWebPagePreview = true,
  timeoutMs = 10_000,
  fetchImpl = globalThis.fetch
}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable for Telegram Bot API");
  }
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const body = {
    chat_id: chatId,
    text,
    disable_web_page_preview: disableWebPagePreview
  };
  if (parseMode) body.parse_mode = parseMode;
  if (replyMarkup) body.reply_markup = replyMarkup;

  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
  });

  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok || parsed?.ok !== true) {
    const retryAfter = parsed?.parameters?.retry_after;
    const desc = parsed?.description || (response.ok ? "Malformed Telegram JSON response" : `HTTP ${response.status}`);
    const err = new Error(
      `Telegram sendMessage failed: ${desc}${retryAfter ? ` (retry_after=${retryAfter}s)` : ""}`
    );
    err.status = response.status;
    // Only Telegram's own answer proves the message was not delivered; a gateway error does not.
    err.refused = parsed?.ok === false;
    if (Number.isFinite(retryAfter)) err.retryAfter = retryAfter;
    throw err;
  }
  return parsed;
}

function isLiveDeliverableEvent(ev, productsById, hasProductInventory, refNowMs, maxAgeMs) {
  const eventMs = Date.parse(ev?.at || "");
  if (!Number.isFinite(eventMs)) return false;
  const ageMs = refNowMs - eventMs;
  if (ageMs < -5 * 60 * 1000 || ageMs > maxAgeMs) return false;

  if (hasProductInventory) {
    const product = productsById.get(ev.productId);
    if (!product || product.diagnostic || isExcludedNonVpsRecord(product)) return false;
    if (ev.type === "restock") {
      if (product.status !== "available" || product.stockCount === 0) return false;
    } else if (ev.type === "price") {
      if (product.status === "unavailable" || product.stockCount === 0) return false;
      if (
        Number.isFinite(product.priceValue) &&
        Number.isFinite(ev.previousPriceValue) &&
        product.priceValue >= ev.previousPriceValue
      ) {
        return false;
      }
    }
  }
  return true;
}

function isLockLossError(err) {
  return /Lost exclusive state lock/i.test(String(err?.message || ""));
}

export async function broadcastSnapshotEvents(payload, options = {}) {
  const stateDir = resolve(options.stateDir || join(projectRoot, "data/state"));
  const stateFilePath = join(stateDir, "tg-pushed-events.json");
  const botToken = String(options.botToken ?? process.env.TG_BOT_TOKEN ?? "").trim();
  const channelId = String(options.channelId ?? process.env.TG_CHANNEL_ID ?? "").trim();
  const groupId = String(options.groupId ?? process.env.TG_GROUP_ID ?? "").trim();
  const adminChatId = String(options.adminChatId ?? process.env.TG_ADMIN_CHAT_ID ?? "").trim();
  const digestOnly = Boolean(options.digestOnly);
  const publicDailyDigest = Boolean(
    options.publicDailyDigest ?? process.env.TG_PUBLIC_DAILY_DIGEST === "1"
  );
  const maxEventAgeMs =
    Number.isFinite(options.maxEventAgeMs) && options.maxEventAgeMs > 0
      ? options.maxEventAgeMs
      : DEFAULT_MAX_EVENT_AGE_MS;
  const siteOrigin = normalizeSiteOrigin(
    options.siteOrigin || process.env.SITE_ORIGIN || "https://vpsld.com"
  );
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const logger = options.logger || console;
  const affiliateOverrides = options.affiliateOverrides || null;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 10_000;

  const liveNowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const refNowMs = Number.isFinite(options.nowMs)
    ? options.nowMs
    : Number.isFinite(Date.parse(payload?.generatedAt || ""))
      ? Date.parse(payload.generatedAt)
      : liveNowMs;

  const lock = await acquireStateLock(stateDir, {
    lockName: ".tg-broadcast.lock",
    timeoutMs: options.lockTimeoutMs ?? 5_000
  });
  try {
    const allEvents = Array.isArray(payload?.events) ? payload.events : [];
    const products = Array.isArray(payload?.products) ? payload.products : [];
    const hasProductInventory = products.length > 0;
    const productsById = new Map(products.filter((p) => p?.id).map((p) => [p.id, p]));
    const highSignalEvents = selectHighSignalEvents(allEvents);

    const priorState = loadBroadcasterState(stateFilePath);
    const pushedSet = new Set(priorState.pushedEventIds);
    let eventBaselineInitialized = priorState.eventBaselineInitialized;
    const isInitialEventBaseline = !digestOnly && !eventBaselineInitialized;

    let candidateEvents = [];
    const baselineIdsToRecord = [];
    const staleOrSuppressedIds = [];

    if (!digestOnly) {
      if (isInitialEventBaseline) {
        for (const ev of allEvents) {
          if (typeof ev?.id === "string" && ev.id.trim()) {
            baselineIdsToRecord.push(ev.id.trim());
          }
        }
        const initialWindowMs = Math.min(INITIAL_WINDOW_MS, maxEventAgeMs);
        const recentInitial = highSignalEvents.filter((ev) =>
          isLiveDeliverableEvent(ev, productsById, hasProductInventory, liveNowMs, initialWindowMs)
        );
        candidateEvents = sortEventsByPriority(recentInitial, productsById).slice(
          0,
          INITIAL_MAX_ITEMS
        );
      } else {
        const unseen = highSignalEvents.filter((ev) => !pushedSet.has(ev.id));
        const liveUnseen = [];
        for (const ev of unseen) {
          if (isLiveDeliverableEvent(ev, productsById, hasProductInventory, liveNowMs, maxEventAgeMs)) {
            liveUnseen.push(ev);
          } else {
            staleOrSuppressedIds.push(ev.id);
          }
        }
        candidateEvents = sortEventsByPriority(liveUnseen, productsById);
      }
    }

    const candidateIdSet = new Set(candidateEvents.map((ev) => ev.id));
    const nextPushedIds = [...priorState.pushedEventIds];
    const appendUniqueIds = (ids) => {
      for (const id of ids) {
        if (!id || pushedSet.has(id)) continue;
        pushedSet.add(id);
        nextPushedIds.push(id);
      }
    };

    let lastDailyBriefDay = priorState.lastDailyBriefDay;
    let lastPublicDigestDay = priorState.lastPublicDigestDay;
    const legacyScalarPublicDigestDay = priorState.legacyScalarPublicDigestDay || null;
    const lastPublicDigestDays = { ...priorState.lastPublicDigestDays };
    const hadPerTargetDays = Object.keys(priorState.lastPublicDigestDays).length > 0;

    const persistProgress = () => {
      lock.assertOwned();
      const stateRecord = {
        schemaVersion: 1,
        updatedAt: new Date(liveNowMs).toISOString(),
        eventBaselineInitialized,
        pushedEventIds: nextPushedIds.slice(-MAX_PUSHED_IDS),
        lastDailyBriefDay,
        lastPublicDigestDay,
        lastPublicDigestDays
      };
      if (legacyScalarPublicDigestDay) {
        stateRecord.legacyScalarPublicDigestDay = legacyScalarPublicDigestDay;
      }
      writeAtomicStateJson(stateFilePath, stateRecord);
    };

    if (isInitialEventBaseline) {
      eventBaselineInitialized = true;
      appendUniqueIds(baselineIdsToRecord.filter((id) => !candidateIdSet.has(id)));
      persistProgress();
    } else if (staleOrSuppressedIds.length > 0) {
      appendUniqueIds(staleOrSuppressedIds);
      persistProgress();
    }

    let sentChannelMessages = 0;
    const pushedCandidateIds = [];
    const deliveryErrors = [];

    if (!digestOnly && botToken && channelId && candidateEvents.length > 0) {
      try {
        if (candidateEvents.length <= SINGLE_CARD_THRESHOLD) {
          for (const ev of candidateEvents) {
            lock.assertOwned();
            const card = formatTelegramRestockCard(ev, {
              productsById,
              exchangeRates: payload?.exchangeRates || null,
              siteOrigin,
              affiliateOverrides
            });
            await sendTelegramApiMessage({
              botToken,
              chatId: channelId,
              text: card.text,
              parseMode: card.parse_mode,
              replyMarkup: card.reply_markup,
              timeoutMs,
              fetchImpl
            });
            sentChannelMessages += 1;
            pushedCandidateIds.push(ev.id);
            appendUniqueIds([ev.id]);
            persistProgress();
          }
        } else {
          const digestCards = formatTelegramBatchDigestCards(candidateEvents, {
            productsById,
            siteOrigin,
            affiliateOverrides
          });
          const cardIds = new Set();
          for (const card of digestCards) {
            lock.assertOwned();
            await sendTelegramApiMessage({
              botToken,
              chatId: channelId,
              text: card.text,
              parseMode: card.parse_mode,
              replyMarkup: card.reply_markup,
              timeoutMs,
              fetchImpl
            });
            sentChannelMessages += 1;
            for (const id of card.eventIds || []) {
              cardIds.add(id);
              pushedCandidateIds.push(id);
            }
            appendUniqueIds(card.eventIds || []);
            persistProgress();
          }
          const omittedIds = candidateEvents.map((ev) => ev.id).filter((id) => !cardIds.has(id));
          if (omittedIds.length > 0) {
            for (const id of omittedIds) pushedCandidateIds.push(id);
            appendUniqueIds(omittedIds);
            persistProgress();
          }
        }
      } catch (err) {
        if (isLockLossError(err)) throw err;
        deliveryErrors.push({ destination: channelId, kind: "channel_events", error: err });
        logger.error?.(
          `[tg-broadcaster] Channel event delivery failed for ${channelId}: ${err?.message || err}`
        );
      }
    } else if (!digestOnly && !channelId && isInitialEventBaseline) {
      appendUniqueIds(candidateEvents.map((ev) => ev.id));
      persistProgress();
    }

    let dailyBriefSent = false;
    const todayKey = beijingDayKey(refNowMs);

    if (!digestOnly && botToken && adminChatId && lastDailyBriefDay !== todayKey) {
      try {
        lock.assertOwned();
        const briefText = buildDailyCommunityBrief(payload, {
          siteOrigin,
          nowMs: refNowMs,
          affiliateOverrides
        });
        await sendTelegramApiMessage({
          botToken,
          chatId: adminChatId,
          text: briefText,
          disableWebPagePreview: true,
          timeoutMs,
          fetchImpl
        });
        dailyBriefSent = true;
        lastDailyBriefDay = todayKey;
        persistProgress();
      } catch (err) {
        if (isLockLossError(err)) throw err;
        deliveryErrors.push({ destination: adminChatId, kind: "admin_daily_brief", error: err });
        logger.error?.(
          `[tg-broadcaster] Admin daily brief delivery failed for ${adminChatId}: ${err?.message || err}`
        );
      }
    }

    let publicDigestSent = false;
    const publicDigestTargets = [];
    if (publicDailyDigest) {
      if (channelId) publicDigestTargets.push(channelId);
      if (groupId && groupId !== channelId) publicDigestTargets.push(groupId);
    }

    const isTargetSentToday = (targetId) => {
      if (lastPublicDigestDays[targetId] === todayKey) return true;
      if (legacyScalarPublicDigestDay && legacyScalarPublicDigestDay >= todayKey) return true;
      if (!hadPerTargetDays && lastPublicDigestDay === todayKey) return true;
      return false;
    };

    const dueTargets = publicDigestTargets.filter((targetId) => !isTargetSentToday(targetId));
    const shouldSendPublicDigest =
      botToken &&
      publicDailyDigest &&
      dueTargets.length > 0 &&
      (Boolean(options.forcePublicDigest) || beijingHour(refNowMs) >= 8);

    if (shouldSendPublicDigest) {
      const pubCard = formatTelegramPublicDailyDigest(payload, {
        siteOrigin,
        nowMs: refNowMs,
        affiliateOverrides
      });
      for (const targetId of dueTargets) {
        try {
          lock.assertOwned();
          await sendTelegramApiMessage({
            botToken,
            chatId: targetId,
            text: pubCard.text,
            parseMode: pubCard.parse_mode,
            replyMarkup: pubCard.reply_markup,
            timeoutMs,
            fetchImpl
          });
          publicDigestSent = true;
          lastPublicDigestDays[targetId] = todayKey;
          if (publicDigestTargets.every((id) => lastPublicDigestDays[id] === todayKey)) {
            lastPublicDigestDay = todayKey;
          }
          persistProgress();
        } catch (err) {
          if (isLockLossError(err)) throw err;
          deliveryErrors.push({ destination: targetId, kind: "public_daily_digest", error: err });
          logger.error?.(
            `[tg-broadcaster] Public daily digest delivery failed for ${targetId}: ${err?.message || err}`
          );
        }
      }
    }

    persistProgress();

    if (sentChannelMessages > 0 || dailyBriefSent || publicDigestSent) {
      logger.log?.(
        `[tg-broadcaster] Sent ${sentChannelMessages} channel message(s) (${pushedCandidateIds.length} event(s)), dailyBrief=${dailyBriefSent}, publicDigest=${publicDigestSent}.`
      );
    }

    if (deliveryErrors.length === 1) {
      throw deliveryErrors[0].error;
    }
    if (deliveryErrors.length > 1) {
      const combined = new Error(
        `Telegram broadcast failed for ${deliveryErrors.length} destination(s): ${deliveryErrors
          .map((item) => `${item.destination} (${item.kind}): ${item.error?.message || item.error}`)
          .join("; ")}`
      );
      combined.errors = deliveryErrors;
      throw combined;
    }

    return {
      initialBaseline: isInitialEventBaseline,
      qualifyingCount: candidateEvents.length,
      pushedEventCount: pushedCandidateIds.length,
      sentChannelMessages,
      dailyBriefSent,
      publicDigestSent,
      stateFilePath
    };
  } finally {
    lock.release();
  }
}

const LEGACY_STATE_MIGRATION_FILES = [
  "tg-pushed-events.json",
  "indexnow-last-day.txt",
  "social-card-last-day.txt"
];

export function resolveDaemonStateDir(cwd, resolvedDataDir, env = process.env) {
  const rawStateDir = typeof env?.MONITOR_STATE_DIR === "string" ? env.MONITOR_STATE_DIR.trim() : "";
  if (rawStateDir) {
    return resolve(cwd, rawStateDir);
  }
  return join(resolvedDataDir, "state");
}

function writeAllBytesAndSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error("Short write while migrating state file");
    }
    offset += written;
  }
  fs.fsyncSync(fd);
}

function fsyncDirectoryBestEffort(dirPath) {
  let dirFd = null;
  try {
    dirFd = openSync(dirPath, "r");
    fsyncSync(dirFd);
  } catch {
    // Some platforms/filesystems do not support fsync on directory fds
  } finally {
    if (dirFd !== null) {
      try {
        closeSync(dirFd);
      } catch {
        // ignore close failure
      }
    }
  }
}

/**
 * Atomically copies existing legacy deduplication state files from `<dataDir>/state`
 * into an isolated `MONITOR_STATE_DIR` via temp-file + fsync + non-overwriting hard-link
 * installation, so interrupted writes NEVER leave empty target files and existing target
 * files are NEVER overwritten.
 */
export function migrateLegacyStateFilesIfNeeded(legacyStateDir, targetStateDir) {
  const srcRoot = resolve(legacyStateDir);
  const dstRoot = resolve(targetStateDir);
  let sameRoot = srcRoot === dstRoot;
  if (!sameRoot && existsSync(srcRoot) && existsSync(dstRoot)) {
    try {
      sameRoot = realpathSync(srcRoot) === realpathSync(dstRoot);
    } catch {
      sameRoot = false;
    }
  }
  if (sameRoot) {
    return { migrated: [] };
  }
  let srcRootStat;
  try {
    srcRootStat = lstatSync(srcRoot);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { migrated: [] };
    }
    throw err;
  }
  if (!srcRootStat.isDirectory()) {
    return { migrated: [] };
  }
  const migrated = [];
  for (const name of LEGACY_STATE_MIGRATION_FILES) {
    const srcPath = join(srcRoot, name);
    const dstPath = join(dstRoot, name);
    let srcStat;
    try {
      srcStat = lstatSync(srcPath);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (!srcStat.isFile() || existsSync(dstPath)) continue;
    const bytes = readFileSync(srcPath);
    if (name === "tg-pushed-events.json") {
      parseStrictTelegramStateJson(srcPath, bytes);
    }
    mkdirSync(dstRoot, { recursive: true });
    const tmpPath = join(
      dstRoot,
      `.${name}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.mig.tmp`
    );
    let fd = null;
    try {
      fd = openSync(tmpPath, "wx", 0o600);
      writeAllBytesAndSync(fd, bytes);
      closeSync(fd);
      fd = null;
      try {
        linkSync(tmpPath, dstPath);
        migrated.push(name);
      } catch (linkErr) {
        if (linkErr?.code !== "EEXIST") {
          throw linkErr;
        }
      }
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  }
  if (migrated.length > 0) {
    fsyncDirectoryBestEffort(dstRoot);
  }
  return { migrated };
}

function maxIsoDayKey(a, b) {
  const validA = typeof a === "string" && /^\d{4}-\d{2}-\d{2}$/.test(a) ? a : null;
  const validB = typeof b === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b) ? b : null;
  if (validA && validB) return validA >= validB ? validA : validB;
  return validA || validB || null;
}

function writeSyncedAtomicStateJson(filePath, data) {
  const dstDir = dirname(resolve(filePath));
  mkdirSync(dstDir, { recursive: true });
  const bytes = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, "utf8");
  const tmpPath = join(
    dstDir,
    `.${basename(filePath)}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.merge.tmp`
  );
  let fd = null;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeAllBytesAndSync(fd, bytes);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, filePath);
    fsyncDirectoryBestEffort(dstDir);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // already renamed or cleaned up
    }
  }
}

/**
 * Migrates legacy notification state files from one or more legacy directories into
 * `targetStateDir`, and when `tg-pushed-events.json` already exists in both a distinct
 * legacy directory and `targetStateDir`, merges sent dates and event IDs under
 * `acquireStateLock(targetStateDir)` so upgrades from `<rootDir>/data/state` never
 * re-send same-day digests or lose dedupe history.
 */
export async function mergeLegacyTelegramStateIfNeeded(legacyStateDirs, targetStateDir) {
  const rawDirs = Array.isArray(legacyStateDirs) ? legacyStateDirs : [legacyStateDirs];
  const dstRoot = resolve(targetStateDir);
  const uniqueSrcRoots = [];
  const seenResolved = new Set();
  for (const dir of rawDirs) {
    if (typeof dir !== "string" || !dir.trim()) continue;
    const resolvedSrc = resolve(dir);
    if (seenResolved.has(resolvedSrc)) continue;
    seenResolved.add(resolvedSrc);
    uniqueSrcRoots.push(resolvedSrc);
  }

  const dstPath = join(dstRoot, "tg-pushed-events.json");
  let dstExists = false;
  try {
    const existingDstBytes = readFileSync(dstPath);
    parseStrictTelegramStateJson(dstPath, existingDstBytes);
    dstExists = true;
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  const migrated = [];
  for (const srcRoot of uniqueSrcRoots) {
    const res = migrateLegacyStateFilesIfNeeded(srcRoot, dstRoot);
    migrated.push(...res.migrated);
  }

  if (!dstExists && !existsSync(dstPath)) {
    return { migrated, merged: false };
  }

  const candidateSrcPaths = [];
  for (const srcRoot of uniqueSrcRoots) {
    let sameRoot = srcRoot === dstRoot;
    if (!sameRoot && existsSync(srcRoot) && existsSync(dstRoot)) {
      try {
        sameRoot = realpathSync(srcRoot) === realpathSync(dstRoot);
      } catch {
        sameRoot = false;
      }
    }
    if (sameRoot) continue;
    const srcPath = join(srcRoot, "tg-pushed-events.json");
    let srcStat;
    try {
      srcStat = lstatSync(srcPath);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (!srcStat.isFile()) continue;
    candidateSrcPaths.push(srcPath);
  }

  if (candidateSrcPaths.length === 0) {
    parseStrictTelegramStateJson(dstPath, readFileSync(dstPath));
    return { migrated, merged: false };
  }

  const lock = await acquireStateLock(dstRoot);
  try {
    const dstState = parseStrictTelegramStateJson(dstPath, readFileSync(dstPath));
    const parsedSrcStates = candidateSrcPaths.map((srcPath) =>
      parseStrictTelegramStateJson(srcPath, readFileSync(srcPath))
    );

    let changed = false;
    let eventBaselineInitialized = dstState.eventBaselineInitialized;
    let lastDailyBriefDay = dstState.lastDailyBriefDay;
    let lastPublicDigestDay = dstState.lastPublicDigestDay;
    const lastPublicDigestDays = { ...dstState.lastPublicDigestDays };

    const scalarFloorForState = (st) => {
      const explicitFloor = maxIsoDayKey(st.legacyScalarPublicDigestDay, null);
      const scalarOnlyFloor =
        Object.keys(st.lastPublicDigestDays).length === 0
          ? maxIsoDayKey(st.lastPublicDigestDay, null)
          : null;
      return maxIsoDayKey(explicitFloor, scalarOnlyFloor);
    };

    let legacyScalarPublicDigestDay = scalarFloorForState(dstState);

    for (const srcState of parsedSrcStates) {
      if (srcState.eventBaselineInitialized && !eventBaselineInitialized) {
        eventBaselineInitialized = true;
        changed = true;
      }
      const nextDailyBrief = maxIsoDayKey(lastDailyBriefDay, srcState.lastDailyBriefDay);
      if (nextDailyBrief !== lastDailyBriefDay) {
        lastDailyBriefDay = nextDailyBrief;
        changed = true;
      }
      const nextPublicDay = maxIsoDayKey(lastPublicDigestDay, srcState.lastPublicDigestDay);
      if (nextPublicDay !== lastPublicDigestDay) {
        lastPublicDigestDay = nextPublicDay;
        changed = true;
      }
      const nextScalarFloor = maxIsoDayKey(
        legacyScalarPublicDigestDay,
        scalarFloorForState(srcState)
      );
      if (nextScalarFloor !== legacyScalarPublicDigestDay) {
        legacyScalarPublicDigestDay = nextScalarFloor;
        changed = true;
      }
      for (const [targetId, day] of Object.entries(srcState.lastPublicDigestDays)) {
        const nextTargetDay = maxIsoDayKey(lastPublicDigestDays[targetId], day);
        if (nextTargetDay && nextTargetDay !== lastPublicDigestDays[targetId]) {
          lastPublicDigestDays[targetId] = nextTargetDay;
          changed = true;
        }
      }
    }

    if (legacyScalarPublicDigestDay && Object.keys(lastPublicDigestDays).length > 0) {
      if (dstState.legacyScalarPublicDigestDay !== legacyScalarPublicDigestDay) {
        changed = true;
      }
      for (const targetId of Object.keys(lastPublicDigestDays)) {
        const raised = maxIsoDayKey(lastPublicDigestDays[targetId], legacyScalarPublicDigestDay);
        if (raised && raised !== lastPublicDigestDays[targetId]) {
          lastPublicDigestDays[targetId] = raised;
          changed = true;
        }
      }
    }

    // Preserve destination's current pushedEventIds with highest priority, filling only
    // remaining capacity up to MAX_PUSHED_IDS from the newest tail of unique legacy IDs.
    const dstIds = [];
    const dstSet = new Set();
    for (const id of dstState.pushedEventIds.slice(-MAX_PUSHED_IDS)) {
      if (!id || dstSet.has(id)) continue;
      dstSet.add(id);
      dstIds.push(id);
    }
    const legacyExtraIds = [];
    const legacyExtraSet = new Set();
    for (const srcState of parsedSrcStates) {
      for (const id of srcState.pushedEventIds) {
        if (!id || dstSet.has(id) || legacyExtraSet.has(id)) continue;
        legacyExtraSet.add(id);
        legacyExtraIds.push(id);
      }
    }
    const remainingCapacity = Math.max(0, MAX_PUSHED_IDS - dstIds.length);
    const keptLegacyIds = remainingCapacity > 0 ? legacyExtraIds.slice(-remainingCapacity) : [];
    const mergedPushedIds = [...keptLegacyIds, ...dstIds];
    if (keptLegacyIds.length > 0) {
      changed = true;
    }

    if (changed) {
      lock.assertOwned();
      const nextRecord = {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        eventBaselineInitialized,
        pushedEventIds: mergedPushedIds,
        lastDailyBriefDay,
        lastPublicDigestDay,
        lastPublicDigestDays
      };
      if (legacyScalarPublicDigestDay && Object.keys(lastPublicDigestDays).length > 0) {
        nextRecord.legacyScalarPublicDigestDay = legacyScalarPublicDigestDay;
      }
      writeSyncedAtomicStateJson(dstPath, nextRecord);
    }
    return { migrated, merged: changed };
  } finally {
    lock.release();
  }
}
