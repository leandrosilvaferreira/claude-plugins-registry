/**
 * Replay statistics: pure. Per-case rates, exact sign test, verdict, cited cases, run estimate.
 * Formulas: docs/superpowers/specs/2026-11-17-review-lens-exam-design-contracts.md, section 7.
 */

const ALPHA = 0.05;
const EPS = 1e-12;
/** The candidate may not report more than this factor of the base mean findings per case and still be `improves`. */
const MAX_FINDINGS_GROWTH = 1.5;

/**
 * @typedef {object} TrialRecord
 * @property {string} caseId
 * @property {"base" | "cand"} arm
 * @property {number} [trial] Trial index
 * @property {boolean} pass
 * @property {boolean} [infraError]
 * @property {boolean} [contaminated]
 * @property {{ findings?: number, unreadable?: boolean }} [review]
 */

/**
 * @typedef {object} CaseRate
 * @property {number | null} base Pass rate in the base arm; null when no valid trial
 * @property {number | null} cand
 * @property {number} kBase Valid trials
 * @property {number} kCand
 */

/** A trial counts only without infra failure and contamination. */
/** @param {TrialRecord | null | undefined} r */
const isValid = (r) => !!r && !r.infraError && !r.contaminated;

/** @param {number[]} a */
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

/**
 * Pass rate per case and arm over valid trials.
 * @param {TrialRecord[]} records
 * @returns {Map<string, CaseRate>}
 */
export function caseRates(records) {
  /** @type {Map<string, { base: number[], cand: number[] }>} */
  const acc = new Map();
  for (const r of records ?? []) {
    if (!isValid(r) || (r.arm !== "base" && r.arm !== "cand")) continue;
    const e = acc.get(r.caseId) ?? { base: [], cand: [] };
    e[r.arm].push(r.pass ? 1 : 0);
    acc.set(r.caseId, e);
  }
  /** @type {Map<string, CaseRate>} */
  const out = new Map();
  for (const [id, e] of acc) {
    out.set(id, {
      base: mean(e.base),
      cand: mean(e.cand),
      kBase: e.base.length,
      kCand: e.cand.length,
    });
  }
  return out;
}

/**
 * Exact one-sided sign test, binomial with p = 1/2.
 * pImprove = P(X >= nPlus), pWorse = P(X >= nMinus), X ~ Bin(n, 1/2). n = 0 gives 1 and 1.
 * @param {number} nPlus
 * @param {number} nMinus
 * @returns {{ pImprove: number, pWorse: number }}
 */
export function signTest(nPlus, nMinus) {
  const n = nPlus + nMinus;
  if (n === 0) return { pImprove: 1, pWorse: 1 };
  // Row of C(n,i)/2^n by repeated halving: no overflow for any n.
  let row = [1];
  for (let step = 0; step < n; step++) {
    const next = new Array(row.length + 1).fill(0);
    for (let i = 0; i < row.length; i++) {
      next[i] += row[i] / 2;
      next[i + 1] += row[i] / 2;
    }
    row = next;
  }
  /** @param {number} k */
  const tail = (k) => row.slice(k).reduce((x, y) => x + y, 0);
  return { pImprove: tail(nPlus), pWorse: tail(nMinus) };
}

/**
 * @typedef {object} CaseRow
 * @property {string} id
 * @property {"gap" | "caught" | "clean"} role
 * @property {boolean} cited
 * @property {number} base
 * @property {number} cand
 * @property {number} d
 */

/**
 * @typedef {object} SummarizeInput
 * @property {{ id: string, role: "gap" | "caught" | "clean" }[]} cases Approved cases of the run
 * @property {TrialRecord[]} records
 * @property {Iterable<string>} [cited] Ids of cited cases
 * @property {{ base?: number, cand?: number }} [lensLines]
 */

/**
 * Builds the report core: arms, sign tests, verdict, per-case table.
 * @param {SummarizeInput} input
 */
