<script setup>
import { computed } from "vue";
import { ElButton, ElIcon } from "element-plus";
import { Star, StarFilled, Switch } from "@element-plus/icons-vue";
import {
  getAffiliateMeta,
  plain,
  safeUrl
} from "@resnode-radar/contracts";
import PlanStock from "./PlanStock.vue";
import PlanTagBadge from "../icons/PlanTagBadge.vue";
import {
  buildPriceMeta,
  needsOrderCheck,
  recentPlanEvent,
  resolveDealBadge,
  renderSpecsParts,
  resolveGoHref,
  roleSolidBadgeClass,
  routeChipClass
} from "../../utils/plan-presenters.js";

const props = defineProps({
  plan: {
    type: Object,
    required: true
  },
  store: {
    type: Object,
    required: true
  }
});

const isSaved = computed(() => props.store.state.savedKeys.has(props.plan._key));
const isCompared = computed(() => props.store.state.compareKeys.includes(props.plan._key));
const isInspected = computed(() => props.store.state.inspectId === props.plan.id);
const isSoldout = computed(() => props.plan.status === "unavailable");
const sp = computed(() => renderSpecsParts(props.plan));
const affMeta = computed(() =>
  getAffiliateMeta(props.plan._providerId || props.plan.providerId)
);
const orderHref = computed(() => {
  const raw = safeUrl(props.plan.orderUrl);
  if (!raw) return "";
  return resolveGoHref(props.plan._providerId || props.plan.providerId || props.plan, {
    targetUrl: raw,
    productId: props.plan.id || "",
    src: "card"
  });
});

const dealBadge = computed(() => resolveDealBadge(props.plan, props.store.state.filters.deal));
const eventSpark = computed(() => recentPlanEvent(props.plan, props.store.nowMs.value));
const checkOrder = computed(() =>
  needsOrderCheck(props.plan, props.store.nowMs.value, props.store.isStale.value)
);

const regionLabel = computed(() => {
  const loc = props.plan._location;
  if (!loc || loc.isPending) return { pending: true, code: "--", label: "地区待核验", title: "" };
  const label =
    loc.sub && loc.sub !== loc.primary && !loc.sub.startsWith("+")
      ? `${loc.sub}·${loc.primary}`
      : loc.primary;
  return { pending: false, code: loc.code, label, title: loc.fullTitle };
});

const netChips = computed(() => {
  const rp = props.plan._classify.routeProfile || { chips: [] };
  return (rp.chips || []).slice(0, 3).filter((ch) => ch.label !== "国际无优化");
});

const priceDisplay = computed(() => buildPriceMeta(props.plan));

function handleCardClick(event) {
  if (event?.target?.closest?.("[data-stop-row]")) return;
  props.store.openInspector(props.plan.id);
}
</script>

