/**
 * One trial attempt: workspace with the change commit, headless review session, contamination
 * scan, findings grader, classification. Split from `runner.mjs` (retry loop and pool) to keep each file under the 350-line guard.
 *
 * @module evolve/trial-attempt
 */
import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runClaudeTrial } from "./claude-io.mjs";
import {
  LIMIT_SUBTYPES,
  classifyTrial,
  extractTrialFields,
  isContaminated,
  parseTrace,
} from "./trace.mjs";
import { FINDINGS_INSTRUCTION, buildReviewPrompt, gradeReview } from "./review-grade.mjs";
import { hasSlashAssets } from "./trial-prune.mjs";
import { addChangeCommit, createTrial, removeDir } from "./workspace-io.mjs";

/** Plugin version from `.claude-plugin/plugin.json` (the engine version); "unknown" when unreadable. */
const PLUGIN_VERSION = (() => {
  try {
    const manifest = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      ".claude-plugin",
      "plugin.json",
    );
    return String(JSON.parse(nodeFs.readFileSync(manifest, "utf8")).version ?? "unknown");
  } catch {
    return "unknown";
  }
})();

/** A findings file above this size is treated as unreadable (untrusted model output). */
const MAX_FINDINGS_BYTES = 2 * 1024 * 1024;

/** @param {unknown} v @returns {unknown} the value with object keys sorted, recursively */
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical(/** @type {any} */ (v)[k])]),
    );
  }
  return v;
}

/**
 * Hash of the settings that decide a trial's outcome: runner (without the trial count, which only
 * picks how many indexes run), turn/budget/wall limits, review and workspace. A record is reusable
 * only under the same hash.
 * @param {import("./exam-schema.mjs").ExamConfig} exam
 * @returns {string} `sha256:<hex>`
 */
export function configHash(exam) {
  const { trials: _trials, ...runner } = exam.runner;
  const { trialMaxTurns, trialBudgetUsd, trialWallSec } = exam.limits;
  const body = canonical({
    // The engine and the fixed prompt block grade the result: an upgrade must not reuse old records.
    engine: PLUGIN_VERSION,
    promptBlock: FINDINGS_INSTRUCTION,
    runner,
    limits: { trialMaxTurns, trialBudgetUsd, trialWallSec },
    review: exam.review,
    workspace: exam.workspace,
  });
  return `sha256:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`;
}

/**
 * @param {string} p
 * @param {typeof import("node:fs")} fs
 */
function realOrSelf(p, fs) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/**
 * A finding may name the workspace by the path the harness made (`raw`) or by the real one
 * (`real`); the grader strips only one, so rewrite the other into it (JSON-escaped, for Windows).
 * @param {string} text @param {string} raw @param {string} real
 */
function unifyWorkDir(text, raw, real) {
  if (raw === real) return text;
  const esc = (/** @type {string} */ s) => JSON.stringify(s).slice(1, -1);
  return text.split(esc(raw)).join(esc(real));
}

/**
 * Findings file of the workspace: a regular file (never a link out of it) of bounded size.
 * @param {string} workDir
 * @param {typeof import("node:fs")} fs
 * @returns {string | null} content, or null when absent, not a regular file or too large
 */
