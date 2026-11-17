// Taxonomy of friction signals extracted from session events (contracts §3).
// Pure module: receives an already normalized event and returns the signal key.
import { redact } from "./redact.mjs";

/**
 * @typedef {{ key: string, family: string, artifact: string | null }} Signal
 * @typedef {{ excluded: "userReject" }} ExcludedSignal
 */

/** Start of a human turn that corrects the agent. */
export const CORRECTION =
  /^\s*(?:n[aã]o\b|errado|pare\b|stop\b|wrong\b|de novo|j[aá] (?:falei|disse|pedi)|nunca\b|voc[eê] (?:n[aã]o|esqueceu|errou)|you (?:forgot|didn't|did not))/i;

const HOOK_ERROR_TEXT = /^(?:Error: )?(\w+):(\w+) hook error:? ?(.*)/;
const WORKTREE_GUARD = /(session|agent) is isolated in the worktree/i;
const PERMISSION_DENIED =
  /haven't granted|permission to use|requires approval|was blocked by permission/i;
const USER_REJECT =
  /doesn't want to proceed|user (?:rejected|denied|cancel)|Request interrupted by user/i;

/** @type {Array<[string, RegExp]>} */
const SHELL_CLASSES = [
  ["glob-no-match", /no matches found/],
  ["command-not-found", /command not found|is not recognized as/],
  ["exit-no-output", /^(?:Error: )?Exit code \d+\s*$/],
  ["exit-nonzero", /Exit code \d+/],
];

/** @type {Array<[string, RegExp]>} */
const TOOL_CLASSES = [
  ["read-before-edit", /has not been read yet|File has been modified since|unexpectedly modified/],
  ["edit-mismatch", /String to replace not found|not unique|multiple matches|no changes to make/],
  ["file-not-found", /no such file|ENOENT|does not exist/i],
  ["too-large", /exceeds maximum|token limit|Output too large|over the one-read limit/i],
  ["input-invalid", /InputValidationError|Invalid (?:input|parameter)|required parameter/],
];

/** @param {Array<[string, RegExp]>} table @param {string} text */
function classOf(table, text) {
  for (const [name, re] of table) if (re.test(text)) return name;
  return "other";
}

/** @param {string} s */
export function slug(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Normalizes an error message into a stable fingerprint.
 * @param {string} msg
 */
export function fingerprint(msg) {
  const words = String(msg ?? "")
    .split(/\r?\n/)[0]
    .toLowerCase()
    .replace(/\S*[/\\]\S*/g, " ")
    .replace(/\d+/g, "n")
    .replace(/[^a-z]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return words.split("-").slice(0, 6).join("-").slice(0, 48);
}

/** @param {string} text */
export function isCorrection(text) {
  return CORRECTION.test(String(text ?? ""));
}

/**
 * First matching rule wins (contracts §3). `toolName` is the tool of the linked `tool_use`.
 * @param {any} event SessionEvent
 * @param {string} [toolName]
 * @returns {Signal | ExcludedSignal | null}
 */
export function signalOf(event, toolName) {
  if (event.kind === "hook") {
    const who = event.script ?? (slug(event.hookName) || "unknown");
    const artifact = event.artifact ?? null;
    if (event.outcome === "block") {
      return event.event === "Stop" || event.event === "SubagentStop"
        ? { key: `stop-block:${who}`, family: "stop-block", artifact }
        : { key: `hook-block:${event.event}:${who}`, family: "hook-block", artifact };
    }
    return { key: `hook-error:${event.event}:${who}`, family: "hook-error", artifact };
  }
  if (event.kind === "human") {
    return event.text.length <= 400 && isCorrection(event.text)
      ? { key: "correction:user", family: "correction", artifact: null }
      : null;
  }
  if (event.kind !== "tool_result" || !event.isError) return null;
  const text = String(event.text ?? "");
  const hook = HOOK_ERROR_TEXT.exec(text);
  if (hook) {
    return {
      // Redacts before fingerprinting: the `key` feeds dedup, the report and the ledger `signal`.
      key: `hook-block:${hook[1]}:${hook[2]}~${fingerprint(redact(hook[3]))}`,
      family: "hook-block",
      artifact: null,
    };
  }
  if (WORKTREE_GUARD.test(text))
    return { key: "guard:worktree-isolation", family: "guard", artifact: null };
  if (PERMISSION_DENIED.test(text))
    return { key: "guard:permission-denied", family: "guard", artifact: null };
  if (USER_REJECT.test(text)) return { excluded: "userReject" };
  const tool = toolName ?? "?";
  if (tool === "Bash" || tool === "PowerShell") {
    return { key: `shell:${classOf(SHELL_CLASSES, text)}`, family: "shell", artifact: null };
  }
  return {
    key: `tool-error:${tool}:${classOf(TOOL_CLASSES, text)}`,
    family: "tool-error",
    artifact: null,
  };
}
