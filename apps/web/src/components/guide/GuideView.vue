<script setup>
import { computed } from "vue";
import { ElButton, ElProgress } from "element-plus";
import {
  DEFAULT_FILTERS,
  PRESETS,
  PLAN_TAG_DEFS,
  PLAN_TAG_ORDER,
  SHOP_TAG_DEFS,
  SHOP_TAG_ORDER,
  matchesFilters,
  matchesRoute
} from "@resnode-radar/contracts";
import ShopTagBadge from "../icons/ShopTagBadge.vue";
import PlanTagBadge from "../icons/PlanTagBadge.vue";
import { TOPIC_LINKS } from "../../utils/topic-links.js";

const props = defineProps({
  store: {
    type: Object,
    required: true
  }
});

const ROUTE_LADDER = [
  {
    key: "cn2",
    group: "ct",
    name: "电信 CN2",
    asn: "AS4809",
    badgeTone: "is-cn2",
    note: "留意 GIA、GT 的具体标注",
    pitfall: "核对覆盖的运营商，以及承诺的是双向还是仅回程。"
  },
  {
    key: "9929",
    group: "cu",
    name: "联通精品网 9929",
    asn: "AS9929 / CUII",
    badgeTone: "is-9929",
    note: "优先核对目的地和回程入口",
    pitfall: "商家可能只在部分机房使用 9929，核对所选区域。"
  },
  {
    key: "cmin2",
    group: "cm",
    name: "移动精品网 CMIN2",
    asn: "AS58807",
    badgeTone: "is-cmin2",
    note: "核对线路名称和路由记录",
    pitfall: "区分 CMIN2 与 CMI，查看实际经过的网络。"
  },
  {
    key: "4837",
    group: "cu",
    name: "联通 4837 直连",
    asn: "AS4837",
    badgeTone: "is-4837",
    note: "留意直连范围和端口限制",
    pitfall: "查看带宽是独享还是共享，确认晚高峰速度。"
  },
  {
    key: "iij_sb",
    group: "apac",
    name: "日本 软银 / IIJ",
    asn: "AS17676 / AS2497",
    badgeTone: "is-jp",
    note: "分清日本本地接入与国际出口",
    pitfall: "不同地区的去回程可能不同，用常用宽带实测。"
  },
  {
    key: "hinet",
    group: "apac",
    name: "台湾中华电信 HiNet",
    asn: "AS3462",
    badgeTone: "is-jp",
    note: "确认 IP 交付方式",
    pitfall: "查看是否为动态 IP 或 NAT 共享端口。"
  },
  {
    key: "bgp",
    group: "apac",
    name: "BGP 国际互联",
    asn: "NTT / Cogent / GTT",
    badgeTone: "is-bgp",
    note: "查看具体上游和目标地区",
    pitfall: "BGP 标签无法保证直连，购买前查看实际路径。"
  }
];

const CHECKLIST_STEPS = [
  {
    id: "chk-nat",
    step: "STEP 01 · 下单前",
    title: "确认「独立 IPv4」还是「NAT 共享端口」",
    desc: "在套餐详情里查看 NAT 和共享端口提示。需要建站时，先向商家确认 80、443 端口能否使用。",
    toolLabel: "开启排除 NAT 选机",
    toolAction: "guide-jump-nonat"
  },
  {
    id: "chk-asn",
    step: "STEP 02 · 交付后",
    title: "在 bgp.tools 核验上游 ASN 宿主属性",
    desc: "输入分配到的 IP，核对网络运营方与商家标注是否一致。再向商家确认实际接入方式。",
    toolLabel: "打开 bgp.tools ↗",
    toolHref: "https://bgp.tools/"
  },
  {
    id: "chk-ipinfo",
    step: "STEP 03 · 交付后",
    title: "在 IPinfo 校验 asn.type 与 company.type 双字段",
    desc: '核对网络与公司类型是否都标为 isp。这两个字段只能作为线索，还要核对实际接入和地址用途。',
    toolLabel: "打开 IPinfo.io ↗",
    toolHref: "https://ipinfo.io/"
  },
  {
    id: "chk-mtr",
    step: "STEP 04 · 晚高峰",
    title: "20:30–23:00 实测三网回程路由与持续丢包",
    desc: "在退换期内用自己的常用网络测试速度和延迟。分开查看去程与回程，核对商家承诺的线路。",
    toolLabel: "打开 ping.pe ↗",
    toolHref: "https://ping.pe/"
  }
];

