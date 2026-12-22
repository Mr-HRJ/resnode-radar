import { createServer } from "node:http";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createRadarApiHandler, StatsWorkerClient } from "@resnode-radar/server";
import { resolveWatchDbPath } from "@resnode-radar/server/tg-watch-store";
import { validateMonitorPayload } from "./validate.js";
import { FX_MAX_AGE_MS, isFxDateFresh } from "./fx/fx-rates.js";
import {
  assertIsolatedSubsetStateDbPath,
  assertNotSymlinkFile,
  assertSafeMonitorOutputPath,
  isSameDirectoryEntryPath,
  reconcilePublishedState,
  resolveSnapshotRetentionOptions
} from "./publisher/index.js";
import {
  acquireStateLock,
  broadcastSnapshotEvents,
  mergeLegacyTelegramStateIfNeeded,
  migrateLegacyStateFilesIfNeeded,
  resolveDaemonStateDir
} from "./notify/telegram-broadcaster.js";
import { deliverWatchAlerts, readRoundEvents } from "./notify/watch-alerts.js";
export { mergeLegacyTelegramStateIfNeeded, migrateLegacyStateFilesIfNeeded, resolveDaemonStateDir };
import { publishSnapshot } from "../../../scripts/publish-snapshot.mjs";
import {
  RESERVED_INDEXNOW_KEYS,
  loadRuntimeAffiliateOverrides,
  refreshLiveGeoFiles
} from "../../../scripts/build-seo-pages.mjs";
import { pushIndexNow } from "../../../scripts/indexnow-push.mjs";
import { generateSocialDigest } from "../../../scripts/generate-social-digest.mjs";
import { auditEffectiveCommunityQrs } from "../../../scripts/community-ops-maintain.mjs";

const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));

function inferDefaultDaemonRoot() {
  if (process.argv[1]) {
    const entryPath = resolve(process.argv[1]);
    if (
      basename(entryPath) === "monitor-daemon.mjs" &&
      basename(dirname(entryPath)) === "scripts"
    ) {
      return dirname(dirname(entryPath));
    }
  }
  return projectRoot;
}

function resolveDaemonScriptPath(cwd, relPath) {
  const localPath = join(cwd, relPath);
  if (existsSync(localPath)) return localPath;
  return join(projectRoot, relPath);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8"
};

const STATIC_ALLOW_PREFIXES = [
  "index.html",
  "static",
  "styles",
  "src",
  "providers.js",
  "pricing.js",
  "saved.js",
  "favicon.svg",
  "brand-avatar.png",
  "community",
  "assets",
  "reviews",
  "LICENSE",
  "llms.txt",
  "llms-full.txt",
  "vps",
  "topic",
  "vs",
  "en",
  "data/products.json",
  "data/fx.json",
  "data/daemon-status.json",
  "data/v2/latest.json",
  "data/v2/events.json",
  "data/snapshots",
  "data/community",
  "sitemap.xml",
  "robots.txt"
];

export function parseDaemonArgs(argv = process.argv.slice(2), env = process.env) {
  const args = {
    intervalMinutes: Number(env.MONITOR_INTERVAL_MINUTES ?? 20),
    serve: env.MONITOR_SERVE === "1",
    host: env.HOST || "127.0.0.1",
    port: Number(env.PORT ?? 4173),
    gitPush: env.MONITOR_GIT_PUSH === "1",
    dataBranch: env.DATA_BRANCH || "data",
    once: false,
    forceInitial: false,
    childTimeoutMs: Number(env.MONITOR_TIMEOUT_MS ?? 12 * 60 * 1000)
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--serve") args.serve = true;
    else if (token === "--git-push") args.gitPush = true;
    else if (token === "--once") args.once = true;
    else if (token === "--force-initial") args.forceInitial = true;
    else if (token === "--interval" && argv[i + 1]) args.intervalMinutes = Number(argv[++i]);
    else if (token === "--port" && argv[i + 1]) args.port = Number(argv[++i]);
    else if (token === "--host" && argv[i + 1]) args.host = argv[++i];
  }

  if (!Number.isFinite(args.intervalMinutes) || args.intervalMinutes < 1) args.intervalMinutes = 20;
  if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65_535) args.port = 4173;
  if (!Number.isFinite(args.childTimeoutMs) || args.childTimeoutMs <= 0) {
    args.childTimeoutMs = 12 * 60 * 1000;
  }
  return args;
}

export function writeAtomicJson(filePath, data) {
  mkdirSync(resolve(filePath, ".."), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmpPath, filePath);
}

function readSnapshotMeta(productsPath) {
  try {
    const st = lstatSync(productsPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { generatedAt: null, ageMs: Infinity, summary: null };
    }
    const raw = JSON.parse(readFileSync(productsPath, "utf8"));
    return {
      generatedAt: raw.generatedAt || null,
      ageMs:
        Number.isFinite(Date.parse(raw.generatedAt)) && Date.parse(raw.generatedAt) <= Date.now()
          ? Date.now() - Date.parse(raw.generatedAt)
          : Infinity,
      summary: raw.summary || null
    };
  } catch {
    return { generatedAt: null, ageMs: Infinity, summary: null };
  }
}

