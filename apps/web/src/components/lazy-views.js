import { h, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";

export function createWarmableAsyncComponent(loader, placeholderAttr = null) {
  const resolved = shallowRef(null);
  let inFlight = null;

  const warm = () => {
    if (resolved.value) return Promise.resolve(resolved.value);
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(() => loader())
        .then(
          (mod) => {
            resolved.value = mod?.default ?? mod;
            return resolved.value;
          },
          (err) => {
            inFlight = null;
            throw err;
          }
        );
    }
    return inFlight;
  };

  const component = {
    name: placeholderAttr ? `Warmable_${placeholderAttr}` : "WarmableAsyncView",
    inheritAttrs: false,
    emits: ["load-error", "async-mounted"],
    setup(_, { attrs, slots, emit }) {
      const failed = ref(false);
      const loading = ref(false);
      let active = true;

      onBeforeUnmount(() => {
        active = false;
      });

      function startLoad() {
        if (resolved.value) return;
        failed.value = false;
        loading.value = true;
        warm().then(
          () => {
            if (!active) return;
            loading.value = false;
            failed.value = false;
          },
          (err) => {
            if (!active) return;
            loading.value = false;
            failed.value = true;
            emit("load-error", err);
          }
        );
      }

      // If another caller or background prefetch resolves the shared chunk later,
      // clear failure state and render the resolved view immediately without remounting.
      watch(resolved, (comp) => {
        if (comp && active) {
          loading.value = false;
          failed.value = false;
          void nextTick(() => {
            if (active) emit("async-mounted");
          });
        }
      });

      if (!resolved.value) {
        startLoad();
      }

      return () => {
        if (resolved.value) {
          return h(resolved.value, attrs, slots);
        }
        if (placeholderAttr) {
          return h("div", { [placeholderAttr]: "", hidden: true });
        }
        if (failed.value) {
          return h(
            "section",
            {
              class: "empty-state async-view-error",
              role: "alert",
              "data-async-view-error": ""
            },
            [
              h("h3", { class: "empty-title" }, "页面模块加载失败"),
              h("p", { class: "empty-desc" }, "网络波动导致当前视图分包未能加载，请点击下方按钮重试。"),
              h(
                "button",
                {
                  type: "button",
                  class: "btn btn-sm btn-primary",
                  "data-action": "retry-view-chunk",
                  onClick: () => startLoad()
                },
                loading.value ? "正在重试…" : "重新加载"
              )
            ]
          );
        }
        return h("div", {
          class: "async-view-loading",
          "data-async-view-loading": "",
          "aria-busy": "true"
        });
      };
    }
  };

  return { component, warm };
}

const entries = {
  RadarView: createWarmableAsyncComponent(() => import("./radar/RadarView.vue")),
  ProvidersView: createWarmableAsyncComponent(() => import("./providers/ProvidersView.vue")),
  GuideView: createWarmableAsyncComponent(() => import("./guide/GuideView.vue")),
  InspectorDrawer: createWarmableAsyncComponent(
    () => import("./overlays/InspectorDrawer.vue"),
    "data-inspector-backdrop"
  ),
  CompareModal: createWarmableAsyncComponent(
    () => import("./overlays/CompareModal.vue"),
    "data-compare-modal"
  ),
  SavedDrawer: createWarmableAsyncComponent(
    () => import("./overlays/SavedDrawer.vue"),
    "data-saved-backdrop"
  ),
  CommandPalette: createWarmableAsyncComponent(
    () => import("./overlays/CommandPalette.vue"),
    "data-palette-backdrop"
  ),
  CommunityModal: createWarmableAsyncComponent(
    () => import("./overlays/CommunityModal.vue"),
    "data-community-modal"
  ),
  PartnerModal: createWarmableAsyncComponent(
    () => import("./overlays/PartnerModal.vue"),
    "data-partner-modal"
  )
};

export const RadarView = entries.RadarView.component;
export const ProvidersView = entries.ProvidersView.component;
export const GuideView = entries.GuideView.component;
export const InspectorDrawer = entries.InspectorDrawer.component;
export const CompareModal = entries.CompareModal.component;
export const SavedDrawer = entries.SavedDrawer.component;
export const CommandPalette = entries.CommandPalette.component;
export const CommunityModal = entries.CommunityModal.component;
export const PartnerModal = entries.PartnerModal.component;

let prefetched = false;

/**
 * Silently warms secondary views and overlays right after the initial homepage
 * snapshot has rendered, caching resolved components so subsequent navigation
 * and modals mount synchronously with zero async flicker while keeping initial
 * entry JS minimal.
 */
export function prefetchSecondaryChunks() {
  if (prefetched || typeof window === "undefined") return;
  prefetched = true;
  const warm = () => {
    for (const entry of Object.values(entries)) {
      void entry.warm().catch(() => {});
    }
  };
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(() => {
      window.setTimeout(warm, 0);
    });
  } else {
    window.setTimeout(warm, 0);
  }
}