function countMatching(patch) {
  const list = props.store.plans.value;
  if (props.store.state.loadState !== "ready") return null;
  const f = { ...DEFAULT_FILTERS, status: "available", ...patch };
  let n = 0;
  for (const p of list) {
    if (matchesFilters(p, f, props.store.state.savedKeys)) n += 1;
  }
  return n;
}

const snapshotLabel = computed(() => props.store.isStale.value ? "快照" : "当前");

function inventoryCount(count) {
  return props.store.isStale.value ? `快照 ${count} 款` : `${count} 款在售`;
}

const stats = computed(() => {
  const list = props.store.plans.value;
  let availableTotal = 0;
  let natTotal = 0;
  let snapTotal = 0;
  let orderOnlyTotal = 0;
  for (const p of list) {
    if (p.status !== "available") continue;
    availableTotal += 1;
    if (p._classify?.isNat) natTotal += 1;
    if (p._isSnapshot) snapTotal += 1;
    else if (p.evidenceLevel?.value === "official-order") orderOnlyTotal += 1;
  }
  const blockedCount = props.store.diagnostics.value.filter(
    (d) => d.status === "blocked" || d.status === "error"
  ).length;

  return {
    availableTotal,
    usHomeCount: countMatching(PRESETS["us-home-dedicated"]),
    cn2Count: countMatching(PRESETS["cn2-opt"]),
    budgetCount: countMatching(PRESETS["budget-monthly"]),
    exactCount: countMatching(PRESETS["exact-stock"]),
    homeTotal: countMatching({ track: "home" }),
    nativeDcTotal: countMatching({ opt: "native", track: "vps" }),
    natTotal,
    snapTotal,
    orderOnlyTotal,
    blockedCount
  };
});

const visibleRoutes = computed(() => {
  const tab = props.store.state.guideRouteTab || "all";
  return ROUTE_LADDER.filter((r) => tab === "all" || r.group === tab).map((rt) => {
    const list = props.store.plans.value;
    const liveCnt = props.store.state.loadState === "ready"
      ? list.filter((p) => p.status === "available" && matchesRoute(p, rt.key)).length
      : null;
    const share = stats.value.availableTotal ? (liveCnt / stats.value.availableTotal) * 100 : 0;
    return { ...rt, liveCnt, share };
  });
});

const checkedCount = computed(
  () => CHECKLIST_STEPS.filter((s) => props.store.state.guideChecked.has(s.id)).length
);

function jumpTerminal(patch) {
  props.store.setView("terminal");
  props.store.updateFilters({ ...DEFAULT_FILTERS, status: "available", ...patch });
}
</script>

