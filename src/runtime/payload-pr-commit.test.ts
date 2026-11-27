/**
 * payload-pr-commit.test.ts — the pr node's commit and the PR title follow one set of message
 * rules, and the run id never reaches the commit subject. camunda/camunda disallows squash
 * merges, so a commit subject lands in main exactly as written (run 70863-1: the driver had to
 * rewrite the commit twice by hand).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel: string): string =>
  readFileSync(new URL(`../../payload/${rel}`, import.meta.url), "utf8");

test("pr.md: the commit subject carries no run-id suffix", () => {
  const pr = read("commands/pr.md");
  assert.ok(!/\(dagrun:/.test(pr), "pr.md still writes a (dagrun: <runId>) suffix");
  assert.ok(!/<short description>/.test(pr), "pr.md still uses the old <short description> placeholder");
});

test("pr.md: a Message rules section states the header, body and trailer rules and the self-check", () => {
  const pr = read("commands/pr.md");
  const start = pr.indexOf("## Message rules");
  assert.ok(start > 0, "pr.md has no '## Message rules' section");
  const rules = pr.slice(start, pr.indexOf("\n## ", start + 5));
  for (const needle of [
    "no scope",
    "120",
    "effect",
    "mechanism",
    "root cause",
    "72 columns",
    "Co-Authored-By",
    "git log -1 --format=%B",
  ]) {
    assert.ok(rules.includes(needle), `Message rules must mention "${needle}"`);
  }
});

test("pr.md: the PR title is the commit header, and the stale 'implement commits first' claim is gone", () => {
  const pr = read("commands/pr.md");
  assert.ok(/same (text|header)[^.]*title|title[^.]*same (text|header)/is.test(pr), "pr.md must tie the PR title to the commit header");
  assert.ok(!/implement\.md` commits first/.test(pr), "implement.md does not commit; pr.md must not say it does");
});

test("ci-babysit commit step points at the same header rules", () => {
  const sib = read("siblings/commands/ci-babysit.md");
  const at = sib.indexOf('git commit -m "fix:');
  assert.ok(at > 0);
  const step = sib.slice(at, at + 900);
  assert.ok(/no scope/.test(step) && /120/.test(step), "ci-babysit's commit step must state the header rules");
});
