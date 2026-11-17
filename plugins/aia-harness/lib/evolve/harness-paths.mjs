/**
 * Harness and never-exported paths, plus the case-patch filter built on them. Pure.
 *
 * @module evolve/harness-paths
 */

/**
 * Files and directories that never reach a workspace: the session must not read cases, earlier
 * runs, the proposal ledger (it cites the missed defect) or memory written after the fix.
 */
export const NEVER_EXPORTED = [
  ".claude/evals",
  ".claude/evolve",
  ".claude/memory",
  ".claude/harness-proposals.md",
];

/** @param {string} p @returns {string} */
const norm = (p) => p.replace(/\\/g, "/");

/**
 * @param {string} p
 * @returns {boolean} true when `p` is, or is under, a never-exported entry (case-insensitive: macOS and Windows)
 */
export function isNeverExported(p) {
  const n = norm(p).toLowerCase();
  return NEVER_EXPORTED.some((d) => n === d || n.startsWith(`${d}/`));
}

/**
 * Harness files a workspace overlays: `.claude/` (minus the never-exported set), every
 * `CLAUDE.md`, the root `.mcp.json`.
 * @param {string} p
 * @returns {boolean}
 */
export function isHarnessPath(p) {
  const n = norm(p);
  if (isNeverExported(n)) return false;
  return (
    n === ".mcp.json" ||
    n.toLowerCase() === ".claude" ||
    n.toLowerCase().startsWith(".claude/") ||
    n.split("/").pop() === "CLAUDE.md"
  );
}

/**
 * Paths a case patch and an expectation must not touch: the harness and the never-exported set.
 * @param {string} p
 * @returns {boolean}
 */
export function isReservedPath(p) {
  return isHarnessPath(p) || isNeverExported(p);
}

/**
 * A seed path must stay inside the workspace: relative, no `.`, `..` or `.git` segment.
 * @param {unknown} p
 * @returns {boolean}
 */
export function isSafeSeedPath(p) {
  if (typeof p !== "string" || !p) return false;
  const n = norm(p);
  if (n.startsWith("/") || /^[a-zA-Z]:/.test(n)) return false;
  return !n
    .split("/")
    .some((s) => s === "" || s === "." || s === ".." || s.toLowerCase() === ".git");
}

const DIFF_HEADER = /^diff --git "?a\/(.+)"? "?b\/\1"?$/;
const HEADER_END = /^(?:@@|GIT binary patch|Binary files )/;
const PATH_LINE = /^(?:(?:rename|copy) (?:from|to) "?|--- "?(?:a\/)?|\+\+\+ "?(?:b\/)?)(.+?)"?\t?$/;

/**
 * Every path a file block names: the same-path header, rename/copy lines and ---/+++ lines.
 * Only the header section is read, so hunk content never counts.
 * @param {string} block
 * @returns {string[]}
 */
function blockPaths(block) {
  const lines = block.split(/\r?\n/);
  /** @type {string[]} */
  const paths = [];
  const same = DIFF_HEADER.exec(lines[0]);
  if (same) paths.push(same[1]);
  for (const line of lines.slice(1)) {
    if (HEADER_END.test(line)) break;
    const m = PATH_LINE.exec(line);
    if (m && m[1] !== "/dev/null") paths.push(m[1]);
  }
  return paths;
}

/**
 * Drop the per-file blocks of a git diff that touch a reserved path (harness or never-exported),
 * on either side of a rename or copy; kept blocks stay byte for byte.
 * @param {string} text
 * @returns {{ text: string, files: number, dropped: string[] }}
 */
export function filterPatch(text) {
  /** @type {string[]} */
  const kept = [];
  /** @type {string[]} */
  const dropped = [];
  let files = 0;
  for (const block of text.split(/(?=^diff --git )/m)) {
    if (!block.startsWith("diff --git ")) {
      kept.push(block);
      continue;
    }
    const bad = blockPaths(block).find(isReservedPath);
    if (bad !== undefined) {
      dropped.push(bad);
    } else {
      kept.push(block);
      files += 1;
    }
  }
  return { text: kept.join(""), files, dropped };
}
