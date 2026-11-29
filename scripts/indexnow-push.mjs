import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateSeoAndGeoAssets, validateIndexNowKey } from "./build-seo-pages.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const INDEXNOW_MAX_BATCH_SIZE = 10_000;
export const INDEXNOW_DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ERROR_PREVIEW_BYTES = 4096;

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

export function buildIndexNowPayloads({
  urls,
  key,
  siteUrl,
  batchSize = INDEXNOW_MAX_BATCH_SIZE
}) {
  if (!Array.isArray(urls) || urls.length === 0) {
    throw new Error("No indexable URLs found to submit to IndexNow");
  }
  const rawKey = String(key || "").trim();
  if (!rawKey) {
    throw new Error("INDEXNOW_KEY must be 8-128 alphanumeric or hyphen characters");
  }
  const cleanKey = validateIndexNowKey(rawKey);

  const originUrl = new URL(siteUrl || urls[0]);
  if (originUrl.username || originUrl.password) {
    throw new Error("SITE_URL must not contain credentials");
  }
  const siteRoot = `${originUrl.protocol}//${originUrl.host}/`;
  const dedupedFilteredUrls = [
    ...new Set(
      urls.filter((u) => {
        try {
          const parsed = new URL(u);
          return !parsed.username && !parsed.password && parsed.host === originUrl.host;
        } catch {
          return false;
        }
      })
    )
  ];

  if (dedupedFilteredUrls.length === 0) {
    throw new Error(`No URLs match target host ${originUrl.host}`);
  }

  const effectiveBatchSize = Math.max(
    1,
    Math.min(INDEXNOW_MAX_BATCH_SIZE, Number.isInteger(batchSize) ? batchSize : INDEXNOW_MAX_BATCH_SIZE)
  );
  const payloads = [];
  for (let i = 0; i < dedupedFilteredUrls.length; i += effectiveBatchSize) {
    payloads.push({
      host: originUrl.host,
      key: cleanKey,
      keyLocation: `${siteRoot}${cleanKey}.txt`,
      urlList: dedupedFilteredUrls.slice(i, i + effectiveBatchSize)
    });
  }
  return payloads;
}

export function buildIndexNowPayload({ urls, key, siteUrl }) {
  return buildIndexNowPayloads({ urls, key, siteUrl })[0];
}

