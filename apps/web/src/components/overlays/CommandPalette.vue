<script setup>
import { computed, nextTick, ref, watch } from "vue";
import { ElButton, ElDialog, ElIcon, ElInput } from "element-plus";
import { Search } from "@element-plus/icons-vue";
import {
  DEFAULT_FILTERS,
  matchesSearchTerms,
  normalizeSearch,
  plain,
  providers,
  searchTerms
} from "@resnode-radar/contracts";
import ShopTagBadge from "../icons/ShopTagBadge.vue";
import PlanTagBadge from "../icons/PlanTagBadge.vue";

const props = defineProps({
  store: {
    type: Object,
    required: true
  },
  zIndex: {
    type: Number,
    default: undefined
  }
});

const inputRef = ref(null);
const visible = computed(() => props.store.state.paletteOpen);
const rawQ = computed(() => props.store.state.paletteQuery.trim());
const terms = computed(() => searchTerms(rawQ.value));

let hasAutoFocusedForOpen = false;
const isComposing = ref(false);

watch(visible, (isOpen) => {
  if (isOpen) {
    hasAutoFocusedForOpen = false;
    isComposing.value = false;
  } else {
    isComposing.value = false;
  }
});

function isFocusOnActionableDialogChild() {
  const doc = globalThis.document;
  const active = doc?.activeElement;
  if (!active || active === doc.body || active === doc.documentElement) return false;
  const dialog = doc.querySelector("[data-palette-backdrop] .el-dialog");
  if (!dialog || !dialog.contains(active)) return false;
  return active !== dialog;
}

async function handleOpenAutoFocus() {
  if (!visible.value) return;
  // Wait two ticks so ElFocusTrap's single-nextTick container focus runs first, then focus the input.
  await nextTick();
  await nextTick();
  if (!visible.value || hasAutoFocusedForOpen) return;
  hasAutoFocusedForOpen = true;
  if (!isFocusOnActionableDialogChild()) {
    inputRef.value?.focus?.();
  }
}

async function handleOpenedFallback() {
  if (!visible.value) return;
  await nextTick();
  if (!visible.value) return;
  // Never steal focus if user already moved focus to an actionable element inside the dialog.
  if (hasAutoFocusedForOpen || isFocusOnActionableDialogChild()) return;
  hasAutoFocusedForOpen = true;
  inputRef.value?.focus?.();
}

const matchedProviders = computed(() => {
  if (!terms.value.length) return [];
  return props.store.catalogShops.value
    .filter(({ provider: p }) =>
      matchesSearchTerms(normalizeSearch([p.name, p.id, ...(p.aliases || [])].join(" ")), terms.value)
    )
    .slice(0, 5);
});

const matchedPlans = computed(() => {
  const list = [];
  const query = terms.value;
  for (const p of props.store.plans.value) {
    if (query.length ? matchesSearchTerms(p._search, query) : p.status === "available" && p._isExactStock) {
      list.push(p);
      if (list.length === 6) break;
    }
  }
  return list;
});

const quickCommands = computed(() =>
  [
    {
      id: "preset-blockbuster",
      label: "口碑爆款精选（搬瓦工限量 / 头部商家经典特惠）",
      sub: "精选亮点"
    },
    {
      id: "preset-generous",
      label: "便宜量大精选（低价大流量 / 不限流量 / 高配大盘）",
      sub: "精选亮点"
    },
    { id: "preset-annual", label: "年付特惠精选（折合低月均长周期实惠款）", sub: "精选亮点" },
    {
      id: "preset-home-opt",
      label: "家宽直连精选（真家宽 / 双 ISP 叠加回国优化免中转）",
      sub: "精选亮点"
    },
    { id: "preset-scarce", label: "紧俏余量精选（采集时剩余 1–5 台）", sub: "精选亮点" },
    { id: "preset-us-home", label: "美区真家宽（排除 NAT 共享 / 仅看现货）", sub: "场景直达" },
    { id: "preset-cn2", label: "电信 CN2 线路（含 GIA / GT，仅看现货）", sub: "场景直达" },
    { id: "go-radar", label: "进入全网大盘（实时补货 / 售罄 / 变价流）", sub: "工作区" },
    {
      id: "go-providers",
      label: `查看 ${providers.length} 家商家名录与采集健康诊断`,
      sub: "工作区"
    },
    { id: "copy-share", label: "复制当前筛选与对比状态分享链接", sub: "操作" },
    {
      id: "toggle-theme",
      label: `切换为${props.store.state.theme === "dark" ? "亮色冰透" : "深空暗夜"}主题`,
      sub: "外观"
    }
  ].filter((cmd) => matchesSearchTerms(normalizeSearch(cmd.label), terms.value))
);

