// Pure parser of the proposals ledger (`.claude/harness-proposals.md`).
// Formato fixado em docs/superpowers/specs/*-session-self-improvement-design-contracts.md §1.

/**
 * @typedef {Object} LedgerEntry
 * @property {number} line Line number (1-based).
 * @property {string} date
 * @property {string} signature
 * @property {string[]} artifacts
 * @property {string} origin
 * @property {string | null} signal
 * @property {string} decision
 * @property {string} status
 * @property {string | null} ref
 * @property {string} reason
 */

/**
 * @typedef {Object} LocalFix
 * @property {string} date
 * @property {string} signature
 * @property {string} reason
 * @property {string | null} ref
 */

import { LEDGER_REL_PATH } from "../generate/self-improvement.mjs";

export { LEDGER_REL_PATH };

const DAY_MS = 86_400_000;
const RECORD_RE = /^- \d{4}-\d{2}-\d{2} \| /;
const SIGNATURE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ARTIFACT_LIST_RE = /^[^\s,|]+(?:,[^\s,|]+)*$/;
const SIGNAL_RE = /^[a-z-]+:[^\s|]+$/;
// Preferred forms: `#n`, a commit sha or a URL; any other non-empty ref is kept as typed.
// The cell cannot hold `|` (cell separator); an empty cell is already rejected upstream.
const REF_RE = /^[^|]+$/;

/** @param {string} s */
function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** @param {string} p */
function isRelativeArtifact(p) {
  if (p.startsWith("/") || p.includes("\\") || /^[A-Za-z]:/.test(p)) return false;
  return !p.split("/").includes("..");
}

/**
 * Validates the 8 fixed fields and the reason; returns the code of the first error or null.
 * @param {string[]} f Fields already trimmed; f[8] is the reason.
 * @returns {string | null}
 */
function firstError(f) {
  const [date, signature, artifact, origin, signal, decision, status, ref, reason] = f;
  if (!isRealDate(date)) return "date";
  if (signature.length > 64 || !SIGNATURE_RE.test(signature)) return "signature";
  if (!ARTIFACT_LIST_RE.test(artifact) || !artifact.split(",").every(isRelativeArtifact))
    return "artifact";
  if (origin !== "project" && origin !== "plugin") return "origin";
  if (signal !== "-" && !SIGNAL_RE.test(signal)) return "signal";
  if (!["pr", "branch", "issue", "declined"].includes(decision)) return "decision";
  if (!["open", "applied", "not-applied"].includes(status)) return "status";
  if (decision === "declined" && status !== "not-applied") return "declined-must-be-not-applied";
  if (ref !== "-" && !REF_RE.test(ref)) return "ref";
  if (reason.length === 0 || reason.length > 300) return "reason";
  return null;
}

/**
 * @param {string} text
 * @returns {{ entries: LedgerEntry[], errors: { line: number, code: string }[] }}
 */
export function parseLedger(text) {
  /** @type {LedgerEntry[]} */
  const entries = [];
  /** @type {{ line: number, code: string }[]} */
  const errors = [];
  const lines = String(text).split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = i + 1;
    if (raw.trim() === "" || raw.startsWith("<!--") || /^#/.test(raw)) return;
    if (!RECORD_RE.test(raw)) {
      if (/^- \d/.test(raw)) errors.push({ line, code: "shape" });
      return;
    }
    // Empty reason ends in " |": adds a space so the split sees the cell.
    let rest = raw.slice(2);
    if (rest.endsWith(" |")) rest += " ";
    const parts = rest.split(" | ");
    if (parts.length < 9) {
      errors.push({ line, code: "cells" });
      return;
    }
    const f = [...parts.slice(0, 8), parts.slice(8).join(" | ")].map((s) => s.trim());
    const code = firstError(f);
    if (code) {
      errors.push({ line, code });
      return;
    }
    entries.push({
      line,
      date: f[0],
      signature: f[1],
      artifacts: f[2].split(","),
      origin: f[3],
      signal: f[4] === "-" ? null : f[4],
      decision: f[5],
      status: f[6],
      ref: f[7] === "-" ? null : f[7],
      reason: f[8],
    });
  });
  return { entries, errors };
}

/**
 * Last line wins by signature.
 * @param {LedgerEntry[]} entries
 * @returns {Map<string, LedgerEntry>}
 */
export function latestBySignature(entries) {
  const map = new Map();
  for (const e of entries) map.set(e.signature, e);
  return map;
}

/**
 * Pr/branch proposals still open for more than `days` days (last line of the signature).
 * @param {LedgerEntry[]} entries
 * @param {string} today YYYY-MM-DD
 * @param {number} [days]
 * @returns {LedgerEntry[]}
 */
export function staleOpen(entries, today, days = 7) {
  const now = Date.parse(`${today}T00:00:00Z`);
  return [...latestBySignature(entries).values()].filter(
    (e) =>
      (e.decision === "pr" || e.decision === "branch") &&
      e.status === "open" &&
      (now - Date.parse(`${e.date}T00:00:00Z`)) / DAY_MS > days,
  );
}

/** @param {string} p */
const slashes = (p) => p.replaceAll("\\", "/");

/**
 * Local fix already applied for an artifact with plugin origin.
 * @param {LedgerEntry[]} entries
 * @param {string} relPath
 * @returns {LocalFix | null}
 */
export function localFixFor(entries, relPath) {
  const target = slashes(relPath);
  // Last line per signature wins; a later `not-applied` line cancels the fix.
  const latest = [...latestBySignature(entries).values()].reverse();
  for (const e of latest) {
    if (
      e.origin === "plugin" &&
      (e.decision === "pr" || e.decision === "branch") &&
      e.status === "applied" &&
      e.artifacts.some((a) => {
        const art = slashes(a);
        return art.endsWith("/") ? target.startsWith(art) : art === target;
      })
    ) {
      return { date: e.date, signature: e.signature, reason: e.reason, ref: e.ref };
    }
  }
  return null;
}

/**
 * Copy of the conflicts; with `localFix` where the ledger records an applied local fix.
 * @template {{ relPath: string }} C
 * @param {C[]} conflicts
 * @param {LedgerEntry[]} entries
 * @returns {(C & { localFix?: LocalFix })[]}
 */
export function annotateConflicts(conflicts, entries) {
  return conflicts.map((c) => {
    const localFix = localFixFor(entries, c.relPath);
    return localFix ? { ...c, localFix } : { ...c };
  });
}
