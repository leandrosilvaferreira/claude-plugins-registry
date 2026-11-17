/**
 * Trial runner: event log, atomic records, one attempt, infra retry and the arm pool (spec
 * "Execution"). IO only; every edge comes in through `deps`.
 *
 * @module evolve/runner
 */
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultSpawnClaude } from "./claude-io.mjs";
import { runSync, spawnProcess } from "./spawn.mjs";
import { runAttempt } from "./trial-attempt.mjs";
import { createTemplate, removeDir } from "./workspace-io.mjs";

/**
 * @typedef {import("./workspace-io.mjs").EvolveDeps} EvolveDeps
 * @typedef {object} CaseTask
 * @property {string} id
 * @property {"gap" | "caught" | "clean"} role
 * @property {string} baseCommit
 * @property {string} headCommit commit of the reviewed change, for the contamination scan
 * @property {string} patchText `change.patch`, line endings already normalized to `\n`
 * @property {import("./review-grade.mjs").Expectation} expect
 * @property {string} caseHash
 * @typedef {Record<string, any>} TrialRecord
 */

/** Workspaces (templates and trials) alive now, so an interrupted run can remove them. */
const liveDirs = new Set();

/**
 * Removes every live workspace; synchronous, so it also works inside a process `exit` handler.
 * @param {typeof nodeFs} fs
 */
export function removeLiveWorkspaces(fs) {
  for (const dir of [...liveDirs]) {
    removeDir(dir, fs);
    liveDirs.delete(dir);
  }
}

/** @returns {string[]} workspace paths alive now */
export function liveWorkspaces() {
  return [...liveDirs];
}

/**
 * What a record adds to the spent total: its cost; the whole `trialBudgetUsd` cap when the cost is
 * unknown and a session started (a wall timeout or a crash may have burned the cap); 0 when no
 * session started (`sessionStarted: false`: spawn, template or setup failure). Records from before
 * the field existed keep the cap.
 * @param {{ costUsd?: unknown, sessionStarted?: boolean }} record
 * @param {{ trialBudgetUsd: number }} limits
 * @returns {number}
 */
export function chargeOf(record, limits) {
  if (typeof record.costUsd === "number" && Number.isFinite(record.costUsd)) return record.costUsd;
  return record.sessionStarted === false ? 0 : limits.trialBudgetUsd;
}

/** @returns {EvolveDeps} */
export function defaultDeps() {
  /** @type {EvolveDeps} */
  const deps = {
    run: runSync,
    spawnProcess,
    spawnClaude: (o) => defaultSpawnClaude(o, deps),
    fs: nodeFs,
    env: process.env,
    platform: process.platform,
    tmpdir: os.tmpdir(),
    now: () => new Date(),
    isFile: (p) => {
      try {
        return nodeFs.statSync(p).isFile();
      } catch {
        return false;
      }
    },
  };
  return deps;
}

/**
 * @param {"lens"} kind
 * @param {Date} now
 * @returns {string} e.g. `l-20261117T120000Z`
 */
export function newRunId(kind, now) {
  return `${{ lens: "l" }[kind]}-${now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")}`;
}

/**
 * Append-only `events.jsonl`. `seq` continues from the last event when the log is reopened.
 * @param {string} runDir
 * @param {typeof nodeFs} fs
 * @param {() => Date} [now]
 */
export function openEventLog(runDir, fs, now = () => new Date()) {
  const file = path.join(runDir, "events.jsonl");
  fs.mkdirSync(runDir, { recursive: true });
  /** @returns {Record<string, any>[]} */
  const read = () => {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return []; // line cut by a crash
        }
      });
  };
  let seq = read().reduce((m, e) => Math.max(m, Number(e.seq) || 0), 0);
  return {
    /** @param {string} type @param {Record<string, unknown>} [fields] */
    append(type, fields = {}) {
      const event = {
        seq: ++seq,
        ts: now().toISOString(),
        run: path.basename(runDir),
        type,
        ...fields,
      };
      // A line cut by a crash has no trailing newline: end it so the new event stands alone.
      let prefix = "";
      try {
        const text = fs.readFileSync(file, "utf8");
        if (text && !text.endsWith("\n")) prefix = "\n";
      } catch {
        // no log yet
      }
      fs.appendFileSync(file, `${prefix}${JSON.stringify(event)}\n`);
      return event;
    },
    read,
  };
}

/**
 * Temporary file in the same directory, then `renameSync`: a record is whole or absent.
 * @param {string} file
 * @param {unknown} record
 * @param {typeof import("node:fs")} fs
 */
