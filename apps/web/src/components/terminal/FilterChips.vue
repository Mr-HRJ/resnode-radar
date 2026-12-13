<script setup>
import { nextTick } from "vue";

defineProps({
  badges: { type: Array, required: true }
});
const emit = defineEmits(["remove"]);

async function remove(event, key) {
  const button = event.currentTarget;
  const hadFocus = button === document.activeElement;
  const next = button.nextElementSibling || button.previousElementSibling;
  const dock = button.closest("[data-filter-dock], .mobile-quick-bar");
  emit("remove", key);
  if (!hadFocus) return;
  await nextTick();
  const fallback = dock?.querySelector("[data-action='open-mobile-rail'], [data-provider='all']");
  (next?.isConnected ? next : fallback)?.focus();
}
</script>

<template>
  <div class="active-chips-bar" role="group" aria-label="已选条件">
    <button
      v-for="badge in badges"
      :key="badge.key"
      class="filter-chip"
      type="button"
      :data-remove-filter="badge.key"
      :aria-label="`移除筛选：${badge.label}`"
      :title="badge.label"
      @click="remove($event, badge.key)"
    >
      <span class="filter-chip-text">{{ badge.label }}</span>
      <span aria-hidden="true">×</span>
    </button>
    <slot />
  </div>
</template>
