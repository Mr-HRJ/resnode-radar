<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { ElButton, ElIcon, ElInput, ElSegmented, ElSwitch } from "element-plus";
import { ArrowDown, Filter, RefreshLeft, Search, Share } from "@element-plus/icons-vue";
import {
  BANDWIDTH_OPTIONS,
  BUDGET_OPTIONS,
  CPU_OPTIONS,
  CYCLE_OPTIONS,
  DEFAULT_FILTERS,
  DISK_OPTIONS,
  MACRO_REGIONS,
  MEMORY_OPTIONS,
  OPT_OPTIONS,
  PLAN_TAG_DEFS,
  PLAN_TAG_ORDER,
  ROUTE_OPTIONS,
  SHOP_TAG_DEFS,
  SHOP_TAG_ORDER,
  SORT_OPTIONS,
  TRAFFIC_OPTIONS,
  fxFreshness,
  listActiveFilterBadges,
  matchesSearchTerms,
  normalizeSearch,
  rankProviderFacets,
  searchTerms
} from "@resnode-radar/contracts";
import TagSvgIcon from "../icons/TagSvgIcon.vue";
import ShopTagBadge from "../icons/ShopTagBadge.vue";
import RadarSelect from "../ui/RadarSelect.vue";
import FilterChips from "./FilterChips.vue";
import { shortProviderLabel } from "../../utils/plan-presenters.js";

const props = defineProps({
  store: {
    type: Object,
    required: true
  },
  facets: {
    type: Object,
    required: true
  },
  matchedCount: {
    type: Number,
    default: 0
  },
  viewportWidth: {
    type: Number,
    default: 1280
  }
});

const shopSearchRef = ref(null);
const mobileSheetRef = ref(null);
let mobileRailOpenerEl = null;
const f = computed(() => props.store.state.filters);
const tracks = [
  ["all", "全部", "全部定位"],
  ["home", "真家宽", "真家宽 / 双ISP"],
  ["cn-opt", "CN优化", "CN优化直连"],
  ["landing", "纯落地", "国际纯落地"],
  ["vps", "机房VPS", "机房VPS"]
];

const regionSelectOptions = computed(() =>
  MACRO_REGIONS.map((r) => {
    if (r.value === "all") {
      return { value: "all", label: "全部地区", text: "全部地区" };
    }
    const code = r.value === "MULTI" ? "GL" : r.value === "APAC" ? "AP" : r.value;
    const count = props.facets.regions.get(r.value) || 0;
    return {
      value: r.value,
      code,
      text: r.label,
      count,
      label: `${code} · ${r.label} (${count})`
    };
  })
);

const budgetSelectOptions = computed(() => {
  const opts = BUDGET_OPTIONS.map((b) => ({
    value: b.value,
    label: b.value === "all" ? "预算不限" : b.label
  }));
  if (hasCustomBudget.value) {
    return [{ value: "custom", label: "自定义金额", disabled: true }, ...opts];
  }
  return opts;
});

const cycleSelectOptions = computed(() =>
  CYCLE_OPTIONS.map((c) => ({ value: c.value, label: c.label }))
);

const optChoices = [
  ["all", "不限"],
  ["3net", "三网"],
  ["2net", "双网+"],
  ["opt", "有优化"],
  ["intl", "无优化"],
  ["native", "原生/双ISP"]
];

const statusSelectOptions = [
  { value: "available", label: "状态: 在售现货" },
  { value: "all", label: "状态: 含缺货全部" },
  { value: "unavailable", label: "状态: 仅看缺货" },
  { value: "unknown", label: "库存状态未知" }
];

const sortSelectOptions = computed(() =>
  SORT_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))
);

const mobileProviderOptions = computed(() => [
  { value: "all", label: "全部品牌（常用商家优先）", text: "全部品牌（常用商家优先）" },
  ...eligibleShops.value.map((s) => ({
    value: s.provider.id,
    code: s.primaryTag ? s.primaryTag.shortLabel : "",
    text: s.provider.name,
    count: s.total === 0 ? "待核验" : s.count,
    label: `${s.primaryTag ? `[${s.primaryTag.shortLabel}] ` : ""}${s.provider.name} (${
      s.total === 0 ? "待核验" : s.count
    })`
  }))
]);

const layoutSegmentedOptions = [
  { label: "列表", value: "table" },
  { label: "卡片", value: "grid" }
];
const fx = computed(() => {
  const payload = props.store.rawPayload.value;
  return payload ? fxFreshness(payload.exchangeRates, props.store.nowMs.value) : { valid: true };
});

// Zero-count highlight chips stay clickable (0-result conflict attribution still works) but render muted.
function dealPillExtraClass(key) {
  const empty = props.facets.deals?.get(key) ? "" : " is-empty";
  return `deal-pill is-${PLAN_TAG_DEFS[key].tone}${f.value.deal === key ? "" : empty}`;
}

const activeBadges = computed(() => listActiveFilterBadges(f.value));

const rankedShops = computed(() =>
  rankProviderFacets(props.store.catalogShops.value, props.facets.providerCounts)
);

const collapsedShopLimit = computed(() => {
  const w = props.viewportWidth;
  // Leave room for a readable brand name beside each tag and count.
  return Math.max(3, Math.min(8, Math.floor((w - 300) / 155)));
});

const eligibleShops = computed(() =>
  rankedShops.value.filter(
    (s) => s.count > 0 || (s.isHot && s.total === 0) || s.provider.id === f.value.provider
  )
);

const displayedShops = computed(() => {
  const limit = collapsedShopLimit.value;
  let list = eligibleShops.value.slice(0, limit);
  if (f.value.provider !== "all" && !list.some((s) => s.provider.id === f.value.provider)) {
    const selectedItem = rankedShops.value.find((s) => s.provider.id === f.value.provider);
    if (selectedItem) {
      list = [...list.slice(0, Math.max(1, limit - 1)), selectedItem];
    }
  }
  return list.map((shop) => ({ ...shop, displayTag: resolveShopDisplayTag(shop) }));
});

const activeTagTabKey = computed(() => {
  const tab = props.store.state.shopTab || "all";
  return tab.startsWith("tag:") ? tab.slice(4) : null;
});

const tagTabCounts = computed(() => {
  const counts = new Map(SHOP_TAG_ORDER.map((k) => [k, 0]));
  for (const item of eligibleShops.value) {
    for (const t of item.shopTags || []) {
      if (counts.has(t.key)) counts.set(t.key, counts.get(t.key) + 1);
    }
  }
  return counts;
});

const matchingShops = computed(() => {
  const shopTab = props.store.state.shopTab || "all";
  const tagKey = activeTagTabKey.value;
  const shopTokens = searchTerms(props.store.state.shopQuery);

  return eligibleShops.value.filter((item) => {
    if (tagKey) {
      if (!(item.shopTags || []).some((t) => t.key === tagKey)) return false;
    } else if (shopTab === "home") {
      if (!(item.provider.features || []).some((ft) => /家宽|双\s*ISP/i.test(ft))) return false;
    } else if (shopTab === "cn") {
      if (!(item.provider.features || []).includes("CN优化线路")) return false;
    } else if (shopTab === "landing") {
      if (!(item.provider.features || []).some((ft) => /纯落地|性能/i.test(ft))) return false;
    }

    if (shopTokens.length === 0) return true;
    const { provider, shopTags = [] } = item;
    const tagSearchTerms = shopTags.flatMap((t) => [
      t.shortLabel,
      t.label,
      ...(t.searchAliases || [])
    ]);
    const text = normalizeSearch(
      [
        provider.id,
        provider.name,
        ...(provider.aliases || []),
        shortProviderLabel(provider.name),
        ...tagSearchTerms
      ].join(" ")
    );
    return matchesSearchTerms(text, shopTokens);
  });
});

