import { computed, reactive, ref, shallowRef, watch } from "vue";
import {
  DEFAULT_FILTERS,
  DEFAULT_PROVIDER_FILTERS,
  DEFAULT_RADAR_FILTERS,
  MAX_COMPARE,
  PAGE_STEP,
  PRESETS,
  VALID_VIEWS,
  applyTheme,
  fxExpiresAtMs,
  fxFreshness,
  loadSaved,
  loadTheme,
  matchesFilters,
  monitorFreshness,
  normalizeCommunityConfig,
  parseUrlState,
  rankProvidersByPopularity,
  saveSaved,
  searchTerms,
  serializeUrlState,
  sortProducts
} from "@resnode-radar/contracts";
import {
  FOCUS_RETRY_COOLDOWN_MS,
  REFRESH_INTERVAL_MS,
  RETRY_BACKOFF_MS,
  fetchSourceAudit,
  loadRadarSnapshot,
  normalizeSnapshotPayloadSync
} from "../services/snapshot-client.js";
import {
  fetchVisitStats,
  hasRecordedSessionVisit,
  loadSessionVisitStats,
  markSessionVisitRecorded,
  saveSessionVisitStats,
  visitStatsDay
} from "../services/visits-client.js";
import { safeGetStorage } from "../utils/safe-storage.js";

const criteriaKeys = Object.keys(DEFAULT_FILTERS).filter((key) => key !== "sort");
const emptySavedKeys = new Set();

