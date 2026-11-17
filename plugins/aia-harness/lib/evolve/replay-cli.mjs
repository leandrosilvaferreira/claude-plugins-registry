// Dispatch of the `lens-*` subcommands: flag validation, output (`--json` or text) and exit
// codes (contracts §8; `lens-run` also exits 5 when ANTHROPIC_API_KEY is set and `--billing` is
// absent). Only `stdout` gets content; errors go to `stderr`. IO edge.
import nodeFs from "node:fs";
import path from "node:path";
import { defaultCaseDeps, lensAdd, lensApprove, lensCases, lensPr } from "./case-io.mjs";
import { cleanGitEnv } from "./git-io.mjs";
import { lensRun } from "./replay-io.mjs";
import { renderLens } from "./replay-render.mjs";
import { defaultDeps, removeLiveWorkspaces } from "./runner.mjs";
import { killAllLive, runSync } from "./spawn.mjs";
/**
 * @typedef {{ name: string, flags: string[], summary: string }} CommandDef
 */
/** @type {CommandDef[]} */
export const LENS_COMMANDS = [
  {
    name: "lens-cases",
    flags: ["--since=YYYY-MM-DD", "--json"],
    summary: "List lens-gap candidates from transcripts and the proposals ledger; no model.",
  },
  {
    name: "lens-pr",
    flags: ["--pr=<n>", "--json"],
    summary: "Read a pull request and its review comments with gh (read-only).",
  },
  {
    name: "lens-add",
    flags: [
      "--id=<id>",
      "--role=gap|caught|clean",
      "--base=<ref>",
      "--head=<ref>",
      "--patch=<file>",
      "--pr=<n>",
      "--head-source=<source>",
      "--lens-gap=<sessionId>@<ts>",
      "--ledger-signature=<sig>",
      "--offline",
      "--json",
    ],
    summary: "Store a draft review-recall case: the diff without harness files.",
  },
  {
    name: "lens-approve",
    flags: ["--case=<id>", "--json"],
    summary: "Verify and approve a case after the human reviewed its expect.json.",
  },
  {
    name: "lens-run",
    flags: [
      "--candidate=worktree|<ref>",
      "--base=<ref>",
      "--cases=a,b",
      "--trials=1|2",
      "--budget=<usd>",
      "--estimate",
      "--billing=api|subscription",
      "--fresh",
      "--json",
    ],
    summary: "Replay the stored cases with the base and the candidate lenses; needs --budget.",
  },
  { name: "lens-help", flags: ["--json"], summary: "List these subcommands." },
];
/**
 * Kills every live session and removes every live workspace on SIGINT, SIGTERM and process exit,
 * so an interrupted `lens-run` leaves no paid session running and no temp directory behind.
 * Signals exit non-zero (130 / 143). Returns the function that removes the handlers.
 * @param {{ fs?: typeof nodeFs, proc?: NodeJS.EventEmitter, exit?: (code: number) => void }} [o]
 * @returns {() => void}
 */
export function installInterruptGuard({ fs = nodeFs, proc = process, exit = process.exit } = {}) {
  const cleanup = () => {
    killAllLive();
    removeLiveWorkspaces(fs);
  };
  const onInt = () => {
    cleanup();
    exit(130);
  };
  const onTerm = () => {
    cleanup();
    exit(143);
  };
  proc.on("SIGINT", onInt);
  proc.on("SIGTERM", onTerm);
  proc.on("exit", cleanup);
  return () => {
    proc.off("SIGINT", onInt);
    proc.off("SIGTERM", onTerm);
    proc.off("exit", cleanup);
  };
}
/**
 * @param {string} root
 * @returns {string | null} the repository top level when `root` is inside one and is not it
 */
