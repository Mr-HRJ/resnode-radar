import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import {
  buildCloudflare,
  normalizePublicTreePermissions,
  replaceDirectoryAtomically,
  validateSiteOrigin
} from "./build-cloudflare.mjs";
import {
  assertIndexNowKeyDoesNotOverwriteStaticFile,
  loadRuntimeAffiliateOverrides,
  validateIndexNowKey
} from "./build-seo-pages.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

export function buildVps(outputDirectory, siteUrl = "https://vpsld.com/", options = {}) {
  const output = resolve(outputDirectory ?? fileURLToPath(new URL("../dist/", import.meta.url)));
  if (output === dirname(output)) {
    throw new Error("Refusing to build directly into filesystem root");
  }

  // Validate inputs upfront BEFORE touching any existing output directory
  const { originHref } = validateSiteOrigin(siteUrl);
  const cleanKey = validateIndexNowKey(options.indexNowKey ?? process.env.INDEXNOW_KEY ?? "");
  const resolvedPublicDir =
    options.publicDir === null
      ? null
      : resolve(options.publicDir ?? join(projectRoot, "apps/web/public"));
  assertIndexNowKeyDoesNotOverwriteStaticFile(cleanKey, {
    outDir: output,
    publicDir: resolvedPublicDir
  });
  const resolvedAffiliateOverrides = loadRuntimeAffiliateOverrides({
    affiliateOverrides: options.affiliateOverrides,
    affiliateOverridesPath: options.affiliateOverridesPath
  });

  const parentDir = dirname(output);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(join(parentDir, `.${basename(output)}.vps-staging-`));

  try {
    buildCloudflare(stageDir, {
      ...options,
      affiliateOverrides: resolvedAffiliateOverrides ?? {},
      affiliateOverridesPath: null,
      siteUrl: originHref,
      indexNowKey: cleanKey,
      supportsPulseEndpoint: options.supportsPulseEndpoint ?? true
    });

    const assets = ["static", "assets", "favicon.svg"].filter((item) =>
      existsSync(join(stageDir, item))
    );
    const hash = createHash("sha256");

    function hashTree(dirPath, relative) {
      for (const entry of readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      )) {
        const name = `${relative}/${entry.name}`;
        if (entry.isDirectory()) {
          hashTree(join(dirPath, entry.name), name);
        } else {
          hash.update(name).update("\0").update(readFileSync(join(dirPath, entry.name))).update("\0");
        }
      }
    }

    for (const asset of assets) {
      if (asset.includes(".")) {
        hash.update(asset).update("\0").update(readFileSync(join(stageDir, asset))).update("\0");
      } else {
        hashTree(join(stageDir, asset), asset);
      }
    }

    const revision = hash.digest("hex").slice(0, 16);
    const target = join(stageDir, "static", revision);
    mkdirSync(target, { recursive: true });

    // Copy compiled Vite chunks + public assets into content-addressed `/static/<revision>/...`
    for (const asset of assets) {
      if (asset === "static") {
        const innerStatic = join(target, "static");
        mkdirSync(innerStatic, { recursive: true });
        for (const entry of readdirSync(join(stageDir, "static"), { withFileTypes: true })) {
          if (entry.name === revision) continue;
          cpSync(join(stageDir, "static", entry.name), join(innerStatic, entry.name), {
            recursive: true
          });
        }
      } else {
        cpSync(join(stageDir, asset), join(target, asset), { recursive: true });
      }
    }

    // Pre-compress immutable versioned text assets (`.js`, `.css`, `.svg` >= 1 KiB)
    // so Nginx `gzip_static on` / optional `brotli_static on` and local preview servers
    // serve pre-compressed static bundles with zero on-the-fly CPU overhead.
    const COMPRESSIBLE_EXTS = new Set([".js", ".mjs", ".css", ".svg"]);
    function precompressImmutableAssets(dirPath) {
      for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = join(dirPath, entry.name);
        if (entry.isDirectory()) {
          precompressImmutableAssets(fullPath);
        } else if (entry.isFile() && COMPRESSIBLE_EXTS.has(extname(entry.name).toLowerCase())) {
          const raw = readFileSync(fullPath);
          if (raw.length < 1024) continue;
          const gz = gzipSync(raw, { level: 9 });
          if (gz.length < raw.length) {
            writeFileSync(`${fullPath}.gz`, gz);
          }
          const br = brotliCompressSync(raw, {
            params: {
              [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
              [zlibConstants.BROTLI_PARAM_QUALITY]: 9
            }
          });
          if (br.length < raw.length) {
            writeFileSync(`${fullPath}.br`, br);
          }
        }
      }
    }
    precompressImmutableAssets(target);

    function collectHtmlFiles(dirPath, relPrefix = "") {
      const found = [];
      for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (rel === "static" || rel === "assets") continue;
          found.push(...collectHtmlFiles(join(dirPath, entry.name), rel));
        } else if (entry.isFile() && entry.name.endsWith(".html")) {
          found.push(rel);
        }
      }
      return found;
    }

    const pages = collectHtmlFiles(stageDir);

    for (const page of pages) {
      const htmlPath = join(stageDir, page);
      writeFileSync(
        htmlPath,
        readFileSync(htmlPath, "utf8")
          .replace(
            /\b(src|href)="(?:\.\.\/|\.\/)?((?:static|assets)\/[^"?#]+|favicon\.svg)"/g,
            `$1="/static/${revision}/$2"`
          )
          .replace(/\bhref="\/favicon\.svg"/g, `href="/static/${revision}/favicon.svg"`)
      );
    }

    normalizePublicTreePermissions(stageDir);
    replaceDirectoryAtomically(stageDir, output);
    return { revision };
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

function isDirectEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === metaUrl;
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  buildVps(undefined, process.env.SITE_URL);
}
