/**
 * start-run-java-pin.test.ts — `dagrun start` refuses, loudly and before any side effect, when
 * no working Java resolves in DEVHARNESS_SRC (run 70863-1 seeded the highest installed
 * temurin-25 even though its directory was empty, and every node then failed on Java).
 *
 * The real asdf boundary is replaced by a fake `asdf` first on PATH, so this exercises the
 * actual wiring in startRun without needing a JDK.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startRun } from "./run-engine.js";
import { bugfixWorkflow } from "../workflow/bugfix-workflow.js";

const git = (cwd: string, ...a: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e.x", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

test("startRun: java that asdf cannot resolve in DEVHARNESS_SRC refuses the run before any side effect and releases the lock", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "dr-java-repo-")));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const wt = join(realpathSync(mkdtempSync(join(tmpdir(), "dr-java-wt-"))), "w");
  git(repo, "worktree", "add", "-q", wt, "-b", "fix/java", "main");

  const home = mkdtempSync(join(tmpdir(), "dr-java-home-"));
  for (const sub of ["runs", "inbox", "store"]) mkdirSync(join(home, sub), { recursive: true });
  const plan = join(home, "plan.md");
  writeFileSync(plan, "---\nbase_branch: main\n---\n# plan\n");

  const bin = mkdtempSync(join(tmpdir(), "dr-java-bin-"));
  writeFileSync(join(bin, "asdf"), '#!/bin/sh\necho "No version is set for java" >&2\nexit 1\n');
  chmodSync(join(bin, "asdf"), 0o755);
  const realPath = process.env["PATH"];
  process.env["PATH"] = `${bin}:${realPath ?? ""}`;
  try {
    await assert.rejects(
      () =>
        startRun({
          workflow: bugfixWorkflow,
          planPath: plan,
          homeDir: home,
          config: { DEVHARNESS_SRC: repo },
          worktreePath: wt,
          noCompanion: true,
        }),
      (e: Error) => /cannot resolve java/.test(e.message) && e.message.includes(repo),
    );
  } finally {
    process.env["PATH"] = realPath;
  }
  assert.deepEqual(readdirSync(join(home, "runs")), [], "no run directory was created");
  assert.equal(existsSync(join(home, "active.lock")), false, "the lock was released");
  assert.equal(existsSync(join(wt, ".claude")), false, "the worktree was not seeded");
});
