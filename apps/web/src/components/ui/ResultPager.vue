<script setup>
import { computed, nextTick } from "vue";

const props = defineProps({
  paging: { type: Object, required: true },
  label: { type: String, required: true },
  bottom: Boolean
});
const emit = defineEmits(["change"]);

const numbers = computed(() => {
  const { page, pages } = props.paging;
  const first = Math.max(1, Math.min(page - 2, pages - 4));
  return Array.from({ length: Math.min(pages, 5) }, (_, i) => first + i);
});

async function change(page) {
  if (page === props.paging.page) return;
  emit("change", page);
  await nextTick();
  document.querySelector(".result-pager [aria-current='page']")?.focus({ preventScroll: true });
}
</script>

<template>
  <nav v-if="paging.pages > 1" class="result-pager" :aria-label="label + (bottom ? '底部分页' : '分页')">
    <span class="pager-range num" aria-live="polite">
      {{ paging.offset + 1 }}–{{ paging.end }} / {{ paging.total }}
    </span>
    <button type="button" :disabled="paging.page === 1" aria-label="上一页" @click="change(paging.page - 1)">
      ‹<span> 上一页</span>
    </button>
    <button
      v-for="n in numbers"
      :key="n"
      type="button"
      class="num"
      :data-page="n"
      :aria-label="`第 ${n} 页，共 ${paging.pages} 页`"
      :aria-current="n === paging.page ? 'page' : undefined"
      @click="change(n)"
    >
      {{ n }}
    </button>
    <button type="button" :disabled="paging.page === paging.pages" aria-label="下一页" @click="change(paging.page + 1)">
      <span>下一页 </span>›
    </button>
  </nav>
</template>

<style scoped>
.result-pager {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
  margin: 12px 0;
  font-size: 12px;
  color: var(--ink-muted);
}

.pager-range { margin-right: 6px; }

button {
  min-width: 32px;
  min-height: 32px;
  padding: 0 8px;
  border: 1px solid var(--border-default);
  border-radius: var(--r-sm);
  background: var(--bg-surface);
  color: var(--ink-secondary);
  font-weight: 600;
}

button:disabled { opacity: .55; cursor: default; }
button:hover:not(:disabled) { border-color: var(--accent); }

button[aria-current] {
  color: var(--vps-fg);
  border-color: var(--accent-border);
  background: var(--accent-soft);
}

@media (max-width: 600px) {
  .result-pager { justify-content: center; }
  button { width: 36px; min-height: 36px; padding: 0; }
  button:not(.num) { font-size: 20px; }
  button span { display: none; }
}

@media (max-width: 430px) {
  .pager-range { display: none; }
}
</style>
