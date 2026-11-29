import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "node-html-parser";
import { normalizeOrder } from "../state/collection-db.js";
import { fetchSafeHttp, isNativeNodeFetch } from "../transport/safe-fetch.js";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

export function safeAnnouncementUrl(value, base, allowedHosts) {
  try {
    const u = new URL(value, base);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.port ||
      !allowedHosts.includes(u.hostname)
    ) {
      return null;
    }
    u.hash = "";
    return u.href;
  } catch {
    return null;
  }
}

function normalizedRoutePath(urlObj) {
  const rp = urlObj.searchParams.get("rp");
  const rawPath = rp && rp.startsWith("/") ? rp : urlObj.pathname;
  const trimmed = rawPath.replace(/\/+$/, "").toLowerCase();
  return trimmed || "/";
}

function isSpecificCatalogPath(routePath) {
  return Boolean(
    routePath &&
      routePath !== "/" &&
      routePath !== "/cart.php" &&
      routePath !== "/index.php" &&
      routePath !== "/store" &&
      routePath !== "/products" &&
      routePath !== "/plans"
  );
}

function resolveKnownOrderUrlsBySource(options) {
  const out = new Map();
  if (!options) return out;

  const add = (sourceId, rawUrl) => {
    if (!sourceId || !rawUrl) return;
    const normalized = normalizeOrder(rawUrl);
    if (!normalized) return;
    if (!out.has(sourceId)) out.set(sourceId, new Set());
    out.get(sourceId).add(normalized);
  };

  const mergeMap = (mapLike) => {
    if (!(mapLike instanceof Map)) return;
    for (const [sourceId, urls] of mapLike.entries()) {
      for (const rawUrl of urls ?? []) add(sourceId, rawUrl);
    }
  };

  if (options instanceof Map) {
    mergeMap(options);
    return out;
  }
  if (typeof options.knownOrderUrlsBySource === "function") {
    mergeMap(options.knownOrderUrlsBySource());
    return out;
  }
  if (options.knownOrderUrlsBySource instanceof Map) {
    mergeMap(options.knownOrderUrlsBySource);
  }
  if (typeof options.store?.knownOrderUrlsBySource === "function") {
    mergeMap(options.store.knownOrderUrlsBySource());
  }
  const productList = Array.isArray(options)
    ? options
    : Array.isArray(options.knownProducts)
      ? options.knownProducts
      : Array.isArray(options.products)
        ? options.products
        : null;
  if (productList) {
    for (const prod of productList) {
      if (prod?.sourceId && prod?.orderUrl) {
        add(prod.sourceId, prod.orderUrl);
      }
    }
  }
  return out;
}

function sourceCandidateMetadata(source, knownOrderUrlsBySource = null) {
  const rawUrls = [
    source.url,
    source.website,
    ...(source.catalogUrls ?? []),
    ...(source.fallbackUrls ?? [])
  ].filter(Boolean);
  const hosts = new Set();
  const exactOrderUrls = new Set();
  const storedOrderUrls = new Set(knownOrderUrlsBySource?.get(source.id) ?? []);
  const cartGids = new Map();
  const catalogPaths = new Map();
  const watchedPids = new Set(
    Array.isArray(source.plans)
      ? source.plans.map((p) => String(p?.pid ?? "").trim()).filter(Boolean)
      : []
  );

  for (const raw of rawUrls) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    const host = parsed.hostname;
    hosts.add(host);

    const normalized = normalizeOrder(parsed.href);
    if (normalized) exactOrderUrls.add(normalized);

    if (parsed.pathname.endsWith("/cart.php")) {
      const gid = parsed.searchParams.get("gid");
      if (gid) {
        if (!cartGids.has(host)) cartGids.set(host, new Set());
        cartGids.get(host).add(gid);
      }
    }

    const routePath = normalizedRoutePath(parsed);
    if (isSpecificCatalogPath(routePath)) {
      if (!catalogPaths.has(host)) catalogPaths.set(host, new Set());
      catalogPaths.get(host).add(routePath);
    }
  }

  return { source, hosts, exactOrderUrls, storedOrderUrls, cartGids, catalogPaths, watchedPids };
}