function composeRequestSignal(callerSignal, remainingMs) {
  const signals = [];
  if (Number.isFinite(remainingMs)) {
    signals.push(AbortSignal.timeout(Math.max(1, Math.ceil(remainingMs))));
  }
  if (callerSignal) {
    signals.push(callerSignal);
  }
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

export async function readBoundedResponsePreview(response, maxBytes = MAX_ERROR_PREVIEW_BYTES) {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : MAX_ERROR_PREVIEW_BYTES;
  if (limit === 0) {
    await response?.body?.cancel?.().catch(() => {});
    return "";
  }
  try {
    if (response?.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      let doneReading = false;
      let cancelled = false;
      const cancelReader = async () => {
        if (cancelled) return;
        cancelled = true;
        await reader.cancel().catch(() => {});
      };
      try {
        while (total < limit) {
          const { done, value } = await reader.read();
          if (done) {
            doneReading = true;
            break;
          }
          const chunk = Buffer.from(value);
          const remaining = limit - total;
          if (chunk.length >= remaining) {
            chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
            total += remaining;
            // M8: Cancel reader immediately as soon as totalBytes >= maxBytes (including exact maxBytes).
            await cancelReader();
            break;
          }
          chunks.push(chunk);
          total += chunk.length;
        }
        if (!doneReading && total >= limit) {
          await cancelReader();
        }
      } finally {
        if (!doneReading && !cancelled) {
          await cancelReader();
        }
        reader.releaseLock?.();
      }
      return Buffer.concat(chunks).toString("utf8");
    }

    if (response?.body && typeof response.body[Symbol.asyncIterator] === "function") {
      const chunks = [];
      let total = 0;
      let hitLimit = false;
      try {
        for await (const value of response.body) {
          const chunk = Buffer.from(value);
          const remaining = limit - total;
          if (chunk.length >= remaining) {
            chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
            total += remaining;
            hitLimit = true;
            break;
          }
          chunks.push(chunk);
          total += chunk.length;
        }
      } finally {
        if (hitLimit) {
          response.body.destroy?.();
          await response.body.cancel?.().catch(() => {});
        }
      }
      return Buffer.concat(chunks).toString("utf8");
    }

    // M8: Guard non-streaming .text() fallback against reading an unbounded body into memory.
    if (typeof response?.text === "function") {
      const rawLength =
        typeof response?.headers?.get === "function"
          ? response.headers.get("content-length")
          : response?.headers?.["content-length"] ?? response?.headers?.["Content-Length"] ?? null;
      const cleanLength = rawLength !== null && rawLength !== undefined ? String(rawLength).trim() : "";
      if (/^\d+$/.test(cleanLength) && Number(cleanLength) <= limit) {
        const raw = await response.text();
        return Buffer.from(String(raw || ""), "utf8")
          .subarray(0, limit)
          .toString("utf8");
      }
      await response?.body?.cancel?.().catch(() => {});
      return "";
    }
  } catch {
    return "";
  }
  return "";
}

export async function pushIndexNow({
  sitemapPath = null,
  urls = null,
  key = process.env.INDEXNOW_KEY || "",
  siteUrl = process.env.SITE_URL || "",
  dryRun = false,
  endpoint = INDEXNOW_ENDPOINT,
  batchSize = INDEXNOW_MAX_BATCH_SIZE,
  timeoutMs = INDEXNOW_DEFAULT_TIMEOUT_MS,
  signal = null,
  fetchImpl = globalThis.fetch
} = {}) {
  const rawKey = String(key || "").trim();
  if (rawKey) {
    validateIndexNowKey(rawKey);
  }
  if (!dryRun && !rawKey) {
    throw new Error(
      "Missing INDEXNOW_KEY environment variable. Set INDEXNOW_KEY=<your-key> or pass --dry-run."
    );
  }

  let urlList = urls;
  if (!urlList) {
    const monitorDataDir = String(process.env.MONITOR_DATA_DIR || "").trim();
    const defaultCandidates = [
      ...(monitorDataDir ? [join(resolve(monitorDataDir), "seo/sitemap.xml")] : []),
      join(projectRoot, "data/seo/sitemap.xml"),
      join(projectRoot, "dist/sitemap.xml")
    ];
    const resolvedSitemap = sitemapPath
      ? resolve(sitemapPath)
      : defaultCandidates.find((candidate) => existsSync(candidate)) ||
        join(projectRoot, "dist/sitemap.xml");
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

  const effectiveKey = dryRun && !rawKey ? "dry-run-placeholder-key-0000" : rawKey;

  const payloads = buildIndexNowPayloads({
    urls: urlList,
    key: effectiveKey,
    siteUrl: siteUrl || urlList[0],
    batchSize
  });
  const totalUrlCount = payloads.reduce((sum, item) => sum + item.urlList.length, 0);

  if (dryRun) {
    return {
      dryRun: true,
      submitted: false,
      status: null,
      urlCount: totalUrlCount,
      batchCount: payloads.length,
      payload: payloads[0],
      payloads,
      batches: payloads.map((item, idx) => ({
        batch: idx + 1,
        urlCount: item.urlList.length,
        submitted: false,
        status: null
      }))
    };
  }

  const hasDeadline = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const deadlineMs = hasDeadline ? Date.now() + timeoutMs : Infinity;
  const batches = [];

  for (let idx = 0; idx < payloads.length; idx += 1) {
    const payload = payloads[idx];
    const remainingMs = hasDeadline ? deadlineMs - Date.now() : Infinity;
    if (hasDeadline && remainingMs <= 0) {
      throw new Error(
        `IndexNow submission timed out after ${timeoutMs}ms before batch ${idx + 1}/${payloads.length}`
      );
    }
    const requestSignal = composeRequestSignal(signal, hasDeadline ? remainingMs : NaN);

    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "user-agent": "resnode-radar-indexnow/2.0"
      },
      body: JSON.stringify(payload),
      ...(requestSignal ? { signal: requestSignal } : {})
    });

    if (response.status !== 200 && response.status !== 202) {
      const detail = await readBoundedResponsePreview(response, MAX_ERROR_PREVIEW_BYTES);
      const compactDetail = detail.trim().slice(0, 200);
      throw new Error(
        `IndexNow API rejected batch ${idx + 1}/${payloads.length} with HTTP ${response.status}${compactDetail ? `: ${compactDetail}` : ""}`
      );
    }

    await response.body?.cancel?.().catch(() => {});
    batches.push({
      batch: idx + 1,
      urlCount: payload.urlList.length,
      submitted: true,
      status: response.status
    });
  }

  return {
    dryRun: false,
    submitted: true,
    status: batches[batches.length - 1]?.status ?? null,
    urlCount: totalUrlCount,
    batchCount: batches.length,
    payload: payloads[0],
    payloads,
    batches
  };
}

