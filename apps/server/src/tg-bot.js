import { open, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import {
  DEFAULT_COMMUNITY_CONFIG,
  DICT_VERSION,
  LatestPointerSchema,
  buildGoUrl,
  classifyProduct,
  comparePrices,
  decodeEvidenceLevel,
  decodeRiskTags,
  describePricing,
  escapeHtml,
  evaluatePlanTags,
  formatEventDelta,
  formatPriceLabel,
  getAffiliateMeta,
  hasSharedIpEvidence,
  hasStableWatchId,
  isExcludedNonVpsRecord,
  isTrustedProviderUrl,
  macroRegionsFor,
  matchesRegion,
  normalizeSearch,
  parseNumericSpecs,
  plain,
  productRegions,
  productSearchText,
  productSpecs,
  providerBaseWeight,
  providers,
  resolveProvider
} from "@resnode-radar/contracts";
import { inChatOrder, parseWatchCommand, replyToWatchCommand } from "./tg-watch-commands.js";

const VALID_PRODUCT_STATUSES = new Set(["available", "unavailable", "unknown", "blocked", "error"]);

const DEFAULT_CACHE_TTL_MS = 15_000;
const MAX_BOT_QUERY_ECHO_LEN = 80;
const MAX_TG_VISIBLE_CHARS = 3_900;
const inventoryCache = new Map();
const inFlightLoads = new Map();

const REGION_ALIASES = new Map([
  ["us", { code: "US", label: "美国" }],
  ["usa", { code: "US", label: "美国" }],
  ["美国", { code: "US", label: "美国" }],
  ["hk", { code: "HK", label: "香港" }],
  ["cnhk", { code: "HK", label: "香港" }],
  ["香港", { code: "HK", label: "香港" }],
  ["jp", { code: "JP", label: "日本" }],
  ["日本", { code: "JP", label: "日本" }],
  ["tw", { code: "TW", label: "台湾" }],
  ["cntw", { code: "TW", label: "台湾" }],
  ["台湾", { code: "TW", label: "台湾" }],
  ["sg", { code: "SG", label: "新加坡" }],
  ["新加坡", { code: "SG", label: "新加坡" }],
  ["uk", { code: "GB", label: "英国" }],
  ["gb", { code: "GB", label: "英国" }],
  ["英国", { code: "GB", label: "英国" }],
  ["de", { code: "DE", label: "德国" }],
  ["德国", { code: "DE", label: "德国" }],
  ["kr", { code: "KR", label: "韩国" }],
  ["韩国", { code: "KR", label: "韩国" }],
  ["eu", { code: "EU", label: "欧洲" }],
  ["欧洲", { code: "EU", label: "欧洲" }],
  ["apac", { code: "APAC", label: "亚太" }],
  ["亚太", { code: "APAC", label: "亚太" }]
]);

const SUBMISSION_TYPE_LABELS = {
  inclusion: "免费收录申请",
  affiliate: "Affiliate 对接",
  sponsor: "置顶赞助合作",
  review: "深度测评邀约"
};

export function clearTelegramInventoryCache() {
  inventoryCache.clear();
  inFlightLoads.clear();
}

function beijingDayBucket(nowMs) {
  return new Date(nowMs + 8 * 3_600_000).toISOString().slice(0, 10);
}

async function resolveContainedSnapshotPath(latestJsonPath, pointer, dataRoot = "") {
  if (!pointer || pointer.mode !== "v2") return null;
  const relSnapPath = String(pointer.snapshotPath || "").trim();
  if (!relSnapPath || isAbsolute(relSnapPath) || relSnapPath.includes("..") || relSnapPath.includes("\\")) {
    throw new Error(`Invalid snapshotPath in pointer: ${relSnapPath}`);
  }
  const stripped = relSnapPath.replace(/^data\//, "");
  const latestDir = dirname(resolve(latestJsonPath));
  const candidateRoots = [];
  if (dataRoot) candidateRoots.push(resolve(dataRoot));
  candidateRoots.push(resolve(latestDir, ".."));
  candidateRoots.push(latestDir);

  for (const root of [...new Set(candidateRoots)]) {
    let realRoot;
    try {
      realRoot = await realpath(root);
    } catch {
      continue;
    }
    const allowedSnapshotsDir = resolve(realRoot, "snapshots");
    const candidate = resolve(realRoot, stripped);
    if (!candidate.startsWith(`${allowedSnapshotsDir}${sep}`)) {
      continue;
    }
    let realCandidate;
    try {
      realCandidate = await realpath(candidate);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    let realAllowedSnapshotsDir;
    try {
      realAllowedSnapshotsDir = await realpath(allowedSnapshotsDir);
    } catch {
      continue;
    }
    if (!realCandidate.startsWith(`${realAllowedSnapshotsDir}${sep}`)) {
      throw new Error("Snapshot path escapes allowed snapshots directory");
    }
    return realCandidate;
  }
  return null;
}

function stockEvidenceTime(record) {
  if (!record.verification) return record.fetchedAt;
  return record.verification.state === "verified" ? record.verification.verifiedAt : null;
}

function normalizeBotProductLightweight(raw, index, exchangeRates, nowMs) {
  if (Array.isArray(raw?.riskTags) && !hasSharedIpEvidence(raw)) {
    raw = { ...raw, riskTags: raw.riskTags.filter((tag) => tag?.value !== "nat-shared") };
  }
  const providerObj = resolveProvider(raw);
  const providerId =
    providerObj?.id || raw?.providerId || normalizeSearch(plain(raw?.provider)) || "unknown";
  const providerName = providerObj?.name || plain(raw?.provider) || "未知商家";
  const pricingInfo = describePricing(raw, exchangeRates, nowMs);
  const classify = classifyProduct(raw);
  const regions = productRegions(raw);
  const macroRegions = macroRegionsFor(raw);
  const specs = productSpecs(raw);
  let search = productSearchText(raw, specs);

  const quote = pricingInfo?.quote;
  const cny = pricingInfo?.cnyMonthly;
  const months = quote?.months || 0;
  if (
    !classify?.isNat &&
    pricingInfo?.fxValid === true &&
    Number.isFinite(cny) &&
    cny > 0 &&
    !quote?.baseOnly &&
    Number.isFinite(months) &&
    months > 0
  ) {
    const numSpecs = parseNumericSpecs(raw, specs);
    const planTagInfo = evaluatePlanTags({
      ...raw,
      diagnostic: Boolean(raw?.diagnostic) || ["blocked", "error"].includes(raw?.status),
      _providerId: providerId,
      _classify: classify,
      _pricing: pricingInfo,
      _numSpecs: numSpecs,
      _regions: regions,
      _macroRegions: macroRegions
    });
    if (planTagInfo.tags.length > 0) {
      const tagBlob = normalizeSearch(
        planTagInfo.tags
          .flatMap((t) => [t.shortLabel, t.label, ...(t.searchAliases || [])])
          .join(" ")
      );
      if (tagBlob) search = `${search} ${tagBlob}`;
    }
  }

  const evidenceVal = raw?.evidenceLevel?.value || "unverified";
  const isExactStock =
    evidenceVal === "stock-count" && Number.isInteger(raw?.stockCount) && raw.stockCount > 0;
  const specSummary = [
    plain(raw?.hardware) ||
      [plain(raw?.cpu), plain(raw?.memory), plain(raw?.disk)].filter(Boolean).join(" / "),
    plain(raw?.bandwidth) || plain(raw?.traffic)
  ]
    .filter(Boolean)
    .join(" · ");

  return {
    id: raw.id,
    status: raw.status,
    _stockAt: stockEvidenceTime(raw),
    _watchable: hasStableWatchId(raw),
    diagnostic: Boolean(raw.diagnostic),
    stockCount: raw.stockCount ?? null,
    category: raw.category || "",
    orderUrl: raw.orderUrl || null,
    productUrl: raw.productUrl || null,
    sourceUrl: raw.sourceUrl || null,
    name: raw.name || "",
    region: raw.region || "",
    specSummary,
    price: raw.price || "",
    priceValue: raw.priceValue ?? null,
    currency: raw.currency || null,
    evidenceLabel: plain(raw.evidenceLevel?.label) || "",
    _idx: index,
    _providerId: providerId,
    _providerName: providerName,
    _isExactStock: isExactStock,
    _isResidential: Boolean(classify?.isResidential),
    _pricing: {
      cnyMonthly: pricingInfo.cnyMonthly ?? null,
      displayLabel: pricingInfo.displayLabel || "",
      cnyLabel: pricingInfo.cnyLabel || ""
    },
    _regions: regions,
    _macroRegions: macroRegions,
    _search: search
  };
}

function decodeCompactRecordLightweight(c, sources, generatedAt, dictVersion) {
  if (!c || typeof c !== "object" || Array.isArray(c)) {
    throw new Error("Malformed compact product record");
  }
  if (typeof c.id !== "string" || !c.id) {
    throw new Error("Compact product missing valid id");
  }
  if (typeof c.sourceId !== "string" || !Object.hasOwn(sources, c.sourceId)) {
    throw new Error(`Product ${c.id} references missing source ${String(c.sourceId)}`);
  }
  if (!VALID_PRODUCT_STATUSES.has(c.status)) {
    throw new Error(`Product ${c.id} has invalid status ${String(c.status)}`);
  }
  const evidenceLevel = decodeEvidenceLevel(c.ev, c.stockCount ?? null, dictVersion);
  const riskTags = decodeRiskTags(c.rk, dictVersion);
  const src = sources[c.sourceId];
  const sourceUrl = c.sourceUrl ?? src.defaultSourceUrl;
  const rawReconstructed =
    c.features !== undefined || c.rawFlags !== undefined
      ? {
          ...(c.features !== undefined ? { features: c.features } : {}),
          ...(c.rawFlags || {})
        }
      : undefined;

  return {
    id: c.id,
    sourceId: c.sourceId,
    savedKey: c.savedKey,
    provider: c.provider ?? src.provider,
    ...(c.providerId !== undefined
      ? { providerId: c.providerId }
      : src.providerId !== null && src.providerId !== undefined
        ? { providerId: src.providerId }
        : {}),
    category: c.category,
    adapter: c.adapter ?? src.adapter,
    sourceUrl,
    fetchedAt: c.fetchedAt ?? generatedAt,
    verification: c.verification,
    ...(c.observedAt !== undefined ? { observedAt: c.observedAt } : {}),
    status: c.status,
    statusLabel: c.statusLabel,
    ...(c.stockCount !== undefined ? { stockCount: c.stockCount } : {}),
    ...(c.price !== undefined ? { price: c.price } : {}),
    ...(c.priceValue !== undefined ? { priceValue: c.priceValue } : {}),
    ...(c.currency !== undefined ? { currency: c.currency } : {}),
    ...(c.name !== undefined ? { name: c.name } : {}),
    ...(c.region !== undefined ? { region: c.region } : {}),
    ...(c.regions !== undefined ? { regions: c.regions } : {}),
    ...(c.route !== undefined ? { route: c.route } : {}),
    ...(c.carrier !== undefined ? { carrier: c.carrier } : {}),
    ...(c.ipType !== undefined ? { ipType: c.ipType } : {}),
    ...(c.hardware !== undefined ? { hardware: c.hardware } : {}),
    ...(c.bandwidth !== undefined ? { bandwidth: c.bandwidth } : {}),
    ...(c.orderUrl !== undefined ? { orderUrl: c.orderUrl } : {}),
    ...(c.productUrl !== undefined ? { productUrl: c.productUrl } : {}),
    evidence: c.evidence,
    ...(c.note !== undefined ? { note: c.note } : {}),
    ...(c.error !== undefined ? { error: c.error } : {}),
    ...(c.diagnostic ? { diagnostic: true } : {}),
    ...(c.httpStatus !== undefined ? { httpStatus: c.httpStatus } : {}),
    evidenceLevel,
    riskTags,
    ...(rawReconstructed !== undefined ? { raw: rawReconstructed } : {})
  };
}

// Full details only for plans on sale. Everything else keeps the few fields that event lists and
// `/watch` need, because this service runs in a small heap.
function inventoryEntry(record, index, { exchangeRates, nowMs, eventProductIds }) {
  if (isExcludedNonVpsRecord(record)) return null;
  if (!record.diagnostic && record.status === "available") {
    return normalizeBotProductLightweight(record, index, exchangeRates, nowMs);
  }
  if (record.diagnostic && !eventProductIds.has(record.id)) return null;
  return {
    id: record.id,
    status: record.status,
    _stockAt: stockEvidenceTime(record),
    _watchable: hasStableWatchId(record),
    diagnostic: Boolean(record.diagnostic),
    name: record.name || "",
    region: record.region || "",
    _providerId: resolveProvider(record)?.id || record.providerId || "",
    _providerName: record.provider || "",
    _search: normalizeSearch(`${plain(record.name)} ${plain(record.region)} ${plain(record.route)}`)
  };
}

function normalizeInventoryDocument(doc, nowMs, { expectedMode = "any" } = {}) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("Inventory document unavailable");
  }
  const hasSchemaVersion = doc.schemaVersion !== undefined && doc.schemaVersion !== null;
  if (expectedMode === "v2") {
    if (doc.schemaVersion !== 2) {
      throw new Error(`Unsupported CompactSnapshot schemaVersion: ${String(doc.schemaVersion)}`);
    }
  } else if (expectedMode === "v1") {
    if (hasSchemaVersion && doc.schemaVersion !== 1) {
      throw new Error(`Unexpected schemaVersion in v1 inventory: ${String(doc.schemaVersion)}`);
    }
  } else if (hasSchemaVersion && doc.schemaVersion !== 1 && doc.schemaVersion !== 2) {
    throw new Error(`Unsupported inventory schemaVersion: ${String(doc.schemaVersion)}`);
  }

  const isCompactV2 = doc.schemaVersion === 2;
  if (isCompactV2) {
    if (doc.dictVersion !== DICT_VERSION) {
      throw new Error(`Unsupported CompactSnapshot dictVersion: ${doc.dictVersion}`);
    }
    if (!doc.sources || typeof doc.sources !== "object" || Array.isArray(doc.sources)) {
      throw new Error("CompactSnapshot missing sources map");
    }
  }
  if (!Array.isArray(doc.products) || doc.products.length === 0) {
    throw new Error("Inventory document is missing a non-empty products array");
  }

  const exchangeRates = doc.exchangeRates || null;
  const rawEvents = Array.isArray(doc.events) ? doc.events : [];
  const eventProductIds = new Set();
  for (const ev of rawEvents) {
    if (ev && typeof ev.productId === "string" && ev.productId) {
      eventProductIds.add(ev.productId);
    }
  }

  const rawProducts = doc.products;
  const products = [];
  let validV1RecordCount = 0;
  for (let index = 0; index < rawProducts.length; index += 1) {
    const item = rawProducts[index];
    if (isCompactV2) {
      // Validate structural integrity of every compact row while avoiding full Zod deep-cloning
      const decoded = decodeCompactRecordLightweight(
        item,
        doc.sources,
        doc.generatedAt,
        doc.dictVersion
      );
      const entry = inventoryEntry(decoded, index, { exchangeRates, nowMs, eventProductIds });
      if (entry) products.push(entry);
    } else {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      if (typeof item.id !== "string" || !item.id || !VALID_PRODUCT_STATUSES.has(item.status)) {
        continue;
      }
      validV1RecordCount += 1;
      const entry = inventoryEntry(item, index, { exchangeRates, nowMs, eventProductIds });
      if (entry) products.push(entry);
    }
  }
  if (!isCompactV2 && validV1RecordCount === 0) {
    throw new Error("Inventory document contains no valid product records");
  }

  return {
    products,
    events: rawEvents,
    generatedAt: doc.generatedAt || doc.publishedAt || null
  };
}

const STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_SINGLE_SLICE_BYTES = 4 * 1024 * 1024;

/**
 * Sequential 64 KiB windowed byte reader over an open FileHandle.
 * Eliminates 12-16 MiB whole-file Buffer allocations during v1/v2 inventory reloads
 * so external memory never accumulates across rapid snapshot replacements.
 */
class FileByteReader {
  constructor(fh, fileSize) {
    this.fh = fh;
    this.fileSize = fileSize;
    this.buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    this.bufStart = 0;
    this.bufLen = 0;
    this.pos = 0;
  }

  seek(offset) {
    this.pos = offset;
  }

  async #fillAt(offset) {
    if (offset >= this.fileSize) {
      this.bufStart = offset;
      this.bufLen = 0;
      return false;
    }
    const toRead = Math.min(STREAM_CHUNK_BYTES, this.fileSize - offset);
    const { bytesRead } = await this.fh.read(this.buf, 0, toRead, offset);
    this.bufStart = offset;
    this.bufLen = bytesRead;
    return bytesRead > 0;
  }

  async peek() {
    if (this.pos >= this.fileSize) return -1;
    if (this.pos < this.bufStart || this.pos >= this.bufStart + this.bufLen) {
      const ok = await this.#fillAt(this.pos);
      if (!ok) return -1;
    }
    return this.buf[this.pos - this.bufStart];
  }

  async next() {
    const b = await this.peek();
    if (b !== -1) this.pos += 1;
    return b;
  }

  async skipWs() {
    while (this.pos < this.fileSize) {
      if (this.pos < this.bufStart || this.pos >= this.bufStart + this.bufLen) {
        const ok = await this.#fillAt(this.pos);
        if (!ok) break;
      }
      const localEnd = this.bufLen;
      let local = this.pos - this.bufStart;
      while (local < localEnd) {
        const ch = this.buf[local];
        if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) local += 1;
        else {
          this.pos = this.bufStart + local;
          return this.pos;
        }
      }
      this.pos = this.bufStart + local;
    }
    return this.pos;
  }

  async scanStringEnd() {
    const start = this.pos;
    const first = await this.next();
    if (first !== 0x22) {
      throw new SyntaxError(`Expected JSON string at offset ${start}`);
    }
    while (this.pos < this.fileSize) {
      if (this.pos < this.bufStart || this.pos >= this.bufStart + this.bufLen) {
        const ok = await this.#fillAt(this.pos);
        if (!ok) break;
      }
      let local = this.pos - this.bufStart;
      const localEnd = this.bufLen;
      while (local < localEnd) {
        const ch = this.buf[local];
        if (ch === 0x5c) {
          this.pos = this.bufStart + local + 1;
          const escaped = await this.next();
          if (escaped === -1) throw new SyntaxError("Unterminated JSON string escape");
          // Refresh local pointer in case #fillAt ran
          if (this.pos >= this.bufStart && this.pos < this.bufStart + this.bufLen) {
            local = this.pos - this.bufStart;
            continue;
          }
          break;
        }
        if (ch === 0x22) {
          this.pos = this.bufStart + local + 1;
          return this.pos;
        }
        if (ch < 0x20) {
          throw new SyntaxError(`Invalid control character in JSON string at offset ${this.bufStart + local}`);
        }
        local += 1;
      }
      if (local >= localEnd) {
        this.pos = this.bufStart + localEnd;
      }
    }
    throw new SyntaxError("Unterminated JSON string");
  }

  async scanValueEnd() {
    await this.skipWs();
    const start = this.pos;
    const ch = await this.peek();
    if (ch === -1) throw new SyntaxError("Unexpected end of JSON input");
    if (ch === 0x22) return this.scanStringEnd();
    if (ch === 0x7b || ch === 0x5b) {
      let depth = 0;
      while (this.pos < this.fileSize) {
        if (this.pos < this.bufStart || this.pos >= this.bufStart + this.bufLen) {
          const ok = await this.#fillAt(this.pos);
          if (!ok) break;
        }
        let local = this.pos - this.bufStart;
        const localEnd = this.bufLen;
        while (local < localEnd) {
          const c = this.buf[local];
          if (c === 0x22) {
            this.pos = this.bufStart + local;
            await this.scanStringEnd();
            if (this.pos >= this.bufStart && this.pos < this.bufStart + this.bufLen) {
              local = this.pos - this.bufStart;
              continue;
            }
            break;
          }
          if (c === 0x7b || c === 0x5b) {
            depth += 1;
          } else if (c === 0x7d || c === 0x5d) {
            depth -= 1;
            if (depth === 0) {
              this.pos = this.bufStart + local + 1;
              return this.pos;
            }
          }
          local += 1;
        }
        if (local >= localEnd) {
          this.pos = this.bufStart + localEnd;
        }
      }
      throw new SyntaxError("Unterminated JSON container");
    }
    while (this.pos < this.fileSize) {
      const c = await this.peek();
      if (
        c === -1 ||
        c === 0x2c ||
        c === 0x7d ||
        c === 0x5d ||
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d
      ) {
        break;
      }
      this.pos += 1;
    }
    if (this.pos === start) throw new SyntaxError(`Unexpected token in JSON at offset ${start}`);
    return this.pos;
  }

  async readSliceUtf8(startOffset, endOffset) {
    const len = endOffset - startOffset;
    if (len < 0) throw new SyntaxError("Invalid JSON slice range");
    if (len === 0) return "";
    if (len > MAX_SINGLE_SLICE_BYTES) {
      throw new Error(`JSON metadata/element slice exceeds ${MAX_SINGLE_SLICE_BYTES} bytes`);
    }
    if (startOffset >= this.bufStart && endOffset <= this.bufStart + this.bufLen) {
      return this.buf.toString("utf8", startOffset - this.bufStart, endOffset - this.bufStart);
    }
    const out = Buffer.allocUnsafe(len);
    let readTotal = 0;
    while (readTotal < len) {
      const { bytesRead } = await this.fh.read(out, readTotal, len - readTotal, startOffset + readTotal);
      if (bytesRead <= 0) throw new SyntaxError("Unexpected EOF while reading JSON slice");
      readTotal += bytesRead;
    }
    return out.toString("utf8", 0, len);
  }
}

