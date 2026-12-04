import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import {
  AFFILIATE_PROFILES,
  DEFAULT_COMMUNITY_CONFIG,
  getAffiliateMeta,
  isTrustedProviderUrl,
  normalizeCommunityConfig,
  providers,
  resolveSafeGoRedirect
} from "@resnode-radar/contracts";
import {
  acquireStateLock,
  beijingDayKey,
  broadcastSnapshotEvents,
  formatTelegramPublicDailyDigest,
  mergeLegacyTelegramStateIfNeeded,
  resolveDaemonStateDir
} from "../apps/collector/src/notify/telegram-broadcaster.js";
import { validateMonitorPayload } from "../apps/collector/src/validate.js";
import { estimateXWeightedLength, generateSocialDigest } from "./generate-social-digest.mjs";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DAY_MS = 24 * 60 * 60 * 1000;

export function redactUrlForDiagnostics(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "[invalid-url]";
  if ((raw.startsWith("/") && !raw.startsWith("//")) || raw.startsWith("./")) {
    try {
      const parsed = new URL(raw, "https://vpsld.com");
      if (parsed.origin !== "https://vpsld.com") {
        return "[invalid-url]";
      }
      const prefix = raw.startsWith("./") && !raw.includes("..") ? "." : "";
      const base = `${prefix}${parsed.pathname}`;
      const hadQueryOrHash = Boolean(
        parsed.search || parsed.hash || raw.includes("?") || raw.includes("#")
      );
      return hadQueryOrHash ? `${base} (query redacted)` : base;
    } catch {
      return "[invalid-url]";
    }
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `[non-http-url:${parsed.protocol.replace(/:$/, "")}]`;
    }
    const base = `${parsed.origin}${parsed.pathname}`;
    const hadCredentials = Boolean(parsed.username || parsed.password);
    const hadQueryOrHash = Boolean(parsed.search || parsed.hash);
    if (hadCredentials && hadQueryOrHash) {
      return `${base} (credentials and query redacted)`;
    }
    if (hadCredentials) {
      return `${base} (credentials redacted)`;
    }
    if (hadQueryOrHash) {
      return `${base} (query redacted)`;
    }
    return base;
  } catch {
    return "[invalid-url]";
  }
}

function readPngChunkType(buf, offset) {
  for (let i = 0; i < 4; i += 1) {
    const byte = buf[offset + i];
    const isAsciiLetter = (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
    if (!isAsciiLetter) return null;
  }
  return buf.toString("latin1", offset, offset + 4);
}

export function inspectPngHeader(filePath) {
  if (!existsSync(filePath)) {
    return { ok: false, reason: "missing" };
  }
  const stat = statSync(filePath);
  const buf = readFileSync(filePath);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return { ok: false, reason: "invalid_png_magic", bytes: stat.size };
  }
  const ihdrLen = buf.readUInt32BE(8);
  const chunkType = readPngChunkType(buf, 12);
  if (chunkType !== "IHDR") {
    return { ok: false, reason: "missing_ihdr", bytes: stat.size };
  }
  if (ihdrLen !== 13) {
    return { ok: false, reason: "invalid_ihdr_length", bytes: stat.size };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);

  // Walk PNG chunks from offset 8 to verify structural completeness (valid CRCs, non-empty IDAT, empty terminating IEND)
  let offset = 8;
  let hasIdat = false;
  let hasIend = false;
  while (offset + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const type = readPngChunkType(buf, offset + 4);
    if (!type) {
      return { ok: false, reason: "invalid_png_chunk_type", width, height, bytes: stat.size };
    }
    const nextOffset = offset + 12 + chunkLen;
    if (nextOffset > buf.length) {
      return { ok: false, reason: "truncated_png_chunk", width, height, bytes: stat.size };
    }
    if (type === "IEND") {
      if (chunkLen !== 0) {
        return { ok: false, reason: "non_empty_iend", width, height, bytes: stat.size };
      }
      if (nextOffset !== buf.length) {
        return { ok: false, reason: "trailing_bytes_after_iend", width, height, bytes: stat.size };
      }
    }
    const expectedCrc = buf.readUInt32BE(offset + 8 + chunkLen);
    const actualCrc = crc32(buf.subarray(offset + 4, offset + 8 + chunkLen)) >>> 0;
    if (actualCrc !== expectedCrc) {
      return { ok: false, reason: "invalid_png_crc", width, height, bytes: stat.size };
    }
    if (type === "IDAT" && chunkLen > 0) hasIdat = true;
    if (type === "IEND") {
      hasIend = true;
      break;
    }
    offset = nextOffset;
  }
  if (!hasIdat || !hasIend) {
    return { ok: false, reason: "incomplete_png_chunks", width, height, bytes: stat.size };
  }

  const sha256 = createHash("sha256").update(buf).digest("hex");
  return {
    ok: width >= 200 && height >= 200,
    width,
    height,
    bytes: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256
  };
}

function loadJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return { __invalidJson: true };
  }
}