function resolveCandidateSource(safeUrl, candidateUrlObj, normalizedUrl, indexedSources) {
  // Tier 1a (stored): Exact known checkout/order URL from SQLite state wins across ALL
  // configured sources BEFORE filtering by configured storefront hostname.
  const storedExact = indexedSources.filter((meta) => meta.storedOrderUrls.has(normalizedUrl));
  if (storedExact.length === 1) return storedExact[0].source;
  if (storedExact.length > 1) return null;

  const host = candidateUrlObj.hostname;
  const hostMatches = indexedSources.filter((meta) => meta.hosts.has(host));
  if (hostMatches.length === 0) return null;

  // Tier 1a (configured): Exact configured URL match within matching hostname
  const tier1Exact = hostMatches.filter((meta) => meta.exactOrderUrls.has(normalizedUrl));
  if (tier1Exact.length === 1) return tier1Exact[0].source;
  if (tier1Exact.length > 1) return null;

  // Tier 1b: Watched PID or explicit WHMCS gid match
  const isCart = candidateUrlObj.pathname.endsWith("/cart.php");
  const candidatePid = isCart ? candidateUrlObj.searchParams.get("pid") : null;
  const candidateGid = isCart ? candidateUrlObj.searchParams.get("gid") : null;
  const tier1 = hostMatches.filter((meta) => {
    if (candidatePid && meta.watchedPids.has(candidatePid)) return true;
    if (candidateGid && meta.cartGids.get(host)?.has(candidateGid)) return true;
    return false;
  });
  if (tier1.length === 1) return tier1[0].source;
  if (tier1.length > 1) return null;

  // Tier 2: Specific catalog path prefix match (longest prefix wins; ties remain ambiguous)
  const candidateRoute = normalizedRoutePath(candidateUrlObj);
  let bestPrefixLen = 0;
  let tier2Winners = [];
  for (const meta of hostMatches) {
    const paths = meta.catalogPaths.get(host);
    if (!paths) continue;
    let sourceBest = 0;
    for (const prefix of paths) {
      if (candidateRoute === prefix || candidateRoute.startsWith(`${prefix}/`)) {
        if (prefix.length > sourceBest) sourceBest = prefix.length;
      }
    }
    if (sourceBest > 0) {
      if (sourceBest > bestPrefixLen) {
        bestPrefixLen = sourceBest;
        tier2Winners = [meta.source];
      } else if (sourceBest === bestPrefixLen) {
        tier2Winners.push(meta.source);
      }
    }
  }
  if (tier2Winners.length === 1) return tier2Winners[0];
  if (tier2Winners.length > 1) return null;

  // Tier 3: Hostname-only fallback ONLY when a single configured source owns this hostname;
  // when multiple configured sources share the hostname without a distinguishing path/URL,
  // leave the candidate ambiguous/unresolved rather than blindly routing to the first source.
  return hostMatches.length === 1 ? hostMatches[0].source : null;
}

