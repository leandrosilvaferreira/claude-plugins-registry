#!/usr/bin/env node
// Measures subagent usage in Claude Code transcripts (read-only).
// Commands: `rank` (most-dispatched agents) and `runs --agent <name>` (runs of one agent).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverTranscripts } from "../../../lib/sessions/discover.mjs";

const USAGE = `usage:
  agent-usage.mjs rank [--sessions 30] [--top 10] [--repo-root <path>] [--agents-dir <dir>]
  agent-usage.mjs runs --agent <name> [--limit 30] [--repo-root <path>]`;

/** @typedef {{ sessionId: string, parentTranscript: string, agentTranscript: string, metaFile: string,
 *   agentType: string, toolUseId: string | null, model: string | null, description: string | null,
 *   mtimeMs: number }} Run */
/** @typedef {{ sessionId: string, mtimeMs: number, runs: Run[] }} Session */
/** @typedef {{ sessions: Session[], skippedMeta: number }} State */

/** @param {string} message @returns {never} */
function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

/** @param {string[]} argv @returns {Record<string, string | undefined>} */
function parseArgs(argv) {
  /** @type {Record<string, string | undefined>} */
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (!argv[i].startsWith("--") || value === undefined || value.startsWith("--")) fail(USAGE);
    flags[argv[i].slice(2)] = value;
  }
  for (const name of ["sessions", "top", "limit"]) {
    const raw = flags[name];
    if (raw !== undefined && !(Number.isInteger(Number(raw)) && Number(raw) > 0)) fail(USAGE);
  }
  return flags;
}

/** @param {string} p */
function realOrSelf(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/**
 * Always the MAIN checkout: the first entry of `git worktree list` (also right from a linked
 * worktree, a submodule or a separate git dir). Not a git repo: the start path itself.
 * @param {string | undefined} flag `--repo-root` value; the cwd when absent
 */
export function resolveRepoRoot(flag) {
  const start = flag || process.cwd();
  try {
    const out = execFileSync("git", ["-C", start, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const first = out.split(/\r?\n/).find((l) => l.startsWith("worktree "));
    // git prints C:/… with forward slashes; native realpath also expands Windows 8.3 short names.
    if (first) return realOrSelf(path.resolve(first.slice("worktree ".length)));
  } catch {
    // fall through: not a git repository, or no git
  }
  const resolved = path.resolve(start);
  process.stderr.write(`warning: not a git repository, using ${resolved} as the project root\n`);
  return resolved;
}

/** @param {string} file */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Reads every parent session and its subagents from the transcript dirs of the repository.
 * @param {string} repoRoot
 * @returns {Promise<State>}
 */
export async function collectSessions(repoRoot) {
  // Discovery matches `<slug>` and `<slug>-*` dirs and confirms each by the recorded cwd,
  // so a sibling checkout is out and Claude Code worktrees are in.
  const { dirs } = await discoverTranscripts(repoRoot, {
    env: process.env,
    homedir: os.homedir(),
    platform: process.platform,
  });
  /** @type {State} */
  const state = { sessions: [], skippedMeta: 0 };
  for (const dir of dirs) {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".jsonl")) continue;
      const sessionId = entry.slice(0, -".jsonl".length);
      const parentTranscript = path.join(dir, entry);
      const subDir = path.join(dir, sessionId, "subagents");
      /** @type {Run[]} */
      const runs = [];
      if (fs.existsSync(subDir)) {
        for (const name of fs.readdirSync(subDir)) {
          if (!name.endsWith(".meta.json")) continue;
          const metaFile = path.join(subDir, name);
          const meta = readJson(metaFile);
          if (!meta || typeof meta.agentType !== "string") {
            state.skippedMeta += 1;
            continue;
          }
          const agentTranscript = metaFile.replace(/\.meta\.json$/, ".jsonl");
          const statTarget = fs.existsSync(agentTranscript) ? agentTranscript : metaFile;
          runs.push({
            sessionId,
            parentTranscript,
            agentTranscript,
            metaFile,
            agentType: meta.agentType,
            toolUseId: meta.toolUseId ?? null,
            model: meta.model ?? null,
            description: meta.description ?? null,
            mtimeMs: fs.statSync(statTarget).mtimeMs,
          });
        }
      }
      state.sessions.push({ sessionId, mtimeMs: fs.statSync(parentTranscript).mtimeMs, runs });
    }
  }
  return state;
}

