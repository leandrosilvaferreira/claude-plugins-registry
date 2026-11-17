// Transcript record filter and normalizer: raw JSONL record -> SessionEvent[].
// Pure: no IO. Format drift is counted in a caller-owned `drift` object, never thrown.
// Record shapes are the real keys sampled from Claude Code 2.1.31x (see the contracts spec, section 2).

/** Types skipped without JSON.parse. `api-request-blob` duplicates message content and would double every count. */
export const IGNORED_TYPES = new Set([
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "file-history-snapshot",
  "file-history-delta",
  "queue-operation",
  "cost-state",
  "atis-latch",
  "session-owner",
  "mode",
  "last-prompt",
  "ai-title",
  "tools-used",
  "custom-title",
  "agent-name",
  "pr-link",
  "worktree-state",
  "relocated",
  "frame-link",
  "permission-mode",
  "artifact-autoreact-ledger",
  "artifact-comment-monitor",
]);

export const KNOWN_TYPES = new Set([
  ...IGNORED_TYPES,
  "user",
  "assistant",
  "attachment",
  "system",
  "summary",
]);

const KNOWN_HOOK_ATTACHMENTS = new Set([
  "hook_blocking_error",
  "hook_non_blocking_error",
  "hook_cancelled",
  "hook_success",
  "hook_additional_context",
  "hook_system_message",
]);

const HOOK_OUTCOME = {
  hook_blocking_error: "block",
  hook_non_blocking_error: "error",
  hook_cancelled: "cancelled",
};
const TEXT_MAX = 2000;
const SCRIPT_RE = /([\w.-]+\.(?:mjs|cjs|js|ts|py|sh))\b/g;
const HOOK_ARTIFACT_RE = /\.claude[/\\]hooks[/\\]([\w.-]+)/;

/**
 * @typedef {{ parseErrors: number, unknownRecordTypes: Record<string, number>,
 *   unknownHookAttachments: Record<string, number>, missingFields: Record<string, number>,
 *   oversizedLines: number }} Drift
 * @typedef {"main"|"sub"} Scope
 * @typedef {{ kind: "tool_use", uuid: string, ts: string, scope: Scope, id: string, name: string, input: any }
 *   | { kind: "tool_result", uuid: string, ts: string, scope: Scope, toolUseId: string, isError: boolean, text: string, auqAnswers: Record<string, any> | null }
 *   | { kind: "hook", uuid: string, ts: string, scope: Scope, outcome: "block"|"error"|"cancelled", event: string, hookName: string, script: string | null, artifact: string | null, text: string }
 *   | { kind: "human", uuid: string, ts: string, scope: "main", text: string }} SessionEvent
 */

/** @returns {Drift} */
export function newDrift() {
  return {
    parseErrors: 0,
    unknownRecordTypes: {},
    unknownHookAttachments: {},
    missingFields: {},
    oversizedLines: 0,
  };
}

/**
 * Reads the record type from the first 64 characters, without parsing. Only a line that starts
 * with `{"type":"` is sniffable; any other key order returns null and the line must be parsed.
 * @param {string} line
 * @returns {string | null}
 */
export function sniffType(line) {
  const m = /^\{"type":"([^"]+)"/.exec(line.slice(0, 64));
  return m ? m[1] : null;
}

/** @param {Record<string, number>} map @param {string} key */
function bump(map, key) {
  map[key] = (map[key] ?? 0) + 1;
}

/** @param {any} content tool_result content: string or blocks @returns {string} */
function flatten(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/** @param {any} v @returns {Record<string, any> | null} */
function plainObject(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : null;
}

/** Text of a human turn: string content or `text` blocks that are not system markup. @param {any} content */
function humanText(content) {
  const parts =
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content
            .filter((b) => b && b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
        : [];
  return parts
    .filter((t) => !/^\s*(?:<|\[Request interrupted)/.test(t))
    .join("\n")
    .trim();
}

/** @param {any} attachment @param {(e: any) => void} emit @param {Drift} drift */
function hookEvents(attachment, emit, drift) {
  const type = attachment.type;
  if (!KNOWN_HOOK_ATTACHMENTS.has(type)) {
    if (typeof type === "string" && type.startsWith("hook_"))
      bump(drift.unknownHookAttachments, type);
    return;
  }
  const outcome = /** @type {Record<string, string>} */ (HOOK_OUTCOME)[type];
  if (!outcome) return; // known hook attachment that carries no signal
  const be = attachment.blockingError;
  const nested = plainObject(be);
  const command = String(attachment.command ?? nested?.command ?? "");
  const matches = [...command.matchAll(SCRIPT_RE)];
  const art = HOOK_ARTIFACT_RE.exec(command);
  emit({
    kind: "hook",
    outcome,
    event: String(attachment.hookEvent ?? ""),
    hookName: String(attachment.hookName ?? ""),
    script: matches.length ? matches[matches.length - 1][1] : null,
    artifact: art ? `.claude/hooks/${art[1]}` : null,
    text: String(
      typeof be === "string" ? be : (nested?.blockingError ?? attachment.content ?? ""),
    ).slice(0, TEXT_MAX),
  });
}

/**
 * Turns one parsed record into zero or more events. A record flagged `isSidechain` counts as
 * `sub` even inside a main file. Missing required fields add to `drift.missingFields` and drop
 * the event; an unknown record type adds to `drift.unknownRecordTypes`.
 * @param {any} record
 * @param {Scope} scope
 * @param {Drift} drift
 * @returns {SessionEvent[]}
 */
export function toEvents(record, scope, drift) {
  const type = record?.type;
  if (!KNOWN_TYPES.has(type)) {
    bump(drift.unknownRecordTypes, String(type));
    return [];
  }
  const sc = record.isSidechain === true ? "sub" : scope;
  /** @type {SessionEvent[]} */
  const out = [];
  /** @param {any} e */
  const emit = (e) => {
    if (typeof record.timestamp !== "string") return bump(drift.missingFields, "record.timestamp");
    out.push({ uuid: String(record.uuid ?? ""), ts: record.timestamp, scope: sc, ...e });
  };

  if (type === "assistant" && Array.isArray(record.message?.content)) {
    for (const b of record.message.content) {
      if (b?.type !== "tool_use") continue;
      if (typeof b.id !== "string") bump(drift.missingFields, "tool_use.id");
      else if (typeof b.name !== "string") bump(drift.missingFields, "tool_use.name");
      else emit({ kind: "tool_use", id: b.id, name: b.name, input: b.input ?? {} });
    }
  } else if (type === "user" && record.message) {
    const content = record.message.content;
    const results = Array.isArray(content) ? content.filter((b) => b?.type === "tool_result") : [];
    if (results.length) {
      const answers = plainObject(record.toolUseResult?.answers);
      for (const b of results) {
        if (typeof b.tool_use_id !== "string") {
          bump(drift.missingFields, "tool_result.tool_use_id");
          continue;
        }
        emit({
          kind: "tool_result",
          toolUseId: b.tool_use_id,
          isError: b.is_error === true,
          text: flatten(b.content).slice(0, TEXT_MAX),
          auqAnswers: answers,
        });
      }
    } else if (
      sc === "main" &&
      record.isMeta !== true &&
      (!record.origin?.kind || record.origin.kind === "human")
    ) {
      const text = humanText(content);
      if (text) emit({ kind: "human", text: text.slice(0, TEXT_MAX) });
    }
  } else if (type === "attachment" && record.attachment) {
    hookEvents(record.attachment, emit, drift);
  }
  return out;
}
