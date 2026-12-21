#!/usr/bin/env node
/**
 * Background graphify build runner: `node graphify-build-runner.mjs <projectRoot>`.
 *
 * Runs an incremental, AST-only extract (no API key needed). The caller
 * claims `graphify-out/.build.lock` (see graphify-spawn.mjs) before spawning
 * this runner; the runner always releases it, and removes graphify-out when
 * no graph.json exists. A failed build leaves a stamp so hooks do not respawn
 * the runner in a storm (for example when graphify is not installed).
 *
 * Cross-platform plain Node; always exits 0.
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import os from "node:os";
import {
  graphifyEnv,
  LOCK_TTL_MS,
  readHead,
  releaseBuildLock,
  setBuildFailure,
  writeLockOwner,
} from "./graphify-spawn.mjs";

// Shorter than the lock TTL, so a hung extract ends before another hook may steal the lock.
const BUILD_TIMEOUT_MS =
  Number(process.env.GRAPHIFY_BUILD_TIMEOUT_MS) || LOCK_TTL_MS - 5 * 60 * 1000;

const root = process.argv[2] || process.cwd();

// stopBuild reads pid + nonce to prove it targets this runner before it kills
writeLockOwner(root);
try {
  os.setPriority(19);
} catch {
  // best effort
}
const head = readHead(root);

let ok = false;
// Killed by an outside signal (sleep, OOM, user): not the build's fault, so the count stays.
let killedOutside = false;
try {
  const r = spawnSync("graphify", ["extract", ".", "--code-only", "--allow-dedup-shrink"], {
    cwd: root,
    stdio: "ignore",
    windowsHide: true,
    env: graphifyEnv(),
    timeout: BUILD_TIMEOUT_MS,
  });
  ok = !r.error && r.status === 0 && fs.existsSync(path.join(root, "graphify-out", "graph.json"));
  const timedOut = /** @type {NodeJS.ErrnoException | undefined} */ (r.error)?.code === "ETIMEDOUT";
  killedOutside = !ok && Boolean(r.signal) && !timedOut;
} catch {
  // ok stays false
}
if (ok) {
  const out = path.join(root, "graphify-out");
  try {
    if (head) fs.writeFileSync(path.join(out, ".synced-head"), head);
    // A dirty file the build left out would otherwise look newer than the graph and retrigger every minute.
    const now = new Date();
    fs.utimesSync(path.join(out, "graph.json"), now, now);
    fs.rmSync(path.join(out, "graph.html"), { force: true });
    fs.rmSync(path.join(out, "GRAPH_REPORT.md"), { force: true });
  } catch {
    // best effort
  }
}
if (!killedOutside) setBuildFailure(root, !ok, head);
releaseBuildLock(root, process.pid);
process.exit(0);
