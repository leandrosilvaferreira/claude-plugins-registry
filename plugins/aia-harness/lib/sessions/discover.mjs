// Transcript discovery: finds the Claude Code project directories that belong to a root and
// lists their transcript files with scope. Reads the disk; every environment input is injected.
import fs from "node:fs";
import path from "node:path";
import { readLines } from "./jsonl-stream.mjs";
import { IGNORED_TYPES, sniffType } from "./records.mjs";
import { isSameOrUnder, projectSlug } from "./slug.mjs";

const CWD_PROBE_LINES = 200;

/**
 * @typedef {{ path: string, sessionId: string, scope: "main"|"sub", agentType: string | null,
 *   size: number, mtimeMs: number, dir: string }} TranscriptFile
 */

/**
 * `<config>/projects`: `CLAUDE_CONFIG_DIR` when set and non-empty, else `<home>/.claude`.
 * @param {Record<string, string | undefined>} env
 * @param {string} homedir
 * @returns {string}
 */
export function configDir(env, homedir) {
  const base = env.CLAUDE_CONFIG_DIR || path.join(homedir, ".claude");
  return path.join(base, "projects");
}

/** @param {string} p */
function realOrSelf(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/**
 * Mtime of a file, or null when it vanished or cannot be statted. @param {string} p
 * @returns {number | null}
 */
function mtimeOf(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * First `cwd` found in the transcripts of a project directory, newest first. Only parsed lines of
 * a non-ignored type count against the probe window, so a file that opens with snapshot records
 * is still read. A file that is empty, holds only ignored records or cannot be read yields to the
 * next one.
 * @param {string} dir
 */
async function probeCwd(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".jsonl"))
    .map((n) => ({ p: path.join(dir, n), m: mtimeOf(path.join(dir, n)) }))
    .filter((f) => f.m !== null)
    .sort((a, b) => /** @type {number} */ (b.m) - /** @type {number} */ (a.m));
  for (const f of files) {
    let counted = 0;
    try {
      for await (const line of readLines(f.p)) {
        const t = sniffType(line);
        if (t && IGNORED_TYPES.has(t)) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue; // a malformed line is the scanner's concern, not discovery's
        }
        if (++counted > CWD_PROBE_LINES) break;
        const cwd = record?.cwd;
        if (typeof cwd === "string" && cwd) return cwd;
      }
    } catch {
      continue; // unreadable file: the scanner counts it, discovery tries the next one
    }
    if (counted > 0) return null;
  }
  return null;
}

/**
 * Transcript files of one project directory: `<id>.jsonl` (main) and
 * `<id>/subagents/*.jsonl` (sub, parent session id, `agentType` from the sibling `.meta.json`).
 * @param {string} dir
 * @param {number} readStart files modified before this epoch ms are skipped without being opened
 * @param {{ unreadable: number }} stats a file that vanishes or cannot be statted adds to `unreadable`
 * @returns {TranscriptFile[]}
 */
function listFiles(dir, readStart, stats) {
  /** @type {TranscriptFile[]} */
  const out = [];
  /** @param {string} p @param {string} sessionId @param {"main"|"sub"} scope @param {string | null} agentType */
  const add = (p, sessionId, scope, agentType) => {
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      stats.unreadable++;
      return;
    }
    if (st.mtimeMs >= readStart)
      out.push({ path: p, sessionId, scope, agentType, size: st.size, mtimeMs: st.mtimeMs, dir });
  };
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith(".jsonl")) {
      add(path.join(dir, e.name), e.name.slice(0, -".jsonl".length), "main", null);
    } else if (e.isDirectory()) {
      const subDir = path.join(dir, e.name, "subagents");
      if (!fs.existsSync(subDir)) continue;
      for (const n of fs.readdirSync(subDir).filter((f) => f.endsWith(".jsonl"))) {
        add(
          path.join(subDir, n),
          e.name,
          "sub",
          readAgentType(path.join(subDir, `${n.slice(0, -".jsonl".length)}.meta.json`)),
        );
      }
    }
  }
  return out;
}

/** @param {string} metaPath @returns {string | null} */
function readAgentType(metaPath) {
  try {
    const t = JSON.parse(fs.readFileSync(metaPath, "utf8")).agentType;
    return typeof t === "string" ? t : null;
  } catch {
    return null;
  }
}

/**
 * Finds the transcripts of `root`: the directory named by its slug, its `<slug>-*` siblings
 * (Claude Code worktrees), each confirmed by the `cwd` recorded inside. With no candidate by
 * name, every directory is checked by `cwd` and `slugFallback` is true.
 * A candidate with no `cwd` in its probe window is kept only when its name equals the slug.
 * @param {string} root
 * @param {{ env: Record<string, string | undefined>, homedir: string, platform: string, readStart?: number | Date }} o
 * @returns {Promise<{ files: TranscriptFile[], dirs: string[], slugFallback: boolean, unreadableFiles: number }>}
 */
export async function discoverTranscripts(root, { env, homedir, platform, readStart = 0 }) {
  const base = configDir(env, homedir);
  if (!fs.existsSync(base)) return { files: [], dirs: [], slugFallback: false, unreadableFiles: 0 };
  const realRoot = realOrSelf(root);
  const slugs = [...new Set([root, realRoot].map(projectSlug))];
  const names = fs
    .readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  // Windows paths are case-insensitive, so the slug match is too.
  const fold = (/** @type {string} */ v) => (platform === "win32" ? v.toLowerCase() : v);
  const byName = names.filter((n) =>
    slugs.some((s) => fold(n) === fold(s) || fold(n).startsWith(`${fold(s)}-`)),
  );
  const slugFallback = byName.length === 0;

  /** @type {string[]} */
  const dirs = [];
  for (const name of slugFallback ? names : byName) {
    const dir = path.join(base, name);
    const cwd = await probeCwd(dir);
    const ok =
      cwd === null
        ? !slugFallback && slugs.some((s) => fold(s) === fold(name))
        : isSameOrUnder(cwd, root, platform) || isSameOrUnder(cwd, realRoot, platform);
    if (ok) dirs.push(dir);
  }
  const start = Number(readStart);
  const stats = { unreadable: 0 };
  const files = dirs
    .flatMap((d) => listFiles(d, start, stats))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files, dirs, slugFallback, unreadableFiles: stats.unreadable };
}
