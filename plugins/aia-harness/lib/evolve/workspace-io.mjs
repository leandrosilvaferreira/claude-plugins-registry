/**
 * Disposable review workspaces (spec "Review workspace"): one template per base commit,
 * one copy per trial, harness overlay from the variant ref, then the change commit on `review`.
 * Nothing here touches the source repository: the template has one root commit and no path
 * or object that leads back to it. IO only; every dependency comes in through `deps`.
 *
 * @module evolve/workspace-io
 */
import path from "node:path";
import { buildInvocation } from "../util/command-resolve.mjs";
import { trialEnv } from "./claude-io.mjs";
import { cleanGitEnv } from "./git-io.mjs";
import { pruneToReviewSlice } from "./trial-prune.mjs";
import { NEVER_EXPORTED, isHarnessPath, isReservedPath, isSafeSeedPath } from "./harness-paths.mjs";

export { NEVER_EXPORTED, isHarnessPath };

/**
 * @typedef {object} EvolveDeps
 * @property {import("./git-io.mjs").RunFn} run
 * @property {typeof import("./spawn.mjs").spawnProcess} spawnProcess
 * @property {(o: { cwd: string, args: string[], env: Record<string, string>, input: string,
 *   stdoutPath: string, stderrPath: string, timeoutMs: number }) => Promise<import("./spawn.mjs").SpawnResult>} spawnClaude
 * @property {typeof import("node:fs")} fs
 * @property {Record<string, string | undefined>} env
 * @property {string} platform
 * @property {string} tmpdir
 * @property {() => Date} now
 * @property {(p: string) => boolean} isFile
 */

const REMOVE_TIMEOUT_MS = 5_000;

/**
 * Cleanup only runs after the process tree is dead. A final failure leaves the directory.
 * @param {string} dir
 * @param {typeof import("node:fs")} fs
 * @returns {string | null} error message, or null when removed
 */
