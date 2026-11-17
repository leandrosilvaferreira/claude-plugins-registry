// Pure secret redaction in transcript snippets (contracts §6). No IO.

/** Patterns replaced whole by `<redacted>`, in contract order. */
const WHOLE_PATTERNS = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bhf_[A-Za-z0-9]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
];

// Secret keyword with identifier prefix (`DB_PASSWORD`, `AWS_SECRET_ACCESS_KEY`),
// optional quote before the separator (`"password":`). Group 1 keeps the boundary and the key.
const SECRET_KEY =
  "((?:^|[^A-Za-z0-9])[A-Z0-9_]*(?:PASSWORD|PASSWD|PWD|SECRET|TOKEN|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY)[\"']?";

/** Patterns that keep a prefix captured in `$1`/`$2`. */
const KEEP_PREFIX = [
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1<redacted>@"],
  [/([?&](?:access_token|token|key|sig|signature|api_key)=)[^&\s]+/gi, "$1<redacted>"],
  // Quoted value (JSON, YAML): takes the whole value, with spaces.
  [new RegExp(`${SECRET_KEY}\\s*[:=]\\s*)(?:"[^"\\n]*"|'[^'\\n]*')`, "gi"), "$1<redacted>"],
  // `key: phrase with several words`: takes the rest of the line.
  [new RegExp(`${SECRET_KEY}\\s*:\\s*)(?!\\s*<redacted>)[^\\n]+`, "gi"), "$1<redacted>"],
  // `KEY=value` (env, query): one token only.
  [new RegExp(`${SECRET_KEY}\\s*=\\s*)(?!\\s*<redacted>)\\S+`, "gi"), "$1<redacted>"],
  [/\b(Authorization:\s*)(?:(?:Basic|Bearer)\s+)?\S+/gi, "$1<redacted>"],
  // Bare `Bearer`: only when it looks like a token (digit, punctuation or 20+ letters), so prose is not matched.
  [
    /\b(Bearer\s+)(?=[A-Za-z0-9._~+/=-]*[\d._~+/=-]|[A-Za-z]{20})[A-Za-z0-9._~+/=-]{4,}/g,
    "$1<redacted>",
  ],
];

// No hyphen: dated slug (worktree-feat-...-2026-11-17-x) passes.
const HIGH_ENTROPY = /\b(?=[A-Za-z0-9_+=]*\d)(?=[A-Za-z0-9_+=]*[A-Za-z])[A-Za-z0-9_+=]{32,}\b/g;
const EMAIL = /(?<![\p{L}\p{N}_.+-])[\p{L}\p{N}_.+-]+@[\p{L}\p{N}_-]+\.[\p{L}\p{N}_.-]+/gu;

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Replaces the home directory with `~`. On Windows accepts `\`, `\\` (JSON) and `/` as separator.
 * @param {string} text
 * @param {string | undefined} home
 */
function replaceHome(text, home) {
  const h = (home ?? "").replace(/[\\/]+$/, "");
  if (!h) return text;
  const windows = /^[A-Za-z]:/.test(h);
  const body = h
    .split(/[\\/]+/)
    .map(escapeRe)
    .join(windows ? "(?:\\\\\\\\|\\\\|/)" : "/");
  // Lookahead: `/Users/x` does not cut `/Users/xavier`.
  return text.replace(new RegExp(`${body}(?![A-Za-z0-9_-])`, windows ? "gi" : "g"), "~");
}

// Home of any user (macOS, Linux, Windows with `\`, `\\` or `/`); another person's name does not leave the report.
// Windows names may hold spaces (`Ana Maria`): the name runs to the next separator, quote or line end.
const ANY_HOME =
  /(?<![\p{L}\p{N}_.-])(?:\/(?:Users|home)[\\/]+[\p{L}\p{N}_.@+-]+|[A-Za-z]:[\\/]+Users[\\/]+[^\\/"'\n\r<>|:*?]+)/giu;

/**
 * @param {string} text
 * @param {{ home?: string }} [opts]
 * @returns {string}
 */
export function redact(text, { home } = {}) {
  let out = replaceHome(String(text), home).replace(ANY_HOME, "~");
  for (const re of WHOLE_PATTERNS) out = out.replace(re, "<redacted>");
  for (const [re, to] of KEEP_PREFIX) out = out.replace(re, /** @type {string} */ (to));
  return out.replace(HIGH_ENTROPY, "<redacted>").replace(EMAIL, "<email>");
}

/**
 * Redacts, collapses spaces and cuts to `max` characters (with `…` at the end when cut).
 * @param {string} text
 * @param {number} max
 * @param {{ home?: string }} [opts]
 * @returns {string}
 */
export function quote(text, max, opts) {
  const s = redact(text, opts).replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