/**
 * Low-memory two-pass 64 KiB streaming JSON parser for top-level inventory files.
 * Never loads the full 12-16 MiB file into memory; parses metadata fields first,
 * then streams the `"products"` array one element (~1-3 KiB) at a time via `JSON.parse`.
 */
async function parseAndNormalizeInventoryFile(
  filePath,
  nowMs,
  { expectedMode = "any", expectedSnapshotId = "" } = {}
) {
  const fh = await open(filePath, "r");
  try {
    const openedStat = await fh.stat();
    const fileSize = openedStat.size;
    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      throw new SyntaxError("Empty inventory JSON file");
    }
    const reader = new FileByteReader(fh, fileSize);
    // Strip optional UTF-8 BOM
    if (fileSize >= 3) {
      const b0 = await reader.peek();
      if (b0 === 0xef) {
        const bom = await reader.readSliceUtf8(0, 3);
        if (bom === "\uFEFF") reader.seek(3);
      }
    }
    await reader.skipWs();
    const firstByte = await reader.peek();
    if (firstByte !== 0x7b) {
      const text = await reader.readSliceUtf8(reader.pos, fileSize);
      const parsed = JSON.parse(text);
      return {
        data: normalizeInventoryDocument(parsed, nowMs, { expectedMode }),
        stat: openedStat
      };
    }
    reader.pos += 1;
    await reader.skipWs();

    const headerFields = Object.create(null);
    let productsRange = null;

    if ((await reader.peek()) !== 0x7d) {
      while (true) {
        await reader.skipWs();
        const keyStart = reader.pos;
        const keyEnd = await reader.scanStringEnd();
        const key = JSON.parse(await reader.readSliceUtf8(keyStart, keyEnd));
        await reader.skipWs();
        if ((await reader.next()) !== 0x3a) {
          throw new SyntaxError(`Expected ':' after key at offset ${reader.pos}`);
        }
        await reader.skipWs();
        const valStart = reader.pos;
        const valEnd = await reader.scanValueEnd();
        if (key === "products") {
          productsRange = { start: valStart, end: valEnd };
        } else if (
          key === "schemaVersion" ||
          key === "dictVersion" ||
          key === "snapshotId" ||
          key === "generatedAt" ||
          key === "publishedAt" ||
          key === "exchangeRates" ||
          key === "events" ||
          key === "sources"
        ) {
          headerFields[key] = JSON.parse(await reader.readSliceUtf8(valStart, valEnd));
        } else {
          // Syntax-validate every other top-level field without retaining unused trees
          JSON.parse(await reader.readSliceUtf8(valStart, valEnd));
        }
        await reader.skipWs();
        const sep = await reader.next();
        if (sep === 0x2c) continue;
        if (sep === 0x7d) break;
        throw new SyntaxError(`Expected ',' or '}' at offset ${reader.pos}`);
      }
    } else {
      reader.pos += 1;
    }

    await reader.skipWs();
    if (reader.pos !== fileSize) {
      throw new SyntaxError(`Unexpected trailing content in JSON at offset ${reader.pos}`);
    }

    if (expectedSnapshotId && headerFields.snapshotId !== expectedSnapshotId) {
      throw new Error(
        `Snapshot ID mismatch (pointer=${expectedSnapshotId}, body=${headerFields.snapshotId})`
      );
    }

    const hasSchemaVersion =
      headerFields.schemaVersion !== undefined && headerFields.schemaVersion !== null;
    if (expectedMode === "v2") {
      if (headerFields.schemaVersion !== 2) {
        throw new Error(
          `Unsupported CompactSnapshot schemaVersion: ${String(headerFields.schemaVersion)}`
        );
      }
    } else if (expectedMode === "v1") {
      if (hasSchemaVersion && headerFields.schemaVersion !== 1) {
        throw new Error(
          `Unexpected schemaVersion in v1 inventory: ${String(headerFields.schemaVersion)}`
        );
      }
    } else if (
      hasSchemaVersion &&
      headerFields.schemaVersion !== 1 &&
      headerFields.schemaVersion !== 2
    ) {
      throw new Error(`Unsupported inventory schemaVersion: ${String(headerFields.schemaVersion)}`);
    }

    const isCompactV2 = headerFields.schemaVersion === 2;
    if (isCompactV2) {
      if (headerFields.dictVersion !== DICT_VERSION) {
        throw new Error(`Unsupported CompactSnapshot dictVersion: ${headerFields.dictVersion}`);
      }
      if (
        !headerFields.sources ||
        typeof headerFields.sources !== "object" ||
        Array.isArray(headerFields.sources)
      ) {
        throw new Error("CompactSnapshot missing sources map");
      }
    }

    if (!productsRange) {
      throw new Error("Inventory document is missing a non-empty products array");
    }
    reader.seek(productsRange.start);
    if ((await reader.peek()) !== 0x5b) {
      JSON.parse(await reader.readSliceUtf8(productsRange.start, productsRange.end));
      throw new Error("Inventory document is missing a non-empty products array");
    }

    const exchangeRates = headerFields.exchangeRates || null;
    const rawEvents = Array.isArray(headerFields.events) ? headerFields.events : [];
    const eventProductIds = new Set();
    for (const ev of rawEvents) {
      if (ev && typeof ev.productId === "string" && ev.productId) {
        eventProductIds.add(ev.productId);
      }
    }

    const products = [];
    let totalCount = 0;
    let validV1RecordCount = 0;
    reader.seek(productsRange.start + 1);
    const pEnd = productsRange.end - 1;
    await reader.skipWs();
    if (reader.pos < pEnd && (await reader.peek()) !== 0x5d) {
      while (true) {
        await reader.skipWs();
        const elemStart = reader.pos;
        const elemEnd = await reader.scanValueEnd();
        if (elemEnd > pEnd) {
          throw new SyntaxError("Malformed products array element");
        }
        const item = JSON.parse(await reader.readSliceUtf8(elemStart, elemEnd));
        const index = totalCount;
        totalCount += 1;

        if (isCompactV2) {
          const decoded = decodeCompactRecordLightweight(
            item,
            headerFields.sources,
            headerFields.generatedAt,
            headerFields.dictVersion
          );
          const entry = inventoryEntry(decoded, index, { exchangeRates, nowMs, eventProductIds });
          if (entry) products.push(entry);
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          if (typeof item.id === "string" && item.id && VALID_PRODUCT_STATUSES.has(item.status)) {
            validV1RecordCount += 1;
            const entry = inventoryEntry(item, index, { exchangeRates, nowMs, eventProductIds });
            if (entry) products.push(entry);
          }
        }

        await reader.skipWs();
        const sep = await reader.next();
        if (sep === 0x2c) continue;
        if (sep === 0x5d && reader.pos === productsRange.end) break;
        throw new SyntaxError(`Expected ',' or ']' in products array at offset ${reader.pos}`);
      }
    } else if (reader.pos !== pEnd || (await reader.peek()) !== 0x5d) {
      throw new SyntaxError("Unterminated products array");
    }

    if (totalCount === 0) {
      throw new Error("Inventory document is missing a non-empty products array");
    }
    if (!isCompactV2 && validV1RecordCount === 0) {
      throw new Error("Inventory document contains no valid product records");
    }

    return {
      data: {
        products,
        events: rawEvents,
        generatedAt: headerFields.generatedAt || headerFields.publishedAt || null
      },
      stat: openedStat
    };
  } finally {
    await fh.close();
  }
}

