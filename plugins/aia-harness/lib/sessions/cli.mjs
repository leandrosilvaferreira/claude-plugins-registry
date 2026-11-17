// Dispatch of the `sessions-*` subcommands: usage validation, output (`--json` or text) and exit codes 0, 1, 2.
// Only `stdout` receives content; progress and warnings go to `stderr`. IO edge.
import path from "node:path";
import { renderReport } from "./report.mjs";
import { defaultDeps, scanSessions } from "./scan-io.mjs";

/**
 * @typedef {{ name: string, flags: string[], summary: string }} CommandDef
 */

/** @type {CommandDef[]} */
export const COMMANDS = [
  {
    name: "sessions-scan",
    flags: ["--since=YYYY-MM-DD", "--json"],
    summary:
      "Mine this project's Claude Code transcripts for repeated friction; no model, no writes.",
  },
  { name: "sessions-help", flags: [], summary: "List these subcommands." },
];

/** @param {string} s */
function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/**
 * @param {string} cmd
 * @param {string} dir
 * @param {Set<string>} flags
 * @param {Record<string, string>} opts
 * @param {import("./scan-io.mjs").SessionsDeps} [deps]
 * @returns {Promise<number>} exit code: 0 report written, 1 no transcripts, 2 wrong usage
 */
export async function runSessionsCli(cmd, dir, flags, opts, deps = defaultDeps()) {
  const def = COMMANDS.find((c) => c.name === cmd);
  if (!def) {
    deps.stderr(`aia-harness: unknown command ${cmd}\n`);
    return 2;
  }
  if (cmd === "sessions-help") {
    const rows = COMMANDS.map((c) => `${[c.name, ...c.flags].join(" ")}  ${c.summary}`);
    deps.stdout(`${rows.join("\n")}\n`);
    return 0;
  }
  const badFlag = [...flags].find((f) => f !== "json");
  const badOpt = Object.keys(opts).find((o) => o !== "since");
  if (badFlag || badOpt) {
    deps.stderr(`aia-harness: unknown option --${badFlag ?? badOpt}\n`);
    return 2;
  }
  const since = opts.since;
  if (since !== undefined && !validDate(since)) {
    deps.stderr(`aia-harness: --since must be a real date as YYYY-MM-DD, got "${since}"\n`);
    return 2;
  }
  const root = path.resolve(dir);
  const report = await scanSessions(root, { since, deps });
  if (!report) {
    deps.stderr(`aia-harness: no Claude Code transcripts found for ${root}\n`);
    return 1;
  }
  deps.stdout(
    flags.has("json") ? `${JSON.stringify(report, null, 2)}\n` : `${renderReport(report)}\n`,
  );
  return 0;
}
