import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { extname, resolve, sep } from "node:path";

const ALLOWED_LOCAL_DATA_PATTERNS = [
  /^data\/products\.json$/,
  /^data\/v2\/(?:latest|events)\.json$/,
  /^data\/snapshots\/[A-Za-z0-9][A-Za-z0-9._-]{0,119}\/snapshot\.json$/,
  /^data\/snapshots\/[A-Za-z0-9][A-Za-z0-9._-]{0,119}\/audit\/[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.json$/,
  /^data\/community\/[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.(?:json|png)$/
];

export function isAllowedLocalDataPath(relPath) {
  if (typeof relPath !== "string" || !relPath) return false;
  if (relPath.includes("\0") || relPath.includes("\\") || relPath.includes("..")) {
    return false;
  }
  const segments = relPath.split("/");
  if (segments.some((seg) => !seg || seg.startsWith("."))) {
    return false;
  }
  return ALLOWED_LOCAL_DATA_PATTERNS.some((pattern) => pattern.test(relPath));
}

export function createLocalDataHandler(rootDir) {
  const dataDir = resolve(rootDir, "data");
  return (req, res, next) => {
    const rawUrlPath = (req.url || "").split("?")[0];
    if (!rawUrlPath.startsWith("/data/")) return next();

    if (req.method && req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.end("Method Not Allowed");
      return;
    }

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(rawUrlPath);
    } catch {
      res.statusCode = 400;
      res.end("Bad Request");
      return;
    }

    const rel = decodedPath.replace(/^\/+/, "");
    if (!isAllowedLocalDataPath(rel)) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    let realDataRoot;
    try {
      const rootStat = lstatSync(dataDir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
      realDataRoot = realpathSync(dataDir);
    } catch (err) {
      if (err?.code === "ENOENT") return next();
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    const subRel = rel.slice("data/".length);
    const candidate = resolve(realDataRoot, subRel);
    if (!candidate.startsWith(`${realDataRoot}${sep}`)) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    // Check every intermediate directory segment with lstatSync first so symlinked
    // (including dangling symlink) directories are rejected with 403 immediately.
    const subParts = subRel.split("/");
    let walkPath = realDataRoot;
    for (let i = 0; i < subParts.length - 1; i += 1) {
      walkPath = resolve(walkPath, subParts[i]);
      try {
        const dirStat = lstatSync(walkPath);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          res.statusCode = 403;
          res.end("Forbidden");
          return;
        }
      } catch (err) {
        if (err?.code === "ENOENT") return next();
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
    }

    // Check lstatSync(candidate) BEFORE realpathSync so even dangling symlinks return 403 immediately.
    let candidateStat;
    try {
      candidateStat = lstatSync(candidate);
    } catch (err) {
      if (err?.code === "ENOENT") return next();
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }
    if (candidateStat.isSymbolicLink() || !candidateStat.isFile()) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    let realTarget;
    try {
      realTarget = realpathSync(candidate);
      // Reject any symlink anywhere along intermediate directories or leaf file
      if (realTarget !== candidate || !realTarget.startsWith(`${realDataRoot}${sep}`)) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
    } catch {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    const ext = extname(realTarget).toLowerCase();
    res.setHeader(
      "Content-Type",
      ext === ".json"
        ? "application/json; charset=utf-8"
        : ext === ".png"
          ? "image/png"
          : "application/octet-stream"
    );
    res.setHeader("Cache-Control", "no-store");
    res.end(req.method === "HEAD" ? undefined : readFileSync(realTarget));
  };
}