function readPersistedDaemonStatus(statusPath) {
  try {
    const st = lstatSync(statusPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { exists: false, lastSuccessAt: null, summary: null };
    }
    const raw = JSON.parse(readFileSync(statusPath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { exists: false, lastSuccessAt: null, summary: null };
    }
    const lastSuccessAt =
      typeof raw.lastSuccessAt === "string" && raw.lastSuccessAt.trim().length > 0
        ? raw.lastSuccessAt.trim()
        : null;
    const summary =
      raw.summary && typeof raw.summary === "object" && !Array.isArray(raw.summary)
        ? raw.summary
        : null;
    return { exists: true, lastSuccessAt, summary };
  } catch {
    return { exists: false, lastSuccessAt: null, summary: null };
  }
}

function resolveInitialSuccessMeta(
  persistedStatus,
  canonicalMeta,
  { allowCanonicalAdvance = false } = {}
) {
  if (persistedStatus?.exists) {
    const persistedTs = persistedStatus.lastSuccessAt;
    if (!allowCanonicalAdvance) {
      return {
        lastSuccessAt: persistedTs,
        summary: persistedStatus.summary
      };
    }
    const canonicalTs = canonicalMeta?.generatedAt ?? null;
    if (!persistedTs) {
      return {
        lastSuccessAt: canonicalTs,
        summary: canonicalMeta?.summary ?? persistedStatus.summary ?? null
      };
    }
    const persistedMs = Date.parse(persistedTs);
    const canonicalMs = Date.parse(canonicalTs ?? "");
    if (
      canonicalTs &&
      Number.isFinite(canonicalMs) &&
      (!Number.isFinite(persistedMs) || canonicalMs > persistedMs)
    ) {
      return {
        lastSuccessAt: canonicalTs,
        summary: canonicalMeta?.summary ?? persistedStatus.summary ?? null
      };
    }
    return {
      lastSuccessAt: persistedTs,
      summary: persistedStatus.summary ?? canonicalMeta?.summary ?? null
    };
  }
  return {
    lastSuccessAt: canonicalMeta?.generatedAt ?? null,
    summary: canonicalMeta?.summary ?? null
  };
}

function fxNeedsRefresh(fxPath, maxAgeMs = 12 * 60 * 60 * 1000) {
  try {
    const fx = JSON.parse(readFileSync(fxPath, "utf8"));
    const nowMs = Date.now();
    const fetchedMs = Date.parse(fx.fetchedAt || `${fx.date}T00:00:00Z`);
    if (!Number.isFinite(fetchedMs)) return true;
    if (fetchedMs > nowMs || nowMs - fetchedMs > maxAgeMs) return true;
    if (!isFxDateFresh(fx, nowMs, FX_MAX_AGE_MS)) return true;
    return false;
  } catch {
    return true;
  }
}

function safeWalkNoSymlink(baseRoot, parts) {
  let targetPath = baseRoot;
  for (const part of parts) {
    targetPath = join(targetPath, part);
    if (lstatSync(targetPath).isSymbolicLink()) {
      const err = new Error("Symlink forbidden");
      err.code = "EACCES";
      throw err;
    }
  }
  if (lstatSync(targetPath).isDirectory()) {
    targetPath = join(targetPath, "index.html");
  }
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    const err = new Error("Not a regular file");
    err.code = "EACCES";
    throw err;
  }
  const canonicalBase = realpathSync(baseRoot);
  const canonicalTarget = realpathSync(targetPath);
  const prefix = canonicalBase.endsWith(sep) ? canonicalBase : `${canonicalBase}${sep}`;
  if (!canonicalTarget.startsWith(prefix)) {
    const err = new Error("Path escapes root");
    err.code = "EACCES";
    throw err;
  }
  return canonicalTarget;
}

