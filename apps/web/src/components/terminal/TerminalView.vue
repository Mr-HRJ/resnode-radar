<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElButton, ElEmpty, ElIcon, ElSkeleton, ElSkeletonItem } from "element-plus";
import { Refresh } from "@element-plus/icons-vue";
import {
  computeFacetCounts,
  diagnoseZeroResults,
  listActiveFilterBadges,
  resolveProvider,
  safeUrl
} from "@resnode-radar/contracts";
import LiveTickerRibbon from "./LiveTickerRibbon.vue";
import SponsorStrip from "./SponsorStrip.vue";
import FilterDock from "./FilterDock.vue";
import VirtualPlanTable from "./VirtualPlanTable.vue";
import { resolveGoHref } from "../../utils/plan-presenters.js";

const props = defineProps({
  store: {
    type: Object,
    required: true
  }
});

const canvasRef = ref(null);
const listRef = ref(null);
const viewportWidth = ref(globalThis.window?.innerWidth || 1280);

function onWindowResize() {
  viewportWidth.value = globalThis.window?.innerWidth || 1280;
}

onMounted(() => {
  viewportWidth.value = globalThis.window?.innerWidth || 1280;
  globalThis.window?.addEventListener?.("resize", onWindowResize, { passive: true });
});

onBeforeUnmount(() => {
  globalThis.window?.removeEventListener?.("resize", onWindowResize);
});

const matchedPlans = computed(() => props.store.filteredTerminalPlans.value);

const facets = computed(() =>
  computeFacetCounts(
    props.store.plans.value,
    props.store.terminalCriteria.value,
    props.store.state.filters.savedOnly ? props.store.state.savedKeys : undefined
  )
);

const activeFilterCount = computed(
  () => listActiveFilterBadges(props.store.state.filters).length
);

const isTableMode = computed(() => {
  const winW = viewportWidth.value;
  return props.store.state.layout !== "grid" && winW > 860;
});

const pendingProviderEmpty = computed(() => {
  if (matchedPlans.value.length > 0) return null;
  const prov = resolveProvider({ providerId: props.store.state.filters.provider });
  if (!prov) return null;
  if (props.store.plans.value.some((p) => p._providerId === prov.id)) return null;
  const blocked = props.store.diagnostics.value.some(
    (p) => p._providerId === prov.id && p.status === "blocked"
  );
  const rawWeb = safeUrl(prov.website);
  return {
    provider: prov,
    blocked,
    websiteHref: rawWeb ? resolveGoHref(prov, { targetUrl: rawWeb, src: "terminal" }) : ""
  };
});

const zeroDiag = computed(() => {
  if (matchedPlans.value.length > 0 || pendingProviderEmpty.value || emptyWatchlist.value) return null;
  return diagnoseZeroResults(
    props.store.plans.value,
    props.store.state.filters,
    props.store.state.savedKeys
  );
});

const emptyWatchlist = computed(() =>
  props.store.state.filters.savedOnly && props.store.state.savedKeys.size === 0
);

function terminalViewportTop() {
  const headerEl = globalThis.document?.querySelector?.("[data-app-header]");
  return Math.max(0, headerEl?.getBoundingClientRect?.().bottom || 0) + 8;
}

function scrollToResults() {
  if (listRef.value) listRef.value.scrollToStart(terminalViewportTop());
  else canvasRef.value?.scrollIntoView?.({ block: "start", behavior: "instant" });
}

function skipToResults() {
  scrollToResults();
  canvasRef.value?.querySelector("button:not(:disabled), a[href]")?.focus({ preventScroll: true });
}

watch(
  () => [props.store.state.layout, props.store.terminalCriteria.value, props.store.state.filters.sort],
  async () => {
    if (props.store.state.loadState !== "ready") return;
    const beforeTop = canvasRef.value?.getBoundingClientRect?.().top;
    if (!Number.isFinite(beforeTop) || beforeTop >= terminalViewportTop()) return;
    await nextTick();
    scrollToResults();
  }
);
</script>

