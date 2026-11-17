/**
 * Human output of the `lens-*` commands (pure). `--json` does not pass through here: the dispatch prints the JSON.
 *
 * @module evolve/replay-render
 */
/** @param {number | null | undefined} v */
const num = (v) => (typeof v === "number" ? v.toFixed(2) : "-");
/** @param {unknown} v */
const short = (v) => String(v ?? "").slice(0, 7);
/** @param {string[][]} rows @returns {string[]} aligned columns */
function table(rows) {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) =>
    r
      .map((c, i) => c.padEnd(w[i]))
      .join("  ")
      .trimEnd(),
  );
}
/** @param {Record<string, any>} j */
function renderCases(j) {
  const list = j.candidates ?? [];
  if (!list.length) return "No lens-gap candidates.";
  const rows = list.map((/** @type {any} */ c) => [
    c.pr === null ? "-" : `#${c.pr}`,
    c.key,
    `${c.sources.length} source(s)`,
    c.existingCases.map((/** @type {any} */ e) => `${e.id} (${e.status})`).join(", ") || "-",
  ]);
  return table([["PR", "KEY", "SOURCES", "CASES"], ...rows]).join("\n");
}
/** @param {Record<string, any>} j */
function renderPr(j) {
  const p = j.pr ?? {};
  const lines = [
    `#${p.number} ${p.title} (${p.state})`,
    `head ${short(p.headRefOid)}  base ${short(p.baseRefOid)}`,
  ];
  for (const c of j.comments ?? []) {
    lines.push(
      `- ${c.author} ${c.path ?? ""}:${c.line ?? c.originalLine ?? "?"} @${short(c.originalCommit)}`,
    );
  }
  return lines.join("\n");
}
/** @param {Record<string, any>} j */
function renderEstimate(j) {
  const lines = [
    `candidate ${j.candidate.ref} (${short(j.candidate.sha)})  base ${short(j.base.sha)}`,
    `check: ${j.check.pass ? "pass" : `${j.check.reason}`}`,
    `cases: ${j.cases.map((/** @type {any} */ c) => `${c.id}[${c.role}${c.stale ? ",stale" : ""}]`).join(" ")}`,
    `runs: ${j.runs.toRun} to run, ${j.runs.reused} reused`,
    `cost: ${j.costUsd.estimate.toFixed(2)} USD (${j.costUsd.perRun} per run, ${j.costUsd.costSource})`,
  ];
  return lines
    .concat((j.warnings ?? []).map((/** @type {string} */ w) => `warning: ${w}`))
    .join("\n");
}
/** @param {Record<string, any>} j */
function renderReport(j) {
  const a = j.arms;
  const lines = [
    `run ${j.run}  verdict: ${j.verdict}  stop: ${j.stop ?? "none"}  spent: ${j.spentUsd.toFixed(2)} USD`,
    `candidate ${j.candidate.ref} (${short(j.candidate.sha)})  base ${short(j.base.sha)}`,
    ...table([
      ["", "base", "cand"],
      ["recall", num(a.base.recall), num(a.cand.recall)],
      ["recall gap", num(a.base.recallGap), num(a.cand.recallGap)],
      ["recall caught", num(a.base.recallCaught), num(a.cand.recallCaught)],
      ["false alarm", num(a.base.falseAlarm), num(a.cand.falseAlarm)],
      ["findings/run", num(a.base.findings), num(a.cand.findings)],
      ["unreadable", String(a.base.unreadable), String(a.cand.unreadable)],
      ["lens lines", String(a.base.lensLines), String(a.cand.lensLines)],
      ["recall uncited", num(j.recallUncited.base), num(j.recallUncited.cand)],
    ]),
    ...table([
      ["CASE", "ROLE", "BASE", "CAND", "D", "CITED"],
      ...j.cases.map((/** @type {any} */ c) => [
        c.id,
        c.role,
        num(c.base),
        num(c.cand),
        num(c.d),
        c.cited ? "yes" : "-",
      ]),
    ]),
  ];
  for (const [name, t] of Object.entries(j.tests)) {
    const x = /** @type {any} */ (t);
    lines.push(
      `sign test ${name}: +${x.nPlus} -${x.nMinus} pImprove ${num(x.pImprove)} pWorse ${num(x.pWorse)}`,
    );
  }
  if (j.unpaired.length) lines.push(`unpaired (left out of the test): ${j.unpaired.join(", ")}`);
  if (j.recheck) lines.push(`flipped: ${j.flipped.join(", ")}. Repeat: ${j.recheck}`);
  lines.push(...(j.warnings ?? []).map((/** @type {string} */ w) => `warning: ${w}`));
  lines.push(`report: ${j.reportPath}`);
  return lines.join("\n");
}
/**
 * @param {string} cmd
 * @param {Record<string, any>} json
 * @returns {string}
 */
export function renderLens(cmd, json) {
  switch (cmd) {
    case "lens-cases":
      return renderCases(json);
    case "lens-pr":
      return renderPr(json);
    case "lens-add":
      return `case ${json.caseId} created (${json.status}) in ${json.dir}: ${json.patch.files} file(s), ${json.patch.bytes} bytes, head from ${json.headSource}${(json.warnings ?? []).map((/** @type {string} */ w) => `\nwarning: ${w}`).join("")}`;
    case "lens-approve":
      return `case ${json.caseId} ${json.status} by ${json.by}`;
    case "lens-run":
      return json.run ? renderReport(json) : renderEstimate(json);
    case "lens-help":
      return json.commands
        .map((/** @type {any} */ c) => `${[c.name, ...c.flags].join(" ")}  ${c.summary}`)
        .join("\n");
    default:
      return JSON.stringify(json, null, 2);
  }
}