function navigateResults(event) {
  if (!["ArrowDown", "ArrowUp"].includes(event.key) || event.isComposing ||
      isComposing.value || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  const targets = [...event.currentTarget.querySelectorAll("[data-palette-input], button.palette-item")];
  const index = targets.indexOf(event.target);
  if (index < 0) return;
  const target = targets[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (!target) return;
  event.preventDefault();
  target.focus();
}

function handleBeforeClose(done) {
  props.store.setPaletteOpen(false);
  done(true);
}

function handleFilterQuery(query) {
  props.store.setPaletteOpen(false);
  props.store.setView("terminal");
  props.store.updateFilters({ q: query });
}

function handleInputEnter(event) {
  if (isComposing.value || event?.isComposing || event?.keyCode === 229) {
    return;
  }
  event?.preventDefault?.();
  const inputVal = event?.target?.value;
  const candidate = (typeof inputVal === "string" ? inputVal : props.store.state.paletteQuery).trim();
  if (candidate) {
    handleFilterQuery(candidate);
  }
}

function handleSelectProvider(providerId) {
  props.store.setPaletteOpen(false);
  props.store.setView("terminal");
  props.store.updateFilters({ ...DEFAULT_FILTERS, status: "all", provider: providerId });
}

function handleSelectPlan(productId) {
  props.store.setPaletteOpen(false);
  props.store.openInspector(productId);
}

function handleQuickCmd(cmd) {
  props.store.setPaletteOpen(false);
  if (cmd === "preset-us-home") props.store.applyPreset("us-home-dedicated");
  else if (cmd === "preset-cn2") props.store.applyPreset("cn2-opt");
  else if (cmd === "preset-blockbuster") props.store.applyPreset("deal-blockbuster");
  else if (cmd === "preset-generous") props.store.applyPreset("deal-generous");
  else if (cmd === "preset-annual") props.store.applyPreset("deal-annual");
  else if (cmd === "preset-home-opt") props.store.applyPreset("deal-home-opt");
  else if (cmd === "preset-scarce") props.store.applyPreset("deal-scarce");
  else if (cmd === "go-radar") props.store.setView("radar");
  else if (cmd === "go-providers") props.store.setView("providers");
  else if (cmd === "copy-share") props.store.copyShareUrl();
  else if (cmd === "toggle-theme") props.store.toggleTheme();
}
</script>

<template>
  <div class="ep-overlay-host" data-palette-backdrop :hidden="!visible" @keydown="navigateResults">
    <ElDialog
      v-if="visible"
      class="radar-palette-dialog"
      width="min(640px, 92vw)"
      top="11vh"
      :model-value="visible"
      :z-index="zIndex"
      :append-to-body="false"
      :show-close="false"
      :close-on-press-escape="false"
      :destroy-on-close="true"
      :before-close="handleBeforeClose"
      title="全局快速检索"
      @open-auto-focus="handleOpenAutoFocus"
      @opened="handleOpenedFallback"
    >
      <div class="palette-input-row">
        <ElInput
          ref="inputRef"
          class="radar-el-input is-palette"
          clearable
          data-palette-input
          :model-value="store.state.paletteQuery"
          aria-label="搜索商家、地区、线路或型号，空格分隔多个关键词"
          placeholder="搜索，如「搬瓦工 9929」"
          enterkeyhint="search"
          autocomplete="off"
          @update:model-value="store.setPaletteQuery($event)"
          @compositionstart="isComposing = true"
          @compositionend="isComposing = false"
          @keydown.enter="handleInputEnter"
        >
          <template #prefix>
            <ElIcon :size="16"><Search /></ElIcon>
          </template>
        </ElInput>
        <ElButton
          class="radar-el-btn"
          size="small"
          text
          data-action="close-palette"
          aria-label="关闭搜索"
          @click="store.setPaletteOpen(false)"
        >
          Esc
        </ElButton>
      </div>

      <div class="palette-results">
        <div v-if="rawQ">
          <div class="palette-group-label">回车搜索选机列表，方向键选择下方结果</div>
          <button
            type="button"
            class="palette-item is-focused"
            data-action="palette-filter-q"
            :data-query="rawQ"
            @click="handleFilterQuery(rawQ)"
          >
            <span>
              <strong>保留选机筛选条件，搜索「{{ rawQ }}」</strong>
            </span>
            <span class="palette-item-sub">按回车直达 ↵</span>
          </button>
        </div>

        <div v-if="matchedProviders.length">
          <div class="palette-group-label">匹配商家</div>
          <button
            v-for="{ provider, primaryTag } in matchedProviders"
            :key="provider.id"
            type="button"
            class="palette-item"
            data-action="palette-provider"
            :data-provider-id="provider.id"
            @click="handleSelectProvider(provider.id)"
          >
            <span class="palette-provider-label">
              <ShopTagBadge v-if="primaryTag" :tag="primaryTag" />
              <strong>{{ provider.name }}</strong>
            </span>
            <span class="palette-item-sub">查看该商家全部方案 ↵</span>
          </button>
        </div>

        <div v-if="matchedPlans.length">
          <div class="palette-group-label">
            {{ rawQ ? "全站匹配套餐" : "采集时已报余量的套餐" }}
          </div>
          <button
            v-for="p in matchedPlans"
            :key="p.id"
            type="button"
            class="palette-item"
            data-action="palette-plan"
            :data-product-id="p.id"
            @click="handleSelectPlan(p.id)"
          >
            <span class="palette-plan-label">
              <PlanTagBadge v-if="p._primaryPlanTag" :tag="p._primaryPlanTag" compact />
              <span
                class="pill"
                :class="p._classify.isResidential ? 'pill-home' : 'pill-vps'"
              >
                {{ p._classify.isResidential ? "家宽" : "机房" }}
              </span>
              <span class="palette-plan-title">{{ plain(p.name) }}</span>
            </span>
            <span class="palette-item-sub mono">
              {{ p._providerName }} · {{ p._pricing.displayLabel }}
            </span>
          </button>
        </div>

        <p v-if="rawQ && !matchedPlans.length && !matchedProviders.length && !quickCommands.length"
           class="palette-group-label" aria-live="polite">
          未找到商家或套餐，试试更短的型号或地区名。
        </p>
        <div v-if="quickCommands.length">
          <div class="palette-group-label">快捷导航</div>
          <button
            v-for="cmd in quickCommands"
            :key="cmd.id"
            type="button"
            class="palette-item"
            data-action="palette-cmd"
            :data-cmd="cmd.id"
            @click="handleQuickCmd(cmd.id)"
          >
            <span>{{ cmd.label }}</span>
            <span class="palette-item-sub">{{ cmd.sub }}</span>
          </button>
        </div>
      </div>
    </ElDialog>
  </div>
</template>
