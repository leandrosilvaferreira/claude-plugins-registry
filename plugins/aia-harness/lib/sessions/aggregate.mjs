// Session event reducer: dedup by uuid, daily series, ISO weeks, recovery and question episodes.
// Pure module: does not read disk. Stored text is not redacted (redaction is the report's job).
import { signalOf } from "./signals.mjs";
import { relativize, isHarnessPath } from "./proposals.mjs";

/**
 * @typedef {{ header: string, question: string, options: string[] }} AuqQuestion
 * @typedef {{ sessionId: string, ts: string, questions: AuqQuestion[], answers: Record<string, string> | null }} AuqEpisode
 * @typedef {{ sessionId: string, ts: string, path: string }} EditEvent
 * @typedef {Record<string, { toolCalls: number, signals: Record<string, number> }>} DailySeries
 */

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const TEXT_MAX = 2000;
const SAMPLES_MAX = 3;
const RECOVERY_WINDOW = 3;

/** ISO week ("YYYY-Www") of a "YYYY-MM-DD" date in UTC. @param {string} date */
export function isoWeek(date) {
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const week = Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** UTC date "YYYY-MM-DD" of an ISO timestamp; null if invalid. @param {string} ts */
function dateOf(ts) {
  if (typeof ts !== "string") return null;
  if (/^\d{4}-\d{2}-\d{2}T.*Z$/.test(ts)) return ts.slice(0, 10);
  const t = Date.parse(ts);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

/**
 * `file` is `{ sessionId }` or the transcript path (subagent: the parent folder of `subagents/`).
 * @param {{ sessionId?: string } | string} file
 */
function sessionIdOf(file) {
  if (file && typeof file === "object") return String(file.sessionId ?? "");
  const parts = String(file).split(/[\\/]/);
  const i = parts.lastIndexOf("subagents");
  return i > 0 ? parts[i - 1] : (parts[parts.length - 1] ?? "").replace(/\.jsonl$/, "");
}

/** AskUserQuestion answers in the result text: `"question"="answer"`. @param {string} text */
function answersFromText(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const m of String(text ?? "").matchAll(/"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g))
    out[m[1]] = m[2];
  return Object.keys(out).length ? out : null;
}

/** @param {any} q */
function normalizeQuestion(q) {
  return {
    header: String(q?.header ?? ""),
    question: String(q?.question ?? "").slice(0, TEXT_MAX),
    options: (Array.isArray(q?.options) ? q.options : []).map((/** @type {any} */ o) =>
      String(typeof o === "string" ? o : (o?.label ?? "")),
    ),
  };
}

/**
 * `readStart`..`until` alimenta `daily`; `since`..`until` feeds everything else.
 * `root` (optional) makes the edit paths relative.
 * @param {{ readStart?: string, since?: string, until?: string, root?: string }} [opts]
 */
export function createAggregator({ readStart, since, until, root } = {}) {
  /** @type {Set<string>} uuid of each record already counted: one key per record, not per block */
  const seen = new Set();
  let duplicates = 0;
  let humanTurns = 0;
  const toolCalls = { main: 0, sub: 0 };
  const excluded = { userReject: 0 };
  /** @type {Set<string>} */
  const sessions = new Set();
  /** @type {DailySeries} */
  const daily = {};
  /** @type {Map<string, { sessions: Set<string>, toolCalls: { main: number, sub: number }, humanTurns: number, families: Record<string, number> }>} */
  const weeks = new Map();
  /** @type {Map<string, any>} */
  const signals = new Map();
  /** @type {Map<string, string>} artifact per signal key, over every day read (lookback included) */
  const signalArtifacts = new Map();
  /** @type {AuqEpisode[]} */
  const auq = [];
  /** @type {EditEvent[]} */
  const edits = [];

  /** @param {string} date */
  function dayOf(date) {
    return (daily[date] ??= { toolCalls: 0, signals: {} });
  }

  /** @param {string} week */
  function weekOf(week) {
    let w = weeks.get(week);
    if (!w)
      weeks.set(
        week,
        (w = { sessions: new Set(), toolCalls: { main: 0, sub: 0 }, humanTurns: 0, families: {} }),
      );
    return w;
  }

  /** @param {any} sig @param {any} ev @param {string} sessionId */
  function signalEntry(sig, ev, sessionId) {
    let e = signals.get(sig.key);
    if (!e) {
      signals.set(
        sig.key,
        (e = {
          family: sig.family,
          artifact: sig.artifact,
          count: { main: 0, sub: 0 },
          sessions: new Set(),
          recovered: 0,
          firstSeen: ev.ts,
          lastSeen: ev.ts,
          samples: [],
        }),
      );
    }
    e.artifact ??= sig.artifact;
    e.count[ev.scope === "sub" ? "sub" : "main"]++;
    e.sessions.add(sessionId);
    if (ev.ts < e.firstSeen) e.firstSeen = ev.ts;
    if (ev.ts > e.lastSeen) e.lastSeen = ev.ts;
    if (e.samples.length < SAMPLES_MAX && ev.text)
      e.samples.push(String(ev.text).slice(0, TEXT_MAX));
    return e;
  }

  /**
   * Opens a transcript and returns its `push(ev)`: streamed read, events are not kept.
   * @param {{ sessionId?: string } | string} file
   */
  function openTranscript(file) {
    const sessionId = sessionIdOf(file);
    /** @type {Map<string, string>} */
    const names = new Map();
    /** @type {Map<string, Array<{ key: string, left: number }>>} */
    const pending = new Map();
    /** @type {Map<string, AuqEpisode>} */
    const auqByToolUse = new Map();
    // The events of a record arrive together: the first one decides if the whole record is a re-emission.
    /** @type {string | null} */
    let currentUuid = null;
    let currentDropped = false;

    /** @param {any} ev SessionEvent in file order */
    return function push(ev) {
      if (ev.kind === "tool_use") names.set(ev.id, ev.name);
      const date = dateOf(ev.ts);
      if (!date || (readStart && date < readStart) || (until && date > until)) return;
      // Single rule: each real call counts once; a re-emitted record (resumed session)
      // is dropped whole and adds ONE to `duplicates`, whatever its number of blocks.
      if (ev.uuid) {
        if (ev.uuid !== currentUuid) {
          currentUuid = ev.uuid;
          currentDropped = seen.has(ev.uuid);
          if (currentDropped) duplicates++;
          else seen.add(ev.uuid);
        }
        if (currentDropped) return;
      }
      const scope = ev.scope === "sub" ? "sub" : "main";
      const toolName = ev.kind === "tool_result" ? (names.get(ev.toolUseId) ?? "?") : ev.name;
      const sig = signalOf(ev, toolName);
      const counted = !since || date >= since;

      if (ev.kind === "tool_use") dayOf(date).toolCalls++;
      if (sig && "key" in sig) {
        dayOf(date).signals[sig.key] = (dayOf(date).signals[sig.key] ?? 0) + 1;
        if (sig.artifact && !signalArtifacts.has(sig.key))
          signalArtifacts.set(sig.key, sig.artifact);
      }
      if (!counted) return;

      sessions.add(sessionId);
      const wk = weekOf(isoWeek(date));
      wk.sessions.add(sessionId);
      if (ev.kind === "tool_use") {
        toolCalls[scope]++;
        wk.toolCalls[scope]++;
        if (EDIT_TOOLS.has(ev.name)) {
          const p = ev.input?.file_path ?? ev.input?.notebook_path;
          if (p && isHarnessPath(relativize(p, root)))
            edits.push({ sessionId, ts: ev.ts, path: relativize(p, root) });
        }
        if (ev.name === "AskUserQuestion" && scope === "main") {
          const questions = Array.isArray(ev.input?.questions)
            ? ev.input.questions.map(normalizeQuestion)
            : [];
          const ep = { sessionId, ts: ev.ts, questions, answers: null };
          auq.push(ep);
          auqByToolUse.set(ev.id, ep);
        }
      } else if (ev.kind === "human") {
        humanTurns++;
        wk.humanTurns++;
      } else if (ev.kind === "tool_result") {
        const ep = auqByToolUse.get(ev.toolUseId);
        if (ep) ep.answers = ev.auqAnswers ?? answersFromText(ev.text);
        // Recovery: success of T within the 3 following results of T in the same file.
        const open = pending.get(toolName) ?? [];
        for (const p of open) {
          p.left--;
          if (!ev.isError) signals.get(p.key).recovered++;
        }
        pending.set(toolName, ev.isError ? open.filter((p) => p.left > 0) : []);
      }

      if (!sig) return;
      if ("excluded" in sig) {
        excluded.userReject++;
        return;
      }
      signalEntry(sig, ev, sessionId);
      wk.families[sig.family] = (wk.families[sig.family] ?? 0) + 1;
      if (ev.kind === "tool_result" && sig.family !== "correction") {
        pending.set(toolName, [
          ...(pending.get(toolName) ?? []),
          { key: sig.key, left: RECOVERY_WINDOW },
        ]);
      }
    };
  }

  /**
   * @param {{ sessionId?: string } | string} file
   * @param {Iterable<any>} events SessionEvent in file order
   */
  function addTranscript(file, events) {
    const push = openTranscript(file);
    for (const ev of events) push(ev);
  }

  function result() {
    return {
      sessions: sessions.size,
      toolCalls: { ...toolCalls },
      humanTurns,
      excluded: { ...excluded },
      duplicates,
      daily,
      signalArtifacts: new Map(signalArtifacts),
      weeks: new Map([...weeks].map(([w, v]) => [w, { ...v, sessions: v.sessions.size }])),
      signals: new Map([...signals].map(([key, v]) => [key, { ...v, sessions: v.sessions.size }])),
      auq,
      edits,
    };
  }

  return { addTranscript, openTranscript, result };
}
