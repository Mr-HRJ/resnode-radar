<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElButton, ElIcon } from "element-plus";
import { Close, Moon, Search, Star, StarFilled, Sunny, Switch, VideoPause, VideoPlay } from "@element-plus/icons-vue";
import {
  DEFAULT_FILTERS,
  MAX_COMPARE,
  formatClockTime,
  formatDateTime,
  formatEventDelta,
  formatPriceLabel,
  fxFreshness,
  monitorFreshness,
  plain,
  providers
} from "@resnode-radar/contracts";
import { REFRESH_INTERVAL_MS } from "../../services/snapshot-client.js";
import { computeSyncProgressRatio, formatLiveClockText } from "../../utils/plan-presenters.js";

const props = defineProps({
  store: {
    type: Object,
    required: true
  }
});

const emit = defineEmits([
  "open-palette",
  "open-saved",
  "open-compare",
  "open-community",
  "open-partner"
]);

const clockNow = ref(Date.now());
const capsuleStep = ref(0);
const capsuleHovered = ref(false);
const capsuleFocused = ref(false);
const visitPopActive = ref(false);
let tickerId = null;
let lastVisitPv = null;

function isReducedMotion() {
  return Boolean(globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

watch(
  () => props.store.state.visitStats?.todayPv,
  (nextPv) => {
    const pv = Number(nextPv);
    if (!Number.isFinite(pv) || pv <= 1000) {
      lastVisitPv = Number.isFinite(pv) ? pv : null;
      visitPopActive.value = false;
      return;
    }
    if (lastVisitPv !== pv && !isReducedMotion()) {
      visitPopActive.value = true;
    } else if (isReducedMotion()) {
      visitPopActive.value = false;
    }
    lastVisitPv = pv;
  }
);

const inventoryStats = computed(() => {
  const s = props.store.state;
  const payload = props.store.rawPayload.value;
  if (s.loadState !== "ready" || !payload) {
    return {
      available: "-",
      exact: "-",
      home: "-",
      blocked: "-"
    };
  }
  let available = 0;
  let exact = 0;
  let home = 0;
  for (const p of props.store.plans.value) {
    if (p.status === "available") {
      available += 1;
      if (p._isExactStock) exact += 1;
      if (p._classify.isResidential) home += 1;
    }
  }
  const blocked = props.store.diagnostics.value.filter(
    (d) => d.status === "blocked" || d.status === "error"
  ).length;

  return { available, exact, home, blocked };
});

const headlineStats = computed(() => {
  const cutoff24h = props.store.nowMs.value - 24 * 3600 * 1000;
  const allEvs = props.store.recentEvents.value;
  const recent24 = allEvs.filter((e) => {
    const t = Date.parse(e.at);
    return Number.isFinite(t) && t >= cutoff24h;
  });

  const hotPool = recent24.length ? recent24 : allEvs;
  const prioritized = [...hotPool].sort((a, b) => {
    const score = (e) => {
      if (e.type === "restock") return 0;
      if (e.type === "price" && formatEventDelta(e)?.direction === "down") return 1;
      if (e.type === "price") return 2;
      return 3;
    };
    return score(a) - score(b) || (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0);
  });

  return {
    ...inventoryStats.value,
    events24h: recent24.length,
    hotEvents: prioritized.slice(0, 6)
  };
});

watch(
  () => headlineStats.value.hotEvents.length,
  () => {
    capsuleStep.value = 0;
  }
);

const freshness = computed(() => {
  const payload = props.store.rawPayload.value;
  return payload ? monitorFreshness(payload.generatedAt, props.store.nowMs.value) : null;
});

const fx = computed(() => {
  const payload = props.store.rawPayload.value;
  return payload ? fxFreshness(payload.exchangeRates, props.store.nowMs.value) : null;
});

const telemetryUi = computed(() => {
  const s = props.store.state;
  const fr = freshness.value;
  if (s.loadState === "loading") {
    return { dotClass: "status-dot", pillClass: "tele-pill", label: "同步快照中…", liveFresh: false };
  }
  if (s.loadState === "error") {
    return {
      dotClass: "radar-ping-dot is-danger",
      pillClass: "tele-pill is-danger",
      label: "上游数据源不可用",
      liveFresh: false
    };
  }
  if (fr?.stale) {
    return {
      dotClass: "radar-ping-dot is-warn",
      pillClass: "tele-pill is-warn",
      label: `快照偏旧 · ${fr.label}`,
      liveFresh: false
    };
  }
  if (fr) {
    return {
      dotClass: "radar-ping-dot",
      pillClass: "tele-pill",
      label: `实时快照 · ${fr.label}`,
      liveFresh: true
    };
  }
  return { dotClass: "status-dot", pillClass: "tele-pill", label: "同步快照中…", liveFresh: false };
});

const telemetryTitle = computed(() => {
  const payload = props.store.rawPayload.value;
  if (!payload?.generatedAt) return "点击重新读取已发布的最新快照";
  const fxPart = fx.value?.valid ? ` · 折算基准: ${fx.value.label}` : "";
  return `快照生成时间: ${formatDateTime(payload.generatedAt)}${fxPart} · 点击立即同步（每 5 分钟自动刷新）`;
});

const navItems = computed(() => {
  const st = headlineStats.value;
  const evLen = props.store.recentEvents.value.length;
  return [
    {
      id: "terminal",
      label: "现货选机",
      count: st.available !== "-" ? String(st.available) : "",
      countClass: ""
    },
    {
      id: "radar",
      label: "全网大盘",
      count: st.events24h > 0 ? `+${st.events24h}` : evLen ? String(evLen) : "",
      countClass: st.events24h > 0 ? "is-pulse" : ""
    },
    {
      id: "providers",
      label: "商家名录",
      count: String(providers.length),
      countClass: ""
    },
    {
      id: "guide",
      label: "选机指南",
      count: "",
      countClass: ""
    }
  ];
});

const initialTitle = globalThis.document?.title;
watch(() => props.store.state.view, (view) => {
  if (initialTitle === undefined) return;
  const name = navItems.value.find((item) => item.id === view)?.label;
  document.title = name && view !== "terminal" ? `${name} · VPS雷达 (vpsld)` : initialTitle;
}, { immediate: true });

const activeQuery = computed(() =>
  props.store.state.view === "terminal" ? plain(props.store.state.filters.q) : ""
);
const compareCount = computed(() => props.store.state.compareKeys.length);
const compareReady = computed(() => props.store.comparedPlans.value.length > 0);
const compareDisabledTitle = computed(() => {
  if (compareReady.value) return undefined;
  if (props.store.state.loadState === "error") {
    return "首份快照读取失败，请重新加载快照以匹配对比方案";
  }
  if (props.store.state.loadState === "ready") {
    return "当前快照暂未匹配到已选对比方案，待后续快照恢复后自动展示";
  }
  return "正在加载快照以匹配对比方案…";
});
const isSyncBusy = computed(
  () => props.store.state.refreshing || props.store.state.loadState === "loading"
);
const syncRatio = computed(() =>
  computeSyncProgressRatio(
    props.store.state.lastFetchAt,
    props.store.state.loadState,
    REFRESH_INTERVAL_MS,
    clockNow.value
  ).toFixed(3)
);

const liveClockStr = computed(() => formatLiveClockText(new Date(clockNow.value)));

const showVisitBadge = computed(() => {
  const vs = props.store.state.visitStats;
  return Boolean(vs && vs.todayPv > 1000);
});

function handleGoHome(event) {
  event?.preventDefault?.();
  props.store.setView("terminal");
  props.store.resetFilters();
}

function handleQuickStat(stat) {
  if (stat === "blocked") {
    props.store.setView("providers");
    props.store.patchProviders({ health: "issue" });
  } else if (stat === "home") {
    props.store.setView("terminal");
    props.store.updateFilters({ ...DEFAULT_FILTERS, track: "home", status: "available" });
  } else if (stat === "exact") {
    props.store.setView("terminal");
    props.store.updateFilters({ ...DEFAULT_FILTERS, exactOnly: true, status: "available" });
  } else {
    props.store.setView("terminal");
    props.store.updateFilters({ ...DEFAULT_FILTERS, status: "available" });
  }
}

function handleRefreshClick() {
  void props.store.refreshSnapshot({ force: true }).finally(() => {
    void props.store.refreshVisitStats(true);
  });
}

function eventBadgeInfo(ev) {
  const delta = formatEventDelta(ev);
  if (ev.type === "restock") return { cls: "tag-badge is-restock", text: "补货" };
  if (ev.type === "soldout") return { cls: "tag-badge is-soldout", text: "售罄" };
  if (delta?.direction === "down") return { cls: "tag-badge is-restock num", text: delta.label };
  return { cls: "tag-badge is-hot num", text: delta?.label || "变价" };
}

onMounted(() => {
  let tick = 0;
  tickerId = setInterval(() => {
    if (globalThis.document?.visibilityState === "hidden") return;
    clockNow.value = Date.now();
    tick += 1;
    if (
      tick % 3 === 0 &&
      !props.store.state.eventMotionPaused &&
      !capsuleHovered.value &&
      !capsuleFocused.value &&
      !isReducedMotion() &&
      headlineStats.value.hotEvents.length > 1
    ) {
      capsuleStep.value = (capsuleStep.value + 1) % headlineStats.value.hotEvents.length;
    }
    if (tick % 15 === 0) {
      props.store.tickClock(Date.now());
    }
  }, 1000);
});

onBeforeUnmount(() => {
  if (tickerId) clearInterval(tickerId);
  if (initialTitle !== undefined) document.title = initialTitle;
});
</script>

<template>
  <header class="cmd-header app-header" data-app-header>
    <div class="cmd-bar">
      <div class="cmd-bar-left">
        <a class="brand-link" href="./" data-action="go-home" @click="handleGoHome">
          <img class="brand-logo" :src="'./favicon.svg'" alt="" width="26" height="26" />
          <span class="brand-name">
            <span class="brand-cn">VPS雷达</span>
            <span class="brand-domain">
              <span
                class="radar-ping-dot"
                style="width: 5.5px; height: 5.5px"
                aria-hidden="true"
              ></span>
              <span>vpsld</span>
            </span>
          </span>
        </a>
        <span class="header-vsep" aria-hidden="true"></span>
        <nav class="ws-nav" aria-label="主工作区导航">
          <button
            v-for="item in navItems"
            :key="item.id"
            type="button"
            class="ws-tab"
            :class="{ 'is-active': store.state.view === item.id }"
            :data-nav-view="item.id"
            :aria-current="store.state.view === item.id ? 'page' : 'false'"
            @click="store.setView(item.id)"
          >
            <span>{{ item.label }}</span>
            <span v-if="item.count" class="ws-tab-count num" :class="item.countClass">
              {{ item.count }}
            </span>
          </button>
        </nav>
      </div>

      <div class="cmd-utils">
        <ElButton
          class="cmd-search-trigger"
          :class="{ 'has-query': Boolean(activeQuery) }"
          data-action="open-palette"
          aria-label="搜索商家、地区、线路或型号 (快捷键 / 或 ⌘K)"
          @click="emit('open-palette')"
        >
          <ElIcon aria-hidden="true" :size="14"><Search /></ElIcon>
          <span class="search-label" :title="activeQuery || undefined">
            {{ activeQuery ? `搜索词：${activeQuery}` : "搜商家 / 地区 / 线路 / 型号…" }}
          </span>
          <kbd class="kbd-hint">⌘K</kbd>
        </ElButton>

        <ElButton
          v-if="activeQuery"
          class="radar-el-btn header-clear-btn"
          size="small"
          type="primary"
          plain
          data-action="clear-search"
          aria-label="清除选机关键词"
          title="清除选机关键词"
          @click="store.updateFilters({ q: '' })"
        >
          <ElIcon class="header-clear-icon"><Close /></ElIcon>
          <span class="header-clear-label">清除</span>
        </ElButton>

        <ElButton
          class="radar-el-btn header-saved-btn"
          size="small"
          :type="store.state.savedKeys.size > 0 ? 'warning' : 'default'"
          :plain="store.state.savedKeys.size > 0"
          data-action="open-saved"
          aria-label="打开本地收藏夹"
          @click="emit('open-saved')"
        >
          <ElIcon style="margin-right: 4px">
            <StarFilled v-if="store.state.savedKeys.size > 0" />
            <Star v-else />
          </ElIcon>
          <span class="num" data-saved-count>{{ store.state.savedKeys.size }}</span>
        </ElButton>

        <ElButton
          v-if="compareCount > 0"
          class="radar-el-btn header-compare-btn"
          size="small"
          type="primary"
          plain
          :disabled="!compareReady"
          :title="compareDisabledTitle"
          data-action="open-compare"
          aria-label="打开多方案对比"
          @click="emit('open-compare')"
        >
          <ElIcon style="margin-right: 4px"><Switch /></ElIcon>
          <span>对比</span>
          <span class="num" style="margin-left: 4px" data-header-compare-count>
            {{ compareCount }}/{{ MAX_COMPARE }}
          </span>
        </ElButton>

        <ElButton
          class="radar-el-btn header-community-btn"
          size="small"
          type="primary"
          plain
          data-action="open-community"
          aria-label="打开补货通知与运维交流社群"
          @click="emit('open-community')"
        >
          <span>补货群</span>
        </ElButton>

        <ElButton
          class="radar-el-btn header-partner-btn"
          size="small"
          data-action="open-partner"
          aria-label="免费源收录与商务合作"
          @click="emit('open-partner')"
        >
          <span><span class="header-partner-prefix">收录/</span>合作</span>
        </ElButton>

        <ElButton
          class="radar-el-btn header-theme-btn"
          size="small"
          text
          data-action="toggle-theme"
          aria-label="切换明暗主题"
          @click="store.toggleTheme()"
        >
          <ElIcon class="header-theme-icon">
            <Sunny v-if="store.state.theme === 'dark'" />
            <Moon v-else />
          </ElIcon>
          <span class="header-theme-label">{{ store.state.theme === "dark" ? "亮色" : "暗色" }}</span>
        </ElButton>
      </div>
    </div>

    <div class="telemetry-strip" aria-label="实时数据遥测与全网大盘">
      <div class="telemetry-inner">
        <div class="telemetry-left">
          <ElButton
            size="small"
            class="tele-pill-btn"
            :class="telemetryUi.pillClass"
            data-action="refresh-snapshot"
            :disabled="store.state.refreshing"
            :title="telemetryTitle"
            @click="handleRefreshClick"
          >
            <span :class="telemetryUi.dotClass" aria-hidden="true"></span>
            <span data-telemetry-label :class="{ 'live-shimmer': telemetryUi.liveFresh }">
              {{ store.state.refreshing ? "同步快照中…" : telemetryUi.label }}
            </span>
          </ElButton>

          <span class="live-clock-pill" title="本地实时时间与日期">
            <span class="num" data-live-clock>{{ liveClockStr }}</span>
          </span>

          <span
            v-if="showVisitBadge"
            class="tele-stat tele-stat-visits"
            data-visit-stat
            :aria-label="`今日访问 ${store.state.visitStats.todayPv} 次`"
          >
            <span class="visit-label">今日访问:</span>
            <span class="visit-num-stage">
              <strong
                class="num"
                :class="{ 'is-visit-num-pop': visitPopActive }"
                data-stat-visits
              >{{ store.state.visitStats.todayPv }}</strong>
            </span>
            <span class="visit-unit">次</span>
          </span>
        </div>

        <div class="telemetry-center">
          <div
            class="market-spotlight"
            data-live-capsule
            :data-capsule-count="headlineStats.hotEvents.length"
            @mouseenter="capsuleHovered = true"
            @mouseleave="capsuleHovered = false"
            @focusin="capsuleFocused = true"
            @focusout="capsuleFocused = false"
          >
            <button
              type="button"
              class="spotlight-badge"
              data-nav-view="radar"
              title="查看全网实时库存大盘与补货降价流"
              @click="store.setView('radar')"
            >
              <span class="spotlight-dot" aria-hidden="true"></span>
              <span>全网大盘</span>
            </button>

            <div v-if="headlineStats.hotEvents.length" class="live-capsule-viewport">
              <div
                class="live-capsule-track"
                data-capsule-track
                :style="{ transform: `translateY(-${capsuleStep * 24}px)` }"
              >
                <button
                  v-for="(ev, index) in headlineStats.hotEvents"
                  :key="ev.id || `${ev.productId}-${ev.at}`"
                  type="button"
                  class="live-capsule-item"
                  :tabindex="index === capsuleStep ? 0 : -1"
                  :aria-hidden="index === capsuleStep ? undefined : 'true'"
                  data-action="inspect-event"
                  :data-product-id="ev.productId || ''"
                  :title="`${ev.provider} ${ev.name} ${ev.price || ''}`"
                  @click="ev.productId ? store.openInspector(ev.productId) : store.setView('radar')"
                >
                  <span class="mono ev-time" style="color: var(--ink-muted); font-size: 10.5px">
                    {{ formatClockTime(ev.at) }}
                  </span>
                  <span :class="eventBadgeInfo(ev).cls">{{ eventBadgeInfo(ev).text }}</span>
                  <strong class="ev-name">
                    {{ plain(ev.provider) }} · {{ plain(ev.name)
                    }}{{
                      ev.type === "restock" && Number.isInteger(ev.stockCount)
                        ? ` (余${ev.stockCount})`
                        : ""
                    }}
                  </strong>
                  <span class="mono ev-price" style="color: var(--price-main); font-weight: 700">
                    {{ formatPriceLabel(ev) }}
                  </span>
                </button>
              </div>
            </div>

            <button
              v-else
              type="button"
              class="spotlight-fallback"
              data-nav-view="radar"
              @click="store.setView('radar')"
            >
              {{ store.state.loadState === "ready" && !store.isStale.value ? "近 7 天暂无异动记录" : "查看库存与价格异动" }}
            </button>

            <button
              v-if="headlineStats.hotEvents.length"
              class="event-motion-toggle"
              type="button"
              data-action="toggle-event-motion"
              aria-label="暂停异动滚动"
              :aria-pressed="store.state.eventMotionPaused"
              :title="store.state.eventMotionPaused ? '继续滚动' : '暂停滚动，数据仍会更新'"
              @click="store.state.eventMotionPaused = !store.state.eventMotionPaused"
            >
              <ElIcon :size="16" aria-hidden="true">
                <VideoPlay v-if="store.state.eventMotionPaused" />
                <VideoPause v-else />
              </ElIcon>
            </button>
            <button
              type="button"
              class="spotlight-cta"
              data-nav-view="radar"
              :aria-label="
                headlineStats.events24h > 0
                  ? `异动榜 +${headlineStats.events24h}`
                  : `异动榜 ${store.recentEvents.value.length}`
              "
              @click="store.setView('radar')"
            >
              <span class="spotlight-cta-label">异动榜</span>
              <strong class="num">
                {{
                  headlineStats.events24h > 0
                    ? `+${headlineStats.events24h}`
                    : store.recentEvents.value.length
                }}
              </strong>
              <span aria-hidden="true">→</span>
            </button>
          </div>
        </div>

        <div class="telemetry-right">
          <button
            type="button"
            class="tele-stat is-ok"
            data-action="quick-stat"
            data-stat="available"
            title="查看快照中标记为在售的套餐"
            @click="handleQuickStat('available')"
          >
            <span>{{ store.isStale.value ? "曾有货" : "现货" }}</span><strong data-stat-available>{{ headlineStats.available }}</strong>
          </button>
          <button
            type="button"
            class="tele-stat is-home"
            data-action="quick-stat"
            data-stat="home"
            title="仅看真家宽 / 双 ISP 住宅节点"
            @click="handleQuickStat('home')"
          >
            <span>真家宽</span><strong data-stat-home>{{ headlineStats.home }}</strong>
          </button>
          <button
            type="button"
            class="tele-stat"
            data-action="quick-stat"
            data-stat="exact"
            title="仅看公布精确库存数量的套餐"
            @click="handleQuickStat('exact')"
          >
            <span>{{ store.isStale.value ? "曾报余量" : "精确库存" }}</span><strong data-stat-exact>{{ headlineStats.exact }}</strong>
          </button>
          <button
            type="button"
            class="tele-stat is-danger"
            data-action="quick-stat"
            data-stat="blocked"
            title="前往商家名录查看直连受阻源"
            @click="handleQuickStat('blocked')"
          >
            <span>受阻源</span><strong data-stat-blocked>{{ headlineStats.blocked }}</strong>
          </button>
        </div>
      </div>

      <div class="header-sync-bar" aria-hidden="true">
        <span
          class="header-sync-fill"
          :class="{ 'is-syncing': isSyncBusy }"
          data-sync-progress
          :style="{ '--sync-progress': syncRatio }"
        ></span>
      </div>
    </div>
  </header>
</template>
