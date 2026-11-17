/**
 * Case acquisition for the lens replay: `lens-cases`, `lens-add`, `lens-approve` (and `lens-pr`,
 * in `pr-io.mjs`). Each command returns `{ code, json }`; the dispatcher prints and exits.
 * Nothing goes to the `aia-harness` repository: `gh` only reads the project's own repository.
 *
 * @module evolve/case-io
 */
import nodeFs from "node:fs";
import path from "node:path";
import { buildInvocation } from "../util/command-resolve.mjs";
import { parseLedger, LEDGER_REL_PATH } from "../sessions/ledger.mjs";
import { quote } from "../sessions/redact.mjs";
import { defaultDeps as sessionsDefaults, scanSessions } from "../sessions/scan-io.mjs";
import { caseHash, patchHash } from "./exam-schema.mjs";
import { matchesAny } from "../util/glob.mjs";
import { filterPatch } from "./harness-paths.mjs";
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
import { acquireDiff, flagStr, gitOf, lensPr } from "./pr-io.mjs";
import { runSync } from "./spawn.mjs";

export { lensPr };

const ROLES = ["gap", "caught", "clean"];
const PREFIX = { gap: "g", caught: "c", clean: "n" };
const HEAD_SOURCES = ["review-comment", "pr-head", "squash", "local"];
const CASE_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

/**
 * Real deps: `gh` goes through `buildInvocation` (PATHEXT, safe-argument list of the `.cmd`).
 * @returns {import("./pr-io.mjs").CaseDeps}
 */
export function defaultCaseDeps() {
  /** @param {string} p */
  const isFile = (p) => {
    try {
      return nodeFs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  return {
    run: (argv, o) => {
      if (argv[0] !== "gh") return runSync(argv, o);
      const inv = buildInvocation(argv, process.platform, process.env, isFile);
      if ("error" in inv) return { code: -1, stdout: "", stderr: `gh: ${inv.error}` };
      return runSync([inv.file, ...inv.args], { ...o, verbatim: inv.verbatim });
    },
    fs: nodeFs,
    env: process.env,
    platform: process.platform,
    now: () => new Date(),
  };
}

/** @param {Record<string, string | boolean>} flags */
function badRef(flags) {
  return ["base", "head"].find(
    (k) => typeof flags[k] === "string" && /** @type {string} */ (flags[k]).startsWith("-"),
  );
}

/** @param {string} d `YYYY-MM-DD` @returns {boolean} true when `d` is a real calendar date */
function roundTrips(d) {
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

/**
 * Lens gaps from the transcripts and ledger lines, grouped by PR.
 * @param {{ root: string, flags: Record<string, string | boolean>, deps: import("./pr-io.mjs").CaseDeps }} o
 * @returns {Promise<import("./case-store.mjs").LensResult>}
 */
export async function lensCases({ root, flags, deps }) {
  const since = flagStr(flags, "since");
  if (since !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !roundTrips(since)))
    return usage("--since must be YYYY-MM-DD");
  if (!gitOf(root, deps).isRepo()) return notRepo(root);
  const cfg = readConfig(root, deps.fs);
  if (cfg.errors.length) return fail("lens-json-invalid", cfg.errors.join("; "), 2);

  const report = await scanSessions(root, { since, deps: deps.sessions ?? sessionsDefaults() });
  /** @type {import("../sessions/ledger.mjs").LedgerEntry[] | null} */
  let ledger = null;
  try {
    ledger = parseLedger(deps.fs.readFileSync(path.join(root, LEDGER_REL_PATH), "utf8")).entries;
  } catch {
    // no ledger: transcripts only
  }
  if (!report && !ledger) return fail("no-sources", "no transcripts and no proposals ledger");

  /** @type {Map<string, { key: string, pr: number | null, sources: any[], existingCases: any[] }>} */
  const groups = new Map();
  /** @param {string} key @param {number | null} pr @param {any} source */
  const add = (key, pr, source) => {
    const g = groups.get(key) ?? { key, pr, sources: [], existingCases: [] };
    g.sources.push(source);
    groups.set(key, g);
  };
  for (const g of report?.lensGaps ?? []) {
    const source = { type: "lens-gap", ...g };
    if (g.prNumbers.length) for (const n of g.prNumbers) add(`pr-${n}`, Number(n), source);
    else add(`gap-${g.sessionId}@${g.ts}`, null, source);
  }
  for (const e of ledger ?? []) {
    const lens =
      e.signature.includes("lens") ||
      e.artifacts.some((a) => matchesAny(a, cfg.config.review.lensGlobs));
    if (!lens) continue;
    const source = {
      type: "ledger",
      signature: e.signature,
      date: e.date,
      artifacts: e.artifacts,
      status: e.status,
      ref: e.ref,
      reason: quote(e.reason, 300),
    };
    const prs = [...new Set([...e.reason.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1])))];
    if (prs.length) for (const n of prs) add(`pr-${n}`, n, source);
    else add(`ledger-${e.signature}`, null, source);
  }

  const cases = readCases(root, deps.fs).filter((c) => c.case);
  for (const g of groups.values()) {
    g.existingCases = cases
      .filter((c) => {
        const s = c.case.source ?? {};
        return (
          (g.pr !== null && s.pr === g.pr) ||
          g.sources.some((x) =>
            x.type === "ledger"
              ? s.ledgerSignature === x.signature
              : s.lensGap?.sessionId === x.sessionId && s.lensGap?.ts === x.ts,
          )
        );
      })
      .map((c) => ({ id: c.id, status: c.case.status, role: c.case.role }));
  }
  const candidates = [...groups.values()].sort((a, b) =>
    a.pr !== null && b.pr !== null
      ? a.pr - b.pr
      : a.pr !== null
        ? -1
        : b.pr !== null
          ? 1
          : a.key < b.key
            ? -1
            : 1,
  );
  return ok({ candidates, drift: report?.drift ?? null });
}

