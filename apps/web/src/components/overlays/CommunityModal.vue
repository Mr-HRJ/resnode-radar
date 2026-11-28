<script setup>
import { computed, nextTick, ref, watch } from "vue";
import { ElButton, ElDialog, ElIcon } from "element-plus";
import { Close } from "@element-plus/icons-vue";
import { safeUrl } from "@resnode-radar/contracts";

const props = defineProps({
  store: {
    type: Object,
    required: true
  }
});

const visible = computed(() => Boolean(props.store.state.communityModalOpen));
const cfg = computed(() => props.store.state.communityConfig);

const wechatQrFallback = ref(false);

function sanitizeImgSrc(rawUrl) {
  const val = String(rawUrl ?? "").trim();
  if (!val) return "";
  if (val.startsWith("/") || val.startsWith("./") || val.startsWith("../")) {
    if (val.includes("javascript:") || val.includes("data:")) return "";
    return val;
  }
  return safeUrl(val);
}

const wechatQrSrc = computed(() => sanitizeImgSrc(cfg.value?.wechatQrUrl));
const tgChannelHref = computed(() => safeUrl(cfg.value?.telegramChannelUrl));
const tgGroupHref = computed(() => safeUrl(cfg.value?.telegramGroupUrl));

watch(
  () => [visible.value, cfg.value?.wechatQrUrl],
  ([isOpen]) => {
    if (isOpen) {
      wechatQrFallback.value = false;
    }
  }
);

function handleBeforeClose(done) {
  props.store.setCommunityModalOpen(false);
  done(true);
}

async function handleOpenAutoFocus() {
  if (!visible.value) return;
  await nextTick();
  await nextTick();
  if (!visible.value) return;
  const doc = globalThis.document;
  const dialog = doc?.querySelector?.("[data-community-modal] .el-dialog");
  const active = doc?.activeElement;
  if (dialog && active && dialog.contains(active) && active !== dialog) return;
  doc?.querySelector?.("[data-community-modal] [data-action='close-community']")?.focus?.();
}

