/**
 * tool-versions.ts — the Java (and Maven) pin a run seeds into its worktree's .tool-versions.
 *
 * Source of truth is what asdf resolves in DEVHARNESS_SRC (the developer's main checkout,
 * including any parent .tool-versions). A pin is accepted only when its install really has the
 * binary: a failed install leaves an empty directory that `asdf where` still reports (the
 * temurin-25.0.3 case in run 70863-1). There is no fallback version — an unresolvable Java is
 * a loud failure before any node runs.
 *
 * The asdf boundary (`ToolEnv`) is injected so tests never call the real asdf.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

export type ToolEnv = {
  /** Install path asdf resolves for `tool` (for `version` when given) when run in `cwd`; throws when it resolves nothing. */
  where: (tool: string, cwd: string, version?: string) => string;
  exists: (path: string) => boolean;
};

export type ToolPins = { java: string; maven?: string };

const BIN: Record<string, string> = { java: "bin/java", maven: "bin/mvn" };

export function realToolEnv(): ToolEnv {
  return {
    where: (tool, cwd, version) =>
      execFileSync("asdf", ["where", tool, ...(version !== undefined ? [version] : [])], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    exists: existsSync,
  };
}

function firstLine(err: unknown): string {
  const stderr = (err as { stderr?: unknown }).stderr;
  const text = typeof stderr === "string" && stderr.trim() !== "" ? stderr : String((err as Error).message ?? err);
  return text.trim().split("\n")[0] ?? "";
}

function resolvePin(tool: "java" | "maven", devharnessSrc: string, env: ToolEnv): string {
  let path: string;
  try {
    path = env.where(tool, devharnessSrc);
  } catch (err) {
    throw new Error(
      `dagrun: cannot resolve ${tool} for node worktrees — \`asdf where ${tool}\` in "${devharnessSrc}" failed (${firstLine(err)}). ` +
        `Select an installed ${tool} for that checkout (asdf set ${tool} <version>, or a parent .tool-versions).`,
    );
  }
  const version = basename(path);
  const bin = join(path, BIN[tool] as string);
  if (!env.exists(bin)) {
    throw new Error(
      `dagrun: ${tool} "${version}" resolved by asdf in "${devharnessSrc}" has no ${BIN[tool]} (${path}) — a failed or partial install. ` +
        `Reinstall it (asdf uninstall ${tool} ${version} && asdf install ${tool} ${version}) or select another version.`,
    );
  }
  return version;
}

/** The Java version asdf resolves in DEVHARNESS_SRC, accepted only when its install has bin/java. Throws otherwise. */
export function resolveJavaPin(devharnessSrc: string, env: ToolEnv): string {
  return resolvePin("java", devharnessSrc, env);
}

/** Java is required (throws); Maven is best-effort — when it cannot be resolved it is left out and `warn` says so. */
export function resolvePins(
  devharnessSrc: string,
  env: ToolEnv,
  warn: (message: string) => void = (m) => process.stderr.write(`${m}\n`),
): ToolPins {
  const java = resolveJavaPin(devharnessSrc, env);
  try {
    return { java, maven: resolvePin("maven", devharnessSrc, env) };
  } catch (err) {
    warn(`dagrun: warning — no maven pin seeded into worktrees (${(err as Error).message})`);
    return { java };
  }
}

/** Preflight view of resolveJavaPin: failure text, or [] when Java resolves. */
export function checkJavaPin(devharnessSrc: string, env: ToolEnv): string[] {
  try {
    resolveJavaPin(devharnessSrc, env);
    return [];
  } catch (err) {
    return [(err as Error).message.replace(/^dagrun: /, "")];
  }
}

function installed(tool: string, version: string, cwd: string, env: ToolEnv): boolean {
  try {
    return env.exists(join(env.where(tool, cwd, version), BIN[tool] as string));
  } catch {
    return false;
  }
}

/**
 * The new content of a worktree's .tool-versions with the pins applied. A tool line is a
 * whole-word match on the first token. A working existing pin is kept (an explicit choice); a
 * pin whose install is missing or has no binary is replaced, so a bad pin is not sticky.
 */
export function applyToolPins(existing: string, pins: ToolPins, cwd: string, env: ToolEnv): string {
  const lines = existing === "" ? [] : existing.replace(/\n$/, "").split("\n");
  const entries: Array<[string, string]> = [["java", pins.java]];
  if (pins.maven !== undefined) entries.push(["maven", pins.maven]);
  for (const [tool, version] of entries) {
    const at = lines.findIndex((l) => l.trim().split(/\s+/)[0] === tool);
    if (at < 0) {
      lines.push(`${tool} ${version}`);
      continue;
    }
    const current = (lines[at] as string).trim().split(/\s+/)[1];
    if (current === undefined || !installed(tool, current, cwd, env)) lines[at] = `${tool} ${version}`;
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
