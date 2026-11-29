import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertValidGitBranchName,
  assertValidGitRemoteName,
  parsePublishCliArgs,
  publishSnapshot,
  resolvePublishSnapshotPaths
} from "./publish-snapshot.mjs";

function makeValidFxSnapshot(date = "2026-11-28", extra = {}) {
  return {
    base: "CNY",
    date,
    source: "European Central Bank euro foreign exchange reference rates",
    sourceUrl:
      "https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html",
    rates: {
      CNY: 1,
      USD: 7.2,
      EUR: 7.8
    },
    ...extra
  };
}

function makeValidSnapshot(generatedAt, extra = {}) {
  return {
    schemaVersion: 1,
    generatedAt,
    publishedAt: generatedAt,
    sourceCount: 1,
    summary: {
      total: 1,
      available: 1,
      unavailable: 0,
      unknown: 0,
      blocked: 0,
      error: 0
    },
    eventTracking: {
      startedAt: generatedAt,
      retentionDays: 7,
      limit: 300
    },
    events: [],
    products: [
      {
        id: "bwh:fixture-1",
        sourceId: "src-bwh",
        providerId: "bwh",
        provider: "BandwagonHost",
        category: "vps",
        adapter: "whmcs_pid_watch",
        sourceUrl: "https://bwh81.net/cart.php?a=add&pid=1",
        fetchedAt: generatedAt,
        status: "available",
        statusLabel: "现货在售",
        orderUrl: "https://bwh81.net/cart.php?a=add&pid=1",
        evidence: "official cart",
        evidenceLevel: {
          value: "official-order",
          label: "官方订购",
          className: "ev-order"
        },
        riskTags: [
          {
            value: "no-extra-risk",
            label: "无额外风险",
            severity: "low"
          }
        ]
      }
    ],
    ...extra
  };
}