const hasCustomBudget = computed(() => Boolean(f.value.minPrice || f.value.maxPrice));
// Filters that live inside the collapsed panel; the toggle shows how many are active.
const PANEL_FILTER_KEYS = new Set([
  "priceRange",
  "traffic",
  "bandwidth",
  "cpu",
  "memory",
  "disk",
  "opt",
  "exactOnly",
  "noNat",
  "noSnapshot"
]);
const panelFilterCount = computed(
  () =>
    activeBadges.value.filter(({ key }) => PANEL_FILTER_KEYS.has(key)).length +
    (["available", "all"].includes(f.value.status) ? 0 : 1)
);

function fPillClass(isActive, isDefaultOption = false, extra = "") {
  const base = ["f-pill"];
  if (extra) base.push(extra);
  if (isActive) {
    base.push(isDefaultOption ? "is-all-default" : "is-active");
  }
  return base.join(" ");
}

function resolveShopDisplayTag(shop, preferredTagKey = null) {
  const { primaryTag = null, shopTags = [] } = shop;
  const displayTag = preferredTagKey
    ? shopTags.find((t) => t.key === preferredTagKey) || primaryTag
    : primaryTag;
  if (!displayTag) return null;
  const reason =
    shopTags.length > 1
      ? shopTags.map((t) => `【${t.shortLabel}】${t.reason}`).join("；")
      : displayTag.reason;
  return { ...displayTag, reason };
}

function formatShopTooltip(shop) {
  const { provider, count, total, shopTags = [] } = shop;
  const parts = [
    provider.name,
    total === 0 ? "尚无可核验套餐，库存待确认" : `${count} 款匹配套餐`
  ];
  if (shopTags.length > 0) {
    parts.push(shopTags.map((t) => `${t.label}：${t.reason}`).join("；"));
  }
  return parts.join(" · ");
}

async function handleSelectProvider(providerId) {
  const cur = f.value.provider;
  props.store.updateFilters({
    provider: providerId !== "all" && cur === providerId ? "all" : providerId
  });
  if (props.store.state.shopsExpanded) {
    props.store.toggleShopsExpanded();
    await nextTick();
    globalThis.document?.querySelector?.("[data-action='toggle-shops-expand']")?.focus?.();
  }
}

async function handleToggleShops() {
  props.store.toggleShopsExpanded();
  await nextTick();
  if (props.store.state.shopsExpanded) {
    shopSearchRef.value?.focus?.();
  } else {
    globalThis.document?.querySelector?.("[data-action='toggle-shops-expand']")?.focus?.();
  }
}

async function handleClearShopSearch() {
  props.store.setShopQuery("");
  await nextTick();
  shopSearchRef.value?.focus?.();
}

function toggleValueFilter(key, val) {
  if (!Object.hasOwn(DEFAULT_FILTERS, key)) return;
  const cur = f.value[key];
  props.store.updateFilters({ [key]: val !== "all" && cur === val ? "all" : val });
}

function handleBudgetPill(val) {
  const cur = f.value.budget;
  const next =
    val !== "all" && cur === val && !f.value.minPrice && !f.value.maxPrice ? "all" : val;
  props.store.updateFilters({ budget: next, minPrice: "", maxPrice: "" });
}

function clearBadgeFilter(badgeKey) {
  if (badgeKey === "priceRange") {
    props.store.updateFilters({ minPrice: "", maxPrice: "", budget: "all" });
  } else if (Object.hasOwn(DEFAULT_FILTERS, badgeKey)) {
    props.store.updateFilters({ [badgeKey]: DEFAULT_FILTERS[badgeKey] });
  }
}

let suppressMobileEscBubble = false;
let suppressDesktopEscBubble = false;

let desktopComposingTarget = null;
let mobileComposingTarget = null;

function isImeKeyEvent(event, kind) {
  if (event?.isComposing || event?.key === "Process" || event?.keyCode === 229) {
    return true;
  }
  const activeTarget = kind === "desktop" ? desktopComposingTarget : mobileComposingTarget;
  if (!activeTarget) return false;
  if (!activeTarget.isConnected || (event?.target && event.target !== activeTarget)) {
    if (kind === "desktop") desktopComposingTarget = null;
    else mobileComposingTarget = null;
    return false;
  }
  return event?.target === activeTarget;
}

function resolveSelectCombobox(target) {
  const selectRoot = target?.closest?.(".el-select");
  if (!selectRoot) return null;
  return target?.getAttribute?.("role") === "combobox"
    ? target
    : selectRoot.querySelector?.("[role='combobox']");
}

function handleDesktopDockKeydownCapture(event) {
  suppressDesktopEscBubble = false;
  if (isImeKeyEvent(event, "desktop")) {
    if (event.key === "Escape" || event.code === "Escape") {
      suppressDesktopEscBubble = true;
    }
    return;
  }
  if (event.key !== "Escape") return;
  const combobox = resolveSelectCombobox(event.target);
  if (!combobox) return;
  if (combobox.getAttribute("aria-expanded") === "true") {
    suppressDesktopEscBubble = true;
    return;
  }
  if (props.store.state.shopsExpanded && props.store.state.view === "terminal") {
    event.preventDefault();
    event.stopPropagation();
    props.store.toggleShopsExpanded();
    void nextTick().then(() => {
      globalThis.document?.querySelector?.("[data-action='toggle-shops-expand']")?.focus?.();
    });
  }
}

function handleDesktopDockKeydownBubble(event) {
  if ((event.key === "Escape" || event.code === "Escape") && suppressDesktopEscBubble) {
    suppressDesktopEscBubble = false;
    event.stopPropagation();
  }
}

function openMobileRail(event) {
  const doc = globalThis.document;
  const active = doc?.activeElement;
  mobileRailOpenerEl =
    event?.currentTarget && typeof event.currentTarget.focus === "function"
      ? event.currentTarget
      : active && active !== doc?.body && active !== doc?.documentElement
        ? active
        : doc?.querySelector?.("[data-action='open-mobile-rail']") || null;
  props.store.setMobileRailOpen(true);
}

function getMobileSheetFocusables(sheet) {
  if (!sheet) return [];
  const hasLayout = (sheet.getClientRects?.().length || 0) > 0;
  return [
    ...sheet.querySelectorAll(
      "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"
    )
  ].filter((el) => {
    if (el.disabled || el.hidden || el.getAttribute("aria-hidden") === "true") return false;
    if (el.closest?.("[hidden], [aria-hidden='true']")) return false;
    if (hasLayout && (el.getClientRects?.().length || 0) === 0) return false;
    if (typeof globalThis.window?.getComputedStyle === "function") {
      const style = globalThis.window.getComputedStyle(el);
      if (style?.display === "none" || style?.visibility === "hidden") return false;
    }
    return true;
  });
}

let mobileFocusSeq = 0;
let mobileFocusRafId = 0;