/**
 * Creates a `draft` case: the base..head diff without harness files in `change.patch`, and
 * `case.json`. The skill writes `expect.json`; the human approves it.
 * @param {{ root: string, flags: Record<string, string | boolean>, deps: import("./pr-io.mjs").CaseDeps }} o
 * @returns {Promise<import("./case-store.mjs").LensResult>}
 */
export async function lensAdd({ root, flags, deps }) {
  const role = flagStr(flags, "role");
  if (!role || !ROLES.includes(role)) return usage("--role=gap|caught|clean is required");
  const prFlag = flagStr(flags, "pr");
  if (prFlag !== undefined && !/^\d+$/.test(prFlag)) return usage("--pr must be a number");
  const pr = prFlag === undefined ? null : Number(prFlag);
  const patchFile = flagStr(flags, "patch");
  const want = flagStr(flags, "head-source");
  const gapFlag = flagStr(flags, "lens-gap");
  const gap = gapFlag && gapFlag.includes("@") ? gapFlag.split("@") : null;
  const idFlag = flagStr(flags, "id");
  if (badRef(flags)) return usage(`--${badRef(flags)} must not start with "-"`);
  if (patchFile && flags.head) return usage("--patch and --head exclude each other");
  if (patchFile && !flags.base) return usage("--patch needs --base");
  if (flags.head && !flags.base && pr === null) return usage("--head needs --base or --pr");
  if (!patchFile && !flags.head && pr === null)
    return usage("pass --pr, or --base with --head, or --base with --patch");
  if (want && !HEAD_SOURCES.includes(want))
    return usage(`--head-source must be one of ${HEAD_SOURCES.join(", ")}`);
  if (gapFlag && !gap) return usage("--lens-gap must be <sessionId>@<ts>");
  if (idFlag && !CASE_ID.test(idFlag)) return usage("--id must match ^[a-z0-9][a-z0-9-]{0,40}$");

  const git = gitOf(root, deps);
  if (!git.isRepo()) return notRepo(root);
  const cfg = readConfig(root, deps.fs);
  if (cfg.errors.length) return fail("lens-json-invalid", cfg.errors.join("; "), 2);
  const casesDir = path.join(evalsDir(root), "cases");
  /** @param {string} id */
  const exists = (id) => deps.fs.existsSync(path.join(casesDir, id));
  if (idFlag && exists(idFlag)) return fail("exists", `case ${idFlag} already exists`);

  /** @type {{ base: string, head: string | null, headSource: string, reviewer: string | null, diff: string }} */
  let got;
  if (patchFile) {
    /** @type {string} */
    let diff;
    try {
      diff = deps.fs.readFileSync(path.resolve(patchFile), "utf8");
    } catch {
      return usage(`cannot read the --patch file ${patchFile}`);
    }
    const base = git.revParse(`${flags.base}^{commit}`);
    if (!base) return fail("commit-unavailable", `base ${flags.base} is not a local commit`);
    got = { base, head: null, headSource: "manual-patch", reviewer: null, diff };
  } else {
    const r = acquireDiff({ root, git, deps, flags, offline: flags.offline === true, pr });
    if ("error" in r) return r.error;
    got = r;
  }

  const f = filterPatch(got.diff.endsWith("\n") || !got.diff ? got.diff : `${got.diff}\n`);
  if (f.files === 0) return fail("harness-only-change", "the diff has no file outside the harness");
  const bytes = Buffer.from(f.text);
  if (bytes.length > cfg.config.review.maxPatchBytes) {
    return fail(
      "patch-too-large",
      `${bytes.length} bytes, limit ${cfg.config.review.maxPatchBytes}`,
    );
  }
  const applied = git.applyToTree(got.base, f.text);
  if ("error" in applied) return fail("patch-does-not-apply", applied.error);

  const hash = patchHash(bytes);
  const id =
    idFlag ??
    `${/** @type {Record<string, string>} */ (PREFIX)[role]}-${pr ?? "m"}-${(got.head ?? hash.slice(7)).slice(0, 7)}`;
  if (exists(id)) return fail("exists", `case ${id} already exists`);
  const dir = path.join(casesDir, id);
  deps.fs.mkdirSync(dir, { recursive: true });
  deps.fs.writeFileSync(path.join(dir, "change.patch"), bytes);
  writeJson(
    path.join(dir, "case.json"),
    {
      schemaVersion: 1,
      id,
      type: "review-recall",
      status: "draft",
      role,
      source: {
        pr,
        baseCommit: got.base,
        headCommit: got.head,
        headSource: got.headSource,
        reviewer: got.reviewer,
        lensGap: gap ? { sessionId: gap[0], ts: gap[1] } : null,
        ledgerSignature: flagStr(flags, "ledger-signature") ?? null,
      },
      patch: { path: "change.patch", hash, files: f.files, bytes: bytes.length },
      addedAt: deps.now().toISOString(),
    },
    deps.fs,
  );
  return ok({
    caseId: id,
    dir: `.claude/evals/cases/${id}`,
    status: "draft",
    headSource: got.headSource,
    patch: { files: f.files, bytes: bytes.length },
    warnings: f.dropped.length
      ? [`dropped ${f.dropped.length} harness file(s) from the patch`]
      : [],
  });
}