async function refreshInventoryUncached(options, cacheKey, nowMs, ttlMs) {
  const explicitProductsPath = options.productsJsonPath || "";
  const explicitLatestPath = options.latestJsonPath || "";
  const fxDay = beijingDayBucket(nowMs);
  let cached = inventoryCache.get(cacheKey) || null;

  const evictBeforeLoad = () => {
    cached = null;
    inventoryCache.delete(cacheKey);
    if (inventoryCache.size >= 1) {
      inventoryCache.clear();
    }
  };

  let normalized = null;
  let sourceSig = "";
  let v2Err = null;

  // Prefer explicit productsJsonPath when directly supplied without latestJsonPath
  if (explicitProductsPath && !explicitLatestPath) {
    const st = await stat(explicitProductsPath);
    const fastSig = `v1:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    if (cached && cached.sourceSig === fastSig && cached.fxDay === fxDay) {
      cached.expiresAt = nowMs + Math.max(0, ttlMs);
      return cached.data;
    }
    evictBeforeLoad();
    const loaded = await parseAndNormalizeInventoryFile(explicitProductsPath, nowMs);
    normalized = loaded.data;
    sourceSig = `v1:${loaded.stat.dev}:${loaded.stat.ino}:${loaded.stat.size}:${loaded.stat.mtimeMs}`;
  } else {
    const latestPath =
      explicitLatestPath || process.env.PULSE_LATEST_JSON || "data/v2/latest.json";
    try {
      const pointerRaw = await readFile(latestPath, "utf8");
      const parsedPtr = LatestPointerSchema.safeParse(JSON.parse(pointerRaw));
      if (!parsedPtr.success) {
        throw new Error("Malformed latest.json pointer");
      }
      const pointer = parsedPtr.data;
      if (pointer.mode === "v2") {
        sourceSig = `v2:${pointer.snapshotId}`;
        if (cached && cached.sourceSig === sourceSig && cached.fxDay === fxDay) {
          cached.expiresAt = nowMs + Math.max(0, ttlMs);
          return cached.data;
        }
        const snapFile = await resolveContainedSnapshotPath(latestPath, pointer, options.dataRoot);
        if (!snapFile) {
          throw new Error(`Referenced v2 snapshot not found: ${pointer.snapshotId}`);
        }
        evictBeforeLoad();
        const loaded = await parseAndNormalizeInventoryFile(snapFile, nowMs, {
          expectedMode: "v2",
          expectedSnapshotId: pointer.snapshotId
        });
        normalized = loaded.data;
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        v2Err = err;
        console.warn("Telegram bot v2 inventory load failed, attempting v1 fallback:", err?.message || "UNKNOWN");
      }
    }

    if (!normalized) {
      const fallbackProducts = [];
      if (explicitProductsPath) fallbackProducts.push(explicitProductsPath);
      if (explicitLatestPath) {
        fallbackProducts.push(resolve(dirname(explicitLatestPath), "..", "products.json"));
        fallbackProducts.push(resolve(dirname(explicitLatestPath), "products.json"));
      } else {
        fallbackProducts.push(process.env.PRODUCTS_JSON || "data/products.json");
      }
      let v1Err = null;
      for (const p of [...new Set(fallbackProducts)]) {
        try {
          const st = await stat(p);
          const candidateSig = `v1:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
          if (cached && cached.sourceSig === candidateSig && cached.fxDay === fxDay) {
            cached.expiresAt = nowMs + Math.max(0, ttlMs);
            return cached.data;
          }
          evictBeforeLoad();
          const loaded = await parseAndNormalizeInventoryFile(p, nowMs, {
            expectedMode: "v1"
          });
          normalized = loaded.data;
          sourceSig = `v1:${loaded.stat.dev}:${loaded.stat.ino}:${loaded.stat.size}:${loaded.stat.mtimeMs}`;
          break;
        } catch (err) {
          if (err?.code !== "ENOENT") {
            v1Err = err;
          }
        }
      }
      if (!normalized) {
        throw v1Err || v2Err || new Error("Inventory snapshot unavailable");
      }
    }
  }

  inventoryCache.set(cacheKey, {
    expiresAt: nowMs + Math.max(0, ttlMs),
    sourceSig,
    fxDay,
    data: normalized
  });
  return normalized;
}

