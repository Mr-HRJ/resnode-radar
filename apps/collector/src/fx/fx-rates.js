import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { timestampMs } from "../events/radar-events.js";
import { readResponseTextWithCap } from "../transport/safe-fetch.js";

export const ecbDailyUrl = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
export const FX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const sourceUrl =
  "https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html";

function validDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function isFxDateFresh(snapshot, nowMs = Date.now(), maxAgeMs = FX_MAX_AGE_MS) {
  if (!snapshot || !validDay(snapshot.date) || !Number.isFinite(nowMs)) return false;
  const refDateMs = Date.parse(`${snapshot.date}T00:00:00.000Z`);
  if (!Number.isFinite(refDateMs)) return false;
  const ageMs = nowMs - refDateMs;
  return ageMs >= -86_400_000 && ageMs <= maxAgeMs;
}

export function isFxSnapshot(value, now = Date.now()) {
  if (
    !value ||
    value.base !== "CNY" ||
    !validDay(value.date) ||
    !Number.isFinite(now) ||
    value.date > new Date(now).toISOString().slice(0, 10) ||
    !value.rates ||
    typeof value.rates !== "object" ||
    Array.isArray(value.rates)
  ) {
    return false;
  }
  if (value.rates.CNY !== 1 || !(value.rates.USD > 0) || !(value.rates.EUR > 0)) return false;
  if (
    !Object.entries(value.rates).every(
      ([code, rate]) => /^[A-Z]{3}$/.test(code) && Number.isFinite(rate) && rate > 0
    )
  ) {
    return false;
  }
  try {
    const url = new URL(value.sourceUrl);
    if (url.protocol !== "https:" || url.username || url.password) return false;
  } catch {
    return false;
  }
  if (
    value.fetchedAt !== undefined &&
    (!Number.isFinite(timestampMs(value.fetchedAt)) ||
      timestampMs(value.fetchedAt) > now ||
      value.date > new Date(timestampMs(value.fetchedAt)).toISOString().slice(0, 10))
  ) {
    return false;
  }
  return true;
}

export function parseEcbRates(xml) {
  const perEuro = { EUR: 1 };
  let date;
  for (const [, attributes] of String(xml).matchAll(/<Cube\b([^<>]*?)\/?\s*>/g)) {
    const attrs = {};
    const attributePattern = /([\w:-]+)\s*=\s*(['"])(.*?)\2/g;
    if (attributes.replace(attributePattern, "").trim()) {
      throw new Error("ECB contains malformed XML attributes");
    }
    for (const [, name, , value] of attributes.matchAll(attributePattern)) {
      if (Object.hasOwn(attrs, name)) throw new Error(`ECB contains duplicate ${name} attributes`);
      attrs[name] = value;
    }
    if (Object.hasOwn(attrs, "time")) {
      if (date || !validDay(attrs.time)) {
        throw new Error("ECB reference date is invalid or ambiguous");
      }
      date = attrs.time;
    }
    if (Object.hasOwn(attrs, "currency") || Object.hasOwn(attrs, "rate")) {
      if (
        !/^[A-Z]{3}$/.test(attrs.currency ?? "") ||
        !/^\d+(?:\.\d+)?$/.test(attrs.rate ?? "") ||
        !Number.isFinite(Number(attrs.rate)) ||
        Number(attrs.rate) <= 0 ||
        Object.hasOwn(perEuro, attrs.currency)
      ) {
        throw new Error("ECB contains an invalid or duplicate currency rate");
      }
      perEuro[attrs.currency] = Number(attrs.rate);
    }
  }
  if (!date || !perEuro.CNY || !perEuro.USD) {
    throw new Error("ECB reference rates are missing the date, CNY or USD");
  }
  const snapshot = {
    base: "CNY",
    date,
    source: "European Central Bank euro foreign exchange reference rates",
    sourceUrl,
    rates: Object.fromEntries(
      Object.entries(perEuro).map(([code, rate]) => [
        code,
        Number((perEuro.CNY / rate).toPrecision(12))
      ])
    )
  };
  if (!isFxSnapshot(snapshot)) throw new Error("ECB produced invalid rebased rates");
  return snapshot;
}

export function resolveFxFilePath({ env = process.env, cwd = process.cwd() } = {}) {
  const explicitFxFile =
    typeof env?.MONITOR_FX_FILE === "string" ? env.MONITOR_FX_FILE.trim() : "";
  if (explicitFxFile) {
    return resolve(cwd, explicitFxFile);
  }
  const configuredDataDir =
    typeof env?.MONITOR_DATA_DIR === "string" ? env.MONITOR_DATA_DIR.trim() : "";
  if (configuredDataDir) {
    return join(resolve(cwd, configuredDataDir), "fx.json");
  }
  return join(resolve(cwd), "data/fx.json");
}

export function readFxSnapshot(filePath = resolveFxFilePath(), logger = console) {
  try {
    const snapshot = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isFxSnapshot(snapshot)) throw new Error("invalid FX snapshot");
    return snapshot;
  } catch (error) {
    if (error.code !== "ENOENT") logger.warn(`Ignoring ${filePath}: ${error.message}`);
    return null;
  }
}

export async function updateRates({
  filePath,
  cwd = process.cwd(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = new Date().toISOString(),
  logger = console
} = {}) {
  const targetFilePath = filePath ?? resolveFxFilePath({ env, cwd });
  const previous = readFxSnapshot(targetFilePath, logger);
  const nowMs = timestampMs(now);
  try {
    if (!Number.isFinite(nowMs)) throw new Error("Invalid FX fetch timestamp");
    const response = await fetchImpl(ecbDailyUrl, {
      headers: { accept: "application/xml" },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error(`ECB returned HTTP ${response.status}`);
    const body = await readResponseTextWithCap(response, 2 * 1024 * 1024);
    const snapshot = { ...parseEcbRates(body), fetchedAt: now };
    if (!isFxSnapshot(snapshot, Math.max(Date.now(), nowMs))) {
      throw new Error("ECB returned rates dated after the fetch timestamp");
    }
    if (previous && snapshot.date < previous.date) {
      const staleError = `ECB returned an older reference date (${snapshot.date} < ${previous.date})`;
      logger.warn(
        `ECB update stale: ${staleError}. Keeping reference rates dated ${previous.date}.`
      );
      return { updated: false, stale: true, snapshot: previous, error: staleError };
    }
    if (!isFxDateFresh(snapshot, nowMs)) {
      const staleError = `ECB returned stale reference date (${snapshot.date}, older than 7 days)`;
      logger.warn(
        `ECB update stale: ${staleError}. ${
          previous ? `Keeping reference rates dated ${previous.date}.` : "No fresh reference rates available."
        }`
      );
      return { updated: false, stale: true, snapshot: previous, error: staleError };
    }
    mkdirSync(dirname(resolve(targetFilePath)), { recursive: true });
    const tempFxPath = `${targetFilePath}.${process.pid}.tmp`;
    writeFileSync(tempFxPath, `${JSON.stringify(snapshot, null, 2)}\n`);
    renameSync(tempFxPath, targetFilePath);
    logger.log(`Wrote ${targetFilePath} with ECB reference rates for ${snapshot.date}`);
    return { updated: true, stale: false, snapshot };
  } catch (error) {
    logger.warn(
      `ECB update failed: ${error.message}. ${
        previous ? `Keeping reference rates dated ${previous.date}.` : "No reference rates available."
      }`
    );
    const cacheStale = Boolean(previous && Number.isFinite(nowMs) && !isFxDateFresh(previous, nowMs));
    return { updated: false, stale: cacheStale, snapshot: previous, error: error.message };
  }
}
