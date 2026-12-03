<script setup>
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import { ElButton, ElDialog, ElIcon } from "element-plus";
import { Close } from "@element-plus/icons-vue";
import { safeUrl } from "@resnode-radar/contracts";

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

const visible = computed(() => Boolean(props.store.state.communityModalOpen));
const cfg = computed(() => props.store.state.communityConfig);

const wechatQrFallback = ref(false);
const selectedWechatGroup = ref(0);
// Per-open-session manifest fetch state: { status: "pending" | "loaded" | "absent" | "error", data: object | null, token: number }
const wechatQrMetaByUrl = reactive({});
// Last successfully loaded manifest per URL, preserved across close/reopen so a transient
// 5xx/network error on reopen never restores a previously known-expired QR.
const lastKnownQrMetaByUrl = reactive({});
let metaSessionSeq = 0;
let metaRequestSeq = 0;
const activeMetaControllers = new Set();

const MODAL_CLOCK_TICK_MS = 1000;
const modalWallNowMs = ref(Date.now());
const storeClockAnchor = reactive({
  storeMs: Number.isFinite(props.store.nowMs?.value) ? props.store.nowMs.value : null,
  wallMs: Number.isFinite(props.store.nowMsWallAnchor?.value)
    ? props.store.nowMsWallAnchor.value
    : modalWallNowMs.value
});
let modalClockTimer = null;

function syncModalClock() {
  modalWallNowMs.value = Date.now();
}

function stopModalClock() {
  if (modalClockTimer !== null) {
    clearInterval(modalClockTimer);
    modalClockTimer = null;
  }
}

function startModalClock() {
  syncModalClock();
  stopModalClock();
  modalClockTimer = setInterval(() => {
    syncModalClock();
  }, MODAL_CLOCK_TICK_MS);
}

watch(
  () => [props.store?.nowMs?.value, props.store?.nowMsWallAnchor?.value],
  ([nextStoreMs, nextWallAnchor]) => {
    const wallMs = Date.now();
    storeClockAnchor.storeMs = Number.isFinite(nextStoreMs) ? nextStoreMs : null;
    storeClockAnchor.wallMs = Number.isFinite(nextWallAnchor) ? nextWallAnchor : wallMs;
    modalWallNowMs.value = wallMs;
  },
  { immediate: true, flush: "sync" }
);

const effectiveNowMs = computed(() => {
  if (storeClockAnchor.storeMs === null) {
    return modalWallNowMs.value;
  }
  const elapsed = Math.max(0, modalWallNowMs.value - storeClockAnchor.wallMs);
  return storeClockAnchor.storeMs + elapsed;
});

function pickVersionToken(...candidates) {
  for (const raw of candidates) {
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) return trimmed.slice(0, 64);
    }
  }
  return "";
}

function appendCacheBuster(rawUrl, version) {
  const url = String(rawUrl ?? "").trim();
  const token = String(version ?? "").trim();
  if (!url || !token) return url;
  const hashIdx = url.indexOf("#");
  const withoutHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const queryIdx = withoutHash.indexOf("?");
  const encoded = encodeURIComponent(token);
  if (queryIdx < 0) {
    return `${withoutHash}?v=${encoded}${hash}`;
  }
  const path = withoutHash.slice(0, queryIdx);
  const rawQuery = withoutHash.slice(queryIdx + 1);
  const keptParams = rawQuery
    .split("&")
    .filter((part) => part && !/^v(?:=|$)/.test(part));
  keptParams.push(`v=${encoded}`);
  return `${path}?${keptParams.join("&")}${hash}`;
}

function resolveWechatQrMetaEntry(meta, group, src) {
  if (!meta || typeof meta !== "object" || !src) return null;
  if (meta.groups && typeof meta.groups === "object" && !Array.isArray(meta.groups)) {
    if (group?.groupNumber != null) {
      const entry = meta.groups[String(group.groupNumber)];
      if (entry && typeof entry === "object" && (!entry.file || srcMatchesFile(src, entry.file))) {
        return entry;
      }
    }
    for (const entry of Object.values(meta.groups)) {
      if (entry && typeof entry === "object" && srcMatchesFile(src, entry.file)) {
        return entry;
      }
    }
  }
  return null;
}