async function loadInventory(options = {}, { revalidate = false } = {}) {
  const nowMs = typeof options.now === "function" ? options.now() : Date.now();
  const ttlMs = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const explicitProductsPath = options.productsJsonPath || "";
  const explicitLatestPath = options.latestJsonPath || "";

  const cacheKey = `${explicitLatestPath}|${explicitProductsPath}`;
  const cached = inventoryCache.get(cacheKey);
  if (!revalidate && cached && nowMs < cached.expiresAt && cached.fxDay === beijingDayBucket(nowMs)) {
    return cached.data;
  }

  const existingFlight = inFlightLoads.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const flight = refreshInventoryUncached(options, cacheKey, nowMs, ttlMs).finally(() => {
    if (inFlightLoads.get(cacheKey) === flight) {
      inFlightLoads.delete(cacheKey);
    }
  });
  inFlightLoads.set(cacheKey, flight);
  return flight;
}

function sortBotPlans(plans) {
  return [...plans].sort((a, b) => {
    const exactA = a._isExactStock ? 1 : 0;
    const exactB = b._isExactStock ? 1 : 0;
    if (exactA !== exactB) return exactB - exactA;
    const cnyA = Number.isFinite(a._pricing?.cnyMonthly) ? a._pricing.cnyMonthly : Infinity;
    const cnyB = Number.isFinite(b._pricing?.cnyMonthly) ? b._pricing.cnyMonthly : Infinity;
    if (cnyA !== cnyB) return cnyA - cnyB;
    return comparePrices(a, b) || a._idx - b._idx;
  });
}

