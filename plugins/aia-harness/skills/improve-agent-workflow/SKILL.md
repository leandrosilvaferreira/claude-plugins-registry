---
name: improve-agent-workflow
description: >
  Improves one project subagent in .claude/agents from evidence: ranks the most-dispatched
  agents, analyzes the chosen one in five parallel read-only lanes (real runs, harness,
  architecture, Anthropic docs, business rules), writes a checklist plan with a check per
  task, implements it only after the user says so, and verifies every task independently.
  Use through /aia-harness:improve-agent, or when the user asks to improve, audit, tune or
  rewrite a project subagent, or which agents were used most in recent sessions.
argument-hint: "[path] [agent-name]"
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
  - Edit
  - Write
  - AskUserQuestion
  - Agent
  - ToolSearch
  - EnterWorktree
  - ExitWorktree
---

# Improve-agent workflow

Input: a resolved absolute project path, then an optional agent name.

Improve one project subagent from evidence: its real runs, the project harness, the real architecture and current Anthropic guidance. The user picks the agent, approves a checklist plan, and an independent verifier checks every task after implementation.

**Core principle:** an agent prompt is only as good as its fit to this project. Every change in the plan cites evidence (a run, a rule, a file, a doc). Every task in the plan has a check that proves it landed.

You orchestrate. Analysis and implementation go to subagents. You read their reports, decide, talk to the user and keep the plan file.

The skill needs no aia-harness setup in the project. Every optional source below (CLAUDE.md, rules, hooks, memory, review agents, MCP servers, `gh`) is used when present and reported as missing when absent. Absence is never a finding against the agent.

## Setup

Resolve these once, as literal values, and reuse them in every later call and lane prompt. A subagent receives literal text: never pass it `${CLAUDE_PLUGIN_ROOT}`.

- `<REPO>`: the resolved project path.
- `<SKILL_DIR>`: `node -p "require('node:path').resolve(process.argv[1])" "${CLAUDE_PLUGIN_ROOT}/skills/improve-agent-workflow"`.
- Git: `git -C "<REPO>" rev-parse --is-inside-work-tree`. Not a git repository: the scripts use `<REPO>` as the root, and step 7 works in place, without a worktree. Say so to the user once.

## Flow

```text
1 rank -> 2 user picks -> 3 five lanes in parallel -> 4 findings -> 4a frontmatter audit -> 4b business-rule cut -> 5 plan file + checklist
  -> 6 user: adjust (back to 5) | implement | cancel -> 7 implement -> 8 verify checklist -> 9 report
```

Steps 1 to 6 are read-only, except the plan file of step 5. Stop for the user only at step 2, step 6 and on a blocker. Never implement before an explicit "implement".

## 1. Rank the agents

```bash
node "<SKILL_DIR>/lib/agent-usage.mjs" rank --repo-root "<REPO>" --sessions 30 --top 10
```

It counts subagent dispatches in the 30 most recent sessions that dispatched any subagent, main checkout and Claude Code worktrees included. A session with no subagent does not use up the window. It keeps only agents with a file in `<REPO>/.claude/agents/` (only those can be improved) and lists the others in `excluded`.

`sessionsScanned` is 0: stop here. Tell the user that no Claude Code sessions with subagent dispatches were found for this project (transcripts are read from `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`), and end.

`top` is empty while `sessionsScanned` is above 0: stop here. Tell the user that the project has no editable agent with recorded dispatches (plugin and built-in agents cannot be edited here), list `excluded` with counts, and end. An agent named in the input that has a file in `.claude/agents/` skips steps 1 and 2.

## 2. User picks

Pick in the chat, not in a dialog: a dialog covers the table and allows only 4 options.

1. Print the rows from step 1 as a numbered markdown table: rank, agent, dispatches, sessions, last use (`YYYY-MM-DD`).
2. Add one line: the window (last N sessions with subagents, from-to dates) and that the list holds editable agents only.
3. Add one line with the excluded agents and their counts.
4. Fewer than 10 editable agents: show what exists and say how many.
5. Ask the user to reply with the agent number or name, then end the turn. Do not use `AskUserQuestion` for this step.
6. The user asks for more: rerun step 1 with a larger `--top` and continue the numbering.

## 3. Five lanes, one message

Prior decisions: search the project's own long-term memory with the agent name. Use a memory MCP (for example `mcp__obsidian__search_notes_tool`, loaded via `ToolSearch`) only when `<REPO>/.mcp.json` declares it: a session MCP can serve another project's vault. Else Grep `<REPO>/.claude/memory/` and any vault folder inside `<REPO>` for the agent name. Paste what you find as `<PRIOR_DECISIONS>`, or "none".

Get the runs:

```bash
node "<SKILL_DIR>/lib/agent-usage.mjs" runs --repo-root "<REPO>" --agent <name> --limit 30
```

Save the output to `<REPO>/.claude/tmp/agent-improve/<name>/runs.json`. These are the agent's last 30 runs, which can be older than the ranking window. Fewer than 30 runs: analyze all of them and state the count in the plan. Zero runs: skip lane S, and the plan states "0 runs".

Fill every placeholder listed at the top of [references/lanes.md](references/lanes.md) (`<AGENT>`, `<REPO>`, `<RUNS>`, `<PRIOR_DECISIONS>`, `<MODEL>`, `<DATE>`, `<OWNER_REPO>`, `<SKILL_DIR>`, `<COMMANDS>`, `<REVIEW_SOURCE>`; each line there says where its value comes from). The two that need a look:

- `<COMMANDS>`: the `commands` object of `node "${CLAUDE_PLUGIN_ROOT}/bin/harness.mjs" scan "<REPO>" --json` (read-only).
- `<REVIEW_SOURCE>`: a cheap look only. Are there `.claude/agents/review-*.md` files? Does the project's review skill write a summary marker into PR comments? Name what you find, or "none". Write no detection code.

Dispatch the lanes in one message, read-only, each with its prompt from [references/lanes.md](references/lanes.md) and every placeholder filled with a literal value:

| Lane | Agent | Answers |
| --- | --- | --- |
| S — sessions | `general-purpose`, `model: sonnet` | what the agent did wrong in its runs, and what each dispatch had to repeat |
| H — harness | `general-purpose`, `model: sonnet` | contradictions, gaps and redundancy against what the project has (CLAUDE.md, rules, hooks, memory, routing table), plus the gate map |
| A — architecture | `aia-harness:architecture-mapper`, `model: haiku` | every path, lib, command and convention the agent cites, checked against the real project |
| B — best practices | `claude-code-guide` (no `model`: it declares its own) | current subagent frontmatter and prompting guidance for the agent's model, with sources |
| N — business rules | `general-purpose`, `model: sonnet` | the business rules of the agent's domain, whether a gate enforces each, which review lens catches it, and whether the agent broke it |

Lane S reads every run in `runs.json`, never a sample. A lane that returns no findings with evidence, or ends in an error: redispatch it once. Spot-check two of lane A's "exists?" rows yourself (Haiku result).

## 4. Findings

Merge the reports yourself. Keep a finding only with evidence: a session id with a short quote, a `file:line`, or a source URL. Classify each one:

- **contradiction** — the agent says X, a rule or the code says not-X
- **gap** — a rule or trap the agent's work needs and the body does not reach (inline or by pointer)
- **stale** — a path, lib, command or name that does not exist
- **noise** — generic text with no project meaning, or a restated rule that lint, a hook or CLAUDE.md already covers
- **behavior** — a failure seen in runs: an implementer that skipped a check no automatic gate runs, ran what automatic gates already run, retried a refused command, asked a question it cannot ask, or claimed done unverified

Gate policy for the behavior class, judged against lane H's gate map: an agent that implements or fixes runs only the checks that no automatic gate runs inside a subagent. It never repeats what a hook, pre-commit, pre-push or CI already runs on its files. A review agent runs no check when the project's review engine runs the gates. Example of a result, from one project: "typecheck and focused tests yes, because no hook runs them in a subagent; lint and the full suite no, because a PostToolUse hook and CI run them; build only for a new route, because CI does not build". Derive the policy of this project from its own gate map; never copy the example.

0 runs: the behavior class has no evidence; say so in the plan.