function cancelPendingMobileFocus() {
  mobileFocusSeq += 1;
  const cancelRaf =
    globalThis.window?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame;
  if (mobileFocusRafId && typeof cancelRaf === "function") {
    cancelRaf(mobileFocusRafId);
  }
  mobileFocusRafId = 0;
}

function isElementVisibleForFocus(el) {
  if (!el || el.isConnected === false || el.hidden) return false;
  if (el.getAttribute?.("aria-hidden") === "true") return false;
  if (typeof globalThis.window?.getComputedStyle === "function") {
    const style = globalThis.window.getComputedStyle(el);
    if (style?.display === "none" || style?.visibility === "hidden") return false;
  }
  return true;
}

function tryFocusMobileSheet(sheet) {
  const doc = globalThis.document;
  if (!isElementVisibleForFocus(sheet)) return false;
  const active = doc?.activeElement;
  if (active && sheet.contains(active) && active !== sheet) return true;
  const closeBtn = sheet.querySelector("[data-action='close-mobile-rail']");
  const firstFocusable =
    closeBtn && !closeBtn.disabled && isElementVisibleForFocus(closeBtn)
      ? closeBtn
      : getMobileSheetFocusables(sheet)[0];
  const target = firstFocusable || sheet;
  target?.focus?.();
  const nextActive = doc?.activeElement;
  return Boolean(
    nextActive && sheet.contains(nextActive) && (target === sheet || nextActive === target)
  );
}

watch(
  () => Boolean(props.store.state.mobileRailOpen && props.store.state.view === "terminal"),
  async (isOpen, wasOpen) => {
    const doc = globalThis.document;
    if (isOpen && !wasOpen) {
      cancelPendingMobileFocus();
      const focusSeq = mobileFocusSeq;
      if (!mobileRailOpenerEl || mobileRailOpenerEl.isConnected === false) {
        const active = doc?.activeElement;
        const sheet = mobileSheetRef.value;
        mobileRailOpenerEl =
          active &&
          active !== doc?.body &&
          active !== doc?.documentElement &&
          (!sheet || !sheet.contains(active))
            ? active
            : doc?.querySelector?.("[data-action='open-mobile-rail']") || null;
      }
      await nextTick();
      if (
        focusSeq !== mobileFocusSeq ||
        !props.store.state.mobileRailOpen ||
        props.store.state.view !== "terminal"
      ) {
        return;
      }
      const sheet = mobileSheetRef.value;
      if (!sheet) return;

      // Focus immediately only if computed visibility is already visible; then verify/focus
      // on requestAnimationFrame so Chromium never attempts focus while visibility: hidden.
      const focusedNow = tryFocusMobileSheet(sheet);
      const raf =
        globalThis.window?.requestAnimationFrame ?? globalThis.requestAnimationFrame;
      if (typeof raf === "function") {
        mobileFocusRafId = raf(() => {
          mobileFocusRafId = 0;
          if (
            focusSeq !== mobileFocusSeq ||
            !props.store.state.mobileRailOpen ||
            props.store.state.view !== "terminal"
          ) {
            return;
          }
          const currentSheet = mobileSheetRef.value;
          if (!currentSheet) return;
          const activeNow = doc?.activeElement;
          if (
            !activeNow ||
            !currentSheet.contains(activeNow) ||
            activeNow === currentSheet
          ) {
            if (!tryFocusMobileSheet(currentSheet)) {
              mobileFocusRafId = raf(() => {
                mobileFocusRafId = 0;
                if (
                  focusSeq !== mobileFocusSeq ||
                  !props.store.state.mobileRailOpen ||
                  props.store.state.view !== "terminal"
                ) {
                  return;
                }
                const retrySheet = mobileSheetRef.value;
                if (retrySheet) tryFocusMobileSheet(retrySheet);
              });
            }
          }
        });
      } else if (!focusedNow) {
        tryFocusMobileSheet(sheet);
      }
    } else if (!isOpen && wasOpen) {
      cancelPendingMobileFocus();
      const opener = mobileRailOpenerEl;
      mobileRailOpenerEl = null;
      await nextTick();
      if (props.store.state.mobileRailOpen) return;
      const sheet = mobileSheetRef.value;
      const active = doc?.activeElement;
      const shouldRestore =
        !active ||
        active === doc?.body ||
        active === doc?.documentElement ||
        Boolean(sheet && sheet.contains(active));
      if (!shouldRestore) return;
      const target =
        (opener && opener.isConnected !== false ? opener : null) ||
        doc?.querySelector?.("[data-action='open-mobile-rail']") ||
        null;
      target?.focus?.();
    }
  }
);

onBeforeUnmount(() => {
  cancelPendingMobileFocus();
});