function buildPlanGoLink(plan, siteOrigin) {
  const providerId = plan._providerId;
  const rawTarget = plan.orderUrl || plan.productUrl || plan.sourceUrl || "";
  const trustedTarget =
    rawTarget && isTrustedProviderUrl(rawTarget, providerId) ? rawTarget : "";
  const goUrl = buildGoUrl(providerId, {
    targetUrl: trustedTarget,
    productId: plan.id || "",
    src: "tg",
    basePath: `${siteOrigin}/go`
  });
  if (goUrl && /^https?:\/\//i.test(goUrl)) return goUrl;
  return `${siteOrigin}/?view=terminal&q=${encodeURIComponent(plan._providerName || plan.id || "")}`;
}

function formatPlanListReply({
  headerTitle,
  subtitle,
  plans,
  totalMatched,
  siteOrigin,
  terminalUrl,
  affiliateOverrides
}) {
  const topPlans = sortBotPlans(plans).slice(0, 5);
  const lines = [`<b>${escapeHtml(headerTitle)}</b>`, subtitle];

  const keyboardRows = [];
  topPlans.forEach((plan, idx) => {
    const goUrl = buildPlanGoLink(plan, siteOrigin);
    const affMeta = getAffiliateMeta(plan._providerId, affiliateOverrides);
    const priceLabel = plan._pricing?.displayLabel || formatPriceLabel(plan);
    const cnyLabel = plan._pricing?.cnyLabel || "原币种计费";
    const stockLabel = plan._isExactStock
      ? `现货 ${plan.stockCount} 台`
      : `有货 (${plan.evidenceLabel || "已核验"})`;
    const locLabel =
      (plan._regions?.length ? plan._regions.join("/") : plain(plan.region)) ||
      "多地区";
    const planTitle = plain(plan.name) || plan.id || "套餐";

    let block =
      `\n${idx + 1}. <b>[${escapeHtml(plan._providerName)}] ${escapeHtml(planTitle)}</b>\n` +
      `   📍 ${escapeHtml(locLabel)} ｜ 💰 <code>${escapeHtml(priceLabel)}</code>（${escapeHtml(cnyLabel)}）｜ 📦 ${escapeHtml(stockLabel)}`;

    if (plan.specSummary) {
      block += `\n   ⚙️ ${escapeHtml(plan.specSummary)}`;
    }
    if (affMeta?.hasPromo && affMeta.promoCode) {
      block += `\n   🎟 优惠码: <code>${escapeHtml(affMeta.promoCode)}</code>`;
    }
    block += `\n   🔗 <a href="${escapeHtml(goUrl)}">直达购买</a>`;
    lines.push(block);

    keyboardRows.push([
      {
        text: `🛒 ${plan._providerName} · ${planTitle} (${priceLabel})`.slice(0, 62),
        url: goUrl
      }
    ]);
  });

  if (totalMatched > topPlans.length) {
    lines.push(
      `\n📊 共匹配 <b>${totalMatched}</b> 款在售方案，展示前 ${topPlans.length} 款优选结果。`
    );
  }
  lines.push(`\n🖥 <a href="${escapeHtml(terminalUrl)}">在 ResNode Radar 终端查看完整参数</a>`);

  keyboardRows.push([
    {
      text: "📡 打开终端完整筛选",
      url: terminalUrl
    }
  ]);

  return {
    text: lines.filter(Boolean).join("\n"),
    reply_markup: {
      inline_keyboard: keyboardRows
    }
  };
}

function matchStockQuery(products, rawQuery, { anyStatus = false } = {}) {
  const qNorm = normalizeSearch(rawQuery);
  const tokens = qNorm.split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];

  const matchedProviderIds = new Set();
  for (const prov of providers) {
    const provBlob = normalizeSearch(
      [prov.id, prov.name, ...(prov.aliases || []), ...(prov.inventoryNames || [])].join(" ")
    );
    if (tokens.every((t) => provBlob.includes(t))) {
      matchedProviderIds.add(prov.id);
    }
  }

  return products.filter((p) => {
    if (p.diagnostic || (!anyStatus && p.status !== "available")) return false;
    if (matchedProviderIds.has(p._providerId)) return true;
    const haystack = `${p._providerId} ${normalizeSearch(p._providerName)} ${p._search || ""}`;
    return tokens.every((t) => haystack.includes(t));
  });
}

function buildHelpReply(siteOrigin) {
  const terminalUrl = `${siteOrigin}/?view=terminal`;
  const homeUrl = `${siteOrigin}/?view=terminal&track=home`;
  const channelUrl = DEFAULT_COMMUNITY_CONFIG.telegramChannelUrl || "https://t.me/vpsld_radar";
  const groupUrl = DEFAULT_COMMUNITY_CONFIG.telegramGroupUrl || "https://t.me/+kjSSz1n-L4U0NDc1";
  const text = [
    "<b>📡 VPS雷达 (ResNode Radar) · 实时库存与真家宽雷达</b>",
    "每 20 分钟自动直采全网 121 家主机商，专注真家宽双ISP、CN2 GIA / 9929 / CMIN2 回国优化与高性价比 VPS 客观库存核验。",
    "",
    "<b>可用指令：</b>",
    "• <code>/stock &lt;商家或关键词&gt;</code> — 查在售现货（例：<code>/stock bwh</code>、<code>/stock dmit</code>、<code>/stock 9929</code>）",
    "• <code>/home [地区]</code> — 查真家宽/双ISP现货（例：<code>/home</code>、<code>/home US</code>、<code>/home HK</code>、<code>/home UK</code>）",
    "• <code>/watch &lt;商家或型号&gt;</code> — 订阅单款套餐，补货或降价时私信提醒（<code>/watching</code> 查看，<code>/unwatch all</code> 清空）",
    "• <code>/hot</code> — 查看最新补货与降价异动精选",
    "• <code>/promo</code> — 查看搬瓦工/丽萨等官方常驻循环优惠码",
    "• <code>/help</code> — 查看指令与社群导航",
    "",
    `🌐 网页终端：<a href="${escapeHtml(terminalUrl)}">${escapeHtml(siteOrigin)}</a>`
  ].join("\n");

  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: "📡 打开实时库存终端", url: terminalUrl },
          { text: "🏠 真家宽专区", url: homeUrl }
        ],
        [
          { text: "📢 订阅补货频道", url: channelUrl },
          { text: "💬 官方交流总群", url: groupUrl }
        ]
      ]
    }
  };
}

