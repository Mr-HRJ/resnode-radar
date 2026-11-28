import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateSeoAndGeoAssets } from "./build-seo-pages.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";

export function extractSitemapUrls(xmlContent) {
  const urls = [];
  for (const match of String(xmlContent || "").matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const decoded = match[1]
      .trim()
      .replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'");
    if (decoded) urls.push(decoded);
  }
  return [...new Set(urls)];
}

export function buildIndexNowPayload({ urls, key, siteUrl }) {
  if (!Array.isArray(urls) || urls.length === 0) {
    throw new Error("No indexable URLs found to submit to IndexNow");
  }
  const cleanKey = String(key || "").trim();
  if (!/^[a-zA-Z0-9-]{8,128}$/.test(cleanKey)) {
    throw new Error("INDEXNOW_KEY must be 8-128 alphanumeric or hyphen characters");
  }

  const originUrl = new URL(siteUrl || urls[0]);
  const siteRoot = `${originUrl.protocol}//${originUrl.host}/`;
  const filteredUrls = urls.filter((u) => {
    try {
      return new URL(u).host === originUrl.host;
    } catch {
      return false;
    }
  });

  if (filteredUrls.length === 0) {
    throw new Error(`No URLs match target host ${originUrl.host}`);
  }

  return {
    host: originUrl.host,
    key: cleanKey,
    keyLocation: `${siteRoot}${cleanKey}.txt`,
    urlList: filteredUrls.slice(0, 10_000)
  };
}

export async function pushIndexNow({
  sitemapPath = null,
  urls = null,
  key = process.env.INDEXNOW_KEY || "",
  siteUrl = process.env.SITE_URL || "",
  dryRun = false,
  endpoint = INDEXNOW_ENDPOINT,
  fetchImpl = globalThis.fetch
} = {}) {
  let urlList = urls;
  if (!urlList) {
    const defaultSitemap = join(projectRoot, "dist/sitemap.xml");
    const resolvedSitemap = resolve(sitemapPath || defaultSitemap);
    if (existsSync(resolvedSitemap)) {
      urlList = extractSitemapUrls(readFileSync(resolvedSitemap, "utf8"));
    } else if (!sitemapPath) {
      const tmpOut = mkdtempSync(join(tmpdir(), "resnode-indexnow-"));
      try {
        generateSeoAndGeoAssets(tmpOut, {
          siteUrl: siteUrl || "https://vpsld.com/"
        });
        urlList = extractSitemapUrls(readFileSync(join(tmpOut, "sitemap.xml"), "utf8"));
      } finally {
        rmSync(tmpOut, { recursive: true, force: true });
      }
    } else {
      throw new Error(
        `Sitemap not found at ${resolvedSitemap}. Run "npm run build:vps" first or pass urls.`
      );
    }
  }

  const effectiveKey =
    dryRun && !String(key || "").trim() ? "dry-run-placeholder-key-0000" : String(key || "").trim();

  if (!dryRun && !effectiveKey) {
    throw new Error(
      "Missing INDEXNOW_KEY environment variable. Set INDEXNOW_KEY=<your-key> or pass --dry-run."
    );
  }

  const payload = buildIndexNowPayload({
    urls: urlList,
    key: effectiveKey,
    siteUrl: siteUrl || urlList[0]
  });

  if (dryRun) {
    return {
      dryRun: true,
      submitted: false,
      status: null,
      urlCount: payload.urlList.length,
      payload
    };
  }

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      "user-agent": "resnode-radar-indexnow/2.0"
    },
    body: JSON.stringify(payload)
  });

  if (response.status !== 200 && response.status !== 202) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `IndexNow API rejected submission with HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`
    );
  }

  return {
    dryRun: false,
    submitted: true,
    status: response.status,
    urlCount: payload.urlList.length,
    payload
  };
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    sitemapPath: null,
    siteUrl: process.env.SITE_URL || "",
    key: process.env.INDEXNOW_KEY || ""
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--sitemap" && argv[i + 1]) {
      opts.sitemapPath = argv[++i];
    } else if (arg === "--site-url" && argv[i + 1]) {
      opts.siteUrl = argv[++i];
    } else if (arg === "--key" && argv[i + 1]) {
      opts.key = argv[++i];
    }
  }
  return opts;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  pushIndexNow(cliOpts)
    .then((res) => {
      if (res.dryRun) {
        console.log(
          `[IndexNow Dry-Run] Ready to submit ${res.urlCount} URLs for host ${res.payload.host}`
        );
        console.log(
          JSON.stringify(
            {
              ...res.payload,
              urlListPreview: res.payload.urlList.slice(0, 8),
              totalUrls: res.urlCount
            },
            null,
            2
          )
        );
      } else {
        console.log(
          `[IndexNow Live] Submitted ${res.urlCount} URLs to ${INDEXNOW_ENDPOINT} (HTTP ${res.status})`
        );
      }
    })
    .catch((err) => {
      console.error(`[IndexNow Error] ${err.message}`);
      process.exit(1);
    });
}
