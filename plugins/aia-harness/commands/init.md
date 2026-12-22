---
description: Scan the project and scaffold a full Claude Code harness — diagnose, approve, then apply with diffs.
argument-hint: "[path]"
allowed-tools:
  - Bash
  - Read
  - Edit
  - Write
  - AskUserQuestion
---

# Initialize the project's Claude Code harness

Use the **harness-engineering** skill (`Skill` tool, `skill: "aia-harness:harness-engineering"`).
Run the deterministic core, then gate every write behind explicit user approval.
Never overwrite a file without showing a diff first.

Target directory: `$1` if provided, else `$CLAUDE_PROJECT_DIR`.

<!-- aia-harness:target-dir-resolution -->
Resolve this **once**, at the
start of this command, into a concrete literal absolute path. `$CLAUDE_PROJECT_DIR` is documented
as available "when hooks are executed" but is not guaranteed inside the general-purpose Bash tool
used to run these instructions — it can silently expand empty there, and the CLI then falls back
to the shell's *current* working directory, which is wrong if the agent has since `cd`'d elsewhere
(e.g. into the scratchpad for intermediate file work). Reuse that one resolved literal path in
every subsequent CLI invocation for the rest of this flow — never re-expand a bare
`$CLAUDE_PROJECT_DIR` in a later, separately-issued Bash call, since each Bash tool call is a
fresh shell (only cwd persists, not exported variables) and an earlier `cd` silently redirects any
later bare-env-var fallback to the wrong place.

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

## Flow

## 0. Check system dependencies

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" check "${1:-$CLAUDE_PROJECT_DIR}" --json
```

If `status === "block"`: present the list of `missing[]` with `installHint`
for the user's platform and stop — do not execute the following steps.

If the payload carries a `ghAuth` object, report it but **never stop on it** —
a harness scaffolds fine without GitHub access:

- `ghAuth.available === false` → tell the user `gh` was found on disk but
  could not be executed (a corrupt binary, a permission problem, or a
  non-functional shim). Nothing else about its auth state could be
  determined, so ignore `ghAuth.missing` here — it is an artifact of the
  failure, not a finding — and say only this. Tell them to verify the
  installation themselves by running `gh --version`. Never suggest
  `gh auth refresh` or `gh auth login` — neither can fix a binary that will
  not start.
- `ghAuth.envTokenOverride === true` → tell the user `GH_TOKEN`/`GITHUB_TOKEN`
  is set in their environment, that `gh` uses it instead of their keyring login,
  and that `gh auth refresh` cannot change its permissions. Fix:
  `unset GH_TOKEN GITHUB_TOKEN`.
- otherwise, `ghAuth.authenticated === false` →
  tell the user `gh` is installed but not logged in. Give them this command
  verbatim to run in their own terminal, with `ghAuth.missing` joined by commas
  in place of `<scopes>`: `gh auth login -h github.com -s <scopes>`. Do not
  offer to run it yourself (it is an interactive browser flow), and do not
  suggest a personal access token as an alternative.
- otherwise, `ghAuth.missing` non-empty → tell the user which scopes are missing
  and give them `ghAuth.refreshCmd` verbatim to run in their own terminal. Note
  that it adds scopes without revoking existing ones. Do not offer to run it
  yourself (it is an interactive browser flow), and do not suggest a personal
  access token as an alternative.
- `ghAuth.missing` empty and no override (and authenticated) → say nothing.

1. **Diagnose.** Run and present the report:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" scan "${1:-$CLAUDE_PROJECT_DIR}"
   ```

