/**
 * Pure decision logic for the plugin self-update SessionStart hook
 * (hooks/scripts/check-plugin-update.mjs). No IO — safe to unit-test
 * directly without spawning a subprocess.
 */

export const PLUGIN_NAME = "aia-harness";

/**
 * Whether an update check is due, given when it last ran.
 * @param {string|undefined|null} lastCheckedAt  ISO 8601 timestamp, or nullish if never checked
 * @param {number} now  Date.now()
 * @param {number} ttlMs  Minimum interval between checks, in milliseconds
 * @returns {boolean}
 */
export function isCheckDue(lastCheckedAt, now, ttlMs) {
  if (!lastCheckedAt) return true;
  const last = Date.parse(lastCheckedAt);
  if (Number.isNaN(last)) return true;
  return now - last >= ttlMs;
}

// Single definition, shared with the commands' `version-check` path
// (lib/version-check.mjs) so the two never drift on how versions compare.
export { compareVersions } from "../../lib/version-check.mjs";

/**
 * Normalise a path for comparison only: `\` → `/`, no trailing separators,
 * lower-cased when it starts with a drive letter (Windows paths are
 * case-insensitive; POSIX paths are not and are left alone).
 * @param {string} p
 * @returns {string}
 */
export function normalizePathForCompare(p) {
  const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-zA-Z]:/.test(s) ? s.toLowerCase() : s;
}

/**
 * Whether `projectPath` is `dir` itself or one of its ancestors.
 * @param {string} projectPath
 * @param {string} dir
 * @returns {boolean}
 */
export function pathCoversDir(projectPath, dir) {
  if (!projectPath || !dir) return false;
  const a = normalizePathForCompare(projectPath);
  const b = normalizePathForCompare(dir);
  return b === a || b.startsWith(`${a}/`);
}

/**
 * Installations of the plugin that belong to the current session: every
 * user-scope entry, plus project/local entries whose project is the session
 * directory or one of its ancestors. Entries of other projects are dropped.
 * @param {unknown} list  Parsed `claude plugin list --json`.
 * @param {string} sessionDir
 * @param {string} pluginName
 * @returns {Array<{id: string, version: string, scope: string, installPath: string, projectPath: string}>}
 */
export function selectRelevantEntries(list, sessionDir, pluginName) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list) {
    if (!p || typeof p.id !== "string" || !p.id.startsWith(`${pluginName}@`)) continue;
    const scope = typeof p.scope === "string" ? p.scope : "user";
    const projectPath = typeof p.projectPath === "string" ? p.projectPath : "";
    const relevant =
      scope === "user" ||
      ((scope === "project" || scope === "local") && pathCoversDir(projectPath, sessionDir));
    if (!relevant) continue;
    out.push({
      id: p.id,
      version: String(p.version),
      scope,
      installPath: typeof p.installPath === "string" ? p.installPath : "",
      projectPath,
    });
  }
  return out;
}

/**
 * Key of one installation in the `failedUpdates` throttle record. Includes the
 * full id so installations from different marketplaces never collide, and the
 * normalised path so separators and drive-letter case do not split a record.
 * @param {{id: string, scope: string, projectPath: string}} e
 * @returns {string}
 */
export function entryKey(e) {
  return `${e.id}|${e.scope}|${e.projectPath ? normalizePathForCompare(e.projectPath) : ""}`;
}
