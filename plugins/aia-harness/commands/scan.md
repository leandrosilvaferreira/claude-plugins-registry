---
description: Scan the current project and print a Claude Code harness diagnosis (read-only, writes nothing).
argument-hint: "[path]"
allowed-tools:
  - Bash
  - Read
  - AskUserQuestion
---

# Diagnose the project's harness readiness

Run the deterministic scanner and present the result. This command is read-only.

<!-- aia-harness:version-check -->
## Before anything else — plugin version check

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" version-check --json
```

Read `status` from the JSON:

- `"stale"` — report `running` → `latest`, then `AskUserQuestion`: **Update now** (run the
  returned `updateCommand`, then stop and tell the user to run `/reload-plugins` or start a new
  session and re-issue this command — a running plugin copy cannot hot-swap itself) or
  **Continue on the current version** (go straight to the next step).
- `"current"` or `"unknown"` — say nothing, continue.

This check never blocks: it exits 0 even when it cannot reach the registry, and `"unknown"`
means the answer is unavailable, not that something is wrong.
<!-- /aia-harness:version-check -->

## 0. Check system dependencies

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" check "${1:-$CLAUDE_PROJECT_DIR}" --json
```

On a repo where `gh` is found among the checked dependencies, this also runs
`gh auth status` to surface OAuth scope gaps — a network call, ~2.2s. `scan`
still writes nothing, so it stays read-only, but this step is not instant.

Read the returned JSON. If `status === "block"`: present the list of `missing[]`
with `installHint` for the user's platform and stop — do not execute the following steps.

1. Determine the target directory: `$1` if provided, otherwise `$CLAUDE_PROJECT_DIR`.

   <!-- aia-harness:target-dir-resolution -->
   Resolve this **once**, at the start, into a concrete literal absolute path.
   `$CLAUDE_PROJECT_DIR` is documented as available "when hooks are executed" but is not
   guaranteed inside the general-purpose Bash tool used to run these instructions — it can
   silently expand empty there, and the CLI then falls back to the shell's *current* working
   directory, which is wrong if the agent has since `cd`'d elsewhere (e.g. into the scratchpad
   for intermediate file work). Reuse that one resolved literal path in every subsequent CLI
   invocation for the rest of this command — never re-expand a bare `$CLAUDE_PROJECT_DIR` in a
   later, separately-issued Bash call, since each Bash tool call is a fresh shell (only cwd
   persists, not exported variables) and an earlier `cd` silently redirects any later
   bare-env-var fallback to the wrong place.

2. Run:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" scan "${1:-$CLAUDE_PROJECT_DIR}"
   ```

3. Present the diagnosis to the user: primary language, stack,
   package manager, frameworks, monorepo, canonical commands, architecture
   domains, and any existing harness artifacts.
4. If `profile.githubPM.detected` is true, add a "GitHub PM" section to the report:
   - Remote: github.com detected ✓
   - Issue templates: present / absent
   - Workflows: present / absent
   - pm-config.json: configured / not configured
   - Suggest `/add-github-pm` if not yet installed.

5. **Graphify git hooks:** If `profile.vcs.isGit` is true **and** a `graphify-out/` directory exists in the target project (indicating graphify has been initialized):
   - `profile.existingHarness.graphifyGitHooks.postCommit: true` → ✅ post-commit hook installed
   - `profile.existingHarness.graphifyGitHooks.postCommit: false` → ⚠ post-commit hook not installed
   - `profile.existingHarness.graphifyGitHooks.postCheckout: true` → ✅ post-checkout hook installed
   - `profile.existingHarness.graphifyGitHooks.postCheckout: false` → ⚠ post-checkout hook not installed

   If either hook is missing, suggest: "Run `/aia-harness:doctor` to install the graphify hooks."
   If `graphify-out/` does not exist (graphify not initialized) or not a git repo, omit this section silently.

## 6. Harness drift (only if already configured)

If the project already has the harness installed (gate: `existingHarness.claudeMd === true` in
the scan JSON), run a dry-run apply to detect drift (omitting `--yes` keeps this read-only — no
files are written):

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" apply "${1:-$CLAUDE_PROJECT_DIR}" --json
```

Parse the returned JSON `conflicts[]` array — each entry is
`{ id, relPath, category, pendingPath }`. Merging is the default apply behaviour, so an
artifact that exists and differs from the current plugin version is reported there; the
legacy `differs[]` array is still part of the JSON shape but a dry run never fills it.
If `conflicts[]` is non-empty:

- For each unique category in `conflicts[]`, print one line: `"N <category> artifact(s) are out of date vs the current plugin version."`
- Also grep the root `CLAUDE.md` file for the marker `aia-harness:agent-routing`. If the marker
  is absent **and** `.claude/agents/*.md` files exist in the target project (derive "agents exist"
  from disk: `ls "${1:-$CLAUDE_PROJECT_DIR}/.claude/agents/"*.md 2>/dev/null`), note:
  `"⚠ Superpowers bridge (aia-harness:agent-routing) is missing from CLAUDE.md while agents exist."`
- Same check for the marker `aia-harness:parallel-sdd` (rendered by the same `## Workflow &
  Agents` block, under the same "agents exist" condition). If absent while agents exist, note:
  `"⚠ Parallel wave execution (aia-harness:parallel-sdd) is missing from CLAUDE.md while agents exist."`
- Same check for the marker `aia-harness:lean-delivery` (always rendered — no "agents exist"
  condition). If absent, note:
  `"⚠ Lean delivery (aia-harness:lean-delivery) is missing from CLAUDE.md."`
- Same check for the marker `aia-harness:self-improvement` (always rendered). If absent, note:
  `"⚠ Self-improvement (aia-harness:self-improvement) is missing from CLAUDE.md."`

A dry run **reports** every conflict and **writes nothing** — no pending file is staged, so
each entry's `pendingPath` is only where the fresh content *would* go. Do not print it as if
it existed and do not read from it: staging those files belongs to `/aia-harness:doctor` and
`/aia-harness:patch`, never to this command.

Then point the user to:

- `/aia-harness:doctor` for guided fixes of out-of-date artifacts
- `/aia-harness:patch` to merge specific categories and adjudicate each conflicting file

If `conflicts[]` is empty and all four markers are present (agent-routing, parallel-sdd,
lean-delivery, self-improvement — the first two only count when agents exist), omit this section silently.

Do **not** write any files. If the user wants to scaffold the harness, point them to
`/aia-harness:init`.

If the scanner cannot find Node.js, tell the user to install Node 18+ or set
`CLAUDE_NODE`, and offer to run the diagnosis manually instead.
