import "./styles/main.css";
import { createApp, h, reactive } from "vue";
import { ElConfigProvider } from "element-plus";
import zhCn from "element-plus/es/locale/lang/zh-cn";
import { applyTheme, fxExpiresAtMs, loadTheme } from "@resnode-radar/contracts";
import ReviewLiveBox from "./components/reviews/ReviewLiveBox.vue";
import {
  FOCUS_RETRY_COOLDOWN_MS,
  REFRESH_INTERVAL_MS,
  RETRY_BACKOFF_MS,
  loadRadarSnapshot
} from "./services/snapshot-client.js";
import { safeGetStorage } from "./utils/safe-storage.js";

export async function mountReviewDossier(endpointOrOptions = null) {
  const options =
    typeof endpointOrOptions === "string"
      ? { endpoint: endpointOrOptions }
      : endpointOrOptions || {};
  const doc = options.document ?? globalThis.document;
  const win = options.window ?? globalThis.window;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();

  const localStore = safeGetStorage("localStorage", win);
  let theme = applyTheme(loadTheme(localStore), localStore, doc);
  const themeBtn = doc?.querySelector?.("[data-action='toggle-theme']");
  const updateThemeBtn = () => {
    if (themeBtn) themeBtn.textContent = theme === "dark" ? "☀ 亮色" : "☾ 暗色";
  };
  updateThemeBtn();

  const onClick = (event) => {
    const btn = event.target?.closest?.("[data-action='toggle-theme']");
    if (!btn) return;
    theme = applyTheme(theme === "dark" ? "light" : "dark", safeGetStorage("localStorage", win), doc);
    updateThemeBtn();
  };
  doc?.addEventListener?.("click", onClick);

  const box = doc?.querySelector?.("[data-review-live-box]");
  if (!box) {
    return { dispose: () => doc?.removeEventListener?.("click", onClick) };
  }

  const providerId = box.getAttribute("data-provider-id") || "";
  const propsState = reactive({
    providerId,
    status: "loading",
    payload: null,
    errorMessage: "",
    nowMs: options.initialNowMs ?? nowFn()
  });

  const app = createApp({
    render: () =>
      h(
        ElConfigProvider,
        { locale: zhCn },
        { default: () => h(ReviewLiveBox, { ...propsState }) }
      )
  });
  app.mount(box);

  const retryBackoffMs =
    Array.isArray(options.retryBackoffMs) && options.retryBackoffMs.length
      ? options.retryBackoffMs
      : RETRY_BACKOFF_MS;

  let disposed = false;
  let activeCtrl = null;
  let pendingRefreshPromise = null;
  let currentSnapshotId = null;
  let lastFetchAt = 0;
  let lastAttemptAt = 0;
  let lastError = null;
  let nextRetryAt = null;
  let retryCount = 0;
  let clockTimer = null;
  let pollTimer = null;
  let retryTimer = null;
  let fxBoundaryTimer = null;

  function isRetryableError(err) {
    return Boolean(err && err.code !== "ABORTED" && err.code !== "SCHEMA");
  }

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    nextRetryAt = null;
  }

  function scheduleAutoRetry() {
    clearRetryTimer();
    if (disposed) return;
    const delayMs = retryBackoffMs[Math.min(retryCount, retryBackoffMs.length - 1)];
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    retryCount += 1;
    nextRetryAt = nowFn() + delayMs;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      nextRetryAt = null;
      if (disposed || doc?.visibilityState === "hidden") return;
      void refresh();
    }, delayMs);
  }

  function hasPendingRetryBackoff(cur = nowFn()) {
    return isRetryableError(lastError) && Number.isFinite(nextRetryAt) && cur < nextRetryAt;
  }

  function shouldAutoRefreshNow(
    cur = nowFn(),
    { allowErrorRetry = true, minGapMs = 0, staleThresholdMs = REFRESH_INTERVAL_MS } = {}
  ) {
    if (pendingRefreshPromise) return false;
    if (lastError) {
      if (!isRetryableError(lastError)) return false;
      if (allowErrorRetry) {
        return !lastAttemptAt || cur - lastAttemptAt >= minGapMs;
      }
      if (Number.isFinite(nextRetryAt)) {
        return cur >= nextRetryAt;
      }
      return !lastAttemptAt || cur - lastAttemptAt >= staleThresholdMs;
    }
    if (lastFetchAt && cur - lastFetchAt >= staleThresholdMs) {
      return !lastAttemptAt || cur - lastAttemptAt >= minGapMs;
    }
    return false;
  }

  function clearFxBoundaryTimer() {
    if (fxBoundaryTimer) {
      clearTimeout(fxBoundaryTimer);
      fxBoundaryTimer = null;
    }
  }

  function scheduleFxBoundaryTimer() {
    clearFxBoundaryTimer();
    if (disposed || !propsState.payload?.exchangeRates) return;
    const expiresAt = fxExpiresAtMs(propsState.payload.exchangeRates);
    if (!Number.isFinite(expiresAt)) return;
    const remaining = expiresAt - propsState.nowMs + 50;
    if (remaining > 0 && remaining < 8 * 86_400_000) {
      fxBoundaryTimer = setTimeout(() => {
        if (!disposed) {
          tickClock(nowFn());
        }
      }, remaining);
    }
  }

  function tickClock(nextNow = nowFn()) {
    if (disposed) return;
    propsState.nowMs = nextNow;
    scheduleFxBoundaryTimer();
  }

  async function refresh({ force = false } = {}) {
    if (disposed) return;
    if (!force && pendingRefreshPromise) return pendingRefreshPromise;

    activeCtrl?.abort();
    clearRetryTimer();
    lastAttemptAt = nowFn();
    const ctrl = new AbortController();
    activeCtrl = ctrl;

    const run = (async () => {
      try {
        const res = await loadRadarSnapshot({
          endpoint: options.endpoint ?? null,
          currentSnapshotId: force ? null : currentSnapshotId,
          signal: ctrl.signal,
          nowMs: nowFn(),
          doc,
          locationHref: win?.location?.href || "https://vpsld.com/reviews/",
          fetchImpl
        });
        if (disposed || ctrl.signal.aborted) return;
        lastFetchAt = nowFn();
        lastError = null;
        retryCount = 0;
        clearRetryTimer();
        propsState.nowMs = lastFetchAt;
        if (!res.unchanged) {
          currentSnapshotId = res.snapshotId;
          propsState.payload = res.payload;
        }
        propsState.errorMessage = "";
        propsState.status = "ready";
        scheduleFxBoundaryTimer();
      } catch (err) {
        if (disposed || ctrl.signal.aborted || err?.code === "ABORTED") return;
        lastError = err;
        if (!propsState.payload) {
          propsState.errorMessage =
            err?.detail || (err instanceof Error ? err.message : "Fetch error");
          propsState.status = "error";
        }
        if (isRetryableError(err)) {
          scheduleAutoRetry();
        } else {
          clearRetryTimer();
        }
      } finally {
        if (pendingRefreshPromise === run) {
          pendingRefreshPromise = null;
        }
        if (activeCtrl === ctrl) {
          activeCtrl = null;
        }
      }
    })();

    pendingRefreshPromise = run;
    return run;
  }

  const onVisibilityChange = () => {
    if (disposed) return;
    if (!doc?.visibilityState || doc.visibilityState === "visible") {
      const cur = nowFn();
      tickClock(cur);
      if (shouldAutoRefreshNow(cur, { allowErrorRetry: true, minGapMs: 0 })) {
        void refresh();
      }
    }
  };

  const onOnline = () => {
    if (disposed || doc?.visibilityState === "hidden") return;
    const cur = nowFn();
    tickClock(cur);
    if (shouldAutoRefreshNow(cur, { allowErrorRetry: true, minGapMs: 0 })) {
      void refresh();
    }
  };

  const onFocus = () => {
    if (disposed || doc?.visibilityState === "hidden") return;
    const cur = nowFn();
    tickClock(cur);
    if (shouldAutoRefreshNow(cur, { allowErrorRetry: true, minGapMs: FOCUS_RETRY_COOLDOWN_MS })) {
      void refresh();
    }
  };

  const onPageShow = (event) => {
    if (disposed || !event?.persisted || doc?.visibilityState === "hidden") return;
    const cur = nowFn();
    tickClock(cur);
    if (shouldAutoRefreshNow(cur, { allowErrorRetry: true, minGapMs: 0 })) {
      void refresh();
    }
  };

  win?.addEventListener?.("online", onOnline);
  win?.addEventListener?.("focus", onFocus);
  win?.addEventListener?.("pageshow", onPageShow);
  doc?.addEventListener?.("visibilitychange", onVisibilityChange);
  clockTimer = setInterval(() => {
    const cur = nowFn();
    tickClock(cur);
    if (
      (!doc || doc.visibilityState !== "hidden") &&
      shouldAutoRefreshNow(cur, {
        allowErrorRetry: false,
        minGapMs: FOCUS_RETRY_COOLDOWN_MS,
        staleThresholdMs: REFRESH_INTERVAL_MS + FOCUS_RETRY_COOLDOWN_MS
      })
    ) {
      void refresh();
    }
  }, 30_000);
  pollTimer = setInterval(() => {
    if (!doc || doc.visibilityState !== "hidden") {
      const cur = nowFn();
      if (
        !pendingRefreshPromise &&
        !hasPendingRetryBackoff(cur) &&
        (!lastAttemptAt || cur - lastAttemptAt >= FOCUS_RETRY_COOLDOWN_MS)
      ) {
        void refresh();
      }
    }
  }, REFRESH_INTERVAL_MS);

  await refresh({ force: true });

  return {
    tickClock,
    refresh,
    dispose() {
      disposed = true;
      activeCtrl?.abort();
      clearRetryTimer();
      if (clockTimer) clearInterval(clockTimer);
      if (pollTimer) clearInterval(pollTimer);
      clearFxBoundaryTimer();
      doc?.removeEventListener?.("click", onClick);
      doc?.removeEventListener?.("visibilitychange", onVisibilityChange);
      win?.removeEventListener?.("online", onOnline);
      win?.removeEventListener?.("focus", onFocus);
      win?.removeEventListener?.("pageshow", onPageShow);
      app.unmount();
    }
  };
}

if (
  typeof window !== "undefined" &&
  !globalThis.__RADAR_DISABLE_AUTO_MOUNT__ &&
  globalThis.document?.querySelector?.("[data-review-live-box]")
) {
  void mountReviewDossier();
}
