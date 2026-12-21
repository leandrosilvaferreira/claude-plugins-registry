/**
 * Graphify health check behind `harness.mjs graphify-check` (advisory, never
 * changes the exit code). `buildGraphifyReport` is pure; `runGraphifyCheck`
 * gathers the input. Node builtins only.
 * @module doctor/graphify-health
 */
import { GRAPHIFY_MIN_VERSION, GRAPHIFY_UNSUPPORTED_EXTENSIONS } from "../data/tools-catalog.mjs";

// Re-exported so callers keep one entry point; the gatherer lives in its own module.
export { runGraphifyCheck } from "./graphify-gather.mjs";

/**
 * @typedef {object} Finding
 * @property {string} id
 * @property {"warn" | "info"} severity
 * @property {string} message
 * @property {string} [fix]
 */
/**
 * @typedef {object} HealthInput
 * @property {boolean} applicable - project uses graphify (skill, .graphifyignore or settings wiring)
 * @property {string | null} binaryVersion - `graphify --version`, null when not installed
 * @property {string | null} skillVersion - project `.graphify_version`
 * @property {Array<{ file: string, json: any }>} settings - parsed settings files (project + user)
 * @property {string | null} userClaudeMd - ~/.claude/CLAUDE.md text
 * @property {string[]} oldGitHookFiles - git hook files carrying an upstream graphify block
 * @property {string} manager - git-hook manager from planGraphifyRebuildHooks
 * @property {string[]} unwiredFiles - files the rebuild wiring still has to edit
 * @property {string[]} [cleanupFiles] - files whose only pending edit removes an old graphify block
 * @property {string[]} [missingScripts] - graphify-*.mjs files absent from .claude/hooks
 * @property {boolean} [contextMode] - context-mode plugin is installed and not disabled
 * @property {boolean} [nudgeEnvSet] - CONTEXT_MODE_BASH_NUDGE_MIN_COMMAND_BYTES is set in some settings file
 * @property {string[]} [trackedFiles] - git-tracked paths (omit when not a git repo)
 * @property {string | null} [graphifyIgnore] - .graphifyignore text, null when absent
 * @property {Record<string, unknown> | null} [projectEnv] - env of .claude/settings.json; omit to skip the env check
 * @property {{ graphify: number, grep: number } | null} usage
 */

const SEMVER = /\d+(?:\.\d+)+/;

/**
 * @param {string} a
 * @param {string} b
 * @returns {number} negative when a < b
 */
export function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Every hook entry of a parsed settings file as `{ event, group, text }`.
 * @param {any} json
 */
function hookEntries(json) {
  /** @type {Array<{ event: string, group: any, text: string }>} */
  const out = [];
  const hooks = json && typeof json === "object" ? json.hooks : null;
  if (!hooks || typeof hooks !== "object") return out;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) out.push({ event, group, text: JSON.stringify(group) });
  }
  return out;
}

/**
 * @param {HealthInput} input
 */
