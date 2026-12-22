import { timingSafeEqual } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  resolveSafeGoRedirect,
  validateSubmissionPayload
} from "@resnode-radar/contracts";
import {
  MAX_BODY_BYTES,
  VisitStatsStore,
  beijingDayKey,
  isBotUserAgent,
  isLoopbackAddress,
  normalizeClientIp,
  stripInternalStatsFields
} from "./visit-stats-store.js";
import { StatsWorkerClient } from "./stats-client.js";
import { createPulseReader } from "./pulse.js";
import { TelegramWatchStore, resolveWatchDbPath } from "./tg-watch-store.js";
import {
  clearTelegramInventoryCache,
  handleTelegramUpdate,
  notifyAdminSubmission
} from "./tg-bot.js";

export const MAX_SUBMISSION_BODY_BYTES = 8192;
export const MAX_TG_WEBHOOK_BODY_BYTES = 16384;

export {
  MAX_BODY_BYTES,
  VisitStatsStore,
  StatsWorkerClient,
  beijingDayKey,
  isBotUserAgent,
  isLoopbackAddress,
  normalizeClientIp,
  handleTelegramUpdate,
  notifyAdminSubmission,
  clearTelegramInventoryCache
};

function sendJson(res, status, payload, method = "GET", extraHeaders = {}) {
  const body = method === "HEAD" ? "" : JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders
  });
  res.end(body);
}

function extractClientIp(req) {
  const remoteAddr = req.socket?.remoteAddress || "";
  const forwardedRealIp = isLoopbackAddress(remoteAddr) ? req.headers["x-real-ip"] : "";
  return typeof forwardedRealIp === "string" && forwardedRealIp.trim()
    ? forwardedRealIp.trim()
    : remoteAddr;
}

function verifySecretToken(providedHeader, expectedSecret) {
  if (typeof providedHeader !== "string" || !providedHeader || !expectedSecret) {
    return false;
  }
  const providedBuf = Buffer.from(providedHeader, "utf8");
  const expectedBuf = Buffer.from(expectedSecret, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

function readJsonBody(req, res, maxBytes) {
  return new Promise((resolveBody) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        settled = true;
        res.once("finish", () => req.destroy());
        sendJson(res, 413, { error: "Payload too large" }, "POST");
        resolveBody({ ok: false, handled: true });
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", () => {
      if (settled) return;
      settled = true;
      if (!res.headersSent) {
        sendJson(res, 400, { error: "Malformed request stream" }, "POST");
      }
      resolveBody({ ok: false, handled: true });
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        sendJson(res, 400, { error: "Invalid JSON payload" }, "POST");
        resolveBody({ ok: false, handled: true });
        return;
      }
      try {
        const data = JSON.parse(raw);
        resolveBody({ ok: true, data });
      } catch {
        sendJson(res, 400, { error: "Invalid JSON payload" }, "POST");
        resolveBody({ ok: false, handled: true });
      }
    });
  });
}

const STATS_PATHS = new Set(["/api/stats", "/api/v1/stats"]);

/**
 * Synchronous store adapter (kept backward-compatible for direct in-memory unit tests
 * that pass an explicit `VisitStatsStore` instance).
 */
export function createVisitStatsHandler(store, options = {}) {
  const clock = options.now || (() => Date.now());
  const isAsyncClient = store instanceof StatsWorkerClient || typeof store?.getCachedStats === "function";

  async function respondWithStats(req, res, runOp) {
    try {
      const result = await runOp();
      const publicPayload = stripInternalStatsFields(result);
      sendJson(res, 200, publicPayload, req.method);
    } catch (error) {
      console.error("Visit stats storage unavailable:", error?.code || "UNKNOWN");
      sendJson(res, 503, { error: "Visit stats temporarily unavailable" }, req.method);
    }
  }

  return (req, res) => {
    let pathname = "/";
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" }, req.method);
      return;
    }

    if (!STATS_PATHS.has(pathname)) {
      sendJson(res, 404, { error: "Not found" }, req.method);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      void respondWithStats(req, res, () => store.getSnapshot(clock()));
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed" }, req.method, {
        allow: "GET, HEAD, POST"
      });
      return;
    }

    let bytes = 0;
    let aborted = false;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES && !aborted) {
        aborted = true;
        res.once("finish", () => req.destroy());
        sendJson(res, 413, { error: "Payload too large" }, "POST");
      }
    });
    req.on("error", () => {
      aborted = true;
    });
    req.on("end", () => {
      if (aborted) return;
      const clientIp = extractClientIp(req);
      const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
      void respondWithStats(req, res, () =>
        store.recordVisit({ ip: clientIp, userAgent, nowMs: clock() })
      );
    });
    void isAsyncClient;
  };
}

