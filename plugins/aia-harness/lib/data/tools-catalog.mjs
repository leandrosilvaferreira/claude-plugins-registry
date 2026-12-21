/**
 * Catalog of project-level installable tools (token-economy + code-graph).
 * Single source of truth for the sync script (what to vendor), the planner
 * (vendor copies + settings hooks), and the add-tools command (machine deps).
 *
 * Strategies:
 *  - "vendor"    : files copied into the target `.claude/` + hooks wired in settings.json
 *  - "hook-wire" : only a settings.json hook is written (binary is a machine dep)
 *  - "cli"       : installed/configured by a CLI at project scope (machine dep)
 *
 * @module data/tools-catalog
 */

/** @typedef {import('../profile.mjs').ProjectProfile} ProjectProfile */

/** Minimum graphifyy release: needs `hook-guard` and `extract --code-only --allow-dedup-shrink`. */
export const GRAPHIFY_MIN_VERSION = "0.9.132";

/**
 * Extensions graphify lists but the base install has no tree-sitter grammar for:
 * one failing file stops manifest.json from saving and breaks incremental builds.
 * @type {readonly string[]}
 */
export const GRAPHIFY_UNSUPPORTED_EXTENSIONS = Object.freeze([
  ".sql",
  ".tf",
  ".tfvars",
  ".hcl",
  ".r",
  ".erl",
  ".hrl",
  ".lisp",
  ".cl",
  ".lsp",
  ".asd",
  ".ml",
  ".mli",
  ".robot",
  ".resource",
  ".sol",
  ".xaml",
]);

/**
 * @typedef {Object} ToolHook
 * @property {"SessionStart"|"UserPromptSubmit"|"PreToolUse"|"PostToolUse"|"Stop"} event
 * @property {string} [matcher]  Tool matcher (PreToolUse/PostToolUse).
 * @property {string} [script]   Vendored hook script relative to `.claude/hooks/` (vendor tools).
 * @property {string} [command]  Raw command string for hook-wire tools only (legacy shell-form).
 * @property {number} [timeout]
 */

/**
 * @typedef {Object} ToolDef
 * @property {string} id
 * @property {string} name
 * @property {"token-economy"|"code-graph"|"workflow"|"knowledge"} category
 * @property {"vendor"|"hook-wire"|"cli"|"plugin"} strategy
 * @property {string} license
 * @property {string} repo
 * @property {string[]} deps          e.g. "node", "binary:rtk", "uv"
 * @property {ToolHook[]} hooks       Settings-hook entries to wire.
 * @property {(p: ProjectProfile) => boolean} recommended
 * @property {string} [minVersion]   Minimum supported release of the tool's CLI (cli-strategy tools).
 * @property {string} [detectIn]      Relative path from project root whose existence
 *                                    signals this tool is installed. Required for
 *                                    cli-strategy tools so detectInstalledTools() can
 *                                    auto-detect them. Vendor tools are auto-detected
 *                                    via their hook scripts; this field is unused for them.
 */

const HOOK_DIR = "${CLAUDE_PROJECT_DIR}/.claude/hooks";

/**
 * Exec-form object for a vendored JS hook (no shell required).
 * Spread into the hook entry: { type: "command", ...vendorHookCommand(rel), timeout }.
 * @param {string} rel  Path under `.claude/hooks/`, e.g. "rtk-hook.mjs".
 * @returns {{ command: string, args: string[] }}
 */
export function vendorHookCommand(rel) {
  return { command: "node", args: [`${HOOK_DIR}/${rel}`] };
}

/** @type {ToolDef[]} */
export const TOOLS = [
  {
    id: "ponytail",
    name: "Ponytail",
    category: "token-economy",
    strategy: "plugin",
    license: "MIT",
    repo: "DietrichGebert/ponytail",
    deps: [],
    hooks: [],
    recommended: () => true,
  },
  {
    id: "rtk",
    name: "rtk (Rust Token Killer)",
    category: "token-economy",
    strategy: "vendor",
    license: "Apache-2.0",
    repo: "rtk-ai/rtk",
    deps: ["binary:rtk"],
    hooks: [{ event: "PreToolUse", matcher: "Bash", script: "rtk-hook.mjs", timeout: 15 }],
    recommended: () => true,
  },
  {
    id: "graphify",
    minVersion: GRAPHIFY_MIN_VERSION,
    name: "Graphify",
    category: "code-graph",
    strategy: "cli",
    license: "MIT",
    repo: "safishamsi/graphify",
    deps: ["uv"],
    hooks: [],
    detectIn: "graphify-out",
    recommended: (p) => p.primaryLanguage != null,
  },
  {
    id: "claude-code-worktrees",
    name: "Claude Code Worktrees (skill)",
    category: "workflow",
    strategy: "vendor",
    license: "user-authored",
    repo: "local",
    deps: [],
    hooks: [],
    recommended: () => true,
  },
  {
    id: "gh",
    name: "GitHub CLI (gh)",
    category: "workflow",
    strategy: "cli",
    license: "MIT",
    repo: "cli/cli",
    deps: ["binary:gh"],
    hooks: [],
    // gh has no project-level install indicator; omit detectIn
    recommended: (p) => Boolean(p.vcs),
  },
  {
    id: "obsidian-mcp",
    name: "Obsidian MCP (vault memory)",
    category: "knowledge",
    strategy: "cli",
    license: "MIT",
    repo: "Swapo-Finance/obsidian-mcp",
    deps: ["uv"],
    hooks: [],
    // Hook wiring comes from obsidianSettingsHooks() (obsidian-catalog.mjs),
    // not from here — this entry exists only so the machine dep-check
    // (uv/uvx) reuses the existing check/resolveDepsFromProfile machinery.
    // No detectIn: the vault folder name is a runtime user choice, so there
    // is no fixed path to auto-detect against; /add-obsidian and doctor
    // instead check .mcp.json's mcpServers.obsidian key directly.
    recommended: () => false,
  },
];

/**
 * @param {string} id
 * @returns {ToolDef|undefined}
 */
export function getTool(id) {
  return TOOLS.find((t) => t.id === id);
}

/**
 * Tools recommended for a profile.
 * @param {ProjectProfile} profile
 * @returns {ToolDef[]}
 */
export function selectTools(profile) {
  return TOOLS.filter((t) => t.recommended(profile));
}

/**
 * Build settings.json hook fragments for the given tool ids (vendor + hook-wire
 * tools only; "cli" tools wire themselves).
 * @param {string[]} toolIds
 * @returns {Record<string, { matcher?: string, hooks: { type: "command", command: string, args?: string[], timeout: number }[] }[]>}
 */
export function toolSettingsHooks(toolIds) {
  /** @type {Record<string, { matcher?: string, hooks: { type: "command", command: string, args?: string[], timeout: number }[] }[]>} */
  const out = {};
  for (const id of toolIds) {
    const tool = getTool(id);
    if (!tool || tool.strategy === "cli" || tool.strategy === "plugin") continue;
    for (const h of tool.hooks) {
      const cmdValue = h.command ?? (h.script ? vendorHookCommand(h.script) : null);
      if (!cmdValue) continue;
      const hookBase =
        typeof cmdValue === "string"
          ? { type: /** @type {const} */ ("command"), command: cmdValue }
          : { type: /** @type {const} */ ("command"), ...cmdValue };
      const entry = h.matcher
        ? { matcher: h.matcher, hooks: [{ ...hookBase, timeout: h.timeout ?? 30 }] }
        : { hooks: [{ ...hookBase, timeout: h.timeout ?? 30 }] };
      (out[h.event] ??= []).push(entry);
    }
  }
  return out;
}
