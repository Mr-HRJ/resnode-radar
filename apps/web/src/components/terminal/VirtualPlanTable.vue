<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElButton, ElIcon } from "element-plus";
import { Star, StarFilled, Switch } from "@element-plus/icons-vue";
import { useWindowVirtualizer } from "@tanstack/vue-virtual";
import {
  getAffiliateMeta,
  plain,
  safeUrl
} from "@resnode-radar/contracts";
import PlanStock from "./PlanStock.vue";
import PlanTagBadge from "../icons/PlanTagBadge.vue";
import PlanCard from "./PlanCard.vue";
import {
  buildPriceMeta,
  needsOrderCheck,
  recentPlanEvent,
  resolveDealBadge,
  renderSpecsParts,
  resolveGoHref,
  roleSolidBadgeClass,
  routeChipClass,
  shortProviderLabel
} from "../../utils/plan-presenters.js";

const MIN_CARD_WIDTH = 310;
const CARD_GAP = 12;

const props = defineProps({
  items: {
    type: Array,
    required: true
  },
  store: {
    type: Object,
    required: true
  },
  isTableMode: {
    type: Boolean,
    default: true
  },
  viewportWidth: {
    type: Number,
    default: 1280
  }
});

const containerRef = ref(null);
const scrollMargin = ref(0);
const measuredContainerWidth = ref(0);
let containerObserver = null;

function updateScrollMargin() {
  const el = containerRef.value;
  if (!el || typeof el.getBoundingClientRect !== "function") return;
  const rect = el.getBoundingClientRect();
  const scrollY = globalThis.window?.scrollY || 0;
  const nextMargin = Math.max(0, Math.round(rect.top + scrollY));
  if (Math.abs(nextMargin - scrollMargin.value) > 1) {
    scrollMargin.value = nextMargin;
  }
}

function syncContainerWidth() {
  const el = containerRef.value;
  if (!el) return;
  const width = Math.round(el.clientWidth || el.getBoundingClientRect?.().width || 0);
  if (width > 0 && width !== measuredContainerWidth.value) {
    measuredContainerWidth.value = width;
    updateScrollMargin();
  }
}

onMounted(() => {
  syncContainerWidth();
  updateScrollMargin();
  if (typeof globalThis.ResizeObserver === "function" && containerRef.value) {
    containerObserver = new globalThis.ResizeObserver(() => {
      syncContainerWidth();
    });
    containerObserver.observe(containerRef.value);
  }
  globalThis.window?.addEventListener?.("resize", syncContainerWidth, { passive: true });
});

onBeforeUnmount(() => {
  containerObserver?.disconnect?.();
  containerObserver = null;
  globalThis.window?.removeEventListener?.("resize", syncContainerWidth);
});

const effectiveContainerWidth = computed(() => {
  if (measuredContainerWidth.value > 0) return measuredContainerWidth.value;
  return Math.min(1528, Math.max(280, (props.viewportWidth || 1280) - 24));
});

const resolvedColumns = computed(() => {
  if (props.isTableMode) return 1;
  const w = effectiveContainerWidth.value;
  if (w < MIN_CARD_WIDTH * 2 + CARD_GAP) return 1;
  return Math.max(1, Math.floor((w + CARD_GAP) / (MIN_CARD_WIDTH + CARD_GAP)));
});

const virtualRowCount = computed(() => {
  if (props.isTableMode) return props.items.length;
  const cols = resolvedColumns.value;
  return Math.ceil(props.items.length / cols);
});

const virtualizerOptions = computed(() => ({
  count: virtualRowCount.value,
  getItemKey: (index) =>
    props.isTableMode
      ? props.items[index]?.id ?? `row-${index}`
      : `grid-${resolvedColumns.value}-${index}`,
  // Only estimate unseen rows. A first measurement during a breakpoint change can be over twice as tall.
  estimateSize: () => (props.isTableMode ? 76 : 272),
  overscan: props.isTableMode ? 8 : 4,
  scrollMargin: scrollMargin.value,
  initialRect: { width: 1280, height: 896 },
  measureElement: (element, entry, instance) => {
    const boxSize = entry?.borderBoxSize?.[0]?.blockSize;
    const rectHeight =
      typeof boxSize === "number" && boxSize > 0
        ? boxSize
        : element?.getBoundingClientRect?.().height || 0;
    if (rectHeight > 0) return Math.ceil(rectHeight);
    return instance.options.estimateSize(instance.indexFromElement(element));
  }
}));