function handleMobileRailKeydownCapture(event) {
  suppressMobileEscBubble = false;
  if (isImeKeyEvent(event, "mobile")) {
    if (event.key === "Escape" || event.code === "Escape") {
      suppressMobileEscBubble = true;
    }
    return;
  }
  if (event.key !== "Escape" || !props.store.state.mobileRailOpen) return;
  const combobox = resolveSelectCombobox(event.target);
  if (combobox && combobox.getAttribute("aria-expanded") === "true") {
    // Allow ElSelect to receive Escape and collapse its dropdown, then block bubble to App.vue
    suppressMobileEscBubble = true;
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  props.store.setMobileRailOpen(false);
}

function handleMobileRailKeydownBubble(event) {
  if ((event.key === "Escape" || event.code === "Escape") && suppressMobileEscBubble) {
    suppressMobileEscBubble = false;
    event.stopPropagation();
    return;
  }
  if (event.key === "Tab" && props.store.state.mobileRailOpen) {
    const sheet = mobileSheetRef.value;
    if (!sheet) return;
    const focusables = getMobileSheetFocusables(sheet);
    if (focusables.length === 0) {
      event.preventDefault();
      sheet.focus?.();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = globalThis.document?.activeElement;
    if (!event.shiftKey && (active === last || !sheet.contains(active))) {
      event.preventDefault();
      first.focus?.();
    } else if (
      event.shiftKey &&
      (active === first || active === sheet || !sheet.contains(active))
    ) {
      event.preventDefault();
      last.focus?.();
    }
  }
}
</script>

<template>
  <!-- Mobile quick bar -->
  <div class="mobile-quick-bar" aria-label="移动端快捷筛选">
    <div class="mobile-quick-row" role="group" aria-label="节点类型">
      <button
        v-for="[value, label] in tracks"
        :key="value"
        type="button"
        class="mobile-track"
        :aria-pressed="f.track === value"
        data-action="set-track"
        :data-track="value"
        @click="store.updateFilters({ track: value })"
      >
        {{ label }}<span class="num">{{ facets.tracks[value] }}</span>
      </button>
    </div>
    <div class="mobile-results-toolbar">
      <ElButton
        class="radar-el-btn mobile-filter-trigger"
        :type="activeBadges.length ? 'primary' : 'default'"
        :plain="!activeBadges.length"
        data-action="open-mobile-rail"
        aria-haspopup="dialog"
        aria-controls="mobile-filter-sheet"
        :aria-expanded="store.state.mobileRailOpen"
        @click="openMobileRail($event)"
      >
        <ElIcon class="mobile-filter-icon" aria-hidden="true"><Filter /></ElIcon>
        <span>筛选{{ activeBadges.length ? ` (${activeBadges.length})` : "" }}</span>
      </ElButton>
      <span class="result-summary" aria-live="polite" aria-atomic="true">
        <strong>{{ matchedCount }}</strong> 款
      </span>
      <RadarSelect
        variant="sort"
        data-filter-select="sort"
        aria-label="排序方式"
        :filtered="f.sort !== 'recommended'"
        :model-value="f.sort"
        :options="sortSelectOptions"
        @change="store.updateFilters({ sort: $event })"
      />
      <ElButton
        class="radar-el-btn mobile-share"
        aria-label="复制当前筛选与对比链接"
        data-action="copy-share-url"
        @click="store.copyShareUrl()"
      >
        <ElIcon aria-hidden="true"><Share /></ElIcon>
      </ElButton>
    </div>
    <FilterChips
      v-if="activeBadges.length && viewportWidth <= 860"
      :badges="activeBadges"
      data-mobile-active-chips
      @remove="clearBadgeFilter"
    >
      <button type="button" class="mobile-reset-inline" data-action="mobile-reset-filters" @click="store.resetFilters()">
        清空筛选
      </button>
    </FilterChips>
  </div>

  <!-- Desktop multi-dimensional Filter Dock -->
  <section
    class="filter-dock"
    aria-label="多维直选配置与筛选工作台"
    data-filter-dock
    @compositionstart.capture="desktopComposingTarget = $event.target || null"
    @compositionend.capture="desktopComposingTarget = null"
    @keydown.capture="handleDesktopDockKeydownCapture"
    @keydown="handleDesktopDockKeydownBubble"
  >
    <div class="facet-matrix-row is-centered">
      <div
        class="facet-row-label"
        title="有采集结果的商家优先，暂无结果的商家排在最后；数字为匹配套餐数，标签基于真实品牌定位与实时现货核验"
      >
        常用商家
      </div>
      <div class="facet-row-options shops-row-full" data-shops-row>
        <button
          type="button"
          :class="fPillClass(f.provider === 'all', true, 'shop-all-btn')"
          :aria-pressed="f.provider === 'all'"
          data-action="set-provider"
          data-provider="all"
          @click="handleSelectProvider('all')"
        >
          <span>全部品牌</span>
        </button>

        <button
          v-for="shop in displayedShops"
          :key="shop.provider.id"
          type="button"
          :class="
            fPillClass(
              f.provider === shop.provider.id,
              false,
              `shop-shortcut${
                shop.displayTag
                  ? ` has-tag is-tag-${shop.displayTag.tone}`
                  : ''
              }`
            )
          "
          data-action="set-provider"
          :data-provider="shop.provider.id"
          :aria-pressed="String(f.provider === shop.provider.id)"
          :title="shop.displayTag ? undefined : formatShopTooltip(shop)"
          @click="handleSelectProvider(shop.provider.id)"
        >
          <span class="shop-choice-lead">
            <ShopTagBadge :tag="shop.displayTag" compact />
            <span class="shop-choice-name">{{ shortProviderLabel(shop.provider.name) }}</span>
          </span>
          <span class="shop-choice-count" :class="shop.total === 0 ? 'is-pending' : 'num'">
            {{ shop.total === 0 ? "待核验" : shop.count }}
          </span>
        </button>
      </div>
      <div class="facet-row-extra">
        <button
          type="button"
          class="expand-btn"
          :class="{ 'has-active': store.state.shopsExpanded }"
          data-action="toggle-shops-expand"
          :aria-expanded="String(store.state.shopsExpanded)"
          aria-controls="shop-picker"
          @click="handleToggleShops"
        >
          <span>
            {{ store.state.shopsExpanded ? "收起店铺" : `全部 ${eligibleShops.length} 家` }}
          </span>
          <ElIcon class="expand-chevron" :class="{ 'is-open': store.state.shopsExpanded }" aria-hidden="true">
            <ArrowDown />
          </ElIcon>
        </button>
      </div>
    </div>

    <section
      class="shop-picker"
      id="shop-picker"
      data-shop-picker
      aria-label="商家选择面板"
      :hidden="!store.state.shopsExpanded"
    >
      <template v-if="store.state.shopsExpanded">
        <div class="shop-picker-head">
          <div class="shop-picker-tabs" role="group" aria-label="按商家标签与主营方向筛选">
            <button
              type="button"
              class="f-pill"
              :class="{ 'is-active': store.state.shopTab === 'all' }"
              data-action="set-shop-tab"
              data-shop-tab="all"
              @click="store.setShopTab('all')"
            >
              全部 ({{ eligibleShops.length }})
            </button>
            <span class="shop-tabs-sep" aria-hidden="true"></span>
            <button
              v-for="key in SHOP_TAG_ORDER"
              :key="key"
              type="button"
              class="f-pill shop-tab-tag"
              :class="[
                `is-${SHOP_TAG_DEFS[key].tone}`,
                { 'is-active': store.state.shopTab === `tag:${key}` }
              ]"
              data-action="set-shop-tab"
              :data-shop-tab="`tag:${key}`"
              :data-tag-tip="SHOP_TAG_DEFS[key].tone"
              :data-tag-tip-title="SHOP_TAG_DEFS[key].label"
              data-tag-tip-kind="店铺标签筛选口径"
              :data-tag-tip-reason="SHOP_TAG_DEFS[key].summary"
              :data-tag-tip-hint="
                store.state.shopTab === `tag:${key}`
                  ? '再次点击或选全部恢复'
                  : '点击仅看该标签商家'
              "
              @click="
                store.setShopTab(store.state.shopTab === `tag:${key}` ? 'all' : `tag:${key}`)
              "
            >
              <TagSvgIcon :tone="SHOP_TAG_DEFS[key].tone" />
              <span>{{ SHOP_TAG_DEFS[key].label }}</span>
              <span class="f-cnt num">{{ tagTabCounts.get(key) || 0 }}</span>
            </button>
            <span class="shop-tabs-sep" aria-hidden="true"></span>
            <button
              v-for="[val, lbl] in [
                ['home', '含家宽'],
                ['cn', '含优化'],
                ['landing', '含落地']
              ]"
              :key="val"
              type="button"
              class="f-pill is-scope-pill"
              :class="{ 'is-active': store.state.shopTab === val }"
              data-action="set-shop-tab"
              :data-shop-tab="val"
              @click="store.setShopTab(val)"
            >
              {{ lbl }}
            </button>
          </div>

          <ElInput
            ref="shopSearchRef"
            class="radar-el-input shop-picker-search"
            size="small"
            clearable
            data-shop-search
            :model-value="store.state.shopQuery"
            placeholder="搜商家或标签（热门/老牌/家宽/性价比）"
            aria-label="查找商家"
            @update:model-value="store.setShopQuery($event)"
          >
            <template #prefix>
              <ElIcon><Search /></ElIcon>
            </template>
          </ElInput>
        </div>

        <template v-if="matchingShops.length">
          <div class="shop-picker-scroll-wrap">
            <div class="shop-picker-grid" role="group" aria-label="匹配商家">
              <button
                v-for="shop in matchingShops"
                :key="shop.provider.id"
                type="button"
                class="shop-choice"
                :class="[
                  { 'is-active': f.provider === shop.provider.id },
                  resolveShopDisplayTag(shop, activeTagTabKey)
                    ? `has-tag is-tag-${resolveShopDisplayTag(shop, activeTagTabKey).tone}`
                    : ''
                ]"
                data-action="set-provider"
                :data-provider="shop.provider.id"
                :aria-pressed="String(f.provider === shop.provider.id)"
                :title="
                  resolveShopDisplayTag(shop, activeTagTabKey)
                    ? undefined
                    : formatShopTooltip(shop)
                "
                @click="handleSelectProvider(shop.provider.id)"
              >
                <span class="shop-choice-lead">
                  <ShopTagBadge :tag="resolveShopDisplayTag(shop, activeTagTabKey)" />
                  <span class="shop-choice-name">{{ shortProviderLabel(shop.provider.name) }}</span>
                </span>
                <span class="shop-choice-count" :class="shop.total === 0 ? 'is-pending' : 'num'">
                  {{ shop.total === 0 ? "待核验" : shop.count }}
                </span>
              </button>
            </div>
          </div>
          <div class="shop-picker-foot">
            <span>
              7 维店铺标签：「热门」「老牌」按真实品牌资历核定；「家宽」「优线」「高配」「性价比」「低价」按实时非 NAT 现货占比与单价核验（悬停标签即看实测依据，当前匹配 {{ matchingShops.length }} 家）。
            </span>
            <button
              type="button"
              class="btn btn-xs btn-ghost"
              data-action="toggle-shops-expand"
              @click="handleToggleShops"
            >
              收起店铺面板
              <ElIcon class="expand-chevron is-open" aria-hidden="true"><ArrowDown /></ElIcon>
            </button>
          </div>
        </template>
        <div v-else class="shop-picker-empty">
          <span>没有找到匹配的商家</span>
          <button
            v-if="store.state.shopQuery"
            type="button"
            class="btn btn-xs btn-ghost"
            data-action="clear-shop-search"
            @click="handleClearShopSearch"
          >
            清空搜索
          </button>
          <button
            v-if="store.state.shopTab !== 'all'"
            type="button"
            class="btn btn-xs btn-ghost"
            data-action="set-shop-tab"
            data-shop-tab="all"
            @click="store.setShopTab('all')"
          >
            切回全部可售
          </button>
        </div>
      </template>
    </section>

    <!-- Row 2: 地区下拉 + 节点用途定位 -->
    <div class="facet-matrix-row is-centered">
      <div class="facet-row-label">区域定位</div>
      <div class="facet-row-options">
        <RadarSelect
          class="region-dropdown"
          variant="region"
          data-filter-select="region"
          aria-label="按所在地区筛选"
          placeholder="全部地区"
          filterable
          :filtered="f.region !== 'all'"
          :model-value="f.region"
          :options="regionSelectOptions"
          @change="store.updateFilters({ region: $event })"
        />

        <div class="facet-pill-cluster" role="group" aria-label="节点本质与用途">
          <button
            v-for="[value, , label] in tracks"
            :key="value"
            type="button"
            :class="fPillClass(f.track === value, value === 'all', value === 'home' ? 'is-home' : '')"
            :aria-pressed="f.track === value"
            data-action="set-track"
            :data-track="value"
            @click="store.updateFilters({ track: value })"
          >
            <span>{{ label }}</span><span class="f-cnt num">{{ facets.tracks[value] }}</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Row 3: 骨干线路直选 -->
    <div class="facet-matrix-row is-centered">
      <div class="facet-row-label">骨干线路</div>
      <div class="facet-row-options">
        <button
          v-for="r in ROUTE_OPTIONS"
          :key="r.value"
          type="button"
          :class="fPillClass(f.route === r.value, r.value === 'all')"
          :aria-pressed="f.route === r.value"
          data-action="set-route"
          :data-route="r.value"
          @click="toggleValueFilter('route', r.value)"
        >
          <span>{{ r.value === "all" ? "全部线路" : r.label }}</span>
          <span v-if="r.value !== 'all'" class="f-cnt num">
            {{ facets.routes.get(r.value) || 0 }}
          </span>
        </button>
      </div>
    </div>

    <!-- Row 4: 商品亮点标签 -->
    <div class="facet-matrix-row is-centered is-deal-row">
      <div
        class="facet-row-label"
        title="基于非 NAT 在售现货的真实配置、线路、年付单价、精确余量与限量型号核验，自动排除 NAT 共享端口"
      >
        精选亮点
      </div>
      <div class="facet-row-options" role="group" aria-label="按商品亮点标签筛选">
        <button
          type="button"
          :class="fPillClass((f.deal || 'all') === 'all', true)"
          :aria-pressed="f.deal === 'all'"
          data-action="set-deal"
          data-deal="all"
          @click="store.toggleDealFilter('all')"
        >
          <span>全部商品</span>
        </button>
        <button
          v-for="key in PLAN_TAG_ORDER"
          :key="key"
          type="button"
          :class="fPillClass(f.deal === key, false, dealPillExtraClass(key))"
          :aria-pressed="f.deal === key"
          data-action="set-deal"
          :data-deal="key"
          :data-tag-tip="PLAN_TAG_DEFS[key].tone"
          :data-tag-tip-title="PLAN_TAG_DEFS[key].label"
          data-tag-tip-kind="商品亮点筛选口径"
          :data-tag-tip-reason="PLAN_TAG_DEFS[key].summary"
          :data-tag-tip-hint="
            f.deal === key ? '再次点击恢复全部商品' : '点击筛选符合该标准的现货'
          "
          @click="store.toggleDealFilter(key)"
        >
          <TagSvgIcon :tone="PLAN_TAG_DEFS[key].tone" />
          <span>{{ PLAN_TAG_DEFS[key].label }}</span>
          <span class="f-cnt num">{{ facets.deals?.get(key) || 0 }}</span>
        </button>
        <span
          v-if="!fx.valid"
          class="deal-row-hint is-warn"
          data-deal-fx-gate
          title="全部 8 类亮点标签都要求 7 天内有效的 ECB 汇率快照，汇率恢复后自动重新核验"
        >
          {{ fx.label }}，亮点标签暂停核验
        </span>
      </div>
      <div class="facet-row-extra">
        <button
          type="button"
          class="expand-btn"
          :class="{ 'has-active': panelFilterCount > 0 }"
          data-action="toggle-specs-expand"
          :aria-expanded="String(store.state.specsExpanded)"
          :aria-controls="store.state.specsExpanded ? 'more-filters' : undefined"
          @click="store.toggleSpecsExpanded()"
        >
          <span>{{ store.state.specsExpanded ? "收起筛选" : "更多筛选" }}</span>
          <span v-if="panelFilterCount" class="f-cnt num" data-panel-filter-count>{{ panelFilterCount }}</span>
          <ElIcon class="expand-chevron" :class="{ 'is-open': store.state.specsExpanded }" aria-hidden="true">
            <ArrowDown />
          </ElIcon>
        </button>
      </div>
    </div>

    <!-- Collapsible panel: custom price, hardware, route quality and stock evidence -->
    <div
      v-if="store.state.specsExpanded"
      id="more-filters"
      class="spec-matrix-grid is-unfurling"
      data-specs-panel
    >
      <div class="spec-cell" role="group" aria-label="月均人民币预算区间">
        <span class="spec-cell-label">月均区间</span>
        <div class="spec-cell-opts">
          <div
            class="price-range-box"
            :class="{ 'is-active': Boolean(f.minPrice || f.maxPrice) }"
            :title="
              !fx.valid
                ? `${fx.label}，外币套餐已停算 CNY`
                : '输入自定义人民币月均最低与最高价'
            "
          >
            <span class="range-currency">￥</span>
            <input
              type="number"
              min="0"
              inputmode="decimal"
              step="any"
              class="price-range-input"
              data-price-min
              :value="f.minPrice"
              placeholder="最低"
              aria-label="最低月均人民币"
              @input="store.updateFilters({ minPrice: $event.target.value, budget: 'all' })"
            />
            <span class="range-sep">-</span>
            <input
              type="number"
              min="0"
              inputmode="decimal"
              step="any"
              class="price-range-input"
              data-price-max
              :value="f.maxPrice"
              placeholder="最高"
              aria-label="最高月均人民币"
              @input="store.updateFilters({ maxPrice: $event.target.value, budget: 'all' })"
            />
          </div>
        </div>
      </div>

      <div class="spec-cell" role="group" aria-label="月流量配额">
        <span class="spec-cell-label">月度流量</span>
        <div class="spec-cell-opts">
          <button
            v-for="o in TRAFFIC_OPTIONS"
            :key="o.value"
            type="button"
            :class="fPillClass(f.traffic === o.value, o.value === 'all')"
            :aria-pressed="f.traffic === o.value"
            data-action="set-spec"
            data-spec-key="traffic"
            :data-spec-val="o.value"
            @click="toggleValueFilter('traffic', o.value)"
          >
            {{ o.label.replace(/^♾\s*/, "") }}
          </button>
        </div>
      </div>

      <div class="spec-cell" role="group" aria-label="端口带宽">
        <span class="spec-cell-label">端口带宽</span>
        <div class="spec-cell-opts">
          <button
            v-for="o in BANDWIDTH_OPTIONS"
            :key="o.value"
            type="button"
            :class="fPillClass(f.bandwidth === o.value, o.value === 'all')"
            :aria-pressed="f.bandwidth === o.value"
            data-action="set-spec"
            data-spec-key="bandwidth"
            :data-spec-val="o.value"
            @click="toggleValueFilter('bandwidth', o.value)"
          >
            {{ o.label }}
          </button>
        </div>
      </div>

      <div class="spec-cell" role="group" aria-label="CPU核数">
        <span class="spec-cell-label">CPU 核数</span>
        <div class="spec-cell-opts">
          <button
            v-for="o in CPU_OPTIONS"
            :key="o.value"
            type="button"
            :class="fPillClass(f.cpu === o.value, o.value === 'all')"
            :aria-pressed="f.cpu === o.value"
            data-action="set-spec"
            data-spec-key="cpu"
            :data-spec-val="o.value"
            @click="toggleValueFilter('cpu', o.value)"
          >
            {{ o.label }}
          </button>
        </div>
      </div>

      <div class="spec-cell" role="group" aria-label="内存大小">
        <span class="spec-cell-label">内存大小</span>
        <div class="spec-cell-opts">
          <button
            v-for="o in MEMORY_OPTIONS"
            :key="o.value"
            type="button"
            :class="fPillClass(f.memory === o.value, o.value === 'all')"
            :aria-pressed="f.memory === o.value"
            data-action="set-spec"
            data-spec-key="memory"
            :data-spec-val="o.value"
            @click="toggleValueFilter('memory', o.value)"
          >
            {{ o.label }}
          </button>
        </div>
      </div>

      <div class="spec-cell" role="group" aria-label="硬盘容量">
        <span class="spec-cell-label">硬盘容量</span>
        <div class="spec-cell-opts">
          <button
            v-for="o in DISK_OPTIONS"
            :key="o.value"
            type="button"
            :class="fPillClass(f.disk === o.value, o.value === 'all')"
            :aria-pressed="f.disk === o.value"
            data-action="set-spec"
            data-spec-key="disk"
            :data-spec-val="o.value"
            @click="toggleValueFilter('disk', o.value)"
          >
            {{ o.label }}
          </button>
        </div>
      </div>

      <div class="spec-cell" role="group" aria-label="线路优化与原生属性">
        <span class="spec-cell-label">线路优化</span>
        <div class="spec-cell-opts">
          <button
            v-for="[val, lbl] in optChoices"
            :key="val"
            type="button"
            :class="fPillClass(f.opt === val, val === 'all')"
            :aria-pressed="f.opt === val"
            data-action="set-opt"
            :data-opt="val"
            @click="toggleValueFilter('opt', val)"
          >
            {{ lbl }}
          </button>
        </div>
      </div>

      <div class="spec-cell" role="group" aria-label="库存状态">
        <span class="spec-cell-label">库存状态</span>
        <div class="spec-cell-opts">
          <RadarSelect
            variant="mini"
            data-filter-select="status"
            aria-label="库存状态细项"
            :filtered="f.status !== 'available'"
            :model-value="f.status"
            :options="statusSelectOptions"
            @change="store.updateFilters({ status: $event })"
          />
          <button
            type="button"
            class="q-toggle"
            :class="{ 'is-on-accent': f.exactOnly }"
            data-action="toggle-quick-exact"
            :aria-pressed="String(f.exactOnly)"
            @click="store.updateFilters({ exactOnly: !f.exactOnly })"
          >
            精确库存
          </button>
        </div>
      </div>

      <div class="spec-cell" role="group" aria-label="排除项">
        <span class="spec-cell-label">排除</span>
        <div class="spec-cell-opts">
          <button
            type="button"
            class="q-toggle"
            :class="{ 'is-on-accent': f.noNat }"
            data-action="toggle-quick-nonat"
            :aria-pressed="String(f.noNat)"
            @click="store.updateFilters({ noNat: !f.noNat })"
          >
            NAT 共享
          </button>
          <button
            type="button"
            class="q-toggle"
            :class="{ 'is-on-accent': f.noSnapshot }"
            data-action="toggle-quick-nosnap"
            :aria-pressed="String(f.noSnapshot)"
            @click="store.updateFilters({ noSnapshot: !f.noSnapshot })"
          >
            第三方快照
          </button>
        </div>
      </div>
    </div>

    <FilterChips
      v-if="activeBadges.length && viewportWidth > 860"
      :badges="activeBadges"
      data-desktop-active-chips
      @remove="clearBadgeFilter"
    >
      <span v-if="f.track === 'home'" class="chips-note">
        家宽 / 双 ISP 按商家公开声明筛选，不含仅标注“原生 IP”的机房套餐
      </span>
      <ElButton
        class="radar-el-btn"
        size="small"
        type="primary"
        plain
        data-action="reset-filters"
        @click="store.resetFilters()"
      >
        <ElIcon style="margin-right: 4px"><RefreshLeft /></ElIcon>
        重置已选 ({{ activeBadges.length }})
      </ElButton>
    </FilterChips>

    <!-- Secondary toolbar -->
    <div class="dock-row-secondary">
      <div class="quick-toggles">
        <button
          type="button"
          class="q-toggle"
          :class="{ 'is-on': f.status === 'available' }"
          data-action="toggle-quick-available"
          :aria-pressed="String(f.status === 'available')"
          @click="store.updateFilters({ status: f.status === 'available' ? 'all' : 'available' })"
        >
          <span class="q-dot" :class="{ 'is-live': f.status === 'available' }"></span>
          <span>仅看现货</span>
        </button>

        <button
          type="button"
          class="q-toggle"
          :class="{ 'is-on-accent': f.fixedPriceOnly }"
          data-action="toggle-quick-fixed"
          :aria-pressed="f.fixedPriceOnly"
          title="只看报价和计费周期明确的套餐，排除选配起步价"
          @click="store.updateFilters({ fixedPriceOnly: !f.fixedPriceOnly })"
        >
          明码固定价
        </button>

        <label class="radar-inline-switch" :class="{ 'is-active': f.savedOnly }">
          <ElSwitch
            size="small"
            data-action="toggle-quick-saved"
            :aria-label="`仅看本地收藏（${store.state.savedKeys.size} 款）`"
            :model-value="f.savedOnly"
            @change="store.updateFilters({ savedOnly: Boolean($event) })"
          />
          <span data-terminal-saved-count>★ 收藏 ({{ store.state.savedKeys.size }})</span>
        </label>

        <RadarSelect
          variant="mini"
          data-filter-select="cycle"
          aria-label="按计费周期筛选"
          :filtered="f.cycle !== 'all'"
          :model-value="f.cycle"
          :options="cycleSelectOptions"
          @change="store.updateFilters({ cycle: $event })"
        />

        <RadarSelect
          class="budget-select"
          variant="budget"
          data-filter-select="budget"
          aria-label="月均预算档位"
          placeholder="预算不限"
          :filtered="f.budget !== 'all' || hasCustomBudget"
          :model-value="hasCustomBudget ? 'custom' : f.budget"
          :options="budgetSelectOptions"
          @change="
            store.updateFilters({
              budget: $event,
              minPrice: '',
              maxPrice: ''
            })
          "
        />
      </div>

      <div class="toolbar-right">
        <div class="result-summary" aria-live="polite" aria-atomic="true">
          共匹配 <strong>{{ matchedCount }}</strong> 款
        </div>
        <RadarSelect
          class="sort-select"
          variant="sort"
          data-filter-select="sort"
          aria-label="排序方式"
          :filtered="f.sort !== 'recommended'"
          :model-value="f.sort"
          :options="sortSelectOptions"
          @change="store.updateFilters({ sort: $event })"
        />

        <ElSegmented
          class="radar-segmented layout-view-toggle"
          size="small"
          aria-label="桌面视图切换"
          :model-value="store.state.layout"
          :options="layoutSegmentedOptions"
          @change="store.setLayout($event)"
        >
          <template #default="{ item }">
            <span data-action="set-layout" :data-layout="item.value">{{ item.label }}</span>
          </template>
        </ElSegmented>

        <ElButton
          class="radar-el-btn"
          size="small"
          data-action="copy-share-url"
          title="复制带当前筛选与对比状态的 URL"
          aria-label="分享当前筛选与对比链接"
          @click="store.copyShareUrl()"
        >
          <ElIcon aria-hidden="true"><Share /></ElIcon>
          <span class="share-label">分享</span>
        </ElButton>
      </div>
    </div>
  </section>

  <!-- Mobile full-dimension filter drawer -->
  <aside
    id="mobile-filter-sheet"
    ref="mobileSheetRef"
    class="mobile-filter-sheet"
    :class="{ 'is-mobile-open': store.state.mobileRailOpen }"
    role="dialog"
    aria-modal="true"
    :aria-hidden="store.state.mobileRailOpen ? undefined : 'true'"
    aria-label="移动端全维筛选抽屉"
    tabindex="-1"
    data-mobile-filter-sheet
    @compositionstart.capture="mobileComposingTarget = $event.target || null"
    @compositionend.capture="mobileComposingTarget = null"
    @keydown.capture="handleMobileRailKeydownCapture"
    @keydown="handleMobileRailKeydownBubble"
  >
    <div class="mobile-rail-header">
      <strong style="font-size: var(--text-base)">筛选套餐（{{ matchedCount }} 款）</strong>
      <ElButton
        text
        size="small"
        class="radar-el-btn"
        data-action="close-mobile-rail"
        aria-label="关闭筛选抽屉"
        @click="store.setMobileRailOpen(false)"
      >
        ✕
      </ElButton>
    </div>

    <div class="rail-section">
      <div class="rail-heading"><span>常用商家与地区</span></div>
      <RadarSelect
        variant="full"
        size="default"
        data-filter-select="provider"
        aria-label="按店铺筛选"
        placeholder="全部品牌（常用商家优先）"
        filterable
        :filtered="f.provider !== 'all'"
        :model-value="f.provider"
        :options="mobileProviderOptions"
        @change="store.updateFilters({ provider: $event })"
      />

      <RadarSelect
        variant="full"
        size="default"
        data-filter-select="region"
        aria-label="按地区筛选"
        placeholder="全部地区"
        filterable
        :filtered="f.region !== 'all'"
        :model-value="f.region"
        :options="regionSelectOptions"
        @change="store.updateFilters({ region: $event })"
      />
    </div>

    <div class="rail-section">
      <div class="rail-heading"><span>计费与库存</span></div>
      <div class="mobile-billing-row">
        <RadarSelect
          variant="full"
          size="default"
          data-filter-select="cycle"
          aria-label="按计费周期筛选"
          :filtered="f.cycle !== 'all'"
          :model-value="f.cycle"
          :options="cycleSelectOptions"
          @change="store.updateFilters({ cycle: $event })"
        />
        <RadarSelect
          variant="full"
          size="default"
          data-filter-select="status"
          aria-label="库存状态细项"
          :filtered="f.status !== 'available'"
          :model-value="f.status"
          :options="statusSelectOptions"
          @change="store.updateFilters({ status: $event })"
        />
      </div>
      <div class="mobile-billing-row">
        <label class="radar-switch-row">
          <span>明码固定价</span>
          <ElSwitch
            size="small"
            data-filter-toggle="fixedPriceOnly"
            aria-label="只看明码固定周期套餐"
            :model-value="f.fixedPriceOnly"
            @change="store.updateFilters({ fixedPriceOnly: Boolean($event) })"
          />
        </label>
        <label class="radar-switch-row">
          <span>仅看收藏</span>
          <ElSwitch
            size="small"
            data-filter-toggle="savedOnly"
            aria-label="仅看本地收藏"
            :model-value="f.savedOnly"
            @change="store.updateFilters({ savedOnly: Boolean($event) })"
          />
        </label>
      </div>
    </div>

    <div class="rail-section">
      <div class="rail-heading">
        <span>精选亮点标签</span>
        <span v-if="!fx.valid" style="color: var(--warn-fg); font-size: 10px" data-deal-fx-gate>
          {{ fx.label }} · 暂停核验
        </span>
      </div>
      <div class="facet-wrap">
        <button
          type="button"
          :class="fPillClass((f.deal || 'all') === 'all', true)"
          :aria-pressed="f.deal === 'all'"
          data-action="set-deal"
          data-deal="all"
          @click="store.toggleDealFilter('all')"
        >
          全部商品
        </button>
        <button
          v-for="key in PLAN_TAG_ORDER"
          :key="key"
          type="button"
          :class="fPillClass(f.deal === key, false, dealPillExtraClass(key))"
          :aria-pressed="f.deal === key"
          data-action="set-deal"
          :data-deal="key"
          @click="store.toggleDealFilter(key)"
        >
          <TagSvgIcon :tone="PLAN_TAG_DEFS[key].tone" />
          <span>{{ PLAN_TAG_DEFS[key].label }} ({{ facets.deals?.get(key) || 0 }})</span>
        </button>
      </div>
    </div>

    <div class="rail-section">
      <div class="rail-heading"><span>用途定位与线路</span></div>
      <div class="facet-wrap" role="group" aria-label="节点类型">
        <button
          v-for="[value, label] in tracks"
          :key="value"
          type="button"
          :class="fPillClass(f.track === value, value === 'all', value === 'home' ? 'is-home' : '')"
          :aria-pressed="f.track === value"
          data-action="set-track"
          :data-track="value"
          @click="store.updateFilters({ track: value })"
        >
          {{ label }} ({{ facets.tracks[value] }})
        </button>
      </div>
      <div class="facet-wrap">
        <button
          v-for="o in OPT_OPTIONS"
          :key="o.value"
          type="button"
          :class="fPillClass(f.opt === o.value, o.value === 'all')"
          :aria-pressed="f.opt === o.value"
          data-action="set-opt"
          :data-opt="o.value"
          @click="toggleValueFilter('opt', o.value)"
        >
          {{ o.label }}
        </button>
      </div>
      <div class="facet-wrap">
        <button
          v-for="r in ROUTE_OPTIONS"
          :key="r.value"
          type="button"
          :class="fPillClass(f.route === r.value, r.value === 'all')"
          :aria-pressed="f.route === r.value"
          data-action="set-route"
          :data-route="r.value"
          @click="toggleValueFilter('route', r.value)"
        >
          {{ r.label }}
        </button>
      </div>
    </div>

    <div class="rail-section">
      <div class="rail-heading">
        <span>月均预算 · 流量 · 带宽</span>
        <span v-if="!fx.valid" style="color: var(--warn-fg); font-size: 10px">外币停算</span>
      </div>
      <div class="facet-wrap">
        <button
          v-for="b in BUDGET_OPTIONS"
          :key="b.value"
          type="button"
          :class="fPillClass(f.budget === b.value && !f.minPrice && !f.maxPrice, b.value === 'all')"
          data-action="set-budget"
          :aria-pressed="f.budget === b.value && !hasCustomBudget"
          :data-budget="b.value"
          @click="handleBudgetPill(b.value)"
        >
          {{ b.label }}
        </button>
      </div>
      <div class="price-range-box" style="align-self: flex-start">
        <span class="range-currency">自定义 ￥</span>
        <input
          type="number"
          min="0"
          inputmode="decimal"
          step="any"
          class="price-range-input"
          data-price-min
          :value="f.minPrice"
          placeholder="最低"
          aria-label="最低月均人民币"
          @input="store.updateFilters({ minPrice: $event.target.value, budget: 'all' })"
        />
        <span class="range-sep">-</span>
        <input
          type="number"
          min="0"
          inputmode="decimal"
          step="any"
          class="price-range-input"
          data-price-max
          :value="f.maxPrice"
          placeholder="最高"
          aria-label="最高月均人民币"
          @input="store.updateFilters({ maxPrice: $event.target.value, budget: 'all' })"
        />
      </div>
      <div class="facet-wrap">
        <button
          v-for="o in TRAFFIC_OPTIONS"
          :key="o.value"
          type="button"
          :class="fPillClass(f.traffic === o.value, o.value === 'all')"
          :aria-pressed="f.traffic === o.value"
          data-action="set-spec"
          data-spec-key="traffic"
          :data-spec-val="o.value"
          @click="toggleValueFilter('traffic', o.value)"
        >
          {{ o.value === "all" ? "流量不限" : o.label.replace(/^♾\s*/, "") }}
        </button>
      </div>
      <div class="facet-wrap">
        <button
          v-for="o in BANDWIDTH_OPTIONS"
          :key="o.value"
          type="button"
          :class="fPillClass(f.bandwidth === o.value, o.value === 'all')"
          :aria-pressed="f.bandwidth === o.value"
          data-action="set-spec"
          data-spec-key="bandwidth"
          :data-spec-val="o.value"
          @click="toggleValueFilter('bandwidth', o.value)"
        >
          {{ o.value === "all" ? "带宽不限" : o.label }}
        </button>
      </div>
    </div>

    <div class="rail-section">
      <div class="rail-heading"><span>CPU · 内存 · 硬盘</span></div>
      <div class="facet-wrap">
        <button
          v-for="o in CPU_OPTIONS"
          :key="o.value"
          type="button"
          :class="fPillClass(f.cpu === o.value, o.value === 'all')"
          :aria-pressed="f.cpu === o.value"
          data-action="set-spec"
          data-spec-key="cpu"
          :data-spec-val="o.value"
          @click="toggleValueFilter('cpu', o.value)"
        >
          {{ o.value === "all" ? "CPU不限" : o.label }}
        </button>
      </div>
      <div class="facet-wrap">
        <button
          v-for="o in MEMORY_OPTIONS"
          :key="o.value"
          type="button"
          :class="fPillClass(f.memory === o.value, o.value === 'all')"
          :aria-pressed="f.memory === o.value"
          data-action="set-spec"
          data-spec-key="memory"
          :data-spec-val="o.value"
          @click="toggleValueFilter('memory', o.value)"
        >
          {{ o.value === "all" ? "内存不限" : o.label }}
        </button>
      </div>
      <div class="facet-wrap">
        <button
          v-for="o in DISK_OPTIONS"
          :key="o.value"
          type="button"
          :class="fPillClass(f.disk === o.value, o.value === 'all')"
          :aria-pressed="f.disk === o.value"
          data-action="set-spec"
          data-spec-key="disk"
          :data-spec-val="o.value"
          @click="toggleValueFilter('disk', o.value)"
        >
          {{ o.value === "all" ? "硬盘不限" : o.label }}
        </button>
      </div>
    </div>

    <div class="rail-section">
      <div class="rail-heading"><span>排序与其他条件</span></div>
      <RadarSelect
        variant="full"
        size="default"
        data-filter-select="sort"
        aria-label="排序方式"
        :filtered="f.sort !== 'recommended'"
        :model-value="f.sort"
        :options="sortSelectOptions"
        @change="store.updateFilters({ sort: $event })"
      />
      <div class="check-list">
        <label class="radar-switch-row">
          <span>仅看精确库存数字</span>
          <ElSwitch
            size="small"
            data-filter-toggle="exactOnly"
            :model-value="f.exactOnly"
            @change="store.updateFilters({ exactOnly: Boolean($event) })"
          />
        </label>
        <label class="radar-switch-row">
          <span>排除 NAT / 共享 IP</span>
          <ElSwitch
            size="small"
            data-filter-toggle="noNat"
            :model-value="f.noNat"
            @change="store.updateFilters({ noNat: Boolean($event) })"
          />
        </label>
        <label class="radar-switch-row">
          <span>排除第三方快照</span>
          <ElSwitch
            size="small"
            data-filter-toggle="noSnapshot"
            :model-value="f.noSnapshot"
            @change="store.updateFilters({ noSnapshot: Boolean($event) })"
          />
        </label>
      </div>
    </div>

    <div class="mobile-rail-footer">
      <ElButton
        class="radar-el-btn"
        data-action="reset-filters"
        style="flex: 0 0 auto"
        @click="store.resetFilters()"
      >
        重置
      </ElButton>
      <ElButton
        class="radar-el-btn"
        type="primary"
        data-action="close-mobile-rail"
        style="flex: 1"
        @click="store.setMobileRailOpen(false)"
      >
        查看 {{ matchedCount }} 款匹配方案
      </ElButton>
    </div>
  </aside>
</template>