function buildHotEventsReply(events, products, siteOrigin, affiliateOverrides) {
  const radarUrl = `${siteOrigin}/?view=radar`;
  const productsById = new Map(products.map((p) => [p.id, p]));
  const highSignal = (Array.isArray(events) ? events : [])
    .filter((ev) => {
      if (!ev || typeof ev !== "object") return false;
      if (ev.type === "restock") return true;
      if (ev.type === "price") return formatEventDelta(ev)?.direction === "down";
      return false;
    })
    .sort((a, b) => {
      const planA = productsById.get(a.productId);
      const planB = productsById.get(b.productId);
      const availA = planA && !planA.diagnostic && planA.status === "available" ? 1 : 0;
      const availB = planB && !planB.diagnostic && planB.status === "available" ? 1 : 0;
      if (availA !== availB) return availB - availA;
      const tDiff = (Date.parse(b.at || "") || 0) - (Date.parse(a.at || "") || 0);
      const wDiff = providerBaseWeight(b.providerId) - providerBaseWeight(a.providerId);
      return tDiff || wDiff;
    })
    .slice(0, 6);

  if (highSignal.length === 0) {
    return {
      text: [
        "<b>🔔 VPS雷达 · 最新补货与降价异动</b>",
        "近期暂无新增补货或降价事件，所有实时异动将第一时间推送至 @vpsld_radar 频道。",
        `前往 <a href="${escapeHtml(radarUrl)}">网页异动看板</a> 查看完整历史记录。`
      ].join("\n"),
      reply_markup: {
        inline_keyboard: [[{ text: "📡 打开实时异动看板", url: radarUrl }]]
      }
    };
  }

  const lines = [
    "<b>🔔 VPS雷达 · 最新补货与降价异动精选</b>",
    "优先展示当前仍在售的真实补货与同周期降价信号，已售罄/下架记录已明确标注："
  ];
  const buttons = [];
  highSignal.forEach((ev, idx) => {
    const plan = productsById.get(ev.productId) || null;
    const isLiveAvailable = Boolean(plan && !plan.diagnostic && plan.status === "available");
    const delta = ev.type === "price" ? formatEventDelta(ev) : null;
    const badge = ev.type === "price" && delta?.label ? `📉 降价 ${delta.label}` : "🟢 补货";
    const provName = ev.provider || plan?._providerName || ev.providerId || "商家";
    const planTitle = plain(ev.name || plan?.name || ev.productId || "套餐");
    const inspectUrl = plan
      ? `${siteOrigin}/?inspect=${encodeURIComponent(plan.id)}`
      : radarUrl;

    let actionUrl = inspectUrl;
    let actionLabel = plan ? "查看监控详情" : "查看异动看板";
    let statusTag = !plan
      ? "⚪️ 套餐已下架/归档"
      : plan.status === "unavailable"
        ? "🔴 当前已售罄"
        : "🟡 状态待核验";

    if (isLiveAvailable) {
      statusTag = "🟢 当前有货";
      actionUrl = buildPlanGoLink(plan, siteOrigin);
      actionLabel = "直达抢购";
    }

    const affMeta = getAffiliateMeta(ev.providerId || "", affiliateOverrides);
    const promoPart =
      isLiveAvailable && affMeta?.hasPromo && affMeta.promoCode
        ? ` ｜ 🎟 <code>${escapeHtml(affMeta.promoCode)}</code>`
        : "";
    lines.push(
      `\n${idx + 1}. ${escapeHtml(badge)} · <b>[${escapeHtml(provName)}] ${escapeHtml(planTitle)}</b>（${statusTag}）\n` +
        `   📍 ${escapeHtml(ev.region || plan?.region || "海外")} ｜ 💰 <code>${escapeHtml(ev.price || "-")}</code>${promoPart} ｜ <a href="${escapeHtml(actionUrl)}">${actionLabel}</a>`
    );
    if (isLiveAvailable && buttons.length < 4) {
      buttons.push([{ text: `🛒 ${provName} · ${planTitle}`.slice(0, 60), url: actionUrl }]);
    }
  });
  buttons.push([{ text: "📡 查看全部实时异动", url: radarUrl }]);
  return {
    text: lines.join("\n"),
    reply_markup: { inline_keyboard: buttons }
  };
}

function buildPromoReply(siteOrigin, affiliateOverrides) {
  const providersUrl = `${siteOrigin}/?view=providers`;
  const featuredIds = ["bwh", "lisahost", "dmit", "racknerd", "zgovps", "vps", "spartan", "lazycat"];
  const candidateIds = [...featuredIds];
  const seenIds = new Set(featuredIds);
  for (const prov of providers) {
    if (seenIds.has(prov.id)) continue;
    const meta = getAffiliateMeta(prov.id, affiliateOverrides);
    if (meta.hasPromo && meta.promoCode) {
      seenIds.add(prov.id);
      candidateIds.push(prov.id);
    }
  }
  const activePromoLines = [];
  const rows = [];
  let currentRow = [];
  for (const id of candidateIds) {
    const prov = providers.find((p) => p.id === id);
    if (!prov) continue;
    const meta = getAffiliateMeta(id, affiliateOverrides);
    const goUrl = buildGoUrl(id, { src: "tg", basePath: `${siteOrigin}/go` });
    if (meta.hasPromo && meta.promoCode) {
      const labelSuffix = meta.promoLabel ? ` — ${escapeHtml(meta.promoLabel)}：` : "：";
      activePromoLines.push(
        `${activePromoLines.length + 1}. <b>${escapeHtml(prov.name)}</b>${labelSuffix}<code>${escapeHtml(meta.promoCode)}</code>`
      );
      const prefix = "🎁 ";
      const codeSuffix = ` (${meta.promoCode})`;
      const maxButtonLen = 64;
      const availableNameLen = maxButtonLen - prefix.length - codeSuffix.length;
      let btnText;
      if (availableNameLen >= 3) {
        const shortName =
          prov.name.length > availableNameLen
            ? `${prov.name.slice(0, availableNameLen - 1)}…`
            : prov.name;
        btnText = `${prefix}${shortName}${codeSuffix}`;
      } else {
        const shortName = prov.name.length > 24 ? `${prov.name.slice(0, 23)}…` : prov.name;
        btnText = `${prefix}${shortName} · 领取优惠`;
      }
      currentRow.push({ text: btnText, url: goUrl });
    } else if (featuredIds.includes(id)) {
      currentRow.push({ text: `🌐 ${prov.name}`.slice(0, 30), url: goUrl });
    }
    if (currentRow.length === 2) {
      rows.push(currentRow);
      currentRow = [];
    }
  }
  if (currentRow.length > 0) rows.push(currentRow);
  rows.push([{ text: "🏢 查看全站 121 家商家名录", url: providersUrl }]);

  const promoLines = [
    "<b>🎟 VPS雷达 · 官方常驻优惠码与热门直达</b>",
    "结账时复制下方优惠码即可享受循环折扣（全站库存与价格不受任何商业合作干预）：",
    "",
    ...(activePromoLines.length > 0
      ? activePromoLines
      : ["当前暂无配置生效中的优惠码，可直接通过下方入口查看官网实时活动。"]),
    "",
    "<b>热门口碑商家官方直达：</b>"
  ];

  return {
    text: promoLines.join("\n"),
    reply_markup: { inline_keyboard: rows }
  };
}