function isPathInsideDir(baseDir, candidatePath) {
  const absBase = resolve(baseDir);
  const absCandidate = resolve(candidatePath);
  const rel = relative(absBase, absCandidate);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveEffectiveQrFilePath(rawUrl, { rootDir, qrDir, dataDir = null }) {
  const val = String(rawUrl || "").trim();
  if (!val) return { kind: "invalid", path: null };
  if (/^https?:\/\//i.test(val)) return { kind: "remote", path: val };
  if (val.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(val)) {
    return { kind: "invalid", path: null };
  }
  if (!val.startsWith("/") && !val.startsWith("./")) {
    return { kind: "invalid", path: null };
  }
  const rawPathPart = val.split(/[?#]/, 1)[0];
  if (!rawPathPart || rawPathPart.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(rawPathPart)) {
    return { kind: "invalid", path: null };
  }
  let pathname;
  try {
    const parsed = new URL(val, "https://vpsld.com");
    if (parsed.origin !== "https://vpsld.com") {
      return { kind: "invalid", path: null };
    }
    pathname = parsed.pathname;
  } catch {
    return { kind: "invalid", path: null };
  }
  let decodedPathname;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    return { kind: "invalid", path: null };
  }
  if (
    !decodedPathname ||
    decodedPathname.includes("\0") ||
    decodedPathname.includes("\\") ||
    decodedPathname.includes("?") ||
    decodedPathname.includes("#") ||
    /(?:^|\/)\.\.(?:\/|$)/.test(decodedPathname)
  ) {
    return { kind: "invalid", path: null };
  }
  if (decodedPathname.startsWith("/data/community/")) {
    const rel = decodedPathname.slice("/data/community/".length);
    if (!rel || rel.endsWith("/")) return { kind: "invalid", path: null };
    const effectiveDataDir = dataDir ? resolve(dataDir) : resolve(rootDir, "data");
    const baseDir = resolve(effectiveDataDir, "community");
    const candidate = resolve(baseDir, rel);
    if (!isPathInsideDir(baseDir, candidate)) return { kind: "invalid", path: null };
    return { kind: "local", path: candidate };
  }
  if (decodedPathname.startsWith("/community/")) {
    const rel = decodedPathname.slice("/community/".length);
    if (!rel || rel.endsWith("/")) return { kind: "invalid", path: null };
    const baseDir = resolve(qrDir);
    const candidate = resolve(baseDir, rel);
    if (!isPathInsideDir(baseDir, candidate)) return { kind: "invalid", path: null };
    return { kind: "local", path: candidate };
  }
  return { kind: "invalid", path: null };
}

export function auditEffectiveCommunityQrs({
  rootDir = projectRoot,
  dataDir = null,
  qrDir = join(rootDir, "apps/web/public/community"),
  communityConfigPath = null,
  qrWarnAgeDays = 5.5,
  qrMaxAgeDays = 7.0,
  auditAllManifestQrs = false,
  nowMs = Date.now(),
  decodeQr = null
} = {}) {
  const effectiveDataDir = dataDir ? resolve(dataDir) : resolve(rootDir, "data");
  communityConfigPath = communityConfigPath
    ? resolve(communityConfigPath)
    : join(effectiveDataDir, "community/config.json");
  const errors = [];
  const warnings = [];
  const wechatQrs = [];

  const rawRuntimeCfg = loadJsonIfExists(communityConfigPath);
  if (rawRuntimeCfg?.__invalidJson) {
    errors.push(`Runtime community config ${communityConfigPath} is malformed JSON`);
  }
  const effectiveCfg = normalizeCommunityConfig(
    rawRuntimeCfg && !rawRuntimeCfg.__invalidJson ? rawRuntimeCfg : null
  );

  // Build ordered list of active QR slots selected by the effective runtime/default configuration
  const activeSlots = [];
  const baseItems =
    Array.isArray(effectiveCfg.wechatGroupQrItems) && effectiveCfg.wechatGroupQrItems.length > 0
      ? effectiveCfg.wechatGroupQrItems.map((it) => ({
          slotKey: String(it.groupNumber),
          index: it.groupNumber,
          url: it.url
        }))
      : [];

  if (
    effectiveCfg.wechatQrUrl &&
    !baseItems.some((item) => item.url === effectiveCfg.wechatQrUrl)
  ) {
    activeSlots.push({ slotKey: "primary", index: 0, url: effectiveCfg.wechatQrUrl });
  }
  activeSlots.push(...baseItems);

  if (activeSlots.length === 0 && !auditAllManifestQrs) {
    errors.push("Effective community config defines zero WeChat QR entries");
    return { ok: false, expectedQrCount: effectiveCfg.wechatGroupCount || 1, wechatQrs, warnings, errors };
  }

  const manifestCache = new Map();
  const getManifestForDir = (dir) => {
    const absDir = resolve(dir);
    if (!manifestCache.has(absDir)) {
      const m = loadJsonIfExists(join(absDir, "wechat-qr-meta.json"));
      manifestCache.set(absDir, m);
      if (!m) {
        errors.push(`Missing wechat-qr-meta.json expiry/integrity manifest in ${absDir}`);
      } else if (m.__invalidJson) {
        errors.push(`wechat-qr-meta.json in ${absDir} is malformed JSON`);
      }
    }
    return manifestCache.get(absDir);
  };

  const resolveUniqueManifestGroupKey = (fullPath) => {
    if (!fullPath) return null;
    const m = getManifestForDir(dirname(fullPath));
    if (
      !m ||
      m.__invalidJson ||
      !m.groups ||
      typeof m.groups !== "object" ||
      Array.isArray(m.groups)
    ) {
      return null;
    }
    const fname = basename(fullPath);
    const matches = Object.entries(m.groups)
      .filter(([, g]) => g?.file === fname)
      .map(([k]) => String(k));
    return matches.length === 1 ? matches[0] : null;
  };

  if (auditAllManifestQrs) {
    const bundledManifest = getManifestForDir(qrDir);
    const requiredGroupSet = new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    if (
      bundledManifest &&
      !bundledManifest.__invalidJson &&
      bundledManifest.groups &&
      typeof bundledManifest.groups === "object" &&
      !Array.isArray(bundledManifest.groups)
    ) {
      for (const k of Object.keys(bundledManifest.groups)) {
        requiredGroupSet.add(String(k));
      }
    }
    const sortedRequiredGroups = [...requiredGroupSet].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true })
    );
    const existingSlotRefs = activeSlots.map((s) => {
      const r = resolveEffectiveQrFilePath(s.url, { rootDir, qrDir, dataDir: effectiveDataDir });
      const localPath = r.kind === "local" && r.path ? resolve(r.path) : null;
      return {
        slotKey: s.slotKey,
        groupKey: s.manifestGroupKey || resolveUniqueManifestGroupKey(localPath),
        localPath
      };
    });

    for (const groupKey of sortedRequiredGroups) {
      const parsedIdx = Number(groupKey);
      const slotIndex = Number.isInteger(parsedIdx) && parsedIdx > 0 ? parsedIdx : activeSlots.length + 1;
      const nextSlotKey = activeSlots.some((s) => s.slotKey === groupKey)
        ? `bundled-${groupKey}`
        : groupKey;

      if (
        !bundledManifest ||
        bundledManifest.__invalidJson ||
        !bundledManifest.groups ||
        typeof bundledManifest.groups !== "object" ||
        Array.isArray(bundledManifest.groups)
      ) {
        if (!existingSlotRefs.some((e) => e.groupKey === groupKey)) {
          activeSlots.push({
            slotKey: nextSlotKey,
            groupKey,
            manifestGroupKey: groupKey,
            index: slotIndex,
            url: "",
            preflightError: `Missing or malformed wechat-qr-meta.json for WeChat QR group ${groupKey}`,
            preflightReason: "missing_manifest",
            displayFile: `[missing-manifest-group-${groupKey}]`
          });
        }
        continue;
      }

      const groupVal = bundledManifest.groups[groupKey];
      if (!groupVal || typeof groupVal !== "object" || Array.isArray(groupVal)) {
        activeSlots.push({
          slotKey: nextSlotKey,
          groupKey,
          manifestGroupKey: groupKey,
          index: slotIndex,
          url: "",
          preflightError: `Missing WeChat QR group ${groupKey} entry in wechat-qr-meta.json`,
          preflightReason: "missing_manifest_group",
          displayFile: `[missing-group-${groupKey}]`
        });
        continue;
      }

      const file = typeof groupVal.file === "string" ? groupVal.file.trim() : "";
      if (!file || file.includes("/") || file.includes("\\") || file.includes("..")) {
        activeSlots.push({
          slotKey: nextSlotKey,
          groupKey,
          manifestGroupKey: groupKey,
          index: slotIndex,
          url: "",
          preflightError: `Invalid WeChat QR file name for group ${groupKey} in wechat-qr-meta.json`,
          preflightReason: "invalid_manifest_file",
          displayFile: `[invalid-file-group-${groupKey}]`
        });
        continue;
      }

      const candidatePath = resolve(qrDir, file);
      // Only coalesce when an active slot already audits the exact same local file AND resolves to this group.
      if (
        existingSlotRefs.some(
          (e) =>
            e.localPath === candidatePath &&
            (e.groupKey === groupKey || (e.groupKey === null && e.slotKey === groupKey))
        )
      ) {
        continue;
      }
      activeSlots.push({
        slotKey: nextSlotKey,
        groupKey,
        manifestGroupKey: groupKey,
        index: slotIndex,
        url: `/community/${encodeURIComponent(file)}`
      });
    }
  }

  const slotMeta = new WeakMap();
  const seenHashes = new Map();
  const seenQrPayloads = new Map();
  const formatSlotLabel = (entry) => `${entry.fileName} (slot ${entry.slotKey})`;
  const markDuplicateSlotGroup = (groupMap, key, currentEntry, currentSlotErrors, makeMsg) => {
    if (groupMap.has(key)) {
      const priorEntries = groupMap.get(key);
      const curMeta = slotMeta.get(currentEntry) || {};
      const conflictingPriors = priorEntries.filter((prev) => {
        const prevMeta = slotMeta.get(prev) || {};
        const isSameGroupReplica = Boolean(
          curMeta.groupKey &&
            prevMeta.groupKey &&
            curMeta.groupKey === prevMeta.groupKey &&
            curMeta.resolvedPath &&
            prevMeta.resolvedPath &&
            curMeta.resolvedPath !== prevMeta.resolvedPath
        );
        return !isSameGroupReplica;
      });
      if (conflictingPriors.length > 0) {
        const firstConflict = conflictingPriors[0];
        const msg = makeMsg(formatSlotLabel(currentEntry), formatSlotLabel(firstConflict));
        currentSlotErrors.push(msg);
        errors.push(msg);
        currentEntry.ok = false;
        currentEntry.errors = currentSlotErrors;
        // L7: Mark ALL conflicting duplicate slots (including earlier ones) ok: false so cross-group duplicates are never counted healthy.
        for (const prev of conflictingPriors) {
          prev.ok = false;
          if (!Array.isArray(prev.errors)) prev.errors = [];
          const backMsg = makeMsg(formatSlotLabel(prev), formatSlotLabel(currentEntry));
          if (!prev.errors.includes(backMsg)) {
            prev.errors.push(backMsg);
          }
        }
      }
      priorEntries.push(currentEntry);
    } else {
      groupMap.set(key, [currentEntry]);
    }
  };

  for (const slot of activeSlots) {
    if (slot.preflightError) {
      errors.push(slot.preflightError);
      wechatQrs.push({
        index: slot.index,
        slotKey: slot.slotKey,
        fileName: slot.displayFile || `[invalid-slot-${slot.slotKey}]`,
        ok: false,
        reason: slot.preflightReason || "invalid_manifest_slot",
        errors: [slot.preflightError]
      });
      continue;
    }
    const resolved = resolveEffectiveQrFilePath(slot.url, { rootDir, qrDir, dataDir: effectiveDataDir });
    if (resolved.kind === "remote") {
      const redactedQrUrl = redactUrlForDiagnostics(slot.url);
      errors.push(`Remote WeChat QR URL cannot be offline-verified for slot ${slot.slotKey}: ${redactedQrUrl}`);
      wechatQrs.push({ index: slot.index, slotKey: slot.slotKey, fileName: redactedQrUrl, ok: false, reason: "unverifiable_remote" });
      continue;
    }
    if (resolved.kind !== "local" || !resolved.path) {
      const redactedQrPath = redactUrlForDiagnostics(slot.url);
      errors.push(`Invalid WeChat QR path for slot ${slot.slotKey}: ${redactedQrPath}`);
      wechatQrs.push({ index: slot.index, slotKey: slot.slotKey, fileName: redactedQrPath, ok: false, reason: "invalid_path" });
      continue;
    }

    const fullPath = resolve(resolved.path);
    const fileName = basename(fullPath);
    const info = inspectPngHeader(fullPath);
    if (!info.ok) {
      errors.push(`WeChat QR ${fileName} (slot ${slot.slotKey}) failed check (${info.reason || "invalid_dimensions"})`);
      wechatQrs.push({ index: slot.index, slotKey: slot.slotKey, fileName, ok: false, ...info });
      continue;
    }

    const slotErrors = [];
    const recordSlotError = (msg) => {
      slotErrors.push(msg);
      errors.push(msg);
    };

    const manifest = getManifestForDir(dirname(fullPath));
    if (!manifest || manifest.__invalidJson) {
      slotErrors.push(`Missing or malformed wechat-qr-meta.json in ${dirname(fullPath)}`);
    }

    const slotFallbackEntry =
      manifest && !manifest.__invalidJson
        ? manifest.groups?.[slot.manifestGroupKey || slot.slotKey] || null
        : null;
    const metaEntry = slot.manifestGroupKey
      ? slotFallbackEntry && slotFallbackEntry.file === fileName
        ? slotFallbackEntry
        : null
      : manifest && !manifest.__invalidJson
        ? Object.values(manifest.groups || {}).find((g) => g?.file === fileName) ||
          (slotFallbackEntry && (!slotFallbackEntry.file || slotFallbackEntry.file === fileName)
            ? slotFallbackEntry
            : null)
        : null;

    if (manifest && !manifest.__invalidJson) {
      if (!metaEntry || !metaEntry.sha256) {
        recordSlotError(
          `WeChat QR ${fileName} (slot ${slot.slotKey}) missing sha256 entry in wechat-qr-meta.json`
        );
      } else if (metaEntry.sha256 !== info.sha256) {
        recordSlotError(
          `WeChat QR ${fileName} sha256 mismatch against wechat-qr-meta.json (expected ${metaEntry.sha256.slice(0, 12)}, got ${info.sha256.slice(0, 12)})`
        );
      }
    }

    let decodedPayload = null;
    let qrPayloadKey = null;
    let qrPayloadDupLabel = "QR payload";
    if (typeof decodeQr === "function") {
      try {
        decodedPayload = String(decodeQr(fullPath) || "").trim();
      } catch (err) {
        decodedPayload = "";
        recordSlotError(`WeChat QR ${fileName} decode error: ${err?.message || err}`);
      }
      if (!decodedPayload) {
        recordSlotError(`WeChat QR ${fileName} contains no decodable QR payload`);
      } else {
        qrPayloadKey = `decoded:${decodedPayload}`;
        qrPayloadDupLabel = "QR payload";
      }
    } else if (metaEntry?.qrPayloadSha256) {
      const payloadHash = String(metaEntry.qrPayloadSha256).trim();
      if (payloadHash) {
        qrPayloadKey = `hash:${payloadHash}`;
        qrPayloadDupLabel = "QR payload hash";
      }
    }

    const expiresMs = Date.parse(metaEntry?.expiresAt || manifest?.expiresAt || "");
    const exportedMs = Date.parse(metaEntry?.exportedAt || manifest?.exportedAt || "");
    let ageDays;
    let remainingDays = null;
    let freshnessSource = "mtime";

    if (Number.isFinite(expiresMs)) {
      freshnessSource = "manifest_expiresAt";
      remainingDays = Number(((expiresMs - nowMs) / DAY_MS).toFixed(2));
      ageDays = Number.isFinite(exportedMs)
        ? Math.max(0, (nowMs - exportedMs) / DAY_MS)
        : Math.max(0, qrMaxAgeDays - remainingDays);
      if (nowMs >= expiresMs) {
        recordSlotError(`WeChat QR ${fileName} expired at ${new Date(expiresMs).toISOString()}`);
      } else if (remainingDays <= qrMaxAgeDays - qrWarnAgeDays) {
        warnings.push(
          `WeChat QR ${fileName} expires in ${remainingDays} days (${new Date(expiresMs).toISOString()})`
        );
      }
    } else if (Number.isFinite(exportedMs)) {
      freshnessSource = "manifest_exportedAt";
      ageDays = Math.max(0, (nowMs - exportedMs) / DAY_MS);
      if (ageDays >= qrMaxAgeDays) {
        recordSlotError(
          `WeChat QR ${fileName} exported ${ageDays.toFixed(2)}d ago (>= ${qrMaxAgeDays}d limit)`
        );
      } else if (ageDays >= qrWarnAgeDays) {
        warnings.push(
          `WeChat QR ${fileName} exported ${ageDays.toFixed(2)}d ago (approaching 7-day expiry)`
        );
      }
    } else {
      ageDays = Math.max(0, (nowMs - info.mtimeMs) / DAY_MS);
      recordSlotError(`WeChat QR ${fileName} lacks verifiable expiresAt/exportedAt metadata`);
    }

    const effectiveGroupKey =
      slot.manifestGroupKey || resolveUniqueManifestGroupKey(fullPath) || null;

    const slotEntry = {
      index: slot.index,
      slotKey: slot.slotKey,
      fileName,
      ok: slotErrors.length === 0,
      ...(slotErrors.length > 0 ? { errors: slotErrors } : {}),
      width: info.width,
      height: info.height,
      bytes: info.bytes,
      sha256: info.sha256,
      ageDays: Number(ageDays.toFixed(2)),
      remainingDays,
      freshnessSource
    };
    slotMeta.set(slotEntry, { groupKey: effectiveGroupKey, resolvedPath: fullPath });

    markDuplicateSlotGroup(
      seenHashes,
      info.sha256,
      slotEntry,
      slotErrors,
      (cur, other) => `WeChat QR ${cur} duplicates ${other} (identical PNG bytes)`
    );

    if (qrPayloadKey) {
      markDuplicateSlotGroup(
        seenQrPayloads,
        qrPayloadKey,
        slotEntry,
        slotErrors,
        (cur, other) => `WeChat QR ${cur} duplicates ${qrPayloadDupLabel} of ${other}`
      );
    }

    wechatQrs.push(slotEntry);
  }

  return {
    ok: errors.length === 0,
    expectedQrCount: activeSlots.length,
    wechatQrs,
    warnings,
    errors
  };
}

