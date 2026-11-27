# CLAUDE.md — dagrunner build (always-on context)

## Where setttings live

Your settiing.json and main directory is `.claude/` for local or `~/.claude-personal/` for user. Don't make any configuration changes else where.

These rules are true on **every turn** of this build. Keep this file short; everything that is only
sometimes relevant lives in a skill, not here.

## What you are building

A thin **TypeScript** binary (`dagrun`) that orchestrates a DAG of Claude Code agent runs. It is a
**standalone project** in this folder — NOT the Camunda monorepo.

## The reuse law (most important rule)

**Do not reinvent wheels. Lean on Claude Code.** Build only what has no native primitive that
survives across separate processes/worktrees: the DAG executor, conditional skip, checkpoint-and-exit
gates, worktree adoption and seeding (workmux creates the worktree), per-run artifacts. Everything
inside a single agent run **reuses** Claude Code (Agent SDK node execution, subagent fan-out, in-session Stop-hook loops, hooks, structured
output, session resume, slash-command prompts). When tempted to add a library, framework, or tool —
stop. The answer is almost always a native Claude Code mechanism.

## Tech stack (fixed — no additions)

- TypeScript + `@anthropic-ai/claude-agent-sdk`.
- Node.js built-ins only (`http`, `fs`, `path`, `child_process`, `crypto`). No Express, no frameworks.
- git + gh via native Bash. No git library.
- Static report = vanilla HTML string-templating. No React/Vite/Tailwind/build step.
- **Zero new dependencies.** If `package.json` needs a runtime dep beyond the SDK, you have taken a
  wrong turn — log it in `DECISIONS.md` and find the native path instead.

## Home layout (XDG, crev-derived)

- State/artifacts/inbox/store: `~/.local/share/camunda/dagrunner/` (override via `DAGRUNNER_HOME`; moved
  there from `~/.local/share/dagrunner/` in v0.1.85 with `scripts/move-home.mjs`). Worktrees are not
  created here any more: a run adopts the worktree it is started in (workmux creates it; run from inside
  it or pass `--worktree`).
- Cache: `~/.cache/dagrunner/`. Binary: `~/.local/bin/dagrun`.
- Machine config: `~/.local/share/camunda/dagrunner/config.json`. `DEVHARNESS_SRC` is mandatory-explicit.
- Secrets live in env / keychain only — never written to the run tree, never logged.

## Engineering discipline

- **Fail loud, never silent.** No cwd fallback. No silent defaults for `DEVHARNESS_SRC`. A broken
  verifier script must FAIL the node — it must never look like success.
- **Typed at load.** Validate model strings, `dependsOn` references, and node IDs at load time.
  A typo is a load error, not a runtime surprise.
- **Artifacts are the only cross-node channel.** No hidden in-memory state passed between nodes.
- **Show evidence, don't assert.** End every unit of work with a runnable check, not a prose claim.
- **Minimal, not clever.** Over-engineering is a defect. The DAG core is ~25 lines — keep it that way.
- Every change bumps `package.json`'s version — enforced by `dr-build`.

## The env-propagation gotcha (do not get this wrong)

Hooks and child processes only inherit env set **before** the SDK `query()` is spawned. The launcher
must export `DEVHARNESS_SRC`, `DAGRUN_ARTIFACTS` (per-node), `DAGRUN_RUN_ID`, `DAGRUN_WORKTREE`,
`DAGRUN_STORE_DIR` BEFORE spawning. A var set after spawn, or only inside a prompt, is invisible to
the SessionStart sync, artifact writes, and the SessionEnd reflection-capture hook. Also: the SDK does NOT load `.claude/settings.json` (hooks/deny rules) unless
`settingSources: ["project"]` is set in `query()` options.

## The one-shot session gotcha (do not get this wrong)

Every dagrunner node session is a single, non-resumable SDK `query()` call — nothing external ever
resumes or re-invokes it later. `ScheduleWakeup` is therefore disallowed for all nodes (`sdk-runner.ts`,
`disallowedTools`) — it persists a wakeup for an external scheduler dagrunner never wires up. Ending
a turn closes the session and Claude Code kills every background task, so a node must never end its
turn while one runs. The `stop-background` Stop hook enforces that (it blocks the stop while the Stop
event's `background_tasks` is non-empty), and the shared Session rules block (`buildSessionRulesBlock`,
appended to every node prompt) tells the node to wait with `Monitor` or by reading the task's output
file — `TaskOutput` no longer exists. Payload commands must not repeat these rules.

## Grill Me / sibling walkthrough sessions

When walking through a sibling (seed-data, ci-babysit) step by step with the user,
**always use the AskUserQuestion tool** for every question — never ask questions as plain prose.
One question at a time, surfaced via the tool.

## Where design decisions live

The full locked design (WHY) is `docs/dagrunner-master-architecture.md`. Judgment calls made
during builds are `DECISIONS.md`. Test protocol is the `testing-protocol` skill. Process/change
history is git log — there is no separate status or plan-file tracking doc.

## How self-changes happen

Agree the change with Eddie in conversation first. Implementation is then either done inline or
delegated to the `dr-build` agent (`Agent({ subagent_type: "dr-build", prompt: "<self-contained
change brief>" })`) — pass the brief directly as the prompt, not a file path; `dr-build` self-
briefs from this file and the master doc. Either way, `docs/dagrunner-master-architecture.md` and
`DECISIONS.md` are reconciled in the same commit when the change affects WHAT exists or WHY.
