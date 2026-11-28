<script setup>
import { computed, nextTick, reactive, ref, watch } from "vue";
import { ElButton, ElDialog, ElIcon } from "element-plus";
import { Close } from "@element-plus/icons-vue";
import {
  MEDIA_KIT_TIERS,
  safeUrl,
  validateSubmissionPayload
} from "@resnode-radar/contracts";

const props = defineProps({
  store: {
    type: Object,
    required: true
  }
});

const visible = computed(() => Boolean(props.store.state.partnerModalOpen));
const cfg = computed(() => props.store.state.communityConfig);
const contactEmail = computed(() => cfg.value?.contactEmail || "haorenjie1997@gmail.com");
const xHref = computed(() => safeUrl(cfg.value?.xUrl));
const tgGroupHref = computed(() => safeUrl(cfg.value?.telegramGroupUrl));

const activeTab = ref("inclusion");
const submitting = ref(false);
const errorMsg = ref("");
const submittedOk = ref(false);
const fallbackMessage = ref("");

const TYPE_OPTIONS = [
  { value: "inclusion", label: "免费商家收录（公开套餐源自动巡检）" },
  { value: "affiliate", label: "专属优惠码与 AFF 合作" },
  { value: "sponsor", label: "首页精选推荐位赞助" },
  { value: "review", label: "独立实测档案合作（Dossier）" }
];

const CHANNEL_OPTIONS = [
  { value: "telegram", label: "Telegram" },
  { value: "email", label: "邮箱" },
  { value: "wechat", label: "微信" },
  { value: "x", label: "X (Twitter)" }
];

const TIER_TO_FORM_TYPE = {
  "free-inclusion": "inclusion",
  "affiliate-partner": "affiliate",
  "featured-slot": "sponsor",
  "review-dossier": "review"
};

const form = reactive({
  type: "inclusion",
  providerName: "",
  websiteUrl: "",
  contactChannel: "telegram",
  contactValue: "",
  panelType: "",
  promoInfo: "",
  message: "",
  companyFax: ""
});

function syncTabState(tab) {
  const normalized = tab === "sponsor" ? "sponsor" : "inclusion";
  activeTab.value = normalized;
  if (normalized === "sponsor" && form.type === "inclusion") {
    form.type = "sponsor";
  } else if (normalized === "inclusion" && form.type === "sponsor") {
    form.type = "inclusion";
  }
}

watch(
  () => [visible.value, props.store.state.partnerInitialTab],
  ([isOpen, initTab]) => {
    if (isOpen) {
      errorMsg.value = "";
      fallbackMessage.value = "";
      submittedOk.value = false;
      activeTab.value = initTab === "sponsor" ? "sponsor" : "inclusion";
      form.type = initTab === "sponsor" ? "sponsor" : "inclusion";
    }
  },
  { immediate: true }
);

function handleSelectTab(tab) {
  syncTabState(tab);
}

function handlePickTier(tierId) {
  const mapped = TIER_TO_FORM_TYPE[tierId];
  if (!mapped) return;
  form.type = mapped;
  activeTab.value = mapped === "inclusion" ? "inclusion" : "sponsor";
}

function resetSubmissionForm() {
  form.providerName = "";
  form.websiteUrl = "";
  form.contactValue = "";
  form.panelType = "";
  form.promoInfo = "";
  form.message = "";
  form.companyFax = "";
  errorMsg.value = "";
  fallbackMessage.value = "";
  submittedOk.value = false;
}

function buildDraftText() {
  return [
    `合作类型: ${form.type}`,
    `商家名称: ${form.providerName}`,
    `官网地址: ${form.websiteUrl}`,
    `联系方式(${form.contactChannel}): ${form.contactValue}`,
    form.panelType ? `面板类型: ${form.panelType}` : "",
    form.promoInfo ? `优惠码/AFF: ${form.promoInfo}` : "",
    form.message ? `补充说明: ${form.message}` : ""
  ]
    .filter(Boolean)
    .join("\n");
}

