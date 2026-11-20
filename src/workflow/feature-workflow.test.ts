/**
 * feature-workflow.test.ts — schema-contract tests for FINDINGS_SCHEMA
 * and featureWorkflow validity.
 *
 * Strategy: hand-rolled minimal JSON Schema validator covering the subset
 * these schemas use (type/properties/required/enum/items/additionalProperties).
 * No ajv — zero new dependencies.
 *
 * Teeth: break a schema field or feed a non-conforming fixture → test goes red.
 *
 * Run with:
 *   node --test --import tsx src/workflow/feature-workflow.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { FINDINGS_SCHEMA, featureWorkflow } from "./feature-workflow.js";
import { loadWorkflow } from "./workflow.js";

// ---------------------------------------------------------------------------
// Minimal JSON Schema validator (subset: type/properties/required/enum/items)
// ---------------------------------------------------------------------------

type Schema = Record<string, unknown>;

function validate(value: unknown, schema: Schema, path = ""): string[] {
  const errors: string[] = [];
  const label = path || "(root)";

  if ("type" in schema) {
    const t = schema["type"];
    if (t === "object") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        errors.push(
          `${label}: expected object, got ${Array.isArray(value) ? "array" : typeof value}`,
        );
        return errors;
      }
    } else if (t === "string" && typeof value !== "string") {
      errors.push(`${label}: expected string, got ${typeof value}`);
      return errors;
    } else if (t === "boolean" && typeof value !== "boolean") {
      errors.push(`${label}: expected boolean, got ${typeof value}`);
      return errors;
    } else if (t === "number" && typeof value !== "number") {
      errors.push(`${label}: expected number, got ${typeof value}`);
      return errors;
    } else if (t === "array") {
      if (!Array.isArray(value)) {
        errors.push(`${label}: expected array, got ${typeof value}`);
        return errors;
      }
    }
  }

  if ("enum" in schema && Array.isArray(schema["enum"])) {
    if (!(schema["enum"] as unknown[]).includes(value)) {
      errors.push(
        `${label}: expected one of [${(schema["enum"] as unknown[]).map(String).join(", ")}], got "${String(value)}"`,
      );
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;

    if ("required" in schema && Array.isArray(schema["required"])) {
      for (const field of schema["required"] as string[]) {
        if (!(field in obj)) {
          errors.push(`${label}.${field}: required field missing`);
        }
      }
    }

    if (
      schema["additionalProperties"] === false &&
      "properties" in schema &&
      typeof schema["properties"] === "object" &&
      schema["properties"] !== null
    ) {
      const defined = new Set(
        Object.keys(schema["properties"] as Record<string, unknown>),
      );
      for (const key of Object.keys(obj)) {
        if (!defined.has(key)) {
          errors.push(`${label}.${key}: additional property not allowed`);
        }
      }
    }

    if (
      "properties" in schema &&
      typeof schema["properties"] === "object" &&
      schema["properties"] !== null
    ) {
      const props = schema["properties"] as Record<string, Schema>;
      for (const [key, propSchema] of Object.entries(props)) {
        if (key in obj) {
          const childPath = path ? `${path}.${key}` : key;
          errors.push(...validate(obj[key], propSchema, childPath));
        }
      }
    }
  }

  if (Array.isArray(value) && "items" in schema) {
    const itemSchema = schema["items"] as Schema;
    for (let i = 0; i < value.length; i++) {
      errors.push(...validate(value[i], itemSchema, `${label}[${i}]`));
    }
  }

  return errors;
}

function assertValid(value: unknown, schema: Schema, label = ""): void {
  const errors = validate(value, schema);
  if (errors.length > 0) {
    throw new Error(
      `${label ? label + ": " : ""}Schema validation failed:\n${errors.join("\n")}`,
    );
  }
}

function assertInvalid(value: unknown, schema: Schema, label = ""): void {
  const errors = validate(value, schema);
  if (errors.length === 0) {
    throw new Error(
      `${label ? label + ": " : ""}Expected schema validation to fail but it passed`,
    );
  }
}

// ---------------------------------------------------------------------------
// FINDINGS_SCHEMA well-formedness
// ---------------------------------------------------------------------------

test("FINDINGS_SCHEMA: required fields are a subset of defined properties", () => {
  const props = Object.keys(FINDINGS_SCHEMA.properties);
  for (const req of FINDINGS_SCHEMA.required) {
    assert.ok(props.includes(req), `required field "${req}" not in properties`);
  }
});

test("FINDINGS_SCHEMA: additionalProperties:false is present", () => {
  assert.equal(FINDINGS_SCHEMA.additionalProperties, false);
});

test("FINDINGS_SCHEMA: triage sub-object required fields are in its properties", () => {
  const triage = FINDINGS_SCHEMA.properties.triage as Record<string, unknown>;
  const props = Object.keys(triage["properties"] as Record<string, unknown>);
  for (const req of triage["required"] as string[]) {
    assert.ok(
      props.includes(req),
      `triage required field "${req}" not in properties`,
    );
  }
});

test("FINDINGS_SCHEMA: triage includes touches_ui as required boolean", () => {
  const triage = FINDINGS_SCHEMA.properties.triage as Record<string, unknown>;
  const required = triage["required"] as string[];
  assert.ok(
    required.includes("touches_ui"),
    "touches_ui must be in triage.required",
  );
  const props = triage["properties"] as Record<string, Record<string, unknown>>;
  assert.equal(
    props["touches_ui"]?.["type"],
    "boolean",
    "touches_ui must be boolean",
  );
});

test("FINDINGS_SCHEMA: manual_test_recommendation is gone (verify-autonomy change — no longer fed to any election)", () => {
  const required: readonly string[] = FINDINGS_SCHEMA.required;
  assert.ok(
    !required.includes("manual_test_recommendation"),
    "manual_test_recommendation must not be in top-level required",
  );
  assert.ok(
    !("manual_test_recommendation" in FINDINGS_SCHEMA.properties),
    "manual_test_recommendation must not be a defined property",
  );
});

test("FINDINGS_SCHEMA: findings items severity enum is non-empty", () => {
  const findingsItems = (
    FINDINGS_SCHEMA.properties.findings as Record<string, unknown>
  )["items"] as Record<string, unknown>;
  const severityEnum = (findingsItems["properties"] as Record<string, unknown>)[
    "severity"
  ] as Record<string, unknown>;
  assert.ok(
    Array.isArray(severityEnum["enum"]) &&
      (severityEnum["enum"] as unknown[]).length > 0,
    "severity enum must be non-empty",
  );
});

// ---------------------------------------------------------------------------
// FINDINGS_SCHEMA: conforming and non-conforming fixtures
// ---------------------------------------------------------------------------

const VALID_FINDINGS = {
  run_id: "test-run-123",
  timestamp: "2026-06-17T10:00:00.000Z",
  triage: {
    touches_public_api: false,
    touches_runtime: true,
    touches_schema_or_proto: false,
    performance_sensitive: false,
    touches_ui: false,
  },
  reviewers_run: ["correctness", "test-adequacy"],
  reviewers_skipped: [{ name: "performance", reason: "not perf-sensitive" }],
  adversarial_verifier_run: true,
  findings: [
    {
      reviewer_dimension: "correctness",
      severity: "major",
      confidence: "high",
      file: "src/foo.ts",
      line: 42,
      claim: "null dereference possible",
      grounded: true,
    },
  ],
};

test("FINDINGS_SCHEMA: valid fixture conforms", () => {
  assertValid(
    VALID_FINDINGS,
    FINDINGS_SCHEMA as unknown as Schema,
    "FINDINGS_SCHEMA valid",
  );
});

test("FINDINGS_SCHEMA: missing top-level required field fails (teeth)", () => {
  const { run_id: _, ...missing } = VALID_FINDINGS;
  assertInvalid(
    missing,
    FINDINGS_SCHEMA as unknown as Schema,
    "FINDINGS_SCHEMA missing run_id",
  );
});

test("FINDINGS_SCHEMA: invalid severity enum value fails (teeth)", () => {
  const bad = {
    ...VALID_FINDINGS,
    findings: [
      { ...VALID_FINDINGS.findings[0], severity: "critical" }, // not in enum
    ],
  };
  assertInvalid(
    bad,
    FINDINGS_SCHEMA as unknown as Schema,
    "FINDINGS_SCHEMA bad severity",
  );
});

test("FINDINGS_SCHEMA: additional property in findings item fails (teeth)", () => {
  const bad = {
    ...VALID_FINDINGS,
    findings: [{ ...VALID_FINDINGS.findings[0], extra_field: "unexpected" }],
  };
  assertInvalid(
    bad,
    FINDINGS_SCHEMA as unknown as Schema,
    "FINDINGS_SCHEMA extra finding field",
  );
});

test("FINDINGS_SCHEMA: missing required field in triage sub-object fails (teeth)", () => {
  const bad = {
    ...VALID_FINDINGS,
    triage: {
      touches_public_api: false,
      touches_runtime: true,
      // touches_schema_or_proto missing
      performance_sensitive: false,
    },
  };
  assertInvalid(
    bad,
    FINDINGS_SCHEMA as unknown as Schema,
    "FINDINGS_SCHEMA missing triage field",
  );
});

test("FINDINGS_SCHEMA: missing touches_ui in triage fails (teeth)", () => {
  const bad = {
    ...VALID_FINDINGS,
    triage: {
      touches_public_api: false,
      touches_runtime: true,
      touches_schema_or_proto: false,
      performance_sensitive: false,
      // touches_ui missing
    },
  };
  assertInvalid(
    bad,
    FINDINGS_SCHEMA as unknown as Schema,
    "FINDINGS_SCHEMA missing touches_ui",
  );
});

test("FINDINGS_SCHEMA: a stray manual_test_recommendation field now fails (additionalProperties:false, teeth)", () => {
  const bad = {
    ...VALID_FINDINGS,
    manual_test_recommendation: {
      recommended: false,
      surface: "none",
      rationale: "stale field from before the verify-autonomy change",
    },
  };
  assertInvalid(
    bad,
    FINDINGS_SCHEMA as unknown as Schema,
    "FINDINGS_SCHEMA stray manual_test_recommendation",
  );
});

// ---------------------------------------------------------------------------
// featureWorkflow passes loadWorkflow
// ---------------------------------------------------------------------------

test("featureWorkflow: passes loadWorkflow validation", () => {
  const result = loadWorkflow(featureWorkflow);
  assert.equal(result.name, featureWorkflow.name);
  assert.equal(result.nodes.length, featureWorkflow.nodes.length);
});

test("featureWorkflow: all node ids are unique", () => {
  const ids = featureWorkflow.nodes.map((n) => n.id);
  const unique = new Set(ids);
  assert.equal(unique.size, ids.length, "Node IDs must be unique");
});

// ---------------------------------------------------------------------------
// model + effort — every node pins a 5.5 model at "xhigh" (see DECISIONS.md
// § models-5-5-xhigh-visible-in-ui)
// ---------------------------------------------------------------------------

test("featureWorkflow: every node pins effort to 'xhigh' (no node inherits a silent per-model SDK default)", () => {
  for (const node of featureWorkflow.nodes) {
    assert.equal(node.effort, "xhigh", `${node.id} must pin effort to "xhigh"`);
  }
});

test("featureWorkflow: node → model tier is implement=sonnet, review=opus, fix=sonnet, pr=sonnet", () => {
  const tiers = Object.fromEntries(featureWorkflow.nodes.map((n) => [n.id, n.model]));
  assert.deepEqual(tiers, { implement: "sonnet", review: "opus", fix: "sonnet", pr: "sonnet" });
});

test("featureWorkflow: all dependsOn references point to known nodes", () => {
  const knownIds = new Set(featureWorkflow.nodes.map((n) => n.id));
  for (const node of featureWorkflow.nodes) {
    for (const dep of node.dependsOn ?? []) {
      assert.ok(
        knownIds.has(dep),
        `Node "${node.id}" depends on unknown node "${dep}"`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// no verify node (removed — DECISIONS.md § verify-node-removed)
// ---------------------------------------------------------------------------

test("featureWorkflow: node ids are implement, review, fix, pr (the plan is the guide — no define node)", () => {
  assert.deepEqual(
    featureWorkflow.nodes.map((n) => n.id),
    ["implement", "review", "fix", "pr"],
  );
  assert.equal(featureWorkflow.nodes.find((n) => n.id === "define"), undefined);
  assert.equal(featureWorkflow.nodes.find((n) => n.id === "reproduce"), undefined);
});

test("featureWorkflow: implement is the root (no dependsOn) and the only root", () => {
  const roots = featureWorkflow.nodes.filter((n) => (n.dependsOn ?? []).length === 0);
  assert.deepEqual(roots.map((n) => n.id), ["implement"]);
});

test("featureWorkflow: implement proves RED first — outcomeGate on red.json, red-evidence.md produced", () => {
  const node = featureWorkflow.nodes.find((n) => n.id === "implement");
  assert.ok(node !== undefined);
  assert.deepEqual(node.outcomeGate, { file: "red.json", field: "red", passValues: ["confirmed"] });
  assert.ok(node.produces?.includes("summary.md"));
  assert.ok(node.produces?.includes("red-evidence.md"));
  assert.ok(node.produces?.includes("red.json"));
  assert.equal(node.gate, undefined, "implement is not gated — the first human gate is fix");
});

test("featureWorkflow: there is no verify node and no node declares decidesNode / joinRule / evidenceCheck", () => {
  assert.equal(featureWorkflow.nodes.find((n) => n.id === "verify"), undefined);
  for (const n of featureWorkflow.nodes) {
    assert.equal((n.gate as Record<string, unknown> | undefined)?.decidesNode, undefined, `${n.id}: no gate decides a downstream node`);
    assert.equal((n as Record<string, unknown>).joinRule, undefined, `${n.id}: no joinRule`);
    assert.equal((n as Record<string, unknown>).evidenceCheck, undefined, `${n.id}: no evidenceCheck`);
    assert.equal(n.when, undefined, `${n.id}: every node always runs`);
  }
});

test("featureWorkflow: every gate returns to the companion; pr is a pre-PR gate that can amend fix (parity with bugfix — DECISIONS.md § feature-companion-gates-parity)", () => {
  assert.equal(featureWorkflow.companionGates, true);
  const pr = featureWorkflow.nodes.find((n) => n.id === "pr");
  assert.ok(pr?.gate !== undefined, "pr must be gated (pre-PR decision)");
  assert.deepEqual(pr.gate.amendTargets, ["fix"]);
  assert.deepEqual(
    featureWorkflow.nodes.filter((n) => n.gate !== undefined).map((n) => n.id),
    ["fix", "pr"],
  );
});

test("featureWorkflow: pr uses sonnet model and depends on fix only", () => {
  const node = featureWorkflow.nodes.find((n) => n.id === "pr");
  assert.ok(node !== undefined);
  assert.deepEqual(node.dependsOn, ["fix"]);
  assert.equal(node.model, "sonnet");
});

// digest node removed (DECISIONS.md § digest-removed-folded-into-companion) —
// its two-section content (deferred findings/risks, open reviewer questions)
// is now folded into the companion's gate-reading step at the fix/pr gates;
// the companion gate conversation it used to duplicate now covers it live.