/**
 * Verifies without a model and approves: the patch applies on the base, `expect.file` exists in the
 * head, the `anchor` occurs in the window and no approved case covers the same defect. On failure
 * the case stays `draft`.
 * @param {{ root: string, flags: Record<string, string | boolean>, deps: import("./pr-io.mjs").CaseDeps }} o
 * @returns {Promise<import("./case-store.mjs").LensResult>}
 */
export async function lensApprove({ root, flags, deps }) {
  const id = flagStr(flags, "case");
  if (!id) return usage("--case=<id> is required");
  const git = gitOf(root, deps);
  if (!git.isRepo()) return notRepo(root);
  const cfg = readConfig(root, deps.fs);
  if (cfg.errors.length) return fail("lens-json-invalid", cfg.errors.join("; "), 2);
  const all = readCases(root, deps.fs);
  const entry = all.find((c) => c.id === id);
  if (!entry) return usage(`case ${id} does not exist`);
  if (entry.case?.status === "retired") return fail("case-retired", `case ${id} is retired`, 1);
  /** @param {string} reason @param {string} detail */
  const refuse = (reason, detail) =>
    fail(reason, detail, 1, { caseId: id, status: "draft", refused: true, reason });

  if (entry.errors.length) return refuse("expect-invalid", entry.errors.join("; "));
  if (entry.expectText === null) return refuse("expect-invalid", "expect.json is missing");
  const c = entry.case;
  const applied = git.applyToTree(c.source.baseCommit, /** @type {string} */ (entry.patchText));
  if ("error" in applied) return refuse("patch-does-not-apply", applied.error);

  if (c.role !== "clean") {
    const e = entry.expect;
    const blob = git.blobAt(applied.tree, e.file);
    if (!blob) return refuse("file-missing", `${e.file} is not in the head`);
    /** @type {string} */
    let text;
    try {
      text = git.readBlob(blob);
    } catch {
      return refuse("expect-invalid", `${e.file} is not a file in the head`);
    }
    const lines = text.split(/\r?\n/);
    const tol = cfg.config.review.lineTolerance;
    const window = lines.slice(Math.max(0, e.lines[0] - 1 - tol), e.lines[1] + tol);
    if (!window.some((l) => l.includes(e.anchor.trim()))) {
      return refuse(
        "anchor-missing",
        `anchor not found in ${e.file} lines ${e.lines[0] - tol}-${e.lines[1] + tol}`,
      );
    }
    const twin = all.find(
      (o) =>
        o.id !== id &&
        o.case?.status === "approved" &&
        c.source.headCommit &&
        o.case.source?.headCommit === c.source.headCommit &&
        o.expect?.file === e.file &&
        o.expect.lines?.[0] <= e.lines[1] &&
        e.lines[0] <= o.expect.lines?.[1],
    );
    if (twin) return refuse("duplicate", `case ${twin.id} already covers this defect`);
  }

  const hash = caseHash({
    role: c.role,
    baseCommit: c.source.baseCommit,
    patchHash: /** @type {string} */ (entry.patchHashNow),
    expectText: entry.expectText,
  });
  const by = git.userName();
  writeJson(
    path.join(entry.dir, "case.json"),
    { ...c, status: "approved", approved: { at: deps.now().toISOString(), by, caseHash: hash } },
    deps.fs,
  );
  return ok({ caseId: id, status: "approved", by, refused: false, reason: null, caseHash: hash });
}
