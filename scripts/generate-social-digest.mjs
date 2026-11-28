import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import {
  classifyProduct,
  formatCny,
  formatEventDelta,
  macroRegionsFor,
  monthlyCny,
  providerBaseWeight
} from "@resnode-radar/contracts";
import {
  beijingDayKey,
  buildDailyCommunityBrief,
  sanitizeComplianceText,
  selectHighSignalEvents
} from "../apps/collector/src/notify/telegram-broadcaster.js";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

const CARD_WIDTH = 1200;
const CARD_HEIGHT = 675;

const FONT_5X7 = {
  " ": [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  "0": [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  "1": [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  "2": [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  "3": [0x1f, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0e],
  "4": [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  "5": [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  "6": [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  "7": [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  "8": [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  "9": [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  ".": [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  ":": [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
  "-": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  "+": [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  "/": [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  "|": [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  "%": [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
  "#": [0x0a, 0x1f, 0x0a, 0x0a, 0x1f, 0x0a, 0x00],
  "(": [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ")": [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  "$": [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04]
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbPng(width, height, rgbBuffer) {
  const stride = width * 3;
  const rawScanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    rawScanlines[rowStart] = 0; // Filter type 0 (None)
    rgbBuffer.copy(rawScanlines, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 2; // Color type 2 (Truecolor RGB)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(rawScanlines, { level: 6 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

function createCanvas(width, height) {
  const data = Buffer.alloc(width * height * 3);

  function blendPixel(x, y, r, g, b, alpha = 1) {
    const ix = x | 0;
    const iy = y | 0;
    if (ix < 0 || ix >= width || iy < 0 || iy >= height || alpha <= 0) return;
    const idx = (iy * width + ix) * 3;
    if (alpha >= 0.999) {
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      return;
    }
    const inv = 1 - alpha;
    data[idx] = Math.round(data[idx] * inv + r * alpha);
    data[idx + 1] = Math.round(data[idx + 1] * inv + g * alpha);
    data[idx + 2] = Math.round(data[idx + 2] * inv + b * alpha);
  }

  function fillRect(x, y, w, h, [r, g, b], alpha = 1) {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(width, Math.ceil(x + w));
    const y1 = Math.min(height, Math.ceil(y + h));
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        blendPixel(px, py, r, g, b, alpha);
      }
    }
  }

  function strokeRect(x, y, w, h, thickness, color, alpha = 1) {
    fillRect(x, y, w, thickness, color, alpha);
    fillRect(x, y + h - thickness, w, thickness, color, alpha);
    fillRect(x, y, thickness, h, color, alpha);
    fillRect(x + w - thickness, y, thickness, h, color, alpha);
  }

  function drawCircleRing(cx, cy, radius, thickness, [r, g, b], alpha = 1) {
    const rMin = Math.max(0, radius - thickness * 0.5);
    const rMax = radius + thickness * 0.5;
    const x0 = Math.max(0, Math.floor(cx - rMax - 1));
    const x1 = Math.min(width - 1, Math.ceil(cx + rMax + 1));
    const y0 = Math.max(0, Math.floor(cy - rMax - 1));
    const y1 = Math.min(height - 1, Math.ceil(cy + rMax + 1));
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const dist = Math.hypot(px - cx, py - cy);
        if (dist >= rMin - 0.7 && dist <= rMax + 0.7) {
          const edge = Math.min(dist - (rMin - 0.7), rMax + 0.7 - dist, 1);
          blendPixel(px, py, r, g, b, alpha * Math.max(0, edge));
        }
      }
    }
  }

  function fillCircle(cx, cy, radius, [r, g, b], alpha = 1) {
    const x0 = Math.max(0, Math.floor(cx - radius - 1));
    const x1 = Math.min(width - 1, Math.ceil(cx + radius + 1));
    const y0 = Math.max(0, Math.floor(cy - radius - 1));
    const y1 = Math.min(height - 1, Math.ceil(cy + radius + 1));
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const dist = Math.hypot(px - cx, py - cy);
        if (dist <= radius + 0.6) {
          const cov = Math.min(1, Math.max(0, radius + 0.6 - dist));
          blendPixel(px, py, r, g, b, alpha * cov);
        }
      }
    }
  }

  function drawLine(x0, y0, x1, y1, thickness, [r, g, b], alpha = 1) {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 1.5));
    const rad = Math.max(0.6, thickness * 0.5);
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      fillCircle(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, rad, [r, g, b], alpha);
    }
  }

  function drawText(rawText, x, y, scale, color, alpha = 1) {
    const str = String(rawText || "").toUpperCase();
    let cursorX = Math.round(x);
    const startY = Math.round(y);
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      const glyph = FONT_5X7[ch] || FONT_5X7[" "];
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col += 1) {
          if ((bits >> (4 - col)) & 1) {
            fillRect(cursorX + col * scale, startY + row * scale, scale, scale, color, alpha);
          }
        }
      }
      cursorX += 6 * scale;
    }
  }

  return {
    width,
    height,
    data,
    fillRect,
    strokeRect,
    drawCircleRing,
    fillCircle,
    drawLine,
    drawText
  };
}

function writeAtomicText(filePath, content) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, abs);
}

export function computeSocialMarketStats(payload, { nowMs } = {}) {
  const products = Array.isArray(payload?.products) ? payload.products : [];
  const events = Array.isArray(payload?.events) ? payload.events : [];
  const exchangeRates = payload?.exchangeRates || null;

  const refNowMs = Number.isFinite(nowMs)
    ? nowMs
    : Number.isFinite(Date.parse(payload?.generatedAt || ""))
      ? Date.parse(payload.generatedAt)
      : Date.now();

  const dayKey = beijingDayKey(refNowMs);
  const availableProducts = products.filter((p) => p?.status === "available");

  const regionBuckets = new Map([
    ["US", 0],
    ["HK", 0],
    ["JP", 0],
    ["SG", 0],
    ["TW", 0],
    ["EU", 0]
  ]);

  let residentialAvailable = 0;
  let cnOptAvailable = 0;
  let lowestResidential = null;
  let lowestCnOpt = null;

  for (const prod of availableProducts) {
    const profile = classifyProduct(prod);
    const cny = monthlyCny(prod, exchangeRates, refNowMs);

    if (profile.isResidential) {
      residentialAvailable += 1;
      if (Number.isFinite(cny) && cny > 0 && (!lowestResidential || cny < lowestResidential.cny)) {
        lowestResidential = { product: prod, cny };
      }
    }
    if (profile.hasCnOpt) {
      cnOptAvailable += 1;
      if (Number.isFinite(cny) && cny > 0 && (!lowestCnOpt || cny < lowestCnOpt.cny)) {
        lowestCnOpt = { product: prod, cny };
      }
    }

    const macros = macroRegionsFor(prod);
    for (const m of macros) {
      if (m === "EU" || m === "UK") {
        regionBuckets.set("EU", (regionBuckets.get("EU") || 0) + 1);
      } else if (regionBuckets.has(m)) {
        regionBuckets.set(m, (regionBuckets.get(m) || 0) + 1);
      }
    }
  }

  const dayAgoMs = refNowMs - 24 * 60 * 60 * 1000;
  const highSignal24h = selectHighSignalEvents(events).filter((ev) => {
    const ts = Date.parse(ev?.at || "");
    return Number.isFinite(ts) ? ts >= dayAgoMs : true;
  });

  const restocks24h = highSignal24h.filter((ev) => ev.type === "restock").length;
  const priceDrops24h = highSignal24h.filter((ev) => ev.type === "price").length;

  const topHighlights = [...highSignal24h]
    .sort((a, b) => providerBaseWeight(b.providerId) - providerBaseWeight(a.providerId))
    .slice(0, 4)
    .map((ev) => {
      const delta = ev.type === "price" ? formatEventDelta(ev) : null;
      return {
        id: ev.id,
        type: ev.type,
        provider: sanitizeComplianceText(ev.provider || ev.providerId || "Vendor"),
        name: sanitizeComplianceText(ev.name || ev.productId),
        region: sanitizeComplianceText(ev.region || ""),
        price: sanitizeComplianceText(ev.price || ""),
        deltaLabel: delta?.label || ""
      };
    });

  return {
    date: dayKey,
    totalSkus: products.length,
    availableSkus: availableProducts.length,
    residentialAvailable,
    cnOptAvailable,
    restocks24h,
    priceDrops24h,
    signals24h: highSignal24h.length,
    lowestResidentialCny: lowestResidential ? Number(lowestResidential.cny.toFixed(1)) : null,
    lowestResidentialPlan: lowestResidential
      ? {
          provider: sanitizeComplianceText(lowestResidential.product.provider),
          name: sanitizeComplianceText(lowestResidential.product.name),
          price: sanitizeComplianceText(lowestResidential.product.price),
          cnyMonthly: Number(lowestResidential.cny.toFixed(1))
        }
      : null,
    lowestCnOptCny: lowestCnOpt ? Number(lowestCnOpt.cny.toFixed(1)) : null,
    lowestCnOptPlan: lowestCnOpt
      ? {
          provider: sanitizeComplianceText(lowestCnOpt.product.provider),
          name: sanitizeComplianceText(lowestCnOpt.product.name),
          price: sanitizeComplianceText(lowestCnOpt.product.price),
          cnyMonthly: Number(lowestCnOpt.cny.toFixed(1))
        }
      : null,
    regionalBreakdown: Array.from(regionBuckets.entries()).map(([region, count]) => ({
      region,
      count
    })),
    topHighlights
  };
}

export function renderBattleCardPng(stats) {
  const canvas = createCanvas(CARD_WIDTH, CARD_HEIGHT);

  // Deep slate-navy background gradient
  for (let y = 0; y < CARD_HEIGHT; y += 1) {
    const t = y / CARD_HEIGHT;
    const r = Math.round(8 + t * 8);
    const g = Math.round(13 + t * 14);
    const b = Math.round(25 + t * 22);
    canvas.fillRect(0, y, CARD_WIDTH, 1, [r, g, b], 1);
  }

  // Subtle tactical grid
  for (let gx = 60; gx < CARD_WIDTH; gx += 60) {
    canvas.fillRect(gx, 0, 1, CARD_HEIGHT, [30, 41, 59], 0.32);
  }
  for (let gy = 60; gy < CARD_HEIGHT; gy += 60) {
    canvas.fillRect(0, gy, CARD_WIDTH, 1, [30, 41, 59], 0.32);
  }

  // Top & outer accent borders
  canvas.strokeRect(16, 16, CARD_WIDTH - 32, CARD_HEIGHT - 32, 2, [34, 211, 238], 0.35);
  canvas.fillRect(16, 16, CARD_WIDTH - 32, 5, [16, 185, 129], 0.95);

  // Header
  canvas.fillCircle(52, 58, 8, [16, 185, 129], 1);
  canvas.drawCircleRing(52, 58, 14, 2, [16, 185, 129], 0.45);
  canvas.drawText("VPSLD.COM // RESNODE RADAR", 78, 44, 4, [241, 245, 249]);
  canvas.drawText(`DATE ${stats.date} CST`, 870, 48, 3, [56, 189, 248]);

  // 4 KPI Metric Cards
  const kpiCards = [
    {
      label: "AVAILABLE",
      value: String(stats.availableSkus),
      sub: `OF ${stats.totalSkus} SKUS`,
      accent: [16, 185, 129]
    },
    {
      label: "ISP HOME",
      value: String(stats.residentialAvailable),
      sub: stats.lowestResidentialCny ? `FROM CNY ${Math.round(stats.lowestResidentialCny)}` : "LIVE AUDIT",
      accent: [34, 211, 238]
    },
    {
      label: "CN2 / 9929",
      value: String(stats.cnOptAvailable),
      sub: stats.lowestCnOptCny ? `FROM CNY ${Math.round(stats.lowestCnOptCny)}` : "DIRECT OPT",
      accent: [250, 204, 21]
    },
    {
      label: "24H RESTOCKS",
      value: String(stats.signals24h),
      sub: `${stats.restocks24h} UP / ${stats.priceDrops24h} DROP`,
      accent: [244, 114, 182]
    }
  ];

  kpiCards.forEach((card, i) => {
    const bx = 42 + i * 282;
    const by = 104;
    const bw = 264;
    const bh = 166;
    canvas.fillRect(bx, by, bw, bh, [15, 23, 42], 0.88);
    canvas.strokeRect(bx, by, bw, bh, 2, card.accent, 0.45);
    canvas.fillRect(bx, by, 6, bh, card.accent, 0.95);
    canvas.drawText(card.label, bx + 22, by + 22, 3, [148, 163, 184]);
    canvas.drawText(card.value, bx + 22, by + 64, 6, card.accent);
    canvas.drawText(card.sub, bx + 22, by + 128, 2, [203, 213, 225]);
  });

  // Left Bottom Panel: Regional Bar Chart
  const chartX = 42;
  const chartY = 300;
  const chartW = 680;
  const chartH = 300;
  canvas.fillRect(chartX, chartY, chartW, chartH, [15, 23, 42], 0.85);
  canvas.strokeRect(chartX, chartY, chartW, chartH, 2, [51, 65, 85], 0.8);
  canvas.drawText("REGIONAL IN-STOCK DISTRIBUTION", chartX + 24, chartY + 22, 3, [226, 232, 240]);

  const maxRegionCount = Math.max(
    1,
    ...stats.regionalBreakdown.map((item) => item.count)
  );
  stats.regionalBreakdown.forEach((row, idx) => {
    const ry = chartY + 66 + idx * 37;
    canvas.drawText(row.region, chartX + 24, ry + 4, 3, [148, 163, 184]);
    const barTrackX = chartX + 96;
    const barMaxW = 440;
    canvas.fillRect(barTrackX, ry, barMaxW, 22, [30, 41, 59], 0.9);
    const fillW = Math.max(row.count > 0 ? 8 : 0, Math.round((row.count / maxRegionCount) * barMaxW));
    const barColor = idx === 0 ? [16, 185, 129] : idx === 1 ? [34, 211, 238] : [56, 189, 248];
    if (fillW > 0) {
      canvas.fillRect(barTrackX, ry, fillW, 22, barColor, 0.92);
    }
    canvas.drawText(String(row.count), barTrackX + barMaxW + 18, ry + 4, 3, [241, 245, 249]);
  });

  // Right Bottom Panel: Tactical Radar Scope
  const radarBoxX = 748;
  const radarBoxY = 300;
  const radarBoxW = 410;
  const radarBoxH = 300;
  canvas.fillRect(radarBoxX, radarBoxY, radarBoxW, radarBoxH, [15, 23, 42], 0.85);
  canvas.strokeRect(radarBoxX, radarBoxY, radarBoxW, radarBoxH, 2, [51, 65, 85], 0.8);
  canvas.drawText("LIVE RADAR TELEMETRY", radarBoxX + 24, radarBoxY + 22, 3, [226, 232, 240]);

  const rcx = radarBoxX + 205;
  const rcy = radarBoxY + 168;
  canvas.drawCircleRing(rcx, rcy, 102, 2, [16, 185, 129], 0.55);
  canvas.drawCircleRing(rcx, rcy, 68, 2, [16, 185, 129], 0.38);
  canvas.drawCircleRing(rcx, rcy, 34, 2, [16, 185, 129], 0.28);
  canvas.fillRect(rcx - 108, rcy, 216, 1, [16, 185, 129], 0.35);
  canvas.fillRect(rcx, rcy - 108, 1, 216, [16, 185, 129], 0.35);
  canvas.drawLine(rcx, rcy, rcx + 76, rcy - 64, 3, [52, 211, 153], 0.9);

  // Deterministic radar blips
  const blips = [
    [rcx + 44, rcy - 38, [52, 211, 153]],
    [rcx - 52, rcy - 24, [34, 211, 238]],
    [rcx + 26, rcy + 48, [250, 204, 21]],
    [rcx - 30, rcy + 56, [244, 114, 182]]
  ];
  for (const [bx, by, col] of blips) {
    canvas.fillCircle(bx, by, 5, col, 0.95);
    canvas.drawCircleRing(bx, by, 10, 1.5, col, 0.45);
  }

  // Footer
  canvas.drawText(
    "121 PROVIDERS AUDITED  |  HONEST STOCK RADAR  |  HTTPS://VPSLD.COM",
    42,
    624,
    2,
    [148, 163, 184]
  );

  return encodeRgbPng(CARD_WIDTH, CARD_HEIGHT, canvas.data);
}

export function buildSocialDigestCopy(stats, payload, { siteOrigin = "https://vpsld.com" } = {}) {
  const origin = String(siteOrigin || "https://vpsld.com").replace(/\/+$/, "");
  const resPriceSnippetZh = stats.lowestResidentialPlan
    ? `原生ISP家宽最低约 ${formatCny(stats.lowestResidentialPlan.cnyMonthly)}/月起`
    : `原生ISP家宽在售 ${stats.residentialAvailable} 款`;
  const cnPriceSnippetZh = stats.lowestCnOptPlan
    ? `CN2/9929优化最低约 ${formatCny(stats.lowestCnOptPlan.cnyMonthly)}/月起`
    : `CN2/9929优化在售 ${stats.cnOptAvailable} 款`;

  const topLineZh =
    stats.topHighlights.length > 0
      ? `24h异动：${stats.topHighlights
          .slice(0, 2)
          .map((h) => `${h.provider} ${h.name}`)
          .join(" / ")}`
      : `24h新增补货 ${stats.restocks24h} 款、降价 ${stats.priceDrops24h} 款`;

  const xPostZh = [
    `📡 VPS雷达 (${stats.date}) 海外云与跨境节点现货快报`,
    `✅ 在售现货 ${stats.availableSkus}/${stats.totalSkus} 款 | ISP家宽 ${stats.residentialAvailable} 款 | 回国优化 ${stats.cnOptAvailable} 款`,
    `💡 ${resPriceSnippetZh}；${cnPriceSnippetZh}`,
    `🔔 ${topLineZh}`,
    `👉 实时库存与平替对比：${origin}/`,
    "#VPS #CrossBorder #TikTokShop #Homelab"
  ].join("\n");

  const resSnippetEn = stats.lowestResidentialCny
    ? `ISP Residential: ${stats.residentialAvailable} live (from ~CNY ${stats.lowestResidentialCny}/mo)`
    : `ISP Residential: ${stats.residentialAvailable} live`;

  const xPostEn = [
    `📡 ResNode Radar (${stats.date}) Live VPS & ISP Node Pulse`,
    `• In-Stock: ${stats.availableSkus}/${stats.totalSkus} SKUs across 121 providers`,
    `• ${resSnippetEn} | CN-Optimized: ${stats.cnOptAvailable}`,
    `• 24h Signals: ${stats.restocks24h} restocks, ${stats.priceDrops24h} price drops`,
    `Live matrix: ${origin}/`,
    "#VPS #CrossBorder #TikTokShop #Homelab"
  ].join("\n");

  const communityBrief = buildDailyCommunityBrief(payload, { siteOrigin: origin });

  return {
    date: stats.date,
    siteOrigin: origin,
    xPostZh,
    xPostEn,
    communityBrief,
    stats
  };
}

export async function sendTelegramPhoto({
  botToken,
  chatId,
  pngBuffer,
  caption = "",
  fetchImpl = globalThis.fetch
}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Global fetch is unavailable for Telegram sendPhoto");
  }
  const boundary = `----ResNodeRadarBoundary${Date.now().toString(16)}`;
  const parts = [];
  const pushField = (name, val) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${val}\r\n`,
        "utf8"
      )
    );
  };
  pushField("chat_id", String(chatId));
  if (caption) {
    pushField("caption", caption.slice(0, 1024));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="daily-battle-card.png"\r\nContent-Type: image/png\r\n\r\n`,
      "utf8"
    )
  );
  parts.push(pngBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));

  const body = Buffer.concat(parts);
  const response = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
    method: "POST",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`
    },
    body
  });
  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok || parsed?.ok === false) {
    throw new Error(`Telegram sendPhoto failed: ${parsed?.description || response.status}`);
  }
  return parsed;
}

export async function generateSocialDigest({
  inputPath = join(projectRoot, "data/products.json"),
  outDir = join(projectRoot, "data/social"),
  siteOrigin = process.env.SITE_ORIGIN || "https://vpsld.com",
  pushTg = false,
  botToken = process.env.TG_BOT_TOKEN || "",
  adminChatId = process.env.TG_ADMIN_CHAT_ID || "",
  nowMs = undefined,
  fetchImpl = globalThis.fetch
} = {}) {
  const payload = JSON.parse(readFileSync(resolve(inputPath), "utf8"));
  const stats = computeSocialMarketStats(payload, { nowMs });
  const pngBuffer = renderBattleCardPng(stats);
  const digest = buildSocialDigestCopy(stats, payload, { siteOrigin });

  const resolvedOutDir = resolve(outDir);
  mkdirSync(resolvedOutDir, { recursive: true });

  const pngPath = join(resolvedOutDir, "daily-battle-card.png");
  const jsonPath = join(resolvedOutDir, "digest.json");
  const mdPath = join(resolvedOutDir, "digest.md");

  writeAtomicText(pngPath, pngBuffer);
  writeAtomicText(jsonPath, `${JSON.stringify(digest, null, 2)}\n`);

  const markdown = [
    `# VPS雷达 社媒战报与社群早报 (${digest.date})`,
    "",
    "## X (Twitter) 中文战报",
    "```text",
    digest.xPostZh,
    "```",
    "",
    "## X (Twitter) English Post",
    "```text",
    digest.xPostEn,
    "```",
    "",
    "## 微信 / QQ 社群合规早报",
    "```text",
    digest.communityBrief,
    "```",
    ""
  ].join("\n");
  writeAtomicText(mdPath, markdown);

  let telegramSent = false;
  if (pushTg && botToken && adminChatId) {
    await sendTelegramPhoto({
      botToken,
      chatId: adminChatId,
      pngBuffer,
      caption: digest.xPostZh,
      fetchImpl
    });
    telegramSent = true;
  }

  return {
    pngPath,
    jsonPath,
    mdPath,
    pngBytes: pngBuffer.length,
    telegramSent,
    digest
  };
}

function parseSocialCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    inputPath: join(projectRoot, "data/products.json"),
    outDir: join(projectRoot, "data/social"),
    siteOrigin: process.env.SITE_ORIGIN || "https://vpsld.com",
    pushTg: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--input" && argv[i + 1]) opts.inputPath = resolve(argv[++i]);
    else if (arg === "--out-dir" && argv[i + 1]) opts.outDir = resolve(argv[++i]);
    else if (arg === "--site-origin" && argv[i + 1]) opts.siteOrigin = argv[++i];
    else if (arg === "--push-tg") opts.pushTg = true;
  }
  return opts;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const cliOpts = parseSocialCliArgs();
  generateSocialDigest(cliOpts)
    .then((res) => {
      console.log(
        `[social-digest] Generated ${res.pngPath} (${res.pngBytes} bytes), ${res.jsonPath}, ${res.mdPath} (pushTg=${res.telegramSent})`
      );
    })
    .catch((err) => {
      console.error(`[social-digest] Fatal error: ${err?.message || err}`);
      process.exitCode = 1;
    });
}
