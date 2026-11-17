/**
 * `lens-run`: builds the candidate, checks it, estimates the cost and runs both arms case by case.
 * It never changes the user's tree, index or branch: the candidate becomes a plumbing commit
 * (no ref) and each attempt runs in a disposable workspace. Nothing goes to the `aia-harness` repository.
 *
 * @module evolve/replay-io
 */
import path from "node:path";
import {
  evalsDir,
  fail,
  notRepo,
  ok,
  readCases,
  readConfig,
  usage,
  writeJson,
} from "./case-store.mjs";
import { observedCost, reusableRecords } from "./run-records.mjs";
import { harnessKey } from "./exam-schema.mjs";
import { matchesAny } from "../util/glob.mjs";
import { flagStr, gitOf } from "./pr-io.mjs";
import { addedText, lensLines, loadCandidate } from "./replay-candidate.mjs";
import { citedCases, estimateRuns, summarize } from "./replay-stats.mjs";
import { newRunId, openEventLog, runArm, writeRecordAtomic } from "./runner.mjs";
import { checkFiles } from "./static-check.mjs";
import { credentialEnv, withoutCredentials } from "./claude-io.mjs";
import { configHash } from "./trial-attempt.mjs";
const ARMS = /** @type {const} */ (["base", "cand"]);
/** @param {string} p */
const rel = (p) => p.split(path.sep).join("/");
/**
 * Exit codes: 0 ok, 1 refused or infra, 2 usage, 3 over budget, 4 not a git repository,
 * 5 a credential variable (API key, auth token, cloud-provider flag) is set and `--billing` is
 * absent (never with `--estimate`).
 * @param {{ root: string, flags: Record<string, string | boolean>, deps: import("./workspace-io.mjs").EvolveDeps }} o
 * @returns {Promise<import("./case-store.mjs").LensResult>}
 */