2. **Plan.** Get the machine-readable plan:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" plan "${1:-$CLAUDE_PROJECT_DIR}" --json
   ```

   Summarize the proposed artifacts grouped by category, each with its rationale
   and session context cost. Call out the total context cost.

3. **Consent gate.** Use `AskUserQuestion` (multi-select) to let the user choose
   which artifact groups to apply. Groups include our own files (CLAUDE.md,
   rules, settings, hooks, skills, .mcp.json) **and ECC-sourced assets selected
   for the detected stack** — `agents` (reviewers/build-resolvers), ECC `skills`,
   and mirrored ECC `rules` under `.claude/rules/ecc/`. Default-select items
   marked `selected`; leave `opt-in` items (e.g. `.lsp.json`, the market install
   script) unchecked. Mention the ECC attribution (MIT, Affaan Mustafa).

   The **`.mcp.json` group proposes `context7`** (plus `playwright` when
   Playwright/Cypress is detected) — key-free, nothing to fill in.
   On confirmation, apply writes it to
   the target's project-root `.mcp.json` using `${ENV}` placeholders only, and adds
   env keys to `.claude/settings.local.json` for the user to fill only when a
   selected server requires one (e.g. `SUPABASE_ACCESS_TOKEN`). This is suggested
   per-target — aia-harness never ships a plugin-level `.mcp.json`.

   **Also ask one dedicated single-select question: "Stop verification".** Phrase
   it plainly, e.g. *"Run lint + typecheck when the agent finishes and block until
   they pass, so it fixes its own errors? (recommended)"* — list **"Yes,
   recommended"** first and **"No, just remind me"** second. Do **not** mention any
   CLI flag. This maps to the strict Stop hook (default on): the generated
   `verify-on-stop.mjs` runs the detected lint/typecheck and blocks with the error
   fed back, while a `set-files-changed.mjs` PostToolUse hook scopes it to sessions
   that edited code. If the project has neither a lint nor a typecheck command,
   skip the question (strict has nothing to run). Remember the choice for apply.

   **Also ask one dedicated single-select question: "Large-file guard".** The
   `large-file-warning.mjs` hook is **mandatory** (always installed) — this question
   only picks its *mode*, never whether to install it. Phrase it plainly, e.g.
   *"When a source file exceeds 350 lines, should the agent **block and refactor before finishing** (new project, start clean) or **only suggest and confirm** (legacy project, no auto-block)?"* — two options:
   **"Block and refactor now"** (→ `--large-files=block`) and **"Only suggest, no block"**
   (→ `--large-files=advisory`). **Order them so the option matching the
   scan's "Large source files → recommended guard" comes first, labelled
   "(recommended)"** — the scan recommends `block` for a clean repo and `advisory`
   for one with pre-existing oversized files. Do **not** mention the CLI flag.
   Remember the choice for apply.

   **If `profile.githubPM.detected` is true**, also offer a dedicated single-select
   question: "GitHub PM (issues, Projects v2, workflows)".
   Phrase: *"The project uses GitHub. Install the GitHub PM pillar? (skill /pm:*, issue templates,
   4 GitHub Actions workflows, pm-config template)"*
   Options: **"Yes, install"** (→ include `github-pm` category) first, **"No"** second.
   Mention: "Requires configuration via `/pm:setup-project` after installation."
   `defaultSelected: false` — always opt-in.

4. **Preview & diffs.** Run a dry run to preview, and for any artifact whose
   target already exists, show the diff before deciding to overwrite. Merging is the
   default, which is what makes the preview honest when the project already has some
   of these files:
   every target that exists, differs, and has no mechanical merge strategy is reported
   in `conflicts[]` instead of being counted as a clean write. A dry run still writes
   nothing at all — not even the pending copies:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" apply "${1:-$CLAUDE_PROJECT_DIR}" --merge --only=<ids> --large-files=<mode> --json
   ```

