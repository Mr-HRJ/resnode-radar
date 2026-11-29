import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { updateRates } from "../apps/collector/src/fx/fx-rates.js";

export * from "../apps/collector/src/fx/fx-rates.js";

function isDirectEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === metaUrl;
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  await updateRates({
    cwd: process.cwd(),
    env: process.env
  });
}
