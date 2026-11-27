import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { spawnDetached, withoutFlag, withoutFlagAndValue, selfInvocation, waitUntilSettled } from "./detach.js";
import { isPidAlive } from "../core/lock.js";

test("withoutFlag removes only the flag", () => {
  assert.deepEqual(withoutFlag(["a", "--detach", "--x", "y"], "--detach"), ["a", "--x", "y"]);
});

test("withoutFlagAndValue removes the flag and its value, nothing else", () => {
  assert.deepEqual(
    withoutFlagAndValue(["start", "feature", "--worktree", "/a/b", "--plan", "p.md"], "--worktree"),
    ["start", "feature", "--plan", "p.md"],
  );
  assert.deepEqual(withoutFlagAndValue(["a", "b"], "--worktree"), ["a", "b"]);
});

test("selfInvocation carries execArgv and the entry script", () => {
  const s = selfInvocation(["status", "--json"]);
  assert.equal(s.command, process.execPath);
  assert.deepEqual(s.args.slice(-2), ["status", "--json"]);
});

test("spawnDetached returns at once with a live pid; child output lands in the log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dr-det-"));
  const log = join(dir, "sub", "driver.log");
  const t0 = Date.now();
  const pid = spawnDetached({
    command: process.execPath,
    args: ["-e", "console.log('child-out'); console.error('child-err'); setTimeout(()=>{}, 1500)"],
    logPath: log,
  });
  assert.ok(Date.now() - t0 < 1000, "must not wait for the child");
  assert.ok(pid > 0 && pid !== process.pid);
  assert.equal(isPidAlive(pid), true);
  for (let i = 0; i < 50 && !(existsSync(log) && /child-err/.test(readFileSync(log, "utf8"))); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const text = readFileSync(log, "utf8");
  assert.match(text, /child-out/);
  assert.match(text, /child-err/);
});

test("spawnDetached fails loud for a non-spawnable command", () => {
  const dir = mkdtempSync(join(tmpdir(), "dr-det-"));
  assert.throws(() => spawnDetached({ command: "/definitely/not/a/binary", args: [], logPath: join(dir, "l") }), /failed to spawn/);
});

/** Virtual clock: `sleep` advances time, so the timeout logic runs without real waiting. */
function clock() {
  let now = 0;
  return { now: () => now, sleep: (ms: number) => { now += ms; } };
}

test("waitUntilSettled: returns settled as soon as the predicate holds, sleeping only until then", () => {
  const c = clock();
  const r = waitUntilSettled({ settled: () => c.now() >= 150, childAlive: () => true, sleep: c.sleep, now: c.now, pollMs: 50, timeoutMs: 10_000 });
  assert.equal(r, "settled");
  assert.equal(c.now(), 150);
});

test("waitUntilSettled: a child that exited without settling is reported (the caller decides what that means)", () => {
  const c = clock();
  assert.equal(waitUntilSettled({ settled: () => false, childAlive: () => c.now() < 100, sleep: c.sleep, now: c.now, pollMs: 50, timeoutMs: 10_000 }), "exited");
});

test("waitUntilSettled: a child that settled and exited in the same instant is settled, not exited", () => {
  const c = clock();
  assert.equal(waitUntilSettled({ settled: () => c.now() >= 100, childAlive: () => c.now() < 100, sleep: c.sleep, now: c.now, pollMs: 50, timeoutMs: 10_000 }), "settled");
});

test("waitUntilSettled: gives up after the timeout while the child is still alive", () => {
  const c = clock();
  assert.equal(waitUntilSettled({ settled: () => false, childAlive: () => true, sleep: c.sleep, now: c.now, pollMs: 50, timeoutMs: 1000 }), "timeout");
  assert.ok(c.now() >= 1000);
});