const DEFAULT_MAX_SNAPSHOT_AGE_MS = 6 * 60 * 60 * 1000;
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_RUNTIME_OVERRIDES_REL = "data/community/affiliate-overrides.json";
const MAX_PUSHED_EVENT_IDS = 2_000;

function readBroadcasterStateForForce(stateFilePath) {
  let rawText;
  try {
    rawText = readFileSync(stateFilePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return {
        eventBaselineInitialized: false,
        pushedEventIds: [],
        lastDailyBriefDay: null,
        lastPublicDigestDay: null,
        lastPublicDigestDays: {}
      };
    }
    throw new Error(
      `Failed to read Telegram broadcaster state ${stateFilePath}: ${err?.message || err}`,
      { cause: err }
    );
  }
  try {
    const raw = JSON.parse(rawText);
    const perTarget = {};
    if (raw?.lastPublicDigestDays && typeof raw.lastPublicDigestDays === "object") {
      for (const [k, v] of Object.entries(raw.lastPublicDigestDays)) {
        if (typeof k === "string" && k && typeof v === "string" && v) {
          perTarget[k] = v;
        }
      }
    }
    return {
      eventBaselineInitialized: raw?.eventBaselineInitialized !== false,
      pushedEventIds: Array.isArray(raw?.pushedEventIds)
        ? raw.pushedEventIds.filter((id) => typeof id === "string" && id.length > 0)
        : [],
      lastDailyBriefDay:
        typeof raw?.lastDailyBriefDay === "string" ? raw.lastDailyBriefDay : null,
      lastPublicDigestDay:
        typeof raw?.lastPublicDigestDay === "string" ? raw.lastPublicDigestDay : null,
      legacyScalarPublicDigestDay:
        typeof raw?.legacyScalarPublicDigestDay === "string"
          ? raw.legacyScalarPublicDigestDay
          : null,
      lastPublicDigestDays: perTarget
    };
  } catch {
    return {
      eventBaselineInitialized: false,
      pushedEventIds: [],
      lastDailyBriefDay: null,
      lastPublicDigestDay: null,
      legacyScalarPublicDigestDay: null,
      lastPublicDigestDays: {}
    };
  }
}

