// Status band above the prompt: worktree, branch, open PR and PM shortcut buttons.
// Engine rules: one `register`, one matcher-less hook per event, `$` never crosses an import
// (functions that take `$` live here; ./lib/*.mjs stay pure), every hook ends in `.catch(next)`.
// No recurring timer, no background process: state refreshes on events only. The one exception
// is a one-shot, cancellable `$.clock.after` that reverts the two-click confirm label.
import { atom, read, update } from "claude-code";

import { isHomeDir } from "./lib/home-guard.mjs";
import { drawing, marker, worktreeOf } from "./band-io.mjs";
import { createGitSource } from "./lib/git-source.mjs";
import { availableButtons, buildModel, wrapsNatively } from "./lib/layout.mjs";
import { drawBand } from "./lib/band-view.mjs";
import {
  COMMANDS,
  CONFIRM_MS,
  CONFIRMED,
  EMPTY,
  prValue,
  stillArmed,
  targetOf,
} from "./lib/band-state.mjs";

/**
 * @typedef {import("./types/index.js").StatusBandState} State
 * @typedef {import("./lib/layout.mjs").ButtonId} ButtonId
 */

const band = atom({ plugin: "aia-harness", key: "statusBand" }, EMPTY);

/** @param {any} $ @returns {Promise<State>} */
const load = async ($) => ({ ...EMPTY, ...(await read($, band)) });

/** True once a refresh got past the drawing gate for this session; a first render asks for one until then. */
let refreshed = false;
/** The one-shot timer that runs the first refresh outside the render hook. */
/** @type {{ cancel: () => void } | undefined} */
let firstTimer;
/** True while any button press runs: taken synchronously at the top of `press`. */
let busy = false;
/** The `/aia-bar` command is registered once, after the first refresh that finds the mark. */
let commandRegistered = false;
/** Project root of the last refresh. */
let lastRoot = "";
/** The pending revert of the confirm label. */
/** @type {{ cancel: () => void } | undefined} */
let confirmTimer;
/** Directory git and gh run in: the session cwd, or the worktree a tool entered or left. */
let cwd = "";
/** Clock reading of the last refresh: the git source needs a synchronous `now`. */
let lastNow = 0;
/** @type {{ run: (argv: string[], opts: { timeoutMs: number }) => Promise<any>, now: () => Promise<number> } | undefined} */
let io;
// Every git/gh call gets the project cwd and its timeout (the git source passes `timeoutMs`).
const gitSource = createGitSource({
  run: (argv, opts) => /** @type {NonNullable<typeof io>} */ (io).run(argv, opts),
  now: () => lastNow,
});

function cancelFirstTimer() {
  firstTimer?.cancel();
  firstTimer = undefined;
}

function cancelConfirmTimer() {
  confirmTimer?.cancel();
  confirmTimer = undefined;
}

/**
 * Arms the confirm and the one-shot timer that clears it after CONFIRM_MS.
 * @param {any} $ @param {number} until
 */
function armConfirmTimer($, until) {
  cancelConfirmTimer();
  confirmTimer = $.clock.after(CONFIRM_MS, () => {
    confirmTimer = undefined;
    update($, band, (/** @type {State} */ x) => ({
      ...EMPTY,
      ...x,
      confirm: x.confirm && x.confirm.until === until ? null : x.confirm,
    })).catch(() => {});
  });
}

/** @param {any} $ */
async function dropConfirm($) {
  cancelConfirmTimer();
  await update($, band, (/** @type {State} */ x) => ({ ...EMPTY, ...x, confirm: null })).catch(
    () => {},
  );
}

/**
 * Refreshes branch and PR into the atom. Without the mark nothing but the mark check runs.
 * @param {any} $ @param {string} [dir]
 */
