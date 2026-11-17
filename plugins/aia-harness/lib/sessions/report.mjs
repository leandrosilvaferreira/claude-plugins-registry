// Session report (contracts §7): drift, weeks, signals, proposals, ledger and human render.
// Pure module: no IO. No text field leaves without `redact`/`quote`.
import { compareWindows, windowCounts } from "./before-after.mjs";
import { buildFindings, pluginOwned, rate } from "./findings.mjs";
import { LEDGER_REL_PATH, staleOpen } from "./ledger.mjs";
import { lensGapsFrom, proposalsFrom, repeatedGroups } from "./proposals.mjs";
import { quote, redact } from "./redact.mjs";

export { buildFindings, pluginOwned };

/**
 * @typedef {{ dirs: number, mainFiles: number, subagentFiles: number, bytes: number, records: number,
 *   skippedByType: number, slugFallback: boolean }} Sources
 * @typedef {{ relPath: string, isDir: boolean }} PluginPath
 */

const FAMILIES = [
  "hook-block",
  "stop-block",
  "hook-error",
  "guard",
  "shell",
  "tool-error",
  "correction",
];
const DRIFT_RATIO = 0.01;
const SELF_HEALING_SHARE = 0.8;

/** @param {Record<string, number>} m */
const sum = (m) => Object.values(m).reduce((a, b) => a + b, 0);

/**
 * Format drift warning (spec "Reading and drift").
 * @param {any} drift @param {Sources} sources @param {number} readToolCalls
 * @returns {string | null}
 */
