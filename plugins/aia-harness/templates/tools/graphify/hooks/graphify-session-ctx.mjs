#!/usr/bin/env node
/**
 * SessionStart + SubagentStart hook: injects the graphify code-lookup rule.
 *
 * Skips review subagents (agent_type "review-*" or "implementation-reviewer").
 * When the graph is stale or missing (or graphify-out/needs_update exists) it
 * spawns the detached build runner. With a graph it injects the lookup rule;
 * without one it says so only while a build holds the lock, else stays silent.
 * Always exits 0 (fail open).
 *
 * @module hooks/graphify-session-ctx
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHookEvent, readStdinRaw } from "./hook-io.mjs";
import {
  failStampPath,
  FAIL_GIVE_UP,
  isGraphStale,
  readBuildFailure,
  readHead,
  startBuild,
} from "./graphify-spawn.mjs";

const BASE_TEXT = [
  "Code lookup: this project has a graphify knowledge graph (graphify-out/graph.json).",
  '- To find a definition and its callers, run `graphify explain "<symbol>"` (use `path::symbol` when the name is ambiguous). Between two known symbols, run `graphify path "<A>" "<B>"`.',
  "- For a concept or a text, use `rg`. Avoid `graphify query` for natural-language questions: the output is noisy and gets truncated.",
  "- In a worktree the graph is this worktree's own copy, and it refreshes itself in the background. Never run `graphify extract`, `graphify update`, `graphify install` or `graphify .` by hand.",
].join("\n");
const BUILDING_TEXT =
  "Code lookup: the graphify graph of this checkout is being built in the background and is not ready yet. Use `rg` and direct file reads meanwhile. Never run `graphify extract`, `graphify update`, `graphify install` or `graphify .` by hand.";
const CONTEXT_MODE_TEXT =
  "\n- context-mode `ctx_*` is only for large output (test/build logs, big JSON, `gh` output, web docs). Keep `graphify`, `git` and `rtk` on plain Bash.";

/**
 * @param {string} file
 * @returns {any | null}
 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * True when the context-mode plugin is installed or enabled.
 * @param {string} root
 * @returns {boolean}
 */
function hasContextMode(root) {
  try {
    const installed = fs.readFileSync(
      path.join(os.homedir(), ".claude", "plugins", "installed_plugins.json"),
      "utf8",
    );
    if (installed.includes("context-mode")) return true;
  } catch {
    // no installed_plugins.json: fall through to settings
  }
  const files = [
    path.join(root, ".claude", "settings.json"),
    path.join(root, ".claude", "settings.local.json"),
    path.join(os.homedir(), ".claude", "settings.json"),
  ];
  for (const f of files) {
    const enabled = readJson(f)?.enabledPlugins;
    if (enabled && typeof enabled === "object") {
      if (Object.keys(enabled).some((k) => k.includes("context-mode") && enabled[k])) return true;
    }
  }
  return false;
}

function main() {
  const event = parseHookEvent(readStdinRaw());
  if (!event) return;
  const name = event.hook_event_name;
  if (name !== "SessionStart" && name !== "SubagentStart") return;
  if (name === "SubagentStart") {
    const t = typeof event.agent_type === "string" ? event.agent_type : "";
    if (t.startsWith("review-") || t === "implementation-reviewer") return;
  }

  const root =
    (typeof event.cwd === "string" && event.cwd) || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const hasGraph = fs.existsSync(path.join(root, "graphify-out", "graph.json"));
  const needsUpdate = fs.existsSync(path.join(root, "graphify-out", "needs_update"));

  if (needsUpdate || isGraphStale(root).stale) {
    startBuild(
      root,
      path.join(path.dirname(fileURLToPath(import.meta.url)), "graphify-build-runner.mjs"),
    );
  }

  let text;
  const fail = readBuildFailure(root);
  if (fail && fail.count >= FAIL_GIVE_UP && fail.head !== null && fail.head === readHead(root)) {
    text = `Code lookup: the graphify build keeps failing on this commit (${fail.count} tries), so the graph may be stale. Use \`rg\` for lookups. After fixing the cause, delete ${failStampPath(root)} to retry.`;
  } else if (hasGraph) text = BASE_TEXT + (hasContextMode(root) ? CONTEXT_MODE_TEXT : "");
  else if (fs.existsSync(path.join(root, "graphify-out", ".build.lock"))) text = BUILDING_TEXT;
  else return;
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: text } }),
  );
}

try {
  main();
} catch {
  // fail open
}
process.exit(0);