function writeAtomicBroadcasterState(filePath, data) {
  mkdirSync(dirname(resolve(filePath)), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

async function sendForcedTelegramApiMessage({
  botToken,
  chatId,
  text,
  parseMode = undefined,
  replyMarkup = undefined,
  disableWebPagePreview = true,
  timeoutMs = 10_000,
  fetchImpl = globalThis.fetch
}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable for Telegram Bot API");
  }
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const body = {
    chat_id: chatId,
    text,
    disable_web_page_preview: disableWebPagePreview
  };
  if (parseMode) body.parse_mode = parseMode;
  if (replyMarkup) body.reply_markup = replyMarkup;

  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
  });

  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok || parsed?.ok !== true) {
    const retryAfter = parsed?.parameters?.retry_after;
    const desc =
      parsed?.description || (response.ok ? "Malformed Telegram JSON response" : `HTTP ${response.status}`);
    const err = new Error(
      `Telegram sendMessage failed: ${desc}${retryAfter ? ` (retry_after=${retryAfter}s)` : ""}`
    );
    err.status = response.status;
    if (Number.isFinite(retryAfter)) err.retryAfter = retryAfter;
    throw err;
  }
  return parsed;
}

async function forceSendPublicTelegramDigest(
  payload,
  {
    stateDir,
    botToken,
    channelId = "",
    groupId = "",
    siteOrigin = "https://vpsld.com",
    nowMs = Date.now(),
    affiliateOverrides = null,
    timeoutMs = 10_000,
    lockTimeoutMs = 5_000,
    logger = console,
    fetchImpl = globalThis.fetch
  } = {}
) {
  const resolvedStateDir = resolve(stateDir);
  const stateFilePath = join(resolvedStateDir, "tg-pushed-events.json");
  const cleanToken = String(botToken || "").trim();
  const cleanChannelId = String(channelId || "").trim();
  const cleanGroupId = String(groupId || "").trim();
  const publicDigestTargets = [];
  if (cleanChannelId) publicDigestTargets.push(cleanChannelId);
  if (cleanGroupId && cleanGroupId !== cleanChannelId) publicDigestTargets.push(cleanGroupId);

  const liveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const todayKey = beijingDayKey(liveNowMs);

  const lock = await acquireStateLock(resolvedStateDir, {
    lockName: ".tg-broadcast.lock",
    timeoutMs: lockTimeoutMs
  });
  try {
    const priorState = readBroadcasterStateForForce(stateFilePath);
    let lastPublicDigestDay = priorState.lastPublicDigestDay;
    const lastPublicDigestDays = { ...priorState.lastPublicDigestDays };
    const persistProgress = () => {
      lock.assertOwned();
      const stateRecord = {
        schemaVersion: 1,
        updatedAt: new Date(liveNowMs).toISOString(),
        eventBaselineInitialized: priorState.eventBaselineInitialized,
        pushedEventIds: priorState.pushedEventIds.slice(-MAX_PUSHED_EVENT_IDS),
        lastDailyBriefDay: priorState.lastDailyBriefDay,
        lastPublicDigestDay,
        lastPublicDigestDays
      };
      if (priorState.legacyScalarPublicDigestDay) {
        stateRecord.legacyScalarPublicDigestDay = priorState.legacyScalarPublicDigestDay;
      }
      writeAtomicBroadcasterState(stateFilePath, stateRecord);
    };

    let publicDigestSent = false;
    const deliveryErrors = [];
    if (cleanToken && publicDigestTargets.length > 0) {
      const pubCard = formatTelegramPublicDailyDigest(payload, {
        siteOrigin,
        nowMs: liveNowMs,
        affiliateOverrides
      });
      for (const targetId of publicDigestTargets) {
        try {
          lock.assertOwned();
          await sendForcedTelegramApiMessage({
            botToken: cleanToken,
            chatId: targetId,
            text: pubCard.text,
            parseMode: pubCard.parse_mode,
            replyMarkup: pubCard.reply_markup,
            timeoutMs,
            fetchImpl
          });
          publicDigestSent = true;
          lastPublicDigestDays[targetId] = todayKey;
          if (publicDigestTargets.every((id) => lastPublicDigestDays[id] === todayKey)) {
            lastPublicDigestDay = todayKey;
          }
          persistProgress();
        } catch (err) {
          if (/Lost exclusive state lock/i.test(String(err?.message || ""))) throw err;
          deliveryErrors.push({ destination: targetId, kind: "public_daily_digest", error: err });
          logger.error?.(
            `[tg-broadcaster] Public daily digest delivery failed for ${targetId}: ${err?.message || err}`
          );
        }
      }
    }

    persistProgress();

    if (publicDigestSent) {
      logger.log?.(
        `[tg-broadcaster] Sent 0 channel message(s) (0 event(s)), dailyBrief=false, publicDigest=true.`
      );
    }

    if (deliveryErrors.length === 1) {
      throw deliveryErrors[0].error;
    }
    if (deliveryErrors.length > 1) {
      const combined = new Error(
        `Telegram broadcast failed for ${deliveryErrors.length} destination(s): ${deliveryErrors
          .map((item) => `${item.destination} (${item.kind}): ${item.error?.message || item.error}`)
          .join("; ")}`
      );
      combined.errors = deliveryErrors;
      throw combined;
    }

    return {
      initialBaseline: false,
      qualifyingCount: 0,
      pushedEventCount: 0,
      sentChannelMessages: 0,
      dailyBriefSent: false,
      publicDigestSent,
      stateFilePath
    };
  } finally {
    lock.release();
  }
}