export function candidatesFromLinks(links, sources, options = null) {
  const knownOrderUrlsBySource = resolveKnownOrderUrlsBySource(options);
  const indexedSources = (sources ?? []).map((src) =>
    sourceCandidateMetadata(src, knownOrderUrlsBySource)
  );
  const storedHosts = [];
  for (const meta of indexedSources) {
    for (const storedUrl of meta.storedOrderUrls) {
      try {
        storedHosts.push(new URL(storedUrl).hostname);
      } catch {
        // ignore invalid stored URL
      }
    }
  }
  const allHosts = [
    ...new Set([...indexedSources.flatMap((meta) => [...meta.hosts]), ...storedHosts])
  ];
  const matches = new Map();

  for (const link of links) {
    const safe = safeAnnouncementUrl(link, undefined, allHosts);
    if (!safe) continue;
    const u = new URL(safe);
    const allowedQuery = [...u.searchParams.keys()].every((key) =>
      /^(pid|gid|a|id|product_id|plan_id|currency|language|billingcycle|rp|locale|utm_\w+|aff|ref)$/.test(
        key
      )
    );
    if (
      !allowedQuery ||
      /login|logout|checkout|clientarea|unsubscribe|restock_notifier/i.test(u.pathname + u.search)
    ) {
      continue;
    }
    if (u.searchParams.has("a") && u.searchParams.get("a") !== "add") continue;
    if (
      !(
        (u.pathname.endsWith("/cart.php") && /^\d+$/.test(u.searchParams.get("pid") ?? "")) ||
        /\/(?:store|products?|plans?|order|shop)\/[^/]+/i.test(u.pathname) ||
        /^\/(?:store|products?|plans?|order|shop)\/[^/]+/i.test(u.searchParams.get("rp") ?? "")
      )
    ) {
      continue;
    }
    const url = normalizeOrder(safe);
    if (!url || matches.has(url)) continue;

    const matchedSource = resolveCandidateSource(safe, u, url, indexedSources);
    if (!matchedSource) continue;

    matches.set(url, { url, sourceId: matchedSource.id, provider: matchedSource.provider });
  }
  return [...matches.values()].slice(0, 12);
}

export function normalizeAnnouncement(row, source, sources, at, options = null) {
  const root = parse(String(row.html ?? "").slice(0, 500_000));
  root.querySelectorAll("script,style,iframe,form,template").forEach((el) => el.remove());
  const plain = clean(root.structuredText).slice(0, 1500);
  const links = root.querySelectorAll("a[href]").map((a) => {
    try {
      return new URL(a.getAttribute("href"), row.link || source.url).href;
    } catch {
      return "";
    }
  });
  links.push(...(plain.match(/https:\/\/[^\s<>"'\])]+/g) ?? []));
  const title = clean(parse(String(row.title ?? "")).text).slice(0, 200);
  const url = safeAnnouncementUrl(row.link, source.url, source.linkHosts);
  if (!title || !url) return null;
  const date = Date.parse(row.published);
  const now = Date.parse(at);
  const publishedAt = Number.isFinite(date) && date <= now + 300_000 ? new Date(date).toISOString() : null;
  const candidates = candidatesFromLinks([url, ...links], sources, options);
  const key = hash(String(row.guid || url));
  return {
    key,
    hash: hash(JSON.stringify({ title, url, plain, publishedAt, candidates })),
    title,
    url,
    summary: plain,
    publishedAt,
    observedAt: at,
    candidates
  };
}

export async function parseFeedXml(xml) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.env.MONITOR_PYTHON || "python3",
      [fileURLToPath(new URL("./parse-feed.py", import.meta.url))],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return reject(new Error("订阅 XML 无法解析"));
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error("订阅解析结果无效"));
        }
      }
    );
    child.stdin.on("error", () => {});
    child.stdin.end(xml);
  });
}

async function get(url, { headers = {}, local = false } = {}) {
  const initial = new URL(url);
  if (
    local &&
    (initial.protocol !== "http:" ||
      initial.hostname !== "127.0.0.1" ||
      initial.username ||
      initial.password)
  ) {
    throw new Error("Sidecar must use a loopback HTTP address");
  }
  let current = initial;
  const signal = AbortSignal.timeout(20_000);
  for (let hop = 0; hop < 4; hop++) {
    const reqHeaders = { "user-agent": "ResNodeRadar/0.2 (+https://vpsld.com)", ...headers };
    const response = isNativeNodeFetch(globalThis.fetch)
      ? await fetchSafeHttp(current.href, {
          headers: reqHeaders,
          allowLoopback: local,
          initialUrl: hop > 0 ? initial.href : undefined,
          maxBytes: 2 * 1024 * 1024,
          signal
        })
      : await fetch(current, {
          headers: reqHeaders,
          redirect: "manual",
          signal
        });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get("location")) {
      await response.body?.cancel();
      const next = new URL(response.headers.get("location"), current);
      if (next.origin !== initial.origin) throw new Error("订阅跳转超出已确认来源");
      current = next;
      continue;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error("订阅响应超过大小限制");
      chunks.push(chunk);
    }
    return {
      status: response.status,
      headers: response.headers,
      body: Buffer.concat(chunks).toString("utf8")
    };
  }
  throw new Error("订阅跳转次数超限");
}