function handleTrapTabKeydown(event) {
  if (event.key !== "Tab" || !visible.value) return;
  const doc = globalThis.document;
  const dialog = doc?.querySelector?.("[data-community-modal] .el-dialog");
  if (!dialog) return;
  const focusables = [
    ...dialog.querySelectorAll(
      "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"
    )
  ].filter((el) => !el.disabled && !el.hidden && el.getClientRects?.().length > 0);
  if (focusables.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = doc?.activeElement;
  if (!event.shiftKey && (active === last || !dialog.contains(active))) {
    event.preventDefault();
    first.focus();
  } else if (event.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
    event.preventDefault();
    last.focus();
  }
}
</script>

<template>
  <div
    class="ep-overlay-host"
    data-community-modal
    :hidden="!visible"
    @keydown="handleTrapTabKeydown"
  >
    <ElDialog
      v-if="visible"
      class="radar-el-dialog"
      width="min(960px, 94vw)"
      top="6vh"
      :model-value="visible"
      :append-to-body="false"
      :show-close="false"
      :close-on-press-escape="false"
      :destroy-on-close="true"
      :before-close="handleBeforeClose"
      title="加入 VPS雷达 补货通知与跨境运维社群"
      @open-auto-focus="handleOpenAutoFocus"
    >
      <template #header="{ titleId }">
        <div class="modal-flex-head">
          <div>
            <h2 :id="titleId" class="modal-main-title">
              加入 VPS雷达 补货通知与跨境运维社群
            </h2>
            <p class="modal-sub-desc">
              20 分钟高频探测传家宝补货与同周期降价 · 聚合海外服务器硬件跑分、ASN 核验与正规 Linux 运维交流
            </p>
          </div>
          <ElButton
            class="radar-el-btn"
            size="small"
            text
            circle
            data-action="close-community"
            aria-label="关闭社群矩阵弹窗"
            @click="store.setCommunityModalOpen(false)"
          >
            <ElIcon><Close /></ElIcon>
          </ElButton>
        </div>
      </template>

      <div class="community-grid">
        <!-- Card 1: Telegram -->
        <article class="community-card is-featured" data-community-card="telegram">
          <div class="community-card-head">
            <span class="badge-solid badge-solid-opt">主力推荐</span>
            <span class="mono community-handle">{{ cfg.telegramChannelHandle }}</span>
          </div>
          <h3 class="community-card-title">Telegram 实时异动播报 &amp; 讨论大群</h3>
          <p class="community-card-desc">
            禁言广播频道<strong>仅推补货与降价不刷屏</strong>；讨论大群启用 Topics 话题分区，沉淀真家宽与回国优化实测。
          </p>

          <div class="community-tg-actions">
            <a
              v-if="tgChannelHref"
              class="btn btn-sm btn-primary community-full-btn"
              :href="tgChannelHref"
              target="_blank"
              rel="noopener noreferrer"
              data-community-tg-channel
            >
              📢 订阅禁言补货频道 ↗
            </a>
            <a
              v-if="tgGroupHref"
              class="btn btn-sm btn-soft community-full-btn"
              :href="tgGroupHref"
              target="_blank"
              rel="noopener noreferrer"
              data-community-tg-group
            >
              💬 进入 Topics 分区讨论群（{{ cfg.telegramGroupHandle }}）↗
            </a>
          </div>

          <div class="community-topic-block">
            <span class="community-mini-label">交流群核心讨论分区：</span>
            <div class="community-topic-pills">
              <span
                v-for="topic in cfg.telegramTopics"
                :key="topic"
                class="pill pill-vps"
              >
                {{ topic }}
              </span>
            </div>
          </div>

          <div class="community-bot-box">
            <div class="community-mini-label">
              机器人实时查机指令（<code>{{ cfg.telegramBotHandle }}</code>）：
            </div>
            <div class="community-cmd-row">
              <button
                type="button"
                class="community-cmd-chip mono"
                data-action="copy-bot-cmd"
                title="点击复制查商家现货指令"
                @click="store.copyTextWithToast('/stock bwh', '查机指令')"
              >
                /stock 商家名
              </button>
              <button
                type="button"
                class="community-cmd-chip mono"
                data-action="copy-bot-cmd"
                title="点击复制查真家宽指令"
                @click="store.copyTextWithToast('/home US', '查家宽指令')"
              >
                /home US
              </button>
            </div>
          </div>
        </article>

        <!-- Card 2: WeChat -->
        <article class="community-card" data-community-card="wechat">
          <div class="community-card-head">
            <span class="pill pill-home">{{ cfg.wechatGroupCount || 10 }} 群自动分流</span>
            <span class="mono community-handle">{{ cfg.wechatId }}</span>
          </div>
          <h3 class="community-card-title">微信合规运维交流群（1～{{ cfg.wechatGroupCount || 10 }} 群）</h3>
          <p class="community-card-desc">{{ cfg.wechatNote }}</p>

          <div class="community-topic-pills" style="margin-bottom: 10px">
            <span class="pill pill-vps">1～{{ cfg.wechatGroupCount || 10 }} 群已建好</span>
            <span class="pill pill-vps">满 200 人自动切下一群</span>
            <span class="pill pill-vps">每日合规早报推送</span>
          </div>

          <div class="community-qr-stage">
            <img
              v-if="wechatQrSrc && !wechatQrFallback"
              :src="wechatQrSrc"
              alt="站长微信二维码"
              class="community-qr-img"
              data-wechat-qr
              @error="wechatQrFallback = true"
            />
            <div v-else class="community-qr-placeholder" data-wechat-qr-fallback>
              <svg width="46" height="46" viewBox="0 0 48 48" fill="none" aria-hidden="true">
                <rect x="6" y="6" width="14" height="14" rx="2.5" stroke="currentColor" stroke-width="2.4" />
                <rect x="11" y="11" width="4" height="4" fill="currentColor" />
                <rect x="28" y="6" width="14" height="14" rx="2.5" stroke="currentColor" stroke-width="2.4" />
                <rect x="33" y="11" width="4" height="4" fill="currentColor" />
                <rect x="6" y="28" width="14" height="14" rx="2.5" stroke="currentColor" stroke-width="2.4" />
                <rect x="11" y="33" width="4" height="4" fill="currentColor" />
                <path d="M28 28h6v6h-6zM36 36h6v6h-6zM36 28h6v4h-6zM28 36h4v6h-4z" fill="currentColor" opacity="0.65" />
              </svg>
              <span>站长微信二维码待上传，请先复制微信号添加</span>
            </div>
          </div>

          <div class="community-copy-bar">
            <span class="community-copy-text">
              微信号：<strong class="mono">{{ cfg.wechatId }}</strong>
            </span>
            <ElButton
              size="small"
              type="primary"
              plain
              class="radar-el-btn"
              data-action="copy-wechat"
              @click="store.copyTextWithToast(cfg.wechatId, '站长微信号')"
            >
              复制微信号
            </ElButton>
          </div>
        </article>
      </div>

      <div class="community-compliance-banner" data-compliance-notice>
        <strong>合规提醒：</strong>
        <span>{{ cfg.complianceNotice }}</span>
      </div>
    </ElDialog>
  </div>
</template>
