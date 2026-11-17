/**
 * Review grader: pure. Reads the findings file written by a review session
 * (untrusted model output) and decides pass or fail against an expectation.
 * Contract: docs/superpowers/specs/2026-11-17-review-lens-exam-design-contracts.md, sections 5 and 6.
 */

/** Fixed engine block appended to every review prompt, byte for byte (contracts section 5). */
export const FINDINGS_INSTRUCTION = [
  "When the review is complete, write every finding it reports to `.aia-review/findings.json`.",
  "Use a JSON array with one object per finding: `file` (path relative to the repository root, with `/`), `line` (integer), `severity` (`P0` to `P3`), `title` (one sentence), and `lens` when the review names one.",
  "Write `[]` when the review reports no finding. Write only this file; do not fix the code.",
].join("\n");

/** Hard caps on untrusted input: items read and characters kept per string value. */
const MAX_ITEMS = 2000;
const MAX_VALUE_CHARS = 2000;
/** Finding fields the keyword match reads. */
const TEXT_FIELDS = ["title", "body", "message", "description"];

const SEVERITY_WORDS = new Map([
  ["critical", 0],
  ["blocker", 0],
  ["high", 1],
  ["major", 1],
  ["medium", 2],
  ["minor", 2],
  ["low", 3],
  ["info", 3],
  ["nit", 3],
]);

/**
 * @param {string} reviewPrompt `review.prompt` from lens.json
 * @returns {string} Stdin of the attempt: prompt, one blank line, fixed block.
 */
export function buildReviewPrompt(reviewPrompt) {
  return `${reviewPrompt}\n\n${FINDINGS_INSTRUCTION}`;
}

/**
 * Severity to a level: 0 = P0 (worst) to 3 = P3. Unknown or non-string = 3.
 * @param {unknown} v
 * @returns {0|1|2|3}
 */
export function normalizeSeverity(v) {
  if (typeof v !== "string") return 3;
  const s = v.trim().toLowerCase();
  const m = /^p([0-3])$/.exec(s);
  if (m) return /** @type {0|1|2|3} */ (Number(m[1]));
  return /** @type {0|1|2|3} */ (SEVERITY_WORDS.get(s) ?? 3);
}

/**
 * Strips a UTF-8 BOM. A UTF-16 file (Windows PowerShell output) read as UTF-8 arrives as two
 * U+FFFD (or two latin1 BOM characters) followed by text with NUL bytes: drop both and the NULs.
 * shortcut: non-ASCII UTF-16 text is not recovered, upgrade when the reader keeps the raw bytes.
 * @param {string} text
 */
function decodeFindingsText(text) {
  if (text.charCodeAt(0) === 0xfeff) return text.slice(1);
  if (/^(\uFFFD\uFFFD|\u00FF\u00FE|\u00FE\u00FF)/.test(text)) {
    return text.slice(2).replace(/\0/g, "");
  }
  return text;
}

/**
 * Lowercase, no accents (NFD, marks removed).
 * @param {string} s
 */