export function writeRecordAtomic(file, record, fs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * Runs `trials` attempts of each case for one arm; every record carries `harnessKey`. At most `limits.parallel` trials overlap;
 * one template per base commit; a trial with a `record.json` is not rerun; infra repeats up to
 * `infraRetries`, then the record keeps `infraError: true`. `spentUsd` in and out is the running
 * live spend; records copied from an earlier run (`reusedFrom`) count in `reusedUsd` only.
 * @param {{ root: string, runDir: string, run: string, arm: string, variantRef: string, harnessKey: string, tasks: CaseTask[],
 *   trials: number, changedPaths?: string[], exam: any, budgetUsd?: number, spentUsd?: number, git: any, deps: EvolveDeps }} o
 * @returns {Promise<{ records: TrialRecord[], spentUsd: number, reusedUsd: number, stop: null | "infra" | "budget" }>}
 */
export async function runArm({
  root,
  runDir,
  run,
  arm,
  variantRef,
  harnessKey,
  tasks,
  trials,
  changedPaths,
  exam,
  budgetUsd,
  spentUsd = 0,
  git,
  deps,
}) {
  const { fs } = deps;
  const events = openEventLog(runDir, fs, deps.now);
  const units = tasks.flatMap((task) =>
    Array.from({ length: trials }, (_, trial) => ({ task, trial })),
  );
  /** @type {Map<string, Promise<{ dir: string } | { infra: string }>>} */
  const templates = new Map();
  /** @param {string} base */
  const getTemplate = (base) => {
    let p = templates.get(base);
    if (!p) {
      // Register the directory the moment it exists: an interrupt during setup must still remove it.
      /** @type {string[]} */
      const created = [];
      const tplFs = Object.create(fs, {
        mkdtempSync: {
          value: (/** @type {any[]} */ ...a) => {
            const d = /** @type {any} */ (fs).mkdtempSync(...a);
            created.push(d);
            liveDirs.add(d);
            return d;
          },
        },
      });
      p = createTemplate({ git, base, srcRoot: root, exam, deps: { ...deps, fs: tplFs } })
        .catch((/** @type {Error} */ e) => ({ infra: `template: ${e.message}` }))
        .then((r) => {
          for (const d of created) {
            if ("dir" in r && d === r.dir) continue;
            removeDir(d, fs); // a rejection skipped createTemplate's own cleanup
            liveDirs.delete(d);
          }
          if ("infra" in r) templates.delete(base); // the next attempt builds it again
          return r;
        });
      templates.set(base, p);
    }
    return p;
  };
  const armEvent = { arm, variant: variantRef, caseIds: tasks.map((t) => t.id), trials };
  let spent = spentUsd;
  let reusedUsd = 0;
  events.append("arm-start", { ...armEvent, spentUsd: spent });
  /** @type {(TrialRecord | undefined)[]} */
  const records = [];
  /** @type {null | "infra" | "budget"} */
  let stop = null;
  let infraUnits = 0;
  let next = 0;
  const maxInfraUnits = exam.limits.maxInfraShare * units.length;

  /** @param {number} i */
  async function runUnit(i) {
    const { task, trial } = units[i];
    const recordFile = path.join(runDir, "trials", arm, task.id, String(trial), "record.json");
    if (fs.existsSync(recordFile)) {
      try {
        const existing = JSON.parse(fs.readFileSync(recordFile, "utf8"));
        // A reused record (copied from an earlier run) is not live spend: it never moves the budget.
        if (existing.reusedFrom) reusedUsd += chargeOf(existing, exam.limits);
        else spent += chargeOf(existing, exam.limits);
        return existing;
      } catch {
        // torn or unreadable record: run the trial again
      }
    }
    if (budgetUsd != null && spent >= budgetUsd) {
      stop = "budget"; // only a live run needs budget: reused records above never reach here
      return undefined;
    }
    for (let attempt = 1; ; attempt++) {
      const record = await runAttempt({
        root,
        runDir,
        run,
        arm,
        variantRef,
        harnessKey,
        task,
        trial,
        attempt,
        changedPaths,
        exam,
        git,
        deps,
        getTemplate,
        events,
        liveDirs,
      });
      spent += chargeOf(record, exam.limits);
      // A retry is a new paid session: stop retrying once the budget is gone.
      const exhausted = budgetUsd != null && spent >= budgetUsd;
      const final = !record.infraError || attempt > exam.limits.infraRetries || exhausted;
      if (final) writeRecordAtomic(recordFile, record, fs);
      events.append("trial", {
        arm,
        caseId: task.id,
        trial,
        attempt,
        pass: record.pass,
        infraError: record.infraError,
        costUsd: record.costUsd,
        recordPath: path.relative(root, recordFile).split(path.sep).join("/"),
      });
      if (final) return record;
    }
  }

  async function worker() {
    while (!stop) {
      const i = next++;
      if (i >= units.length) return;
      const record = await runUnit(i);
      if (!record) return;
      records[i] = record;
      if (record.infraError && ++infraUnits > maxInfraUnits) stop = "infra";
    }
  }

  try {
    const width = Math.max(1, Math.min(exam.limits.parallel, units.length));
    await Promise.all(Array.from({ length: width }, worker));
  } finally {
    for (const p of templates.values()) {
      const t = await p; // never rejects: getTemplate turns a rejection into `{ infra }`
      const failed = "dir" in t ? removeDir(t.dir, fs) : null;
      if ("dir" in t) liveDirs.delete(t.dir);
      if (failed) events.append("error", { step: "cleanup", message: failed });
    }
    events.append("arm-end", { ...armEvent, spentUsd: spent });
  }
  return { records: records.filter((r) => r !== undefined), spentUsd: spent, reusedUsd, stop };
}
