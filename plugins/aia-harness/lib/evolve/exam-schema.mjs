/**
 * Lens exam schema: defaults and validation of `lens.json`, `case.json` and `expect.json`,
 * plus the hashes that pin a case and a harness. Pure; the IO edge reads files and passes text.
 *
 * @module evolve/exam-schema
 */
import { createHash } from "node:crypto";
import { isReservedPath, isSafeSeedPath } from "./harness-paths.mjs";

/**
 * @typedef {{
 *   schemaVersion: number,
 *   runner: { model: string, permissionMode: string, trials: number, mcp: string, tools: string[] },
 *   limits: { trialMaxTurns: number, trialBudgetUsd: number, trialWallSec: number, parallel: number, infraRetries: number, maxInfraShare: number },
 *   workspace: { seed: { path: string, mode: string }[], setup: string[], setupTimeoutSec: number },
 *   review: { prompt: string, lensGlobs: string[], contextGlobs: string[], lineTolerance: number, minSeverity: string, failAt: string, maxPatchBytes: number },
 *   kernel: { extraPaths: string[] },
 * }} ExamConfig
 */

/** @type {ExamConfig} */
export const EXAM_DEFAULTS = {
  schemaVersion: 1,
  runner: {
    model: "sonnet",
    permissionMode: "bypassPermissions",
    trials: 1,
    mcp: "none",
    tools: ["Read", "Grep", "Glob", "Bash", "Write", "Agent"],
  },
  limits: {
    trialMaxTurns: 80,
    trialBudgetUsd: 10,
    trialWallSec: 1800,
    parallel: 2,
    infraRetries: 2,
    maxInfraShare: 0.3,
  },
  workspace: { seed: [], setup: [], setupTimeoutSec: 900 },
  review: {
    prompt:
      "Review the change main..review with this project's code review process, as you would before merging it. Do not edit any file except the findings file.",
    lensGlobs: [".claude/agents/*review*.md"],
    contextGlobs: ["CLAUDE.md", ".claude/CLAUDE.md"],
    lineTolerance: 3,
    minSeverity: "P2",
    failAt: "P1",
    maxPatchBytes: 1048576,
  },
  kernel: { extraPaths: [] },
};

/**
 * @param {{ sonnetPin?: string | null }} [opts] `ANTHROPIC_DEFAULT_SONNET_MODEL` from the project settings.
 * @returns {ExamConfig}
 */
export function examDefaults({ sonnetPin } = {}) {
  const cfg = structuredClone(EXAM_DEFAULTS);
  cfg.runner.model = sonnetPin || "sonnet";
  return cfg;
}

/**
 * @param {string} text
 * @returns {unknown}
 */
