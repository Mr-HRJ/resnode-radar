<script setup>
import { TOPIC_LINKS } from "../../utils/topic-links.js";

const props = defineProps({
  store: {
    type: Object,
    default: null
  }
});

const emit = defineEmits(["open-community", "open-partner"]);

function handleOpenCommunity() {
  emit("open-community");
  if (props.store && !props.store.state?.communityModalOpen) {
    props.store.setCommunityModalOpen(true);
  }
}

function handleOpenPartner() {
  emit("open-partner");
  if (props.store && !props.store.state?.partnerModalOpen) {
    props.store.setPartnerModalOpen(true, "inclusion");
  }
}
</script>

<template>
  <footer class="site-footer" data-site-footer>
    <div class="site-footer-inner">
      <nav class="topic-links" aria-label="选购专题">
        <strong>选购专题</strong>
        <a v-for="topic in TOPIC_LINKS" :key="topic.slug" :href="`topic/${topic.slug}/`">{{ topic.label }}</a>
      </nav>
      <div>
        <strong>VPS雷达 (vpsld)</strong> · 全站库存、折算与线路标签 100% 基于公开官方源客观抓取，不受商业合作干预；部分购买直达含官方合作返利（不影响您的成交价），用于补贴每 20 分钟高频探测节点成本。
      </div>
      <div class="footer-links">
        <button
          type="button"
          class="footer-link-btn"
          data-action="open-community"
          @click="handleOpenCommunity"
        >
          补货交流群
        </button>
        <button
          type="button"
          class="footer-link-btn"
          data-action="open-partner"
          @click="handleOpenPartner"
        >
          收录与商务合作
        </button>
        <a href="reviews/aaitr.html">AaITR 实测档案</a>
        <a href="reviews/lisahost.html">LisaHost 实测档案</a>
        <a href="data/products.json" target="_blank" rel="noopener noreferrer">原始 JSON 快照</a>
        <a href="llms.txt" target="_blank" rel="noopener noreferrer">llms.txt</a>
        <a href="sitemap.xml" target="_blank" rel="noopener noreferrer">Sitemap</a>
        <a href="https://github.com/Mr-HRJ/resnode-radar" target="_blank" rel="noopener noreferrer">GitHub 源码 ↗</a>
      </div>
    </div>
  </footer>
</template>
