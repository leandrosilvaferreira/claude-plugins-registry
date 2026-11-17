/**
 * Registry of the five editable surfaces, the kernel rule and slot-2 selection
 * (spec "Surface registry and kernel"). Pure: no IO.
 *
 * @module evolve/surfaces
 */
import { globToRegExp } from "../util/glob.mjs";
import { parse } from "../validate/frontmatter-parse.mjs";
import { kernelIntact } from "./claude-md-regions.mjs";
import { classifyHook } from "./hook-class.mjs";

/** @typedef {"agents" | "claude-md" | "rules" | "skills" | "hooks"} SurfaceId */

/**
 * `operations` are the proposal operations the surface accepts; a CREATE needs `add`, a DELETE needs `delete`.
 * @type {Record<SurfaceId, { patterns: string[], operations: string[] }>}
 */
export const SURFACES = {
  agents: { patterns: [".claude/agents/**/*.md"], operations: ["edit", "narrow", "delete"] },
  "claude-md": { patterns: ["**/CLAUDE.md"], operations: ["edit", "narrow", "add"] },
  rules: { patterns: [".claude/rules/**/*.md"], operations: ["edit", "narrow", "delete", "add"] },
  skills: {
    patterns: [".claude/skills/*/**/*.md"],
    operations: ["edit", "narrow", "delete", "add"],
  },
  hooks: {
    patterns: [".claude/hooks/orchestration-mode.context.md"],
    operations: ["add", "edit", "delete"],
  },
};

/** The one hook data file the loop may edit, with the hook that reads it. */
export const HOOK_DATA_FILES = {
  ".claude/hooks/orchestration-mode.context.md": {
    hook: ".claude/hooks/orchestration-mode.mjs",
    maxBytes: 8192,
  },
};

const MATCHERS = /** @type {SurfaceId[]} */ (Object.keys(SURFACES)).map((id) => ({
  id,
  res: SURFACES[id].patterns.map((p) => globToRegExp(p)),
}));

/**
 * @param {string} p
 * @returns {string}
 */
const norm = (p) => p.replace(/\\/g, "/").replace(/^\.\//, "");

/**
 * @param {string} path
 * @returns {SurfaceId | null} Null = outside the registry, so kernel.
 */
export function surfaceOf(path) {
  const p = norm(path);
  // Under .claude/ only the root file is a CLAUDE.md surface; the rest would become commands or memory.
  if (p.startsWith(".claude/") && p.endsWith("/CLAUDE.md") && p !== ".claude/CLAUDE.md")
    return null;
  return MATCHERS.find((m) => m.res.some((re) => re.test(p)))?.id ?? null;
}

/**
 * Kernel = outside every surface, or matched by a project `kernel.extraPaths` glob (which only adds).
 * @param {string} path
 * @param {string[]} [extraPaths]
 * @returns {boolean}
 */
export function isKernelPath(path, extraPaths = []) {
  const p = norm(path);
  return surfaceOf(p) === null || extraPaths.some((g) => globToRegExp(norm(g)).test(p));
}

/** @param {string} v @returns {string} */
export function unquote(v) {
  const t = v.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"'))
    return t.slice(1, -1).replace(/\\"/g, '"');
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'"))
    return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/**
 * @param {string | undefined} text
 * @returns {Map<string, string>}
 */
export const fieldsOf = (text) => (text === undefined ? new Map() : parse(text).fields);

/**
 * Frontmatter keys outside `allowed` that differ between two versions.
 * @param {Map<string, string>} a
 * @param {Map<string, string>} b
 * @param {(key: string) => boolean} isKernelKey
 * @returns {string | null} First differing kernel key.
 */
function changedKernelKey(a, b, isKernelKey) {
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if (isKernelKey(k) && a.get(k)?.trim() !== b.get(k)?.trim()) return k;
  }
  return null;
}

/**
 * A first-key-wins YAML reader would see a different value than the last-key-wins `fieldsOf`,
 * so a repeated top-level key is rejected.
 * @param {string} text
 * @returns {string | null} First top-level frontmatter key that appears twice.
 */
function duplicateKey(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)^---[ \t]*\r?$/m);
  if (!m) return null;
  const seen = new Set();
  for (const line of m[1].split(/\r?\n/)) {
    const k = line.match(/^([A-Za-z0-9_-]+):/)?.[1];
    if (k === undefined) continue;
    if (seen.has(k)) return k;
    seen.add(k);
  }
  return null;
}

/**
 * @param {Record<string, string>} parent
 * @param {string} path
 * @param {string | null} next
 * @param {string[]} extraPaths
 * @param {Record<string, string> | undefined} hookSources
 * @returns {string | null} Reason text when the file touches the kernel.
 */
export function kernelReason(parent, path, next, extraPaths, hookSources) {
  if (extraPaths.some((g) => globToRegExp(g.replace(/\\/g, "/")).test(path)))
    return "kernel.extraPaths";
  const surface = surfaceOf(path);
  const before = parent[path];
  if ((surface === "agents" || surface === "rules" || surface === "skills") && next !== null) {
    const dup = duplicateKey(next);
    if (dup) return `${surface} frontmatter key ${dup} repeated`;
  }
  if (surface === "agents" && next !== null) {
    const k = changedKernelKey(fieldsOf(before), fieldsOf(next), (key) => key !== "description");
    return k ? `agent frontmatter key ${k}` : null;
  }
  if (surface === "rules" && next !== null) {
    const k = changedKernelKey(fieldsOf(before), fieldsOf(next), (key) => key !== "paths");
    return k ? `rule frontmatter key ${k}` : null;
  }
  if (surface === "skills" && next !== null) {
    // Like agents: only `description` may change. A new skill may also carry `name`.
    const created = before === undefined;
    const k = changedKernelKey(
      fieldsOf(before),
      fieldsOf(next),
      (key) => key !== "description" && !(created && key === "name"),
    );
    return k ? `skill frontmatter key ${k}` : null;
  }
  if (surface === "claude-md" && next !== null) {
    return kernelIntact(before ?? "", next) ? null : "CLAUDE.md kernel region";
  }
  if (surface === "hooks") {
    const hook = HOOK_DATA_FILES[/** @type {keyof typeof HOOK_DATA_FILES} */ (path)]?.hook;
    const source = hook === undefined ? undefined : (hookSources?.[hook] ?? parent[hook]);
    if (source === undefined) return "hook missing in the parent";
    return classifyHook(hook, source) === "guard" ? "hook is a guard" : null;
  }
  return null;
}
