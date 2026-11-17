/**
 * Git edge for the evolve engine. Everything goes through plumbing and a temporary index
 * (`GIT_INDEX_FILE`), so the user's working tree, index and current branch never change (FR-29).
 * `root` must be the repository top level. IO only: `run` and `fs` are injected.
 *
 * @module evolve/git-io
 */
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isHarnessPath } from "./harness-paths.mjs";

const SHA40 = /^[0-9a-f]{40}$/i;
const PULL_HEAD = /^pull\/\d+\/head$/;
const FETCH_TIMEOUT_MS = 120_000;
const ZERO_SHA = "0".repeat(40);
const INHERITED_GIT_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
];
const FALLBACK_IDENTITY = { name: "aia-harness", email: "aia-harness@localhost" };

/**
 * `env` without the repository-selecting git variables (set when the engine runs inside a git hook).
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string | undefined>}
 */
export function cleanGitEnv(env) {
  /** @type {Record<string, string | undefined>} */
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!INHERITED_GIT_VARS.includes(k.toUpperCase())) out[k] = v;
  }
  return out;
}

/**
 * @typedef {(argv: string[], o?: { cwd?: string, env?: Record<string, string | undefined>, input?: string, timeoutMs?: number }) => { code: number, stdout: string, stderr: string }} RunFn
 */

/**
 * @param {{ root: string, run: RunFn, env?: Record<string, string | undefined>, fs?: typeof nodeFs }} deps
 */