async function handleSubmit() {
  if (submitting.value) return;
  errorMsg.value = "";
  fallbackMessage.value = "";
  submittedOk.value = false;

  const check = validateSubmissionPayload({
    type: form.type,
    providerName: form.providerName,
    websiteUrl: form.websiteUrl,
    contactChannel: form.contactChannel,
    contactValue: form.contactValue,
    panelType: form.panelType,
    promoInfo: form.promoInfo,
    message: form.message,
    companyFax: form.companyFax
  });

  if (!check.ok) {
    errorMsg.value = check.error || "提交字段校验未通过，请检查必填项";
    return;
  }

  submitting.value = true;
  try {
    const res = await props.store.fetchRequest("./api/v1/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(check.data)
    });

    if (res && res.ok) {
      submittedOk.value = true;
      return;
    }

    if (res?.status === 429) {
      fallbackMessage.value =
        "提交过于频繁（HTTP 429 限流保护），请一键复制站长邮箱直接发送合作需求，绝不漏单：";
    } else if (res?.status === 400) {
      let serverErr = "";
      try {
        const body = await res.json();
        if (body && typeof body.error === "string") serverErr = body.error;
      } catch {
        // ignore parse error
      }
      errorMsg.value = serverErr || "提交内容格式未通过服务端校验";
    } else {
      fallbackMessage.value =
        "当前部署环境暂未启用在线表单网关或网络离线，请一键复制站长邮箱直联，将在 24h 内回复：";
    }
  } catch {
    fallbackMessage.value =
      "当前网络连接离线或处于纯静态镜像环境，请一键复制站长邮箱直联，将在 24h 内回复：";
  } finally {
    submitting.value = false;
  }
}

function handleBeforeClose(done) {
  props.store.setPartnerModalOpen(false);
  done(true);
}

async function handleOpenAutoFocus() {
  if (!visible.value) return;
  await nextTick();
  await nextTick();
  if (!visible.value) return;
  const doc = globalThis.document;
  const dialog = doc?.querySelector?.("[data-partner-modal] .el-dialog");
  const active = doc?.activeElement;
  if (dialog && active && dialog.contains(active) && active !== dialog) return;
  doc?.querySelector?.("[data-partner-modal] [data-field='providerName']")?.focus?.();
}

