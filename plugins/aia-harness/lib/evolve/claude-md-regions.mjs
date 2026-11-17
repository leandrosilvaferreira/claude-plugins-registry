/**
 * CLAUDE.md regions the loop may not touch (spec "Regra do CLAUDE.md"): sections, kernel
 * lines, routing-table rows. Line numbers are 1-based. BOM and CRLF do not change the result.
 * Pure: no IO.
 *
 * @module evolve/claude-md-regions
 */
import { ROOT_CLAUDE_MD_SECTIONS } from "../generate/root-sections.mjs";

/** @typedef {{ level: number, title: string, start: number, end: number }} Section */

/**
 * @param {string} text
 * @returns {string[]}
 */
function toLines(text) {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * ATX sections outside code fences. A section ends before the next heading of equal or higher rank.
 * @param {string} text
 * @returns {Section[]}
 */
export function splitSections(text) {
  const lines = toLines(text);
  /** @type {Section[]} */
  const out = [];
  let fence = "";
  lines.forEach((line, idx) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = "";
      return;
    }
    if (f) {
      fence = f[1];
      return;
    }
    const h = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line);
    if (h) {
      out.push({
        level: h[1].length,
        title: h[2].replace(/[ \t]+#+$/, ""),
        start: idx + 1,
        end: lines.length,
      });
    }
  });
  out.forEach((s, i) => {
    const next = out.slice(i + 1).find((n) => n.level <= s.level);
    if (next) s.end = next.start - 1;
  });
  return out;
}

/**
 * Rows of the agent routing table: `| \`name\` | ... |`.
 * @param {string} text
 * @returns {Map<string, number>} Agent name to line number (first row wins).
 */
export function routingRows(text) {
  /** @type {Map<string, number>} */
  const rows = new Map();
  toLines(text).forEach((line, idx) => {
    const m = /^\|\s*`([^`]+)`\s*\|.*\|\s*$/.exec(line.trim());
    if (m && !rows.has(m[1])) rows.set(m[1], idx + 1);
  });
  return rows;
}

/**
 * @param {string} heading Manifest heading such as `## graphify`.
 * @returns {string}
 */
const titleOf = (heading) => heading.replace(/^#+\s+/, "").trim();

/**
 * True when the line holds an `@`-import Claude Code would expand: `@` at line start or after
 * whitespace, then a path-like run (`@./x`, `@/x`, `@~/x`, `@x/y`, `@file.md`). Inline code
 * spans are ignored; an e-mail address has no whitespace before the `@`.
 * @param {string} line
 * @returns {boolean}
 */
function hasImportToken(line) {
  const t = line.trim();
  if (/^@\S+$/.test(t)) return true;
  return /(?:^|\s)@(?:\.{1,2}\/|\/|~\/|[\w.-]+\/|[\w-]+\.\w)\S*/.test(t.replace(/`[^`]*`/g, ""));
}

/**
 * Kernel lines per rules 1 to 4 of the spec. The section that owns a marker is the innermost
 * one above it, so a marker in a child never locks the parent body.
 * @param {string} text
 * @param {typeof ROOT_CLAUDE_MD_SECTIONS} [manifest]
 * @returns {Set<number>}
 */
export function kernelLineSet(text, manifest = ROOT_CLAUDE_MD_SECTIONS) {
  const lines = toLines(text);
  const sections = splitSections(text);
  /** @type {Set<number>} */
  const kernel = new Set();
  /** @param {number} from @param {number} to */
  const addRange = (from, to) => {
    for (let n = from; n <= to; n++) kernel.add(n);
  };

  const markedTitles = new Set(manifest.filter((e) => e.marker).map((e) => titleOf(e.heading)));
  const headings = new Set(manifest.map((e) => e.heading));
  for (const s of sections) if (markedTitles.has(s.title)) addRange(s.start, s.end);

  lines.forEach((line, idx) => {
    const n = idx + 1;
    const t = line.trim();
    if (/^\s*<!-- aia-harness:/.test(line)) {
      const owner = sections.filter((s) => s.start <= n && n <= s.end).pop();
      if (owner) addRange(owner.start, owner.end);
      else kernel.add(n);
    }
    if (headings.has(t) || hasImportToken(t)) kernel.add(n);
  });
  for (const n of routingRows(text).values()) kernel.add(n);
  return kernel;
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function kernelLines(text) {
  const set = kernelLineSet(text);
  return toLines(text).filter((_, i) => set.has(i + 1));
}

/**
 * @param {string} parentText
 * @param {string} candidateText
 * @returns {boolean} True when the kernel lines, in order, match byte for byte.
 */
export function kernelIntact(parentText, candidateText) {
  const a = kernelLines(parentText);
  const b = kernelLines(candidateText);
  return a.length === b.length && a.every((l, i) => l === b[i]);
}

/**
 * Rewrite the description cell of one routing row. A missing row needs no sync.
 * @param {string} text
 * @param {string} agentName
 * @param {string} description
 * @returns {{ text: string } | { error: "static.routing-desync" }}
 */
export function syncRoutingRow(text, agentName, description) {
  if (description.includes("|") || /[\r\n]/.test(description))
    return { error: "static.routing-desync" };
  const at = routingRows(text).get(agentName);
  if (at === undefined) return { text };
  const lines = text.split("\n");
  // BOM only shifts column 0 of line 1; routingRows counts lines the same way split does.
  const cr = lines[at - 1].endsWith("\r") ? "\r" : "";
  lines[at - 1] = `| \`${agentName}\` | ${description} |${cr}`;
  return { text: lines.join("\n") };
}