/**
 * Creates the full v2 HTTP handler serving:
 * - `GET/HEAD /api/v1/pulse` (pure non-blocking memory stats + async latest.json pointer)
 * - `GET/HEAD/POST /api/v1/stats` & `/api/stats` (worker_threads SQLite isolated)
 * - `GET/HEAD /go/:providerId` (safe outbound redirect + non-blocking click tracking)
 * - `POST /api/v1/submissions` (merchant inclusion/sponsor submissions + IP rate limit)
 * - `POST /api/v1/tg/webhook` (Telegram Bot webhook handler)
 */
function createAffiliateOverridesLoader(explicitOverrides, overrideFilePath = "", fsOps = null) {
  const statSyncFn = fsOps?.statSync || statSync;
  const openSyncFn = fsOps?.openSync || openSync;
  const fstatSyncFn = fsOps?.fstatSync || fstatSync;
  const readFileSyncFn = fsOps?.readFileSync || readFileSync;
  const closeSyncFn = fsOps?.closeSync || closeSync;
  let cachedSig = "";
  let cachedFileOverrides = null;

  return function getEffectiveAffiliateOverrides() {
    let fileOverrides = null;
    if (overrideFilePath) {
      let fd = null;
      try {
        let cacheHit = false;
        if (cachedSig) {
          const st = statSyncFn(overrideFilePath);
          if (`${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}` === cachedSig) {
            fileOverrides = cachedFileOverrides;
            cacheHit = true;
          }
        }
        if (!cacheHit) {
          fd = openSyncFn(overrideFilePath, "r");
          const openedStat = fstatSyncFn(fd);
          const raw = readFileSyncFn(fd, "utf8");
          const parsed = JSON.parse(raw);
          cachedFileOverrides =
            parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
          cachedSig = `${openedStat.dev}:${openedStat.ino}:${openedStat.size}:${openedStat.mtimeMs}`;
          fileOverrides = cachedFileOverrides;
        }
      } catch (err) {
        if (err?.code === "ENOENT") {
          cachedSig = "";
          cachedFileOverrides = null;
        }
        fileOverrides = null;
      } finally {
        if (fd !== null) {
          try {
            closeSyncFn(fd);
          } catch {
            // ignore close error
          }
        }
      }
    }
    if (!fileOverrides) return explicitOverrides || null;
    if (!explicitOverrides || typeof explicitOverrides !== "object") return fileOverrides;
    const merged = { ...fileOverrides };
    for (const [k, v] of Object.entries(explicitOverrides)) {
      merged[k] =
        v && typeof v === "object" && merged[k] && typeof merged[k] === "object"
          ? { ...merged[k], ...v }
          : v;
    }
    return merged;
  };
}

function nonEmptyEnvOrOpt(val) {
  return typeof val === "string" && val.trim() ? val.trim() : "";
}