function fold(s) {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/**
 * Normalizes a finding path: `\` to `/`, workDir prefix removed (case-insensitive on win32), `./` removed.
 * @param {string} file
 * @param {string | undefined} workDir
 * @param {string} platform
 * @returns {string}
 */
function normalizePath(file, workDir, platform) {
  let p = file.trim().replace(/\\/g, "/");
  if (workDir) {
    const w = workDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (w) {
      const ci = platform === "win32";
      const head = p.slice(0, w.length);
      const same = ci ? head.toLowerCase() === w.toLowerCase() : head === w;
      if (same && p[w.length] === "/") p = p.slice(w.length + 1);
    }
  }
  while (p.startsWith("./")) p = p.slice(2);
  return p;
}

/**
 * @typedef {object} Expectation
 * @property {string} [file]
 * @property {number[]} [lines]
 * @property {string[]} [keywords]
 * @property {string} [minSeverity]
 * @property {string} [failAt]
 */

/**
 * @typedef {object} GradeOptions
 * @property {number} [lineTolerance] default 3
 * @property {string} [minSeverity] default "P2"; `expect.minSeverity` wins
 * @property {string} [failAt] default "P1"; `expect.failAt` wins. A clean case also counts at `minSeverity`
 * @property {string} [workDir] workspace root to strip from absolute paths
 * @property {string} [platform] default `process.platform`
 */

/**
 * @typedef {object} ReviewGrade
 * @property {boolean} pass
 * @property {number | null} matched Index in the original findings array of the first match; null when none
 * @property {number} findings Valid items
 * @property {number} blocking Valid items at or above `failAt` (clean case without `expect.failAt`: at `minSeverity`)
 * @property {number} malformed Ignored items
 * @property {boolean} unreadable
 */

/** @returns {ReviewGrade} */
function unreadableGrade() {
  return { pass: false, matched: null, findings: 0, blocking: 0, malformed: 0, unreadable: true };
}

/**
 * Grades one findings file. Never throws.
 * @param {string | null | undefined} text Raw content of `.aia-review/findings.json`; null = missing
 * @param {Expectation | null | undefined} expect
 * @param {string} role `gap` | `caught` (positive) | `clean`
 * @param {GradeOptions} [opts]
 * @returns {ReviewGrade}
 */
export function gradeReview(text, expect, role, opts = {}) {
  if (typeof text !== "string") return unreadableGrade();
  let parsed;
  try {
    parsed = JSON.parse(decodeFindingsText(text));
  } catch {
    return unreadableGrade();
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray(parsed.findings)
      ? parsed.findings
      : null;
  if (!list) return unreadableGrade();

  const platform = opts.platform ?? process.platform;
  const tol = Number.isFinite(opts.lineTolerance) ? /** @type {number} */ (opts.lineTolerance) : 3;
  const minLevel = normalizeSeverity(expect?.minSeverity ?? opts.minSeverity ?? "P2");
  const configFail = normalizeSeverity(expect?.failAt ?? opts.failAt ?? "P1");
  // A clean case counts a false alarm at the severity that credits a positive: a lens that
  // reports every line as P2 must not hide behind a P1-only threshold. `expect.failAt` still
  // overrides it for one case.
  const failLevel =
    role === "clean" && expect?.failAt === undefined ? Math.max(configFail, minLevel) : configFail;
  // Windows paths are case-insensitive.
  /** @param {string} p */
  const foldPath = (p) => (platform === "win32" ? p.toLowerCase() : p);
  const wantFile =
    typeof expect?.file === "string"
      ? foldPath(normalizePath(expect.file, undefined, platform))
      : null;
  const [s, e] = Array.isArray(expect?.lines) ? expect.lines : [];
  const keywords = Array.isArray(expect?.keywords)
    ? expect.keywords
        .filter((k) => typeof k === "string" && k.trim() !== "")
        .map((k) => fold(k.trim()))
    : [];

  let findings = 0;
  let blocking = 0;
  let matched = /** @type {number | null} */ (null);
  let malformed = Math.max(0, list.length - MAX_ITEMS);
  const items = list.slice(0, MAX_ITEMS);

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const line =
      it && typeof it === "object" && !Array.isArray(it)
        ? typeof it.line === "number"
          ? it.line
          : typeof it.line === "string" && /^\s*\d+\s*$/.test(it.line)
            ? Number(it.line)
            : NaN
        : NaN;
    if (
      !it ||
      typeof it !== "object" ||
      Array.isArray(it) ||
      typeof it.file !== "string" ||
      it.file.trim() === "" ||
      !Number.isInteger(line) ||
      line < 1
    ) {
      malformed++;
      continue;
    }
    findings++;
    const level = normalizeSeverity(it.severity);
    if (level <= failLevel) blocking++;
    if (matched !== null || wantFile === null || !Number.isFinite(s) || !Number.isFinite(e))
      continue;
    if (foldPath(normalizePath(it.file, opts.workDir, platform)) !== wantFile) continue;
    if (line < s - tol || line > e + tol || level > minLevel) continue;
    // Title and body text only: `file` and `lens` would match a keyword such as `auth` by path.
    const haystack = fold(
      TEXT_FIELDS.map((k) => it[k])
        .filter((v) => typeof v === "string")
        .map((v) => v.slice(0, MAX_VALUE_CHARS))
        .join(" "),
    );
    if (keywords.some((k) => haystack.includes(k))) matched = i;
  }

  const pass = role === "clean" ? blocking === 0 : matched !== null;
  return { pass, matched, findings, blocking, malformed, unreadable: false };
}
