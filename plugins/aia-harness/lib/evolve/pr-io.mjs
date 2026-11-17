/**
 * `gh` and git edge for the review cases: PR context (`lens-pr`) and the choice of head commit
 * and diff (`lens-add`). It only reads the project's own repository, and only when the user runs
 * the command. `deps.run` is a parameter: tests inject a fake `gh`.
 *
 * @module evolve/pr-io
 */
import { quote } from "../sessions/redact.mjs";
import { cleanGitEnv, createGitIO } from "./git-io.mjs";
import { fail, notRepo, ok, usage } from "./case-store.mjs";

/**
 * @typedef {{
 *   run: import("./git-io.mjs").RunFn, fs: typeof import("node:fs"),
 *   env: Record<string, string | undefined>, platform: string, now: () => Date,
 *   sessions?: import("../sessions/scan-io.mjs").SessionsDeps,
 * }} CaseDeps
 * @typedef {ReturnType<typeof createGitIO>} GitIO
 */

const SHA40 = /^[0-9a-f]{40}$/i;
const PR_FIELDS = "number,title,state,baseRefName,baseRefOid,headRefOid,mergeCommit,commits";

/** @param {string} root @param {CaseDeps} deps @returns {GitIO} */
export const gitOf = (root, deps) =>
  createGitIO({ root, run: deps.run, env: deps.env, fs: deps.fs });

/** @param {Record<string, string | boolean>} flags @param {string} key @returns {string | undefined} */
export const flagStr = (flags, key) => (typeof flags[key] === "string" ? flags[key] : undefined);

/**
 * `gh` without a shell; `code` is -1 when the binary does not exist.
 * @param {CaseDeps} deps @param {string} root @param {string[]} args
 */
function gh(deps, root, args) {
  return deps.run(["gh", ...args], { cwd: root, env: { ...deps.env, GH_PROMPT_DISABLED: "1" } });
}

/**
 * Parses each top-level JSON value and joins the arrays: `gh api --paginate` prints one array per page.
 * @param {string} text @returns {any[]}
 */
export function parseJsonPages(text) {
  const out = [];
  let depth = 0;
  let inStr = false;
  let esc = false;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "[" || ch === "{") {
      if (depth++ === 0) start = i;
    } else if ((ch === "]" || ch === "}") && --depth === 0) {
      const v = JSON.parse(text.slice(start, i + 1));
      if (Array.isArray(v)) out.push(...v);
      else out.push(v);
    }
  }
  return out;
}

/**
 * Remote `origin` on github.com. shortcut: GitHub Enterprise Server is out; widen when asked.
 * @param {string} root @param {CaseDeps} deps
 * @returns {string | null} refusal reason, or null
 */
function githubRefusal(root, deps) {
  const r = deps.run(["git", "remote", "get-url", "origin"], {
    cwd: root,
    env: cleanGitEnv(deps.env),
  });
  const url = r.code === 0 ? r.stdout.trim() : "";
  if (!url) return "no origin remote";
  const host = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/]/i.exec(url)?.[1] ?? "";
  return host.toLowerCase() === "github.com" ? null : `origin is not on github.com (${host})`;
}

/**
 * @param {string} root @param {CaseDeps} deps
 * @returns {{ nwo: string } | { error: import("./case-store.mjs").LensResult }}
 */
export function loadRepo(root, deps) {
  const why = githubRefusal(root, deps);
  if (why) return { error: fail("not-github", why) };
  const r = gh(deps, root, ["repo", "view", "--json", "nameWithOwner"]);
  if (r.code !== 0) return { error: fail("gh-unavailable", r.stderr.trim() || "gh failed") };
  try {
    const nwo = JSON.parse(r.stdout).nameWithOwner;
    if (typeof nwo === "string" && nwo.includes("/")) return { nwo };
  } catch {
    // falls through to the refusal below
  }
  return { error: fail("gh-unavailable", "gh repo view returned no nameWithOwner") };
}

