# /pr — Compose Pull Request Body

Compose a PR body and title from the run artifacts. dagrunner handles the
actual `git push` and `gh pr create` outside this session — your job is to
produce the artifacts.

## Step 0 — Confirm output directory

The block directly below gives the **literal absolute** `artifactsDir`, `runDir`,
`worktree` and `runId` for this session. Wherever this document writes `<artifactsDir>`, `<runDir>`,
`<worktree>` or `<runId>`, substitute those literal values — type the real path, never a shell
variable: the sandbox rejects Bash commands that contain a variable expansion (`simple_expansion`),
which cost earlier runs dozens of denied calls. Never print or discover environment variables
(`echo`, `printenv`, `env`).

`artifactsDir` (it ends with the node name, `pr/`) is the **only** directory you may write to — put
`body.md` and `pr-meta.json` there, nowhere else: not the worktree, not a scratch dir (a
`.dagrun-pr-output/` in the worktree is NOT picked up and fails the run). `runDir` is read-only in
this session — never write there. Prefer the Write tool with the literal `artifactsDir` path; a
heredoc redirect to that literal path also works (Step 2/3).

Run environment (engine-provided):

$ARGUMENTS

## Step 1 — Read all available artifacts

Read each of these inputs from the literal `runDir` (Read tool, or `cat` of the literal path;
substitute it for `<runDir>` below — see Step 0):

```bash
cat "<runDir>/plan/plan.md" 2>/dev/null
cat "<runDir>/implement/summary.md" 2>/dev/null
cat "<runDir>/implement/red-evidence.md" 2>/dev/null
cat "<runDir>/review/findings.json" 2>/dev/null
cat "<runDir>/fix/summary.md" 2>/dev/null
```

- The plan is the contract and the source of the PR's goal; `implement/red-evidence.md` is the proof that the test failed before the change and passes after it. There is no separate implementation guide.

## Message rules — one header for the commit and the PR title

Write the header and the body once, here. Step 3 uses the same header for `title` and Step 4 for
`git commit`. camunda/camunda does not squash-merge, so this subject lands in `main` exactly as
written.

