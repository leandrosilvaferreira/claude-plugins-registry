# Frontmatter standard

Part of `improve-agent-workflow`, step 4a. The rules a subagent frontmatter must meet, from the official docs. Checked on 2026-12-21. Lane B re-checks the sources on every run and reports any change as "plugin reference out of date" for the plugin maintainer. Never edit this file at run time: the platform moves, and a stale rule here becomes a wrong task in the plan.

Sources:

- SA: <https://code.claude.com/docs/en/sub-agents.md>
- BP: <https://code.claude.com/docs/en/best-practices.md>
- PBP: <https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices.md>
- S56: <https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-6.md>
- O56: <https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6.md>
- O55: <https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5.md> (the O56 guide says to keep the prompts written for it)
- O5: <https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5.md> (the O55 guide says it still applies)
- H55: <https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-haiku-5-5.md>
- F52: <https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2.md>
- EFF: <https://platform.claude.com/docs/en/build-with-claude/effort.md>
- MC: <https://code.claude.com/docs/en/model-config.md>
- CHM: <https://platform.claude.com/docs/en/about-claude/models/choosing-a-model.md>
- MO: <https://platform.claude.com/docs/en/models/overview.md>
- OCI: <https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence.md>
- COST: <https://code.claude.com/docs/en/costs.md>
- PERM: <https://code.claude.com/docs/en/permissions.md>

## Deterministic check

```bash
node "<SKILL_DIR>/lib/frontmatter-check.mjs" "<REPO>/.claude/agents/<name>.md"
```

It prints JSON with `errors` (the field is ignored or the agent is skipped), `warnings` (it works, but against the standard) and `fields` (the parsed frontmatter values). Exit 1 means an error. A plan task verifies a frontmatter field from the JSON `fields`, never with awk or grep on the file. The judgment items below are yours.

## Rules