export function createRadarStore(options = {}) {
  const win = options.window ?? globalThis.window;
  const doc = options.document ?? globalThis.document;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const endpoint = options.endpoint ?? null;
  const statsEndpoint = options.statsEndpoint === undefined ? null : options.statsEndpoint;
  const statsEnabled = options.enableVisitStats !== false && statsEndpoint !== "";
  const initialHref = options.initialUrl ?? win?.location?.href ?? "https://vpsld.com/";
  const safeLocalStorage = () => safeGetStorage("localStorage", win);
  const safeSessionStorage = () => safeGetStorage("sessionStorage", win);

  const fromUrl = parseUrlState(initialHref);
  const nowMs = ref(options.initialNowMs ?? Date.now());
  const nowMsWallAnchor = ref(Date.now());
  const initialLocalStorage = safeLocalStorage();
  const initialSessionStorage = safeSessionStorage();

  const state = reactive({
    loadState: "loading", // "loading" | "ready" | "error"
    refreshing: false,
    errorDetail: null,
    nextRetryAt: null,
    retryCount: 0,
    auditNotice: null,
    protocolMode: "v2", // "v2" | "v1"
    snapshotId: null,
    lastFetchAt: null,
    visitStats: loadSessionVisitStats(initialSessionStorage, nowMs.value),

    view: fromUrl.view,
    layout: fromUrl.layout,
    filters: { ...fromUrl.filters },
    radar: { ...fromUrl.radar },
    providersFilter: { ...fromUrl.providersFilter },
    pageLimit: PAGE_STEP,

    savedKeys: loadSaved(initialLocalStorage),
    compareKeys: [...fromUrl.compareKeys],
    compareOpen: fromUrl.compareOpen,
    compareDiffOnly: false,
    inspectId: fromUrl.inspectId,
    inspectSource: fromUrl.inspectId ? "url" : "user",
    inspectActionSeq: 0,
    savedDrawerOpen: false,
    mobileRailOpen: false,
    shopsExpanded: false,
    shopQuery: "",
    shopTab: "all",
    providersSort: fromUrl.providersSort,
    guideRouteTab: "all",
    guideChecked: new Set(),
    specsExpanded: false,
    eventMotionPaused: false,
    paletteOpen: false,
    paletteQuery: "",
    communityModalOpen: false,
    communityConfig: normalizeCommunityConfig(),
    communityConfigLoaded: false,
    communityConfigLoading: false,
    partnerModalOpen: false,
    partnerInitialTab: "inclusion",
    theme: applyTheme(loadTheme(initialLocalStorage), initialLocalStorage, doc),
    toastMessage: "",
    toastType: "success",
    toastSeq: 0
  });

  // Keep large arrays in shallowRef so Vue never deep-proxies 3,700+ records unnecessarily!
  const rawPayload = shallowRef(null);
  const allRecords = shallowRef([]);
  const plans = shallowRef([]);
  const diagnostics = shallowRef([]);
  const events = shallowRef([]);
  const eventIndex = shallowRef({ byProduct: new Map(), byProvider: new Map() });

  // Per-source lazy-loaded audit cache (`${snapshotId}:${sourceId}` -> SourceAudit)
  const auditCache = new Map();
  const activeAudit = shallowRef(null);
  const auditLoading = ref(false);

  const retryBackoffMs =
    Array.isArray(options.retryBackoffMs) && options.retryBackoffMs.length
      ? options.retryBackoffMs
      : RETRY_BACKOFF_MS;

  let disposed = false;
  let lifecycleStarted = false;
  let refreshAbort = null;
  let pendingRefreshPromise = null;
  let auditAbort = null;
  let statsAbort = null;
  let pendingStatsPromise = null;
  let pendingStatsRecord = false;
  let recordedVisitDay = null;
  let pollTimer = null;
  let clockTimer = null;
  let retryTimer = null;
  let fxBoundaryTimer = null;
  let toastTimer = null;
  let lastAttemptAt = 0;
  let lastFxExpiredState = null;
  let lastAuditExpiredSnapId = null;

  function isRetryableError(err) {
    return Boolean(err && err.code !== "ABORTED" && err.code !== "SCHEMA");
  }

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    state.nextRetryAt = null;
  }

  function scheduleAutoRetry() {
    clearRetryTimer();
    if (disposed || !lifecycleStarted) return;
    const delayMs = retryBackoffMs[Math.min(state.retryCount, retryBackoffMs.length - 1)];
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    state.retryCount += 1;
    state.nextRetryAt = Date.now() + delayMs;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      state.nextRetryAt = null;
      if (disposed) return;
      if (doc?.visibilityState === "hidden") return;
      void refreshSnapshot();
    }, delayMs);
  }

  function hasPendingRetryBackoff(now = Date.now()) {
    return (
      isRetryableError(state.errorDetail) &&
      Number.isFinite(state.nextRetryAt) &&
      now < state.nextRetryAt
    );
  }

  function shouldAutoRefreshNow(
    now = Date.now(),
    { allowErrorRetry = true, minGapMs = 0, staleThresholdMs = REFRESH_INTERVAL_MS } = {}
  ) {
    if (pendingRefreshPromise) return false;
    if (state.errorDetail) {
      if (!isRetryableError(state.errorDetail)) return false;
      if (allowErrorRetry) {
        return !lastAttemptAt || now - lastAttemptAt >= minGapMs;
      }
      if (Number.isFinite(state.nextRetryAt)) {
        return now >= state.nextRetryAt;
      }
      return !lastAttemptAt || now - lastAttemptAt >= staleThresholdMs;
    }
    if (state.lastFetchAt && now - state.lastFetchAt >= staleThresholdMs) {
      return !lastAttemptAt || now - lastAttemptAt >= minGapMs;
    }
    return false;
  }

  function syncUrl(replace = true) {
    if (!win?.history) return;
    try {
      const nextHref = serializeUrlState(state, win.location?.href || initialHref);
      if (replace) win.history.replaceState?.(null, "", nextHref);
      else if (typeof win.history.pushState === "function") win.history.pushState(null, "", nextHref);
      else win.history.replaceState?.(null, "", nextHref);
    } catch {
      // ignore history errors in sandboxed/test envs
    }
  }

  function showToast(msg, durationMs = 2400, type = "success") {
    if (disposed) return;
    state.toastMessage = msg;
    state.toastType = type;
    state.toastSeq += 1;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (!disposed) {
        state.toastMessage = "";
        state.toastType = "success";
      }
    }, durationMs);
  }

  function reconcileCompareOpen(planList = plans.value, { sync = true } = {}) {
    if (!state.compareOpen) return;
    const validKeySet = new Set(planList.map((p) => p._key));
    const matchedCount = state.compareKeys.filter((k) => validKeySet.has(k)).length;
    if (matchedCount > 0) return;
    state.compareOpen = false;
    if (sync) syncUrl(true);
  }

  function scheduleFxBoundaryTimer() {
    if (fxBoundaryTimer) {
      clearTimeout(fxBoundaryTimer);
      fxBoundaryTimer = null;
    }
    const payload = rawPayload.value;
    if (!payload?.exchangeRates) return;
    const expiresAt = fxExpiresAtMs(payload.exchangeRates);
    if (!Number.isFinite(expiresAt)) return;
    const remaining = expiresAt - nowMs.value + 50;
    if (remaining > 0 && remaining < 8 * 86_400_000) {
      fxBoundaryTimer = setTimeout(() => {
        if (!disposed) tickClock(Date.now());
      }, remaining);
    }
  }

  function tickClock(nextNow = Date.now()) {
    if (disposed) return;
    const changed = nextNow !== nowMs.value;
    nowMs.value = nextNow;
    if (changed) {
      nowMsWallAnchor.value = Date.now();
    }
    const payload = rawPayload.value;
    if (!payload) return;
    const fx = fxFreshness(payload.exchangeRates, nextNow);
    // If FX crossed the 7-day boundary while snapshotId stayed unchanged, re-normalize immediately!
    if (lastFxExpiredState !== null && fx.expired !== lastFxExpiredState) {
      lastFxExpiredState = fx.expired;
      const renorm = normalizeSnapshotPayloadSync(payload, nextNow);
      allRecords.value = renorm.allRecords;
      plans.value = renorm.plans;
      diagnostics.value = renorm.diagnostics;
      events.value = renorm.events;
      eventIndex.value = renorm.eventIndex;
    }
  }

  function refreshSnapshot({ force = false } = {}) {
    if (disposed) return Promise.resolve();
    if (!force && pendingRefreshPromise) return pendingRefreshPromise;

    refreshAbort?.abort();
    clearRetryTimer();
    lastAttemptAt = Date.now();
    const ctrl = new AbortController();
    refreshAbort = ctrl;

    const hadSnapshot = state.loadState === "ready" && Boolean(rawPayload.value);
    if (hadSnapshot) state.refreshing = true;
    else state.loadState = "loading";

    const run = (async () => {
      try {
        const requestNowMs = nowMs.value;
        const result = await loadRadarSnapshot({
          endpoint,
          currentSnapshotId: force ? null : state.snapshotId,
          signal: ctrl.signal,
          nowMs: requestNowMs,
          doc,
          locationHref: win?.location?.href || initialHref,
          fetchImpl
        });
        if (disposed || ctrl.signal.aborted) return;

        state.lastFetchAt = Date.now();
        state.errorDetail = null;
        state.retryCount = 0;
        clearRetryTimer();
        state.protocolMode = result.mode;

        if (result.stats) {
          state.visitStats = result.stats;
          saveSessionVisitStats(result.stats, safeSessionStorage());
        }

        if (!result.unchanged) {
          const prevSnapshotId = state.snapshotId;
          const commitNowMs = nowMs.value;
          const fxAtRequest = fxFreshness(result.payload.exchangeRates, requestNowMs);
          const fxAtCommit = fxFreshness(result.payload.exchangeRates, commitNowMs);
          const crossedFxBoundary =
            commitNowMs !== requestNowMs &&
            (fxAtCommit.expired !== fxAtRequest.expired || fxAtCommit.valid !== fxAtRequest.valid);
          const committed = crossedFxBoundary
            ? normalizeSnapshotPayloadSync(result.payload, commitNowMs)
            : result;

          if (prevSnapshotId !== result.snapshotId) {
            abortAndClearAudit();
            auditCache.clear();
          }

          state.snapshotId = result.snapshotId;
          rawPayload.value = result.payload;
          allRecords.value = committed.allRecords;
          plans.value = committed.plans;
          diagnostics.value = committed.diagnostics;
          events.value = committed.events;
          eventIndex.value = committed.eventIndex;
          lastFxExpiredState = fxAtCommit.expired;
          scheduleFxBoundaryTimer();

          // Close CompareModal & sync URL if 0 selected compareKeys match the loaded snapshot, while keeping keys for dock/recovery
          reconcileCompareOpen(committed.plans, { sync: true });
        } else {
          tickClock(nowMs.value);
        }
        state.loadState = "ready";
        state.refreshing = false;

        if (state.inspectId) {
          void loadInspectorAuditForCurrentPlan();
        }
      } catch (err) {
        if (disposed || ctrl.signal.aborted || err?.code === "ABORTED") return;
        state.refreshing = false;
        state.errorDetail = err;
        // Retain last valid snapshot on background refresh failure; only enter error empty-state on initial load failure!
        if (!hadSnapshot) {
          state.loadState = "error";
        }
        if (lifecycleStarted && isRetryableError(err)) {
          scheduleAutoRetry();
        } else {
          clearRetryTimer();
        }
      } finally {
        if (pendingRefreshPromise === run) {
          pendingRefreshPromise = null;
        }
        if (refreshAbort === ctrl) {
          refreshAbort = null;
        }
      }
    })();

    pendingRefreshPromise = run;
    return run;
  }

  function abortAndClearAudit() {
    auditAbort?.abort();
    auditAbort = null;
    auditLoading.value = false;
    activeAudit.value = null;
    state.auditNotice = null;
  }

  async function loadInspectorAuditForCurrentPlan() {
    abortAndClearAudit();

    if (!state.inspectId || state.loadState !== "ready") return;
    const targetInspectId = state.inspectId;
    const plan = allRecords.value.find((r) => r.id === targetInspectId);
    if (!plan) return;

    // If v1 payload already embeds full raw.attempts, no shard fetch needed
    if (state.protocolMode === "v1" || !state.snapshotId || state.snapshotId.startsWith("v1_")) {
      activeAudit.value = {
        raw: plan.raw ?? null,
        observations: []
      };
      return;
    }

    const targetSnapId = state.snapshotId;
    const ctrl = new AbortController();
    auditAbort = ctrl;
    auditLoading.value = true;
    try {
      const shard = await fetchSourceAudit({
        snapshotId: targetSnapId,
        sourceId: plan.sourceId,
        signal: ctrl.signal,
        cache: auditCache,
        getActiveSnapshotId: () => state.snapshotId,
        doc,
        locationHref: win?.location?.href || initialHref,
        fetchImpl
      });
      if (
        disposed ||
        ctrl.signal.aborted ||
        auditAbort !== ctrl ||
        state.snapshotId !== targetSnapId ||
        state.inspectId !== targetInspectId
      ) {
        return;
      }
      const entry =
        shard?.records && Object.hasOwn(shard.records, plan.id)
          ? shard.records[plan.id]
          : null;
      activeAudit.value = entry
        ? { raw: entry.raw ?? plan.raw ?? null, observations: entry.observations ?? [] }
        : { raw: plan.raw ?? null, observations: [] };
    } catch (err) {
      if (
        disposed ||
        ctrl.signal.aborted ||
        auditAbort !== ctrl ||
        err?.code === "ABORTED" ||
        state.snapshotId !== targetSnapId ||
        state.inspectId !== targetInspectId
      ) {
        return;
      }
      if (err?.code === "AUDIT_EXPIRED" && lastAuditExpiredSnapId !== targetSnapId) {
        // Coordinated full refresh (at most once per snapshotId): never graft new audit onto old row or loop infinitely!
        lastAuditExpiredSnapId = targetSnapId;
        state.auditNotice = err.message;
        await refreshSnapshot({ force: true });
        return;
      }
      state.auditNotice = err?.message || "审计报文加载失败，当前展示主快照摘要";
    } finally {
      if (auditAbort === ctrl) {
        auditAbort = null;
        auditLoading.value = false;
      }
    }
  }

  function isVisitRecordedToday(ts = nowMs.value) {
    const today = visitStatsDay(ts);
    return recordedVisitDay === today || hasRecordedSessionVisit(safeSessionStorage(), ts);
  }

  function refreshVisitStats(record = false) {
    if (disposed || !statsEnabled) return Promise.resolve(null);
    if (pendingStatsPromise && (!record || pendingStatsRecord)) {
      return pendingStatsPromise;
    }
    statsAbort?.abort();
    const ctrl = new AbortController();
    statsAbort = ctrl;
    pendingStatsRecord = Boolean(record);
    const run = fetchVisitStats(statsEndpoint, {
      record,
      signal: ctrl.signal,
      doc,
      locationHref: win?.location?.href || initialHref,
      fetchImpl
    })
      .then((stats) => {
        if (!disposed && !ctrl.signal.aborted && stats) {
          state.visitStats = stats;
          saveSessionVisitStats(stats, safeSessionStorage());
          if (record) {
            recordedVisitDay = stats.day;
            markSessionVisitRecorded(safeSessionStorage(), stats.day);
          }
        }
        return stats;
      })
      .finally(() => {
        if (statsAbort === ctrl) {
          statsAbort = null;
          pendingStatsPromise = null;
          pendingStatsRecord = false;
        }
      });
    pendingStatsPromise = run;
    return run;
  }

  async function syncVisitCounterOnce() {
    if (!statsEnabled) return null;
    const shouldRecordHit = !isVisitRecordedToday(nowMs.value);
    return refreshVisitStats(shouldRecordHit);
  }

  const isStale = computed(() => {
    const payload = rawPayload.value;
    if (!payload?.generatedAt) return false;
    return Boolean(monitorFreshness(payload.generatedAt, nowMs.value).stale);
  });

  // Share one seven-day window across the header, ticker and event tape.
  const recentEvents = computed(() => {
    const now = nowMs.value;
    const cutoff = now - 7 * 86400_000;
    return events.value.filter((event) => {
      const at = Date.parse(event.at);
      return at >= cutoff && at <= now;
    });
  });

  // Read each reactive criterion once. Sorting and unrelated bookmarks do not invalidate matches.
  const terminalCriteria = computed(() =>
    Object.fromEntries(criteriaKeys.map((key) => [key, state.filters[key]]))
  );
  const matchingPlans = computed(() => {
    const filters = terminalCriteria.value;
    const saved = filters.savedOnly ? state.savedKeys : emptySavedKeys;
    const terms = searchTerms(filters.q);
    return plans.value.filter((p) => matchesFilters(p, filters, saved, terms));
  });
  const filteredTerminalPlans = computed(() => sortProducts(matchingPlans.value, state.filters.sort));
  const catalogShops = computed(() => rankProvidersByPopularity(plans.value));

  const plansByKey = computed(() => new Map(plans.value.map((p) => [p._key, p])));
  const comparedPlans = computed(() => state.compareKeys.map((k) => plansByKey.value.get(k)).filter(Boolean));

  function navigate() {
    syncUrl(false);
    if (win?.scrollY > 0) win.scrollTo?.({ top: 0, behavior: "instant" });
  }

  // Called during view setup so the watcher is disposed with the view.
  function useResultPage(matches, filters) {
    const paging = computed(() => {
      const total = matches.value.length;
      const pages = Math.max(1, Math.ceil(total / PAGE_STEP));
      const page = Math.min(filters.value.page, pages);
      const offset = (page - 1) * PAGE_STEP;
      return { total, pages, page, offset, end: Math.min(offset + PAGE_STEP, total) };
    });
    const visible = computed(() => matches.value.slice(paging.value.offset, paging.value.end));

    // A refresh or shared link can point beyond the last remaining page.
    watch([paging, () => state.loadState], ([{ page }, status]) => {
      if (status === "ready" && filters.value.page !== page) {
        filters.value.page = page;
        syncUrl();
      }
    }, { immediate: true });

    function goToPage(page) {
      if (page === filters.value.page || page < 1 || page > paging.value.pages) return;
      filters.value.page = page;
      navigate();
    }
    return { paging, visible, goToPage };
  }

  // Action mutations
  function setView(view) {
    if (!VALID_VIEWS.includes(view)) return;
    state.view = view;
    if (view !== "terminal") {
      state.mobileRailOpen = false;
    }
    navigate();
  }

  function setLayout(layout) {
    if (layout !== "table" && layout !== "grid") return;
    state.layout = layout;
    syncUrl(true);
  }

  function updateFilters(patch, { resetPage = true } = {}) {
    Object.assign(state.filters, patch);
    if (resetPage) state.pageLimit = PAGE_STEP;
    syncUrl(true);
  }

  function resetFilters() {
    Object.assign(state.filters, { ...DEFAULT_FILTERS });
    state.pageLimit = PAGE_STEP;
    syncUrl(true);
  }

  function patchRadar(patch) {
    Object.assign(state.radar, patch, { page: 1 });
    syncUrl(true);
  }

  function resetRadar() {
    Object.assign(state.radar, { ...DEFAULT_RADAR_FILTERS });
    syncUrl(true);
  }

  function patchProviders(patch) {
    Object.assign(state.providersFilter, patch, { page: 1 });
    syncUrl(true);
  }

  function resetProviders() {
    Object.assign(state.providersFilter, { ...DEFAULT_PROVIDER_FILTERS });
    state.providersSort = "recommended";
    syncUrl(true);
  }

  function applyPreset(presetKey) {
    const preset = PRESETS[presetKey];
    if (!preset) return;
    state.view = "terminal";
    Object.assign(state.filters, { ...preset });
    state.pageLimit = PAGE_STEP;
    state.mobileRailOpen = false;
    state.paletteOpen = false;
    navigate();
  }

  function toggleDealFilter(dealKey) {
    const next = !dealKey || dealKey === "all" || state.filters.deal === dealKey ? "all" : dealKey;
    state.view = "terminal";
    updateFilters({ deal: next });
  }

  function filterByProviderTag(tagKey) {
    state.view = "providers";
    state.mobileRailOpen = false;
    state.providersFilter.page = 1;
    state.providersFilter.tag = state.providersFilter.tag === tagKey ? "all" : tagKey;
    navigate();
  }

  function drillProvider(providerId, status = "all") {
    state.view = "terminal";
    state.inspectId = null;
    abortAndClearAudit();
    Object.assign(state.filters, {
      ...DEFAULT_FILTERS,
      provider: providerId,
      status
    });
    state.pageLimit = PAGE_STEP;
    navigate();
  }

  function toggleSave(key) {
    if (!key) return false;
    const next = new Set(state.savedKeys);
    const added = !next.has(key);
    if (added) next.add(key);
    else next.delete(key);
    state.savedKeys = next;
    saveSaved(next, safeLocalStorage());
    showToast(added ? "已加入本地收藏夹" : "已从本地收藏夹移除");
    return added;
  }

  function clearSaved() {
    state.savedKeys = new Set();
    saveSaved(state.savedKeys, safeLocalStorage());
    if (state.filters.savedOnly) state.filters.savedOnly = false;
    showToast("已清空本地收藏夹");
    syncUrl(true);
  }

  function toggleCompare(key) {
    if (!key) return { changed: false, reason: "empty" };
    const idx = state.compareKeys.indexOf(key);
    if (idx >= 0) {
      state.compareKeys.splice(idx, 1);
      if (
        state.compareOpen &&
        (state.compareKeys.length === 0 ||
          (state.loadState === "ready" && comparedPlans.value.length === 0))
      ) {
        state.compareOpen = false;
      }
      syncUrl(true);
      return { changed: true, added: false };
    }
    if (state.compareKeys.length >= MAX_COMPARE) {
      showToast(`横向对比最多同时选择 ${MAX_COMPARE} 款套餐`, 2400, "warning");
      return { changed: false, reason: "limit" };
    }
    state.compareKeys.push(key);
    syncUrl(true);
    return { changed: true, added: true };
  }

  function clearCompare() {
    state.compareKeys = [];
    state.compareOpen = false;
    syncUrl(true);
  }

  function setCompareOpen(open) {
    if (!open) {
      state.compareOpen = false;
    } else if (!rawPayload.value && state.loadState !== "ready") {
      state.compareOpen = state.compareKeys.length > 0;
    } else {
      state.compareOpen = comparedPlans.value.length > 0;
    }
    syncUrl(true);
  }

  function toggleCompareDiffOnly() {
    state.compareDiffOnly = !state.compareDiffOnly;
  }

  function openInspector(productId) {
    state.inspectId = productId || null;
    state.inspectSource = "user";
    if (productId) {
      state.inspectActionSeq += 1;
    }
    syncUrl(true);
    if (productId) {
      void loadInspectorAuditForCurrentPlan();
    } else {
      abortAndClearAudit();
    }
  }

  function setSavedDrawerOpen(open) {
    state.savedDrawerOpen = Boolean(open);
  }

  function setMobileRailOpen(open) {
    state.mobileRailOpen = Boolean(open) && state.view === "terminal";
  }

  function setPaletteOpen(open, query = null) {
    state.paletteOpen = Boolean(open);
    if (query !== null) state.paletteQuery = query;
  }

  function setPaletteQuery(query) {
    state.paletteQuery = String(query ?? "");
  }

  function resolveFetch() {
    return options.fetchImpl ?? globalThis.fetch;
  }

  async function loadCommunityConfig() {
    if (disposed || state.communityConfigLoaded || state.communityConfigLoading) {
      return state.communityConfig;
    }
    const fn = resolveFetch();
    if (typeof fn !== "function") {
      return state.communityConfig;
    }
    state.communityConfigLoading = true;
    try {
      const res = await fn("./data/community/config.json", {
        cache: "no-cache",
        headers: { accept: "application/json" }
      });
      if (disposed || !res) return state.communityConfig;
      if (res.status === 404) {
        // Definitive 404: static deployment has no runtime override config
        state.communityConfigLoaded = true;
      } else if (res.ok) {
        try {
          const json = await res.json();
          if (!disposed && json && typeof json === "object" && !Array.isArray(json)) {
            state.communityConfig = normalizeCommunityConfig(json);
            state.communityConfigLoaded = true;
          }
        } catch {
          // Malformed/non-JSON body: leave retryable on next modal open
        }
      }
      // Transient 5xx / 429 / network failures intentionally leave communityConfigLoaded = false for retry
    } catch {
      // Transient network error: leave retryable on next modal open
    } finally {
      state.communityConfigLoading = false;
    }
    return state.communityConfig;
  }

  function setCommunityModalOpen(open) {
    const nextOpen = Boolean(open);
    state.communityModalOpen = nextOpen;
    if (nextOpen && !state.communityConfigLoaded) {
      void loadCommunityConfig();
    }
  }

  function setPartnerModalOpen(open, tab = "inclusion") {
    const nextOpen = Boolean(open);
    state.partnerInitialTab = tab === "sponsor" ? "sponsor" : "inclusion";
    state.partnerModalOpen = nextOpen;
    if (nextOpen && !state.communityConfigLoaded) {
      void loadCommunityConfig();
    }
  }

  async function copyTextWithToast(text, label = "内容") {
    const val = String(text ?? "").trim();
    if (!val) return false;
    let copied = false;
    try {
      if (win?.navigator?.clipboard?.writeText) {
        await win.navigator.clipboard.writeText(val);
        copied = true;
      } else if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(val);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied && doc?.createElement) {
      let ta = null;
      try {
        ta = doc.createElement("textarea");
        ta.value = val;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        ta.style.top = "0";
        doc.body?.appendChild?.(ta);
        ta.select?.();
        copied = doc.execCommand?.("copy") === true;
      } catch {
        copied = false;
      } finally {
        ta?.remove?.();
      }
    }
    if (!copied) {
      showToast("复制失败，请手动选中复制", 2600, "warning");
      return false;
    }
    showToast(`已复制${label}：${val}`);
    return true;
  }

  function copyPromoCode(code, providerName = "") {
    const cleanProvider = String(providerName ?? "").trim();
    return copyTextWithToast(code, cleanProvider ? `${cleanProvider} 优惠码` : "优惠码");
  }

  function fetchRequest(url, init = {}) {
    const fn = resolveFetch();
    if (typeof fn !== "function") {
      return Promise.reject(new Error("Fetch unavailable"));
    }
    return fn(url, init);
  }

  function toggleShopsExpanded() {
    state.shopsExpanded = !state.shopsExpanded;
  }

  function setShopQuery(query) {
    state.shopQuery = String(query ?? "");
  }

  function setShopTab(tab) {
    state.shopTab = tab || "all";
  }

  function toggleSpecsExpanded() {
    state.specsExpanded = !state.specsExpanded;
  }

  function setProvidersSort(sort) {
    state.providersSort = sort || "recommended";
    state.providersFilter.page = 1;
    syncUrl(true);
  }

  function setGuideRouteTab(tab) {
    state.guideRouteTab = tab || "all";
  }

  function toggleGuideCheck(checkId) {
    if (!checkId) return;
    const next = new Set(state.guideChecked);
    if (next.has(checkId)) next.delete(checkId);
    else next.add(checkId);
    state.guideChecked = next;
  }

  function setVisitStats(stats) {
    if (stats) {
      state.visitStats = stats;
      saveSessionVisitStats(stats, safeSessionStorage());
    }
  }

  function toggleTheme() {
    const localStore = safeLocalStorage();
    state.theme = applyTheme(state.theme === "dark" ? "light" : "dark", localStore, doc);
  }

  function shareUrl() {
    const href = serializeUrlState(state, win?.location?.href || initialHref);
    syncUrl(true);
    return href;
  }

  async function copyShareUrl() {
    const href = shareUrl();
    try {
      if (win?.navigator?.clipboard?.writeText) {
        await win.navigator.clipboard.writeText(href);
        showToast("已复制带完整状态的分享链接");
      } else if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(href);
        showToast("已复制带完整状态的分享链接");
      } else {
        showToast("链接已同步到浏览器地址栏");
      }
    } catch {
      showToast("链接已同步到浏览器地址栏");
    }
    return href;
  }

  // Browser lifecycle listeners
  const onPopState = () => {
    const parsed = parseUrlState(win?.location?.href || initialHref);
    state.view = parsed.view;
    if (parsed.view !== "terminal") {
      state.mobileRailOpen = false;
    }
    state.layout = parsed.layout;
    Object.assign(state.filters, parsed.filters);
    Object.assign(state.radar, parsed.radar);
    Object.assign(state.providersFilter, parsed.providersFilter);
    state.providersSort = parsed.providersSort;
    state.compareKeys = [...parsed.compareKeys];
    state.compareOpen = parsed.compareOpen;
    state.inspectId = parsed.inspectId;
    state.inspectSource = "url";
    if (rawPayload.value && state.loadState === "ready") {
      reconcileCompareOpen(plans.value, { sync: true });
    }
    if (state.inspectId) void loadInspectorAuditForCurrentPlan();
    else abortAndClearAudit();
  };

  const onVisibilityChange = () => {
    if (disposed || doc?.visibilityState !== "visible") return;
    const now = Date.now();
    tickClock(now);
    if (shouldAutoRefreshNow(now, { allowErrorRetry: true, minGapMs: 0 })) {
      void refreshSnapshot();
    }
  };

  const onOnline = () => {
    if (disposed || doc?.visibilityState === "hidden") return;
    const now = Date.now();
    tickClock(now);
    if (shouldAutoRefreshNow(now, { allowErrorRetry: true, minGapMs: 0 })) {
      void refreshSnapshot();
    }
  };

  const onFocus = () => {
    if (disposed || doc?.visibilityState === "hidden") return;
    const now = Date.now();
    tickClock(now);
    if (
      shouldAutoRefreshNow(now, {
        allowErrorRetry: true,
        minGapMs: FOCUS_RETRY_COOLDOWN_MS
      })
    ) {
      void refreshSnapshot();
    }
  };

  const onPageShow = (event) => {
    if (disposed || !event?.persisted || doc?.visibilityState === "hidden") return;
    const now = Date.now();
    tickClock(now);
    if (shouldAutoRefreshNow(now, { allowErrorRetry: true, minGapMs: 0 })) {
      void refreshSnapshot();
    }
  };

  function startLifecycle() {
    lifecycleStarted = true;
    win?.addEventListener?.("popstate", onPopState);
    win?.addEventListener?.("online", onOnline);
    win?.addEventListener?.("focus", onFocus);
    win?.addEventListener?.("pageshow", onPageShow);
    doc?.addEventListener?.("visibilitychange", onVisibilityChange);

    clockTimer = setInterval(() => {
      const now = Date.now();
      tickClock(now);
      if (
        (!doc || doc.visibilityState !== "hidden") &&
        shouldAutoRefreshNow(now, {
          allowErrorRetry: false,
          minGapMs: FOCUS_RETRY_COOLDOWN_MS,
          staleThresholdMs: REFRESH_INTERVAL_MS + FOCUS_RETRY_COOLDOWN_MS
        })
      ) {
        void refreshSnapshot();
      }
    }, 30_000);

    pollTimer = setInterval(() => {
      if (!doc || doc.visibilityState !== "hidden") {
        const now = Date.now();
        if (
          !pendingRefreshPromise &&
          !hasPendingRetryBackoff(now) &&
          (!lastAttemptAt || now - lastAttemptAt >= FOCUS_RETRY_COOLDOWN_MS)
        ) {
          void refreshSnapshot();
        }
        if (statsEnabled) void syncVisitCounterOnce();
      }
    }, REFRESH_INTERVAL_MS);

    void refreshSnapshot().finally(() => {
      if (!disposed && statsEnabled) {
        void syncVisitCounterOnce();
      }
    });
  }

  function dispose() {
    disposed = true;
    lifecycleStarted = false;
    refreshAbort?.abort();
    auditAbort?.abort();
    statsAbort?.abort();
    auditCache.clear();
    clearRetryTimer();
    if (pollTimer) clearInterval(pollTimer);
    if (clockTimer) clearInterval(clockTimer);
    if (fxBoundaryTimer) clearTimeout(fxBoundaryTimer);
    if (toastTimer) clearTimeout(toastTimer);
    win?.removeEventListener?.("popstate", onPopState);
    win?.removeEventListener?.("online", onOnline);
    win?.removeEventListener?.("focus", onFocus);
    win?.removeEventListener?.("pageshow", onPageShow);
    doc?.removeEventListener?.("visibilitychange", onVisibilityChange);
  }

  // Provide backward-compatible helper view for programmatic callers/tests
  function getState() {
    return {
      ...state,
      payload: rawPayload.value,
      allRecords: allRecords.value,
      plans: plans.value,
      diagnostics: diagnostics.value,
      events: events.value,
      eventIndex: eventIndex.value
    };
  }

  return {
    state,
    nowMs,
    nowMsWallAnchor,
    rawPayload,
    allRecords,
    plans,
    diagnostics,
    events,
    recentEvents,
    eventIndex,
    activeAudit,
    auditLoading,
    isStale,
    catalogShops,
    terminalCriteria,
    filteredTerminalPlans,
    comparedPlans,
    tickClock,
    refreshSnapshot,
    refreshVisitStats,
    syncVisitCounterOnce,
    loadInspectorAuditForCurrentPlan,
    setView,
    useResultPage,
    setLayout,
    updateFilters,
    patchFilters: updateFilters,
    resetFilters,
    patchRadar,
    resetRadar,
    patchProviders,
    resetProviders,
    applyPreset,
    toggleDealFilter,
    filterByProviderTag,
    drillProvider,
    toggleSave,
    toggleSaved: toggleSave,
    clearSaved,
    toggleCompare,
    clearCompare,
    setCompareOpen,
    toggleCompareDiffOnly,
    openInspector,
    setInspectId: openInspector,
    setSavedDrawerOpen,
    setMobileRailOpen,
    setPaletteOpen,
    setPaletteQuery,
    loadCommunityConfig,
    setCommunityModalOpen,
    setPartnerModalOpen,
    copyTextWithToast,
    copyPromoCode,
    fetchRequest,
    toggleShopsExpanded,
    setShopQuery,
    setShopTab,
    toggleSpecsExpanded,
    setProvidersSort,
    setGuideRouteTab,
    toggleGuideCheck,
    setVisitStats,
    toggleTheme,
    shareUrl,
    copyShareUrl,
    showToast,
    syncUrl,
    startLifecycle,
    dispose,
    getState,
    DEFAULT_RADAR_FILTERS,
    DEFAULT_PROVIDER_FILTERS
  };
}