/** @param {number} ms */
const iso = (ms) => new Date(ms).toISOString();

/**
 * @param {Record<string, string | undefined>} flags
 * @param {State} state
 * @param {string} checkoutRoot the checkout the skill runs in (may be a linked worktree): its
 *   .claude/agents decides what is editable, while sessions come from the main checkout.
 */
export function rank(flags, state, checkoutRoot) {
  const sessionLimit = Number(flags.sessions ?? 30);
  const topLimit = Number(flags.top ?? 10);
  const agentsDir = flags["agents-dir"] ?? path.join(checkoutRoot, ".claude", "agents");
  // The window counts only sessions that dispatched at least one subagent.
  const picked = state.sessions
    .filter((s) => s.runs.length > 0)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, sessionLimit);
  /** @type {Map<string, { dispatches: number, sessions: Set<string>, last: number }>} */
  const stats = new Map();
  for (const session of picked) {
    for (const run of session.runs) {
      const s = stats.get(run.agentType) ?? { dispatches: 0, sessions: new Set(), last: 0 };
      s.dispatches += 1;
      s.sessions.add(session.sessionId);
      s.last = Math.max(s.last, session.mtimeMs);
      stats.set(run.agentType, s);
    }
  }
  const all = [...stats].map(([agent, s]) => ({
    agent,
    dispatches: s.dispatches,
    sessions: s.sessions.size,
    lastUsed: iso(s.last),
    file: path.join(agentsDir, `${agent}.md`),
  }));
  all.sort((a, b) => b.dispatches - a.dispatches || b.sessions - a.sessions);
  const top = all
    .filter((a) => fs.existsSync(a.file))
    .slice(0, topLimit)
    .map((a, i) => ({ rank: i + 1, ...a }));
  const excluded = all
    .filter((a) => !fs.existsSync(a.file))
    .map((a) => ({ agent: a.agent, dispatches: a.dispatches }));
  const times = picked.map((s) => s.mtimeMs);
  return {
    sessionsScanned: picked.length,
    window: picked.length
      ? { from: iso(Math.min(...times)), to: iso(Math.max(...times)) }
      : { from: null, to: null },
    top,
    excluded,
    skippedMeta: state.skippedMeta, // across all sessions, not only the window
  };
}

/** @param {Record<string, string | undefined>} flags @param {State} state */
export function runs(flags, state) {
  if (!flags.agent) fail(USAGE);
  const limit = Number(flags.limit ?? 30);
  const mine = state.sessions
    .flatMap((s) => s.runs)
    .filter((r) => r.agentType === flags.agent)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const seen = new Set();
  /** @type {Run[]} */
  const first = [];
  /** @type {Run[]} */
  const rest = [];
  for (const run of mine) {
    if (seen.has(run.sessionId)) rest.push(run);
    else {
      seen.add(run.sessionId);
      first.push(run);
    }
  }
  // Newest run of each session first; the remainder fills up to the limit.
  const chosen = [
    ...first.slice(0, limit),
    ...rest.slice(0, Math.max(0, limit - first.length)),
  ].sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    agent: flags.agent,
    runs: chosen.map(({ agentType: _agentType, mtimeMs, ...r }) => ({ ...r, mtime: iso(mtimeMs) })),
    skippedMeta: state.skippedMeta, // across all sessions, not only the selected runs
  };
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (command !== "rank" && command !== "runs") fail(USAGE);
  const flags = parseArgs(argv);
  if (command === "runs" && !flags.agent) fail(USAGE);
  const repoRoot = resolveRepoRoot(flags["repo-root"]);
  const state = await collectSessions(repoRoot);
  const result =
    command === "rank"
      ? rank(flags, state, path.resolve(flags["repo-root"] ?? process.cwd()))
      : runs(flags, state);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const isMain = (() => {
  try {
    return (
      fs.realpathSync.native(process.argv[1]) ===
      fs.realpathSync.native(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();
if (isMain)
  main().catch((err) => {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exitCode = 2;
  });
