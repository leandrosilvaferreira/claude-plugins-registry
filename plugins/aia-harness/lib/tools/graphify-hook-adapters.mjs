/**
 * Plans the edits that wire `.claude/hooks/graphify-rebuild.mjs` into whichever
 * git-hook manager a project uses, so the graph rebuilds after commit,
 * checkout, merge and rewrite.
 *
 * API for the apply layer:
 *   const plan = planGraphifyRebuildHooks(root);   // read-only
 *   const report = applyGraphifyRebuildEdits(root, plan.edits);
 *
 * Detection order: lefthook -> Husky -> pre-commit framework -> simple-git-hooks
 * -> plain git hooks directory (`git rev-parse --git-path hooks`, which honours
 * core.hooksPath). overcommit / captainhook use the plain path plus a note.
 * Every invocation carries the marker below, so re-planning is a no-op.
 * Old `graphify hook install` blocks in git hooks dirs are migrated away.
 *
 * Invocations use a path relative to the repo root: git and every manager run
 * hooks from the work-tree root, and a relative path keeps committed configs
 * portable across machines and operating systems.
 *
 * Node builtins only (lib/ may not import npm packages).
 * @module tools/graphify-hook-adapters
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  REBUILD_HOOKS,
  REBUILD_MARKER,
  lefthookAdd,
  preCommitAdd,
  stripOldGraphifyBlocks,
} from "./graphify-hook-editors.mjs";
import { read, shellHookContent, shellLine } from "./graphify-hook-shell.mjs";
import { simpleGitHooksAdd } from "./graphify-hook-sgh.mjs";

export { REBUILD_HOOKS, REBUILD_MARKER, stripOldGraphifyBlocks };
const LEFTHOOK_FILES = ["lefthook.yml", ".lefthook.yml", "lefthook.yaml", ".lefthook.yaml"];
/**
 * @typedef {object} HookEdit
 * @property {string} absPath - file to write or delete
 * @property {string} relPath - path relative to the project root (posix separators)
 * @property {"create" | "update" | "delete"} kind
 * @property {string} [content] - full new file content (create/update)
 * @property {boolean} [executable] - chmod 755 after write (hook files)
 * @property {string} description - human-readable summary for the apply report
 */
/**
 * @typedef {object} RebuildPlan
 * @property {string} manager - lefthook | husky | pre-commit | simple-git-hooks | git-hooks | none
 * @property {HookEdit[]} edits - empty when already wired
 * @property {string[]} notes - follow-up actions or skipped cases for the user
 */

/**
 * @param {string} root
 * @param {string[]} args
 * @returns {string}
 */
function git(root, args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  return r.status === 0 ? (r.stdout ?? "").trim() : "";
}

/**
 * @param {string} root
 * @param {string} abs
 * @returns {string}
 */
function rel(root, abs) {
  return path.relative(root, abs).split(path.sep).join("/");
}

/**
 * Old-hook cleanup for one hooks directory. Returns edits (update or delete).
 * @param {string} root
 * @param {string} dir
 * @param {Set<string>} skipFiles - files another plan step already rewrites
 * @returns {HookEdit[]}
 */
function migrateOld(root, dir, skipFiles) {
  /** @type {HookEdit[]} */
  const edits = [];
  for (const h of REBUILD_HOOKS) {
    const file = path.join(dir, h);
    if (skipFiles.has(file)) continue;
    const cur = read(file);
    if (cur === null) continue;
    const s = stripOldGraphifyBlocks(cur);
    if (!s.removed) continue;
    edits.push(
      s.empty
        ? {
            absPath: file,
            relPath: rel(root, file),
            kind: "delete",
            description: `remove old graphify ${h} hook (replaced by graphify-rebuild)`,
          }
        : {
            absPath: file,
            relPath: rel(root, file),
            kind: "update",
            content: s.text,
            executable: true,
            description: `remove old graphify block from ${h}`,
          },
    );
  }
  return edits;
}