async function changedetectionRows(source) {
  const base = process.env.MONITOR_CHANGEDETECTION_URL || "http://127.0.0.1:12500";
  let key;
  try {
    key = readFileSync(
      join(process.env.CREDENTIALS_DIRECTORY || "/etc/resnode-radar-feeds", "changes-api-key"),
      "utf8"
    ).trim();
  } catch {
    throw new Error("页面变化服务尚未配置凭据");
  }
  const headers = { "x-api-key": key };
  const list = await get(`${base}/api/v1/watch`, { headers, local: true });
  if (list.status !== 200) throw new Error(`页面变化服务返回 HTTP ${list.status}`);
  const [id, watch] = Object.entries(JSON.parse(list.body)).find(([, w]) => w.url === source.url) ?? [];
  if (!id || watch.last_error || !watch.last_checked) {
    throw new Error(
      watch?.last_error ? "页面变化服务读取上游失败" : "页面变化服务尚未完成首次检查"
    );
  }
  if (Date.now() - Number(watch.last_checked) * 1000 > 45 * 60_000) {
    throw new Error("页面变化服务的上游检查已过期");
  }
  const history = await get(`${base}/api/v1/watch/${encodeURIComponent(id)}/history`, {
    headers,
    local: true
  });
  if (history.status !== 200) throw new Error("无法读取页面变化历史");
  const timestamps = Object.keys(JSON.parse(history.body))
    .filter((t) => /^\d+(?:\.\d+)?$/.test(t))
    .sort((a, b) => Number(b) - Number(a));
  if (!timestamps.length) throw new Error("页面变化服务没有有效快照");
  const timestamp = timestamps[0];
  const snapshot = await get(`${base}/api/v1/watch/${encodeURIComponent(id)}/history/${timestamp}`, {
    headers,
    local: true
  });
  if (snapshot.status !== 200) throw new Error("无法读取页面变化内容");
  return [
    {
      guid: `${source.id}:${timestamp}`,
      title: `${source.name}页面更新`,
      link: source.url,
      published: null,
      html: snapshot.body.replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    }
  ];
}

/**
 * Fetches and normalizes announcement feeds against a READ-ONLY snapshot of `store`,
 * returning deferred SQLite mutations so callers (e.g. `runner.js`) can commit them
 * atomically inside `publishBatch` ONLY AFTER baseline freshness is verified.
 */
