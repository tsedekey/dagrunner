/**
 * detach.ts — `--detach`: re-run the SAME dagrun command (minus --detach) as a
 * detached child whose stdout/stderr go to <runDir>/driver.log, so a caller (an
 * agent) can return immediately and poll `dagrun status <run> --json`.
 *
 * The parent must never take the run lock or mutate the run; the child is a
 * normal driver and acquires the lock itself.
 */

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

/** argv with every occurrence of `flag` removed. */
export function withoutFlag(argv: string[], flag: string): string[] {
  return argv.filter((a) => a !== flag);
}

/** argv with every occurrence of `flag` AND the value token right after it removed. */
export function withoutFlagAndValue(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) {
      i++; // skip the value too
      continue;
    }
    out.push(argv[i] as string);
  }
  return out;
}

/** The exact command line that re-invokes this dagrun CLI with `cliArgs` (execArgv keeps `--import tsx` working). */
export function selfInvocation(cliArgs: string[]): { command: string; args: string[] } {
  const script = process.argv[1];
  if (script === undefined) throw new Error("dagrun --detach: cannot determine the CLI entrypoint (process.argv[1])");
  return { command: process.execPath, args: [...process.execArgv, script, ...cliArgs] };
}

/**
 * Spawn `command args…` detached with stdio appended to `logPath`, unref it, and
 * return its pid. Throws (loud) if the process could not be spawned.
 */
export function spawnDetached(opts: {
  command: string;
  args: string[];
  logPath: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}): number {
  mkdirSync(dirname(opts.logPath), { recursive: true });
  const fd = openSync(opts.logPath, "a");
  try {
    const child = spawn(opts.command, opts.args, {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: opts.env ?? process.env,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    });
    // Attach first: a failed spawn emits "error" asynchronously and must not crash the parent.
    child.on("error", () => {});
    if (child.pid === undefined) throw new Error(`dagrun --detach: failed to spawn ${opts.command}`);
    child.unref();
    return child.pid;
  } finally {
    closeSync(fd);
  }
}

export type Settled = "settled" | "exited" | "timeout";

/**
 * Block (bounded) until `settled()` holds — the detached driver has recorded what it was started
 * for — or the child exits, so a caller never returns while the run's state still describes the
 * moment BEFORE the decision (a poller would read the old pause as the new one). Read-only: it
 * only polls; the parent never takes the lock or mutates the run.
 */
export function waitUntilSettled(opts: {
  settled: () => boolean;
  childAlive: () => boolean;
  sleep: (ms: number) => void;
  now: () => number;
  pollMs?: number;
  timeoutMs?: number;
}): Settled {
  const pollMs = opts.pollMs ?? 50;
  const deadline = opts.now() + (opts.timeoutMs ?? 10_000);
  for (;;) {
    if (opts.settled()) return "settled";
    if (!opts.childAlive()) return opts.settled() ? "settled" : "exited";
    if (opts.now() >= deadline) return "timeout";
    opts.sleep(pollMs);
  }
}

/** Synchronous sleep (the detaching parent has nothing else to do). */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