export function createStaticServer(rootDir = projectRoot, options = {}) {
  const safeRoot = realpathSync(rootDir);
  const configuredDataDir = options.dataDir ? resolve(options.dataDir) : join(safeRoot, "data");
  function getResolvedDataRoot() {
    let resolved;
    try {
      resolved = realpathSync(configuredDataDir);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
      throw err;
    }
    if (!lstatSync(resolved).isDirectory()) {
      const err = new Error("Data root is not a directory");
      err.code = "EACCES";
      throw err;
    }
    return resolved;
  }

  const statsClient = new StatsWorkerClient({
    dbPath: options.statsDbPath ?? join(configuredDataDir, "visits.sqlite")
  });
  const apiHandler =
    options.apiHandler ??
    createRadarApiHandler(statsClient, {
      latestJsonPath: join(configuredDataDir, "v2/latest.json"),
      rootDir: safeRoot,
      dataDir: configuredDataDir,
      ...options
    });

  const server = createServer((req, res) => {
    let rawUrlPath = "/";
    try {
      rawUrlPath = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      res.writeHead(400);
      res.end("Bad request");
      return;
    }

    if (
      rawUrlPath === "/api/stats" ||
      rawUrlPath === "/api/v1/stats" ||
      rawUrlPath === "/api/v1/pulse" ||
      rawUrlPath === "/go" ||
      rawUrlPath.startsWith("/go/") ||
      rawUrlPath === "/api/v1/submissions" ||
      rawUrlPath === "/api/v1/tg/webhook"
    ) {
      void apiHandler(req, res);
      return;
    }

    if (!["GET", "HEAD"].includes(req.method || "")) {
      res.writeHead(405, { allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" });
      res.end("Method not allowed");
      return;
    }

    let pathname = "/";
    try {
      pathname = decodeURIComponent(rawUrlPath);
      if (/[\x00-\x1f\\]/.test(pathname)) throw new Error("Invalid path");
    } catch {
      res.writeHead(400);
      res.end("Bad request");
      return;
    }

    if (pathname.endsWith("/")) pathname += "index.html";
    const parts = pathname.split("/").filter(Boolean);
    const rel = parts.join("/");
    const isGoogleVerifyFile = /^google[a-f0-9]{10,32}\.html$/i.test(rel);
    const keyStemMatch = rel.match(/^([a-zA-Z0-9-]{8,128})\.txt$/);
    const isIndexNowVerifyFile = Boolean(
      keyStemMatch && !RESERVED_INDEXNOW_KEYS.has(keyStemMatch[1].toLowerCase())
    );
    if (
      parts.some((part) => part.startsWith(".") || part.includes(".quarantine")) ||
      /\.(?:sqlite|sqlite-wal|sqlite-shm|lock)$/i.test(rel) ||
      (!isGoogleVerifyFile &&
        !isIndexNowVerifyFile &&
        !STATIC_ALLOW_PREFIXES.some((path) => rel === path || rel.startsWith(`${path}/`)))
    ) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    try {
      const distRoot = join(safeRoot, "dist");
      let useDist = false;
      if (!rel.startsWith("data/")) {
        try {
          const distSt = lstatSync(distRoot);
          useDist =
            !distSt.isSymbolicLink() &&
            distSt.isDirectory() &&
            statSync(join(distRoot, "index.html")).isFile();
        } catch {
          useDist = false;
        }
      }

      const isLiveGeoFile = rel === "llms.txt" || rel === "llms-full.txt";
      const isLiveSeoFile =
        rel === "sitemap.xml" || isIndexNowVerifyFile || /^(?:vps|topic|vs|en)\//.test(rel);
      let targetPath;
      if (rel.startsWith("data/")) {
        // Resolve the configured top-level `data` root live on each request via realpathSync
        // so atomic symlink swaps take effect immediately while rejecting nested symlinks.
        const resolvedDataRoot = getResolvedDataRoot();
        if (!resolvedDataRoot) {
          const err = new Error("Data root not found");
          err.code = "ENOENT";
          throw err;
        }
        targetPath = safeWalkNoSymlink(resolvedDataRoot, parts.slice(1));
      } else if (isLiveGeoFile || isLiveSeoFile) {
        // Prefer refreshed live GEO/SEO files under the configured data root, falling back to dist/ or safeRoot.
        let resolvedFromData = null;
        const resolvedDataRoot = getResolvedDataRoot();
        if (resolvedDataRoot) {
          try {
            resolvedFromData = safeWalkNoSymlink(
              resolvedDataRoot,
              isLiveSeoFile ? ["seo", ...parts] : [rel]
            );
          } catch (dataErr) {
            if (!["ENOENT", "ENOTDIR"].includes(dataErr.code)) {
              throw dataErr;
            }
          }
        }
        if (resolvedFromData) {
          targetPath = resolvedFromData;
        } else if (useDist) {
          try {
            targetPath = safeWalkNoSymlink(distRoot, parts);
          } catch (distErr) {
            if (["ENOENT", "ENOTDIR"].includes(distErr.code)) {
              targetPath = safeWalkNoSymlink(safeRoot, parts);
            } else {
              throw distErr;
            }
          }
        } else {
          targetPath = safeWalkNoSymlink(safeRoot, parts);
        }
      } else if (useDist) {
        try {
          targetPath = safeWalkNoSymlink(distRoot, parts);
        } catch (distErr) {
          if (["ENOENT", "ENOTDIR"].includes(distErr.code)) {
            targetPath = safeWalkNoSymlink(safeRoot, parts);
          } else {
            throw distErr;
          }
        }
      } else {
        targetPath = safeWalkNoSymlink(safeRoot, parts);
      }

      const acceptEncoding = String(req.headers["accept-encoding"] || "");
      const isMutableGeoFile = isLiveGeoFile || isLiveSeoFile;
      // Never serve a mutable .gz/.br sidecar for data/products.json (or other mutable data/* files)
      // or refreshed /llms.txt and /llms-full.txt; keep precompressed sidecars for
      // immutable data/snapshots/* and static assets.
      const allowCompressedSidecar =
        !isMutableGeoFile && (rel.startsWith("data/snapshots/") || !rel.startsWith("data/"));
      let servedPath = targetPath;
      let contentEncoding = null;
      if (acceptEncoding.trim()) {
        const weights = new Map();
        for (const rawPart of acceptEncoding.split(",")) {
          const part = rawPart.trim();
          if (!part) continue;
          const [tokenRaw, ...params] = part.split(";");
          const token = tokenRaw.trim().toLowerCase();
          if (!token) continue;
          let q = 1;
          let validQ = true;
          for (const param of params) {
            const m = param.trim().match(/^q\s*=\s*(.+)$/i);
            if (m) {
              const parsedQ = Number(m[1].trim());
              if (!Number.isFinite(parsedQ) || parsedQ < 0 || parsedQ > 1) {
                validQ = false;
              } else {
                q = parsedQ;
              }
            }
          }
          if (!validQ) continue;
          const prev = weights.get(token);
          if (prev === undefined || q > prev) weights.set(token, q);
        }
        const hasWildcard = weights.has("*");
        const wildcardQ = hasWildcard ? weights.get("*") : 0;
        const encodingWeight = (enc) => (weights.has(enc) ? weights.get(enc) : wildcardQ);
        // RFC 9110 §12.5.3: explicit `identity` or `*` weight applies directly;
        // otherwise identity remains acceptable as a lowest-priority fallback (below min q=0.001).
        const identityWeight = weights.has("identity")
          ? weights.get("identity")
          : hasWildcard
            ? wildcardQ
            : 0.0001;
        const rawCandidates = allowCompressedSidecar
          ? [
              { encoding: "br", ext: ".br", weight: encodingWeight("br"), rank: 3 },
              { encoding: "gzip", ext: ".gz", weight: encodingWeight("gzip"), rank: 2 },
              { encoding: null, ext: null, weight: identityWeight, rank: 1 }
            ]
          : [{ encoding: null, ext: null, weight: identityWeight, rank: 1 }];
        const candidates = rawCandidates
          .filter((c) => c.weight > 0)
          .sort((a, b) => b.weight - a.weight || b.rank - a.rank);

        let matchedCandidate = false;
        for (const candidate of candidates) {
          if (!candidate.ext) {
            servedPath = targetPath;
            contentEncoding = null;
            matchedCandidate = true;
            break;
          }
          const candidatePath = `${targetPath}${candidate.ext}`;
          try {
            const sidecarStat = lstatSync(candidatePath);
            if (!sidecarStat.isSymbolicLink() && sidecarStat.isFile()) {
              servedPath = candidatePath;
              contentEncoding = candidate.encoding;
              matchedCandidate = true;
              break;
            }
          } catch {
            // Sidecar absent; try next weighted encoding
          }
        }
        if (!matchedCandidate) {
          res.writeHead(406, {
            "content-type": "text/plain; charset=utf-8",
            vary: "Accept-Encoding",
            "x-content-type-options": "nosniff"
          });
          res.end(req.method === "HEAD" ? undefined : "Not Acceptable");
          return;
        }
      }

      const body = req.method === "HEAD" ? null : readFileSync(servedPath);
      const cacheControl = rel.startsWith("data/snapshots/")
        ? "public, max-age=3600, immutable"
        : rel.startsWith("data/")
          ? "no-store"
          : rel.startsWith("static/")
            ? "public, max-age=31536000, immutable"
            : "no-cache";
      res.writeHead(200, {
        "content-type": MIME_TYPES[extname(targetPath).toLowerCase()] || "application/octet-stream",
        "cache-control": cacheControl,
        "x-content-type-options": "nosniff",
        vary: "Accept-Encoding",
        ...(contentEncoding ? { "content-encoding": contentEncoding } : {})
      });
      res.end(body);
    } catch (error) {
      const status = ["ENOENT", "ENOTDIR"].includes(error.code)
        ? 404
        : error.code === "EACCES"
          ? 403
          : 500;
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
      res.end(
        status === 404 ? "Not found" : status === 403 ? "Forbidden" : "Asset read failed"
      );
    }
  });

  const origClose = server.close.bind(server);
  let statsClosedPromise = null;
  const closeStats = () => {
    if (!statsClosedPromise) {
      statsClosedPromise = Promise.resolve(statsClient.close()).catch(() => {});
    }
    return statsClosedPromise;
  };
  server.close = (cb) => {
    server.closeIdleConnections?.();
    return origClose(function onServerClosed(...args) {
      const self = this;
      void closeStats().finally(() => {
        if (typeof cb === "function") {
          cb.apply(self, args);
        }
      });
    });
  };
  server.on("close", () => {
    void closeStats();
  });
  return server;
}

function extractChildPgid(child) {
  if (
    process.platform !== "win32" &&
    Number.isInteger(child?.pid) &&
    child.pid > 0 &&
    child.pid !== process.pid
  ) {
    return child.pid;
  }
  return null;
}

function isProcessGroupAlive(pgid) {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function killProcessGroupById(pgid, signal) {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) return;
  try {
    process.kill(-pgid, signal);
  } catch (err) {
    if (err?.code !== "ESRCH") {
      // ignore already-exited group
    }
  }
}

function killChildProcessGroup(child, signal) {
  if (!child) return;
  const pgid = extractChildPgid(child);
  if (pgid) {
    try {
      process.kill(-pgid, signal);
      return;
    } catch (err) {
      if (err?.code === "ESRCH") return;
    }
  }
  try {
    child.kill?.(signal);
  } catch {
    // ignore already-exited child
  }
}

/**
 * Ensures NO descendant in `-pgid` survives after leader exit, timeout, or stop():
 * sends SIGTERM, polls `isProcessGroupAlive(pgid)` every 25ms up to `graceMs`,
 * and escalates to SIGKILL until the entire process group is gone.
 */
async function terminateProcessGroup(pgid, { graceMs = 200, skipTerm = false } = {}) {
  if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) return;
  if (!isProcessGroupAlive(pgid)) return;

  if (!skipTerm) {
    killProcessGroupById(pgid, "SIGTERM");
  }
  const termDeadline = Date.now() + Math.max(0, graceMs);
  while (isProcessGroupAlive(pgid) && Date.now() < termDeadline) {
    const remaining = Math.min(25, Math.max(1, termDeadline - Date.now()));
    await new Promise((r) => setTimeout(r, remaining));
  }

  if (isProcessGroupAlive(pgid)) {
    killProcessGroupById(pgid, "SIGKILL");
    const reapDeadline = Date.now() + 2_000;
    while (isProcessGroupAlive(pgid) && Date.now() < reapDeadline) {
      killProcessGroupById(pgid, "SIGKILL");
      await new Promise((r) => setTimeout(r, 15));
    }
  }
}

export function runNodeScript(
  scriptPath,
  cwd,
  timeoutMs,
  onChild,
  { killGraceMs = 200, env = process.env, args = [] } = {}
) {
  const safeKillGraceMs =
    Number.isFinite(killGraceMs) && killGraceMs >= 0 ? killGraceMs : 200;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env
    });
    const childPgid = extractChildPgid(child);
    onChild?.(child);

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    let timedOut = false;
    let termSentAt = null;
    let escalateTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      termSentAt = Date.now();
      killChildProcessGroup(child, "SIGTERM");
      escalateTimer = setTimeout(() => {
        if (childPgid) {
          if (isProcessGroupAlive(childPgid)) {
            killProcessGroupById(childPgid, "SIGKILL");
          }
        } else {
          killChildProcessGroup(child, "SIGKILL");
        }
      }, safeKillGraceMs);
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      if (escalateTimer) clearTimeout(escalateTimer);
      rejectPromise(err);
    });

    child.on("close", async (code) => {
      clearTimeout(timer);
      if (escalateTimer) {
        clearTimeout(escalateTimer);
        escalateTimer = null;
      }
      // Reap any surviving descendants in the detached process group even after
      // a normal code-0 leader exit (e.g. stdio-closed grandchild ignoring SIGTERM).
      if (childPgid && isProcessGroupAlive(childPgid)) {
        const remainingGrace =
          termSentAt !== null
            ? Math.max(0, safeKillGraceMs - (Date.now() - termSentAt))
            : safeKillGraceMs;
        await terminateProcessGroup(childPgid, {
          graceMs: remainingGrace,
          skipTerm: termSentAt !== null
        });
      }
      if (timedOut) {
        rejectPromise(
          new Error(`Script ${scriptPath} timed out after ${Math.round(timeoutMs / 1000)}s`)
        );
      } else if (code === 0) {
        resolvePromise({ stdout, stderr });
      } else {
        rejectPromise(
          new Error(
            `Script ${scriptPath} exited with code ${code}: ${(stderr || stdout).trim().slice(0, 240)}`
          )
        );
      }
    });
  });
}