async function refresh($, dir) {
  if (!(await drawing($))) return;
  refreshed = true;
  cancelFirstTimer();
  io = { run: (argv, opts) => $.process.run(argv, { ...opts, cwd }), now: () => $.clock.now() };
  lastNow = await $.clock.now();
  cwd = dir || cwd || (await $.session.cwd());
  const hidden = (await $.store.get("hidden")) === true;
  const wt = await worktreeOf($, cwd);
  const root = wt ? wt.root : cwd;
  lastRoot = root;
  // The home directory is never a project: its .claude/settings.json is the user's own.
  const home = {
    home: await $.env.get("HOME").catch(() => undefined),
    userProfile: await $.env.get("USERPROFILE").catch(() => undefined),
    homeDrive: await $.env.get("HOMEDRIVE").catch(() => undefined),
    homePath: await $.env.get("HOMEPATH").catch(() => undefined),
  };
  const m = isHomeDir(root, home) ? { enabled: false, pmFiles: [] } : await marker($, root);
  if (!m.enabled) {
    cancelConfirmTimer();
    if (JSON.stringify(await load($)) !== JSON.stringify(EMPTY)) {
      await update($, band, () => ({ ...EMPTY }));
    }
    return;
  }
  if (!commandRegistered) {
    commandRegistered = true;
    try {
      await $.command.register({
        name: "aia-bar",
        description: "Show or hide the aia-harness status band",
        argumentHint: "[on|off]",
      });
    } catch {
      // Registering the command is a convenience.
    }
  }
  // A hidden band does no git/gh work; /aia-bar on refreshes when it comes back.
  if (hidden) return;
  const branch = (await gitSource.branch(root)) ?? "";
  const pr = branch ? await gitSource.pr(root, branch) : undefined;
  const next = { worktree: wt ? wt.name : "", pr: prValue(pr) };
  if (!stillArmed((await load($)).confirm, next)) cancelConfirmTimer();
  await update($, band, (/** @type {State} */ s) => ({
    ...EMPTY,
    ...s,
    enabled: true,
    pmFiles: m.pmFiles,
    branch,
    ...next,
    confirm: stillArmed(s.confirm, next),
  }));
}

/** @param {any} $ @param {string} [dir] */
async function refreshSafe($, dir) {
  try {
    await refresh($, dir);
  } catch {
    // The band is a convenience: a failed refresh leaves the last state.
  }
}