export function summarize({ cases, records, cited, lensLines }) {
  const citedSet = new Set(cited ?? []);
  const rates = caseRates(records);
  /** @type {string[]} */
  const unpaired = [];
  /** @type {CaseRow[]} */
  const rows = [];
  for (const c of cases ?? []) {
    const r = rates.get(c.id);
    if (!r || r.kBase < 1 || r.kCand < 1) {
      unpaired.push(c.id);
      continue;
    }
    const base = /** @type {number} */ (r.base);
    const cand = /** @type {number} */ (r.cand);
    const row = { id: c.id, role: c.role, cited: citedSet.has(c.id), base, cand, d: cand - base };
    rows.push(row);
  }

  const positives = rows.filter((r) => r.role === "gap" || r.role === "caught");
  const clean = rows.filter((r) => r.role === "clean");
  /** @param {CaseRow[]} list */
  const count = (list) => ({
    nPlus: list.filter((r) => r.d > EPS).length,
    nMinus: list.filter((r) => r.d < -EPS).length,
  });
  /** @param {CaseRow[]} list */
  const test = (list) => {
    const c = count(list);
    return { ...c, ...signTest(c.nPlus, c.nMinus) };
  };
  const tests = { positives: test(positives), clean: test(clean) };

  /**
   * @param {CaseRow[]} list
   * @param {"base" | "cand"} a
   */
  const recall = (list, a) => mean(list.map((r) => r[a]));
  const paired = new Set(rows.map((r) => r.id));
  /** @param {"base" | "cand"} a */
  const arm = (a) => {
    const recs = (records ?? []).filter((r) => isValid(r) && r.arm === a && paired.has(r.caseId));
    return {
      recall: recall(positives, a),
      recallGap: recall(
        positives.filter((r) => r.role === "gap"),
        a,
      ),
      recallCaught: recall(
        positives.filter((r) => r.role === "caught"),
        a,
      ),
      falseAlarm: mean(clean.map((r) => 1 - r[a])),
      findings: mean(recs.map((r) => Number(r.review?.findings) || 0)),
      unreadable: recs.filter((r) => r.review?.unreadable === true).length,
      lensLines: lensLines?.[a] ?? null,
    };
  };

  const uncited = positives.filter((r) => !r.cited);
  const recallUncited = { base: recall(uncited, "base"), cand: recall(uncited, "cand") };

  const regressed =
    rows.some((r) => (r.role === "caught" || r.role === "clean") && r.d < -EPS) ||
    tests.positives.pWorse < ALPHA;
  const armBase = arm("base");
  const armCand = arm("cand");
  // Precision guard: a base mean below 1 is floored to 1, so a base that reports nothing does not
  // make every finding of the candidate count as growth.
  const noisier =
    armBase.findings !== null &&
    armCand.findings !== null &&
    armCand.findings > MAX_FINDINGS_GROWTH * Math.max(armBase.findings, 1);
  const verdict = !rows.length
    ? "insufficient"
    : regressed
      ? "regresses"
      : rows.every((r) => Math.abs(r.d) <= EPS)
        ? "no-change"
        : tests.positives.pImprove < ALPHA
          ? noisier
            ? "noisier"
            : "improves"
          : "gains-unconfirmed";

  const flipped = rows.filter((r) => Math.abs(r.d) > EPS).map((r) => r.id);
  const k1 = [...rates.values()].every((r) => r.kBase <= 1 && r.kCand <= 1);
  const recheck = flipped.length && k1 ? `lens-run --cases=${flipped.join(",")} --trials=2` : null;

  return {
    arms: { base: armBase, cand: armCand },
    tests,
    verdict,
    recallUncited,
    cases: rows,
    unpaired,
    flipped,
    recheck,
  };
}

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Cases cited by the text a candidate added to the harness: `#<pr>` (word boundary),
 * the expected file bare, or `file:<n>` with n inside the window.
 * @param {string} addedText
 * @param {{ id: string, pr?: number | null, file?: string, lines?: number[] }[]} cases
 * @returns {Set<string>}
 */
export function citedCases(addedText, cases) {
  /** @type {Set<string>} */
  const out = new Set();
  const text = typeof addedText === "string" ? addedText : "";
  for (const c of cases ?? []) {
    if (Number.isInteger(c.pr) && new RegExp(`#${c.pr}\\b`).test(text)) {
      out.add(c.id);
      continue;
    }
    if (typeof c.file !== "string" || c.file === "") continue;
    const [s = 0, e = -1] = c.lines ?? [];
    const re = new RegExp(`(?<![\\w/.-])${escapeRe(c.file)}(?![\\w/-])(?::(\\d+))?`, "g");
    for (const m of text.matchAll(re)) {
      if (m[1] === undefined) {
        out.add(c.id);
        break;
      }
      const n = Number(m[1]);
      if (n >= s && n <= e) {
        out.add(c.id);
        break;
      }
    }
  }
  return out;
}

/**
 * Run count and cost estimate before spending.
 * @param {object} input
 * @param {(string | { id: string })[]} input.cases
 * @param {number} input.K Trials per case and arm
 * @param {((arm: "base" | "cand", caseId: string) => number) | { base?: Record<string, number>, cand?: Record<string, number> }} input.reusable
 * @param {number} input.perRun USD per run
 * @param {"observed" | "cap"} input.costSource
 */
export function estimateRuns({ cases, K, reusable, perRun, costSource }) {
  /**
   * @param {"base" | "cand"} arm
   * @param {string} id
   */
  const reuse = (arm, id) => {
    const n = typeof reusable === "function" ? reusable(arm, id) : reusable?.[arm]?.[id];
    return Math.min(K, Math.max(0, Number(n) || 0));
  };
  let toRun = 0;
  let reused = 0;
  for (const c of cases ?? []) {
    const id = typeof c === "string" ? c : c.id;
    for (const arm of /** @type {const} */ (["base", "cand"])) {
      const r = reuse(arm, id);
      reused += r;
      toRun += K - r;
    }
  }
  return { toRun, reused, perRun, costSource, estimate: toRun * perRun };
}
