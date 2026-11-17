// IO edge of the miner: discovery, streamed reads, ledger, git and plugin ownership.
// Every environment dependency enters through `deps`; the miner writes no file and opens no network.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanProject } from "../detect/index.mjs";
import { cleanGitEnv } from "../evolve/git-io.mjs";
import { buildPlan } from "../plan.mjs";
import { createAggregator } from "./aggregate.mjs";
import { discoverTranscripts } from "./discover.mjs";
import { readLines } from "./jsonl-stream.mjs";
import { LEDGER_REL_PATH, parseLedger } from "./ledger.mjs";
import { IGNORED_TYPES, newDrift, sniffType, toEvents } from "./records.mjs";
import { buildReport } from "./report.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAY_MS = 86_400_000;
const DEFAULT_SINCE_DAYS = 28;
const READ_BACK_DAYS = 14;
const PROGRESS_EVERY = 100;

/**
 * @typedef {{ env: Record<string, string | undefined>, homedir: string, platform: string,
 *   now: () => Date, readLines?: typeof readLines, git: (args: string[], cwd: string) => { status: number | null, stdout: string },
 *   planPaths: (root: string) => Promise<Array<{ relPath: string, isDir: boolean }>>,
 *   stderr: (s: string) => void, stdout: (s: string) => void }} SessionsDeps
 */

/** @param {string} day YYYY-MM-DD @param {number} delta */
export const shiftDay = (day, delta) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);

/** @param {string} p */
const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Plugin plan paths for this project (`buildPlan(scanProject(root))`). @param {string} root */
async function planPaths(root) {
  const plan = buildPlan(scanProject(root), { pluginRoot: PLUGIN_ROOT });
  return plan.artifacts.map((a) => ({
    relPath: a.relPath.replace(/\\/g, "/"),
    isDir: a.copyFrom ? isDir(a.copyFrom) : false,
  }));
}

/** @returns {SessionsDeps} */
export function defaultDeps() {
  return {
    env: process.env,
    homedir: os.homedir(),
    platform: process.platform,
    now: () => new Date(),
    git: (args, cwd) => {
      const r = spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        shell: false,
        windowsHide: true,
        env: cleanGitEnv(process.env),
      });
      return { status: r.status, stdout: r.stdout ?? "" };
    },
    planPaths,
    stderr: (s) => process.stderr.write(s),
    stdout: (s) => process.stdout.write(s),
  };
}

/**
 * `applied` ledger lines without a commit after the date, per artifact. Outside a repository: `checked` false.
 * @param {import("./ledger.mjs").LedgerEntry[]} entries
 * @param {SessionsDeps["git"]} git
 * @param {string} root
 */
export function checkLedgerGit(entries, git, root) {
  if (git(["rev-parse", "--is-inside-work-tree"], root).status !== 0)
    return { checked: false, appliedWithoutCommit: [] };
  const appliedWithoutCommit = [];
  for (const e of entries.filter((x) => x.status === "applied")) {
    for (const artifact of e.artifacts) {
      // Date alone means "now, on that day": commits earlier the same day would be missed.
      const r = git(
        ["log", "-1", "--format=%H", `--since=${e.date} 00:00:00`, "--", artifact],
        root,
      );
      if (r.status === 0 && r.stdout.trim() === "")
        appliedWithoutCommit.push({ signature: e.signature, date: e.date, artifact });
    }
  }
  return { checked: true, appliedWithoutCommit };
}

/** @param {string} root */
function readLedger(root) {
  try {
    return parseLedger(fs.readFileSync(path.join(root, LEDGER_REL_PATH), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Reads all project transcripts as a stream and builds the `SessionsReport`.
 * Returns `null` when the project has no transcripts directory.
 * @param {string} root
 * @param {{ since?: string, deps?: SessionsDeps }} [o]
 */
export async function scanSessions(root, { since, deps = defaultDeps() } = {}) {
  const now = deps.now();
  const until = now.toISOString().slice(0, 10);
  const from = since ?? shiftDay(until, -DEFAULT_SINCE_DAYS);
  const ledger = readLedger(root);
  const applied = (ledger?.entries ?? []).filter((e) => e.status === "applied").map((e) => e.date);
  const oldest = applied.length ? applied.reduce((a, b) => (a < b ? a : b)) : null;
  const readStart =
    oldest && shiftDay(oldest, -READ_BACK_DAYS) < from ? shiftDay(oldest, -READ_BACK_DAYS) : from;

  const found = await discoverTranscripts(root, {
    env: deps.env,
    homedir: deps.homedir,
    platform: deps.platform,
    readStart: Date.parse(`${readStart}T00:00:00Z`),
  });
  if (!found.dirs.length) return null;

  const drift = newDrift();
  const agg = createAggregator({ readStart, since: from, until, root });
  const sources = {
    dirs: found.dirs.length,
    mainFiles: found.files.filter((f) => f.scope === "main").length,
    subagentFiles: found.files.filter((f) => f.scope === "sub").length,
    bytes: 0,
    records: 0,
    skippedByType: 0,
    slugFallback: found.slugFallback,
  };
  const lines = deps.readLines ?? readLines;
  let unreadableFiles = found.unreadableFiles;
  let n = 0;
  for (const f of found.files) {
    sources.bytes += f.size;
    const push = agg.openTranscript({ sessionId: f.sessionId });
    // shortcut: a file that fails mid-stream keeps the events already read (they are valid data)
    // and counts once in `unreadableFiles`; upgrade only if partial files ever skew the report.
    try {
      for await (const line of lines(f.path, { onOversize: () => drift.oversizedLines++ })) {
        const type = sniffType(line);
        if (type && IGNORED_TYPES.has(type)) {
          sources.skippedByType++;
          continue;
        }
        sources.records++;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          drift.parseErrors++;
          continue;
        }
        for (const ev of toEvents(record, f.scope, drift)) push(ev);
      }
    } catch {
      unreadableFiles++;
    }
    if (++n % PROGRESS_EVERY === 0)
      deps.stderr(`sessions-scan: ${n}/${found.files.length} files\n`);
  }

  /** @type {Awaited<ReturnType<SessionsDeps["planPaths"]>>} */
  let pluginPaths = [];
  try {
    pluginPaths = await deps.planPaths(root);
  } catch (e) {
    deps.stderr(
      `sessions-scan: plan unavailable, origin falls back to project (${/** @type {Error} */ (e).message})\n`,
    );
  }
  return buildReport({
    aggregate: agg.result(),
    ledger,
    ledgerGit: checkLedgerGit(ledger?.entries ?? [], deps.git, root),
    pluginPaths,
    drift: { ...drift, unreadableFiles },
    sources,
    readStart,
    since: from,
    until,
    now,
    home: deps.homedir,
    root,
  });
}