function loadRuntimeAffiliateOverridesForOps({
  rootDir = projectRoot,
  dataDir = null,
  affiliateOverrides = null,
  affiliateOverridesPath = null,
  env = process.env
} = {}) {
  if (affiliateOverrides !== null && affiliateOverrides !== undefined) {
    if (typeof affiliateOverrides !== "object" || Array.isArray(affiliateOverrides)) {
      return {
        overrides: null,
        error: "Invalid affiliateOverrides option: expected a plain object"
      };
    }
    return { overrides: affiliateOverrides, error: null };
  }
  const hasOptionPath = affiliateOverridesPath !== null && affiliateOverridesPath !== undefined;
  const trimmedOptionPath = hasOptionPath ? String(affiliateOverridesPath).trim() : "";
  if (hasOptionPath && !trimmedOptionPath) {
    return {
      overrides: null,
      error: "Invalid affiliateOverridesPath option: expected a non-empty file path"
    };
  }
  const envPath = String(env?.AFFILIATE_OVERRIDES_PATH || "").trim();
  const affiliateOverridesExplicit = Boolean(trimmedOptionPath || envPath);
  const effectiveDataDir = dataDir ? resolve(dataDir) : resolve(rootDir, "data");
  const legacyRootCandidatePath = join(resolve(rootDir), DEFAULT_RUNTIME_OVERRIDES_REL);
  let candidatePath = trimmedOptionPath
    ? resolve(trimmedOptionPath)
    : envPath
      ? resolve(envPath)
      : join(effectiveDataDir, "community/affiliate-overrides.json");

  if (affiliateOverridesExplicit) {
    let st;
    try {
      st = statSync(candidatePath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        return {
          overrides: null,
          error: `Configured runtime affiliate overrides file not found: ${candidatePath}`
        };
      }
      const errClass = typeof err?.code === "string" ? err.code : err?.name || "StatError";
      return {
        overrides: null,
        error: `Failed to inspect runtime affiliate overrides at ${candidatePath} (${errClass})`
      };
    }
    if (!st.isFile()) {
      return {
        overrides: null,
        error: `Configured runtime affiliate overrides path is not a regular file: ${candidatePath}`
      };
    }
  }

  let raw;
  try {
    raw = readFileSync(candidatePath, "utf8");
  } catch (err) {
    if (!affiliateOverridesExplicit && err?.code === "ENOENT") {
      if (candidatePath !== legacyRootCandidatePath) {
        candidatePath = legacyRootCandidatePath;
        try {
          raw = readFileSync(candidatePath, "utf8");
        } catch (fallbackErr) {
          if (fallbackErr?.code === "ENOENT") {
            return { overrides: null, error: null };
          }
          const errClass =
            typeof fallbackErr?.code === "string"
              ? fallbackErr.code
              : fallbackErr?.name || "ReadError";
          return {
            overrides: null,
            error: `Failed to read runtime affiliate overrides at ${candidatePath} (${errClass})`
          };
        }
      } else {
        return { overrides: null, error: null };
      }
    } else if (affiliateOverridesExplicit && (err?.code === "ENOENT" || err?.code === "ENOTDIR")) {
      return {
        overrides: null,
        error: `Configured runtime affiliate overrides file not found: ${candidatePath}`
      };
    } else {
      const errClass = typeof err?.code === "string" ? err.code : err?.name || "ReadError";
      return {
        overrides: null,
        error: `Failed to read runtime affiliate overrides at ${candidatePath} (${errClass})`
      };
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const errClass = err?.name || "SyntaxError";
    return {
      overrides: null,
      error: `Runtime affiliate overrides ${candidatePath} is malformed JSON (${errClass})`
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      overrides: null,
      error: `Runtime affiliate overrides ${candidatePath} must be a plain JSON object`
    };
  }
  return { overrides: parsed, error: null };
}

export async function runCommunityOpsMaintenance({
  rootDir = projectRoot,
  dataDir = null,
  inputPath = null,
  fetchLiveSnapshot = false,
  liveSnapshotTimeoutMs = 15_000,
  auditAllManifestQrs = false,
  socialOutDir = null,
  qrDir = join(rootDir, "apps/web/public/community"),
  communityConfigPath = null,
  affiliateOverrides = null,
  affiliateOverridesPath = null,
  siteOrigin = process.env.SITE_ORIGIN || "https://vpsld.com",
  qrWarnAgeDays = 5.5,
  qrMaxAgeDays = 7.0,
  maxSnapshotAgeMs = DEFAULT_MAX_SNAPSHOT_AGE_MS,
  allowStaleSnapshot = false,
  pushTgDigest = false,
  forcePublicDigest = false,
  botToken = process.env.TG_BOT_TOKEN || "",
  channelId = process.env.TG_CHANNEL_ID || "",
  groupId = process.env.TG_GROUP_ID || "",
  adminChatId = process.env.TG_ADMIN_CHAT_ID || "",
  jsonOnly = false,
  nowMs = Date.now(),
  env = process.env,
  stateDir = null,
  decodeQr = null,
  fetchImpl = globalThis.fetch
} = {}) {
  const configuredDataDir =
    typeof dataDir === "string" && dataDir.trim()
      ? dataDir.trim()
      : typeof env?.MONITOR_DATA_DIR === "string" && env.MONITOR_DATA_DIR.trim()
        ? env.MONITOR_DATA_DIR.trim()
        : null;
  const resolvedOpsDataDir = configuredDataDir
    ? resolve(rootDir, configuredDataDir)
    : join(resolve(rootDir), "data");
  const isSubsetMode = Boolean(String(env?.MONITOR_ONLY || "").trim());
  inputPath = inputPath ? resolve(inputPath) : join(resolvedOpsDataDir, "products.json");
  socialOutDir = socialOutDir ? resolve(socialOutDir) : join(resolvedOpsDataDir, "social");
  communityConfigPath = communityConfigPath
    ? resolve(communityConfigPath)
    : join(resolvedOpsDataDir, "community/config.json");

  if (pushTgDigest && isSubsetMode) {
    return {
      ok: false,
      date: null,
      snapshotGeneratedAt: null,
      snapshotAgeMs: null,
      activeAffiliates: 0,
      wechatQrCount: 0,
      expectedQrCount: 0,
      wechatQrs: [],
      xPostZhWeight: null,
      xPostEnWeight: null,
      socialFiles: null,
      telegramResult: null,
      broadcastSkippedReason: "subset_mode",
      warnings: [],
      errors: [
        "Refusing to push Telegram daily digest while MONITOR_ONLY subset mode is configured"
      ]
    };
  }

  const warnings = [];
  const errors = [];

  // 1. Audit effective active affiliate redirects (merging bundled catalog + runtime overrides)
  const { overrides: effectiveAffiliateOverrides, error: overridesError } =
    loadRuntimeAffiliateOverridesForOps({
      rootDir,
      dataDir: resolvedOpsDataDir,
      affiliateOverrides,
      affiliateOverridesPath,
      env
    });
  let affiliateOverridesValid = !overridesError;
  if (overridesError) {
    errors.push(overridesError);
  }

  let activeAffiliates = 0;
  const auditedProviderIds = new Set([
    ...Object.keys(AFFILIATE_PROFILES || {}),
    ...Object.keys(effectiveAffiliateOverrides || {})
  ]);
  for (const providerId of auditedProviderIds) {
    const rawOverride = effectiveAffiliateOverrides?.[providerId];
    if (
      rawOverride !== undefined &&
      (!rawOverride || typeof rawOverride !== "object" || Array.isArray(rawOverride))
    ) {
      affiliateOverridesValid = false;
      errors.push(`Invalid runtime affiliate override entry for ${providerId}`);
      continue;
    }
    if (rawOverride) {
      const badField = ["affId", "affParam", "affUrl", "promoCode", "promoLabel", "updatedAt"].find(
        (field) =>
          Object.hasOwn(rawOverride, field) &&
          rawOverride[field] !== undefined &&
          typeof rawOverride[field] !== "string"
      );
      if (badField) {
        affiliateOverridesValid = false;
        errors.push(`Invalid runtime affiliate override field ${providerId}.${badField}`);
        continue;
      }
    }
    const prov = providers.find((p) => p.id === providerId);
    const meta = getAffiliateMeta(providerId, effectiveAffiliateOverrides);
    const rawOverrideAffUrl =
      typeof rawOverride?.affUrl === "string" ? rawOverride.affUrl.trim() : "";
    const rawOverrideAffId =
      typeof rawOverride?.affId === "string" ? rawOverride.affId.trim() : "";
    const rawOverrideAffParam =
      typeof rawOverride?.affParam === "string" ? rawOverride.affParam.trim() : "";

    if (!prov) {
      if (meta.hasAff || rawOverrideAffUrl || rawOverrideAffId) {
        affiliateOverridesValid = false;
        errors.push(`Unknown provider in affiliate config: ${providerId}`);
      }
      continue;
    }
    if (rawOverrideAffId && !/^[a-zA-Z0-9][a-zA-Z0-9._=-]{0,63}$/.test(rawOverrideAffId)) {
      affiliateOverridesValid = false;
      errors.push(`Invalid runtime affiliate ID format for ${providerId}`);
    }
    if (rawOverrideAffParam && !/^[a-z0-9_.-]{1,32}$/i.test(rawOverrideAffParam)) {
      affiliateOverridesValid = false;
      errors.push(`Invalid runtime affiliate param format for ${providerId}`);
    }
    if (meta.affId && !/^[a-zA-Z0-9][a-zA-Z0-9._=-]{0,63}$/.test(meta.affId)) {
      errors.push(`Invalid effective affiliate ID format for ${providerId}`);
    }
    if (meta.affParam && !/^[a-z0-9_.-]{1,32}$/i.test(meta.affParam)) {
      errors.push(`Invalid effective affiliate param format for ${providerId}`);
    }
    if (rawOverrideAffUrl && !isTrustedProviderUrl(rawOverrideAffUrl, prov)) {
      errors.push(
        `Untrusted affiliate URL for ${providerId}: ${redactUrlForDiagnostics(rawOverrideAffUrl)}`
      );
    }
    if (!meta.hasAff) continue;
    activeAffiliates += 1;
    if (meta.affUrl && meta.affUrl !== rawOverrideAffUrl && !isTrustedProviderUrl(meta.affUrl, prov)) {
      errors.push(
        `Untrusted affiliate URL for ${providerId}: ${redactUrlForDiagnostics(meta.affUrl)}`
      );
    }
    const redir = resolveSafeGoRedirect(providerId, new URLSearchParams(), {
      overrides: effectiveAffiliateOverrides
    });
    if (!redir.ok || redir.status !== 302) {
      errors.push(`Broken /go/${providerId} redirect (status=${redir.status})`);
    }
  }

  // 2. Audit effective runtime/bundled WeChat QR assets, duplicate detection, and manifest integrity/expiry
  const qrAudit = auditEffectiveCommunityQrs({
    rootDir,
    dataDir: resolvedOpsDataDir,
    qrDir,
    communityConfigPath,
    qrWarnAgeDays,
    qrMaxAgeDays,
    auditAllManifestQrs,
    nowMs,
    decodeQr
  });
  warnings.push(...qrAudit.warnings);
  errors.push(...qrAudit.errors);

  // 3. Load inventory snapshot once and establish a single common snapshot clock across all renderers
  const resolvedInputPath = resolve(inputPath);
  let snapshotSourceLabel = resolvedInputPath;
  let payload;
  if (fetchLiveSnapshot) {
    if (typeof fetchImpl !== "function") {
      throw new Error("Global fetch is unavailable for --fetch-live");
    }
    const baseOrigin = String(siteOrigin || "https://vpsld.com").trim().replace(/\/+$/, "");
    const parsedOrigin = new URL(baseOrigin);
    if (
      (parsedOrigin.protocol !== "https:" && parsedOrigin.protocol !== "http:") ||
      parsedOrigin.username ||
      parsedOrigin.password
    ) {
      throw new Error(`Unsafe siteOrigin for --fetch-live: ${redactUrlForDiagnostics(baseOrigin)}`);
    }
    const liveUrl = `${parsedOrigin.origin}/data/products.json`;
    snapshotSourceLabel = redactUrlForDiagnostics(liveUrl);
    const response = await fetchImpl(liveUrl, {
      headers: { accept: "application/json" },
      signal:
        Number.isFinite(liveSnapshotTimeoutMs) && liveSnapshotTimeoutMs > 0
          ? AbortSignal.timeout(liveSnapshotTimeoutMs)
          : undefined
    });
    if (!response?.ok) {
      throw new Error(
        `Failed to fetch live inventory snapshot from ${snapshotSourceLabel} (HTTP ${response?.status ?? "unknown"})`
      );
    }
    const rawBody =
      typeof response.text === "function"
        ? await response.text()
        : JSON.stringify(await response.json());
    try {
      payload = JSON.parse(rawBody);
    } catch (err) {
      const errClass = err?.name || "SyntaxError";
      throw new Error(
        `Live inventory snapshot from ${snapshotSourceLabel} returned malformed JSON (${errClass})`
      );
    }
  } else {
    try {
      payload = JSON.parse(readFileSync(resolvedInputPath, "utf8"));
    } catch (err) {
      const errClass = typeof err?.code === "string" ? err.code : err?.name || "ReadError";
      throw new Error(`Failed to load inventory snapshot at ${resolvedInputPath} (${errClass})`);
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(
      `Invalid inventory snapshot at ${snapshotSourceLabel}: expected a non-null JSON object`
    );
  }

  let snapshotSchemaValid = true;
  if (!Array.isArray(payload.products) || payload.products.length === 0) {
    snapshotSchemaValid = false;
    errors.push(
      `Inventory snapshot ${snapshotSourceLabel} is missing a non-empty products array`
    );
  }
  const snapshotValidationErrors = validateMonitorPayload(payload);
  if (snapshotValidationErrors.length > 0) {
    snapshotSchemaValid = false;
    errors.push(
      `Inventory snapshot ${snapshotSourceLabel} failed monitor schema validation (${snapshotValidationErrors.length} error(s)): ${snapshotValidationErrors.slice(0, 5).join("; ")}`
    );
  }

  const hasGeneratedAt =
    payload?.generatedAt !== undefined &&
    payload?.generatedAt !== null &&
    String(payload.generatedAt).trim() !== "";
  const hasPublishedAt =
    payload?.publishedAt !== undefined &&
    payload?.publishedAt !== null &&
    String(payload.publishedAt).trim() !== "";
  const generatedAtMs = hasGeneratedAt ? Date.parse(String(payload.generatedAt)) : NaN;
  const publishedAtMs = hasPublishedAt ? Date.parse(String(payload.publishedAt)) : NaN;

  let snapshotTimestampValid = true;
  if (hasGeneratedAt && !Number.isFinite(generatedAtMs)) {
    snapshotTimestampValid = false;
    errors.push(`Inventory snapshot ${snapshotSourceLabel} has an invalid generatedAt timestamp`);
  }
  if (hasPublishedAt && !Number.isFinite(publishedAtMs)) {
    snapshotTimestampValid = false;
    errors.push(`Inventory snapshot ${snapshotSourceLabel} has an invalid publishedAt timestamp`);
  }
  if (Number.isFinite(generatedAtMs) && generatedAtMs > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) {
    snapshotTimestampValid = false;
    const aheadHours = ((generatedAtMs - nowMs) / 3_600_000).toFixed(2);
    errors.push(
      `Inventory snapshot generatedAt is in the future (+${aheadHours}h ahead of clock; > 5m skew limit); refusing snapshot`
    );
  }
  if (Number.isFinite(publishedAtMs) && publishedAtMs > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) {
    snapshotTimestampValid = false;
    const aheadHours = ((publishedAtMs - nowMs) / 3_600_000).toFixed(2);
    errors.push(
      `Inventory snapshot publishedAt is in the future (+${aheadHours}h ahead of clock; > 5m skew limit); refusing snapshot`
    );
  }

  // Compute freshness conservatively using Math.min(generatedAtMs, publishedAtMs) when both exist
  // so advancing publishedAt alone cannot mask a stale generatedAt.
  const snapshotMs =
    Number.isFinite(generatedAtMs) && Number.isFinite(publishedAtMs)
      ? Math.min(generatedAtMs, publishedAtMs)
      : Number.isFinite(generatedAtMs)
        ? generatedAtMs
        : publishedAtMs;
  const snapshotAgeMs = Number.isFinite(snapshotMs) ? nowMs - snapshotMs : Infinity;
  const effectiveMaxAgeMs =
    Number.isFinite(maxSnapshotAgeMs) && maxSnapshotAgeMs > 0
      ? maxSnapshotAgeMs
      : DEFAULT_MAX_SNAPSHOT_AGE_MS;

  if (!Number.isFinite(snapshotMs)) {
    snapshotTimestampValid = false;
    errors.push(`Inventory snapshot ${snapshotSourceLabel} lacks a valid generatedAt/publishedAt timestamp`);
  } else if (snapshotAgeMs < -MAX_FUTURE_CLOCK_SKEW_MS) {
    snapshotTimestampValid = false;
    const aheadHours = ((-snapshotAgeMs) / 3_600_000).toFixed(2);
    errors.push(
      `Inventory snapshot timestamp is in the future (+${aheadHours}h ahead of clock; > 5m skew limit); refusing snapshot`
    );
  } else if (snapshotAgeMs > effectiveMaxAgeMs) {
    const ageHours = (snapshotAgeMs / 3_600_000).toFixed(1);
    const limitHours = (effectiveMaxAgeMs / 3_600_000).toFixed(1);
    if (pushTgDigest && !allowStaleSnapshot) {
      errors.push(
        `Inventory snapshot is stale (${ageHours}h old > ${limitHours}h limit); refusing public broadcast (pass --allow-stale-snapshot to override)`
      );
    } else {
      warnings.push(`Inventory snapshot is ${ageHours}h old (> ${limitHours}h freshness threshold)`);
    }
  }

  const commonSnapshotNowMs = Number.isFinite(snapshotMs) ? snapshotMs : nowMs;

  // 4. Generate daily social digest from the single frozen payload & common snapshot timestamp; verify X weighted length <= 280
  let social = null;
  let zhWeight = 0;
  let enWeight = 0;
  if (snapshotSchemaValid && snapshotTimestampValid && affiliateOverridesValid) {
    social = await generateSocialDigest({
      payload,
      outDir: socialOutDir,
      siteOrigin,
      pushTg: false,
      affiliateOverrides: effectiveAffiliateOverrides || {},
      nowMs: commonSnapshotNowMs,
      snapshotNowMs: commonSnapshotNowMs,
      fetchImpl
    });

    zhWeight = estimateXWeightedLength(social.digest.xPostZh);
    enWeight = estimateXWeightedLength(social.digest.xPostEn);
    if (zhWeight > 280) {
      errors.push(`xPostZh exceeds X 280 weighted-char limit (${zhWeight})`);
    }
    if (enWeight > 280) {
      errors.push(`xPostEn exceeds X 280 weighted-char limit (${enWeight})`);
    }
  }

  // 5. Gate Telegram broadcast strictly on zero preflight errors, explicit botToken, and a public destination (channelId || groupId)
  let telegramResult = null;
  let broadcastSkippedReason = null;
  if (pushTgDigest) {
    const hasPublicDestination = Boolean(
      String(channelId || "").trim() || String(groupId || "").trim()
    );
    const hasAdminOnly = Boolean(String(adminChatId || "").trim()) && !hasPublicDestination;
    if (isSubsetMode) {
      broadcastSkippedReason = "subset_mode";
      errors.push(
        "Refusing to push Telegram daily digest while MONITOR_ONLY subset mode is configured"
      );
    } else if (!String(botToken || "").trim()) {
      broadcastSkippedReason = "missing_bot_token";
      errors.push("Missing TG_BOT_TOKEN for --push-tg-digest");
    } else if (!hasPublicDestination) {
      broadcastSkippedReason = hasAdminOnly ? "missing_public_destination" : "missing_destination";
      errors.push(
        "Missing public Telegram destination (TG_CHANNEL_ID or TG_GROUP_ID) for --push-tg-digest"
      );
    } else if (errors.length > 0) {
      broadcastSkippedReason = "preflight_errors";
    } else {
      const broadcastLogger = jsonOnly
        ? { log() {}, warn() {}, error: (...args) => console.error(...args) }
        : console;
      const broadcastStateDir = stateDir
        ? resolve(rootDir, stateDir)
        : resolveDaemonStateDir(rootDir, resolvedOpsDataDir, env);
      if (!stateDir) {
        try {
          await mergeLegacyTelegramStateIfNeeded(
            [join(resolvedOpsDataDir, "state"), join(resolve(rootDir), "data", "state")],
            broadcastStateDir
          );
        } catch (migErr) {
          broadcastSkippedReason = "state_migration_error";
          errors.push(
            `Failed to migrate legacy Telegram dedupe state into ${broadcastStateDir}: ${migErr?.message || migErr}`
          );
        }
      }
      if (!broadcastSkippedReason) {
        telegramResult = forcePublicDigest
          ? await forceSendPublicTelegramDigest(payload, {
              stateDir: broadcastStateDir,
              botToken,
              channelId,
              groupId,
              siteOrigin,
              nowMs: commonSnapshotNowMs,
              affiliateOverrides: effectiveAffiliateOverrides,
              logger: broadcastLogger,
              fetchImpl
            })
          : await broadcastSnapshotEvents(payload, {
              stateDir: broadcastStateDir,
              botToken,
              channelId,
              groupId,
              adminChatId,
              publicDailyDigest: true,
              digestOnly: true,
              forcePublicDigest: false,
              siteOrigin,
              nowMs: commonSnapshotNowMs,
              affiliateOverrides: effectiveAffiliateOverrides,
              logger: broadcastLogger,
              fetchImpl
            });
      }
    }
  }

  return {
    ok: errors.length === 0,
    date: social?.digest?.date ?? null,
    snapshotGeneratedAt: Number.isFinite(snapshotMs) ? new Date(snapshotMs).toISOString() : null,
    snapshotAgeMs: Number.isFinite(snapshotAgeMs) ? snapshotAgeMs : null,
    activeAffiliates,
    wechatQrCount: qrAudit.wechatQrs.filter((q) => q.ok).length,
    expectedQrCount: qrAudit.expectedQrCount,
    wechatQrs: qrAudit.wechatQrs,
    xPostZhWeight: zhWeight,
    xPostEnWeight: enWeight,
    socialFiles: social
      ? {
          pngPath: social.pngPath,
          jsonPath: social.jsonPath,
          mdPath: social.mdPath
        }
      : null,
    telegramResult,
    broadcastSkippedReason,
    warnings,
    errors
  };
}

const COMMUNITY_OPS_VALUE_FLAGS = new Set([
  "--max-snapshot-age-hours",
  "--affiliate-overrides",
  "--root-dir",
  "--input",
  "--out-dir",
  "--qr-dir",
  "--community-config",
  "--site-origin"
]);

const COMMUNITY_OPS_USAGE = [
  "Usage: node scripts/community-ops-maintain.mjs [options]",
  "",
  "Run community ops preflight audit (affiliate redirects, WeChat QR integrity/expiry,",
  "snapshot schema/freshness), generate daily social digest, and optionally broadcast",
  "the public Telegram daily digest.",
  "",
  "Options:",
  "  --fetch-live                    Validate live <site-origin>/data/products.json in memory (keeps local products.json untouched; still writes social digest to --out-dir)",
  "  --audit-all-qrs                 Audit all fixed WeChat QR group slots (1..9) in wechat-qr-meta.json alongside active runtime slots",
  "  --push-tg-digest                Send public Telegram daily digest after clean preflight",
  "  --force-public                  Force public Telegram digest even if already sent today",
  "  --allow-stale-snapshot          Allow broadcasting even when snapshot exceeds freshness limit",
  "  --max-snapshot-age-hours <num>  Max snapshot age in hours (positive number, default: 6)",
  "  --affiliate-overrides <path>    Runtime affiliate overrides JSON path",
  "  --root-dir <dir>                Project root directory (default: repository root)",
  "  --input <path>                  Inventory snapshot JSON path (default: <root>/data/products.json)",
  "  --out-dir <dir>                 Social digest output directory (default: <root>/data/social)",
  "  --qr-dir <dir>                  Bundled WeChat QR directory (default: <root>/apps/web/public/community)",
  "  --community-config <path>       Community config JSON path (default: <root>/data/community/config.json)",
  '  --site-origin <url>             Public site origin (default: SITE_ORIGIN or "https://vpsld.com")',
  "  --json                          Print full JSON report to stdout",
  "  -h, --help                      Show this help message and exit"
].join("\n");

export function parseCommunityOpsCliArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    fetchLiveSnapshot: false,
    auditAllManifestQrs: false,
    pushTgDigest: false,
    forcePublicDigest: false,
    allowStaleSnapshot: false,
    jsonOnly: false,
    help: false
  };
  if (typeof env?.SITE_ORIGIN === "string" && env.SITE_ORIGIN.trim()) {
    opts.siteOrigin = env.SITE_ORIGIN.trim();
  }
  if (typeof env?.AFFILIATE_OVERRIDES_PATH === "string" && env.AFFILIATE_OVERRIDES_PATH.trim()) {
    opts.affiliateOverridesPath = resolve(env.AFFILIATE_OVERRIDES_PATH.trim());
  }

  const assignFlagValue = (flag, value) => {
    if (flag === "--max-snapshot-age-hours") {
      const raw = value.trim();
      if (!/^\d+(?:\.\d+)?$/.test(raw)) {
        throw new Error(
          `Invalid value for --max-snapshot-age-hours: "${value}" (expected a positive number)`
        );
      }
      const hours = Number(raw);
      const ageMs = hours * 3_600_000;
      if (!Number.isFinite(hours) || hours <= 0 || !Number.isFinite(ageMs) || ageMs <= 0) {
        throw new Error(
          `Invalid value for --max-snapshot-age-hours: "${value}" (expected a positive number)`
        );
      }
      opts.maxSnapshotAgeMs = ageMs;
    } else if (flag === "--affiliate-overrides") {
      opts.affiliateOverridesPath = resolve(value);
    } else if (flag === "--root-dir") {
      opts.rootDir = resolve(value);
    } else if (flag === "--input") {
      opts.inputPath = resolve(value);
    } else if (flag === "--out-dir") {
      opts.socialOutDir = resolve(value);
    } else if (flag === "--qr-dir") {
      opts.qrDir = resolve(value);
    } else if (flag === "--community-config") {
      opts.communityConfigPath = resolve(value);
    } else if (flag === "--site-origin") {
      opts.siteOrigin = value.trim();
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--fetch-live") {
      opts.fetchLiveSnapshot = true;
      continue;
    }
    if (arg === "--audit-all-qrs") {
      opts.auditAllManifestQrs = true;
      continue;
    }
    if (arg === "--push-tg-digest") {
      opts.pushTgDigest = true;
      continue;
    }
    if (arg === "--force-public") {
      opts.forcePublicDigest = true;
      continue;
    }
    if (arg === "--allow-stale-snapshot") {
      opts.allowStaleSnapshot = true;
      continue;
    }
    if (arg === "--json") {
      opts.jsonOnly = true;
      continue;
    }

    if (arg.startsWith("--") && arg.includes("=")) {
      const eqIdx = arg.indexOf("=");
      const flag = arg.slice(0, eqIdx);
      const rawVal = arg.slice(eqIdx + 1);
      if (!COMMUNITY_OPS_VALUE_FLAGS.has(flag)) {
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

    if (COMMUNITY_OPS_VALUE_FLAGS.has(arg)) {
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
    const cli = parseCommunityOpsCliArgs(process.argv.slice(2), process.env);
    if (cli.help) {
      console.log(COMMUNITY_OPS_USAGE);
    } else {
      const report = await runCommunityOpsMaintenance(cli);
      if (cli.jsonOnly) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `[community-ops] ok=${report.ok} date=${report.date} activeAffiliates=${report.activeAffiliates} wechatQrs=${report.wechatQrCount}/${report.expectedQrCount} xWeight=(zh:${report.xPostZhWeight}, en:${report.xPostEnWeight}) warnings=${report.warnings.length} errors=${report.errors.length}`
        );
        for (const w of report.warnings) console.warn(`  [warn] ${w}`);
        for (const e of report.errors) console.error(`  [error] ${e}`);
      }
      if (!report.ok) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`[community-ops] Fatal error: ${err?.message || err}`);
    process.exitCode = 1;
  }
}
