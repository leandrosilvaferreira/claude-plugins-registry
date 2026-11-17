---
description: Mine this project's Claude Code sessions for repeated friction, then propose harness fixes one by one and record each decision in the proposal ledger.
argument-hint: "[path] [--since=YYYY-MM-DD]"
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - AskUserQuestion
  - Skill
---

# Retro: improve the harness from past sessions

Target directory: the first argument that does not start with `--`, else `$CLAUDE_PROJECT_DIR`. Skip every argument that starts with `--` (for example `--since=2026-11-01`); pass it to the skill unchanged.

<!-- aia-harness:target-dir-resolution -->
Resolve this **once**, at the
start of this command, into a concrete literal absolute path. `$CLAUDE_PROJECT_DIR` is documented
as available "when hooks are executed" but is not guaranteed inside the general-purpose Bash tool
used to run these instructions — it can silently expand empty there, and the CLI then falls back
to the shell's *current* working directory, which is wrong if the agent has since `cd`'d elsewhere
(e.g. into the scratchpad for intermediate file work). Reuse that one resolved literal path in
every subsequent invocation below, never re-expand a bare `$CLAUDE_PROJECT_DIR` in a later,
separately-issued Bash call, since each Bash tool call is a fresh shell (only cwd persists, not
exported variables) and an earlier `cd` silently redirects any later bare-env-var fallback to the
wrong place.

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

Invoke the `retro-workflow` skill: use the `Skill` tool with `skill: "aia-harness:retro-workflow"` and `args:` the resolved path, then the optional `--since=YYYY-MM-DD` flag if the user gave one.

Do **not** re-implement the flow here — the skill owns every step. This command never commits on the current branch and never sends anything to the aia-harness repository.
