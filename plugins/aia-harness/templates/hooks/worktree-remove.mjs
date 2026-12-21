#!/usr/bin/env node
/**
 * WorktreeRemove hook. Fires on worktree cleanup (session exit without
 * changes, explicit ExitWorktree "remove", etc).
 *
 * stdin (WorktreeRemoveHookInput, per the installed @anthropic-ai/claude-agent-sdk
 * sdk.d.ts): {hook_event_name:"WorktreeRemove", worktree_path: string, cwd, ...}.
 * NOTE the field is `worktree_path` (snake_case), not `path`.
 *
 * Safety: removes nothing unless the path is a registered linked worktree.
 *
 * Order: stop a running graphify build inside the worktree (it would lock the
 * directory and keep writing), then rename the worktree into
 * `<main checkout>/.claude/tmp/worktree-trash/` (instant, same filesystem) and delete it
 * from a detached node process. If the rename fails, fall back to the slow
 * `git worktree remove --force` + rmSync path.
 *
 * Deliberately does not delete the branch — only the worktree checkout.
 * Deleting a branch is a destructive, out-of-scope action (it may hold real
 * commits); that decision is left to the user/agent.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseHookEvent, readStdinRaw } from "./hook-io.mjs";

const TRASH_MAX_AGE_MS = 60 * 60 * 1000;

const event = parseHookEvent(readStdinRaw());
if (event === null) process.exit(0);

const wtPath = typeof event.worktree_path === "string" ? event.worktree_path : "";
const cwdArg = typeof event.cwd === "string" && event.cwd ? event.cwd : "";
if (!wtPath) process.exit(0);

/**
 * Runs git and returns trimmed stdout, or "" on any failure.
 * @param {string[]} args
 * @param {string} dir
 */
function gitOut(args, dir) {
  try {
    return execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return "";
  }
}

/**
 * realpathSync.native on both operands of every comparison: Windows returns
 * 8.3 short names from the JS realpath, git records long names.
 * @param {string} p
 */
function real(p) {
  return fs.realpathSync.native(path.normalize(p));
}

/** @param {string} p @param {string} dir */
function isInside(p, dir) {
  const rel = path.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Main checkout derived from the worktree itself: the parent of the shared
 * git dir. Falls back to CLAUDE_PROJECT_DIR, then event.cwd.
 * @returns {string}
 */
function resolveRoot() {
  const common = gitOut(["rev-parse", "--path-format=absolute", "--git-common-dir"], wtPath);
  if (common && path.basename(common) === ".git") return path.dirname(path.normalize(common));
  return process.env.CLAUDE_PROJECT_DIR || cwdArg || process.cwd();
}

/**
 * Safety gate: true only when wtPath is a linked worktree registered in
 * `git worktree list --porcelain` (never the first entry, the main checkout).
 * Any doubt answers false.
 * @param {string} root
 */
function isRemovableWorktree(root) {
  try {
    const target = real(wtPath);
    const entries = gitOut(["worktree", "list", "--porcelain"], root)
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice("worktree ".length).trim());
    if (entries.length < 2) return false;
    const main = real(entries[0]);
    if (target === main || isInside(root, target)) return false;
    return entries.slice(1).some((e) => {
      try {
        return real(e) === target;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * Deletes `target` from a detached node process, so the hook returns at once.
 * The path travels through argv, never through the code string.
 * @param {string} target
 */
function rmDetached(target) {
  try {
    const child = spawn(
      process.execPath,
      // "--" keeps a target starting with "-" from being read as a node option
      ["-e", "require('fs').rmSync(process.argv[1],{recursive:true,force:true})", "--", target],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.on("error", () => {});
    child.unref();
  } catch {
    /* best-effort */
  }
}

/** @param {string} trashDir */
function purgeOldTrash(trashDir) {
  try {
    for (const name of fs.readdirSync(trashDir)) {
      const entry = path.join(trashDir, name);
      try {
        if (Date.now() - fs.statSync(entry).mtimeMs > TRASH_MAX_AGE_MS) rmDetached(entry);
      } catch {
        /* entry vanished */
      }
    }
  } catch {
    /* no trash dir yet */
  }
}

const root = resolveRoot();
if (!fs.existsSync(wtPath)) {
  // already gone: only let git drop a stale entry
  gitOut(["worktree", "prune"], root);
  process.exit(0);
}
if (!isRemovableWorktree(root)) process.exit(0);

// graphify-spawn.mjs ships beside this hook only where graphify is installed.
const spawnLib = path.join(path.dirname(fileURLToPath(import.meta.url)), "graphify-spawn.mjs");
if (fs.existsSync(spawnLib)) {
  try {
    const lib = await import(pathToFileURL(spawnLib).href);
    await lib.stopBuild(wtPath);
  } catch {
    /* never block removal on graphify plumbing */
  }
}

const trashDir = path.join(root, ".claude", "tmp", "worktree-trash");
const trashed = path.join(trashDir, `${path.basename(wtPath)}-${Date.now()}`);
let renamed = false;
try {
  if (fs.existsSync(wtPath)) {
    fs.mkdirSync(trashDir, { recursive: true });
    fs.renameSync(wtPath, trashed);
    renamed = true;
  }
} catch {
  /* falls back to the slow path below */
}

if (renamed) {
  rmDetached(trashed);
  purgeOldTrash(trashDir);
} else {
  try {
    execFileSync("git", ["worktree", "remove", "--force", wtPath], {
      cwd: root,
      stdio: "ignore",
      windowsHide: true,
    });
  } catch {
    /* falls through to the rm below regardless */
  }
  try {
    fs.rmSync(wtPath, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}
try {
  execFileSync("git", ["worktree", "prune"], { cwd: root, stdio: "ignore", windowsHide: true });
} catch {
  /* best-effort */
}
process.exit(0);