| Field | Rule | Source |
| --- | --- | --- |
| file | `---` is line 1. No tabs in indentation. | SA |
| any field | Exact camelCase spelling. An unknown or misspelled field is ignored with no error. | SA |
| `name` | Required, unique, at most 256 characters, no `:`, not starting with `-`. Convention: lowercase kebab-case, equal to the file name. | SA; convention |
| `description` | Required (without it the agent is skipped). It is the routing signal: what the agent does, then when to use it ("Use proactively when …", "Use when …", "Use after …"). | SA |
| `description` | Specific enough to pick this agent over its peers: name the real paths, file kinds and task verbs it owns, and what goes to another agent. Match the project's routing row, if it has one. | SA; convention |
| `description` | Short: one to three sentences. Detail goes in the body, which loads only when the agent runs. All descriptions together over ~15,000 tokens trigger a warning. | SA |
| `description` | No emphasis in caps (`MUST BE USED`, `CRITICAL`, `IMPORTANT`): on current models it makes Claude over-apply the rule. Plain "Use proactively when <condition>". | BP, PBP |
| `description` | No `<example>` blocks: they cost tokens in every session and the docs do not ask for them. | SA (inference) |
| `description` | Folded block `>` for a long value; `\|` keeps line breaks. Quote a one-line value that contains a colon followed by a space. | YAML |
| `tools` | Omit to inherit every tool. List tools only to restrict, least privilege (a read-only reviewer: `Read, Grep, Glob, Bash`). `disallowedTools` is applied first. | SA, BP |
| `tools` | Removed from every subagent, never rely on them: `Agent` (at the depth limit), `AskUserQuestion`, `CodeHost`, `EndConversation`, `EnterPlanMode`, `ExitPlanMode` (kept only with `permissionMode: plan`), `propose_skills`, `ScheduleWakeup`, `WaitForMcpServers`, `Workflow`. `Skill` in `tools` only allows calling skills; preloading is `skills:`. Background subagents get a filtered tool set. Nesting depth is limited to 3 layers by default (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`). | SA |
| `tools`, `disallowedTools` | A `disallowedTools` entry with a specifier (`Bash(git push *)`) removes the whole tool, not the command. Command-level blocking goes in `permissions.deny`. | SA, PERM |
| `tools` | Cannot scope writes to a folder. `Write(path)`, `Glob(path)` and `Grep(path)` permission rules never match: use `Edit(path)` or `Read(path)`. The documented control for a path limit is a `PreToolUse` hook in the frontmatter `hooks`. | SA, PERM |
| `model` | `sonnet`, `opus` (= Opus 5.6), `haiku`, `fable` (= Fable 5.2), `inherit` or a full model id. Declare it: without it the call site, an env var or a `PreToolUse` hook (if the project has one) decides. Precedence: `model` at the call site > frontmatter field > `CLAUDE_CODE_SUBAGENT_MODEL` > parent model. Exception: a fork, and a skill with `model: inherit`, stay on the parent model (SA). The call-site `model` takes only an alias. `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` (v2.1.257+) ignores both the call-site and the frontmatter `model`. An `availableModels` allowlist can substitute the model, and an `agent.spawn` hook can override it. `CLAUDE_CODE_SUBAGENT_MODEL` does not change the built-in Explore and Plan agents without `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. A subagent with no `model` runs on the model of the conversation that starts it. Alias resolution depends on the provider and changes: read the alias table in MC, never a copy here. For example, `fable` is Fable 5 in Claude apps gateway sessions, and Mantle, Google Cloud Anthropic-managed, Agent Platform and Foundry each have their own mapping. | SA, MC |
| `effort` | `low`, `medium`, `high`, `xhigh`, `max`. Sonnet 5.6: start at `medium`; if that is not enough, try `high` and `xhigh` before `max`, which can use many more tokens for no gain. At `low` the model checks its work less. Levels are not calibrated as on 5.5, and OCI measured only Sonnet 5.5: there `medium` scored about 7 points lower than `high` on the SWE-bench Pro subset at about 59% of the cost, and 62.7% vs 77.8% on the internal agentic-coding benchmark. Opus 5.6: start at `medium`, use `low` where quality holds, raise only where the gain is worth the cost. Claude Code default is `medium` for Fable 5.2, Opus 5.6, Sonnet 5.6 and Haiku 5.5. `CLAUDE_CODE_EFFORT_LEVEL` overrides the frontmatter field. All four models (Fable 5.2, Opus 5.6, Sonnet 5.6, Haiku 5.5) accept `low` to `max`. API defaults: Fable 5.2 `high`; Opus 5.6, Sonnet 5.6 and Haiku 5.5 `medium`; the Claude Code default is `medium` for all four. Haiku 5.5: start at `medium`, use `high` for strict instruction following; at `low` it may skip a search, stop early or skip a check. Fable 5.2: `low` for fast high-volume subagents, `medium` interactive, `high` unattended; it stops early at lower effort. `CLAUDE_CODE_SUBAGENT_EFFORT` is the last fallback: SA orders `CLAUDE_CODE_EFFORT_LEVEL` first, then the spawning agent's effort or a turn-only level, then `CLAUDE_CODE_SUBAGENT_EFFORT`. A per-invocation `effort` parameter on the Agent call overrides the frontmatter field (v2.1.292+); `CLAUDE_CODE_EFFORT_LEVEL` beats both. A subagent on a different model does not inherit the session effort level. | S56, O56, EFF, MC, H55, F52, SA, OCI |
| `skills` | Injects the full content of each listed skill on every run. Use only for a skill the agent needs every time. | SA |
| `memory` | `user`, `project` or `local`. Adds Read, Write and Edit for the whole agent, also outside the memory folder. Works only when auto memory is on. | SA |
| `permissionMode` | `default`, `acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`, `plan`, `manual`. Do not loosen without the owner's decision. Ignored for plugin subagents. | SA; convention |
| `isolation` | Only `worktree`. | SA |
| `color` | `red`, `blue`, `green`, `yellow`, `purple`, `orange`, `pink`, `cyan`. | SA |
| `omitClaudeMd` | `true` only for agents that do not need the project conventions (read-only explorers, review lenses with their own brief). It drops the CLAUDE.md hierarchy only: nested CLAUDE.md files and path-scoped rules still load. | SA; convention |
| `maxTurns` | When the limit is hit the agent returns its partial output. Add only with evidence from the runs. | SA |
| `background`, `hooks`, `mcpServers`, `initialPrompt`, `autoCompactWindow`, `experimental.cacheTtl` | Valid; add only with evidence from the runs. `hooks` is ignored for plugin subagents. | SA |

## Model choice

Pick the cheapest tier that does the agent's observed work at the quality its runs need; tune `effort` before you switch tier (CHM, OCI).

| Tier | Fits | Avoid when | Effort start | Body notes | Source |
| --- | --- | --- | --- | --- | --- |
| Haiku 5.5 (`haiku`) | High-volume, latency-sensitive work with checkable output: classification, extraction, routing, simple subagent tasks (locate code, grep sweeps, mechanical edits with a full spec) | Judgment, multi-file implementation, review: as Opus workers Haiku cut cost 32% and pass rate about 4 points | `medium`; `high` for strict instruction following | Add an explicit verification step (it can report done without a check); no blanket "always search"; never ask it to write its reasoning in the reply | MO, H55, COST, OCI |
| Sonnet 5.6 (`sonnet`) | Well-scoped coding, agentic tool use, review lenses, debugging, multi-file work | Multihour autonomous work and large refactors: CHM lists Opus for them | `medium`; `high`, then `xhigh`, if that is not enough | Only for a behaviour seen in its runs: "Finish the whole task before you reply …" for too many questions; that text plus "Make the smallest change that fully does what the user asked …" for unrequested changes | MO, CHM, S56, EFF |
| Opus 5.6 (`opus`) | Long-running agentic coding, planning, orchestration, decisions with high cost of error | Cost-sensitive volume work (inference) | `medium` (the default) | Name the kinds of early stop to avoid; drop "think carefully" lines; drop extra "double-check" lines (Opus 5 verifies unprompted and over-verifies); ask a review agent to report every finding and filter in a separate pass (O55 and O5 advice, which O56 says to keep) | MO, O56, O55, O5, CHM |
| Fable 5.2 (`fable`) | Demanding reasoning and long-horizon unattended work; planner/orchestrator of other models | Routine work; interactive work that needs frequent updates | `medium` interactive, `high` unattended | Treats "never" as absolute; follows style rules very literally (short-sentence rules make prose choppy); say who owns the code | MO, F52 |

Explicit statements:

- "For simple subagent tasks, specify `model: haiku`." (COST)
- "To spend less on them, choose a smaller model for a subagent." (COST)
- Opus 5.5 with Sonnet 5.5 subagents cost about a third less than one Opus 5.5 session and scored about the same. Delegation wins for routine work with a long cost tail and for work larger than one context window. For one dependent chain, the orchestrator's model alone at lower effort came out ahead. OCI measures these results on Opus 5.5 with Sonnet 5.5 subagents (OCI).
- OCI frames Haiku as an alternative to lowering effort, not as the better choice (OCI).
- "Tuning effort often works better than switching models." (CHM)
- No source says to put every subagent on the smallest model.

If the project has a routing table with a model column, it must agree with the frontmatter; a dispatch `model` wins over both.

## Description shape

```yaml
description: >
  <Verb>s <what> in <real paths or file kinds>. <What goes to another agent>.
  Use proactively when <observable trigger>.
```

Neutral example:

```yaml
description: >
  Implements API changes in src/api/** and src/handlers/**: routes,
  request validation, services and their tests. Also fixes review findings in
  those paths. Use proactively for API implementation; schema migrations go
  to the database agent.
```
