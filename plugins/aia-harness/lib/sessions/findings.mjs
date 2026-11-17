// Findings and ranking (spec "Findings and ranking"): pure, no IO. The `evidence` text is generated here,
// never copied from a transcript.
import { latestBySignature } from "./ledger.mjs";

/** Types in priority order. */
export const FINDING_KINDS = [
  "applied-not-sticking",
  "declined-persisting",
  "accepted-not-applied",
  "hook-error",
  "recurring-friction",
  "unrecorded-decision",
];

const MIN_SESSIONS = 3;
const MIN_COUNT = 5;
const DECLINED_MIN_AFTER = 5;

/** @param {number} n */
export const round2 = (n) => Math.round(n * 100) / 100;
/** @param {number} count @param {number} denom */
export const rate = (count, denom) => (denom > 0 ? round2((100 * count) / denom) : 0);

/**
 * Harness path belongs to a plan artifact: the same file or inside a copied directory.
 * @param {string} relPath
 * @param {Array<{ relPath: string, isDir: boolean }>} pluginPaths
 */
export function pluginOwned(relPath, pluginPaths) {
  const rel = String(relPath).replace(/\\/g, "/");
  return pluginPaths.some((p) => {
    const base = p.relPath.replace(/\\/g, "/").replace(/\/+$/, "");
    return rel === base || (p.isDir && rel.startsWith(`${base}/`));
  });
}

/**
 * Last ledger line with the given signature or signal.
 * @param {import("./ledger.mjs").LedgerEntry[]} entries
 * @param {{ signature?: string | null, signal?: string | null }} by
 */
function ledgerOf(entries, { signature, signal }) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if ((signature && e.signature === signature) || (signal && e.signal === signal))
      return { date: e.date, decision: e.decision, status: e.status };
  }
  return null;
}

