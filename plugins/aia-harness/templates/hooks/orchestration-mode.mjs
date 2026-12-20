#!/usr/bin/env node
/**
 * UserPromptSubmit hook that injects a standing "orchestration mode"
 * directive on every prompt: delegate work that splits into separable pieces,
 * do small or coupled work directly, set `model` explicitly per dispatch, and
 * parallelize independent work. Delivered as a hook rather
 * than CLAUDE.md content because CLAUDE.md loses attention over a long
 * session — re-injecting it on every turn keeps the directive live
 * regardless of session length or context compaction.
 *
 * Injection is unconditional: no project-type gating, no caching, no session
 * flag. The only filesystem read is the optional data file
 * `orchestration-mode.context.md` next to this hook: when it exists, is not
 * blank and is at most 8192 bytes, its text replaces the built-in directive;
 * otherwise (or on any read error) the built-in one is used. Pure context
 * injection (additionalContext only, never a permission decision), so it
 * never blocks a session.
 *
 * Cross-platform: plain Node (no shell), wired exec-form (`node <path>`) in
 * .claude/settings.json under UserPromptSubmit, no matcher (fires on every
 * prompt).
 *
 * Fails open on any I/O or parse error, including literal `null` on stdin
 * (exit 0, no output) — this hook must never block a session.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseHookEvent, readStdinRaw } from "./hook-io.mjs";

// Anti-recursion guard — sub-session pollution prevention. Runners that spawn
// Agent SDK sub-sessions set CLAUDE_INVOKED_BY on the child process env;
// without this guard every sub-session prompt would also receive the
// orchestration directive, prompting it to delegate further and risking a
// recursive delegation storm.
if (process.env.CLAUDE_INVOKED_BY) process.exit(0);

const ORCHESTRATION_CONTEXT = `DELEGATION GUIDE

Delegate to a specialist subagent (Agent tool) when the work splits into separable pieces
large enough to repay the subagent's start-up reading: independent research paths, broad
exploration that would flood this context, components with clean interfaces.
Work directly on small or tightly coupled tasks. Give each subagent a narrow brief and ask
for a compact result.

Set \`model\` explicitly on every dispatch: it wins over the agent's frontmatter \`model\`,
and the agent's \`effort:\` frontmatter applies either way. A project agent or generic dispatch
without a model is forced to sonnet by a hook, but a plugin-namespaced agent (\`plugin:name\`)
is not rewritten and would run on this session's model.
  haiku  — closed scope, checkable result: locate code, grep sweeps, read-only surveys,
           docs, config and mechanical edits with a complete spec, even across files.
  sonnet — judgment inside the code: domain logic, integration, tests, review, debugging.
  opus   — planning, cross-domain orchestration, final review of a money, security or
           irreversible change; never an implementer.
Start with the cheapest tier that fits. Verify every haiku result on disk before you rely on it.
This session keeps the model the user selected — never downgrade it.

Dispatch independent subagents in parallel: multiple Agent calls in ONE message.
Sequence only on real conflict — same files written, or one needs another's output.
Read-only investigation parallelizes by default.

Every dispatch carries its own complete context. Subagents inherit nothing from this
conversation: state the task, exact paths, constraints, and the expected return.`;

const CONTEXT_FILE = fileURLToPath(new URL("./orchestration-mode.context.md", import.meta.url));
const MAX_CONTEXT_BYTES = 8192;

/**
 * Directive text: the data file when usable, else the built-in constant. Fails open.
 * @returns {string}
 */
function resolveContext() {
  try {
    if (fs.statSync(CONTEXT_FILE).size > MAX_CONTEXT_BYTES) return ORCHESTRATION_CONTEXT;
    const raw = fs.readFileSync(CONTEXT_FILE, "utf8");
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return text.trim() === "" ? ORCHESTRATION_CONTEXT : text;
  } catch {
    return ORCHESTRATION_CONTEXT;
  }
}

const event = parseHookEvent(readStdinRaw());
if (event === null) process.exit(0);

process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: resolveContext(),
    },
  }),
);

process.exit(0);