const rowVirtualizer = useWindowVirtualizer(virtualizerOptions);

// An explicit virtualizer command takes precedence over pending row-height corrections.
function scrollToStart(inset) {
  updateScrollMargin();
  rowVirtualizer.value.scrollToOffset(Math.max(0, scrollMargin.value - inset));
}

defineExpose({ scrollToStart });

function bindMeasureRef(el) {
  rowVirtualizer.value.measureElement(el);
}

watch(
  () => [
    props.isTableMode,
    resolvedColumns.value,
    measuredContainerWidth.value,
    props.items.length,
    props.store.state.specsExpanded,
    props.store.state.shopsExpanded
  ],
  async () => {
    await nextTick();
    updateScrollMargin();
    rowVirtualizer.value.measure();
  }
);

const virtualRows = computed(() => rowVirtualizer.value.getVirtualItems());
const totalSize = computed(() => rowVirtualizer.value.getTotalSize());

const paddingTop = computed(() => {
  const rows = virtualRows.value;
  if (!rows.length) return 0;
  return Math.max(0, rows[0].start - scrollMargin.value);
});

const paddingBottom = computed(() => {
  const rows = virtualRows.value;
  if (!rows.length) return 0;
  const lastEnd = rows[rows.length - 1].end - scrollMargin.value;
  return Math.max(0, totalSize.value - lastEnd);
});

const priceSorted = computed(
  () =>
    props.store.state.filters.sort === "cny-asc" ||
    props.store.state.filters.sort === "cny-desc"
);
const priceArrow = computed(() =>
  props.store.state.filters.sort === "cny-asc"
    ? "↑"
    : props.store.state.filters.sort === "cny-desc"
      ? "↓"
      : "↕"
);
const stockSorted = computed(() => props.store.state.filters.sort === "stock-desc");
const stockArrow = computed(() => (stockSorted.value ? "↓" : "↕"));

function handleSortCol(col) {
  const cur = props.store.state.filters.sort;
  if (col === "price") {
    props.store.updateFilters({ sort: cur === "cny-asc" ? "cny-desc" : "cny-asc" });
  } else if (col === "stock") {
    props.store.updateFilters({ sort: cur === "stock-desc" ? "recommended" : "stock-desc" });
  }
}

function getRouteChips(plan) {
  const rp = plan._classify.routeProfile || { chips: [] };
  const chips = [...(rp.chips || [])];
  if (plan._isSnapshot && !chips.some((ch) => ch.label === "快照")) {
    chips.push({ label: "快照", tone: "warn" });
  }
  return chips.slice(0, 3);
}

const affCache = new Map();

function getAffMeta(plan) {
  const pid = plan?._providerId || plan?.providerId || "";
  if (!pid) return { hasPromo: false, promoCode: "", promoLabel: "" };
  let meta = affCache.get(pid);
  if (!meta) {
    meta = getAffiliateMeta(pid);
    affCache.set(pid, meta);
  }
  return meta;
}

function getOrderHref(plan) {
  const raw = safeUrl(plan?.orderUrl);
  if (!raw) return "";
  return resolveGoHref(plan._providerId || plan.providerId || plan, {
    targetUrl: raw,
    productId: plan.id || "",
    src: "table"
  });
}

// Normalize display fields once per plan, independent of scrolling, selection and the clock.
// New snapshots and FX expiry replace the plan objects, so old entries can be collected.
const displayCache = new WeakMap();
function getDisplay(plan) {
  let display = displayCache.get(plan);
  if (!display) {
    display = {
      specs: renderSpecsParts(plan),
      price: buildPriceMeta(plan),
      routeChips: getRouteChips(plan),
      orderHref: getOrderHref(plan),
      aff: getAffMeta(plan)
    };
    displayCache.set(plan, display);
  }
  return display;
}

