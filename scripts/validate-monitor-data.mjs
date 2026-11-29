import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  validateMonitorPayload,
  validateV2PublishedData
} from "../apps/collector/src/validate.js";

export { validateMonitorPayload, validateV2PublishedData };

function isDirectEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === metaUrl;
  }
}

export function resolveMonitorDataPaths(env = process.env, cwd = process.cwd()) {
  const configuredDataDir = resolve(cwd, env.MONITOR_DATA_DIR || "data");
  const defaultProdOutput = join(configuredDataDir, "products.json");
  const outPath = env.MONITOR_OUTPUT ? resolve(cwd, env.MONITOR_OUTPUT) : defaultProdOutput;
  const isDefaultProdOutput = outPath === defaultProdOutput;
  const dataDir = isDefaultProdOutput ? configuredDataDir : dirname(outPath);
  return { outPath, dataDir, isDefaultProdOutput };
}

export function parseMonitorOnlyIds(raw = "") {
  return new Set(
    String(raw ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean)
  );
}

if (isDirectEntrypoint(import.meta.url)) {
  try {
    const { outPath, dataDir } = resolveMonitorDataPaths(process.env, process.cwd());
    const v1Bytes = readFileSync(outPath);
    const payload = JSON.parse(v1Bytes.toString("utf8"));
    const sourcesPath = existsSync("monitor/sources.json")
      ? "monitor/sources.json"
      : new URL("../apps/collector/config/sources.json", import.meta.url);
    const sources = JSON.parse(readFileSync(sourcesPath, "utf8"));
    const only = parseMonitorOnlyIds(process.env.MONITOR_ONLY);
    const errors = [
      ...validateMonitorPayload(payload, {
        expectedSourceIds: sources
          .filter((s) => !only.size || only.has(s.id))
          .map((s) => s.id)
      }),
      ...(!only.size
        ? validateV2PublishedData({
            dataDir,
            fullPayload: payload,
            v1Bytes,
            v1OutputPath: outPath
          })
        : [])
    ];
    for (const error of errors) console.error(error);
    if (errors.length) process.exitCode = 1;
    else {
      console.log(
        `Validated ${payload.products.length} monitor records and ${payload.events.length} events`
      );
    }
  } catch (error) {
    console.error(`Monitor data validation failed: ${error.message}`);
    process.exitCode = 1;
  }
}
