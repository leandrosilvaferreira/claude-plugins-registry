# Lane prompts

Part of `improve-agent-workflow`, step 3. The main session fills every placeholder with a literal value before dispatch. A subagent receives literal text only: `${CLAUDE_PLUGIN_ROOT}` may not expand there.

- `<AGENT>`: the agent name
- `<REPO>`: the resolved project path from SKILL.md Setup, the same value passed to the scripts
- `<RUNS>`: the absolute path of `runs.json`
- `<PRIOR_DECISIONS>`: decisions found in the project's long-term memory, or "none"
- `<MODEL>`: the `model` of the agent's frontmatter
- `<DATE>`: today, `YYYY-MM-DD`
- `<OWNER_REPO>`: `gh repo view --json nameWithOwner -q .nameWithOwner`, only when `gh` is installed and authenticated; else "none"
- `<SKILL_DIR>`: the absolute path of the plugin skill directory, resolved by the main session
- `<REVIEW_SOURCE>`: where the project's review findings live (review agents `.claude/agents/review-*.md`, a PR-comment marker the project's review skill writes, ...), or "none"
- `<COMMANDS>`: the canonical commands the main session passes in from `harness.mjs scan --json`

Dispatch the five in one message. Every lane is read-only and edits nothing.

| Lane | Agent | Model |
| --- | --- | --- |
| S sessions | `general-purpose` | `sonnet` |
| H harness | `general-purpose` (not `harness-consistency-auditor`: it requires the structured input of check-consistency) | `sonnet` |
| A architecture | `aia-harness:architecture-mapper` | `haiku` |
| B best practices | `claude-code-guide` | its own |
| N business rules | `general-purpose` | `sonnet` |

The prompts below do not repeat it: append this report contract to every prompt you dispatch: result first, then findings, each with class (`contradiction | gap | stale | noise | behavior`), evidence (`session id + short quote`, `file:line` or URL) and a one-line proposed fix; then "what I did not check".

## S — sessions

Run this lane only when `<RUNS>` has at least one run. With 0 runs the lane is skipped: the plan states "0 runs" and behavior findings have no evidence.

```text
Read-only. Never edit files. Goal: evidence of how the subagent `<AGENT>` behaves in real runs, to improve `<REPO>/.claude/agents/<AGENT>.md`.

`<RUNS>` lists its recent runs: agentTranscript (the subagent's JSONL), parentTranscript (the session that dispatched it) and toolUseId (the id of the Agent tool_use in the parent that carries the dispatch prompt). Analyze every run in the file, never a sample.

Files are large. If `mcp__plugin_context-mode_context-mode__ctx_execute` is available (load it via ToolSearch: `select:mcp__plugin_context-mode_context-mode__ctx_execute`), parse the JSONL there. Otherwise parse with `node -e` or a temporary .mjs file in the OS temp dir. Print only aggregates and short quotes. Never dump raw transcripts.

Measure per run and in aggregate:
1. Size: tool calls, output tokens and peak context if usage fields exist, repeated reads of the same file, calls before the first edit.
2. Tool mix and failures: hook denials (quote the hook message), refused commands retried, tools called that do not exist, shell errors (for example BSD `sed -i` on macOS, unquoted zsh globs, POSIX-only syntax on Windows), Edit failures.
3. Gates: which verification commands ran, which failed, how many retries; runs that reported done with no real check.
4. Behavior against its own prompt and the project rules: asked a question it cannot ask, scope creep, skipped tests, ignored a rule, wrong report format.
5. After the run, in the parent: did the orchestrator re-dispatch, fix, or did a review lens, a hook or the user flag its output? Categorize by rule domain and quote 3-6 examples with session id.
6. Dispatch prompts: length and the instructions the orchestrator repeated in many prompts (with counts). Repeated text is a candidate for the agent file.
7. What the agent did well and must be kept.

Return under 1200 words: a metrics table, the top 8 problems ranked by frequency x impact with evidence, the repeated dispatch boilerplate with counts, the strengths, and limits of the analysis.
```