export async function planAnnouncementUpdates(
  store,
  config,
  sources,
  at = new Date().toISOString(),
  { seedPlan = null } = {}
) {
  const knownOrderUrlsBySource =
    typeof store?.knownOrderUrlsBySource === "function"
      ? store.knownOrderUrlsBySource(seedPlan)
      : null;
  const planned = {
    at,
    announcements: [],
    enqueuedJobs: [],
    feeds: []
  };

  for (const source of config) {
    const previous = store.feedState(source.id) || {};
    try {
      let rows;
      let response;
      if (source.kind === "changedetection") {
        rows = await changedetectionRows(source);
      } else if (source.kind === "rsshub") {
        response = await get(
          `${process.env.MONITOR_RSSHUB_URL || "http://127.0.0.1:12180"}/telegram/channel/${encodeURIComponent(source.channel)}`,
          { local: true }
        );
        if (response.status !== 200) throw new Error(`RSSHub 返回 HTTP ${response.status}`);
        const feed = JSON.parse(response.body);
        const items = feed.item || feed.items;
        if (!Array.isArray(items)) throw new Error("RSSHub 订阅格式无效");
        rows = items.slice(0, 60).map((item) => ({
          guid: item.guid || item.id || item.link,
          title: item.title,
          link: item.link || item.url,
          published: item.pubDate || item.published || item.date_published,
          html: item.description || item.content_html || item.content
        }));
      } else {
        response = await get(source.url, {
          headers: {
            ...(previous.etag ? { "if-none-match": previous.etag } : {}),
            ...(previous.lastModified ? { "if-modified-since": previous.lastModified } : {})
          }
        });
        if (response.status === 304) {
          if (!previous.initialized) throw new Error("首次订阅未取得内容");
          planned.feeds.push({
            id: source.id,
            state: {
              ...previous,
              status: "ok",
              checkedAt: at,
              lastSuccessAt: at,
              error: null
            }
          });
          continue;
        }
        if (response.status !== 200) throw new Error(`订阅源返回 HTTP ${response.status}`);
        rows = await parseFeedXml(response.body);
      }

      let accepted = 0;
      const feedAnnouncements = [];
      const feedJobs = [];
      const seenInFeed = new Map();

      for (const row of rows) {
        const item = normalizeAnnouncement(row, source, sources, at, { knownOrderUrlsBySource });
        if (!item) continue;
        const ingested = store.planAnnouncement(source, item, at, {
          previousAnnouncement: seenInFeed.has(item.key) ? seenInFeed.get(item.key) : undefined,
          previousFeedState: previous
        });
        seenInFeed.set(item.key, ingested.write);
        feedAnnouncements.push(ingested.write);
        accepted++;
        if (
          ingested.changed &&
          (!ingested.created ||
            !ingested.record.baseline ||
            Date.parse(item.publishedAt) >= Date.parse(at) - 7 * 86_400_000)
        ) {
          for (const candidate of item.candidates) {
            feedJobs.push({ url: candidate.url, sourceId: candidate.sourceId, at });
          }
        }
      }
      if (rows.length && !accepted) throw new Error("订阅条目未通过来源校验");

      planned.announcements.push(...feedAnnouncements);
      planned.enqueuedJobs.push(...feedJobs);
      planned.feeds.push({
        id: source.id,
        state: {
          initialized: true,
          name: source.name,
          url: source.url,
          kind: source.kind,
          trust: source.trust,
          status: "ok",
          checkedAt: at,
          lastSuccessAt: at,
          error: null,
          items: accepted,
          etag: response?.headers.get("etag") || null,
          lastModified: response?.headers.get("last-modified") || null
        }
      });
    } catch (error) {
      planned.feeds.push({
        id: source.id,
        state: {
          ...previous,
          name: source.name,
          url: source.url,
          kind: source.kind,
          trust: source.trust,
          status: "error",
          checkedAt: at,
          error: String(error.message).slice(0, 180)
        }
      });
    }
  }
  return planned;
}

export function applyAnnouncementUpdates(store, planned) {
  if (!store || !planned) return;
  if (typeof store.applyAnnouncementPlan === "function") {
    store.applyAnnouncementPlan(planned);
    return;
  }
  store.transaction(() => {
    for (const write of planned.announcements ?? []) {
      store.writeAnnouncementPlan(write);
    }
    for (const job of planned.enqueuedJobs ?? []) {
      store.enqueue(job.url, job.sourceId, job.at);
    }
    for (const feed of planned.feeds ?? []) {
      store.saveFeed(feed.id, feed.state);
    }
  });
}

export async function refreshAnnouncements(store, config, sources, at = new Date().toISOString()) {
  const planned = await planAnnouncementUpdates(store, config, sources, at);
  applyAnnouncementUpdates(store, planned);
  return store.announcementPayload(at);
}
