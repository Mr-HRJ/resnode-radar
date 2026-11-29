<script setup>
import { computed } from "vue";
import {
  formatCny,
  getActiveFeaturedSponsors,
  monitorFreshness,
  plain,
  safeUrl
} from "@resnode-radar/contracts";
import { resolveGoHref } from "../../utils/plan-presenters.js";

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

const isSnapshotStale = computed(() => {
  if (typeof props.store.isStale === "boolean") return props.store.isStale;
  if (props.store.isStale?.value !== undefined) return Boolean(props.store.isStale.value);
  const generatedAt = props.store.rawPayload?.value?.generatedAt;
  if (!generatedAt) return false;
  return Boolean(monitorFreshness(generatedAt, props.store.nowMs?.value ?? Date.now()).stale);
});

function isPlanEvidenceStale(plan, nowMs) {
  if (!plan) return false;
  if (
    plan._isSnapshot ||
    plan.evidenceLevel?.value === "snapshot" ||
    plan.evidenceLevel?.value === "unverified"
  ) {
    return true;
  }
  const verification =
    plan.verification && typeof plan.verification === "object" ? plan.verification : null;
  if (verification) {
    if (verification.state && verification.state !== "verified") return true;
    if ("verifiedAt" in verification) {
      if (!verification.verifiedAt) return true;
      return Boolean(monitorFreshness(verification.verifiedAt, nowMs).stale);
    }
  }
  const ts = plan.fetchedAt;
  if (ts && monitorFreshness(ts, nowMs).stale) return true;
  return false;
}

function isSponsorEvidenceStale(item) {
  if (isSnapshotStale.value) return true;
  if (!item) return false;
  if (
    item.hasSnapshotEvidence ||
    item.hasUnverifiedEvidence ||
    item.bestPlan?._isSnapshot ||
    (Number.isInteger(item.liveAvailCount) && item.liveAvailCount < item.availCount)
  ) {
    return true;
  }
  const now = props.store.nowMs?.value ?? Date.now();
  if (isPlanEvidenceStale(item.bestPlan, now)) return true;
  const providerAvailPlans = (props.store.plans?.value || []).filter(
    (p) => p._providerId === item.providerId && p.status === "available"
  );
  if (providerAvailPlans.some((p) => isPlanEvidenceStale(p, now))) return true;
  return false;
}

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
  return resolveGoHref(item.providerId, {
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
    aria-label="合作赞助推荐"
  >
    <article
      v-for="item in sponsors"
      :key="item.id"
      class="sponsor-card"
      :data-sponsor-provider="item.providerId"
    >
      <div class="sponsor-card-main">
        <span class="sponsor-badge" data-sponsor-disclosure>合作赞助</span>
        <span
          v-if="item.badgeLabel && plain(item.badgeLabel) !== '合作赞助'"
          class="pill pill-vps sponsor-custom-tag"
          data-sponsor-tag
        >
          {{ plain(item.badgeLabel) }}
        </span>
        <strong class="sponsor-provider">{{ item.providerName }}</strong>
        <span class="sponsor-headline" :title="plain(item.headline)">
          {{ plain(item.headline) }}
        </span>
        <span v-if="item.note" class="sponsor-note">{{ plain(item.note) }}</span>
      </div>

      <div class="sponsor-card-actions">
        <span
          v-if="isSponsorEvidenceStale(item)"
          class="pill pill-warn num"
          data-sponsor-stock-stale
        >
          快照记录在售 {{ item.availCount }} 款（数据待刷新）
        </span>
        <span v-else class="pill pill-ok num" data-sponsor-stock-live>
          实时在售 {{ item.availCount }} 款
        </span>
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