<template>
  <section class="prov-deck guide-hero-deck" aria-label="选机与核验指南">
    <div class="prov-deck-top">
      <div class="prov-deck-heading">
        <h1 class="radar-deck-title">选机避坑手册</h1>
        <span class="prov-deck-sub">
          先按用途筛选，再核对 IP 归属、回程线路、库存和实际账单。
        </span>
      </div>
      <div style="display: flex; gap: 8px; align-items: center">
        <a class="btn btn-xs btn-soft" href="reviews/aaitr.html">AaITR 实测档案 →</a>
        <a class="btn btn-xs btn-soft" href="reviews/lisahost.html">LisaHost 实测档案 →</a>
      </div>
    </div>
  </section>

  <div class="guide-presets" aria-label="高频业务场景一键直达">
    <button
      type="button"
      class="guide-preset-card is-accent-home"
      style="--stagger-i: 0"
      data-action="apply-preset"
      data-preset="us-home-dedicated"
      @click="store.applyPreset('us-home-dedicated')"
    >
      <div class="preset-card-head">
        <span class="badge-solid badge-solid-home">跨境社媒 / TikTok</span>
        <span v-if="stats.usHomeCount !== null" class="preset-live-cnt num">
          {{ inventoryCount(stats.usHomeCount) }} →
        </span>
      </div>
      <strong>美区真家宽（剔除 NAT）</strong>
      <span>查看标注美区住宅宽带的套餐，排除已识别的 NAT。下单前确认是否提供独立 IP。</span>
    </button>

    <button
      type="button"
      class="guide-preset-card is-accent-opt"
      style="--stagger-i: 1"
      data-action="apply-preset"
      data-preset="cn2-opt"
      @click="store.applyPreset('cn2-opt')"
    >
      <div class="preset-card-head">
        <span class="badge-solid badge-solid-opt">低延迟建站 / 远程</span>
        <span v-if="stats.cn2Count !== null" class="preset-live-cnt num">
          {{ inventoryCount(stats.cn2Count) }} →
        </span>
      </div>
      <strong>电信 CN2 回程线路</strong>
      <span>筛选标注 CN2 的现货；GIA、GT 及具体回程以各套餐声明为准。</span>
    </button>

    <button
      type="button"
      class="guide-preset-card is-accent-budget"
      style="--stagger-i: 2"
      data-action="apply-preset"
      data-preset="budget-monthly"
      @click="store.applyPreset('budget-monthly')"
    >
      <div class="preset-card-head">
        <span class="badge-solid badge-solid-landing">低成本月付试错</span>
        <span v-if="stats.budgetCount !== null" class="preset-live-cnt num">
          {{ inventoryCount(stats.budgetCount) }} →
        </span>
      </div>
      <strong>≤ ￥60/月 明码固定月付</strong>
      <span>只看固定月付价格，排除选配起价和年付方案。汇率过期时仅比较人民币报价。</span>
    </button>

    <button
      type="button"
      class="guide-preset-card is-accent-exact"
      style="--stagger-i: 3"
      data-action="apply-preset"
      data-preset="exact-stock"
      @click="store.applyPreset('exact-stock')"
    >
      <div class="preset-card-head">
        <span class="badge-solid badge-solid-native">查看库存数量</span>
        <span v-if="stats.exactCount !== null" class="preset-live-cnt num">
          {{ inventoryCount(stats.exactCount) }} →
        </span>
      </div>
      <strong>已公开具体库存的套餐</strong>
      <span>只展示采集时有明确余量的套餐。库存可能变动，下单前请到官网确认。</span>
    </button>
  </div>

  <nav class="topic-links is-card" aria-label="选购专题">
    <strong>选购专题</strong>
    <a v-for="topic in TOPIC_LINKS" :key="topic.slug" :href="`topic/${topic.slug}/`">{{ topic.label }}</a>
  </nav>

  <div class="guide-bento-grid">
    <section class="guide-panel" style="--stagger-i: 4" aria-label="真家宽与机房原生IP本质对比">
      <div class="guide-panel-head">
        <div>
          <span class="guide-step-kicker">01 / IP 类型</span>
          <h2>一图分清「真家宽 · 双ISP」与「机房原生 IP」</h2>
        </div>
        <span class="pill pill-home">核对接入类型</span>
      </div>

      <div class="ip-spectrum-grid">
        <div class="ip-tier-box is-tier-home">
          <div class="ip-tier-top">
            <span class="badge-solid badge-solid-home">家宽·双ISP</span>
            <span class="mono num" style="font-size: 11px; color: var(--home-fg)">
              {{ store.state.loadState === "ready" ? inventoryCount(stats.homeTotal) : "—" }}
            </span>
          </div>
          <div class="ip-tier-asn mono">asn.type: <strong>isp</strong> + company: <strong>isp</strong></div>
          <p>
            核对运营商、IP 归属和实际接入方式。即使两个字段均标为 isp，也不能单独证明住宅接入。
          </p>
          <ElButton
            size="small"
            type="primary"
            plain
            class="radar-el-btn"
            data-action="guide-jump-track"
            data-track="home"
            @click="jumpTerminal({ track: 'home' })"
          >
            筛选真家宽 →
          </ElButton>
        </div>

        <div class="ip-tier-box is-tier-dc">
          <div class="ip-tier-top">
            <span class="badge-solid badge-solid-native">机房原生IP</span>
            <span class="mono num" style="font-size: 11px; color: var(--purple-fg)">
              {{ store.state.loadState === "ready" ? inventoryCount(stats.nativeDcTotal) : "—" }}
            </span>
          </div>
          <div class="ip-tier-asn mono">asn.type: <strong>hosting</strong> (本地注册)</div>
          <p>
            机房 IP 的注册地区可以与机房所在地相同。<strong>原生 IP 不代表住宅接入。</strong>
          </p>
          <ElButton
            size="small"
            class="radar-el-btn"
            data-action="guide-jump-opt"
            data-opt="native"
            data-track="vps"
            @click="jumpTerminal({ opt: 'native', track: 'vps' })"
          >
            查看原生IP →
          </ElButton>
        </div>

        <div class="ip-tier-box is-tier-nat">
          <div class="ip-tier-top">
            <span class="pill pill-warn">NAT 共享端口</span>
            <span class="mono num" style="font-size: 11px; color: var(--warn-fg)">
              {{ store.state.loadState === "ready" ? inventoryCount(stats.natTotal) : "—" }}
            </span>
          </div>
          <div class="ip-tier-asn mono">1 个公网 IPv4 · 多户共享端口段</div>
          <p>
            多位用户共用公网地址，可用端口由商家分配。需要对外提供服务时先核对端口范围。
          </p>
          <ElButton
            size="small"
            class="radar-el-btn"
            data-action="guide-jump-nonat"
            @click="jumpTerminal({ noNat: true })"
          >
            一键排除 NAT →
          </ElButton>
        </div>
      </div>

      <div class="scene-fit-matrix" aria-label="主流业务场景IP宿主准入速查">
        <div class="scene-fit-row">
          <strong>TikTok 运营 / 跨境电商店铺</strong>
          <span class="net-micro-tag is-home">核实网络归属</span>
          <span class="scene-fit-note">核对平台条款、IP 使用历史和共享情况</span>
        </div>
        <div class="scene-fit-row">
          <strong>在线工具 / 流媒体观看</strong>
          <span class="net-micro-tag is-native">确认服务地区</span>
          <span class="scene-fit-note">核对服务可用地区和常用网络下的体验</span>
        </div>
        <div class="scene-fit-row">
          <strong>建站 / API 网关 / 自建独立服务</strong>
          <span class="net-micro-tag is-9929">核对入站端口</span>
          <span class="scene-fit-note">确认能使用业务所需的端口和协议</span>
        </div>
        <div class="scene-fit-row">
          <strong>中转后端落地 / 大流量传输备份</strong>
          <span class="net-micro-tag is-bgp">普通机房高性价比</span>
          <span class="scene-fit-note">优先看端口带宽峰值与月流量配额</span>
        </div>
      </div>
    </section>

    <section class="guide-panel" style="--stagger-i: 5" aria-label="交互式四步验真自检清单">
      <div class="guide-panel-head">
        <div>
          <span class="guide-step-kicker">02 / 下单与交付</span>
          <h2 id="guide-checklist-heading">买前 &amp; 交付后 4 步验真自检表</h2>
        </div>
        <span
          class="pill num"
          :class="checkedCount === CHECKLIST_STEPS.length ? 'pill-ok' : 'pill-vps'"
        >
          已核验 {{ checkedCount }}/{{ CHECKLIST_STEPS.length }}
        </span>
      </div>

      <ElProgress
        aria-labelledby="guide-checklist-heading"
        :percentage="Math.round((checkedCount / CHECKLIST_STEPS.length) * 100)"
        :stroke-width="6"
        :show-text="false"
        :status="checkedCount === CHECKLIST_STEPS.length ? 'success' : undefined"
        style="margin: 8px 0 12px"
      />

      <div class="guide-checklist">
        <div
          v-for="item in CHECKLIST_STEPS"
          :key="item.id"
          class="guide-check-item"
          :class="{ 'is-checked': store.state.guideChecked.has(item.id) }"
        >
          <button
            type="button"
            class="guide-check-toggle"
            data-action="toggle-guide-check"
            :data-check-id="item.id"
            :aria-pressed="String(store.state.guideChecked.has(item.id))"
            @click="store.toggleGuideCheck(item.id)"
          >
            <span class="guide-check-box">
              {{ store.state.guideChecked.has(item.id) ? "✓" : "" }}
            </span>
            <div class="guide-check-text">
              <div class="guide-check-meta">{{ item.step }}</div>
              <strong>{{ item.title }}</strong>
              <span>{{ item.desc }}</span>
            </div>
          </button>
          <div class="guide-check-act">
            <a
              v-if="item.toolHref"
              class="btn btn-xs"
              :href="item.toolHref"
              target="_blank"
              rel="noopener noreferrer"
            >
              {{ item.toolLabel }}
            </a>
            <ElButton
              v-else
              size="small"
              type="primary"
              plain
              class="radar-el-btn"
              :data-action="item.toolAction"
              @click="jumpTerminal({ noNat: true })"
            >
              {{ item.toolLabel }}
            </ElButton>
          </div>
        </div>
      </div>
    </section>
  </div>

  <section
    class="guide-panel"
    style="--stagger-i: 6; margin-top: var(--sp-4)"
    aria-label="按线路筛选套餐"
  >
    <div class="guide-panel-head">
      <div>
        <span class="guide-step-kicker">03 / 线路选择</span>
        <h2>按运营商查看线路与在售占比</h2>
      </div>
      <div class="facet-wrap" role="group" aria-label="按运营商筛选线路">
        <button
          v-for="[val, lbl] in [
            ['all', '全部骨干'],
            ['ct', '中国电信'],
            ['cu', '中国联通'],
            ['cm', '中国移动'],
            ['apac', '亚太 / 国际']
          ]"
          :key="val"
          type="button"
          class="f-pill"
          :class="{ 'is-active': store.state.guideRouteTab === val }"
          data-action="set-guide-route-tab"
          :data-route-tab="val"
          :aria-pressed="store.state.guideRouteTab === val"
          @click="store.setGuideRouteTab(val)"
        >
          {{ lbl }}
        </button>
      </div>
    </div>

    <p class="ladder-legend">在售占比按本次快照统计，一款套餐可标注多条线路。实际延迟和丢包率需单独测试。</p>
    <div class="route-ladder-list">
      <div v-for="rt in visibleRoutes" :key="rt.key" class="route-ladder-row">
        <div class="ladder-col-ident">
          <div>
            <div style="display: flex; align-items: center; gap: 6px">
              <strong>{{ rt.name }}</strong>
              <span class="net-micro-tag mono" :class="rt.badgeTone">{{ rt.asn }}</span>
            </div>
            <div class="ladder-sub">{{ rt.note }}</div>
          </div>
        </div>

        <div class="ladder-col-meter" title="标注该线路的在售套餐数 / 全部在售套餐数">
          <div class="ladder-meter-lbl">
            <span>在售</span>
            <span class="mono num">{{ rt.liveCnt === null ? "—" : `${rt.liveCnt} / ${stats.availableTotal}` }}</span>
          </div>
          <div class="region-bar-track" aria-hidden="true">
            <span class="region-bar-fill" :style="{ width: rt.share + '%' }"></span>
          </div>
        </div>

        <div class="ladder-col-pitfall">
          <span class="pitfall-tag">避坑要点</span>
          <span>{{ rt.pitfall }}</span>
        </div>

        <div class="ladder-col-cta">
          <ElButton
            size="small"
            class="radar-el-btn"
            :type="rt.liveCnt ? 'primary' : 'default'"
            :plain="!rt.liveCnt"
            data-action="guide-jump-route"
            :data-route="rt.key"
            @click="jumpTerminal({ route: rt.key })"
          >
            筛选此线路 →
          </ElButton>
        </div>
      </div>
    </div>
  </section>

  <div class="guide-bento-grid" style="margin-top: var(--sp-4)">
    <section class="guide-panel" style="--stagger-i: 7" aria-label="库存证据可信度四级天梯">
      <div class="guide-panel-head">
        <div>
          <span class="guide-step-kicker">04 / 库存来源</span>
          <h2>读懂库存信息的四种来源</h2>
        </div>
        <span class="pill pill-ok">20 分钟级源站巡检</span>
      </div>

      <div class="pricing-anatomy-list">
        <div class="anatomy-row is-good">
          <div class="anatomy-quote">
            <span class="pill pill-ok num">● 已报余量</span>
            <span class="mono num" style="font-size: 11px; color: var(--ok-fg)">
              {{ snapshotLabel }} {{ store.state.loadState === "ready" ? stats.exactCount : "—" }} 款
            </span>
          </div>
          <div class="anatomy-desc">
            <strong>L1 最高置信 · 官方明报余量</strong>
            <span>采集时官方页面或接口提供了明确的剩余台数。</span>
          </div>
        </div>

        <div class="anatomy-row is-info">
          <div class="anatomy-quote">
            <span class="pill pill-vps">● 可订购入口</span>
            <span class="mono num" style="font-size: 11px; color: var(--vps-fg)">
              {{ snapshotLabel }} {{ store.state.loadState === "ready" ? stats.orderOnlyTotal : "—" }} 款
            </span>
          </div>
          <div class="anatomy-desc">
            <strong>L2 官方订购可达 · 未公开余量</strong>
            <span>确认官方下单入口有效且无售罄标记，但商家未展示具体剩余台数。</span>
          </div>
        </div>

        <div class="anatomy-row is-warn">
          <div class="anatomy-quote">
            <span class="pill pill-warn">快照有货</span>
            <span class="mono num" style="font-size: 11px; color: var(--warn-fg)">
              {{ snapshotLabel }} {{ store.state.loadState === "ready" ? stats.snapTotal : "—" }} 款
            </span>
          </div>
          <div class="anatomy-desc">
            <strong>L3 公开快照 · 需复核</strong>
            <span>无法直连时展示带时间的公开快照，当前库存需到官网核实。</span>
          </div>
        </div>

        <div class="anatomy-row is-danger">
          <div class="anatomy-quote">
            <span class="pill pill-danger">✕ 直连受阻</span>
            <span class="mono num" style="font-size: 11px; color: var(--danger-fg)">
              隔离 {{ store.state.loadState === "ready" ? stats.blockedCount : "—" }} 条
            </span>
          </div>
          <div class="anatomy-desc">
            <strong>L4 访问受阻 · 库存未知</strong>
            <span>商家名录保留采集异常记录。访问受阻时无法确认库存，不能据此判断已售罄。</span>
          </div>
        </div>
      </div>
    </section>

    <section class="guide-panel" style="--stagger-i: 8" aria-label="账单防套路与ECB汇率红线">
      <div class="guide-panel-head">
        <div>
          <span class="guide-step-kicker">05 / 计费规则</span>
          <h2>如何比较账单与月均价格</h2>
        </div>
      </div>

      <div class="pricing-anatomy-list">
        <div class="anatomy-row is-good">
          <div class="anatomy-quote">
            <span class="mono" style="font-weight: 800; color: var(--price-main)">年付总额 ÷ 12</span>
            <span class="mono" style="font-size: 11px; color: var(--price-cny)">每月平均成本</span>
          </div>
          <div class="anatomy-desc">
            <strong>先看实际账单，再看月均参考</strong>
            <span>首行是原币种和实际付款周期。年付需要一次缴清，折合月均仅供比价。</span>
          </div>
        </div>

        <div class="anatomy-row is-warn">
          <div class="anatomy-quote">
            <span class="mono" style="font-weight: 800; color: var(--ink-primary)">选配报价</span>
            <span class="pill pill-warn">起步价 · 停算</span>
          </div>
          <div class="anatomy-desc">
            <strong>选配起步价 / 非自然月周期拒绝强算</strong>
            <span>含 <code>from / 起 / configurable</code>、按 30 天或按小时计费的方案一律停止月均换算，防止钓鱼低价误导排序。</span>
          </div>
        </div>

        <div class="anatomy-row is-danger">
          <div class="anatomy-quote">
            <span class="pill pill-danger">ECB &gt; 7 天</span>
            <span class="mono" style="font-size: 11px; color: var(--danger-fg)">自动熔断外币折算</span>
          </div>
          <div class="anatomy-desc">
            <strong>7 天汇率新鲜度熔断 &amp; 非结算声明</strong>
            <span>一旦 ECB 汇率快照超过 7 天，前端自动暂停所有外币折算并弹出横幅告警；折算值不含 VAT 税费与发卡行手续费。</span>
          </div>
        </div>

        <div class="anatomy-row is-info">
          <div class="anatomy-quote">
            <div style="display: flex; gap: 4px; flex-wrap: wrap">
              <ShopTagBadge
                v-for="k in SHOP_TAG_ORDER.slice(0, 4)"
                :key="k"
                :tag="SHOP_TAG_DEFS[k]"
                compact
              />
              <PlanTagBadge
                v-for="k in PLAN_TAG_ORDER"
                :key="k"
                :tag="PLAN_TAG_DEFS[k]"
                compact
              />
            </div>
            <span class="mono" style="font-size: 11px; color: var(--ink-muted)">
              店铺 7 维 &amp; 商品 8 维
            </span>
          </div>
          <div class="anatomy-desc">
            <strong>商家标签和套餐亮点分别计算</strong>
            <span>
              商家标签综合品牌资料和在售目录，套餐亮点按具体配置、价格与库存判断。请在套餐详情中核对实际资源和限制。
            </span>
          </div>
        </div>
      </div>

      <div class="dossier-cta-strip">
        <div>
          <strong>查看商家实测档案</strong>
          <span>进入档案查看测试状态、套餐和库存来源。</span>
        </div>
        <div style="display: flex; gap: 8px; flex-wrap: wrap">
          <a class="btn btn-xs btn-primary" href="reviews/aaitr.html">AaITR 住宅实测 →</a>
          <a class="btn btn-xs btn-primary" href="reviews/lisahost.html">LisaHost 双ISP实测 →</a>
        </div>
      </div>
    </section>
  </div>
</template>
