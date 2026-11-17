/**
 * Guard / advisory classification of a hook (FR-28). Fails closed: an unknown hook whose
 * source can block or rewrite counts as a guard. Pure: no IO.
 *
 * @module evolve/hook-class
 */

const GUARD_HOOKS = new Set([
  "secret-scan",
  "guard-main-branch",
  "vault-guard",
  "validate-settings-schema",
  "sql-idempotent-review",
  "large-file-warning",
  "phpstan-on-edit",
  "worktree-create",
  "verify-on-stop",
]);

const GUARD_SOURCE_RE =
  /["'](?:deny|block|ask)["']|permissionDecision|updatedInput|exit\(\s*2\s*\)|exitCode\s*=\s*2|^\s*exit\s+2\b/m;

/**
 * @param {string} fileName Hook file name or path, with or without `.mjs`.
 * @param {string} source Hook source text.
 * @returns {"guard" | "advisory"}
 */
export function classifyHook(fileName, source) {
  const base = (fileName.replace(/\\/g, "/").split("/").pop() ?? "").replace(/\.mjs$/, "");
  return GUARD_HOOKS.has(base) || GUARD_SOURCE_RE.test(source) ? "guard" : "advisory";
}