<template>
  <h1 class="sr-only">VPS 现货选机与价格对比</h1>
  <!-- Loading skeleton -->
  <div v-if="store.state.loadState === 'loading'" class="terminal-shell">
    <div
      class="skeleton-stack"
      data-skeleton-grid
      aria-busy="true"
      aria-label="正在加载实时监控快照"
    >
      <ElSkeleton animated :loading="true">
        <template #template>
          <div
            style="
              display: flex;
              gap: 8px;
              flex-wrap: wrap;
              padding-bottom: 10px;
              border-bottom: 1px solid var(--border-subtle);
            "
          >
            <ElSkeletonItem variant="button" style="height: 26px; width: 90px" />
            <ElSkeletonItem variant="button" style="height: 26px; width: 110px" />
            <ElSkeletonItem variant="button" style="height: 26px; width: 110px" />
            <ElSkeletonItem variant="button" style="height: 26px; width: 110px" />
            <ElSkeletonItem variant="button" style="height: 26px; width: 110px" />
          </div>
          <div v-for="n in 8" :key="n" class="skeleton-row">
            <div style="display: flex; flex-direction: column; gap: 6px">
              <ElSkeletonItem variant="text" style="height: 14px; width: 72%" />
              <ElSkeletonItem variant="text" style="height: 11px; width: 46%" />
            </div>
            <ElSkeletonItem variant="text" style="height: 20px; width: 78%" />
            <ElSkeletonItem variant="text" style="height: 14px; width: 85%" />
            <ElSkeletonItem variant="text" style="height: 16px; width: 62%; margin-left: auto" />
            <ElSkeletonItem variant="button" style="height: 22px; width: 64px" />
          </div>
        </template>
      </ElSkeleton>
    </div>
  </div>

  <!-- Honest error degradation -->
  <section
    v-else-if="store.state.loadState === 'error'"
    class="empty-state-card is-error"
    data-error-panel
    role="alert"
  >
    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
      <span class="pill pill-danger">暂时无法获取库存</span>
      <span v-if="store.state.errorDetail?.status" class="pill pill-danger mono">
        HTTP {{ store.state.errorDetail.status }}
      </span>
    </div>
    <h2 class="empty-state-title">
      {{ store.state.errorDetail?.message || "库存快照加载失败" }}
    </h2>
    <p class="empty-state-desc">
      请检查网络后重试。读取成功前无法确认套餐的价格和余量。
      <code v-if="store.state.errorDetail?.detail" class="mono">{{ store.state.errorDetail.detail }}</code>
    </p>
    <div style="display: flex; gap: 8px; flex-wrap: wrap">
      <ElButton
        class="radar-el-btn"
        type="primary"
        data-action="refresh-snapshot"
        @click="store.refreshSnapshot({ force: true })"
      >
        <ElIcon style="margin-right: 4px"><Refresh /></ElIcon>
        重试读取快照
      </ElButton>
      <ElButton
        class="radar-el-btn"
        data-nav-view="guide"
        @click="store.setView('guide')"
      >
        查看数据口径说明
      </ElButton>
    </div>
  </section>

  <!-- Ready Terminal Workbench -->
  <div v-else class="terminal-shell">
    <a class="skip-link" href="#terminal-results" @click.prevent="skipToResults">跳到匹配套餐</a>
    <SponsorStrip :store="store" />

    <FilterDock
      :store="store"
      :facets="facets"
      :matched-count="matchedPlans.length"
      :viewport-width="viewportWidth"
    />

    <!-- Below the dock, so showing it after a filter click never moves the filters themselves. -->
    <LiveTickerRibbon
      :events="store.recentEvents.value"
      :stale="store.isStale.value"
      :paused="store.state.eventMotionPaused"
      :matched-plans="matchedPlans"
      :active-filter-count="activeFilterCount"
      @inspect="store.openInspector($event)"
      @go-radar="store.setView('radar')"
    />

    <div
      ref="canvasRef"
      class="terminal-canvas"
      id="terminal-results"
      data-terminal-canvas
    >
      <section v-if="emptyWatchlist" class="empty-state-card" data-zero-results>
        <ElEmpty :image-size="64" description="还没有收藏套餐。点击套餐旁的星标，即可在本机保存。">
          <ElButton class="radar-el-btn" type="primary" data-action="exit-saved-only"
            @click="store.updateFilters({ savedOnly: false })">
            返回选机列表
          </ElButton>
        </ElEmpty>
      </section>

      <!-- Pending provider empty state -->
      <section
        v-else-if="pendingProviderEmpty"
        class="empty-state-card"
        data-zero-results
      >
        <ElEmpty :image-size="72">
          <template #description>
            <div style="display: flex; flex-direction: column; align-items: center; gap: 8px">
              <span class="pill pill-warn">库存待核验</span>
              <h2 class="empty-state-title" style="margin: 0">
                暂未取得 {{ pendingProviderEmpty.provider.name }} 的可核验套餐
              </h2>
              <p class="empty-state-desc" style="margin: 0">
                {{
                  pendingProviderEmpty.blocked
                    ? "官方页面访问受限，暂时无法确认库存。"
                    : "当前快照尚无该商家的套餐数据。"
                }}这不代表商家售罄，请前往官网确认。
              </p>
            </div>
          </template>
          <div style="display: flex; gap: 8px; flex-wrap: wrap; justify-content: center">
            <a
              v-if="pendingProviderEmpty.websiteHref"
              class="btn btn-primary"
              :href="pendingProviderEmpty.websiteHref"
              target="_blank"
              rel="sponsored nofollow noopener noreferrer"
            >
              前往官网核验 ↗
            </a>
            <ElButton
              class="radar-el-btn"
              @click="
                store.setView('providers');
                store.patchProviders({ q: pendingProviderEmpty.provider.name });
              "
            >
              查看商家监控状态
            </ElButton>
            <ElButton
              class="radar-el-btn"
              data-action="reset-filters"
              @click="store.resetFilters()"
            >
              查看其他商家
            </ElButton>
          </div>
        </ElEmpty>
      </section>

      <!-- Zero results with conflict relaxation -->
      <section
        v-else-if="zeroDiag"
        class="empty-state-card"
        data-zero-results
      >
        <ElEmpty :image-size="72">
          <template #description>
            <div style="display: flex; flex-direction: column; align-items: center; gap: 8px">
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: center">
                <span class="pill pill-warn">0 匹配结果</span>
                <span style="font-size: var(--text-xs); color: var(--ink-muted)">
                  {{ zeroDiag.activeCount ? `已选 ${zeroDiag.activeCount} 项条件` : "当前库存快照" }}
                </span>
              </div>
              <h2 class="empty-state-title" style="margin: 0">没有符合条件的套餐</h2>
              <p class="empty-state-desc" style="margin: 0">
                {{
                  zeroDiag.suggestions.length
                    ? "调整下方任一条件，即可查看对应的套餐。"
                    : "试试其他关键词、放宽库存范围，或查看商家名录中的采集状态。"
                }}
              </p>
            </div>
          </template>
          <div style="display: flex; flex-direction: column; align-items: center; gap: 12px; width: 100%">
            <div v-if="zeroDiag.suggestions.length" class="relax-list" style="width: 100%; text-align: left">
              <div
                v-for="(s, idx) in zeroDiag.suggestions"
                :key="idx"
                class="relax-item"
              >
                <span>
                  <strong>建议 {{ idx + 1 }}：</strong>{{ s.label }}
                  <span class="relax-count num"> → 可找回 {{ s.recoveredCount }} 个套餐</span>
                </span>
                <ElButton
                  class="radar-el-btn"
                  size="small"
                  type="primary"
                  plain
                  data-action="apply-relaxation"
                  :data-relax-patch="JSON.stringify(s.patch)"
                  @click="store.updateFilters(s.patch)"
                >
                  一键松绑
                </ElButton>
              </div>
            </div>
            <div>
              <ElButton
                class="radar-el-btn"
                type="primary"
                data-action="reset-filters"
                @click="store.resetFilters()"
              >
                重置全部筛选条件
              </ElButton>
            </div>
          </div>
        </ElEmpty>
      </section>

      <!-- Virtualized Table / Grid -->
      <template v-else>
        <VirtualPlanTable
          ref="listRef"
          :items="matchedPlans"
          :store="store"
          :is-table-mode="isTableMode"
          :viewport-width="viewportWidth"
        />

        <div class="pager-bar">
          <span>
            共 {{ matchedPlans.length }} 款匹配方案 · 连续滚动浏览全部 · 诊断型/受阻源共
            {{ store.diagnostics.value.length }} 条已独立收纳于「商家名录」
          </span>
          <button
            type="button"
            class="btn btn-xs btn-ghost"
            data-nav-view="providers"
            @click="store.setView('providers')"
          >
            查看受阻源诊断 →
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
