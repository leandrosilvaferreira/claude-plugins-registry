#!/usr/bin/env node
/**
 * SessionStart hook: refreshes the marketplace at most once per 24h and, on
 * every session start, updates each aia-harness installation that belongs to
 * the session (all user-scope entries, plus project/local entries whose
 * projectPath is the session directory or an ancestor) when it is behind the
 * marketplace version, silently, via the `claude` CLI with `--scope`.
 *
 * Fail-open on all infrastructure (offline, claude CLI unresolvable, a
 * missing or malformed cache/manifest file). Never blocks session start,
 * never surfaces an error — worst case it silently skips the check.
 *
 * External dependencies are env-overridable for testing:
 *   AIA_UPDATE_CHECK_CLAUDE_BIN        — command to run instead of the real
 *                                        `claude` binary on PATH.
 *   AIA_UPDATE_CHECK_CLAUDE_BIN_SCRIPT — optional script path inserted as the
 *                                        first argument on every invocation of
 *                                        AIA_UPDATE_CHECK_CLAUDE_BIN. Lets a
 *                                        test double be run as `node
 *                                        <script>` (AIA_UPDATE_CHECK_CLAUDE_BIN
 *                                        = process.execPath) instead of as a
 *                                        bare executable: unlike POSIX,
 *                                        Windows has no shebang mechanism, so
 *                                        a `.mjs` fake-CLI file cannot be
 *                                        CLAUDE_BIN itself there.
 *   AIA_UPDATE_CHECK_CACHE_FILE        — cache file path. Falls back to
 *                                        argv[2] (the
 *                                        ${CLAUDE_PLUGIN_DATA}/update-check.json
 *                                        path plugin.json passes for real —
 *                                        CLAUDE_PLUGIN_DATA itself is a
 *                                        directory, not a file).
 *   AIA_UPDATE_CHECK_MARKETPLACE_HOME  — replaces os.homedir() when locating
 *                                        the cached marketplace clone.
 *   AIA_UPDATE_CHECK_BUDGET_MS         — overrides HOOK_BUDGET_MS (tests only).
 *
 * @hook SessionStart
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isCheckDue,
  compareVersions,
  selectRelevantEntries,
  entryKey,
} from "./update-check-logic.mjs";

const PLUGIN_NAME = "aia-harness";
const TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Retry window after a failed attempt. A failure must not cost the full TTL:
 * being offline for one session start would otherwise leave the plugin stale
 * for a whole day, and the failure is invisible (the hook is fail-open by
 * design, so nothing surfaces). Short enough to recover within the same
 * working session, long enough that a permanently broken `claude` CLI isn't
 * re-probed on every single session start.
 */
const RETRY_MS = 60 * 60 * 1000;
/** Failure records older than this are dropped on write, so the cache stays bounded. */
const FAILURE_RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Hard cap on `claude plugin update` calls in one hook run: user entry +
 * project entry + one spare. Extra stale entries wait for the next session, so
 * a session start never spawns an unbounded number of slow processes.
 */
const MAX_UPDATES_PER_SESSION = 3;
/**
 * Claude Code's own documented grace period between marking a superseded
 * version directory `.orphaned_at` and deleting it. Mirrored here rather than
 * chosen: it is what keeps sessions already running from an older version from
 * having their files pulled out from under them.
 */
const ORPHAN_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Time budget. plugin.json gives the hook 45 s. Worst case is 6 calls (list,
 * marketplace update, 3 updates, re-list) of up to 20 s each, so the hook
 * stops itself at 38 s, leaving 7 s of margin. Every call gets
 * min(20 s, time left), and the marketplace update and each entry update
 * are skipped when under 4 s are left. Entries skipped for budget are not
 * recorded as failed. Failure records are written BEFORE each update, so a
 * hook killed anyway still leaves its throttle in place.
 */