## H — harness

```text
Read-only audit. Never edit files. Repo: `<REPO>`. Target: `.claude/agents/<AGENT>.md`. Known decisions: <PRIOR_DECISIONS>. Canonical commands: <COMMANDS>.

Read what exists. A missing file is not a finding against the agent: report what exists and what is missing, and mark checks that need a missing file "n/a".
- the root CLAUDE.md and `.claude/CLAUDE.md`;
- the nested CLAUDE.md of every folder the agent works in (find them with Glob, pattern `**/CLAUDE.md`, not `find`);
- every `.claude/rules/*.md` whose `paths:` covers the agent's files;
- `.claude/rules/agent-frontmatter-standard.md` if present: report any divergence of the agent from it as a finding;
- the `hooks` section of `.claude/settings.json` and the hooks that fire on the agent's tools or at SubagentStart/PreToolUse/PostToolUse;
- `.claude/memory/` (index and entries relevant to the agent's domain) if present;
- the routing row for this agent in CLAUDE.md, if a routing table exists;
- the skills and commands that dispatch it (grep `.claude/skills` and `.claude/commands` for the agent name) and the contract they expect back;
- two peer agents in `.claude/agents/` for style.

Answer with file:line citations:
1. What the subagent sees automatically (CLAUDE.md, memory index, SubagentStart injections) and what it must Read first. Path-scoped rules load on Read/Edit of a matching file, not on Write of a new one.
2. Contradictions: each line of the agent that conflicts with a rule, a nested CLAUDE.md, a hook or the routing table. Quote the line and the rule.
3. Gaps: the highest-stakes rules the agent's work needs that its body does not reach. For each: one-line rule, file, and whether lint or a hook enforces it (then a pointer is enough) or only prose (then the agent needs it explicit).
4. Redundancy: text that restates what is auto-loaded or enforced.
5. Contracts: the return format the dispatching skills expect, the verification commands and the commit policy that apply to it.
6. Frontmatter: fields used by peer agents, description routing issues (overlap or wrong scope against the routing table, when one exists), model and effort.
7. GATE MAP: a table `command | who runs it on its own (PostToolUse hook, pre-commit, pre-push, CI, nobody) | file scope`. Build it from the hooks in `.claude/settings.json`, the git hooks (`.husky/`, `.git/hooks`, lefthook or pre-commit config), the CI workflows (`.github/workflows` and similar) and the canonical commands in <COMMANDS>. Check each gate's real file scope in its config (globs, matchers, path filters), not its name.

Return under 1500 words, by the 7 items.
```

## A — architecture

The architecture-mapper has only Read, Grep and Glob (no Bash).

```text
Read-only. Never edit files. Repo: `<REPO>`. Target: `.claude/agents/<AGENT>.md`.

Goal: check that everything the agent cites matches the real project. You have Read, Grep and Glob only.

1. Extract every concrete reference in the agent body: paths and globs, folder names, file names, libraries and frameworks, commands and scripts, function and type names, conventions (naming, layers, patterns), external services.
2. For each, check the real repo:
   - the path exists: Glob;
   - the library and its version: Read the stack manifest (package.json, go.mod, pyproject.toml, pom.xml, build.gradle, Cargo.toml, composer.json, ...);
   - the script or command: the manifest's scripts section, or the build file;
   - the identifier exists: Grep for the name;
   - the convention matches `.claude/rules/*.md` (if present) and the code.
3. List what the agent's work touches in reality that the body never mentions: the main folders, layers, libraries and commands used in its files (read the files its domain covers and the manifest).

Return under 900 words: a table `reference | exists? | real value | finding class`, then the missing real items, then what you did not check.
```

## B — best practices

```text
Research current official Anthropic guidance (docs.anthropic.com, docs.claude.com, platform.claude.com, code.claude.com, anthropic.com/engineering; today is <DATE>) for rewriting the Claude Code subagent `<REPO>/.claude/agents/<AGENT>.md`, which runs on model `<MODEL>` (resolve the alias to the current model).

Cover, each point with a source URL and marked confirmed or inference:
1. Subagent definition: the supported frontmatter fields today, how `description` drives delegation, what context a subagent receives (CLAUDE.md, nested CLAUDE.md, path-scoped rules, skills), what it cannot do (ask the user).
2. The prompting guide for that model and for the neighbour tiers (`haiku`, `sonnet`, `opus`, `fable` guides): instruction following, emphasis and tone, positive framing, scope, verification before "done", stopping and reporting, over-doing or under-doing, effort levels.
3. Context engineering: altitude of the system prompt, minimal high-signal tokens, pointers over copies.
4. Compare the official sources with `<SKILL_DIR>/references/frontmatter.md` and list every rule that changed, was added or no longer holds (field names, values, description guidance, effort advice), with the URL. Where the docs changed, lane B wins over the file. Report each difference as "plugin reference out of date" for the plugin maintainer. Never edit the file.
5. Model fit: using CHM, MO, OCI and COST (URLs listed in `<SKILL_DIR>/references/frontmatter.md`, Sources), say whether the agent's work (read lane S's metrics if given, else its description and body) fits a cheaper or stronger tier, and at which effort; mark confirmed or inference.

Return under 1200 words.
```

## N — business rules

```text
Read-only. Never edit files. Repo: `<REPO>`. Target: `.claude/agents/<AGENT>.md`. Its recent runs: `<RUNS>`. Known decisions: <PRIOR_DECISIONS>. Review findings: <REVIEW_SOURCE>.

Goal: the business rules of this agent's domain, so the agent gets them right the first time. Not a code review: you do not judge code, you map rules.

1. Domain: the folders and file kinds the agent edits (its description, its routing row if any, the files touched in `<RUNS>`).
2. Collect the business rules of that domain from the sources that exist:
   - `.claude/rules/*.md` whose `paths:` cover the domain (business content only: money, tenant scope, status machines, idempotency, external contracts, webhooks, limits, dates, pagination; skip style and syntax);
   - `.claude/memory/*business-rule*` and other memory entries about the domain, if present;
   - the project's long-term memory, if an MCP server for it is available (for example `mcp__obsidian__search_notes_tool`, loaded via ToolSearch with `select:<tool name>`): search one term at a time for the domain words and read only the notes that state a rule or a decision. This source is optional;
   - the nested CLAUDE.md of the domain folders.
3. For each rule, find:
   - Gate: a lint rule, a hook, a CI check or a test that fails when the rule breaks. Name it and check its file scope, or "no".
   - Lens: the review lens that checks it, taken from <REVIEW_SOURCE> (for example review agents `.claude/agents/review-*.md`; if the project has lenses, list their letters or names, such as D money, V status, P partner API, S security), or "—" when <REVIEW_SOURCE> is "none".
   - Evidence the agent broke it: in the parents of `<RUNS>` (lens findings, fixers dispatched with finding ids, user corrections after the run). If <REVIEW_SOURCE> names a PR-comment marker, also filter the PR comments by that marker. If it is "none" and `gh` is installed and authenticated, read the newest 300 PR comments, one call per page: `gh api "repos/<OWNER_REPO>/issues/comments?per_page=100&sort=created&direction=desc&page=<1..3>"`, and keep the review findings on files of the domain (when <REVIEW_SOURCE> names a marker, filter by it with `--jq '.[] | select(.body | startswith("<marker>")) | .body'`). Without `gh`, write "not checked". Quote the finding title and its id or session id, or "no".
4. Do not decide inline or not: return the facts; the caller applies the cut (labels inline / pointer / review-only).

Return under 1200 words: a table `rule (one line) | source file or note | gate | lens | evidence agent broke it`, then the rules the agent body already states wrong or out of date (quote the line and the source), then what you did not check.
```