/**
 * Plans how to wire the graphify rebuild runner into the project's git hooks.
 * Read-only: touches no file. Owner decision: manager configs are edited
 * directly; the caller must list every edited file in its apply report.
 * @param {string} root - project root (work-tree top level)
 * @returns {RebuildPlan}
 */
export function planGraphifyRebuildHooks(root) {
  /** @type {HookEdit[]} */
  const edits = [];
  /** @type {string[]} */
  const notes = [];
  const exists = (/** @type {string} */ p) => fs.existsSync(path.join(root, p));

  const hooksPathCfg = git(root, ["config", "--get", "core.hooksPath"]).replace(/\\/g, "/");
  const gitPathHooks = git(root, ["rev-parse", "--git-path", "hooks"]);
  const common = git(root, ["rev-parse", "--git-common-dir"]);
  const defaultHooks = common ? path.join(path.resolve(root, common), "hooks") : "";
  const activeHooks = gitPathHooks ? path.resolve(root, gitPathHooks) : defaultHooks;
  const oldDirs = [...new Set([activeHooks, defaultHooks].filter(Boolean))];

  /** @param {string} file @param {(t: string) => string | null | { error: string }} fn @param {string} what */
  const editFile = (file, fn, what) => {
    const abs = path.join(root, file);
    const raw = read(abs) ?? "";
    // Editors work on LF text; the file's own line endings are restored on write.
    const crlf = raw.includes("\r\n");
    const text = crlf ? raw.replace(/\r\n/g, "\n") : raw;
    const out = fn(text);
    if (out === null) return;
    if (typeof out === "object") {
      notes.push(out.error);
      return;
    }
    if (out !== text) {
      const content = crlf ? out.replace(/\n/g, "\r\n") : out;
      edits.push({ absPath: abs, relPath: file, kind: "update", content, description: what });
    }
  };

  const lefthook = LEFTHOOK_FILES.find(exists);
  const husky = exists(".husky") || /^\.husky(\/|$)/.test(hooksPathCfg);
  const sghFile = exists(".simple-git-hooks.json") ? ".simple-git-hooks.json" : null;
  const sghModule = [".cjs", ".js", ".mjs"].map((x) => `.simple-git-hooks${x}`).find(exists);
  // Only a top-level "simple-git-hooks" object counts, not a devDependency.
  const sghPkg = (() => {
    try {
      const pkg = JSON.parse(read(path.join(root, "package.json")) ?? "null");
      const v = pkg?.["simple-git-hooks"];
      return !!v && typeof v === "object" && !Array.isArray(v);
    } catch {
      return false;
    }
  })();

  /** @type {string} */
  let manager = "none";
  /** @type {Set<string>} */
  const rewritten = new Set();

  if (lefthook) {
    manager = "lefthook";
    editFile(
      lefthook,
      (t) => {
        let cur = t;
        for (const h of REBUILD_HOOKS) {
          const r = lefthookAdd(cur, h);
          if (r === null) continue;
          if (typeof r === "object") {
            notes.push(r.error);
            continue;
          }
          cur = r;
        }
        return cur === t ? null : cur;
      },
      `wire graphify rebuild into ${lefthook}`,
    );
    notes.push("lefthook: run `lefthook install` once if hooks are not installed yet.");
  } else if (husky) {
    manager = "husky";
    for (const h of REBUILD_HOOKS) {
      const file = path.join(root, ".husky", h);
      const r = shellHookContent(file, h, true);
      if (r.note) notes.push(r.note);
      if (r.content !== null) {
        rewritten.add(file);
        edits.push({
          absPath: file,
          relPath: rel(root, file),
          kind: r.kind,
          content: r.content,
          executable: true,
          description: `wire graphify rebuild into .husky/${h}`,
        });
      }
    }
  } else if (exists(".pre-commit-config.yaml")) {
    manager = "pre-commit";
    editFile(
      ".pre-commit-config.yaml",
      preCommitAdd,
      "wire graphify rebuild into .pre-commit-config.yaml",
    );
    notes.push(
      "pre-commit: run `pre-commit install` to install the post-commit, post-checkout, post-merge and post-rewrite hook types.",
    );
  } else if (sghFile || sghPkg || sghModule) {
    manager = "simple-git-hooks";
    if (sghFile || sghPkg) {
      const f = sghFile ?? "package.json";
      editFile(f, (t) => simpleGitHooksAdd(t, !sghFile), `wire graphify rebuild into ${f}`);
      notes.push("simple-git-hooks: run `npx simple-git-hooks` to reinstall the hooks.");
    } else {
      notes.push(
        `simple-git-hooks: ${sghModule} is a JS module; add \`${shellLine("post-commit")}\` (and post-checkout, post-merge, post-rewrite) to its hooks manually.`,
      );
    }
  } else {
    manager = exists(".git") || common ? "git-hooks" : "none";
    if (manager === "none") {
      notes.push("Not a git repository: graphify rebuild hooks not wired.");
    } else if (!activeHooks) {
      notes.push("Could not resolve the git hooks directory: graphify rebuild hooks not wired.");
    } else if (hooksPathCfg && path.relative(root, activeHooks).startsWith("..")) {
      notes.push(
        `core.hooksPath points outside the project (${hooksPathCfg}): add \`${shellLine("post-commit")}\` to its hooks manually.`,
      );
    } else {
      if (exists(".overcommit.yml"))
        notes.push(
          "overcommit detected: `overcommit --install` regenerates .git/hooks; wire graphify-rebuild.mjs into .overcommit.yml if the hooks disappear.",
        );
      if (exists("captainhook.json"))
        notes.push(
          "captainhook detected: `captainhook install` regenerates .git/hooks; wire graphify-rebuild.mjs into captainhook.json if the hooks disappear.",
        );
      for (const h of REBUILD_HOOKS) {
        const file = path.join(activeHooks, h);
        const r = shellHookContent(file, h, true);
        if (r.note) notes.push(r.note);
        if (r.content !== null) {
          rewritten.add(file);
          edits.push({
            absPath: file,
            relPath: rel(root, file),
            kind: r.kind,
            content: r.content,
            executable: true,
            description: `wire graphify rebuild into ${rel(root, file)}`,
          });
        }
      }
    }
  }

  // Old `graphify hook install` blocks: remove wherever git may still read them.
  // Only dirs inside the project are edited; others get a note.
  for (const dir of oldDirs) {
    const r = path.relative(root, dir);
    if (r.startsWith("..") || path.isAbsolute(r)) {
      const dirty = REBUILD_HOOKS.filter((h) => {
        const t = read(path.join(dir, h));
        return t !== null && stripOldGraphifyBlocks(t).removed && !rewritten.has(path.join(dir, h));
      });
      if (dirty.length)
        notes.push(
          `old graphify hook block in ${dir} (${dirty.join(", ")}) is outside the project: remove it manually.`,
        );
      continue;
    }
    edits.push(...migrateOld(root, dir, rewritten));
  }
  // Never two edits for one path: the first (the wiring edit) wins.
  const seen = new Set();
  const unique = edits.filter((e) => !seen.has(e.absPath) && seen.add(e.absPath));
  return { manager, edits: unique, notes };
}

/**
 * Applies planned edits. Returns the changed files for the apply report.
 * @param {string} root
 * @param {HookEdit[]} edits
 * @returns {{ written: string[], deleted: string[], errors: { path: string, error: string }[] }}
 */
export function applyGraphifyRebuildEdits(root, edits) {
  /** @type {string[]} */
  const written = [];
  /** @type {string[]} */
  const deleted = [];
  /** @type {{ path: string, error: string }[]} */
  const errors = [];
  for (const e of edits) {
    try {
      if (e.kind === "delete") {
        fs.rmSync(e.absPath, { force: true });
        deleted.push(e.relPath || rel(root, e.absPath));
        continue;
      }
      fs.mkdirSync(path.dirname(e.absPath), { recursive: true });
      fs.writeFileSync(e.absPath, e.content ?? "");
      if (e.executable && process.platform !== "win32") fs.chmodSync(e.absPath, 0o755);
      written.push(e.relPath);
    } catch (err) {
      errors.push({ path: e.relPath, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { written, deleted, errors };
}