const START_MS = Date.now();
const HOOK_BUDGET_MS = Number(process.env.AIA_UPDATE_CHECK_BUDGET_MS) || 38000;
const MIN_CALL_MS = 4000;
const remainingMs = () => HOOK_BUDGET_MS - (Date.now() - START_MS);
const CLAUDE_BIN = process.env.AIA_UPDATE_CHECK_CLAUDE_BIN || "claude";
const CLAUDE_BIN_SCRIPT = process.env.AIA_UPDATE_CHECK_CLAUDE_BIN_SCRIPT;
const MARKETPLACE_HOME = process.env.AIA_UPDATE_CHECK_MARKETPLACE_HOME || os.homedir();

/**
 * @param {string[]} args
 * @param {string} [cwd]  working directory of the child (project/local scope acts on it)
 * @returns {string} stdout
 */
function runClaude(args, cwd) {
  const fullArgs = CLAUDE_BIN_SCRIPT ? [CLAUDE_BIN_SCRIPT, ...args] : args;
  return execFileSync(CLAUDE_BIN, fullArgs, {
    encoding: "utf8",
    timeout: Math.max(1, Math.min(20000, remainingMs())),
    windowsHide: true,
    ...(cwd ? { cwd } : {}),
  });
}

/**
 * Update one installation. Project/local scope acts on the project of the
 * process working directory, so that is the entry's own projectPath.
 * @param {{scope: string, projectPath: string}} entry
 * @param {string} marketplace
 * @param {string} sessionDir
 */
function execClaudeUpdate(entry, marketplace, sessionDir) {
  const cwd = entry.scope === "user" || !entry.projectPath ? sessionDir : entry.projectPath;
  runClaude(["plugin", "update", `${PLUGIN_NAME}@${marketplace}`, "--scope", entry.scope], cwd);
}

/**
 * @param {string} cacheFile
 * @returns {{lastCheckedAt?: string, lastKnownVersion?: string, lastAttemptFailed?: boolean, failedUpdates?: Record<string,string>}}
 */
function readCache(cacheFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * @param {string} cacheFile
 * @param {{lastCheckedAt?: string, lastKnownVersion?: string, lastAttemptFailed?: boolean, failedUpdates?: Record<string,string>}} data
 */
function writeCache(cacheFile, data) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    // Not atomic, and concurrent sessions may overwrite each other: a lost
    // record costs one extra retry, so no temp file + rename.
    fs.writeFileSync(cacheFile, JSON.stringify(data, null, 2));
  } catch {
    /* non-fatal: worst case the throttle window resets */
  }
}

/**
 * Failure records from the cache, minus malformed and expired ones.
 * @param {unknown} raw
 * @param {number} now
 * @returns {Record<string,string>}
 */
function liveFailures(raw, now) {
  /** @type {Record<string,string>} */
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const t = typeof v === "string" ? Date.parse(v) : NaN;
    if (!Number.isNaN(t) && now - t < FAILURE_RECORD_MAX_AGE_MS) out[k] = v;
  }
  return out;
}

/**
 * Finish the cleanup Claude Code already schedules but doesn't carry out.
 *
 * On update, Claude Code writes a `.orphaned_at` marker (epoch ms) into the
 * superseded version's directory and, per the plugins reference, "the previous
 * version directory is marked as orphaned and removed automatically 7 days
 * later. The grace period lets concurrent Claude Code sessions that already
 * loaded the old version keep running without errors." In practice the deletion
 * does not happen — a long-standing, widely reported bug (anthropics/claude-code
 * #16453, #37865, #47966, #51536) — so directories accumulate indefinitely:
 * 10 versions / 2.0GB for this plugin alone on the author's machine.
 *
 * This deletes ONLY directories Claude Code itself marked as orphaned whose
 * grace period has already elapsed. It deliberately does not invent its own
 * retention rule: an earlier "keep the newest two" version of this function
 * would have deleted a directory a still-running session was pinned to, which
 * is the exact failure the grace period exists to prevent. There is no
 * sanctioned command to do this (`claude plugin gc` was requested and closed
 * not-planned; `claude plugin prune` only handles dependencies), but deleting
 * from this cache by hand is explicitly endorsed by Anthropic's own
 * troubleshooting guidance.
 *
 * @param {string} installPath  installPath reported by `claude plugin list`.
 */
