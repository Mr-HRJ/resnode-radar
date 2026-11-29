#!/usr/bin/env bash
# Zero-downtime cutover helper for VPS雷达 v2 architecture on Ubuntu VPS.
# Usage: sudo ./deploy/vps/cutover.sh /opt/resnode-radar/releases/<new-release>
set -euo pipefail
umask 022

NEW_RELEASE="${1:-}"
if [[ -z "$NEW_RELEASE" || ! -d "$NEW_RELEASE" ]]; then
  echo "Usage: $0 /opt/resnode-radar/releases/<new-release>" >&2
  exit 1
fi

if [[ "${BASH_SOURCE[0]:-}" == /dev/fd/* && -n "${_RESNODE_SCRIPT_PATH:-}" ]]; then
  SCRIPT_PATH="$_RESNODE_SCRIPT_PATH"
  SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH" 9>&- 8>&- 7>&-)" && pwd -P)"
else
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}" 9>&- 8>&- 7>&-)" && pwd -P)"
  SCRIPT_PATH="$SCRIPT_DIR/$(basename "${BASH_SOURCE[0]}" 9>&- 8>&- 7>&-)"
fi
SCRIPT_REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd -P)"

NODE_BIN="${NODE_BIN:-/opt/resnode-radar/node/bin/node}"
SHARED_DATA="${SHARED_DATA:-/var/lib/resnode-radar/data}"
SHARED_STATIC="${SHARED_STATIC:-/var/lib/resnode-radar/static}"
CURRENT_LINK="${CURRENT_LINK:-/opt/resnode-radar/current}"
RUN_AS_USER="${RUN_AS_USER-resnode-radar}"
SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"
NGINX_BIN="${NGINX_BIN:-nginx}"
# Default unconditionally to v2 /api/v1/pulse; set STATS_HEALTH_URL="" or "off" only in offline unit tests
STATS_HEALTH_URL="${STATS_HEALTH_URL-http://127.0.0.1:18920/api/v1/pulse}"

run_as_collector() {
  if [[ -n "$RUN_AS_USER" && "$(id -un 9>&- 8>&- 7>&-)" != "$RUN_AS_USER" ]]; then
    sudo -u "$RUN_AS_USER" "$@" 9>&- 8>&- 7>&-
  else
    "$@" 9>&- 8>&- 7>&-
  fi
}

ACTIVE_SUPERVISOR_PID=""
run_supervised() {
  local work_dir="$1"
  shift
  local parent_pid="$$"
  local rc=0
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import os, select, signal, subprocess, sys, time
parent_pid = int(sys.argv[1])
work_dir = sys.argv[2]
cmd = sys.argv[3:]
for fd in (7, 9):
    try:
        os.set_inheritable(fd, False)
    except OSError:
        pass
has_pipe = False
try:
    os.fstat(7)
    has_pipe = True
except OSError:
    has_pipe = False
proc = None
abort_requested = False
def kill_child_group():
    global abort_requested
    abort_requested = True
    if proc is None:
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        proc.kill()
    except OSError:
        pass
def on_sig(_signum, _frame):
    kill_child_group()
signal.signal(signal.SIGTERM, on_sig)
signal.signal(signal.SIGINT, on_sig)
signal.signal(signal.SIGHUP, on_sig)
if abort_requested or os.getppid() != parent_pid:
    sys.exit(143)
proc = subprocess.Popen(cmd, cwd=work_dir, start_new_session=True, close_fds=True)
if abort_requested or os.getppid() != parent_pid:
    kill_child_group()
    proc.wait()
    sys.exit(143)
while True:
    rc = proc.poll()
    if rc is not None:
        if abort_requested:
            sys.exit(143)
        sys.exit(rc if rc >= 0 else 128 - rc)
    if os.getppid() != parent_pid:
        kill_child_group()
        proc.wait()
        sys.exit(143)
    if has_pipe:
        try:
            r, _, _ = select.select([7], [], [], 0.02)
            if r:
                chunk = os.read(7, 1)
                if chunk == b"":
                    kill_child_group()
                    proc.wait()
                    sys.exit(143)
        except OSError:
            kill_child_group()
            proc.wait()
            sys.exit(143)
    else:
        time.sleep(0.02)
' "$parent_pid" "$work_dir" "$@" 8>&- &
  else
    "$NODE_BIN" -e '
const { spawn } = require("node:child_process");
const parentPid = Number(process.argv[1]);
const workDir = process.argv[2];
const cmd = process.argv[3];
const args = process.argv.slice(4);
let abortRequested = false;
let child = null;
const killChildGroup = () => {
  abortRequested = true;
  if (!child || !child.pid) return;
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
  try { process.kill(child.pid, "SIGKILL"); } catch {}
};
process.on("SIGTERM", killChildGroup);
process.on("SIGINT", killChildGroup);
process.on("SIGHUP", killChildGroup);
if (abortRequested || process.ppid !== parentPid) process.exit(143);
// Keep FD 9 (deployment lock) held by THIS supervisor until child is completely reaped,
// while closing FDs 7/8/9 strictly inside the child before exec!
child = spawn("/bin/sh", ["-c", "exec 9>&- 8>&- 7>&-; exec \"$@\"", "_", cmd, ...args], {
  cwd: workDir,
  stdio: ["inherit", "inherit", "inherit"],
  detached: true
});
if (abortRequested || process.ppid !== parentPid) killChildGroup();
const timer = setInterval(() => {
  if (process.ppid !== parentPid) {
    killChildGroup();
    return;
  }
  try { process.kill(parentPid, 0); } catch (e) { if (e && e.code === "ESRCH") killChildGroup(); }
}, 5);
timer.unref();
child.on("error", (err) => { console.error(err?.message || err); process.exit(127); });
child.on("exit", (code, sig) => {
  clearInterval(timer);
  if (abortRequested) process.exit(143);
  if (sig) process.exit(128);
  process.exit(code ?? 1);
});
' "$parent_pid" "$work_dir" "$@" 8>&- &
  fi
  ACTIVE_SUPERVISOR_PID=$!
  wait "$ACTIVE_SUPERVISOR_PID" || rc=$?
  ACTIVE_SUPERVISOR_PID=""
  return "$rc"
}

run_as_collector_supervised() {
  local work_dir="$1"
  shift
  if [[ -n "$RUN_AS_USER" && "$(id -un 9>&- 8>&- 7>&-)" != "$RUN_AS_USER" ]]; then
    run_supervised "$work_dir" sudo -u "$RUN_AS_USER" /bin/sh -c 'umask 022; exec "$@"' _ "$@"
  else
    run_supervised "$work_dir" "$@"
  fi
}

pointer_is_v1_fallback() {
  local ptr_file="$1"
  "$NODE_BIN" -e '
const fs = require("node:fs");
try {
  const ptr = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.exit(ptr && typeof ptr === "object" && !Array.isArray(ptr) && ptr.mode === "v1-fallback" ? 0 : 1);
} catch {
  process.exit(1);
}
' "$ptr_file" 9>&- 8>&- 7>&- 2>/dev/null
}

pointer_matches_v1_sha() {
  local ptr_file="$1"
  local expected_sha="$2"
  [[ -n "$expected_sha" ]] || return 1
  "$NODE_BIN" -e '
const fs = require("node:fs");
try {
  const ptr = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.exit(ptr && typeof ptr === "object" && !Array.isArray(ptr) && typeof ptr.v1Sha256 === "string" && ptr.v1Sha256 === process.argv[2] ? 0 : 1);
} catch {
  process.exit(1);
}
' "$ptr_file" "$expected_sha" 9>&- 8>&- 7>&- 2>/dev/null
}

resolve_contracts_entry_path() {
  if [[ -n "${REAL_NEW_RELEASE:-}" && -f "$REAL_NEW_RELEASE/packages/contracts/src/index.js" ]]; then
    printf '%s\n' "$REAL_NEW_RELEASE/packages/contracts/src/index.js"
  else
    printf '%s\n' "$SCRIPT_REPO_ROOT/packages/contracts/src/index.js"
  fi
}

ensure_shared_parent_traversable() {
  local parent_dir="$1"
  "$NODE_BIN" -e '
const fs = require("node:fs");
const p = process.argv[1];
const st = fs.statSync(p);
if (!st.isDirectory()) throw new Error(`Shared parent is not a directory: ${p}`);
if ((st.mode & 0o055) !== 0o055) {
  try { fs.chmodSync(p, (st.mode & 0o777) | 0o755); } catch {}
}
const after = fs.statSync(p);
if ((after.mode & 0o001) === 0) {
  throw new Error(`Shared parent directory ${p} is not world-traversable for Nginx (mode ${(after.mode & 0o777).toString(8)})`);
}
' "$parent_dir" 9>&- 8>&- 7>&-
}

ensure_nginx_public_permissions() {
  local data_dir="$1"
  local parent_dir
  parent_dir="$(dirname "$data_dir" 9>&- 8>&- 7>&-)" || return 1
  ensure_shared_parent_traversable "$parent_dir" || return 1
  local repair_script='
const fs = require("node:fs");
const path = require("node:path");
const dataDir = process.argv[1];
const ensureDir = (p, required = false) => {
  let st;
  try { st = fs.lstatSync(p); } catch (err) {
    if (!required && err && err.code === "ENOENT") return false;
    throw err;
  }
  if (!st.isDirectory()) return false;
  if ((st.mode & 0o055) !== 0o055) {
    fs.chmodSync(p, (st.mode & 0o777) | 0o755);
  }
  const after = fs.lstatSync(p);
  if ((after.mode & 0o005) !== 0o005) {
    throw new Error(`Public directory ${p} is not Nginx-traversable/readable (mode ${(after.mode & 0o777).toString(8)})`);
  }
  return true;
};
const ensureFile = (p, required = false) => {
  let st;
  try { st = fs.lstatSync(p); } catch (err) {
    if (!required && err && err.code === "ENOENT") return;
    throw err;
  }
  if (!st.isFile()) return;
  if ((st.mode & 0o044) !== 0o044) {
    fs.chmodSync(p, (st.mode & 0o777) | 0o644);
  }
  const after = fs.lstatSync(p);
  if ((after.mode & 0o004) === 0) {
    throw new Error(`Public file ${p} is not Nginx-readable (mode ${(after.mode & 0o777).toString(8)})`);
  }
};
const walkPublicTree = (dirPath) => {
  if (!ensureDir(dirPath, false)) return;
  for (const name of fs.readdirSync(dirPath)) {
    if (name.startsWith(".")) continue;
    const full = path.join(dirPath, name);
    let st;
    try { st = fs.lstatSync(full); } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walkPublicTree(full);
    } else if (st.isFile()) {
      ensureFile(full, true);
    }
  }
};
ensureDir(dataDir, true);
ensureDir(path.join(dataDir, "v2"), false);
ensureFile(path.join(dataDir, "products.json"), true);
ensureFile(path.join(dataDir, "products.json.gz"), false);
ensureFile(path.join(dataDir, "fx.json"), false);
ensureFile(path.join(dataDir, "v2", "latest.json"), false);
walkPublicTree(path.join(dataDir, "snapshots"));
'
  if [[ -n "$RUN_AS_USER" && "$(id -un 9>&- 8>&- 7>&-)" != "$RUN_AS_USER" ]]; then
    if ! run_as_collector "$NODE_BIN" -e "$repair_script" "$data_dir" 2>/dev/null; then
      "$NODE_BIN" -e "$repair_script" "$data_dir" 9>&- 8>&- 7>&- || return 1
    fi
  else
    "$NODE_BIN" -e "$repair_script" "$data_dir" 9>&- 8>&- 7>&- || return 1
  fi
}

verify_v2_state_as_collector() {
  local data_dir="$1"
  local check_v1_parity="${2:-1}"
  local contracts_path
  contracts_path="$(resolve_contracts_entry_path)" || return 1
  run_as_collector "$NODE_BIN" --input-type=module -e '
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

const [dataDir, checkV1ParityRaw, contractsPath] = process.argv.slice(1);
const checkV1Parity = checkV1ParityRaw !== "0";
const { LatestPointerSchema, CompactSnapshotSchema, SourceAuditSchema, decodeCompactSnapshot } = await import(pathToFileURL(contractsPath).href);
const isValidIso = (v) => {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(v);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), h = Number(m[4]), mi = Number(m[5]), s = Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return false;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return false;
  const utc = new Date(Date.UTC(y, mo - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d) return false;
  return Number.isFinite(Date.parse(v));
};
const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const assertNginxDir = (p, label) => {
  const st = fs.lstatSync(p);
  if (!st.isDirectory()) throw new Error(`${label} is not a directory`);
  if ((st.mode & 0o005) !== 0o005) throw new Error(`${label} is not Nginx-traversable/readable (mode ${(st.mode & 0o777).toString(8)})`);
};
const assertNginxFile = (p, label) => {
  const st = fs.lstatSync(p);
  if (!st.isFile()) throw new Error(`${label} is not a regular file`);
  if ((st.mode & 0o004) === 0) throw new Error(`${label} is not Nginx-readable (mode ${(st.mode & 0o777).toString(8)})`);
};
if ((fs.statSync(path.dirname(dataDir)).mode & 0o001) === 0) {
  throw new Error("Shared parent directory is not Nginx-traversable");
}
assertNginxDir(dataDir, "shared data directory");
const v2Dir = path.join(dataDir, "v2");
const latestPath = path.join(v2Dir, "latest.json");
const productsPath = path.join(dataDir, "products.json");
fs.accessSync(v2Dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
assertNginxDir(v2Dir, "v2 directory");
assertNginxFile(latestPath, "v2/latest.json");
const ptr = LatestPointerSchema.parse(JSON.parse(fs.readFileSync(latestPath, "utf8")));
if (ptr.mode !== "v2") throw new Error(`Expected mode=v2 pointer, got ${ptr.mode}`);
if (!isValidIso(ptr.generatedAt)) throw new Error("Invalid generatedAt in v2/latest.json");
if (!isValidIso(ptr.publishedAt)) throw new Error("Invalid publishedAt in v2/latest.json");
const expectedSnapRel = `data/snapshots/${ptr.snapshotId}/snapshot.json`;
const expectedAuditRel = `data/snapshots/${ptr.snapshotId}/audit`;
if (ptr.snapshotPath !== expectedSnapRel || ptr.auditDirPath !== expectedAuditRel) {
  throw new Error("Unexpected snapshotPath or auditDirPath in v2/latest.json");
}
assertNginxFile(productsPath, "products.json");
const v1Bytes = fs.readFileSync(productsPath);
const v1Sha = crypto.createHash("sha256").update(v1Bytes).digest("hex");
let v1Doc = null;
if (checkV1Parity) {
  if (ptr.v1Sha256 !== v1Sha) throw new Error("v2/latest.json v1Sha256 does not match products.json");
  const v1GzPath = `${productsPath}.gz`;
  assertNginxFile(v1GzPath, "products.json.gz");
  if (!zlib.gunzipSync(fs.readFileSync(v1GzPath)).equals(v1Bytes)) {
    throw new Error("products.json.gz missing or mismatched");
  }
  v1Doc = JSON.parse(v1Bytes.toString("utf8"));
  const isV1Valid = (payload) => {
    if (!isPlainObj(payload) || payload.schemaVersion !== 1 || isPlainObj(payload.sources) || typeof payload.generatedAt !== "string" || !Number.isFinite(Date.parse(payload.generatedAt)) || !Array.isArray(payload.products) || payload.products.length === 0) return false;
    const ids = new Set();
    for (const r of payload.products) {
      if (!isPlainObj(r) || typeof r.id !== "string" || !r.id.trim() || ids.has(r.id) || !["available", "unavailable", "unknown", "blocked", "error"].includes(r.status)) return false;
      ids.add(r.id);
    }
    return payload.events === undefined || (Array.isArray(payload.events) && payload.events.every((e) => isPlainObj(e) && typeof e.productId === "string" && ["restock", "soldout", "price"].includes(e.type) && typeof e.at === "string" && Number.isFinite(Date.parse(e.at))));
  };
  if (!isV1Valid(v1Doc)) {
    throw new Error("Baseline products.json failed browser v1 schema validation");
  }
}
const snapshotsRoot = path.join(dataDir, "snapshots");
assertNginxDir(snapshotsRoot, "snapshots directory");
const snapDir = path.join(snapshotsRoot, ptr.snapshotId);
assertNginxDir(snapDir, `snapshot directory ${ptr.snapshotId}`);
const snapPath = path.join(snapDir, "snapshot.json");
assertNginxFile(snapPath, `snapshot body ${snapPath}`);
const snapBytes = fs.readFileSync(snapPath);
const snap = CompactSnapshotSchema.parse(JSON.parse(snapBytes.toString("utf8")));
decodeCompactSnapshot(snap);
if (snap.snapshotId !== ptr.snapshotId || snap.v1Sha256 !== ptr.v1Sha256) {
  throw new Error("snapshot.json metadata mismatch");
}
if (!isValidIso(snap.generatedAt) || !isValidIso(snap.publishedAt)) {
  throw new Error("snapshot.json has invalid ISO timestamps");
}
const snapGzPath = `${snapPath}.gz`;
assertNginxFile(snapGzPath, "snapshot.json.gz");
if (!zlib.gunzipSync(fs.readFileSync(snapGzPath)).equals(snapBytes)) {
  throw new Error("snapshot.json.gz missing or mismatched");
}
const auditDir = path.join(snapDir, "audit");
assertNginxDir(auditDir, "audit directory");
if (snap.summary.total !== snap.products.length) {
  throw new Error(`Compact snapshot summary.total (${snap.summary.total}) !== products.length (${snap.products.length})`);
}
if (checkV1Parity && v1Doc && snap.products.length !== v1Doc.products.length) {
  throw new Error(`Compact snapshot products.length (${snap.products.length}) !== v1 products.length (${v1Doc.products.length})`);
}
const requiredSources = new Set(Object.keys(snap.sources));
const productsBySource = new Map();
for (const p of snap.products) {
  requiredSources.add(p.sourceId);
  if (!productsBySource.has(p.sourceId)) productsBySource.set(p.sourceId, []);
  productsBySource.get(p.sourceId).push(p.id);
}
if (requiredSources.size === 0) {
  throw new Error("Compact snapshot has products but no sources");
}
for (const sourceId of requiredSources) {
  const shardPath = path.join(auditDir, `${sourceId}.json`);
  const gzPath = `${shardPath}.gz`;
  assertNginxFile(shardPath, `audit shard ${sourceId}.json`);
  assertNginxFile(gzPath, `audit shard gzip ${sourceId}.json.gz`);
  const raw = fs.readFileSync(shardPath);
  if (!zlib.gunzipSync(fs.readFileSync(gzPath)).equals(raw)) {
    throw new Error(`Audit shard gzip mismatch: ${sourceId}.json`);
  }
  const parsed = SourceAuditSchema.parse(JSON.parse(raw.toString("utf8")));
  if (parsed.snapshotId !== ptr.snapshotId || parsed.sourceId !== sourceId || !isValidIso(parsed.generatedAt)) {
    throw new Error(`Audit shard metadata invalid: ${sourceId}.json`);
  }
  for (const pid of productsBySource.get(sourceId) || []) {
    if (!Object.prototype.hasOwnProperty.call(parsed.records, pid)) {
      throw new Error(`Audit shard ${sourceId}.json missing product ${pid}`);
    }
    if (parsed.records[pid].id !== pid) {
      throw new Error(`Audit shard ${sourceId}.json has mismatched record id for product ${pid}`);
    }
  }
}
' "$data_dir" "$check_v1_parity" "$contracts_path"
}

verify_v1_fallback_as_collector() {
  local data_dir="$1"
  local contracts_path
  contracts_path="$(resolve_contracts_entry_path)" || return 1
  run_as_collector "$NODE_BIN" --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [dataDir, contractsPath] = process.argv.slice(1);
const { LatestPointerSchema } = await import(pathToFileURL(contractsPath).href);
const isValidIso = (v) => {
  if (typeof v !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(v);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), h = Number(m[4]), mi = Number(m[5]), s = Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return false;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return false;
  const utc = new Date(Date.UTC(y, mo - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo - 1 || utc.getUTCDate() !== d) return false;
  return Number.isFinite(Date.parse(v));
};
if ((fs.statSync(path.dirname(dataDir)).mode & 0o001) === 0) {
  throw new Error("Shared parent directory is not Nginx-traversable");
}
const dataSt = fs.lstatSync(dataDir);
if (!dataSt.isDirectory() || (dataSt.mode & 0o005) !== 0o005) {
  throw new Error("Shared data directory is not Nginx-traversable/readable");
}
const v2Dir = path.join(dataDir, "v2");
const latestPath = path.join(v2Dir, "latest.json");
const productsPath = path.join(dataDir, "products.json");
fs.accessSync(v2Dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
const v2St = fs.lstatSync(v2Dir);
if (!v2St.isDirectory() || (v2St.mode & 0o005) !== 0o005) {
  throw new Error("v2 directory is not Nginx-traversable/readable");
}
const latestSt = fs.lstatSync(latestPath);
if (!latestSt.isFile()) throw new Error("v2/latest.json is not a regular file");
if ((latestSt.mode & 0o004) === 0) throw new Error("v2/latest.json is not Nginx-readable");
const ptr = LatestPointerSchema.parse(JSON.parse(fs.readFileSync(latestPath, "utf8")));
if (ptr.mode !== "v1-fallback") {
  throw new Error(`Invalid v1-fallback pointer mode: ${ptr.mode}`);
}
if (!isValidIso(ptr.updatedAt)) {
  throw new Error("Invalid updatedAt in v1-fallback pointer");
}
const prodSt = fs.lstatSync(productsPath);
if (!prodSt.isFile()) throw new Error("products.json is not a regular file");
if ((prodSt.mode & 0o004) === 0) throw new Error("products.json is not Nginx-readable");
const doc = JSON.parse(fs.readFileSync(productsPath, "utf8"));
const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isV1Valid = (payload) => {
  if (!isPlainObj(payload) || payload.schemaVersion !== 1 || isPlainObj(payload.sources) || typeof payload.generatedAt !== "string" || !Number.isFinite(Date.parse(payload.generatedAt)) || !Array.isArray(payload.products) || payload.products.length === 0) return false;
  const ids = new Set();
  for (const r of payload.products) {
    if (!isPlainObj(r) || typeof r.id !== "string" || !r.id.trim() || ids.has(r.id) || !["available", "unavailable", "unknown", "blocked", "error"].includes(r.status)) return false;
    ids.add(r.id);
  }
  return payload.events === undefined || (Array.isArray(payload.events) && payload.events.every((e) => isPlainObj(e) && typeof e.productId === "string" && ["restock", "soldout", "price"].includes(e.type) && typeof e.at === "string" && Number.isFinite(Date.parse(e.at))));
};
if (!isV1Valid(doc)) {
  throw new Error("Invalid products.json (failed browser v1 schema validation)");
}
if (fs.existsSync(`${productsPath}.gz`)) throw new Error("Stale products.json.gz still present in v1-fallback mode");
' "$data_dir" "$contracts_path"
}

verify_v1_baseline_as_collector() {
  local data_dir="$1"
  run_as_collector "$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");
const dataDir = process.argv[1];
if ((fs.statSync(path.dirname(dataDir)).mode & 0o001) === 0) {
  throw new Error("Shared parent directory is not Nginx-traversable");
}
const dataSt = fs.lstatSync(dataDir);
if (!dataSt.isDirectory() || (dataSt.mode & 0o005) !== 0o005) {
  throw new Error("Shared data directory is not Nginx-traversable/readable");
}
const v2Dir = path.join(dataDir, "v2");
let v2Exists = false;
try {
  const v2St = fs.lstatSync(v2Dir);
  v2Exists = true;
  if (!v2St.isDirectory() || (v2St.mode & 0o005) !== 0o005) {
    throw new Error("v2 directory is not Nginx-traversable/readable");
  }
  fs.accessSync(v2Dir, fs.constants.R_OK | fs.constants.X_OK);
} catch (err) {
  if (!err || err.code !== "ENOENT") throw err;
}
if (v2Exists) {
  let latestExists = true;
  try {
    fs.lstatSync(path.join(v2Dir, "latest.json"));
  } catch (err) {
    if (err && err.code === "ENOENT") latestExists = false;
    else throw err;
  }
  if (latestExists) {
    throw new Error("Unexpected v2/latest.json still present in v1 baseline recovery");
  }
}
const productsPath = path.join(dataDir, "products.json");
const prodSt = fs.lstatSync(productsPath);
if (!prodSt.isFile()) throw new Error("products.json is not a regular file");
if ((prodSt.mode & 0o004) === 0) throw new Error("products.json is not Nginx-readable");
const doc = JSON.parse(fs.readFileSync(productsPath, "utf8"));
const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isV1Valid = (payload) => {
  if (!isPlainObj(payload) || payload.schemaVersion !== 1 || isPlainObj(payload.sources) || typeof payload.generatedAt !== "string" || !Number.isFinite(Date.parse(payload.generatedAt)) || !Array.isArray(payload.products) || payload.products.length === 0) return false;
  const ids = new Set();
  for (const r of payload.products) {
    if (!isPlainObj(r) || typeof r.id !== "string" || !r.id.trim() || ids.has(r.id) || !["available", "unavailable", "unknown", "blocked", "error"].includes(r.status)) return false;
    ids.add(r.id);
  }
  return payload.events === undefined || (Array.isArray(payload.events) && payload.events.every((e) => isPlainObj(e) && typeof e.productId === "string" && ["restock", "soldout", "price"].includes(e.type) && typeof e.at === "string" && Number.isFinite(Date.parse(e.at))));
};
if (!isV1Valid(doc)) {
  throw new Error("Invalid products.json (failed browser v1 schema validation)");
}
let gzExists = true;
try {
  fs.lstatSync(`${productsPath}.gz`);
} catch (err) {
  if (err && err.code === "ENOENT") gzExists = false;
  else throw err;
}
if (gzExists) throw new Error("Stale products.json.gz still present in v1 baseline recovery");
' "$data_dir"
}

verify_release_dist_readable() {
  local release_dir="$1"
  local static_root="${2:-}"
  "$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");
const releaseDir = process.argv[1];
const staticRootArg = process.argv[2] || "";
const relSt = fs.statSync(releaseDir);
if (!relSt.isDirectory()) {
  throw new Error(`Release path is not a directory: ${releaseDir}`);
}
if ((relSt.mode & 0o001) === 0) {
  throw new Error(`Release directory ${releaseDir} is not world-traversable for Nginx (mode ${(relSt.mode & 0o777).toString(8)})`);
}
const distDir = path.join(releaseDir, "dist");
const distLst = fs.lstatSync(distDir);
if (!distLst.isDirectory()) {
  throw new Error(`Release dist path is not a directory: ${distDir}`);
}
fs.accessSync(distDir, fs.constants.R_OK | fs.constants.X_OK);
if ((distLst.mode & 0o005) !== 0o005) {
  throw new Error(`Release dist directory ${distDir} is not Nginx-traversable/readable (mode ${(distLst.mode & 0o777).toString(8)})`);
}
const assertReadablePublicFile = (filePath, label, requireNonEmpty = false) => {
  const lst = fs.lstatSync(filePath);
  const st = lst.isSymbolicLink() ? fs.statSync(filePath) : lst;
  if (!st.isFile()) {
    throw new Error(`${label} is not a regular file: ${filePath}`);
  }
  if ((st.mode & 0o004) === 0) {
    throw new Error(`${label} is not Nginx-readable (mode ${(st.mode & 0o777).toString(8)}): ${filePath}`);
  }
  const fd = fs.openSync(filePath, "r");
  fs.closeSync(fd);
  if (requireNonEmpty && st.size <= 0) {
    throw new Error(`${label} is empty: ${filePath}`);
  }
};
const assertAncestorDirsTraversable = (rootDir, targetFilePath, label) => {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetFilePath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`${label} escapes serving root ${resolvedRoot}: ${targetFilePath}`);
  }
  let cur = resolvedRoot;
  const rootSt = fs.statSync(cur);
  if (!rootSt.isDirectory() || (rootSt.mode & 0o005) !== 0o005) {
    throw new Error(`Serving root ${cur} is not Nginx-traversable/readable (mode ${(rootSt.mode & 0o777).toString(8)})`);
  }
  fs.accessSync(cur, fs.constants.R_OK | fs.constants.X_OK);
  const dirParts = path.dirname(rel).split(path.sep).filter((p) => p && p !== ".");
  for (const part of dirParts) {
    cur = path.join(cur, part);
    const st = fs.statSync(cur);
    if (!st.isDirectory() || (st.mode & 0o005) !== 0o005) {
      throw new Error(`Serving directory ${cur} is not Nginx-traversable/readable (mode ${(st.mode & 0o777).toString(8)})`);
    }
    fs.accessSync(cur, fs.constants.R_OK | fs.constants.X_OK);
  }
};
assertReadablePublicFile(path.join(distDir, "index.html"), "Homepage dist/index.html", true);
const scriptsDir = path.join(releaseDir, "scripts");
const scriptsSt = fs.statSync(scriptsDir);
if (!scriptsSt.isDirectory() || (scriptsSt.mode & 0o001) === 0) {
  throw new Error(`Release scripts directory ${scriptsDir} is not traversable (mode ${(scriptsSt.mode & 0o777).toString(8)})`);
}
for (const scriptName of ["monitor.mjs", "monitor-daemon.mjs", "visit-stats-server.mjs"]) {
  assertReadablePublicFile(path.join(scriptsDir, scriptName), `Release script scripts/${scriptName}`, true);
}
const visitedDirs = new Set();
const htmlFiles = [];
const walkDist = (dirPath) => {
  const st = fs.statSync(dirPath);
  const key = `${st.dev}:${st.ino}`;
  if (visitedDirs.has(key)) return;
  visitedDirs.add(key);
  if (!st.isDirectory()) {
    throw new Error(`Expected directory inside dist: ${dirPath}`);
  }
  fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.X_OK);
  if ((st.mode & 0o005) !== 0o005) {
    throw new Error(`Public dist directory ${dirPath} is not Nginx-traversable/readable (mode ${(st.mode & 0o777).toString(8)})`);
  }
  for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, ent.name);
    if (ent.isSymbolicLink()) {
      const targetSt = fs.statSync(full);
      if (targetSt.isDirectory()) {
        walkDist(full);
      } else if (targetSt.isFile()) {
        assertReadablePublicFile(full, `Public dist file ${full}`, false);
        if (ent.name.toLowerCase().endsWith(".html")) htmlFiles.push(full);
      } else {
        throw new Error(`Unsupported symlink target inside dist: ${full}`);
      }
    } else if (ent.isDirectory()) {
      walkDist(full);
    } else if (ent.isFile()) {
      assertReadablePublicFile(full, `Public dist file ${full}`, false);
      if (ent.name.toLowerCase().endsWith(".html")) htmlFiles.push(full);
    } else {
      throw new Error(`Unsupported non-regular entry inside dist: ${full}`);
    }
  }
};
walkDist(distDir);
const extractJsModuleSpecifiers = (code) => {
  const specs = new Set();
  const len = code.length;
  const tokens = [];
  let i = 0;
  let lastSig = "";
  const canStartRegex = (prev) =>
    !prev ||
    /^[({[=,:;!?&|^~+\-*/%<>]$/.test(prev) ||
    ["return", "throw", "case", "delete", "void", "typeof", "in", "of", "instanceof", "new", "yield", "await", "else", "do"].includes(prev);
  while (i < len) {
    const ch = code[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") { i += 1; continue; }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "/" && canStartRegex(lastSig)) {
      i += 1;
      let inClass = false;
      while (i < len) {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        else if (code[i] === "/" && !inClass) { i += 1; break; }
        i += 1;
      }
      while (i < len && /[a-z]/i.test(code[i])) i += 1;
      tokens.push({ type: "re", val: "/" });
      lastSig = "re";
      continue;
    }
    if (ch === "\"" || ch === "\x27") {
      const q = ch;
      i += 1;
      let val = "";
      while (i < len && code[i] !== q) {
        if (code[i] === "\\") {
          const nxt = code[i + 1];
          val += nxt === "n" ? "\n" : nxt === "r" ? "\r" : nxt === "t" ? "\t" : (nxt ?? "");
          i += 2;
          continue;
        }
        val += code[i++];
      }
      i += 1;
      tokens.push({ type: "str", val });
      lastSig = "str";
      continue;
    }
    if (ch === "`") {
      i += 1;
      let depth = 0;
      let hasInterpolation = false;
      let val = "";
      while (i < len) {
        if (code[i] === "\\") {
          const nxt = code[i + 1];
          if (!hasInterpolation) {
            if (nxt === "\r" && code[i + 2] === "\n") { i += 3; continue; }
            if (nxt === "\n" || nxt === "\r") { i += 2; continue; }
            val += nxt === "n" ? "\n" : nxt === "r" ? "\r" : nxt === "t" ? "\t" : (nxt ?? "");
          }
          i += 2;
          continue;
        }
        if (code[i] === "$" && code[i + 1] === "{") { hasInterpolation = true; depth += 1; i += 2; continue; }
        if (code[i] === "}" && depth > 0) { depth -= 1; i += 1; continue; }
        if (code[i] === "`" && depth === 0) { i += 1; break; }
        if (!hasInterpolation) val += code[i];
        i += 1;
      }
      tokens.push(hasInterpolation ? { type: "tpl", val: "`" } : { type: "tpl_static", val });
      lastSig = "tpl";
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const s = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(code[i])) i += 1;
      const word = code.slice(s, i);
      tokens.push({ type: "id", val: word });
      lastSig = word;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < len && /[0-9a-zA-Z._]/.test(code[i])) i += 1;
      tokens.push({ type: "num", val: "0" });
      lastSig = "num";
      continue;
    }
    tokens.push({ type: "p", val: ch });
    lastSig = ch;
    i += 1;
  }
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    const prev = t > 0 ? tokens[t - 1] : null;
    if (tok.type !== "id" || (tok.val !== "import" && tok.val !== "export")) continue;
    if (prev && prev.type === "p" && prev.val === ".") continue;
    const next = tokens[t + 1];
    if (!next) continue;
    if (tok.val === "import" && next.type === "str") {
      specs.add(next.val);
      continue;
    }
    if (tok.val === "import" && next.type === "p" && next.val === "(") {
      const arg = tokens[t + 2];
      const close = tokens[t + 3];
      if (arg && (arg.type === "str" || arg.type === "tpl_static") && close && close.type === "p" && (close.val === ")" || close.val === ",")) {
        specs.add(arg.val);
      }
      continue;
    }
    if (tok.val === "export" && !(next.type === "p" && (next.val === "*" || next.val === "{"))) continue;
    if (tok.val === "import" && next.type === "p" && next.val === ".") continue;
    let depth = 0;
    for (let k = t + 1; k < tokens.length; k += 1) {
      const tk = tokens[k];
      if (tk.type === "p" && tk.val === "{") {
        depth += 1;
      } else if (tk.type === "p" && tk.val === "}") {
        if (depth === 0) break;
        depth -= 1;
        if (depth === 0) {
          if (tokens[k + 1]?.type === "id" && tokens[k + 1].val === "from" && tokens[k + 2]?.type === "str") {
            specs.add(tokens[k + 2].val);
          }
          break;
        }
      } else if (depth === 0 && tk.type === "id" && tk.val === "from" && tokens[k + 1]?.type === "str") {
        specs.add(tokens[k + 1].val);
        break;
      } else if (depth === 0 && tk.type === "p" && tk.val !== "," && tk.val !== "*") {
        break;
      }
    }
  }
  return [...specs];
};
const extractCssImportSpecifiers = (css) => {
  const specs = new Set();
  const len = css.length;
  let i = 0;
  const isIdent = (c) => /[a-zA-Z0-9_-]/.test(c);
  const readCssEscape = () => {
    i += 1;
    if (i >= len) return "";
    if (css[i] === "\r" && css[i + 1] === "\n") { i += 2; return ""; }
    if (css[i] === "\n" || css[i] === "\r" || css[i] === "\f") { i += 1; return ""; }
    if (/[0-9a-fA-F]/.test(css[i])) {
      let hex = "";
      while (i < len && hex.length < 6 && /[0-9a-fA-F]/.test(css[i])) hex += css[i++];
      if (i < len && /[\t\n\f\r ]/.test(css[i])) {
        if (css[i] === "\r" && css[i + 1] === "\n") i += 2;
        else i += 1;
      }
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\uFFFD";
    }
    return css[i++];
  };
  const readQuoted = () => {
    const q = css[i++];
    let val = "";
    while (i < len && css[i] !== q) {
      if (css[i] === "\\") {
        val += readCssEscape();
        continue;
      }
      if (css[i] === "\n" || css[i] === "\r" || css[i] === "\f") break;
      val += css[i++];
    }
    if (i < len && css[i] === q) i += 1;
    return val;
  };
  const skipWsAndComments = () => {
    while (i < len) {
      if (/[\t\n\f\r ]/.test(css[i])) { i += 1; continue; }
      if (css[i] === "/" && css[i + 1] === "*") {
        i += 2;
        while (i < len && !(css[i] === "*" && css[i + 1] === "/")) i += 1;
        i = Math.min(len, i + 2);
        continue;
      }
      break;
    }
  };
  const readUrlArg = () => {
    skipWsAndComments();
    let raw = "";
    if (i < len && (css[i] === "\"" || css[i] === "\x27")) {
      raw = readQuoted().trim();
      skipWsAndComments();
      if (i < len && css[i] === ")") i += 1;
      return raw;
    }
    while (i < len && css[i] !== ")" && !/[\t\n\f\r ]/.test(css[i])) {
      if (css[i] === "\\") {
        raw += readCssEscape();
        continue;
      }
      if (css[i] === "\"" || css[i] === "\x27" || css[i] === "(") return "";
      raw += css[i++];
    }
    skipWsAndComments();
    if (i < len && css[i] === ")") i += 1;
    return raw.trim();
  };
  while (i < len) {
    const ch = css[i];
    if (ch === "/" && css[i + 1] === "*") {
      i += 2;
      while (i < len && !(css[i] === "*" && css[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    if (ch === "\"" || ch === "\x27") {
      readQuoted();
      continue;
    }
    if (ch === "@" && css.slice(i, i + 7).toLowerCase() === "@import" && (i + 7 >= len || !isIdent(css[i + 7]))) {
      i += 7;
      skipWsAndComments();
      if (i < len && (css[i] === "\"" || css[i] === "\x27")) {
        const raw = readQuoted().trim();
        if (raw) specs.add(raw);
      } else if (css.slice(i, i + 4).toLowerCase() === "url(") {
        i += 4;
        const raw = readUrlArg();
        if (raw) specs.add(raw);
      }
      continue;
    }
    if ((ch === "u" || ch === "U") && css.slice(i, i + 4).toLowerCase() === "url(" && (i === 0 || !isIdent(css[i - 1]))) {
      i += 4;
      const raw = readUrlArg();
      if (raw && !raw.startsWith("#")) specs.add(raw);
      continue;
    }
    i += 1;
  }
  return [...specs];
};
const decodeHtmlEntities = (str) =>
  String(str || "").replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|quot|apos|lt|gt);/gi, (full, ent) => {
    const low = ent.toLowerCase();
    if (low === "amp") return "&";
    if (low === "quot") return "\"";
    if (low === "apos") return "\x27";
    if (low === "lt") return "<";
    if (low === "gt") return ">";
    if (low.startsWith("#x")) {
      const cp = Number.parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (low.startsWith("#")) {
      const cp = Number.parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    return full;
  });
const parseHtmlResources = (rawHtml) => {
  const len = rawHtml.length;
  let i = 0;
  let templateDepth = 0;
  let baseHref = null;
  const canonicalHrefs = [];
  const assetLinks = [];
  const inlineScripts = [];
  const inlineStyles = [];
  const RAW_SKIP_TAGS = new Set(["textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"]);
  const findEndTag = (tagName, fromIdx) => {
    const re = new RegExp(`<\\/${tagName}(?=[\\t\\n\\f\\r />])[^>]*>`, "gi");
    re.lastIndex = fromIdx;
    const m = re.exec(rawHtml);
    return m ? { bodyEnd: m.index, afterEnd: re.lastIndex } : { bodyEnd: len, afterEnd: len };
  };
  const parseAttrs = (idx) => {
    const attrs = Object.create(null);
    let p = idx;
    while (p < len) {
      while (p < len && /[\t\n\f\r /]/.test(rawHtml[p])) p += 1;
      if (p >= len || rawHtml[p] === ">") {
        if (p < len && rawHtml[p] === ">") p += 1;
        break;
      }
      const nameStart = p;
      while (p < len && !/[\t\n\f\r />=]/.test(rawHtml[p])) p += 1;
      const attrName = rawHtml.slice(nameStart, p).toLowerCase();
      while (p < len && /[\t\n\f\r ]/.test(rawHtml[p])) p += 1;
      let val = "";
      if (p < len && rawHtml[p] === "=") {
        p += 1;
        while (p < len && /[\t\n\f\r ]/.test(rawHtml[p])) p += 1;
        if (p < len && (rawHtml[p] === "\"" || rawHtml[p] === "\x27")) {
          const q = rawHtml[p++];
          const vs = p;
          while (p < len && rawHtml[p] !== q) p += 1;
          val = rawHtml.slice(vs, p);
          if (p < len && rawHtml[p] === q) p += 1;
        } else {
          const vs = p;
          while (p < len && !/[\t\n\f\r >]/.test(rawHtml[p])) p += 1;
          val = rawHtml.slice(vs, p);
        }
      }
      if (attrName && !(attrName in attrs)) {
        attrs[attrName] = decodeHtmlEntities(val).trim();
      }
    }
    return { attrs, nextIdx: p };
  };
  while (i < len) {
    const lt = rawHtml.indexOf("<", i);
    if (lt === -1) break;
    i = lt;
    if (rawHtml.startsWith("<!--", i)) {
      const end = rawHtml.indexOf("-->", i + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (rawHtml.startsWith("<!", i) || rawHtml.startsWith("<?", i)) {
      const end = rawHtml.indexOf(">", i + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }
    const isClosing = rawHtml[i + 1] === "/";
    let p = isClosing ? i + 2 : i + 1;
    if (p >= len || !/[a-zA-Z]/.test(rawHtml[p])) {
      i += 1;
      continue;
    }
    const nameStart = p;
    while (p < len && /[a-zA-Z0-9:-]/.test(rawHtml[p])) p += 1;
    const tag = rawHtml.slice(nameStart, p).toLowerCase();
    const { attrs, nextIdx } = parseAttrs(p);
    i = nextIdx;
    if (isClosing) {
      if (tag === "template" && templateDepth > 0) templateDepth -= 1;
      continue;
    }
    if (tag === "template") {
      templateDepth += 1;
      continue;
    }
    if (tag === "plaintext") break;
    if (RAW_SKIP_TAGS.has(tag)) {
      const { afterEnd } = findEndTag(tag, i);
      i = afterEnd;
      continue;
    }
    if (tag === "script" || tag === "style") {
      const { bodyEnd, afterEnd } = findEndTag(tag, i);
      const body = rawHtml.slice(i, bodyEnd);
      i = afterEnd;
      if (templateDepth > 0) continue;
      if (tag === "script") {
        if (attrs.src) {
          assetLinks.push({ tag: "script", rawUrl: attrs.src });
        } else if (body.trim()) {
          const scriptType = (attrs.type || "").toLowerCase().split(";")[0].trim();
          if (
            !scriptType ||
            scriptType === "module" ||
            /^(?:text|application)\/(?:javascript|ecmascript|x-javascript|x-ecmascript)$/i.test(scriptType)
          ) {
            inlineScripts.push(body);
          }
        }
      } else if (body.trim()) {
        const styleType = (attrs.type || "").toLowerCase().split(";")[0].trim();
        if (!styleType || styleType === "text/css") {
          inlineStyles.push(body);
        }
      }
      continue;
    }
    if (templateDepth > 0) continue;
    if (tag === "base" && baseHref === null && ("href" in attrs)) {
      baseHref = attrs.href;
      continue;
    }
    if (tag === "img" && attrs.src) {
      assetLinks.push({ tag: "img", rawUrl: attrs.src });
    } else if (tag === "link" && attrs.href) {
      const rel = (attrs.rel || "").toLowerCase().split(/\s+/).filter(Boolean);
      if (rel.includes("canonical")) {
        canonicalHrefs.push(attrs.href);
      }
      if (rel.some((r) => ["stylesheet", "modulepreload", "preload", "icon", "shortcut", "apple-touch-icon", "manifest"].includes(r))) {
        assetLinks.push({ tag: "link", rawUrl: attrs.href });
      }
    }
  }
  return { baseHref, canonicalHrefs, assetLinks, inlineScripts, inlineStyles };
};
const VIRTUAL_ORIGIN = "https://resnode.local";
const sameOrigins = new Set([
  VIRTUAL_ORIGIN,
  "https://vpsld.com",
  "http://vpsld.com",
  "https://www.vpsld.com",
  "http://www.vpsld.com",
  "https://vps.bnoai.com",
  "http://vps.bnoai.com",
  "https://vps-direct.bnoai.com",
  "http://vps-direct.bnoai.com"
]);
const registerOrigin = (rawOrigin) => {
  const s = String(rawOrigin || "").trim();
  if (!s) return;
  try {
    const u = new URL(s);
    if (u.protocol === "https:" || u.protocol === "http:") {
      sameOrigins.add(u.origin);
      sameOrigins.add(`https://${u.host}`);
      sameOrigins.add(`http://${u.host}`);
    }
  } catch {}
};
registerOrigin(process.env.SITE_URL);
registerOrigin(process.env.SITE_ORIGIN);
try {
  const homeParsed = parseHtmlResources(fs.readFileSync(path.join(distDir, "index.html"), "utf8"));
  for (const href of homeParsed.canonicalHrefs) registerOrigin(href);
} catch {}
const checkedUrls = new Set();
const verifyAssetUrl = (urlPath, label) => {
  if (/^\/(?:api|go|data)(?:\/|$)/i.test(urlPath)) return;
  if (checkedUrls.has(urlPath)) return;
  checkedUrls.add(urlPath);
  let cleanPath;
  try {
    cleanPath = decodeURIComponent(urlPath);
  } catch {
    throw new Error(`Malformed asset URI (${label}): ${urlPath}`);
  }
  let rootForAsset;
  let targetPath;
  if (cleanPath.startsWith("/static/")) {
    const subPath = cleanPath.slice("/static/".length);
    if (!subPath || subPath.endsWith("/")) {
      throw new Error(`Invalid /static/ asset path (${label}): ${urlPath}`);
    }
    rootForAsset = staticRootArg || path.join(distDir, "static");
    targetPath = path.resolve(rootForAsset, subPath);
  } else {
    rootForAsset = distDir;
    targetPath = path.resolve(distDir, cleanPath.replace(/^\/+/, ""));
  }
  assertAncestorDirsTraversable(rootForAsset, targetPath, label);
  assertReadablePublicFile(targetPath, label, true);
  if (/\.(?:m?js)$/i.test(cleanPath)) {
    const baseUrl = new URL(urlPath, VIRTUAL_ORIGIN);
    for (const spec of extractJsModuleSpecifiers(fs.readFileSync(targetPath, "utf8"))) {
      if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("/") && !/^https?:\/\//i.test(spec)) continue;
      let depUrl;
      try {
        depUrl = new URL(spec, baseUrl);
      } catch {
        throw new Error(`Malformed JS module import "${spec}" in ${urlPath}`);
      }
      if (!sameOrigins.has(depUrl.origin)) continue;
      verifyAssetUrl(depUrl.pathname, `JS import "${spec}" from ${urlPath}`);
    }
  } else if (/\.css$/i.test(cleanPath)) {
    const baseUrl = new URL(urlPath, VIRTUAL_ORIGIN);
    for (const spec of extractCssImportSpecifiers(fs.readFileSync(targetPath, "utf8"))) {
      if (/^(?:data:|blob:|#)/i.test(spec)) continue;
      let depUrl;
      try {
        depUrl = new URL(spec, baseUrl);
      } catch {
        throw new Error(`Malformed CSS @import "${spec}" in ${urlPath}`);
      }
      if (!sameOrigins.has(depUrl.origin)) continue;
      verifyAssetUrl(depUrl.pathname, `CSS @import "${spec}" from ${urlPath}`);
    }
  }
};
for (const htmlPath of htmlFiles) {
  const parsed = parseHtmlResources(fs.readFileSync(htmlPath, "utf8"));
  const relHtml = path.relative(distDir, htmlPath).split(path.sep).map(encodeURIComponent).join("/");
  let pageUrl = new URL(`/${relHtml}`, VIRTUAL_ORIGIN);
  if (parsed.baseHref !== null) {
    const rawBase = parsed.baseHref.trim();
    if (rawBase && !/^(?:data:|blob:|javascript:)/i.test(rawBase)) {
      try {
        const candidateBase = new URL(rawBase, pageUrl);
        if (candidateBase.protocol === "http:" || candidateBase.protocol === "https:") {
          pageUrl = candidateBase;
        }
      } catch {}
    }
  }
  for (const body of parsed.inlineScripts) {
    for (const spec of extractJsModuleSpecifiers(body)) {
      if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("/") && !/^https?:\/\//i.test(spec)) continue;
      let depUrl;
      try {
        depUrl = new URL(spec, pageUrl);
      } catch {
        throw new Error(`Malformed inline JS module import "${spec}" in ${htmlPath}`);
      }
      if (!sameOrigins.has(depUrl.origin)) continue;
      verifyAssetUrl(depUrl.pathname, `Inline JS import "${spec}" from ${htmlPath}`);
    }
  }
  for (const body of parsed.inlineStyles) {
    for (const spec of extractCssImportSpecifiers(body)) {
      if (/^(?:data:|blob:|#)/i.test(spec)) continue;
      let depUrl;
      try {
        depUrl = new URL(spec, pageUrl);
      } catch {
        throw new Error(`Malformed inline CSS resource "${spec}" in ${htmlPath}`);
      }
      if (!sameOrigins.has(depUrl.origin)) continue;
      verifyAssetUrl(depUrl.pathname, `Inline CSS resource "${spec}" from ${htmlPath}`);
    }
  }
  for (const { rawUrl } of parsed.assetLinks) {
    const decoded = rawUrl.trim();
    if (!decoded) continue;
    if (/^(?:data:|blob:|mailto:|javascript:|#)/i.test(decoded)) continue;
    let resolvedUrl;
    try {
      resolvedUrl = new URL(decoded, pageUrl);
    } catch {
      throw new Error(`Malformed asset URI in ${htmlPath}: ${rawUrl}`);
    }
    if (!sameOrigins.has(resolvedUrl.origin)) continue;
    verifyAssetUrl(resolvedUrl.pathname, `HTML asset ${rawUrl} from ${htmlPath}`);
  }
}
' "$release_dir" "$static_root" 9>&- 8>&- 7>&-
}

atomic_bootstrap_json() {
  local src_file="$1"
  local dst_file="$2"
  local script='
const fs = require("node:fs");
const path = require("node:path");
const [srcFile, dstFile] = process.argv.slice(1);
try {
  const existing = fs.lstatSync(dstFile);
  if (!existing.isFile()) throw new Error(`Refusing to overwrite non-regular bootstrap target ${dstFile}`);
  process.exit(0);
} catch (err) {
  if (!err || err.code !== "ENOENT") throw err;
}
const srcBuf = fs.readFileSync(srcFile);
JSON.parse(srcBuf.toString("utf8"));
const tmpFile = path.join(path.dirname(dstFile), `.tmp-bootstrap.${process.pid}.${Date.now()}.${path.basename(dstFile)}`);
let fd = null;
try {
  fd = fs.openSync(tmpFile, "wx", 0o644);
  let off = 0;
  while (off < srcBuf.length) {
    const n = fs.writeSync(fd, srcBuf, off, srcBuf.length - off);
    if (n <= 0) throw new Error("Short write during bootstrap copy");
    off += n;
  }
  fs.fchmodSync(fd, 0o644);
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fd = null;
  if (fs.statSync(tmpFile).size !== srcBuf.length) throw new Error("Size mismatch after bootstrap write");
  try {
    fs.linkSync(tmpFile, dstFile);
  } catch (err) {
    if (err && err.code !== "EEXIST") throw err;
  }
} finally {
  if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  try { fs.unlinkSync(tmpFile); } catch {}
}
'
  if [[ -n "$RUN_AS_USER" && "$(id -un 9>&- 8>&- 7>&-)" != "$RUN_AS_USER" ]]; then
    if ! run_as_collector_supervised "$PWD" "$NODE_BIN" -e "$script" "$src_file" "$dst_file" 2>/dev/null; then
      run_supervised "$PWD" "$NODE_BIN" -e "$script" "$src_file" "$dst_file"
      chown "$RUN_AS_USER" "$dst_file" 9>&- 8>&- 7>&- 2>/dev/null || true
    fi
  else
    run_supervised "$PWD" "$NODE_BIN" -e "$script" "$src_file" "$dst_file"
  fi
}

atomic_copy_static_tree() {
  local src_dir="$1"
  local dst_dir="$2"
  run_supervised "$PWD" "$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");
const [srcRoot, dstRoot] = process.argv.slice(1);
let seq = 0;
function ensureDirWithMode(dirPath, mode) {
  const missing = [];
  let cur = path.resolve(dirPath);
  while (true) {
    try {
      fs.lstatSync(cur);
      break;
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
      missing.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  fs.mkdirSync(dirPath, { recursive: true, mode });
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    fs.chmodSync(missing[i], 0o755);
  }
  fs.chmodSync(dirPath, mode);
}
const dstParent = path.dirname(path.resolve(dstRoot));
if (dstParent && dstParent !== path.resolve(dstRoot)) {
  try {
    const pst = fs.statSync(dstParent);
    if (pst.isDirectory() && (pst.mode & 0o055) !== 0o055) {
      fs.chmodSync(dstParent, (pst.mode & 0o777) | 0o755);
    }
    const pafter = fs.statSync(dstParent);
    if ((pafter.mode & 0o001) === 0) {
      throw new Error(`Static parent directory ${dstParent} is not world-traversable for Nginx`);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
}
function copyDir(src, dst) {
  const srcDirSt = fs.statSync(src);
  const targetDirMode = (srcDirSt.mode & 0o777) | 0o755;
  ensureDirWithMode(dst, targetDirMode);
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, ent.name);
    const dp = path.join(dst, ent.name);
    if (ent.isDirectory()) {
      copyDir(sp, dp);
    } else if (ent.isSymbolicLink()) {
      const target = fs.readlinkSync(sp);
      const tmp = path.join(dst, `.tmp-asset.${process.pid}.${++seq}.${ent.name}`);
      try {
        fs.symlinkSync(target, tmp);
        fs.renameSync(tmp, dp);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch {}
        throw err;
      }
    } else if (ent.isFile()) {
      const st = fs.statSync(sp);
      const targetFileMode = (st.mode & 0o777) | 0o644;
      const buf = fs.readFileSync(sp);
      let identical = false;
      let existingMode = null;
      try {
        const dstSt = fs.lstatSync(dp);
        if (dstSt.isFile() && dstSt.size === buf.length) {
          identical = fs.readFileSync(dp).equals(buf);
          existingMode = dstSt.mode & 0o777;
        }
      } catch {}
      if (identical) {
        if (existingMode !== targetFileMode) {
          fs.chmodSync(dp, targetFileMode);
        }
        continue;
      }
      const tmp = path.join(dst, `.tmp-asset.${process.pid}.${++seq}.${ent.name}`);
      let fd = null;
      try {
        fd = fs.openSync(tmp, "wx", targetFileMode);
        let off = 0;
        while (off < buf.length) {
          const n = fs.writeSync(fd, buf, off, buf.length - off);
          if (n <= 0) throw new Error("Short write during atomic static asset copy");
          off += n;
        }
        fs.fchmodSync(fd, targetFileMode);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
        if (fs.statSync(tmp).size !== buf.length) throw new Error("Asset size mismatch after write");
        try { fs.utimesSync(tmp, st.atime, st.mtime); } catch {}
        fs.renameSync(tmp, dp);
      } catch (err) {
        if (fd !== null) { try { fs.closeSync(fd); } catch {} }
        try { fs.unlinkSync(tmp); } catch {}
        throw err;
      }
    }
  }
}
copyDir(srcRoot, dstRoot);
' "$src_dir" "$dst_dir"
}

sha256_file() {
  local file_path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file_path" 9>&- 8>&- 7>&- | awk '{print $1}' 9>&- 8>&- 7>&-
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file_path" 9>&- 8>&- 7>&- | awk '{print $1}' 9>&- 8>&- 7>&-
  else
    "$NODE_BIN" -e 'const fs=require("fs"),c=require("crypto");console.log(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$file_path" 9>&- 8>&- 7>&-
  fi
}

# Left-to-right canonicalizer that resolves both symlinks AND lexical `..` segments even across non-existent parents
canonicalize_path() {
  local raw="$1"
  local abs="$raw"
  if [[ "$abs" != /* ]]; then
    abs="$(pwd -P)/$abs"
  fi
  local resolved="/"
  local IFS="/"
  local parts=()
  read -r -a parts <<< "${abs#/}"
  local seg
  for seg in "${parts[@]}"; do
    if [[ -z "$seg" || "$seg" == "." ]]; then
      continue
    elif [[ "$seg" == ".." ]]; then
      if [[ "$resolved" != "/" ]]; then
        resolved="$(dirname "$resolved" 9>&- 8>&- 7>&-)"
        if [[ -d "$resolved" ]]; then
          resolved="$(cd "$resolved" && pwd -P)"
        fi
      fi
    else
      local next
      if [[ "$resolved" == "/" ]]; then
        next="/$seg"
      else
        next="$resolved/$seg"
      fi
      if [[ -d "$next" ]]; then
        resolved="$(cd "$next" && pwd -P)"
      else
        resolved="$next"
      fi
    fi
  done
  printf '%s\n' "$resolved"
}

# Preflight binary, build artifacts, and persistent shared data BEFORE touching symlinks or services
if [[ ! -x "$NODE_BIN" ]]; then
  echo "Error: Node executable not found at $NODE_BIN" >&2
  exit 1
fi
REAL_NEW_RELEASE="$(cd "$NEW_RELEASE" && pwd -P)"
if [[ ! -f "$REAL_NEW_RELEASE/scripts/monitor.mjs" ]]; then
  echo "Error: Missing $REAL_NEW_RELEASE/scripts/monitor.mjs" >&2
  exit 1
fi
if [[ ! -f "$REAL_NEW_RELEASE/scripts/monitor-daemon.mjs" ]]; then
  echo "Error: Missing $REAL_NEW_RELEASE/scripts/monitor-daemon.mjs" >&2
  exit 1
fi
if [[ ! -f "$REAL_NEW_RELEASE/scripts/visit-stats-server.mjs" ]]; then
  echo "Error: Missing $REAL_NEW_RELEASE/scripts/visit-stats-server.mjs" >&2
  exit 1
fi
if [[ ! -f "$REAL_NEW_RELEASE/dist/index.html" || ! -d "$REAL_NEW_RELEASE/dist/static" ]]; then
  echo "Error: Missing built browser assets at $REAL_NEW_RELEASE/dist (run npm run build:vps first)" >&2
  exit 1
fi
if ! verify_release_dist_readable "$REAL_NEW_RELEASE"; then
  echo "Error: Target release $REAL_NEW_RELEASE failed public dist/script readability preflight" >&2
  exit 1
fi
if [[ -e "$CURRENT_LINK" && ! -L "$CURRENT_LINK" ]]; then
  echo "Error: $CURRENT_LINK exists and is not a symlink; refusing to overwrite" >&2
  exit 1
fi
# Canonicalize SHARED_DATA (resolving symlinks AND lexical `..` in missing parents) BEFORE existence or overlap checks
CANON_SHARED_DATA="$(canonicalize_path "$SHARED_DATA")"
if [[ -L "$CANON_SHARED_DATA" && ! -d "$CANON_SHARED_DATA" ]]; then
  echo "Error: $CANON_SHARED_DATA is a broken symlink" >&2
  exit 1
fi
if [[ ! -d "$CANON_SHARED_DATA" && ! -f "$REAL_NEW_RELEASE/data/products.json" ]]; then
  echo "Error: Shared data directory $CANON_SHARED_DATA does not exist and release has no baseline data/products.json" >&2
  exit 1
fi
if [[ "$REAL_NEW_RELEASE" == "$CANON_SHARED_DATA" || "$CANON_SHARED_DATA" == "$REAL_NEW_RELEASE"/* || "$REAL_NEW_RELEASE" == "$CANON_SHARED_DATA"/* ]]; then
  echo "Error: Release path ($REAL_NEW_RELEASE) overlaps shared data path ($CANON_SHARED_DATA)" >&2
  exit 1
fi

# __RESNODE_LOCK_START__
if ! command -v flock >/dev/null 2>&1 && ! command -v python3 >/dev/null 2>&1; then
  echo "Error: Deployment locking requires either flock or python3; refusing to run unlocked" >&2
  exit 1
fi
# Always derive ONE SINGLE canonical lock path strictly from CANON_SHARED_DATA (ignore inherited DEPLOY_LOCK_FILE; never split lock into a secondary path)
CANON_SHARED_PARENT="$(dirname "$CANON_SHARED_DATA")"
CANON_SHARED_BASE="$(basename "$CANON_SHARED_DATA")"
if [[ ! -d "$CANON_SHARED_PARENT" ]]; then
  mkdir -p "$CANON_SHARED_PARENT"
fi
DEPLOY_LOCK_FILE="$CANON_SHARED_PARENT/.${CANON_SHARED_BASE}.deploy.lock"
if [[ ! -e "$DEPLOY_LOCK_FILE" && ( ! -d "$CANON_SHARED_PARENT" || ! -w "$CANON_SHARED_PARENT" ) ]]; then
  echo "Error: Cannot create deployment lock $DEPLOY_LOCK_FILE under $CANON_SHARED_PARENT" >&2
  exit 1
fi
if [[ -e "$DEPLOY_LOCK_FILE" && ! -w "$DEPLOY_LOCK_FILE" ]]; then
  echo "Error: Cannot open deployment lock $DEPLOY_LOCK_FILE for locking" >&2
  exit 1
fi

# Acquire shared OS-held deployment lock across cutover.sh and rollback.sh before any mutation (fail-closed, unforgeable)
# Prefer python3 single-PID execv so FD 9 holds flock(2), FD 7/8 provide an instant parent-death pipe on SIGKILL,
# and post-lock re-canonicalization prevents SHARED_DATA symlink retargeting races.
if command -v python3 >/dev/null 2>&1; then
  export _RESNODE_SCRIPT_PATH="$SCRIPT_PATH"
  exec python3 -c '
import fcntl, os, sys, tempfile
lock_file, script_path, orig_shared, expected_canon = sys.argv[1:5]
args = sys.argv[5:]

def canon_path(raw):
    abs_p = raw if os.path.isabs(raw) else os.path.join(os.path.realpath(os.getcwd()), raw)
    resolved = "/"
    for seg in abs_p.split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            if resolved != "/":
                resolved = os.path.dirname(resolved)
                if os.path.isdir(resolved):
                    resolved = os.path.realpath(resolved)
        else:
            nxt = "/" + seg if resolved == "/" else resolved + "/" + seg
            resolved = os.path.realpath(nxt) if os.path.isdir(nxt) else nxt
    return resolved

fd = os.open(lock_file, os.O_CREAT | os.O_RDWR, 0o644)
fcntl.flock(fd, fcntl.LOCK_EX)
# Re-verify AFTER acquiring the lock that SHARED_DATA still resolves to the exact canonical target locked
actual_canon = canon_path(orig_shared)
if actual_canon != expected_canon:
    sys.stderr.write(f"Error: SHARED_DATA target changed while waiting for deployment lock ({expected_canon} -> {actual_canon})\n")
    sys.exit(1)
try:
    st_fd = os.fstat(fd)
    st_path = os.stat(lock_file)
    if st_fd.st_ino != st_path.st_ino or st_fd.st_dev != st_path.st_dev:
        sys.stderr.write("Error: Deployment lock file was replaced while waiting for lock\n")
        sys.exit(1)
except OSError:
    sys.stderr.write("Error: Deployment lock file disappeared while waiting for lock\n")
    sys.exit(1)
# Pin SHARED_DATA strictly to the locked canonical directory so re-exec bash never re-dereferences a mutable symlink
os.environ["SHARED_DATA"] = expected_canon
if fd != 9:
    os.dup2(fd, 9)
    os.close(fd)
os.set_inheritable(9, True)
r_fd, w_fd = os.pipe()
if w_fd == 7:
    w_fd = os.dup(w_fd)
    os.close(7)
if r_fd != 7:
    os.dup2(r_fd, 7)
    os.close(r_fd)
if w_fd != 8:
    os.dup2(w_fd, 8)
    os.close(w_fd)
os.set_inheritable(7, True)
os.set_inheritable(8, True)
with open(script_path, "r", encoding="utf-8") as fh:
    lines = fh.readlines()
out = []
skipping = False
for line in lines:
    s = line.strip()
    if s == "# __RESNODE_LOCK_START__":
        skipping = True
        continue
    if s == "# __RESNODE_LOCK_END__":
        skipping = False
        continue
    if not skipping:
        out.append(line)
tf = tempfile.TemporaryFile()
tf.write("".join(out).encode("utf-8"))
tf.seek(0)
os.set_inheritable(tf.fileno(), True)
os.execv("/bin/bash", ["/bin/bash", f"/dev/fd/{tf.fileno()}", *args])
' "$DEPLOY_LOCK_FILE" "$SCRIPT_PATH" "$SHARED_DATA" "$CANON_SHARED_DATA" "$@"
elif command -v flock >/dev/null 2>&1; then
  exec 9>"$DEPLOY_LOCK_FILE"
  flock -x 9
  RECHECK_CANON="$(canonicalize_path "$SHARED_DATA")"
  if [[ "$RECHECK_CANON" != "$CANON_SHARED_DATA" ]]; then
    echo "Error: SHARED_DATA target changed while waiting for deployment lock ($CANON_SHARED_DATA -> $RECHECK_CANON)" >&2
    exit 1
  fi
  if ! "$NODE_BIN" -e 'const fs=require("node:fs");const a=fs.fstatSync(9),b=fs.statSync(process.argv[1]);if(a.ino!==b.ino||a.dev!==b.dev)process.exit(1);' "$DEPLOY_LOCK_FILE" 8>&- 7>&- 2>/dev/null; then
    echo "Error: Deployment lock file was replaced while waiting for lock" >&2
    exit 1
  fi
  SHARED_DATA="$CANON_SHARED_DATA"
else
  echo "Error: Deployment locking requires either flock or python3; refusing to run unlocked" >&2
  exit 1
fi
# __RESNODE_LOCK_END__

# Ensure deployer-owned shared parent is world-traversable (0755) BEFORE running collector-user checks or bootstrap
ensure_shared_parent_traversable "$(dirname "$CANON_SHARED_DATA" 9>&- 8>&- 7>&-)"

if [[ ! -d "$CANON_SHARED_DATA" ]]; then
  if ! run_as_collector mkdir -p "$CANON_SHARED_DATA" 2>/dev/null; then
    mkdir -p "$CANON_SHARED_DATA" 9>&- 8>&- 7>&-
    if [[ -n "$RUN_AS_USER" && "$(id -un 9>&- 8>&- 7>&-)" != "$RUN_AS_USER" ]]; then
      chown "$RUN_AS_USER" "$CANON_SHARED_DATA" 9>&- 8>&- 7>&- 2>/dev/null || true
    fi
  fi
  chmod 0755 "$CANON_SHARED_DATA" 9>&- 8>&- 7>&- 2>/dev/null || true
fi
REAL_SHARED_DATA="$(cd "$CANON_SHARED_DATA" && pwd -P)"

if [[ "$REAL_NEW_RELEASE" == "$REAL_SHARED_DATA" || "$REAL_SHARED_DATA" == "$REAL_NEW_RELEASE"/* || "$REAL_NEW_RELEASE" == "$REAL_SHARED_DATA"/* ]]; then
  echo "Error: Release path ($REAL_NEW_RELEASE) overlaps shared data path ($REAL_SHARED_DATA)" >&2
  exit 1
fi

if [[ -L "$REAL_SHARED_DATA/v2" || ( -e "$REAL_SHARED_DATA/v2" && ! -d "$REAL_SHARED_DATA/v2" ) ]]; then
  echo "Error: $REAL_SHARED_DATA/v2 is a symlink or non-directory; refusing to proceed" >&2
  exit 1
fi
if [[ -L "$REAL_SHARED_DATA/v2/latest.json" || ( -e "$REAL_SHARED_DATA/v2/latest.json" && ! -f "$REAL_SHARED_DATA/v2/latest.json" ) ]]; then
  echo "Error: $REAL_SHARED_DATA/v2/latest.json is a symlink or non-regular file; refusing to overwrite" >&2
  exit 1
fi

# Bootstrap initial baseline files atomically ONLY if missing in shared data (never leave truncated file or overwrite persistent data)
if [[ ! -f "$REAL_SHARED_DATA/products.json" && -f "$REAL_NEW_RELEASE/data/products.json" ]]; then
  atomic_bootstrap_json "$REAL_NEW_RELEASE/data/products.json" "$REAL_SHARED_DATA/products.json"
fi
if [[ ! -f "$REAL_SHARED_DATA/fx.json" && -f "$REAL_NEW_RELEASE/data/fx.json" ]]; then
  atomic_bootstrap_json "$REAL_NEW_RELEASE/data/fx.json" "$REAL_SHARED_DATA/fx.json"
fi
if [[ ! -f "$REAL_SHARED_DATA/products.json" ]]; then
  echo "Error: Missing persistent baseline $REAL_SHARED_DATA/products.json" >&2
  exit 1
fi
if ! run_as_collector test -w "$REAL_SHARED_DATA"; then
  echo "Error: Collector user cannot write to $REAL_SHARED_DATA" >&2
  exit 1
fi

# Validate Nginx config BEFORE stopping services or modifying release symlinks
run_supervised "$PWD" "$NGINX_BIN" -t

wait_for_collector_exit() {
  local deadline=$((SECONDS + 35))
  local active_state=""
  local query_rc=0
  while (( SECONDS < deadline )); do
    query_rc=0
    active_state="$("$SYSTEMCTL_BIN" show -p ActiveState --value resnode-radar 9>&- 8>&- 7>&- 2>/dev/null)" || query_rc=$?
    if [[ "$query_rc" -eq 0 ]]; then
      case "$active_state" in
        inactive|failed|dead)
          return 0
          ;;
      esac
    fi
    sleep 0.2 9>&- 8>&- 7>&-
  done
  echo "Error: Collector service resnode-radar did not confirm exit after stop (rc=$query_rc, state=$active_state)" >&2
  return 1
}

DATA_BACKUP=""
COLLECTOR_STOPPED=0
PREV_CURRENT_TARGET=""
if [[ -L "$CURRENT_LINK" ]]; then
  PREV_CURRENT_TARGET="$(readlink "$CURRENT_LINK" 9>&- 8>&- 7>&- || true)"
fi
HAD_PRIOR_LATEST=0
LATEST_BACKUP=""
SEO_BACKUP=""
LLMS_TXT_BACKUP=""
LLMS_FULL_BACKUP=""
STASHED_SEO=0
STASHED_LLMS_TXT=0
STASHED_LLMS_FULL=0
CANDIDATE_STARTED=0
PRE_CUTOVER_PRODUCTS_SHA=""
WROTE_LATEST=0
SWITCHED_CURRENT=0
COMMITTED=0
on_signal() {
  local sig_rc="$1"
  trap - TERM INT HUP
  if [[ -n "$ACTIVE_SUPERVISOR_PID" ]]; then
    kill -TERM "$ACTIVE_SUPERVISOR_PID" 2>/dev/null || true
    wait "$ACTIVE_SUPERVISOR_PID" 2>/dev/null || true
    ACTIVE_SUPERVISOR_PID=""
  fi
  exit "$sig_rc"
}
trap 'on_signal 143' TERM
trap 'on_signal 130' INT
trap 'on_signal 129' HUP

restore_live_cache_entry() {
  local live_path="$1"
  local backup_path="$2"
  local was_stashed="$3"
  local candidate_ran="$4"
  if [[ "$was_stashed" -eq 0 && "$candidate_ran" -eq 0 ]]; then
    return 0
  fi
  if [[ -e "$live_path" || -L "$live_path" ]]; then
    if ! run_supervised "/" rm -rf "$live_path" || [[ -e "$live_path" || -L "$live_path" ]]; then
      echo "Error: Failed to remove candidate live cache $live_path during cutover recovery" >&2
      return 1
    fi
  fi
  if [[ "$was_stashed" -eq 1 ]]; then
    if [[ -z "$backup_path" || ( ! -e "$backup_path" && ! -L "$backup_path" ) ]]; then
      echo "Error: Stashed live cache backup $backup_path is missing during cutover recovery" >&2
      return 1
    fi
    if ! run_supervised "/" mv "$backup_path" "$live_path" || [[ ( ! -e "$live_path" && ! -L "$live_path" ) || -e "$backup_path" || -L "$backup_path" ]]; then
      echo "Error: Failed to restore live cache $live_path from $backup_path during cutover recovery" >&2
      return 1
    fi
  fi
  return 0
}

cleanup_on_error() {
  local exit_code=$?
  trap - TERM INT HUP
  if [[ -n "$ACTIVE_SUPERVISOR_PID" ]]; then
    kill -TERM "$ACTIVE_SUPERVISOR_PID" 2>/dev/null || true
    wait "$ACTIVE_SUPERVISOR_PID" 2>/dev/null || true
    ACTIVE_SUPERVISOR_PID=""
  fi
  if [[ "$COMMITTED" -eq 1 ]]; then
    # Release is already committed; NEVER roll back or restore prior backups over the live release.
    if [[ -n "$SEO_BACKUP" && ( -e "$SEO_BACKUP" || -L "$SEO_BACKUP" ) ]]; then
      run_supervised "/" rm -rf "$SEO_BACKUP" || true
      SEO_BACKUP=""
    fi
    if [[ -n "$LLMS_TXT_BACKUP" && ( -e "$LLMS_TXT_BACKUP" || -L "$LLMS_TXT_BACKUP" ) ]]; then
      run_supervised "/" rm -rf "$LLMS_TXT_BACKUP" || true
      LLMS_TXT_BACKUP=""
    fi
    if [[ -n "$LLMS_FULL_BACKUP" && ( -e "$LLMS_FULL_BACKUP" || -L "$LLMS_FULL_BACKUP" ) ]]; then
      run_supervised "/" rm -rf "$LLMS_FULL_BACKUP" || true
      LLMS_FULL_BACKUP=""
    fi
    if [[ -n "$LATEST_BACKUP" && -f "$LATEST_BACKUP" ]]; then
      run_supervised "/" rm -f "$LATEST_BACKUP" || true
      LATEST_BACKUP=""
    fi
    exit "$exit_code"
  fi
  if [[ "$exit_code" -ne 0 ]]; then
    if [[ -n "$DATA_BACKUP" && ( -d "$DATA_BACKUP" || -L "$DATA_BACKUP" ) ]]; then
      run_supervised "/" rm -f "$REAL_NEW_RELEASE/data" 2>/dev/null || true
      run_supervised "/" mv "$DATA_BACKUP" "$REAL_NEW_RELEASE/data" || true
      DATA_BACKUP=""
    fi
    if [[ "$SWITCHED_CURRENT" -eq 1 ]]; then
      # Fail-closed: MUST confirm candidate collector has completely exited BEFORE touching latest.json, live SEO/GEO, or restarting services; preserve all backups if stop cannot be confirmed
      if ! "$SYSTEMCTL_BIN" stop resnode-radar 9>&- 8>&- 7>&- || ! wait_for_collector_exit; then
        echo "Error: Could not confirm candidate resnode-radar shutdown during recovery; refusing to restore pointer or delete backups while candidate may still publish" >&2
        exit "$exit_code"
      fi
    fi
    local seo_has_backup=0
    local llms_txt_has_backup=0
    local llms_full_has_backup=0
    if [[ -n "$SEO_BACKUP" && ( -e "$SEO_BACKUP" || -L "$SEO_BACKUP" ) ]]; then seo_has_backup=1; fi
    if [[ -n "$LLMS_TXT_BACKUP" && ( -e "$LLMS_TXT_BACKUP" || -L "$LLMS_TXT_BACKUP" ) ]]; then llms_txt_has_backup=1; fi
    if [[ -n "$LLMS_FULL_BACKUP" && ( -e "$LLMS_FULL_BACKUP" || -L "$LLMS_FULL_BACKUP" ) ]]; then llms_full_has_backup=1; fi
    if [[ "$STASHED_SEO" -eq 1 || "$seo_has_backup" -eq 1 || "$STASHED_LLMS_TXT" -eq 1 || "$llms_txt_has_backup" -eq 1 || "$STASHED_LLMS_FULL" -eq 1 || "$llms_full_has_backup" -eq 1 || "$CANDIDATE_STARTED" -eq 1 ]]; then
      local cache_restore_ok=1
      local seo_need_restore=0
      local llms_txt_need_restore=0
      local llms_full_need_restore=0
      if [[ "$STASHED_SEO" -eq 1 || "$seo_has_backup" -eq 1 ]]; then seo_need_restore=1; fi
      if [[ "$STASHED_LLMS_TXT" -eq 1 || "$llms_txt_has_backup" -eq 1 ]]; then llms_txt_need_restore=1; fi
      if [[ "$STASHED_LLMS_FULL" -eq 1 || "$llms_full_has_backup" -eq 1 ]]; then llms_full_need_restore=1; fi
      if ! restore_live_cache_entry "$REAL_SHARED_DATA/seo" "$SEO_BACKUP" "$seo_need_restore" "$CANDIDATE_STARTED"; then
        cache_restore_ok=0
      else
        SEO_BACKUP=""
        STASHED_SEO=0
      fi
      if ! restore_live_cache_entry "$REAL_SHARED_DATA/llms.txt" "$LLMS_TXT_BACKUP" "$llms_txt_need_restore" "$CANDIDATE_STARTED"; then
        cache_restore_ok=0
      else
        LLMS_TXT_BACKUP=""
        STASHED_LLMS_TXT=0
      fi
      if ! restore_live_cache_entry "$REAL_SHARED_DATA/llms-full.txt" "$LLMS_FULL_BACKUP" "$llms_full_need_restore" "$CANDIDATE_STARTED"; then
        cache_restore_ok=0
      else
        LLMS_FULL_BACKUP=""
        STASHED_LLMS_FULL=0
      fi
      if [[ "$cache_restore_ok" -ne 1 ]]; then
        echo "Error: Failed to verify restoration of live SEO/GEO caches during cutover recovery; aborting service restart" >&2
        exit "$exit_code"
      fi
    fi
    if [[ "$WROTE_LATEST" -eq 1 ]]; then
      local post_stop_sha=""
      if [[ -f "$REAL_SHARED_DATA/products.json" ]]; then
        post_stop_sha="$(sha256_file "$REAL_SHARED_DATA/products.json" 2>/dev/null || true)"
      fi
      if [[ "$HAD_PRIOR_LATEST" -eq 1 ]]; then
        if [[ -z "$LATEST_BACKUP" || ! -f "$LATEST_BACKUP" || ! -r "$LATEST_BACKUP" ]]; then
          echo "Error: Prior v2/latest.json backup is missing or unreadable during cutover recovery; aborting service restart" >&2
          exit "$exit_code"
        fi
        if [[ ! -d "$REAL_SHARED_DATA/v2" || ! -x "$REAL_SHARED_DATA/v2" || ! -w "$REAL_SHARED_DATA/v2" ]]; then
          echo "Error: $REAL_SHARED_DATA/v2 is inaccessible during cutover recovery; aborting service restart (preserving $LATEST_BACKUP)" >&2
          exit "$exit_code"
        fi
        if [[ -d "$REAL_SHARED_DATA/v2/latest.json" || -L "$REAL_SHARED_DATA/v2/latest.json" ]]; then
          echo "Error: $REAL_SHARED_DATA/v2/latest.json is a directory or symlink during cutover recovery; aborting service restart (preserving $LATEST_BACKUP)" >&2
          exit "$exit_code"
        fi
        local prior_was_v1_fallback=0
        if pointer_is_v1_fallback "$LATEST_BACKUP"; then
          prior_was_v1_fallback=1
        fi
        if [[ "$prior_was_v1_fallback" -eq 1 ]]; then
          if ! run_supervised "/" mv -f "$LATEST_BACKUP" "$REAL_SHARED_DATA/v2/latest.json" || [[ ! -f "$REAL_SHARED_DATA/v2/latest.json" || -d "$REAL_SHARED_DATA/v2/latest.json" || -L "$REAL_SHARED_DATA/v2/latest.json" || -e "$LATEST_BACKUP" ]]; then
            echo "Error: Failed to restore prior v1-fallback pointer during cutover recovery; aborting service restart (preserving $LATEST_BACKUP)" >&2
            exit "$exit_code"
          fi
          LATEST_BACKUP=""
          if ! run_supervised "/" rm -f "$REAL_SHARED_DATA/products.json.gz" || [[ -e "$REAL_SHARED_DATA/products.json.gz" ]]; then
            echo "Error: Failed to remove stale products.json.gz during v1-fallback recovery; aborting service restart" >&2
            exit "$exit_code"
          fi
          if ! ensure_nginx_public_permissions "$REAL_SHARED_DATA" || ! verify_v1_fallback_as_collector "$REAL_SHARED_DATA"; then
            echo "Error: Collector service context cannot verify restored v1-fallback state during cutover recovery; aborting service restart" >&2
            exit "$exit_code"
          fi
        elif [[ -n "$PRE_CUTOVER_PRODUCTS_SHA" && "$post_stop_sha" != "$PRE_CUTOVER_PRODUCTS_SHA" ]]; then
          # Candidate legitimately published a newer snapshot before readiness failed; rebuild & verify complete v2 snapshot + pointer as collector!
          if ! run_as_collector_supervised "$REAL_NEW_RELEASE" env MONITOR_DATA_DIR="$REAL_SHARED_DATA" "$NODE_BIN" "$REAL_NEW_RELEASE/scripts/monitor.mjs" --seed-v2-from-v1 || ! ensure_nginx_public_permissions "$REAL_SHARED_DATA" || ! verify_v2_state_as_collector "$REAL_SHARED_DATA"; then
            echo "Error: Failed to reconcile and verify v2 snapshot & pointer with updated products.json during cutover recovery; aborting service restart (preserving $LATEST_BACKUP)" >&2
            exit "$exit_code"
          fi
          run_supervised "/" rm -f "$LATEST_BACKUP" || true
          LATEST_BACKUP=""
        else
          if ! run_supervised "/" mv -f "$LATEST_BACKUP" "$REAL_SHARED_DATA/v2/latest.json" || [[ ! -f "$REAL_SHARED_DATA/v2/latest.json" || -d "$REAL_SHARED_DATA/v2/latest.json" || -L "$REAL_SHARED_DATA/v2/latest.json" || -e "$LATEST_BACKUP" ]]; then
            echo "Error: Failed to restore prior v2/latest.json during cutover recovery; aborting service restart (preserving $LATEST_BACKUP)" >&2
            exit "$exit_code"
          fi
          LATEST_BACKUP=""
          local require_v1_parity=1
          if [[ "$SWITCHED_CURRENT" -eq 0 ]]; then
            # Only skip v1 parity when products.json ALREADY disagreed with the pre-cutover pointer BEFORE cutover ran
            # (e.g., pre-existing corrupt products.json where cutover failed before touching current or products.json).
            if ! pointer_matches_v1_sha "$REAL_SHARED_DATA/v2/latest.json" "$PRE_CUTOVER_PRODUCTS_SHA"; then
              require_v1_parity=0
            fi
          fi
          if ! ensure_nginx_public_permissions "$REAL_SHARED_DATA" || ! verify_v2_state_as_collector "$REAL_SHARED_DATA" "$require_v1_parity"; then
            # Snapshot body or gzip sidecar may have been moved/damaged; rebuild from products.json and re-verify as collector!
            if ! run_as_collector_supervised "$REAL_NEW_RELEASE" env MONITOR_DATA_DIR="$REAL_SHARED_DATA" "$NODE_BIN" "$REAL_NEW_RELEASE/scripts/monitor.mjs" --seed-v2-from-v1 || ! ensure_nginx_public_permissions "$REAL_SHARED_DATA" || ! verify_v2_state_as_collector "$REAL_SHARED_DATA" 1; then
              echo "Error: Restored v2 state failed collector-context verification during cutover recovery; aborting service restart" >&2
              exit "$exit_code"
            fi
          fi
        fi
      elif [[ "$HAD_PRIOR_LATEST" -eq 0 ]]; then
        if [[ -e "$REAL_SHARED_DATA/v2" && ( ! -x "$REAL_SHARED_DATA/v2" || ! -w "$REAL_SHARED_DATA/v2" ) ]]; then
          echo "Error: $REAL_SHARED_DATA/v2 is inaccessible during cutover recovery; aborting service restart" >&2
          exit "$exit_code"
        fi
        if [[ -d "$REAL_SHARED_DATA/v2/latest.json" || -L "$REAL_SHARED_DATA/v2/latest.json" ]]; then
          echo "Error: $REAL_SHARED_DATA/v2/latest.json is a directory or symlink during cutover recovery; aborting service restart" >&2
          exit "$exit_code"
        fi
        if ! run_supervised "/" rm -f "$REAL_SHARED_DATA/v2/latest.json" || [[ -e "$REAL_SHARED_DATA/v2/latest.json" || -L "$REAL_SHARED_DATA/v2/latest.json" ]]; then
          echo "Error: Failed to remove v2/latest.json during cutover recovery; aborting service restart" >&2
          exit "$exit_code"
        fi
        if ! run_supervised "/" rm -f "$REAL_SHARED_DATA/products.json.gz" || [[ -e "$REAL_SHARED_DATA/products.json.gz" ]]; then
          echo "Error: Failed to remove products.json.gz during cutover recovery; aborting service restart" >&2
          exit "$exit_code"
        fi
        if ! ensure_nginx_public_permissions "$REAL_SHARED_DATA" || ! verify_v1_baseline_as_collector "$REAL_SHARED_DATA"; then
          echo "Error: Collector service context cannot verify recovered v1 baseline during cutover recovery; aborting service restart" >&2
          exit "$exit_code"
        fi
      fi
    fi
    if [[ "$SWITCHED_CURRENT" -eq 1 ]]; then
      if [[ -n "$PREV_CURRENT_TARGET" ]]; then
        echo "Warning: Restoring previous $CURRENT_LINK -> $PREV_CURRENT_TARGET..." >&2
        if ! ln -sfn "$PREV_CURRENT_TARGET" "$CURRENT_LINK" 9>&- 8>&- 7>&- || [[ "$(readlink "$CURRENT_LINK" 9>&- 8>&- 7>&- 2>/dev/null || true)" != "$PREV_CURRENT_TARGET" ]]; then
          echo "Error: Failed to restore $CURRENT_LINK -> $PREV_CURRENT_TARGET during cutover recovery; aborting service restart" >&2
          exit "$exit_code"
        fi
        "$SYSTEMCTL_BIN" restart resnode-radar-stats 9>&- 8>&- 7>&- || true
        "$SYSTEMCTL_BIN" restart resnode-radar 9>&- 8>&- 7>&- || true
      else
        echo "Warning: Removing failed initial $CURRENT_LINK and stopping candidate services..." >&2
        if ! run_supervised "/" rm -f "$CURRENT_LINK" || [[ -e "$CURRENT_LINK" || -L "$CURRENT_LINK" ]]; then
          echo "Error: Failed to remove failed $CURRENT_LINK during cutover recovery" >&2
          exit "$exit_code"
        fi
        "$SYSTEMCTL_BIN" stop resnode-radar-stats 9>&- 8>&- 7>&- || true
      fi
    elif [[ "$COLLECTOR_STOPPED" -eq 1 ]]; then
      echo "Warning: Cutover failed after stopping resnode-radar; attempting service recovery..." >&2
      "$SYSTEMCTL_BIN" start resnode-radar 9>&- 8>&- 7>&- || true
    fi
  fi
  if [[ -n "$LATEST_BACKUP" && -f "$LATEST_BACKUP" ]]; then
    run_supervised "/" rm -f "$LATEST_BACKUP" || true
  fi
  exit "$exit_code"
}
trap cleanup_on_error EXIT

verify_service_readiness() {
  "$SYSTEMCTL_BIN" is-active --quiet resnode-radar-stats 9>&- 8>&- 7>&-
  "$SYSTEMCTL_BIN" is-active --quiet resnode-radar 9>&- 8>&- 7>&-
  local probe_url="$STATS_HEALTH_URL"
  if [[ -n "$probe_url" && "$probe_url" != "off" ]]; then
    local attempt=0
    while (( attempt < 15 )); do
      if command -v curl >/dev/null 2>&1; then
        if curl -fsS --max-time 2 "$probe_url" 9>&- 8>&- 7>&- >/dev/null 2>&1; then
          return 0
        fi
      elif "$NODE_BIN" -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(2000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));' "$probe_url" 9>&- 8>&- 7>&- >/dev/null 2>&1; then
        return 0
      fi
      sleep 0.3 9>&- 8>&- 7>&-
      attempt=$((attempt + 1))
    done
    echo "Error: Local HTTP readiness probe failed for $probe_url" >&2
    return 1
  fi
}

echo "[1/6] Linking persistent data directory..."
DATA_ALREADY_LINKED=0
if [[ -L "$REAL_NEW_RELEASE/data" ]]; then
  EXISTING_DATA_RESOLVED="$(cd "$REAL_NEW_RELEASE/data" 2>/dev/null && pwd -P || true)"
  if [[ "$EXISTING_DATA_RESOLVED" == "$REAL_SHARED_DATA" && ! -L "$REAL_SHARED_DATA/data" ]]; then
    DATA_ALREADY_LINKED=1
  fi
fi
if [[ "$DATA_ALREADY_LINKED" -eq 0 ]]; then
  if [[ -L "$REAL_NEW_RELEASE/data" || -d "$REAL_NEW_RELEASE/data" ]]; then
    DATA_BACKUP="$REAL_NEW_RELEASE/.data-pre-link.$$"
    mv "$REAL_NEW_RELEASE/data" "$DATA_BACKUP" 9>&- 8>&- 7>&-
  elif [[ -e "$REAL_NEW_RELEASE/data" ]]; then
    echo "Error: Unexpected non-directory file at $REAL_NEW_RELEASE/data" >&2
    exit 1
  fi
  ln -s "$REAL_SHARED_DATA" "$REAL_NEW_RELEASE/data" 9>&- 8>&- 7>&-

  RESOLVED_RELEASE_DATA="$(cd "$REAL_NEW_RELEASE/data" && pwd -P)"
  if [[ ! -L "$REAL_NEW_RELEASE/data" || "$RESOLVED_RELEASE_DATA" != "$REAL_SHARED_DATA" || -L "$REAL_SHARED_DATA/data" ]]; then
    echo "Error: $REAL_NEW_RELEASE/data failed symlink verification (resolved: $RESOLVED_RELEASE_DATA)" >&2
    exit 1
  fi
  if [[ -n "$DATA_BACKUP" && ( -d "$DATA_BACKUP" || -L "$DATA_BACKUP" ) ]]; then
    run_supervised "$PWD" rm -rf "$DATA_BACKUP"
    DATA_BACKUP=""
  fi
fi

echo "[2/6] Publishing immutable browser assets atomically to $SHARED_STATIC..."
atomic_copy_static_tree "$REAL_NEW_RELEASE/dist/static" "$SHARED_STATIC"

echo "[3/6] Stopping legacy collector service and waiting for exit before v2 seed..."
COLLECTOR_STOPPED=1
run_supervised "$PWD" "$SYSTEMCTL_BIN" stop resnode-radar
wait_for_collector_exit

# Snapshot any prior v2 pointer & settled products.json sha256 ONLY AFTER the old collector has completely exited
if [[ -L "$REAL_SHARED_DATA/v2" || ( -e "$REAL_SHARED_DATA/v2" && ! -d "$REAL_SHARED_DATA/v2" ) ]]; then
  echo "Error: $REAL_SHARED_DATA/v2 is a symlink or non-directory; refusing to proceed" >&2
  exit 1
fi
if [[ -L "$REAL_SHARED_DATA/v2/latest.json" || ( -e "$REAL_SHARED_DATA/v2/latest.json" && ! -f "$REAL_SHARED_DATA/v2/latest.json" ) ]]; then
  echo "Error: $REAL_SHARED_DATA/v2/latest.json is a symlink or non-regular file; refusing to overwrite" >&2
  exit 1
fi
PRE_CUTOVER_PRODUCTS_SHA="$(sha256_file "$REAL_SHARED_DATA/products.json")"
if [[ -f "$REAL_SHARED_DATA/v2/latest.json" ]]; then
  HAD_PRIOR_LATEST=1
  LATEST_BACKUP="$REAL_SHARED_DATA/v2/.latest.pre-cutover.$$"
  run_supervised "$PWD" cp -p "$REAL_SHARED_DATA/v2/latest.json" "$LATEST_BACKUP"
fi

echo "[4/6] Seeding initial v2 snapshot from persistent products.json (single-writer locked)..."
WROTE_LATEST=1
run_as_collector_supervised "$REAL_NEW_RELEASE" env MONITOR_DATA_DIR="$REAL_SHARED_DATA" "$NODE_BIN" "$REAL_NEW_RELEASE/scripts/monitor.mjs" --seed-v2-from-v1
ensure_nginx_public_permissions "$REAL_SHARED_DATA"
if ! verify_v2_state_as_collector "$REAL_SHARED_DATA"; then
  echo "Error: v2 snapshot & pointer failed collector-context verification at $REAL_SHARED_DATA/v2/latest.json" >&2
  exit 1
fi

echo "[5/6] Switching $CURRENT_LINK symlink and starting services..."
(umask 022 && mkdir -p "$(dirname "$CURRENT_LINK" 9>&- 8>&- 7>&-)" 9>&- 8>&- 7>&-)
if [[ -e "$REAL_SHARED_DATA/seo" || -L "$REAL_SHARED_DATA/seo" ]]; then
  SEO_BACKUP="$REAL_SHARED_DATA/.seo.pre-cutover.$$"
  run_supervised "$PWD" mv "$REAL_SHARED_DATA/seo" "$SEO_BACKUP"
  STASHED_SEO=1
fi
if [[ -e "$REAL_SHARED_DATA/llms.txt" || -L "$REAL_SHARED_DATA/llms.txt" ]]; then
  LLMS_TXT_BACKUP="$REAL_SHARED_DATA/.llms.txt.pre-cutover.$$"
  run_supervised "$PWD" mv "$REAL_SHARED_DATA/llms.txt" "$LLMS_TXT_BACKUP"
  STASHED_LLMS_TXT=1
fi
if [[ -e "$REAL_SHARED_DATA/llms-full.txt" || -L "$REAL_SHARED_DATA/llms-full.txt" ]]; then
  LLMS_FULL_BACKUP="$REAL_SHARED_DATA/.llms-full.txt.pre-cutover.$$"
  run_supervised "$PWD" mv "$REAL_SHARED_DATA/llms-full.txt" "$LLMS_FULL_BACKUP"
  STASHED_LLMS_FULL=1
fi
SWITCHED_CURRENT=1
ln -sfn "$REAL_NEW_RELEASE" "$CURRENT_LINK" 9>&- 8>&- 7>&-
run_supervised "$PWD" "$SYSTEMCTL_BIN" restart resnode-radar-stats
CANDIDATE_STARTED=1
run_supervised "$PWD" "$SYSTEMCTL_BIN" start resnode-radar
verify_service_readiness

echo "[6/6] Verifying and reloading Nginx configuration..."
verify_release_dist_readable "$REAL_NEW_RELEASE" "$SHARED_STATIC"
run_supervised "$PWD" "$NGINX_BIN" -t
run_supervised "$PWD" "$SYSTEMCTL_BIN" reload nginx

COMMITTED=1
SWITCHED_CURRENT=0
COLLECTOR_STOPPED=0
WROTE_LATEST=0
CANDIDATE_STARTED=0
STASHED_SEO=0
STASHED_LLMS_TXT=0
STASHED_LLMS_FULL=0
if [[ -n "$SEO_BACKUP" && ( -e "$SEO_BACKUP" || -L "$SEO_BACKUP" ) ]]; then
  run_supervised "/" rm -rf "$SEO_BACKUP" || true
  SEO_BACKUP=""
fi
if [[ -n "$LLMS_TXT_BACKUP" && ( -e "$LLMS_TXT_BACKUP" || -L "$LLMS_TXT_BACKUP" ) ]]; then
  run_supervised "/" rm -rf "$LLMS_TXT_BACKUP" || true
  LLMS_TXT_BACKUP=""
fi
if [[ -n "$LLMS_FULL_BACKUP" && ( -e "$LLMS_FULL_BACKUP" || -L "$LLMS_FULL_BACKUP" ) ]]; then
  run_supervised "/" rm -rf "$LLMS_FULL_BACKUP" || true
  LLMS_FULL_BACKUP=""
fi
if [[ -n "$LATEST_BACKUP" && -f "$LATEST_BACKUP" ]]; then
  run_supervised "/" rm -f "$LATEST_BACKUP" || true
  LATEST_BACKUP=""
fi
echo "Cutover complete."
