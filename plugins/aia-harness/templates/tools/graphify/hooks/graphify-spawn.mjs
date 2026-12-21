/**
 * Shared helpers for the graphify hooks: child environment, build lock,
 * failure stamp and the detached build runner spawn. Used by
 * graphify-orient.mjs, graphify-session-ctx.mjs, graphify-build-runner.mjs
 * and graphify-rebuild.mjs.
 *
 * Fire-and-forget: detached + unref so the calling hook never waits, errors
 * are swallowed so a plumbing failure can never break a hook.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claimBuildLock } from "./graphify-lock.mjs";

// The lock lives in graphify-lock.mjs; re-exported so callers keep one import.
export {
  claimBuildLock,
  LOCK_TTL_MS,
  readLockPid,
  releaseBuildLock,
  stopBuild,
  writeLockOwner,
} from "./graphify-lock.mjs";

/** After a failed build, hooks skip new builds for this long. */
export const FAIL_TTL_MS = 15 * 60 * 1000;
/** After this many failures on the same HEAD, hooks stop retrying until HEAD changes. */
export const FAIL_GIVE_UP = 3;
/** The dirty check in isGraphStale runs at most once per this long. */
const SYNC_CHECK_TTL_MS = 60 * 1000;

// Local copy: templates cannot import lib/. Code files only; unsupported ones (.sql etc.) left out.
const CODE_EXTENSIONS = new Set(
  (
    ".js .mjs .cjs .jsx .ts .tsx .py .go .rs .java .kt .rb .php .cs .swift .c .h .cpp .hpp " +
    ".scala .lua .dart .vue .svelte"
  ).split(" "),
);

/**
 * Environment for any graphify child: deterministic hashing, and the dirs
 * where uv/pipx put the binary (absent from non-interactive PATHs) first.
 * @param {NodeJS.ProcessEnv} [base]
 * @returns {NodeJS.ProcessEnv}
 */
export function graphifyEnv(base = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...base,
    PYTHONHASHSEED: "0",
    GRAPHIFY_NO_BACKUP: "1",
    GRAPHIFY_VIZ_NODE_LIMIT: "0",
  };
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const dirs = [path.join(os.homedir(), ".local", "bin")];
  if (process.platform === "win32") {
    if (env.APPDATA) dirs.push(path.join(env.APPDATA, "uv", "bin"));
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "uv", "bin"));
  }
  env[key] = [...dirs, env[key] ?? ""].join(path.delimiter);
  return env;
}

/**
 * Per-project failure stamp, outside graphify-out (which a failed build removes).
 * @param {string} root
 * @returns {string}
 */
export function failStampPath(root) {
  const h = createHash("sha1").update(path.resolve(root)).digest("hex").slice(0, 12);
  return path.join(os.homedir(), ".cache", `graphify-build-failed-${h}`);
}

/**
 * @param {string} root
 * @returns {string | null} current HEAD sha, null on any failure (no git, no commits)
 */
export function readHead(root) {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Stamp content is JSON `{head, count, at}`; an old stamp (plain timestamp text)
 * reads as count 1 with no head.
 * @param {string} root
 * @returns {{ head: string | null, count: number } | null}
 */
export function readBuildFailure(root) {
  try {
    const raw = fs.readFileSync(failStampPath(root), "utf8");
    try {
      const j = JSON.parse(raw);
      if (j && typeof j === "object") {
        return {
          head: typeof j.head === "string" ? j.head : null,
          count: Number.isInteger(j.count) ? j.count : 1,
        };
      }
    } catch {
      // legacy plain-text stamp
    }
    return { head: null, count: 1 };
  } catch {
    return null;
  }
}

/**
 * Fresh inside FAIL_TTL_MS, or permanently once FAIL_GIVE_UP failures hit the same HEAD.
 * @param {string} root
 * @param {string | null} [head]
 * @returns {boolean}
 */
export function isBuildFailureFresh(root, head = null) {
  try {
    if (Date.now() - fs.statSync(failStampPath(root)).mtimeMs < FAIL_TTL_MS) return true;
    const stamp = readBuildFailure(root);
    return !!(stamp && head && stamp.head === head && stamp.count >= FAIL_GIVE_UP);
  } catch {
    return false;
  }
}

/**
 * @param {string} root
 * @param {boolean} failed  true writes the stamp, false clears it
 * @param {string | null} [head]  HEAD the failed build started from
 */
export function setBuildFailure(root, failed, head = null) {
  try {
    const p = failStampPath(root);
    if (failed) {
      const prev = readBuildFailure(root);
      const count = prev && head && prev.head === head ? prev.count + 1 : 1;
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify({ head, count, at: Date.now() }));
    } else {
      fs.rmSync(p, { force: true });
    }
  } catch {
    // best effort
  }
}

/**
 * @param {string} projectRoot  directory the build runs in
 * @param {string} runnerPath   absolute path to graphify-build-runner.mjs
 */
