import { createHash } from "node:crypto";
import fs, {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  gunzipSync,
  gzipSync
} from "node:zlib";
import {
  CompactSnapshotSchema,
  DICT_VERSION,
  LatestPointerSchema,
  PublishJournalSchema,
  SourceAuditSchema,
  assertLosslessParity,
  decodeCompactSnapshot,
  formatSnapshotId,
  isExcludedNonVpsRecord,
  projectToCompact
} from "@resnode-radar/contracts";
import { withPublishLock } from "../lock.js";
import { EVENT_HISTORY_PATH, buildEventHistory } from "../events/event-history.js";
import { timestampMs, trackEvents } from "../events/radar-events.js";
import { validateMonitorPayload } from "../validate.js";

export const SNAPSHOT_HARD_CEILING_BYTES = 20 * 1024 * 1024;
export const AUDIT_HARD_CEILING_BYTES = 5 * 1024 * 1024;
export const SNAPSHOT_SOFT_WARN_GZIP_BYTES = 700 * 1024;
export const AUDIT_SOFT_WARN_GZIP_BYTES = 48 * 1024;
export const DEFAULT_SNAPSHOT_RETAIN_HOURS = 6;
export const DEFAULT_MAX_SNAPSHOTS = 24;

export function resolveSnapshotRetentionOptions(env = process.env) {
  const envRetainHours = Number(env?.MONITOR_SNAPSHOT_RETAIN_HOURS);
  const envMaxSnapshots = Number(env?.MONITOR_MAX_SNAPSHOTS);
  return {
    retainHours:
      Number.isFinite(envRetainHours) && envRetainHours > 0
        ? envRetainHours
        : DEFAULT_SNAPSHOT_RETAIN_HOURS,
    maxSnapshots:
      Number.isInteger(envMaxSnapshots) && envMaxSnapshots >= 2
        ? envMaxSnapshots
        : DEFAULT_MAX_SNAPSHOTS
  };
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const realpathNative =
  typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;

/**
 * Resolves symlinks (and true on-disk filename casing via `realpathSync.native` on
 * case-insensitive volumes like macOS APFS) on the deepest existing ancestor (and any
 * dangling symlink hops) before re-attaching non-existent trailing path segments, so two
 * paths targeting the same physical file compare equal across release symlinks, case
 * variants, or before creation.
 */
export function canonicalizePath(targetPath) {
  let current = resolve(targetPath);
  const trailing = [];
  let symlinkHops = 0;

  while (true) {
    try {
      const real = realpathNative(current);
      return trailing.length ? join(real, ...trailing.reverse()) : real;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        return trailing.length ? join(current, ...trailing.reverse()) : current;
      }
      if (err?.code === "ENOENT" && symlinkHops < 40) {
        try {
          if (lstatSync(current).isSymbolicLink()) {
            const linkTarget = readlinkSync(current);
            const parentDir = dirname(current);
            let linkBaseDir = parentDir;
            try {
              linkBaseDir = realpathNative(parentDir);
            } catch {
              linkBaseDir = parentDir;
            }
            current = resolve(linkBaseDir, linkTarget);
            symlinkHops += 1;
            continue;
          }
        } catch {
          // Path is absent (not a dangling symlink) -> walk to parent
        }
      }
      const parent = dirname(current);
      if (parent === current) {
        return trailing.length ? join(current, ...trailing.reverse()) : current;
      }
      trailing.push(basename(current));
      current = parent;
    }
  }
}

function flipAsciiCase(segment) {
  let changed = false;
  let out = "";
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (ch !== lower) {
      out += lower;
      changed = true;
    } else if (ch !== upper) {
      out += upper;
      changed = true;
    } else {
      out += ch;
    }
  }
  return changed ? out : null;
}