function buildNewMemberWelcomeReply(newMembers, siteOrigin) {
  const names = newMembers
    .map((m) => escapeHtml(String(m.first_name || m.username || "新朋友").slice(0, 32)))
    .slice(0, 3)
    .join("、");
  const terminalUrl = `${siteOrigin}/?view=terminal`;
  const channelUrl = DEFAULT_COMMUNITY_CONFIG.telegramChannelUrl || "https://t.me/vpsld_radar";
  const text = [
    `👋 欢迎 <b>${names}</b> 加入 <b>VPS雷达 · 官方交流总群</b>！`,
    "",
    "🤖 群内直接发指令即可实时查全网 121 家现货：",
    "• 查商家/线路：<code>/stock bwh</code> ｜ <code>/stock dmit</code> ｜ <code>/stock 9929</code>",
    "• 查双ISP真家宽：<code>/home US</code> ｜ <code>/home HK</code> ｜ <code>/home TW</code>",
    "• 查补货异动与优惠码：<code>/hot</code> ｜ <code>/promo</code>",
    "",
    "📌 <b>群规</b>：专注云服务器跑分、网络路由核验与 Linux 运维交流，禁发无关刷屏广告与私聊诈骗。"
  ].join("\n");
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [
          { text: "🌐 打开 vpsld.com 实时大盘", url: terminalUrl },
          { text: "📢 订阅禁言补货频道", url: channelUrl }
        ]
      ]
    }
  };
}

async function postTelegramMessage(botToken, payload, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "fetch unavailable" };
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 4000;
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  });
  let parsed = null;
  try {
    parsed = typeof response.json === "function" ? await response.json() : null;
  } catch {
    parsed = null;
  }
  const apiOk = Boolean(response.ok) && parsed?.ok === true;
  const retryAfter = Number.isFinite(parsed?.parameters?.retry_after)
    ? parsed.parameters.retry_after
    : undefined;
  return {
    ok: apiOk,
    status: response.status,
    retryAfter,
    error: apiOk
      ? undefined
      : parsed?.description || (response.ok ? "Malformed Telegram JSON response" : `HTTP ${response.status}`)
  };
}

function resolveAllowedWelcomeChatIds(options = {}) {
  const raw = options.allowedWelcomeChatIds ?? process.env.TG_GROUP_ID ?? "-1005763194223";
  const list = Array.isArray(raw) ? raw : String(raw || "").split(",");
  const ids = new Set();
  const usernames = new Set();
  for (const item of list) {
    const s = String(item ?? "").trim();
    if (!s) continue;
    if (s.startsWith("@")) {
      usernames.add(s.slice(1).toLowerCase());
    } else {
      ids.add(s);
    }
  }
  return { ids, usernames };
}

function isWelcomeChatAllowed(chat, allowed) {
  if (!chat || !allowed) return false;
  if (chat.id != null && allowed.ids.has(String(chat.id))) return true;
  if (typeof chat.username === "string" && chat.username.trim()) {
    if (allowed.usernames.has(chat.username.trim().toLowerCase())) return true;
  }
  return false;
}