export function parseJsonText(text) {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/** @param {unknown} v */
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

const STRING_ARRAYS = new Set([
  "runner.tools",
  "workspace.setup",
  "review.lensGlobs",
  "review.contextGlobs",
  "kernel.extraPaths",
]);

const SEVERITIES = ["P0", "P1", "P2", "P3"];

/**
 * Merge `given` over `defaults`, reporting type mismatches against the defaults' shape.
 * @param {any} defaults
 * @param {any} given
 * @param {string} at
 * @param {string[]} errors
 * @returns {any}
 */
function mergeTyped(defaults, given, at, errors) {
  if (given === undefined) return structuredClone(defaults);
  if (isObj(defaults)) {
    if (!isObj(given)) {
      errors.push(`${at} must be an object`);
      return structuredClone(defaults);
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const k of Object.keys(given)) {
      if (!(k in defaults)) errors.push(`unknown key ${at ? `${at}.${k}` : k}`);
    }
    for (const k of Object.keys(defaults)) {
      out[k] = mergeTyped(defaults[k], given[k], at ? `${at}.${k}` : k, errors);
    }
    return out;
  }
  const want = Array.isArray(defaults) ? "array" : typeof defaults;
  const got = Array.isArray(given) ? "array" : typeof given;
  if (want !== got || (want === "number" && !Number.isFinite(given))) {
    errors.push(`${at} must be ${want === "array" ? "an array" : `a ${want}`}`);
    return structuredClone(defaults);
  }
  if (STRING_ARRAYS.has(at) && !given.every((/** @type {unknown} */ s) => typeof s === "string")) {
    errors.push(`${at} must contain only strings`);
    return structuredClone(defaults);
  }
  return given;
}

/**
 * @param {unknown} obj Parsed `exam.json`.
 * @returns {{ errors: string[], config: ExamConfig }}
 */
export function validateExam(obj) {
  /** @type {string[]} */
  const errors = [];
  if (!isObj(obj)) return { errors: ["exam must be an object"], config: examDefaults() };
  const config = /** @type {ExamConfig} */ (mergeTyped(EXAM_DEFAULTS, obj, "", errors));
  const given = /** @type {any} */ (obj);

  if (given.runner?.mcp !== undefined && !["none", "project"].includes(config.runner.mcp)) {
    errors.push('runner.mcp must be "none" or "project"');
  }
  if (![1, 2].includes(config.runner.trials)) errors.push("runner.trials must be 1 or 2");
  for (const k of /** @type {const} */ (["minSeverity", "failAt"])) {
    if (!SEVERITIES.includes(config.review[k])) {
      errors.push(`review.${k} must be one of ${SEVERITIES.join(", ")}`);
    }
  }
  // A zero or negative limit removes a bound (timer, turns, setup) or reaches the CLI as nonsense.
  const MAX_TIMER_SEC = 2147483; // setTimeout overflows above 2^31-1 ms
  /** @type {[string, number, boolean, number][]} key, value, integer, max */
  const limitRules = [
    ["trialWallSec", config.limits.trialWallSec, false, MAX_TIMER_SEC],
    ["trialMaxTurns", config.limits.trialMaxTurns, true, Infinity],
    ["trialBudgetUsd", config.limits.trialBudgetUsd, false, Infinity],
  ];
  for (const [k, v, int, max] of limitRules) {
    if (!(v > 0) || (int && !Number.isInteger(v)) || v > max) {
      errors.push(
        `limits.${k} must be ${int ? "an integer" : "a number"} > 0${max === Infinity ? "" : ` and <= ${max}`}`,
      );
    }
  }
  const setupSec = config.workspace.setupTimeoutSec;
  if (!(setupSec > 0) || setupSec > MAX_TIMER_SEC) {
    errors.push(`workspace.setupTimeoutSec must be a number > 0 and <= ${MAX_TIMER_SEC}`);
  }
  if (config.runner.tools.length === 0) errors.push("runner.tools must not be empty");
  const blank = [...config.runner.tools, ...config.review.contextGlobs].some((s) => s === "");
  if (blank) errors.push("runner.tools and review.contextGlobs must contain non-empty strings");
  if (config.review.lensGlobs.length === 0) errors.push("review.lensGlobs must not be empty");
  if (config.schemaVersion !== 1) errors.push("schemaVersion must be 1");
  if (Array.isArray(given.workspace?.seed)) {
    given.workspace.seed.forEach((/** @type {any} */ s, /** @type {number} */ i) => {
      if (!isObj(s) || typeof s.path !== "string") {
        errors.push(`workspace.seed[${i}].path must be a string`);
      } else if (!isSafeSeedPath(s.path)) {
        errors.push(
          `workspace.seed[${i}].path must be relative, with no empty, ".", ".." or ".git" segment`,
        );
      }
      if (isObj(s) && s.mode !== undefined && !["copy", "link"].includes(s.mode)) {
        errors.push(`workspace.seed[${i}].mode must be "copy" or "link"`);
      }
    });
  }
  config.workspace.seed = config.workspace.seed.map((s) => ({ ...s, mode: s?.mode ?? "copy" }));
  return { errors, config };
}

const CASE_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const CASE_STATUS = ["draft", "approved", "retired"];
const ROLES = ["gap", "caught", "clean"];
const HEAD_SOURCES = [
  "review-comment",
  "pr-head",
  "squash",
  "compare-api",
  "local",
  "manual-patch",
];

/** @param {unknown} v */
const isInt = (v) => typeof v === "number" && Number.isInteger(v);

/**
 * @param {unknown} obj Parsed `case.json`.
 * @param {string} dirName Name of the case directory; must equal `id`.
 * @returns {string[]} Errors; empty when valid.
 */
export function validateCase(obj, dirName) {
  if (!isObj(obj)) return ["case must be an object"];
  const c = /** @type {any} */ (obj);
  /** @type {string[]} */
  const errors = [];
  if (c.schemaVersion !== 1) errors.push("schemaVersion must be 1");
  if (typeof c.id !== "string" || !CASE_ID.test(c.id))
    errors.push("id must match ^[a-z0-9][a-z0-9-]{0,40}$");
  else if (c.id !== dirName) errors.push(`id "${c.id}" must equal directory name "${dirName}"`);
  if (c.type !== "review-recall") errors.push('type must be "review-recall"');
  if (!CASE_STATUS.includes(c.status))
    errors.push(`status must be one of ${CASE_STATUS.join(", ")}`);
  if (!ROLES.includes(c.role)) errors.push(`role must be one of ${ROLES.join(", ")}`);
  const src = c.source;
  if (!isObj(src)) {
    errors.push("source must be an object");
  } else {
    // A commit field reaches `git read-tree <ref>`: only a full lowercase sha is safe there.
    if (typeof src.baseCommit !== "string" || !SHA40.test(src.baseCommit))
      errors.push("source.baseCommit must be a 40-character lowercase hex sha");
    if (!HEAD_SOURCES.includes(src.headSource)) {
      errors.push(`source.headSource must be one of ${HEAD_SOURCES.join(", ")}`);
    } else if (src.headSource === "manual-patch") {
      if (src.headCommit !== null && src.headCommit !== undefined)
        errors.push("source.headCommit must be null when headSource is manual-patch");
    } else if (typeof src.headCommit !== "string" || !SHA40.test(src.headCommit)) {
      errors.push(
        "source.headCommit must be a 40-character lowercase hex sha unless headSource is manual-patch",
      );
    }
  }
  const p = c.patch;
  if (!isObj(p) || typeof p.path !== "string" || typeof p.hash !== "string") {
    errors.push("patch.path and patch.hash must be strings");
  } else if (!isInt(p.files) || !isInt(p.bytes)) {
    errors.push("patch.files and patch.bytes must be integers");
  }
  if (c.status === "approved" && !(isObj(c.approved) && typeof c.approved.caseHash === "string")) {
    errors.push("approved.caseHash must be a string when status is approved");
  }
  return errors;
}

/**
 * @param {unknown} obj Parsed `expect.json`.
 * @param {string} role `gap`, `caught` or `clean`.
 * @returns {string[]} Errors; empty when valid.
 */
export function validateExpect(obj, role) {
  if (!isObj(obj)) return ["expect must be an object"];
  const e = /** @type {any} */ (obj);
  /** @type {string[]} */
  const errors = [];
  if (!ROLES.includes(role)) return [`role must be one of ${ROLES.join(", ")}`];
  if (e.note !== undefined && (typeof e.note !== "string" || e.note.length > 300))
    errors.push("note must be a string of at most 300 characters");
  for (const k of ["failAt", "minSeverity"]) {
    if (e[k] !== undefined && !SEVERITIES.includes(e[k]))
      errors.push(`${k} must be one of ${SEVERITIES.join(", ")}`);
  }
  if (role === "clean") return errors;
  if (
    typeof e.file !== "string" ||
    !e.file ||
    e.file.includes("\\") ||
    e.file.startsWith("/") ||
    e.file.split("/").includes("..")
  ) {
    errors.push("file must be a relative path with /");
  } else if (isReservedPath(e.file)) {
    errors.push("file must not be a harness path");
  }
  const l = e.lines;
  if (
    !Array.isArray(l) ||
    l.length !== 2 ||
    !isInt(l[0]) ||
    !isInt(l[1]) ||
    l[0] < 1 ||
    l[0] > l[1]
  )
    errors.push("lines must be [start, end] integers with 1 <= start <= end");
  if (typeof e.anchor !== "string") {
    errors.push("anchor must be a string");
  } else if (/[\r\n]/.test(e.anchor)) {
    errors.push("anchor must be a single line");
  } else if (e.anchor.trim().length < 8 || e.anchor.trim().length > 200) {
    errors.push("anchor must have 8 to 200 characters");
  }
  const kw = e.keywords;
  if (!Array.isArray(kw) || kw.length < 1 || kw.length > 8) {
    errors.push("keywords must have 1 to 8 items");
  } else if (kw.some((k) => typeof k !== "string" || k.length < 3 || k.length > 60)) {
    errors.push("each keyword must have 3 to 60 characters");
  }
  return errors;
}

/**
 * sha256 over `path\0content\0` entries in path order, line endings normalized to `\n`.
 * @param {[string, string][]} entries
 * @returns {string}
 */
function hashEntries(entries) {
  const h = createHash("sha256");
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [p, content] of sorted) h.update(`${p}\0${content.replace(/\r\n/g, "\n")}\0`);
  return `sha256:${h.digest("hex")}`;
}

/**
 * @param {{ role: string, baseCommit: string, patchHash: string, expectText: string }} c
 * @returns {string}
 */
export function caseHash({ role, baseCommit, patchHash: pHash, expectText }) {
  return hashEntries([
    ["role", role],
    ["baseCommit", baseCommit],
    ["patchHash", pHash],
    ["expect.json", expectText],
  ]);
}

/**
 * @param {Uint8Array} bytes `change.patch` as written.
 * @returns {string}
 */
export function patchHash(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * @param {{ path: string, blob: string }[]} entries Harness files of a ref: path and blob id.
 * @returns {string}
 */
export function harnessKey(entries) {
  const h = createHash("sha256");
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const { path, blob } of sorted) h.update(`${path}\0${blob}\n`);
  return `sha256:${h.digest("hex")}`;
}
