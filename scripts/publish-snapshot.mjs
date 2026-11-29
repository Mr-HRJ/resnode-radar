import { execFile } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { FxSnapshotSchema } from "@resnode-radar/contracts";
import { isFxSnapshot } from "../apps/collector/src/fx/fx-rates.js";
import { validateMonitorPayload } from "../apps/collector/src/validate.js";

const exec = promisify(execFile);

const PROTECTED_BRANCHES = new Set(["main", "master"]);
const RESERVED_GIT_BRANCH_NAMES = new Set([
  "HEAD",
  "FETCH_HEAD",
  "ORIG_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_HEAD",
  "AUTO_MERGE"
]);
const ALLOWED_SNAPSHOT_PATHS = new Set(["data/products.json", "data/fx.json"]);

export function assertValidGitRemoteName(remote) {
  const raw = typeof remote === "string" ? remote : String(remote ?? "");
  const name = raw.trim();
  if (!name || name !== raw || name.startsWith("-") || /[\x00-\x20\x7f\s]/.test(name)) {
    throw new Error(`Invalid snapshot destination remote: "${remote}"`);
  }
  return name;
}

export function assertValidGitBranchName(branch) {
  const raw = typeof branch === "string" ? branch : String(branch ?? "");
  const name = raw.trim();
  if (!name || name !== raw) {
    throw new Error(`Invalid snapshot destination branch: "${branch}"`);
  }
  if (
    name === "@" ||
    RESERVED_GIT_BRANCH_NAMES.has(name.toUpperCase()) ||
    name.startsWith("-") ||
    /^refs\//i.test(name) ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.endsWith(".lock") ||
    name.includes("//") ||
    name.includes("..") ||
    name.includes("@{") ||
    /[\x00-\x20\x7f~^:?*[\\\s]/.test(name)
  ) {
    throw new Error(`Invalid snapshot destination branch: "${branch}"`);
  }
  for (const segment of name.split("/")) {
    if (!segment || segment.startsWith(".") || segment.endsWith(".lock")) {
      throw new Error(`Invalid snapshot destination branch: "${branch}"`);
    }
  }
  return name;
}

export function resolvePublishSnapshotPaths(
  cwd,
  { file = null, fxFile = null, env = process.env } = {}
) {
  const resolvedCwd = resolve(cwd || process.cwd());
  const explicitFile = typeof file === "string" && file.trim() ? file.trim() : "";
  const envOutput =
    typeof env?.MONITOR_OUTPUT === "string" && env.MONITOR_OUTPUT.trim()
      ? env.MONITOR_OUTPUT.trim()
      : "";
  const envDataDir =
    typeof env?.MONITOR_DATA_DIR === "string" && env.MONITOR_DATA_DIR.trim()
      ? env.MONITOR_DATA_DIR.trim()
      : "";

  let productsPath;
  if (explicitFile) {
    productsPath = resolve(resolvedCwd, explicitFile);
  } else if (envOutput) {
    productsPath = resolve(resolvedCwd, envOutput);
  } else if (envDataDir) {
    productsPath = join(resolve(resolvedCwd, envDataDir), "products.json");
  } else {
    productsPath = join(resolvedCwd, "data/products.json");
  }

  const explicitFx = typeof fxFile === "string" && fxFile.trim() ? fxFile.trim() : "";
  const envFxFile =
    typeof env?.MONITOR_FX_FILE === "string" && env.MONITOR_FX_FILE.trim()
      ? env.MONITOR_FX_FILE.trim()
      : "";
  const fxExplicit = Boolean(explicitFx || envFxFile);
  const fxPath = explicitFx
    ? resolve(resolvedCwd, explicitFx)
    : envFxFile
      ? resolve(resolvedCwd, envFxFile)
      : join(dirname(productsPath), "fx.json");

  return { productsPath, fxPath, fxExplicit };
}

function resolveLocalGitDir(cwd, remoteUrl) {
  const raw = String(remoteUrl || "").trim();
  if (!raw) return null;
  let localPath = null;
  if (/^file:\/\//i.test(raw)) {
    try {
      localPath = fileURLToPath(raw);
    } catch {
      return null;
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) || /^[^/\\]+@[^:]+:/.test(raw)) {
    return null;
  } else {
    localPath = resolve(cwd, raw);
  }
  if (!localPath || !existsSync(localPath)) return null;
  if (existsSync(join(localPath, "HEAD")) && existsSync(join(localPath, "objects"))) {
    return { kind: "bare", path: localPath };
  }
  if (existsSync(join(localPath, ".git"))) {
    return { kind: "worktree", path: localPath };
  }
  return null;
}

// A separate index keeps the user's branch, staged changes and working tree intact.
// A normal push also refuses to overwrite a concurrent CI publication.
export async function publishSnapshot(
  cwd,
  {
    branch = "data",
    remote = "origin",
    file = null,
    fxFile = null,
    env: envOverrides = process.env,
    logger = console
  } = {}
) {
  const gitRaw = async (args, env) =>
    (await exec("git", args, { cwd, env, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  const git = async (args, env) => (await gitRaw(args, env)).trim();

  // Validate destination remote/branch names and freeze + validate exact local v1 + optional FX bytes
  // strictly BEFORE running ANY git command or performing remote baseline checks.
  const targetRemote = assertValidGitRemoteName(remote);
  const targetBranch = assertValidGitBranchName(branch);

  if (PROTECTED_BRANCHES.has(targetBranch.toLowerCase())) {
    throw new Error(`Refusing to publish snapshot to protected default branch "${targetBranch}"`);
  }

  const { productsPath, fxPath, fxExplicit } = resolvePublishSnapshotPaths(cwd, {
    file,
    fxFile,
    env: envOverrides
  });
  const productsBytes = readFileSync(productsPath);
  let fxBytes = null;
  if (fxExplicit) {
    let fxStat;
    try {
      fxStat = statSync(fxPath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw new Error(`Configured FX snapshot file not found: ${fxPath}`);
      }
      throw err;
    }
    if (!fxStat.isFile()) {
      throw new Error(`Configured FX snapshot file not found: ${fxPath}`);
    }
    fxBytes = readFileSync(fxPath);
  } else {
    try {
      fxBytes = readFileSync(fxPath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  const snapshot = JSON.parse(productsBytes.toString("utf8"));
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new Error("Snapshot must be a non-null JSON object");
  }
  if (!Number.isFinite(Date.parse(snapshot.generatedAt))) {
    throw new Error("Snapshot has no valid collection time");
  }
  if (!Array.isArray(snapshot.products) || snapshot.products.length === 0) {
    throw new Error("Snapshot must contain a non-empty products array");
  }
  const validationErrors = validateMonitorPayload(snapshot);
  if (validationErrors.length > 0) {
    throw new Error(
      `Refusing to publish invalid monitor snapshot (${validationErrors.length} error(s)): ${validationErrors.slice(0, 5).join("; ")}`
    );
  }
  if (fxBytes !== null) {
    let parsedFx;
    try {
      parsedFx = JSON.parse(fxBytes.toString("utf8"));
    } catch (err) {
      throw new Error(`Invalid FX snapshot JSON at ${fxPath}: ${err?.message || err}`);
    }
    if (!parsedFx || typeof parsedFx !== "object" || Array.isArray(parsedFx)) {
      throw new Error(`Invalid FX snapshot JSON at ${fxPath}: expected a JSON object`);
    }
    const fxSchemaResult = FxSnapshotSchema.safeParse(parsedFx);
    if (!fxSchemaResult.success) {
      const issues = fxSchemaResult.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
      throw new Error(`Invalid FX snapshot at ${fxPath}: ${issues}`);
    }
    if (!isFxSnapshot(parsedFx)) {
      throw new Error(
        `Invalid FX snapshot at ${fxPath}: failed collector CNY reference-rate validation (requires base=CNY, valid non-future date, https sourceUrl, CNY=1, and positive USD/EUR/ISO-4217 rates)`
      );
    }
  }

  const checkedBranch = await git(["check-ref-format", "--branch", targetBranch]);
  if (checkedBranch !== targetBranch) {
    throw new Error(`Invalid snapshot destination branch: "${branch}"`);
  }

  let currentBranch = "";
  try {
    currentBranch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  } catch {
    // Detached HEAD has no local branch name
  }
  if (currentBranch && targetBranch === currentBranch) {
    throw new Error(`Refusing to publish snapshot to current HEAD branch "${targetBranch}"`);
  }

  // H1: Resolve the ACTUAL push destination URL(s) via `git remote get-url --push`
  // (NOT the fetch URL) so split fetch/push remotes cannot bypass default-branch or tree guards.
  let fetchUrl = "";
  try {
    fetchUrl = await git(["remote", "get-url", targetRemote]);
  } catch {
    fetchUrl = "";
  }

  let pushUrls = [];
  try {
    const rawPushUrls = await gitRaw(["remote", "get-url", "--push", "--all", targetRemote]);
    pushUrls = rawPushUrls
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter(Boolean);
  } catch {
    try {
      const singlePushUrl = await git(["remote", "get-url", "--push", targetRemote]);
      if (singlePushUrl) pushUrls = [singlePushUrl];
    } catch {
      // Fall back to targetRemote directly only if `git remote get-url --push` fails
    }
  }
  if (pushUrls.length === 0) {
    pushUrls = [targetRemote];
  }
  for (const pushUrl of pushUrls) {
    if (pushUrl.startsWith("-")) {
      throw new Error(`Invalid snapshot push destination URL: "${pushUrl}"`);
    }
  }

  let initDefaultBranch = "";
  try {
    initDefaultBranch = await git(["config", "--get", "init.defaultBranch"]);
  } catch {
    // init.defaultBranch may be unset
  }

  let localTrackedRemoteDefault = "";
  try {
    const sym = await git(["symbolic-ref", "--quiet", "--short", `refs/remotes/${targetRemote}/HEAD`]);
    const prefix = `${targetRemote}/`;
    if (sym.startsWith(prefix)) localTrackedRemoteDefault = sym.slice(prefix.length);
  } catch {
    // refs/remotes/<remote>/HEAD may not be initialized locally
  }

  // Query live HEAD symref on EVERY actual push destination URL, and guard unborn HEADs too.
  for (const pushUrl of pushUrls) {
    let remoteHead = "";
    let remoteDefaultBranch = "";
    try {
      remoteHead = await gitRaw(["ls-remote", "--symref", pushUrl, "HEAD"]);
      const match = remoteHead.match(/^ref:\s+refs\/heads\/([^\t\r\n]+)[ \t]+HEAD$/m);
      if (match) remoteDefaultBranch = match[1];
    } catch {
      // Remote may not expose HEAD symref or may be unborn; verified below.
    }

    if (remoteDefaultBranch) {
      if (targetBranch === remoteDefaultBranch) {
        throw new Error(
          `Refusing to publish snapshot to ${targetRemote} default branch "${targetBranch}"`
        );
      }
    } else {
      // Push destination returned NO HEAD symref (e.g., unborn default branch):
      // 1) Inspect local bare/worktree repo HEAD directly when pushUrl is local.
      let verifiedLocalHead = "";
      const localRepo = resolveLocalGitDir(cwd, pushUrl);
      if (localRepo) {
        try {
          verifiedLocalHead =
            localRepo.kind === "bare"
              ? await git(["--git-dir", localRepo.path, "symbolic-ref", "--quiet", "--short", "HEAD"])
              : await git(["-C", localRepo.path, "symbolic-ref", "--quiet", "--short", "HEAD"]);
        } catch {
          // Detached or unreadable HEAD
        }
        if (verifiedLocalHead && targetBranch === verifiedLocalHead) {
          throw new Error(
            `Refusing to publish snapshot to ${targetRemote} default branch "${targetBranch}" (unborn HEAD)`
          );
        }
      }
      // 2) Only consult local refs/remotes/<remote>/HEAD when fetch and push URLs match.
      if (
        fetchUrl &&
        pushUrl === fetchUrl &&
        localTrackedRemoteDefault &&
        targetBranch === localTrackedRemoteDefault
      ) {
        throw new Error(
          `Refusing to publish snapshot to ${targetRemote} default branch "${targetBranch}"`
        );
      }
      // 3) Reject init.defaultBranch when remote HEAD symref is absent/unborn.
      if (initDefaultBranch && targetBranch === initDefaultBranch) {
        throw new Error(
          `Refusing to publish snapshot to ${targetRemote} default branch "${targetBranch}" (matches init.defaultBranch with unborn remote HEAD)`
        );
      }
      // 4) H1 fail-closed: when neither ls-remote --symref HEAD nor local repo HEAD verified
      //    the remote's default branch, inspect remote heads and refuse unborn remotes whose
      //    default branch cannot be verified.
      if (!verifiedLocalHead) {
        const remoteHeadsRaw = await gitRaw(["ls-remote", "--heads", pushUrl]);
        const headEntries = remoteHeadsRaw
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const m = line.match(/^([0-9a-f]{40,64})[ \t]+refs\/heads\/(.+)$/i);
            return m ? { sha: m[1].toLowerCase(), branch: m[2] } : null;
          })
          .filter(Boolean);
        const headShaMatch = remoteHead.match(/^([0-9a-f]{40,64})[ \t]+HEAD$/im);
        if (headEntries.length === 0 || !headShaMatch) {
          throw new Error(
            `Refusing to publish snapshot to unborn remote "${targetRemote}" whose default branch cannot be verified; initialize the remote default branch first or verify remote HEAD symref`
          );
        }
        const remoteHeadSha = headShaMatch[1].toLowerCase();
        if (headEntries.some((entry) => entry.sha === remoteHeadSha && entry.branch === targetBranch)) {
          throw new Error(
            `Refusing to publish snapshot to ${targetRemote} default branch "${targetBranch}"`
          );
        }
      }
    }
  }

  const ref = `refs/heads/${targetBranch}`;
  let primaryHead = "";
  for (let idx = 0; idx < pushUrls.length; idx += 1) {
    const pushUrl = pushUrls[idx];
    const published = await git(["ls-remote", "--heads", pushUrl, ref]);
    const head = published.split(/\s/)[0];
    if (idx === 0) {
      primaryHead = head;
    } else if (head !== primaryHead) {
      throw new Error(
        `Refusing to publish snapshot: push destinations for "${targetRemote}" diverge on "${targetBranch}"`
      );
    }
    if (head) {
      await git(["fetch", "--no-tags", pushUrl, head]);
      const rawTree = await gitRaw(["ls-tree", "-r", "-z", "--name-only", head]);
      const existingPaths =
        rawTree.length === 0
          ? []
          : (rawTree.endsWith("\0") ? rawTree.slice(0, -1) : rawTree).split("\0");
      const disallowedPaths = existingPaths.filter((entry) => !ALLOWED_SNAPSHOT_PATHS.has(entry));
      if (disallowedPaths.length > 0) {
        const formatted = disallowedPaths
          .slice(0, 5)
          .map((p) => (/[\s\r\n]/.test(p) ? JSON.stringify(p) : p))
          .join(", ");
        throw new Error(
          `Refusing to update branch "${targetBranch}" containing non-snapshot paths: ${formatted}`
        );
      }
      if (!existingPaths.includes("data/products.json")) {
        throw new Error(
          `Refusing to update existing branch "${targetBranch}" without a baseline data/products.json`
        );
      }
      const previous = JSON.parse(await git(["show", `${head}:data/products.json`]));
      if (
        !Number.isFinite(Date.parse(previous.generatedAt)) ||
        Date.parse(previous.generatedAt) > Date.parse(snapshot.generatedAt)
      ) {
        throw new Error("Refusing to replace a newer or invalid published snapshot");
      }
    }
  }
  const head = primaryHead;

  const temp = mkdtempSync(join(tmpdir(), "resnode-publish-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(temp, "index") };
    if (head) {
      // Seed the temporary index from the validated remote head so any already-published
      // data/fx.json is preserved when no local companion fx.json is supplied.
      await git(["read-tree", head], env);
    } else {
      await git(["read-tree", "--empty"], env);
    }

    const frozenProductsPath = join(temp, "products.json");
    writeFileSync(frozenProductsPath, productsBytes);
    const productsBlob = await git(["hash-object", "-w", "--", frozenProductsPath], env);
    await git(
      ["update-index", "--add", "--cacheinfo", `100644,${productsBlob},data/products.json`],
      env
    );

    if (fxBytes !== null) {
      const frozenFxPath = join(temp, "fx.json");
      writeFileSync(frozenFxPath, fxBytes);
      const fxBlob = await git(["hash-object", "-w", "--", frozenFxPath], env);
      await git(["update-index", "--add", "--cacheinfo", `100644,${fxBlob},data/fx.json`], env);
    }

    const tree = await git(["write-tree"], env);
    if (head && tree === (await git(["rev-parse", `${head}^{tree}`]))) return false;
    const commit = await git([
      "commit-tree",
      tree,
      ...(head ? ["-p", head] : []),
      "-m",
      `Publish monitored VPS data (${snapshot.generatedAt})`
    ]);
    await git(["push", targetRemote, `${commit}:${ref}`]);
    logger.log(`[daemon] Published monitor snapshot to ${targetRemote}/${targetBranch}`);
    return true;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const PUBLISH_CLI_VALUE_FLAGS = new Set(["--cwd", "--branch", "--remote", "--file", "--fx-file"]);

const PUBLISH_SNAPSHOT_USAGE = [
  "Usage: node scripts/publish-snapshot.mjs [options]",
  "",
  "Publish monitored VPS snapshot (data/products.json and optional data/fx.json)",
  "to a dedicated snapshot git branch without modifying the working tree.",
  "",
  "Options:",
  '  --cwd <dir>         Repository working directory (default: current directory)',
  '  --branch <name>     Target snapshot branch (default: DATA_BRANCH or "data")',
  '  --remote <name>     Target git remote (default: DATA_REMOTE or "origin")',
  "  --file <path>       Products snapshot JSON path (overrides MONITOR_OUTPUT / MONITOR_DATA_DIR)",
  "  --fx-file <path>    FX rates JSON path (overrides MONITOR_FX_FILE and companion fx.json)",
  "  -h, --help          Show this help message and exit"
].join("\n");

export function parsePublishCliArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    cwd: process.cwd(),
    branch: env?.DATA_BRANCH || "data",
    remote: env?.DATA_REMOTE || "origin",
    file: null,
    fxFile: null,
    help: false
  };

  const assignFlagValue = (flag, value) => {
    if (flag === "--cwd") opts.cwd = resolve(value);
    else if (flag === "--branch") opts.branch = assertValidGitBranchName(value);
    else if (flag === "--remote") opts.remote = assertValidGitRemoteName(value);
    else if (flag === "--file") opts.file = value;
    else if (flag === "--fx-file") opts.fxFile = value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }

    if (arg.startsWith("--") && arg.includes("=")) {
      const eqIdx = arg.indexOf("=");
      const flag = arg.slice(0, eqIdx);
      const rawVal = arg.slice(eqIdx + 1);
      if (!PUBLISH_CLI_VALUE_FLAGS.has(flag)) {
        throw new Error(`Unknown argument: ${arg}`);
      }
      if (!rawVal.trim()) {
        throw new Error(`Missing value for ${flag}`);
      }
      if (rawVal.startsWith("-") || rawVal.trim().startsWith("-")) {
        throw new Error(
          `Invalid value for ${flag}: "${rawVal}" (values starting with "-" are not allowed)`
        );
      }
      assignFlagValue(flag, rawVal);
      continue;
    }

    if (PUBLISH_CLI_VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || !String(next).trim() || String(next).trim().startsWith("-")) {
        throw new Error(`Missing value for ${arg}`);
      }
      assignFlagValue(arg, String(next));
      i += 1;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.help) {
    opts.branch = assertValidGitBranchName(opts.branch);
    opts.remote = assertValidGitRemoteName(opts.remote);
  }
  return opts;
}

function isDirectEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === metaUrl;
  }
}

if (isDirectEntrypoint(import.meta.url)) {
  try {
    const cli = parsePublishCliArgs(process.argv.slice(2), process.env);
    if (cli.help) {
      console.log(PUBLISH_SNAPSHOT_USAGE);
    } else {
      await publishSnapshot(cli.cwd, {
        branch: cli.branch,
        remote: cli.remote,
        file: cli.file,
        fxFile: cli.fxFile,
        env: process.env
      });
    }
  } catch (err) {
    console.error(`[publish-snapshot] Fatal error: ${err?.message || err}`);
    process.exitCode = 1;
  }
}