export function buildGraphifyReport(input) {
  /** @type {Finding[]} */
  const findings = [];
  const add = (/** @type {Finding} */ f) => findings.push(f);
  const min = GRAPHIFY_MIN_VERSION;
  const installed = input.binaryVersion?.match(SEMVER)?.[0] ?? null;

  if (!input.applicable) {
    return {
      applicable: false,
      installed,
      min,
      skillVersion: input.skillVersion,
      findings,
      usage: null,
    };
  }

  if (!installed) {
    add({
      id: "binary-missing",
      severity: "warn",
      message: "graphify is not on PATH; the hooks stay inert until it is installed.",
      fix: `uv tool install "graphifyy>=${min}"`,
    });
  } else if (compareVersions(installed, min) < 0) {
    add({
      id: "binary-outdated",
      severity: "warn",
      message: `graphify ${installed} is older than the required ${min} (needs hook-guard and extract --code-only).`,
      fix: `uv tool upgrade graphifyy`,
    });
  }
  const skill = input.skillVersion?.match(SEMVER)?.[0] ?? null;
  if (installed && skill && compareVersions(skill, installed) !== 0) {
    add({
      id: "skill-version-drift",
      severity: "warn",
      message: `Vendored graphify skill is ${skill}, installed binary is ${installed}.`,
      fix: "/aia-harness:patch (tool-skill:graphify) refreshes the skill without graphify install",
    });
  }

  for (const { file, json } of input.settings) {
    const entries = hookEntries(json);
    const guards = entries.filter(
      (e) => /hook-guard/.test(e.text) && !/graphify-orient\.mjs/.test(e.text),
    );
    if (guards.length > 0) {
      add({
        id: "upstream-hook-guard",
        severity: "warn",
        message: `${file} has ${guards.length} upstream "graphify hook-guard" hook group(s) next to the harness orient hook.`,
        fix: "Remove those groups; graphify-orient.mjs already delegates to hook-guard.",
      });
    }
    const orient = entries.filter(
      (e) => e.event === "PreToolUse" && /graphify-orient\.mjs/.test(e.text),
    );
    if (orient.length === 1 && !/\bGrep\b/.test(String(orient[0].group?.matcher ?? ""))) {
      add({
        id: "orient-legacy-matcher",
        severity: "warn",
        message: `${file} wires graphify-orient.mjs with matcher "${orient[0].group?.matcher ?? ""}", which lacks Grep.`,
        fix: "Re-apply the settings category; the group is replaced by matcher Bash|Read|Glob|Grep.",
      });
    }
    if (orient.length > 1) {
      add({
        id: "duplicate-orient-group",
        severity: "warn",
        message: `${file} wires graphify-orient.mjs in ${orient.length} PreToolUse groups (old matcher left behind).`,
        fix: "Keep only the group with matcher Bash|Read|Glob|Grep.",
      });
    }
    if (entries.some((e) => /context-mode/.test(e.text) && /SKILL\.md/.test(e.text))) {
      add({
        id: "context-mode-skill-injection",
        severity: "warn",
        message: `${file} has a hook that injects the full context-mode SKILL.md into every session.`,
        fix: "Drop that hook; the harness hooks carry a short rule instead.",
      });
    }
  }

  // Project settings only: user-level files never carry the harness wiring.
  const projectEntries = input.settings
    .filter((s) => !s.file.startsWith("~"))
    .flatMap((s) => hookEntries(s.json));
  if (projectEntries.length > 0) {
    const missing = ["SessionStart", "SubagentStart"].filter(
      (ev) =>
        !projectEntries.some((e) => e.event === ev && /graphify-session-ctx\.mjs/.test(e.text)),
    );
    if (missing.length > 0) {
      add({
        id: "session-ctx-not-wired",
        severity: "warn",
        message: `graphify-session-ctx.mjs is not wired under ${missing.join(" and ")} in the project settings; sessions and subagents get no code-lookup rule.`,
        fix: "/aia-harness:patch (settings + tools categories) merges the missing groups",
      });
    }
  }

  const missingScripts = input.missingScripts ?? [];
  if (missingScripts.includes("graphify-rebuild.mjs")) {
    add({
      id: "rebuild-script-missing",
      severity: "warn",
      message:
        ".claude/hooks/graphify-rebuild.mjs is missing; git hooks that call it fail silently.",
      fix: "/aia-harness:patch (tools category) copies it",
    });
  }
  const otherMissing = missingScripts.filter((s) => s !== "graphify-rebuild.mjs");
  if (otherMissing.length > 0) {
    add({
      id: "hook-scripts-missing",
      severity: "warn",
      message: `Missing from .claude/hooks: ${otherMissing.join(", ")}; settings wiring points at files that do not exist.`,
      fix: "/aia-harness:patch (tools category) copies them",
    });
  }

  if (input.contextMode && !input.nudgeEnvSet) {
    add({
      id: "context-mode-nudge-threshold",
      severity: "info",
      message:
        "context-mode is enabled; short graphify/git/rtk Bash calls may be nudged toward ctx_execute.",
      fix: 'Optional, per machine: add "CONTEXT_MODE_BASH_NUDGE_MIN_COMMAND_BYTES": "200" under env in .claude/settings.local.json (never in the committed settings.json).',
    });
  }

  if (input.userClaudeMd && /^#{1,3}\s*graphify\b/im.test(input.userClaudeMd)) {
    add({
      id: "user-claude-md-block",
      severity: "warn",
      message:
        "~/.claude/CLAUDE.md has a '# graphify' block (written by graphify's own installer).",
      fix: "Remove the block; the project CLAUDE.md section is the single source.",
    });
  }

  const managed = input.manager !== "git-hooks" && input.manager !== "none";
  if (managed && input.oldGitHookFiles.length > 0) {
    add({
      id: "stale-git-hooks",
      severity: "warn",
      message: `${input.manager} owns git hooks, yet ${input.oldGitHookFiles.join(", ")} still carry a graphify hook block.`,
      fix: "/aia-harness:patch (graphify-git-hooks) migrates them.",
    });
  }
  if (input.unwiredFiles.length > 0) {
    add({
      id: "rebuild-not-wired",
      severity: "warn",
      message: `graphify-rebuild.mjs is not wired where git runs hooks (${input.manager}); the graph goes stale after commits.`,
      fix: "apply --only=graphify-git-hooks (edits: " + input.unwiredFiles.join(", ") + ")",
    });
  }
  // Old-block cleanup is housekeeping: the wiring may already be in place.
  const cleanup = input.cleanupFiles ?? [];
  if (cleanup.length > 0 && !findings.some((f) => f.id === "stale-git-hooks")) {
    add({
      id: "old-hook-block-cleanup",
      severity: "info",
      message: `Old graphify hook blocks can be removed from: ${cleanup.join(", ")}.`,
      fix: "apply --only=graphify-git-hooks",
    });
  }

  if (input.trackedFiles) {
    const ignored = new Set((input.graphifyIgnore ?? "").split(/\r?\n/).map((l) => l.trim()));
    const lower = input.trackedFiles.map((f) => f.toLowerCase());
    const exts = GRAPHIFY_UNSUPPORTED_EXTENSIONS.filter(
      (e) => lower.some((f) => f.endsWith(e)) && !ignored.has("*" + e),
    );
    if (exts.length > 0) {
      add({
        id: "unsupported-grammar-not-ignored",
        severity: "warn",
        message: `Tracked files with no graphify grammar (${exts.join(", ")}) are not in .graphifyignore; extraction can fail on them.`,
        fix: `Add to .graphifyignore: ${exts.map((e) => "*" + e).join(", ")}`,
      });
    }
  }
  if (input.projectEnv !== undefined) {
    const env = input.projectEnv ?? {};
    const absent = ["GRAPHIFY_NO_BACKUP", "GRAPHIFY_VIZ_NODE_LIMIT"].filter(
      (k) => env[k] === undefined,
    );
    if (absent.length > 0) {
      add({
        id: "graphify-env-missing",
        severity: "warn",
        message: `.claude/settings.json env lacks ${absent.join(", ")}.`,
        fix: "/aia-harness:patch",
      });
    }
  }

  let usage = null;
  if (input.usage) {
    const { graphify, grep } = input.usage;
    const total = graphify + grep;
    usage = { graphify, grep, ratio: total === 0 ? null : Number((graphify / total).toFixed(2)) };
    if (total >= 20 && graphify / total < 0.1) {
      add({
        id: "low-graphify-usage",
        severity: "info",
        message: `Recent sessions: ${graphify} graphify lookups vs ${grep} grep/rg calls; the code-lookup rule is mostly ignored.`,
      });
    }
  }
  return { applicable: true, installed, min, skillVersion: input.skillVersion, findings, usage };
}

/**
 * @param {ReturnType<typeof buildGraphifyReport>} r
 * @returns {string}
 */
export function renderGraphifyReport(r) {
  if (!r.applicable) return "graphify: not used in this project (nothing to check).";
  const lines = [
    `graphify: installed ${r.installed ?? "none"}, required >= ${r.min}, skill ${r.skillVersion ?? "none"}`,
  ];
  if (r.usage) lines.push(`usage: ${r.usage.graphify} graphify vs ${r.usage.grep} grep/rg`);
  if (r.findings.length === 0) lines.push("OK: no findings.");
  for (const f of r.findings) {
    lines.push(`[${f.severity}] ${f.id}: ${f.message}`);
    if (f.fix) lines.push(`    fix: ${f.fix}`);
  }
  return lines.join("\n");
}