export function createGitIO({ root, run, env = process.env, fs = nodeFs }) {
  const baseEnv = cleanGitEnv(env);
  /** @param {string[]} args @param {{ env?: Record<string, string>, input?: string, cwd?: string, timeoutMs?: number }} [o] */
  const git = (args, o = {}) =>
    run(["git", ...args], {
      cwd: o.cwd ?? root,
      env: { ...baseEnv, ...o.env },
      input: o.input,
      timeoutMs: o.timeoutMs,
    });
  /** @param {string[]} args @param {{ env?: Record<string, string>, input?: string, cwd?: string }} [o] */
  const out = (args, o) => {
    const r = git(args, o);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
    return r.stdout;
  };
  /** @param {string[]} args */
  const outOrNull = (args) => {
    const r = git(args);
    return r.code === 0 ? r.stdout.trim() : null;
  };

  /**
   * @template T
   * @param {(indexEnv: Record<string, string>) => T} fn
   * @returns {T}
   */
  function withTempIndex(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aia-idx-"));
    try {
      return fn({ GIT_INDEX_FILE: path.join(dir, "idx") });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  }

  /** @returns {{ name: string, email: string }} */
  function identity() {
    return {
      name: outOrNull(["config", "user.name"]) || FALLBACK_IDENTITY.name,
      email: outOrNull(["config", "user.email"]) || FALLBACK_IDENTITY.email,
    };
  }

  const io = {
    isRepo() {
      const r = git(["rev-parse", "--is-inside-work-tree"]);
      return r.code === 0 && r.stdout.trim() === "true";
    },
    topLevel: () => outOrNull(["rev-parse", "--show-toplevel"]),
    /** @param {string} ref */
    revParse: (ref) => outOrNull(["rev-parse", "--verify", "--quiet", "--end-of-options", ref]),

    /** @param {string} ref @param {string} file @returns {string | null} blob id */
    blobAt: (ref, file) =>
      outOrNull([
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${ref}:${file.replace(/\\/g, "/")}`,
      ]),
    /** @param {string} sha */
    readBlob: (sha) => out(["cat-file", "--end-of-options", "blob", sha]),

    /** @param {string} sha @returns {boolean} true when the commit object is in the local database */
    hasCommit: (sha) => git(["cat-file", "-e", "--end-of-options", `${sha}^{commit}`]).code === 0,

    /**
     * Fetches one object by full sha or `pull/<n>/head`. Only adds objects: no tags, no `FETCH_HEAD`,
     * so the tree, the index and the current branch do not change. The caller judges success by `hasCommit`.
     * @param {string} spec
     * @returns {{ ok: boolean, stderr: string }}
     */
    fetch(spec) {
      if (!SHA40.test(spec) && !PULL_HEAD.test(spec))
        return { ok: false, stderr: `invalid fetch spec: ${spec}` };
      // A credential prompt would wait forever: never prompt, and bound the wait.
      const r = git(["fetch", "--no-tags", "--no-write-fetch-head", "origin", spec], {
        env: { GIT_TERMINAL_PROMPT: "0" },
        timeoutMs: FETCH_TIMEOUT_MS,
      });
      return { ok: r.code === 0, stderr: r.stderr.trim() };
    },

    /** @param {string} a @param {string} b @returns {string | null} */
    mergeBase: (a, b) => outOrNull(["merge-base", "--end-of-options", a, b]),

    /**
     * Binary-safe diff from `base` to `head`. Fixed prefixes keep `diff.noprefix` from breaking `filterPatch`.
     * shortcut: stdout is read as UTF-8; a text file in another encoding is mangled, upgrade only if one shows up.
     * @param {string} base @param {string} head @returns {string}
     */
    diffBinary: (base, head) =>
      out([
        "diff",
        "--binary",
        "--no-color",
        "--no-ext-diff",
        "--no-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--end-of-options",
        base,
        head,
      ]),

    /**
     * Applies `patchText` over `base` in a temporary index; the user's index and tree stay untouched.
     * @param {string} base @param {string} patchText
     * @returns {{ tree: string } | { error: string }}
     */
    applyToTree(base, patchText) {
      return withTempIndex((e) => {
        const steps = [
          { args: ["read-tree", "--end-of-options", base], input: undefined },
          { args: ["apply", "--cached", "--binary", "-"], input: patchText },
        ];
        for (const s of steps) {
          const r = git(s.args, { env: e, input: s.input });
          if (r.code !== 0) return { error: r.stderr.trim() || `git ${s.args[0]} failed` };
        }
        const w = git(["write-tree"], { env: e });
        return w.code === 0 ? { tree: w.stdout.trim() } : { error: w.stderr.trim() };
      });
    },

    /** @param {string} ref @returns {{ path: string, blob: string }[]} harness files of `ref` */
    harnessEntries: (ref) =>
      io
        .listTree(ref)
        .filter((e) => e.type === "blob" && isHarnessPath(e.path))
        .map((e) => ({ path: e.path, blob: e.sha })),

    /**
     * Harness files that differ from `base` in the working tree: edited, deleted (`null`) and
     * untracked-not-ignored. Read only.
     * @param {string} [base]
     * @returns {Record<string, string | null>}
     */
    worktreeHarnessChanges(base = "HEAD") {
      const split = (/** @type {string} */ s) => s.split("\0").filter(Boolean);
      const paths = [
        ...split(out(["diff", "--name-only", "-z", "--no-renames", "--end-of-options", base])),
        ...split(out(["ls-files", "-z", "--others", "--exclude-standard"])),
      ];
      /** @type {Record<string, string | null>} */
      const changes = {};
      for (const p of paths) {
        if (!isHarnessPath(p) || p in changes) continue;
        try {
          // Raw bytes decoded like a base blob (`cat-file` stdout). CRLF becomes LF only when the base
          // blob is LF (a `core.autocrlf` checkout); a CRLF blob compares raw, so no file differs by endings alone.
          const text = fs.readFileSync(path.join(root, p)).toString("utf8");
          const blob = io.blobAt(base, p);
          const crlfBase = blob !== null && io.readBlob(blob).includes("\r\n");
          changes[p] = crlfBase ? text : text.replace(/\r\n/g, "\n");
        } catch {
          changes[p] = null;
        }
      }
      return changes;
    },

    /** @param {string} ref @returns {{ mode: string, type: string, sha: string, path: string }[]} */
    listTree(ref) {
      return out(["ls-tree", "-r", "-z", "--full-tree", "--end-of-options", ref])
        .split("\0")
        .filter(Boolean)
        .map((rec) => {
          const tab = rec.indexOf("\t");
          const [mode, type, sha] = rec.slice(0, tab).split(" ");
          return { mode, type, sha, path: rec.slice(tab + 1) };
        });
    },

    /**
     * Writes the files of `ref` (all, or those `paths` accepts) under `prefix`, minus `removePaths`.
     * @param {{ ref: string, prefix: string, paths?: (p: string) => boolean, removePaths?: string[] }} o
     */
    exportPaths({ ref, prefix, paths, removePaths = [] }) {
      const pre = `${prefix.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
      withTempIndex((e) => {
        out(["read-tree", "--end-of-options", ref], { env: e });
        if (removePaths.length) {
          out(
            [
              "--literal-pathspecs",
              "rm",
              "--cached",
              "-f", // without it a base blob that differs from the tree and from HEAD fails the rm
              "-r",
              "-q",
              "--ignore-unmatch",
              "--",
              ...removePaths,
            ],
            { env: e },
          );
        }
        if (!paths) {
          out(["checkout-index", "-a", "-f", `--prefix=${pre}`], { env: e });
          return;
        }
        const list = out(["ls-files", "-z"], { env: e }).split("\0").filter(Boolean).filter(paths);
        if (list.length) {
          out(["checkout-index", "-f", "-z", "--stdin", `--prefix=${pre}`], {
            env: e,
            input: `${list.join("\0")}\0`,
          });
        }
      });
    },

    /**
     * Child commit of `parent` with `changes` applied (`null` removes the path). No checkout.
     * shortcut: new and changed files get mode 100644; editable surfaces are markdown/json, never executables.
     * @param {{ parent: string | null, changes: Record<string, string | null>, message: string }} o
     * @returns {string} commit sha
     */
    commitTree({ parent, changes, message }) {
      return withTempIndex((e) => {
        if (parent) out(["read-tree", "--end-of-options", parent], { env: e });
        const lines = Object.entries(changes).map(([p, content]) => {
          if (content === null) return `0 ${ZERO_SHA}\t${p}\0`;
          const sha = out(["hash-object", "-w", "--stdin"], { input: content }).trim();
          return `100644 ${sha}\t${p}\0`;
        });
        if (lines.length)
          out(["update-index", "-z", "--index-info"], { env: e, input: lines.join("") });
        const tree = out(["write-tree"], { env: e }).trim();
        const who = identity();
        const args = [
          "commit-tree",
          tree,
          ...(parent ? ["-p", parent] : []),
          "--no-gpg-sign",
          "-m",
          message,
        ];
        return out(args, {
          env: {
            GIT_AUTHOR_NAME: who.name,
            GIT_AUTHOR_EMAIL: who.email,
            GIT_COMMITTER_NAME: who.name,
            GIT_COMMITTER_EMAIL: who.email,
          },
        }).trim();
      });
    },

    userName: () => outOrNull(["config", "user.name"]) || "unknown",

    /**
     * Adds `line` to `info/exclude` of the common dir (one place for every linked worktree).
     * @param {string} [line]
     * @returns {boolean} true when the line was added
     */
    ensureExclude(line = "/.claude/evals/runs/") {
      const file = path.resolve(root, out(["rev-parse", "--git-path", "info/exclude"]).trim());
      let existing = "";
      try {
        existing = fs.readFileSync(file, "utf8");
      } catch {
        // missing file: created below
      }
      if (existing.split(/\r?\n/).some((l) => l.trim() === line)) return false;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${existing && !existing.endsWith("\n") ? "\n" : ""}${line}\n`);
      return true;
    },
  };
  return io;
}
