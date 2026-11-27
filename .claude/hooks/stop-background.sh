#!/usr/bin/env bash
# stop-background.sh — Stop hook: a one-shot node session must not end while a background task runs.
#
# A dagrunner node is a single query() call. When the model ends its turn the session closes,
# nothing ever resumes it, and Claude Code kills every background task still running. The
# node then ends without its artifacts. The Stop event carries the in-flight tasks in
# `background_tasks`; while any exist this hook blocks the stop so the model keeps working in
# the same turn (wait with Monitor, or TaskStop a task it no longer needs).
#
# CONTRACT (Claude Code Stop hook):
#   - stdin: JSON event with `session_id` and `background_tasks` [{id,type,status,description}].
#   - exit 0, no output                   => allow the stop.
#   - {"decision":"block","reason":"..."} => force another turn.
#
# Bounded: at most DAGRUN_STOP_BACKGROUND_MAX_BLOCKS blocks per session (default 40). Past
# the cap the stop is allowed (the task is killed, the produces contract fails loud) and a
# message goes to stderr; a model that never waits cannot loop forever.

set -uo pipefail

command -v jq >/dev/null 2>&1 || { echo "stop-background: jq not found; background-task guard skipped" >&2; exit 0; }

event=$(cat)
if ! printf '%s' "$event" | jq -e . >/dev/null 2>&1; then
  echo "stop-background: stop event is not valid JSON; background-task guard skipped" >&2
  exit 0
fi

running=$(printf '%s' "$event" | jq -r '(.background_tasks // []) | length')
[[ "$running" -gt 0 ]] || exit 0

max="${DAGRUN_STOP_BACKGROUND_MAX_BLOCKS:-40}"
session=$(printf '%s' "$event" | jq -r '.session_id // "unknown"' | tr -c 'A-Za-z0-9_-' '_')
counter="${TMPDIR:-/tmp}/dagrun-stop-background-${session}"
blocks=$(cat "$counter" 2>/dev/null || echo 0)

if [[ "$blocks" -ge "$max" ]]; then
  echo "stop-background: ${running} background task(s) still running but the cap of ${max} blocks is reached; allowing the stop" >&2
  exit 0
fi
echo $((blocks + 1)) > "$counter"

tasks=$(printf '%s' "$event" | jq -r '[.background_tasks[:5][] | "\(.id) (\(.type)): \(.description)"] | join("; ")')
reason="Background task(s) still running: ${tasks}. This session is one-shot: nothing will ever wake you and ending the turn kills them. Wait for each to finish in this same turn (Monitor, or Read its output file), then continue. If one is hung or no longer needed, stop it with TaskStop. (block $((blocks + 1)) of ${max})"
jq -n --arg r "$reason" '{"decision":"block","reason":$r}'
