import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createSanitizedGitEnv, isForbiddenStagedPath, shouldRunGuardSelfTests } from "./pre-commit-guard.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("isForbiddenStagedPath blocks sensitive files and local runtime state across subdirectories", () => {
  for (const blocked of [
    ".env",
    ".env.local",
    "apps/server/.env",
    ".local/worktree-env.json",
    "docs/server-connection.md",
    "data/state.sqlite-wal",
    "data/collector.lock",
    "certs/server.pem",
    "certs/private.key",
    "id_ed25519"
  ]) {
    assert.equal(isForbiddenStagedPath(blocked), true, `Expected '${blocked}' to be blocked`);
  }

  for (const allowed of [
    ".env.example",
    "apps/server/.env.example",
    "data/products.json",
    "apps/web/src/hotkey.js"
  ]) {
    assert.equal(isForbiddenStagedPath(allowed), false, `Expected '${allowed}' to be allowed`);
  }
});

test("createSanitizedGitEnv isolates child git init/add from outer GIT_INDEX_FILE", () => {
  const outerRepo = mkdtempSync(join(tmpdir(), "resnode-outer-idx-"));
  const innerRepo = mkdtempSync(join(tmpdir(), "resnode-inner-idx-"));
  try {
    const gitEnv = createSanitizedGitEnv(process.env, {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com"
    });
    execFileSync("git", ["init", "-q"], { cwd: outerRepo, env: gitEnv });
    writeFileSync(join(outerRepo, "only-staged.txt"), "keep\n", "utf8");
    execFileSync("git", ["add", "only-staged.txt"], { cwd: outerRepo, env: gitEnv });
    const outerIndex = join(outerRepo, ".git", "index");
    const beforeBytes = readFileSync(outerIndex);

    const sanitized = createSanitizedGitEnv({
      ...gitEnv,
      GIT_INDEX_FILE: outerIndex,
      GIT_DIR: join(outerRepo, ".git"),
      GIT_WORK_TREE: outerRepo
    });
    assert.equal("GIT_INDEX_FILE" in sanitized, false);
    assert.equal("GIT_DIR" in sanitized, false);
    assert.equal("GIT_WORK_TREE" in sanitized, false);

    execFileSync("git", ["init", "-q"], { cwd: innerRepo, env: sanitized });
    writeFileSync(join(innerRepo, "inner.txt"), "isolated\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: innerRepo, env: sanitized });

    assert.equal(Buffer.compare(beforeBytes, readFileSync(outerIndex)), 0);
  } finally {
    rmSync(outerRepo, { recursive: true, force: true });
    rmSync(innerRepo, { recursive: true, force: true });
  }
});

test("shouldRunGuardSelfTests detects both direct edits and renames of hook entrypoints", () => {
  assert.equal(
    shouldRunGuardSelfTests([{ code: "R", oldPath: ".githooks/pre-merge-commit", path: ".githooks/merge-check" }]),
    true
  );
  assert.equal(shouldRunGuardSelfTests([{ code: "M", oldPath: null, path: "scripts/pre-commit-guard.mjs" }]), true);
  assert.equal(shouldRunGuardSelfTests([{ code: "M", oldPath: null, path: "apps/web/src/main.js" }]), false);
});

test("t3-worktree-setup clears --worktree .githooks fallback when migrating to global core.hooksPath", () => {
  const migRoot = mkdtempSync(join(tmpdir(), "resnode-hook-mig-"));
  try {
    const fakeHome = join(migRoot, "home");
    const fakeRepo = join(migRoot, "repo");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(join(fakeRepo, ".githooks"), { recursive: true });
    for (const h of ["pre-commit", "pre-merge-commit"]) {
      const hp = join(fakeRepo, ".githooks", h);
      writeFileSync(hp, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(hp, 0o755);
    }
    const isolatedEnv = createSanitizedGitEnv(process.env, {
      HOME: fakeHome,
      GIT_CONFIG_NOSYSTEM: "1",
      T3_TARGET_WORKTREE: fakeRepo
    });
    execFileSync("git", ["init", "-q"], { cwd: fakeRepo, env: isolatedEnv });

    const setupScript = join(repoRoot, "scripts", "t3-worktree-setup.mjs");
    execFileSync(process.execPath, [setupScript, "--maps-only"], { cwd: fakeRepo, env: isolatedEnv, stdio: "ignore" });
    const beforeScope = execFileSync("git", ["config", "--show-scope", "--get", "core.hooksPath"], {
      cwd: fakeRepo,
      env: isolatedEnv,
      encoding: "utf8"
    }).trim();
    assert.equal(beforeScope, "worktree\t.githooks");

    const globalHooksDir = join(migRoot, "global-hooks");
    execFileSync("git", ["config", "--global", "core.hooksPath", globalHooksDir], { cwd: fakeRepo, env: isolatedEnv });
    execFileSync(process.execPath, [setupScript, "--maps-only"], { cwd: fakeRepo, env: isolatedEnv, stdio: "ignore" });
    const afterScope = execFileSync("git", ["config", "--show-scope", "--get", "core.hooksPath"], {
      cwd: fakeRepo,
      env: isolatedEnv,
      encoding: "utf8"
    }).trim();
    assert.equal(afterScope, `global\t${globalHooksDir}`);
  } finally {
    rmSync(migRoot, { recursive: true, force: true });
  }
});
