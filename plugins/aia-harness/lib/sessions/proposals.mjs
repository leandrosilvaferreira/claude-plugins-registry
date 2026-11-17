// Self-improvement proposals and lens gaps extracted from AskUserQuestion questions (contracts §4).
// Pure module: receives episodes and edits already aggregated and returns data.
import { redact } from "./redact.mjs";

/**
 * @typedef {{ header: string, question: string, options: string[] }} AuqQuestion
 * @typedef {{ sessionId: string, ts: string, questions: AuqQuestion[], answers: Record<string, string> | null }} AuqEpisode
 * @typedef {{ sessionId: string, ts: string, path: string }} EditEvent
 * @typedef {"pr" | "branch" | "issue" | "declined" | "other" | "no-answer"} Decision
 */

const OPTION_PATTERNS = /** @type {Array<["declined" | "issue" | "pr" | "branch", RegExp]>} */ ([
  ["declined", /do not apply|don't apply|n[aã]o aplicar|n[aã]o corrigir/i],
  ["issue", /open issue|abrir issue|\bissue\b/i],
  ["pr", /own branch|branch (?:e|and) pr|pr pr[oó]prio/i],
  ["branch", /current branch|branch atual|nesta branch|s[oó] na branch/i],
]);

export const LENS_GAP =
  /lens(?:es)? gap|lacuna de lente|lens(?:es)? (?:missed|did not catch|didn't catch)|lentes? (?:locais )?n[aã]o (?:pegaram|pegou)/i;
const SIGNATURE = /\(signature: ([a-z0-9]+(?:-[a-z0-9]+)*)\)/;
const HARNESS_PATH =
  /(?:\.claude\/[\w./-]+|(?:^|[\s`(])CLAUDE\.md|scripts\/[\w./-]+|\.husky\/[\w./-]+|\.github\/[\w./-]+)/g;
const WORKTREE_PREFIX = /^(?:.*?\/)?\.claude\/worktrees\/[^/]+\//;
const TEXT_MAX = 2000;

/** @param {string} label @returns {"declined" | "issue" | "pr" | "branch" | "other"} */
export function classifyOption(label) {
  for (const [type, re] of OPTION_PATTERNS) if (re.test(label)) return type;
  return "other";
}

/** @param {{ options: string[] }} q */
export function isProposalQuestion(q) {
  const types = q.options.map(classifyOption);
  return types.includes("pr") && (types.includes("declined") || types.includes("issue"));
}

/** @param {string | null | undefined} label @returns {Decision} */
export function decisionOf(label) {
  return label == null ? "no-answer" : classifyOption(label);
}

/**
 * Path relative to `root`, with `/`, without worktree prefix.
 * @param {string} p
 * @param {string} [root]
 */
export function relativize(p, root) {
  let s = String(p).replace(/\\/g, "/");
  if (root) {
    const r = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
    const ci = /^[A-Za-z]:/.test(r);
    const head = s.slice(0, r.length + 1);
    if ((ci ? head.toLowerCase() === `${r.toLowerCase()}/` : head === `${r}/`) && r)
      s = s.slice(r.length + 1);
  }
  return s.replace(WORKTREE_PREFIX, "");
}

/** @param {string} rel path already made relative */
export function isHarnessPath(rel) {
  return (
    /^(?:\.claude\/|scripts\/|\.husky\/|\.github\/)/.test(rel) || /(?:^|\/)CLAUDE\.md$/.test(rel)
  );
}

/** @param {string} text @param {string} [root] */
function firstHarnessPath(text, root) {
  let clean = String(text).replace(/\\/g, "/");
  if (root) {
    const r = String(root).replace(/\\/g, "/").replace(/\/+$/, "");
    // Windows drive paths are case-insensitive (`c:/Proj` vs `C:/proj`).
    if (r) {
      const flags = /^[A-Za-z]:/.test(r) ? "gi" : "g";
      clean = clean.replace(new RegExp(`${r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`, flags), "");
    }
  }
  for (const m of clean.matchAll(HARNESS_PATH)) {
    const rel = relativize(m[0].replace(/^[\s`(]+/, "").replace(/[./-]+$/, ""), "");
    if (isHarnessPath(rel)) return rel;
  }
  return null;
}

/** @param {AuqQuestion} q @param {string} [root] */
export function groupKey(q, root) {
  const sig = SIGNATURE.exec(q.question)?.[1];
  if (sig) return `sig:${sig}`;
  const p = firstHarnessPath(q.question, root);
  return p ? `path:${p}` : `header:${String(q.header ?? "").toLowerCase()}`;
}

const ms = (/** @type {string} */ ts) => Date.parse(ts);

/** @param {EditEvent[]} edits @param {string} [root] */
function indexEdits(edits, root) {
  /** @type {Map<string, Array<{ ms: number, rel: string }>>} */
  const bySession = new Map();
  for (const e of edits) {
    const rel = relativize(e.path, root);
    if (!isHarnessPath(rel)) continue;
    const list = bySession.get(e.sessionId) ?? [];
    list.push({ ms: ms(e.ts), rel });
    bySession.set(e.sessionId, list);
  }
  return bySession;
}

/**
 * Each item `{ ep, q }` is a question; the upper bound is the next item of the same session in another call.
 * @param {Array<{ ep: AuqEpisode, q: AuqQuestion }>} items
 * @param {Map<string, Array<{ ms: number, rel: string }>>} editsBySession
 */
function editsAfter(items, editsBySession) {
  return items.map(({ ep }) => {
    const from = ms(ep.ts);
    const next = Math.min(
      Infinity,
      ...items
        .filter((o) => o.ep.sessionId === ep.sessionId && ms(o.ep.ts) > from)
        .map((o) => ms(o.ep.ts)),
    );
    return (editsBySession.get(ep.sessionId) ?? []).filter((e) => e.ms > from && e.ms < next);
  });
}

/** @param {AuqEpisode} ep @param {AuqQuestion} q */
function answerOf(ep, q) {
  const a = ep.answers?.[q.question];
  return typeof a === "string" ? a.slice(0, TEXT_MAX) : null;
}

/**
 * @param {AuqEpisode[]} auq
 * @param {EditEvent[]} edits
 * @param {string} [root]
 */
export function proposalsFrom(auq, edits, root) {
  const items = auq.flatMap((ep) =>
    ep.questions.filter(isProposalQuestion).map((q) => ({ ep, q })),
  );
  const after = editsAfter(items, indexEdits(edits, root));
  return items.map(({ ep, q }, i) => {
    const raw = answerOf(ep, q);
    // Free text ("Other") matches no label. If the question offered the "não aplicar" label, it is a refusal;
    // o texto vira o motivo, redigido.
    const free = raw != null && !q.options.includes(raw);
    const declined = free && q.options.some((o) => classifyOption(o) === "declined");
    const answer = free ? redact(/** @type {string} */ (raw)) : raw;
    return {
      sessionId: ep.sessionId,
      ts: ep.ts,
      header: q.header,
      question: q.question.slice(0, TEXT_MAX),
      answer,
      decision: declined ? "declined" : decisionOf(answer),
      signature: SIGNATURE.exec(q.question)?.[1] ?? null,
      groupKey: groupKey(q, root),
      editsAfter: after[i].length,
    };
  });
}

/** @param {ReturnType<typeof proposalsFrom>} proposals */
export function repeatedGroups(proposals) {
  /** @type {Map<string, typeof proposals>} */
  const groups = new Map();
  for (const p of proposals) groups.set(p.groupKey, [...(groups.get(p.groupKey) ?? []), p]);
  const out = [];
  for (const [key, list] of groups) {
    const sessions = new Set(list.map((p) => p.sessionId)).size;
    if (sessions < 2) continue;
    const sorted = [...list].sort((a, b) => ms(a.ts) - ms(b.ts));
    const decisions = { pr: 0, branch: 0, issue: 0, declined: 0, other: 0, "no-answer": 0 };
    for (const p of sorted) decisions[p.decision]++;
    const declinedRepeat = sorted.some(
      (p) => p.decision === "declined" && sorted.some((o) => ms(o.ts) > ms(p.ts)),
    );
    out.push({
      groupKey: key,
      sessions,
      decisions,
      lastDecision: sorted[sorted.length - 1].decision,
      declinedRepeat,
    });
  }
  return out.sort((a, b) => b.sessions - a.sessions || (a.groupKey < b.groupKey ? -1 : 1));
}

/**
 * @param {AuqEpisode[]} auq
 * @param {EditEvent[]} edits
 * @param {string} [root]
 */
export function lensGapsFrom(auq, edits, root) {
  const items = auq.flatMap((ep) =>
    ep.questions.filter((q) => LENS_GAP.test(`${q.header} ${q.question}`)).map((q) => ({ ep, q })),
  );
  const after = editsAfter(items, indexEdits(edits, root));
  return items.map(({ ep, q }, i) => {
    const answer = answerOf(ep, q);
    return {
      sessionId: ep.sessionId,
      ts: ep.ts,
      header: q.header,
      question: q.question.slice(0, TEXT_MAX),
      answer,
      decision: decisionOf(answer),
      prNumbers: [...new Set([...q.question.matchAll(/#(\d+)\b/g)].map((m) => m[1]))],
      editedPaths: [...new Set(after[i].map((e) => e.rel))],
    };
  });
}
