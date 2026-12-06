<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ElAlert, ElButton, ElIcon } from "element-plus";
import { ArrowDown, Refresh } from "@element-plus/icons-vue";
import { formatDateTime, fxFreshness, monitorFreshness } from "@resnode-radar/contracts";

const props = defineProps({
  store: {
    type: Object,
    required: true
  }
});

const countdownNow = ref(Date.now());
// Narrow screens clamp the honest warning to 3 lines; the full text always stays in the DOM (a11y + tests).
// Sync failures (danger) are never clamped so the retry countdown stays visible.
const expanded = ref(false);
const listRef = ref(null);
const clampOverflow = ref(false);
let countdownTimer = null;

function stopCountdownTimer() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

watch(
  () => props.store.state.nextRetryAt,
  (nextRetryAt) => {
    stopCountdownTimer();
    if (!Number.isFinite(nextRetryAt)) return;
    countdownNow.value = Date.now();
    countdownTimer = setInterval(() => {
      countdownNow.value = Date.now();
    }, 1000);
  },
  { immediate: true }
);

function measureClamp() {
  const el = listRef.value;
  clampOverflow.value = Boolean(el && el.scrollHeight - el.clientHeight > 1);
}

function handleResize() {
  if (!expanded.value) measureClamp();
}

onMounted(() => {
  globalThis.window?.addEventListener?.("resize", handleResize, { passive: true });
});

onBeforeUnmount(() => {
  stopCountdownTimer();
  globalThis.window?.removeEventListener?.("resize", handleResize);
});

const retryInSeconds = computed(() => {
  const nextRetryAt = props.store.state.nextRetryAt;
  if (!Number.isFinite(nextRetryAt)) return 0;
  return Math.max(0, Math.ceil((nextRetryAt - countdownNow.value) / 1000));
});

function formatErrorReason(errorDetail) {
  if (!errorDetail) return "";
  if (errorDetail.code === "TIMEOUT") return "请求超时";
  return errorDetail.detail || errorDetail.message || "网络异常";
}

const warnings = computed(() => {
  const s = props.store.state;
  const payload = props.store.rawPayload.value;
  if (s.loadState !== "ready" || !payload) return [];

  const list = [];
  const freshness = monitorFreshness(payload.generatedAt, props.store.nowMs.value);
  const fx = fxFreshness(payload.exchangeRates, props.store.nowMs.value);

  if (s.errorDetail) {
    const reason = formatErrorReason(s.errorDetail);
    if (s.refreshing) {
      list.push(`后台刷新失败（${reason}），正在自动重新读取最新快照…`);
    } else if (retryInSeconds.value > 0) {
      list.push(
        `后台刷新失败（${reason}），将在 ${retryInSeconds.value} 秒后自动重试，当前仍展示上一次已加载快照。`
      );
    } else {
      list.push(`后台刷新失败（${reason}），当前仍展示上一次已加载快照。`);
    }
  }
  if (freshness.stale) {
    list.push(
      `当前快照生成于 ${formatDateTime(payload.generatedAt)}（已超过 30 分钟，采集可能已中断），库存与价格可能已发生变化，下单前请以官方页面为准。`
    );
  }
  if (!fx.valid) {
    list.push(
      fx.expired
        ? `ECB 参考汇率快照日期为 ${fx.date}，已超 7 天有效期，前端已自动暂停所有外币人民币折算，仅保留原始账单报价。`
        : "ECB 参考汇率快照缺失或异常，外币套餐已暂停人民币折算。"
    );
  }
  return list;
});

const isDanger = computed(() => Boolean(props.store.state.errorDetail));
const isCollapsed = computed(() => !expanded.value && !isDanger.value);
const showClampToggle = computed(() => !isDanger.value && (expanded.value || clampOverflow.value));

watch(
  [listRef, isCollapsed, () => warnings.value.join("|")],
  () => {
    if (!listRef.value) {
      expanded.value = false;
      clampOverflow.value = false;
    } else if (isCollapsed.value) {
      measureClamp();
    }
  },
  { flush: "post" }
);
</script>

<template>
  <div class="status-banner-wrap app-banner-slot" data-app-banner :hidden="warnings.length === 0">
    <ElAlert
      v-if="warnings.length > 0"
      class="radar-status-alert"
      :class="{ 'is-collapsed': isCollapsed }"
      :type="isDanger ? 'error' : 'warning'"
      :closable="false"
      show-icon
      role="status"
      data-status-banner
    >
      <template #default>
        <div id="status-banner-text" ref="listRef" class="alert-banner-list">
          <strong>{{ isDanger ? "数据同步告警" : "数据时效与口径提醒" }}：</strong>
          <span>{{ warnings.join(" · ") }}</span>
        </div>
        <div class="alert-banner-actions">
          <ElButton
            v-if="showClampToggle"
            class="radar-el-btn alert-banner-toggle"
            size="small"
            text
            data-action="toggle-status-banner"
            aria-controls="status-banner-text"
            :aria-expanded="String(expanded)"
            @click="expanded = !expanded"
          >
            {{ expanded ? "收起" : "展开" }}
            <ElIcon class="alert-banner-chevron" :class="{ 'is-open': expanded }"><ArrowDown /></ElIcon>
          </ElButton>
          <ElButton
            class="radar-el-btn"
            size="small"
            :type="isDanger ? 'danger' : 'warning'"
            plain
            data-action="refresh-snapshot"
            @click="store.refreshSnapshot({ force: true })"
          >
            <ElIcon style="margin-right: 4px"><Refresh /></ElIcon>
            {{ store.state.refreshing ? "正在重新读取…" : "立即重新读取" }}
          </ElButton>
        </div>
      </template>
    </ElAlert>
  </div>
</template>