function findDeepestExistingPath(absPath) {
  let current = resolve(absPath);
  while (true) {
    try {
      lstatSync(current);
      return current;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        return current;
      }
      const parent = dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

function sameExistingInode(pathA, pathB) {
  try {
    const stA = statSync(pathA);
    const stB = statSync(pathB);
    return stA.dev === stB.dev && stA.ino === stB.ino;
  } catch {
    return false;
  }
}

function isPathOnCaseInsensitiveFs(existingPath) {
  let orig;
  try {
    orig = lstatSync(existingPath);
  } catch {
    return process.platform === "darwin" || process.platform === "win32";
  }

  let current = existingPath;
  while (true) {
    const parent = dirname(current);
    if (parent === current) break;
    let curStat;
    let parentStat;
    try {
      curStat = lstatSync(current);
      parentStat = lstatSync(parent);
    } catch {
      break;
    }
    if (curStat.dev !== orig.dev || parentStat.dev !== orig.dev) break;
    const flipped = flipAsciiCase(basename(current));
    if (flipped) {
      try {
        const flippedStat = lstatSync(join(parent, flipped));
        return flippedStat.dev === curStat.dev && flippedStat.ino === curStat.ino;
      } catch (err) {
        if (err?.code === "ENOENT") return false;
        return process.platform === "darwin" || process.platform === "win32";
      }
    }
    current = parent;
  }

  if (orig.isDirectory()) {
    try {
      for (const entry of readdirSync(existingPath)) {
        const flipped = flipAsciiCase(entry);
        if (!flipped) continue;
        const entryStat = lstatSync(join(existingPath, entry));
        if (!entryStat.isDirectory() && entryStat.nlink !== 1) continue;
        try {
          const flippedStat = lstatSync(join(existingPath, flipped));
          return flippedStat.dev === entryStat.dev && flippedStat.ino === entryStat.ino;
        } catch (err) {
          if (err?.code === "ENOENT") return false;
          return process.platform === "darwin" || process.platform === "win32";
        }
      }
    } catch {
      // fall through to platform default
    }
  }

  return process.platform === "darwin" || process.platform === "win32";
}

function sameExistingDirectoryInode(dirA, dirB) {
  try {
    const stA = statSync(dirA);
    const stB = statSync(dirB);
    return stA.isDirectory() && stB.isDirectory() && stA.dev === stB.dev && stA.ino === stB.ino;
  } catch {
    return false;
  }
}

function isSameDirectoryPath(dirA, dirB) {
  const canonA = canonicalizePath(dirA);
  const canonB = canonicalizePath(dirB);
  if (canonA === canonB) return true;
  if (sameExistingDirectoryInode(dirA, dirB) || sameExistingDirectoryInode(canonA, canonB)) {
    return true;
  }
  if (canonA.toLowerCase() === canonB.toLowerCase()) {
    const ancestorA = findDeepestExistingPath(canonA);
    const ancestorB = findDeepestExistingPath(canonB);
    if (
      (ancestorA === ancestorB || sameExistingDirectoryInode(ancestorA, ancestorB)) &&
      isPathOnCaseInsensitiveFs(ancestorA)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether two paths refer to the exact same canonical directory entry (supporting
 * parent directory symlinks such as `<release>/data/products.json` and same-directory case
 * aliases on case-insensitive filesystems like APFS `data/PRODUCTS.JSON`), WITHOUT treating
 * cross-path hard links or file symlinks at different directory entries as equal.
 */
export function isSameDirectoryEntryPath(pathA, pathB) {
  if (typeof pathA !== "string" || !pathA.trim() || typeof pathB !== "string" || !pathB.trim()) {
    return false;
  }
  const resA = resolve(pathA);
  const resB = resolve(pathB);
  if (resA === resB) return true;

  const baseA = basename(resA);
  const baseB = basename(resB);
  const dirA = dirname(resA);
  const dirB = dirname(resB);

  if (baseA === baseB) {
    return isSameDirectoryPath(dirA, dirB);
  }
  if (baseA.toLowerCase() === baseB.toLowerCase()) {
    if (isSameDirectoryPath(dirA, dirB)) {
      const probeDir = findDeepestExistingPath(canonicalizePath(dirA));
      return isPathOnCaseInsensitiveFs(probeDir);
    }
  }
  return false;
}

/**
 * Returns true when `aliasPath` is a regular file hard-linked to `targetPath` (`dev:ino`
 * match) at a DIFFERENT directory entry (so atomic rename onto `targetPath` would break the
 * link and leave `aliasPath` pointing at the stale inode).
 */
export function isHardLinkAliasToPath(aliasPath, targetPath) {
  if (
    typeof aliasPath !== "string" ||
    !aliasPath.trim() ||
    typeof targetPath !== "string" ||
    !targetPath.trim()
  ) {
    return false;
  }
  if (isSameDirectoryEntryPath(aliasPath, targetPath)) {
    return false;
  }
  try {
    const stAlias = lstatSync(resolve(aliasPath));
    if (stAlias.isSymbolicLink() || !stAlias.isFile()) return false;
    const stTarget = lstatSync(resolve(targetPath));
    if (stTarget.isSymbolicLink() || !stTarget.isFile()) return false;
    return stAlias.dev === stTarget.dev && stAlias.ino === stTarget.ino;
  } catch {
    return false;
  }
}

function isHardLinkedIntoDirectory(filePath, dirPath) {
  let targetStat;
  try {
    targetStat = lstatSync(resolve(filePath));
  } catch {
    return false;
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile() || targetStat.nlink <= 1) {
    return false;
  }
  const canonDir = canonicalizePath(dirPath);
  let dirStat;
  try {
    dirStat = statSync(canonDir);
  } catch {
    return false;
  }
  if (!dirStat.isDirectory()) return false;

  const visitedDirs = new Set([`${dirStat.dev}:${dirStat.ino}`]);
  const stack = [canonDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entryName of entries) {
      const fullPath = join(dir, entryName);
      let st;
      try {
        st = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        const dirKey = `${st.dev}:${st.ino}`;
        if (!visitedDirs.has(dirKey)) {
          visitedDirs.add(dirKey);
          stack.push(fullPath);
        }
      } else if (st.isFile() && st.dev === targetStat.dev && st.ino === targetStat.ino) {
        if (!isSameDirectoryEntryPath(filePath, fullPath)) {
          return true;
        }
      }
    }
  }
  return false;
}

const PROTECTED_PROD_RELATIVE_FILES = [
  "products.json",
  "products.json.gz",
  "fx.json",
  "daemon-status.json",
  "llms.txt",
  "llms-full.txt",
  ".publish.lock",
  ".publish-locks.sqlite",
  "v2/latest.json",
  "v2/journal.json",
  "v2/.pending-commit.json",
  "state/collector.sqlite",
  "state/collection.sqlite",
  "state.sqlite",
  "collection.sqlite",
  "visits.sqlite"
];

const PROTECTED_PROD_SUBDIRS = [
  "v2",
  "snapshots",
  "state",
  "community",
  "social",
  ".staging",
  ".quarantine"
];

/**
 * Authoritative fail-closed guard for `MONITOR_OUTPUT` shared by `runner.js` and `daemon.js`.
 *
 * - For subset runs (`MONITOR_ONLY` set): refuses missing output, `products.json` (including
 *   symlinks, hardlinks, and case variants), AND any path inside or hard-linked into canonical
 *   production data directories (`v2/**`, `snapshots/**`, `state/**`, `fx.json`, `community/**`,
 *   `social/**`, etc.).
 * - For full runs (`MONITOR_ONLY` unset): refuses file symlinks, refuses hard-linked output
 *   aliases to `products.json` (while preserving canonical publishes when an external backup
 *   hard link exists), allows canonical `products.json` (including directory symlinks and
 *   same-directory case variants on case-insensitive FS), and refuses non-canonical outputs
 *   targeting any file inside or hard-linked into canonical production data directories.
 */
export function assertSafeMonitorOutputPath({
  outputPath,
  rawOutput = "",
  canonicalProductsPath,
  prodDataDirs = [],
  isSubsetCrawl = false
} = {}) {
  const resolvedCanonicalProducts = resolve(canonicalProductsPath);
  const resolvedOutput = resolve(outputPath);
  const uniqueProdDirs = [
    ...new Set(
      [dirname(resolvedCanonicalProducts), ...prodDataDirs]
        .filter((d) => typeof d === "string" && d.trim().length > 0)
        .map((d) => resolve(d))
    )
  ];
  const canonicalProductsCandidates = uniqueProdDirs.map((d) => join(d, "products.json"));

  const targetsAnyProductionArtifact = () =>
    uniqueProdDirs.some(
      (prodDir) =>
        isPathWithinDirectory(resolvedOutput, prodDir) ||
        PROTECTED_PROD_SUBDIRS.some((sub) =>
          isPathWithinDirectory(resolvedOutput, join(prodDir, sub))
        ) ||
        PROTECTED_PROD_RELATIVE_FILES.some((rel) =>
          isSameFileOrCanonicalPath(resolvedOutput, join(prodDir, rel))
        ) ||
        isHardLinkedIntoDirectory(resolvedOutput, prodDir)
    );

  if (isSubsetCrawl) {
    const trimmedRaw = typeof rawOutput === "string" ? rawOutput.trim() : "";
    if (
      !trimmedRaw ||
      canonicalProductsCandidates.some((p) => isSameFileOrCanonicalPath(resolvedOutput, p))
    ) {
      throw new Error(
        "MONITOR_ONLY requires a non-production MONITOR_OUTPUT to protect the full snapshot"
      );
    }
    if (targetsAnyProductionArtifact()) {
      throw new Error(
        `MONITOR_ONLY requires a non-production MONITOR_OUTPUT outside production data directory (${resolvedOutput})`
      );
    }
    assertNotSymlinkFile(resolvedOutput, "output file");
    return { isCanonicalProductionOutput: false };
  }

  assertNotSymlinkFile(resolvedOutput, "output file");

  if (isSameDirectoryEntryPath(resolvedOutput, resolvedCanonicalProducts)) {
    return { isCanonicalProductionOutput: true };
  }

  if (canonicalProductsCandidates.some((p) => isHardLinkAliasToPath(resolvedOutput, p))) {
    throw new Error(
      `Refusing to publish through hard-linked output alias ${resolvedOutput}; point MONITOR_OUTPUT/MONITOR_DATA_DIR to the canonical products.json path (${resolvedCanonicalProducts})`
    );
  }

  if (targetsAnyProductionArtifact()) {
    throw new Error(
      `Refusing to write non-canonical MONITOR_OUTPUT inside production data directory (${resolvedOutput}); write to an isolated path outside production data/ or point MONITOR_OUTPUT to ${resolvedCanonicalProducts}`
    );
  }

  return { isCanonicalProductionOutput: false };
}

/**
 * Authoritatively checks whether two paths refer to the same physical file or target path,
 * handling symlinks, hardlinks (via kernel `dev:ino`), case-insensitive filesystems
 * (e.g. macOS APFS `data/PRODUCTS.JSON` vs `data/products.json`), and not-yet-created files.
 */
export function isSameFileOrCanonicalPath(pathA, pathB) {
  if (typeof pathA !== "string" || !pathA.trim() || typeof pathB !== "string" || !pathB.trim()) {
    return false;
  }
  const canonA = canonicalizePath(pathA);
  const canonB = canonicalizePath(pathB);
  if (canonA === canonB) return true;

  if (sameExistingInode(pathA, pathB) || sameExistingInode(canonA, canonB)) {
    return true;
  }

  const dirA = dirname(canonA);
  const dirB = dirname(canonB);
  const baseA = basename(canonA);
  const baseB = basename(canonB);

  if (baseA === baseB && sameExistingInode(dirA, dirB)) {
    return true;
  }

  if (baseA.toLowerCase() === baseB.toLowerCase()) {
    if (dirA === dirB || sameExistingInode(dirA, dirB)) {
      const probeDir = findDeepestExistingPath(dirA);
      if (isPathOnCaseInsensitiveFs(probeDir)) {
        return true;
      }
    }
  }

  if (canonA.toLowerCase() === canonB.toLowerCase()) {
    const ancestorA = findDeepestExistingPath(canonA);
    const ancestorB = findDeepestExistingPath(canonB);
    if (
      (ancestorA === ancestorB || sameExistingInode(ancestorA, ancestorB)) &&
      isPathOnCaseInsensitiveFs(ancestorA)
    ) {
      return true;
    }
  }

  return false;
}

export function isPathWithinDirectory(targetPath, dirPath) {
  if (
    typeof targetPath !== "string" ||
    !targetPath.trim() ||
    typeof dirPath !== "string" ||
    !dirPath.trim()
  ) {
    return false;
  }
  const canonTarget = canonicalizePath(targetPath);
  const canonDir = canonicalizePath(dirPath);
  if (isSameFileOrCanonicalPath(canonTarget, canonDir)) return true;
  let current = dirname(canonTarget);
  while (true) {
    if (isSameFileOrCanonicalPath(current, canonDir)) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Fails closed if the final path component itself is a symlink (preserving support for
 * legitimate parent directory symlinks such as `<release>/data -> /var/lib/resnode-radar/data`).
 */
export function assertNotSymlinkFile(filePath, label = "output file") {
  if (typeof filePath !== "string" || !filePath.trim()) return;
  const resolved = resolve(filePath);
  let st;
  try {
    st = lstatSync(resolved);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw new Error(`Failed to inspect ${label} ${resolved}: ${err?.message || err}`, {
      cause: err
    });
  }
  if (st.isSymbolicLink()) {
    const err = new Error(`Refusing to write through symlinked ${label} ${resolved}`);
    err.code = "RESNODE_SYMLINK_FORBIDDEN";
    throw err;
  }
}

function assertNoSymlinkSegmentsUnderRoot(rootDir, relativeSegments, label = "data path") {
  let cursor = resolve(rootDir);
  for (const segment of relativeSegments) {
    if (!segment || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) {
      const err = new Error(`Invalid relative segment "${segment}" for ${label}`);
      err.code = "RESNODE_SYMLINK_FORBIDDEN";
      throw err;
    }
    cursor = join(cursor, segment);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (err) {
      if (err?.code === "ENOENT") return cursor;
      throw err;
    }
    if (st.isSymbolicLink()) {
      const err = new Error(`Refusing to traverse symlinked ${label} ${cursor}`);
      err.code = "RESNODE_SYMLINK_FORBIDDEN";
      throw err;
    }
  }
  return cursor;
}

function hasProductionPublishRecordInSqlite(dbPath, busyTimeoutMs = 2_000) {
  let st;
  try {
    st = statSync(dbPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
    throw new Error(`Failed to inspect SQLite state DB ${dbPath}: ${err?.message || err}`, {
      cause: err
    });
  }
  if (!st.isFile() || st.size === 0) {
    return false;
  }
  const safeBusy = Math.max(50, Math.min(30_000, Math.round(Number(busyTimeoutMs) || 2_000)));
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${safeBusy}; PRAGMA query_only = ON;`);
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'runs')")
        .all()
        .map((row) => row?.name)
    );
    if (tables.has("meta")) {
      const metaRow = db
        .prepare("SELECT value FROM meta WHERE key = 'last_committed_publish'")
        .get();
      if (metaRow !== undefined && metaRow !== null) {
        return true;
      }
    }
    if (tables.has("runs")) {
      const runRows = db
        .prepare(
          "SELECT summary FROM runs WHERE summary IS NOT NULL ORDER BY started_at DESC LIMIT 50"
        )
        .all();
      for (const row of runRows) {
        if (typeof row?.summary !== "string" || !row.summary.trim()) continue;
        try {
          const parsed = JSON.parse(row.summary);
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            typeof parsed.snapshotId === "string" &&
            parsed.snapshotId.length > 0 &&
            typeof parsed.v1Sha256 === "string" &&
            /^[0-9a-f]{64}$/.test(parsed.v1Sha256)
          ) {
            return true;
          }
        } catch {
          // ignore non-JSON summaries when probing for production publish records
        }
      }
    }
    return false;
  } catch (err) {
    throw new Error(
      `Failed to inspect SQLite state DB ${dbPath} for subset isolation: ${err?.message || err}`,
      { cause: err }
    );
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failure
    }
  }
}

/**
 * Ensures a subset/non-production SQLite state DB path is strictly isolated from
 * production data directories and active production SQLite databases.
 */
export function assertIsolatedSubsetStateDbPath({
  stateDbPath,
  prodDataDirs = [],
  runKind = "subset",
  sqliteBusyTimeoutMs = 2_000
} = {}) {
  if (typeof stateDbPath !== "string" || !stateDbPath.trim() || stateDbPath.trim() === ":memory:") {
    return;
  }
  const resolvedStateDb = resolve(stateDbPath);
  const uniqueProdDirs = [
    ...new Set(
      prodDataDirs
        .filter((d) => typeof d === "string" && d.trim().length > 0)
        .map((d) => resolve(d))
    )
  ];

  const refuseProdDb = () => {
    throw new Error(
      `Refusing to write ${runKind} collection state into production data directory/SQLite DB ${resolvedStateDb}; set MONITOR_STATE_DB to an isolated non-production file`
    );
  };

  for (const prodDir of uniqueProdDirs) {
    if (
      isPathWithinDirectory(resolvedStateDb, prodDir) ||
      isHardLinkedIntoDirectory(resolvedStateDb, prodDir)
    ) {
      refuseProdDb();
    }
    const canonProdDir = canonicalizePath(prodDir);
    const candidateDbPaths = [
      resolveStateDbPath({ dataDir: prodDir }),
      join(prodDir, "state/collector.sqlite"),
      join(prodDir, "state/collection.sqlite"),
      join(prodDir, "state.sqlite"),
      join(prodDir, "collection.sqlite"),
      join(canonProdDir, "state/collector.sqlite"),
      join(canonProdDir, "state/collection.sqlite"),
      join(canonProdDir, "state.sqlite"),
      join(canonProdDir, "collection.sqlite"),
      join(dirname(canonProdDir), "state/collection.sqlite"),
      join(dirname(canonProdDir), "state/collector.sqlite")
    ].filter(Boolean);

    try {
      const pending = readPendingCommit(prodDir);
      if (pending?.pending?.stateDbPath) {
        candidateDbPaths.push(pending.pending.stateDbPath);
      }
    } catch {
      // ignore pending marker errors when building candidate list
    }

    for (const candidateDb of candidateDbPaths) {
      if (isSameFileOrCanonicalPath(resolvedStateDb, candidateDb)) {
        refuseProdDb();
      }
    }
  }

  if (hasProductionPublishRecordInSqlite(resolvedStateDb, sqliteBusyTimeoutMs)) {
    refuseProdDb();
  }

  assertNotSymlinkFile(resolvedStateDb, "state database");
}

export function hasPathOrAccessError(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  try {
    lstatSync(filePath);
    return true;
  } catch (err) {
    return err?.code !== "ENOENT" && err?.code !== "ENOTDIR";
  }
}

export function resolveStateDbPath({
  stateDbPath = null,
  dataDir = null,
  env = null,
  cwd = process.cwd()
} = {}) {
  const explicit = typeof stateDbPath === "string" ? stateDbPath.trim() : "";
  if (explicit) {
    return explicit === ":memory:" ? null : resolve(cwd, explicit);
  }
  const fromEnv = typeof env?.MONITOR_STATE_DB === "string" ? env.MONITOR_STATE_DB.trim() : "";
  if (fromEnv) {
    return fromEnv === ":memory:" ? null : resolve(cwd, fromEnv);
  }
  return dataDir ? join(resolve(cwd, dataDir), "state/collector.sqlite") : null;
}

export function resolvePublishedSiblingPaths({
  outputPath,
  dataDir = null,
  stateDbPath = null,
  checkV2Siblings = undefined
}) {
  const resolvedOutput = resolve(outputPath);
  const resolvedDataDir = dataDir ? resolve(dataDir) : null;
  const shouldCheckV2 =
    typeof checkV2Siblings === "boolean"
      ? checkV2Siblings
      : Boolean(
          resolvedDataDir &&
            isSameFileOrCanonicalPath(resolvedOutput, join(resolvedDataDir, "products.json"))
        );

  const siblings = [`${resolvedOutput}.gz`];
  if (shouldCheckV2 && resolvedDataDir) {
    siblings.push(
      join(resolvedDataDir, "v2/latest.json"),
      join(resolvedDataDir, "v2/journal.json"),
      join(resolvedDataDir, "snapshots"),
      join(resolvedDataDir, "state/collector.sqlite"),
      join(resolvedDataDir, "state/collection.sqlite"),
      join(resolvedDataDir, "state.sqlite"),
      join(resolvedDataDir, "collection.sqlite")
    );
  }
  const explicitStateDb = resolveStateDbPath({ stateDbPath });
  if (explicitStateDb) {
    siblings.push(explicitStateDb);
  }
  return [...new Set(siblings)];
}

/**
 * Shared fail-closed baseline JSON reader used by startup, subset pre-write check,
 * and `publishBatch`. Rejects non-ENOENT OS read errors unconditionally, and rejects
 * malformed JSON or non-plain-object JSON (e.g. `[]`, `null`, primitives) whenever
 * ANY published sibling (`.gz`, `v2/*`, `snapshots/`, or SQLite state DB) exists.
 */
export function readBaselineJsonFailClosed({
  outputPath,
  dataDir = null,
  stateDbPath = null,
  checkV2Siblings = undefined,
  label = "previous monitor snapshot",
  existingBytes = undefined
}) {
  let bytes = existingBytes;
  if (bytes === undefined) {
    try {
      bytes = readFileSync(outputPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { exists: false, bytes: null, sha256: null, payload: null, parseError: null };
      }
      throw new Error(`Failed to read ${label} ${outputPath}: ${err?.message || err}`, {
        cause: err
      });
    }
  }
  if (bytes === null) {
    return { exists: false, bytes: null, sha256: null, payload: null, parseError: null };
  }

  const sha256 = sha256Hex(bytes);
  try {
    const parsed = JSON.parse(bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("baseline snapshot must be a JSON object");
    }
    return { exists: true, bytes, sha256, payload: parsed, parseError: null };
  } catch (parseErr) {
    const siblingPaths = resolvePublishedSiblingPaths({
      outputPath,
      dataDir,
      stateDbPath,
      checkV2Siblings
    });
    if (siblingPaths.some((p) => hasPathOrAccessError(p))) {
      throw new Error(
        `Corrupt baseline JSON at ${outputPath}: ${parseErr.message} (existing published state/.gz preserved; refusing to overwrite)`,
        { cause: parseErr }
      );
    }
    return { exists: true, bytes, sha256: null, payload: null, parseError: parseErr };
  }
}

export function fsyncDir(dirPath) {
  const fd = openSync(dirPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeAllSync(fd, buf, writeFn = writeSync) {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeFn(fd, buf, offset, buf.length - offset);
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(`Short write: writeSync made zero progress (${offset}/${buf.length} bytes)`);
    }
    offset += written;
  }
  return offset;
}

export function atomicWriteAndSync(targetPath, content, mtimeDate = null) {
  const resolvedTarget = resolve(targetPath);
  const dir = dirname(resolvedTarget);
  mkdirSync(dir, { recursive: true });
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  const tmpPath = `${resolvedTarget}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;

  const fd = openSync(tmpPath, "wx", 0o644);
  try {
    try {
      writeAllSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (mtimeDate instanceof Date && Number.isFinite(mtimeDate.getTime())) {
      utimesSync(tmpPath, mtimeDate, mtimeDate);
    }
    renameSync(tmpPath, resolvedTarget);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore if already removed or renamed
    }
    throw err;
  }

  fsyncDir(dir);
  return bytes;
}

function createVerifiedGzip(jsonBytes, label = "payload") {
  const gzBytes = gzipSync(jsonBytes, { level: 9 });
  const roundtrip = gunzipSync(gzBytes);
  if (!roundtrip.equals(jsonBytes)) {
    throw new Error(`Gzip round-trip integrity check failed for ${label}`);
  }
  return gzBytes;
}

function createVerifiedBrotli(jsonBytes, label = "payload") {
  const brBytes = brotliCompressSync(jsonBytes, {
    params: {
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_QUALITY]: 9
    }
  });
  const roundtrip = brotliDecompressSync(brBytes);
  if (!roundtrip.equals(jsonBytes)) {
    throw new Error(`Brotli round-trip integrity check failed for ${label}`);
  }
  return brBytes;
}

export function isGzipMatchingBytes(gzPath, expectedBytes) {
  try {
    if (!existsSync(gzPath)) return false;
    return gunzipSync(readFileSync(gzPath)).equals(expectedBytes);
  } catch {
    return false;
  }
}

export function isBrotliMatchingBytes(brPath, expectedBytes) {
  try {
    const st = lstatSync(brPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    return brotliDecompressSync(readFileSync(brPath)).equals(expectedBytes);
  } catch {
    return false;
  }
}

function writeVerifiedGzipSidecar(targetPath, rawBytes, mtimeDate = new Date()) {
  const gzBytes = createVerifiedGzip(rawBytes, targetPath);
  atomicWriteAndSync(`${targetPath}.gz`, gzBytes, mtimeDate);
  return gzBytes;
}

function writeSyncedJsonAndGzip(
  jsonPath,
  data,
  mtimeDate = new Date(),
  { fsyncFile = true, fsyncJson = fsyncFile, fsyncGz = fsyncFile, includeBrotli = false, fsyncBr = fsyncGz } = {}
) {
  const jsonBytes = Buffer.from(`${JSON.stringify(data)}\n`, "utf8");
  const gzBytes = createVerifiedGzip(jsonBytes, jsonPath);
  const brBytes = includeBrotli ? createVerifiedBrotli(jsonBytes, jsonPath) : null;

  const gzPath = `${jsonPath}.gz`;
  const brPath = `${jsonPath}.br`;
  const targets = [
    [jsonPath, jsonBytes, fsyncJson],
    [gzPath, gzBytes, fsyncGz],
    ...(brBytes ? [[brPath, brBytes, fsyncBr]] : [])
  ];
  const created = [];
  try {
    for (const [path, buf, shouldFsync] of targets) {
      const fd = fs.openSync(path, "wx", 0o644);
      created.push(path);
      try {
        writeAllSync(fd, buf);
        if (shouldFsync) {
          fs.fsyncSync(fd);
        }
      } finally {
        fs.closeSync(fd);
      }
      utimesSync(path, mtimeDate, mtimeDate);
    }
  } catch (err) {
    for (const path of created) {
      try {
        unlinkSync(path);
      } catch {
        // Ignore cleanup failure
      }
    }
    throw err;
  }

  return { jsonBytes, gzBytes, brBytes };
}

export function verifyPublishedSnapDir(snapDir, expectedSnapId, expectedSnapshotSha256OrOptions = null) {
  const opts =
    typeof expectedSnapshotSha256OrOptions === "string"
      ? { expectedSnapshotSha256: expectedSnapshotSha256OrOptions }
      : expectedSnapshotSha256OrOptions && typeof expectedSnapshotSha256OrOptions === "object"
        ? expectedSnapshotSha256OrOptions
        : {};
  const { expectedSnapshotSha256 = null, expectedV1Sha256 = null, v1Payload = null } = opts;

  try {
    const snapJsonPath = join(snapDir, "snapshot.json");
    const snapGzPath = `${snapJsonPath}.gz`;
    const snapBrPath = `${snapJsonPath}.br`;
    if (!existsSync(snapJsonPath) || !existsSync(snapGzPath)) return false;

    const snapBytes = readFileSync(snapJsonPath);
    if (expectedSnapshotSha256 && sha256Hex(snapBytes) !== expectedSnapshotSha256) return false;
    if (!gunzipSync(readFileSync(snapGzPath)).equals(snapBytes)) return false;
    let snapBrStat = null;
    try {
      snapBrStat = lstatSync(snapBrPath);
    } catch (err) {
      if (err?.code !== "ENOENT") return false;
    }
    if (snapBrStat) {
      if (snapBrStat.isSymbolicLink() || !snapBrStat.isFile()) return false;
      if (!brotliDecompressSync(readFileSync(snapBrPath)).equals(snapBytes)) return false;
    }

    const compact = CompactSnapshotSchema.parse(JSON.parse(snapBytes.toString("utf8")));
    if (
      compact.schemaVersion !== 2 ||
      compact.dictVersion !== DICT_VERSION ||
      compact.snapshotId !== expectedSnapId
    ) {
      return false;
    }
    if (expectedV1Sha256 && compact.v1Sha256 !== expectedV1Sha256) return false;

    const compactProductsBySource = new Map();
    for (const prod of compact.products || []) {
      if (!prod?.sourceId || !prod?.id) return false;
      if (!compactProductsBySource.has(prod.sourceId)) {
        compactProductsBySource.set(prod.sourceId, new Set());
      }
      compactProductsBySource.get(prod.sourceId).add(prod.id);
    }

    const expectedProductsBySource = new Map();
    if (v1Payload) {
      if (
        compact.generatedAt !== v1Payload.generatedAt ||
        compact.publishedAt !== (v1Payload.publishedAt || v1Payload.generatedAt) ||
        compact.products.length !== v1Payload.products.length ||
        compact.sourceCount !== v1Payload.sourceCount
      ) {
        return false;
      }

      for (const prod of v1Payload.products) {
        if (!expectedProductsBySource.has(prod.sourceId)) {
          expectedProductsBySource.set(prod.sourceId, new Map());
        }
        expectedProductsBySource.get(prod.sourceId).set(prod.id, prod);
      }

      const compactSourceIds = Object.keys(compact.sources || {});
      if (compactSourceIds.length !== expectedProductsBySource.size) return false;
      for (const sourceId of expectedProductsBySource.keys()) {
        if (!Object.hasOwn(compact.sources, sourceId)) return false;
      }

      assertLosslessParity(v1Payload, snapBytes);
    }

    const sourceIds = Object.keys(compact.sources || {});
    if (
      sourceIds.length === 0 ||
      sourceIds.length !== compact.sourceCount ||
      sourceIds.length !== compactProductsBySource.size
    ) {
      return false;
    }

    for (const sourceId of sourceIds) {
      const aJson = join(snapDir, "audit", `${sourceId}.json`);
      const aGz = `${aJson}.gz`;
      if (!existsSync(aJson) || !existsSync(aGz)) return false;
      const aBytes = readFileSync(aJson);
      if (!gunzipSync(readFileSync(aGz)).equals(aBytes)) return false;
      const aParsed = SourceAuditSchema.parse(JSON.parse(aBytes.toString("utf8")));
      if (
        aParsed.snapshotId !== expectedSnapId ||
        aParsed.sourceId !== sourceId ||
        aParsed.generatedAt !== compact.generatedAt
      ) {
        return false;
      }
      const auditRecords = aParsed.records || {};
      const auditRecordIds = Object.keys(auditRecords);
      const compactIds = compactProductsBySource.get(sourceId);
      if (!compactIds || auditRecordIds.length !== compactIds.size) return false;
      for (const id of compactIds) {
        if (!Object.hasOwn(auditRecords, id) || auditRecords[id]?.id !== id) return false;
      }
      if (v1Payload) {
        const expectedMap = expectedProductsBySource.get(sourceId);
        if (!expectedMap || auditRecordIds.length !== expectedMap.size) return false;
        for (const [id, prod] of expectedMap.entries()) {
          if (!Object.hasOwn(auditRecords, id)) return false;
          const rec = auditRecords[id];
          if (
            rec?.id !== prod.id ||
            rec?.status !== prod.status ||
            rec?.evidence !== prod.evidence
          ) {
            return false;
          }
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

const PENDING_COMMIT_FILENAME = ".pending-commit.json";

function pendingCommitPath(dataDir) {
  return join(dataDir, "v2", PENDING_COMMIT_FILENAME);
}

function stagedV1Paths(dataDir, snapId) {
  const file = `.staged-v1-${snapId}.json`;
  const gzFile = `${file}.gz`;
  const v2Dir = join(dataDir, "v2");
  return {
    file,
    gzFile,
    jsonPath: join(v2Dir, file),
    gzPath: join(v2Dir, gzFile)
  };
}

function readOptionalFileSync(filePath, encoding = null, label = "file") {
  try {
    return encoding ? readFileSync(filePath, encoding) : readFileSync(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw new Error(
      `Failed to read ${label} ${filePath}: ${err?.message || err}`,
      { cause: err }
    );
  }
}

function removeFileIfExistsAndSync(filePath) {
  if (!filePath) return false;
  const resolved = resolve(filePath);
  try {
    unlinkSync(resolved);
    fsyncDir(dirname(resolved));
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

function promoteStagedFileAtomic(stagedPath, targetPath, fallbackBytes, mtimeDate = null) {
  const resolvedTarget = resolve(targetPath);
  mkdirSync(dirname(resolvedTarget), { recursive: true });
  if (stagedPath && existsSync(stagedPath)) {
    const resolvedStaged = resolve(stagedPath);
    try {
      renameSync(resolvedStaged, resolvedTarget);
      fsyncDir(dirname(resolvedTarget));
      if (dirname(resolvedStaged) !== dirname(resolvedTarget)) {
        fsyncDir(dirname(resolvedStaged));
      }
      return;
    } catch (err) {
      if (err?.code !== "EXDEV") throw err;
      atomicWriteAndSync(resolvedTarget, fallbackBytes, mtimeDate);
      removeFileIfExistsAndSync(resolvedStaged);
      return;
    }
  }
  atomicWriteAndSync(resolvedTarget, fallbackBytes, mtimeDate);
}

function writePendingCommit(dataDir, entry) {
  const record = {
    schemaVersion: 2,
    ...entry,
    updatedAt: new Date().toISOString()
  };
  atomicWriteAndSync(pendingCommitPath(dataDir), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

function hasPendingCommitMarker(dataDir) {
  try {
    statSync(pendingCommitPath(dataDir));
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    return true;
  }
}

function readPendingCommit(dataDir) {
  const markerPath = pendingCommitPath(dataDir);
  let raw;
  try {
    raw = readFileSync(markerPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { absent: true, corrupt: false, pending: null };
    }
    throw new Error(
      `Failed to read pending commit marker ${markerPath}: ${err?.message || err}`,
      { cause: err }
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { absent: false, corrupt: true, pending: null };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.schemaVersion !== 2 ||
    !["prepared", "state_committed"].includes(parsed.state) ||
    typeof parsed.snapId !== "string" ||
    !parsed.snapId ||
    parsed.snapId.includes("..") ||
    parsed.snapId.includes("/") ||
    parsed.snapId.includes("\\") ||
    typeof parsed.v1Sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(parsed.v1Sha256) ||
    typeof parsed.generatedAt !== "string" ||
    !parsed.generatedAt ||
    typeof parsed.stagedV1File !== "string" ||
    basename(parsed.stagedV1File) !== parsed.stagedV1File ||
    !parsed.stagedV1File.startsWith(".staged-v1-") ||
    !parsed.stagedV1File.endsWith(".json") ||
    (parsed.stateDbPath !== undefined &&
      parsed.stateDbPath !== null &&
      typeof parsed.stateDbPath !== "string")
  ) {
    return { absent: false, corrupt: true, pending: null };
  }
  const v2Dir = join(dataDir, "v2");
  const stagedV1Path = join(v2Dir, parsed.stagedV1File);
  const stagedV1GzPath = `${stagedV1Path}.gz`;
  return {
    absent: false,
    corrupt: false,
    pending: {
      ...parsed,
      stagedV1Path,
      stagedV1GzPath
    }
  };
}

function cleanupPendingCommit(dataDir, pending = null) {
  let changed = false;
  if (pending?.stagedV1Path) {
    changed = removeFileIfExistsAndSync(pending.stagedV1Path) || changed;
  }
  if (pending?.stagedV1GzPath) {
    changed = removeFileIfExistsAndSync(pending.stagedV1GzPath) || changed;
  }
  changed = removeFileIfExistsAndSync(pendingCommitPath(dataDir)) || changed;
  return changed;
}

function checkSqliteCommittedPublish(dbPath, { snapshotId, v1Sha256, busyTimeoutMs = 5_000 }) {
  if (!dbPath || !snapshotId || !v1Sha256) return false;
  try {
    statSync(dbPath);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw new Error(
      `Failed to stat SQLite state DB at ${dbPath} for pending publish ${snapshotId}: ${err?.message || err}`,
      { cause: err }
    );
  }
  const safeBusy = Math.max(50, Math.min(30_000, Math.round(Number(busyTimeoutMs) || 5_000)));
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA busy_timeout = ${safeBusy}; PRAGMA query_only = ON;`);
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'runs')")
        .all()
        .map((row) => row?.name)
    );
    let malformedError = null;
    if (tables.has("meta")) {
      const metaRow = db
        .prepare("SELECT value FROM meta WHERE key = 'last_committed_publish'")
        .get();
      if (metaRow !== undefined && metaRow !== null) {
        if (typeof metaRow.value !== "string" || !metaRow.value.trim()) {
          malformedError = new Error(
            `Malformed meta.last_committed_publish in ${dbPath}: empty or non-string value`
          );
        } else {
          let parsed = null;
          try {
            parsed = JSON.parse(metaRow.value);
          } catch (parseErr) {
            malformedError = new Error(
              `Malformed JSON in meta.last_committed_publish in ${dbPath}: ${parseErr?.message || parseErr}`,
              { cause: parseErr }
            );
          }
          if (!malformedError) {
            if (
              !parsed ||
              typeof parsed !== "object" ||
              Array.isArray(parsed) ||
              typeof parsed.snapshotId !== "string" ||
              !parsed.snapshotId ||
              typeof parsed.v1Sha256 !== "string" ||
              !/^[0-9a-f]{64}$/.test(parsed.v1Sha256)
            ) {
              malformedError = new Error(
                `Malformed meta.last_committed_publish in ${dbPath}: expected JSON object with non-empty string snapshotId and 64-hex v1Sha256`
              );
            } else if (parsed.snapshotId === snapshotId && parsed.v1Sha256 === v1Sha256) {
              return true;
            }
          }
        }
      }
    }
    if (tables.has("runs")) {
      const runCols = new Set(
        db.prepare("PRAGMA table_info(runs)").all().map((c) => c?.name)
      );
      const hasFinishedAt = runCols.has("finished_at");
      const runRows = db
        .prepare(
          hasFinishedAt
            ? "SELECT finished_at, summary FROM runs ORDER BY started_at DESC"
            : "SELECT summary FROM runs ORDER BY started_at DESC"
        )
        .all();
      for (const row of runRows) {
        if (row?.summary === null || row?.summary === undefined) {
          if (hasFinishedAt && (row.finished_at === null || row.finished_at === undefined)) {
            continue;
          }
          malformedError =
            malformedError ||
            new Error(`Malformed runs.summary in ${dbPath}: missing summary value`);
          continue;
        }
        if (typeof row.summary !== "string") {
          malformedError =
            malformedError ||
            new Error(`Malformed runs.summary in ${dbPath}: non-string summary value`);
          continue;
        }
        if (!row.summary.trim()) {
          malformedError =
            malformedError ||
            new Error(`Malformed runs.summary in ${dbPath}: empty summary value`);
          continue;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(row.summary);
        } catch (parseErr) {
          malformedError =
            malformedError ||
            new Error(
              `Malformed JSON in runs.summary in ${dbPath}: ${parseErr?.message || parseErr}`,
              { cause: parseErr }
            );
          continue;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          malformedError =
            malformedError ||
            new Error(`Malformed runs.summary in ${dbPath}: expected JSON object`);
          continue;
        }
        if (parsed.snapshotId === snapshotId && parsed.v1Sha256 === v1Sha256) {
          return true;
        }
        const hasSnapshotIdProp = Object.hasOwn(parsed, "snapshotId");
        const hasV1Sha256Prop = Object.hasOwn(parsed, "v1Sha256");
        const validSnapshotId =
          typeof parsed.snapshotId === "string" && parsed.snapshotId.length > 0;
        const validV1Sha256 =
          typeof parsed.v1Sha256 === "string" && /^[0-9a-f]{64}$/.test(parsed.v1Sha256);
        if ((hasSnapshotIdProp || hasV1Sha256Prop) && (!validSnapshotId || !validV1Sha256)) {
          malformedError =
            malformedError ||
            new Error(
              `Malformed runs.summary in ${dbPath}: invalid publish metadata (expected non-empty string snapshotId and 64-hex v1Sha256)`
            );
          continue;
        }
      }
    }
    if (malformedError) {
      throw malformedError;
    }
    return false;
  } catch (err) {
    throw new Error(
      `Failed to verify SQLite commit record at ${dbPath} for pending publish ${snapshotId}: ${err?.message || err}`,
      { cause: err }
    );
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failure
    }
  }
}

/**
 * Resolves any interrupted 2-phase SQLite+publish transaction recorded in
 * `data/v2/.pending-commit.json`. Must be called inside `.publish.lock`.
 */
async function reconcilePendingCommitUnlocked({
  dataDir,
  v1OutputPath,
  stateDbPath = null,
  isStateCommitted = null,
  sqliteBusyTimeoutMs = 5_000,
  logger = console
}) {
  const markerPath = pendingCommitPath(dataDir);
  try {
    statSync(markerPath);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { action: "none" };
    }
    throw new Error(
      `Failed to stat pending commit marker ${markerPath}: ${err?.message || err}`,
      { cause: err }
    );
  }

  const markerResult = readPendingCommit(dataDir);
  if (markerResult.absent) {
    return { action: "none" };
  }
  if (markerResult.corrupt || !markerResult.pending) {
    removeFileIfExistsAndSync(markerPath);
    return { action: "cleaned_corrupt" };
  }
  const pending = markerResult.pending;

  // If products.json already contains this exact committed payload, just remove leftover staging files.
  // Fail closed on any non-ENOENT OS read error (e.g. EACCES/EIO) so an unreadable newer baseline
  // can NEVER have its rollback-timestamp guard bypassed and be overwritten by an older batch.
  let existingV1Payload = null;
  const existingBytes = readOptionalFileSync(v1OutputPath, null, "v1 baseline");
  if (existingBytes !== null) {
    if (sha256Hex(existingBytes) === pending.v1Sha256) {
      cleanupPendingCommit(dataDir, pending);
      return { action: "already_promoted", snapId: pending.snapId };
    }
    try {
      existingV1Payload = JSON.parse(existingBytes.toString("utf8"));
    } catch {
      existingV1Payload = null;
    }
  }

  let stateCommitted = pending.state === "state_committed";
  if (!stateCommitted && pending.state === "prepared") {
    if (typeof isStateCommitted === "function") {
      stateCommitted = Boolean(
        await isStateCommitted({
          snapshotId: pending.snapId,
          v1Sha256: pending.v1Sha256,
          generatedAt: pending.generatedAt
        })
      );
    } else {
      const candidateDbPaths = [
        ...new Set(
          [pending.stateDbPath, stateDbPath]
            .filter((p) => typeof p === "string" && p.trim().length > 0)
            .map((p) => resolve(p))
        )
      ];
      for (const candidateDbPath of candidateDbPaths) {
        if (
          checkSqliteCommittedPublish(candidateDbPath, {
            snapshotId: pending.snapId,
            v1Sha256: pending.v1Sha256,
            busyTimeoutMs: sqliteBusyTimeoutMs
          })
        ) {
          stateCommitted = true;
          break;
        }
      }
    }
  }

  if (!stateCommitted) {
    // SQLite commit never completed -> discard staged v1 and keep prior published inventory untouched.
    cleanupPendingCommit(dataDir, pending);
    return { action: "aborted_uncommitted", snapId: pending.snapId };
  }

  // SQLite state ALREADY committed -> verify staged v1 payload and roll forward!
  let stagedBytes;
  try {
    stagedBytes = readFileSync(pending.stagedV1Path);
  } catch (err) {
    if (err?.code === "ENOENT") {
      logger.warn?.(
        `[reconcile] Committed pending publish ${pending.snapId} missing staged v1 file; skipping roll-forward`
      );
      cleanupPendingCommit(dataDir, pending);
      return { action: "missing_staged_v1", snapId: pending.snapId };
    }
    throw new Error(
      `Failed to read staged v1 payload ${pending.stagedV1Path} for committed pending publish ${pending.snapId}: ${err?.message || err}`,
      { cause: err }
    );
  }

  let stagedPayload;
  try {
    if (sha256Hex(stagedBytes) !== pending.v1Sha256) {
      throw new Error("Staged v1 SHA-256 mismatch");
    }
    stagedPayload = JSON.parse(stagedBytes.toString("utf8"));
    const errors = validateMonitorPayload(stagedPayload);
    if (errors.length > 0) {
      throw new Error(`Invalid staged v1 payload: ${errors[0]}`);
    }
    if (formatSnapshotId(stagedPayload.generatedAt, pending.v1Sha256) !== pending.snapId) {
      throw new Error("Staged v1 snapshotId mismatch");
    }
  } catch (err) {
    logger.warn?.(
      `[reconcile] Staged v1 payload for ${pending.snapId} failed integrity check (${err.message}); discarding`
    );
    cleanupPendingCommit(dataDir, pending);
    return { action: "invalid_staged_v1", snapId: pending.snapId };
  }

  // Guard against rolling backward if a strictly newer v1 baseline already landed on disk.
  const stagedMs = timestampMs(stagedPayload.generatedAt);
  const existingMs = timestampMs(existingV1Payload?.generatedAt);
  if (Number.isFinite(stagedMs) && Number.isFinite(existingMs) && stagedMs < existingMs) {
    cleanupPendingCommit(dataDir, pending);
    return { action: "skipped_older", snapId: pending.snapId };
  }

  const mtimeDate = new Date(
    Date.parse(stagedPayload.publishedAt || stagedPayload.generatedAt) || Date.now()
  );
  assertNotSymlinkFile(v1OutputPath, "output file");
  assertNotSymlinkFile(`${v1OutputPath}.gz`, "gzip sidecar");
  promoteStagedFileAtomic(pending.stagedV1Path, v1OutputPath, stagedBytes, mtimeDate);

  assertNotSymlinkFile(`${v1OutputPath}.gz`, "gzip sidecar");
  if (existsSync(pending.stagedV1GzPath) && isGzipMatchingBytes(pending.stagedV1GzPath, stagedBytes)) {
    const stagedGzBytes = readFileSync(pending.stagedV1GzPath);
    promoteStagedFileAtomic(pending.stagedV1GzPath, `${v1OutputPath}.gz`, stagedGzBytes, mtimeDate);
  } else {
    writeVerifiedGzipSidecar(v1OutputPath, stagedBytes, mtimeDate);
    removeFileIfExistsAndSync(pending.stagedV1GzPath);
  }

  const expectedSnapDir = join(dataDir, "snapshots", pending.snapId);
  const snapDirValid = verifyPublishedSnapDir(expectedSnapDir, pending.snapId, {
    expectedSnapshotSha256: pending.snapshotSha256 || null,
    expectedV1Sha256: pending.v1Sha256,
    v1Payload: stagedPayload
  });

  if (snapDirValid) {
    const actualSnapshotSha256 = sha256Hex(readFileSync(join(expectedSnapDir, "snapshot.json")));
    writeLatestPointer(dataDir, {
      snapId: pending.snapId,
      v1Sha256: pending.v1Sha256,
      generatedAt: stagedPayload.generatedAt,
      publishedAt: stagedPayload.publishedAt || stagedPayload.generatedAt
    });
    writeJournal(dataDir, {
      snapId: pending.snapId,
      generatedAt: stagedPayload.generatedAt,
      v1Sha256: pending.v1Sha256,
      snapshotSha256: actualSnapshotSha256,
      state: "completed"
    });
  } else {
    writeJournal(dataDir, {
      snapId: pending.snapId,
      generatedAt: stagedPayload.generatedAt,
      v1Sha256: pending.v1Sha256,
      ...(pending.snapshotSha256 ? { snapshotSha256: pending.snapshotSha256 } : {}),
      state: "v1_committed"
    });
  }

  removeFileIfExistsAndSync(markerPath);
  logger.log?.(`[reconcile] Rolled forward committed state -> ${pending.snapId}`);
  return {
    action: "rolled_forward",
    snapId: pending.snapId,
    v1Sha256: pending.v1Sha256,
    payload: stagedPayload
  };
}

function writeJournal(dataDir, entry) {
  const journalPath = join(dataDir, "v2/journal.json");
  const record = PublishJournalSchema.parse({
    schemaVersion: 2,
    ...entry,
    updatedAt: new Date().toISOString()
  });
  atomicWriteAndSync(journalPath, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

function buildStagingDirectory(
  fullPayload,
  { dataDir, v1Sha256, snapId, observationsByProduct = new Map(), logger = console }
) {
  const stagingRoot = join(dataDir, ".staging");
  mkdirSync(stagingRoot, { recursive: true });
  const stagingDir = join(
    stagingRoot,
    `${snapId}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  );
  const auditDir = join(stagingDir, "audit");
  mkdirSync(auditDir, { recursive: true });

  const mtimeDate = new Date(Date.parse(fullPayload.publishedAt || fullPayload.generatedAt) || Date.now());
  try {
    const { snapshot, audits } = projectToCompact(fullPayload, {
      v1Sha256,
      snapshotId: snapId,
      observationsByProduct
    });

    const { jsonBytes: snapBytes, gzBytes: snapGz, brBytes: snapBr } = writeSyncedJsonAndGzip(
      join(stagingDir, "snapshot.json"),
      snapshot,
      mtimeDate,
      { includeBrotli: true }
    );

    if (snapBytes.length > SNAPSHOT_HARD_CEILING_BYTES) {
      throw new Error(
        `CompactSnapshot exceeded hard safety ceiling (${snapBytes.length} > ${SNAPSHOT_HARD_CEILING_BYTES})`
      );
    }
    if (snapGz.length > SNAPSHOT_SOFT_WARN_GZIP_BYTES) {
      logger.warn?.(
        `[publisher] Soft budget warning: snapshot.json.gz is ${(snapGz.length / 1024).toFixed(1)} KiB`
      );
    }

    assertLosslessParity(fullPayload, snapBytes);

    for (const [sourceId, auditPayload] of audits.entries()) {
      // Keep fsync on the compact `.json.gz` sidecar (which holds the exact snapshot observations
      // harvested by reconcilePublishedState) while skipping redundant fsync on the plain `.json` copy.
      const { jsonBytes: aBytes, gzBytes: aGz } = writeSyncedJsonAndGzip(
        join(auditDir, `${sourceId}.json`),
        auditPayload,
        mtimeDate,
        { fsyncJson: false, fsyncGz: true }
      );
      if (aBytes.length > AUDIT_HARD_CEILING_BYTES) {
        throw new Error(`Audit shard ${sourceId} exceeded hard safety ceiling (${aBytes.length})`);
      }
      if (aGz.length > AUDIT_SOFT_WARN_GZIP_BYTES) {
        logger.warn?.(
          `[publisher] Soft budget warning: audit/${sourceId}.json.gz is ${(aGz.length / 1024).toFixed(1)} KiB`
        );
      }
    }

    fsyncDir(auditDir);
    fsyncDir(stagingDir);
    fsyncDir(stagingRoot);

    return {
      stagingDir,
      snapshotSha256: sha256Hex(snapBytes),
      snapshotGzipBytes: snapGz.length,
      snapshotBrotliBytes: snapBr?.length ?? 0
    };
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Safely publishes a verified staging directory to `data/snapshots/<snapId>`.
 * Handles non-empty corrupt existing directories via `.quarantine` move + parent dir fsync
 * to prevent Linux rename(2) ENOTEMPTY/EEXIST failures across recovery cycles.
 */
export function publishVerifiedSnapDir({
  dataDir,
  snapId,
  v1Sha256,
  generatedAt,
  stagingDir,
  snapshotSha256,
  v1Payload = null,
  forceReplace = false,
  onQuarantined
}) {
  const snapshotsRoot = join(dataDir, "snapshots");
  mkdirSync(snapshotsRoot, { recursive: true });
  const finalDir = join(snapshotsRoot, snapId);

  if (!existsSync(finalDir)) {
    renameSync(stagingDir, finalDir);
    fsyncDir(dirname(stagingDir));
    fsyncDir(snapshotsRoot);
    return { reused: false, quarantined: null };
  }

  if (
    !forceReplace &&
    verifyPublishedSnapDir(finalDir, snapId, {
      expectedSnapshotSha256: snapshotSha256,
      expectedV1Sha256: v1Sha256,
      v1Payload
    })
  ) {
    rmSync(stagingDir, { recursive: true, force: true });
    fsyncDir(dirname(stagingDir));
    return { reused: true, quarantined: null };
  }

  // Existing directory is corrupt or incomplete -> isolate into .quarantine before replacing
  const quarantineRoot = join(dataDir, ".quarantine");
  mkdirSync(quarantineRoot, { recursive: true });
  const quarantineDir = join(
    quarantineRoot,
    `${snapId}.${Date.now()}.${process.pid}.${Math.random().toString(16).slice(2, 8)}`
  );

  writeJournal(dataDir, {
    snapId,
    generatedAt,
    v1Sha256,
    snapshotSha256,
    state: "quarantining",
    quarantineDir
  });

  renameSync(finalDir, quarantineDir);
  fsyncDir(quarantineRoot);
  fsyncDir(snapshotsRoot);

  if (typeof onQuarantined === "function") {
    onQuarantined({ finalDir, quarantineDir });
  }

  renameSync(stagingDir, finalDir);
  fsyncDir(dirname(stagingDir));
  fsyncDir(snapshotsRoot);
  return { reused: false, quarantined: quarantineDir };
}

function writeLatestPointer(dataDir, { snapId, v1Sha256, generatedAt, publishedAt }) {
  const pointer = LatestPointerSchema.parse({
    schemaVersion: 2,
    dictVersion: DICT_VERSION,
    mode: "v2",
    snapshotId: snapId,
    v1Sha256,
    generatedAt,
    publishedAt: publishedAt || generatedAt,
    snapshotPath: `data/snapshots/${snapId}/snapshot.json`,
    auditDirPath: `data/snapshots/${snapId}/audit`
  });
  atomicWriteAndSync(join(dataDir, "v2/latest.json"), `${JSON.stringify(pointer, null, 2)}\n`);
  return pointer;
}

/**
 * Garbage-collects expired immutable snapshots (>retainHours or beyond maxSnapshots),
 * stale .staging (>30m), and .quarantine (>10m) ONLY while journal is completed.
 * Must be called inside `.publish.lock`.
 */
export function collectGarbageUnlocked(
  dataDir,
  {
    activeSnapId,
    protectedSnapIds = [],
    retainHours = DEFAULT_SNAPSHOT_RETAIN_HOURS,
    maxSnapshots = DEFAULT_MAX_SNAPSHOTS,
    nowMs = Date.now(),
    quarantineMaxAgeMs = 10 * 60_000,
    stagingMaxAgeMs = 30 * 60_000
  } = {}
) {
  let journalCompleted = true;
  const journalPath = join(dataDir, "v2/journal.json");
  try {
    const rawJournal = readFileSync(journalPath, "utf8");
    const j = JSON.parse(rawJournal);
    journalCompleted = j.state === "completed";
  } catch (err) {
    journalCompleted = err?.code === "ENOENT";
  }
  if (!journalCompleted || hasPendingCommitMarker(dataDir)) return { removedSnapshots: 0 };

  const latestPath = join(dataDir, "v2/latest.json");
  const latestText = readOptionalFileSync(latestPath, "utf8", "v2/latest.json");
  let latestActiveSnapId = null;
  if (latestText !== null) {
    let parsedLatest;
    try {
      parsedLatest = LatestPointerSchema.parse(JSON.parse(latestText));
    } catch (err) {
      throw new Error(
        `Cannot run garbage collection with corrupt v2/latest.json (${latestPath}): ${err?.message || err}`,
        { cause: err }
      );
    }
    if (parsedLatest.mode === "v2") {
      const expectedSnapshotPath = `data/snapshots/${parsedLatest.snapshotId}/snapshot.json`;
      const expectedAuditDirPath = `data/snapshots/${parsedLatest.snapshotId}/audit`;
      if (
        parsedLatest.snapshotPath !== expectedSnapshotPath ||
        parsedLatest.auditDirPath !== expectedAuditDirPath
      ) {
        throw new Error(
          `Cannot run garbage collection with inconsistent v2/latest.json (${latestPath}): snapshotId "${parsedLatest.snapshotId}" disagrees with snapshotPath "${parsedLatest.snapshotPath}" or auditDirPath "${parsedLatest.auditDirPath}"`
        );
      }
      latestActiveSnapId = parsedLatest.snapshotId;
    }
  }

  const resolvedActiveSnapId =
    typeof activeSnapId === "string" && activeSnapId.trim()
      ? activeSnapId.trim()
      : latestActiveSnapId;

  const keep = new Set(
    [resolvedActiveSnapId, latestActiveSnapId, ...protectedSnapIds].filter(Boolean)
  );
  const snapshotsRoot = join(dataDir, "snapshots");
  let removedSnapshots = 0;

  if (existsSync(snapshotsRoot)) {
    const entries = readdirSync(snapshotsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("snap_"))
      .map((d) => {
        const parts = d.name.split("_");
        const ts = Number(parts[1]);
        const full = join(snapshotsRoot, d.name);
        const mtimeMs = Number.isFinite(ts) ? ts : statSync(full).mtimeMs;
        return { name: d.name, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    // Always protect the two newest snapshots (current + immediate predecessor)
    for (const item of entries.slice(0, 2)) keep.add(item.name);

    const cutoffMs = nowMs - retainHours * 3600_000;
    entries.forEach((item, idx) => {
      if (keep.has(item.name)) return;
      if (idx >= maxSnapshots || item.mtimeMs < cutoffMs) {
        rmSync(item.full, { recursive: true, force: true });
        removedSnapshots += 1;
      }
    });
    if (removedSnapshots > 0) fsyncDir(snapshotsRoot);
  }

  for (const [sub, maxAge] of [
    [".quarantine", quarantineMaxAgeMs],
    [".staging", stagingMaxAgeMs]
  ]) {
    const dir = join(dataDir, sub);
    if (!existsSync(dir)) continue;
    let changed = false;
    for (const entry of readdirSync(dir)) {
      const target = join(dir, entry);
      try {
        if (nowMs - statSync(target).mtimeMs >= maxAge) {
          rmSync(target, { recursive: true, force: true });
          changed = true;
        }
      } catch {
        // ignore concurrent disappearance
      }
    }
    if (changed) fsyncDir(dir);
  }

  // Clean up any orphaned staged v1 files inside data/v2 once journal is completed
  const v2Dir = join(dataDir, "v2");
  if (existsSync(v2Dir)) {
    let changedV2 = false;
    for (const entry of readdirSync(v2Dir)) {
      if (
        (entry.startsWith(".staged-v1-") && (entry.endsWith(".json") || entry.endsWith(".json.gz"))) ||
        entry === PENDING_COMMIT_FILENAME
      ) {
        try {
          rmSync(join(v2Dir, entry), { force: true });
          changedV2 = true;
        } catch {
          // ignore concurrent disappearance
        }
      }
    }
    if (changedV2) fsyncDir(v2Dir);
  }

  return { removedSnapshots };
}

function canonicalObservationKey(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalObservationKey(v)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalObservationKey(value[k])}`).join(",")}}`;
}

/**
 * Harvests surviving valid `observations` per `(sourceId, productId)` from BOTH
 * `snapDir/audit/<sourceId>.json` AND `snapDir/audit/<sourceId>.json.gz`, unioning
 * valid records from both files alongside optional caller-supplied observations so
 * healthy siblings and `.json.gz`-only survivors never lose observation history
 * during snapshot repair.
 */
function harvestObservationsFromSnapDir(snapDir, v1Payload, extraObservations = null) {
  const expectedSourceByProductId = new Map();
  const expectedSourceIds = new Set();
  for (const prod of v1Payload?.products ?? []) {
    if (prod?.id && prod?.sourceId) {
      expectedSourceByProductId.set(prod.id, prod.sourceId);
      expectedSourceIds.add(prod.sourceId);
    }
  }

  const out = new Map();
  const mergeList = (productId, items) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const existing = out.get(productId) || [];
    const seen = new Set(existing.map((entry) => canonicalObservationKey(entry)));
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const serialized = canonicalObservationKey(item);
      if (seen.has(serialized)) continue;
      seen.add(serialized);
      existing.push(item);
    }
    if (existing.length > 0) {
      existing.sort((a, b) => String(b?.at || "").localeCompare(String(a?.at || "")));
      out.set(productId, existing);
    }
  };

  const auditDir = join(snapDir, "audit");
  if (existsSync(auditDir)) {
    for (const sourceId of expectedSourceIds) {
      const jsonPath = join(auditDir, `${sourceId}.json`);
      const gzPath = `${jsonPath}.gz`;
      for (const readCandidate of [
        () => (existsSync(jsonPath) ? JSON.parse(readFileSync(jsonPath, "utf8")) : null),
        () => (existsSync(gzPath) ? JSON.parse(gunzipSync(readFileSync(gzPath)).toString("utf8")) : null)
      ]) {
        let parsed = null;
        try {
          parsed = readCandidate();
        } catch {
          parsed = null;
        }
        if (!parsed || typeof parsed !== "object" || !parsed.records || typeof parsed.records !== "object") {
          continue;
        }
        if (parsed.sourceId && parsed.sourceId !== sourceId) continue;
        for (const [productId, rec] of Object.entries(parsed.records)) {
          if (expectedSourceByProductId.get(productId) !== sourceId) continue;
          mergeList(productId, rec?.observations);
        }
      }
    }
  }

  if (extraObservations instanceof Map) {
    for (const [productId, list] of extraObservations.entries()) {
      if (!expectedSourceByProductId.has(productId)) continue;
      mergeList(productId, list);
    }
  }

  return out;
}

/**
 * Zero-downtime atomic in-place repair for an active snapshot directory pointed
 * to by `v2/latest.json`. Stages verified files first, then atomically replaces
 * missing/corrupt audit shards and (only if needed) `snapshot.json` via temp +
 * fsync + rename(2) without ever unlinking or quarantining the active directory.
 */
function repairActiveSnapDirInPlace(finalDir, stagingDir, mtimeDate, hooks = {}) {
  const stagedAuditDir = join(stagingDir, "audit");
  const liveAuditDir = join(finalDir, "audit");

  try {
    if (existsSync(liveAuditDir) && !lstatSync(liveAuditDir).isDirectory()) {
      rmSync(liveAuditDir, { recursive: true, force: true });
    }
    mkdirSync(liveAuditDir, { recursive: true });

    const stagedEntries = readdirSync(stagedAuditDir);
    const stagedShardJsons = stagedEntries.filter((name) => name.endsWith(".json"));
    const expectedAuditFiles = new Set();

    for (const shardFile of stagedShardJsons) {
      const gzFile = `${shardFile}.gz`;
      expectedAuditFiles.add(shardFile);
      expectedAuditFiles.add(gzFile);

      const stagedBytes = readFileSync(join(stagedAuditDir, shardFile));
      const stagedGzBytes = readFileSync(join(stagedAuditDir, gzFile));
      const livePath = join(liveAuditDir, shardFile);
      const liveGzPath = join(liveAuditDir, gzFile);

      let shardMatches = false;
      try {
        if (existsSync(livePath) && existsSync(liveGzPath)) {
          const liveBytes = readFileSync(livePath);
          shardMatches =
            liveBytes.equals(stagedBytes) && isGzipMatchingBytes(liveGzPath, stagedBytes);
        }
      } catch {
        shardMatches = false;
      }

      if (!shardMatches) {
        if (typeof hooks.beforeShardRepair === "function") {
          hooks.beforeShardRepair({ shardFile, livePath, finalDir });
        }
        atomicWriteAndSync(livePath, stagedBytes, mtimeDate);
        atomicWriteAndSync(liveGzPath, stagedGzBytes, mtimeDate);
      }
    }

    // Remove stray non-expected audit shard files left behind in liveAuditDir
    let removedStray = false;
    for (const existingName of readdirSync(liveAuditDir)) {
      if (existingName.startsWith(".") || expectedAuditFiles.has(existingName)) continue;
      if (existingName.endsWith(".json") || existingName.endsWith(".json.gz")) {
        try {
          rmSync(join(liveAuditDir, existingName), { recursive: true, force: true });
          removedStray = true;
        } catch {
          // ignore concurrent removal
        }
      }
    }
    if (removedStray) fsyncDir(liveAuditDir);

    const stagedSnapBytes = readFileSync(join(stagingDir, "snapshot.json"));
    const stagedSnapGzBytes = readFileSync(join(stagingDir, "snapshot.json.gz"));
    const stagedSnapBrPath = join(stagingDir, "snapshot.json.br");
    const stagedSnapBrBytes = existsSync(stagedSnapBrPath) ? readFileSync(stagedSnapBrPath) : null;
    const liveSnapPath = join(finalDir, "snapshot.json");
    const liveSnapGzPath = `${liveSnapPath}.gz`;
    const liveSnapBrPath = `${liveSnapPath}.br`;

    let snapMatches = false;
    try {
      if (existsSync(liveSnapPath) && existsSync(liveSnapGzPath)) {
        const liveSnapBytes = readFileSync(liveSnapPath);
        const brMatches =
          !stagedSnapBrBytes || isBrotliMatchingBytes(liveSnapBrPath, stagedSnapBytes);
        snapMatches =
          liveSnapBytes.equals(stagedSnapBytes) &&
          isGzipMatchingBytes(liveSnapGzPath, stagedSnapBytes) &&
          brMatches;
      }
    } catch {
      snapMatches = false;
    }

    if (!snapMatches) {
      if (typeof hooks.beforeSnapshotRepair === "function") {
        hooks.beforeSnapshotRepair({ liveSnapPath, finalDir });
      }
      atomicWriteAndSync(liveSnapPath, stagedSnapBytes, mtimeDate);
      atomicWriteAndSync(liveSnapGzPath, stagedSnapGzBytes, mtimeDate);
      if (stagedSnapBrBytes) {
        atomicWriteAndSync(liveSnapBrPath, stagedSnapBrBytes, mtimeDate);
      }
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
    try {
      fsyncDir(dirname(stagingDir));
    } catch {
      // ignore if staging parent missing
    }
  }
}

function resolveCanonicalV1Target(dataDir, v1OutputPath, operation = "publish") {
  assertNotSymlinkFile(v1OutputPath, "output file");
  const canonicalDataDir = canonicalizePath(dataDir);
  const canonicalV1Path = join(canonicalDataDir, "products.json");
  if (isHardLinkAliasToPath(v1OutputPath, canonicalV1Path)) {
    throw new Error(
      `Refusing to ${operation} through hard-linked output alias ${resolve(v1OutputPath)}; point MONITOR_OUTPUT/MONITOR_DATA_DIR to the canonical products.json path (${canonicalV1Path})`
    );
  }
  if (!isSameDirectoryEntryPath(v1OutputPath, canonicalV1Path)) {
    throw new Error(
      `Refusing to ${operation} v2 state with mismatched v1 output path ${resolve(v1OutputPath)} (expected ${canonicalV1Path})`
    );
  }
  assertNotSymlinkFile(canonicalV1Path, "output file");
  assertNotSymlinkFile(`${canonicalV1Path}.gz`, "gzip sidecar");
  return { canonicalDataDir, canonicalV1Path };
}

/**
 * Idempotent pre-cycle & startup recovery state machine.
 * Reconciles `data/v2/latest.json` and `data/snapshots/<expectedSnapId>/` against
 * the authoritative committed `data/products.json`.
 */
export async function reconcilePublishedState({
  dataDir = "data",
  v1OutputPath = join(dataDir, "products.json"),
  stateDbPath = null,
  isStateCommitted = null,
  observationsByProduct = null,
  sqliteBusyTimeoutMs = 5_000,
  retainHours = DEFAULT_SNAPSHOT_RETAIN_HOURS,
  maxSnapshots = DEFAULT_MAX_SNAPSHOTS,
  logger = console,
  hooks = {}
} = {}) {
  const lockPath = join(dataDir, ".publish.lock");
  return withPublishLock(lockPath, async () => {
    const { canonicalDataDir, canonicalV1Path } = resolveCanonicalV1Target(
      dataDir,
      v1OutputPath,
      "reconcile"
    );
    const activeDataDir = canonicalDataDir;
    // Respect explicit v1-fallback rollback mode if set intentionally by rollback.sh.
    // Check before any 2PC pending-commit roll-forward so rollback mode is never overwritten.
    // Fail closed on any non-ENOENT OS read error (EACCES/EIO/etc.) so an unreadable pointer
    // can NEVER bypass v1-fallback and promote a pending v2 batch or recreate products.json.gz.
    const latestPath = join(activeDataDir, "v2/latest.json");
    let isV1Fallback = false;
    const initialLatestRaw = readOptionalFileSync(latestPath, "utf8", "v2 latest pointer");
    if (initialLatestRaw !== null) {
      try {
        const rawLatest = JSON.parse(initialLatestRaw);
        if (rawLatest?.mode === "v1-fallback") {
          isV1Fallback = true;
        }
      } catch {
        // Corrupt latest.json -> proceed to repair below
      }
    }

    let rolledForwardPending = false;
    if (!isV1Fallback) {
      const pendingRecovery = await reconcilePendingCommitUnlocked({
        dataDir: activeDataDir,
        v1OutputPath: canonicalV1Path,
        stateDbPath,
        isStateCommitted: isStateCommitted ?? hooks.isStateCommitted ?? null,
        sqliteBusyTimeoutMs,
        logger
      });
      rolledForwardPending = pendingRecovery.action === "rolled_forward";
    }

    const v1Bytes = readOptionalFileSync(canonicalV1Path, null, "v1 baseline");
    if (v1Bytes === null) {
      return { action: "no_v1_baseline" };
    }

    let v1Payload;
    try {
      v1Payload = JSON.parse(v1Bytes.toString("utf8"));
    } catch (err) {
      logger.warn?.(`[reconcile] Unable to parse ${canonicalV1Path}: ${err.message}`);
      return { action: "invalid_v1_baseline" };
    }

    const v1Errors = validateMonitorPayload(v1Payload);
    if (v1Errors.length > 0) {
      logger.warn?.(`[reconcile] Skipping invalid v1 baseline: ${v1Errors[0]}`);
      return { action: "invalid_v1_baseline", errors: v1Errors };
    }

    // Never recreate products.json.gz while legacy v1 writer owns products.json, and
    // purge any leftover .gz sidecar so gzip_static endpoints cannot serve stale v2 data.
    if (isV1Fallback) {
      removeGzipSidecarIfExists(canonicalV1Path);
      return { action: "v1_fallback_preserved", baseline: v1Payload };
    }

    const mtimeDate = new Date(
      Date.parse(v1Payload.publishedAt || v1Payload.generatedAt) || Date.now()
    );
    let repairedV1Gzip = false;
    if (!isGzipMatchingBytes(`${canonicalV1Path}.gz`, v1Bytes)) {
      assertNotSymlinkFile(`${canonicalV1Path}.gz`, "gzip sidecar");
      writeVerifiedGzipSidecar(canonicalV1Path, v1Bytes, mtimeDate);
      repairedV1Gzip = true;
    }

    const actualV1Sha256 = sha256Hex(v1Bytes);
    const expectedSnapId = formatSnapshotId(v1Payload.generatedAt, actualV1Sha256);
    const expectedSnapDir = join(activeDataDir, "snapshots", expectedSnapId);
    const expectedPublishedAt = v1Payload.publishedAt || v1Payload.generatedAt;
    const expectedSnapshotPath = `data/snapshots/${expectedSnapId}/snapshot.json`;
    const expectedAuditDirPath = `data/snapshots/${expectedSnapId}/audit`;

    let latestValid = false;
    let latestPointsToExpectedSnapDir = false;
    const latestText = readOptionalFileSync(latestPath, "utf8", "v2 latest pointer");
    if (latestText !== null) {
      try {
        const parsedLatest = LatestPointerSchema.parse(JSON.parse(latestText));
        latestPointsToExpectedSnapDir =
          parsedLatest.mode === "v2" &&
          (parsedLatest.snapshotId === expectedSnapId ||
            parsedLatest.snapshotPath === expectedSnapshotPath);
        latestValid =
          parsedLatest.mode === "v2" &&
          parsedLatest.dictVersion === DICT_VERSION &&
          parsedLatest.snapshotId === expectedSnapId &&
          parsedLatest.v1Sha256 === actualV1Sha256 &&
          parsedLatest.generatedAt === v1Payload.generatedAt &&
          parsedLatest.publishedAt === expectedPublishedAt &&
          parsedLatest.snapshotPath === expectedSnapshotPath &&
          parsedLatest.auditDirPath === expectedAuditDirPath;
      } catch {
        latestValid = false;
        latestPointsToExpectedSnapDir = false;
      }
    }

    const journalPath = join(activeDataDir, "v2/journal.json");
    let journalRecord = null;
    const journalText = readOptionalFileSync(journalPath, "utf8", "publish journal");
    if (journalText !== null) {
      try {
        journalRecord = PublishJournalSchema.parse(JSON.parse(journalText));
      } catch {
        journalRecord = null;
      }
    }

    const expectedSnapshotSha256 =
      journalRecord &&
      journalRecord.snapId === expectedSnapId &&
      journalRecord.v1Sha256 === actualV1Sha256 &&
      typeof journalRecord.snapshotSha256 === "string"
        ? journalRecord.snapshotSha256
        : null;

    const dirValid = verifyPublishedSnapDir(expectedSnapDir, expectedSnapId, {
      expectedSnapshotSha256,
      expectedV1Sha256: actualV1Sha256,
      v1Payload
    });
    let actualSnapshotSha256 = null;
    if (dirValid) {
      try {
        actualSnapshotSha256 = sha256Hex(readFileSync(join(expectedSnapDir, "snapshot.json")));
      } catch {
        actualSnapshotSha256 = null;
      }
    }
    const journalValid = Boolean(
      journalRecord &&
        journalRecord.state === "completed" &&
        journalRecord.snapId === expectedSnapId &&
        journalRecord.v1Sha256 === actualV1Sha256 &&
        typeof journalRecord.snapshotSha256 === "string" &&
        /^[0-9a-f]{64}$/.test(journalRecord.snapshotSha256) &&
        journalRecord.snapshotSha256 === actualSnapshotSha256
    );

    if (latestValid && dirValid && actualSnapshotSha256) {
      if (!journalValid) {
        writeJournal(activeDataDir, {
          snapId: expectedSnapId,
          generatedAt: v1Payload.generatedAt,
          v1Sha256: actualV1Sha256,
          snapshotSha256: actualSnapshotSha256,
          state: "completed"
        });
      }
      collectGarbageUnlocked(activeDataDir, {
        activeSnapId: expectedSnapId,
        retainHours,
        maxSnapshots
      });
      return {
        action: journalValid && !repairedV1Gzip && !rolledForwardPending ? "clean" : "repaired",
        snapshotId: expectedSnapId,
        baseline: v1Payload,
        ...(rolledForwardPending ? { rolledForward: true } : {})
      };
    }

    // Repair needed: preserve surviving sibling observations first; when latest.json actively
    // serves expectedSnapDir, repair atomically in place with zero downtime instead of quarantining.
    let committedSnapshotSha256 = actualSnapshotSha256;
    if (!dirValid || !committedSnapshotSha256) {
      const preservedObservations = harvestObservationsFromSnapDir(
        expectedSnapDir,
        v1Payload,
        observationsByProduct
      );
      const staged = buildStagingDirectory(v1Payload, {
        dataDir: activeDataDir,
        v1Sha256: actualV1Sha256,
        snapId: expectedSnapId,
        observationsByProduct: preservedObservations,
        logger
      });
      committedSnapshotSha256 = staged.snapshotSha256;
      writeJournal(activeDataDir, {
        snapId: expectedSnapId,
        generatedAt: v1Payload.generatedAt,
        v1Sha256: actualV1Sha256,
        snapshotSha256: staged.snapshotSha256,
        state: "staged"
      });
      const canRepairActiveInPlace =
        latestPointsToExpectedSnapDir &&
        existsSync(expectedSnapDir) &&
        lstatSync(expectedSnapDir).isDirectory();
      if (canRepairActiveInPlace) {
        repairActiveSnapDirInPlace(expectedSnapDir, staged.stagingDir, mtimeDate, hooks);
      } else {
        publishVerifiedSnapDir({
          dataDir: activeDataDir,
          snapId: expectedSnapId,
          v1Sha256: actualV1Sha256,
          generatedAt: v1Payload.generatedAt,
          stagingDir: staged.stagingDir,
          snapshotSha256: staged.snapshotSha256,
          v1Payload,
          forceReplace: true,
          onQuarantined: hooks.onQuarantined
        });
      }
      const verifiedAfterRebuild = verifyPublishedSnapDir(expectedSnapDir, expectedSnapId, {
        expectedSnapshotSha256: staged.snapshotSha256,
        expectedV1Sha256: actualV1Sha256,
        v1Payload
      });
      if (!verifiedAfterRebuild) {
        throw new Error(
          `Reconcile post-rebuild verification failed for snapshot ${expectedSnapId}`
        );
      }
      writeJournal(activeDataDir, {
        snapId: expectedSnapId,
        generatedAt: v1Payload.generatedAt,
        v1Sha256: actualV1Sha256,
        snapshotSha256: staged.snapshotSha256,
        state: "snapshot_published"
      });
    }

    if (typeof hooks.beforeLatestCommit === "function") {
      hooks.beforeLatestCommit();
    }

    writeLatestPointer(activeDataDir, {
      snapId: expectedSnapId,
      v1Sha256: actualV1Sha256,
      generatedAt: v1Payload.generatedAt,
      publishedAt: expectedPublishedAt
    });
    writeJournal(activeDataDir, {
      snapId: expectedSnapId,
      generatedAt: v1Payload.generatedAt,
      v1Sha256: actualV1Sha256,
      snapshotSha256: committedSnapshotSha256,
      state: "completed"
    });
    collectGarbageUnlocked(activeDataDir, {
      activeSnapId: expectedSnapId,
      retainHours,
      maxSnapshots
    });
    logger.log?.(`[reconcile] Repaired v2 state -> ${expectedSnapId}`);

    return {
      action: "repaired",
      snapshotId: expectedSnapId,
      baseline: v1Payload,
      ...(rolledForwardPending ? { rolledForward: true } : {})
    };
  });
}

/**
 * Full transactional publish of a newly collected batch:
 * Phase A (`staged`) -> Phase B (`snapshot_published`) -> 2PC staged v1 + SQLite commit ->
 * Phase C (`v1_committed`) -> Phase D (`completed`).
 */
export async function publishBatch({
  fullPayload,
  dataDir = "data",
  v1OutputPath = join(dataDir, "products.json"),
  expectedSourceIds,
  observationsByProduct = new Map(),
  baselineGeneratedAt = undefined,
  baselineV1Sha256 = undefined,
  retainHours = DEFAULT_SNAPSHOT_RETAIN_HOURS,
  maxSnapshots = DEFAULT_MAX_SNAPSHOTS,
  logger = console,
  commitState = null,
  stateDbPath = null,
  sqliteBusyTimeoutMs = 5_000,
  hooks = {}
} = {}) {
  const lockPath = join(dataDir, ".publish.lock");
  return withPublishLock(lockPath, async () => {
    const { canonicalDataDir, canonicalV1Path } = resolveCanonicalV1Target(
      dataDir,
      v1OutputPath,
      "publish"
    );
    const activeDataDir = canonicalDataDir;
    // Fail closed if v2/latest.json exists but cannot be read (e.g. EACCES/EIO), and
    // respect explicit v1-fallback rollback mode BEFORE touching pending commits or mutating files.
    const latestPath = join(activeDataDir, "v2/latest.json");
    const initialLatestText = readOptionalFileSync(latestPath, "utf8", "v2 latest pointer");
    let isV1Fallback = false;
    if (initialLatestText !== null) {
      try {
        const parsedInitialLatest = JSON.parse(initialLatestText);
        if (parsedInitialLatest?.mode === "v1-fallback") {
          isV1Fallback = true;
        }
      } catch {
        // Corrupt latest.json -> proceed to normal reconciliation & publish repair
      }
    }
    if (isV1Fallback) {
      throw new Error(
        "Cannot publish v2 batch while v2/latest.json is in v1-fallback rollback mode (run --seed-v2-from-v1 to re-enable v2)"
      );
    }

    // Reconcile any interrupted 2PC state-committed publish before inspecting committed baseline.
    await reconcilePendingCommitUnlocked({
      dataDir: activeDataDir,
      v1OutputPath: canonicalV1Path,
      stateDbPath,
      isStateCommitted: hooks.isStateCommitted ?? null,
      sqliteBusyTimeoutMs,
      logger
    });

    let effectivePayload = fullPayload;
    let effectiveObservations = observationsByProduct;
    const incomingMs = timestampMs(effectivePayload?.generatedAt);

    let prevSnapId = null;
    let committedLatestGeneratedAt = null;
    const latestText = readOptionalFileSync(latestPath, "utf8", "v2 latest pointer");
    if (latestText !== null) {
      try {
        const parsedLatest = JSON.parse(latestText);
        prevSnapId = parsedLatest?.snapshotId || null;
        if (parsedLatest?.mode === "v2" && typeof parsedLatest?.generatedAt === "string") {
          committedLatestGeneratedAt = parsedLatest.generatedAt;
        }
      } catch {
        prevSnapId = null;
      }
    }

    const committedV1Read = readBaselineJsonFailClosed({
      outputPath: canonicalV1Path,
      dataDir: activeDataDir,
      stateDbPath,
      checkV2Siblings: true,
      label: "committed v1 baseline"
    });
    const committedV1Payload = committedV1Read.payload;
    const committedV1Sha256 = committedV1Read.payload ? committedV1Read.sha256 : null;

    const committedV1Ms = timestampMs(committedV1Payload?.generatedAt);
    if (Number.isFinite(incomingMs) && Number.isFinite(committedV1Ms) && incomingMs < committedV1Ms) {
      throw new Error(
        `Cannot publish stale batch (${effectivePayload.generatedAt}): snapshot cannot precede committed inventory (${committedV1Payload.generatedAt})`
      );
    }

    const committedLatestMs = timestampMs(committedLatestGeneratedAt);
    if (
      Number.isFinite(incomingMs) &&
      Number.isFinite(committedLatestMs) &&
      incomingMs < committedLatestMs
    ) {
      throw new Error(
        `Cannot publish stale batch (${effectivePayload.generatedAt}): snapshot cannot precede committed latest pointer (${committedLatestGeneratedAt})`
      );
    }

    let eventsRecomputed = false;
    const hasBaselineExpectation =
      baselineV1Sha256 !== undefined || baselineGeneratedAt !== undefined;
    const baselineChanged =
      hasBaselineExpectation &&
      committedV1Payload &&
      committedV1Payload.schemaVersion === 1 &&
      Array.isArray(committedV1Payload.products) &&
      ((baselineV1Sha256 !== undefined && baselineV1Sha256 !== committedV1Sha256) ||
        (baselineGeneratedAt !== undefined && baselineGeneratedAt !== committedV1Payload.generatedAt));

    if (baselineChanged) {
      if (typeof hooks.rebuildOnBaselineChange === "function") {
        const rebuilt = await hooks.rebuildOnBaselineChange(committedV1Payload, committedV1Sha256);
        if (rebuilt?.payload) effectivePayload = rebuilt.payload;
        if (rebuilt?.observationsByProduct) effectiveObservations = rebuilt.observationsByProduct;
      } else {
        const recomputed = trackEvents(committedV1Payload, {
          generatedAt: effectivePayload.generatedAt,
          products: effectivePayload.products
        });
        effectivePayload = {
          ...effectivePayload,
          ...recomputed
        };
      }
      eventsRecomputed = true;
      logger.warn?.(
        `[publisher] Committed baseline changed during crawl; recomputed events against ${committedV1Payload.generatedAt}`
      );
    }

    const errors = validateMonitorPayload(effectivePayload, { expectedSourceIds });
    if (errors.length > 0) {
      throw new Error(`Monitor data validation failed: ${errors.slice(0, 5).join("; ")}`);
    }

    const v1Bytes = Buffer.from(`${JSON.stringify(effectivePayload)}\n`, "utf8");
    const v1Sha256 = sha256Hex(v1Bytes);
    const snapId = formatSnapshotId(effectivePayload.generatedAt, v1Sha256);

    // Phase A: Stage & verify
    const staged = buildStagingDirectory(effectivePayload, {
      dataDir: activeDataDir,
      v1Sha256,
      snapId,
      observationsByProduct: effectiveObservations,
      logger
    });
    writeJournal(activeDataDir, {
      snapId,
      generatedAt: effectivePayload.generatedAt,
      v1Sha256,
      snapshotSha256: staged.snapshotSha256,
      state: "staged"
    });

    if (typeof hooks.afterStage === "function") hooks.afterStage({ snapId });

    // Phase B: Publish immutable snapshot directory
    publishVerifiedSnapDir({
      dataDir: activeDataDir,
      snapId,
      v1Sha256,
      generatedAt: effectivePayload.generatedAt,
      stagingDir: staged.stagingDir,
      snapshotSha256: staged.snapshotSha256,
      v1Payload: effectivePayload,
      onQuarantined: hooks.onQuarantined
    });
    writeJournal(activeDataDir, {
      snapId,
      generatedAt: effectivePayload.generatedAt,
      v1Sha256,
      snapshotSha256: staged.snapshotSha256,
      state: "snapshot_published"
    });

    if (typeof hooks.afterSnapPublished === "function") hooks.afterSnapPublished({ snapId });

    // Pre-compress & verify v1 gzip BEFORE committing SQLite state so compression errors cannot diverge state.
    const mtimeDate = new Date(
      Date.parse(effectivePayload.publishedAt || effectivePayload.generatedAt) || Date.now()
    );
    const v1GzBytes = createVerifiedGzip(v1Bytes, canonicalV1Path);

    // 2-Phase Write-Ahead Commit around SQLite state commit:
    // 1. Stage durable v1 payload + .gz and write `.pending-commit.json` (`prepared`) BEFORE commitStateHook.
    // 2. Commit SQLite state (which also records snapshotId + v1Sha256 inside the same SQLite transaction).
    // 3. Immediately update `.pending-commit.json` to `state_committed` BEFORE touching live products.json/latest.json.
    // If commitStateHook throws without committing SQLite, clean up staged v1 + pending marker and abort cleanly.
    // If the process crashes immediately after SQLite commits (even before `state_committed` is written),
    // `reconcilePublishedState` detects the committed snapshotId/v1Sha256 and rolls forward atomically!
    const commitStateHook =
      typeof commitState === "function"
        ? commitState
        : typeof hooks.commitState === "function"
          ? hooks.commitState
          : null;
    let stagedV1 = null;
    if (commitStateHook) {
      const resolvedStateDbPath = stateDbPath ? resolve(stateDbPath) : null;
      stagedV1 = stagedV1Paths(activeDataDir, snapId);
      atomicWriteAndSync(stagedV1.jsonPath, v1Bytes, mtimeDate);
      atomicWriteAndSync(stagedV1.gzPath, v1GzBytes, mtimeDate);
      const pendingMeta = {
        snapId,
        v1Sha256,
        snapshotSha256: staged.snapshotSha256,
        generatedAt: effectivePayload.generatedAt,
        publishedAt: effectivePayload.publishedAt || effectivePayload.generatedAt,
        stagedV1File: stagedV1.file,
        stagedV1GzFile: stagedV1.gzFile,
        stagedV1Path: stagedV1.jsonPath,
        stateDbPath: resolvedStateDbPath
      };
      writePendingCommit(activeDataDir, { ...pendingMeta, state: "prepared" });

      try {
        await commitStateHook({
          snapshotId: snapId,
          v1Sha256,
          snapshotSha256: staged.snapshotSha256,
          payload: effectivePayload
        });
      } catch (commitErr) {
        let actuallyCommitted = false;
        let commitStatusUnknown = false;
        if (resolvedStateDbPath) {
          try {
            actuallyCommitted = checkSqliteCommittedPublish(resolvedStateDbPath, {
              snapshotId: snapId,
              v1Sha256,
              busyTimeoutMs: sqliteBusyTimeoutMs
            });
          } catch (verifyErr) {
            commitStatusUnknown = true;
            logger.warn?.(
              `[publisher] Unable to verify SQLite commit status after commitState error (${verifyErr.message}); preserving .pending-commit.json for recovery`
            );
          }
        }
        if (actuallyCommitted) {
          writePendingCommit(activeDataDir, { ...pendingMeta, state: "state_committed" });
        } else if (!commitStatusUnknown) {
          cleanupPendingCommit(activeDataDir, {
            stagedV1Path: stagedV1.jsonPath,
            stagedV1GzPath: stagedV1.gzPath
          });
        }
        throw commitErr;
      }

      writePendingCommit(activeDataDir, { ...pendingMeta, state: "state_committed" });
      if (typeof hooks.afterStateCommitted === "function") {
        hooks.afterStateCommitted({ snapId, v1Sha256, stagedV1Path: stagedV1.jsonPath });
      }
    }

    // Phase C: Commit authoritative v1 baseline + synced .gz sidecar strictly to canonical dataDir/products.json
    assertNotSymlinkFile(v1OutputPath, "output file");
    if (isHardLinkAliasToPath(v1OutputPath, canonicalV1Path)) {
      throw new Error(
        `Refusing to publish through hard-linked output alias ${resolve(v1OutputPath)}; point MONITOR_OUTPUT/MONITOR_DATA_DIR to the canonical products.json path (${canonicalV1Path})`
      );
    }
    assertNotSymlinkFile(canonicalV1Path, "output file");
    assertNotSymlinkFile(`${canonicalV1Path}.gz`, "gzip sidecar");
    if (stagedV1) {
      promoteStagedFileAtomic(stagedV1.jsonPath, canonicalV1Path, v1Bytes, mtimeDate);
    } else {
      atomicWriteAndSync(canonicalV1Path, v1Bytes, mtimeDate);
    }
    if (typeof hooks.afterV1PlainCommitted === "function") {
      hooks.afterV1PlainCommitted({ snapId });
    }
    assertNotSymlinkFile(`${canonicalV1Path}.gz`, "gzip sidecar");
    if (stagedV1) {
      promoteStagedFileAtomic(stagedV1.gzPath, `${canonicalV1Path}.gz`, v1GzBytes, mtimeDate);
    } else {
      atomicWriteAndSync(`${canonicalV1Path}.gz`, v1GzBytes, mtimeDate);
    }
    writeJournal(activeDataDir, {
      snapId,
      generatedAt: effectivePayload.generatedAt,
      v1Sha256,
      snapshotSha256: staged.snapshotSha256,
      state: "v1_committed"
    });

    if (typeof hooks.afterV1Committed === "function") hooks.afterV1Committed({ snapId });

    // Phase D: Commit v2 latest pointer & complete journal
    const pointer = writeLatestPointer(activeDataDir, {
      snapId,
      v1Sha256,
      generatedAt: effectivePayload.generatedAt,
      publishedAt: effectivePayload.publishedAt || effectivePayload.generatedAt
    });
    writeJournal(activeDataDir, {
      snapId,
      generatedAt: effectivePayload.generatedAt,
      v1Sha256,
      snapshotSha256: staged.snapshotSha256,
      state: "completed"
    });
    if (stagedV1) {
      cleanupPendingCommit(activeDataDir, {
        stagedV1Path: stagedV1.jsonPath,
        stagedV1GzPath: stagedV1.gzPath
      });
    }

    collectGarbageUnlocked(activeDataDir, {
      activeSnapId: snapId,
      protectedSnapIds: prevSnapId ? [prevSnapId] : [],
      retainHours,
      maxSnapshots
    });
    updateEventHistory(activeDataDir, effectivePayload, logger, committedV1Payload);

    return {
      snapshotId: snapId,
      v1Sha256,
      snapshotGzipBytes: staged.snapshotGzipBytes,
      pointer,
      eventsRecomputed,
      payload: effectivePayload
    };
  });
}

/**
 * Rolls the published events into `v2/events.json`. The file is derived: a lost or corrupt copy
 * only shortens `coverageFrom`, so a failure here is logged and never fails a committed publish.
 */
function updateEventHistory(dataDir, payload, logger, previousPayload = null) {
  const historyPath = join(dataDir, EVENT_HISTORY_PATH);
  try {
    assertNotSymlinkFile(historyPath, "event history");
    let previous = null;
    const text = readOptionalFileSync(historyPath, "utf8", "event history");
    if (text !== null) {
      try {
        previous = JSON.parse(text);
      } catch (err) {
        logger.warn?.(`[publisher] Rebuilding unreadable ${EVENT_HISTORY_PATH}: ${err.message}`);
      }
    }
    const excludedProductIds = new Set(
      payload.products.filter((p) => isExcludedNonVpsRecord(p)).map((p) => p.id)
    );
    const history = buildEventHistory(previous, payload, { excludedProductIds, previousPayload });
    atomicWriteAndSync(historyPath, `${JSON.stringify(history)}\n`);
  } catch (err) {
    logger.warn?.(`[publisher] Could not update ${EVENT_HISTORY_PATH}: ${err?.message || err}`);
  }
}

/**
 * Seeds initial v2 immutable snapshot & latest.json directly from an existing validated
 * v1 `products.json` without crawling any upstream providers, preserving original `generatedAt`.
 */
export async function seedV2FromV1({
  dataDir = "data",
  v1OutputPath = join(dataDir, "products.json"),
  logger = console
} = {}) {
  const lockPath = join(dataDir, ".publish.lock");
  return withPublishLock(lockPath, async () => {
    const { canonicalDataDir, canonicalV1Path } = resolveCanonicalV1Target(
      dataDir,
      v1OutputPath,
      "seed"
    );
    const activeDataDir = canonicalDataDir;
    const v1Bytes = readOptionalFileSync(canonicalV1Path, null, "v1 baseline");
    if (v1Bytes === null) {
      throw new Error(`Cannot seed v2: v1 baseline file not found at ${canonicalV1Path}`);
    }
    const v1Payload = JSON.parse(v1Bytes.toString("utf8"));
    const errors = validateMonitorPayload(v1Payload);
    if (errors.length > 0) {
      throw new Error(`Cannot seed v2 from invalid v1 payload: ${errors.slice(0, 5).join("; ")}`);
    }

    const mtimeDate = new Date(
      Date.parse(v1Payload.publishedAt || v1Payload.generatedAt) || Date.now()
    );
    if (!isGzipMatchingBytes(`${canonicalV1Path}.gz`, v1Bytes)) {
      assertNotSymlinkFile(`${canonicalV1Path}.gz`, "gzip sidecar");
      writeVerifiedGzipSidecar(canonicalV1Path, v1Bytes, mtimeDate);
    }

    const v1Sha256 = sha256Hex(v1Bytes);
    const snapId = formatSnapshotId(v1Payload.generatedAt, v1Sha256);
    const staged = buildStagingDirectory(v1Payload, {
      dataDir: activeDataDir,
      v1Sha256,
      snapId,
      logger
    });
    writeJournal(activeDataDir, {
      snapId,
      generatedAt: v1Payload.generatedAt,
      v1Sha256,
      snapshotSha256: staged.snapshotSha256,
      state: "staged"
    });
    publishVerifiedSnapDir({
      dataDir: activeDataDir,
      snapId,
      v1Sha256,
      generatedAt: v1Payload.generatedAt,
      stagingDir: staged.stagingDir,
      snapshotSha256: staged.snapshotSha256,
      v1Payload
    });
    const pointer = writeLatestPointer(activeDataDir, {
      snapId,
      v1Sha256,
      generatedAt: v1Payload.generatedAt,
      publishedAt: v1Payload.publishedAt || v1Payload.generatedAt
    });
    writeJournal(activeDataDir, {
      snapId,
      generatedAt: v1Payload.generatedAt,
      v1Sha256,
      snapshotSha256: staged.snapshotSha256,
      state: "completed"
    });
    updateEventHistory(activeDataDir, v1Payload, logger);
    logger.log?.(`[seed-v2] Seeded ${snapId} from ${canonicalV1Path} (generatedAt=${v1Payload.generatedAt})`);
    return { snapshotId: snapId, v1Sha256, pointer };
  });
}

function removeGzipSidecarIfExists(targetPath) {
  const gzPath = resolve(`${targetPath}.gz`);
  try {
    unlinkSync(gzPath);
    fsyncDir(dirname(gzPath));
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Used during rollback to v1 so any already-open v2 browser tabs immediately
 * switch their active transport back to `data/products.json`.
 * Also invalidates `products.json.gz` inside `.publish.lock` before handing control
 * back to the legacy v1 writer (which only updates `products.json`), preventing
 * `gzip_static` from serving frozen v2 content after rollback.
 */
export async function writeV1FallbackPointer({
  dataDir = "data",
  v1OutputPath = join(dataDir, "products.json"),
  logger = console
} = {}) {
  const lockPath = join(dataDir, ".publish.lock");
  return withPublishLock(lockPath, async () => {
    const { canonicalDataDir, canonicalV1Path } = resolveCanonicalV1Target(
      dataDir,
      v1OutputPath,
      "rollback"
    );
    const removedGz = removeGzipSidecarIfExists(canonicalV1Path);
    const pointer = LatestPointerSchema.parse({
      schemaVersion: 2,
      mode: "v1-fallback",
      updatedAt: new Date().toISOString(),
      fallbackPath: "data/products.json"
    });
    atomicWriteAndSync(
      join(canonicalDataDir, "v2/latest.json"),
      `${JSON.stringify(pointer, null, 2)}\n`
    );
    logger.log?.(
      `[rollback] Wrote mode=v1-fallback to data/v2/latest.json${removedGz ? " (removed stale v1 .gz)" : ""}`
    );
    return pointer;
  });
}

export function clearFallbackPointerPath(dataDir = "data") {
  const p = resolve(join(dataDir, "v2/latest.json"));
  try {
    unlinkSync(p);
    fsyncDir(dirname(p));
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

/**
 * Reads the latest inventory snapshot from `dataDir`, preferring the compact v2 snapshot
 * (`v2/latest.json` -> `snapshots/<id>/snapshot.json` decoded via `decodeCompactSnapshot`)
 * when active and consistent, and falling back to v1 `products.json` otherwise.
 * Rejects symlinks on every read path.
 */
function assertV1PathContainedAndNoSymlinks(resolvedDataDir, resolvedV1, trustedV1Root = null) {
  const relFromDataDir = relative(resolvedDataDir, resolvedV1);
  if (relFromDataDir && !relFromDataDir.startsWith("..") && !isAbsolute(relFromDataDir)) {
    assertNoSymlinkSegmentsUnderRoot(
      resolvedDataDir,
      relFromDataDir.split(sep).filter(Boolean),
      "v1 inventory snapshot"
    );
    return;
  }
  if (trustedV1Root) {
    const resolvedTrustedRoot = resolve(trustedV1Root);
    const relFromTrusted = relative(resolvedTrustedRoot, resolvedV1);
    if (!relFromTrusted || relFromTrusted.startsWith("..") || isAbsolute(relFromTrusted)) {
      const err = new Error(
        `Refusing to read v1 inventory outside trustedV1Root ${resolvedTrustedRoot}: ${resolvedV1}`
      );
      err.code = "RESNODE_SYMLINK_FORBIDDEN";
      throw err;
    }
    assertNoSymlinkSegmentsUnderRoot(
      resolvedTrustedRoot,
      relFromTrusted.split(sep).filter(Boolean),
      "v1 inventory snapshot"
    );
    return;
  }
  const err = new Error(
    `Refusing to read v1 inventory outside trusted dataDir ${resolvedDataDir} without trustedV1Root: ${resolvedV1}`
  );
  err.code = "RESNODE_SYMLINK_FORBIDDEN";
  throw err;
}

export function readInventorySnapshotFromDir(
  dataDir = "data",
  { v1Path = join(dataDir, "products.json"), preferV2 = true, trustedV1Root = null } = {}
) {
  const resolvedDataDir = resolve(dataDir);
  const resolvedV1 = resolve(v1Path);
  // Always validate v1Path containment & symlinks upfront so misconfigured external paths
  // fail closed immediately even while v2 is active.
  assertV1PathContainedAndNoSymlinks(resolvedDataDir, resolvedV1, trustedV1Root);

  if (preferV2) {
    try {
      const latestPath = assertNoSymlinkSegmentsUnderRoot(
        resolvedDataDir,
        ["v2", "latest.json"],
        "v2 latest pointer"
      );
      const rawLatest = readOptionalFileSync(latestPath, "utf8", "v2 latest pointer");
      if (rawLatest !== null) {
        const ptr = LatestPointerSchema.parse(JSON.parse(rawLatest));
        if (ptr.mode === "v2") {
          const expectedSnapshotPath = `data/snapshots/${ptr.snapshotId}/snapshot.json`;
          const expectedAuditDirPath = `data/snapshots/${ptr.snapshotId}/audit`;
          const pointerPathsValid =
            ptr.dictVersion === DICT_VERSION &&
            ptr.snapshotPath === expectedSnapshotPath &&
            ptr.auditDirPath === expectedAuditDirPath;
          if (pointerPathsValid) {
            const snapPath = assertNoSymlinkSegmentsUnderRoot(
              resolvedDataDir,
              ["snapshots", ptr.snapshotId, "snapshot.json"],
              "v2 snapshot"
            );
            const rawSnap = readOptionalFileSync(snapPath, "utf8", "v2 snapshot");
            if (rawSnap !== null) {
              const compact = JSON.parse(rawSnap);
              const metadataConsistent =
                compact?.snapshotId === ptr.snapshotId &&
                compact?.v1Sha256 === ptr.v1Sha256 &&
                compact?.generatedAt === ptr.generatedAt &&
                compact?.publishedAt === ptr.publishedAt;
              if (metadataConsistent) {
                return {
                  source: "v2",
                  snapshotId: ptr.snapshotId,
                  payload: decodeCompactSnapshot(compact)
                };
              }
            }
          }
        }
      }
    } catch (err) {
      if (err?.code === "RESNODE_SYMLINK_FORBIDDEN") {
        throw err;
      }
      // Fall back to authoritative v1 products.json if v2 pointer or snapshot is unavailable/inconsistent
    }
  }
  const v1Raw = readFileSync(resolvedV1, "utf8");
  return {
    source: "v1",
    snapshotId: null,
    payload: JSON.parse(v1Raw)
  };
}
