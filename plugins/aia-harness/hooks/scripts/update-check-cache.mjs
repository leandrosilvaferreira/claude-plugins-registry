/**
 * Cache file IO of check-plugin-update.mjs. Fail-open: a read or write error never throws.
 */
import fs from "node:fs";
import path from "node:path";

/** Failure records older than this are dropped on write, so the cache stays bounded. */
const FAILURE_RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @param {string} cacheFile
 * @returns {{lastCheckedAt?: string, lastKnownVersion?: string, lastAttemptFailed?: boolean, failedUpdates?: Record<string,string>}}
 */
export function readCache(cacheFile) {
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
export function writeCache(cacheFile, data) {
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
export function liveFailures(raw, now) {
  /** @type {Record<string,string>} */
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const t = typeof v === "string" ? Date.parse(v) : NaN;
    if (!Number.isNaN(t) && now - t < FAILURE_RECORD_MAX_AGE_MS) out[k] = v;
  }
  return out;
}
