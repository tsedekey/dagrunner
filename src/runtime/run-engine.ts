/**
 * run-engine.ts — high-level run orchestrator.
 *
 * startRun:  create run dir, lock, ADOPT an existing worktree, run DAG, checkpoint or finish.
 * resumeRun: reconcile stale state, handle gate decision, re-run DAG.
 *
 * Lock discipline (logged in DECISIONS.md block7):
 *   - A paused run releases the lock on checkpoint-and-exit so another
 *     dagrun start can be issued while waiting for review. Resume re-acquires.
 *   - A running run holds the lock for the full DAG execution.
 */

import { execSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  rmSync,
  renameSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  unlinkSync,
  symlinkSync,
  lstatSync,
} from "node:fs";

// Mutable ref so the SIGINT handler in cli.ts can find the active run dir and
// release the lock cleanly. Mutated (not reassigned) so the export stays stable.
export const activeRun: { runDir?: string; homeDir?: string } = {};
import { join, basename, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import type { Workflow } from "../core/types.js";
import { MODEL_IDS, pinnedModelOf } from "../core/models.js";
import type { DagrunnerConfig } from "../config/xdg.js";
import { accrueSessionCost, readState, writeState } from "../core/state.js";
import { appendEvent } from "../core/events.js";
import {
  ancestorsOf,
  findSessionConfigDir,
  planAmend,
  validateGateRequest,
  type GateRequest,
} from "../core/gate.js";
import {
  awaitingGateId,
  describeGatePause,
  emitGateBrief,
  sessionConfigDirs,
} from "./gate-files.js";
import type {
  RunState,
  NodeState,
  NodeStatus,
  GateHistoryEntry,
} from "../core/state.js";
import type { ExecutionCtx, NodeExecutor } from "./mock-executor.js";
import {
  assertRunWorktreeExists,
  validateAdoptedWorktree,
  type AdoptedWorktree,
} from "./worktree.js";

type ExecutorFactory = (
  config: DagrunnerConfig,
  runId: string,
  runDir: string,
  worktreePath: string,
  storeDir: string,
) => NodeExecutor;

/**
 * Parse the content of a `gate-decision.md` file written by the /gate-conclude
 * slash command inside an interactive Claude Code dialogue session.
 *
 * Expected format:
 *   decision: approve
 * or:
 *   decision: reject
 *
 *   <multi-paragraph feedback body>
 *
 * Returns null when the content is missing, the decision: line is absent,
 * or the decision value is not "approve" or "reject".
 * Dagrunner treats null the same as an absent file (no decision recorded).
 *
 * Exported for unit testing. Pure function — no I/O.
 */
export function parseGateDecision(
  content: string,
): { decision: "approve" | "reject"; body: string } | null {
  if (!content || content.trim() === "") return null;

  const lines = content.split("\n");
  // First non-empty line must be the decision: line.
  const firstNonEmpty = lines.find((l) => l.trim() !== "");
  if (firstNonEmpty === undefined) return null;

  const match = /^decision:\s*(.+?)\s*$/i.exec(firstNonEmpty);
  if (match === null || match[1] === undefined) return null;

  const value = match[1].toLowerCase();
  if (value !== "approve" && value !== "reject") return null;

  // Body = everything after the decision: line, with the leading blank line stripped.
  // For approve, body is always empty (no feedback needed).
  let body = "";
  if (value === "reject") {
    // Skip the decision: line and any immediately following blank line.
    const restLines = lines.slice(lines.indexOf(firstNonEmpty) + 1);
    // Drop leading blank lines.
    let start = 0;
    while (start < restLines.length && (restLines[start] ?? "").trim() === "")
      start++;
    body = restLines.slice(start).join("\n").trimEnd();
  }

  return { decision: value, body };
}

/** Node IDs that night-mode may auto-approve: the fix gate (the first gate of a run) and the pre-PR gate ("pr"), on both feature and bugfix — see DECISIONS.md § plan-is-the-guide and § feature-companion-gates-parity. */
const AGENT_DECIDABLE_GATES = new Set(["fix", "pr"]);

/**
 * True when night-mode may auto-decide the gate for nodeId.
 * fix (the first gate) and pr (the pre-PR gate) are agent-decidable;
 * all others — including a leftover id from a removed node — are human-only.
 * Exported for unit testing.
 */
export function agentDecidable(nodeId: string): boolean {
  return AGENT_DECIDABLE_GATES.has(nodeId);
}

/**
 * True if the artifact content contains a "Concerns / plan challenges" heading.
 * Heading level 1–6; case-insensitive. Returns false on empty/missing content
 * (no concerns = safe to proceed). Exported for unit testing.
 */
export function hasConcerns(content: string): boolean {
  return /^#{1,6}\s+Concerns\s*\/\s*plan challenges/im.test(content);
}

/**
 * Night-mode's "no concerns flagged" test for a gate. True (= pause for a human)
 * when the gate node's primary artifact (`produces[0]`) OR the primary artifact of
 * any DONE ancestor carries a "Concerns / plan challenges" heading.
 *
 * Ancestors matter because the plan is the guide (DECISIONS.md § plan-is-the-guide):
 * `implement` is the first node and raises the heading in ITS summary.md when RED
 * was proven but the plan's assumptions differ, while the first gate a run reaches
 * is `fix`, whose own summary.md does not repeat it. Checking only the gate's own
 * artifact would auto-approve past a flagged plan challenge.
 *
 * Safe default throughout: a gate id that is not in the workflow (a leftover node
 * of a removed shape), or a missing/unreadable artifact on the gate or on a done
 * ancestor, counts as concerns — never as a silent pass. Exported for unit testing.
 */
export function nightConcernsFlagged(
  runDir: string,
  state: RunState,
  workflow: Workflow,
  gateNodeId: string,
): boolean {
  const gateNode = workflow.nodes.find((n) => n.id === gateNodeId);
  if (gateNode === undefined) return true;
  const ids = [
    gateNodeId,
    ...ancestorsOf(workflow, gateNodeId).filter(
      (id) => state.nodes[id]?.status === "done",
    ),
  ];
  for (const id of ids) {
    const primary = workflow.nodes.find((n) => n.id === id)?.produces?.[0];
    if (primary === undefined) {
      if (id === gateNodeId) return true;
      continue;
    }
    const artifactPath = join(runDir, id, primary);
    try {
      if (!existsSync(artifactPath)) return true;
      if (hasConcerns(readFileSync(artifactPath, "utf8"))) return true;
    } catch {
      return true; // unreadable -> pause
    }
  }
  return false;
}

/**
 * Extract the leading issue number from a plan filename.
 * e.g. "53856-single-job-priority-update-grpc-plan.md" → "53856"
 * Falls back to "0" if the filename has no leading digits.
 */
function issueNumFromPlanPath(planPath: string): string {
  const name = basename(planPath, ".md");
  const match = /^(\d+)-/.exec(name);
  return match ? (match[1] ?? "0") : "0";
}

// ---------------------------------------------------------------------------
// Frontmatter parsing
// ---------------------------------------------------------------------------

/**
 * Parse a YAML-like frontmatter block (between --- delimiters) from plan content.
 * Supports simple `key: value` pairs only — no nested objects or arrays.
 * Returns a record of string key → string value for all parsed lines.
 * Returns an empty record when no frontmatter is present.
 * Exported for unit testing. Pure function — no I/O.
 */
export function parseFrontmatter(content: string): Record<string, string> {
  if (content === "" || !content.startsWith("---")) return {};
  const lines = content.split("\n");
  // Find closing --- (must be after line 0)
  const closeIdx = lines.findIndex((l, i) => i > 0 && l.trimEnd() === "---");
  if (closeIdx === -1) return {};

  const result: Record<string, string> = {};
  for (let i = 1; i < closeIdx; i++) {
    const line = lines[i] ?? "";
    // key: value — split on first colon only
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (key !== "") result[key] = value;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Severity-aware night-mode
// ---------------------------------------------------------------------------

/**
 * True when bug severity forces night-mode to pause regardless of concern flags.
 * Critical and blocker severity bugs always require a human gate — even in unattended mode.
 * Accepts undefined (returns false — safe default, no pause forced).
 * Exported for unit testing. Pure function — no I/O.
 */
export function severityForcesPause(severity: string | undefined): boolean {
  if (severity === undefined) return false;
  const lower = severity.toLowerCase();
  return lower === "critical" || lower === "blocker";
}

/**
 * Build a run ID from the plan path and the runs directory.
 * Format: {issueNum}-{runCount}  e.g. "53856-1", "53856-2"
 *
 * Scans runsDir for entries matching ^{issueNum}-\d+$, finds max N, returns N+1.
 * Starts at 1 if no matching entries found. Returns "0-1" if filename has no
 * leading issue number.
 *
 * Exported for unit testing.
 */
export function makeRunId(planPath: string, runsDir: string): string {
  const issueNum = issueNumFromPlanPath(planPath);
  const pattern = new RegExp(`^${issueNum}-\\d+$`);
  let maxN = 0;
  if (existsSync(runsDir)) {
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && pattern.test(entry.name)) {
        const n = parseInt(entry.name.split("-").pop() ?? "0", 10);
        if (n > maxN) maxN = n;
      }
    }
  }
  return `${issueNum}-${maxN + 1}`;
}

// ---------------------------------------------------------------------------
// PR title prefix — Conventional Commits style
// ---------------------------------------------------------------------------

const WORKFLOW_TYPE_PREFIX: Record<string, string> = {
  feature: "feat",
  bugfix: "fix",
  fix: "fix",
  docs: "docs",
  chore: "chore",
  refactor: "refactor",
  test: "test",
  ci: "ci",
  build: "build",
  perf: "perf",
  style: "style",
  revert: "revert",
};

/**
 * Return the PR title prefix for a workflow: "{type}:"
 *   e.g. "feat:" for feature, "fix:" for fix.
 * The pr node uses this to enforce Conventional Commits format.
 * Exported for unit testing.
 */
export function makePrTitlePrefix(workflowName: string): string {
  return (WORKFLOW_TYPE_PREFIX[workflowName] ?? "feat") + ":";
}

// ---------------------------------------------------------------------------
// Worktree hygiene — structural scratch backstop
// ---------------------------------------------------------------------------

/**
 * Returns all known artifact filenames (from featureWorkflow.produces) plus
 * secondary scratch patterns. Used for both .git/info/exclude seeding and the
 * advisory pre-pr scan. Exported for unit testing.
 */
export function worktreeArtifactPatterns(): string[] {
  const names = new Set<string>();
  for (const node of featureWorkflow.nodes) {
    for (const f of node.produces ?? []) {
      names.add(f);
    }
  }
  // Secondary scratch patterns that aren't in produces.
  for (const p of [
    "*.tmp",
    "*-state.json",
    "pr-meta.json",
    ".gitignore",
    ".claude/",
    "**/target/",
  ]) {
    names.add(p);
  }
  return Array.from(names);
}

/**
 * Given lines from `git status --ignored --porcelain` and a list of patterns,
 * return entries that look like leaked dagrunner artifacts. Both `!!` (ignored)
 * and `??` (untracked) prefixes are checked — the former confirms the .gitignore
 * seed is working, the latter catches patterns we forgot to include.
 * Exported for unit testing.
 */
export function findWorktreeScratch(
  statusLines: string[],
  patterns: string[],
): string[] {
  const result: string[] = [];
  for (const line of statusLines) {
    if (line.length < 4) continue;
    const xy = line.slice(0, 2);
    if (xy !== "!!" && xy !== "??") continue;
    if (line[2] !== " ") continue; // guard: must be "XY " not "XY<no-space>"
    const filePath = line.slice(3).trim();
    const name = filePath.split("/").pop() ?? filePath;
    if (patterns.some((p) => matchesHygienePattern(filePath, name, p))) {
      result.push(filePath);
    }
  }
  return result;
}

function matchesHygienePattern(
  filePath: string,
  name: string,
  pattern: string,
): boolean {
  // Directory-style pattern: ".claude/" or "target/" — match if path ends with
  // "/{dir}" or equals the dir name (with trailing slash preserved in filePath).
  if (pattern.endsWith("/") && !pattern.startsWith("**/")) {
    const dir = pattern.slice(0, -1); // strip trailing "/"
    return (
      filePath === pattern ||
      filePath.endsWith(`/${dir}/`) ||
      filePath === `${dir}/`
    );
  }
  // Glob prefix "**/" — match any path segment that ends with the suffix.
  // e.g. "**/target/" matches "java/engine/target/" and "target/"
  if (pattern.startsWith("**/")) {
    const suffix = pattern.slice(3); // strip "**/"
    return filePath === suffix || filePath.endsWith(`/${suffix}`);
  }
  // Glob suffix "*" — match by name suffix (e.g. "*.tmp", "*-state.json").
  if (pattern.startsWith("*")) return name.endsWith(pattern.slice(1));
  // Exact match on basename.
  return name === pattern;
}

/**
 * Write dagrunner artifact patterns to the DEVHARNESS_SRC repo's common
 * .git/info/exclude so they apply to the worktree without touching any tracked
 * file. Uses --git-common-dir (the repo's shared .git dir) because git only
 * reads info/exclude from the common gitdir, not per-worktree gitdirs.
 *
 * Append-with-marker strategy: if the dagrunner block is already present
 * (idempotent guard), skip. Otherwise append it. Never overwrites the whole
 * file — preserves any pre-existing user patterns. Fail-soft: logs a warning
 * on error and never throws.
 */
function seedWorktreeExclude(worktreePath: string, patterns: string[]): void {
  const MARKER = "# dagrunner artifact backstop — auto-generated, do not edit";
  try {
    const commonDir = execSync("git rev-parse --git-common-dir", {
      cwd: worktreePath,
      encoding: "utf8",
    }).trim();
    const resolvedCommonDir = commonDir.startsWith("/")
      ? commonDir
      : join(worktreePath, commonDir);
    const infoDir = join(resolvedCommonDir, "info");
    mkdirSync(infoDir, { recursive: true });
    const excludePath = join(infoDir, "exclude");

    // Read existing content (may not exist yet).
    let existing = "";
    try {
      existing = readFileSync(excludePath, "utf8");
    } catch {
      // file absent — start fresh
    }

    // Idempotent: if marker already present, do not append again.
    if (existing.includes(MARKER)) return;

    const block =
      (existing.length > 0 && !existing.endsWith("\n") ? "\n" : "") +
      [MARKER, ...patterns, ""].join("\n");
    writeFileSync(excludePath, existing + block, "utf8");
  } catch (err) {
    process.stderr.write(
      `dagrun: warning — could not seed worktree exclude: ${String(err)}\n`,
    );
  }
}

/**
 * Apply the java and maven pins (resolved from DEVHARNESS_SRC's asdf, see
 * tool-versions.ts) to the worktree's .tool-versions, then mark the file
 * skip-worktree so the change never appears as a staged change.
 *
 * Background: .tool-versions is a tracked file (contains "helm ...") so
 * .git/info/exclude has no effect on it. skip-worktree is the correct
 * per-worktree mechanism — git stops comparing the working-tree copy against
 * the index, so `git add` and `git commit` cannot pick up the additions.
 * The repo's own file beats any parent .tool-versions in asdf's lookup, so
 * a pin written here is what Maven in the worktree uses.
 *
 * ASDF_JAVA_VERSION env var does not work in this asdf setup (no upward
 * resolution), so the file edit is the only path. Fail-soft: logs a warning
 * on a file error and never throws (an unresolvable Java was already refused,
 * loudly, before this ran).
 */
function seedWorktreeToolVersions(
  worktreePath: string,
  pins: ToolPins,
  toolEnv: ToolEnv,
): void {
  try {
    const tvPath = join(worktreePath, ".tool-versions");
    let existing = "";
    try {
      existing = readFileSync(tvPath, "utf8");
    } catch {
      // absent — will create it
    }

    const next = applyToolPins(existing, pins, worktreePath, toolEnv);
    if (next !== existing) writeFileSync(tvPath, next, "utf8");

    execSync("git update-index --skip-worktree .tool-versions", {
      cwd: worktreePath,
      stdio: "pipe",
    });
  } catch (err) {
    process.stderr.write(
      `dagrun: warning — could not seed .tool-versions: ${String(err)}\n`,
    );
  }
}

/**
 * Symlink every node_modules directory found up to 3 levels deep in
 * devharnessSrc into the corresponding worktree location, so the implement
 * node can run frontend tests (e.g. `npx vitest`) from the worktree against
 * the changed source without a full npm install.
 *
 * Why symlinks: the worktree shares git objects with the main checkout but has
 * no node_modules. Running from DEVHARNESS_SRC would test the unmodified code.
 * The shared npm/Vite/Jest caches are acceptable for sequential runs.
 *
 * node_modules is in .gitignore so symlinks are never staged or committed.
 * Fail-soft: a missing directory or permission error is logged and ignored.
 */
function seedWorktreeNodeModules(
  worktreePath: string,
  devharnessSrc: string,
): void {
  try {
    const out = execSync(
      `find "${devharnessSrc}" -maxdepth 3 -name "node_modules" -prune -print`,
      { encoding: "utf8", timeout: 15000 },
    ).trim();
    if (!out) return;
    for (const nmPath of out.split("\n")) {
      if (!nmPath) continue;
      const rel = nmPath.slice(devharnessSrc.length).replace(/^\//, "");
      const dest = join(worktreePath, rel);
      // lstat, not existsSync: a symlink left dangling by an earlier seeding
      // reads as "absent" to existsSync, and symlinkSync would then throw EEXIST
      // and abort the rest of the loop. An adopted worktree may carry such links.
      let present = true;
      try {
        lstatSync(dest);
      } catch {
        present = false;
      }
      if (!present) {
        mkdirSync(dirname(dest), { recursive: true });
        symlinkSync(nmPath, dest);
      }
    }
  } catch (err) {
    process.stderr.write(
      `dagrun: warning — could not seed node_modules symlinks: ${String(err)}\n`,
    );
  }
}

/**
 * Run `git status --ignored --porcelain` in the worktree, find leaked artifact
 * filenames, and emit an advisory warning to stdout + a scratch-warning.txt
 * file in the run dir. Never throws; never blocks the caller.
 */
function scanWorktreeForLeaks(
  worktreePath: string,
  runDir: string,
  patterns: string[],
): void {
  try {
    const out = execSync("git status --ignored --porcelain", {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const leaked = findWorktreeScratch(out.split("\n"), patterns);
    if (leaked.length === 0) return;
    const msg =
      `dagrun: [advisory] pre-pr scan found ${String(leaked.length)} leaked artifact(s) in worktree:\n` +
      leaked.map((f) => `  ${f}`).join("\n") +
      "\n  These are excluded from git by .git/info/exclude — they cannot be staged or committed.\n" +
      "  A node prompt wrote to the worktree instead of $DAGRUN_ARTIFACTS. Fix the prompt.\n";
    process.stdout.write(msg);
    writeFileSync(join(runDir, "scratch-warning.txt"), msg, "utf8");
  } catch (err) {
    process.stderr.write(
      `dagrun: warning — pre-pr scratch scan failed: ${String(err)}\n`,
    );
  }
}

/**
 * Seed the worktree's .claude/ with dagrunner-owned sibling commands and scripts
 * (ci-babysit, seed-data, manual-smoke). These are seeded AFTER the pipeline commands
 * so that session-start.sh's DEVHARNESS_SRC sync can be overridden by this call.
 *
 * Also exports DAGRUNNER_ROOT into process.env so session-start.sh can re-apply
 * siblings at every node session start (satisfying the env-propagation contract).
 *
 * Exported for unit testing (tests point at the real repo root + a temp destClaude).
 * Fail-loud: throws if payload/siblings/commands/ is absent (broken install).
 */
export function seedWorktreeSiblings(
  dagrunnerRoot: string,
  destClaude: string,
): void {
  const srcSiblingCommands = join(
    dagrunnerRoot,
    "payload",
    "siblings",
    "commands",
  );
  const srcSiblingScripts = join(
    dagrunnerRoot,
    "payload",
    "siblings",
    "scripts",
  );

  if (!existsSync(srcSiblingCommands)) {
    throw new Error(
      `dagrun: payload/siblings/commands not found at ${srcSiblingCommands} — package installation may be broken`,
    );
  }

  // Set env before any child process / session spawn so hooks can see it.
  process.env["DAGRUNNER_ROOT"] = dagrunnerRoot;

  // Seed sibling commands into .claude/commands/ (alongside pipeline commands).
  mkdirSync(join(destClaude, "commands"), { recursive: true });
  cpSync(srcSiblingCommands, join(destClaude, "commands"), { recursive: true });

  // Seed sibling scripts into .claude/scripts/.
  if (existsSync(srcSiblingScripts)) {
    mkdirSync(join(destClaude, "scripts"), { recursive: true });
    cpSync(srcSiblingScripts, join(destClaude, "scripts"), { recursive: true });
  }
}

/**
 * Everything startRun seeds into an ADOPTED worktree after validation: the
 * artifact-scratch exclude, the java/maven .tool-versions entries, node_modules
 * symlinks, the .claude/ commands + hooks + agents, the sibling commands/scripts
 * and the node-run settings.json.
 *
 * The worktree already exists and may have been seeded by an earlier run (or hold
 * its own node_modules/.claude), so every step must be IDEMPOTENT: re-applying it
 * errors nowhere and changes nothing that was already seeded (the exclude block
 * is marker-guarded, .tool-versions pins are only added or replaced when absent or broken,
 * node_modules links only where nothing is present, cpSync overwrites with the
 * same payload, settings.json is rewritten for THIS run's runDir). Pinned by
 * seed-run-worktree.test.ts. Fail-loud: a broken install (missing payload)
 * throws.
 */
export function seedRunWorktree(opts: {
  worktreePath: string;
  runDir: string;
  homeDir: string;
  config: DagrunnerConfig;
  dagrunnerRoot: string;
  /**
   * Java/Maven pins resolved up front by resolvePins (fails loud before any side effect).
   * Absent only for a run with an injected executor (tests, mock mode): no real node runs,
   * so no toolchain is seeded.
   */
  toolPins?: ToolPins;
  /** asdf boundary; defaults to the real asdf. */
  toolEnv?: ToolEnv;
}): void {
  const { worktreePath, runDir, homeDir, config, dagrunnerRoot, toolPins } =
    opts;

  // Structural scratch backstop: seed the repo's .git/info/exclude so known
  // artifact filenames can never be staged or committed even if a prompt
  // accidentally writes to cwd instead of $DAGRUN_ARTIFACTS. Uses the common
  // gitdir (not per-worktree) — see DECISIONS.md § worktree-exclude-location.
  seedWorktreeExclude(worktreePath, worktreeArtifactPatterns());

  // Seed java + maven into .tool-versions and mark skip-worktree so the
  // implement node's pre-commit format hook resolves both tools without the
  // node having to add them and accidentally committing them.
  if (toolPins !== undefined) {
    seedWorktreeToolVersions(worktreePath, toolPins, opts.toolEnv ?? realToolEnv());
  }

  // Symlink node_modules from the main DEVHARNESS_SRC checkout into the
  // worktree so the implement node can run frontend tests against the changed
  // source without a separate npm install.
  seedWorktreeNodeModules(worktreePath, config.DEVHARNESS_SRC);

  // Seed the worktree's .claude/ with dagrunner's bundled commands + hooks + a
  // node-run settings.json. Without this, a source repo with no .claude/commands/
  // causes node commands to return immediately with cost=0 and no output —
  // the SDK treats unknown slash commands as no-ops.
  const destClaude = join(worktreePath, ".claude");
  mkdirSync(join(destClaude, "commands"), { recursive: true });
  mkdirSync(join(destClaude, "hooks"), { recursive: true });
  mkdirSync(join(destClaude, "agents"), { recursive: true });
  const srcCommands = join(dagrunnerRoot, "payload", "commands");
  const srcHooks = join(dagrunnerRoot, ".claude", "hooks");
  const srcAgents = join(dagrunnerRoot, "payload", "agents");
  if (!existsSync(srcCommands)) {
    throw new Error(
      `dagrun: bundled commands not found at ${srcCommands} — package installation may be broken`,
    );
  }
  if (!existsSync(srcHooks)) {
    throw new Error(
      `dagrun: bundled hooks not found at ${srcHooks} — package installation may be broken`,
    );
  }
  if (!existsSync(srcAgents)) {
    throw new Error(
      `dagrun: bundled agents not found at ${srcAgents} — package installation may be broken`,
    );
  }
  cpSync(srcCommands, join(destClaude, "commands"), { recursive: true });
  cpSync(srcHooks, join(destClaude, "hooks"), { recursive: true });
  cpSync(srcAgents, join(destClaude, "agents"), { recursive: true });

  // Seed sibling commands + scripts (ci-babysit, seed-data, manual-smoke) into the
  // worktree. Also exports DAGRUNNER_ROOT so session-start.sh can re-apply siblings
  // at every node session start (satisfying the env-propagation contract in CLAUDE.md).
  // Must run AFTER pipeline commands so siblings land last and always win over
  // any DEVHARNESS_SRC rsync that session-start.sh may have applied.
  seedWorktreeSiblings(dagrunnerRoot, destClaude);

  // Runtime settings.json: full permission model (Phase 2a D1).
  // DISTINCT from the build-harness settings.json (bypassPermissions).
  // buildSeededSettings is the single authoritative template (settings-seed.ts).
  const seededSettings = buildSeededSettings({
    runDir,
    homeDir: homedir(),
    tmpDir: tmpdir(),
    passthrough: readSourcePassthrough(config.DEVHARNESS_SRC),
    ...(config.claudeConfigDir !== undefined
      ? { claudeConfigDir: config.claudeConfigDir }
      : {}),
    workProfileMcpServers: readWorkProfileMcpServers(
      config.claudeConfigDir ?? join(homedir(), ".claude"),
      worktreePath,
    ),
    devharnessSrc: config.DEVHARNESS_SRC,
    dagrunnerHome: homeDir,
  });
  writeFileSync(
    join(destClaude, "settings.json"),
    JSON.stringify(seededSettings, null, 2),
    "utf8",
  );
}

/**
 * Wrap an executor so that immediately before the `pr` node fires, the worktree
 * is scanned for leaked artifacts. Advisory only — never blocks the pr node.
 * Note: rerunNode does not use this wrapper (debug tool; intentional omission
 * documented in DECISIONS.md).
 */
/**
 * Wrap an executor so the ENGINE (never an agent) saves the worktree's change as
 * `fix/changes.diff` when `fix` finishes or pauses at its gate, and registers it
 * as a `done` fix artifact. Failure warns only (tryWriteChangesDiff).
 */
function wrapWithChangesDiff(
  base: NodeExecutor,
  worktreePath: string,
  runDir: string,
  baseBranch: string,
): NodeExecutor {
  return async (id, node, ctx) => {
    const result = await base(id, node, ctx);
    if (id !== "fix" || result.status === "failed") return result;
    const diff = tryWriteChangesDiff({
      worktreePath,
      baseBranch,
      runDir,
      nodeId: id,
    });
    return diff !== null &&
      result.status === "done" &&
      !result.artifacts.includes(diff)
      ? { ...result, artifacts: [...result.artifacts, diff] }
      : result;
  };
}

function wrapWithPrScan(
  base: NodeExecutor,
  worktreePath: string,
  runDir: string,
): NodeExecutor {
  // Exclude **/target/ from the scan — Maven build output is legitimate, not leaked artifacts.
  const patterns = worktreeArtifactPatterns().filter((p) => p !== "**/target/");
  return async (id, node, ctx) => {
    if (id === "pr") scanWorktreeForLeaks(worktreePath, runDir, patterns);
    return base(id, node, ctx);
  };
}

import {
  CHANGES_DIFF_FILE,
  tryWriteChangesDiff,
} from "../core/changes-diff.js";
import {
  reconcileRunningNodes,
  resetInterruptedNodes,
  MAX_INTERRUPT_RETRIES,
  runDag,
  checkOutcomeGate,
  checkNoPlaceholders,
  reenableBlockedDependents,
} from "../core/dag.js";
import { acquireLock, assertNoLiveDriver, releaseLock } from "../core/lock.js";
import {
  applyToolPins,
  realToolEnv,
  resolvePins,
  type ToolEnv,
  type ToolPins,
} from "./tool-versions.js";
import { makeSDKRunner } from "./sdk-runner.js";
import { featureWorkflow } from "../workflow/feature-workflow.js";
import { bugfixWorkflow } from "../workflow/bugfix-workflow.js";
import { loadWorkflow } from "../workflow/workflow.js";
import {
  readSourcePassthrough,
  readWorkProfileMcpServers,
  buildSeededSettings,
  denyPluginsInSeededSettings,
} from "../config/settings-seed.js";

// ---------------------------------------------------------------------------
// Ctx builder
// ---------------------------------------------------------------------------

function makeCtx(runDir: string) {
  return {
    // Reads the first structured JSON artifact from a node directory.
    // Nodes that produce structured output use output.json (sdk-runner writes it).
    json: (nodeId: string): unknown =>
      JSON.parse(
        readFileSync(join(runDir, nodeId, "output.json"), "utf8"),
      ) as unknown,
    read: (nodeId: string, file: string): string =>
      readFileSync(join(runDir, nodeId, file), "utf8"),
    dir: (nodeId: string): string => join(runDir, nodeId),
  };
}

// ---------------------------------------------------------------------------
// Initial node state factory
// ---------------------------------------------------------------------------

function makeInitialNodeStates(workflow: Workflow): Record<string, NodeState> {
  const nodes: Record<string, NodeState> = {};
  for (const node of workflow.nodes) {
    nodes[node.id] = {
      status: "pending",
      artifacts: [],
      iteration: 0,
      cost: 0,
      gateHistory: [],
      // Planned pin; dag.ts re-records what actually ran when the node starts.
      ...pinnedModelOf(node),
    };
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Workflow resolver (v1: only feature)
// ---------------------------------------------------------------------------

function workflowFromState(state: RunState): Workflow {
  if (state.workflow === "feature") return featureWorkflow;
  if (state.workflow === "bugfix") return bugfixWorkflow;
  throw new Error(`run-engine: unknown workflow "${state.workflow}"`);
}

// ---------------------------------------------------------------------------
// announcePause — what to print when a run checkpoints at a gate
// ---------------------------------------------------------------------------

/**
 * Companion-mode runs write the gate brief and point at the originating
 * companion (or say honestly that it is unavailable); legacy runs keep the
 * `dagrun resume` hint.
 */
function announcePause(
  runId: string,
  runDir: string,
  stateFile: string,
  workflow: Workflow,
  config: DagrunnerConfig,
): void {
  const st = readState(stateFile);
  const gate = awaitingGateId(st);
  if (gate === "pr") {
    // Pre-PR gate opens: refresh the saved change (an amend may have moved the
    // worktree since fix) in fix/ and give the pr gate brief its own copy.
    const args = {
      worktreePath: st.worktreePath,
      baseBranch: st.baseBranch ?? "main",
      runDir,
    };
    tryWriteChangesDiff({ ...args, nodeId: "fix" });
    tryWriteChangesDiff({ ...args, nodeId: "pr" });
  }
  if (
    gate !== undefined &&
    st.companion !== undefined &&
    workflow.companionGates === true
  ) {
    process.stdout.write(
      describeGatePause(
        emitGateBrief({
          runDir,
          state: st,
          workflow,
          gateNodeId: gate,
          config,
        }),
      ),
    );
  } else {
    if (gate !== undefined) {
      // Legacy gate: no brief/revision, but the gate opening is still a timeline event.
      appendEvent(runDir, {
        ts: new Date().toISOString(),
        type: "gate.opened",
        node: gate,
        iteration: st.nodes[gate]?.iteration ?? 0,
      });
    }
    process.stdout.write(`dagrun: resume with: dagrun resume ${runId}\n`);
  }
}

// ---------------------------------------------------------------------------
// startRun
// ---------------------------------------------------------------------------

/**
 * Everything startRun can refuse BEFORE any side effect: workflow validity and
 * the explicit companion association. Exported so a `--detach` parent can fail
 * synchronously (exit non-zero) instead of reporting success for a child that
 * would die on the same check. Returns the companion's config dir (null = none).
 */
export function validateStartOptions(opts: {
  workflow: Workflow;
  config: DagrunnerConfig;
  nightMode?: boolean;
  companionSessionId?: string;
  noCompanion?: boolean;
  sessionConfigDirs?: string[];
}): { companionId: string | undefined; companionConfigDir: string | null } {
  const { workflow, config } = opts;
  // Validate workflow at load time (hard rule: fail at load, not at runtime).
  loadWorkflow(workflow);

  // Companion association: explicit, never a silent default (fail before any side effect).
  const companionId = opts.companionSessionId?.trim();
  if (workflow.companionGates === true) {
    if (companionId === undefined && opts.noCompanion !== true) {
      throw new Error(
        `dagrun start: workflow "${workflow.name}" returns every gate to the originating planning companion — ` +
          `pass --companion-session <id> (the companion's CLAUDE_CODE_SESSION_ID) or --no-companion to use legacy fresh-session gates`,
      );
    }
    if (companionId !== undefined && opts.noCompanion === true) {
      throw new Error(
        `dagrun start: --companion-session and --no-companion are mutually exclusive`,
      );
    }
    if (companionId !== undefined && opts.nightMode === true) {
      throw new Error(
        `dagrun start: --night auto-approves gates, which contradicts companion gates — use --no-companion for unattended runs`,
      );
    }
  } else if (companionId !== undefined) {
    throw new Error(
      `dagrun start: workflow "${workflow.name}" has no companion gates; --companion-session does not apply`,
    );
  }
  const companionConfigDir =
    companionId === undefined
      ? null
      : findSessionConfigDir(
          companionId,
          opts.sessionConfigDirs ?? sessionConfigDirs(config),
        );
  if (companionId !== undefined && companionConfigDir === null) {
    throw new Error(
      `dagrun start: companion session "${companionId}" has no transcript in any known Claude config dir — refusing to record an association that could never be returned to`,
    );
  }
  return { companionId, companionConfigDir };
}

export async function startRun(opts: {
  workflow: Workflow;
  planPath: string;
  homeDir: string;
  config: DagrunnerConfig;
  maxBudgetUsd?: number;
  force?: boolean;
  executorFactory?: ExecutorFactory;
  /** Run unattended: auto-approve agent-decidable gates when no concerns are flagged. */
  nightMode?: boolean;
  /** CLAUDE_CODE_SESSION_ID of the originating planning companion (companion-gate workflows). */
  companionSessionId?: string;
  /** Explicit opt-out: use legacy fresh-session gates for a companion-gate workflow. */
  noCompanion?: boolean;
  /** Test seam: config dirs searched for the companion's transcript. */
  sessionConfigDirs?: string[];
  /**
   * Run id pre-claimed by a `--detach` parent (which created runs/<id>/ to hold
   * driver.log). Absent = allocate as usual.
   */
  runId?: string;
  /**
   * The existing git worktree this run ADOPTS (a linked worktree of
   * DEVHARNESS_SRC, created by `wm add` / `git worktree add`). Required and
   * explicit: the engine never falls back to cwd — the CLI resolves
   * `--worktree` (default: git toplevel of cwd) and passes it in.
   */
  worktreePath: string;
}): Promise<void> {
  const { workflow, planPath, homeDir, config, force } = opts;

  const { companionId, companionConfigDir } = validateStartOptions(opts);

  const runId = opts.runId ?? makeRunId(planPath, join(homeDir, "runs"));
  const runDir = join(homeDir, "runs", runId);
  const stateFile = join(runDir, "state.json");

  // Defensive backstop: the run-count scheme ensures a unique ID is computed by
  // scanning existing dirs, but we assert loudly rather than silently clobber.
  // A pre-claimed dir (--detach) may hold only the parent's driver.log.
  const leftovers = existsSync(runDir)
    ? readdirSync(runDir).filter(
        (f) => !(opts.runId !== undefined && f === "driver.log"),
      )
    : [];
  if (
    existsSync(runDir) &&
    (opts.runId === undefined || leftovers.length > 0)
  ) {
    throw new Error(
      `dagrun: run directory "${runDir}" already exists — this should never happen with the unique run-id scheme; aborting to avoid clobbering an existing run`,
    );
  }

  // Track for SIGINT diagnostic handler in cli.ts.
  activeRun.runDir = runDir;
  activeRun.homeDir = homeDir;

  // Lock BEFORE any other side effect (a failed validation below releases it).
  if (force === true) releaseLock(homeDir);
  acquireLock(homeDir, runId);

  // Parse frontmatter from plan to extract base_branch, severity, issueUrl.
  // Must happen before adoption: base_branch is what the adopted branch must differ from.
  const planContent = readFileSync(planPath, "utf8");
  const frontmatter = parseFrontmatter(planContent);
  const baseBranch = frontmatter["base_branch"] ?? "main";
  const severity = frontmatter["severity"];
  const issueUrl = frontmatter["issue"];

  // Adopt the worktree: linked worktree of DEVHARNESS_SRC, on a branch other than
  // the base, clean tracked files, base branch resolves, no other live run on it.
  // Fail loud, before any side effect other than the lock, and release the lock.
  let adopted: AdoptedWorktree;
  let toolPins: ToolPins | undefined;
  try {
    adopted = validateAdoptedWorktree({
      worktreePath: opts.worktreePath,
      devharnessSrc: config.DEVHARNESS_SRC,
      baseBranch,
      homeDir,
    });
    // Java must resolve (fail loud) before the run dir or the worktree is touched. An injected
    // executor (tests, mock mode) runs no real node, so it needs no toolchain pin.
    toolPins =
      opts.executorFactory === undefined
        ? resolvePins(config.DEVHARNESS_SRC, realToolEnv())
        : undefined;
  } catch (err) {
    releaseLock(homeDir);
    throw err;
  }
  const { worktreePath, branch: branchName } = adopted;

  // Create run directory and copy plan.
  mkdirSync(join(runDir, "plan"), { recursive: true });
  cpSync(planPath, join(runDir, "plan", "plan.md"));

  // Seed the adopted worktree (idempotent — see seedRunWorktree).
  seedRunWorktree({
    worktreePath,
    runDir,
    homeDir,
    config,
    dagrunnerRoot: new URL("../../", import.meta.url).pathname,
    ...(toolPins !== undefined ? { toolPins } : {}),
  });

  const state: RunState = {
    runId,
    workflow: workflow.name,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "running",
    worktreePath,
    branch: branchName,
    worktreeOrigin: "adopted",
    sourcePlanPath: planPath,
    ...(companionId !== undefined
      ? {
          companion: {
            sessionId: companionId,
            ...(companionConfigDir !== null
              ? { configDir: companionConfigDir }
              : {}),
            associatedAt: new Date().toISOString(),
            source: "handoff" as const,
            reconstructed: false,
          },
        }
      : {}),
    nodes: makeInitialNodeStates(workflow),
    // Frontmatter fields — survive resume via state.json.
    ...(baseBranch !== "main" ? { baseBranch } : {}),
    ...(severity !== undefined ? { severity } : {}),
    ...(issueUrl !== undefined ? { issueUrl } : {}),
  };

  writeState(stateFile, state);
  process.stdout.write(`dagrun: starting run ${runId}\n`);

  // Export PR title prefix so the pr node session inherits it (env-propagation rule).
  // Must be set before the executor/SDK query() is spawned. The pr node uses this
  // to enforce Conventional Commits format: "{type}: {description}".
  process.env["DAGRUN_PR_TITLE_PREFIX"] = makePrTitlePrefix(workflow.name);

  // When no custom factory is provided, use makeSDKRunner with the night flag
  // so the correct permissionMode is selected per the two-posture rule.
  const defaultFactory: ExecutorFactory = (c, rid, rdir, wt, sd) =>
    makeSDKRunner(c, rid, rdir, wt, sd, opts.nightMode);
  const executor = wrapWithPrScan(
    wrapWithChangesDiff(
      (opts.executorFactory ?? defaultFactory)(
        config,
        runId,
        runDir,
        worktreePath,
        join(homeDir, "store"),
      ),
      worktreePath,
      runDir,
      baseBranch,
    ),
    worktreePath,
    runDir,
  );
  const ctx = makeCtx(runDir);
  const result = await runDag(workflow, executor, state, { ctx, stateFile });

  if (!runPrPostProcess(readState(stateFile), runDir, stateFile).ok) {
    releaseLock(homeDir);
    process.stdout.write(`dagrun: run ${runId} failed\n`);
    process.exit(1);
  }

  // Night-mode: auto-resolve agent-decidable gates in a loop.
  if (opts.nightMode === true && result.status === "paused") {
    let nightState = readState(stateFile);
    // Safety cap: max 20 iterations (each pipeline has 2 decidable gates: fix, pr — so a
    // clean run needs 2; the cap leaves room for gate-revise rounds before falling through).
    for (let loops = 0; loops < 20; loops++) {
      const gateEntry = Object.entries(nightState.nodes).find(
        ([, ns]) => ns.status === "awaiting-gate",
      );
      if (gateEntry === undefined) break;
      const [gateNodeId, gateNodeState] = gateEntry;

      if (!agentDecidable(gateNodeId)) {
        releaseLock(homeDir);
        process.stdout.write(
          `dagrun: [night] paused — "${gateNodeId}" requires human decision\n`,
        );
        announcePause(runId, runDir, stateFile, workflow, config);
        return;
      }

      // Severity-aware pause: critical/blocker bugs always require a human gate,
      // regardless of whether concerns are flagged in the artifact.
      if (severityForcesPause(nightState.severity)) {
        releaseLock(homeDir);
        process.stdout.write(
          `dagrun: [night] paused at gate "${gateNodeId}" — severity "${nightState.severity ?? ""}" requires human review\n`,
        );
        announcePause(runId, runDir, stateFile, workflow, config);
        return;
      }

      // Check the gate's artifact and its done ancestors' for a concerns heading
      // (safe default: pause when an artifact is missing/unreadable).
      const gateNode = workflow.nodes.find((n) => n.id === gateNodeId);
      const concerns = nightConcernsFlagged(runDir, nightState, workflow, gateNodeId);

      if (concerns) {
        releaseLock(homeDir);
        process.stdout.write(
          `dagrun: [night] paused at gate "${gateNodeId}" — concerns flagged in artifact\n`,
        );
        announcePause(runId, runDir, stateFile, workflow, config);
        return;
      }

      // Auto-approve: log to gateHistory with night-mode basis. A mechanical
      // noPlaceholders violation still fails the node even after auto-approval
      // — gated nodes always return awaiting-gate, never 'done', from the
      // executor itself (sdk-runner.ts), so this approve transition — not
      // runDag's done-branch — is the only place a gated node's noPlaceholders
      // check is ever reachable (no shipped node declares one today; the
      // wiring is generic). See DECISIONS.md § no-placeholders-gate-approve-wiring.
      const autoTs = new Date().toISOString();
      const basis = "no concerns flagged";
      const nightArtifacts = (gateNode?.produces ?? [])
        .map((f) => join(runDir, gateNodeId, f))
        .filter((p) => existsSync(p));
      const nightPlaceholderCheck =
        gateNode !== undefined
          ? checkNoPlaceholders(runDir, gateNodeId, gateNode)
          : { ok: true as const };
      nightState = {
        ...nightState,
        nodes: {
          ...nightState.nodes,
          [gateNodeId]: {
            ...gateNodeState,
            ...(nightPlaceholderCheck.ok
              ? { status: "done" as const, artifacts: nightArtifacts }
              : {
                  status: "failed" as const,
                  error: nightPlaceholderCheck.error,
                  endedAt: autoTs,
                }),
            gateHistory: [
              ...gateNodeState.gateHistory,
              {
                decision: "approve" as const,
                timestamp: autoTs,
                mode: "night" as const,
                basis,
              },
            ],
          },
        },
        status: "running",
        updatedAt: autoTs,
      };
      writeState(stateFile, nightState);
      if (nightPlaceholderCheck.ok) {
        process.stdout.write(
          `dagrun: [night] auto-approved "${gateNodeId}" — ${basis}\n`,
        );
      } else {
        process.stdout.write(
          `dagrun: [night] auto-approved "${gateNodeId}" but noPlaceholders check failed — ${nightPlaceholderCheck.error}\n`,
        );
      }

      // Re-run the DAG from the newly approved gate.
      const nightResult = await runDag(workflow, executor, nightState, {
        ctx,
        stateFile,
      });
      if (!runPrPostProcess(readState(stateFile), runDir, stateFile).ok) {
        releaseLock(homeDir);
        process.stdout.write(`dagrun: run ${runId} failed\n`);
        process.exit(1);
      }
      nightState = readState(stateFile);

      if (nightResult.status !== "paused") {
        releaseLock(homeDir);
        process.stdout.write(`dagrun: run ${runId} ${nightResult.status}\n`);
        if (nightResult.status === "failed") process.exit(1);
        return;
      }
    }
    // Fell through safety cap — treat as a regular checkpoint.
    releaseLock(homeDir);
    const gateNode = Object.entries(nightState.nodes).find(
      ([, ns]) => ns.status === "awaiting-gate",
    );
    process.stdout.write(
      `dagrun: checkpointed at gate — node "${gateNode?.[0] ?? "unknown"}" awaiting review\n`,
    );
    announcePause(runId, runDir, stateFile, workflow, config);
    return;
  }

  // Attended mode (default) — behavior unchanged.
  // Paused = gate checkpoint: release lock so another start can proceed.
  if (result.status === "paused") {
    releaseLock(homeDir);
    const gateNode = Object.entries(result.nodes).find(
      ([, ns]) => ns.status === "awaiting-gate",
    );
    process.stdout.write(
      `dagrun: checkpointed at gate — node "${gateNode?.[0] ?? "unknown"}" awaiting review\n`,
    );
    announcePause(runId, runDir, stateFile, workflow, config);
  } else {
    releaseLock(homeDir);
    process.stdout.write(`dagrun: run ${runId} ${result.status}\n`);
    if (result.status === "failed") process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// resumeRun
// ---------------------------------------------------------------------------

export async function resumeRun(opts: {
  runId: string;
  homeDir: string;
  config: DagrunnerConfig;
  approve?: boolean;
  rejectComment?: string;
  /** Companion gates: the validated-by-CLI request; re-validated here against fresh state. */
  gateRequest?: GateRequest & { decisionId: string };
  /** Test seam: config dirs searched for the companion's transcript. */
  sessionConfigDirs?: string[];
  executorFactory?: ExecutorFactory;
  /**
   * TEST seam (smoke): resolve the run against this workflow instead of the shipped one
   * named by state.workflow — lets smoke-mock exercise a generic engine primitive
   * (noPlaceholders on a gate) that no shipped node uses. Real callers never pass it.
   */
  workflow?: Workflow;
}): Promise<void> {
  const { runId, homeDir, config } = opts;
  const runDir = join(homeDir, "runs", runId);
  const stateFile = join(runDir, "state.json");

  // Track for SIGINT diagnostic handler in cli.ts.
  activeRun.runDir = runDir;
  activeRun.homeDir = homeDir;

  if (!existsSync(stateFile)) {
    process.stderr.write(`dagrun: run "${runId}" not found at ${stateFile}\n`);
    process.exit(1);
  }

  // A LIVE driver already owns this run: refuse BEFORE touching state — reconcile
  // below would otherwise mark the live driver's running nodes failed. A stale
  // lock (dead pid) falls through and is recovered as before.
  assertNoLiveDriver(homeDir, runId);

  // The adopted worktree may have been removed from under the run (`wm rm`): fail
  // loud BEFORE reconcile/lock/seeding — the sibling seed below would otherwise
  // re-create the deleted path as a bare .claude/ dir and run nodes in it.
  const loaded = readState(stateFile);
  assertRunWorktreeExists(loaded, config.DEVHARNESS_SRC);

  // Reconcile: running → failed (crash recovery). Then re-acquire lock.
  let state = reconcileRunningNodes(loaded);
  releaseLock(homeDir);
  acquireLock(homeDir, runId);
  writeState(stateFile, state);

  const workflow = opts.workflow ?? workflowFromState(state);

  // Any node that was running when the process was interrupted is marked
  // failed by reconcileRunningNodes. Reset interrupted nodes to pending up
  // to MAX_INTERRUPT_RETRIES times; beyond the cap, leave them failed so
  // a genuinely broken node eventually settles the run to "failed".
  const stateBefore = state;
  state = resetInterruptedNodes(state, MAX_INTERRUPT_RETRIES);
  // Archive (not silently overwrite) any node's prior artifacts before it
  // re-executes into the same directory — mirrors rerunNode's archive-then-
  // wipe via archivePriorAttempt. See archiveInterruptedNodeArtifacts's doc.
  archiveInterruptedNodeArtifacts(runDir, stateBefore, state);
  for (const [id, ns] of Object.entries(state.nodes)) {
    const prev = stateBefore.nodes[id];
    if (ns.status === "pending" && prev?.status === "failed") {
      process.stdout.write(
        `dagrun: node "${id}" was interrupted — resetting to pending for retry (attempt ${String(ns.interruptRetries ?? 0)}/${String(MAX_INTERRUPT_RETRIES)})\n`,
      );
    } else if (
      ns.status === "failed" &&
      ns.error === "process interrupted — reconciled on resume"
    ) {
      process.stdout.write(
        `dagrun: node "${id}" interrupted retry cap (${String(MAX_INTERRUPT_RETRIES)}) exceeded — leaving failed\n`,
      );
    }
  }
  writeState(stateFile, state);

  // Find the awaiting-gate node (single-awaiting-gate invariant).
  const gateEntry = Object.entries(state.nodes).find(
    ([, ns]) => ns.status === "awaiting-gate",
  );

  if (gateEntry !== undefined) {
    const [gateNodeId, gateNodeState] = gateEntry;
    const artifactsDir = join(runDir, gateNodeId);

    // Find the gate config for maxIterations check.
    const gateNode = workflow.nodes.find((n) => n.id === gateNodeId);

    // Stale gate: node existed in a prior workflow version but is not in the current one.
    // Auto-skip it — the node is non-runnable; no user decision makes sense.
    if (gateNode === undefined) {
      process.stdout.write(
        `dagrun: skipping stale gate "${gateNodeId}" (node not in current workflow)\n`,
      );
      state = {
        ...state,
        nodes: {
          ...state.nodes,
          [gateNodeId]: {
            ...gateNodeState,
            status: "skipped",
            endedAt: new Date().toISOString(),
          },
        },
        status: "running",
        updatedAt: new Date().toISOString(),
      };
      writeState(stateFile, state);
    } else {
      const maxIterations = gateNode.gate?.maxIterations ?? 10;

      // ---- Companion gates: the decision comes from the originating companion
      // via `dagrun gate decide`, never a fresh spawned session or a bare flag.
      const companionMode =
        state.companion !== undefined && workflow.companionGates === true;
      let approveNow = opts.approve === true;
      let rejectNow = opts.rejectComment;
      let boundMeta: Partial<GateHistoryEntry> = {};
      if (companionMode) {
        if (opts.approve === true || opts.rejectComment !== undefined) {
          process.stderr.write(
            `dagrun: run "${runId}" uses companion gates — bare --approve/--reject is refused. ` +
              `Use \`dagrun gate show ${runId}\` then \`dagrun gate decide ${runId} …\`\n`,
          );
          releaseLock(homeDir);
          process.exit(1);
        }
        const brief = emitGateBrief({
          runDir,
          state,
          workflow,
          gateNodeId,
          config,
          ...(opts.sessionConfigDirs !== undefined
            ? { configDirs: opts.sessionConfigDirs }
            : {}),
        });
        if (opts.gateRequest === undefined) {
          process.stdout.write(describeGatePause(brief));
          releaseLock(homeDir);
          process.exit(0);
        }
        const req = opts.gateRequest;
        const v = validateGateRequest({ state, workflow, brief, req });
        if (!v.ok) {
          process.stderr.write(
            `dagrun: gate decision refused [${v.code}] ${v.message}\n`,
          );
          releaseLock(homeDir);
          process.exit(1);
        }
        const now = new Date().toISOString();
        boundMeta = {
          revision: req.revision,
          action: v.action,
          target: v.target,
          decisionId: req.decisionId,
        };
        if (v.action === "hold") {
          const note = (req.comment ?? "").trim();
          state = {
            ...state,
            nodes: {
              ...state.nodes,
              [gateNodeId]: {
                ...gateNodeState,
                gateHistory: [
                  ...gateNodeState.gateHistory,
                  {
                    decision: "hold",
                    comment: note,
                    timestamp: now,
                    ...boundMeta,
                    resumePoint: `stay paused at gate "${gateNodeId}" (${note})`,
                  },
                ],
              },
            },
            updatedAt: now,
          };
          writeState(stateFile, state);
          process.stdout.write(
            `dagrun: hold recorded at gate "${gateNodeId}" — still paused, nothing advanced\n`,
          );
          releaseLock(homeDir);
          process.exit(0);
        }
        if (v.action === "approve") {
          approveNow = true;
          const c = (req.comment ?? "").trim();
          boundMeta = {
            ...boundMeta,
            ...(c !== "" ? { comment: c } : {}),
            resumePoint: `run ${brief.pendingDecision.approveContinuesTo.join(", ") || "(end)"}`,
          };
        } else if (v.target === gateNodeId) {
          rejectNow = (req.comment ?? "").trim();
          boundMeta = {
            ...boundMeta,
            resumePoint: `re-run "${gateNodeId}" with feedback, then pause again`,
          };
        } else {
          // Amend an ancestor: revise it with the feedback and invalidate everything
          // downstream (including this gate and finished siblings) — no stale evidence,
          // and no publication effect can have happened (this gate was still open).
          const plan = planAmend(workflow, gateNodeId, v.target);
          const tState = state.nodes[plan.revise];
          const tNode = workflow.nodes.find((n) => n.id === plan.revise);
          if (tState === undefined || tNode === undefined) {
            process.stderr.write(
              `dagrun: amend target "${plan.revise}" not in run\n`,
            );
            releaseLock(homeDir);
            process.exit(1);
          }
          const tMax = tNode.gate?.maxIterations ?? 10;
          if (tState.iteration >= tMax) {
            process.stderr.write(
              `dagrun: maxIterations (${tMax}) reached for "${plan.revise}" — cannot amend further\n`,
            );
            releaseLock(homeDir);
            process.exit(1);
          }
          const nodesNext = { ...state.nodes };
          for (const id of plan.reset) {
            const ns = nodesNext[id];
            if (ns === undefined) continue;
            const dir = join(runDir, id);
            archivePriorAttempt(runDir, id, dir);
            rmSync(dir, { recursive: true, force: true });
            mkdirSync(dir, { recursive: true });
            nodesNext[id] = {
              status: "pending",
              artifacts: [],
              iteration: 0,
              cost: ns.cost,
              gateHistory: ns.gateHistory,
              // Earlier executions' timing survives an invalidation.
              ...(ns.attempts !== undefined ? { attempts: ns.attempts } : {}),
              ...(ns.model !== undefined ? { model: ns.model } : {}),
            };
          }
          const n = tState.iteration + 1;
          writeFileSync(
            join(runDir, plan.revise, `feedback-${n}.md`),
            (req.comment ?? "").trim(),
            "utf8",
          );
          nodesNext[plan.revise] = {
            ...tState,
            status: "pending",
            iteration: n,
            gateHistory: [
              ...tState.gateHistory,
              {
                decision: "reject",
                comment: (req.comment ?? "").trim(),
                timestamp: now,
                ...boundMeta,
                invalidated: plan.reset,
                resumePoint: `re-run "${plan.revise}" with feedback, then re-run ${plan.reset.join(", ")} from fresh evidence`,
              },
            ],
          };
          state = {
            ...state,
            nodes: nodesNext,
            status: "running",
            updatedAt: now,
          };
          writeState(stateFile, state);
          process.stdout.write(
            `dagrun: amend — "${plan.revise}" will revise (iteration ${n}); invalidated: ${plan.reset.join(", ")}\n`,
          );
        }
      }
      const amendedAncestor =
        boundMeta.action === "amend" && boundMeta.target !== gateNodeId;

      if (amendedAncestor) {
        // State already rewritten above; fall through to re-run the DAG.
      } else if (rejectNow !== undefined) {
        // Check maxIterations — at the limit, do not auto-revise (spec: terminal choice).
        if (gateNodeState.iteration >= maxIterations) {
          process.stdout.write(
            `dagrun: maxIterations (${maxIterations}) reached for "${gateNodeId}".\n` +
              `  Use --approve to accept as-is, or dagrun abort ${runId} to abort.\n`,
          );
          releaseLock(homeDir);
          process.exit(0);
        }

        // Write feedback file (feedback-N.md where N = iteration count + 1).
        const n = gateNodeState.iteration + 1;
        writeFileSync(
          join(artifactsDir, `feedback-${n}.md`),
          rejectNow,
          "utf8",
        );

        // Reset to pending so DAG re-runs the node with the feedback.
        state = {
          ...state,
          nodes: {
            ...state.nodes,
            [gateNodeId]: {
              ...gateNodeState,
              status: "pending",
              iteration: n,
              gateHistory: [
                ...gateNodeState.gateHistory,
                {
                  decision: "reject",
                  comment: rejectNow,
                  timestamp: new Date().toISOString(),
                  ...boundMeta,
                },
              ],
            },
          },
          status: "running",
          updatedAt: new Date().toISOString(),
        };
        writeState(stateFile, state);
        process.stdout.write(
          `dagrun: rejected — node "${gateNodeId}" will revise (iteration ${n})\n`,
        );
      } else if (approveNow) {
        // Approve: mark done, collect artifacts from disk, continue. A
        // mechanical noPlaceholders violation still fails the node even after
        // human approval — gated nodes always return awaiting-gate, never
        // 'done', from the executor itself (sdk-runner.ts), so this approve
        // transition — not runDag's done-branch — is the only place a gated
        // node's noPlaceholders check is ever reachable (no shipped node
        // declares one today; the wiring is generic). See DECISIONS.md
        // § no-placeholders-gate-approve-wiring.
        const approvedArtifacts = [
          ...(gateNode?.produces ?? []),
          CHANGES_DIFF_FILE,
        ]
          .map((f) => join(artifactsDir, f))
          .filter((p, i, all) => existsSync(p) && all.indexOf(p) === i);
        const approvePlaceholderCheck =
          gateNode !== undefined
            ? checkNoPlaceholders(runDir, gateNodeId, gateNode)
            : { ok: true as const };
        const approveTs = new Date().toISOString();
        state = {
          ...state,
          nodes: {
            ...state.nodes,
            [gateNodeId]: {
              ...gateNodeState,
              ...(approvePlaceholderCheck.ok
                ? { status: "done" as const, artifacts: approvedArtifacts }
                : {
                    status: "failed" as const,
                    error: approvePlaceholderCheck.error,
                    endedAt: approveTs,
                  }),
              gateHistory: [
                ...gateNodeState.gateHistory,
                {
                  decision: "approve",
                  timestamp: approveTs,
                  ...boundMeta,
                },
              ],
            },
          },
          status: "running",
          updatedAt: approveTs,
        };
        writeState(stateFile, state);
        if (approvePlaceholderCheck.ok) {
          process.stdout.write(`dagrun: approved — continuing run\n`);
        } else {
          process.stdout.write(
            `dagrun: approved, but noPlaceholders check failed — ${approvePlaceholderCheck.error}\n`,
          );
        }
      } else {
        // Interactive gate UX — spawn a fresh Claude Code session for review dialogue.
        //
        // The human and a Claude agent review the artifact together over as many turns
        // as needed. /gate-review opens the review; /gate-conclude writes the decision.
        // dagrunner reads gate-decision.md after the claude process exits and routes
        // accordingly (approve / reject / absent = still open).
        //
        // Note: `claude --resume <sdkSessionId>` does NOT work here — the Agent SDK
        // and the interactive Claude Code CLI do not share a session store.
        // See DECISIONS.md § gate-dialogue-ux.

        const primaryProduces = gateNode?.produces?.[0] ?? "artifact";
        const artifactPath = join(artifactsDir, primaryProduces);

        // Paths for the two handshake files.
        const contextFilePath = join(artifactsDir, "gate-context.md");
        const decisionFilePath = join(artifactsDir, "gate-decision.md");

        // Guard: delete any stale decision from a prior iteration.
        if (existsSync(decisionFilePath)) {
          unlinkSync(decisionFilePath);
        }

        // Write gate-context.md so /gate-review can orient the dialogue.
        const artifactContent = existsSync(artifactPath)
          ? readFileSync(artifactPath, "utf8")
          : "(artifact not found)";
        const contextContent = [
          `# Gate context — ${gateNodeId}`,
          ``,
          `**Node:** ${gateNodeId}`,
          `**Run ID:** ${runId}`,
          `**Iteration:** ${gateNodeState.iteration + 1} / ${maxIterations}`,
          `**Artifact path:** ${artifactPath}`,
          `**Gate-decision file:** ${decisionFilePath}`,
          ``,
          `## Artifact`,
          ``,
          artifactContent,
        ].join("\n");
        writeFileSync(contextFilePath, contextContent, "utf8");

        // Print guidance before spawning.
        const isLastIteration =
          gateNodeState.iteration + 1 >= maxIterations - 1;
        process.stdout.write(
          `\ndagrun: gate — node "${gateNodeId}" (iteration ${gateNodeState.iteration + 1}/${maxIterations})\n` +
            (isLastIteration
              ? `⚠  Last iteration — approving continues to the next node; rejecting will force a terminal choice.\n`
              : ``) +
            `dagrun: opening Claude Code for review dialogue...\n` +
            `  → In the session: run /gate-review to start the review\n` +
            `  → When done:       run /gate-conclude to record your decision\n` +
            `  → To exit:         type /exit (not Ctrl-C)\n\n`,
        );

        // Spawn an interactive claude session. spawnSync blocks until the user exits.
        const spawnResult = spawnSync(
          "claude",
          ["--model", MODEL_IDS.sonnet],
          {
            stdio: "inherit",
            cwd: state.worktreePath,
            env: {
              ...process.env,
              DAGRUN_GATE_NODE_ID: gateNodeId,
              DAGRUN_GATE_CONTEXT_FILE: contextFilePath,
              DAGRUN_GATE_DECISION_FILE: decisionFilePath,
            },
          },
        );

        // If claude couldn't launch (e.g. not on PATH), fail loud — never look like success.
        if (spawnResult.error !== undefined) {
          process.stderr.write(
            `dagrun: failed to launch 'claude' — ${spawnResult.error.message}\n` +
              `  Ensure the claude CLI is on PATH and retry: dagrun resume ${runId}\n`,
          );
          releaseLock(homeDir);
          process.exit(1);
        }

        // Read and parse the decision written by /gate-conclude.
        if (!existsSync(decisionFilePath)) {
          process.stdout.write(
            `dagrun: no gate decision recorded — run \`dagrun resume ${runId}\` to review again\n`,
          );
          releaseLock(homeDir);
          process.exit(0);
        }

        const decisionContent = readFileSync(decisionFilePath, "utf8");
        const parsed = parseGateDecision(decisionContent);

        if (parsed === null) {
          process.stdout.write(
            `dagrun: gate-decision.md could not be parsed — run \`dagrun resume ${runId}\` to review again\n`,
          );
          releaseLock(homeDir);
          process.exit(0);
        }

        if (parsed.decision === "approve") {
          await resumeRun({
            ...opts,
            approve: true,
          });
          return;
        } else {
          // reject: pass the consensus feedback body as the rejectComment.
          const comment = parsed.body !== "" ? parsed.body : "rejected";
          await resumeRun({ ...opts, rejectComment: comment });
          return;
        }
      }
    } // closes else (gateNode !== undefined)
  }

  // Re-seed siblings into the worktree and export DAGRUNNER_ROOT so session-start.sh
  // can re-apply them at every node session start. resumeRun is a fresh process —
  // DAGRUNNER_ROOT set in a prior startRun does not survive here.
  {
    const dagrunnerRoot = new URL("../../", import.meta.url).pathname;
    const destClaude = join(state.worktreePath, ".claude");
    seedWorktreeSiblings(dagrunnerRoot, destClaude);
    // resumeRun does not re-seed settings.json, so a worktree seeded before the
    // Java-LSP denylist existed would keep `jdtls: true` — flip just those keys.
    const flipped = denyPluginsInSeededSettings(join(destClaude, "settings.json"));
    if (flipped.length > 0)
      process.stdout.write(`dagrun: disabled Java LSP plugin(s) in this worktree's node settings: ${flipped.join(", ")}\n`);
  }

  // Export PR title prefix before executor/SDK query() so the pr node session inherits it.
  // resumeRun is a fresh process — the env set in startRun does not survive here.
  process.env["DAGRUN_PR_TITLE_PREFIX"] = makePrTitlePrefix(workflow.name);

  // Re-run the DAG engine with the (possibly updated) state.
  const executor = wrapWithPrScan(
    wrapWithChangesDiff(
      (opts.executorFactory ?? makeSDKRunner)(
        config,
        runId,
        runDir,
        state.worktreePath,
        join(homeDir, "store"),
      ),
      state.worktreePath,
      runDir,
      state.baseBranch ?? "main",
    ),
    state.worktreePath,
    runDir,
  );
  const ctx = makeCtx(runDir);
  const result = await runDag(workflow, executor, state, { ctx, stateFile });

  if (!runPrPostProcess(readState(stateFile), runDir, stateFile).ok) {
    releaseLock(homeDir);
    process.stdout.write(`dagrun: run ${runId} failed\n`);
    process.exit(1);
  }

  if (result.status === "paused") {
    releaseLock(homeDir);
    const gateNode = Object.entries(result.nodes).find(
      ([, ns]) => ns.status === "awaiting-gate",
    );
    process.stdout.write(
      `dagrun: re-paused at gate — node "${gateNode?.[0] ?? "unknown"}"\n`,
    );
    announcePause(runId, runDir, stateFile, workflow, config);
  } else {
    releaseLock(homeDir);
    process.stdout.write(`dagrun: run ${runId} ${result.status}\n`);
    if (result.status === "failed") process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// runPrPostProcess — push branch + open draft PR outside the agent session
// ---------------------------------------------------------------------------

/**
 * After the pr node's agent session exits, push the feature branch and create
 * a draft PR using Node.js, outside the agent's own session. This dates from
 * when the filesystem sandbox was active and `gh` (Go binary) hit a TLS
 * certificate error under the sandbox's network proxy — Go's TLS stack didn't
 * trust the proxy certificate, while Node.js and macOS-native tools used the
 * keychain correctly. `sandbox.enabled` has been false since commit 3015634
 * (no proxy exists today), so that specific TLS failure no longer applies —
 * but pushing deterministically from Node.js rather than trusting the agent
 * to construct the right git/gh invocation is still the right design, so this
 * has not been reverted to an in-session `gh` call. Not yet re-verified
 * whether `gh`/`git push` now also work fine from inside the agent's own
 * Bash tool without the sandbox's proxy in the way.
 *
 * Reads pr-meta.json for the branch and title written by the agent.
 * Writes prUrl back to pr-meta.json on success, pr-error.txt on push/gh failure.
 * Idempotent — skips if prUrl is already set.
 *
 * Fails LOUD when the deliverables themselves are missing/unparseable: the pr
 * node is marked `failed` (state.json error, pr/pr-error.txt, node.finished
 * event), the run `failed`, and the caller gets `{ok:false}` and must exit
 * nonzero — see the four call sites. Push/`gh` failures keep their existing
 * softer contract (pr-error.txt + message, node stays done): the deliverables
 * are intact and a manual command is printed; the smokes pin that behaviour.
 */
export function runPrPostProcess(
  state: RunState,
  runDir: string,
  stateFile: string,
): { ok: true } | { ok: false; error: string } {
  const prNodeState = state.nodes["pr"];
  if (prNodeState?.status !== "done") return { ok: true };

  // Primary locations (correct): runs/<id>/pr/body.md and pr-meta.json.
  // Fallback locations (miswrite): agent used $DAGRUN_RUN_DIR instead of
  // $DAGRUN_ARTIFACTS and wrote to the run dir root. Accept both so the
  // post-process still fires even when the agent got the path wrong.
  const metaPath = existsSync(join(runDir, "pr", "pr-meta.json"))
    ? join(runDir, "pr", "pr-meta.json")
    : existsSync(join(runDir, "pr-meta.json"))
      ? join(runDir, "pr-meta.json")
      : "";
  const bodyPath = existsSync(join(runDir, "pr", "body.md"))
    ? join(runDir, "pr", "body.md")
    : existsSync(join(runDir, "body.md"))
      ? join(runDir, "body.md")
      : "";

  // Fail loud (CLAUDE.md): an approved pr gate whose deliverables are missing
  // or unreadable must NOT look like a finished run. Run 51496-1: the pr node
  // wrote both files to <worktree>/.dagrun-pr-output/, this function silently
  // returned, the run reported "done" and nothing was ever pushed.
  const failPr = (reason: string): { ok: false; error: string } => {
    const stray = join(state.worktreePath, ".dagrun-pr-output");
    const error =
      `pr deliverables not usable: ${reason}. Expected ${join(runDir, "pr", "body.md")} ` +
      `and ${join(runDir, "pr", "pr-meta.json")} (valid JSON).` +
      (existsSync(stray)
        ? ` Found a stray ${stray} in the worktree — the pr node wrote its output there instead of $DAGRUN_ARTIFACTS.`
        : "") +
      ` Nothing was pushed and no PR was created. Re-run the pr node: dagrun rerun ${state.runId} pr`;
    const errorPath = join(runDir, "pr", "pr-error.txt");
    try {
      mkdirSync(join(runDir, "pr"), { recursive: true });
      writeFileSync(errorPath, error + "\n", "utf8");
    } catch {
      // the state.json error below is the authoritative record
    }
    const now = new Date().toISOString();
    writeState(stateFile, {
      ...state,
      status: "failed",
      updatedAt: now,
      nodes: {
        ...state.nodes,
        pr: { ...prNodeState, status: "failed", error, endedAt: now },
      },
    });
    process.stderr.write(`dagrun: ${error}\n`);
    return { ok: false, error };
  };

  const missing = [
    ...(bodyPath === "" ? ["body.md"] : []),
    ...(metaPath === "" ? ["pr-meta.json"] : []),
  ];
  if (missing.length > 0) return failPr(`missing ${missing.join(" and ")}`);

  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<
      string,
      unknown
    >;
  } catch (e) {
    return failPr(
      `${metaPath} is not valid JSON (${e instanceof Error ? e.message : String(e)})`,
    );
  }

  if (typeof meta["prUrl"] === "string" && meta["prUrl"] !== "") return { ok: true };

  const worktreePath = state.worktreePath;
  const title =
    typeof meta["title"] === "string" ? meta["title"] : state.branch;
  const errorPath = join(runDir, "pr", "pr-error.txt");

  // Push the branch (idempotent — may already be done from a prior attempt).
  try {
    execSync(`git -C "${worktreePath}" push origin HEAD`, { stdio: "pipe" });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    writeFileSync(errorPath, `git push failed: ${msg}\n`);
    process.stdout.write(`dagrun: git push failed — see ${errorPath}\n`);
    return { ok: true }; // publication failure is surfaced via pr-error.txt (existing contract, smoke-pinned)
  }

  // Create the draft PR, targeting the run's base branch (supports hotfix branches).
  const baseBranch = state.baseBranch ?? "main";
  try {
    const url = execSync(
      `gh pr create --draft --title ${JSON.stringify(title)} --body-file "${bodyPath}" --base ${JSON.stringify(baseBranch)}`,
      { cwd: worktreePath, encoding: "utf8" },
    ).trim();
    meta["prUrl"] = url;
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
    process.stdout.write(`dagrun: draft PR created: ${url}\n`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    writeFileSync(errorPath, `gh pr create failed: ${msg}\n`);
    process.stdout.write(`dagrun: PR creation failed — see ${errorPath}\n`);
    process.stdout.write(
      `  Manual: cd "${worktreePath}" && gh pr create --draft --title ${JSON.stringify(title)} --body-file "${bodyPath}" --base ${JSON.stringify(baseBranch)}\n`,
    );
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// listRuns — enumerate all run state files under <homeDir>/runs/
// ---------------------------------------------------------------------------

export function listRuns(
  homeDir: string,
): Array<{ runId: string; status: string; updatedAt: string }> {
  const runsDir = join(homeDir, "runs");
  if (!existsSync(runsDir)) return [];

  const entries = readdirSync(runsDir, { withFileTypes: true });
  const results: Array<{ runId: string; status: string; updatedAt: string }> =
    [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const stateFile = join(runsDir, entry.name, "state.json");
    if (!existsSync(stateFile)) continue;
    try {
      const s = readState(stateFile);
      results.push({
        runId: s.runId,
        status: s.status,
        updatedAt: s.updatedAt,
      });
    } catch {
      // Corrupt state — skip.
    }
  }

  return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// ---------------------------------------------------------------------------
// archivePriorAttempt — preserve a node's artifacts across a rerun's wipe
// ---------------------------------------------------------------------------

/**
 * Before `rerunNode` wipes `<runDir>/<nodeId>/` to give the new attempt a
 * clean slate, move whatever is already there to
 * `<runDir>/<nodeId>-attempts/attempt-<N>/` (N = next sequential number)
 * instead of deleting it outright.
 *
 * Without this, a node's transcript.log/reflections.md/burn.json only ever
 * reflect the LAST attempt — every prior failure's evidence is destroyed by
 * the next rerun. On a node that retries repeatedly (e.g. a node that depends on a
 * flaky external service), that's the only record of why earlier attempts
 * failed, and it was gone by the time anyone went looking. See
 * DECISIONS.md § rerun-artifact-archiving.
 *
 * No-op if `artifactsDir` doesn't exist or is empty — nothing to preserve.
 */
export function archivePriorAttempt(
  runDir: string,
  nodeId: string,
  artifactsDir: string,
): void {
  if (!existsSync(artifactsDir)) return;
  if (readdirSync(artifactsDir).length === 0) return;

  const attemptsDir = join(runDir, `${nodeId}-attempts`);
  mkdirSync(attemptsDir, { recursive: true });

  const existingAttempts = readdirSync(attemptsDir).filter((f) =>
    /^attempt-\d+$/.test(f),
  );
  const nextN =
    existingAttempts.length > 0
      ? Math.max(
          ...existingAttempts.map((f) =>
            parseInt(f.slice("attempt-".length), 10),
          ),
        ) + 1
      : 1;

  renameSync(artifactsDir, join(attemptsDir, `attempt-${nextN}`));
}

// ---------------------------------------------------------------------------
// archiveInterruptedNodeArtifacts — resumeRun's half of the same gap
// ---------------------------------------------------------------------------

/**
 * For every node that `resetInterruptedNodes` just reset from an interrupt-
 * reconciled `failed` back to `pending` (i.e. `stateBefore.nodes[id].status
 * === "failed"` and `stateAfter.nodes[id].status === "pending"`), archive its
 * artifacts directory via `archivePriorAttempt` (same mechanism `rerunNode`
 * uses) and give it a clean, empty directory to re-execute into.
 *
 * Without this, `resumeRun`'s crash-recovery retry re-executed a node into
 * the SAME artifacts directory `rerunNode` always wipes-or-archives first —
 * a node's session-level writers (`transcript.log`/`burn.json`, both
 * `writeFileSync`, which truncates) silently overwrote the interrupted
 * attempt's partial output, while append-only writers (`reflections.md` via
 * the SessionEnd hook) duplicated onto it instead. Empirically found via 10
 * of 105 byte-identical duplicate entries in `store/reflection-log.jsonl`
 * across three runs, none of which had a `-attempts/` dir (ruling out
 * `rerunNode` as the cause — see DECISIONS.md § resume-interrupt-artifact-
 * archiving).
 *
 * No-op for any node whose status did not transition failed -> pending
 * between the two states (ordinary failures, already-done nodes, etc).
 */
export function archiveInterruptedNodeArtifacts(
  runDir: string,
  stateBefore: RunState,
  stateAfter: RunState,
): void {
  for (const [id, ns] of Object.entries(stateAfter.nodes)) {
    const prev = stateBefore.nodes[id];
    if (ns.status !== "pending" || prev?.status !== "failed") continue;
    const artifactsDir = join(runDir, id);
    archivePriorAttempt(runDir, id, artifactsDir);
    rmSync(artifactsDir, { recursive: true, force: true });
    mkdirSync(artifactsDir, { recursive: true });
  }
}

// ---------------------------------------------------------------------------
// rerunNode — re-execute a single node against an existing run's worktree
// ---------------------------------------------------------------------------

/**
 * Re-execute a single workflow node in isolation, using the existing worktree
 * and run directory. Useful for testing node prompt changes or recovering from
 * a failed node without restarting the whole workflow.
 *
 * Lock discipline: rerunNode does NOT acquire the run lock — it is a debug/
 * recovery tool. Ensure no other dagrun process is running the same run.
 *
 * On completion the node's entry in state.json is updated to reflect the new
 * result, so `dagrun resume <run-id>` can continue the DAG from there.
 */
export async function rerunNode(opts: {
  runId: string;
  nodeId: string;
  homeDir: string;
  config: DagrunnerConfig;
  executorFactory?: ExecutorFactory;
  /**
   * TEST seam (same as resumeRun's): resolve the run against this workflow instead of the
   * shipped one named by state.workflow — lets tests rerun a node of a tiny custom workflow
   * (`when` / `optional` siblings) that no shipped workflow has. Real callers never pass it.
   */
  workflow?: Workflow;
}): Promise<void> {
  const { runId, nodeId, homeDir, config } = opts;
  const runDir = join(homeDir, "runs", runId);
  const stateFile = join(runDir, "state.json");

  if (!existsSync(stateFile)) {
    process.stderr.write(`dagrun: run "${runId}" not found at ${stateFile}\n`);
    process.exit(1);
  }

  const state = readState(stateFile);
  // Before ANY side effect: the re-seed below, the attempt archive and the artifact
  // wipe all assume the adopted worktree still exists (see assertRunWorktreeExists).
  assertRunWorktreeExists(state, config.DEVHARNESS_SRC);
  const workflow = opts.workflow ?? workflowFromState(state);
  const node = workflow.nodes.find((n) => n.id === nodeId);

  if (node === undefined) {
    const available = workflow.nodes.map((n) => n.id).join(", ");
    process.stderr.write(
      `dagrun: node "${nodeId}" not found in workflow "${state.workflow}".\n` +
        `  Available nodes: ${available}\n`,
    );
    process.exit(1);
  }

  const worktreePath = state.worktreePath;
  const artifactsDir = join(runDir, nodeId);

  // Re-seed .claude/ so any changes to commands, hooks, or settings-seed.ts
  // take effect without needing a new full run (e.g. allowedDomains fixes).
  const dagrunnerRoot = new URL("../../", import.meta.url).pathname;
  const destClaude = join(worktreePath, ".claude");
  const srcCommands = join(dagrunnerRoot, "payload", "commands");
  const srcHooks = join(dagrunnerRoot, ".claude", "hooks");
  const srcAgents = join(dagrunnerRoot, "payload", "agents");
  if (existsSync(srcCommands))
    cpSync(srcCommands, join(destClaude, "commands"), { recursive: true });
  if (existsSync(srcHooks))
    cpSync(srcHooks, join(destClaude, "hooks"), { recursive: true });
  if (existsSync(srcAgents))
    cpSync(srcAgents, join(destClaude, "agents"), { recursive: true });

  // Re-seed siblings and export DAGRUNNER_ROOT (rerunNode is a fresh process).
  seedWorktreeSiblings(dagrunnerRoot, destClaude);

  const seededSettings = buildSeededSettings({
    runDir,
    homeDir: homedir(),
    tmpDir: tmpdir(),
    passthrough: readSourcePassthrough(config.DEVHARNESS_SRC),
    ...(config.claudeConfigDir !== undefined
      ? { claudeConfigDir: config.claudeConfigDir }
      : {}),
    workProfileMcpServers: readWorkProfileMcpServers(
      config.claudeConfigDir ?? join(homedir(), ".claude"),
      worktreePath,
    ),
    devharnessSrc: config.DEVHARNESS_SRC,
    dagrunnerHome: homeDir,
  });
  writeFileSync(
    join(destClaude, "settings.json"),
    JSON.stringify(seededSettings, null, 2),
    "utf8",
  );

  // Archive the previous attempt's artifacts (transcript.log/reflections.md/
  // burn.json/etc) before wiping, so a node that fails repeatedly stays
  // diagnosable across retries instead of only ever showing the last one.
  archivePriorAttempt(runDir, nodeId, artifactsDir);

  // Wipe previous artifacts so the node starts clean.
  rmSync(artifactsDir, { recursive: true, force: true });
  mkdirSync(artifactsDir, { recursive: true });

  process.stdout.write(
    `dagrun: rerunning node "${nodeId}" in run "${runId}"\n` +
      `  Worktree: ${worktreePath}\n` +
      `  Artifacts: ${artifactsDir}\n`,
  );

  // Export PR title prefix before executor/SDK query() so the pr node session inherits it.
  process.env["DAGRUN_PR_TITLE_PREFIX"] = makePrTitlePrefix(state.workflow);

  const executor = (opts.executorFactory ?? makeSDKRunner)(
    config,
    runId,
    runDir,
    worktreePath,
    join(homeDir, "store"),
  );
  const execCtx: ExecutionCtx = { runDir, artifactsDir, worktreePath };
  const result = await executor(nodeId, node, execCtx);

  // Build the updated node state — mirror what runDag does.
  const now = new Date().toISOString();
  const prev = state.nodes[nodeId] ?? {
    status: "pending" as NodeStatus,
    artifacts: [],
    iteration: 0,
    cost: 0,
    gateHistory: [],
  };

  let newStatus: NodeStatus;
  let updates: Partial<NodeState>;

  if (result.status === "done") {
    const missing = (node.produces ?? []).filter(
      (f) => !existsSync(join(runDir, nodeId, f)),
    );
    if (missing.length > 0) {
      newStatus = "failed";
      updates = {
        status: newStatus,
        error: `produces contract violated — missing: ${missing.join(", ")}`,
        endedAt: now,
      };
    } else {
      const gateCheck = checkOutcomeGate(runDir, nodeId, node);
      if (!gateCheck.ok) {
        newStatus = "failed";
        updates = {
          status: newStatus,
          error: gateCheck.error,
          endedAt: now,
        };
      } else {
        const placeholderCheck = checkNoPlaceholders(runDir, nodeId, node);
        if (!placeholderCheck.ok) {
          newStatus = "failed";
          updates = {
            status: newStatus,
            error: placeholderCheck.error,
            endedAt: now,
          };
        } else {
          newStatus = "done";
          // rerun never resumes a session (execCtx has no sessionId) → always a
          // NEW session: its cumulative cost ADDS to what the node accrued before.
          const acc = accrueSessionCost(prev, undefined, result);
          updates = {
            status: newStatus,
            artifacts: result.artifacts,
            cost: acc.cost,
            priorSessionsCost: acc.priorSessionsCost,
            sessionId: result.sessionId,
            endedAt: now,
          };
        }
      }
    }
  } else if (result.status === "awaiting-gate") {
    newStatus = "awaiting-gate";
    const acc = accrueSessionCost(prev, undefined, result);
    updates = {
      status: newStatus,
      iteration: result.iteration,
      sessionId: result.sessionId,
      cost: acc.cost,
      priorSessionsCost: acc.priorSessionsCost,
      endedAt: now,
    };
  } else {
    newStatus = "failed";
    updates = {
      status: newStatus,
      error: result.error,
      endedAt: now,
    };
  }

  // The node has run now: a "skipped because blocked" marker from the sweep is stale on it.
  const { skipReason: _staleSkip, ...prevRest } = prev;
  let updatedState: RunState = {
    ...state,
    updatedAt: now,
    nodes: {
      ...state.nodes,
      // pinnedModelOf: the rerun executed under THIS build's pin — record it (same as runDag).
      [nodeId]: { ...prevRest, ...pinnedModelOf(node), ...updates },
    },
  };
  // The node may have finished now: whatever the end-of-run sweep skipped ONLY because it
  // had not (skipReason "blocked-dependency") goes back to pending so `resume` runs it,
  // instead of ending the run `done` with review/fix/pr still skipped. A node that failed
  // again keeps them skipped (still accurately blocked). Their leftover artifacts are
  // archived, like this node's own just above. See DECISIONS.md §
  // rerun-reenables-blocked-dependents.
  if (newStatus !== "failed") {
    const reenabled = reenableBlockedDependents(workflow, updatedState, nodeId);
    for (const id of reenabled.reset) {
      archivePriorAttempt(runDir, id, join(runDir, id));
    }
    if (reenabled.reset.length > 0) {
      process.stdout.write(
        `dagrun: re-enabled ${reenabled.reset.join(", ")} (skipped only because "${nodeId}" had not finished)\n`,
      );
    }
    updatedState = reenabled.state;
  }
  writeState(stateFile, updatedState);
  const prPost = runPrPostProcess(updatedState, runDir, stateFile);
  if (!prPost.ok) {
    // rerunNode holds no run lock (debug tool) — just report and exit nonzero.
    process.stdout.write(`dagrun: node "${nodeId}" rerun → failed\n`);
    process.exit(1);
  }

  process.stdout.write(`dagrun: node "${nodeId}" rerun → ${newStatus}\n`);
  if (newStatus === "done" || newStatus === "awaiting-gate") {
    process.stdout.write(`  To continue: dagrun resume ${runId}\n`);
  }
}

// ---------------------------------------------------------------------------
// scaffoldRun — create an isolated run for a single node with deps pre-done
// ---------------------------------------------------------------------------

/**
 * Create a scaffold run for a single DAG node in isolation.
 *
 * This lets a developer test one node without running the full pipeline:
 *   1. Adopts an existing worktree (like startRun — never creates one) and
 *      creates a fresh run dir for it
 *   2. Writes state.json with all transitive deps marked "done", target "pending"
 *   3. Optionally copies mock artifacts into dep dirs
 *   4. Prints the run ID and the `dagrun rerun` command to execute the node
 *
 * The scaffold run is written `paused`, which is non-terminal: it keeps the
 * worktree claimed (a later `dagrun start` there is refused) until it is
 * `dagrun abort`ed.
 *
 * Lock discipline: scaffoldRun does NOT acquire the run lock — like rerunNode,
 * it is a debug/developer tool. The node is run via `dagrun rerun` which also
 * does not acquire the lock.
 */
export async function scaffoldRun(opts: {
  nodeId: string;
  homeDir: string;
  config: DagrunnerConfig;
  /** The existing worktree to adopt (explicit; the CLI resolves --worktree / git toplevel of cwd). */
  worktreePath: string;
  /** Optional dir whose contents are cpSync'd into runDir (structure: <mocksDir>/<depNodeId>/<file>) */
  mocksDir?: string;
}): Promise<void> {
  const { nodeId, homeDir, config, mocksDir } = opts;

  // Step 1: Load workflow and find the target node. Fail loud if not found.
  const workflow = featureWorkflow;
  const node = workflow.nodes.find((n) => n.id === nodeId);
  if (node === undefined) {
    const available = workflow.nodes.map((n) => n.id).join(", ");
    process.stderr.write(
      `dagrun scaffold: node "${nodeId}" not found in workflow "feature".\n` +
        `  Available nodes: ${available}\n`,
    );
    process.exit(1);
  }

  // Step 2: Adopt the worktree before any side effect. A scaffold has no plan,
  // hence no base_branch frontmatter: the base is "main" (state.baseBranch absent).
  const { worktreePath, branch: branchName } = validateAdoptedWorktree({
    worktreePath: opts.worktreePath,
    devharnessSrc: config.DEVHARNESS_SRC,
    baseBranch: "main",
    homeDir,
  });

  // Step 3: Generate run ID and paths.
  const runId = `scaffold-${nodeId}-${Date.now()}`;
  const runDir = join(homeDir, "runs", runId);

  // Step 4: Create run dir.
  mkdirSync(runDir, { recursive: true });

  // Step 6: Seed .claude/ into the worktree (same pattern as rerunNode).
  const dagrunnerRoot = new URL("../../", import.meta.url).pathname;
  const destClaude = join(worktreePath, ".claude");
  mkdirSync(join(destClaude, "commands"), { recursive: true });
  mkdirSync(join(destClaude, "hooks"), { recursive: true });
  mkdirSync(join(destClaude, "agents"), { recursive: true });
  const srcCommands = join(dagrunnerRoot, "payload", "commands");
  const srcHooks = join(dagrunnerRoot, ".claude", "hooks");
  const srcAgents = join(dagrunnerRoot, "payload", "agents");
  if (existsSync(srcCommands))
    cpSync(srcCommands, join(destClaude, "commands"), { recursive: true });
  if (existsSync(srcHooks))
    cpSync(srcHooks, join(destClaude, "hooks"), { recursive: true });
  if (existsSync(srcAgents))
    cpSync(srcAgents, join(destClaude, "agents"), { recursive: true });

  seedWorktreeSiblings(dagrunnerRoot, destClaude);

  const seededSettings = buildSeededSettings({
    runDir,
    homeDir: homedir(),
    tmpDir: tmpdir(),
    passthrough: readSourcePassthrough(config.DEVHARNESS_SRC),
    ...(config.claudeConfigDir !== undefined
      ? { claudeConfigDir: config.claudeConfigDir }
      : {}),
    workProfileMcpServers: readWorkProfileMcpServers(
      config.claudeConfigDir ?? join(homedir(), ".claude"),
      worktreePath,
    ),
    devharnessSrc: config.DEVHARNESS_SRC,
    dagrunnerHome: homeDir,
  });
  writeFileSync(
    join(destClaude, "settings.json"),
    JSON.stringify(seededSettings, null, 2),
    "utf8",
  );

  // Step 7: Compute transitive deps of nodeId via BFS over dependsOn.
  const transitiveDeps = new Set<string>();
  const queue: string[] = [...(node.dependsOn ?? [])];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const depId = queue.shift()!;
    if (visited.has(depId)) continue;
    visited.add(depId);
    transitiveDeps.add(depId);
    const depNode = workflow.nodes.find((n) => n.id === depId);
    for (const grandDep of depNode?.dependsOn ?? []) {
      if (!visited.has(grandDep)) queue.push(grandDep);
    }
  }

  // Step 8: Build node states — reuse makeInitialNodeStates for correct typing,
  // then flip transitive deps to "done". Target + rest stay "pending".
  const nodes = makeInitialNodeStates(workflow);
  for (const depId of transitiveDeps) {
    const existing = nodes[depId];
    if (existing !== undefined) {
      nodes[depId] = {
        ...existing,
        status: "done",
        artifacts: [],
        iteration: 0,
        cost: 0,
        gateHistory: [],
      };
    }
  }

  const now = new Date().toISOString();
  const state: RunState = {
    runId,
    workflow: "feature",
    createdAt: now,
    updatedAt: now,
    status: "paused",
    worktreePath,
    branch: branchName,
    worktreeOrigin: "adopted",
    sourcePlanPath: "",
    nodes,
  };

  const stateFile = join(runDir, "state.json");
  writeState(stateFile, state);

  // Step 9: Create artifact dirs for each dep node.
  for (const depId of transitiveDeps) {
    mkdirSync(join(runDir, depId), { recursive: true });
  }

  // Step 10: Copy mock artifacts if provided.
  if (mocksDir !== undefined) {
    if (existsSync(mocksDir)) {
      cpSync(mocksDir, runDir, { recursive: true });
    } else {
      process.stderr.write(
        `dagrun scaffold: warning — --mocks dir "${mocksDir}" does not exist; skipping mock copy\n`,
      );
    }
  }

  // Step 11: Print summary.
  const depList = Array.from(transitiveDeps);
  const mockHints = depList
    .map((depId) => {
      const depNode = workflow.nodes.find((n) => n.id === depId);
      const produces = depNode?.produces ?? [];
      const suffix = produces.length > 0 ? `  <- ${produces.join(", ")}` : "";
      return `  ${join(runDir, depId)}/${suffix}`;
    })
    .join("\n");

  process.stdout.write(
    `dagrun: scaffold run created: ${runId}\n` +
      `  Worktree: ${worktreePath}  (adopted, branch: ${branchName})\n` +
      `  Artifacts dir: ${runDir}\n` +
      `\n` +
      `Dep mock locations (place files here before rerunning):\n` +
      (mockHints.length > 0 ? `${mockHints}\n` : `  (no deps)\n`) +
      `\n` +
      `To run the node:\n` +
      `  dagrun rerun ${runId} ${nodeId}\n`,
  );
}
