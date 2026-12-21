#!/usr/bin/env node
// Deterministic audit of a subagent's YAML frontmatter (.claude/agents/<name>.md).
// Usage: node frontmatter-check.mjs <file.md> [--agents-dir <dir>]
// Output: JSON { file, fields, errors[], warnings[], descriptionChars, totalDescriptionTokens }.
// Exit 0 without errors, 1 with errors, 2 on invalid usage.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Known frontmatter fields; an array lists the allowed values, null means free-form. */
const KNOWN = {
  name: null,
  description: null,
  tools: null,
  disallowedTools: null,
  model: null,
  permissionMode: [
    "default",
    "acceptEdits",
    "auto",
    "dontAsk",
    "bypassPermissions",
    "plan",
    "manual",
  ],
  maxTurns: null,
  autoCompactWindow: null,
  skills: null,
  mcpServers: null,
  hooks: null,
  memory: ["user", "project", "local"],
  background: ["true", "false"],
  omitClaudeMd: ["true", "false"],
  effort: ["low", "medium", "high", "xhigh", "max"],
  isolation: ["worktree"],
  color: ["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"],
  initialPrompt: null,
  experimental: null,
};
const MODEL_ALIASES = ["sonnet", "opus", "haiku", "fable", "inherit"];
const REMOVED_TOOLS = [
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "Workflow",
  "EndConversation",
  "ScheduleWakeup",
];
const EMPHASIS = /\b(MUST|CRITICAL|IMPORTANT|NEVER|ALWAYS|MUST BE USED)\b/;

/**
 * Simple edit distance, used to suggest the right field after a typo.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function distance(a, b) {
  /** @type {number[][]} */
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
  return dp[a.length][b.length];
}

/**
 * @typedef {{ ok: true, fields: Record<string, string>, blockStyle: Record<string, string> }} ParsedOk
 * @typedef {{ ok: false, reason: string }} ParsedFail
 */

/**
 * Minimal frontmatter parser: top-level keys, > and | blocks, indented lists and maps.
 * @param {string} text
 * @returns {ParsedOk | ParsedFail}
 */
