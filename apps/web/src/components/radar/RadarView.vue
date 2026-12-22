<script setup>
import { computed, ref } from "vue";
import { ElButton, ElEmpty, ElIcon, ElInput, ElSegmented, ElSkeleton, ElSwitch } from "element-plus";
import { Refresh, RefreshLeft, Search, Share } from "@element-plus/icons-vue";
import {
  DEFAULT_FILTERS,
  MACRO_REGIONS,
  describeLocation,
  describeRouteProfile,
  formatClockTime,
  formatDateTime,
  formatDayKey,
  formatEventDelta,
  formatPriceLabel,
  formatShortTime,
  getAffiliateMeta,
  macroRegionsFor,
  matchesSearchTerms,
  monitorFreshness,
  normalizeSearch,
  plain,
  safeUrl,
  searchTerms
} from "@resnode-radar/contracts";
import RadarSelect from "../ui/RadarSelect.vue";
import ResultPager from "../ui/ResultPager.vue";
import {
  needsOrderCheck,
  renderSpecsParts,
  resolveGoHref,
  routeChipClass,
  shortProviderLabel
} from "../../utils/plan-presenters.js";
import { foldEventTape } from "../../utils/event-tape.js";

const props = defineProps({
  store: {
    type: Object,
    required: true
  }
});

const WINDOW_HOURS = {
  "24h": 24,
  "72h": 72,
  "7d": 168
};

const r = computed(() => props.store.state.radar);
const planById = computed(() => new Map(props.store.plans.value.map((p) => [p.id, p])));