function pruneExpiredOrphans(installPath) {
  if (!installPath) return;
  const versionsDir = path.dirname(installPath);
  // Only ever act inside this plugin's own versions directory — a malformed or
  // unexpected installPath must not redirect a recursive delete elsewhere.
  if (path.basename(versionsDir) !== PLUGIN_NAME) return;

  /** @type {string[]} */
  let entries;
  try {
    entries = fs.readdirSync(versionsDir);
  } catch {
    return;
  }

  for (const entry of entries) {
    // Per entry, not around the loop: on Windows a directory held open by
    // another process fails with EBUSY/EPERM, and aborting there would leave
    // every remaining expired orphan behind.
    try {
      const dir = path.join(versionsDir, entry);
      // Absent marker throws → not orphaned by Claude Code → never touched.
      const orphanedAt = Number(fs.readFileSync(path.join(dir, ".orphaned_at"), "utf8").trim());
      if (!Number.isFinite(orphanedAt)) continue;
      if (Date.now() - orphanedAt < ORPHAN_GRACE_MS) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      continue;
    }
  }
}

/**
 * Session directory from the hook event, tolerating empty, invalid or `null`
 * stdin. Preference: event.cwd, CLAUDE_PROJECT_DIR, process.cwd().
 * @returns {string}
 */
function resolveSessionDir() {
  try {
    const event = JSON.parse(fs.readFileSync(0, "utf8"));
    if (event && typeof event.cwd === "string" && event.cwd) return event.cwd;
  } catch {
    /* no usable stdin: fall through */
  }
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

/**
 * Resolve symlinks and 8.3 short names so both sides of a path comparison
 * agree. Falls back to the raw string (e.g. a projectPath that no longer exists).
 * @param {string} p
 */
function realPath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/**
 * Installations of this plugin that belong to the session, with the session
 * directory and each projectPath resolved before the pure matcher compares them.
 * @param {string} sessionDir
 */
function listRelevant(sessionDir) {
  const list = JSON.parse(runClaude(["plugin", "list", "--json"]));
  const resolved = Array.isArray(list)
    ? list.map((p) =>
        p && typeof p.projectPath === "string" && p.projectPath
          ? { ...p, projectPath: realPath(p.projectPath) }
          : p,
      )
    : list;
  return selectRelevantEntries(resolved, realPath(sessionDir), PLUGIN_NAME);
}

/**
 * @param {string} marketplace
 * @returns {string|undefined} version in the local marketplace clone
 */
function readManifestVersion(marketplace) {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(
          MARKETPLACE_HOME,
          ".claude",
          "plugins",
          "marketplaces",
          marketplace,
          "plugins",
          PLUGIN_NAME,
          ".claude-plugin",
          "plugin.json",
        ),
        "utf8",
      ),
    );
    return manifest && typeof manifest.version === "string" ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