<template>
  <article
    class="plan-card"
    :class="{
      'is-home': plan._classify.isResidential,
      'is-inspected': isInspected,
      'is-soldout': isSoldout
    }"
    data-action="inspect-plan"
    :data-product-id="plan.id"
    @click="handleCardClick"
  >
    <div class="plan-card-top">
      <div class="plan-card-vendor">
        <PlanTagBadge
          v-if="dealBadge"
          :tag="dealBadge.tag"
          interactive
          :is-active-filter="dealBadge.isActiveFilter"
          @select="store.toggleDealFilter($event)"
        />
        <strong :title="plan._providerName">{{ plan._providerName }}</strong>
        <span
          class="region-tag"
          :title="regionLabel.pending ? undefined : regionLabel.title"
        >
          <span class="iso-code">{{ regionLabel.code }}</span>
          <span class="region-tag-text">{{ regionLabel.label }}</span>
        </span>
      </div>

      <PlanStock :plan="plan" :needs-check="checkOrder" />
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

    <div class="net-stack">
      <span :class="roleSolidBadgeClass(plan._classify.ipTier.tone)">
        {{ plan._classify.ipTier.label }}
      </span>
      <span
        v-if="plan._classify.routeProfile?.headline"
        class="pill"
        :class="
          plan._classify.routeProfile.headlineTone?.startsWith('opt')
            ? 'pill-vps'
            : plan._classify.routeProfile.headlineTone === 'home'
              ? 'pill-home'
              : 'pill-neutral'
        "
      >
        {{ plan._classify.routeProfile.headline }}
      </span>
      <span
        v-for="ch in netChips"
        :key="ch.label"
        :class="routeChipClass(ch.tone)"
      >
        {{ ch.label }}
      </span>
      <span
        v-if="plan._isSnapshot"
        class="net-micro-tag is-warn"
        title="第三方 Reader 公开快照"
      >
        快照
      </span>
      <span
        v-if="eventSpark"
        :class="eventSpark.cls"
        style="height: 19px; padding: 0 5px"
        :title="eventSpark.title"
      >
        {{ eventSpark.text }}
      </span>
      <button
        v-if="affMeta.hasPromo"
        type="button"
        class="promo-copy-chip"
        data-stop-row
        data-action="copy-promo"
        :data-promo-code="affMeta.promoCode"
        :title="`${affMeta.promoLabel} · 点击复制`"
        @click.stop="store.copyPromoCode(affMeta.promoCode, plan._providerName)"
      >
        优惠码 {{ affMeta.promoCode }}
      </button>
    </div>

    <div class="plan-card-specs">
      <span :title="sp.compactHw">配置：{{ sp.compactHw }}</span>
      <span :title="sp.compactNet">网络：{{ sp.compactNet }}</span>
    </div>

    <div class="plan-card-foot">
      <div class="plan-card-price">
        <span
          class="price-primary num"
          :class="{ 'is-promo price-promo-pulse': priceDisplay.isPromo }"
          :title="plan._pricing.originalLabel"
        >
          {{ plan._pricing.displayLabel }}
        </span>
        <span class="num" :class="priceDisplay.subClass" :title="priceDisplay.subTitle">
          {{ priceDisplay.cnyDisplay }}
        </span>
      </div>

      <div class="row-actions" data-stop-row @click.stop>
        <ElButton
          size="small"
          class="radar-row-btn btn btn-sm btn-star"
          :class="{ 'is-active': isSaved }"
          data-action="toggle-save"
          :data-key="plan._key"
          :aria-label="isSaved ? '取消收藏' : '收藏'"
          :aria-pressed="String(isSaved)"
          @click.stop="store.toggleSave(plan._key)"
        >
          <ElIcon class="row-act-icon" aria-hidden="true">
            <StarFilled v-if="isSaved" />
            <Star v-else />
          </ElIcon>
        </ElButton>
        <ElButton
          size="small"
          class="radar-row-btn btn btn-sm"
          :class="{ 'is-active': isCompared }"
          data-action="toggle-compare"
          :data-key="plan._key"
          :aria-label="isCompared ? '移出对比' : '加入对比'"
          :aria-pressed="String(isCompared)"
          @click.stop="store.toggleCompare(plan._key)"
        >
          <ElIcon class="row-act-icon" aria-hidden="true"><Switch /></ElIcon>
        </ElButton>
        <a
          v-if="orderHref"
          class="btn-buy-cta"
          :class="{ 'is-verify': checkOrder }"
          :aria-label="`${checkOrder ? '去官网核验' : '前往官方订购页'}：${plain(plan.name)}`"
          :href="orderHref"
          target="_blank"
          rel="sponsored nofollow noopener noreferrer"
          @click.stop
        >
          {{ checkOrder ? "官网核验" : "直达购买" }} ↗
        </a>
        <ElButton
          v-else
          size="small"
          class="radar-row-btn btn btn-sm"
          data-action="inspect-plan"
          :data-product-id="plan.id"
          @click.stop="store.openInspector(plan.id)"
        >
          证据
        </ElButton>
      </div>
    </div>
  </article>
</template>
