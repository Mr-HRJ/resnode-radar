<script setup>
import { computed } from "vue";
import { isInviteRequiredPlan } from "../../utils/plan-presenters.js";

const props = defineProps({
  plan: { type: Object, required: true },
  needsCheck: { type: Boolean, required: true },
  compact: Boolean
});

const badge = computed(() => {
  const { plan, needsCheck } = props;
  if (plan.status === "unavailable") return { tone: "danger", text: "售罄", note: "暂不可购" };
  if (isInviteRequiredPlan(plan)) return { tone: "warn", text: "需邀请码", note: "非公开可购" };
  if (plan.status !== "available") return { tone: "neutral", text: "状态未知", note: "需进官网核验" };
  if (plan._isSnapshot) return { tone: "warn", text: "快照有货", note: "第三方快照" };
  if (needsCheck) {
    return {
      tone: "warn",
      text: "待核验",
      note: plan._isExactStock ? `快照余 ${plan.stockCount}` : "以官网为准"
    };
  }
  if (plan._isExactStock) {
    const low = plan.stockCount <= 5;
    return { tone: "ok", text: `余 ${plan.stockCount}`, note: low ? "紧俏现货" : "精确现货", low };
  }
  return { tone: "ok", text: "可订购", note: "官方入口 · 未报数" };
});
</script>

<template>
  <span
    v-if="compact"
    class="pill"
    :class="`pill-${badge.tone}`"
    :title="badge.note"
  >
    {{ badge.text }}{{ isInviteRequiredPlan(plan) ? " · 非公开可购" : "" }}
  </span>
  <div v-else class="stock-stack">
    <span class="pill num" :class="[`pill-${badge.tone}`, { 'pill-low-stock': badge.low }]">
      <span v-if="badge.tone === 'ok'" class="radar-ping-dot" aria-hidden="true"></span>
      {{ badge.text }}
    </span>
    <span class="stock-sub" :class="{ 'is-exact': badge.tone === 'ok' && plan._isExactStock }">
      {{ badge.note }}
    </span>
  </div>
</template>
