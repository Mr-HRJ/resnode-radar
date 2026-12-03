import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import ElementPlus from "unplugin-element-plus/vite";
import { createLocalDataHandler } from "./local-data-middleware.js";

const webRoot = fileURLToPath(new URL("./", import.meta.url));
const appRoot = resolve(webRoot);
const repoRoot = resolve(webRoot, "../..");

function localDataMiddleware() {
  return {
    name: "resnode-radar-local-data",
    configureServer(server) {
      server.middlewares.use(createLocalDataHandler(repoRoot));
    }
  };
}

export default defineConfig(({ mode }) => ({
  root: webRoot,
  base: "./",
  plugins: [vue(), ElementPlus(), localDataMiddleware()],
  server: {
    fs: {
      strict: true,
      allow: [
        appRoot,
        resolve(repoRoot, "packages/contracts"),
        resolve(repoRoot, "node_modules")
      ],
      deny: [
        ".env",
        ".env.*",
        "**/.env*",
        "*.{crt,pem}",
        "**/.git/**",
        "**/.sqlite*",
        "**/*.sqlite*",
        "**/*.lock",
        "**/data/v2/journal.json",
        "**/.local/**"
      ]
    }
  },
  resolve: {
    alias: {
      "@resnode-radar/contracts": resolve(repoRoot, "packages/contracts/src/index.js"),
      "@lazy-views": resolve(
        appRoot,
        mode === "test" ? "src/components/sync-views.js" : "src/components/lazy-views.js"
      )
    }
  },
  build: {
    outDir: resolve(repoRoot, "dist"),
    emptyOutDir: true,
    assetsDir: "static",
    cssCodeSplit: false,
    rollupOptions: {
      input: {
        main: resolve(webRoot, "index.html"),
        aaitr: resolve(webRoot, "reviews/aaitr.html"),
        lisahost: resolve(webRoot, "reviews/lisahost.html")
      }
    }
  },
  test: {
    environment: "happy-dom",
    include: ["test/**/*.test.{js,mjs}"],
    server: {
      deps: {
        inline: ["element-plus"]
      }
    }
  }
}));
