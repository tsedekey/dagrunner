/**
 * payload-agent-models.test.ts — the reviewer subagents under payload/agents/ pin
 * their model + effort in frontmatter, a markdown file that cannot import
 * `MODEL_IDS`. This test is what keeps those hand-copied ids tied to the single
 * tier→id table in src/core/models.ts.
 *
 * Why it exists: the three conditional reviewers sat on `claude-sonnet-4-6` while
 * every workflow node moved to the 5.5 generation, and nothing noticed — the pin
 * is invisible in the UI and only surfaced in a run's burn.json `modelUsage`.
 *
 * Run with:
 *   node --test --import tsx src/runtime/payload-agent-models.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL_IDS } from "../core/models.js";

const AGENTS = new URL("../../payload/agents/", import.meta.url).pathname;

/** Effort levels the SDK accepts (src/core/types.ts EffortLevel). */
const EFFORTS: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/** The reviewers that pin Opus 5.5 at xhigh (DECISIONS § reviewer-subagents-opus-5-5-xhigh). */
const PINNED_OPUS_XHIGH = [
  "reviewer-api-stability",
  "reviewer-migration-safety",
  "reviewer-test-adequacy",
];

/** `key: value` pairs of the single-line frontmatter header ({} when there is none). */
function frontmatter(text: string): Record<string, string> {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  if (lines[0] !== "---") return {};
  const out: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line === "---") return out;
    const m = /^([A-Za-z][\w-]*):(?: +(.*))?$/.exec(line);
    if (m && m[1] !== undefined) out[m[1]] = (m[2] ?? "").trim();
  }
  return out;
}

function agents(): Array<{ name: string; fm: Record<string, string> }> {
  return readdirSync(AGENTS)
    .filter((n) => n.endsWith(".md"))
    .sort()
    .map((n) => ({
      name: n.replace(/\.md$/, ""),
      fm: frontmatter(readFileSync(join(AGENTS, n), "utf8")),
    }));
}

test("payload agents: every pinned `model:` is a current MODEL_IDS id (no agent is left on an old generation)", () => {
  const all = agents();
  assert.ok(
    all.length > 0,
    "no payload agents found; did payload/agents move?",
  );
  const current = new Set<string>(Object.values(MODEL_IDS));
  const stale = all
    .filter((a) => a.fm["model"] !== undefined && !current.has(a.fm["model"]))
    .map(
      (a) =>
        `${a.name}: model ${String(a.fm["model"])} is not one of ${[...current].join(", ")}`,
    );
  assert.deepEqual(stale, []);
});

test("payload agents: every `effort:` is a level the SDK accepts", () => {
  const bad = agents()
    .filter((a) => a.fm["effort"] !== undefined && !EFFORTS.has(a.fm["effort"]))
    .map((a) => `${a.name}: effort ${String(a.fm["effort"])}`);
  assert.deepEqual(bad, []);
});

test("payload agents: test-adequacy, api-stability and migration-safety pin Opus 5.5 at xhigh", () => {
  const byName = new Map(agents().map((a) => [a.name, a.fm]));
  for (const name of PINNED_OPUS_XHIGH) {
    const fm = byName.get(name);
    assert.ok(fm !== undefined, `payload/agents/${name}.md is missing`);
    assert.equal(fm["model"], MODEL_IDS.opus, `${name} model`);
    assert.equal(fm["effort"], "xhigh", `${name} effort`);
  }
});