5. **Apply.** Once approved, write the selected artifacts in merge mode. **If the
   user chose "No, just remind me" for Stop verification, add `--no-strict`** (strict
   is the default otherwise). **Pass the Large-file guard choice as
   `--large-files=block` or `--large-files=advisory`** (the hook is always installed;
   the flag only picks its mode):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" apply "${1:-$CLAUDE_PROJECT_DIR}" --yes --merge --only=<ids> --large-files=<mode> --json [--no-strict]
   ```

   On a virgin project merging changes nothing — every target is missing, so every
   artifact is simply created. It earns its keep when init runs over a project that
   already has some of these files: those keep whatever the user put in them and come
   back in `conflicts[]` rather than being silently replaced. Work through every entry
   using **`patch.md` section 7 ("Adjudicate each conflict")** — `Read`
   `${CLAUDE_PLUGIN_ROOT}/commands/patch.md` and follow that section as written rather
   than improvising a diff review here. Its three preconditions are satisfied by the
   merge run above, the `plan --json` from step 2, and the target path resolved at the
   top of this flow. Delete the staging directory as that command's step 8 describes
   once every conflict has an answer.

   Add `--force` **only** for a specific artifact the user explicitly approved
   overwriting after seeing its diff in step 4, and only as a separate
   `--only=<that one id>` call. It bypasses every merge strategy and overwrites
   wholesale, so it must never be applied to the whole selection.

   **Never force an id whose `mergeStrategy` is `merge-section`** — check that
   artifact's `mergeStrategy` field in the `plan --json` from step 2 before
   running `--force` on it. `--force` bypasses merge strategies entirely and
   falls straight through to a raw overwrite of the whole target file, which
   for a merge-section artifact reduces it to that lone section and destroys
   every sibling section it has (graphify, other pillars, hand-written notes,
   etc.). A merge-section artifact the user wants overwritten is exactly what
   **`patch.md` section 7 ("Adjudicate each conflict")** is for — `Read`
   `${CLAUDE_PLUGIN_ROOT}/commands/patch.md` and follow that section as
   written instead of forcing it.

5.5. **Enrich CLAUDE.md.** After apply, analyze the target project in 3 passes and rewrite the AI-ENRICH-marked sections of the generated `CLAUDE.md`. Do not alter `## Stack`, `## Canonical commands`, or `## Skills`. **Never touch any section carrying the `aia-harness:fixed` marker** (root `## Engineering rules`, domain `## Rules`) — those are non-negotiable baseline rules that must survive verbatim; you may only add to `## Conventions` / `## Local conventions`, never relocate rules out of the fixed section.

   **Pass 1 — Structure and responsibilities.** Run:

   ```bash
   find "${1:-$CLAUDE_PROJECT_DIR}" -maxdepth 3 \
     -not -path '*/node_modules/*' \
     -not -path '*/.git/*' \
     -not -path '*/vendor/*' \
     -not -path '*/.next/*' \
     -not -path '*/dist/*' \
     -not -path '*/.nuxt/*' \
     -not -path '*/target/*'
   ```

   Also read: `README.md` or `README` (root), `docs/` up to 2 levels (if present), and root config files (`package.json`, `composer.json`, `pyproject.toml`, `pom.xml`, `go.mod`, `Cargo.toml`). Goal: understand top-level module responsibilities and relationships.

   **Pass 2 — Real source patterns.** Based on the frameworks detected in the scan profile, read the key directories below (2–4 representative files per directory):

   | Framework | Directories to read |
   | --- | --- |
   | Next.js | `app/`, `src/app/`, `pages/`, `middleware.ts`, `lib/` |
   | Nuxt | `pages/`, `server/`, `composables/`, `plugins/` |
   | React (SPA) | `src/`, `src/components/`, `src/hooks/`, `src/pages/` |
   | Angular | `src/app/`, `src/app/core/`, `src/app/shared/` |
   | Laravel | `app/Http/Controllers/`, `routes/`, `app/Models/`, `resources/views/` |
   | Adianti | `app/control/`, `app/model/`, `app/view/`, `index.php` |
   | NestJS | `src/`, `src/modules/`, `src/common/` |
   | Quarkus | `src/main/java/`, `src/main/resources/` |
   | Spring Boot | `src/main/java/`, `src/main/resources/application*.yml` |
   | Go | `cmd/`, `internal/`, `pkg/`, `api/` |
   | Django | `apps/`, `config/`, `requirements*.txt` |
   | FastAPI | `app/`, `app/routers/`, `app/models/` |

   Goal: detect real patterns — naming conventions, import structure, error handling style, test organization.

   **Pass 3 — Synthesize and rewrite.** Using data from passes 1 and 2, edit the root `CLAUDE.md`:

   1. Rewrite the root `## Architecture map`: one line per relevant module/directory, describing **responsibility + relationships** (e.g. "protected by middleware X", "consumes service Y via lib/Z"). Omit obvious directories (`node_modules`, `dist`, `.git`). Max 15 entries.
   2. Rewrite the root `## Conventions`: 4–7 **project-specific** conventions detected from the source — concrete and actionable, not generic. Keep each convention to 1–2 lines; when one needs deeper detail, write the detail as a path-scoped rule under `.claude/rules/` (`paths:` frontmatter) and leave a one-line pointer in `CLAUDE.md` — the root file loads every session, rules load lazily. Replace only the placeholder line under `## Conventions`. **Do not touch `## Engineering rules`** (the `aia-harness:fixed` section) — those non-negotiable rules stay verbatim; never move, reword, or drop them.
   3. Remove every `<!-- AI-ENRICH: ... -->` comment from the root `CLAUDE.md` you touched, but **keep every `aia-harness:fixed` marker** so the protected rules stay flagged for future audits.
   4. Show a diff of the root `CLAUDE.md` versus the skeleton. Wait for explicit user approval before writing with `Edit`.