function readFindings(workDir, fs) {
  const file = path.join(workDir, ".aia-review", "findings.json");
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && st.size <= MAX_FINDINGS_BYTES ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * One attempt: workspace, change commit, session, contamination scan, findings grader,
 * classification. Never throws.
 * @param {{ root: string, runDir: string, run: string, arm: string, variantRef: string, harnessKey: string,
 *   task: import("./runner.mjs").CaseTask, trial: number, attempt: number, changedPaths?: string[], exam: any, git: any, deps: import("./workspace-io.mjs").EvolveDeps,
 *   getTemplate: (base: string) => Promise<{ dir: string } | { infra: string }>,
 *   events: { append: (type: string, fields?: Record<string, unknown>) => unknown },
 *   liveDirs?: Set<string> }} c `liveDirs`: workspaces alive now, for the interrupt cleanup
 * @returns {Promise<import("./runner.mjs").TrialRecord>}
 */
export async function runAttempt({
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
}) {
  const { fs } = deps;
  const dir = path.join(runDir, "trials", arm, task.id, String(trial));
  const files = {
    trace: path.join(dir, "trace.jsonl"),
    err: path.join(dir, "trace.stderr.log"),
    findings: path.join(dir, "findings.json"),
  };
  fs.mkdirSync(dir, { recursive: true });
  for (const f of Object.values(files)) fs.rmSync(f, { force: true }); // spawn appends: start clean on a retry
  /** @param {string} f */
  const rel = (f) => path.relative(root, f).split(path.sep).join("/");

  let fields = extractTrialFields([]);
  let spawnError = /** @type {string | null} */ (null);
  let wallTimeout = false;
  let sessionStarted = false; // a paid `claude -p` session ran: its unknown cost may be the cap
  let graderExit = /** @type {number | null} */ (null);
  /** @type {import("./review-grade.mjs").ReviewGrade | null} */
  let review = null;
  let findingsCopied = false;
  let contaminated = false;
  /** @type {string | null} */ let workDir = null;
  try {
    const tpl = await getTemplate(task.baseCommit);
    if ("infra" in tpl) {
      spawnError = tpl.infra;
    } else {
      workDir = createTrial({
        templateDir: tpl.dir,
        git,
        variantRef,
        lensGlobs: exam.review.lensGlobs,
        contextGlobs: exam.review.contextGlobs,
        keepPaths: changedPaths,
        deps,
      });
      liveDirs?.add(workDir);
      addChangeCommit({ dir: workDir, patchText: task.patchText, deps });
      // The child's cwd is the real path (macOS: /private/var, not /var): findings name that one.
      const cwd = realOrSelf(workDir, fs);
      const session = await runClaudeTrial({
        cwd,
        prompt: buildReviewPrompt(exam.review.prompt),
        tracePath: files.trace,
        stderrPath: files.err,
        runner: exam.runner,
        limits: exam.limits,
        slashCommands: hasSlashAssets(workDir, fs),
        deps,
      });
      spawnError = session.spawnError;
      sessionStarted = !session.spawnError;
      wallTimeout = session.wallTimeout;
      const text = fs.existsSync(files.trace) ? fs.readFileSync(files.trace, "utf8") : "";
      fields = extractTrialFields(parseTrace(text));
      contaminated = isContaminated(text, {
        sourceRoots: [...new Set([root, realOrSelf(root, fs)])],
        fixCommit: task.headCommit,
      });
      const graded =
        !spawnError &&
        !contaminated &&
        !wallTimeout &&
        fields.hasResult &&
        !fields.apiError &&
        !LIMIT_SUBTYPES.includes(/** @type {string} */ (fields.resultSubtype));
      if (graded) {
        const findingsText = readFindings(workDir, fs);
        if (findingsText !== null) {
          fs.writeFileSync(files.findings, findingsText);
          findingsCopied = true;
        }
        review = gradeReview(
          findingsText === null ? null : unifyWorkDir(findingsText, workDir, cwd),
          task.expect,
          task.role,
          {
            lineTolerance: exam.review.lineTolerance,
            minSeverity: exam.review.minSeverity,
            failAt: exam.review.failAt,
            workDir: cwd,
          },
        );
        graderExit = review.pass ? 0 : 1;
      }
    }
  } catch (e) {
    spawnError = /** @type {Error} */ (e).message;
  } finally {
    // The session and its descendants are dead here: spawnProcess kills the whole tree at exit
    // (POSIX process group; on Windows `taskkill /T`, best effort once the parent is reaped).
    if (workDir) {
      const failed = removeDir(workDir, fs);
      liveDirs?.delete(workDir);
      if (failed) events.append("error", { step: "cleanup", message: failed });
    }
  }
  const c = classifyTrial({
    fields,
    spawnError,
    wallTimeout,
    graderExit,
    contaminated,
  });
  return {
    schemaVersion: 1,
    run,
    arm,
    variant: variantRef,
    caseId: task.id,
    role: task.role,
    harnessKey,
    caseHash: task.caseHash,
    configHash: configHash(exam),
    trial,
    attempt,
    pass: c.pass,
    infraError: c.infraError,
    infraReason:
      c.infraReason && spawnError && c.infraReason !== "contaminated"
        ? `${c.infraReason}: ${spawnError}`
        : c.infraReason,
    contaminated: c.contaminated,
    resultSubtype: fields.resultSubtype,
    wallTimeout,
    costUsd: fields.costUsd,
    sessionStarted,
    turns: fields.turns,
    durationMs: fields.durationMs,
    tokens: fields.tokens,
    activation: fields.activation,
    pins: fields.pins,
    // Model configured for the trial: the key `case-store` matches when it reuses a record.
    runnerModel: exam.runner.model,
    tracePath: rel(files.trace),
    findingsPath: findingsCopied ? rel(files.findings) : null,
    review,
  };
}
