import {
  buildEventIndex,
  decodeCompactSnapshot,
  fxFreshness,
  isExcludedDomesticEvent,
  isExcludedNonVpsRecord,
  normalizeProduct,
  parseLatestPointerStrict,
  parseSourceAuditStrict,
  resolveSiteAssetUrl
} from "@resnode-radar/contracts";
import { isValidVisitStats } from "./visits-client.js";

export const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
export const RETRY_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000];
export const FOCUS_RETRY_COOLDOWN_MS = 5_000;
export const SNAPSHOT_TIMEOUT_MS = 20_000;
export const PULSE_TIMEOUT_MS = 5_000;
export const FRAME_SLICE_BUDGET_MS = 24;
export const MAX_AUDIT_CACHE_ENTRIES = 64;
export const LAST_V2_POINTER_STORAGE_KEY = "resnode-radar:last-v2-pointer";

function yieldToMainThread() {
  const win = globalThis.window;
  if (win && typeof win.setTimeout === "function" && win.setTimeout !== globalThis.setTimeout) {
    return new Promise((resolve) => win.setTimeout(resolve, 0));
  }
  if (typeof win?.MessageChannel === "function") {
    return new Promise((resolve) => {
      const ch = new win.MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.onmessage = null;
        ch.port1.close?.();
        ch.port2.close?.();
        resolve();
      };
      ch.port2.postMessage(null);
    });
  }
  const schedule = win?.setTimeout ?? globalThis.setTimeout;
  if (typeof schedule === "function") {
    return new Promise((resolve) => schedule(resolve, 0));
  }
  return Promise.resolve();
}

function requestError(err, signal) {
  return {
    code:
      signal?.reason?.name === "TimeoutError"
        ? "TIMEOUT"
        : signal?.aborted
          ? "ABORTED"
          : "NETWORK",
    status: null,
    message:
      signal?.reason?.name === "TimeoutError"
        ? "库存快照读取超时，请重试"
        : "网络连接失败，无法触达库存快照接口",
    detail: err instanceof Error ? err.message : "Network request failed"
  };
}

function isCompactV2Like(payload) {
  return Boolean(
    payload &&
      typeof payload === "object" &&
      (payload.schemaVersion === 2 ||
        (payload.sources !== undefined &&
          payload.sources !== null &&
          typeof payload.sources === "object" &&
          !Array.isArray(payload.sources)))
  );
}

export function validV1Snapshot(payload) {
  if (
    !payload ||
    isCompactV2Like(payload) ||
    payload.schemaVersion !== 1 ||
    typeof payload.generatedAt !== "string" ||
    !Number.isFinite(Date.parse(payload.generatedAt)) ||
    !Array.isArray(payload.products) ||
    !payload.products.length
  ) {
    return false;
  }
  const ids = new Set();
  for (const record of payload.products) {
    if (
      !record ||
      typeof record !== "object" ||
      typeof record.id !== "string" ||
      !record.id.trim() ||
      ids.has(record.id) ||
      !["available", "unavailable", "unknown", "blocked", "error"].includes(record.status)
    ) {
      return false;
    }
    ids.add(record.id);
  }
  return (
    payload.events === undefined ||
    (Array.isArray(payload.events) &&
      payload.events.every(
        (event) =>
          event &&
          typeof event.productId === "string" &&
          ["restock", "soldout", "price"].includes(event.type) &&
          typeof event.at === "string" &&
          Number.isFinite(Date.parse(event.at))
      ))
  );
}

