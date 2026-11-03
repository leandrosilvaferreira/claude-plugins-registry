/**
 * Pending-review path for conflicting artifacts.
 *
 * @module apply/pending
 */
import path from "node:path";

const PENDING_DIR = ".claude/.aia-harness-pending";

/**
 * Absolute path where a conflicting artifact's freshly rendered content is
 * parked for review: `.claude/.aia-harness-pending/<id-slug>/<relPath>`.
 *
 * Keyed by **artifact id**, not by `relPath` alone, because several artifacts
 * legitimately target the same file — root `CLAUDE.md` is written by
 * `claude-md-root` and refreshed by the `claude-md:graphify-root` /
 * `obsidian:claude-md` merge-sections; `.claude/memory/INSTRUCTIONS.md` by
 * `claude-md:memory-instructions` and `obsidian:memory-instructions` — and a
 * single apply run routinely conflicts on more than one of them. With
 * a `relPath`-only path the second conflict silently overwrote the first, so the
 * user adjudicated a diff that did not describe the artifact it was labelled
 * with, and the other artifact's content was gone with nothing in `errors`.
 *
 * The id is slugified into one path segment: `:` (in `claude-md:graphify-root`)
 * is illegal in a Windows filename and `/` (in `rule:.claude/rules/x.md`) is a
 * separator everywhere, so every run of characters outside `[A-Za-z0-9._-]`
 * collapses to a single `-`.
 * @param {string} root
 * @param {string} id
 * @param {string} relPath
 * @returns {string}
 */
export function pendingPathFor(root, id, relPath) {
  return path.join(root, PENDING_DIR, id.replace(/[^A-Za-z0-9._-]+/g, "-"), relPath);
}
