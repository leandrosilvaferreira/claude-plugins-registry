/**
 * Process edge for the evolve engine: spawn without a shell, stream stdout to a file,
 * kill the whole process tree. IO only; callers inject this through `EvolveDeps`.
 *
 * Why `import cp` (default) and not named imports: tests wrap `cp.spawn` to assert the
 * options (`windowsHide`, no shell), which a named ESM binding would not allow.
 *
 * @module evolve/spawn
 */
import cp from "node:child_process";
import fs from "node:fs";

const KILL_ESCALATION_MS = 5000;
/** How long to wait for stdio to drain after the process exits, before giving up. */
const DRAIN_MS = 2000;

/**
 * @param {string[]} argv `argv[0]` is the binary, already resolved when it must be.
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, input?: string,
 *   verbatim?: boolean, timeoutMs?: number }} [opts] `verbatim`: pass the arguments unquoted (a `.cmd` shim on Windows)
 * @returns {{ code: number, stdout: string, stderr: string }} `code` is -1 when the binary did not start.
 */
export function runSync(argv, { cwd, env, input, verbatim, timeoutMs } = {}) {
  const r = cp.spawnSync(argv[0], argv.slice(1), {
    cwd,
    env,
    input,
    timeout: timeoutMs,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    windowsVerbatimArguments: Boolean(verbatim),
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.error)
    return { code: -1, stdout: r.stdout ?? "", stderr: `${r.error.message}\n${r.stderr ?? ""}` };
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * Kills `pid` and every descendant. Windows: `taskkill /pid <pid> /T /F`.
 * Elsewhere: SIGTERM to the process group (the child is `detached`), SIGKILL 5 s later;
 * with `force`, SIGKILL at once.
 * @param {number | undefined} pid
 * @param {string} platform
 * @param {boolean} [force]
 */
export function killTree(pid, platform, force = false) {
  if (!pid) return;
  if (platform === "win32") {
    cp.spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      shell: false,
    });
    return;
  }
  try {
    process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
  } catch {
    return; // group already gone
  }
  if (force) return;
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // group already gone
    }
  }, KILL_ESCALATION_MS).unref();
}

/**
 * Live children (pid -> platform), so an interrupted run can kill every paid session.
 * @type {Map<number, string>}
 */
const liveChildren = new Map();

/** @returns {number[]} pids of the children `spawnProcess` started and has not seen exit */
export function liveChildPids() {
  return [...liveChildren.keys()];
}

/** Kills the tree of every live child at once (SIGKILL / `taskkill /F`) and forgets them. */
export function killAllLive() {
  for (const [pid, platform] of liveChildren) killTree(pid, platform, true);
  liveChildren.clear();
}

/**
 * @typedef {{ exitCode: number | null, signal: string | null, timedOut: boolean, spawnError: string | null }} SpawnResult
 */

/**
 * Runs a process, writes stdout/stderr to files byte for byte (no filter), kills the tree on timeout.
 * The tree is also killed once the process exits, so no descendant outlives the call.
 * Never rejects: a start failure comes back in `spawnError`.
 * @param {{ file: string, args: string[], cwd?: string, env?: Record<string, string | undefined>,
 *   input?: string, stdoutPath?: string, stderrPath?: string, timeoutMs?: number,
 *   verbatim?: boolean, platform?: string }} o
 * @returns {Promise<SpawnResult>}
 */
export function spawnProcess(o) {
  const platform = o.platform ?? process.platform;
  return new Promise((resolve) => {
    /** @type {number[]} */
    const fds = [];
    /** @param {string | undefined} p @param {number | null} [shareWith] */
    const open = (p, shareWith) => {
      if (!p) return null;
      const fd = shareWith ?? fs.openSync(p, "a");
      if (shareWith == null) fds.push(fd);
      return fd;
    };
    /** @type {number | null} */ let outFd;
    /** @type {number | null} */ let errFd;
    try {
      outFd = open(o.stdoutPath);
      errFd = open(o.stderrPath, o.stderrPath && o.stderrPath === o.stdoutPath ? outFd : undefined);
    } catch (e) {
      for (const fd of fds) fs.closeSync(fd);
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: String(/** @type {Error} */ (e).message),
      });
      return;
    }
    let timedOut = false;
    let settled = false;
    /** @type {NodeJS.Timeout | undefined} */ let timer;
    /** @type {NodeJS.Timeout | undefined} */ let drain;
    /** @param {SpawnResult} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (child?.pid) liveChildren.delete(child.pid);
      clearTimeout(timer);
      clearTimeout(drain);
      for (const fd of fds) {
        try {
          fs.closeSync(fd);
        } catch {
          // already closed
        }
      }
      resolve(result);
    };

    /** @type {import("node:child_process").ChildProcess} */
    let child;
    try {
      child = cp.spawn(o.file, o.args, {
        cwd: o.cwd,
        env: o.env,
        detached: platform !== "win32",
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: Boolean(o.verbatim),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      finish({
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: String(/** @type {Error} */ (e).message),
      });
      return;
    }
    if (child.pid) liveChildren.set(child.pid, platform);
    /** @param {number | null} fd */
    const sink = (fd) => (/** @type {Buffer} */ chunk) => {
      if (fd != null && !settled) fs.writeSync(fd, chunk);
    };
    child.stdout?.on("data", sink(outFd));
    child.stderr?.on("data", sink(errFd));
    child.stdin?.on("error", () => {}); // EPIPE when the child exits before reading the input
    child.stdin?.end(o.input ?? "");
    child.on("error", (e) =>
      finish({ exitCode: null, signal: null, timedOut, spawnError: e.message }),
    );
    // Kill the tree at `exit`, before the pipes drain: a descendant (watcher, server, delayed
    // writer) must not outlive the session. POSIX: the group outlives its leader, so this is
    // reliable. Windows: `/T` walks parent links, which a reaped parent may have lost (best effort).
    // `exit` can also fire while a grandchild still holds the pipes: drain for a bounded time.
    child.on("exit", (exitCode, signal) => {
      if (child.pid) liveChildren.delete(child.pid); // before the kill: the pid may be reused later
      killTree(child.pid, platform, true);
      drain = setTimeout(() => finish({ exitCode, signal, timedOut, spawnError: null }), DRAIN_MS);
    });
    child.on("close", (exitCode, signal) =>
      finish({ exitCode, signal, timedOut, spawnError: null }),
    );
    if (o.timeoutMs && o.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid, platform);
      }, o.timeoutMs);
    }
  });
}
