/**
 * Input gathering for `harness.mjs graphify-check`: reads the project, user
 * settings and the git-hook layout, then hands a `HealthInput` to the pure
 * `buildGraphifyReport`. Node builtins only.
 * @module doctor/graphify-gather
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { planGraphifyRebuildHooks, REBUILD_MARKER } from "../tools/graphify-hook-adapters.mjs";
import { hasContextMode } from "../detect/existing.mjs";
import { readUsage } from "./graphify-usage.mjs";
import { buildGraphifyReport } from "./graphify-health.mjs";

/** Hook scripts the graphify wiring depends on, under `.claude/hooks/`. */
const HOOK_SCRIPTS = [
  "graphify-orient.mjs",
  "graphify-session-ctx.mjs",
  "graphify-spawn.mjs",
  "graphify-lock.mjs",
  "graphify-build-runner.mjs",
  "graphify-rebuild.mjs",
];

/** @param {string} p @returns {string | null} */
function readOrNull(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/** @param {string} p */
function readJsonOrNull(p) {
  const t = readOrNull(p);
  if (t === null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/**
 * `graphify --version`, with the uv tool bin dirs added to PATH (same dirs as
 * lib/detect/system-deps.mjs): ~/.local/bin, and %APPDATA%\uv\bin and
 * %LOCALAPPDATA%\uv\bin on Windows.
 * @param {string} home
 * @returns {string | null}
 */
function detectBinaryVersion(home) {
  const env = { ...process.env };
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const extra = [path.join(home, ".local", "bin")];
  if (process.platform === "win32") {
    for (const v of [env.APPDATA, env.LOCALAPPDATA]) if (v) extra.push(path.join(v, "uv", "bin"));
  }
  env[key] = [...extra, env[key] ?? ""].join(path.delimiter);
  const r = spawnSync("graphify", ["--version"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 8000,
    env,
  });
  if (r.error || r.status !== 0) return null;
  return (r.stdout ?? "").trim() || null;
}

/**
 * Gather the input at the edge and build the report.
 * @param {string} dir - project root
 * @param {{ home?: string, binaryVersion?: string | null }} [opts] - test seams
 */
export function runGraphifyCheck(dir, opts = {}) {
  const home = opts.home ?? os.homedir();
  const claude = path.join(dir, ".claude");
  const settings = [
    path.join(claude, "settings.json"),
    path.join(claude, "settings.local.json"),
    path.join(home, ".claude", "settings.json"),
  ]
    .map((p) => ({
      file:
        p.startsWith(home) && !p.startsWith(dir)
          ? "~/.claude/settings.json"
          : path.relative(dir, p),
      json: readJsonOrNull(p),
    }))
    .filter((s) => s.json !== null);

  const projectSettingsText = settings.map((s) => JSON.stringify(s.json)).join("");
  const applicable =
    fs.existsSync(path.join(claude, "skills", "graphify")) ||
    fs.existsSync(path.join(dir, ".graphifyignore")) ||
    /graphify-orient\.mjs/.test(projectSettingsText);

  const isGit = fs.existsSync(path.join(dir, ".git"));
  const plan = applicable && isGit ? planGraphifyRebuildHooks(dir) : { manager: "none", edits: [] };

  const oldGitHookFiles = [];
  if (applicable && isGit) {
    const r = spawnSync("git", ["rev-parse", "--git-path", "hooks"], {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
    });
    const hooksDir =
      r.status === 0 ? path.resolve(dir, r.stdout.trim()) : path.join(dir, ".git", "hooks");
    for (const h of ["post-commit", "post-checkout", "post-merge", "post-rewrite"]) {
      const t = readOrNull(path.join(hooksDir, h));
      if (t && /graphify-(checkout-)?hook-start/.test(t))
        oldGitHookFiles.push(path.join(hooksDir, h));
    }
  }

  /** @type {string[] | undefined} */
  let trackedFiles;
  if (applicable && isGit) {
    const r = spawnSync("git", ["ls-files", "-z"], {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (r.status === 0) trackedFiles = r.stdout.split("\0").filter(Boolean);
  }

  return buildGraphifyReport({
    applicable,
    trackedFiles,
    graphifyIgnore: readOrNull(path.join(dir, ".graphifyignore")),
    projectEnv: applicable
      ? (readJsonOrNull(path.join(claude, "settings.json"))?.env ?? null)
      : undefined,
    binaryVersion:
      opts.binaryVersion !== undefined
        ? opts.binaryVersion
        : applicable
          ? detectBinaryVersion(home)
          : null,
    skillVersion:
      readOrNull(path.join(claude, "skills", "graphify", ".graphify_version"))?.trim() ?? null,
    settings,
    userClaudeMd: readOrNull(path.join(home, ".claude", "CLAUDE.md")),
    oldGitHookFiles,
    manager: plan.manager,
    // Only edits that add the rebuild invocation mean "not wired"; the rest
    // just remove an old upstream block.
    unwiredFiles: plan.edits
      .filter((e) => e.kind !== "delete" && (e.content ?? "").includes(REBUILD_MARKER))
      .map((e) => e.relPath),
    cleanupFiles: plan.edits
      .filter((e) => e.kind === "delete" || !(e.content ?? "").includes(REBUILD_MARKER))
      .map((e) => e.relPath),
    missingScripts: applicable
      ? HOOK_SCRIPTS.filter((s) => !fs.existsSync(path.join(claude, "hooks", s)))
      : [],
    contextMode: hasContextMode(dir, home),
    nudgeEnvSet: settings.some(
      (s) => s.json?.env?.CONTEXT_MODE_BASH_NUDGE_MIN_COMMAND_BYTES !== undefined,
    ),
    usage: applicable ? readUsage(home, dir) : null,
  });
}
