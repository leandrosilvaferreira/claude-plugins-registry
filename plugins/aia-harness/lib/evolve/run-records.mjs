/**
 * Run records of earlier `lens-run` executions: the mean observed cost and the records a new run
 * may reuse. IO edge: `fs` comes in as a parameter.
 *
 * @module evolve/run-records
 */
import path from "node:path";
import { evalsDir } from "./case-store.mjs";
import { parseJsonText } from "./exam-schema.mjs";

const COST_WINDOW = 30;

/** @param {unknown} v */
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * @param {string} root @param {typeof import("node:fs")} fs
 * @returns {{ run: string, arm: string, caseId: string, trial: string, record: any }[]}
 *   `record.json` records in run order (run id, arm, case, trial)
 */
function listRecords(root, fs) {
  /** @param {string} d @returns {string[]} */
  const dirs = (d) => {
    try {
      return fs
        .readdirSync(d, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  };
  const runsDir = path.join(evalsDir(root), "runs");
  const out = [];
  for (const run of dirs(runsDir)) {
    for (const arm of dirs(path.join(runsDir, run, "trials"))) {
      for (const caseId of dirs(path.join(runsDir, run, "trials", arm))) {
        const caseDir = path.join(runsDir, run, "trials", arm, caseId);
        for (const trial of dirs(caseDir)) {
          try {
            const record = parseJsonText(
              fs.readFileSync(path.join(caseDir, trial, "record.json"), "utf8"),
            );
            if (isObj(record)) out.push({ run, arm, caseId, trial, record });
          } catch {
            // unreadable record: not evidence
          }
        }
      }
    }
  }
  return out;
}

/**
 * Runner model of a record. `runnerModel` is the replay field; `pins.model` is the fallback
 * for old records.
 * @param {any} rec @returns {string | null}
 */
const recordModel = (rec) => rec.runnerModel ?? rec.pins?.model ?? null;

/**
 * Valid attempt: no infra error, no contamination and not copied from another run (`reusedFrom`),
 * so a copy neither weighs twice in the mean cost nor becomes a source of reuse.
 * @param {any} rec
 */
const isValid = (rec) => !rec.infraError && !rec.contaminated && !rec.reusedFrom;

/**
 * Mean cost (USD) of the last 30 valid records of one model; unknown cost (`null`) is skipped.
 * @param {string} root @param {typeof import("node:fs")} fs @param {string} model
 * @returns {number | null} `null` without records (the caller uses the `trialBudgetUsd` cap)
 */
export function observedCost(root, fs, model) {
  const costs = listRecords(root, fs)
    .filter(({ record }) => isValid(record) && recordModel(record) === model)
    .map(({ record }) => record.costUsd)
    .filter((/** @type {unknown} */ n) => typeof n === "number" && Number.isFinite(n))
    .slice(-COST_WINDOW);
  return costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null;
}

/**
 * Valid records with `harnessKey`, `caseHash` and `configHash` (an old record without it is not
 * reusable); the caller filters by arm key, case, model, config hash and trial index.
 * @param {string} root @param {typeof import("node:fs")} fs
 * @returns {{ run: string, arm: string, caseId: string, trial: number, harnessKey: string,
 *   caseHash: string, configHash: string, model: string | null, costUsd: number | null, record: any }[]}
 */
export function reusableRecords(root, fs) {
  return listRecords(root, fs)
    .filter(
      ({ record }) =>
        isValid(record) &&
        typeof record.harnessKey === "string" &&
        typeof record.caseHash === "string" &&
        typeof record.configHash === "string",
    )
    .map(({ run, arm, caseId, trial, record }) => ({
      run,
      arm,
      caseId,
      trial: Number.isInteger(record.trial) ? record.trial : Number(trial),
      harnessKey: record.harnessKey,
      caseHash: record.caseHash,
      configHash: record.configHash,
      model: recordModel(record),
      costUsd: typeof record.costUsd === "number" ? record.costUsd : null,
      record,
    }));
}