- **Header:** `<type>: <description>` — a conventional type (`fix:` for a bugfix workflow, `feat:`
  for a feature workflow, otherwise the type that fits), no scope, at most 120 characters (shorter
  is better), no trailing period, and no run id or any other suffix. It names the **effect** a user
  or operator sees ("prevent Optimize sign-in failure when the client secret is set in
  `camunda.identity.clientSecret`"), not the **mechanism** ("bridge identity client secret in the
  post-processor").
- **Body:** a blank line after the header, then the problem and its root cause first, then what the
  change does. Hard-wrap at about 72 columns. Never restate the diff. Skip the body only when the
  header already says all of that.
- **No trailers** — no Co-Authored-By, no Signed-off-by, no "Generated with …", no run id.
- **Files:** only the paths in `deliverables.txt` (Step 4 enforces it).
- **Self-check before you report:** run `git log -1 --format=%B` and compare the real message with
  every rule above. If one fails and the commit is still local (it is never pushed from this
  session), fix it with `git commit --amend`.

## Step 2 — Compose the PR body

Follow the Camunda PR template exactly:

```bash
# <artifactsDir> expands inline here — never write to <runDir>
cat > "<artifactsDir>/body.md" << 'BODY'
## Description

<2–4 sentences. What this PR does and why — goal and purpose only.
Draw from plan.md and implement/summary.md. No bullet lists, no sub-headers,
no review/fix recap.>

## Checklist

<!--- Please delete options that are not relevant. -->

- [ ] Enable backports when necessary (fex. [for bug fixes](https://github.com/camunda/camunda/blob/main/CONTRIBUTING.md#backporting-changes), [for CI changes](https://camunda.github.io/camunda/ci/#when-to-backport-ci-changes), or [for documentation changes](https://camunda.github.io/camunda/ci/#documentation-specific-backporting-monorepo-docs-folders)).
- [ ] If this PR modifies the [C8 Orchestration Cluster E2E Test Suite](qa/c8-orchestration-cluster-e2e-test-suite), the relevant tests have been run via the [on-demand workflow](https://github.com/camunda/camunda/actions/workflows/c8-orchestration-cluster-e2e-tests-on-demand.yml) before requesting review. Any test failures are documented in the PR description and confirmed not to be regressions introduced by this PR.

## Related issues

closes #<issue number extracted from plan.md, or leave as "closes #" if not found>
BODY
```

**Writing rules:** Maximum 4 sentences. Plain prose only. No file lists, no finding counts, no cost figures.

## Step 3 — Write metadata

Write `pr-meta.json` into `artifactsDir` (Write tool with the literal path, or the heredoc below):

The `title` field is **the same text as the commit header** from the Message rules above — a
[Conventional Commits](https://www.conventionalcommits.org/) header the Camunda monorepo requires:

```
<type>: <description>
```

- **type** — dagrunner sets `DAGRUN_PR_TITLE_PREFIX` in your environment to the correct type prefix
  for this workflow (e.g. `feat:`). Use it verbatim if you can read it; reading it needs a variable
  expansion the sandbox may reject, in which case derive the type from `plan.md` and
  `implement/summary.md` (a bugfix workflow is `fix:`, a feature workflow `feat:`).
- **description** — whatever the Message rules require: names the effect, no scope, at most 120
  characters, no suffix. Example: `fix: prevent sign-in failure when the client secret is set in
  camunda.identity.clientSecret` (one line).

First, run this to get the branch name:

```bash
cd "<worktree>" && git rev-parse --abbrev-ref HEAD
```

Then write the file with the branch name, the literal paths and the other computed values (`title`,
`createdAt`) all substituted in as literal text (Write tool, or this heredoc):

```bash
cat > "<artifactsDir>/pr-meta.json" << 'META'
{
  "runId": "<runId>",
  "branch": "<branch name from the command above — literal text, not a variable>",
  "worktreePath": "<worktree>",
  "bodyPath": "<artifactsDir>/body.md",
  "title": "<the commit header from the Message rules>",
  "createdAt": "<ISO timestamp>"
}
META
```

Note: `prNumber` is NOT written here — dagrunner fills it after `gh pr create` returns. Leave
the field absent or `null` in this initial write; the `sibling-commands.md` script in Step 4b
handles the fallback.

Confirm both files exist:

```bash
ls -la "<artifactsDir>/"
```

## Step 4 — Backstop commit

Check for uncommitted changes in the worktree:

```bash
cd "<worktree>"
git status --short
```

No earlier node commits, so this step normally creates the commit. If the branch already holds the
run's commit from an earlier pass of this node (a gate amend: `git log --oneline <base>..HEAD`,
where `<base>` is the base branch named in `plan/plan.md`, normally `main`), amend that commit
instead of adding a second one.

If there are uncommitted changes, commit **only the declared deliverables** — never
`git add -A` / `git add .`. The worktree may hold unrelated dirty files (pre-existing
`package.json`/lockfile drift, `node_modules` symlinks created by a build) that must not ship
under the fix's authorship.

Build the expected-path list from the upstream artifacts (`implement/deliverables.txt`, plus
`fix/deliverables.txt` if the fix node wrote one):

```bash
cd "<worktree>"
cat "<runDir>/implement/deliverables.txt" "<runDir>/fix/deliverables.txt" 2>/dev/null \
  | grep -v '^$' | sort -u > "<artifactsDir>/deliverables.txt"
```

**If `deliverables.txt` is empty** (implement's step was skipped or predates this change): do not
fall back to `-A`. Run `git status --short`, then state in your own reasoning, path by path, what
you are about to add and why it belongs to the plan's change surface (`plan/plan.md`); exclude
anything else. Write only those paths, one per line, to `<artifactsDir>/deliverables.txt`.

Then stage exactly those paths, verify, and commit:

```bash
while IFS= read -r p; do [ -n "$p" ] && git add -- "$p"; done < "<artifactsDir>/deliverables.txt"

# Safety net: refuse to commit if anything staged is not on the list
unexpected=$(git diff --cached --name-only --no-renames | grep -vxF -f "<artifactsDir>/deliverables.txt")
if [ -n "$unexpected" ]; then
  echo "ERROR: staged paths not in deliverables.txt — refusing to commit:" >&2
  echo "$unexpected" >&2
  exit 1
fi
git commit -m "<header from the Message rules>" -m "<body, hard-wrapped at about 72 columns>"
```

If the safety net fires, stop and report the unexpected paths loudly in your final output; never
commit a partial set silently and never add the paths to the list just to get past the check
unless they are demonstrably part of the fix. Dirty files left out of the commit are expected —
list them in your final output.

The second `-m` is the body from the Message rules (problem and root cause first; omit it only when the
header says everything). No trailers. Run the self-check from the Message rules once the commit exists.

## Step 5 — Suggest reviewers (report-only)

Run exactly this one command, with the literal `runDir` from the run-environment block above (no
variable, no pipe, no redirect):

```bash
dagrun reviewers --run-dir "<runDir>"
```

It reads the Core Features Alpha team roster, your committed diff and the review queues from GitHub,
writes `reviewers.json` and `reviewers.md` into `artifactsDir` itself, and prints two suggestions —
an **Expert** and a **Stretch** — each with a one-line reason and the real numbers behind it.

- Put the **Expert** and **Stretch** lines it printed into your final output, verbatim. Do not
  re-rank, re-word or add anyone.
- **Report-only.** Never run `gh pr edit --add-reviewer`, `gh pr comment`, `gh api` writes or any
  other command that posts to GitHub, and never put a reviewer name or `@handle` into `body.md` or
  `pr-meta.json` — `body.md` is posted to GitHub verbatim.
- If the command exits non-zero it has already recorded the failure in `reviewers.json`. State
  `REVIEWER SUGGESTION FAILED: <the message it printed>` in your final output. Do **not** invent,
  guess or look up reviewers another way, and do not retry with other commands. A failed suggestion
  does not fail the PR — carry on to the next step.

## Step 6 — Reflections (optional, do this last)

After all artifacts are confirmed, write any tips about the PR process or code
area to <artifactsDir>/reflections.md. The SessionEnd hook captures this
automatically. Absence is fine.

## Done

Your work ends here. dagrunner runs `git push origin HEAD` and
`gh pr create --draft` from outside the agent session after this exits.
