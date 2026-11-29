import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCollection } from "../apps/collector/src/runner.js";

export * from "../apps/collector/src/runner.js";

function isDirectEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === metaUrl;
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  await runCollection({
    cwd: process.cwd(),
    env: process.env,
    argv: process.argv.slice(2),
    logger: console
  });
}
