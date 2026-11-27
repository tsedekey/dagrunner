#!/usr/bin/env node
/**
 * dagrunner CLI entrypoint.
 *
 * Block 7: all commands except `report` and `logs` are fully wired.
 * `report` (Block 8) and `logs` remain stubs.
 *
 * Arg parsing uses Node.js built-ins only (no external arg-parser).
 */

import {
  computeHomePath,
  initHome,
  legacyHomeLeftoverWarning,
  resolveHome,
  resolveConfig,
} from "../config/xdg.js";
import {
  assertLockAvailable,
  assertNoLiveDriver,
  isPidAlive,
  releaseLock,
  readLock,
} from "../core/lock.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { appendReflection } from "./reflect-append.js";
import { generateReport } from "./report.js";
import type { BurnDoc } from "../runtime/burn.js";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { assertAuth } from "../runtime/launcher.js";
import { featureWorkflow } from "../workflow/feature-workflow.js";
import { bugfixWorkflow } from "../workflow/bugfix-workflow.js";
import {
  startRun,
  makeRunId,
  parseFrontmatter,
  validateStartOptions,
  resumeRun,
  rerunNode,
  scaffoldRun,
  listRuns,
  activeRun,
  seedWorktreeSiblings,
} from "../runtime/run-engine.js";
import { readState, writeState } from "../core/state.js";
import { cleanupAll, cleanupRun } from "../runtime/cleanup.js";
import {
  assertRunWorktreeExists,
  resolveWorktreeArg,
  validateAdoptedWorktree,
  WorktreeAdoptionError,
} from "../runtime/worktree.js";
import { defaultExec, suggestReviewers } from "../runtime/reviewers-cli.js";
import { parseReviewersConfig } from "../config/reviewers-config.js";
import {
  gateAttach,
  gateDecide,
  gateOpen,
  gateShow,
  resumeNeedsInteractiveReview,
  resumeOpensCompanion,
} from "../runtime/gate-cli.js";
import {
  selfInvocation,
  sleepSync,
  spawnDetached,
  waitUntilSettled,
  withoutFlag,
  withoutFlagAndValue,
} from "../runtime/detach.js";
import { realToolEnv, type ToolEnv } from "../runtime/tool-versions.js";
import { buildStatusJson } from "./status-json.js";
import {
  createMockExecutor,
  type ScenarioMap,
} from "../runtime/mock-executor.js";
import {
  runPreflight,
  printPreflightResult,
  printPreflightWarnings,
  getAgentContext,
  formatAgentContext,
  writeAgentContextFile,
} from "./preflight.js";
import { getVersionInfo, formatVersionBanner } from "../config/version.js";
import { openBrowser, resolveUiHome, startUiServer } from "../ui/server.js";

/** Unassigned-looking default in the 4000s, distinct from OTLP's 4317/4318 — see DECISIONS.md § agent-driven-slice3-ui. */
const DEFAULT_UI_PORT = 4740;

// ---------------------------------------------------------------------------
// Arg-parsing helpers
// ---------------------------------------------------------------------------

/** Return the value after `flag` in argv, or undefined if not present. */
function flagValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  if (i === -1) return undefined;
  return argv[i + 1];
}

/** Return true if `flag` is present in argv. */
function hasFlag(argv: string[], flag: string): boolean {
  return argv.includes(flag);
}

/**
 * Run `fn`; a WorktreeAdoptionError (a refusal the user can act on) prints its
 * message and exits 1 with no stack trace. Anything else propagates.
 */
async function orFailAdoption<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof WorktreeAdoptionError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

/** Preflight's Java check uses the real asdf, except in mock-executor mode (no real node runs, so no JDK is needed). */
function javaCheckOpts(): { toolEnv?: ToolEnv } {
  return process.env["DAGRUN_MOCK_SCENARIOS"] ? {} : { toolEnv: realToolEnv() };
}

/**
 * TEST-ONLY seam: DAGRUN_MOCK_SCENARIOS='{"fix":"gate-pause",...}' swaps the
 * SDK runner for the mock executor, so smoke tests can drive the REAL CLI (and
 * `--detach` children) without any API call. Loud on stderr; never set in real use.
 */
function mockExecutorFactoryFromEnv():
  (() => ReturnType<typeof createMockExecutor>) | undefined {
  const raw = process.env["DAGRUN_MOCK_SCENARIOS"];
  if (raw === undefined || raw === "") return undefined;
  let scenarios: ScenarioMap;
  try {
    scenarios = JSON.parse(raw) as ScenarioMap;
  } catch {
    process.stderr.write(`dagrun: DAGRUN_MOCK_SCENARIOS is not valid JSON\n`);
    process.exit(1);
  }
  process.stderr.write(
    `dagrun: *** MOCK EXECUTOR active (DAGRUN_MOCK_SCENARIOS) — no real agent runs ***\n`,
  );
  return () => createMockExecutor(scenarios);
}

/** Announce a detached driver: run id, pid, log path, and how to poll. */
function printDetached(runId: string, pid: number, logPath: string): void {
  process.stdout.write(
    `dagrun: detached — run ${runId}  pid ${pid}  log ${logPath}\n` +
      `dagrun: poll with: dagrun status ${runId} --json\n`,
  );
}

