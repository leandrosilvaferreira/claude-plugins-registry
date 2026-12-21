// `$`-taking read helpers of the status band: worktree, project marker and surface check.
// They live apart from register.mjs only to keep it small; `$` is always a parameter.
import { isHomeDir } from "./lib/home-guard.mjs";
import { isBandEnabled } from "./lib/marker.mjs";
import { resolveWorktree } from "./lib/worktree.mjs";

/**
 * Worktree of a directory. `resolveWorktree` is synchronous, so the `.git` candidates it
 * asks about are collected first, checked through `$.fs`, then asked again with the answers.
 * @param {any} $ @param {string} cwd
 */
export async function worktreeOf($, cwd) {
  /** @type {string[]} */
  const asked = [];
  resolveWorktree(cwd, (p) => (asked.push(p), false));
  const found = new Set();
  for (const p of asked) if (await $.fs.exists(p).catch(() => false)) found.add(p);
  return resolveWorktree(cwd, (p) => found.has(p));
}

/**
 * True when `root` is the user's home directory, read from the four env values that name it.
 * @param {any} $ @param {string} root
 */
export async function isHome($, root) {
  return isHomeDir(root, {
    home: await $.env.get("HOME").catch(() => undefined),
    userProfile: await $.env.get("USERPROFILE").catch(() => undefined),
    homeDrive: await $.env.get("HOMEDRIVE").catch(() => undefined),
    homePath: await $.env.get("HOMEPATH").catch(() => undefined),
  });
}

/** Registers `/aia-bar`; a failure is swallowed, the command is a convenience. @param {any} $ */
export async function registerBarCommand($) {
  try {
    await $.command.register({
      name: "aia-bar",
      description: "Show or hide the aia-harness status band",
      argumentHint: "[on|off]",
    });
  } catch {
    // Registering the command is a convenience.
  }
}

// shortcut: module-level state assumes ONE module instance per Claude Code process; if that
// stops holding, key it by `$.session.id()`.
/** @type {Map<string, { mtime: string, enabled: boolean, pmFiles: string[] }>} */
const markers = new Map();

/**
 * True while any surface draws. The SDK (VS Code extension) starts with none and gets one later;
 * a headless -p run never has one. Never rejects.
 * @param {any} $
 */
export async function drawing($) {
  try {
    return (await $.session.surfaces()).length > 0;
  } catch {
    return false;
  }
}

/**
 * Marker result per project root, valid while its settings files keep their mtimes.
 * @param {any} $ @param {string} root
 * @param {string} [mainRoot] Main checkout of a linked worktree. Its settings.local.json is
 *   gitignored, so the worktree has no copy; it is read between the worktree's two files.
 */
export async function marker($, root, mainRoot) {
  const files = [
    `${root}/.claude/settings.json`,
    ...(mainRoot ? [`${mainRoot}/.claude/settings.local.json`] : []),
    `${root}/.claude/settings.local.json`,
  ];
  const mtimeOf = (/** @type {string} */ f) =>
    $.fs.stat(f).then(
      (/** @type {any} */ st) => st.mtimeMs,
      () => -1,
    );
  const mtime = (await Promise.all(files.map(mtimeOf))).join(":");
  const hit = markers.get(root);
  if (hit && hit.mtime === mtime) return hit;
  const enabled = isBandEnabled(
    ...(await Promise.all(files.map((f) => $.fs.read(f).catch(() => undefined)))),
  );
  const entries = enabled ? await $.fs.list(`${root}/.claude/commands/pm`).catch(() => []) : [];
  const value = {
    mtime,
    enabled,
    pmFiles: entries
      .filter((/** @type {any} */ f) => f.kind === "file")
      .map((/** @type {any} */ f) => f.name),
  };
  markers.set(root, value);
  return value;
}