const tableRows = computed(() => virtualRows.value.map(({ index }) => {
  const plan = props.items[index];
  const now = props.store.nowMs.value;
  return {
    index,
    plan,
    display: getDisplay(plan),
    deal: resolveDealBadge(plan, props.store.state.filters.deal),
    event: recentPlanEvent(plan, now),
    checkOrder: needsOrderCheck(plan, now, props.store.isStale.value)
  };
}));

function handleRowClick(event, planId) {
  if (event?.target?.closest?.("[data-stop-row]")) return;
  props.store.openInspector(planId);
}

function cardsForVirtualRow(rowIndex) {
  const cols = resolvedColumns.value;
  const start = rowIndex * cols;
  return props.items.slice(start, start + cols);
}
</script>

<template>
  <div ref="containerRef">
    <!-- Desktop 8-column virtualized table -->
    <div v-if="isTableMode" class="table-shell">
      <table
        class="terminal-table"
        aria-label="实时库存套餐列表"
        :aria-rowcount="items.length + 1"
      >
        <thead>
          <tr>
            <th class="col-plan">类型 / 商家与套餐</th>
            <th class="col-loc">机房位置</th>
            <th class="col-net">回程线路</th>
            <th class="col-hw">核心配置</th>
            <th class="col-bw">带宽 / 流量</th>
            <th class="col-price col-num" :aria-sort="priceSorted ? (priceArrow === '↑' ? 'ascending' : 'descending') : undefined">
              <button
                type="button"
                class="th-sort-btn"
                :class="{ 'is-sorted': priceSorted }"
                data-action="sort-col"
                data-sort-col="price"
                @click="handleSortCol('price')"
              >
                <span>价格 / 月均</span><span class="mono" aria-hidden="true">{{ priceArrow }}</span>
              </button>
            </th>
            <th class="col-stock" :aria-sort="stockSorted ? 'descending' : undefined">
              <button
                type="button"
                class="th-sort-btn"
                :class="{ 'is-sorted': stockSorted }"
                data-action="sort-col"
                data-sort-col="stock"
                @click="handleSortCol('stock')"
              >
                <span>库存</span><span class="mono" aria-hidden="true">{{ stockArrow }}</span>
              </button>
            </th>
            <th class="col-act col-num">操作</th>
          </tr>
        </thead>

        <tbody>
          <tr v-if="paddingTop > 0" aria-hidden="true" class="virtual-spacer-row">
            <td colspan="8" :style="{ height: `${paddingTop}px`, padding: 0, border: 0 }"></td>
          </tr>

          <tr
            v-for="{ index, plan, display, deal, event, checkOrder } in tableRows"
            :key="plan.id"
            :ref="bindMeasureRef"
            :data-index="index"
            :aria-rowindex="index + 2"
            :class="{
              'is-inspected': store.state.inspectId === plan.id,
              'is-soldout': plan.status === 'unavailable',
              'is-home-row': plan._classify.isResidential
            }"
            data-action="inspect-plan"
            :data-product-id="plan.id"
            @click="handleRowClick($event, plan.id)"
          >
            <!-- Col 1: Plan & vendor -->
            <td class="col-plan">
              <div class="plan-cell-split">
                <span
                  :class="[
                    roleSolidBadgeClass(plan._classify.ipTier.tone),
                    'role-pill-fixed'
                  ]"
                >
                  {{ plan._classify.ipTier.label }}
                </span>
                <div class="plan-main-stack">
                  <div class="plan-vendor-row">
                    <PlanTagBadge
                      v-if="deal"
                      :tag="deal.tag"
                      interactive
                      :is-active-filter="deal.isActiveFilter"
                      @select="store.toggleDealFilter($event)"
                    />
                    <strong
                      class="provider-brand"
                      :title="plan._providerName"
                    >
                      {{ shortProviderLabel(plan._providerName) }}
                    </strong>
                    <span
                      v-if="event"
                      :class="event.cls"
                      style="height: 19px; padding: 0 5px"
                      :title="event.title"
                    >
                      {{ event.text }}
                    </span>
                    <button
                      v-if="display.aff.hasPromo"
                      type="button"
                      class="promo-copy-chip"
                      data-stop-row
                      data-action="copy-promo"
                      :data-promo-code="display.aff.promoCode"
                      :title="`${display.aff.promoLabel} · 点击复制`"
                      @click.stop="
                        store.copyPromoCode(
                          display.aff.promoCode,
                          plan._providerName
                        )
                      "
                    >
                      优惠码 {{ display.aff.promoCode }}
                    </button>
                  </div>
                  <button
                    type="button"
                    class="plan-title plan-title-btn"
                    data-stop-row
                    data-action="inspect-plan-title"
                    :data-product-id="plan.id"
                    :title="plain(plan.name)"
                    :aria-label="`查看套餐证据详情：${plain(plan.name)}`"
                    @click.stop="store.openInspector(plan.id)"
                  >
                    {{ plain(plan.name) }}
                  </button>
                </div>
              </div>
            </td>

            <!-- Col 2: Location -->
            <td class="col-loc">
              <div
                v-if="plan._location?.isPending"
                class="loc-cell is-pending"
                :title="plan._location?.fullTitle || '地区待核验'"
              >
                <div class="loc-primary-row">
                  <span class="iso-code">--</span>
                  <span class="loc-city">待核验</span>
                </div>
              </div>
              <div
                v-else
                class="loc-cell"
                :title="plan._location.fullTitle"
              >
                <div class="loc-primary-row">
                  <span class="iso-code">{{ plan._location.code }}</span>
                  <strong class="loc-city">{{ plan._location.primary }}</strong>
                </div>
                <span v-if="plan._location.sub" class="loc-sub">
                  {{ plan._location.sub }}
                </span>
              </div>
            </td>

            <!-- Col 3: Route hierarchy -->
            <td class="col-net">
              <div
                class="route-cell-stack"
                :title="
                  plain(plan.route) ||
                  plan._classify.routeProfile?.headline ||
                  '国际标准互联'
                "
              >
                <div class="route-headline-row">
                  <span
                    class="route-headline"
                    :class="`is-${plan._classify.routeProfile?.headlineTone || 'intl'}`"
                  >
                    {{ plan._classify.routeProfile?.headline || "国际标准互联" }}
                  </span>
                </div>
                <div class="route-chips-row">
                  <span
                    v-for="ch in display.routeChips"
                    :key="ch.label"
                    :class="routeChipClass(ch.tone)"
                  >
                    {{ ch.label }}
                  </span>
                </div>
              </div>
            </td>

            <!-- Col 4: Hardware -->
            <td class="col-hw">
              <div class="hw-stack">
                <span
                  v-if="display.specs.hwChipText"
                  class="hw-chip num"
                  :title="display.specs.fullHw"
                >
                  {{ display.specs.hwChipText }}
                </span>
                <span v-else class="spec-line is-missing">未标明</span>
                <span
                  v-if="display.specs.hwSub"
                  class="hw-sub"
                  :title="display.specs.fullHw"
                >
                  {{ display.specs.hwSub }}
                </span>
              </div>
            </td>

            <!-- Col 5: Bandwidth & Traffic -->
            <td class="col-bw">
              <div class="bw-stack">
                <span
                  v-if="display.specs.bw"
                  class="bw-highlight num"
                  :title="display.specs.compactNet"
                >
                  {{ display.specs.bw }}
                </span>
                <span
                  v-else-if="display.specs.fallbackNet"
                  class="spec-line"
                  :title="display.specs.fallbackNet"
                >
                  {{ display.specs.fallbackNet }}
                </span>
                <span v-else class="spec-line is-missing">未标明</span>

                <span
                  v-if="display.specs.isUnlimited"
                  class="traffic-unlimited"
                >
                  不限流量
                </span>
                <span
                  v-else-if="display.specs.traffic"
                  class="spec-line is-sub num"
                  :title="plan._specs.traffic"
                >
                  {{ display.specs.traffic }}
                </span>
              </div>
            </td>

            <!-- Col 6: Price -->
            <td class="col-price">
              <div class="price-stack">
                <span
                  class="price-primary num"
                  :class="{
                    'is-promo price-promo-pulse': display.price.isPromo
                  }"
                  :title="plan._pricing.originalLabel"
                >
                  {{ plan._pricing.displayLabel }}
                </span>
                <span
                  class="num"
                  :class="display.price.subClass"
                  :title="display.price.subTitle"
                >
                  {{ display.price.cnyDisplay }}
                </span>
              </div>
            </td>

            <!-- Col 7: Stock evidence -->
            <td class="col-stock">
              <PlanStock :plan="plan" :needs-check="checkOrder" />
            </td>

            <!-- Col 8: Actions -->
            <td class="col-act">
              <div class="row-actions" data-stop-row @click.stop>
                <ElButton
                  size="small"
                  class="radar-row-btn btn btn-icon btn-xs btn-star"
                  :class="{
                    'is-active': store.state.savedKeys.has(plan._key)
                  }"
                  data-action="toggle-save"
                  :data-key="plan._key"
                  :aria-label="
                    store.state.savedKeys.has(plan._key) ? '取消收藏' : '收藏套餐'
                  "
                  :aria-pressed="
                    String(store.state.savedKeys.has(plan._key))
                  "
                  :title="
                    store.state.savedKeys.has(plan._key) ? '取消收藏' : '收藏'
                  "
                  @click.stop="store.toggleSave(plan._key)"
                >
                  <ElIcon class="row-act-icon" aria-hidden="true">
                    <StarFilled v-if="store.state.savedKeys.has(plan._key)" />
                    <Star v-else />
                  </ElIcon>
                </ElButton>
                <ElButton
                  size="small"
                  class="radar-row-btn btn btn-icon btn-xs"
                  :class="{
                    'is-active': store.state.compareKeys.includes(plan._key)
                  }"
                  data-action="toggle-compare"
                  :data-key="plan._key"
                  :aria-label="
                    store.state.compareKeys.includes(plan._key)
                      ? '移出对比'
                      : '加入对比'
                  "
                  :aria-pressed="
                    String(store.state.compareKeys.includes(plan._key))
                  "
                  :title="
                    store.state.compareKeys.includes(plan._key)
                      ? '移出对比'
                      : '加入对比'
                  "
                  @click.stop="store.toggleCompare(plan._key)"
                >
                  <ElIcon class="row-act-icon" aria-hidden="true"><Switch /></ElIcon>
                </ElButton>
                <a
                  v-if="display.orderHref"
                  class="btn-buy-cta"
                  :href="display.orderHref"
                  target="_blank"
                  rel="sponsored nofollow noopener noreferrer"
                  :class="{ 'is-verify': checkOrder }"
                  :aria-label="`${checkOrder ? '去官网核验' : '直达官方订购页'}：${plain(plan.name)}`"
                  @click.stop
                >
                  {{ checkOrder ? "核验" : "直达" }} ↗
                </a>
                <ElButton
                  v-else
                  size="small"
                  class="radar-row-btn btn btn-xs"
                  data-action="inspect-plan"
                  :data-product-id="plan.id"
                  @click.stop="store.openInspector(plan.id)"
                >
                  详情
                </ElButton>
              </div>
            </td>
          </tr>

          <tr v-if="paddingBottom > 0" aria-hidden="true" class="virtual-spacer-row">
            <td
              colspan="8"
              :style="{ height: `${paddingBottom}px`, padding: 0, border: 0 }"
            ></td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Card grid virtualized mode (mobile & desktop grid toggle) -->
    <div v-else class="virtual-card-list" data-plan-grid :data-virtual-cols="resolvedColumns">
      <div v-if="paddingTop > 0" aria-hidden="true" :style="{ height: `${paddingTop}px` }"></div>
      <div
        v-for="vRow in virtualRows"
        :key="`grid-row-${resolvedColumns}-${vRow.index}`"
        :ref="bindMeasureRef"
        :data-index="vRow.index"
        class="virtual-card-row"
      >
        <div
          class="plan-grid virtual-card-block"
          :style="{ '--virtual-columns': resolvedColumns }"
        >
          <PlanCard
            v-for="plan in cardsForVirtualRow(vRow.index)"
            :key="plan.id"
            :plan="plan"
            :store="store"
          />
        </div>
      </div>
      <div
        v-if="paddingBottom > 0"
        aria-hidden="true"
        :style="{ height: `${paddingBottom}px` }"
      ></div>
    </div>
  </div>
</template>
