/**
 * tool-versions.test.ts — the Java pin a run seeds into its worktree comes from what asdf
 * resolves in DEVHARNESS_SRC, accepted only when that install has bin/java. The asdf boundary
 * is injected, so no test calls the real asdf.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyToolPins,
  checkJavaPin,
  resolveJavaPin,
  resolvePins,
  type ToolEnv,
} from "./tool-versions.js";

const SRC = "/repo/camunda";
const ASDF = "/asdf/installs";

/** Fake asdf: `resolved` is what `asdf where <tool>` prints in SRC; `installed` are the dirs that hold bin/<tool>. */
function fakeEnv(opts: {
  java?: string | null;
  maven?: string | null;
  installed?: string[];
  versions?: Record<string, string>;
}): ToolEnv {
  const installed = new Set(opts.installed ?? []);
  return {
    where: (tool, _cwd, version) => {
      if (version !== undefined) {
        if (opts.versions?.[`${tool} ${version}`] === undefined) {
          throw new Error(`Version ${version} is not installed for ${tool}`);
        }
        return opts.versions[`${tool} ${version}`] as string;
      }
      const v = tool === "java" ? opts.java : opts.maven;
      if (v === null || v === undefined) throw new Error(`No version is set for ${tool}`);
      return `${ASDF}/${tool}/${v}`;
    },
    exists: (p) => installed.has(p),
  };
}

test("resolveJavaPin: the version asdf resolves in DEVHARNESS_SRC, when its install has bin/java", () => {
  const env = fakeEnv({ java: "adoptopenjdk-25.0.1+8.0.LTS", installed: [`${ASDF}/java/adoptopenjdk-25.0.1+8.0.LTS/bin/java`] });
  assert.equal(resolveJavaPin(SRC, env), "adoptopenjdk-25.0.1+8.0.LTS");
});

test("resolveJavaPin: an install directory without bin/java is rejected loudly (a failed install, not a JDK)", () => {
  const env = fakeEnv({ java: "temurin-25.0.3+9.0.LTS", installed: [] });
  assert.throws(() => resolveJavaPin(SRC, env), /temurin-25\.0\.3\+9\.0\.LTS.*no bin\/java/s);
});

test("resolveJavaPin: asdf resolving nothing fails loudly and names the checkout; there is no fallback version", () => {
  const env = fakeEnv({ java: null });
  assert.throws(() => resolveJavaPin(SRC, env), (e: Error) => e.message.includes(SRC) && /asdf where java/.test(e.message) && !/temurin-25\.0\.3/.test(e.message));
});

test("resolvePins: java is required, maven is best-effort and a missing maven is reported, never invented", () => {
  const warnings: string[] = [];
  const env = fakeEnv({ java: "j1", maven: null, installed: [`${ASDF}/java/j1/bin/java`] });
  const pins = resolvePins(SRC, env, (m) => warnings.push(m));
  assert.deepEqual(pins, { java: "j1" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] as string, /maven/);

  const both = resolvePins(
    SRC,
    fakeEnv({ java: "j1", maven: "3.9.9", installed: [`${ASDF}/java/j1/bin/java`, `${ASDF}/maven/3.9.9/bin/mvn`] }),
    () => assert.fail("no warning expected"),
  );
  assert.deepEqual(both, { java: "j1", maven: "3.9.9" });
});

test("checkJavaPin: returns the failure text for preflight, nothing when Java resolves", () => {
  assert.deepEqual(checkJavaPin(SRC, fakeEnv({ java: "j1", installed: [`${ASDF}/java/j1/bin/java`] })), []);
  const f = checkJavaPin(SRC, fakeEnv({ java: null }));
  assert.equal(f.length, 1);
  assert.match(f[0] as string, /cannot resolve java for node worktrees/);
});

const GOOD = { java: "adoptopenjdk-25.0.1+8.0.LTS", maven: "3.9.9" };
const goodEnv = (extra: Record<string, string> = {}, installed: string[] = []): ToolEnv =>
  fakeEnv({
    versions: extra,
    installed: [`${ASDF}/java/adoptopenjdk-25.0.1+8.0.LTS/bin/java`, `${ASDF}/maven/3.9.9/bin/mvn`, ...installed],
  });

test("applyToolPins: appends java and maven when the file has none, keeping existing lines", () => {
  const out = applyToolPins("helm 4.3.2\n", GOOD, "/wt", goodEnv());
  assert.equal(out, "helm 4.3.2\njava adoptopenjdk-25.0.1+8.0.LTS\nmaven 3.9.9\n");
});

test("applyToolPins: an existing pin whose install has no bin/java is replaced (a bad pin is not sticky)", () => {
  const existing = "helm 4.3.2\njava temurin-25.0.3+9.0.LTS\nmaven 3.9.9\n";
  const env = goodEnv({ "java temurin-25.0.3+9.0.LTS": `${ASDF}/java/temurin-25.0.3+9.0.LTS` });
  assert.equal(applyToolPins(existing, GOOD, "/wt", env), "helm 4.3.2\njava adoptopenjdk-25.0.1+8.0.LTS\nmaven 3.9.9\n");
});

test("applyToolPins: an existing pin that is not installed at all is replaced too", () => {
  assert.equal(
    applyToolPins("java ghost-1\n", { java: GOOD.java }, "/wt", goodEnv()),
    "java adoptopenjdk-25.0.1+8.0.LTS\n",
  );
});

test("applyToolPins: a working explicit pin is respected and the result is idempotent", () => {
  const existing = "helm 4.3.2\njava zulu-21.50.19\nmaven 3.9.9\n";
  const env = goodEnv({ "java zulu-21.50.19": `${ASDF}/java/zulu-21.50.19` }, [`${ASDF}/java/zulu-21.50.19/bin/java`]);
  assert.equal(applyToolPins(existing, GOOD, "/wt", env), existing);
  const once = applyToolPins("helm 4.3.2\n", GOOD, "/wt", goodEnv());
  assert.equal(applyToolPins(once, GOOD, "/wt", goodEnv()), once);
});

test("applyToolPins: matches the tool name as a whole word, so 'javascript 1' is not a java pin; maven is left alone when unresolved", () => {
  const out = applyToolPins("javascript 1\n", { java: GOOD.java }, "/wt", goodEnv());
  assert.equal(out, "javascript 1\njava adoptopenjdk-25.0.1+8.0.LTS\n");
});