5.6. **Intermediate CLAUDE.md (domain enrichment).** Invoke the `aia-harness:revise-claude-md` skill (Skill tool, `skill: "aia-harness:revise-claude-md"`, `args: "${1:-$CLAUDE_PROJECT_DIR}"`) to generate rich domain `CLAUDE.md` files for strategic subdirectories. This runs:

- Phase 1: maps domains (base from scan + expansion) and applicable rules; presents plan for approval.
- Phase 2: reads real source files + rule files per domain; generates rich `CLAUDE.md` with `## Key patterns`, `## Applied rules`, and `## Local conventions`; shows diff; writes on consent.

   If the user skips this step, the domain `CLAUDE.md` files remain as generic skeletons that can be enriched later by running `/aia-harness:revise-claude-md` directly.

5.7. **Seed unit tests (if missing).** Read `profile.testing` from the JSON returned by scan/plan.
   **If `testing.configured === false` and `testing.recommended` is not null**, offer
   to configure now with `AskUserQuestion` (single-select):
   *"This project has no unit tests. Configure now? Recommended: `<testing.recommended>`."*
   — options: **"Yes, configure"** / **"Yes, but choose another framework"** / **"No, for now"**.

- **"Yes"** → invoke the **`setup-testing`** skill via `Skill` tool with `skill: "setup-testing"`
     (it installs the framework with confirmation, writes the config + 1 real test in an existing
     module, wires the `test` script and runs until green).
- **"Yes, but choose another"** → ask which framework and pass the choice to the skill (same `Skill` tool).
- **"No"** → proceed without configuring; the skill is installed for `/setup-testing` later.

   If `testing.configured === true`, skip this step silently.

6. **Review.** Launch the `harness-reviewer` agent to audit the written files for
   secrets, fail-open hooks, and over-broad permissions. Apply its fixes — but
   **never change `settings.json` `model` (`opusplan` is intentional: Opus plan /
   Sonnet exec), nor the
   `env.ANTHROPIC_DEFAULT_OPUS_MODEL` / `env.ANTHROPIC_DEFAULT_SONNET_MODEL` /
   `env.ANTHROPIC_DEFAULT_HAIKU_MODEL` pins**.
   If a finding proposes a concrete model id or an effort cap, discard it.
   The Opus and Sonnet pins need Claude Code 2.1.354 or later: run `claude --version`, and if it is
   older, tell the user to update it or to override the pins in `.claude/settings.local.json`.

