/**
 * Candidate of `lens-run`: reads the base harness and the candidate harness (tree or ref) without
 * touching the working tree, the index or the user's branch, and computes the added text and the lens lines.
 *
 * @module evolve/replay-candidate
 */
import { globToRegExp } from "../util/glob.mjs";
import { fail, usage } from "./case-store.mjs";
import { flagStr } from "./pr-io.mjs";
import { isHarnessPath } from "./workspace-io.mjs";
/**
 * @typedef {ReturnType<typeof import("./pr-io.mjs").gitOf>} GitIO
 * @typedef {{ error: import("./case-store.mjs").LensResult }} Refusal
 */
/**
 * Candidate: `worktree` (harness files of the tree against the base) or a ref. Read-only.
 * @param {GitIO} git @param {Record<string, string | boolean>} flags
 * @returns {Refusal | { spec: string, baseSha: string, candSha: string | null,
 *   parent: Record<string, string>, next: Record<string, string | null>, warnings: string[] }}
 */
export function loadCandidate(git, flags) {
  const spec = flagStr(flags, "candidate") ?? "worktree";
  const tree = spec === "worktree";
  const refused = (/** @type {string} */ d) => ({ error: fail("candidate-refused", d) });
  let baseRef = flagStr(flags, "base");
  if ([spec, baseRef].some((r) => r?.startsWith("-"))) {
    return { error: usage("--candidate and --base must be refs, not options") };
  }
  const resolve = (/** @type {string} */ r) => git.revParse(`${r}^{commit}`);
  const candSha = tree ? null : resolve(spec);
  if (!tree && !candSha) return refused(`candidate ref not found: ${spec}`);
  baseRef ??= candSha ? (git.mergeBase("HEAD", candSha) ?? undefined) : "HEAD";
  if (!baseRef) return refused("no merge-base between HEAD and the candidate ref");
  const baseSha = resolve(baseRef);
  if (!baseSha) return refused(`base ref not found: ${baseRef}`);
  const entries = git.harnessEntries(baseSha);
  const parent = Object.fromEntries(entries.map((e) => [e.path, git.readBlob(e.blob)]));
  /** @type {string[]} */
  const warnings = [];
  if (!candSha) {
    return { spec, baseSha, candSha, parent, next: git.worktreeHarnessChanges(baseSha), warnings };
  }
  const blobs = (/** @type {string} */ ref, /** @type {boolean} */ harness) =>
    new Map(
      git
        .listTree(ref)
        .filter((e) => e.type === "blob" && isHarnessPath(e.path) === harness)
        .map((e) => [e.path, e.sha]),
    );
  /** @param {boolean} harness @returns {string[]} paths whose blob differs between base and candidate */
  const differing = (harness) => {
    const a = blobs(baseSha, harness);
    const b = blobs(candSha, harness);
    return [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p));
  };
  /** @type {Record<string, string | null>} */
  const next = {};
  const cand = blobs(candSha, true);
  for (const p of differing(true)) {
    const blob = cand.get(p);
    next[p] = blob === undefined ? null : git.readBlob(blob);
  }
  const ignored = differing(false);
  if (ignored.length) {
    warnings.push(`non-harness-changes-ignored: ${ignored.slice(0, 10).join(", ")}`);
  }
  return { spec, baseSha, candSha, parent, next, warnings };
}
/**
 * Lines of the lens files in a set of files.
 * @param {Record<string, string | null>} files @param {string[]} globs
 */
export function lensLines(files, globs) {
  const res = globs.map((g) => globToRegExp(g));
  let n = 0;
  for (const [p, text] of Object.entries(files)) {
    if (text === null || !res.some((re) => re.test(p))) continue;
    n += text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  }
  return n;
}
/**
 * Text the candidate adds: new lines per file.
 * shortcut: compares by line set, not by diff; a repeated line from another place does not count.
 * @param {Record<string, string>} parent @param {Record<string, string | null>} next
 */
export function addedText(parent, next) {
  return Object.entries(next)
    .flatMap(([p, text]) => {
      if (text === null) return [];
      const old = new Set((parent[p] ?? "").split("\n"));
      return text.split("\n").filter((l) => !old.has(l));
    })
    .join("\n");
}