export async function handleTelegramUpdate(update, options = {}) {
  const msg = update?.message || update?.edited_message;
  const chatId = msg?.chat?.id;
  if (!chatId) {
    return { ok: true, ignored: true };
  }

  const siteOrigin = String(
    options.siteOrigin || process.env.SITE_ORIGIN || "https://vpsld.com"
  ).replace(/\/+$/, "");

  // Welcome newly joined human members strictly in configured official discussion groups
  const newHumans = Array.isArray(msg?.new_chat_members)
    ? msg.new_chat_members.filter((m) => m && !m.is_bot)
    : [];
  const allowedWelcomeChats = resolveAllowedWelcomeChatIds(options);
  if (
    newHumans.length > 0 &&
    (msg.chat?.type === "group" || msg.chat?.type === "supergroup") &&
    options.welcomeNewMembers !== false &&
    isWelcomeChatAllowed(msg.chat, allowedWelcomeChats)
  ) {
    const formattedWelcome = buildNewMemberWelcomeReply(newHumans, siteOrigin);
    const botToken = String(options.botToken ?? process.env.TG_BOT_TOKEN ?? "").trim();
    if (botToken && options.sendViaApi !== false) {
      try {
        const apiRes = await postTelegramMessage(
          botToken,
          {
            chat_id: chatId,
            text: formattedWelcome.text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: formattedWelcome.reply_markup
          },
          options
        );
        if (apiRes.ok) {
          if (options.webhookMode) {
            return { ok: true, sentViaApi: true, chat_id: chatId };
          }
        } else {
          console.error(
            `Telegram welcome sendMessage rejected (status=${apiRes.status}${apiRes.retryAfter ? `, retry_after=${apiRes.retryAfter}s` : ""}):`,
            apiRes.error || "UNKNOWN"
          );
          if (apiRes.status === 429 && options.webhookMode) {
            return {
              ok: false,
              sentViaApi: false,
              rateLimited: true,
              retryAfter: apiRes.retryAfter ?? 1,
              chat_id: chatId
            };
          }
        }
      } catch (err) {
        console.error("Telegram welcome sendMessage failed:", err?.message || "UNKNOWN");
      }
    }
    return {
      method: "sendMessage",
      chat_id: chatId,
      text: formattedWelcome.text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: formattedWelcome.reply_markup
    };
  }

  const rawText = typeof msg?.text === "string" ? msg.text.trim() : "";

  if (!rawText.startsWith("/")) {
    return { ok: true, ignored: true };
  }

  const cmdMatch = rawText.match(/^\/([a-z0-9_]+)(?:@([a-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!cmdMatch) {
    return { ok: true, ignored: true };
  }

  const command = cmdMatch[1].toLowerCase();
  const targetBot = (cmdMatch[2] || "").toLowerCase();
  const expectedBot = String(options.botUsername ?? process.env.TG_BOT_USERNAME ?? "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
  if (targetBot && (!expectedBot || targetBot !== expectedBot)) {
    return { ok: true, ignored: true };
  }

  // Editing an old message must not run its command again.
  const watchRequest = parseWatchCommand(command, (cmdMatch[3] || "").trim());
  if (watchRequest && !update.message) return { ok: true, ignored: true };
  if (
    !watchRequest &&
    !["start", "help", "stock", "home", "hot", "deals", "promo", "code"].includes(command)
  ) {
    return { ok: true, ignored: true };
  }

  const rawArgText = (cmdMatch[3] || "").trim();
  const argCodePoints = Array.from(rawArgText);
  const argText = argCodePoints.slice(0, MAX_BOT_QUERY_ECHO_LEN).join("");
  const displayArg =
    argCodePoints.length > MAX_BOT_QUERY_ECHO_LEN
      ? `${argCodePoints.slice(0, MAX_BOT_QUERY_ECHO_LEN - 1).join("")}…`
      : argText;

  let formatted;

  if (watchRequest) {
    const text = await inChatOrder(chatId, () =>
      replyToWatchCommand(watchRequest.query ? { ...watchRequest, query: argText } : watchRequest, {
        chat: msg.chat,
        updateId: update.update_id,
        store: msg.chat.type === "private" ? options.getWatchStore?.() || null : null,
        // Recheck the pointer or file signature even inside the ordinary search cache window.
        loadCatalogue: () => loadInventory(options, { revalidate: true }),
        matchPlans: (plans, query) => matchStockQuery(plans, query, { anyStatus: true }),
        botUsername: options.botUsername || process.env.TG_BOT_USERNAME,
        now: typeof options.now === "function" ? options.now : Date.now
      })
    );
    formatted = {
      text,
      reply_markup: { inline_keyboard: [[{ text: "📡 打开网站", url: `${siteOrigin}/` }]] }
    };
  } else if (command === "start" || command === "help") {
    formatted = buildHelpReply(siteOrigin);
  } else if (command === "stock") {
    if (!argText) {
      const terminalUrl = `${siteOrigin}/?view=terminal`;
      formatted = {
        text: [
          "<b>🔎 请输入商家名称、线路或地区关键词</b>",
          "用法示例：<code>/stock dmit</code> ｜ <code>/stock gia</code> ｜ <code>/stock hk</code>",
          `也可直接打开 <a href="${escapeHtml(terminalUrl)}">ResNode Radar 终端</a> 组合筛选。`
        ].join("\n"),
        reply_markup: {
          inline_keyboard: [[{ text: "📡 打开实时库存终端", url: terminalUrl }]]
        }
      };
    } else {
      const { products } = await loadInventory(options);
      const matched = matchStockQuery(products, argText);
      const terminalUrl = `${siteOrigin}/?view=terminal&q=${encodeURIComponent(argText)}`;
      if (matched.length === 0) {
        formatted = {
          text: [
            `<b>📡 库存查询：<code>${escapeHtml(displayArg)}</code></b>`,
            "当前暂无匹配的<b>有货 (available)</b> 方案，可能已售罄或关键词未命中。",
            `前往 <a href="${escapeHtml(terminalUrl)}">网页终端查看补货动态与全部归档套餐</a>。`
          ].join("\n"),
          reply_markup: {
            inline_keyboard: [[{ text: "📡 查看完整库存与补货历史", url: terminalUrl }]]
          }
        };
      } else {
        formatted = formatPlanListReply({
          headerTitle: `📡 现货雷达 · "${displayArg}"`,
          subtitle: `筛选条件：<code>status=available</code> ｜ 按精确余量与月均人民币优选`,
          plans: matched,
          totalMatched: matched.length,
          siteOrigin,
          terminalUrl,
          affiliateOverrides: options.affiliateOverrides
        });
      }
    }
  } else if (command === "home") {
    const { products } = await loadInventory(options);
    const rawRegion = argText.trim();
    const aliasInfo = rawRegion ? REGION_ALIASES.get(rawRegion.toLowerCase()) : null;

    const availableHome = products.filter((p) => {
      if (p.diagnostic || p.status !== "available") return false;
      const isHome = Boolean(p._isResidential || p.category === "home");
      if (!isHome) return false;
      if (!rawRegion || rawRegion.toLowerCase() === "all") return true;
      if (aliasInfo) return matchesRegion(p, aliasInfo.code);
      if (matchesRegion(p, rawRegion.toUpperCase())) return true;
      const normArg = normalizeSearch(rawRegion);
      return Boolean(normArg && (p._search || "").includes(normArg));
    });

    const terminalParams = new URLSearchParams({ view: "terminal", track: "home" });
    if (aliasInfo) terminalParams.set("region", aliasInfo.code);
    else if (rawRegion && rawRegion.toLowerCase() !== "all") terminalParams.set("q", rawRegion);
    const terminalUrl = `${siteOrigin}/?${terminalParams.toString()}`;
    const regionTitle = aliasInfo
      ? `${aliasInfo.label} (${aliasInfo.code})`
      : displayArg
        ? displayArg.toUpperCase()
        : "全部地区";

    if (availableHome.length === 0) {
      formatted = {
        text: [
          `<b>🏠 真家宽 / ISP 现货 · ${escapeHtml(regionTitle)}</b>`,
          `当前暂无 <code>${escapeHtml(regionTitle)}</code> 在售家宽方案。`,
          `可尝试 <code>/home US</code>、<code>/home HK</code>、<code>/home TW</code> 或打开 <a href="${escapeHtml(terminalUrl)}">网页终端</a> 查看补货事件。`
        ].join("\n"),
        reply_markup: {
          inline_keyboard: [[{ text: "🏠 打开真家宽筛选终端", url: terminalUrl }]]
        }
      };
    } else {
      formatted = formatPlanListReply({
        headerTitle: `🏠 真家宽 / 双ISP 现货 · ${regionTitle}`,
        subtitle: `筛选条件：<code>track=home</code>${aliasInfo ? ` · <code>region=${escapeHtml(aliasInfo.code)}</code>` : ""}`,
        plans: availableHome,
        totalMatched: availableHome.length,
        siteOrigin,
        terminalUrl,
        affiliateOverrides: options.affiliateOverrides
      });
    }
  } else if (command === "hot" || command === "deals") {
    const { products, events } = await loadInventory(options);
    formatted = buildHotEventsReply(events, products, siteOrigin, options.affiliateOverrides);
  } else if (command === "promo" || command === "code") {
    formatted = buildPromoReply(siteOrigin, options.affiliateOverrides);
  }

  // Guarantee Telegram's 4,096 visible-character cap is never exceeded
  const visibleLen = String(formatted.text || "").replace(/<[^>]+>/g, "").length;
  if (visibleLen > MAX_TG_VISIBLE_CHARS) {
    const kept = [];
    let accLen = 0;
    for (const line of String(formatted.text || "").split("\n")) {
      const lineVisible = line.replace(/<[^>]+>/g, "").length + 1;
      if (accLen + lineVisible > MAX_TG_VISIBLE_CHARS - 32) break;
      kept.push(line);
      accLen += lineVisible;
    }
    kept.push("…（更多结果请打开网页终端查看）");
    formatted = { ...formatted, text: kept.join("\n") };
  }

  const webhookPayload = {
    method: "sendMessage",
    chat_id: chatId,
    text: formatted.text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: formatted.reply_markup
  };

  const botToken = String(options.botToken ?? process.env.TG_BOT_TOKEN ?? "").trim();
  const shouldSendViaApi = Boolean(botToken) && options.sendViaApi !== false;

  if (shouldSendViaApi) {
    const apiBody = {
      chat_id: chatId,
      text: formatted.text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: formatted.reply_markup
    };
    try {
      const apiRes = await postTelegramMessage(botToken, apiBody, options);
      if (apiRes.ok) {
        if (options.webhookMode) {
          return { ok: true, sentViaApi: true, chat_id: chatId };
        }
      } else {
        console.error(
          `Telegram sendMessage API rejected (status=${apiRes.status}${apiRes.retryAfter ? `, retry_after=${apiRes.retryAfter}s` : ""}), falling back:`,
          apiRes.error || "UNKNOWN"
        );
        if (apiRes.status === 429 && options.webhookMode) {
          return {
            ok: false,
            sentViaApi: false,
            rateLimited: true,
            retryAfter: apiRes.retryAfter ?? 1,
            chat_id: chatId
          };
        }
      }
    } catch (err) {
      console.error("Telegram sendMessage API failed, falling back to webhook payload:", err?.message || "UNKNOWN");
    }
  }

  return webhookPayload;
}

export async function notifyAdminSubmission(submission, options = {}) {
  const botToken = String(options.botToken ?? process.env.TG_BOT_TOKEN ?? "").trim();
  const adminChatId = String(options.adminChatId ?? process.env.TG_ADMIN_CHAT_ID ?? "").trim();
  if (!botToken || !adminChatId) {
    return { ok: false, skipped: true, reason: "missing_config" };
  }

  const typeLabel = SUBMISSION_TYPE_LABELS[submission?.type] || submission?.type || "未知类型";
  const lines = [
    `<b>📬 新商务/收录提交 #${escapeHtml(String(submission?.id ?? "-"))}</b>`,
    `• 类型：<code>${escapeHtml(typeLabel)}</code>`,
    `• 商家：<b>${escapeHtml(submission?.providerName || "-")}</b>`,
    `• 官网：<a href="${escapeHtml(submission?.websiteUrl || "")}">${escapeHtml(submission?.websiteUrl || "-")}</a>`,
    `• 联系：<code>${escapeHtml(submission?.contactChannel || "-")}: ${escapeHtml(submission?.contactValue || "-")}</code>`
  ];
  if (submission?.panelType) {
    lines.push(`• 面板：<code>${escapeHtml(submission.panelType)}</code>`);
  }
  if (submission?.promoInfo) {
    lines.push(`• 优惠/佣金：${escapeHtml(submission.promoInfo)}`);
  }
  if (submission?.message) {
    lines.push(`• 备注：${escapeHtml(submission.message)}`);
  }
  if (submission?.createdAt) {
    lines.push(`• 时间：<code>${escapeHtml(submission.createdAt)}</code>`);
  }

  try {
    return await postTelegramMessage(
      botToken,
      {
        chat_id: adminChatId,
        text: lines.join("\n"),
        parse_mode: "HTML",
        disable_web_page_preview: true
      },
      options
    );
  } catch (err) {
    return { ok: false, error: err?.message || "TG_SEND_FAILED" };
  }
}