7. **Wrap up + install dependencies — ask, then run; never leave it as a file to
   remember.** Drive each install **interactively** with `AskUserQuestion`. Do not
   just print a summary and stop, and do not tell the user to run a script "later".

   a. **Plugins.** If `scripts/install-plugins.mjs` was written, use `AskUserQuestion`
      to ask whether to install the N suggested plugins now (per-stack LSP,
      code-review, hookify, context7, …). On approval, run it (idempotent,
      user-level):

      ```bash
      node "${1:-$CLAUDE_PROJECT_DIR}/scripts/install-plugins.mjs" -y
      ```

      On decline → `/aia-harness:add-plugins` later.

   b. **Project tools (machine deps).** The project-level tools: caveman / ponytail install as global Claude Code plugins (Step 3 of add-tools); worktrees skill is vendored by apply — nothing to install for worktrees. The ones that need
      a machine-level install are **rtk** (token-proxy binary; its hook is wired and
      no-ops until present) and **graphify** (code-graph; needs `uv`). Use **one
      `AskUserQuestion` (multi-select)** listing only the wired ones (check
      `.claude/settings.json` / `.graphifyignore`) so the user ticks which to install.
      For each selected, check its package manager exists first, run it, tolerate
      failure, and report:
      - **rtk:** `command -v brew >/dev/null && brew install rtk || curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | sh`
      - **graphify:** `uv tool install "graphifyy>=0.9.101"` only.

        *NOTE: never run `graphify install --project`, `graphify hook install`, `graphify .` or `graphify update .`. The harness already wired the skill, hooks and git rebuild hooks; the first graph build is bootstrapped by the hook.*

      This is the same set `/aia-harness:add-tools` step 3 installs — defer there for
      anything more.

   c. **MCP secrets.** Env values are only needed when a selected server requires
      one (e.g. `SUPABASE_ACCESS_TOKEN`): that server is written to `.mcp.json` but
      inert until its key is filled in `.claude/settings.local.json` (gitignored).
      List exactly which keys to fill — there may be none, since the default
      `context7` server is key-free.

   d. **Restart.** Remind the user to **restart Claude Code** so new hooks, plugins,
      and MCP servers load.

8. **Second opinion (Claude's own recommendations) — then apply, don't just print.**
   Invoke the **`claude-automation-recommender`** skill on this project so Claude
   reviews the result and suggests further automations (hooks / subagents / skills
   / plugins / MCP). Present its findings grouped by category and note which overlap
   what aia-harness already installed.

   **How to invoke:** use the `Skill` tool with `skill: "claude-code-setup:claude-automation-recommender"`.
   Do **not** use the `Agent` tool — this is a skill, not an agent type.
   Check the available-skills list first: if `claude-code-setup:claude-automation-recommender` is not listed,
   the plugin is not installed — skip to the "not installed" path below.

   Then **make them actionable** — never end by only printing the suggestions:

   1. Use `AskUserQuestion` (multi-select) listing the genuinely-new
      recommendations so the user picks which to apply.
   2. For each selected item, apply it now, re-confirming before any write:
      - **new skill / agent / hook file** → create it with `Write` (show the
        content first); if it is a hook, also wire it in `.claude/settings.json`
        with `Edit` (show a diff) and add a compliance test if appropriate.
      - **settings/permission/hook tweak** → `Edit` `.claude/settings.json` (diff first).
      - **plugin / MCP** → run `/aia-harness:add-plugins` or `/aia-harness:add-mcp`.
   3. Leave unselected items as a short "later" list.

   If recurring or high-value, suggest contributing the automation back into
   aia-harness so every future project gets it by default.

   If the skill is not installed, tell the user it ships in the `claude-code-setup`
   plugin (`claude plugin install claude-code-setup@anthropics/claude-plugins-official`)
   and skip gracefully. Apply nothing without explicit approval.