const INDEXNOW_CLI_VALUE_FLAGS = new Set(["--sitemap", "--site-url", "--key", "--timeout-ms"]);

const INDEXNOW_USAGE = [
  "Usage: node scripts/indexnow-push.mjs [options]",
  "",
  "Submit sitemap URLs to IndexNow (api.indexnow.org) in bounded batches.",
  "",
  "Options:",
  "  --dry-run             Build payloads and print preview without sending HTTP requests",
  "  --sitemap <path>      Path to sitemap.xml (default: dist/sitemap.xml)",
  "  --site-url <url>      Canonical site URL (default: SITE_URL or sitemap URL origin)",
  "  --key <key>           IndexNow key (default: INDEXNOW_KEY env var)",
  `  --timeout-ms <ms>     Total request timeout in ms (default: ${INDEXNOW_DEFAULT_TIMEOUT_MS})`,
  "  -h, --help            Show this help message and exit"
].join("\n");

export function parseIndexNowCliArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    dryRun: false,
    sitemapPath: null,
    siteUrl: env?.SITE_URL || "",
    key: env?.INDEXNOW_KEY || "",
    timeoutMs: INDEXNOW_DEFAULT_TIMEOUT_MS,
    help: false
  };

  const assignFlagValue = (flag, value) => {
    if (flag === "--sitemap") {
      opts.sitemapPath = value;
    } else if (flag === "--site-url") {
      opts.siteUrl = value.trim();
    } else if (flag === "--key") {
      opts.key = value.trim();
    } else if (flag === "--timeout-ms") {
      const raw = value.trim();
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid value for --timeout-ms: "${value}" (expected a positive integer)`);
      }
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid value for --timeout-ms: "${value}" (expected a positive integer)`);
      }
      opts.timeoutMs = parsed;
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }

    if (arg.startsWith("--") && arg.includes("=")) {
      const eqIdx = arg.indexOf("=");
      const flag = arg.slice(0, eqIdx);
      const rawVal = arg.slice(eqIdx + 1);
      if (!INDEXNOW_CLI_VALUE_FLAGS.has(flag)) {
        throw new Error(`Unknown argument: ${arg}`);
      }
      if (!rawVal.trim()) {
        throw new Error(`Missing value for ${flag}`);
      }
      if (rawVal.startsWith("-") || rawVal.trim().startsWith("-")) {
        throw new Error(
          `Invalid value for ${flag}: "${rawVal}" (values starting with "-" are not allowed)`
        );
      }
      assignFlagValue(flag, rawVal);
      continue;
    }

    if (INDEXNOW_CLI_VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || !String(next).trim() || String(next).trim().startsWith("-")) {
        throw new Error(`Missing value for ${arg}`);
      }
      assignFlagValue(arg, String(next));
      i += 1;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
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
  try {
    const cliOpts = parseIndexNowCliArgs(process.argv.slice(2), process.env);
    if (cliOpts.help) {
      console.log(INDEXNOW_USAGE);
    } else {
      const res = await pushIndexNow(cliOpts);
      if (res.dryRun) {
        console.log(
          `[IndexNow Dry-Run] Ready to submit ${res.urlCount} URLs in ${res.batchCount} batch(es) for host ${res.payload.host}`
        );
        console.log(
          JSON.stringify(
            {
              ...res.payload,
              urlListPreview: res.payload.urlList.slice(0, 8),
              totalUrls: res.urlCount,
              batchCount: res.batchCount
            },
            null,
            2
          )
        );
      } else {
        console.log(
          `[IndexNow Live] Submitted ${res.urlCount} URLs across ${res.batchCount} batch(es) to ${INDEXNOW_ENDPOINT} (HTTP ${res.status})`
        );
      }
    }
  } catch (err) {
    console.error(`[IndexNow Error] ${err?.message || err}`);
    process.exitCode = 1;
  }
}