/** @type {import("claude-code").Register} */
export const register = (on) => {
  // No matcher: the extension starts with isInteractive false and no surface. Nothing runs until one draws.
  on("session.start", async ($, e, next) => {
    await refreshSafe($, e.cwd);
    return next(e);
  }).catch(($, e, next) => next(e));

  on("turn.complete", async ($, e, next) => {
    // A subagent's turn is not the session's: no refresh.
    if (e.agentId) return next(e);
    const r = await next(e);
    try {
      await refreshSafe($);
    } catch {
      // The band never breaks a turn.
    }
    return r;
  }).catch(($, e, next) => next(e));

  // The tool result holds the new directory; `$.session.cwd()` still answers the old one here.
  on("tool.call", { tool: ["EnterWorktree", "ExitWorktree"] }, async ($, e, next) => {
    if (e.agentId) return next(e);
    const r = await next(e);
    try {
      if (r.deny === undefined && !r.isError) {
        const result = /** @type {any} */ (r.result);
        // restoredCwd is originalCwd, or the fallback directory when originalCwd is gone.
        const dir =
          e.tool === "EnterWorktree"
            ? result?.worktreePath
            : (result?.restoredCwd ?? result?.originalCwd);
        await dropConfirm($);
        await refreshSafe($, dir);
      }
    } catch {
      // The band never breaks a tool call.
    }
    return r;
  }).catch(($, e, next) => next(e));

  // /clear and /resume start over; `hidden` lives in the store and stays.
  on("session.end", { reason: ["clear", "resume"] }, async ($, e, next) => {
    gitSource.reset();
    cancelConfirmTimer();
    cancelFirstTimer();
    refreshed = false;
    await update($, band, (s) => ({ ...EMPTY, ...s, confirm: null })).catch(() => {});
    return next(e);
  }).catch(($, e, next) => next(e));

  on("command.run", { command: "aia-bar" }, async ($, e) => {
    const arg = String(e.args ?? "")
      .trim()
      .toLowerCase();
    const hidden =
      arg === "off" ? true : arg === "on" ? false : (await $.store.get("hidden")) !== true;
    await $.store.set("hidden", hidden);
    // `rev` changes the atom so the band redraws even when nothing else changed.
    await update($, band, (s) => ({ ...EMPTY, ...s, rev: s.rev + 1 }));
    if (!hidden) await refreshSafe($);
    return {
      text: hidden ? "Status band hidden. /aia-bar on shows it again." : "Status band shown.",
    };
  }).catch(($, e, next) => next(e));

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    // A render hook may not write state: the first render only schedules the refresh, once.
    if (!refreshed && !firstTimer) {
      try {
        firstTimer = $.clock.after(0, () => {
          firstTimer = undefined;
          refreshSafe($).catch(() => {});
        });
      } catch {
        // The band is a convenience.
      }
    }
    if (e.props.hasSurvey) return next(e);
    let s;
    try {
      // Read the atom first: a render that never reads it is not redrawn when it changes.
      s = await load($);
      if ((await $.store.get("hidden")) === true) return next(e);
    } catch {
      return next(e);
    }
    if (!s.enabled) return next(e);
    // Draw ours above whatever other mods put in this slot; the harness rejects when nothing answers below.
    // next runs exactly once: a failed drawing below must not ask it again.
    const below = await next(e).catch(() => undefined);
    try {
      const now = await $.clock.now();
      const { Box, Text, Button, Link } = $.ui.resolve(e);
      const armed =
        s.confirm && now < s.confirm.until && s.confirm.target === targetOf(s, s.confirm.id)
          ? /** @type {ButtonId} */ (s.confirm.id)
          : undefined;
      const buttons = availableButtons(s.pmFiles, { hasPr: !!s.pr, inWorktree: !!s.worktree });
      const wrap = wrapsNatively(e.surface);
      const model = wrap
        ? { buttonRows: [], infoRows: [] }
        : buildModel({
            worktree: s.worktree || undefined,
            branch: s.branch || undefined,
            pr: s.pr || undefined,
            buttons,
            columns: e.props.bodyColumns,
            armed,
          });

      /** @param {ButtonId} id */
      const press = async (id) => {
        // Taken before any await: a second click in the same tick sees it.
        if (busy) return;
        busy = true;
        try {
          const t = await $.clock.now();
          const until = t + CONFIRM_MS;
          let fire = false;
          let armedNow = false;
          let firedTarget = "";
          // The updater may run again on a version miss: it recomputes `fire` from `x` each time.
          await update($, band, (/** @type {State} */ x) => {
            const target = targetOf(x, id);
            const c = x.confirm;
            const confirmed = !!c && c.id === id && c.target === target && t < c.until;
            fire = !CONFIRMED.has(id) || confirmed;
            firedTarget = target;
            armedNow = !fire && target !== "";
            return {
              ...EMPTY,
              ...x,
              confirm: fire ? null : armedNow ? { id, target, until } : x.confirm,
            };
          });
          if (!fire) {
            if (armedNow) armConfirmTimer($, until);
            return;
          }
          cancelConfirmTimer();
          try {
            // merge-pr gets the armed PR number: the merge hits the PR the label showed, not whatever the branch resolves to.
            await $.command.run({
              command: COMMANDS[id],
              ...(id === "merge-pr" ? { args: firedTarget } : {}),
            });
          } catch {
            $.ui.toast("aia-harness status band: could not run the command");
          }
          // After the command: a failure here must not look like a failed command.
          try {
            // A command can open the PR: the cached "no PR" must not hide it for 5 minutes.
            gitSource.invalidate(lastRoot, (await load($)).branch);
            await refreshSafe($);
          } catch {
            // The band keeps its last state.
          }
        } catch {
          // Arm step failed (state update): nothing ran.
          $.ui.toast("aia-harness status band: could not run the command");
        } finally {
          busy = false;
        }
      };
      const close = async () => {
        await $.store.set("hidden", true);
        await update($, band, (x) => ({ ...EMPTY, ...x, rev: x.rev + 1 }));
      };

      return drawBand(
        { Box, Text, Button, Link },
        { s, model, wrap, buttons, armed, press, close, bodyColumns: e.props.bodyColumns, below },
      );
    } catch {
      return below;
    }
  }).catch(($, e, next) => next(e));
};