export function parseFrontmatter(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0] !== "---") return { ok: false, reason: "first line is not ---" };
  const end = lines.indexOf("---", 1);
  if (end === -1) return { ok: false, reason: "frontmatter has no closing ---" };
  /** @type {Record<string, string>} */
  const fields = {};
  /** @type {Record<string, string>} */
  const blockStyle = {};
  /** @type {string | null} */
  let current = null;
  for (const line of lines.slice(1, end)) {
    if (/\t/.test(line.match(/^\s*/)?.[0] ?? ""))
      return { ok: false, reason: "tab in indentation" };
    const key = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (key) {
      current = key[1];
      const value = key[2].trim();
      if (value === ">" || value === ">-" || value === "|" || value === "|-") {
        blockStyle[current] = value[0];
        fields[current] = "";
      } else {
        // An inline YAML comment (space + #) outside quotes is not part of the value.
        const unquoted = /^["']/.test(value) ? value : value.replace(/\s+#.*$/, "");
        fields[current] = unquoted.replace(/^["']|["']$/g, "");
      }
      continue;
    }
    // An unindented "- item" is still a list item of the open key.
    if (current && (/^\s+/.test(line) || /^-\s/.test(line))) {
      const piece = line.trim();
      const sep = blockStyle[current] === "|" ? "\n" : " ";
      fields[current] = fields[current] ? `${fields[current]}${sep}${piece}` : piece;
    }
  }
  return { ok: true, fields, blockStyle };
}

/**
 * @param {string} file
 * @returns {string}
 */
function descriptionOf(file) {
  const parsed = parseFrontmatter(fs.readFileSync(file, "utf8"));
  return parsed.ok ? (parsed.fields.description ?? "") : "";
}

/**
 * @typedef {object} AuditResult
 * @property {string} file
 * @property {Record<string, string>} fields
 * @property {string[]} errors
 * @property {string[]} warnings
 * @property {number} descriptionChars
 * @property {number} [totalDescriptionTokens]
 */

/**
 * Audit one agent file; agentsDir, when given, adds the total description token estimate.
 * @param {string} file
 * @param {string} [agentsDir]
 * @returns {AuditResult}
 */
export function audit(file, agentsDir) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  const parsed = parseFrontmatter(fs.readFileSync(file, "utf8"));
  if (!parsed.ok)
    return { file, fields: {}, errors: [parsed.reason], warnings, descriptionChars: 0 };
  const { fields, blockStyle } = parsed;

  for (const key of Object.keys(fields)) {
    if (key in KNOWN) continue;
    const near = Object.keys(KNOWN).find((k) => distance(k.toLowerCase(), key.toLowerCase()) <= 2);
    errors.push(
      `unknown field "${key}" is silently ignored${near ? ` (did you mean "${near}"?)` : ""}`,
    );
  }

  const name = fields.name ?? "";
  if (!name) errors.push("no name: the file becomes documentation, not an agent");
  if (name.includes(":")) errors.push("name with ':' (reserved for plugins) is ignored");
  if (name.startsWith("-")) errors.push("name starting with '-' is ignored");
  if (name.length > 256) errors.push("name over 256 characters is ignored");
  if (name && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name))
    warnings.push("name is not lowercase kebab-case");
  if (name && name !== path.basename(file, ".md"))
    warnings.push(`name "${name}" differs from the file name`);

  const description = fields.description ?? "";
  if (!description) errors.push("no description: the agent is ignored");
  if (blockStyle.description === "|")
    warnings.push("description in | block keeps line breaks; use >");
  if (description && description.length < 40)
    warnings.push("description too short to route (under 40 characters)");
  if (description.length > 600)
    warnings.push(`description is long (${description.length} characters): put detail in the body`);
  if (
    description &&
    !/\buse proactively\b|\buse\b[\w\s]{0,20}?\b(when|after|before|for)\b/i.test(description)
  )
    warnings.push(
      'description has no trigger ("Use proactively when …", "Use when …", "Use after …")',
    );
  if (EMPHASIS.test(description))
    warnings.push("description with uppercase emphasis (MUST/CRITICAL/…): causes over-triggering");
  if (/<example>/i.test(description))
    warnings.push("description with <example>: costs tokens in every session");

  const model = fields.model;
  // Aliases, Anthropic ids, and provider ids (Bedrock `anthropic.claude-…:0`, Vertex `claude-…@date`).
  if (
    model &&
    !MODEL_ALIASES.includes(model) &&
    !/^claude-[a-z0-9-]+$/.test(model) &&
    !/^[a-z0-9.-]*claude[a-z0-9.:@-]*$/i.test(model)
  )
    errors.push(`model "${model}" is invalid (alias ${MODEL_ALIASES.join("|")} or full id)`);
  if (!model) warnings.push("no model: inherits from the caller or the hook; declare the model");

  for (const [key, allowed] of Object.entries(KNOWN)) {
    if (!allowed || fields[key] === undefined || fields[key] === "") continue;
    if (!allowed.includes(fields[key]))
      errors.push(`${key} "${fields[key]}" is invalid (${allowed.join("|")})`);
  }

  const tools = `${fields.tools ?? ""}`;
  for (const t of REMOVED_TOOLS)
    if (new RegExp(`\\b${t}\\b`).test(tools))
      warnings.push(`tools lists ${t}, removed from every subagent`);
  if (/\bSkill\b/.test(tools))
    warnings.push("tools lists Skill: it only invokes a skill at runtime; to preload, use skills:");

  /** @type {number | undefined} */
  let totalDescriptionTokens;
  if (agentsDir && fs.existsSync(agentsDir)) {
    const chars = fs
      .readdirSync(agentsDir)
      .filter((f) => f.endsWith(".md"))
      .reduce((sum, f) => sum + descriptionOf(path.join(agentsDir, f)).length, 0);
    // shortcut: tokens estimated as chars/4; switch to a real count if the total gets near the limit.
    totalDescriptionTokens = Math.round(chars / 4);
    if (totalDescriptionTokens > 15000)
      warnings.push(
        `combined descriptions ~${totalDescriptionTokens} tokens (official warning above 15000)`,
      );
  }

  return {
    file,
    fields,
    errors,
    warnings,
    descriptionChars: description.length,
    totalDescriptionTokens,
  };
}

// realpath on both sides: import.meta.url is already resolved, argv[1] keeps the symlinked path.
const isMain = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      fs.realpathSync.native(process.argv[1]) ===
        fs.realpathSync.native(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();
if (isMain) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  const dirIndex = args.indexOf("--agents-dir");
  const agentsDir = dirIndex >= 0 ? args[dirIndex + 1] : file && path.dirname(file);
  if (!file || !fs.existsSync(file)) {
    process.stderr.write("usage: node frontmatter-check.mjs <file.md> [--agents-dir <dir>]\n");
    process.exitCode = 2;
  } else {
    const result = audit(file, agentsDir || undefined);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.errors.length > 0 ? 1 : 0;
  }
}
