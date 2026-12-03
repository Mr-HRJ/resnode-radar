import { open, stat } from "node:fs/promises";
import { LatestPointerSchema } from "@resnode-radar/contracts/schemas";

/**
 * Non-blocking async reader for `data/v2/latest.json` with atomic fd-stat/TTL caching.
 * Never touches SQLite or blocks the HTTP main event loop, and computes cache signatures
 * strictly from the opened file handle so atomic replacements between stat() and open()
 * can never cache pointer B under pointer A's inode signature.
 */
export function createPulseReader({
  latestJsonPath = "data/v2/latest.json",
  ttlMs = 500,
  fsOps = null
} = {}) {
  const statFn = fsOps?.stat || stat;
  const openFn = fsOps?.open || open;
  let cachedPointer = null;
  let cachedFileSig = "";
  let lastCheckedMs = 0;
  let inFlightCheck = null;

  async function refreshOrRead() {
    const now = Date.now();
    if (cachedPointer && ttlMs > 0 && now - lastCheckedMs < ttlMs) {
      return cachedPointer;
    }
    try {
      if (cachedPointer) {
        const st = await statFn(latestJsonPath);
        const fastSig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
        if (fastSig === cachedFileSig) {
          lastCheckedMs = now;
          return cachedPointer;
        }
      }
      const fh = await openFn(latestJsonPath, "r");
      let openedStat;
      let raw;
      try {
        openedStat = await fh.stat();
        raw = await fh.readFile({ encoding: "utf8" });
      } finally {
        await fh.close();
      }
      const parsed = LatestPointerSchema.parse(JSON.parse(raw));
      cachedPointer = parsed;
      cachedFileSig = `${openedStat.dev}:${openedStat.ino}:${openedStat.size}:${openedStat.mtimeMs}`;
      lastCheckedMs = now;
      return parsed;
    } catch (err) {
      cachedPointer = null;
      cachedFileSig = "";
      lastCheckedMs = 0;
      if (err?.code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  return function readPulsePointer() {
    if (cachedPointer && ttlMs > 0 && Date.now() - lastCheckedMs < ttlMs) {
      return Promise.resolve(cachedPointer);
    }
    if (inFlightCheck) {
      return inFlightCheck;
    }
    const run = refreshOrRead().finally(() => {
      if (inFlightCheck === run) {
        inFlightCheck = null;
      }
    });
    inFlightCheck = run;
    return run;
  };
}