test("optional publication writes only the data branch and preserves unrelated staged/unstaged work", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-test-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  mkdirSync(cwd);
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", remote);
    git("remote", "add", "origin", remote);
    writeFileSync(join(cwd, "user.txt"), "original\n");
    git("add", "user.txt");
    git("commit", "-m", "Fixture baseline");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(cwd, "user.txt"), "staged change\n");
    git("add", "user.txt");
    writeFileSync(join(cwd, "user.txt"), "unstaged change\n");
    mkdirSync(join(cwd, "data"));
    // Real snapshots exceed execFile's default 1 MiB output buffer.
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-22T00:00:00Z", { padding: "x".repeat(1_100_000) }))
    );
    const status = git("status", "--porcelain");
    const logger = { log() {} };
    assert.equal(await publishSnapshot(cwd, { logger }), true);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("status", "--porcelain"), status);
    assert.equal(git("show", ":user.txt"), "staged change");
    assert.equal(readFileSync(join(cwd, "user.txt"), "utf8"), "unstaged change\n");
    assert.equal(git("--git-dir", remote, "ls-tree", "-r", "--name-only", "data"), "data/products.json");
    assert.equal(await publishSnapshot(cwd, { logger }), false);
    writeFileSync(join(cwd, "data/products.json"), JSON.stringify(makeValidSnapshot("2026-11-22T01:00:00Z")));
    writeFileSync(join(cwd, "data/fx.json"), JSON.stringify(makeValidFxSnapshot("2026-11-22")));
    assert.equal(await publishSnapshot(cwd, { logger }), true);
    assert.equal(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "data"),
      "data/fx.json\ndata/products.json"
    );
    writeFileSync(join(cwd, "data/products.json"), JSON.stringify(makeValidSnapshot("2026-11-21T00:00:00Z")));
    await assert.rejects(publishSnapshot(cwd, { logger }), /newer/);
    assert.equal(git("rev-parse", "HEAD"), head);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("H1: publishSnapshot rejects default/source branches and existing remote branches with non-snapshot paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-guard-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  mkdirSync(cwd);
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const logger = { log() {} };
  try {
    git("init", "-b", "feature-work");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", remote);
    git("remote", "add", "origin", remote);

    mkdirSync(join(cwd, "data"));
    writeFileSync(join(cwd, "README.md"), "# Source tree\n");
    writeFileSync(join(cwd, "data/products.json"), JSON.stringify(makeValidSnapshot("2026-11-22T00:00:00Z")));
    git("add", "README.md", "data/products.json");
    git("commit", "-m", "Source branch commit with snapshot");

    // Push a source-like branch named "staging-data" containing README.md + data/products.json
    git("push", "origin", "HEAD:refs/heads/staging-data");
    const beforeStagingHead = git("--git-dir", remote, "rev-parse", "refs/heads/staging-data");

    // Advance local snapshot timestamp so timestamp check alone would pass
    writeFileSync(join(cwd, "data/products.json"), JSON.stringify(makeValidSnapshot("2026-11-22T02:00:00Z")));

    // 1. Reject main, master, and current HEAD branch
    await assert.rejects(publishSnapshot(cwd, { branch: "main", logger }), /protected default branch/i);
    await assert.rejects(publishSnapshot(cwd, { branch: "master", logger }), /protected default branch/i);
    await assert.rejects(publishSnapshot(cwd, { branch: "feature-work", logger }), /current HEAD branch/i);

    // 2. Reject existing remote branch whose tree includes non-snapshot paths (README.md)
    await assert.rejects(
      publishSnapshot(cwd, { branch: "staging-data", logger }),
      /non-snapshot paths: README\.md/
    );
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/staging-data"), beforeStagingHead);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M1: publishSnapshot stages exact frozen bytes validated against remote baseline (TOCTOU-proof)", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-toctou-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  const fakeBin = join(root, "bin");
  mkdirSync(cwd);
  mkdirSync(fakeBin);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const git = (...args) =>
    execFileSync(realGit, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const logger = { log() {} };
  const originalPath = process.env.PATH;

  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", remote);
    git("remote", "add", "origin", remote);
    writeFileSync(join(cwd, "README.md"), "repo\n");
    git("add", "README.md");
    git("commit", "-m", "Init");
    mkdirSync(join(cwd, "data"));

    // Baseline 08:00 published cleanly
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-22T08:00:00Z", { rev: "08:00" }))
    );
    assert.equal(await publishSnapshot(cwd, { logger }), true);

    // Now place 09:00 on disk, and wrap git so that during `git fetch` an external process swaps
    // data/products.json to a stale 07:00 file before staging happens.
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-22T09:00:00Z", { rev: "09:00" }))
    );
    const wrapperPath = join(fakeBin, "git");
    writeFileSync(
      wrapperPath,
      `#!/usr/bin/env sh
if [ "$1" = "fetch" ]; then
  printf '{"generatedAt":"2026-11-22T07:00:00Z","rev":"07:00-swapped"}' > "${join(cwd, "data/products.json")}"
fi
exec "${realGit}" "$@"
`,
      "utf8"
    );
    chmodSync(wrapperPath, 0o755);

    process.env.PATH = `${fakeBin}:${originalPath}`;
    assert.equal(await publishSnapshot(cwd, { logger }), true);

    // Working tree file WAS swapped to 07:00 during fetch, yet published remote commit MUST hold frozen 09:00 bytes!
    const onDisk = JSON.parse(readFileSync(join(cwd, "data/products.json"), "utf8"));
    assert.equal(onDisk.rev, "07:00-swapped");

    const pushed = JSON.parse(git("--git-dir", remote, "show", "refs/heads/data:data/products.json"));
    assert.equal(pushed.generatedAt, "2026-11-22T09:00:00Z");
    assert.equal(pushed.rev, "09:00");
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("H1 re-audit: publishSnapshot queries live remote HEAD symref (ignoring stale refs/remotes/origin/HEAD) and rejects whitespace/newline paths via ls-tree -z", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-h1-reaudit-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  mkdirSync(cwd);
  const git = (args, env = process.env) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const logger = { log() {} };

  try {
    git(["init", "-b", "feature-work"]);
    git(["config", "user.name", "Fixture"]);
    git(["config", "user.email", "fixture@example.test"]);
    git(["init", "--bare", remote]);
    git(["remote", "add", "origin", remote]);

    mkdirSync(join(cwd, "data"));
    writeFileSync(join(cwd, "data/products.json"), JSON.stringify(makeValidSnapshot("2026-11-22T00:00:00Z")));
    git(["add", "data/products.json"]);
    git(["commit", "-m", "Init"]);
    git(["push", "origin", "HEAD:refs/heads/trunk"]);

    // Point live remote HEAD to refs/heads/trunk, while local refs/remotes/origin/HEAD is STALE pointing to origin/main!
    git(["--git-dir", remote, "symbolic-ref", "HEAD", "refs/heads/trunk"]);
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);

    writeFileSync(join(cwd, "data/products.json"), JSON.stringify(makeValidSnapshot("2026-11-22T03:00:00Z")));
    await assert.rejects(
      publishSnapshot(cwd, { branch: "trunk", logger }),
      /origin default branch "trunk"/
    );

    // Build a remote branch whose tree has BOTH valid "data/products.json" AND a lookalike path with leading space (" data/products.json")
    // plus another branch with trailing space ("data/products.json ") and embedded newline ("data/products.json\n").
    const buildSneakyBranch = (branchName, sneakyPath) => {
      const idxPath = join(root, `idx-${branchName}`);
      const env = { ...process.env, GIT_INDEX_FILE: idxPath };
      git(["read-tree", "--empty"], env);
      const validFile = join(root, `valid-${branchName}.json`);
      const sneakyFile = join(root, `sneaky-${branchName}.json`);
      writeFileSync(validFile, JSON.stringify({ generatedAt: "2026-11-22T01:00:00Z" }));
      writeFileSync(sneakyFile, "do-not-overwrite\n");
      const validBlob = git(["hash-object", "-w", "--", validFile], env);
      const sneakyBlob = git(["hash-object", "-w", "--", sneakyFile], env);
      git(["update-index", "--add", "--cacheinfo", `100644,${validBlob},data/products.json`], env);
      git(["update-index", "--add", "--cacheinfo", `100644,${sneakyBlob},${sneakyPath}`], env);
      const tree = git(["write-tree"], env);
      const commit = git(["commit-tree", tree, "-m", `Seed ${branchName}`], env);
      git(["push", "origin", `${commit}:refs/heads/${branchName}`]);
      return commit;
    };

    const leadSpaceHead = buildSneakyBranch("lead-space-branch", " data/products.json");
    await assert.rejects(
      publishSnapshot(cwd, { branch: "lead-space-branch", logger }),
      /non-snapshot paths/
    );
    assert.equal(git(["--git-dir", remote, "rev-parse", "refs/heads/lead-space-branch"]), leadSpaceHead);

    const trailSpaceHead = buildSneakyBranch("trail-space-branch", "data/products.json ");
    await assert.rejects(
      publishSnapshot(cwd, { branch: "trail-space-branch", logger }),
      /non-snapshot paths/
    );
    assert.equal(git(["--git-dir", remote, "rev-parse", "refs/heads/trail-space-branch"]), trailSpaceHead);

    const newlineHead = buildSneakyBranch("newline-branch", "data/products.json\n");
    await assert.rejects(
      publishSnapshot(cwd, { branch: "newline-branch", logger }),
      /non-snapshot paths/
    );
    assert.equal(git(["--git-dir", remote, "rev-parse", "refs/heads/newline-branch"]), newlineHead);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("H1 final re-audit: publishSnapshot resolves actual pushurl (not fetch url) and guards unborn remote default branches", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-h1-pushurl-"));
  const cwd = join(root, "work");
  const fetchRemote = join(root, "fetch-remote.git");
  const pushRemote = join(root, "push-remote.git");
  const unbornPushRemote = join(root, "unborn-push-remote.git");
  const fakeBin = join(root, "bin");
  mkdirSync(cwd);
  mkdirSync(fakeBin);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const git = (args, env = process.env) =>
    execFileSync(realGit, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const logger = { log() {} };
  const originalPath = process.env.PATH;

  try {
    git(["init", "-b", "feature-work"]);
    git(["config", "user.name", "Fixture"]);
    git(["config", "user.email", "fixture@example.test"]);
    git(["init", "--bare", "-b", "main", fetchRemote]);
    git(["init", "--bare", "-b", "trunk", pushRemote]);
    git(["init", "--bare", "-b", "release-default", unbornPushRemote]);
    git(["remote", "add", "origin", fetchRemote]);
    git(["remote", "set-url", "--push", "origin", pushRemote]);

    mkdirSync(join(cwd, "data"));
    writeFileSync(join(cwd, "README.md"), "# Source\n");
    writeFileSync(join(cwd, "data/products.json"), JSON.stringify(makeValidSnapshot("2026-11-28T00:00:00Z")));
    git(["add", "README.md", "data/products.json"]);
    git(["commit", "-m", "Init source"]);

    // Fetch remote HEAD points to main (and local refs/remotes/origin/HEAD -> origin/main),
    // while ACTUAL pushurl HEAD points to trunk AND pushurl's data branch has non-snapshot README.md!
    git(["push", fetchRemote, "HEAD:refs/heads/main"]);
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    git(["push", pushRemote, "HEAD:refs/heads/trunk"]);
    git(["push", pushRemote, "HEAD:refs/heads/data"]);
    const pushDataBefore = git(["--git-dir", pushRemote, "rev-parse", "refs/heads/data"]);

    writeFileSync(join(cwd, "data/products.json"), JSON.stringify(makeValidSnapshot("2026-11-28T02:00:00Z")));

    // 1) Must query pushRemote (NOT fetchRemote) and reject pushRemote's default branch "trunk"
    await assert.rejects(
      publishSnapshot(cwd, { branch: "trunk", logger }),
      /origin default branch "trunk"/
    );

    // 2) Must inspect pushRemote's existing "data" branch tree (NOT fetchRemote where "data" doesn't exist)
    await assert.rejects(
      publishSnapshot(cwd, { branch: "data", logger }),
      /non-snapshot paths: README\.md/
    );
    assert.equal(git(["--git-dir", pushRemote, "rev-parse", "refs/heads/data"]), pushDataBefore);

    // 3) Point pushurl to an UNBORN bare repo (HEAD -> refs/heads/release-default, 0 commits, ls-remote --symref returns empty!)
    git(["remote", "set-url", "--push", "origin", unbornPushRemote]);
    await assert.rejects(
      publishSnapshot(cwd, { branch: "release-default", logger }),
      /origin default branch "release-default"/
    );
    // Non-default snapshot branch "data" MUST still succeed on the unborn push remote!
    assert.equal(await publishSnapshot(cwd, { branch: "data", logger }), true);
    assert.equal(
      git(["--git-dir", unbornPushRemote, "ls-tree", "-r", "--name-only", "data"]),
      "data/products.json"
    );

    // 4) Non-local remote returning NO HEAD symref MUST reject init.defaultBranch
    git(["config", "init.defaultBranch", "custom-default"]);
    const wrapperPath = join(fakeBin, "git");
    writeFileSync(
      wrapperPath,
      `#!/usr/bin/env sh
if [ "$1" = "remote" ] && [ "$2" = "get-url" ] && [ "$3" = "--push" ]; then
  echo "https://git.example.invalid/org/repo.git"
  exit 0
fi
if [ "$1" = "ls-remote" ] && [ "$2" = "--symref" ]; then
  exit 0
fi
exec "${realGit}" "$@"
`,
      "utf8"
    );
    chmodSync(wrapperPath, 0o755);
    process.env.PATH = `${fakeBin}:${originalPath}`;
    await assert.rejects(
      publishSnapshot(cwd, { branch: "custom-default", logger }),
      /origin default branch "custom-default"/
    );
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("H1 v3 re-audit: publishSnapshot fails closed on unborn non-local remote whose default branch cannot be verified", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-h1-unborn-failclosed-"));
  const cwd = join(root, "work");
  const fakeBin = join(root, "bin");
  const pushMarker = join(root, "push-invoked.marker");
  const headsFixture = join(root, "remote-heads.txt");
  const initRemote = join(root, "initialized-remote.git");
  mkdirSync(cwd);
  mkdirSync(fakeBin);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const git = (args, env = process.env) =>
    execFileSync(realGit, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const logger = { log() {} };
  const originalPath = process.env.PATH;

  try {
    git(["init", "-b", "feature-work"]);
    git(["config", "user.name", "Fixture"]);
    git(["config", "user.email", "fixture@example.test"]);
    git(["config", "init.defaultBranch", "main"]);
    git(["init", "--bare", "-b", "main", initRemote]);
    git(["remote", "add", "origin", initRemote]);

    mkdirSync(join(cwd, "data"));
    writeFileSync(join(cwd, "README.md"), "# Source\n");
    writeFileSync(join(cwd, "data/products.json"), JSON.stringify(makeValidSnapshot("2026-11-28T05:00:00Z")));
    git(["add", "README.md", "data/products.json"]);
    git(["commit", "-m", "Init"]);

    // Seed an initialized remote with HEAD -> refs/heads/main and verify normal publishing still works cleanly.
    git(["push", initRemote, "HEAD:refs/heads/main"]);
    assert.equal(await publishSnapshot(cwd, { branch: "data", logger }), true);
    assert.equal(
      git(["--git-dir", initRemote, "ls-tree", "-r", "--name-only", "data"]),
      "data/products.json"
    );

    // Now wrap git to simulate a non-local unborn remote (no HEAD symref, no heads at all).
    writeFileSync(headsFixture, "", "utf8");
    const wrapperPath = join(fakeBin, "git");
    writeFileSync(
      wrapperPath,
      `#!/usr/bin/env sh
if [ "$1" = "remote" ] && [ "$2" = "get-url" ] && [ "$3" = "--push" ]; then
  echo "https://git.example.invalid/org/unborn-repo.git"
  exit 0
fi
if [ "$1" = "ls-remote" ] && [ "$2" = "--symref" ]; then
  exit 0
fi
if [ "$1" = "ls-remote" ] && [ "$2" = "--heads" ]; then
  cat "${headsFixture}"
  exit 0
fi
if [ "$1" = "push" ]; then
  echo "PUSHED" > "${pushMarker}"
  exit 0
fi
exec "${realGit}" "$@"
`,
      "utf8"
    );
    chmodSync(wrapperPath, 0o755);
    process.env.PATH = `${fakeBin}:${originalPath}`;

    // 1) Completely empty/unborn remote with unknown default branch (e.g. remote default might be "release-default") MUST fail closed!
    await assert.rejects(
      publishSnapshot(cwd, { branch: "release-default", logger }),
      /unborn remote.*default branch cannot be verified/i
    );
    await assert.rejects(
      publishSnapshot(cwd, { branch: "data", logger }),
      /unborn remote.*default branch cannot be verified/i
    );

    // 2) Even if another unrelated branch exists on the remote while remote HEAD is still unborn (ls-remote --symref HEAD is empty),
    //    default branch is still unverified and MUST fail closed!
    const commitSha = git(["rev-parse", "HEAD"]);
    writeFileSync(headsFixture, `${commitSha}\trefs/heads/other\n`, "utf8");
    await assert.rejects(
      publishSnapshot(cwd, { branch: "release-default", logger }),
      /unborn remote.*default branch cannot be verified/i
    );

    // Confirm git push was NEVER invoked on any failed-closed run.
    let pushed = false;
    try {
      readFileSync(pushMarker, "utf8");
      pushed = true;
    } catch {
      pushed = false;
    }
    assert.equal(pushed, false, "publishSnapshot MUST NOT invoke git push when remote default branch is unverified");
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("v5 Finding #5: publishSnapshot validates monitor payload and rejects missing/empty products or schema-invalid snapshots", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-validate-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  mkdirSync(cwd);
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const logger = { log() {} };
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", remote);
    git("remote", "add", "origin", remote);
    writeFileSync(join(cwd, "README.md"), "repo\n");
    git("add", "README.md");
    git("commit", "-m", "Init");
    git("push", "origin", "HEAD:refs/heads/main");
    mkdirSync(join(cwd, "data"));

    // 1) Snapshot containing ONLY generatedAt (missing products) MUST be rejected before push
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify({ generatedAt: "2026-11-28T10:00:00.000Z" })
    );
    await assert.rejects(
      publishSnapshot(cwd, { branch: "data", logger }),
      /non-empty products array/i
    );

    // 2) Snapshot with empty products array MUST be rejected
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify({ generatedAt: "2026-11-28T10:00:00.000Z", products: [] })
    );
    await assert.rejects(
      publishSnapshot(cwd, { branch: "data", logger }),
      /non-empty products array/i
    );

    // 3) Snapshot with products present but invalid monitor schema MUST be rejected by validateMonitorPayload
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-11-28T10:00:00.000Z",
        products: [{ id: "broken-only-id" }]
      })
    );
    await assert.rejects(
      publishSnapshot(cwd, { branch: "data", logger }),
      /invalid monitor snapshot/i
    );

    // Remote data branch must NOT have been created by any rejected payload
    assert.equal(git("--git-dir", remote, "branch", "--list", "data"), "");

    // 4) Valid monitor payload succeeds cleanly
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-28T10:00:00.000Z"))
    );
    assert.equal(await publishSnapshot(cwd, { branch: "data", logger }), true);
    assert.equal(git("--git-dir", remote, "ls-tree", "-r", "--name-only", "data"), "data/products.json");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Domain 4 v8 Finding #2: publishSnapshot honors --file / options.file > MONITOR_OUTPUT > MONITOR_DATA_DIR > data/products.json and symlinked scripts/ direct execution", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-env-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  const sharedDataDir = join(root, "shared-data");
  const customOutDir = join(root, "custom-out");
  const explicitDir = join(root, "explicit-file");
  mkdirSync(cwd);
  mkdirSync(sharedDataDir);
  mkdirSync(customOutDir);
  mkdirSync(explicitDir);

  // 1) Unit precedence check for resolvePublishSnapshotPaths & parsePublishCliArgs
  assert.deepEqual(resolvePublishSnapshotPaths(cwd, { env: {} }), {
    productsPath: join(cwd, "data/products.json"),
    fxPath: join(cwd, "data/fx.json"),
    fxExplicit: false
  });
  assert.deepEqual(
    resolvePublishSnapshotPaths(cwd, { env: { MONITOR_DATA_DIR: sharedDataDir } }),
    {
      productsPath: join(sharedDataDir, "products.json"),
      fxPath: join(sharedDataDir, "fx.json"),
      fxExplicit: false
    }
  );
  const customOutFile = join(customOutDir, "custom-products.json");
  assert.deepEqual(
    resolvePublishSnapshotPaths(cwd, {
      env: { MONITOR_DATA_DIR: sharedDataDir, MONITOR_OUTPUT: customOutFile }
    }),
    {
      productsPath: customOutFile,
      fxPath: join(customOutDir, "fx.json"),
      fxExplicit: false
    }
  );
  const explicitFile = join(explicitDir, "manual.json");
  assert.deepEqual(
    resolvePublishSnapshotPaths(cwd, {
      file: explicitFile,
      env: { MONITOR_DATA_DIR: sharedDataDir, MONITOR_OUTPUT: customOutFile }
    }),
    {
      productsPath: explicitFile,
      fxPath: join(explicitDir, "fx.json"),
      fxExplicit: false
    }
  );
  const parsedCli = parsePublishCliArgs(["--cwd", cwd, "--branch", "snapshots", "--file", explicitFile], {});
  assert.equal(parsedCli.cwd, cwd);
  assert.equal(parsedCli.branch, "snapshots");
  assert.equal(parsedCli.file, explicitFile);

  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const logger = { log() {} };

  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", remote);
    git("remote", "add", "origin", remote);
    writeFileSync(join(cwd, "README.md"), "repo\n");
    git("add", "README.md");
    git("commit", "-m", "Init");
    git("push", "origin", "HEAD:refs/heads/main");

    // Deliberately leave cwd/data/products.json ABSENT to prove env/options paths are honored!
    // 2) MONITOR_DATA_DIR publishes sharedDataDir/products.json + sharedDataDir/fx.json
    writeFileSync(
      join(sharedDataDir, "products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-28T10:00:00.000Z"))
    );
    writeFileSync(
      join(sharedDataDir, "fx.json"),
      JSON.stringify(makeValidFxSnapshot("2026-11-28"))
    );
    assert.equal(
      await publishSnapshot(cwd, {
        branch: "data",
        env: { MONITOR_DATA_DIR: sharedDataDir },
        logger
      }),
      true
    );
    assert.deepEqual(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "data").split("\n").sort(),
      ["data/fx.json", "data/products.json"]
    );
    assert.equal(
      JSON.parse(git("--git-dir", remote, "show", "data:data/products.json")).generatedAt,
      "2026-11-28T10:00:00.000Z"
    );

    // 3) MONITOR_OUTPUT takes precedence over MONITOR_DATA_DIR
    writeFileSync(
      customOutFile,
      JSON.stringify(makeValidSnapshot("2026-11-28T11:00:00.000Z"))
    );
    assert.equal(
      await publishSnapshot(cwd, {
        branch: "data",
        env: { MONITOR_DATA_DIR: sharedDataDir, MONITOR_OUTPUT: customOutFile },
        logger
      }),
      true
    );
    assert.equal(
      JSON.parse(git("--git-dir", remote, "show", "data:data/products.json")).generatedAt,
      "2026-11-28T11:00:00.000Z"
    );

    // 4) Direct CLI invocation through symlinked scripts/ honors MONITOR_DATA_DIR and --file (realpathSync guard!)
    const repoRoot = fileURLToPath(new URL("../", import.meta.url));
    const linkScriptsDir = join(root, "linked-scripts");
    symlinkSync(join(repoRoot, "scripts"), linkScriptsDir);
    const linkedPublishScript = join(linkScriptsDir, "publish-snapshot.mjs");

    // 4a) Symlinked CLI with MONITOR_DATA_DIR (no --file)
    writeFileSync(
      join(sharedDataDir, "products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-28T12:00:00.000Z"))
    );
    const cliDataDir = spawnSync(
      process.execPath,
      [linkedPublishScript, "--cwd", cwd, "--branch", "data"],
      {
        encoding: "utf8",
        env: { ...process.env, MONITOR_DATA_DIR: sharedDataDir, MONITOR_OUTPUT: "" }
      }
    );
    assert.equal(cliDataDir.status, 0, cliDataDir.stderr);
    assert.equal(
      JSON.parse(git("--git-dir", remote, "show", "data:data/products.json")).generatedAt,
      "2026-11-28T12:00:00.000Z"
    );

    // 4b) Symlinked CLI with explicit --file overriding both MONITOR_OUTPUT and MONITOR_DATA_DIR
    writeFileSync(
      explicitFile,
      JSON.stringify(makeValidSnapshot("2026-11-28T13:00:00.000Z"))
    );
    const cliExplicit = spawnSync(
      process.execPath,
      [linkedPublishScript, "--cwd", cwd, "--branch", "data", "--file", explicitFile],
      {
        encoding: "utf8",
        env: { ...process.env, MONITOR_DATA_DIR: sharedDataDir, MONITOR_OUTPUT: customOutFile }
      }
    );
    assert.equal(cliExplicit.status, 0, cliExplicit.stderr);
    assert.equal(
      JSON.parse(git("--git-dir", remote, "show", "data:data/products.json")).generatedAt,
      "2026-11-28T13:00:00.000Z"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Domain 4 v9 re-audit: publish-snapshot CLI rejects unknown/missing-value flags, handles --help without touching git, and honors MONITOR_FX_FILE", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-v9-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  const extFxDir = join(root, "ext-fx");
  mkdirSync(cwd);
  mkdirSync(extFxDir);

  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const publishScript = join(repoRoot, "scripts/publish-snapshot.mjs");
  const externalFxFile = join(extFxDir, "shared-fx.json");
  const overrideFxFile = join(extFxDir, "override-fx.json");

  // 1) Unit checks for parsePublishCliArgs (help, =value syntax, unknown flags, missing/flag-like values)
  assert.equal(parsePublishCliArgs(["--help"], {}).help, true);
  assert.equal(parsePublishCliArgs(["-h"], {}).help, true);
  assert.deepEqual(
    parsePublishCliArgs(
      [
        `--cwd=${cwd}`,
        "--branch=snapshots",
        "--remote=upstream",
        `--file=${join(cwd, "data/products.json")}`,
        `--fx-file=${externalFxFile}`
      ],
      {}
    ),
    {
      cwd,
      branch: "snapshots",
      remote: "upstream",
      file: join(cwd, "data/products.json"),
      fxFile: externalFxFile,
      help: false
    }
  );
  for (const badArgv of [
    ["--dry-run"],
    ["--foo"],
    ["--foo=bar"],
    ["--help=1"],
    ["unexpected-positional"],
    ["--"]
  ]) {
    assert.throws(
      () => parsePublishCliArgs(badArgv, {}),
      /Unknown argument/i,
      `Expected Unknown argument for ${JSON.stringify(badArgv)}`
    );
  }
  for (const missingArgv of [
    ["--file"],
    ["--fx-file"],
    ["--branch"],
    ["--remote"],
    ["--cwd"],
    ["--file", "--branch", "foo"],
    ["--fx-file", "--remote", "origin"],
    ["--branch", "   "],
    ["--file="],
    ["--fx-file=   "],
    ["--branch="],
    ["--cwd="]
  ]) {
    assert.throws(
      () => parsePublishCliArgs(missingArgv, {}),
      /Missing value for --/i,
      `Expected Missing value for ${JSON.stringify(missingArgv)}`
    );
  }

  // 2) Unit precedence checks for resolvePublishSnapshotPaths with MONITOR_FX_FILE
  assert.deepEqual(
    resolvePublishSnapshotPaths(cwd, {
      env: { MONITOR_FX_FILE: externalFxFile }
    }),
    {
      productsPath: join(cwd, "data/products.json"),
      fxPath: externalFxFile,
      fxExplicit: true
    }
  );
  assert.deepEqual(
    resolvePublishSnapshotPaths(cwd, {
      fxFile: overrideFxFile,
      env: { MONITOR_FX_FILE: externalFxFile }
    }),
    {
      productsPath: join(cwd, "data/products.json"),
      fxPath: overrideFxFile,
      fxExplicit: true
    }
  );
  assert.deepEqual(
    resolvePublishSnapshotPaths(cwd, {
      env: {
        MONITOR_DATA_DIR: join(root, "data-dir"),
        MONITOR_OUTPUT: join(root, "out-dir/products.json"),
        MONITOR_FX_FILE: externalFxFile
      }
    }),
    {
      productsPath: join(root, "out-dir/products.json"),
      fxPath: externalFxFile,
      fxExplicit: true
    }
  );

  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", remote);
    git("remote", "add", "origin", remote);
    writeFileSync(join(cwd, "README.md"), "repo\n");
    git("add", "README.md");
    git("commit", "-m", "Init");
    git("push", "origin", "HEAD:refs/heads/main");

    mkdirSync(join(cwd, "data"));
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-29T01:00:00.000Z"))
    );
    const fxPayload = JSON.stringify(
      makeValidFxSnapshot("2026-11-29", { rates: { CNY: 1, USD: 7.21, EUR: 7.81 } })
    );
    writeFileSync(externalFxFile, fxPayload, "utf8");

    const cleanEnv = {
      ...process.env,
      MONITOR_DATA_DIR: "",
      MONITOR_OUTPUT: "",
      MONITOR_FX_FILE: ""
    };

    // 3) CLI with --help exits 0, prints usage, and does NOT create/update any remote branch
    for (const helpFlag of ["--help", "-h"]) {
      const helpRun = spawnSync(process.execPath, [publishScript, "--cwd", cwd, helpFlag], {
        encoding: "utf8",
        env: cleanEnv
      });
      assert.equal(helpRun.status, 0, `${helpFlag} must exit 0: ${helpRun.stderr}`);
      assert.match(helpRun.stdout, /Usage: node scripts\/publish-snapshot\.mjs/i);
      assert.equal(git("--git-dir", remote, "branch", "--list", "data"), "");
    }

    // 4) CLI with unknown flags or missing values exits non-zero and NEVER touches remote git
    for (const badCli of [
      ["--cwd", cwd, "--dry-run"],
      ["--cwd", cwd, "--foo"],
      ["--cwd", cwd, "--file"],
      ["--cwd", cwd, "--file", "--branch", "foo"],
      ["--cwd", cwd, "--branch"],
      ["--cwd", cwd, "--fx-file"],
      ["--cwd", cwd, "--file="]
    ]) {
      const badRun = spawnSync(process.execPath, [publishScript, ...badCli], {
        encoding: "utf8",
        env: cleanEnv
      });
      assert.notEqual(
        badRun.status,
        0,
        `Expected non-zero exit for ${JSON.stringify(badCli)}, got 0 (stdout=${badRun.stdout})`
      );
      assert.equal(
        git("--git-dir", remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"),
        "main",
        `Rejected CLI args ${JSON.stringify(badCli)} must NOT create any remote branch`
      );
    }

    // 5) Finding #2: Publish with --fx-file, then repeat with identical products + MONITOR_FX_FILE=<same-fx-file>
    //    -> MUST preserve data/fx.json with ZERO deletion and ZERO second commit (no-op)!
    const firstPublish = spawnSync(
      process.execPath,
      [publishScript, "--cwd", cwd, "--branch", "data", "--fx-file", externalFxFile],
      { encoding: "utf8", env: cleanEnv }
    );
    assert.equal(firstPublish.status, 0, firstPublish.stderr);
    assert.deepEqual(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "data").split("\n").sort(),
      ["data/fx.json", "data/products.json"]
    );
    const firstDataCommit = git("--git-dir", remote, "rev-parse", "refs/heads/data");
    const firstCommitCount = git("--git-dir", remote, "rev-list", "--count", "refs/heads/data");
    assert.equal(firstCommitCount, "1");

    // Repeat via API with MONITOR_FX_FILE (no explicit fxFile, no cwd/data/fx.json on disk)
    const noopResult = await publishSnapshot(cwd, {
      branch: "data",
      env: { ...cleanEnv, MONITOR_FX_FILE: externalFxFile },
      logger: { log() {} }
    });
    assert.equal(noopResult, false, "Repeating with identical products + MONITOR_FX_FILE must be a no-op");

    // Repeat via CLI with MONITOR_FX_FILE
    const repeatCli = spawnSync(
      process.execPath,
      [publishScript, "--cwd", cwd, "--branch", "data"],
      {
        encoding: "utf8",
        env: { ...cleanEnv, MONITOR_FX_FILE: externalFxFile }
      }
    );
    assert.equal(repeatCli.status, 0, repeatCli.stderr);
    assert.equal(
      git("--git-dir", remote, "rev-parse", "refs/heads/data"),
      firstDataCommit,
      "MONITOR_FX_FILE repeat must NOT create a second commit deleting data/fx.json"
    );
    assert.deepEqual(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "data").split("\n").sort(),
      ["data/fx.json", "data/products.json"]
    );
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), fxPayload);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Domain 4 v10 re-audit: Finding #1 reject malformed --branch/--remote/--opt=--flag BEFORE touching git & Finding #2 fail closed when explicit FX file is missing", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-v10-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  const extFxDir = join(root, "ext-fx");
  mkdirSync(cwd);
  mkdirSync(extFxDir);

  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const publishScript = join(repoRoot, "scripts/publish-snapshot.mjs");
  const externalFxFile = join(extFxDir, "shared-fx.json");
  const missingFxFile = join(extFxDir, "does-not-exist-fx.json");
  const corruptFxFile = join(extFxDir, "corrupt-fx.json");

  // 1) Unit checks for assertValidGitBranchName / assertValidGitRemoteName / parsePublishCliArgs
  assert.equal(assertValidGitBranchName("data"), "data");
  assert.equal(assertValidGitBranchName("snapshots/v1"), "snapshots/v1");
  assert.equal(assertValidGitRemoteName("origin"), "origin");

  for (const badBranch of [
    "",
    "   ",
    "--dry-run",
    "-bad",
    "/lead",
    "trail/",
    "a//b",
    "bad..ref",
    "foo@{0}",
    "bad branch",
    "bad\tbranch",
    "bad\x00branch",
    "bad~1",
    "bad^1",
    "bad:ref",
    "bad?",
    "bad*",
    "bad[0]",
    "bad\\ref",
    "bad.",
    "bad.lock",
    "a/b.lock",
    "a.lock/b",
    ".hidden",
    "a/.hidden",
    "@",
    "refs/heads/data"
  ]) {
    assert.throws(
      () => assertValidGitBranchName(badBranch),
      /Invalid snapshot destination branch/i,
      `Expected assertValidGitBranchName to reject ${JSON.stringify(badBranch)}`
    );
  }

  for (const badRemote of ["", "   ", "--bad", "-origin", "bad remote", "bad\tremote", "bad\x00remote"]) {
    assert.throws(
      () => assertValidGitRemoteName(badRemote),
      /Invalid snapshot destination remote/i,
      `Expected assertValidGitRemoteName to reject ${JSON.stringify(badRemote)}`
    );
  }

  for (const badArgv of [
    ["--branch=--dry-run"],
    ["--branch", "-bad"],
    ["--branch", "bad..ref"],
    ["--branch=bad..ref"],
    ["--branch=@"],
    ["--branch=foo.lock"],
    ["--remote=--bad"],
    ["--remote", "-bad"],
    ["--remote=bad remote"],
    ["--file=--dry-run"],
    ["--fx-file=--dry-run"],
    ["--cwd=--dry-run"]
  ]) {
    assert.throws(
      () => parsePublishCliArgs(badArgv, {}),
      /(Invalid value for --|Invalid snapshot destination|Missing value for --)/i,
      `Expected parsePublishCliArgs to reject ${JSON.stringify(badArgv)}`
    );
  }
  // Invalid DATA_BRANCH / DATA_REMOTE env defaults also fail closed when not --help
  assert.throws(() => parsePublishCliArgs([], { DATA_BRANCH: "--dry-run" }), /Invalid snapshot destination branch/i);
  assert.throws(() => parsePublishCliArgs([], { DATA_REMOTE: "--bad" }), /Invalid snapshot destination remote/i);
  // Explicit ./-weird.json path stays allowed for files starting with '-'
  assert.equal(parsePublishCliArgs(["--file=./-weird.json"], {}).file, "./-weird.json");

  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", remote);
    git("remote", "add", "origin", remote);
    writeFileSync(join(cwd, "README.md"), "repo\n");
    git("add", "README.md");
    git("commit", "-m", "Init");
    git("push", "origin", "HEAD:refs/heads/main");

    mkdirSync(join(cwd, "data"));
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-29T02:00:00.000Z"))
    );
    const fxPayload = JSON.stringify(
      makeValidFxSnapshot("2026-11-29", { rates: { CNY: 1, USD: 7.22, EUR: 7.82 } })
    );
    writeFileSync(externalFxFile, fxPayload, "utf8");
    writeFileSync(corruptFxFile, "{not-valid-json", "utf8");

    const cleanEnv = {
      ...process.env,
      MONITOR_DATA_DIR: "",
      MONITOR_OUTPUT: "",
      MONITOR_FX_FILE: "",
      DATA_BRANCH: "",
      DATA_REMOTE: ""
    };

    // 2) Finding #1: Malformed --branch / --remote / --opt=--flag MUST exit non-zero BEFORE touching git
    for (const badCli of [
      ["--cwd", cwd, "--branch=--dry-run"],
      ["--cwd", cwd, "--branch", "-bad"],
      ["--cwd", cwd, "--branch", "bad..ref"],
      ["--cwd", cwd, "--remote=--bad"],
      ["--cwd", cwd, "--file=--dry-run"],
      ["--cwd", cwd, "--fx-file=--dry-run"],
      ["--cwd", cwd, "--cwd=--dry-run"]
    ]) {
      const res = spawnSync(process.execPath, [publishScript, ...badCli], {
        encoding: "utf8",
        env: cleanEnv
      });
      assert.notEqual(
        res.status,
        0,
        `Expected non-zero exit for ${JSON.stringify(badCli)}, got 0 (stdout=${res.stdout})`
      );
      assert.equal(
        git("--git-dir", remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"),
        "main",
        `Malformed args ${JSON.stringify(badCli)} must NOT create any ref on remote`
      );
    }

    // Direct API also rejects malformed branch / remote BEFORE touching git
    await assert.rejects(
      publishSnapshot(cwd, { branch: "--dry-run", env: cleanEnv, logger: { log() {} } }),
      /Invalid snapshot destination branch/i
    );
    await assert.rejects(
      publishSnapshot(cwd, { branch: "bad..ref", env: cleanEnv, logger: { log() {} } }),
      /Invalid snapshot destination branch/i
    );
    await assert.rejects(
      publishSnapshot(cwd, { branch: "data", remote: "--bad", env: cleanEnv, logger: { log() {} } }),
      /Invalid snapshot destination remote/i
    );
    assert.equal(
      git("--git-dir", remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"),
      "main"
    );

    // 3) Finding #2 Codex exact reproduction:
    //    Publish with --fx-file (writes data/products.json + data/fx.json), then point MONITOR_FX_FILE
    //    at a MISSING file -> MUST fail closed (non-zero) and leave original commit + data/fx.json untouched!
    const initialRun = spawnSync(
      process.execPath,
      [publishScript, "--cwd", cwd, "--branch", "data", "--fx-file", externalFxFile],
      { encoding: "utf8", env: cleanEnv }
    );
    assert.equal(initialRun.status, 0, initialRun.stderr);
    assert.deepEqual(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "data").split("\n").sort(),
      ["data/fx.json", "data/products.json"]
    );
    const originalCommit = git("--git-dir", remote, "rev-parse", "refs/heads/data");
    assert.equal(git("--git-dir", remote, "rev-list", "--count", "refs/heads/data"), "1");

    // Advance products.json timestamp so a broken fallback WOULD have pushed a second commit deleting data/fx.json!
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-29T03:00:00.000Z"))
    );

    // 3a) CLI with MONITOR_FX_FILE pointing at missing file -> MUST exit non-zero & keep original commit!
    const missingEnvRun = spawnSync(
      process.execPath,
      [publishScript, "--cwd", cwd, "--branch", "data"],
      {
        encoding: "utf8",
        env: { ...cleanEnv, MONITOR_FX_FILE: missingFxFile }
      }
    );
    assert.notEqual(missingEnvRun.status, 0, "Missing MONITOR_FX_FILE must exit non-zero");
    assert.match(missingEnvRun.stderr, /Configured FX snapshot file not found/i);
    assert.equal(
      git("--git-dir", remote, "rev-parse", "refs/heads/data"),
      originalCommit,
      "Missing MONITOR_FX_FILE must NOT push a new commit deleting data/fx.json"
    );
    assert.equal(git("--git-dir", remote, "rev-list", "--count", "refs/heads/data"), "1");
    assert.deepEqual(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "data").split("\n").sort(),
      ["data/fx.json", "data/products.json"]
    );
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), fxPayload);

    // 3b) CLI with --fx-file pointing at missing file or directory -> MUST exit non-zero & keep original commit!
    for (const badFxPath of [missingFxFile, extFxDir]) {
      const missingFlagRun = spawnSync(
        process.execPath,
        [publishScript, "--cwd", cwd, "--branch", "data", "--fx-file", badFxPath],
        { encoding: "utf8", env: cleanEnv }
      );
      assert.notEqual(missingFlagRun.status, 0, `Missing/dir --fx-file ${badFxPath} must exit non-zero`);
      assert.match(missingFlagRun.stderr, /Configured FX snapshot file not found/i);
      assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/data"), originalCommit);
    }

    // 3c) Programmatic options.fxFile missing & corrupt FX JSON both fail closed!
    await assert.rejects(
      publishSnapshot(cwd, {
        branch: "data",
        fxFile: missingFxFile,
        env: cleanEnv,
        logger: { log() {} }
      }),
      /Configured FX snapshot file not found/i
    );
    await assert.rejects(
      publishSnapshot(cwd, {
        branch: "data",
        fxFile: corruptFxFile,
        env: cleanEnv,
        logger: { log() {} }
      }),
      /Invalid FX snapshot JSON/i
    );
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/data"), originalCommit);
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), fxPayload);

    // 3d) Default companion fx.json (when NOT explicitly configured) being absent is still allowed on a fresh branch
    assert.equal(
      await publishSnapshot(cwd, { branch: "data-no-fx", env: cleanEnv, logger: { log() {} } }),
      true
    );
    assert.equal(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "data-no-fx"),
      "data/products.json"
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Domain 4 v11 re-audit: Finding #2 reject --branch=HEAD/head/reserved refs with 0 git commands & validate local products/FX files BEFORE running any git command", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-v11-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  const fakeBin = join(root, "trace-bin");
  const gitTraceLog = join(root, "git-trace.log");
  mkdirSync(cwd);
  mkdirSync(fakeBin);

  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const publishScript = join(repoRoot, "scripts/publish-snapshot.mjs");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const git = (...args) =>
    execFileSync(realGit, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  // 1) Unit checks: reject HEAD, head, Head, FETCH_HEAD, ORIG_HEAD, MERGE_HEAD, REFS/...
  for (const reserved of [
    "HEAD",
    "head",
    "Head",
    "FETCH_HEAD",
    "ORIG_HEAD",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_HEAD",
    "AUTO_MERGE",
    "REFS/heads/data"
  ]) {
    assert.throws(
      () => assertValidGitBranchName(reserved),
      /Invalid snapshot destination branch/i,
      `Expected assertValidGitBranchName to reject ${JSON.stringify(reserved)}`
    );
  }
  for (const badArgv of [
    ["--branch=HEAD"],
    ["--branch", "HEAD"],
    ["--branch=head"],
    ["--branch", "head"],
    ["--branch=FETCH_HEAD"],
    ["--branch=ORIG_HEAD"]
  ]) {
    assert.throws(
      () => parsePublishCliArgs(badArgv, {}),
      /Invalid snapshot destination branch/i,
      `Expected parsePublishCliArgs to reject ${JSON.stringify(badArgv)}`
    );
  }
  assert.throws(() => parsePublishCliArgs([], { DATA_BRANCH: "HEAD" }), /Invalid snapshot destination branch/i);
  assert.throws(() => parsePublishCliArgs([], { DATA_BRANCH: "head" }), /Invalid snapshot destination branch/i);

  const originalPath = process.env.PATH;
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", "-b", "main", remote);
    git("remote", "add", "origin", remote);
    writeFileSync(join(cwd, "README.md"), "repo\n");
    git("add", "README.md");
    git("commit", "-m", "Init");
    git("push", "-u", "origin", "main");

    const origMainSha = git("--git-dir", remote, "rev-parse", "refs/heads/main");
    const origOriginMainSha = git("rev-parse", "refs/remotes/origin/main");

    mkdirSync(join(cwd, "data"));
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-29T08:00:00.000Z"))
    );

    const missingFxFile = join(root, "missing-fx.json");
    const corruptFxFile = join(root, "corrupt-fx.json");
    const badProductsFile = join(root, "bad-products.json");
    const missingProductsFile = join(root, "missing-products.json");
    writeFileSync(corruptFxFile, "{not-json", "utf8");
    writeFileSync(badProductsFile, JSON.stringify({ generatedAt: "2026-11-29T08:00:00.000Z", products: [] }), "utf8");

    // Tracing git shim in PATH that logs EVERY invocation before delegating to real git
    const traceShim = join(fakeBin, "git");
    writeFileSync(
      traceShim,
      `#!/usr/bin/env sh
printf '%s\\n' "$*" >> "${gitTraceLog}"
exec "${realGit}" "$@"
`,
      "utf8"
    );
    chmodSync(traceShim, 0o755);

    const clearTrace = () => writeFileSync(gitTraceLog, "", "utf8");
    const readTraceLines = () =>
      readFileSync(gitTraceLog, "utf8")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

    const baseEnv = {
      ...process.env,
      PATH: `${fakeBin}:${originalPath}`,
      MONITOR_DATA_DIR: "",
      MONITOR_OUTPUT: "",
      MONITOR_FX_FILE: "",
      DATA_BRANCH: "",
      DATA_REMOTE: ""
    };

    // 2) CLI --branch=HEAD / --branch=head / --branch=main MUST exit non-zero with 0 git commands & 0 ref changes!
    for (const args of [
      ["--cwd", cwd, "--branch=HEAD"],
      ["--cwd", cwd, "--branch", "HEAD"],
      ["--cwd", cwd, "--branch=head"],
      ["--cwd", cwd, "--branch=FETCH_HEAD"],
      ["--cwd", cwd, "--branch=main"]
    ]) {
      clearTrace();
      const res = spawnSync(process.execPath, [publishScript, ...args], {
        encoding: "utf8",
        env: baseEnv
      });
      assert.notEqual(res.status, 0, `Expected non-zero exit for ${JSON.stringify(args)}`);
      assert.deepEqual(
        readTraceLines(),
        [],
        `Rejected ${JSON.stringify(args)} MUST execute 0 git commands`
      );
    }

    // 3) Missing explicit MONITOR_FX_FILE, missing --fx-file, corrupt --fx-file, missing/invalid --file
    //    MUST ALL exit non-zero with 0 git commands executed!
    const zeroGitCases = [
      {
        label: "missing MONITOR_FX_FILE",
        args: ["--cwd", cwd, "--branch", "data"],
        env: { ...baseEnv, MONITOR_FX_FILE: missingFxFile },
        errRe: /Configured FX snapshot file not found/i
      },
      {
        label: "missing --fx-file",
        args: ["--cwd", cwd, "--branch", "data", "--fx-file", missingFxFile],
        env: baseEnv,
        errRe: /Configured FX snapshot file not found/i
      },
      {
        label: "corrupt --fx-file",
        args: ["--cwd", cwd, "--branch", "data", "--fx-file", corruptFxFile],
        env: baseEnv,
        errRe: /Invalid FX snapshot JSON/i
      },
      {
        label: "missing --file",
        args: ["--cwd", cwd, "--branch", "data", "--file", missingProductsFile],
        env: baseEnv,
        errRe: /ENOENT/i
      },
      {
        label: "empty products --file",
        args: ["--cwd", cwd, "--branch", "data", "--file", badProductsFile],
        env: baseEnv,
        errRe: /non-empty products array/i
      }
    ];
    for (const tc of zeroGitCases) {
      clearTrace();
      const res = spawnSync(process.execPath, [publishScript, ...tc.args], {
        encoding: "utf8",
        env: tc.env
      });
      assert.notEqual(res.status, 0, `${tc.label} must exit non-zero`);
      assert.match(res.stderr, tc.errRe, `${tc.label} stderr mismatch`);
      assert.deepEqual(
        readTraceLines(),
        [],
        `${tc.label} MUST execute 0 git commands before failing`
      );
    }

    // 4) Programmatic API checks under traced PATH also execute 0 git commands!
    process.env.PATH = `${fakeBin}:${originalPath}`;
    clearTrace();
    await assert.rejects(
      publishSnapshot(cwd, { branch: "HEAD", env: baseEnv, logger: { log() {} } }),
      /Invalid snapshot destination branch/i
    );
    await assert.rejects(
      publishSnapshot(cwd, { branch: "head", env: baseEnv, logger: { log() {} } }),
      /Invalid snapshot destination branch/i
    );
    await assert.rejects(
      publishSnapshot(cwd, {
        branch: "data",
        env: { ...baseEnv, MONITOR_FX_FILE: missingFxFile },
        logger: { log() {} }
      }),
      /Configured FX snapshot file not found/i
    );
    assert.deepEqual(readTraceLines(), [], "Programmatic pre-git validation must execute 0 git commands");

    // Verify neither remote refs nor local origin/main moved at all!
    assert.equal(git("--git-dir", remote, "for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/main");
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/main"), origMainSha);
    assert.equal(git("rev-parse", "refs/remotes/origin/main"), origOriginMainSha);
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Domain 4 v12 re-audit: Finding #1 validate FX snapshot against FxSnapshotSchema & collector isFxSnapshot BEFORE any Git command", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-v12-fx-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  const fakeBin = join(root, "trace-bin");
  const gitTraceLog = join(root, "git-trace.log");
  mkdirSync(cwd);
  mkdirSync(fakeBin);

  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const publishScript = join(repoRoot, "scripts/publish-snapshot.mjs");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const git = (...args) =>
    execFileSync(realGit, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  const originalPath = process.env.PATH;
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", "-b", "main", remote);
    git("remote", "add", "origin", remote);
    writeFileSync(join(cwd, "README.md"), "repo\n");
    git("add", "README.md");
    git("commit", "-m", "Init");
    git("push", "-u", "origin", "main");

    mkdirSync(join(cwd, "data"));
    writeFileSync(
      join(cwd, "data/products.json"),
      JSON.stringify(makeValidSnapshot("2026-11-29T08:00:00.000Z"))
    );
    const validFxFile = join(root, "valid-fx.json");
    const validFxPayload = JSON.stringify(
      makeValidFxSnapshot("2026-11-29", {
        fetchedAt: "2026-11-29T01:00:00.000Z",
        rates: { CNY: 1, USD: 7.23, EUR: 7.85 }
      })
    );
    writeFileSync(validFxFile, validFxPayload, "utf8");

    const cleanEnv = {
      ...process.env,
      MONITOR_DATA_DIR: "",
      MONITOR_OUTPUT: "",
      MONITOR_FX_FILE: "",
      DATA_BRANCH: "",
      DATA_REMOTE: ""
    };

    // 1) Seed local bare origin with valid products + valid FX on refs/heads/data
    const seedRes = spawnSync(
      process.execPath,
      [publishScript, "--cwd", cwd, "--branch", "data", "--fx-file", validFxFile],
      { encoding: "utf8", env: cleanEnv }
    );
    assert.equal(seedRes.status, 0, seedRes.stderr);
    const seededCommit = git("--git-dir", remote, "rev-parse", "refs/heads/data");
    assert.equal(git("--git-dir", remote, "rev-list", "--count", "refs/heads/data"), "1");
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), validFxPayload);

    // 2) Install tracing git shim to prove 0 Git commands execute on invalid FX payloads
    const traceShim = join(fakeBin, "git");
    writeFileSync(
      traceShim,
      `#!/usr/bin/env sh
printf '%s\\n' "$*" >> "${gitTraceLog}"
exec "${realGit}" "$@"
`,
      "utf8"
    );
    chmodSync(traceShim, 0o755);

    const clearTrace = () => writeFileSync(gitTraceLog, "", "utf8");
    const readTraceLines = () =>
      readFileSync(gitTraceLog, "utf8")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);

    const tracedEnv = {
      ...cleanEnv,
      PATH: `${fakeBin}:${originalPath}`
    };

    // 3) Codex exact repro: repeat publish with identical products and --fx-file containing {}
    //    plus additional invalid FX shapes that collector readFxSnapshot/isFxSnapshot rejects!
    const invalidFxCases = [
      ["empty object {}", {}],
      ["wrong base currency", makeValidFxSnapshot("2026-11-29", { base: "USD" })],
      ["empty rates", makeValidFxSnapshot("2026-11-29", { rates: {} })],
      ["missing EUR rate", makeValidFxSnapshot("2026-11-29", { rates: { CNY: 1, USD: 7.2 } })],
      ["non-unit CNY rate", makeValidFxSnapshot("2026-11-29", { rates: { CNY: 2, USD: 7.2, EUR: 7.8 } })],
      ["missing sourceUrl", { base: "CNY", date: "2026-11-29", rates: { CNY: 1, USD: 7.2, EUR: 7.8 } }],
      ["non-https sourceUrl", makeValidFxSnapshot("2026-11-29", { sourceUrl: "http://example.com/fx" })],
      ["invalid calendar date", makeValidFxSnapshot("2026-02-31")],
      ["future date", makeValidFxSnapshot("2099-01-01")],
      ["non-ISO currency code", makeValidFxSnapshot("2026-11-29", { rates: { CNY: 1, USD: 7.2, EUR: 7.8, usd: 7.2 } })]
    ];

    for (const [idx, [label, badDoc]] of invalidFxCases.entries()) {
      const badFxPath = join(root, `bad-fx-${idx}.json`);
      writeFileSync(badFxPath, JSON.stringify(badDoc), "utf8");
      clearTrace();
      const res = spawnSync(
        process.execPath,
        [publishScript, "--cwd", cwd, "--branch", "data", "--fx-file", badFxPath],
        { encoding: "utf8", env: tracedEnv }
      );
      assert.notEqual(res.status, 0, `Invalid FX (${label}) MUST exit non-zero`);
      assert.match(res.stderr, /Invalid FX snapshot/i, `Invalid FX (${label}) stderr mismatch`);
      assert.deepEqual(
        readTraceLines(),
        [],
        `Invalid FX (${label}) MUST execute 0 git commands`
      );
      assert.equal(
        git("--git-dir", remote, "rev-parse", "refs/heads/data"),
        seededCommit,
        `Invalid FX (${label}) MUST NOT advance refs/heads/data`
      );
      assert.equal(
        git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"),
        validFxPayload,
        `Invalid FX (${label}) MUST leave remote data/fx.json untouched`
      );
    }

    // 4) Companion default data/fx.json containing {} (without --fx-file) ALSO fails closed with 0 git commands!
    writeFileSync(join(cwd, "data/fx.json"), "{}", "utf8");
    clearTrace();
    const companionRes = spawnSync(
      process.execPath,
      [publishScript, "--cwd", cwd, "--branch", "data"],
      { encoding: "utf8", env: tracedEnv }
    );
    assert.notEqual(companionRes.status, 0, "Companion data/fx.json={} MUST exit non-zero");
    assert.match(companionRes.stderr, /Invalid FX snapshot/i);
    assert.deepEqual(readTraceLines(), [], "Companion data/fx.json={} MUST execute 0 git commands");
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/data"), seededCommit);
    assert.equal(git("--git-dir", remote, "rev-list", "--count", "refs/heads/data"), "1");
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), validFxPayload);
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Domain 4 v13 re-audit: Finding #1 republishing without local companion fx.json preserves already-published remote data/fx.json", async () => {
  const root = mkdtempSync(join(tmpdir(), "resnode-publish-v13-preserve-fx-"));
  const cwd = join(root, "work");
  const remote = join(root, "remote.git");
  const fakeBin = join(root, "trace-bin");
  const gitTraceLog = join(root, "git-trace.log");
  mkdirSync(cwd);
  mkdirSync(fakeBin);

  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const publishScript = join(repoRoot, "scripts/publish-snapshot.mjs");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const git = (...args) =>
    execFileSync(realGit, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  const originalPath = process.env.PATH;
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("init", "--bare", "-b", "main", remote);
    git("remote", "add", "origin", remote);
    writeFileSync(join(cwd, "README.md"), "repo\n");
    git("add", "README.md");
    git("commit", "-m", "Init");
    git("push", "-u", "origin", "main");

    mkdirSync(join(cwd, "data"));
    const productsV1Payload = JSON.stringify(
      makeValidSnapshot("2026-11-29T08:00:00.000Z", { rev: "v1" })
    );
    const validFxPayload = JSON.stringify(
      makeValidFxSnapshot("2026-11-29", {
        fetchedAt: "2026-11-29T01:00:00.000Z",
        rates: { CNY: 1, USD: 7.24, EUR: 7.86 }
      })
    );
    const externalFxFile = join(root, "seed-fx.json");
    writeFileSync(join(cwd, "data/products.json"), productsV1Payload, "utf8");
    writeFileSync(externalFxFile, validFxPayload, "utf8");

    const cleanEnv = {
      ...process.env,
      MONITOR_DATA_DIR: "",
      MONITOR_OUTPUT: "",
      MONITOR_FX_FILE: "",
      DATA_BRANCH: "",
      DATA_REMOTE: ""
    };

    // 1) Seed local bare remote with valid data/products.json + data/fx.json
    const seedRes = spawnSync(
      process.execPath,
      [publishScript, "--cwd", cwd, "--branch", "data", "--fx-file", externalFxFile],
      { encoding: "utf8", env: cleanEnv }
    );
    assert.equal(seedRes.status, 0, seedRes.stderr);
    const seededCommit = git("--git-dir", remote, "rev-parse", "refs/heads/data");
    assert.equal(git("--git-dir", remote, "rev-list", "--count", "refs/heads/data"), "1");
    assert.deepEqual(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "refs/heads/data").split("\n").sort(),
      ["data/fx.json", "data/products.json"]
    );
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), validFxPayload);

    // 2) Codex exact repro: republish IDENTICAL products.json with NO --fx-file, NO MONITOR_FX_FILE,
    //    and NO local companion data/fx.json -> MUST return false, keep commit count at 1,
    //    keep refs/heads/data unchanged, and preserve remote data/fx.json byte-for-byte!
    const apiRepeat = await publishSnapshot(cwd, {
      branch: "data",
      env: cleanEnv,
      logger: { log() {} }
    });
    assert.equal(
      apiRepeat,
      false,
      "Republishing identical products.json without local fx.json MUST be a no-op (return false)"
    );
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/data"), seededCommit);
    assert.equal(git("--git-dir", remote, "rev-list", "--count", "refs/heads/data"), "1");
    assert.deepEqual(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "refs/heads/data").split("\n").sort(),
      ["data/fx.json", "data/products.json"]
    );
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), validFxPayload);

    // Direct CLI repeat without --fx-file / MONITOR_FX_FILE / local fx.json also exits 0 as a no-op!
    const cliRepeat = spawnSync(
      process.execPath,
      [publishScript, "--cwd", cwd, "--branch", "data"],
      { encoding: "utf8", env: cleanEnv }
    );
    assert.equal(cliRepeat.status, 0, cliRepeat.stderr);
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/data"), seededCommit);
    assert.equal(git("--git-dir", remote, "rev-list", "--count", "refs/heads/data"), "1");
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), validFxPayload);

    // 3) Republish UPDATED products.json with NO local fx.json -> MUST update ONLY data/products.json
    //    and keep previously published data/fx.json intact!
    const productsV2Payload = JSON.stringify(
      makeValidSnapshot("2026-11-29T09:00:00.000Z", { rev: "v2" })
    );
    writeFileSync(join(cwd, "data/products.json"), productsV2Payload, "utf8");

    const apiUpdate = await publishSnapshot(cwd, {
      branch: "data",
      env: cleanEnv,
      logger: { log() {} }
    });
    assert.equal(apiUpdate, true, "Updated products.json without local fx.json MUST publish");
    const updatedCommit = git("--git-dir", remote, "rev-parse", "refs/heads/data");
    assert.notEqual(updatedCommit, seededCommit);
    assert.equal(git("--git-dir", remote, "rev-list", "--count", "refs/heads/data"), "2");
    assert.equal(
      git("--git-dir", remote, "diff-tree", "--no-commit-id", "--name-status", "-r", seededCommit, updatedCommit),
      "M\tdata/products.json",
      "Commit diff MUST only modify data/products.json and MUST NOT delete data/fx.json"
    );
    assert.deepEqual(
      git("--git-dir", remote, "ls-tree", "-r", "--name-only", "refs/heads/data").split("\n").sort(),
      ["data/fx.json", "data/products.json"]
    );
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/products.json"), productsV2Payload);
    assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), validFxPayload);

    // 4) Regression guard: explicit --fx-file / MONITOR_FX_FILE pointing to missing file STILL fails closed
    //    with 0 Git commands executed and leaves remote data/fx.json untouched!
    const traceShim = join(fakeBin, "git");
    writeFileSync(
      traceShim,
      `#!/usr/bin/env sh
printf '%s\\n' "$*" >> "${gitTraceLog}"
exec "${realGit}" "$@"
`,
      "utf8"
    );
    chmodSync(traceShim, 0o755);
    const missingFx = join(root, "does-not-exist-fx.json");
    const tracedEnv = { ...cleanEnv, PATH: `${fakeBin}:${originalPath}` };

    for (const [label, args, env] of [
      ["explicit --fx-file", ["--cwd", cwd, "--branch", "data", "--fx-file", missingFx], tracedEnv],
      ["explicit MONITOR_FX_FILE", ["--cwd", cwd, "--branch", "data"], { ...tracedEnv, MONITOR_FX_FILE: missingFx }]
    ]) {
      writeFileSync(gitTraceLog, "", "utf8");
      const res = spawnSync(process.execPath, [publishScript, ...args], {
        encoding: "utf8",
        env
      });
      assert.notEqual(res.status, 0, `${label} missing MUST fail closed`);
      assert.match(res.stderr, /Configured FX snapshot file not found/i);
      assert.equal(readFileSync(gitTraceLog, "utf8").trim(), "", `${label} missing MUST run 0 git commands`);
      assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/data"), updatedCommit);
      assert.equal(git("--git-dir", remote, "show", "refs/heads/data:data/fx.json"), validFxPayload);
    }
  } finally {
    process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});
