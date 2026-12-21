/**
 * Build lock for the graphify hooks: `graphify-out/.build.lock` (a directory).
 * The caller claims it with mkdir; the runner records `pid`, `nonce` and
 * `startedAt` inside it. stopBuild kills only a process it can prove is the
 * runner. Re-exported by graphify-spawn.mjs, so callers keep importing from there.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** A build lock older than this is considered dead and is stolen. */
export const LOCK_TTL_MS = 30 * 60 * 1000;

/** @param {string} root @returns {string} */
const lockDir = (root) => path.join(root, "graphify-out", ".build.lock");

/**
 * @param {string} root
 * @returns {number | null} pid the runner wrote into the lock dir; never 0 or 1
 *   (kill(-1) would signal every process of the user)
 */
export function readLockPid(root) {
  try {
    const n = Number(fs.readFileSync(path.join(lockDir(root), "pid"), "utf8").trim());
    return Number.isInteger(n) && n > 1 ? n : null;
  } catch {
    return null;
  }
}

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === "EPERM";
  }
}

/**
 * Runner side: records who owns the lock. Best effort (no lock dir: nothing to record).
 * @param {string} root
 */
export function writeLockOwner(root) {
  try {
    const d = lockDir(root);
    fs.writeFileSync(path.join(d, "pid"), String(process.pid));
    fs.writeFileSync(path.join(d, "nonce"), randomBytes(8).toString("hex"));
    fs.writeFileSync(path.join(d, "startedAt"), String(Date.now()));
  } catch {
    // no lock dir
  }
}

/**
 * Atomic build lock. A stale lock is stolen through an atomic rename, so only
 * one stealer wins.
 * @param {string} root
 * @returns {boolean} true when this caller owns the lock
 */
export function claimBuildLock(root) {
  const out = path.join(root, "graphify-out");
  const lock = lockDir(root);
  try {
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(lock);
    return true;
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") return false;
  }
  try {
    const pid = readLockPid(root);
    const dead = pid !== null && !isAlive(pid);
    if (!dead && Date.now() - fs.statSync(lock).mtimeMs < LOCK_TTL_MS) return false;
    const trash = `${lock}.stale-${process.pid}`;
    fs.renameSync(lock, trash);
    fs.rmSync(trash, { recursive: true, force: true });
    fs.mkdirSync(lock);
    return true;
  } catch {
    return false;
  }
}

/**
 * Releases the lock; drops graphify-out when no graph was produced.
 * With `ownerPid` (the runner), a lock whose pid file names another process is
 * left alone: it was stolen and now belongs to a newer build.
 * @param {string} root
 * @param {number} [ownerPid]
 */
export function releaseBuildLock(root, ownerPid) {
  const out = path.join(root, "graphify-out");
  try {
    if (ownerPid !== undefined && fs.existsSync(lockDir(root))) {
      let held = "";
      try {
        held = fs.readFileSync(path.join(lockDir(root), "pid"), "utf8").trim();
      } catch {
        // no pid file: not ours
      }
      if (held !== String(ownerPid)) return;
    }
    fs.rmSync(lockDir(root), { recursive: true, force: true });
    if (!fs.existsSync(path.join(out, "graph.json"))) {
      fs.rmSync(out, { recursive: true, force: true });
    }
  } catch {
    // best effort
  }
}

/**
 * Does this pid run graphify-build-runner? Fails safe: false when unsure.
 * @param {number} pid
 * @returns {boolean}
 */
function isRunnerProcess(pid) {
  try {
    const [cmd, args] =
      process.platform === "win32"
        ? [
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
            ],
          ]
        : ["ps", ["-o", "args=", "-p", String(pid)]];
    const line = execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true,
    });
    return line.includes("graphify-build-runner");
  } catch {
    return false;
  }
}

/**
 * Kills the running build (runner plus its children) and drops the lock.
 * Kills only when the lock is fresh, was written by a runner (nonce file) and
 * the pid's command line is graphify-build-runner. Anything uncertain: no kill.
 * Never throws.
 * @param {string} root
 * @param {{ graceMs?: number }} [opts]
 * @returns {Promise<void>}
 */
export async function stopBuild(root, opts = {}) {
  try {
    const graceMs = opts.graceMs ?? 1000;
    const lock = lockDir(root);
    const pid = readLockPid(root);
    if (pid === null || pid === process.pid || !isAlive(pid)) return;
    if (Date.now() - fs.statSync(lock).mtimeMs >= LOCK_TTL_MS) return;
    if (!fs.existsSync(path.join(lock, "nonce"))) return;
    if (!isRunnerProcess(pid)) return;
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
          windowsHide: true,
          stdio: "ignore",
        });
      } catch {
        // already gone
      }
    } else {
      // The runner leads its own process group (detached spawn), so -pid reaches the grandchildren.
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        // group already gone
      }
      const deadline = Date.now() + graceMs;
      while (isAlive(pid) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (isAlive(pid)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    fs.rmSync(lock, { recursive: true, force: true });
  } catch {
    // never throw
  }
}