function main() {
  const cacheFile = process.env.AIA_UPDATE_CHECK_CACHE_FILE || process.argv[2];
  if (!cacheFile || cacheFile.includes("${")) {
    process.exit(0);
  }

  const cache = readCache(cacheFile);
  // Only the network step (marketplace update) is throttled. Comparing the
  // installed versions against the manifest on disk is local and cheap, so it
  // runs on every session start: a stale install is fixed the first time its
  // project is opened.
  const due = isCheckDue(
    cache.lastCheckedAt,
    Date.now(),
    cache.lastAttemptFailed ? RETRY_MS : TTL_MS,
  );
  const sessionDir = resolveSessionDir();
  // Working copy of the cache; every write persists it whole.
  /** @type {ReturnType<typeof readCache>} */
  const state = { ...cache };
  const persist = () => writeCache(cacheFile, state);

  try {
    const all = listRelevant(sessionDir);

    if (all.length === 0) {
      if (due) {
        state.lastCheckedAt = new Date().toISOString();
        delete state.lastAttemptFailed;
        persist();
      }
      process.exit(0);
    }

    // One marketplace per run: the first entry's. Other marketplaces are left alone.
    const first = all[0].id;
    const marketplace = first.slice(`${PLUGIN_NAME}@`.length);
    const relevant = all.filter((e) => e.id === first);

    let marketplaceRan = false;
    if (due) {
      // Before any network work. Sweeping expired orphans is purely local:
      // an offline machine, where everything below throws, is exactly where
      // stale directories would otherwise pile up. Uses the first relevant
      // entry's installPath (all share one versions dir per marketplace);
      // with no relevant entry there is nothing to prune from.
      pruneExpiredOrphans(relevant.find((e) => e.installPath)?.installPath ?? "");
      if (remainingMs() >= MIN_CALL_MS) {
        runClaude(["plugin", "marketplace", "update", marketplace]);
        marketplaceRan = true;
      }
    }

    let latestVersion = readManifestVersion(marketplace);
    if (marketplaceRan && !latestVersion) throw new Error("marketplace manifest unreadable");
    latestVersion ??= cache.lastKnownVersion;
    if (!latestVersion) process.exit(0);
    if (marketplaceRan) {
      // "lastAttemptFailed" means only "the marketplace check failed".
      state.lastCheckedAt = new Date().toISOString();
      state.lastKnownVersion = latestVersion;
      delete state.lastAttemptFailed;
    }

    const now = Date.now();
    const failed = liveFailures(cache.failedUpdates, now);
    const syncFailed = () => {
      if (Object.keys(failed).length > 0) state.failedUpdates = { ...failed };
      else delete state.failedUpdates;
    };
    const behind = relevant.filter((e) => compareVersions(latestVersion, e.version) > 0);
    // Entries not behind are healthy again: their record goes away.
    for (const e of relevant) if (!behind.includes(e)) delete failed[entryKey(e)];
    syncFailed();
    if (marketplaceRan || JSON.stringify(state) !== JSON.stringify(cache)) persist();
    // A recent failure skips the entry; the session-wide cap defers the rest.
    const toTry = behind
      .filter((e) => isCheckDue(failed[entryKey(e)], now, RETRY_MS))
      .slice(0, MAX_UPDATES_PER_SESSION);
    /** @type {typeof behind} */
    const updated = [];
    for (const entry of toTry) {
      if (remainingMs() < MIN_CALL_MS) break;
      // Record the failure BEFORE the call: a hook killed mid-update leaves it.
      failed[entryKey(entry)] = new Date(now).toISOString();
      syncFailed();
      persist();
      try {
        execClaudeUpdate(entry, marketplace, sessionDir);
        updated.push(entry);
        delete failed[entryKey(entry)];
        syncFailed();
        persist();
      } catch {
        /* the record written above stays */
      }
    }

    // One re-list, no retry in this session.
    let stillBehind = 0;
    if (updated.length > 0) {
      try {
        const after = listRelevant(sessionDir);
        for (const u of updated) {
          const a = after.find((x) => entryKey(x) === entryKey(u));
          if (a && compareVersions(latestVersion, a.version) > 0) {
            // "Succeeded" without moving the version counts as a failure.
            stillBehind++;
            failed[entryKey(u)] = new Date(now).toISOString();
          }
        }
      } catch {
        /* re-list failed: keep the records cleared */
      }
      syncFailed();
      persist();
    }

    if (updated.length > 0) {
      const moves = updated.map((e) => `${e.scope} ${e.version} -> ${latestVersion}`).join("; ");
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext:
              `aia-harness was auto-updated in the background: ${updated.length} installation(s) updated (${moves})` +
              (stillBehind > 0 ? `; ${stillBehind} still behind` : "") +
              `. Tell the user, and suggest running /reload-plugins (or starting a new session) to pick it up.`,
          },
        }),
      );
    }
    process.exit(0);
  } catch {
    // Mark the marketplace attempt as failed so the next session retries on
    // RETRY_MS instead of the full TTL. A not-due session never touches the
    // throttle window: the marketplace check did not run.
    if (due) {
      state.lastCheckedAt = new Date().toISOString();
      state.lastAttemptFailed = true;
      const live = liveFailures(state.failedUpdates, Date.now());
      if (Object.keys(live).length > 0) state.failedUpdates = live;
      else delete state.failedUpdates;
      persist();
    }
    process.exit(0);
  }
}

main();
