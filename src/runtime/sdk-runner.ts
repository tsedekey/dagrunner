/**
 * sdk-runner.ts — real SDK node executor (NodeExecutor interface).
 *
 * Key contracts:
 *   1. applyNodeEnv MUST be called BEFORE query() so hooks inherit env.
 *   2. Gated nodes ALWAYS return awaiting-gate (not done) after the query
 *      completes — the human approve step marks them done in run-engine.ts.
 *   3. On resume (ctx.sessionId set) + feedback present, feed feedback as the
 *      next user turn so Claude revises with full session memory (Theme 5).
 *   4. Structured output (outputSchema nodes) is written from SDK structured_output
 *      deterministically by the runner, not by the node itself.
 */

import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import {
  appendFileSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import type {
  NodeExecutor,
  NodeExecResult,
  ExecutionCtx,
} from "./mock-executor.js";
import type { Node } from "../core/types.js";
import { MODEL_IDS } from "../core/models.js";
import type { DagrunnerConfig } from "../config/xdg.js";
import { applyNodeEnv, buildNodeEnv } from "./launcher.js";
import { readWorkProfileMcpServers } from "../config/settings-seed.js";
import { buildBurn, isBurnDocOk, type BurnDocOk } from "./burn.js";
import { computeIntraNode } from "./intra-node.js";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Collect full paths for node.produces files that exist on disk. */
function collectArtifacts(artifactsDir: string, produces: string[]): string[] {
  return produces
    .map((f) => join(artifactsDir, f))
    .filter((p) => existsSync(p));
}

/** Print a one-line progress update for a running node. */
function logProgress(nodeId: string, line: string): void {
  process.stdout.write(`[${nodeId}] ${line}\n`);
}

/** Truncate a string to maxLen chars, appending … if cut. */
function trunc(s: string, maxLen = 80): string {
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
}

// ---------------------------------------------------------------------------
// selectPermissionMode
// ---------------------------------------------------------------------------

/**
 * Select the SDK permissionMode for a node execution.
 *
 * Attended runs keep prompts on (acceptEdits) so the human can answer.
 * Night-mode runs bypass prompts (bypassPermissions) so they don't hang
 * at 3am waiting for a maven/bash approval — but the safety boundary
 * (Bash allow/deny list + deny-guard hook) is set independently in the
 * seeded settings.json and is unaffected by this selection.
 *
 * Two distinct concepts that must NOT be conflated:
 *   - permissionMode: controls whether Claude Code shows prompt dialogs.
 *   - Bash allow/deny list + deny-guard hook: the hook-enforced mutation
 *     boundary (there is no filesystem sandbox — sandbox.enabled has been
 *     false since commit 3015634 and the key was removed from
 *     buildSeededSettings entirely; see DECISIONS.md
 *     § verify-autonomy-remove-election).
 * Bypassing prompts (night) leaves the boundary intact.
 */
export function selectPermissionMode(
  nightMode?: boolean,
): "bypassPermissions" | "acceptEdits" {
  return nightMode === true ? "bypassPermissions" : "acceptEdits";
}

// ---------------------------------------------------------------------------
// buildBaseQueryOptions
// ---------------------------------------------------------------------------

/**
 * Build the base SDK `query()` options shared by every node session.
 *
 * `disallowedTools: ["ScheduleWakeup"]` is unconditional, for every node —
 * not just verify, not gated by node.allowedTools. Every dagrunner node
 * session is a single one-shot `query()` call (see the module-level comment
 * above): `applyNodeEnv` → `query({ prompt, options })` → `for await` drains
 * the stream to completion → the caller returns. Nothing external ever
 * resumes a node's session. ScheduleWakeup persists a durable wakeup for an
 * EXTERNAL scheduler to fire the /loop skill later — a mechanism dagrunner
 * never wires up and never will. Real-run evidence (run 54177-1, verify
 * node): the SDK auto-backgrounds a long-running Bash command, the model
 * called ScheduleWakeup expecting to be "notified" and ended its turn —
 * query() just returned, burning ~28 minutes/~$4.58 with no artifacts ever
 * written (see DECISIONS.md § verify-scheduleawakeup-incompatibility). Confirmed
 * via node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts: disallowedTools
 * "removes [the tool] from the model's context" (not a mere permission-prompt
 * denial) and wins over allowedTools.
 */
export function buildBaseQueryOptions(
  worktreePath: string,
  nightMode?: boolean,
): Options {
  return {
    cwd: worktreePath,
    permissionMode: selectPermissionMode(nightMode),
    settingSources: ["project"],
    systemPrompt: { type: "preset", preset: "claude_code" },
    disallowedTools: ["ScheduleWakeup"],
  };
}

// ---------------------------------------------------------------------------
// applyNodeOptions
// ---------------------------------------------------------------------------

/**
 * Map a Node's declarative config onto an already-built base `Options`
 * object, mutating and returning it. Pure and side-effect-free (no ctx/config
 * dependency) — deliberately extracted from `sdkRunner`'s closure so the
 * node→options mapping (model/allowedTools/maxBudget/outputSchema/effort) is
 * unit-testable without mocking the SDK's `query()`, mirroring the existing
 * `buildBaseQueryOptions` extraction pattern.
 *
 * `resume`, `mcpServers`, and env/process.env side effects are deliberately
 * NOT here — they depend on `ctx`/`config` and stay in `sdkRunner` itself.
 *
 * exactOptionalPropertyTypes-safe: only ever assigns a key when the source
 * value is defined — never `key: undefined`.
 */
export function applyNodeOptions(options: Options, node: Node): Options {
  if (node.model !== undefined) {
    options.model = MODEL_IDS[node.model];
  }
  // else: omit model → SDK default (unpinned)

  if (node.allowedTools !== undefined) {
    options.allowedTools = node.allowedTools;
  }
  if (node.maxBudget !== undefined) {
    options.maxBudgetUsd = node.maxBudget;
  }
  if (node.outputSchema !== undefined) {
    options.outputFormat = {
      type: "json_schema",
      schema: node.outputSchema,
    };
  }
  if (node.effort !== undefined) {
    options.effort = node.effort;
  }

  return options;
}

// ---------------------------------------------------------------------------
// Node prompt assembly
// ---------------------------------------------------------------------------

/**
 * The fixed "Run environment" block appended to EVERY node prompt. The engine
 * knows the literal absolute paths (ctx.artifactsDir etc.), so nodes must not
 * have to discover them: run 51496-1 logged 46 permission_denied events, most
 * of them nodes probing `$DAGRUN_*` via expansion/process-substitution, and the
 * pr node wrote its deliverables into the worktree because the old prompts told
 * it no literal path was obtainable. Paths only — never env values or secrets.
 */
export function buildRunEnvironmentBlock(
  ctx: ExecutionCtx,
  worktreePath: string,
): string {
  return [
    "<run-environment>",
    "Literal absolute paths for this node session. Use them exactly as written (substitute them for <artifactsDir>/<runDir>/<worktree>/<runId> in your instructions); never use a shell variable for them and never print or discover environment variables.",
    `- artifactsDir (write ALL your output artifacts here, using the Write tool with this exact path or a heredoc redirect to it): ${ctx.artifactsDir}`,
    `- runDir (READ-ONLY; upstream nodes' artifacts are at <runDir>/<node>/<file>): ${ctx.runDir}`,
    `- worktree (your cwd: the repo checkout you work in): ${worktreePath}`,
    `- runId: ${basename(ctx.runDir)}`,
    "</run-environment>",
  ].join("\n");
}

/**
 * The fixed "Session rules" block appended after the run-environment block to
 * EVERY node prompt — the one place the one-shot-session rules live (payload
 * commands must not repeat them; a test enforces that).
 *
 * Why: a node is a single query() call. Ending a turn closes the session and
 * Claude Code kills every background task (runs 54177-1, 154-1, 70863-1: the
 * node wrote no artifacts and failed "produces contract violated"). The
 * stop-background Stop hook is the structural guard; this block tells the model
 * how to behave so the guard never has to fire. TaskOutput no longer exists —
 * Monitor / Read of the task's output file is how a background task is awaited.
 * The log-file command shape keeps Maven's own exit code visible: a pipe into
 * tail or grep reports the pipe's status (run 70863-1 saw "exit code 0" from a
 * build that had failed), and `echo "exit=$?"` is not allow-listed.
 */
export function buildSessionRulesBlock(ctx: ExecutionCtx): string {
  const log = `${ctx.artifactsDir}/mvn.log`;
  return [
    "<session-rules>",
    "This session is one-shot: when you end your turn it closes, nothing ever resumes it, and every background task is killed. A Stop hook refuses to let you end a turn while a background task runs.",
    '- Run long commands in the foreground and set the Bash "timeout" parameter to 600000 (10 minutes, the maximum).',
    "- If a task is running in the background anyway, wait for it in this same turn with Monitor, or Read its output file, until it finishes. Stop one you no longer need with TaskStop. Never end your turn expecting a notification; ScheduleWakeup is not available.",
    `- Keep the real exit code visible. Send build and test output to a file and read it in a second call: \`./mvnw <goal> -q > ${log} 2>&1\`, then \`tail -n 80 ${log}\`. Never pipe a build or test command into tail or grep: the pipe hides a failed build as success. If the redirect is refused, run the command bare (with -q) and read its exit code from the tool result, which is shown for a failure; still do not pipe it.`,
    "</session-rules>",
  ].join("\n");
}

/**
 * Assemble the prompt for one node execution.
 *   first run:   `<command> <run-environment block>` — the block rides as the
 *                slash command's arguments (single space after the command so
 *                the command name still parses; every node command interpolates
 *                $ARGUMENTS so delivery does not depend on Claude Code appending
 *                trailing text — enforced by a payload test).
 *   gate resume: the latest feedback-N.md as the next user turn so Claude
 *                revises with full session memory (Theme 5), then the block.
 */
export function buildNodePrompt(
  node: Node,
  ctx: ExecutionCtx,
  worktreePath: string,
): string {
  const env = `${buildRunEnvironmentBlock(ctx, worktreePath)}\n\n${buildSessionRulesBlock(ctx)}`;
  if (ctx.sessionId !== undefined && ctx.sessionId !== "") {
    const feedbacks = readdirSync(ctx.artifactsDir)
      .filter((f) => /^feedback-\d+\.md$/.test(f))
      .sort();
    const latest = feedbacks[feedbacks.length - 1];
    if (latest !== undefined) {
      const feedbackText = readFileSync(join(ctx.artifactsDir, latest), "utf8").trim();
      const revisionBody =
        node.revisionInstruction !== undefined
          ? node.revisionInstruction.replace(/\{artifactsDir\}/g, ctx.artifactsDir)
          : // Default: rewrite the primary artifact completely.
            `Incorporate this feedback and rewrite ${join(ctx.artifactsDir, node.produces?.[0] ?? "artifact")} completely with the changes applied.`;
      return (
        `<reviewer-feedback>\n${feedbackText}\n</reviewer-feedback>\n\n` +
        `${revisionBody}\n\n${env}`
      );
    }
  }
  return `${node.command} ${env}`;
}

// ---------------------------------------------------------------------------
// makeSDKRunner
// ---------------------------------------------------------------------------

export function makeSDKRunner(
  config: DagrunnerConfig,
  runId: string,
  runDir: string,
  worktreePath: string,
  storeDir: string,
  nightMode?: boolean,
): NodeExecutor {
  return async function sdkRunner(
    nodeId: string,
    node: Node,
    ctx: ExecutionCtx,
  ): Promise<NodeExecResult> {
    // MUST set env BEFORE spawning query() so hooks and child processes inherit
    // the correct per-node values (env-propagation contract in CLAUDE.md).
    applyNodeEnv(
      buildNodeEnv(
        config,
        runId,
        nodeId,
        runDir,
        worktreePath,
        storeDir,
        node.formatCommand,
      ),
    );
    mkdirSync(ctx.artifactsDir, { recursive: true });

    const prompt = buildNodePrompt(node, ctx, worktreePath);

    // Build SDK options object — only set keys whose values are defined
    // (exactOptionalPropertyTypes: never assign key: undefined).
    // Two-posture rule (see selectPermissionMode above):
    //   attended = acceptEdits: human is present, prompts are answered.
    //   night    = bypassPermissions: unattended; prompts would hang forever.
    // The safety boundary (Bash allow/deny list + deny-guard hook) is enforced
    // by the seeded settings.json written at run-start — it is independent of
    // permissionMode and is NOT weakened by night-mode bypass.
    // disallowedTools (ScheduleWakeup) is baked into every node's base options
    // by buildBaseQueryOptions — see that function's comment for why.
    const options = applyNodeOptions(
      buildBaseQueryOptions(worktreePath, nightMode),
      node,
    );

    if (ctx.sessionId !== undefined && ctx.sessionId !== "") {
      options.resume = ctx.sessionId;
    }

    // Inject work-profile MCP servers (e.g. camunda-knowledge) via SDK options.
    // CREV_REPO_DIR is set to the worktree so semgrep/bpmn_lint see the agent's
    // actual working tree. Settings.json carry the allow/deny permissions.
    const workProfileMcp = readWorkProfileMcpServers(
      config.claudeConfigDir ?? join(homedir(), ".claude"),
      worktreePath,
    );
    if (Object.keys(workProfileMcp).length > 0) {
      options.mcpServers = workProfileMcp as NonNullable<
        (typeof options)["mcpServers"]
      >;
    }

    // Set CLAUDE_CONFIG_DIR so the agent session uses the configured Claude
    // profile (work ~/.claude vs personal ~/.claude-personal). Must be set on
    // process.env BEFORE query() spawns — SDK inherits the current env.
    if (config.claudeConfigDir !== undefined) {
      process.env["CLAUDE_CONFIG_DIR"] = config.claudeConfigDir;
    }

    const q = query({ prompt, options });

    // Per-node transcript: captures the full message stream so the SIGINT
    // diagnostic (and dagrun logs <node>) shows why a node failed.
    const transcriptPath = join(ctx.artifactsDir, "transcript.log");

    let finalSessionId = "";
    let totalCost = 0;
    let structuredOutput: unknown = undefined;
    let sdkError: string | null = null;
    let modelUsage: unknown = undefined;

    for await (const msg of q) {
      // Append every SDK message to the transcript (compact JSON, one per line).
      // Truncated to 8 KB per entry to keep the file manageable.
      const raw = JSON.stringify(msg);
      appendFileSync(
        transcriptPath,
        raw.length > 8192 ? raw.slice(0, 8192) + "…}\n" : raw + "\n",
        "utf8",
      );

      // Stream tool calls and assistant text to stdout so the user can follow progress.
      if (msg.type === "assistant") {
        const content = (
          msg as { type: "assistant"; message: { content: unknown[] } }
        ).message.content;
        for (const block of content) {
          const b = block as Record<string, unknown>;
          if (b["type"] === "tool_use") {
            const toolName = String(b["name"] ?? "");
            const input = (b["input"] ?? {}) as Record<string, unknown>;
            // Show the most informative single-line summary per tool type.
            const detail =
              typeof input["command"] === "string"
                ? trunc(input["command"])
                : typeof input["file_path"] === "string"
                  ? basename(input["file_path"])
                  : typeof input["description"] === "string"
                    ? trunc(input["description"])
                    : "";
            logProgress(
              nodeId,
              detail ? `→ ${toolName}(${detail})` : `→ ${toolName}`,
            );
          } else if (b["type"] === "text") {
            const text = String(b["text"] ?? "").trim();
            if (text.length > 0) {
              logProgress(nodeId, trunc(text, 120));
            }
          }
        }
      }

      if (msg.type === "result") {
        finalSessionId = msg.session_id;
        totalCost = msg.total_cost_usd;
        modelUsage = msg.modelUsage;
        if (msg.subtype === "success" && "structured_output" in msg) {
          structuredOutput = msg.structured_output;
        }
        if (msg.subtype !== "success") {
          sdkError = msg.subtype;
        }
      }
    }

    // friction.jsonl `costUsd` is the SDK result's `total_cost_usd`: CUMULATIVE per
    // session (a gate-resumed node reuses one sessionId, so its entries read
    // 3.82 -> 6.49 -> 12.14 -> 13.23, not increments). It is the raw truth: never
    // sum entries naively; take the latest per sessionId, then sum across sessions
    // (that is what state.json node.cost does, see core/state.ts accrueSessionCost).
    // Write friction entry with real cost. The Claude Code SessionEnd hook
    // payload contains only {session_id, transcript_path, cwd, hook_event_name,
    // reason} — no cost field — so the hook cannot record it. Write here
    // instead, where the SDK result carries total_cost_usd. Placed before all
    // early returns so every exit path (failed, awaiting-gate, done) is covered.
    try {
      appendFileSync(
        join(runDir, "friction.jsonl"),
        JSON.stringify({
          ts: new Date().toISOString(),
          node: nodeId,
          sessionId: finalSessionId,
          event: "session-end",
          costUsd: totalCost,
          // Additive field: the per-model breakdown the SDK result carries.
          // Existing consumers (cli.ts, report.ts) read friction.jsonl lines
          // as opaque strings and are unaffected by this addition.
          modelUsage,
        }) + "\n",
        "utf8",
      );
    } catch {
      // observability-only — never block a node result
    }

    // Write burn.json — per-node model/cache/tier breakdown. Same write-site
    // as friction.jsonl (same reason: this is the only place the SDK result's
    // modelUsage is available), but in an independent try/catch so a failure
    // writing one artifact never suppresses the other. buildBurn() is total
    // (never throws): missing/malformed modelUsage yields an explicit error
    // marker doc, never a silently-zeroed "ok" shape — write it unchanged.
    const burnJsonPath = join(ctx.artifactsDir, "burn.json");
    let writtenBurnDoc: BurnDocOk | undefined;
    try {
      const burnDoc = buildBurn({
        node: nodeId,
        sessionId: finalSessionId,
        costUsd: totalCost,
        modelUsage,
      });
      writeFileSync(burnJsonPath, JSON.stringify(burnDoc, null, 2), "utf8");
      if (isBurnDocOk(burnDoc)) {
        writtenBurnDoc = burnDoc;
      }
    } catch {
      // observability-only — never block a node result
    }

    // D4a: intra-node attribution enrichment (Burn Monitor Deliverable 4a).
    // Independent try/catch, deliberately separate from the rollup write
    // above — a failure locating/parsing the raw session JSONL must never
    // block the node and must never affect the already-written rollup
    // burn.json (which stands unchanged as the fallback: phase "rollup",
    // intraNode null). Only attempted when the rollup write above actually
    // produced an ok doc (never on an error-marker doc — nothing to enrich).
    try {
      if (writtenBurnDoc !== undefined) {
        const intraNode = computeIntraNode({
          claudeConfigDir: config.claudeConfigDir ?? join(homedir(), ".claude"),
          sessionId: finalSessionId,
          rollupModels: writtenBurnDoc.models,
        });
        if (intraNode !== null) {
          const enriched: BurnDocOk = {
            ...writtenBurnDoc,
            phase: "transcript",
            intraNode,
          };
          writeFileSync(
            burnJsonPath,
            JSON.stringify(enriched, null, 2),
            "utf8",
          );
        }
      }
    } catch {
      // observability-only — never block a node result; the rollup doc
      // written above stands unchanged (phase "rollup", intraNode null).
    }

    if (sdkError !== null) {
      return {
        status: "failed",
        error: `SDK error: ${sdkError}`,
        retryable: sdkError !== "error_max_budget_usd",
      };
    }

    // Structured output node: write SDK output deterministically (runner owns write, not node).
    if (node.outputSchema !== undefined && structuredOutput !== undefined) {
      const outFile = node.produces?.[0] ?? "output.json";
      writeFileSync(
        join(ctx.artifactsDir, outFile),
        JSON.stringify(structuredOutput, null, 2),
        "utf8",
      );
    }

    const produces = node.produces ?? [];

    // Gated nodes always pause after completing — human approve marks them done.
    // The current iteration count = number of feedback files that exist now.
    if (node.gate !== undefined) {
      const feedbackCount = existsSync(ctx.artifactsDir)
        ? readdirSync(ctx.artifactsDir).filter((f) =>
            /^feedback-\d+\.md$/.test(f),
          ).length
        : 0;
      // Primary artifact path (first produces entry) for the gate preview.
      const primaryProduces = produces[0] ?? "artifact";
      return {
        status: "awaiting-gate",
        iteration: feedbackCount,
        sessionId: finalSessionId,
        artifactPath: join(ctx.artifactsDir, primaryProduces),
        cost: totalCost,
      };
    }

    return {
      status: "done",
      artifacts: collectArtifacts(ctx.artifactsDir, produces),
      cost: totalCost,
      sessionId: finalSessionId,
    };
  };
}