function handleTrapTabKeydown(event) {
  if (event.key !== "Tab" || !visible.value) return;
  const doc = globalThis.document;
  const dialog = doc?.querySelector?.("[data-partner-modal] .el-dialog");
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
    data-partner-modal
    :hidden="!visible"
    @keydown="handleTrapTabKeydown"
  >
    <ElDialog
      v-if="visible"
      class="radar-el-dialog"
      width="min(1060px, 95vw)"
      top="5vh"
      :model-value="visible"
      :append-to-body="false"
      :show-close="false"
      :close-on-press-escape="false"
      :destroy-on-close="true"
      :before-close="handleBeforeClose"
      title="免费源收录与原生商务合作"
      @open-auto-focus="handleOpenAutoFocus"
    >
      <template #header="{ titleId }">
        <div class="modal-flex-head">
          <div>
            <h2 :id="titleId" class="modal-main-title">
              免费商家源收录 &amp; 原生合作方案
            </h2>
            <p class="modal-sub-desc">
              欢迎具备公开透明目录的海外机房与家宽商家免费接入巡检 · 提供克制透明的联名优惠码与原生推荐席位
            </p>
          </div>
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
            <div class="partner-mode-tabs" role="group" aria-label="切换收录或合作视图">
              <button
                type="button"
                class="f-pill"
                :class="{ 'is-active': activeTab === 'inclusion' }"
                data-action="switch-partner-tab"
                data-partner-tab="inclusion"
                @click="handleSelectTab('inclusion')"
              >
                免费源收录
              </button>
              <button
                type="button"
                class="f-pill"
                :class="{ 'is-active': activeTab === 'sponsor' }"
                data-action="switch-partner-tab"
                data-partner-tab="sponsor"
                @click="handleSelectTab('sponsor')"
              >
                商务赞助合作
              </button>
            </div>
            <ElButton
              class="radar-el-btn"
              size="small"
              text
              circle
              data-action="close-partner"
              aria-label="关闭收录与商务合作弹窗"
              @click="store.setPartnerModalOpen(false)"
            >
              <ElIcon><Close /></ElIcon>
            </ElButton>
          </div>
        </div>
      </template>

      <div class="partner-redline-banner" data-partner-redline>
        <strong>数据诚实红线：</strong>
        <span>商业合作仅限显式标注『合作』的推荐席位与实测归档，绝不人工干预或伪造任何库存、汇率与路由标签。</span>
      </div>

      <div class="partner-split-layout">
        <!-- Left column: Media kit tiers + Direct webmaster card -->
        <div class="partner-left-col">
          <div class="partner-tiers-grid">
            <article
              v-for="tier in MEDIA_KIT_TIERS"
              :key="tier.id"
              class="partner-tier-card"
              :class="{ 'is-selected': TIER_TO_FORM_TYPE[tier.id] === form.type }"
              :data-tier-id="tier.id"
              @click="handlePickTier(tier.id)"
            >
              <div class="partner-tier-top">
                <span
                  class="pill"
                  :class="tier.id === 'free-inclusion' ? 'pill-ok' : 'pill-vps'"
                >
                  {{ tier.badge }}
                </span>
                <span class="mono partner-tier-price">{{ tier.priceHint }}</span>
              </div>
              <h3 class="partner-tier-title">{{ tier.title }}</h3>
              <ul class="partner-tier-features">
                <li v-for="(feat, fIdx) in tier.features" :key="fIdx">{{ feat }}</li>
              </ul>
            </article>
          </div>

          <div class="partner-contact-card" data-partner-contact-card>
            <div class="partner-contact-head">
              <strong>直联站长名片</strong>
              <span class="mono" style="font-size: 11px; color: var(--ink-muted)">24h 内快速响应</span>
            </div>
            <div class="partner-contact-rows">
              <div class="partner-contact-row">
                <span class="partner-contact-lbl">商务邮箱</span>
                <span class="mono partner-contact-val">{{ contactEmail }}</span>
                <div style="display: inline-flex; gap: 6px; margin-left: auto">
                  <ElButton
                    size="small"
                    type="primary"
                    plain
                    class="radar-el-btn"
                    data-action="copy-contact-email"
                    @click="store.copyTextWithToast(contactEmail, '站长邮箱')"
                  >
                    复制邮箱
                  </ElButton>
                  <a class="btn btn-xs" :href="`mailto:${contactEmail}`">邮件 ↗</a>
                </div>
              </div>
              <div class="partner-contact-row">
                <span class="partner-contact-lbl">微信 / TG</span>
                <span class="mono partner-contact-val">
                  微信 {{ cfg.wechatId }} · TG
                  <a v-if="tgGroupHref" :href="tgGroupHref" target="_blank" rel="noopener noreferrer">
                    {{ cfg.telegramGroupHandle }}
                  </a>
                  <template v-else>{{ cfg.telegramGroupHandle }}</template>
                </span>
                <button
                  type="button"
                  class="btn btn-xs"
                  style="margin-left: auto"
                  data-action="copy-partner-wechat"
                  @click="store.copyTextWithToast(cfg.wechatId, '站长微信号')"
                >
                  复制微信
                </button>
              </div>
              <div class="partner-contact-row">
                <span class="partner-contact-lbl">官方 X</span>
                <span class="mono partner-contact-val">
                  <a v-if="xHref" :href="xHref" target="_blank" rel="noopener noreferrer">
                    {{ cfg.xHandle }} ↗
                  </a>
                  <template v-else>{{ cfg.xHandle }}</template>
                </span>
              </div>
            </div>
          </div>
        </div>

        <!-- Right column: 30s live submission form -->
        <div class="partner-right-col">
          <div class="partner-form-shell">
            <h3 class="partner-form-title">30 秒在线快速提交</h3>

            <div
              v-if="submittedOk"
              class="partner-feedback-box is-success"
              data-partner-success
            >
              <strong>提交成功！</strong>
              <p>已收到您的合作/收录申请，站长 TG 已收到实时提醒，将在 24h 内对接！</p>
              <ElButton
                size="small"
                class="radar-el-btn"
                data-action="reset-partner-form"
                @click="resetSubmissionForm"
              >
                继续提交其他申请
              </ElButton>
            </div>

            <form v-else class="partner-form" data-partner-form novalidate @submit.prevent="handleSubmit">
              <!-- Hidden anti-bot honeypot -->
              <input
                v-model="form.companyFax"
                name="companyFax"
                tabindex="-1"
                autocomplete="off"
                style="position: absolute; left: -9999px"
                aria-hidden="true"
                data-field="companyFax"
              />

              <label class="partner-field">
                <span class="partner-field-label">申请类型 *</span>
                <select
                  v-model="form.type"
                  name="type"
                  data-field="type"
                  class="select-field"
                >
                  <option v-for="opt in TYPE_OPTIONS" :key="opt.value" :value="opt.value">
                    {{ opt.label }}
                  </option>
                </select>
              </label>

              <div class="partner-field-row-2">
                <label class="partner-field">
                  <span class="partner-field-label">商家 / 品牌名称 *</span>
                  <input
                    v-model="form.providerName"
                    name="providerName"
                    data-field="providerName"
                    type="text"
                    class="input-field"
                    placeholder="如 ZoroCloud / 品牌名"
                    required
                  />
                </label>

                <label class="partner-field">
                  <span class="partner-field-label">官方网站 URL *</span>
                  <input
                    v-model="form.websiteUrl"
                    name="websiteUrl"
                    data-field="websiteUrl"
                    type="url"
                    class="input-field"
                    placeholder="https://example.com"
                    required
                  />
                </label>
              </div>

              <div class="partner-field-row-2">
                <label class="partner-field">
                  <span class="partner-field-label">首选联系渠道 *</span>
                  <select
                    v-model="form.contactChannel"
                    name="contactChannel"
                    data-field="contactChannel"
                    class="select-field"
                  >
                    <option v-for="ch in CHANNEL_OPTIONS" :key="ch.value" :value="ch.value">
                      {{ ch.label }}
                    </option>
                  </select>
                </label>

                <label class="partner-field">
                  <span class="partner-field-label">联系账号 / 邮箱 *</span>
                  <input
                    v-model="form.contactValue"
                    name="contactValue"
                    data-field="contactValue"
                    type="text"
                    class="input-field"
                    placeholder="@handle / 邮箱 / 微信号"
                    required
                  />
                </label>
              </div>

              <div class="partner-field-row-2">
                <label class="partner-field">
                  <span class="partner-field-label">财务面板架构（选填）</span>
                  <input
                    v-model="form.panelType"
                    name="panelType"
                    data-field="panelType"
                    type="text"
                    class="input-field"
                    placeholder="WHMCS / HostBill / 魔方 / API"
                  />
                </label>

                <label class="partner-field">
                  <span class="partner-field-label">专属优惠码 / AFF 比例（选填）</span>
                  <input
                    v-model="form.promoInfo"
                    name="promoInfo"
                    data-field="promoInfo"
                    type="text"
                    class="input-field"
                    placeholder="如 9折常驻码 / 15% CPS"
                  />
                </label>
              </div>

              <label class="partner-field">
                <span class="partner-field-label">公开目录链接或合作补充说明（选填）</span>
                <textarea
                  v-model="form.message"
                  name="message"
                  data-field="message"
                  rows="3"
                  class="input-field partner-textarea"
                  placeholder="可填写公开 cart.php 分组链接、主营机房线路（如美区双ISP / 香港CN2）或合作排期需求…"
                ></textarea>
              </label>

              <div v-if="errorMsg" class="partner-feedback-box is-error" data-partner-error>
                <span>{{ errorMsg }}</span>
              </div>

              <div v-if="fallbackMessage" class="partner-feedback-box is-warn" data-partner-fallback>
                <p style="margin: 0 0 8px">{{ fallbackMessage }}</p>
                <div style="display: flex; gap: 8px; flex-wrap: wrap">
                  <ElButton
                    size="small"
                    type="primary"
                    class="radar-el-btn"
                    data-action="copy-fallback-email"
                    @click="store.copyTextWithToast(contactEmail, '站长邮箱')"
                  >
                    复制站长邮箱 {{ contactEmail }}
                  </ElButton>
                  <ElButton
                    size="small"
                    class="radar-el-btn"
                    data-action="copy-submission-draft"
                    @click="store.copyTextWithToast(buildDraftText(), '合作申请内容')"
                  >
                    复制已填内容
                  </ElButton>
                </div>
              </div>

              <div class="partner-submit-row">
                <ElButton
                  native-type="submit"
                  type="primary"
                  class="radar-el-btn partner-submit-btn"
                  data-action="submit-partner"
                  :loading="submitting"
                  :disabled="submitting"
                >
                  {{ submitting ? "正在提交…" : "立即提交收录 / 合作申请" }}
                </ElButton>
              </div>
            </form>
          </div>
        </div>
      </div>
    </ElDialog>
  </div>
</template>