/**
 * PR context and review comments. The comment text goes through `quote`.
 * @param {string} root @param {CaseDeps} deps @param {number} n
 */
export function loadPr(root, deps, n) {
  const repo = loadRepo(root, deps);
  if ("error" in repo) return repo;
  const view = gh(deps, root, ["pr", "view", String(n), "--json", PR_FIELDS]);
  if (view.code !== 0) {
    const notFound = /could not resolve|no pull requests? found|not found/i.test(view.stderr);
    return {
      error: fail(notFound ? "pr-not-found" : "gh-unavailable", view.stderr.trim() || "gh failed"),
    };
  }
  const cm = gh(deps, root, ["api", "--paginate", `repos/${repo.nwo}/pulls/${n}/comments`]);
  if (cm.code !== 0) return { error: fail("gh-unavailable", cm.stderr.trim() || "gh api failed") };
  try {
    const v = JSON.parse(view.stdout);
    const raw = parseJsonPages(cm.stdout);
    return {
      nwo: repo.nwo,
      pr: {
        number: v.number,
        title: quote(String(v.title ?? ""), 200),
        state: v.state,
        baseRefName: v.baseRefName,
        baseRefOid: v.baseRefOid,
        headRefOid: v.headRefOid,
        mergeCommit: v.mergeCommit?.oid ?? null,
      },
      oids: /** @type {string[]} */ ((v.commits ?? []).map((/** @type {any} */ c) => c.oid)),
      comments: raw.map((c) => ({
        id: c.id,
        author: c.user?.login ?? null,
        path: c.path ?? null,
        line: c.line ?? null,
        startLine: c.start_line ?? null,
        originalLine: c.original_line ?? null,
        originalCommit: c.original_commit_id ?? null,
        body: quote(String(c.body ?? ""), 600),
        createdAt: c.created_at ?? null,
      })),
    };
  } catch (e) {
    return {
      error: fail(
        "gh-unavailable",
        `gh returned invalid JSON: ${/** @type {Error} */ (e).message}`,
      ),
    };
  }
}

/**
 * @param {{ root: string, flags: Record<string, string | boolean>, deps: CaseDeps }} o
 * @returns {Promise<import("./case-store.mjs").LensResult>}
 */
export async function lensPr({ root, flags, deps }) {
  const n = flagStr(flags, "pr");
  if (!n || !/^\d+$/.test(n)) return usage("--pr=<number> is required");
  const git = gitOf(root, deps);
  if (!git.isRepo()) return notRepo(root);
  const ctx = loadPr(root, deps, Number(n));
  if ("error" in ctx) return ctx.error;
  return ok({
    pr: ctx.pr,
    comments: ctx.comments,
    commits: ctx.oids.map((oid) => ({ oid, local: git.hasCommit(oid) })),
  });
}

/**
 * Object present, or fetched (sha, then `pull/<n>/head`) when the network is allowed.
 * `hasCommit` decides success, not the `fetch` exit code.
 * @param {GitIO} git @param {string} sha @param {boolean} offline @param {number | null} pr
 */
function ensureCommit(git, sha, offline, pr) {
  if (git.hasCommit(sha)) return true;
  if (offline || !SHA40.test(sha)) return false;
  for (const spec of [sha, ...(pr === null ? [] : [`pull/${pr}/head`])]) {
    git.fetch(spec);
    if (git.hasCommit(sha)) return true;
  }
  return false;
}

const unavailable = (/** @type {string} */ d) => ({ error: fail("commit-unavailable", d) });

/**
 * Chooses base, head and raw diff in the spec order: reviewer comment, PR head, squash;
 * an explicit `--head` counts as `local`. Missing object: fetch, then `compare-api`.
 * The reviewer comment is exclusive when it exists: falling back to the PR head would give another state.
 * @param {{ root: string, git: GitIO, deps: CaseDeps, flags: Record<string, string | boolean>,
 *   offline: boolean, pr: number | null }} o
 * @returns {{ error: import("./case-store.mjs").LensResult } | { base: string, head: string,
 *   headSource: string, reviewer: string | null, diff: string }}
 */