function driftWarning(drift, sources, readToolCalls) {
  const parts = {
    parseErrors: drift.parseErrors,
    unknownRecordTypes: sum(drift.unknownRecordTypes),
    unknownHookAttachments: sum(drift.unknownHookAttachments),
    missingFields: sum(drift.missingFields),
  };
  const problems = Object.values(parts).reduce((a, b) => a + b, 0);
  const noToolUse = sources.bytes > 0 && readToolCalls === 0;
  if (!noToolUse && !(sources.records > 0 && problems / sources.records > DRIFT_RATIO)) return null;
  const counts = Object.entries(parts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`);
  if (noToolUse) counts.push("toolUse=0");
  return `transcript format may have changed: ${counts.join(", ")}; results may be incomplete`;
}

/** @param {any} aggregate */
function buildWeeks(aggregate) {
  return [...aggregate.weeks]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([week, w]) => {
      const calls = w.toolCalls.main + w.toolCalls.sub;
      /** @type {Record<string, number>} */
      const per100 = {};
      for (const f of FAMILIES)
        per100[f] = rate(w.families[f] ?? 0, f === "correction" ? w.humanTurns : calls);
      return {
        week,
        sessions: w.sessions,
        toolCalls: w.toolCalls,
        humanTurns: w.humanTurns,
        per100,
      };
    });
}

/**
 * @param {any} aggregate @param {{ relPath: string, isDir: boolean }[]} pluginPaths @param {string | undefined} home
 */
function buildSignals(aggregate, pluginPaths, home) {
  const calls = aggregate.toolCalls.main + aggregate.toolCalls.sub;
  return [...aggregate.signals]
    .map(([key, s]) => ({ key, s, count: s.count.main + s.count.sub }))
    .filter((x) => x.count >= 2)
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1))
    .map(({ key, s, count }) => ({
      key,
      family: s.family,
      count: s.count,
      sessions: s.sessions,
      recovered: s.recovered,
      selfHealing: s.recovered >= SELF_HEALING_SHARE * count - 1e-9,
      firstSeen: s.firstSeen.slice(0, 10),
      lastSeen: s.lastSeen.slice(0, 10),
      per100: rate(count, s.family === "correction" ? aggregate.humanTurns : calls),
      artifact: s.artifact,
      origin: s.artifact ? (pluginOwned(s.artifact, pluginPaths) ? "plugin" : "project") : null,
      samples: s.samples.map((/** @type {string} */ t) => quote(t, 160, { home })),
    }));
}

/**
 * Before and after per `applied` line: the line's signal, or the signals of the same artifact.
 * @param {import("./ledger.mjs").LedgerEntry[]} entries @param {any} aggregate @param {string} until
 */
function buildBeforeAfter(entries, aggregate, until) {
  return entries
    .filter((e) => e.status === "applied")
    .map((e) => {
      const keys = e.signal
        ? [e.signal]
        : [...aggregate.signalArtifacts].filter(([, a]) => e.artifacts.includes(a)).map(([k]) => k);
      const w = windowCounts(aggregate.daily, keys, e.date, until);
      const verdict = keys.length ? compareWindows(w) : { pValue: null, verdict: "unmeasured" };
      /** @param {{ count: number, toolCalls: number }} s */
      const side = (s) => ({ ...s, per100: rate(s.count, s.toolCalls) });
      return {
        signature: e.signature,
        keys,
        date: e.date,
        before: side(w.before),
        after: side(w.after),
        partial: w.partial,
        pValue: verdict.pValue,
        verdict: verdict.verdict,
      };
    });
}

/**
 * @param {{ aggregate: any, ledger: { entries: import("./ledger.mjs").LedgerEntry[], errors: any[] } | null,
 *   ledgerGit: { checked: boolean, appliedWithoutCommit: any[] }, pluginPaths: PluginPath[], drift: any,
 *   sources: Sources, readStart: string, since: string, until: string, now: Date,
 *   home?: string, root: string }} i
 */
export function buildReport({
  aggregate,
  ledger,
  ledgerGit,
  pluginPaths,
  drift,
  sources,
  readStart,
  since,
  until,
  now,
  home,
  root,
}) {
  const entries = ledger?.entries ?? [];
  const signals = buildSignals(aggregate, pluginPaths, home);
  const clean = (/** @type {string} */ t) => redact(t, { home });
  const proposalsRaw = proposalsFrom(aggregate.auq, aggregate.edits, root);
  /** @param {any} p */
  const shape = (p) => ({
    ...p,
    header: quote(p.header, 120, { home }),
    question: quote(p.question, 300, { home }),
    answer: p.answer === null ? null : quote(p.answer, 200, { home }),
  });
  const proposals = proposalsRaw.map((p) => ({ ...shape(p), groupKey: clean(p.groupKey) }));
  const repeated = repeatedGroups(proposalsRaw).map((r) => ({ ...r, groupKey: clean(r.groupKey) }));
  const lensGaps = lensGapsFrom(aggregate.auq, aggregate.edits, root).map((g) => ({
    ...shape(g),
    editedPaths: g.editedPaths.map(clean),
  }));
  const beforeAfter = buildBeforeAfter(entries, aggregate, until);
  const artifactOf = aggregate.signalArtifacts;
  const readToolCalls = Object.values(aggregate.daily).reduce(
    (n, d) => n + /** @type {any} */ (d).toolCalls,
    0,
  );
  return {
    version: 1,
    root: redact(root, { home }).replace(/\\/g, "/"),
    generatedAt: now.toISOString(),
    since,
    readStart,
    until,
    sources: { ...sources, duplicates: aggregate.duplicates },
    drift: {
      ...drift,
      unreadableFiles: drift.unreadableFiles ?? 0,
      warning: driftWarning(drift, sources, readToolCalls),
    },
    totals: {
      sessions: aggregate.sessions,
      toolCalls: aggregate.toolCalls,
      humanTurns: aggregate.humanTurns,
      excluded: aggregate.excluded,
    },
    weeks: buildWeeks(aggregate),
    signals,
    proposals,
    repeated,
    ledger: {
      path: LEDGER_REL_PATH,
      present: ledger !== null,
      entries: entries.length,
      errors: ledger?.errors ?? [],
      gitChecked: ledgerGit.checked,
      staleOpen: staleOpen(entries, until).map((e) => ({
        signature: e.signature,
        date: e.date,
        decision: e.decision,
        ref: e.ref,
      })),
      appliedWithoutCommit: ledgerGit.appliedWithoutCommit,
      beforeAfter,
    },
    lensGaps,
    findings: buildFindings({
      signals,
      proposals,
      entries,
      beforeAfter,
      daily: aggregate.daily,
      artifactOf,
      pluginPaths,
    }),
  };
}

/**
 * Human text of up to 60 lines: warning, coverage, first 10 findings and ledger summary.
 * @param {ReturnType<typeof buildReport>} r
 */
export function renderReport(r) {
  const s = r.sources;
  const lines = [
    `Sessions report: ${r.root}`,
    `Window: ${r.since}..${r.until} (read from ${r.readStart})`,
  ];
  if (r.drift.warning) lines.push(`WARNING: ${r.drift.warning}`);
  lines.push(
    "Coverage:",
    `  transcript directories: ${s.dirs}${s.slugFallback ? " (found by cwd scan)" : ""}`,
    `  files: ${s.mainFiles} main, ${s.subagentFiles} subagent`,
    `  records analyzed: ${s.records} (${s.skippedByType} skipped by type, ${s.duplicates} duplicates)`,
    `  tool calls: ${r.totals.toolCalls.main} main, ${r.totals.toolCalls.sub} subagent`,
    `  sessions: ${r.totals.sessions}`,
  );
  lines.push(`Findings: ${r.findings.length} (showing ${Math.min(10, r.findings.length)})`);
  r.findings.slice(0, 10).forEach((f, i) => {
    const where = f.artifact ? ` ${f.artifact} [${f.origin}]` : "";
    const led = f.ledger ? ` ledger: ${f.ledger.decision}/${f.ledger.status} ${f.ledger.date}` : "";
    lines.push(
      `  ${i + 1}. ${f.kind} ${f.key} sessions=${f.sessions} count=${f.count} per100=${f.per100}${where}${led}`,
    );
  });
  const l = r.ledger;
  if (!l.present) lines.push(`Ledger: ${l.path} not found`);
  else {
    const verdicts = l.beforeAfter.map((b) => `${b.signature}=${b.verdict}`).join(", ");
    lines.push(
      `Ledger: ${l.entries} entries, ${l.errors.length} invalid, ${l.staleOpen.length} stale open, ${l.appliedWithoutCommit.length} applied without commit${l.gitChecked ? "" : " (git not checked)"}`,
      ...(verdicts ? [`  before/after: ${verdicts}`] : []),
    );
  }
  return lines.slice(0, 60).join("\n");
}
