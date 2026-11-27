/**
 * stop-background.test.ts — deterministic test for the Stop-hook guard that
 * refuses to end a one-shot node session while a background task is running.
 *
 * Invokes .claude/hooks/stop-background.sh directly with a fake Stop event on
 * stdin. No SDK, no model. Real-SDK evidence for the same mechanism is in
 * DECISIONS.md § background-stop-guard.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOOK = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  ".claude",
  "hooks",
  "stop-background.sh",
);

type Task = { id: string; type: string; status: string; description: string };
const SHELL_TASK: Task = {
  id: "bfvl0rcxf",
  type: "shell",
  status: "running",
  description: "Install optimize/backend dependencies",
};

function runHook(
  event: unknown,
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("bash", [HOOK], {
    input: typeof event === "string" ? event : JSON.stringify(event),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function withTmp<T>(fn: (tmp: string) => T): T {
  const tmp = mkdtempSync(join(tmpdir(), "dagrun-stop-bg-"));
  try {
    return fn(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("stop-background: a running background task blocks the stop and names the task and the way out", () => {
  withTmp((tmp) => {
    const r = runHook(
      {
        session_id: "s-block",
        stop_hook_active: false,
        background_tasks: [SHELL_TASK],
      },
      { TMPDIR: tmp },
    );
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { decision: string; reason: string };
    assert.equal(out.decision, "block");
    assert.ok(out.reason.includes("bfvl0rcxf"), out.reason);
    assert.ok(
      out.reason.includes("Install optimize/backend dependencies"),
      out.reason,
    );
    assert.ok(out.reason.includes("Monitor"), "must say how to wait");
    assert.ok(
      out.reason.includes("TaskStop"),
      "must give the way out for a hung task",
    );
  });
});

test("stop-background: no background task allows the stop (empty output)", () => {
  withTmp((tmp) => {
    for (const event of [
      { session_id: "s-empty", background_tasks: [] },
      { session_id: "s-absent" },
    ]) {
      const r = runHook(event, { TMPDIR: tmp });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), "");
    }
  });
});

test("stop-background: stop_hook_active does not disarm the guard (the task is still running)", () => {
  withTmp((tmp) => {
    const r = runHook(
      {
        session_id: "s-active",
        stop_hook_active: true,
        background_tasks: [SHELL_TASK],
      },
      { TMPDIR: tmp },
    );
    assert.equal(JSON.parse(r.stdout).decision, "block");
  });
});

test("stop-background: blocks are capped per session, then the stop is allowed and the cap is reported on stderr", () => {
  withTmp((tmp) => {
    const env = { TMPDIR: tmp, DAGRUN_STOP_BACKGROUND_MAX_BLOCKS: "2" };
    const event = { session_id: "s-cap", background_tasks: [SHELL_TASK] };
    assert.equal(JSON.parse(runHook(event, env).stdout).decision, "block");
    assert.equal(JSON.parse(runHook(event, env).stdout).decision, "block");
    const third = runHook(event, env);
    assert.equal(third.status, 0);
    assert.equal(third.stdout.trim(), "", "past the cap the stop is allowed");
    assert.match(third.stderr, /stop-background: .*cap/i);
    // another session has its own budget
    const other = runHook(
      { session_id: "s-other", background_tasks: [SHELL_TASK] },
      env,
    );
    assert.equal(JSON.parse(other.stdout).decision, "block");
  });
});

test("stop-background: input that is not JSON never blocks, and says so on stderr", () => {
  withTmp((tmp) => {
    const r = runHook("not json at all", { TMPDIR: tmp });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), "");
    assert.match(r.stderr, /stop-background: .*not valid JSON/i);
  });
});