export function acquireDiff({ root, git, deps, flags, offline, pr }) {
  const want = flagStr(flags, "head-source");
  const explicitHead = flagStr(flags, "head");
  const explicitBase = flagStr(flags, "base");
  /** @type {any} */
  let ctx = null;
  const needCtx = () => {
    if (ctx) return null;
    if (offline) return "offline: the PR context needs gh";
    if (pr === null) return "no PR number: pass --pr or --base with --head";
    const c = loadPr(root, deps, pr);
    if ("error" in c) return `${c.error.json.error}: ${c.error.json.detail}`;
    ctx = c;
    return null;
  };

  /** @type {{ sha: string, source: string, reviewer?: string | null }[]} */
  let cands;
  if (explicitHead) {
    cands = [
      { sha: git.revParse(`${explicitHead}^{commit}`) ?? explicitHead, source: want ?? "local" },
    ];
  } else {
    const why = needCtx();
    if (why) return unavailable(why);
    const first = [...ctx.comments]
      .filter((/** @type {any} */ c) => c.originalCommit)
      .sort((/** @type {any} */ a, /** @type {any} */ b) =>
        String(a.createdAt).localeCompare(String(b.createdAt)),
      )[0];
    const all = [
      ...(first
        ? [{ sha: first.originalCommit, source: "review-comment", reviewer: first.author }]
        : []),
      ...(first && !want ? [] : [{ sha: ctx.pr.headRefOid, source: "pr-head" }]),
      ...(first && !want
        ? []
        : ctx.pr.mergeCommit
          ? [{ sha: ctx.pr.mergeCommit, source: "squash" }]
          : []),
    ];
    cands = want ? all.filter((c) => c.source === want) : all;
    if (!cands.length) return unavailable(`the PR has no ${want ?? "head"} commit`);
  }

  const found = cands.find((c) => ensureCommit(git, c.sha, offline, pr));
  if (!found) {
    // Head missing with base present: diff through the API (no binaries).
    if (!offline) {
      const why = explicitBase ? null : needCtx();
      const baseRef = explicitBase ?? ctx?.pr.baseRefOid;
      const base =
        why || !baseRef
          ? null
          : ensureCommit(git, baseRef, offline, pr) && git.revParse(`${baseRef}^{commit}`);
      const repo = ctx ?? loadRepo(root, deps);
      if (base && !("error" in repo)) {
        const r = gh(deps, root, [
          "api",
          "-H",
          "Accept: application/vnd.github.diff",
          `repos/${repo.nwo}/compare/${base}...${cands[0].sha}`,
        ]);
        if (r.code === 0 && r.stdout.trim()) {
          return {
            base,
            head: cands[0].sha,
            headSource: "compare-api",
            reviewer: cands[0].reviewer ?? null,
            diff: r.stdout,
          };
        }
      }
    }
    return unavailable(`commit ${cands[0].sha} is not available${offline ? " (--offline)" : ""}`);
  }

  const head = git.revParse(`${found.sha}^{commit}`) ?? found.sha;
  /** @type {string | null} */
  let base = null;
  if (explicitBase)
    base = ensureCommit(git, explicitBase, offline, pr)
      ? git.revParse(`${explicitBase}^{commit}`)
      : null;
  else if (found.source === "squash") base = git.revParse(`${head}^1`);
  else {
    const why = needCtx();
    if (why) return unavailable(why);
    base = ensureCommit(git, ctx.pr.baseRefOid, offline, pr)
      ? git.mergeBase(ctx.pr.baseRefOid, head)
      : null;
  }
  if (!base) return unavailable("the base commit is not available");
  return {
    base,
    head,
    headSource: found.source,
    reviewer: found.reviewer ?? null,
    diff: git.diffBinary(base, head),
  };
}
