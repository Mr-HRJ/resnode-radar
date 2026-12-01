import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSanitizedGitEnv, isForbiddenStagedPath } from "./pre-commit-guard.mjs";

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