Check the recurring traps against the agent too: the base table in [references/agent-checklist.md](references/agent-checklist.md), and `<REPO>/.claude/agent-improve/traps.md` when it exists (the project's own traps, same table shape).

### Grow the trap table

Add a trap, or extend one, only when all four conditions hold:

1. The cause is the harness or the platform (a hook, a tool, the model, the dispatch, an output cut, a gate scope), not the agent's domain rules.
2. It can hit at least one other agent in `.claude/agents/`. Name that agent in the plan.
3. It has evidence from this run: a session id with a quote, a `file:line` or a URL.
4. No existing row, in either table, has the same cause. If one does, extend its "How to see it" or "Why it matters" instead.

A trap that passes becomes its own checklist task in step 5, file `<REPO>/.claude/agent-improve/traps.md` (created by that task when missing, with the base table's header), checked by a Grep count. Never write a trap into the plugin's files. A trap that fails stays only in the plan. Never add a row for a domain rule, a one-off failure or a guess.

## 4a. Frontmatter audit

Always run it: the frontmatter decides when the agent is called, on which model and with which tools.

```bash
node "<SKILL_DIR>/lib/frontmatter-check.mjs" "<REPO>/.claude/agents/<name>.md"
```

Then judge each field against [references/frontmatter.md](references/frontmatter.md) and lane B's report. Lane B wins where the docs changed; report each such difference in step 9 as "plugin reference out of date". Never edit the plugin's reference files.

- `name` and every field spelled and valued as the docs say (the script's `errors`)
- `description`: what the agent does, the real paths it owns, what goes to another agent, a "Use … when" trigger, one to three sentences, no caps emphasis, consistent with the project's routing row (if it has one) and not overlapping a peer's scope. If the project has `.claude/rules/agent-frontmatter-standard.md`, lane H reports any divergence from it, and the proposed description follows that project standard (so it also passes `/aia-harness:revise-agent-routing`). The same holds for any other frontmatter standard the project has.
- `model` and `effort` fit the work seen in lane S, judged with the `## Model choice` table of references/frontmatter.md and lane B point 5; tune `effort` before a tier change. Check that the routing row and the dispatch `model` agree, or mark "n/a" when the project has no routing table.
- `tools` least privilege for a read-only agent; no reliance on tools removed from subagents
- `skills`, `memory`, `omitClaudeMd` and the other fields only with evidence

Every error and every warning becomes a finding, unless you write why it stays (for example a deliberate `Skill` in `tools`).

Do not call `/aia-harness:revise-agent-routing` here: it edits and asks per agent, and this step is read-only. A description or routing-row change is a checklist task.

## 4b. Business-rule cut

The agent must get the business rules of its domain right the first time. It must not become a second reviewer when the project has a review engine that checks them on every diff.

Take lane N's matrix and decide each rule. A rule goes **inline** in the agent body only when all three hold:

1. It belongs to the agent's domain (it covers files the agent edits).
2. No deterministic gate enforces it (lint, hook, typecheck, a test in CI) on the agent's files. A gate scoped to other folders does not count: check its scope in the config.
3. There is evidence the agent breaks it (a lens finding or a user correction on its code), or a breach is irreversible (money moved, cross-tenant data, an external status written without its source). With 0 runs, only the irreversible branch applies.

Otherwise:

- **pointer** — in the domain and condition 2 holds, but no evidence and no irreversible risk: the rule file goes in the agent's read-first table, with no inline line.
- **review-only** — a gate enforces it, or it is outside the domain: nothing in the agent.

An inline rule is one line: the rule, the reason, the source file. Never a copy of the rule text, and never a self-review checklist that mirrors a review lens.

## 5. Plan file

Write `<REPO>/.claude/tmp/agent-improve/<name>/plan.md`. Never `/tmp`, never `docs/`. Then run `git -C "<REPO>" check-ignore -q .claude/tmp/agent-improve/<name>/plan.md`. Exit code 1: tell the user the plan folder is not gitignored (exit code 128 means the project is not a git repository: say nothing about ignore rules), and do not add it to `.gitignore` yourself.

The shape is fixed:

```markdown
# Improvement plan — <agent> · Revision 1 · <YYYY-MM-DD>

## Diagnosis
<metrics table from lane S, or "0 runs"; 5-10 findings, each with class and evidence>

## Frontmatter
<one line per field: current → proposed, or "conforms"; the frontmatter-check result>

## Business rules
| Rule | Source | Gate? | Lens | Agent broke it? | Decision |
| --- | --- | --- | --- | --- | --- |
| <one line> | <rule file / note / memory> | <lint/hook/test or "no"> | <lens or "—"> | <evidence, "no" or "no evidence"> | inline / pointer / review-only |

## Checklist
- [ ] T1 — <one change, imperative> · File: <path> · Evidence: <finding ref> · Check: <command or observable that proves it>
- [ ] T2 — ...
- [ ] Tn — Frontmatter with no error and no unjustified warning · Check: `frontmatter-check.mjs` exit 0 and its `warnings` equal the list justified in ## Frontmatter

## Out of scope
<proposals left out, and why>

## Revisions
- R1 <date>: initial version
```

Rules for the checklist:

- One task = one change that a check can prove. A rewrite of a section is one task per section.
- **Check** is concrete: a Grep count of `<text>` in `<file>` equals N, a removed phrase has 0 matches, a path exists, a test passes. "Review" is not a check.
- A check on a frontmatter field reads the `fields` object of the `frontmatter-check.mjs` JSON, never a grep of the file: a plain grep also matches the body.
- Task ids are stable: never renumber. A new task takes the next free id.
- Each `inline` row of `## Business rules` is one task; a `pointer` row is covered by the read-first task, and needs no task when the body already points to its source; a `review-only` row has no task.
- Changes outside the agent file (routing row, a skill that builds its dispatch prompt, the project trap table) are their own tasks, with their own files.

Show the user the Diagnosis and the Checklist in the chat, in the user's language, and ask with `AskUserQuestion`: "Implement the plan" / "Adjust the plan" / "Cancel".

## 6. Adjust loop

The user asks for changes: edit `plan.md`, bump `Revision N`, add one line under `## Revisions`, and show only the tasks that changed. Ask again. Repeat until "Implement" or "Cancel".

- A task the user removes goes to `Out of scope` with its id and "removed by the user".
- A task the user adds cites "user request" as evidence. Check it against the rules and the routing table first. A conflict goes to the user in the same message, with the extra task it needs or the reason it cannot be done.

## 7. Implement

1. Git repository: work in a worktree of this change, branch `chore/agent-<name>-improve`. Already on that branch: stay. In another session worktree: `ExitWorktree` with `action: "keep"` first. Then `EnterWorktree` with that name (load it with `ToolSearch` if deferred). Never `git worktree add`. Check `git log -1` in the new worktree against the branch you started from: if it branched from a stale base, stop and tell the user. Copy `plan.md` into the new worktree's `.claude/tmp/agent-improve/<name>/`.
2. Not a git repository: work in place in `<REPO>`, and say there is no branch to review the change on.
3. Dispatch one implementer, `general-purpose`, `model: sonnet`, with: the absolute working path, the plan path, `<SKILL_DIR>`, and "implement every task of the checklist, nothing outside it; do not tick the checklist; do not commit; report Files changed and, per task, what you did". Tasks on disjoint files can go to parallel implementers in one message.
4. The implementer writes the new agent body by the rules of `<SKILL_DIR>/references/agent-checklist.md` (structure, tone, report contract).

## 8. Verify the checklist

Dispatch a fresh verifier, `general-purpose`, `model: sonnet`, that did not implement. It gets the plan path, the working path and `<SKILL_DIR>`. Per task it runs the **Check** and answers `T<n> ✅ <evidence>` or `T<n> ❌ <what is missing>`. It also checks that every path and identifier cited in the new agent body exists, and runs `node "<SKILL_DIR>/lib/frontmatter-check.mjs"` on the changed agent. For business rules it checks that each inline invariant says what its source rule says (read the source, not the plan), and that no `review-only` rule was written into the body.

- All ✅: tick the boxes in `plan.md` (`- [x] T1 ... — ✅ <evidence>`).
- Any ❌: send those tasks back to the implementer, then verify again. Two fix rounds, then stop and report the open tasks to the user.

## 9. Report

To the user, in their language: agent, files changed, the checklist with ✅ per task, tasks out of scope, and what was not verified (behavior in future runs is post-deploy). Add:

- every "plugin reference out of date" difference from lane B, for the plugin maintainer;
- the trap rows this run added or extended in `.claude/agent-improve/traps.md`, or "no new trap";
- what the project lacks that would help, with the command: no CLAUDE.md or routing table (`/aia-harness:init`), descriptions out of sync with the routing table (`/aia-harness:revise-agent-routing`).

Offer delivery through the project's own flow when it has one (a code-review command, a commit-push-PR command). Do not commit or push without the user's word.

## Common mistakes

| Mistake | Fix |
| --- | --- |
| Sample 10 runs "to save time" | Lane S reads every run; the script gives the list |
| Plan in `docs/` or only in the chat | `.claude/tmp/agent-improve/<name>/plan.md`, always |
| Task with "Check: review" | Write a command or an observable result |
| Pass `${CLAUDE_PLUGIN_ROOT}` into a lane prompt | Fill `<SKILL_DIR>` with the resolved absolute path |
| Restate every rule in the agent body | Point to the rule; restate only what no gate checks |
| Copy one project's gate policy | Derive it from lane H's gate map |
| Implementer ticks its own checklist | Only the independent verifier's ✅ ticks a box |
| Edit before the user says "implement" | Step 6 gate; adjustments only edit `plan.md` |
| Count a plugin agent as improvable | Only agents with a file in `.claude/agents/` |
| Skip the frontmatter because "the body is the problem" | Step 4a always runs |
| "MUST BE USED" in the description to force routing | A plain "Use proactively when <trigger>"; caps cause over-triggering |
| Copy every domain rule into the agent "to be safe" | Step 4b cut |
| Write a new trap into the plugin's reference file | `.claude/agent-improve/traps.md` in the project |
| Treat a missing CLAUDE.md or rules folder as a finding | Report it as missing; suggest `/aia-harness:init` in step 9 |
| Pick the agent through `AskUserQuestion` | Table in the chat; the user replies with the number |