export function spawnBuildRunner(projectRoot, runnerPath) {
  try {
    const child = spawn(process.execPath, [runnerPath, projectRoot], {
      cwd: projectRoot,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // never block a hook on plumbing failures
  }
}

/**
 * Starts one background build unless a recent one failed or another hook
 * already holds the lock. Safe to call from a burst of parallel hooks.
 * @param {string} projectRoot
 * @param {string} runnerPath
 * @returns {{ started: boolean, why: "failed-recently" | "locked" | "spawned" }}
 */
export function startBuild(projectRoot, runnerPath) {
  if (isBuildFailureFresh(projectRoot, readHead(projectRoot))) {
    return { started: false, why: "failed-recently" };
  }
  if (!claimBuildLock(projectRoot)) return { started: false, why: "locked" };
  spawnBuildRunner(projectRoot, runnerPath);
  return { started: true, why: "spawned" };
}

/**
 * @param {string} root
 * @returns {(rel: string) => boolean} true when the repo-relative path is ignored
 */
function loadIgnore(root) {
  /** @type {string[]} */
  const exts = [];
  /** @type {string[]} */
  const dirs = [];
  try {
    for (const raw of fs.readFileSync(path.join(root, ".graphifyignore"), "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith("!")) continue;
      if (line.startsWith("*.")) exts.push(line.slice(1));
      else if (line.endsWith("/")) dirs.push(line);
    }
  } catch {
    // no ignore file
  }
  // Like gitignore: a dir pattern with a leading or inner slash is anchored, a bare name matches at any depth.
  const dirHit = (/** @type {string} */ rel, /** @type {string} */ pat) => {
    const d = pat.replace(/^\//, "");
    const anchored = pat.startsWith("/") || d.slice(0, -1).includes("/");
    return rel.startsWith(d) || (!anchored && rel.includes(`/${d}`));
  };
  return (rel) => exts.some((e) => rel.endsWith(e)) || dirs.some((d) => dirHit(rel, d));
}

/**
 * Is graph.json out of date? Order: missing graph, HEAD moved since the last
 * build, then (at most once per minute) a code file edited after the graph.
 * @param {string} root
 * @param {{ now?: number }} [opts]
 * @returns {{ stale: boolean, reason: "missing" | "head" | "dirty" | null }}
 */
export function isGraphStale(root, opts = {}) {
  const now = opts.now ?? Date.now();
  const out = path.join(root, "graphify-out");
  let graphMtime;
  try {
    graphMtime = fs.statSync(path.join(out, "graph.json")).mtimeMs;
  } catch {
    return { stale: true, reason: "missing" };
  }
  try {
    const head = readHead(root);
    const synced = fs.readFileSync(path.join(out, ".synced-head"), "utf8").trim();
    if (head && synced && head !== synced) return { stale: true, reason: "head" };
  } catch {
    // no .synced-head: nothing to compare
  }
  try {
    const mark = path.join(out, ".sync-check");
    try {
      if (now - fs.statSync(mark).mtimeMs < SYNC_CHECK_TTL_MS)
        return { stale: false, reason: null };
    } catch {
      // no mark yet
    }
    fs.writeFileSync(mark, String(now));
    const status = execFileSync("git", ["status", "--porcelain", "-z", "-uall"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const ignored = loadIgnore(root);
    const tokens = status.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const line = tokens[i];
      if (line.length < 4) continue;
      const rel = line.slice(3);
      if (line[0] === "R" || line[0] === "C") i++; // -z lists the rename source as its own token
      if (!CODE_EXTENSIONS.has(path.extname(rel).toLowerCase())) continue;
      if (rel.startsWith("graphify-out/") || rel.startsWith(".claude/") || ignored(rel)) continue;
      try {
        if (fs.statSync(path.join(root, rel)).mtimeMs > graphMtime) {
          return { stale: true, reason: "dirty" };
        }
      } catch {
        // deleted file
      }
    }
  } catch {
    // not a git repo or git failed: not stale
  }
  return { stale: false, reason: null };
}

const SEED_SKIP = new Set([
  "graph.html",
  "GRAPH_REPORT.md",
  ".build.lock",
  ".synced-head",
  ".sync-check",
]);

/**
 * Copies the root checkout's graph into a fresh worktree so its first build is
 * incremental. Only when the worktree has no graph.json yet (graphify-out/ may
 * already exist, for instance holding a lock).
 * @param {string} rootDir
 * @param {string} worktreeDir
 * @returns {boolean} true when it copied
 */
export function seedGraphifyOut(rootDir, worktreeDir) {
  try {
    const src = path.join(rootDir, "graphify-out");
    const dest = path.join(worktreeDir, "graphify-out");
    if (!fs.existsSync(path.join(src, "graph.json"))) return false;
    if (fs.existsSync(path.join(dest, "graph.json"))) return false;
    fs.cpSync(src, dest, {
      recursive: true,
      filter: (from) => !SEED_SKIP.has(path.basename(from)),
    });
    fs.writeFileSync(path.join(dest, ".graphify_root"), worktreeDir);
    return true;
  } catch {
    return false;
  }
}
