import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertIndexNowKeyDoesNotOverwriteStaticFile,
  generateSeoAndGeoAssets,
  loadRuntimeAffiliateOverrides,
  sanitizeSiteOrigin,
  validateIndexNowKey,
  validateInventorySnapshot
} from "./build-seo-pages.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const webRoot = join(projectRoot, "apps/web");
const viteBin = join(projectRoot, "node_modules/vite/bin/vite.js");

const CANONICAL_ORIGINS = [
  "https://vpsld.com/",
  "https://majiayu000.github.io/resnode-radar/"
];
const REPO_URLS = [
  "https://github.com/Mr-HRJ/resnode-radar",
  "https://github.com/majiayu000/resnode-radar"
];

export function validateSiteOrigin(rawUrl) {
  const site = sanitizeSiteOrigin(rawUrl);
  return {
    site,
    originHref: `${site.origin}/`
  };
}

export function normalizePublicTreePermissions(rootDir) {
  const absRoot = resolve(rootDir);
  const rootStat = lstatSync(absRoot);
  if (rootStat.isSymbolicLink()) return;
  if (!rootStat.isDirectory()) {
    if (rootStat.isFile()) {
      chmodSync(absRoot, 0o644);
    }
    return;
  }
  const walk = (dirPath) => {
    chmodSync(dirPath, 0o755);
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const entryPath = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(entryPath);
      } else if (entry.isFile()) {
        chmodSync(entryPath, 0o644);
      }
    }
  };
  walk(absRoot);
}

export function replaceDirectoryAtomically(stageDir, outDir) {
  const absOut = resolve(outDir);
  const absStage = resolve(stageDir);
  if (absOut === dirname(absOut)) {
    throw new Error("Refusing to replace filesystem root directory");
  }
  let backupDir = null;
  if (existsSync(absOut)) {
    backupDir = join(
      dirname(absOut),
      `.${basename(absOut)}.backup-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`
    );
    renameSync(absOut, backupDir);
  }
  try {
    renameSync(absStage, absOut);
  } catch (swapErr) {
    if (backupDir && existsSync(backupDir) && !existsSync(absOut)) {
      try {
        renameSync(backupDir, absOut);
      } catch {
        // Best-effort rollback if rename failed
      }
    }
    throw swapErr;
  }
  if (backupDir) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup after atomic commit
    }
  }
}

export function buildCloudflare(
  outputDirectory = join(projectRoot, "dist"),
  {
    siteUrl,
    indexNowKey = process.env.INDEXNOW_KEY || "",
    productsPath = join(projectRoot, "data/products.json"),
    inventory = null,
    affiliateOverrides = null,
    affiliateOverridesPath = null,
    publicDir = join(projectRoot, "apps/web/public"),
    allowEmptyFixture = false,
    supportsPulseEndpoint = false
  } = {}
) {
  const outDir = resolve(outputDirectory);
  if (outDir === dirname(outDir)) {
    throw new Error("Refusing to build directly into filesystem root");
  }

  // Validate ALL inputs upfront BEFORE touching any existing output directory
  const config = JSON.parse(readFileSync(join(projectRoot, "wrangler.json"), "utf8"));
  const { originHref } = validateSiteOrigin(siteUrl ?? config.vars.SITE_URL);
  const cleanKey = validateIndexNowKey(indexNowKey);
  const resolvedPublicDir = publicDir ? resolve(publicDir) : null;
  assertIndexNowKeyDoesNotOverwriteStaticFile(cleanKey, {
    outDir,
    publicDir: resolvedPublicDir
  });
  const resolvedAffiliateOverrides = loadRuntimeAffiliateOverrides({
    affiliateOverrides,
    affiliateOverridesPath
  });
  const dataRepo = String(config.vars?.DATA_REPOSITORY || "").trim();
  if (!dataRepo || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(dataRepo)) {
    throw new Error(`Invalid DATA_REPOSITORY in wrangler.json: "${dataRepo}"`);
  }
  const repository = `https://github.com/${dataRepo}`;

  // M9: Validate full inventory structure (not merely products.length > 0) BEFORE launching Vite or touching outDir.
  let resolvedInventory = inventory;
  if (inventory !== null && inventory !== undefined) {
    validateInventorySnapshot(inventory, {
      allowEmptyFixture,
      sourceLabel: "Inventory snapshot"
    });
  } else {
    const resolvedProducts = resolve(productsPath);
    if (!existsSync(resolvedProducts)) {
      if (!allowEmptyFixture) {
        throw new Error(
          `Inventory file not found at ${resolvedProducts}. Refusing to build empty release without allowEmptyFixture: true.`
        );
      }
    } else {
      let parsedDiskInventory;
      try {
        parsedDiskInventory = JSON.parse(readFileSync(resolvedProducts, "utf8"));
      } catch (err) {
        const errClass = err?.name || "SyntaxError";
        throw new Error(`Corrupt inventory JSON at ${resolvedProducts} (${errClass})`);
      }
      validateInventorySnapshot(parsedDiskInventory, {
        allowEmptyFixture,
        sourceLabel: `Inventory snapshot (${resolvedProducts})`
      });
      resolvedInventory = parsedDiskInventory;
    }
  }

  const parentDir = dirname(outDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(join(parentDir, `.${basename(outDir)}.staging-`));

  try {
    execFileSync(
      process.execPath,
      [viteBin, "build", "--outDir", stageDir, "--emptyOutDir"],
      {
        cwd: webRoot,
        stdio: "pipe"
      }
    );

    cpSync(join(projectRoot, "LICENSE"), join(stageDir, "LICENSE"));

    const htmlPages = [
      "index.html",
      ...readdirSync(join(stageDir, "reviews"))
        .filter((name) => name.endsWith(".html"))
        .map((name) => `reviews/${name}`)
    ];

    for (const file of htmlPages) {
      const htmlPath = join(stageDir, file);
      let html = readFileSync(htmlPath, "utf8");
      for (const orig of CANONICAL_ORIGINS) {
        html = html.replaceAll(orig, originHref);
      }
      for (const repo of REPO_URLS) {
        html = html.replaceAll(repo, repository);
      }
      writeFileSync(htmlPath, html);
    }

    generateSeoAndGeoAssets(stageDir, {
      siteUrl: originHref,
      productsPath,
      inventory: resolvedInventory,
      indexNowKey: cleanKey,
      affiliateOverrides: resolvedAffiliateOverrides,
      affiliateOverridesPath: resolvedAffiliateOverrides !== null ? null : affiliateOverridesPath,
      publicDir: resolvedPublicDir,
      allowEmptyFixture,
      supportsPulseEndpoint
    });

    normalizePublicTreePermissions(stageDir);
    replaceDirectoryAtomically(stageDir, outDir);
    console.log(`Browser assets ready: ${outDir}`);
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
  buildCloudflare();
}
