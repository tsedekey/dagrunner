/**
 * Model tiers → pinned Claude model ids, and the human label shown in the UI.
 *
 * Single source of truth. Before this file the tier→id table existed twice
 * (`sdk-runner.ts` applyNodeOptions and `run-engine.ts` makeInitialNodeStates)
 * and the two drifted from what the UI showed. Zero runtime dependencies
 * (types import only), same contract as types.ts.
 *
 * Changing a model is a one-line edit here: the SDK call, the id recorded in
 * state.json and the label in the UI all derive from this table.
 */

import type { ModelTier, Node } from "./types.js";

export const MODEL_IDS: Record<ModelTier, string> = {
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
};

/**
 * Human label for a model id or tier alias, e.g. `claude-sonnet-5-5` →
 * `Sonnet 5.5`, `claude-haiku-4-5-20251001` → `Haiku 4.5`, `opus` →
 * `Opus 5.5` (a tier alias resolves through MODEL_IDS). An id that is not a
 * Claude haiku/sonnet/opus id is returned unchanged — never invented, never
 * dropped.
 */
export function modelLabel(idOrTier: string): string {
  const id = Object.hasOwn(MODEL_IDS, idOrTier)
    ? MODEL_IDS[idOrTier as ModelTier]
    : idOrTier;
  const m = /^claude-(haiku|sonnet|opus)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(
    id,
  );
  if (m === null) return idOrTier;
  const family = m[1] as string;
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  return `${name} ${m[2]}${m[3] !== undefined ? `.${m[3]}` : ""}`;
}

/**
 * What a node's SDK session is pinned to, as it is recorded on the node's
 * state when it starts. Only defined keys are present (an unpinned node
 * records nothing). Recording at START — not at run creation — is what lets
 * the UI show what actually ran: a run created on one build and resumed on
 * another would otherwise display the current workflow's values for nodes
 * that ran under the old ones.
 */
export function pinnedModelOf(
  node: Pick<Node, "model" | "effort">,
): { model?: string; effort?: string } {
  return {
    ...(node.model !== undefined ? { model: MODEL_IDS[node.model] } : {}),
    ...(node.effort !== undefined ? { effort: node.effort } : {}),
  };
}