export function createRadarApiHandler(statsClient, options = {}) {
  const clock = options.now || (() => Date.now());
  const explicitOptDataDir = nonEmptyEnvOrOpt(options.dataDir);
  const explicitOptLatest = nonEmptyEnvOrOpt(options.latestJsonPath);
  const envPulseLatest = nonEmptyEnvOrOpt(process.env.PULSE_LATEST_JSON);
  const envMonitorDataDir = nonEmptyEnvOrOpt(process.env.MONITOR_DATA_DIR);
  const latestJsonPath =
    explicitOptLatest ||
    envPulseLatest ||
    (explicitOptDataDir
      ? join(resolve(explicitOptDataDir), "v2/latest.json")
      : envMonitorDataDir
        ? join(resolve(envMonitorDataDir), "v2/latest.json")
        : "data/v2/latest.json");
  const readPulsePointer = createPulseReader({
    latestJsonPath,
    ttlMs: options.pulseTtlMs ?? 0,
    fsOps: options.pulseFsOps || null
  });
  const statsHandler = createVisitStatsHandler(statsClient, options);
  const inferredDataDir = explicitOptDataDir
    ? resolve(explicitOptDataDir)
    : explicitOptLatest
      ? dirname(dirname(resolve(explicitOptLatest)))
      : envPulseLatest
        ? dirname(dirname(resolve(envPulseLatest)))
        : envMonitorDataDir
          ? resolve(envMonitorDataDir)
          : "";
  const overrideFilePath =
    nonEmptyEnvOrOpt(options.affiliateOverridesPath) ||
    nonEmptyEnvOrOpt(process.env.AFFILIATE_OVERRIDES_PATH) ||
    (inferredDataDir ? join(inferredDataDir, "community/affiliate-overrides.json") : "");
  const getAffiliateOverrides = createAffiliateOverridesLoader(
    options.affiliateOverrides,
    overrideFilePath,
    options.affiliateFsOps || null
  );

  // Opened by the first subscription command, so visitors' requests never touch this database.
  let watchStore = options.watchStore || null;
  const getWatchStore = () => {
    if (!watchStore) {
      const dbPath = resolveWatchDbPath(inferredDataDir || resolve("data"));
      try {
        // This runs on the HTTP thread: never block it for long, retry between other requests instead.
        watchStore = new TelegramWatchStore(dbPath, { busyTimeoutMs: 50 });
      } catch (err) {
        console.error("Telegram watch store unavailable:", err?.message || "UNKNOWN");
      }
    }
    return watchStore;
  };

  return async (req, res) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" }, req.method);
      return;
    }
    const { pathname } = parsedUrl;

    if (pathname === "/api/v1/pulse") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "Method not allowed" }, req.method, { allow: "GET, HEAD" });
        return;
      }
      try {
        const pointer = await readPulsePointer();
        if (!pointer) {
          sendJson(res, 404, { error: "v2 latest pointer not published yet" }, req.method);
          return;
        }
        const stats =
          typeof statsClient?.getCachedStats === "function"
            ? statsClient.getCachedStats(clock())
            : null;
        sendJson(res, 200, { ...pointer, stats }, req.method);
      } catch (err) {
        console.error("Pulse pointer read failed:", err?.message || "UNKNOWN");
        sendJson(res, 503, { error: "Pulse pointer temporarily unavailable" }, req.method);
      }
      return;
    }

    if (STATS_PATHS.has(pathname)) {
      statsHandler(req, res);
      return;
    }

    if (pathname === "/go" || pathname.startsWith("/go/")) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "Method not allowed" }, req.method, { allow: "GET, HEAD" });
        return;
      }
      const rawSegment = pathname === "/go" ? "" : pathname.slice(4);
      if (rawSegment.includes("/")) {
        sendJson(res, 404, { error: "Not found" }, req.method);
        return;
      }
      let providerId = "";
      try {
        providerId = decodeURIComponent(rawSegment);
      } catch {
        sendJson(res, 400, { error: "Malformed provider identifier" }, req.method);
        return;
      }

      const redirect = resolveSafeGoRedirect(providerId, parsedUrl.searchParams, {
        overrides: getAffiliateOverrides()
      });
      if (!redirect.ok) {
        sendJson(
          res,
          redirect.status || 400,
          { error: redirect.error || "Invalid redirect request" },
          req.method
        );
        return;
      }

      if (req.method === "GET" && typeof statsClient?.recordOutboundClick === "function") {
        const userAgent =
          typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
        try {
          Promise.resolve(
            statsClient.recordOutboundClick({
              providerId: redirect.providerId,
              productId: redirect.productId || "",
              src: redirect.src || "web",
              userAgent,
              nowMs: clock()
            })
          ).catch(() => {});
        } catch {
          // Swallow any DB error so redirects NEVER fail even if SQLite is busy or unavailable
        }
      }

      res.writeHead(302, {
        location: redirect.location,
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow",
        "x-content-type-options": "nosniff"
      });
      res.end();
      return;
    }

    if (pathname === "/api/v1/submissions") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" }, req.method, { allow: "POST" });
        return;
      }
      const bodyResult = await readJsonBody(req, res, MAX_SUBMISSION_BODY_BYTES);
      if (!bodyResult.ok) return;

      const validation = validateSubmissionPayload(bodyResult.data);
      if (validation.honeypot) {
        sendJson(res, 200, { ok: true, accepted: true }, "POST");
        return;
      }
      if (!validation.ok) {
        sendJson(res, 400, { error: validation.error || "Invalid submission payload" }, "POST");
        return;
      }

      if (typeof statsClient?.createSubmission !== "function") {
        sendJson(res, 503, { error: "Submissions storage unavailable" }, "POST");
        return;
      }

      try {
        const rawHeaderKey =
          typeof req.headers["x-idempotency-key"] === "string"
            ? req.headers["x-idempotency-key"].trim()
            : "";
        const idempotencyKey =
          rawHeaderKey && /^[a-zA-Z0-9._:-]{1,128}$/.test(rawHeaderKey)
            ? rawHeaderKey
            : validation.data.idempotencyKey || "";
        const created = await statsClient.createSubmission({
          payload: validation.data,
          ip: extractClientIp(req),
          nowMs: clock(),
          idempotencyKey
        });

        if (!created.deduplicated) {
          Promise.resolve()
            .then(() =>
              notifyAdminSubmission(
                { ...validation.data, id: created.id, createdAt: created.createdAt },
                {
                  botToken: options.tgBotToken ?? process.env.TG_BOT_TOKEN,
                  adminChatId: options.tgAdminChatId ?? process.env.TG_ADMIN_CHAT_ID,
                  fetchImpl: options.fetchImpl
                }
              )
            )
            .catch(() => {});
        }

        sendJson(
          res,
          created.deduplicated ? 200 : 201,
          { ok: true, id: created.id, createdAt: created.createdAt, deduplicated: Boolean(created.deduplicated) },
          "POST"
        );
      } catch (err) {
        if (err?.code === "RATE_LIMITED") {
          sendJson(res, 429, { error: "提交过于频繁，请稍后再试" }, "POST");
          return;
        }
        console.error("Submission write failed:", err?.code || err?.message || "UNKNOWN");
        sendJson(res, 503, { error: "Submissions temporarily unavailable" }, "POST");
      }
      return;
    }

    if (pathname === "/api/v1/tg/webhook") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" }, req.method, { allow: "POST" });
        return;
      }

      const tgWebhookSecret = String(
        options.tgWebhookSecret ?? process.env.TG_WEBHOOK_SECRET ?? ""
      ).trim();
      if (!tgWebhookSecret) {
        sendJson(res, 503, { error: "Telegram webhook not configured" }, "POST");
        return;
      }

      const providedSecret = req.headers["x-telegram-bot-api-secret-token"];
      if (!verifySecretToken(providedSecret, tgWebhookSecret)) {
        sendJson(res, 401, { error: "Unauthorized webhook token" }, "POST");
        return;
      }

      const bodyResult = await readJsonBody(req, res, MAX_TG_WEBHOOK_BODY_BYTES);
      if (!bodyResult.ok) return;

      try {
        const tgReply = await handleTelegramUpdate(bodyResult.data, {
          latestJsonPath: nonEmptyEnvOrOpt(options.latestJsonPath) || latestJsonPath,
          productsJsonPath:
            nonEmptyEnvOrOpt(options.productsJsonPath) ||
            nonEmptyEnvOrOpt(process.env.PRODUCTS_JSON) ||
            (inferredDataDir ? join(inferredDataDir, "products.json") : undefined),
          dataRoot: nonEmptyEnvOrOpt(options.dataRoot) || inferredDataDir || undefined,
          siteOrigin: options.siteOrigin ?? process.env.SITE_ORIGIN ?? "https://vpsld.com",
          affiliateOverrides: getAffiliateOverrides(),
          botToken: options.tgBotToken ?? process.env.TG_BOT_TOKEN ?? "",
          botUsername: options.tgBotUsername ?? process.env.TG_BOT_USERNAME ?? "",
          sendViaApi: Boolean(options.tgSendViaApi),
          welcomeNewMembers: options.welcomeNewMembers,
          allowedWelcomeChatIds: options.allowedWelcomeChatIds,
          getWatchStore,
          webhookMode: true,
          fetchImpl: options.fetchImpl,
          cacheTtlMs: options.tgCacheTtlMs ?? 15_000,
          now: clock
        });
        if (tgReply?.rateLimited) {
          sendJson(res, 503, tgReply, "POST", {
            "retry-after": String(Math.max(1, Math.ceil(Number(tgReply.retryAfter) || 1)))
          });
          return;
        }
        sendJson(res, 200, tgReply, "POST");
      } catch (err) {
        console.error("Telegram webhook failed:", err?.message || "UNKNOWN");
        sendJson(res, 503, { ok: false, error: "Webhook processing temporarily unavailable" }, "POST");
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" }, req.method);
  };
}