/** Local calendar day (YYYY-MM-DD) of an ISO timestamp: the ledger `date` is a local date. */
function localDay(/** @type {string} */ ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts.slice(0, 10);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Sum of the signal and of the calls on the days after `date` (daily series). */
function sumAfter(
  /** @type {any} */ daily,
  /** @type {string[]} */ keys,
  /** @type {string} */ date,
) {
  let count = 0;
  let toolCalls = 0;
  for (const [day, d] of Object.entries(daily)) {
    if (day <= date) continue;
    toolCalls += /** @type {any} */ (d).toolCalls;
    for (const k of keys) count += /** @type {any} */ (d).signals[k] ?? 0;
  }
  return { count, toolCalls };
}

/**
 * @param {{ signals: any[], proposals: any[], entries: import("./ledger.mjs").LedgerEntry[],
 *   beforeAfter: any[], daily: any, artifactOf: Map<string, string | null>,
 *   pluginPaths: Array<{ relPath: string, isDir: boolean }> }} i
 * `signals`: report items (already with `count` and `per100`); `artifactOf`: key -> artifact of each signal.
 */
export function buildFindings({
  signals,
  proposals,
  entries,
  beforeAfter,
  daily,
  artifactOf,
  pluginPaths,
}) {
  /** @type {any[]} */
  const out = [];
  const originOf = (/** @type {string | null} */ a) =>
    a ? (pluginOwned(a, pluginPaths) ? "plugin" : "project") : null;
  /** @param {string} kind @param {string} key @param {any} f */
  const add = (kind, key, f) =>
    out.push({
      kind,
      key,
      sessions: 0,
      count: 0,
      per100: 0,
      artifact: null,
      ...f,
      origin: originOf(f.artifact ?? null),
      evidence: f.evidence,
    });
  const total = (/** @type {any} */ s) => s.count.main + s.count.sub;
  const sessionsOf = (/** @type {string[]} */ keys) =>
    Math.max(0, ...signals.filter((s) => keys.includes(s.key)).map((s) => s.sessions));
  const latest = latestBySignature(entries);
  /** @param {import("./ledger.mjs").LedgerEntry} e */
  const keysOf = (e) =>
    e.signal
      ? [e.signal]
      : [...artifactOf].filter(([, a]) => a && e.artifacts.includes(a)).map(([k]) => k);

  // applied-not-sticking: verdict with no improvement over full windows, or proposed again after applied.
  const sticking = new Set();
  for (const b of beforeAfter) {
    if ((b.verdict !== "no-change" && b.verdict !== "worse") || b.partial) continue;
    if (sticking.has(b.signature)) continue;
    sticking.add(b.signature);
    const e = latest.get(b.signature);
    add("applied-not-sticking", b.signature, {
      sessions: sessionsOf(b.keys),
      count: b.after.count,
      per100: b.after.per100,
      artifact: e?.artifacts[0] ?? null,
      ledger: ledgerOf(entries, { signature: b.signature }),
      evidence: `verdict ${b.verdict}: ${b.before.count} before and ${b.after.count} after the fix of ${b.date}`,
    });
  }
  for (const [sig, e] of latest) {
    if (e.status !== "applied" || sticking.has(sig)) continue;
    const again = proposals.filter((p) => p.signature === sig && localDay(p.ts) > e.date);
    if (!again.length) continue;
    sticking.add(sig);
    add("applied-not-sticking", sig, {
      sessions: new Set(again.map((p) => p.sessionId)).size,
      count: again.length,
      artifact: e.artifacts[0] ?? null,
      ledger: ledgerOf(entries, { signature: sig }),
      evidence: `proposed again ${again.length} time(s) after the fix of ${e.date}`,
    });
  }

  // declined-persisting: refusal whose signal still sums to 5 or more after the date.
  for (const [sig, e] of latest) {
    if (e.decision !== "declined") continue;
    const keys = keysOf(e);
    const after = sumAfter(daily, keys, e.date);
    if (after.count < DECLINED_MIN_AFTER) continue;
    add("declined-persisting", sig, {
      sessions: sessionsOf(keys),
      count: after.count,
      per100: rate(after.count, after.toolCalls),
      artifact: e.artifacts[0] ?? null,
      ledger: ledgerOf(entries, { signature: sig }),
      evidence: `declined on ${e.date}; the signal still counts ${after.count} since then`,
    });
  }

  // accepted-not-applied and unrecorded-decision: by signature (or group), over the transcript's proposals.
  /** @param {(p: any) => boolean} pick */
  const groups = (pick) => {
    /** @type {Map<string, any[]>} */
    const m = new Map();
    for (const p of proposals.filter(pick)) {
      const key = p.signature ?? p.groupKey;
      m.set(key, [...(m.get(key) ?? []), p]);
    }
    return m;
  };
  for (const [key, list] of groups((p) => p.decision === "pr" || p.decision === "branch")) {
    if (list.some((p) => p.editsAfter > 0)) continue;
    // Fix made in another session (worktree): the ledger says `applied`, nothing to point at.
    if (list[0].signature && latest.get(list[0].signature)?.status === "applied") continue;
    add("accepted-not-applied", key, {
      sessions: new Set(list.map((p) => p.sessionId)).size,
      count: list.length,
      ledger: ledgerOf(entries, { signature: list[0].signature }),
      evidence: `answered pr or branch ${list.length} time(s) with no harness edit afterwards`,
    });
  }
  for (const s of signals) {
    if (s.family === "hook-error") {
      add("hook-error", s.key, {
        sessions: s.sessions,
        count: total(s),
        per100: s.per100,
        artifact: s.artifact,
        ledger: ledgerOf(entries, { signal: s.key }),
        evidence: `hook failed ${total(s)} time(s) in ${s.sessions} session(s)`,
      });
    } else if (s.sessions >= MIN_SESSIONS && total(s) >= MIN_COUNT) {
      add("recurring-friction", s.key, {
        sessions: s.sessions,
        count: total(s),
        per100: s.per100,
        artifact: s.artifact,
        ledger: ledgerOf(entries, { signal: s.key }),
        evidence: `${total(s)} occurrences in ${s.sessions} sessions${s.selfHealing ? "; self-healing" : ""}`,
      });
    }
  }
  for (const [key, list] of groups((p) => Boolean(p.signature))) {
    if (latest.has(key)) continue;
    add("unrecorded-decision", key, {
      sessions: new Set(list.map((p) => p.sessionId)).size,
      count: list.length,
      evidence: `proposal with this signature has no ledger line`,
    });
  }

  const order = (/** @type {string} */ k) => FINDING_KINDS.indexOf(k);
  return out.sort(
    (a, b) =>
      order(a.kind) - order(b.kind) ||
      b.sessions - a.sessions ||
      b.count - a.count ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}