export async function lensRun({ root, flags, deps: depsIn }) {
  let deps = depsIn;
  const { fs } = deps;
  const estimateOnly = flags.estimate === true;
  const budget = flags.budget === undefined ? null : Number(flagStr(flags, "budget"));
  if (
    flags.budget !== undefined &&
    !(Number.isFinite(budget) && /** @type {number} */ (budget) > 0)
  ) {
    return usage("--budget must be a positive number of USD");
  }
  if (budget === null && !estimateOnly) {
    return usage("--budget=<usd> is required (use --estimate to see the cost first)");
  }
  if (flags.trials !== undefined && !["1", "2"].includes(String(flags.trials))) {
    return usage("--trials must be 1 or 2");
  }
  const billing = flags.billing;
  if (billing !== undefined && billing !== "api" && billing !== "subscription") {
    return usage("--billing must be api or subscription");
  }
  const credentials = credentialEnv(deps.env);
  if (billing === "subscription") deps = { ...deps, env: withoutCredentials(deps.env) };
  const git = gitOf(root, deps);
  if (!git.isRepo()) return notRepo(root);
  if (!estimateOnly && billing === undefined && credentials.length > 0) {
    return fail(
      "api-key-billing",
      `${credentials.join(", ")} ${credentials.length > 1 ? "are" : "is"} set: claude -p bills ${credentials.length > 1 ? "these credentials" : "that credential"}, not your subscription. Pass --billing=api to accept, or --billing=subscription to run the trials without ${credentials.length > 1 ? "them" : "it"}.`,
      5,
      { found: credentials },
    );
  }
  const cfg = readConfig(root, fs);
  if (cfg.errors.length) return fail("lens-json-invalid", cfg.errors.join("; "), 2);
  const config = cfg.config;
  const K = flags.trials === undefined ? config.runner.trials : Number(flags.trials);
  const cand = loadCandidate(git, flags);
  if ("error" in cand) return cand.error;
  const { parent, next } = cand;
  const lensGlobs = config.review.lensGlobs;
  const hasLens = [...Object.keys(parent), ...Object.keys(next)].some((p) =>
    matchesAny(p, lensGlobs),
  );
  if (!hasLens) {
    return fail(
      "lens-not-found",
      `no file in the base or the candidate harness matches review.lensGlobs (${lensGlobs.join(", ")})`,
    );
  }
  const checked = checkFiles({ parent, next, kernelExtraPaths: config.kernel.extraPaths });
  const check = {
    pass: checked.pass,
    reason: checked.reason,
    detail: checked.detail,
    warnings: checked.routingSync ? ["routing-row-stale"] : [],
  };
  if (checked.reason === "no-op") return fail("no-op", "the candidate equals the base");
  if (!checked.pass) {
    return fail("candidate-refused", `${checked.reason}: ${checked.detail ?? ""}`, 1, { check });
  }
  const candSha =
    cand.candSha ??
    git.commitTree({ parent: cand.baseSha, changes: next, message: "aia-harness lens candidate" });
  const refs = { base: cand.baseSha, cand: candSha };
  const keys = {
    base: harnessKey(git.harnessEntries(cand.baseSha)),
    cand: harnessKey(git.harnessEntries(candSha)),
  };
  const entries = readCases(root, fs).filter((c) => c.case?.status === "approved");
  const wanted = flagStr(flags, "cases")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = wanted?.find((id) => !entries.some((c) => c.id === id));
  if (unknown) return usage(`unknown approved case: ${unknown}`);
  const picked = entries.filter((c) => !wanted || wanted.includes(c.id));
  const runnable = picked.filter((c) => !c.stale && c.patchText !== null && c.expect);
  if (runnable.length === 0) {
    return fail("no-cases", "no approved case to run (a stale case needs a new approval)");
  }
  /** @type {import("./runner.mjs").CaseTask[]} */
  const tasks = runnable.map((c) => ({
    id: c.id,
    role: c.case.role,
    baseCommit: c.case.source.baseCommit,
    headCommit: c.case.source.headCommit ?? "",
    patchText: /** @type {string} */ (c.patchText),
    expect: c.expect,
    caseHash: c.case.approved.caseHash,
  }));
  // Earlier record without infra error: same harness key, case, model and config hash.
  const model = config.runner.model;
  const cfgHash = configHash(config);
  /** @type {Map<string, ReturnType<typeof reusableRecords>[number] & { arm: string }>} */
  const found = new Map();
  if (flags.fresh !== true) {
    for (const r of reusableRecords(root, fs)) {
      if (r.model !== model || r.configHash !== cfgHash || !(r.trial >= 0 && r.trial < K)) continue;
      const task = tasks.find((t) => t.id === r.caseId && t.caseHash === r.caseHash);
      for (const arm of ARMS) {
        if (task && r.harnessKey === keys[arm]) found.set(`${arm}:${task.id}:${r.trial}`, r);
      }
    }
  }
  const observed = observedCost(root, fs, model);
  const cost = {
    perRun: observed ?? config.limits.trialBudgetUsd,
    costSource: /** @type {"observed" | "cap"} */ (observed === null ? "cap" : "observed"),
  };
  const est = estimateRuns({
    cases: tasks,
    K,
    reusable: (arm, id) =>
      [...Array(K).keys()].filter((t) => found.has(`${arm}:${id}:${t}`)).length,
    ...cost,
  });
  const count = (/** @type {string} */ role) => tasks.filter((t) => t.role === role).length;
  const warnings = [
    ...cand.warnings,
    ...check.warnings,
    ...(count("clean") < 3 || count("caught") < 3 ? ["few-controls"] : []),
  ];
  const head = {
    candidate: { ref: cand.spec, sha: candSha, harnessKey: keys.cand },
    base: { ref: flagStr(flags, "base") ?? "default", sha: cand.baseSha, harnessKey: keys.base },
    check,
  };
  const costUsd = { ...cost, estimate: est.estimate };
  if (estimateOnly) {
    const cases = picked.map((c) => ({ id: c.id, role: c.case.role, stale: c.stale }));
    return ok({
      ...head,
      cases,
      runs: { toRun: est.toRun, reused: est.reused },
      costUsd,
      credentialEnv: credentials,
      warnings,
    });
  }
  const limit = /** @type {number} */ (budget);
  if (est.estimate > limit + 1e-9) {
    return fail(
      "estimate-over-budget",
      `estimated ${est.estimate} USD exceeds --budget ${limit}`,
      3,
      {
        runs: { toRun: est.toRun, reused: est.reused },
        costUsd,
      },
    );
  }
  git.ensureExclude();
  const run = freshRunId(root, fs, deps.now);
  const runDir = path.join(evalsDir(root), "runs", run);
  const events = openEventLog(runDir, fs, deps.now);
  events.append("run-start", {
    candidate: head.candidate,
    base: head.base,
    cases: tasks.map((t) => t.id),
    K,
    budgetUsd: limit,
  });
  for (const [k, r] of found) {
    const [arm, id, trial] = k.split(":");
    writeRecordAtomic(
      path.join(runDir, "trials", arm, id, trial, "record.json"),
      {
        ...r.record,
        arm,
        run,
        variant: refs[/** @type {"base" | "cand"} */ (arm)],
        reusedFrom: r.run,
      },
      fs,
    );
  }
  // Stops when the live spend plus the cost of one run passes the budget (`runArm` stops at `>=`).
  const stopAt = limit - cost.perRun + 1e-9;
  /** @type {Record<string, any>[]} */
  const records = [];
  /** @type {null | "infra" | "budget"} */
  let stop = null;
  let spent = 0;
  let reusedUsd = 0;
  const width = Math.max(1, config.limits.parallel);
  for (let i = 0; i < tasks.length && !stop; i += width) {
    const batch = tasks.slice(i, i + width);
    for (const arm of ARMS) {
      const res = await runArm({
        root,
        runDir,
        run,
        arm,
        variantRef: refs[arm],
        harnessKey: keys[arm],
        tasks: batch,
        trials: K,
        exam: config,
        budgetUsd: stopAt,
        spentUsd: spent, // live spend only: reused records never move the budget gate
        changedPaths: Object.keys(next),
        git,
        deps,
      });
      spent = res.spentUsd;
      reusedUsd += res.reusedUsd;
      records.push(...res.records);
      if (res.stop) {
        stop = res.stop;
        break;
      }
    }
  }
  events.append("run-end", { stop, spentUsd: spent, reusedUsd });
  const flat = runnable.map((c) => ({
    id: c.id,
    pr: c.case.source.pr ?? null,
    file: c.expect.file,
    lines: c.expect.lines,
  }));
  const globs = config.review.lensGlobs;
  const sum = summarize({
    cases: tasks,
    records: /** @type {any} */ (records),
    // A base harness that already cites a case counts too, not only the added text.
    cited: citedCases(`${Object.values(parent).join("\n")}\n${addedText(parent, next)}`, flat),
    lensLines: { base: lensLines(parent, globs), cand: lensLines({ ...parent, ...next }, globs) },
  });
  if (stop === "infra" && sum.cases.length === 0) {
    return fail("infra", "too many infrastructure failures; no case has both arms", 1, { run });
  }
  const agents = (/** @type {string} */ arm) => ({
    agents: [
      ...new Set(
        records
          .filter((r) => r.arm === arm && !r.infraError)
          .flatMap((r) => r.activation?.agents ?? []),
      ),
    ].sort(),
  });
  const reportFile = path.join(runDir, "report.json");
  const report = {
    run,
    ...head,
    stop,
    spentUsd: spent,
    reusedUsd,
    ...sum,
    arms: {
      base: { ...sum.arms.base, activation: agents("base") },
      cand: { ...sum.arms.cand, activation: agents("cand") },
    },
    runs: { toRun: est.toRun, reused: est.reused },
    warnings,
    reportPath: rel(path.relative(root, reportFile)),
  };
  writeJson(reportFile, report, fs);
  return ok(report);
}
/**
 * `l-<UTC>`; two `lens-run` in the same second get a suffix, so they do not share a directory.
 * @param {string} root @param {typeof import("node:fs")} fs @param {() => Date} now
 */
function freshRunId(root, fs, now) {
  const base = newRunId("lens", now());
  const dir = (/** @type {string} */ id) => path.join(evalsDir(root), "runs", id);
  let id = base;
  for (let n = 2; fs.existsSync(dir(id)); n++) id = `${base}-${n}`;
  return id;
}