/** Gate decisions recorded in the run so far, across all nodes: a processed decision always appends one. */
function gateDecisionCount(homeDir: string, runId: string): number {
  const stateFile = join(homeDir, "runs", runId, "state.json");
  if (!existsSync(stateFile)) return 0;
  return Object.values(readState(stateFile).nodes).reduce((n, ns) => n + ns.gateHistory.length, 0);
}

/**
 * Spawn this same CLI command (minus --detach) as a detached driver logging to <runDir>/driver.log.
 * With `settle` (a command that carries a gate decision) the parent also waits, bounded and
 * read-only, until the child has recorded that decision: returning earlier leaves state.json
 * describing the pause BEFORE the decision, so a poller of `status --json` would read the old gate
 * as the new one. Returns the exit code.
 */
function detachSelf(homeDir: string, runId: string, cliArgs: string[], opts: { settle?: boolean } = {}): number {
  const logPath = join(homeDir, "runs", runId, "driver.log");
  const inv = selfInvocation(withoutFlag(cliArgs, "--detach"));
  const before = opts.settle === true ? gateDecisionCount(homeDir, runId) : 0;
  const pid = spawnDetached({ command: inv.command, args: inv.args, logPath });
  printDetached(runId, pid, logPath);
  if (opts.settle !== true) return 0;

  const outcome = waitUntilSettled({
    settled: () => gateDecisionCount(homeDir, runId) > before,
    childAlive: () => isPidAlive(pid),
    sleep: sleepSync,
    now: Date.now,
  });
  if (outcome === "timeout") {
    process.stderr.write(
      `dagrun: the detached driver has not recorded the decision after 10s — read \`dagrun gate show\` for the current gate before trusting \`status --json\`\n`,
    );
  } else if (outcome === "exited") {
    const tail = existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").slice(-8).join("\n") : "(no log)";
    process.stderr.write(`dagrun: the detached driver exited without recording the decision — last lines of ${logPath}:\n${tail}\n`);
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

function cmdInit(argv: string[]): void {
  const homeFlag = flagValue(argv, "--home");
  const homeDir = computeHomePath(homeFlag);
  initHome(homeDir);
  process.stdout.write(`dagrunner home initialized at ${homeDir}\n`);
}

async function cmdPreflight(argv: string[]): Promise<void> {
  const configFlag = flagValue(argv, "--config");
  const baseBranch = flagValue(argv, "--base-branch");
  const homeDir = resolveHome();
  const config = resolveConfig(homeDir, configFlag);

  // A leftover pre-v0.1.85 home is a warning, never a failure: the new home wins.
  const leftover = legacyHomeLeftoverWarning(homeDir);
  if (leftover !== null) process.stderr.write(`dagrun preflight: WARNING: ${leftover}\n`);

  const result = runPreflight(config, homeDir, {
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    ...javaCheckOpts(),
  });
  printPreflightResult(result);

  // Always show agent context so the user can verify what nodes will have access to.
  const dagrunnerRoot = new URL("../../", import.meta.url).pathname;
  const cacheDir = join(homedir(), ".cache", "dagrunner");
  const ctx = getAgentContext(dagrunnerRoot, config);
  const contextFile = writeAgentContextFile(
    ctx,
    config,
    dagrunnerRoot,
    cacheDir,
  );
  const versionInfo = getVersionInfo();
  process.stdout.write(
    formatAgentContext(ctx, contextFile, config, homeDir, versionInfo),
  );

  if (!result.ok) process.exit(1);
}

async function cmdStart(argv: string[]): Promise<void> {
  // argv here is everything after "start"
  const workflowName = argv[0];
  if (workflowName === undefined || workflowName.startsWith("--")) {
    process.stderr.write(
      `dagrun start: missing <workflow> argument.\n` +
        `Usage: dagrun start <workflow> --plan <file> [--worktree <path>] [--max-budget-usd <n>] [--force] [--night] [--companion-session <id> | --no-companion] [--detach]\n`,
    );
    process.exit(1);
  }

  const planFile = flagValue(argv, "--plan");
  if (planFile === undefined) {
    process.stderr.write(`dagrun start: --plan <file> is required.\n`);
    process.exit(1);
  }

  if (!existsSync(planFile)) {
    process.stderr.write(`dagrun start: plan file not found: "${planFile}"\n`);
    process.exit(1);
  }

  const force = hasFlag(argv, "--force");
  const nightMode = hasFlag(argv, "--night");
  const maxBudgetStr = flagValue(argv, "--max-budget-usd");
  const maxBudgetUsd =
    maxBudgetStr !== undefined ? parseFloat(maxBudgetStr) : undefined;
  const configFlag = flagValue(argv, "--config");
  const companionSession = flagValue(argv, "--companion-session");
  const noCompanion = hasFlag(argv, "--no-companion");

  // The run ADOPTS an existing worktree: --worktree <path>, default = the git
  // toplevel of cwd (fails loud outside a git repo). The engine never reads cwd.
  const worktreePath = await orFailAdoption(() =>
    resolveWorktreeArg(flagValue(argv, "--worktree"), process.cwd()),
  );

  // Resolve home (fails loud if missing).
  const homeDir = resolveHome();

  // Load config — fails loud if DEVHARNESS_SRC is blank.
  const config = resolveConfig(homeDir, configFlag);

  // Auth check — scoped to the configured Claude profile.
  assertAuth(config.claudeConfigDir);

  // Preflight checks — must pass before creating any worktrees.
  const preflight = runPreflight(config, homeDir, javaCheckOpts());
  if (!preflight.ok) {
    printPreflightResult(preflight);
    process.exit(1);
  }
  printPreflightWarnings(preflight);

  // Visible before any node runs, even when the user skips standalone `dagrun preflight`.
  process.stdout.write(`${formatVersionBanner(getVersionInfo())}\n`);

  // Resolve workflow by name.
  if (workflowName !== "feature" && workflowName !== "bugfix") {
    process.stderr.write(
      `dagrun start: unknown workflow "${workflowName}". Available: feature, bugfix\n`,
    );
    process.exit(1);
  }

  const workflow = workflowName === "bugfix" ? bugfixWorkflow : featureWorkflow;

  const mockFactory = mockExecutorFactoryFromEnv();
  const preClaimed = flagValue(argv, "--run-id");

  if (hasFlag(argv, "--detach")) {
    if (preClaimed !== undefined) {
      process.stderr.write(
        `dagrun start: --run-id is internal to --detach; do not pass both.\n`,
      );
      process.exit(1);
    }
    // Fail synchronously on everything the child would refuse — a detached
    // parent must never report success for a run that cannot start.
    validateStartOptions({
      workflow,
      config,
      ...(nightMode ? { nightMode: true } : {}),
      ...(companionSession !== undefined
        ? { companionSessionId: companionSession }
        : {}),
      ...(noCompanion ? { noCompanion: true } : {}),
    });
    // Same for the worktree: adoption is refused here, synchronously, not in the child.
    const { worktreePath: adoptedPath } = await orFailAdoption(() =>
      validateAdoptedWorktree({
        worktreePath,
        devharnessSrc: config.DEVHARNESS_SRC,
        baseBranch:
          parseFrontmatter(readFileSync(planFile, "utf8"))["base_branch"] ??
          "main",
        homeDir,
      }),
    );
    const runsDir = join(homeDir, "runs");
    mkdirSync(runsDir, { recursive: true });
    const runId = makeRunId(planFile, runsDir);
    if (!force) assertLockAvailable(homeDir, runId);
    // Claim the id (non-recursive: fails if it appeared meanwhile) so driver.log has a home.
    mkdirSync(join(runsDir, runId));
    // The child gets the resolved worktree explicitly — it must not depend on its own cwd.
    detachSelf(homeDir, runId, [
      "start",
      ...withoutFlagAndValue(argv, "--worktree"),
      "--worktree",
      adoptedPath,
      "--run-id",
      runId,
    ]);
    return;
  }

  await orFailAdoption(() =>
    startRun({
      workflow,
      planPath: planFile,
      homeDir,
      config,
      worktreePath,
      ...(preClaimed !== undefined ? { runId: preClaimed } : {}),
      ...(mockFactory !== undefined ? { executorFactory: mockFactory } : {}),
      ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
      ...(force ? { force: true } : {}),
      ...(nightMode ? { nightMode: true } : {}),
      ...(companionSession !== undefined
        ? { companionSessionId: companionSession }
        : {}),
      ...(noCompanion ? { noCompanion: true } : {}),
    }),
  );
}

async function cmdResume(argv: string[]): Promise<void> {
  const runId = argv[0];
  if (runId === undefined || runId.startsWith("--")) {
    process.stderr.write(
      `dagrun resume: missing <run-id> argument.\n` +
        `Usage: dagrun resume <run-id> [--approve] [--reject "<comment>"] [--detach]\n`,
    );
    process.exit(1);
  }

  const approve = hasFlag(argv, "--approve");
  const rejectComment = flagValue(argv, "--reject");
  const configFlag = flagValue(argv, "--config");
  const homeDir = resolveHome();
  const config = resolveConfig(homeDir, configFlag);
  assertAuth(config.claudeConfigDir);

  if (hasFlag(argv, "--detach")) {
    const hasDecisionFlags = approve || rejectComment !== undefined;
    if (resumeNeedsInteractiveReview({ homeDir, runId, hasDecisionFlags })) {
      process.stderr.write(
        `dagrun resume: --detach refused — run "${runId}" is at a legacy (non-companion) gate whose review needs an interactive terminal. ` +
          `Decide with --approve / --reject "<comment>" (then --detach applies), or resume without --detach.\n`,
      );
      process.exit(1);
    }
    assertNoLiveDriver(homeDir, runId);
    // The child would throw on a removed worktree into driver.log while state.json still
    // says paused — refuse here, synchronously, like `start --detach` does for adoption.
    const stateFileR = join(homeDir, "runs", runId, "state.json");
    if (existsSync(stateFileR)) {
      await orFailAdoption(() =>
        assertRunWorktreeExists(readState(stateFileR), config.DEVHARNESS_SRC),
      );
    }
    const code = detachSelf(homeDir, runId, ["resume", ...argv], {
      settle: hasFlag(argv, "--approve") || hasFlag(argv, "--reject"),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  // Bare `resume` on a companion-gate run re-enters the originating conversation.
  if (!approve && rejectComment === undefined) {
    const handled = resumeOpensCompanion({
      homeDir,
      config,
      runId,
      interactive:
        process.stdin.isTTY === true && process.stdout.isTTY === true,
    });
    if (handled !== null) {
      if (handled !== 0) process.exit(handled);
      return;
    }
  }

  const mockFactoryR = mockExecutorFactoryFromEnv();
  await orFailAdoption(() =>
    resumeRun({
      runId,
      homeDir,
      config,
      ...(mockFactoryR !== undefined ? { executorFactory: mockFactoryR } : {}),
      ...(approve ? { approve: true } : {}),
      ...(rejectComment !== undefined ? { rejectComment } : {}),
    }),
  );
}

async function cmdGate(argv: string[]): Promise<void> {
  const sub = argv[0];
  const runId = argv[1];
  if (
    (sub !== "show" &&
      sub !== "decide" &&
      sub !== "attach" &&
      sub !== "open") ||
    runId === undefined ||
    runId.startsWith("--")
  ) {
    process.stderr.write(
      `Usage:\n` +
        `  dagrun gate show <run-id>\n` +
        `  dagrun gate open <run-id> [--cwd <dir>]      (resume the originating companion conversation, told a gate is waiting)\n` +
        `  dagrun gate decide <run-id> --gate <node> --revision <rev> --action approve|amend|hold\n` +
        `      [--target <node>] [--comment "<text>"] [--session <id>] [--confirm <decision-id> [--detach]]\n` +
        `  dagrun gate attach <run-id> --session <id> [--reconstructed] [--replace] [--reseed]\n`,
    );
    process.exit(1);
  }
  const homeDir = resolveHome();
  const config = resolveConfig(homeDir, flagValue(argv, "--config"));
  let code = 0;
  if (sub === "show") {
    code = gateShow({ homeDir, config, runId });
  } else if (sub === "open") {
    const cwdFlag = flagValue(argv, "--cwd");
    code = gateOpen({
      homeDir,
      config,
      runId,
      ...(cwdFlag !== undefined ? { cwd: cwdFlag } : {}),
    });
  } else if (sub === "attach") {
    const session = flagValue(argv, "--session");
    if (session === undefined) {
      process.stderr.write(`dagrun gate attach: --session <id> is required\n`);
      process.exit(1);
    }
    code = await orFailAdoption(() =>
      gateAttach({
        homeDir,
        config,
        runId,
        session,
        reconstructed: hasFlag(argv, "--reconstructed"),
        replace: hasFlag(argv, "--replace"),
        reseed: hasFlag(argv, "--reseed"),
      }),
    );
  } else {
    const gate = flagValue(argv, "--gate");
    const revision = flagValue(argv, "--revision");
    const action = flagValue(argv, "--action");
    if (gate === undefined || revision === undefined || action === undefined) {
      process.stderr.write(
        `dagrun gate decide: --gate, --revision and --action are all required\n`,
      );
      process.exit(1);
    }
    const target = flagValue(argv, "--target");
    const comment = flagValue(argv, "--comment");
    // Default to the caller's own Claude session so any OTHER Claude session (a dev
    // agent, a node) cannot confirm a decision by omitting --session. A bare
    // terminal has no such env var and stays allowed.
    const session =
      flagValue(argv, "--session") ?? process.env["CLAUDE_CODE_SESSION_ID"];
    const confirm = flagValue(argv, "--confirm");
    if (confirm !== undefined) assertAuth(config.claudeConfigDir);
    const detach = hasFlag(argv, "--detach");
    if (detach && confirm === undefined) {
      process.stderr.write(
        `dagrun gate decide: --detach only applies with --confirm <id> (a proposal changes nothing and returns at once)\n`,
      );
      process.exit(1);
    }
    const mockFactoryG = mockExecutorFactoryFromEnv();
    code = await orFailAdoption(() => gateDecide({
      ...(mockFactoryG !== undefined ? { executorFactory: mockFactoryG } : {}),
      ...(detach
        ? {
            detach: () => {
              assertNoLiveDriver(homeDir, runId);
              return detachSelf(homeDir, runId, ["gate", ...argv], { settle: true });
            },
          }
        : {}),
      homeDir,
      config,
      runId,
      gate,
      revision,
      action,
      ...(target !== undefined ? { target } : {}),
      ...(comment !== undefined ? { comment } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(confirm !== undefined ? { confirm } : {}),
    }));
  }
  if (code !== 0) process.exit(code);
}

/**
 * `dagrun reviewers (<run-id> | --run-dir <abs path>)` — REPORT-ONLY reviewer
 * suggestion for a run's PR (see runtime/reviewers-cli.ts). The pr node passes
 * the literal runDir from its run-environment block, so no DAGRUNNER_HOME is
 * needed: the home is `<runDir>/../..`. Exits 1 on any lookup failure.
 */
function cmdReviewers(argv: string[]): void {
  const runDirFlag = flagValue(argv, "--run-dir");
  const positional = argv.find((a) => !a.startsWith("--") && a !== runDirFlag);
  if (runDirFlag === undefined && positional === undefined) {
    process.stderr.write(
      "Usage: dagrun reviewers <run-id> | dagrun reviewers --run-dir <abs-run-dir>   (suggest an Expert + a Stretch reviewer; report-only)\n",
    );
    process.exit(1);
  }
  const homeDir = runDirFlag !== undefined ? dirname(dirname(resolve(runDirFlag))) : resolveHome();
  const runDir = runDirFlag !== undefined ? resolve(runDirFlag) : join(homeDir, "runs", positional ?? "");
  if (!existsSync(join(runDir, "state.json"))) {
    process.stderr.write(`dagrun reviewers: no run state at "${runDir}"\n`);
    process.exit(1);
  }
  const config = resolveConfig(homeDir);
  const r = suggestReviewers({
    runDir,
    config: config.reviewers ?? parseReviewersConfig(undefined),
    exec: defaultExec(),
  });
  (r.exitCode === 0 ? process.stdout : process.stderr).write(r.md);
  process.stdout.write(`dagrun reviewers: wrote ${join(runDir, "pr", "reviewers.json")} and reviewers.md\n`);
  if (r.exitCode !== 0) process.exit(r.exitCode);
}

function cmdStatus(argv: string[]): void {
  const homeDir = resolveHome();
  const json = hasFlag(argv, "--json");

  // Determine which run to show.
  let runId = argv[0];
  if (runId === undefined || runId.startsWith("--")) {
    // No run-id given: use most recent.
    const runs = listRuns(homeDir);
    runId = runs[0]?.runId;
    if (runId === undefined) {
      if (json) {
        process.stderr.write("dagrun: no runs found\n");
        process.exit(1);
      }
      process.stdout.write("dagrun: no runs found\n");
      return;
    }
  }

  if (json) {
    try {
      process.stdout.write(
        JSON.stringify(buildStatusJson(homeDir, runId), null, 2) + "\n",
      );
    } catch (e) {
      process.stderr.write(
        `dagrun: ${e instanceof Error ? e.message : String(e)}\n`,
      );
      process.exit(1);
    }
    return;
  }

  const stateFile = join(homeDir, "runs", runId, "state.json");
  if (!existsSync(stateFile)) {
    process.stderr.write(`dagrun: run "${runId}" not found at ${stateFile}\n`);
    process.exit(1);
  }

  const state = readState(stateFile);

  process.stdout.write(
    `Run:        ${state.runId}\n` +
      `Workflow:   ${state.workflow}\n` +
      `Status:     ${state.status}\n` +
      `Created:    ${state.createdAt}\n` +
      `Updated:    ${state.updatedAt}\n` +
      `Worktree:   ${state.worktreePath}\n` +
      `Branch:     ${state.branch}\n` +
      `\nNodes:\n`,
  );

  let totalCost = 0;
  for (const [nodeId, ns] of Object.entries(state.nodes)) {
    totalCost += ns.cost;
    const artifactLink =
      ns.artifacts.length > 0 ? `  artifact=file://${ns.artifacts[0]}` : "";
    process.stdout.write(
      `  ${nodeId.padEnd(20)} status=${ns.status.padEnd(14)} ` +
        `cost=$${ns.cost.toFixed(4)}  iter=${ns.iteration}` +
        `${artifactLink}\n`,
    );
  }

  process.stdout.write(`\nTotal cost: $${totalCost.toFixed(4)}\n`);

  const gateNode = Object.entries(state.nodes).find(
    ([, ns]) => ns.status === "awaiting-gate",
  );
  if (gateNode !== undefined) {
    process.stdout.write(
      `\nAwaiting gate: ${gateNode[0]} (iteration ${gateNode[1].iteration})\n` +
        `  Resume with: dagrun resume ${state.runId}\n`,
    );
  }
}

function cmdList(): void {
  const homeDir = resolveHome();
  const runs = listRuns(homeDir);

  if (runs.length === 0) {
    process.stdout.write("dagrun: no runs found\n");
    return;
  }

  // Header
  process.stdout.write(
    `${"RUN ID".padEnd(36)}  ${"STATUS".padEnd(10)}  UPDATED\n`,
  );
  process.stdout.write(
    `${"-".repeat(36)}  ${"-".repeat(10)}  ${"-".repeat(24)}\n`,
  );

  for (const run of runs) {
    process.stdout.write(
      `${run.runId.padEnd(36)}  ${run.status.padEnd(10)}  ${run.updatedAt}\n`,
    );
  }
}

async function cmdRerun(argv: string[]): Promise<void> {
  const runId = argv[0];
  const nodeId = argv[1];
  if (
    runId === undefined ||
    runId.startsWith("--") ||
    nodeId === undefined ||
    nodeId.startsWith("--")
  ) {
    process.stderr.write(
      "dagrun rerun: usage: dagrun rerun <run-id> <node-id>\n",
    );
    process.exit(1);
  }
  const homeDir = resolveHome();
  const config = resolveConfig(homeDir);
  assertAuth(config.claudeConfigDir);
  await orFailAdoption(() => rerunNode({ runId, nodeId, homeDir, config }));
}

function cmdAbort(argv: string[]): void {
  const runId = argv[0];
  if (runId === undefined || runId.startsWith("--")) {
    process.stderr.write(`dagrun abort: missing <run-id> argument.\n`);
    process.exit(1);
  }

  const homeDir = resolveHome();
  const stateFile = join(homeDir, "runs", runId, "state.json");

  if (!existsSync(stateFile)) {
    // Run dir was manually deleted — if the lock still names this run, release it.
    const lock = readLock(homeDir);
    if (lock !== null && lock.runId === runId) {
      releaseLock(homeDir);
      process.stdout.write(
        `dagrun: run directory for "${runId}" not found — released stale lock.\n`,
      );
      return;
    }
    process.stderr.write(`dagrun: run "${runId}" not found at ${stateFile}\n`);
    process.exit(1);
  }

  const state = readState(stateFile);
  writeState(stateFile, {
    ...state,
    status: "aborted",
    updatedAt: new Date().toISOString(),
  });
  releaseLock(homeDir);
  process.stdout.write(`dagrun: aborted ${runId}\n`);
}

function cmdCleanup(argv: string[]): void {
  const configFlag = flagValue(argv, "--config");
  const homeDir = resolveHome();
  const config = resolveConfig(homeDir, configFlag);

  if (hasFlag(argv, "--all")) {
    cleanupAll({ homeDir, devharnessSrc: config.DEVHARNESS_SRC });
    return;
  }

  const runId = argv[0];
  if (runId === undefined || runId.startsWith("--")) {
    process.stderr.write(
      `dagrun cleanup: missing <run-id> argument.\n` +
        `Usage: dagrun cleanup <run-id>\n` +
        `       dagrun cleanup --all\n`,
    );
    process.exit(1);
  }

  const stateFile = join(homeDir, "runs", runId, "state.json");

  if (!existsSync(stateFile)) {
    process.stderr.write(`dagrun: run "${runId}" not found at ${stateFile}\n`);
    process.exit(1);
  }

  // Adopted run: release only (the worktree is not ours). Legacy: remove it.
  cleanupRun({ homeDir, devharnessSrc: config.DEVHARNESS_SRC, runId });
}

function cmdClear(argv: string[]): void {
  const homeDir = resolveHome();
  const runsDir = join(homeDir, "runs");

  if (hasFlag(argv, "--all")) {
    const yes = hasFlag(argv, "--yes");
    const runDirs = existsSync(runsDir) ? readdirSync(runsDir) : [];
    if (runDirs.length === 0) {
      process.stdout.write("dagrun: no runs to clear\n");
      return;
    }
    if (!yes) {
      process.stderr.write(
        `dagrun clear --all: will delete ${runDirs.length} run(s):\n` +
          runDirs.map((d) => `  ${d}`).join("\n") +
          `\nAdd --yes to confirm.\n`,
      );
      process.exit(1);
    }
    for (const d of runDirs) {
      rmSync(join(runsDir, d), { recursive: true, force: true });
      process.stdout.write(`dagrun: cleared ${d}\n`);
    }
    releaseLock(homeDir);
    process.stdout.write(`dagrun: all runs cleared\n`);
    return;
  }

  const runId = argv[0];
  if (runId === undefined || runId.startsWith("--")) {
    process.stderr.write(
      `dagrun clear: missing <run-id> argument.\n` +
        `Usage: dagrun clear <run-id>\n` +
        `       dagrun clear --all [--yes]\n`,
    );
    process.exit(1);
  }

  const runDir = join(runsDir, runId);
  if (!existsSync(runDir)) {
    process.stderr.write(`dagrun: run "${runId}" not found at ${runDir}\n`);
    process.exit(1);
  }

  rmSync(runDir, { recursive: true, force: true });

  // Release lock if this run held it.
  const lock = readLock(homeDir);
  if (lock !== null && lock.runId === runId) {
    releaseLock(homeDir);
  }

  process.stdout.write(`dagrun: cleared run ${runId}\n`);
}

function cmdReflect(argv: string[]): void {
  const source = flagValue(argv, "--source");
  const body = flagValue(argv, "--body");
  const runId = flagValue(argv, "--run-id");

  if (source === undefined || body === undefined) {
    process.stderr.write(
      `dagrun reflect: --source and --body are required.\n` +
        `Usage: dagrun reflect --source <node> --body "<text>" [--run-id <id>]\n`,
    );
    // Exit 0 — capture is best-effort; caller must not fail because of this.
    return;
  }

  const homeDir = resolveHome();
  appendReflection(homeDir, {
    source,
    body,
    ...(runId !== undefined ? { run_id: runId } : {}),
  });
}

function cmdReport(argv: string[]): void {
  const runId = argv[0];
  if (runId === undefined) {
    process.stderr.write(`dagrun: report requires <run-id>\n`);
    process.exit(1);
  }
  const homeDir = resolveHome();
  const runDir = join(homeDir, "runs", runId);
  const stateFile = join(runDir, "state.json");
  if (!existsSync(stateFile)) {
    process.stderr.write(`dagrun: run "${runId}" not found\n`);
    process.exit(1);
  }
  const state = readState(stateFile);
  const frictionFile = join(runDir, "friction.jsonl");
  const frictionLines = existsSync(frictionFile)
    ? readFileSync(frictionFile, "utf8").trim().split("\n").filter(Boolean)
    : [];
  // burn.json is instrumentation-only (never in `produces`, see
  // DECISIONS.md § burn-monitor-d1-capture) — a node may have no burn.json
  // (never ran, or predates this feature) or an unparseable one. Both
  // degrade to "no burn data" for that node; the report must never throw.
  const burnByNode: Record<string, BurnDoc | undefined> = {};
  for (const nodeId of Object.keys(state.nodes)) {
    const burnFile = join(runDir, nodeId, "burn.json");
    if (!existsSync(burnFile)) continue;
    try {
      burnByNode[nodeId] = JSON.parse(
        readFileSync(burnFile, "utf8"),
      ) as BurnDoc;
    } catch {
      // Malformed burn.json — treat as absent, never crash the report.
    }
  }
  const html = generateReport(state, frictionLines, burnByNode);
  const outPath = join(runDir, "report.html");
  writeFileSync(outPath, html, "utf8");
  process.stdout.write(`dagrun: report written to ${outPath}\n`);
}

function cmdLogs(argv: string[]): void {
  const runId = argv[0];
  const node = argv[1];
  if (runId === undefined || node === undefined) {
    process.stderr.write(`dagrun logs: usage: dagrun logs <run-id> <node>\n`);
    process.exit(1);
  }
  // Fallback: dump the artifacts dir for the node.
  const homeDir = resolveHome();
  const artifactsDir = join(homeDir, "runs", runId, node);
  if (!existsSync(artifactsDir)) {
    process.stdout.write(
      `dagrun: no artifacts found for node "${node}" in run "${runId}"\n`,
    );
    return;
  }
  const files = readdirSync(artifactsDir);
  for (const f of files) {
    process.stdout.write(
      `--- ${f} ---\n${readFileSync(join(artifactsDir, f), "utf8")}\n`,
    );
  }
}

// ---------------------------------------------------------------------------
// Diagnostic dump — called by the SIGINT handler
// ---------------------------------------------------------------------------

function writeDiagnostic(runDir: string): void {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const reportPath = join(runDir, `diagnostic-${ts}.md`);

  const stateFile = join(runDir, "state.json");
  if (!existsSync(stateFile)) {
    process.stderr.write(
      "dagrun: no state.json found — cannot write diagnostic\n",
    );
    return;
  }

  const state = readState(stateFile);

  const activeNodes = Object.entries(state.nodes).filter(
    ([, ns]) => ns.status === "running" || ns.status === "pending",
  );

  const lines: string[] = [
    `# dagrun Diagnostic Report`,
    ``,
    `**Run:** ${state.runId}`,
    `**Interrupted:** ${new Date().toISOString()}`,
    ``,
    `## Active Nodes at Interrupt`,
  ];

  if (activeNodes.length === 0) {
    lines.push("(none running)");
  } else {
    for (const [id, ns] of activeNodes) {
      lines.push(`- **${id}** (${ns.status})`);
      if (ns.error !== undefined) lines.push(`  error: ${ns.error}`);
    }
  }

  lines.push(
    ``,
    `## Run State`,
    ``,
    "```json",
    JSON.stringify(state, null, 2),
    "```",
  );

  lines.push(``, `## Artifact Files`);

  const logPaths: string[] = [];

  for (const nodeId of Object.keys(state.nodes)) {
    const artifactsDir = join(runDir, nodeId);
    if (!existsSync(artifactsDir)) continue;
    lines.push(``, `### ${nodeId}/`);
    try {
      const files = readdirSync(artifactsDir);
      for (const f of files) {
        const fp = join(artifactsDir, f);
        try {
          const st = statSync(fp);
          lines.push(`- ${f} (${st.size} bytes)`);
          if (f.endsWith(".log") || f === "transcript.log") logPaths.push(fp);
        } catch {
          lines.push(`- ${f}`);
        }
      }
    } catch {
      lines.push("(unreadable)");
    }
  }

  if (logPaths.length > 0) {
    lines.push(``, `## Log Tails (last 100 lines each)`);
    for (const logPath of logPaths) {
      const rel = logPath.slice(runDir.length + 1);
      lines.push(``, `### ${rel}`, "```");
      try {
        const tail = readFileSync(logPath, "utf8")
          .split("\n")
          .slice(-100)
          .join("\n");
        lines.push(tail);
      } catch {
        lines.push("(unreadable)");
      }
      lines.push("```");
    }
  }

  lines.push(``, `---`, `*Report: ${reportPath}*`);

  writeFileSync(reportPath, lines.join("\n"), "utf8");
  process.stderr.write(`\ndagrun: diagnostic → ${reportPath}\n`);
}

function cmdSeed(argv: string[]): void {
  const repoPath = argv[0];
  if (repoPath === undefined || repoPath.startsWith("--")) {
    process.stderr.write(
      `dagrun seed: missing <repo-path> argument.\n` +
        `Usage: dagrun seed <repo-path>\n`,
    );
    process.exit(1);
  }

  if (!existsSync(repoPath)) {
    process.stderr.write(`dagrun seed: repo path not found: "${repoPath}"\n`);
    process.exit(1);
  }

  const dagrunnerRoot = new URL("../../", import.meta.url).pathname;
  const destClaude = join(repoPath, ".claude");
  seedWorktreeSiblings(dagrunnerRoot, destClaude);
  process.stdout.write(`dagrun: seeded sibling commands into ${destClaude}\n`);
}

async function cmdScaffold(argv: string[]): Promise<void> {
  const nodeId = argv[0];
  const mocksDir = flagValue(argv, "--mocks");
  if (hasFlag(argv, "--branch")) {
    process.stderr.write(
      "dagrun scaffold: --branch was removed — scaffold no longer creates a branch or worktree. " +
        "Check the branch out in a worktree (`wm add <branch>` / `git worktree add`) and run from there, " +
        "or pass --worktree <path>.\n",
    );
    process.exit(1);
  }
  if (!nodeId || nodeId.startsWith("--")) {
    process.stderr.write(
      "Usage: dagrun scaffold <node-id> [--worktree <path>] [--mocks <dir>]\n",
    );
    process.exit(1);
  }
  const worktreePath = await orFailAdoption(() =>
    resolveWorktreeArg(flagValue(argv, "--worktree"), process.cwd()),
  );
  const homeDir = resolveHome();
  const config = resolveConfig(homeDir);
  await orFailAdoption(() =>
    scaffoldRun({
      nodeId,
      homeDir,
      config,
      worktreePath,
      ...(mocksDir !== undefined ? { mocksDir } : {}),
    }),
  );
}

async function cmdUi(argv: string[]): Promise<void> {
  const homeFlag = flagValue(argv, "--home");
  const portFlag = flagValue(argv, "--port");
  let port = DEFAULT_UI_PORT;
  if (portFlag !== undefined) {
    const parsed = Number(portFlag);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      process.stderr.write(
        `dagrun ui: --port must be an integer 0-65535 (got "${portFlag}")\n`,
      );
      process.exit(1);
    }
    port = parsed;
  }

  let homeDir: string;
  try {
    homeDir = resolveUiHome(homeFlag);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }

  let handle: Awaited<ReturnType<typeof startUiServer>>;
  try {
    handle = await startUiServer({ homeDir, port });
  } catch (e) {
    // Loud, with the exact retry command — never silently pick another port.
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }

  process.stdout.write(
    `dagrun ui: serving ${handle.url} (home: ${homeDir})\n` +
      `dagrun ui: read-only — Ctrl+C to stop\n`,
  );
  if (hasFlag(argv, "--open")) openBrowser(handle.url);

  // Runs until killed (Ctrl+C / SIGINT) — the SIGINT handler in main() exits the process directly.
  await new Promise<void>(() => {});
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function printHelp(): void {
  process.stdout.write(
    [
      "dagrun — DAG runner for Claude Code agent pipelines",
      "",
      "Commands:",
      "  dagrun init [--home <path>]",
      "  dagrun preflight [--base-branch <branch>] [--config <file>]",
      "  dagrun start <workflow> --plan <file> [--worktree <path>] [--max-budget-usd <n>] [--force] [--night] [--companion-session <id> | --no-companion] [--detach]   (adopts an existing worktree; default = git toplevel of cwd)",
      '  dagrun resume <run-id> [--approve] [--reject "<comment>"] [--detach]   (continue a run; --approve/--reject = direct-decision flags, same engine as gate decide)',
      "  dagrun gate show <run-id>                                    (companion flow: show, then propose-and-confirm decide)",
      "  dagrun gate open <run-id>                                    (resume the originating companion, with a gate prompt)",
      "  dagrun gate decide <run-id> --gate <node> --revision <rev> --action approve|amend|hold [--target <node>] [--comment <text>] [--confirm <id> [--detach]]",
      "  dagrun gate attach <run-id> --session <id> [--reconstructed] [--replace] [--reseed]",
      "  dagrun reviewers <run-id> | --run-dir <abs-run-dir>          (suggest an Expert + a Stretch reviewer for the PR; report-only, never posts)",
      "  dagrun status [<run-id>] [--json]                            (--json: read-only machine-readable status; poll this after --detach)",
      `  dagrun ui [--port <n>] [--open] [--home <dir>]               (read-only timeline viewer, loopback-only; default port ${DEFAULT_UI_PORT})`,
      "  dagrun list",
      "  dagrun abort <run-id>",
      "  dagrun cleanup <run-id>                                      (adopted run: releases only, the worktree is yours to remove; legacy run: removes its worktree)",
      "  dagrun cleanup --all",
      "  dagrun clear <run-id>",
      "  dagrun clear --all [--yes]",
      "  dagrun report <run-id>",
      "  dagrun logs <run-id> <node>",
      "  dagrun rerun <run-id> <node-id>",
      "  dagrun scaffold <node-id> [--worktree <path>] [--mocks <dir>]",
      "  dagrun seed <repo-path>",
      '  dagrun reflect --source <node> --body "<text>" [--run-id <id>]',
      "",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------
// Main dispatcher
// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  // SIGINT handler: write diagnostic before exiting so the user has a record
  // of what the active node was doing and why it may have failed.
  process.on("SIGINT", () => {
    if (activeRun.runDir !== undefined) {
      writeDiagnostic(activeRun.runDir);
    }
    if (activeRun.homeDir !== undefined) {
      try {
        releaseLock(activeRun.homeDir);
      } catch {
        // Ignore — lock may already be gone.
      }
    }
    process.exit(130);
  });

  const command = argv[0];
  const rest = argv.slice(1);

  if (command === undefined || command === "--help" || command === "-h") {
    printHelp();
    return 0;
  }

  switch (command) {
    case "init":
      cmdInit(rest);
      return 0;

    case "preflight":
      await cmdPreflight(rest);
      return 0;

    case "start":
      await cmdStart(rest);
      return 0;

    case "resume":
      await cmdResume(rest);
      return 0;

    case "gate":
      await cmdGate(rest);
      return 0;

    case "reviewers":
      cmdReviewers(rest);
      return 0;

    case "status":
      cmdStatus(rest);
      return 0;

    case "ui":
      await cmdUi(rest);
      return 0;

    case "list":
      cmdList();
      return 0;

    case "abort":
      cmdAbort(rest);
      return 0;

    case "cleanup":
      cmdCleanup(rest);
      return 0;

    case "clear":
      cmdClear(rest);
      return 0;

    case "rerun":
      await cmdRerun(rest);
      return 0;

    case "scaffold":
      await cmdScaffold(rest);
      return 0;

    case "seed":
      cmdSeed(rest);
      return 0;

    case "report":
      cmdReport(rest);
      return 0;

    case "logs":
      cmdLogs(rest);
      return 0;

    case "reflect":
      cmdReflect(rest);
      return 0;

    default:
      process.stderr.write(
        `dagrun: unknown command "${command}". Run dagrun --help for usage.\n`,
      );
      return 1;
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code));
