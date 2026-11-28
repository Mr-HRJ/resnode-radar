<script setup>
import { computed } from "vue";
import {
  buildGoUrl,
  formatCny,
  getActiveFeaturedSponsors,
  plain,
  safeUrl
} from "@resnode-radar/contracts";

const props = defineProps({
  store: {
    type: Object,
    required: true
  },
  overrides: {
    type: Object,
    default: null
  }
});

const sponsors = computed(() =>
  getActiveFeaturedSponsors(
    props.store.plans.value,
    props.store.nowMs.value,
    props.overrides || props.store.state?.sponsorsOverrides || null
  )
);

function formatSponsorFloor(bestPlan) {
  if (!bestPlan) return "";
  const cny = bestPlan._pricing?.cnyMonthly;
  if (Number.isFinite(cny)) {
    return `${formatCny(cny)}/月起`;
  }
  return bestPlan._pricing?.displayLabel || plain(bestPlan.price) || "";
}

function resolveSponsorHref(item) {
  const rawOrder = safeUrl(item.bestPlan?.orderUrl);
  return buildGoUrl(item.providerId, {
    targetUrl: rawOrder || "",
    productId: item.bestPlan?.id || "",
    src: "sponsor"
  });
}
</script>

<template>
  <section
    v-if="sponsors.length > 0"
    class="sponsor-strip"
    data-sponsor-strip
    aria-label="合作精选推荐"
  >
    <article
      v-for="item in sponsors"
      :key="item.id"
      class="sponsor-card"
      :data-sponsor-provider="item.providerId"
    >
      <div class="sponsor-card-main">
        <span class="sponsor-badge">{{ item.badgeLabel || "合作精选" }}</span>
        <strong class="sponsor-provider">{{ item.providerName }}</strong>
        <span class="sponsor-headline" :title="plain(item.headline)">
          {{ plain(item.headline) }}
        </span>
        <span v-if="item.note" class="sponsor-note">{{ plain(item.note) }}</span>
      </div>

      <div class="sponsor-card-actions">
        <span class="pill pill-ok num">实时在售 {{ item.availCount }} 款</span>
        <span v-if="formatSponsorFloor(item.bestPlan)" class="sponsor-price mono num">
          {{ formatSponsorFloor(item.bestPlan) }}
        </span>
        <button
          v-if="item.promoCode"
          type="button"
          class="promo-copy-chip"
          data-stop-row
          data-action="copy-promo"
          :data-promo-code="item.promoCode"
          :title="`${item.promoLabel || '结账可用优惠码'} · 点击复制`"
          @click.stop="store.copyPromoCode(item.promoCode, item.providerName)"
        >
          优惠码 {{ item.promoCode }}
        </button>
        <button
          type="button"
          class="btn btn-xs btn-soft"
          data-action="filter-sponsor"
          :data-provider-id="item.providerId"
          @click="store.drillProvider(item.providerId, 'available')"
        >
          查看在售
        </button>
        <a
          v-if="resolveSponsorHref(item)"
          class="btn-buy-cta"
          :href="resolveSponsorHref(item)"
          target="_blank"
          rel="sponsored nofollow noopener noreferrer"
        >
          直达选购 ↗
        </a>
      </div>
    </article>
  </section>
</template>