export function startVisitStatsServer(options = {}) {
  const dbPath =
    nonEmptyEnvOrOpt(options.dbPath) ||
    nonEmptyEnvOrOpt(process.env.STATS_DB) ||
    "/var/lib/resnode-radar/state/visits.sqlite";
  const host = nonEmptyEnvOrOpt(options.host) || nonEmptyEnvOrOpt(process.env.STATS_HOST) || "127.0.0.1";
  const port = Number(options.port ?? process.env.STATS_PORT ?? 18920);
  const explicitOptDataDir = nonEmptyEnvOrOpt(options.dataDir);
  const explicitOptLatest = nonEmptyEnvOrOpt(options.latestJsonPath);
  const envPulseLatest = nonEmptyEnvOrOpt(process.env.PULSE_LATEST_JSON);
  const envMonitorDataDir = nonEmptyEnvOrOpt(process.env.MONITOR_DATA_DIR);
  const latestJsonPath =
    explicitOptLatest ||
    envPulseLatest ||
    (explicitOptDataDir
      ? join(resolve(explicitOptDataDir), "v2/latest.json")
      : envMonitorDataDir
        ? join(resolve(envMonitorDataDir), "v2/latest.json")
        : "/var/lib/resnode-radar/data/v2/latest.json");

  // Dedicated Worker thread isolates synchronous DatabaseSync from the HTTP main event loop,
  // and server.listen() succeeds even if dbPath cannot be opened at startup!
  const statsClient = new StatsWorkerClient({
    dbPath,
    burstWindowMs: options.burstWindowMs,
    busyTimeoutMs: options.busyTimeoutMs ?? 250,
    simulatedBlockMs: options.simulatedBlockMs ?? 0,
    maxUnfinished: options.maxUnfinished ?? 64,
    timeoutMs: options.timeoutMs ?? 1500
  });

  const server = createServer(
    createRadarApiHandler(statsClient, { ...options, latestJsonPath })
  );

  return new Promise((resolveServer, rejectServer) => {
    server.once("error", async (err) => {
      await statsClient.close();
      rejectServer(err);
    });
    server.listen(port, host, () => {
      const addr = server.address();
      resolveServer({
        store: statsClient,
        statsClient,
        server,
        port: typeof addr === "object" && addr ? addr.port : port,
        async close() {
          server.closeIdleConnections?.();
          await new Promise((r) => server.close(() => r()));
          await statsClient.close();
        }
      });
    });
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const runtime = await startVisitStatsServer();
  console.log(`Radar API & visit stats service listening on 127.0.0.1:${runtime.port}`);
  const shutdown = async () => {
    await runtime.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