function deriveWechatQrMetaUrl(rawSrc) {
  const src = String(rawSrc ?? "").trim();
  if (!src) return "";
  const clean = src.split(/[?#]/, 1)[0];
  if (!clean) return "";
  if (/^https?:\/\//i.test(clean)) {
    try {
      return new URL("wechat-qr-meta.json", clean).href;
    } catch {
      return "";
    }
  }
  const lastSlash = clean.lastIndexOf("/");
  if (lastSlash < 0) return "./wechat-qr-meta.json";
  return `${clean.slice(0, lastSlash + 1)}wechat-qr-meta.json`;
}

function srcMatchesFile(src, file) {
  if (!file || typeof file !== "string") return false;
  const cleanSrc = String(src ?? "").split(/[?#]/, 1)[0];
  return cleanSrc === file || cleanSrc.endsWith(`/${file}`);
}

function resetWechatQrMetaState() {
  metaSessionSeq += 1;
  for (const ctrl of activeMetaControllers) {
    ctrl.abort();
  }
  activeMetaControllers.clear();
  for (const url of Object.keys(wechatQrMetaByUrl)) {
    delete wechatQrMetaByUrl[url];
  }
}

async function loadWechatQrMeta(metaUrl, { force = false } = {}) {
  if (!metaUrl || !visible.value) return;
  const existing = wechatQrMetaByUrl[metaUrl];
  if (
    !force &&
    existing &&
    (existing.status === "pending" ||
      existing.status === "loaded" ||
      existing.status === "absent")
  ) {
    return;
  }
  if (typeof props.store?.fetchRequest !== "function") return;

  const sessionToken = metaSessionSeq;
  const requestToken = ++metaRequestSeq;
  const ctrl = new AbortController();
  activeMetaControllers.add(ctrl);
  wechatQrMetaByUrl[metaUrl] = { status: "pending", data: null, token: requestToken };

  const isStale = () =>
    sessionToken !== metaSessionSeq ||
    !visible.value ||
    ctrl.signal.aborted ||
    wechatQrMetaByUrl[metaUrl]?.token !== requestToken;

  try {
    const res = await props.store.fetchRequest(metaUrl, {
      cache: "no-store",
      signal: ctrl.signal,
      headers: { accept: "application/json" }
    });
    if (isStale()) return;
    if (!res) {
      syncModalClock();
      wechatQrMetaByUrl[metaUrl] = { status: "error", data: null, token: requestToken };
      return;
    }
    if (res.status === 404) {
      syncModalClock();
      wechatQrMetaByUrl[metaUrl] = { status: "absent", data: null, token: requestToken };
      return;
    }
    if (res.ok) {
      try {
        const json = await res.json();
        if (isStale()) return;
        if (
          json &&
          typeof json === "object" &&
          !Array.isArray(json) &&
          (typeof json.expiresAt === "string" ||
            (json.groups && typeof json.groups === "object" && !Array.isArray(json.groups)))
        ) {
          syncModalClock();
          wechatQrMetaByUrl[metaUrl] = { status: "loaded", data: json, token: requestToken };
          lastKnownQrMetaByUrl[metaUrl] = json;
          return;
        }
      } catch {
        if (isStale()) return;
        // Non-JSON response: settle for this open session, retryable on next modal open
      }
    }
    if (isStale()) return;
    syncModalClock();
    wechatQrMetaByUrl[metaUrl] = { status: "error", data: null, token: requestToken };
  } catch {
    if (isStale()) return;
    // Transient network error: settle for this open session, retryable on next modal open
    syncModalClock();
    wechatQrMetaByUrl[metaUrl] = { status: "error", data: null, token: requestToken };
  } finally {
    activeMetaControllers.delete(ctrl);
  }
}

function sanitizeImgSrc(rawUrl) {
  const val = String(rawUrl ?? "").trim();
  if (!val) return "";
  if (val.startsWith("/") || val.startsWith("./") || val.startsWith("../")) {
    if (val.includes("javascript:") || val.includes("data:")) return "";
    return val;
  }
  return safeUrl(val);
}

const wechatGroupList = computed(() => {
  let baseGroups;
  if (Array.isArray(cfg.value?.wechatGroupQrItems) && cfg.value.wechatGroupQrItems.length > 0) {
    baseGroups = cfg.value.wechatGroupQrItems
      .map((item) => ({
        key: `g-${item?.groupNumber}`,
        groupNumber: Number.isInteger(item?.groupNumber) ? item.groupNumber : 1,
        label: `群${Number.isInteger(item?.groupNumber) ? item.groupNumber : 1}`,
        src: sanitizeImgSrc(item?.url)
      }))
      .filter((item) => Boolean(item.src));
  } else {
    const list = Array.isArray(cfg.value?.wechatGroupQrUrls) ? cfg.value.wechatGroupQrUrls : [];
    baseGroups = list
      .map((u, idx) => ({
        key: `g-${idx + 1}`,
        groupNumber: idx + 1,
        label: `群${idx + 1}`,
        src: sanitizeImgSrc(u)
      }))
      .filter((item) => Boolean(item.src));
  }

  const customPrimary = sanitizeImgSrc(cfg.value?.wechatQrUrl);
  if (customPrimary && baseGroups.length > 0 && !baseGroups.some((g) => g.src === customPrimary)) {
    return [
      { key: "primary", groupNumber: null, label: "主群", src: customPrimary },
      ...baseGroups
    ];
  }
  return baseGroups;
});

const wechatGroupRangeLabel = computed(() => {
  const nums = wechatGroupList.value
    .map((g) => g.groupNumber)
    .filter((n) => Number.isInteger(n));
  if (nums.length === 0) {
    return `${cfg.value?.wechatGroupCount || 1} 群`;
  }
  if (nums.length === 1) {
    return `群${nums[0]}`;
  }
  const isContiguous = nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);
  if (isContiguous) {
    return `${nums[0]}～${nums[nums.length - 1]} 群`;
  }
  return `群${nums.join("、")}`;
});

const hasMultipleWechatGroups = computed(() => wechatGroupList.value.length > 1);

const wechatCardBadgeLabel = computed(() =>
  hasMultipleWechatGroups.value ? `${wechatGroupList.value.length} 群扫码直进` : "微信扫码直进"
);

const wechatCardTitle = computed(() =>
  hasMultipleWechatGroups.value ? `微信技术交流群（${wechatGroupRangeLabel.value}）` : "微信技术交流群"
);

const activeWechatGroup = computed(() => {
  const groups = wechatGroupList.value;
  return groups[selectedWechatGroup.value] || groups[0] || null;
});

const wechatQrSrc = computed(() => {
  return activeWechatGroup.value?.src || sanitizeImgSrc(cfg.value?.wechatQrUrl);
});

const activeMetaUrl = computed(() => deriveWechatQrMetaUrl(wechatQrSrc.value));

const activeWechatQrMeta = computed(() => {
  const url = activeMetaUrl.value;
  if (!url) return null;
  const current = wechatQrMetaByUrl[url];
  if (current?.status === "loaded" && current.data) {
    return current.data;
  }
  return lastKnownQrMetaByUrl[url] || null;
});

const activeWechatQrMetaEntry = computed(() => {
  return resolveWechatQrMetaEntry(
    activeWechatQrMeta.value,
    activeWechatGroup.value,
    wechatQrSrc.value
  );
});

const activeWechatQrVersion = computed(() => {
  const meta = activeWechatQrMeta.value;
  if (!meta || typeof meta !== "object") return "";
  const entry = activeWechatQrMetaEntry.value;
  return pickVersionToken(
    entry?.sha256,
    entry?.updatedAt,
    entry?.generatedAt,
    entry?.exportedAt,
    meta.sha256,
    meta.updatedAt,
    meta.generatedAt,
    meta.exportedAt
  );
});

const wechatQrImgSrc = computed(() => {
  const base = wechatQrSrc.value;
  if (!base) return "";
  return appendCacheBuster(base, activeWechatQrVersion.value);
});

const isWechatQrMetaPending = computed(() => {
  if (!visible.value) return false;
  if (props.store.state?.communityConfigLoading) return true;
  if (!wechatQrSrc.value) return false;
  if (activeWechatGroup.value?.expiresAt || cfg.value?.wechatQrExpiresAt) return false;
  if (typeof props.store?.fetchRequest !== "function") return false;
  const metaUrl = activeMetaUrl.value;
  if (!metaUrl) return false;
  const entry = wechatQrMetaByUrl[metaUrl];
  return !entry || entry.status === "pending";
});

const activeWechatQrExpiresAt = computed(() => {
  const group = activeWechatGroup.value;
  if (group?.expiresAt) return group.expiresAt;
  if (cfg.value?.wechatQrExpiresAt) return cfg.value.wechatQrExpiresAt;
  const meta = activeWechatQrMeta.value;
  if (!meta || typeof meta !== "object") return null;
  const src = wechatQrSrc.value;
  if (!src) return null;

  const entry = activeWechatQrMetaEntry.value;
  if (entry && typeof entry.expiresAt === "string") {
    return entry.expiresAt;
  }
  if (typeof meta.expiresAt === "string") {
    return meta.expiresAt;
  }
  return null;
});

const isWechatQrExpired = computed(() => {
  const raw = activeWechatQrExpiresAt.value;
  if (!raw) return false;
  const ms = Date.parse(String(raw));
  if (!Number.isFinite(ms)) return false;
  return effectiveNowMs.value >= ms;
});

function selectWechatGroup(idx) {
  syncModalClock();
  selectedWechatGroup.value = idx;
  wechatQrFallback.value = false;
}

const tgChannelHref = computed(() => safeUrl(cfg.value?.telegramChannelUrl));
const tgGroupHref = computed(() => safeUrl(cfg.value?.telegramGroupUrl));
const xAccountHref = computed(() => safeUrl(cfg.value?.xUrl));

watch(
  () => [visible.value, cfg.value?.wechatQrUrl],
  ([isOpen], prev = [false, null]) => {
    const wasOpen = Boolean(prev?.[0]);
    if (isOpen) {
      if (!wasOpen) {
        resetWechatQrMetaState();
        startModalClock();
      } else {
        syncModalClock();
      }
      selectedWechatGroup.value = 0;
      wechatQrFallback.value = false;
    } else if (wasOpen) {
      stopModalClock();
      resetWechatQrMetaState();
    }
  },
  { immediate: true }
);

watch(
  () => [visible.value, Boolean(props.store.state?.communityConfigLoading), activeMetaUrl.value],
  ([isOpen, configLoading, metaUrl], prev = [false, false, ""]) => {
    const wasOpen = Boolean(prev?.[0]);
    if (isOpen && !configLoading) {
      syncModalClock();
      if (metaUrl) {
        void loadWechatQrMeta(metaUrl, { force: !wasOpen });
      }
    }
  },
  { immediate: true }
);

watch(wechatQrImgSrc, (nextSrc, prevSrc) => {
  if (nextSrc !== prevSrc) {
    wechatQrFallback.value = false;
  }
});

onBeforeUnmount(() => {
  stopModalClock();
  resetWechatQrMetaState();
});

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
      :z-index="zIndex"
      :append-to-body="false"
      :show-close="false"
      :close-on-press-escape="false"
      :destroy-on-close="true"
      :before-close="handleBeforeClose"
      title="加入 VPS雷达 补货通知与技术交流群"
      @open-auto-focus="handleOpenAutoFocus"
    >
      <template #header="{ titleId }">
        <div class="modal-flex-head is-inline-close">
          <div>
            <h2 :id="titleId" class="modal-main-title">
              加入 VPS雷达 补货通知与技术交流群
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
            <a
              v-if="xAccountHref"
              class="btn btn-sm btn-soft community-full-btn"
              :href="xAccountHref"
              target="_blank"
              rel="noopener noreferrer"
              data-community-x-link
            >
              🐦 关注官方 X（{{ cfg.xHandle || "@vpsld_com" }}）每日现货战报 ↗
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
              <button
                type="button"
                class="community-cmd-chip mono"
                data-action="copy-bot-cmd"
                title="点击复制查最新补货异动指令"
                @click="store.copyTextWithToast('/hot', '查异动指令')"
              >
                /hot
              </button>
              <button
                type="button"
                class="community-cmd-chip mono"
                data-action="copy-bot-cmd"
                title="点击复制查常驻优惠码指令"
                @click="store.copyTextWithToast('/promo', '查优惠码指令')"
              >
                /promo
              </button>
            </div>
          </div>
        </article>

        <!-- Card 2: WeChat -->
        <article class="community-card" data-community-card="wechat">
          <div class="community-card-head">
            <span class="pill pill-home">{{ wechatCardBadgeLabel }}</span>
            <span class="mono community-handle">{{ cfg.wechatId }}</span>
          </div>
          <h3 class="community-card-title">{{ wechatCardTitle }}</h3>
          <p class="community-card-desc">{{ cfg.wechatNote }}</p>

          <div
            v-if="wechatGroupList.length > 1"
            class="community-topic-pills"
            style="margin-bottom: 10px"
            role="group"
            aria-label="选择微信交流群二维码"
          >
            <button
              v-for="(item, idx) in wechatGroupList"
              :key="item.key"
              type="button"
              class="community-cmd-chip mono"
              :style="selectedWechatGroup === idx ? 'border-color: var(--accent, #10b981); font-weight: 700;' : ''"
              :aria-pressed="selectedWechatGroup === idx ? 'true' : 'false'"
              :data-wechat-group-tab="item.groupNumber ?? 'primary'"
              @click="selectWechatGroup(idx)"
            >
              {{ item.label }}
            </button>
          </div>

          <div class="community-qr-stage">
            <div
              v-if="isWechatQrMetaPending"
              class="community-qr-placeholder"
              data-wechat-qr-loading
              role="status"
              aria-live="polite"
            >
              <span>正在校验群二维码有效期…</span>
            </div>
            <img
              v-else-if="wechatQrImgSrc && !wechatQrFallback && !isWechatQrExpired"
              :src="wechatQrImgSrc"
              :alt="activeWechatGroup?.groupNumber ? `VPS雷达交流${activeWechatGroup.groupNumber}群二维码` : 'VPS雷达交流主群二维码'"
              class="community-qr-img"
              data-wechat-qr
              @error="wechatQrFallback = true"
            />
            <div
              v-else
              class="community-qr-placeholder"
              data-wechat-qr-fallback
              :data-wechat-qr-expired="isWechatQrExpired ? 'true' : undefined"
            >
              <svg width="46" height="46" viewBox="0 0 48 48" fill="none" aria-hidden="true">
                <rect x="6" y="6" width="14" height="14" rx="2.5" stroke="currentColor" stroke-width="2.4" />
                <rect x="11" y="11" width="4" height="4" fill="currentColor" />
                <rect x="28" y="6" width="14" height="14" rx="2.5" stroke="currentColor" stroke-width="2.4" />
                <rect x="33" y="11" width="4" height="4" fill="currentColor" />
                <rect x="6" y="28" width="14" height="14" rx="2.5" stroke="currentColor" stroke-width="2.4" />
                <rect x="11" y="33" width="4" height="4" fill="currentColor" />
                <path d="M28 28h6v6h-6zM36 36h6v6h-6zM36 28h6v4h-6zM28 36h4v6h-4z" fill="currentColor" opacity="0.65" />
              </svg>
              <span v-if="isWechatQrExpired">
                当前群二维码已过期，请先复制站长微信号 {{ cfg.wechatId }} 添加拉群
              </span>
              <span v-else>站长微信二维码待上传，请先复制微信号添加</span>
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