export function removeDir(dir, fs) {
  // Windows releases the files of a killed process late, with an error that the `maxRetries`
  // of rmSync does not always retry. Synchronous: the interrupt guard runs it before exit.
  const deadline = Date.now() + REMOVE_TIMEOUT_MS;
  for (;;) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return null;
    } catch (e) {
      if (Date.now() >= deadline) return /** @type {Error} */ (e).message;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/**
 * @param {EvolveDeps} deps @param {string} cwd @param {string[]} args @param {string} [input]
 */
function gitIn(deps, cwd, args, input) {
  const identity = ["-c", "user.name=aia-harness", "-c", "user.email=aia-harness@localhost"];
  const safe = [
    "-c",
    "commit.gpgsign=false",
    // Exported files may carry CRLF (source `core.autocrlf=true`); blobs must stay LF so an LF patch applies.
    "-c",
    "core.autocrlf=input",
    "-c",
    `core.hooksPath=${path.join(cwd, ".aia-no-hooks")}`,
  ];
  return deps.run(["git", ...identity, ...safe, ...args], {
    cwd,
    env: cleanGitEnv(deps.env),
    input,
  });
}

/**
 * Steps 1-4. The caller owns `dir` afterwards (`removeDir` at the end of the run).
 * @param {{ git: ReturnType<typeof import("./git-io.mjs").createGitIO>, base: string, srcRoot: string,
 *   exam: { workspace: { seed: { path: string, mode?: string }[], setup: string[], setupTimeoutSec: number } },
 *   deps: EvolveDeps }} o
 * @returns {Promise<{ dir: string } | { infra: string }>}
 */
export async function createTemplate({ git, base, srcRoot, exam, deps }) {
  const { fs } = deps;
  const dir = fs.mkdtempSync(path.join(deps.tmpdir, "aia-ev-"));
  /** @param {string} msg */
  const fail = (msg) => {
    removeDir(dir, fs);
    return { infra: msg };
  };
  try {
    git.exportPaths({ ref: base, prefix: dir, removePaths: NEVER_EXPORTED });
    for (const args of [
      ["-c", "init.defaultBranch=main", "init", "-q"],
      // A commit starts `git maintenance` in the background: it changes `.git/objects` while
      // createTrial copies the template, and cpSync then fails with ENOENT. Trials inherit this.
      ["config", "maintenance.auto", "false"],
      ["add", "-A"],
      ["commit", "-q", "--no-verify", "--allow-empty", "-m", "base"],
    ]) {
      const r = gitIn(deps, dir, args);
      if (r.code !== 0) return fail(`template: git ${args.join(" ")} failed: ${r.stderr.trim()}`);
    }
    // Seeds land after the root commit, so they stay untracked.
    // `link` mode: with the default `bypassPermissions` the session can write through the link into
    // the user's working tree. Use it only for read-only dependency caches such as `node_modules`.
    for (const s of exam.workspace.seed) {
      if (!isSafeSeedPath(s.path))
        return fail(`template: unsafe seed path ${JSON.stringify(s.path)}`);
      const from = path.join(srcRoot, s.path);
      if (!fs.existsSync(from)) continue;
      const to = path.join(dir, s.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (s.mode === "link") fs.symlinkSync(from, to, "junction");
      else fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    }
    const setup = exam.workspace.setup;
    if (setup.length) {
      const inv = buildInvocation(setup, deps.platform, deps.env, deps.isFile);
      if ("error" in inv) return fail(`setup: ${inv.error}`);
      const r = await deps.spawnProcess({
        file: inv.file,
        args: inv.args,
        verbatim: inv.verbatim,
        cwd: dir,
        env: { ...trialEnv(deps.env, { keepRegistryAuth: true }), PWD: dir },
        timeoutMs: exam.workspace.setupTimeoutSec * 1000,
      });
      if (r.spawnError) return fail(`setup: ${r.spawnError}`);
      if (r.timedOut) return fail("setup: timeout");
      if (r.exitCode !== 0) return fail(`setup: exit ${r.exitCode}`);
    }
  } catch (e) {
    return fail(`template: ${/** @type {Error} */ (e).message}`);
  }
  return { dir };
}

/**
 * Steps 5-8: copy the template, swap the harness for the variant's, commit it as "harness".
 * Throws on failure; the runner turns that into infra.
 * @param {{ templateDir: string, git: ReturnType<typeof import("./git-io.mjs").createGitIO>,
 *   variantRef: string, lensGlobs: string[], contextGlobs: string[], keepPaths?: string[], deps: EvolveDeps }} o
 * @returns {string} the trial directory
 */
export function createTrial({
  templateDir,
  git,
  variantRef,
  lensGlobs,
  contextGlobs,
  keepPaths,
  deps,
}) {
  const { fs } = deps;
  const dir = fs.mkdtempSync(path.join(deps.tmpdir, "aia-ev-"));
  try {
    fs.cpSync(templateDir, dir, { recursive: true, verbatimSymlinks: true });
    const ls = gitIn(deps, dir, ["ls-files", "-z"]);
    if (ls.code !== 0) throw new Error(`git ls-files failed: ${ls.stderr.trim()}`);
    const tracked = ls.stdout.split("\0").filter(isHarnessPath);
    fs.rmSync(path.join(dir, ".claude"), { recursive: true, force: true });
    for (const p of tracked) fs.rmSync(path.join(dir, p), { force: true });
    git.exportPaths({
      ref: variantRef,
      prefix: dir,
      paths: isHarnessPath,
      removePaths: NEVER_EXPORTED,
    });
    pruneToReviewSlice({ dir, fs, lensGlobs, contextGlobs, keepPaths });
    const paths = [
      ...new Set([
        ".claude/settings.json",
        ...tracked,
        ...git
          .listTree(variantRef)
          .map((e) => e.path)
          .filter(isHarnessPath),
      ]),
    ].filter((p) => tracked.includes(p) || fs.existsSync(path.join(dir, p))); // pruned and untracked: nothing to add
    if (paths.length) {
      const add = gitIn(
        deps,
        dir,
        ["--literal-pathspecs", "add", "-f", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
        `${paths.join("\0")}\0`,
      );
      if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`);
    }
    const commit = gitIn(deps, dir, [
      "commit",
      "-q",
      "--no-verify",
      "--allow-empty",
      "-m",
      "harness",
    ]);
    if (commit.code !== 0) throw new Error(`git commit failed: ${commit.stderr.trim()}`);
    return dir;
  } catch (e) {
    removeDir(dir, fs);
    throw e;
  }
}

/**
 * Spec steps 3 and 4: branch `review` from the `harness` commit, apply the case patch to the
 * index (so working-tree line endings never matter), commit it as `change`, rewrite the work tree
 * (`checkout-index` writes files; the ones the patch deletes are removed by hand).
 * Throws `patch-does-not-apply: <git stderr>` when the patch does not fit the base.
 * @param {{ dir: string, patchText: string, deps: EvolveDeps }} o
 * @returns {void}
 */
export function addChangeCommit({ dir, patchText, deps }) {
  /** @param {string[]} args @param {string} [input] */
  const step = (args, input) => {
    const r = gitIn(deps, dir, args, input);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  };
  step(["checkout", "-q", "-b", "review"]);
  const applied = gitIn(deps, dir, ["apply", "--cached", "--binary", "-"], patchText);
  if (applied.code !== 0) throw new Error(`patch-does-not-apply: ${applied.stderr.trim()}`);
  const changed = gitIn(deps, dir, ["diff", "--cached", "--name-status", "--no-renames", "-z"]);
  if (changed.code !== 0) throw new Error(`git diff failed: ${changed.stderr.trim()}`);
  // `-z --name-status` prints `<status>\0<path>\0` pairs: git's own parse, so no header trick hides a path.
  const fields = changed.stdout.split("\0").filter(Boolean);
  /** @type {string[]} */
  const gone = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (isReservedPath(fields[i + 1])) {
      throw new Error(`patch-touches-reserved-path: ${fields[i + 1]}`);
    }
    if (fields[i] === "D") gone.push(fields[i + 1]);
  }
  step(["commit", "-q", "--no-verify", "-m", "change"]);
  step(["checkout-index", "-a", "-f"]);
  for (const p of gone) deps.fs.rmSync(path.join(dir, p), { force: true });
}
