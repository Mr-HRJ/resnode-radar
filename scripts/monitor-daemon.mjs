import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseDaemonArgs, startMonitorDaemon } from "../apps/collector/src/daemon.js";

export * from "../apps/collector/src/daemon.js";

function isDirectEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === metaUrl;
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  const opts = parseDaemonArgs();
  const invokedRoot = dirname(dirname(resolve(process.argv[1])));
  const shutdownController = new AbortController();
  let handle = null;
  let shuttingDown = false;

  const shutdown = async () => {
    if (!shutdownController.signal.aborted) {
      shutdownController.abort(new Error("Received termination signal"));
    }
    if (shuttingDown || !handle) return;
    shuttingDown = true;
    try {
      await handle.stop();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  handle = await startMonitorDaemon(opts, {
    cwd: invokedRoot,
    shutdownSignal: shutdownController.signal
  });
  if (shutdownController.signal.aborted) {
    await shutdown();
  } else if (opts.once && handle.state.lastError) {
    process.exitCode = 1;
  }
}
