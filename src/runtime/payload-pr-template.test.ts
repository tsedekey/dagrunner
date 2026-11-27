/**
 * payload-pr-template.test.ts — the pr node builds the PR body from the repository's CURRENT
 * .github/pull_request_template.md read at run time, never from a copy frozen in the prompt
 * (run 70863-1: the copy had drifted — E2E item, comment block, opt-out box — and the driver had
 * to ask for a rebuild and for the irrelevant option to be deleted).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const pr = readFileSync(new URL("../../payload/commands/pr.md", import.meta.url), "utf8");
const step2 = pr.slice(pr.indexOf("## Step 2"), pr.indexOf("## Step 3"));

test("pr.md Step 2 reads the repository's template at run time and has no inline copy of it", () => {
  assert.ok(step2.length > 0, "Step 2 not found");
  assert.ok(step2.includes(".github/pull_request_template.md"), "Step 2 must name the template file");
  for (const frozen of ["Enable backports when necessary", "C8 Orchestration Cluster E2E Test Suite", "e2e-tests-on-demand"]) {
    assert.ok(!pr.includes(frozen), `pr.md still carries a frozen copy of the template ("${frozen}")`);
  }
});

test("pr.md Step 2 deletes options that do not apply, never ticks a box, and stops when the template is missing", () => {
  assert.match(step2, /delete\s+every\s+option\s+the\s+diff\s+plainly\s+does\s+not\s+touch/i);
  assert.match(step2, /never\s+tick\s+a\s+box/i);
  assert.match(step2, /missing\s+or\s+unreadable,\s+stop/i);
  assert.match(step2, /opt-out/i);
  assert.match(step2, /git diff --name-only/);
});
