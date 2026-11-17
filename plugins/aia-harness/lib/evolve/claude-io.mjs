/**
 * Headless `claude -p` session for one trial: argument list, environment, wall-time bound.
 * The prompt goes by stdin, never in argv (NFR-1). IO only; spawn comes from `deps`.
 *
 * @module evolve/claude-io
 */
import { buildInvocation } from "../util/command-resolve.mjs";
import { cleanGitEnv } from "./git-io.mjs";

/**
 * `--max-turns` is missing from `claude --help` but enforced (`error_max_turns`, exit 1).
 * Verified on CLI 2.1.325 (tests/fixtures/evolve/stream/manifest.json). A future CLI may drop it:
 * budget and wall time still bound every trial, so turning this off is safe.
 */
export const MAX_TURNS_FLAG = true;

/** Variables that make a nested run misbehave, or that point at the user's project. */
const STRIPPED_ENV = [
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "PWD",
  "OLDPWD",
  "INIT_CWD",
];

const CREDENTIAL_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const PROVIDER_FLAG_ENV = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

/** Registry credentials that a workspace `setup` (for example `npm ci`) may keep. */
const REGISTRY_AUTH_ENV = [
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "NPM_CONFIG_REGISTRY",
  "NPM_CONFIG_USERCONFIG",
  "NPM_CONFIG_CACHE",
];

/**
 * Argument list after the binary, in the order of the CLI contract.
 * `slashCommands` is true when the pruned workspace keeps a skill or command file.
 * @param {{ model: string, permissionMode: string, mcp?: string, tools: string[] }} runner
 * @param {{ trialBudgetUsd: number, trialMaxTurns?: number }} limits
 * @param {boolean} [slashCommands]
 * @returns {string[]}
 */
export function buildClaudeArgs(runner, limits, slashCommands = false) {
  // Measured on CLI 2.1.326 in an empty directory: `--setting-sources project --strict-mcp-config`
  // alone = 33,110 input tokens (27 tools, 23 built-in skills). Adding `--tools` (6 tools) and
  // `--disable-slash-commands` = 11,505 (0 skills). `--bare` is not usable: it never reads
  // OAuth, so a subscription login fails with "Not logged in".
  const tools =
    slashCommands && !runner.tools.includes("Skill") ? [...runner.tools, "Skill"] : runner.tools;
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--input-format",
    "text",
    "--model",
    runner.model,
    "--permission-mode",
    runner.permissionMode,
    "--setting-sources",
    "project",
    "--no-session-persistence",
    "--max-budget-usd",
    String(limits.trialBudgetUsd),
  ];
  if (MAX_TURNS_FLAG && limits.trialMaxTurns)
    args.push("--max-turns", String(limits.trialMaxTurns));
  if (runner.mcp === "none") args.push("--strict-mcp-config");
  args.push("--tools", tools.join(","));
  if (!slashCommands) args.push("--disable-slash-commands");
  return args;
}

/**
 * `env` for the session: no inherited project dir, effort override, nested-run marker or npm state.
 * Git repository selectors go too: the workspace is its own repository and a leaked `GIT_DIR`
 * would aim the agent's git at the user's.
 * `keepRegistryAuth` keeps exactly the registry credential variables (matched case-insensitively);
 * only the workspace `setup` step sets it, never a trial or a grader.
 * @param {Record<string, string | undefined>} env
 * @param {{ keepRegistryAuth?: boolean }} [opts]
 * @returns {Record<string, string>}
 */
export function trialEnv(env, opts = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(cleanGitEnv(env))) {
    const key = k.toUpperCase();
    if (v === undefined || STRIPPED_ENV.includes(key)) continue;
    if (key.startsWith("NPM_") && !(opts.keepRegistryAuth && REGISTRY_AUTH_ENV.includes(key)))
      continue;
    out[k] = v;
  }
  return out;
}

/**
 * Names of the credential variables that make `claude -p` skip the Claude login (canonical upper
 * case, no values). Value-set ones count when non-empty; the provider flags when truthy
 * (non-empty, not `0` or `false`). Names match case-insensitively: Windows env names do.
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function credentialEnv(env) {
  const found = new Set();
  for (const [k, v] of Object.entries(env)) {
    const name = k.toUpperCase();
    if (!v) continue;
    if (CREDENTIAL_ENV.includes(name)) found.add(name);
    else if (
      PROVIDER_FLAG_ENV.includes(name) &&
      !["0", "false", "off", "no"].includes(v.trim().toLowerCase())
    )
      found.add(name);
  }
  return [...found].sort();
}

/**
 * Copy of `env` without any credential variable (by name, any value): `claude -p` always bills
 * them, so `--billing=subscription` drops them.
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string | undefined>}
 */
export function withoutCredentials(env) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([k]) => ![...CREDENTIAL_ENV, ...PROVIDER_FLAG_ENV].includes(k.toUpperCase()),
    ),
  );
}

/**
 * Default `deps.spawnClaude`: resolves `claude` before the spawn (`cmd.exe` hides ENOENT).
 * @param {{ cwd: string, args: string[], env: Record<string, string>, input: string,
 *   stdoutPath: string, stderrPath: string, timeoutMs: number }} o
 * @param {Pick<import("./workspace-io.mjs").EvolveDeps, "spawnProcess" | "platform" | "isFile">} deps
 * @returns {Promise<import("./spawn.mjs").SpawnResult>}
 */
export async function defaultSpawnClaude(o, deps) {
  const inv = buildInvocation(["claude", ...o.args], deps.platform, o.env, deps.isFile);
  if ("error" in inv)
    return { exitCode: null, signal: null, timedOut: false, spawnError: `claude: ${inv.error}` };
  return deps.spawnProcess({
    file: inv.file,
    args: inv.args,
    verbatim: inv.verbatim,
    cwd: o.cwd,
    env: o.env,
    input: o.input,
    stdoutPath: o.stdoutPath,
    stderrPath: o.stderrPath,
    timeoutMs: o.timeoutMs,
    platform: deps.platform,
  });
}

/**
 * One headless session, bounded by `limits.trialWallSec`. A non-zero exit is not an error here:
 * every error result exits 1 and still writes a `result` event, so the caller reads the trace.
 * @param {{ cwd: string, prompt: string, tracePath: string, stderrPath: string,
 *   runner: { model: string, permissionMode: string, mcp?: string, tools: string[] },
 *   limits: { trialBudgetUsd: number, trialMaxTurns?: number, trialWallSec: number },
 *   slashCommands?: boolean,
 *   deps: Pick<import("./workspace-io.mjs").EvolveDeps, "spawnClaude" | "env"> }} o
 * @returns {Promise<{ wallTimeout: boolean, spawnError: string | null, exitCode: number | null }>}
 */
export async function runClaudeTrial({
  cwd,
  prompt,
  tracePath,
  stderrPath,
  runner,
  limits,
  slashCommands,
  deps,
}) {
  const r = await deps.spawnClaude({
    cwd,
    args: buildClaudeArgs(runner, limits, slashCommands === true),
    env: trialEnv(deps.env),
    input: prompt,
    stdoutPath: tracePath,
    stderrPath,
    timeoutMs: limits.trialWallSec * 1000,
  });
  return { wallTimeout: r.timedOut, spawnError: r.spawnError, exitCode: r.exitCode };
}
