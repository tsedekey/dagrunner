/**
 * dag-pinned-model.test.ts — runDag records the model id + effort a node is
 * pinned to at the moment it STARTS, overwriting whatever run creation wrote.
 * That start-time record is what the UI shows as "what ran".
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { runDag } from "./dag.js";
import { readState, writeState } from "./state.js";
import type { RunState } from "./state.js";
import type { Ctx, Workflow } from "./types.js";
import { createMockExecutor } from "../runtime/mock-executor.js";

const ctx: Ctx = { json: () => ({}), read: () => "", dir: (id) => id };

const wf: Workflow = {
  name: "feature",
  nodes: [
    { id: "pinned", command: "/p", model: "sonnet", effort: "xhigh" },
    { id: "model-only", command: "/m", model: "opus", dependsOn: ["pinned"] },
    { id: "unpinned", command: "/u", dependsOn: ["model-only"] },
  ],
};

function fresh(dir: string): RunState {
  const pending = { status: "pending" as const, artifacts: [], iteration: 0, cost: 0, gateHistory: [] };
  return {
    runId: "r", workflow: "feature", createdAt: "T", updatedAt: "T", status: "running",
    worktreePath: dir, branch: "b", sourcePlanPath: "/p",
    nodes: {
      // A stale plan written by an older build at run creation.
      pinned: { ...pending, model: "claude-sonnet-5" },
      "model-only": { ...pending },
      unpinned: { ...pending },
    },
  };
}

test("runDag records the pinned model id and effort when a node starts, replacing a stale planned id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dr-pin-"));
  const stateFile = join(dir, "state.json");
  const s0 = fresh(dir);
  writeState(stateFile, s0);
  await runDag(wf, createMockExecutor({}), s0, { ctx, stateFile });
  const nodes = readState(stateFile).nodes;
  assert.equal(nodes["pinned"]?.model, "claude-sonnet-5-5");
  assert.equal(nodes["pinned"]?.effort, "xhigh");
});

test("runDag records only what is pinned: no effort for a model-only node, nothing for an unpinned node", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dr-pin-"));
  const stateFile = join(dir, "state.json");
  const s0 = fresh(dir);
  writeState(stateFile, s0);
  await runDag(wf, createMockExecutor({}), s0, { ctx, stateFile });
  const nodes = readState(stateFile).nodes;
  assert.equal(nodes["model-only"]?.model, "claude-opus-5-5");
  assert.equal("effort" in (nodes["model-only"] ?? {}), false, "no effort key when the node pins none");
  assert.equal("model" in (nodes["unpinned"] ?? {}), false);
  assert.equal("effort" in (nodes["unpinned"] ?? {}), false);
});
