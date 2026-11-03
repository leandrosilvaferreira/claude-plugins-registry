// Pure state helpers of the status band: constants, the empty state and small derivations.
// No `$` and no engine import: everything here is unit-testable.

/**
 * @typedef {import("../types/index.js").StatusBandState} State
 * @typedef {import("./layout.mjs").ButtonId} ButtonId
 */

export const CONFIRM_MS = 5000;

/** @type {Record<ButtonId, string>} */
export const COMMANDS = {
  "issue-work-loop": "pm:issue-work-in-loop",
  "issue-work": "pm:issue-work",
  "commit-pr": "pm:commit-push-pr",
  "merge-pr": "pm:pr-merge",
  "remove-worktree": "pm:worktree-remove",
};
/** Buttons that need a second click within CONFIRM_MS. */
export const CONFIRMED = new Set(["merge-pr", "remove-worktree"]);

/** @type {State} */
export const EMPTY = {
  enabled: false,
  pmFiles: [],
  worktree: "",
  branch: "",
  pr: null,
  confirm: null,
  rev: 0,
};

/**
 * What a confirm click acts on: the PR number (merge-pr) or the worktree name (remove-worktree).
 * @param {{ pr: { number: number } | null, worktree: string }} s
 * @param {string} id
 * @returns {string}
 */
export const targetOf = (s, id) =>
  id === "merge-pr"
    ? s.pr
      ? String(s.pr.number)
      : ""
    : id === "remove-worktree"
      ? s.worktree
      : "";

/**
 * Keeps an armed confirm only while its target is still the current one.
 * @param {State["confirm"]} c @param {{ pr: { number: number } | null, worktree: string }} s
 * @returns {State["confirm"]}
 */
export const stillArmed = (c, s) => (c && c.target === targetOf(s, c.id) ? c : null);

/**
 * Link refuses the whole tree on a bad href, so only a canonical https URL becomes a Link.
 * @param {string} url
 */
export function safeHref(url) {
  try {
    return /^https:\/\/[\x21-\x7e]+$/.test(url) && !url.includes("@") && new URL(url).href === url;
  } catch {
    return false;
  }
}

/** @param {import("./git-source.mjs").PullRequest | undefined} pr */
export const prValue = (pr) => (pr ? { number: pr.number, url: pr.url } : null);