const marketCrossSection = computed(() => {
  let availCount = 0;
  let homeAvail = 0;
  let cnOptAvail = 0;
  let exactAvail = 0;
  const regionAvailMap = new Map();

  for (const p of props.store.plans.value) {
    if (p.status !== "available") continue;
    availCount += 1;
    if (p._classify.isResidential) homeAvail += 1;
    else if (p._classify.hasCnOpt) cnOptAvail += 1;
    if (p._isExactStock) exactAvail += 1;
    for (const mr of p._macroRegions || []) {
      if (mr !== "MULTI") regionAvailMap.set(mr, (regionAvailMap.get(mr) || 0) + 1);
    }
  }

  const topRegions = MACRO_REGIONS.filter((m) => m.value !== "all" && m.value !== "MULTI")
    .map((m) => ({ ...m, count: regionAvailMap.get(m.value) || 0 }))
    .filter((m) => m.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  return { availCount, homeAvail, cnOptAvail, exactAvail, topRegions };
});

// The category counts cover the same time, area, search and saved filters as the list.
const matchingEvents = computed(() => {
  const { window, q, savedOnly, region } = r.value;
  const cutoff = props.store.nowMs.value - WINDOW_HOURS[window] * 3600_000;
  const terms = searchTerms(q);
  return props.store.recentEvents.value.filter((ev) => {
    if (window !== "7d" && Date.parse(ev.at) < cutoff) return false;
    const livePlan = planById.value.get(ev.productId);
    if (savedOnly && (!livePlan || !props.store.state.savedKeys.has(livePlan._key))) return false;
    if (region !== "all" && !macroRegionsFor(ev).includes(region)) return false;
    if (!terms.length) return true;
    const hay = normalizeSearch([
      ev.provider, ev.name, ev.region, ev.price, ev.previousPrice,
      livePlan?._search, livePlan?._classify?.routeProfile?.headline
    ].map(plain).join(" "));
    return matchesSearchTerms(hay, terms);
  });
});

const eventSummary = computed(() => {
  const cutoff24 = props.store.nowMs.value - 24 * 3600_000;
  let restockAll = 0;
  let soldoutAll = 0;
  let priceAll = 0;
  let total24 = 0;
  for (const ev of matchingEvents.value) {
    if (ev.type === "restock") restockAll += 1;
    else if (ev.type === "soldout") soldoutAll += 1;
    else if (ev.type === "price") priceAll += 1;
    if (Date.parse(ev.at) >= cutoff24) total24 += 1;
  }
  return { totalAll: matchingEvents.value.length, restockAll, soldoutAll, priceAll, total24 };
});

const filteredEvents = computed(() => {
  const type = r.value.type;
  return type === "all" ? matchingEvents.value : matchingEvents.value.filter((ev) => ev.type === type);
});
const expandedBatches = ref(new Set());
const tapeRows = computed(() =>
  foldEventTape(filteredEvents.value, {
    allEvents: matchingEvents.value,
    expanded: expandedBatches.value
  })
);
const { paging, visible, goToPage } = props.store.useResultPage(
  tapeRows,
  r,
  props.store.eventHistoryPending
);

function toggleBatch(key) {
  const next = new Set(expandedBatches.value);
  if (!next.delete(key)) next.add(key);
  expandedBatches.value = next;
}

// Say when the chosen window reaches back further than the records do.
const coverageNote = computed(() => {
  const from = props.store.eventCoverageFrom.value;
  if (from === null) return "记录起点未知";
  const windowStart = props.store.nowMs.value - WINDOW_HOURS[r.value.window] * 3600_000;
  // The label shows minutes, so smaller differences would only repeat the window's own edge.
  if (from - windowStart < 60_000) return "";
  if (props.store.eventHistoryPending.value) return "正在加载更早记录…";
  return `${formatShortTime(new Date(from).toISOString())} 前的记录不完整`;
});

const groupedDays = computed(() => {
  const groups = new Map();
  for (const { ev, flips, batch } of visible.value) {
    const day = formatDayKey(ev.at);
    if (!groups.has(day)) groups.set(day, []);
    const plan = planById.value.get(ev.productId);
    groups.get(day).push({
      ev, plan, flips, batch,
      loc: getEventLoc(ev, plan),
      route: getEventRoute(ev, plan),
      bw: getEventBw(ev, plan),
      meta: getRowMeta(ev, plan)
    });
  }
  return [...groups.entries()];
});

const trackingTitle = computed(() => {
  const tracking = props.store.rawPayload.value?.eventTracking;
  return tracking
    ? `保守观测口径 · 起始 ${formatDateTime(tracking.startedAt)} · 最长保留 ${tracking.retentionDays} 天`
    : "根据连续快照记录库存变化，仅比较同币种、同周期的价格。";
});

function handleQuickJump(mode, region = null) {
  props.store.setView("terminal");
  if (mode === "available") {
    props.store.updateFilters({ ...DEFAULT_FILTERS, status: "available" });
  } else if (mode === "home") {
    props.store.updateFilters({ ...DEFAULT_FILTERS, track: "home", status: "available" });
  } else if (mode === "cnopt") {
    props.store.updateFilters({ ...DEFAULT_FILTERS, track: "cn-opt", status: "available" });
  } else if (mode === "exact") {
    props.store.updateFilters({ ...DEFAULT_FILTERS, exactOnly: true, status: "available" });
  } else if (mode === "region" && region) {
    props.store.updateFilters({ ...DEFAULT_FILTERS, region, status: "available" });
  }
}

function getEventLoc(ev, livePlan) {
  return (
    livePlan?._location ||
    describeLocation({ region: ev.region, name: ev.name }) || {
      code: "--",
      primary: "待核验",
      sub: "",
      isPending: true,
      fullTitle: "地区待核验"
    }
  );
}

function getEventRoute(ev, livePlan) {
  if (livePlan) {
    const rp = livePlan._classify.routeProfile || {
      headline: "线路未标明",
      headlineTone: "intl",
      chips: []
    };
    const chips = [...(rp.chips || [])];
    if (livePlan._isSnapshot && !chips.some((ch) => ch.label === "快照")) {
      chips.push({ label: "快照", tone: "warn" });
    }
    return {
      missing: false,
      title: plain(livePlan.route) || rp.headline,
      headline: rp.headline,
      headlineTone: rp.headlineTone,
      chips: chips.slice(0, 3)
    };
  }
  const nameText = plain(ev.name);
  const isRes =
    /家宽|家寬|住宅|residential|\bdual[- ]?isp\b|双\s*isp|雙\s*isp|\bat&t\b|\bverizon\b|\bfrontier\b|\bcomcast\b|\bhinet\b/i.test(
      nameText
    );
  const isDual = /\bdual[- ]?isp\b|双\s*isp|雙\s*isp/i.test(nameText);
  const isNat = /\bnat\b|共享\s*ip/i.test(nameText);
  const rp = describeRouteProfile(ev, { isResidential: isRes, isDualIsp: isDual, isNat });
  const hasExplicitRoute =
    rp.headlineTone !== "intl" || rp.chips.some((ch) => ch.label !== "国际无优化");
  if (hasExplicitRoute) {
    return {
      missing: false,
      title: nameText,
      headline: rp.headline,
      headlineTone: rp.headlineTone,
      chips: rp.chips.slice(0, 3)
    };
  }
  return { missing: true };
}

function getEventBw(ev, livePlan) {
  if (livePlan) {
    const sp = renderSpecsParts(livePlan);
    return { live: true, sp, rawTraffic: livePlan._specs.traffic };
  }
  const nameText = plain(ev.name);
  const explicitSpeed = nameText.match(/\b(\d+(?:\.\d+)?)\s*(Gbps|Mbps)\b/i);
  if (explicitSpeed) {
    return { live: false, speed: `${explicitSpeed[1]} ${explicitSpeed[2]}` };
  }
  return { live: false, speed: null };
}

function getRowMeta(ev, livePlan) {
  const delta = formatEventDelta(ev);
  const rowTone =
    ev.type === "restock"
      ? "is-restock"
      : ev.type === "soldout"
        ? "is-soldout"
        : delta?.direction === "down"
          ? "is-price-down"
          : "is-price-up";

  const typeInfo =
    ev.type === "restock"
      ? { cls: "pill pill-ok tape-event-pill", text: "↑ 补货上架" }
      : ev.type === "soldout"
        ? { cls: "pill pill-danger tape-event-pill", text: "↓ 售罄下架" }
        : delta?.direction === "down"
          ? { cls: "pill pill-ok tape-event-pill num", text: `↓ 降价 ${delta.label}` }
          : { cls: "pill pill-danger tape-event-pill num", text: `↑ 涨价 ${delta?.label || ""}` };

  const cnyEquiv =
    livePlan &&
    livePlan._pricing?.cnyTone === "ok" &&
    plain(ev.price) === plain(livePlan.price)
      ? `折合 ${livePlan._pricing.cnyLabel.replace(/^≈\s*/, "").replace(/\s*\(按[^)]+分摊\)/, "")}`
      : "";

  const rawOrder = safeUrl(ev.orderUrl || livePlan?.orderUrl);
  const providerKey = livePlan?._providerId || ev.providerId || ev.provider;
  const affMeta = getAffiliateMeta(providerKey);
  const orderHref = rawOrder
    ? resolveGoHref(providerKey, {
        targetUrl: rawOrder,
        productId: ev.productId || livePlan?.id || "",
        src: "radar"
      })
    : "";

  return {
    checkOrder: needsOrderCheck(livePlan, props.store.nowMs.value, props.store.isStale.value),
    rowTone,
    typeInfo,
    cnyEquiv,
    affMeta,
    orderHref,
    ageInfo: monitorFreshness(ev.at, props.store.nowMs.value),
    isCurrentlyUnavailable: !livePlan || livePlan.status === "unavailable"
  };
}

function handleTapeRowClick(event, livePlan) {
  if (!livePlan) return;
  if (event?.target?.closest?.("[data-stop-row]")) return;
  props.store.openInspector(livePlan.id);
}

const radarWindowOptions = [
  { label: "24h", value: "24h" },
  { label: "72h", value: "72h" },
  { label: "7天", value: "7d" }
];

const radarRegionOptions = MACRO_REGIONS.map((m) => {
  if (m.value === "all") return { value: "all", label: "全部地区", text: "全部地区" };
  const code = m.value === "MULTI" ? "GL" : m.value === "APAC" ? "AP" : m.value;
  return { value: m.value, code, text: m.label, label: `${code} ${m.label}` };
});
</script>

<template>
  <div v-if="store.state.loadState === 'loading'" class="skeleton-stack">
    <ElSkeleton :rows="7" animated />
  </div>

  <section v-else-if="store.state.loadState === 'error'" class="empty-state-card is-error">
    <h2 class="empty-state-title">无法加载全网大盘与异动记录</h2>
    <p class="empty-state-desc">
      上游快照接口当前不可用（{{ store.state.errorDetail?.detail || "Fetch error" }}）。
    </p>
    <div>
      <ElButton
        class="radar-el-btn"
        type="primary"
        data-action="refresh-snapshot"
        @click="store.refreshSnapshot({ force: true })"
      >
        <ElIcon style="margin-right: 4px"><Refresh /></ElIcon>
        重试读取
      </ElButton>
    </div>
  </section>

  <template v-else>
    <section class="radar-deck" aria-label="库存与价格异动">
      <div class="radar-deck-top">
        <div class="radar-deck-brand">
          <span class="radar-scanner-dial" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 28 28" fill="none">
              <circle
                cx="14"
                cy="14"
                r="10.5"
                stroke="currentColor"
                stroke-opacity="0.24"
                stroke-width="1.4"
                style="color: var(--home-fg)"
              />
              <circle
                cx="14"
                cy="14"
                r="5.5"
                stroke="currentColor"
                stroke-opacity="0.34"
                stroke-width="1.2"
                style="color: var(--home-fg)"
              />
              <g class="radar-dial-sweep">
                <path
                  d="M14 14 L14 3.5 A10.5 10.5 0 0 1 22.8 8.2 Z"
                  fill="var(--ok-dot)"
                  fill-opacity="0.28"
                />
                <line
                  x1="14"
                  y1="14"
                  x2="21.5"
                  y2="6.5"
                  stroke="var(--ok-dot)"
                  stroke-width="1.6"
                  stroke-linecap="round"
                />
              </g>
              <circle cx="14" cy="14" r="2" fill="var(--ok-dot)" />
            </svg>
          </span>
          <h1 class="radar-deck-title" :title="trackingTitle">
            {{ store.isStale.value ? "库存异动快照" : "全网实时异动大盘" }}
          </h1>
        </div>

        <div class="radar-deck-metrics" aria-label="按快照库存筛选套餐">
          <div class="deck-stat-grid">
            <button
              type="button"
              class="deck-stat-chip"
              data-action="quick-stat"
              data-stat="available"
              title="查看快照中标记为在售的套餐"
              @click="handleQuickJump('available')"
            >
              <span>{{ store.isStale.value ? "快照在售" : "在售现货" }}</span>
              <strong class="market-mini-val num" style="color: var(--accent)">
                {{ marketCrossSection.availCount }}
              </strong>
            </button>
            <button
              type="button"
              class="deck-stat-chip"
              data-action="quick-stat"
              data-stat="home"
              title="点击仅看真家宽 / 双ISP"
              @click="handleQuickJump('home')"
            >
              <span>真家宽</span>
              <strong class="market-mini-val num" style="color: var(--home-fg)">
                {{ marketCrossSection.homeAvail }}
              </strong>
            </button>
            <button
              type="button"
              class="deck-stat-chip"
              data-action="market-jump-cnopt"
              title="点击筛选回国优化线路"
              @click="handleQuickJump('cnopt')"
            >
              <span>CN优化</span>
              <strong class="market-mini-val num" style="color: var(--purple-fg)">
                {{ marketCrossSection.cnOptAvail }}
              </strong>
            </button>
            <button
              type="button"
              class="deck-stat-chip"
              data-action="quick-stat"
              data-stat="exact"
              title="点击仅看精确库存"
              @click="handleQuickJump('exact')"
            >
              <span>{{ store.isStale.value ? "曾报余量" : "精确库存" }}</span>
              <strong class="market-mini-val num" style="color: var(--ok-fg)">
                {{ marketCrossSection.exactAvail }}
              </strong>
            </button>
          </div>
          <span class="deck-vsep" aria-hidden="true"></span>
          <div class="deck-region-pills" aria-label="热门地区现货快跳">
            <button
              v-for="reg in marketCrossSection.topRegions"
              :key="reg.value"
              type="button"
              class="deck-reg-pill"
              data-action="market-jump-region"
              :data-region="reg.value"
              :title="`前往选机查看 ${reg.label} ${reg.count} 款现货`"
              @click="handleQuickJump('region', reg.value)"
            >
              <span>{{ reg.value === "APAC" ? "AP" : reg.value }}</span>
              <strong class="num">{{ reg.count }}</strong>
            </button>
          </div>
        </div>

        <div class="radar-deck-actions">
          <div
            v-if="eventSummary.totalAll > 0"
            class="velocity-strip is-inline"
            :title="`当前筛选范围内的补货 ${eventSummary.restockAll} · 变价 ${eventSummary.priceAll} · 售罄 ${eventSummary.soldoutAll}`"
          >
            <div class="velocity-bar" aria-hidden="true">
              <span
                v-if="eventSummary.restockAll"
                class="velocity-seg is-restock"
                :style="{
                  width: `${((eventSummary.restockAll / eventSummary.totalAll) * 100).toFixed(1)}%`
                }"
              ></span>
              <span
                v-if="eventSummary.priceAll"
                class="velocity-seg is-price"
                :style="{
                  width: `${((eventSummary.priceAll / eventSummary.totalAll) * 100).toFixed(1)}%`
                }"
              ></span>
              <span
                v-if="eventSummary.soldoutAll"
                class="velocity-seg is-soldout"
                :style="{
                  width: `${((eventSummary.soldoutAll / eventSummary.totalAll) * 100).toFixed(1)}%`
                }"
              ></span>
            </div>
          </div>
          <ElButton
            class="radar-el-btn"
            size="small"
            type="primary"
            plain
            data-nav-view="terminal"
            @click="store.setView('terminal')"
          >
            ← 选机
          </ElButton>
          <ElButton
            class="radar-el-btn"
            size="small"
            data-action="copy-share-url"
            @click="store.copyShareUrl()"
          >
            <ElIcon style="margin-right: 4px"><Share /></ElIcon>
            分享
          </ElButton>
        </div>
      </div>

      <div class="radar-deck-bar">
        <div class="radar-type-tabs" role="group" aria-label="按异动类型快捷筛选">
          <button
            type="button"
            class="radar-type-btn"
            :class="{ 'is-active': r.type === 'all' }"
            data-action="set-radar-type"
            data-radar-type="all"
            :aria-pressed="r.type === 'all'"
            @click="store.patchRadar({ type: 'all' })"
          >
            <span>全部异动</span>
            <strong class="kpi-val num">{{ eventSummary.totalAll }}</strong>
            <span
              v-if="r.window !== '24h' && eventSummary.total24 > 0"
              class="type-24h num"
              title="近 24h 新增"
            >
              +{{ eventSummary.total24 }}
            </span>
          </button>
          <button
            type="button"
            class="radar-type-btn is-ok"
            :class="{ 'is-active': r.type === 'restock' }"
            data-action="set-radar-type"
            data-radar-type="restock"
            :aria-pressed="r.type === 'restock'"
            @click="store.patchRadar({ type: 'restock' })"
          >
            <span>↑ 补货上架</span>
            <strong class="kpi-val num">{{ eventSummary.restockAll }}</strong>
          </button>
          <button
            type="button"
            class="radar-type-btn is-danger"
            :class="{ 'is-active': r.type === 'soldout' }"
            data-action="set-radar-type"
            data-radar-type="soldout"
            :aria-pressed="r.type === 'soldout'"
            @click="store.patchRadar({ type: 'soldout' })"
          >
            <span>↓ 售罄下架</span>
            <strong class="kpi-val num">{{ eventSummary.soldoutAll }}</strong>
          </button>
          <button
            type="button"
            class="radar-type-btn is-price"
            :class="{ 'is-active': r.type === 'price' }"
            data-action="set-radar-type"
            data-radar-type="price"
            :aria-pressed="r.type === 'price'"
            @click="store.patchRadar({ type: 'price' })"
          >
            <span>⇄ 同周期变价</span>
            <strong class="kpi-val num">{{ eventSummary.priceAll }}</strong>
          </button>
        </div>

        <div class="radar-filter-cluster">
          <div class="input-wrap radar-compact-search">
            <ElInput
              class="radar-el-input"
              size="small"
              clearable
              data-radar-search
              :model-value="r.q"
              placeholder="搜商家 / 套餐 / 地区 / 线路…"
              aria-label="搜索异动事件"
              @update:model-value="store.patchRadar({ q: $event })"
            >
              <template #prefix>
                <ElIcon><Search /></ElIcon>
              </template>
            </ElInput>
          </div>

          <ElSegmented
            class="radar-segmented radar-window-toggle"
            size="small"
            aria-label="时间窗口"
            :model-value="r.window"
            :options="radarWindowOptions"
            @change="store.patchRadar({ window: $event })"
          >
            <template #default="{ item }">
              <span data-action="set-radar-window" :data-window="item.value">{{ item.label }}</span>
            </template>
          </ElSegmented>

          <RadarSelect
            variant="mini"
            data-radar-select="region"
            aria-label="按地区筛选异动"
            filterable
            :filtered="r.region !== 'all'"
            :model-value="r.region"
            :options="radarRegionOptions"
            @change="store.patchRadar({ region: $event })"
          />

          <div class="radar-filter-tail">
            <label class="radar-inline-switch">
              <ElSwitch
                size="small"
                data-radar-toggle="savedOnly"
                :model-value="r.savedOnly"
                @change="store.patchRadar({ savedOnly: Boolean($event) })"
              />
              <span>★ 收藏</span>
            </label>

            <ElButton
              v-if="
                r.type !== 'all' ||
                r.window !== '7d' ||
                r.region !== 'all' ||
                r.savedOnly ||
                r.q
              "
              class="radar-el-btn"
              size="small"
              text
              data-action="reset-radar"
              @click="store.resetRadar()"
            >
              <ElIcon style="margin-right: 3px"><RefreshLeft /></ElIcon>
              重置
            </ElButton>

            <span class="radar-hit-count num">
              命中 <strong>{{ filteredEvents.length }}</strong>
            </span>
            <span v-if="coverageNote" class="radar-coverage-note" data-radar-coverage role="status">
              {{ coverageNote }}
            </span>
          </div>
        </div>
      </div>
    </section>

    <section v-if="filteredEvents.length === 0" class="empty-state-card">
      <ElEmpty v-if="store.recentEvents.value.length" description="没有符合这些条件的异动记录。" :image-size="76">
        <ElButton class="radar-el-btn" type="primary" data-action="reset-radar" @click="store.resetRadar()">
          显示全部异动
        </ElButton>
      </ElEmpty>
      <ElEmpty v-else-if="store.isStale.value" description="快照已过期，无法确认近 7 天的库存和价格变化。" :image-size="76">
        <ElButton
          class="radar-el-btn"
          type="primary"
          data-action="refresh-snapshot"
          :loading="store.state.refreshing"
          @click="store.refreshSnapshot({ force: true })"
        >
          重新读取快照
        </ElButton>
      </ElEmpty>
      <ElEmpty v-else description="近 7 天没有记录到补货、售罄或价格变化。" :image-size="76">
        <ElButton class="radar-el-btn" type="primary" data-nav-view="terminal" @click="store.setView('terminal')">
          查看选机列表
        </ElButton>
      </ElEmpty>
    </section>

    <ResultPager :paging="paging" label="异动记录" @change="goToPage" />
    <section v-for="[day, items] in groupedDays" :key="day" class="tape-day-group">
      <div class="tape-day-heading">
        <span>{{ day }}</span>
        <span class="pill num">{{ paging.pages > 1 ? "本页 " : "" }}{{ items.length }} 条记录</span>
      </div>
      <div class="tape-list">
        <table class="radar-tape-table" :aria-label="`${day} 异动记录表`">
          <thead>
            <tr>
              <th scope="col" class="col-tape-time">观测时间</th>
              <th scope="col" class="col-tape-event">异动类型</th>
              <th scope="col" class="col-tape-plan">商家与套餐型号</th>
              <th scope="col" class="col-tape-loc">机房位置</th>
              <th scope="col" class="col-tape-net">回程线路</th>
              <th scope="col" class="col-tape-bw">带宽 / 流量</th>
              <th scope="col" class="col-tape-price">异动价格</th>
              <th scope="col" class="col-tape-status">当前状态</th>
              <th scope="col" class="col-tape-act">操作</th>
            </tr>
          </thead>
          <tbody>
            <template
              v-for="({ ev, plan, meta, loc, route, bw, flips, batch }, idx) in items"
              :key="ev.id || `${ev.productId}-${ev.at}-${idx}`"
            >
            <tr
              class="tape-row"
              :class="[
                meta.rowTone,
                plan ? 'is-clickable' : 'is-offline',
                {
                  'is-currently-unavailable': meta.isCurrentlyUnavailable
                }
              ]"
              :data-action="plan ? 'inspect-plan' : undefined"
              :data-product-id="plan?.id"
              @click="handleTapeRowClick($event, plan)"
            >
              <!-- Time -->
              <td class="col-tape-time">
                <div class="tape-time-stack">
                  <time
                    class="tape-time num"
                    :datetime="ev.at"
                    :title="formatDateTime(ev.at)"
                  >
                    {{ formatClockTime(ev.at) }}
                  </time>
                  <span class="tape-age">
                    {{ meta.ageInfo.label }}
                  </span>
                </div>
              </td>

              <!-- Event type -->
              <td class="col-tape-event">
                <span :class="meta.typeInfo.cls">
                  {{ meta.typeInfo.text }}
                </span>
              </td>

              <!-- Plan -->
              <td class="col-tape-plan">
                <div class="tape-plan-stack">
                  <div class="plan-vendor-row">
                    <strong class="provider-brand" :title="plain(ev.provider)">
                      {{
                        shortProviderLabel(
                          plan?._providerName || ev.provider
                        )
                      }}
                    </strong>
                    <span
                      v-if="plan?._classify?.isResidential"
                      class="net-micro-tag is-home"
                    >
                      真家宽
                    </span>
                    <span
                      v-else-if="plan?._classify?.isNativeIp"
                      class="net-micro-tag is-native"
                    >
                      原生IP
                    </span>
                    <button
                      v-if="meta.affMeta.hasPromo"
                      type="button"
                      class="promo-copy-chip"
                      data-stop-row
                      data-action="copy-promo"
                      :data-promo-code="meta.affMeta.promoCode"
                      :title="`${meta.affMeta.promoLabel} · 点击复制`"
                      @click.stop="
                        store.copyPromoCode(
                          meta.affMeta.promoCode,
                          plan?._providerName || plain(ev.provider)
                        )
                      "
                    >
                      优惠码 {{ meta.affMeta.promoCode }}
                    </button>
                  </div>
                  <div class="tape-plan-title" :title="plain(ev.name)">
                    {{ plain(ev.name) }}
                  </div>
                  <span
                    v-if="flips"
                    class="tape-flip-note num"
                    title="所选时间内补货与售罄来回切换的次数，这里只显示最近一次"
                  >
                    反复上下架 {{ flips }} 次
                  </span>
                </div>
              </td>

              <!-- Location -->
              <td class="col-tape-loc">
                <div
                  v-if="loc.isPending"
                  class="loc-cell is-pending"
                  :title="loc.fullTitle"
                >
                  <div class="loc-primary-row">
                    <span class="iso-code">--</span>
                    <span class="loc-city">待核验</span>
                  </div>
                </div>
                <div
                  v-else
                  class="loc-cell"
                  :title="loc.fullTitle"
                >
                  <div class="loc-primary-row">
                    <span class="iso-code">
                      {{ loc.code }}
                    </span>
                    <strong class="loc-city">
                      {{ loc.primary }}
                    </strong>
                  </div>
                  <span
                    v-if="loc.sub"
                    class="loc-sub"
                  >
                    {{ loc.sub }}
                  </span>
                </div>
              </td>

              <!-- Route -->
              <td class="col-tape-net">
                <div
                  v-if="route.missing"
                  class="route-cell-stack"
                >
                  <span
                    class="spec-line is-missing"
                    title="原套餐快照已下线，历史事件未单独留档回程明细"
                  >
                    下线未留档
                  </span>
                </div>
                <div
                  v-else
                  class="route-cell-stack"
                  :title="route.title"
                >
                  <div class="route-headline-row">
                    <span
                      class="route-headline"
                      :class="`is-${route.headlineTone}`"
                    >
                      {{ route.headline }}
                    </span>
                  </div>
                  <div class="route-chips-row">
                    <span
                      v-for="ch in route.chips"
                      :key="ch.label"
                      :class="routeChipClass(ch.tone)"
                    >
                      {{ ch.label }}
                    </span>
                  </div>
                </div>
              </td>

              <!-- Bandwidth -->
              <td class="col-tape-bw">
                <div
                  v-if="bw.live"
                  class="bw-stack"
                >
                  <span
                    v-if="bw.sp.bw"
                    class="bw-highlight num"
                    :title="bw.sp.compactNet"
                  >
                    {{ bw.sp.bw }}
                  </span>
                  <span
                    v-else-if="bw.sp.fallbackNet"
                    class="spec-line"
                    :title="bw.sp.fallbackNet"
                  >
                    {{ bw.sp.fallbackNet }}
                  </span>
                  <span v-else class="spec-line is-missing">未标明</span>

                  <span
                    v-if="bw.sp.isUnlimited"
                    class="traffic-unlimited"
                  >
                    不限流量
                  </span>
                  <span
                    v-else-if="bw.sp.traffic"
                    class="spec-line is-sub num"
                    :title="bw.rawTraffic"
                  >
                    {{ bw.sp.traffic }}
                  </span>
                </div>
                <div
                  v-else-if="bw.speed"
                  class="bw-stack"
                >
                  <span class="bw-highlight num">
                    {{ bw.speed }}
                  </span>
                </div>
                <div v-else class="bw-stack">
                  <span
                    class="spec-line is-missing"
                    title="原套餐快照已下线，历史事件未单独留档带宽与流量"
                  >
                    下线未留档
                  </span>
                </div>
              </td>

              <!-- Price -->
              <td class="col-tape-price">
                <div class="tape-price-stack num">
                  <strong class="tape-price-curr" :title="plain(ev.price)">
                    {{ formatPriceLabel(ev) }}
                  </strong>
                  <span v-if="ev.type === 'price' && ev.previousPrice" class="tape-price-prev">
                    原
                    <span class="price-old num" :title="plain(ev.previousPrice)">
                      {{
                        formatPriceLabel({
                          ...ev,
                          price: ev.previousPrice,
                          priceValue: ev.previousPriceValue
                        })
                      }}
                    </span>
                  </span>
                  <span
                    v-else-if="ev.type === 'restock' && Number.isInteger(ev.stockCount)"
                    class="tape-stock-note num"
                  >
                    观测余 {{ ev.stockCount }}
                  </span>
                  <span
                    v-else-if="meta.cnyEquiv"
                    class="price-sub num"
                  >
                    {{ meta.cnyEquiv }}
                  </span>
                </div>
              </td>

              <!-- Current Status -->
              <td class="col-tape-status">
                <template v-if="plan">
                  <span
                    v-if="plan.status === 'available' && meta.checkOrder"
                    class="pill pill-warn tape-status-pill"
                  >
                    待核验
                  </span>
                  <span
                    v-else-if="plan.status === 'available'"
                    class="pill pill-ok tape-status-pill num"
                  >
                    <span
                      class="radar-ping-dot"
                      style="width: 6px; height: 6px"
                      aria-hidden="true"
                    ></span>
                    仍可购{{
                      plan._isExactStock
                        ? ` · 余${plan.stockCount}`
                        : ""
                    }}
                  </span>
                  <span
                    v-else-if="plan.status === 'unavailable'"
                    class="pill pill-neutral tape-status-pill"
                  >
                    已售罄
                  </span>
                  <span v-else class="pill pill-neutral tape-status-pill">状态未公开</span>
                </template>
                <span
                  v-else
                  class="pill pill-neutral pill-outline tape-status-pill"
                  title="该套餐已从商家公开目录移除，此处保留历史异动快照"
                >
                  快照已下线
                </span>
              </td>

              <!-- Actions -->
              <td class="col-tape-act">
                <div class="row-actions" data-stop-row @click.stop>
                  <ElButton
                    v-if="plan"
                    size="small"
                    type="primary"
                    plain
                    class="radar-el-btn"
                    data-action="inspect-plan"
                    :data-product-id="plan.id"
                    @click.stop="store.openInspector(plan.id)"
                  >
                    证据
                  </ElButton>
                  <a
                    v-if="meta.orderHref"
                    class="btn-buy-cta"
                    :class="{ 'is-verify': meta.checkOrder }"
                    :aria-label="`${meta.checkOrder ? '去官网核验' : '前往官方订购页'}：${plain(ev.name)}`"
                    style="height: 26px; padding: 0 9px; font-size: 11px"
                    :href="meta.orderHref"
                    target="_blank"
                    rel="sponsored nofollow noopener noreferrer"
                    @click.stop
                  >
                    {{ meta.checkOrder ? "核验" : "直达" }} ↗
                  </a>
                  <span v-else class="spec-line is-missing">—</span>
                </div>
              </td>
            </tr>
            <tr v-if="batch" class="tape-batch-row">
              <td colspan="9">
                <button
                  type="button"
                  class="btn btn-xs btn-ghost"
                  data-action="toggle-event-batch"
                  :aria-expanded="String(batch.open)"
                  @click="toggleBatch(batch.key)"
                >
                  {{
                    batch.open
                      ? "收起同一轮的其余记录"
                      : `${shortProviderLabel(plan?._providerName || ev.provider)} 同一轮还有 ${batch.hidden} 款 · 展开`
                  }}
                </button>
              </td>
            </tr>
            </template>
          </tbody>
        </table>
      </div>
    </section>
    <ResultPager :paging="paging" label="异动记录" bottom @change="goToPage" />
  </template>
</template>