function filterVisibleEvents(rawEvents, rawProducts) {
  const excludedProductIds = new Set();
  for (const prod of rawProducts || []) {
    if (prod?.id && isExcludedNonVpsRecord(prod)) {
      excludedProductIds.add(prod.id);
    }
  }
  return [...(rawEvents || [])]
    .filter((ev) => ev && !excludedProductIds.has(ev.productId) && !isExcludedDomesticEvent(ev))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/**
 * Normalizes decoded v1-shaped payload records into rich UI models, yielding
 * cooperatively whenever wall-clock slice time reaches 8ms so input stays responsive.
 */
export async function normalizeSnapshotPayload(
  payload,
  { nowMs = Date.now(), signal, sliceBudgetMs = FRAME_SLICE_BUDGET_MS } = {}
) {
  const events = filterVisibleEvents(payload.events, payload.products);
  const eventIndex = buildEventIndex(events);
  const precomputedFx = fxFreshness(payload.exchangeRates, nowMs);
  const allRecords = [];
  let sliceStart = performance.now();

  for (let idx = 0; idx < payload.products.length; idx += 1) {
    if (
      idx > 0 &&
      sliceBudgetMs > 0 &&
      (performance.now() - sliceStart >= sliceBudgetMs || idx % 1500 === 0)
    ) {
      await yieldToMainThread();
      sliceStart = performance.now();
    }
    if (signal?.aborted) throw requestError(signal.reason, signal);
    allRecords.push(
      normalizeProduct(
        payload.products[idx],
        idx,
        payload.exchangeRates,
        eventIndex,
        nowMs,
        precomputedFx
      )
    );
  }

  const plans = [];
  const diagnostics = [];
  const visibleRecords = [];
  for (const rec of allRecords) {
    if (rec.diagnostic) {
      diagnostics.push(rec);
      visibleRecords.push(rec);
    } else if (!rec._excludedNonVps) {
      plans.push(rec);
      visibleRecords.push(rec);
    }
  }

  return {
    payload,
    allRecords: visibleRecords,
    plans,
    diagnostics,
    events,
    eventIndex
  };
}

/**
 * Synchronous re-normalization used when reactive clock `nowMs` crosses the 7-day FX boundary.
 */
export function normalizeSnapshotPayloadSync(payload, nowMs = Date.now()) {
  const events = filterVisibleEvents(payload.events, payload.products);
  const eventIndex = buildEventIndex(events);
  const precomputedFx = fxFreshness(payload.exchangeRates, nowMs);
  const allRecords = payload.products.map((r, idx) =>
    normalizeProduct(r, idx, payload.exchangeRates, eventIndex, nowMs, precomputedFx)
  );
  const plans = [];
  const diagnostics = [];
  const visibleRecords = [];
  for (const rec of allRecords) {
    if (rec.diagnostic) {
      diagnostics.push(rec);
      visibleRecords.push(rec);
    } else if (!rec._excludedNonVps) {
      plans.push(rec);
      visibleRecords.push(rec);
    }
  }
  return { payload, allRecords: visibleRecords, plans, diagnostics, events, eventIndex };
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason || new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function consumeEarlyPrefetch(expectedBaseHref) {
  const host = globalThis.window ?? globalThis;
  const entry = host?.__RADAR_PREFETCH__;
  if (!entry || typeof entry !== "object") return null;
  try {
    delete host.__RADAR_PREFETCH__;
  } catch {
    host.__RADAR_PREFETCH__ = null;
  }
  const ageMs = Date.now() - Number(entry.startedAt || 0);
  if (!entry.pointerPromise || entry.baseHref !== expectedBaseHref || !Number.isFinite(ageMs) || ageMs < 0 || ageMs > 60_000) {
    try {
      entry.abort?.();
    } catch {
      // ignore
    }
    return null;
  }
  return entry;
}

/**
 * Fetches and decodes a single snapshot URL (accepting either v2 CompactSnapshot or v1 FullPayload).
 */
export async function fetchSnapshot(
  endpoint = "data/products.json",
  {
    signal,
    timeoutMs = SNAPSHOT_TIMEOUT_MS,
    nowMs = Date.now(),
    fetchImpl = globalThis.fetch,
    expectedSnapshotId = null,
    requireV1 = false,
    cacheMode = "default",
    prefetchedResponsePromise = null,
    onAbortPrefetch = null
  } = {}
) {
  const requestSignal = AbortSignal.any([
    AbortSignal.timeout(timeoutMs),
    ...(signal ? [signal] : [])
  ]);
  const abortPrefetch = () => {
    try {
      onAbortPrefetch?.();
    } catch {
      // ignore
    }
  };
  let usedPrefetch = false;
  let response = null;
  if (prefetchedResponsePromise) {
    requestSignal.addEventListener("abort", abortPrefetch, { once: true });
    try {
      response = await raceWithSignal(prefetchedResponsePromise, requestSignal);
      if (response?.__radarFetchError) {
        const netErr = requestError(response.__radarFetchError, requestSignal);
        netErr.cacheMode = response.__radarCacheMode || cacheMode;
        throw netErr;
      }
      if (response) usedPrefetch = true;
    } catch (err) {
      abortPrefetch();
      if (err && typeof err === "object" && typeof err.code === "string") {
        throw err;
      }
      throw requestError(err, requestSignal);
    } finally {
      if (!usedPrefetch) {
        requestSignal.removeEventListener("abort", abortPrefetch);
      }
    }
  }
  if (!response) {
    try {
      response = await fetchImpl(endpoint, {
        cache: cacheMode,
        signal: requestSignal,
        headers: { accept: "application/json" }
      });
    } catch (err) {
      throw requestError(err, requestSignal);
    }
  }
  const responseCacheMode = usedPrefetch ? response?.__radarCacheMode || "only-if-cached" : cacheMode;

  let rawPayload;
  try {
    if (!response.ok) {
      let serverMsg = "";
      try {
        const errJson = response.json();
        errJson.catch(() => {});
        const body = await raceWithSignal(errJson, requestSignal);
        if (body && typeof body.error === "string") serverMsg = body.error;
      } catch {
        // ignore non-json error body or abort during error read
      }
      if (requestSignal.aborted) {
        if (usedPrefetch) abortPrefetch();
        throw requestError(requestSignal.reason, requestSignal);
      }
      throw {
        code: "HTTP",
        status: response.status,
        cacheMode: responseCacheMode,
        message:
          response.status === 503
            ? "上游数据源暂时不可用（HTTP 503）"
            : `库存快照请求返回异常状态（HTTP ${response.status}）`,
        detail: serverMsg || `HTTP ${response.status}`
      };
    }

    try {
      const jsonPromise = response.json();
      jsonPromise.catch(() => {});
      rawPayload = await raceWithSignal(jsonPromise, requestSignal);
    } catch (err) {
      if (requestSignal.aborted) {
        if (usedPrefetch) abortPrefetch();
        throw requestError(err, requestSignal);
      }
      throw {
        code: "PARSE",
        status: response.status,
        cacheMode: responseCacheMode,
        message: "快照响应体不是有效的 JSON 数据",
        detail: "Invalid JSON payload"
      };
    }
  } finally {
    if (usedPrefetch) {
      requestSignal.removeEventListener("abort", abortPrefetch);
    }
  }

  let fullShaped;
  if (requireV1) {
    if (isCompactV2Like(rawPayload)) {
      throw {
        code: "SCHEMA",
        status: response.status,
        cacheMode: responseCacheMode,
        message: "v1 回退快照端点返回了 v2 压缩结构，已拒绝按 v1 协议加载",
        detail: `Expected v1 snapshot, got compact v2 payload (schemaVersion=${rawPayload?.schemaVersion ?? "unknown"})`
      };
    }
    if (!validV1Snapshot(rawPayload)) {
      throw {
        code: "SCHEMA",
        status: response.status,
        cacheMode: responseCacheMode,
        message: "快照数据结构不符合监控契约（版本、时间或记录格式异常）",
        detail: "Malformed v1 snapshot schema"
      };
    }
    fullShaped = rawPayload;
  } else if (rawPayload && rawPayload.schemaVersion === 2) {
    try {
      fullShaped = decodeCompactSnapshot(rawPayload);
    } catch (err) {
      throw {
        code: "SCHEMA",
        status: response.status,
        cacheMode: responseCacheMode,
        message: "新版分片快照结构或字典版本不兼容，请刷新页面升级",
        detail: err instanceof Error ? err.message : "Malformed v2 snapshot"
      };
    }
    if (expectedSnapshotId && fullShaped.v2SnapshotId !== expectedSnapshotId) {
      throw {
        code: "SNAPSHOT_MISMATCH",
        status: response.status,
        cacheMode: responseCacheMode,
        message: "快照批次标识与最新指针不一致，已拒绝加载失配快照",
        detail: `Snapshot ID mismatch: expected ${expectedSnapshotId}, got ${fullShaped.v2SnapshotId}`
      };
    }
  } else if (expectedSnapshotId) {
    throw {
      code: "SNAPSHOT_MISMATCH",
      status: response.status,
      cacheMode: responseCacheMode,
      message: "快照协议版本与指针不一致，已拒绝加载失配快照",
      detail: `Expected v2 snapshot ${expectedSnapshotId}, got schemaVersion ${rawPayload?.schemaVersion ?? "unknown"}`
    };
  } else if (validV1Snapshot(rawPayload)) {
    fullShaped = rawPayload;
  } else {
    throw {
      code: "SCHEMA",
      status: response.status,
      cacheMode: responseCacheMode,
      message: "快照数据结构不符合监控契约（版本、时间或记录格式异常）",
      detail: "Malformed snapshot schema"
    };
  }

  return normalizeSnapshotPayload(fullShaped, { nowMs, signal: requestSignal });
}

async function tryFetchJson(url, { signal, timeoutMs = PULSE_TIMEOUT_MS, fetchImpl = globalThis.fetch }) {
  if (signal?.aborted) throw requestError(signal.reason, signal);
  const reqSignal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  try {
    const res = await fetchImpl(url, {
      cache: "no-cache",
      priority: "high",
      signal: reqSignal,
      headers: { accept: "application/json" }
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = await res.json();
    return { ok: true, status: 200, data };
  } catch (err) {
    if (signal?.aborted) throw requestError(signal.reason, signal);
    return { ok: false, status: null, data: null, error: err };
  }
}

function parsePointerOrThrow(rawPointer) {
  const parsed = parseLatestPointerStrict(rawPointer);
  if (!parsed.success) {
    throw {
      code: "SCHEMA",
      status: 200,
      message: "快照指针协议或字典版本不兼容，请刷新页面升级",
      detail: parsed.detail || "Malformed LatestPointer schema"
    };
  }
  return parsed.data;
}

/**
 * Dual-protocol loader:
 * 1. Polls `/api/v1/pulse` (300B); on 404/5xx/timeout/non-JSON falls back to `data/v2/latest.json`.
 * 2. Strictly validates returned pointer JSON via `LatestPointerSchema` BEFORE trusting `unchanged` or `mode`.
 * 3. Honors rollback `mode: "v1-fallback"` AND defense-in-depth stale pointer probe -> switches to `data/products.json`.
 * 4. Skips downloading `snapshot.json` when validated `snapshotId` is unchanged!
 */
export async function loadRadarSnapshot({
  endpoint = null,
  currentSnapshotId = null,
  signal,
  nowMs = Date.now(),
  doc = globalThis.document,
  locationHref = globalThis.window?.location?.href || "https://vpsld.com/",
  fetchImpl = globalThis.fetch
} = {}) {
  if (endpoint) {
    const res = await fetchSnapshot(endpoint, { signal, nowMs, fetchImpl });
    return {
      unchanged: false,
      mode: res.payload.v2SnapshotId ? "v2" : "v1",
      snapshotId: res.payload.v2SnapshotId || `v1_${res.payload.generatedAt}`,
      stats: null,
      ...res
    };
  }

  const resolve = (rel) => resolveSiteAssetUrl(rel, { doc, locationHref });
  const prefetch =
    !currentSnapshotId && fetchImpl === globalThis.fetch
      ? consumeEarlyPrefetch(resolve("api/v1/pulse").replace(/api\/v1\/pulse$/, ""))
      : null;
  let prefetchPointerConsumed = false;

  function persistLastV2Pointer(activePointer) {
    try {
      const ls = globalThis.window?.localStorage;
      if (!ls) return;
      if (!activePointer) {
        ls.removeItem(LAST_V2_POINTER_STORAGE_KEY);
        return;
      }
      const snapRel =
        activePointer.snapshotPath || `data/snapshots/${activePointer.snapshotId}/snapshot.json`;
      const serialized = JSON.stringify({
        snapshotId: activePointer.snapshotId,
        snapshotPath: snapRel
      });
      const byteLength =
        typeof TextEncoder === "function"
          ? new TextEncoder().encode(serialized).byteLength
          : serialized.length;
      if (byteLength >= 256) {
        ls.removeItem(LAST_V2_POINTER_STORAGE_KEY);
        return;
      }
      ls.setItem(LAST_V2_POINTER_STORAGE_KEY, serialized);
    } catch {
      // ignore storage quota/sandbox errors
    }
  }

  function evictMismatchedStoredPointer(validatedPointer) {
    if (!validatedPointer) return;
    if (validatedPointer.mode !== "v2") {
      persistLastV2Pointer(null);
      return;
    }
    try {
      const ls = globalThis.window?.localStorage;
      if (!ls) return;
      const raw = ls.getItem(LAST_V2_POINTER_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const expectedRel =
        validatedPointer.snapshotPath ||
        `data/snapshots/${validatedPointer.snapshotId}/snapshot.json`;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.snapshotId !== validatedPointer.snapshotId ||
        parsed.snapshotPath !== expectedRel
      ) {
        ls.removeItem(LAST_V2_POINTER_STORAGE_KEY);
      }
    } catch {
      persistLastV2Pointer(null);
    }
  }

  async function readPointer() {
    let ptr = null;
    let stats = null;
    let reached = false;

    let skipPulseRetry = false;
    if (prefetch && !prefetchPointerConsumed) {
      prefetchPointerConsumed = true;
      if (signal?.aborted) {
        try {
          prefetch.abort?.();
        } catch {
          // ignore
        }
        throw requestError(signal.reason, signal);
      }
      const ptrSignal = AbortSignal.any([
        AbortSignal.timeout(PULSE_TIMEOUT_MS * 2 + 500),
        ...(signal ? [signal] : [])
      ]);
      const abortOnPtrCancel = () => {
        try {
          prefetch.abort?.();
        } catch {
          // ignore
        }
      };
      ptrSignal.addEventListener("abort", abortOnPtrCancel, { once: true });
      let pre = null;
      let preSettled = false;
      try {
        pre = await raceWithSignal(prefetch.pointerPromise, ptrSignal);
        preSettled = true;
      } catch (err) {
        abortOnPtrCancel();
        if (signal?.aborted) throw requestError(signal.reason, signal);
        // Inline prefetch already attempted /api/v1/pulse; fall through directly to latest.json
        skipPulseRetry = true;
      } finally {
        ptrSignal.removeEventListener("abort", abortOnPtrCancel);
      }
      if (preSettled) {
        if (pre?.ok) {
          ptr = parsePointerOrThrow(pre.data);
          evictMismatchedStoredPointer(ptr);
          stats =
            pre.pulseReached && isValidVisitStats(pre.data?.stats) ? pre.data.stats : null;
          reached = Boolean(pre.pulseReached);
          return { pointer: ptr, pulseStats: stats, pulseReached: reached };
        }
        return { pointer: null, pulseStats: null, pulseReached: false };
      }
    }

    const pulseRes = skipPulseRetry
      ? { ok: false }
      : await tryFetchJson(resolve("api/v1/pulse"), { signal, fetchImpl });
    if (pulseRes.ok) {
      ptr = parsePointerOrThrow(pulseRes.data);
      evictMismatchedStoredPointer(ptr);
      stats = isValidVisitStats(pulseRes.data?.stats) ? pulseRes.data.stats : null;
      reached = true;
    } else {
      const latestRes = await tryFetchJson(resolve("data/v2/latest.json"), { signal, fetchImpl });
      if (latestRes.ok) {
        ptr = parsePointerOrThrow(latestRes.data);
        evictMismatchedStoredPointer(ptr);
      }
    }
    return { pointer: ptr, pulseStats: stats, pulseReached: reached };
  }

  async function loadValidatedV1(stats = null) {
    persistLastV2Pointer(null);
    try {
      prefetch?.abort?.();
    } catch {
      // ignore
    }
    const v1Data = await fetchSnapshot(resolve("data/products.json"), {
      signal,
      nowMs,
      fetchImpl,
      requireV1: true
    });
    const v1Id = `v1_${v1Data.payload.generatedAt}`;
    if (currentSnapshotId && currentSnapshotId === v1Id) {
      return { unchanged: true, mode: "v1", snapshotId: v1Id, stats };
    }
    return {
      unchanged: false,
      mode: "v1",
      snapshotId: v1Id,
      stats,
      ...v1Data
    };
  }

  const RETRYABLE_V2_CACHE_CODES = new Set(["PARSE", "SCHEMA", "SNAPSHOT_MISMATCH"]);

  async function fetchVerifiedV2(activePointer, activeStats) {
    const snapUrl = resolve(
      activePointer.snapshotPath || `data/snapshots/${activePointer.snapshotId}/snapshot.json`
    );
    let prefetchedResponsePromise = null;
    if (prefetch?.snapshots && Object.hasOwn(prefetch.snapshots, snapUrl)) {
      prefetchedResponsePromise = prefetch.snapshots[snapUrl];
      delete prefetch.snapshots[snapUrl];
    }
    let v2Data;
    try {
      v2Data = await fetchSnapshot(snapUrl, {
        signal,
        nowMs,
        fetchImpl,
        expectedSnapshotId: activePointer.snapshotId,
        prefetchedResponsePromise,
        onAbortPrefetch: prefetchedResponsePromise ? () => prefetch?.abort?.() : null
      });
    } catch (err) {
      if (err?.cacheMode === "reload") {
        persistLastV2Pointer(null);
      }
      if (
        signal?.aborted ||
        err?.code === "ABORTED" ||
        !RETRYABLE_V2_CACHE_CODES.has(err?.code) ||
        err?.cacheMode === "reload"
      ) {
        throw err;
      }
      persistLastV2Pointer(null);
      try {
        prefetch?.abort?.();
      } catch {
        // ignore
      }
      v2Data = await fetchSnapshot(snapUrl, {
        signal,
        nowMs,
        fetchImpl,
        expectedSnapshotId: activePointer.snapshotId,
        cacheMode: "reload"
      });
    }
    if (v2Data.payload.v2SnapshotId !== activePointer.snapshotId) {
      throw {
        code: "SNAPSHOT_MISMATCH",
        status: 200,
        message: "快照批次标识与最新指针不一致，已拒绝加载失配快照",
        detail: `Snapshot ID mismatch: expected ${activePointer.snapshotId}, got ${v2Data.payload.v2SnapshotId}`
      };
    }
    persistLastV2Pointer(activePointer);
    return {
      unchanged: false,
      mode: "v2",
      snapshotId: activePointer.snapshotId,
      stats: activeStats,
      ...v2Data
    };
  }

  // Step 1: Probe /api/v1/pulse -> fallback to data/v2/latest.json, validating strictly via LatestPointerSchema
  const { pointer, pulseStats, pulseReached } = await readPointer();

  // Step 2: Check v1-fallback or missing v2 pointer
  let useV1Fallback = !pointer || pointer.mode === "v1-fallback";

  // Defense-in-depth: if pulse returned 404/error (rolled back to v1 server) AND latest.json is >25m old,
  // check data/products.json directly so already-open v2 tabs recover even if rollback forgot latest.json!
  if (!useV1Fallback && !pulseReached && pointer.mode === "v2") {
    const pointerAgeMs = nowMs - Date.parse(pointer.generatedAt || "");
    if (!Number.isFinite(pointerAgeMs) || pointerAgeMs > 25 * 60_000) {
      try {
        const v1Data = await fetchSnapshot(resolve("data/products.json"), {
          signal,
          nowMs,
          fetchImpl,
          requireV1: true
        });
        if (
          Date.parse(v1Data.payload.generatedAt) >
          (Date.parse(pointer.generatedAt || "") || 0)
        ) {
          persistLastV2Pointer(null);
          try {
            prefetch?.abort?.();
          } catch {
            // ignore
          }
          const v1Id = `v1_${v1Data.payload.generatedAt}`;
          if (currentSnapshotId && currentSnapshotId === v1Id) {
            return { unchanged: true, mode: "v1", snapshotId: v1Id, stats: null };
          }
          return {
            unchanged: false,
            mode: "v1",
            snapshotId: v1Id,
            stats: null,
            ...v1Data
          };
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        // Continue with v2 snapshot if v1 probe failed
      }
    }
  }

  if (useV1Fallback) {
    return loadValidatedV1(pulseStats);
  }

  // Step 3: v2 immutable snapshot load (skip if snapshotId unchanged!)
  if (currentSnapshotId && pointer.snapshotId === currentSnapshotId) {
    return {
      unchanged: true,
      mode: "v2",
      snapshotId: pointer.snapshotId,
      stats: pulseStats
    };
  }

  try {
    return await fetchVerifiedV2(pointer, pulseStats);
  } catch (err) {
    if (signal?.aborted || err?.code === "ABORTED") throw err;
    if (err?.code === "HTTP" && err?.status === 404) {
      // Immutable v2 snapshot returned 404 (race with GC/cutover): re-read pointer once before falling back to v1.
      let retry = null;
      try {
        retry = await readPointer();
      } catch (ptrErr) {
        if (signal?.aborted || ptrErr?.code === "ABORTED") throw ptrErr;
        retry = null;
      }
      const nextPointer = retry?.pointer || null;
      const nextStats = retry?.pulseStats ?? pulseStats;

      if (nextPointer && nextPointer.mode === "v2") {
        if (currentSnapshotId && nextPointer.snapshotId === currentSnapshotId) {
          return {
            unchanged: true,
            mode: "v2",
            snapshotId: nextPointer.snapshotId,
            stats: nextStats
          };
        }
        if (nextPointer.snapshotId !== pointer.snapshotId) {
          try {
            return await fetchVerifiedV2(nextPointer, nextStats);
          } catch (retryErr) {
            if (signal?.aborted || retryErr?.code === "ABORTED") throw retryErr;
            // Recovery still failed (404/mismatch/error) -> fall back to validated v1 below
          }
        }
      }
      return loadValidatedV1(nextStats);
    }
    throw err;
  }
}

/**
 * Fetches per-source audit shard (`raw`, `attempts`, `observations`) on demand when
 * the user opens the Inspector drawer. Throws `code: "AUDIT_EXPIRED"` on HTTP 404
 * and `code: "AUDIT_MISMATCH"` if shard identity does not match the requested snapshot/source.
 */
export async function fetchSourceAudit({
  snapshotId,
  sourceId,
  signal,
  cache = null,
  getActiveSnapshotId = null,
  maxCacheEntries = MAX_AUDIT_CACHE_ENTRIES,
  doc = globalThis.document,
  locationHref = globalThis.window?.location?.href || "https://vpsld.com/",
  fetchImpl = globalThis.fetch
} = {}) {
  if (!snapshotId || !sourceId || snapshotId.startsWith("v1_")) return null;
  if (signal?.aborted) throw requestError(signal.reason, signal);
  const isRequestedSnapshotActive = () =>
    typeof getActiveSnapshotId !== "function" || getActiveSnapshotId() === snapshotId;
  if (!isRequestedSnapshotActive()) return null;

  const cacheKey = `${snapshotId}:${sourceId}`;
  if (cache?.has(cacheKey)) {
    const hit = cache.get(cacheKey);
    if (hit?.snapshotId === snapshotId && hit?.sourceId === sourceId) {
      cache.delete(cacheKey);
      cache.set(cacheKey, hit);
      return hit;
    }
    cache.delete(cacheKey);
  }

  const safeSnap = encodeURIComponent(snapshotId);
  const safeSrc = encodeURIComponent(sourceId);
  const url = resolveSiteAssetUrl(`data/snapshots/${safeSnap}/audit/${safeSrc}.json`, {
    doc,
    locationHref
  });
  const reqSignal = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  let res;
  try {
    res = await fetchImpl(url, {
      cache: "default",
      signal: reqSignal,
      headers: { accept: "application/json" }
    });
  } catch (err) {
    throw requestError(err, reqSignal);
  }
  if (signal?.aborted || reqSignal.aborted) {
    const activeSig = signal?.aborted ? signal : reqSignal;
    throw requestError(activeSig.reason, activeSig);
  }

  if (res.status === 404) {
    throw {
      code: "AUDIT_EXPIRED",
      status: 404,
      message: "当前页面快照证据已归档，正在同步最新批次…"
    };
  }
  if (!res.ok) {
    throw {
      code: "HTTP",
      status: res.status,
      message: `审计证据加载失败（HTTP ${res.status}）`
    };
  }

  let rawJson;
  try {
    rawJson = await res.json();
  } catch (err) {
    if (signal?.aborted || reqSignal.aborted) {
      const activeSig = signal?.aborted ? signal : reqSignal;
      throw requestError(err, activeSig);
    }
    throw {
      code: "PARSE",
      status: res.status,
      message: "审计证据分片不是有效的 JSON 数据",
      detail: "Invalid audit shard JSON"
    };
  }
  if (signal?.aborted || reqSignal.aborted) {
    const activeSig = signal?.aborted ? signal : reqSignal;
    throw requestError(activeSig.reason, activeSig);
  }

  const parsed = parseSourceAuditStrict(rawJson);
  if (parsed.snapshotId !== snapshotId || parsed.sourceId !== sourceId) {
    throw {
      code: "AUDIT_MISMATCH",
      status: res.status,
      message: "审计证据分片与当前快照或数据源标识不一致，已拒绝加载",
      detail: `Audit shard mismatch: expected (${snapshotId}, ${sourceId}), got (${parsed.snapshotId}, ${parsed.sourceId})`
    };
  }

  if (signal?.aborted || reqSignal.aborted) {
    const activeSig = signal?.aborted ? signal : reqSignal;
    throw requestError(activeSig.reason, activeSig);
  }
  if (!isRequestedSnapshotActive()) {
    return null;
  }

  if (cache) {
    const limit =
      Number.isInteger(maxCacheEntries) && maxCacheEntries > 0
        ? maxCacheEntries
        : MAX_AUDIT_CACHE_ENTRIES;
    while (cache.size >= limit) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
    cache.set(cacheKey, parsed);
  }
  return parsed;
}