function wrongRoot(root) {
  const r = runSync(["git", "rev-parse", "--show-toplevel"], {
    cwd: root,
    env: cleanGitEnv(process.env),
  });
  if (r.code !== 0) return null; // not a repository: the handlers report it (exit 4)
  const top = r.stdout.trim();
  const real = (/** @type {string} */ p) => {
    try {
      return nodeFs.realpathSync.native(p);
    } catch {
      return p;
    }
  };
  return real(top) === real(root) ? null : top;
}
const HANDLERS = {
  "lens-cases": lensCases,
  "lens-pr": lensPr,
  "lens-add": lensAdd,
  "lens-approve": lensApprove,
};
/** @param {string} flag @returns {string} `--k=v` -> `k` */
const flagName = (flag) => flag.replace(/^--/, "").replace(/=.*$/, "");
/**
 * @param {string} cmd
 * @param {string} dir
 * @param {Set<string>} flags
 * @param {Record<string, string>} opts
 * @param {{ stdout?: (s: string) => void, stderr?: (s: string) => void,
 *   caseDeps?: import("./pr-io.mjs").CaseDeps, runDeps?: import("./workspace-io.mjs").EvolveDeps,
 *   extraPositionals?: string[] }} [io] `extraPositionals`: positionals after the directory
 * @returns {Promise<number>} exit code: contracts section 8 (0, 1, 2, 3, 4; `lens-run` adds 5)
 */
export async function runLensCli(cmd, dir, flags, opts, io = {}) {
  const stdout = io.stdout ?? ((/** @type {string} */ s) => process.stdout.write(s));
  const stderr = io.stderr ?? ((/** @type {string} */ s) => process.stderr.write(s));
  const def = LENS_COMMANDS.find((c) => c.name === cmd);
  if (!def) {
    stderr(`aia-harness: unknown command ${cmd}\n`);
    return 2;
  }
  const allowed = def.flags.map(flagName);
  const bad = [...flags, ...Object.keys(opts)].find((k) => !allowed.includes(k));
  if (bad) {
    stderr(`aia-harness: unknown option --${bad}\n`);
    return 2;
  }
  // `--candidate my-branch` parses as a bare flag plus a positional: refuse it, never guess.
  const bareValueFlag = def.flags
    .map((f) => [flagName(f), f.includes("=")])
    .find(([n, v]) => v && flags.has(String(n)));
  if (bareValueFlag) {
    stderr(`aia-harness: --${bareValueFlag[0]} needs a value: use --${bareValueFlag[0]}=<value>\n`);
    return 2;
  }
  if (cmd === "lens-run" && (io.extraPositionals?.length ?? 0) > 0) {
    stderr(
      `aia-harness: lens-run takes at most one directory; got extra ${io.extraPositionals?.join(" ")}\n`,
    );
    return 2;
  }
  const json = flags.has("json");
  /** @param {Record<string, any>} j */
  const show = (j) => stdout(json ? `${JSON.stringify(j, null, 2)}\n` : `${renderLens(cmd, j)}\n`);
  if (cmd === "lens-help") {
    show({ commands: LENS_COMMANDS });
    return 0;
  }
  const root = path.resolve(dir);
  const top = wrongRoot(root);
  if (top !== null) {
    const detail = `${root} is not the repository top level (${top}); run it from there`;
    if (json) stdout(`${JSON.stringify({ error: "not-repo-root", detail }, null, 2)}\n`);
    else stderr(`aia-harness: ${detail}\n`);
    return 2;
  }
  const all = {
    ...opts,
    ...Object.fromEntries([...flags].map((f) => [f, /** @type {string | boolean} */ (true)])),
  };
  /** @type {import("./case-store.mjs").LensResult} */
  let res;
  if (cmd === "lens-run") {
    const deps = io.runDeps ?? defaultDeps();
    const uninstall = installInterruptGuard({ fs: deps.fs });
    try {
      res = await lensRun({ root, flags: all, deps });
    } finally {
      uninstall();
    }
  } else {
    res = await HANDLERS[/** @type {keyof typeof HANDLERS} */ (cmd)]({
      root,
      flags: all,
      deps: io.caseDeps ?? defaultCaseDeps(),
    });
  }
  if (res.code === 0) {
    show(res.json);
    return 0;
  }
  if (json) stdout(`${JSON.stringify(res.json, null, 2)}\n`);
  if (res.code === 4) stderr(`aia-harness: ${root} is not inside a git repository\n`);
  else if (!json) stderr(`aia-harness: ${res.json.error}: ${res.json.detail}\n`);
  return res.code;
}
