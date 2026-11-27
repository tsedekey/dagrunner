/**
 * dev-settings.test.ts — the repo's own .claude/settings.json configures interactive dagrunner
 * development sessions. It is not the seed (settings-seed.ts builds node settings in code), and
 * the node-only Stop guard must not be wired into it: in an interactive session a finished
 * background task wakes the model, so blocking the stop with "nothing will wake you" is wrong.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const ROOT = new URL("../../", import.meta.url).pathname;
const settings = JSON.parse(readFileSync(`${ROOT}.claude/settings.json`, "utf8")) as {
  hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
};
const commands = Object.values(settings.hooks ?? {}).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));

test("dev-session settings.json does not wire the node-only stop-background guard", () => {
  assert.ok(!commands.some((c) => c.includes("stop-background")), JSON.stringify(commands));
});

test("every hook in dev-session settings.json points at a script that exists (no dangling rename)", () => {
  const scripts = commands.filter((c) => c.startsWith("$CLAUDE_PROJECT_DIR/.claude/hooks/"));
  assert.ok(scripts.length > 0);
  for (const c of scripts) {
    const rel = c.replace("$CLAUDE_PROJECT_DIR/", "");
    assert.ok(existsSync(`${ROOT}${rel}`), `${c} does not exist`);
  }
});
