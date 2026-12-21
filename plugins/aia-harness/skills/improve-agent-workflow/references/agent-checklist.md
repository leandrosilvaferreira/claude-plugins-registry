# Agent checklist

Part of `improve-agent-workflow`: the recurring traps to check in step 4, and the rules the implementer follows in step 7. Each trap was found in real agents. Re-check each against current docs and code before you cite it: the platform changes.

## Recurring traps

| Trap | How to see it | Why it matters |
| --- | --- | --- |
| Vendored generic text | Header `Vendored from`, philosophy/mindset sections, lists of libraries the project does not use | Generic advice contradicts project rules and costs tokens on every run |
| "Ask the user" in the body | `ASK USER`, "clarify with the user" | A subagent has no `AskUserQuestion`; it must return `NEEDS_CONTEXT` or `BLOCKED` |
| Rules assumed loaded | The body says "follow the rules" with no map | A path-scoped rule loads on Read/Edit of a matching file, never on Write of a new file |
| Restated rules | Long copies of CLAUDE.md or a rule | Already loaded or enforced; point to it, restate only what no gate checks |
| Missing business invariants | No mention of the domain rules no gate checks (money, tenant scope, status machines, idempotency, ...) | Lint passes and the review finds them later |
| No gate contract | "run lint" only, no list of commands, or a list that ignores the GATE MAP from lane H: an implementer that skips the checks no automatic gate runs inside a subagent (typically typecheck and focused tests), or one that repeats what a hook, pre-commit, pre-push or CI already runs; a review agent that runs a check when the project's review engine runs the gates | No automatic gate runs those checks inside a subagent, so runs report done unchecked; repeating what an automatic gate runs costs minutes per run |
| No report contract | Free-form endings | The orchestrator re-reads or re-dispatches; skills that dispatch the agent expect an exact line |
| Environment traps unknown | Session lane shows hook denials, refused compound commands or subshell and heredoc patterns | Every refused command is a retry |
| Tools that do not exist | Calls to tools missing from the agent's `tools` list or from the platform, or shell flags that differ by OS | Failed calls and wrong results |
| Model overridden at dispatch | `model:` in the dispatch prompts of the parent differs from the frontmatter | The call wins over the frontmatter: fix cost at the call site, not only in the file |
| Description out of scope | Description names stacks the project lacks or overlaps another agent's row | Wrong routing |
| Dispatch boilerplate | The same instructions repeated in most dispatch prompts | That text belongs in the agent file |
| Output cut by context-mode | If the project uses context-mode: session lane shows "Cut, N B. Call ctx_search" on a Read with no `offset`/`limit` or on a whole-range `git diff`; the agent refetches the same output | Every cut is a refetch: read with `offset`/`limit`, diff one file at a time, and after a cut rerun narrower |
| Review lens told to be conservative | A review agent body says "only high severity", "be conservative" or "don't nitpick" | Sonnet 5 follows it and drops real findings; state coverage as the job and let the adjudicator filter by severity and confidence (platform.claude.com prompting-claude-sonnet-5, "Code review harnesses") |
| Body contradicts the generated brief | Compare the body with the notes a dispatching skill writes into the brief: write method, allowed commands, output paths. Also compare the body with the role contract of a skill that dispatches it (for example a fixer contract that bans the build and the full suite while the body's gate section demands them) | The agent obeys the brief, so the body line is noise at best and a refused command and retry at worst |
| Gate claimed beyond its scope | The body says lint or a hook enforces X, but the gate's file scope in its config (lint config, hook matcher, CI path filter) does not cover the agent's folders. Check the scope, not the rule name | The agent skips an ungated rule and trusts a gate that does not run on its files |

## Project traps

The skill also reads `.claude/agent-improve/traps.md` in the target project when it exists. It uses the same table shape (`Trap | How to see it | Why it matters`). A new trap that passes the four-condition test is written there, never into this plugin file.

## Writing the new body

Follow the prompting guide of the agent's model (lane B):

1. **Frontmatter:** as [frontmatter.md](frontmatter.md) says: `name`, `description` with the real paths and scope (and what goes to another agent) and a "Use … when" trigger, `model`, `effort` when the work needs it. Add `tools` only to restrict a read-only agent. No `skills:` unless a skill must be preloaded every run.
2. **Role and scope**, one paragraph: what it owns, what it does not, that it works directly and cannot ask the user.
3. **Read first:** a table from area to the rules and nested CLAUDE.md to Read before the first edit (only the ones that exist).
4. **Invariants:** only the rows marked `inline` by the business-rule cut, one line each with the reason and the rule file. No self-review checklist: the review lenses do that.
5. **Environment:** the traps lane S saw (worktree, shell, tools).
6. **Verify, then report:** numbered gate commands judged against the GATE MAP from lane H. An implementer runs only the checks no automatic gate runs inside a subagent (typically typecheck and focused tests). It never repeats what a hook, pre-commit, pre-push or CI runs. A review agent runs no check when the project's review engine runs the gates. A real check before "done"; stop and report without extra work.
7. **Report:** the exact return format, and any other format a skill expects from it.

Tone: plain imperative, a reason for each rule, no ALL-CAPS, no "CRITICAL". English for the agent body unless the project's convention says otherwise. Remove the old text the plan marks as noise; keep the strengths lane S found.
