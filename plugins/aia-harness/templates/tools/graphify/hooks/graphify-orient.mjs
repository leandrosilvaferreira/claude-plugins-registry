#!/usr/bin/env node
/**
 * PreToolUse orientation guard for graphify. Delegates the decision to
 * graphify's own `hook-guard` (per-session nudge cap, freshness stamp, Grep
 * handling, out-of-project filtering) but never forwards its text: it emits
 * this project's own lookup guidance (explain/path first, rg for text, never
 * `graphify query`), plus upstream's `Start with: graphify explain` hint when
 * present. Never emits a permission decision.
 *
 * Bash/Grep -> `graphify hook-guard search`; Read/Glob -> `hook-guard read`.
 * Stays silent while a worktree seed is running. A stale or missing graph
 * kicks one detached build (via graphify-build-runner.mjs); with no
 * `graphify-out/graph.json` the hook then stays silent.
 *
 * Wire under PreToolUse with matcher "Bash|Read|Glob|Grep". Fails open
 * (exit 0, no output) on ENOENT, timeout, non-zero exit or bad JSON.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { parseHookEvent, readStdinRaw } from "./hook-io.mjs";
import { graphifyEnv, isGraphStale, startBuild } from "./graphify-spawn.mjs";

const raw = readStdinRaw();
const event = parseHookEvent(raw);
if (event === null) process.exit(0);

const projectDir =
  (typeof event.cwd === "string" && event.cwd) || process.env.CLAUDE_PROJECT_DIR || process.cwd();
const BASE_TEXT = [
  "Code lookup: this project has a graphify knowledge graph (graphify-out/graph.json).",
  '- To find a definition and its callers, run `graphify explain "<symbol>"` (use `path::symbol` when the name is ambiguous). Between two known symbols, run `graphify path "<A>" "<B>"`.',
  "- For a concept or a text, use `rg`. Avoid `graphify query` for natural-language questions: the output is noisy and gets truncated.",
  "- In a worktree the graph is this worktree's own copy, and it refreshes itself in the background. Never run `graphify extract`, `graphify update`, `graphify install` or `graphify .` by hand.",
].join("\n");
const STALE_TEXT =
  "Code lookup: the graphify graph of this checkout is out of date and is refreshing in the background. Searching directly with `rg` or reading files is fine; treat `graphify explain` and `graphify path` results as hints until it catches up. Never run `graphify extract`, `graphify update`, `graphify install` or `graphify .` by hand.";

/**
 * True while the worktree seed (copy of the root graph) is still running.
 * Any failure reads as "not running".
 * @param {string} dir
 * @returns {boolean}
 */
function isSeedRunning(dir) {
  try {
    const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    const seed = JSON.parse(fs.readFileSync(path.join(gitDir, "aia-seed.json"), "utf8"));
    return seed?.status === "running";
  } catch {
    return false;
  }
}

if (isSeedRunning(projectDir)) process.exit(0);

if (isGraphStale(projectDir).stale) {
  // lock + failure stamp live in startBuild: a burst of tool calls starts one build only
  startBuild(
    projectDir,
    path.join(path.dirname(fileURLToPath(import.meta.url)), "graphify-build-runner.mjs"),
  );
}
if (!fs.existsSync(path.join(projectDir, "graphify-out", "graph.json"))) process.exit(0);

const tool = String(event.tool_name ?? "");
const mode =
  tool === "Bash" || tool === "Grep" ? "search" : tool === "Read" || tool === "Glob" ? "read" : "";
if (!mode) process.exit(0);

// Skip vault notes: vault-guard.mjs owns that path (deny + point at the obsidian
// MCP tools), so a "use graphify" nudge on the same call would contradict it.
const toolInput = event.tool_input && typeof event.tool_input === "object" ? event.tool_input : {};
const target = `${toolInput.file_path ?? ""} ${toolInput.path ?? ""} ${toolInput.pattern ?? ""}`;
if (target.replace(/\\/g, "/").toLowerCase().includes(".vault-obsidian/")) process.exit(0);

const r = spawnSync("graphify", ["hook-guard", mode], {
  input: raw,
  cwd: projectDir,
  encoding: "utf8",
  timeout: 8000,
  windowsHide: true,
  env: { ...graphifyEnv(), CLAUDE_PROJECT_DIR: projectDir },
});
if (r.error || r.status !== 0 || !r.stdout) process.exit(0);

try {
  const ctx = JSON.parse(r.stdout)?.hookSpecificOutput?.additionalContext;
  if (typeof ctx === "string" && ctx) {
    let text = BASE_TEXT;
    if (ctx.includes("STALE")) text = STALE_TEXT;
    else {
      const hint = /Start with: `graphify explain[^`]*`/.exec(ctx);
      if (hint) text += `\n${hint[0]}`;
    }
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text },
      }),
    );
  }
} catch {
  // bad JSON from graphify: stay silent
}
process.exit(0);
