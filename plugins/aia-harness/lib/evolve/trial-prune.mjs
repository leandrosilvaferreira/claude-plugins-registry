/**
 * Trial workspace pruning: the review session loads only the harness slice the review needs.
 * Scope: every file under `.claude/`, the root `CLAUDE.md` and the root `.mcp.json`. Nested
 * `CLAUDE.md` files and source files are never touched. Nothing here follows a symlink out of
 * the workspace: a symlink is unlinked, never read through or written through (a symlinked
 * `.claude` is replaced by a real directory holding only the kept files). IO only.
 *
 * @module evolve/trial-prune
 */
import path from "node:path";
import { globToRegExp, matchesAny } from "../util/glob.mjs";

/**
 * Relative file paths under `dir/rel`. A symlink (even one to a directory) is one entry: `Dirent`
 * reports it as a link, not a directory, so the walk never descends into it.
 * @param {string} dir @param {string} rel @param {typeof import("node:fs")} fs
 * @returns {string[]}
 */
function walk(dir, rel, fs) {
  /** @type {string[]} */
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...walk(dir, r, fs));
    else out.push(r);
  }
  return out;
}

/** @param {string} p @param {typeof import("node:fs")} fs */
const lstat = (p, fs) => {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
};

/**
 * Every `.claude/...` path (or glob) named in `text`, `\` read as `/`, trailing punctuation
 * stripped. A citation that is `.claude` itself or has an empty, `.` or `..` segment is dropped.
 * @param {string} text
 * @returns {string[]}
 */
function claudeRefs(text) {
  return (text.replace(/\\/g, "/").match(/\.claude\/[^\s"'`<>()[\]{}|,;]+/g) ?? [])
    .map((m) =>
      m
        .replace(/[.,:;)'"`/]+$/, "")
        .replace(/#.*$/, "")
        .replace(/(?::\d+){1,2}$/, "")
        .replace(/[.,:;)'"`/]+$/, ""),
    )
    .filter(
      (r) => r.startsWith(".claude/") && r.split("/").every((s) => s && s !== "." && s !== ".."),
    );
}

/**
 * Deletes in-scope files outside the keep set and writes `.claude/settings.json` as `{}`.
 * Keep set: `lensGlobs` and `contextGlobs` matches, `keepPaths` (the paths the candidate changes),
 * plus one hop: the `.claude/` paths or globs a kept lens file names (a named directory keeps
 * every file under it).
 * @param {{ dir: string, fs: typeof import("node:fs"), lensGlobs: string[], contextGlobs: string[],
 *   keepPaths?: string[] }} o
 * @returns {void}
 */
export function pruneToReviewSlice({ dir, fs, lensGlobs, contextGlobs, keepPaths = [] }) {
  const abs = (/** @type {string} */ p) => path.join(dir, p);
  const scope = [...walk(dir, ".claude", fs)];
  for (const f of ["CLAUDE.md", ".mcp.json"]) if (lstat(abs(f), fs)) scope.push(f);
  const forced = new Set(keepPaths.map((p) => p.replace(/\\/g, "/")));
  const keep = new Set(
    scope.filter((p) => forced.has(p) || matchesAny(p, lensGlobs) || matchesAny(p, contextGlobs)),
  );
  for (const lens of scope.filter((p) => matchesAny(p, lensGlobs))) {
    if (!lstat(abs(lens), fs)?.isFile()) continue; // never read through a symlink
    for (const ref of claudeRefs(fs.readFileSync(abs(lens), "utf8"))) {
      const re = /[*?]/.test(ref) ? globToRegExp(ref) : null;
      for (const p of scope) {
        if (re ? re.test(p) : p === ref || p.startsWith(`${ref}/`)) keep.add(p);
      }
    }
  }
  if (lstat(abs(".claude"), fs)?.isSymbolicLink()) {
    // Read the kept files through the link, drop the link, rebuild a real directory.
    const kept = [...keep]
      .filter((p) => p.startsWith(".claude/") && lstat(abs(p), fs)?.isFile())
      .map((p) => [p, fs.readFileSync(abs(p))]);
    fs.rmSync(abs(".claude"), { force: true });
    for (const [p, data] of kept) {
      fs.mkdirSync(path.dirname(abs(String(p))), { recursive: true });
      fs.writeFileSync(abs(String(p)), data);
    }
    for (const p of scope) if (p.startsWith(".claude/")) keep.add(p); // already handled
  }
  for (const p of scope) if (!keep.has(p)) fs.rmSync(abs(p), { force: true });
  fs.mkdirSync(abs(".claude"), { recursive: true });
  fs.rmSync(abs(".claude/settings.json"), { force: true });
  fs.writeFileSync(abs(".claude/settings.json"), "{}\n");
}

/**
 * @param {string} dir @param {typeof import("node:fs")} fs
 * @returns {boolean} true when a skill or command file survived the pruning
 */
export function hasSlashAssets(dir, fs) {
  return [".claude/skills", ".claude/commands"].some((d) => walk(dir, d, fs).length > 0);
}