export async function startMonitorDaemon(
  rawOptions = {},
  {
    cwd = inferDefaultDaemonRoot(),
    dataDir = null,
    env = process.env,
    logger = console,
    runScript = runNodeScript,
    reconcilePublished = reconcilePublishedState,
    publishSnapshot: publishSnapshotImpl = publishSnapshot,
    broadcastEvents = broadcastSnapshotEvents,
    sendWatchAlerts = deliverWatchAlerts,
    refreshGeo = refreshLiveGeoFiles,
    pushIndexNow: pushIndexNowImpl = pushIndexNow,
    shutdownSignal = null,
    reconcileRetryMs = 30_000,
    shutdownGraceMs = 2000
  } = {}
) {
  const options = { ...parseDaemonArgs([], env), ...rawOptions };
  const explicitDataDir =
    typeof dataDir === "string" && dataDir.trim()
      ? dataDir.trim()
      : typeof options.dataDir === "string" && options.dataDir.trim()
        ? options.dataDir.trim()
        : null;
  const configuredDataDir =
    explicitDataDir ??
    (typeof env?.MONITOR_DATA_DIR === "string" && env.MONITOR_DATA_DIR.trim()
      ? env.MONITOR_DATA_DIR.trim()
      : null);
  const resolvedDataDir = configuredDataDir ? resolve(cwd, configuredDataDir) : join(cwd, "data");
  const cwdDefaultDataDir = resolve(cwd, "data");
  const canonicalProductsPath = resolve(join(resolvedDataDir, "products.json"));
  const rawMonitorOutput =
    typeof env?.MONITOR_OUTPUT === "string" ? env.MONITOR_OUTPUT.trim() : "";
  const rawMonitorFxFile =
    typeof env?.MONITOR_FX_FILE === "string" ? env.MONITOR_FX_FILE.trim() : "";
  const productsPath = rawMonitorOutput
    ? resolve(cwd, rawMonitorOutput)
    : canonicalProductsPath;
  const fxPath = rawMonitorFxFile
    ? resolve(cwd, rawMonitorFxFile)
    : join(resolvedDataDir, "fx.json");
  const statusPath = join(resolvedDataDir, "daemon-status.json");
  const isSubsetCrawl = String(env?.MONITOR_ONLY ?? "")
    .split(",")
    .some((id) => id.trim().length > 0);
  const getProdDataDirs = () =>
    configuredDataDir
      ? existsSync(cwdDefaultDataDir)
        ? [resolvedDataDir, cwdDefaultDataDir]
        : [resolvedDataDir]
      : [resolvedDataDir];
  const isCanonicalProductsOutput = () =>
    isSameDirectoryEntryPath(productsPath, canonicalProductsPath);
  const canReconcileProductionV2 = () => !isSubsetCrawl && isCanonicalProductsOutput();
  const validateRunTargetConfig = () => {
    const prodDataDirs = getProdDataDirs();
    const { isCanonicalProductionOutput: isCanonicalNow } = assertSafeMonitorOutputPath({
      outputPath: productsPath,
      rawOutput: rawMonitorOutput,
      canonicalProductsPath,
      prodDataDirs,
      isSubsetCrawl
    });
    const isProductionRun = !isSubsetCrawl && isCanonicalNow;
    const rawStateDb =
      typeof env?.MONITOR_STATE_DB === "string" ? env.MONITOR_STATE_DB.trim() : "";
    if (isSubsetCrawl) {
      if (rawStateDb && env?.MONITOR_ALLOW_SUBSET_STATE !== "1") {
        throw new Error(
          "Subset collection requires a separate state database and MONITOR_ALLOW_SUBSET_STATE=1"
        );
      }
      if (env?.MONITOR_ALLOW_SUBSET_STATE === "1") {
        if (!rawStateDb) {
          throw new Error(
            "MONITOR_ALLOW_SUBSET_STATE=1 requires MONITOR_STATE_DB to be set to an isolated non-production file or :memory:"
          );
        }
        if (rawStateDb !== ":memory:") {
          assertIsolatedSubsetStateDbPath({
            stateDbPath: resolve(cwd, rawStateDb),
            prodDataDirs,
            runKind: "subset"
          });
        }
      }
    } else if (!isCanonicalNow && rawStateDb && rawStateDb !== ":memory:") {
      assertIsolatedSubsetStateDbPath({
        stateDbPath: resolve(cwd, rawStateDb),
        prodDataDirs,
        runKind: "non-production"
      });
    }
    return { isCanonicalNow, isProductionRun };
  };
  const childEnv = {
    ...env,
    MONITOR_DATA_DIR: resolvedDataDir,
    MONITOR_OUTPUT: productsPath,
    MONITOR_FX_FILE: fxPath
  };
  const intervalMs = Math.round(options.intervalMinutes * 60 * 1000);
  const safeReconcileRetryMs =
    Number.isFinite(reconcileRetryMs) && reconcileRetryMs > 0 ? reconcileRetryMs : 30_000;
  const safeShutdownGraceMs =
    Number.isFinite(shutdownGraceMs) && shutdownGraceMs > 0 ? shutdownGraceMs : 2000;

  let stopped = Boolean(shutdownSignal?.aborted);
  const shutdownController = new AbortController();
  let activeChild = null;
  const trackedPgids = new Set();
  let timer = null;
  let reconcileTimer = null;
  let activeReconcile = null;
  let server = null;
  let activeCycle = null;
  let stopPromise = null;
  let startupReconcileError = null;

  const persistedStatus = readPersistedDaemonStatus(statusPath);
  let startupTargetValid = false;
  let startupIsProductionRun = false;
  try {
    const validated = validateRunTargetConfig();
    startupTargetValid = true;
    startupIsProductionRun = validated.isProductionRun;
  } catch {
    startupTargetValid = false;
    startupIsProductionRun = false;
  }

  const canonicalInitialMeta =
    startupIsProductionRun || !persistedStatus.exists
      ? readSnapshotMeta(canonicalProductsPath)
      : { generatedAt: null, ageMs: Infinity, summary: null };
  let initialMeta = startupIsProductionRun
    ? canonicalInitialMeta
    : startupTargetValid
      ? readSnapshotMeta(productsPath)
      : { generatedAt: null, ageMs: Infinity, summary: null };
  const initialSuccessMeta = resolveInitialSuccessMeta(persistedStatus, canonicalInitialMeta, {
    allowCanonicalAdvance: startupIsProductionRun
  });
  const state = {
    active: true,
    pid: process.pid,
    mode: options.serve ? "live-server+daemon" : "headless-daemon",
    state: "idle",
    intervalMinutes: options.intervalMinutes,
    startedAt: new Date().toISOString(),
    lastRunStartedAt: null,
    lastSuccessAt: initialSuccessMeta.lastSuccessAt,
    lastDurationMs: null,
    lastError: null,
    nextRunAt: null,
    runCount: 0,
    successCount: 0,
    consecutiveFailures: 0,
    summary: initialSuccessMeta.summary
  };

  function persistStatus(patch = {}) {
    Object.assign(state, patch, { updatedAt: new Date().toISOString() });
    writeAtomicJson(statusPath, state);
  }

  if (stopped) {
    shutdownController.abort(shutdownSignal?.reason ?? new Error("Daemon stopped before start"));
  } else if (shutdownSignal) {
    shutdownSignal.addEventListener(
      "abort",
      () => {
        shutdownController.abort(shutdownSignal.reason ?? new Error("Daemon stopping"));
        void stop();
      },
      { once: true }
    );
  }

  async function reconcileBaselineIfPresent() {
    if (!canReconcileProductionV2()) {
      return null;
    }
    assertNotSymlinkFile(productsPath, "output file");
    if (
      !existsSync(canonicalProductsPath) &&
      !existsSync(join(resolvedDataDir, "v2/.pending-commit.json"))
    ) {
      return null;
    }
    const rawStateDb = typeof env?.MONITOR_STATE_DB === "string" ? env.MONITOR_STATE_DB.trim() : "";
    const snapshotRetention = resolveSnapshotRetentionOptions(env);
    return reconcilePublished({
      dataDir: resolvedDataDir,
      v1OutputPath: canonicalProductsPath,
      ...(rawStateDb && rawStateDb !== ":memory:" ? { stateDbPath: resolve(cwd, rawStateDb) } : {}),
      ...snapshotRetention,
      logger
    });
  }

  // Always reconcile incomplete v1_committed -> latest.json transitions before checking
  // snapshot freshness, so a restart after a partial publish heals v2 immediately instead
  // of waiting up to a full 20-minute interval when v1/fx appear fresh.
  if (!stopped && startupIsProductionRun && canReconcileProductionV2()) {
    const startupReconcilePromise = reconcileBaselineIfPresent();
    activeReconcile = startupReconcilePromise;
    try {
      await startupReconcilePromise;
    } catch (error) {
      startupReconcileError = error instanceof Error ? error.message : String(error);
      state.lastError = startupReconcileError;
      logger.error?.(`[daemon] Startup publish reconciliation failed: ${startupReconcileError}`);
    } finally {
      if (activeReconcile === startupReconcilePromise) activeReconcile = null;
    }
    if (!stopped) {
      initialMeta = readSnapshotMeta(canonicalProductsPath);
      const refreshedSuccessMeta = resolveInitialSuccessMeta(
        readPersistedDaemonStatus(statusPath),
        initialMeta,
        { allowCanonicalAdvance: true }
      );
      state.lastSuccessAt = refreshedSuccessMeta.lastSuccessAt;
      state.summary = refreshedSuccessMeta.summary;
    }
  }

  function executeCycle() {
    if (stopped) return Promise.resolve();
    if (activeCycle) return activeCycle;
    if (timer) clearTimeout(timer);
    if (reconcileTimer) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
    activeCycle = runCycle().finally(() => {
      activeCycle = null;
    });
    return activeCycle;
  }

  async function runCycle() {
    if (stopped || state.state === "running") return;
    const startedMs = Date.now();
    let nextDelayMs = intervalMs;
    let isProductionRun = false;

    try {
      ({ isProductionRun } = validateRunTargetConfig());
    } catch (validationError) {
      if (stopped) return;
      const failures = state.consecutiveFailures + 1;
      const retryMs = Math.min(intervalMs, 2 * 60_000 * Math.pow(2, Math.min(failures - 1, 3)));
      const latestPersisted = readPersistedDaemonStatus(statusPath);
      const preservedLastSuccessAt = latestPersisted.exists
        ? latestPersisted.lastSuccessAt
        : state.lastSuccessAt;
      const preservedSummary = latestPersisted.exists
        ? latestPersisted.summary
        : state.summary;
      persistStatus({
        state: "backoff",
        lastRunStartedAt: new Date(startedMs).toISOString(),
        runCount: state.runCount + 1,
        lastDurationMs: Date.now() - startedMs,
        lastError:
          validationError instanceof Error ? validationError.message : String(validationError),
        consecutiveFailures: failures,
        lastSuccessAt: preservedLastSuccessAt,
        summary: preservedSummary,
        nextRunAt: options.once ? null : new Date(Date.now() + retryMs).toISOString()
      });
      logger.error(
        `[daemon] Cycle #${state.runCount} failed: ${state.lastError}. Retrying in ${Math.round(retryMs / 60000)}m.`
      );
      if (!options.once && !stopped) {
        timer = setTimeout(loopStep, retryMs);
      }
      return;
    }

    persistStatus({
      state: "running",
      lastRunStartedAt: new Date(startedMs).toISOString(),
      runCount: state.runCount + 1
    });
    logger.log(
      `[daemon] Starting collection cycle #${state.runCount} at ${state.lastRunStartedAt}...`
    );

    try {
      await reconcileBaselineIfPresent();
      if (stopped) return;

      const runTrackedScript = async (scriptPath, scriptTimeoutMs, scriptArgs = []) => {
        let scriptPgid = null;
        try {
          return await runScript(
            scriptPath,
            cwd,
            scriptTimeoutMs,
            (c) => {
              activeChild = c;
              const pgid = extractChildPgid(c);
              if (pgid) {
                scriptPgid = pgid;
                trackedPgids.add(pgid);
              }
            },
            { env: childEnv, ...(scriptArgs.length ? { args: scriptArgs } : {}) }
          );
        } finally {
          activeChild = null;
          if (scriptPgid) {
            if (isProcessGroupAlive(scriptPgid)) {
              await terminateProcessGroup(scriptPgid, {
                graceMs: Math.min(safeShutdownGraceMs, 200)
              });
            }
            if (!isProcessGroupAlive(scriptPgid)) {
              trackedPgids.delete(scriptPgid);
            }
          }
        }
      };

      if (fxNeedsRefresh(fxPath)) {
        logger.log("[daemon] Refreshing ECB reference FX snapshot...");
        await runTrackedScript(resolveDaemonScriptPath(cwd, "scripts/fx-rates.mjs"), 30_000);
      }
      if (stopped) return;
      await runTrackedScript(
        resolveDaemonScriptPath(cwd, "scripts/monitor.mjs"),
        options.childTimeoutMs
      );
      if (stopped) return;

      const effectiveProductsPath = isProductionRun ? canonicalProductsPath : productsPath;
      const payload = JSON.parse(readFileSync(effectiveProductsPath, "utf8"));
      const validationErrors = validateMonitorPayload(payload);
      if (validationErrors.length > 0) {
        throw new Error(`Validation failed: ${validationErrors[0]}`);
      }

      if (options.gitPush) {
        if (!isProductionRun) {
          logger.log?.(
            `[daemon] Skipping git-push for non-production${isSubsetCrawl ? " subset (MONITOR_ONLY)" : " alternate MONITOR_OUTPUT"} run.`
          );
        } else {
          await publishSnapshotImpl(cwd, {
            branch: options.dataBranch,
            file: effectiveProductsPath,
            fxFile: fxPath,
            env: childEnv,
            logger
          });
          if (stopped) return;
        }
      }

      const durationMs = Date.now() - startedMs;
      nextDelayMs = Math.max(10_000, startedMs + intervalMs - Date.now());
      const nextMs = Date.now() + nextDelayMs;
      persistStatus({
        state: "idle",
        lastSuccessAt: payload.generatedAt || new Date().toISOString(),
        lastDurationMs: durationMs,
        lastError: null,
        consecutiveFailures: 0,
        successCount: state.successCount + 1,
        summary: payload.summary,
        nextRunAt: options.once ? null : new Date(nextMs).toISOString()
      });
      logger.log(
        `[daemon] Cycle #${state.runCount} succeeded in ${(durationMs / 1000).toFixed(1)}s (${payload.summary?.available ?? 0} available / ${payload.summary?.total ?? 0} total).`
      );

      // 1a) Self-maintaining live GEO + SEO refresh (/data/llms*.txt, /data/seo/* for Nginx & server, and writable dist/), isolated from IndexNow
      const siteUrlRaw = env?.SITE_URL || env?.SITE_ORIGIN || "https://vpsld.com/";
      const normalizedSiteUrl = siteUrlRaw.endsWith("/") ? siteUrlRaw : `${siteUrlRaw}/`;
      const explicitAffOverridesPath = String(env?.AFFILIATE_OVERRIDES_PATH || "").trim();
      const liveSeoDir = join(resolvedDataDir, "seo");
      let discoveredSeoDistDir = null;
      let isExplicitSeoDistDir = false;
      let explicitSeoDistStat = null;
      if (!stopped && isProductionRun) {
        const explicitSeoDistRaw = String(env?.SEO_DIST_DIR || "").trim();
        try {
          if (explicitSeoDistRaw) {
            isExplicitSeoDistDir = true;
            const resolvedExplicit = resolve(cwd, explicitSeoDistRaw);
            // Fail closed on EACCES / ENOENT / ENOTDIR / broken symlink for explicit SEO_DIST_DIR
            // so we NEVER silently skip a required dist target while advancing live data/seo & llms*.txt.
            const explicitStat = statSync(resolvedExplicit);
            if (!explicitStat.isDirectory()) {
              const err = new Error(`Explicit SEO_DIST_DIR is not a directory: ${resolvedExplicit}`);
              err.code = "ENOTDIR";
              throw err;
            }
            discoveredSeoDistDir = resolvedExplicit;
            explicitSeoDistStat = explicitStat;
          } else {
            const candidateDist = join(cwd, "dist");
            try {
              const distSt = lstatSync(candidateDist);
              if (!distSt.isSymbolicLink() && distSt.isDirectory() && statSync(join(candidateDist, "index.html")).isFile()) {
                discoveredSeoDistDir = candidateDist;
              }
            } catch {
              discoveredSeoDistDir = null;
            }
          }

          refreshGeo(resolvedDataDir, {
            siteUrl: normalizedSiteUrl,
            productsPath: effectiveProductsPath,
            inventory: payload,
            liveSeoDir,
            ...(discoveredSeoDistDir ? { seoDistDir: discoveredSeoDistDir } : {}),
            ...(explicitSeoDistStat ? { expectedSeoDistStat: explicitSeoDistStat } : {}),
            seoDistOptional: !isExplicitSeoDistDir,
            ...(discoveredSeoDistDir ? { faviconTemplateDir: discoveredSeoDistDir } : {}),
            ...(explicitAffOverridesPath ? { affiliateOverridesPath: explicitAffOverridesPath } : {}),
            dataDir: resolvedDataDir,
            projectRootDir: cwd,
            env,
            indexNowKey: env?.INDEXNOW_KEY || ""
          });
        } catch (geoErr) {
          const msg = geoErr instanceof Error ? geoErr.message : String(geoErr);
          logger.error?.(`[daemon] Live GEO refresh failed (non-fatal): ${msg}`);
        }
      }

      const daemonStateDir = resolveDaemonStateDir(cwd, resolvedDataDir, env);
      let stateMigrationOk = true;
      const needsProductionNotificationState = Boolean(
        !stopped &&
          isProductionRun &&
          (env?.INDEXNOW_KEY ||
            (env?.TG_BOT_TOKEN &&
              (env?.TG_CHANNEL_ID || env?.TG_GROUP_ID || env?.TG_ADMIN_CHAT_ID)))
      );
      if (needsProductionNotificationState) {
        try {
          await mergeLegacyTelegramStateIfNeeded(
            [join(resolvedDataDir, "state"), join(resolve(cwd), "data", "state")],
            daemonStateDir
          );
        } catch (migErr) {
          stateMigrationOk = false;
          const msg = migErr instanceof Error ? migErr.message : String(migErr);
          logger.error?.(
            `[daemon] Legacy notification state migration failed; skipping IndexNow/Telegram notifications for this cycle: ${msg}`
          );
        }
      }

      // 1b) Daily IndexNow ping in its own isolated try/catch with shutdown-linked 15s timeout
      if (!stopped && isProductionRun && stateMigrationOk && env?.INDEXNOW_KEY) {
        try {
          mkdirSync(daemonStateDir, { recursive: true });
          const indexNowStampPath = join(daemonStateDir, "indexnow-last-day.txt");
          const todayKey = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
          const lastDay = existsSync(indexNowStampPath)
            ? readFileSync(indexNowStampPath, "utf8").trim()
            : "";
          if (lastDay !== todayKey) {
            const sitemapCandidates = [
              ...(isExplicitSeoDistDir && discoveredSeoDistDir
                ? [join(discoveredSeoDistDir, "sitemap.xml")]
                : []),
              join(liveSeoDir, "sitemap.xml"),
              ...(discoveredSeoDistDir ? [join(discoveredSeoDistDir, "sitemap.xml")] : []),
              join(cwd, "dist/sitemap.xml")
            ];
            const resolvedSitemap = sitemapCandidates.find((p) => {
              try {
                return statSync(p).isFile();
              } catch {
                return false;
              }
            }) || null;
            const indexNowSignal = AbortSignal.any([
              shutdownController.signal,
              AbortSignal.timeout(15_000)
            ]);
            await pushIndexNowImpl({
              sitemapPath: resolvedSitemap,
              key: env.INDEXNOW_KEY,
              siteUrl: normalizedSiteUrl,
              timeoutMs: 15_000,
              signal: indexNowSignal,
              fetchImpl: (url, init = {}) =>
                globalThis.fetch(url, {
                  ...init,
                  signal: init.signal
                    ? AbortSignal.any([init.signal, indexNowSignal])
                    : indexNowSignal
                })
            });
            if (!stopped) {
              writeFileSync(indexNowStampPath, `${todayKey}\n`, "utf8");
              logger.log?.(`[daemon] Daily IndexNow ping succeeded for ${todayKey}.`);
            }
          }
        } catch (indexNowErr) {
          const msg = indexNowErr instanceof Error ? indexNowErr.message : String(indexNowErr);
          logger.error?.(`[daemon] Daily IndexNow ping failed (non-fatal): ${msg}`);
        }
      }

      let botPausedUntil = 0;
      if (!stopped && isProductionRun && env?.TG_BOT_TOKEN) {
        try {
          const alerts = await sendWatchAlerts(payload, {
            ...readRoundEvents(resolvedDataDir, payload),
            dbPath: resolveWatchDbPath(resolvedDataDir, env, cwd),
            botToken: env.TG_BOT_TOKEN,
            siteOrigin: env?.SITE_ORIGIN || "https://vpsld.com",
            signal: shutdownController.signal,
            logger
          });
          botPausedUntil = alerts?.pausedUntil ?? 0;
        } catch (alertErr) {
          const msg = alertErr instanceof Error ? alertErr.message : String(alertErr);
          logger.error?.(`[daemon] Watch alerts failed (non-fatal): ${msg}`);
        }
      }

      if (
        !stopped &&
        isProductionRun &&
        stateMigrationOk &&
        env?.TG_BOT_TOKEN &&
        (env?.TG_CHANNEL_ID || env?.TG_GROUP_ID || env?.TG_ADMIN_CHAT_ID)
      ) {
        const siteOrigin = env?.SITE_ORIGIN || "https://vpsld.com";
        const stateDir = daemonStateDir;
        try {
          const broadcastPayload = payload;
          let allowPublicDailyDigest = env?.TG_PUBLIC_DAILY_DIGEST === "1";
          if (allowPublicDailyDigest) {
            const qrAudit = auditEffectiveCommunityQrs({
              rootDir: cwd,
              dataDir: resolvedDataDir,
              qrDir: join(cwd, "apps/web/public/community"),
              communityConfigPath: join(resolvedDataDir, "community/config.json")
            });
            if (!qrAudit.ok) {
              allowPublicDailyDigest = false;
              logger.error?.(
                `[daemon] Suppressing public daily digest due to community QR preflight errors: ${qrAudit.errors.slice(0, 3).join("; ")}`
              );
            }
          }
          const runtimeAffiliateOverrides = loadRuntimeAffiliateOverrides({
            affiliateOverridesPath: explicitAffOverridesPath || null,
            dataDir: resolvedDataDir,
            projectRootDir: cwd,
            env
          });
          // Telegram asked this bot to wait. Unsent channel events stay pending for the next round.
          if (botPausedUntil > Date.now()) {
            logger.warn?.("[daemon] Telegram rate limit active; skipping channel broadcast this round.");
          } else {
            await broadcastEvents(broadcastPayload, {
              stateDir,
              botToken: env.TG_BOT_TOKEN,
              channelId: env.TG_CHANNEL_ID,
              groupId: env.TG_GROUP_ID,
              adminChatId: env.TG_ADMIN_CHAT_ID,
              publicDailyDigest: allowPublicDailyDigest,
              siteOrigin,
              affiliateOverrides: runtimeAffiliateOverrides,
              logger
            });
          }
        } catch (notifyErr) {
          const msg = notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
          logger.error?.(`[daemon] Telegram broadcast failed (non-fatal): ${msg}`);
        }

        if (!stopped && isProductionRun && env?.TG_ADMIN_CHAT_ID && botPausedUntil <= Date.now()) {
          let cardLock = null;
          try {
            cardLock = await acquireStateLock(stateDir, { lockName: ".social-card.lock" });
            const cardStampPath = join(stateDir, "social-card-last-day.txt");
            const todayKey = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
            const lastCardDay = existsSync(cardStampPath)
              ? readFileSync(cardStampPath, "utf8").trim()
              : "";
            if (lastCardDay !== todayKey) {
              cardLock.assertOwned();
              const socialRes = await generateSocialDigest({
                inputPath: effectiveProductsPath,
                payload,
                outDir: join(resolvedDataDir, "social"),
                siteOrigin,
                pushTg: true,
                botToken: env.TG_BOT_TOKEN,
                adminChatId: env.TG_ADMIN_CHAT_ID,
                ...(explicitAffOverridesPath ? { affiliateOverridesPath: explicitAffOverridesPath } : {}),
                dataDir: resolvedDataDir,
                projectRootDir: cwd,
                env
              });
              if (socialRes?.telegramSent) {
                cardLock.assertOwned();
                writeFileSync(cardStampPath, `${todayKey}\n`, "utf8");
                logger.log?.(
                  `[daemon] Daily social battle card & X copy sent to admin TG for ${todayKey}.`
                );
              }
            }
          } catch (cardErr) {
            const msg = cardErr instanceof Error ? cardErr.message : String(cardErr);
            logger.error?.(`[daemon] Daily social battle card push failed (non-fatal): ${msg}`);
          } finally {
            try {
              cardLock?.release();
            } catch (releaseErr) {
              const msg = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
              logger.error?.(`[daemon] Failed to release social card lock (deferred retry scheduled): ${msg}`);
            }
          }
        }
      }
    } catch (error) {
      activeChild = null;
      if (stopped) return;
      const failures = state.consecutiveFailures + 1;
      const retryMs = Math.min(intervalMs, 2 * 60_000 * Math.pow(2, Math.min(failures - 1, 3)));
      persistStatus({
        state: "backoff",
        lastDurationMs: Date.now() - startedMs,
        lastError: error instanceof Error ? error.message : String(error),
        consecutiveFailures: failures,
        nextRunAt: options.once ? null : new Date(Date.now() + retryMs).toISOString()
      });
      logger.error(
        `[daemon] Cycle #${state.runCount} failed: ${state.lastError}. Retrying in ${Math.round(retryMs / 60000)}m.`
      );
      if (!options.once && !stopped) {
        timer = setTimeout(loopStep, retryMs);
        return;
      }
    }

    if (!options.once && !stopped) {
      timer = setTimeout(loopStep, nextDelayMs);
    }
  }

  async function loopStep() {
    if (stopped) return;
    await executeCycle();
  }

  if (stopped) {
    if (stopPromise) {
      await stopPromise;
    } else {
      persistStatus({ active: false, state: "stopped", nextRunAt: null });
    }
    return { state, server, stop, executeCycle };
  }

  if (options.serve) {
    server = createStaticServer(cwd, { dataDir: resolvedDataDir });
    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(options.port, options.host, resolveListen);
    });
    const addr = server.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : options.port;
    logger.log(`[daemon] Live workbench serving at http://${options.host}:${boundPort}/`);
  }

  const shouldRunImmediately =
    options.once ||
    options.forceInitial ||
    initialMeta.ageMs >= intervalMs * 0.8 ||
    fxNeedsRefresh(fxPath, 6 * 24 * 60 * 60 * 1000);

  if (options.once) {
    await executeCycle();
    await stop();
    return { state, server, stop, executeCycle };
  }

  if (shouldRunImmediately) {
    persistStatus({ nextRunAt: new Date().toISOString() });
    void loopStep();
  } else {
    const waitMs = Math.max(10_000, intervalMs - initialMeta.ageMs);
    persistStatus({ state: "idle", nextRunAt: new Date(Date.now() + waitMs).toISOString() });
    logger.log(
      `[daemon] Snapshot is fresh (${Math.round(initialMeta.ageMs / 60000)}m old). Next scheduled run in ${Math.round(waitMs / 60000)}m.`
    );
    timer = setTimeout(loopStep, waitMs);

    const scheduleReconcileRetry = () => {
      if (stopped || activeCycle) return;
      reconcileTimer = setTimeout(retryStartupReconcile, Math.min(waitMs, safeReconcileRetryMs));
    };

    const retryStartupReconcile = async () => {
      reconcileTimer = null;
      if (stopped || activeCycle) return;
      const runPromise = (async () => {
        try {
          await reconcileBaselineIfPresent();
          if (!stopped && state.lastError) {
            persistStatus({ lastError: null });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          logger.error?.(`[daemon] Startup publish reconciliation retry failed: ${msg}`);
          if (!stopped) {
            persistStatus({ lastError: msg });
            scheduleReconcileRetry();
          }
        }
      })();
      activeReconcile = runPromise;
      try {
        await runPromise;
      } finally {
        if (activeReconcile === runPromise) activeReconcile = null;
      }
    };

    if (startupReconcileError) {
      scheduleReconcileRetry();
    }
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    if (!shutdownController.signal.aborted) {
      shutdownController.abort(new Error("Daemon stopping"));
    }
    if (timer) clearTimeout(timer);
    if (reconcileTimer) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
    stopPromise = (async () => {
      const child = activeChild;
      const childPgid = extractChildPgid(child);
      if (childPgid) trackedPgids.add(childPgid);
      const termedPgids = new Set();
      const killDeadline = Date.now() + safeShutdownGraceMs;
      const hasLiveTarget = Boolean(child || trackedPgids.size > 0);
      const killTimer = hasLiveTarget
        ? setTimeout(() => {
            for (const pgid of trackedPgids) {
              if (isProcessGroupAlive(pgid)) {
                killProcessGroupById(pgid, "SIGKILL");
              }
            }
            if (!childPgid && child) {
              killChildProcessGroup(child, "SIGKILL");
            }
          }, safeShutdownGraceMs)
        : null;
      try {
        for (const pgid of trackedPgids) {
          if (isProcessGroupAlive(pgid)) {
            killProcessGroupById(pgid, "SIGTERM");
            termedPgids.add(pgid);
          }
        }
        if (!childPgid && child) {
          killChildProcessGroup(child, "SIGTERM");
        }
        await Promise.all([
          Promise.resolve(activeCycle).catch(() => {}),
          Promise.resolve(activeReconcile).catch(() => {})
        ]);
        // Reap every tracked process group (including any group whose leader exited
        // before or during stop() while leaving SIGTERM-ignoring grandchildren behind).
        const remainingPgids = [...trackedPgids];
        await Promise.all(
          remainingPgids.map(async (pgid) => {
            if (isProcessGroupAlive(pgid)) {
              const alreadyTermed = termedPgids.has(pgid);
              const graceMs = alreadyTermed
                ? Math.max(0, killDeadline - Date.now())
                : safeShutdownGraceMs;
              await terminateProcessGroup(pgid, { graceMs, skipTerm: alreadyTermed });
            }
            if (!isProcessGroupAlive(pgid)) {
              trackedPgids.delete(pgid);
            }
          })
        );
      } finally {
        if (killTimer) {
          clearTimeout(killTimer);
        }
        activeChild = null;
        if (server) await new Promise((res) => server.close(() => res()));
        persistStatus({ active: false, state: "stopped", nextRunAt: null });
        logger.log("[daemon] Continuous monitor stopped cleanly.");
      }
    })();
    return stopPromise;
  }

  return { state, server, stop, executeCycle };
}
