/**
 * Small filesystem writers used by applyPlan: .gitignore update and file write.
 *
 * @module apply/fs-writes
 */
import fs from "node:fs";
import path from "node:path";
import { readText } from "../util/fs.mjs";
import { GITIGNORE_HEADER } from "../util/gitignore.mjs";

/**
 * @param {string} root
 * @param {string[]} entries
 * @param {boolean} dryRun
 * @returns {boolean} whether the gitignore was (or would be) changed
 */
export function ensureGitignore(root, entries, dryRun) {
  const file = path.join(root, ".gitignore");
  const current = readText(file) ?? "";
  const lines = new Set(current.split(/\r?\n/).map((l) => l.trim()));
  const missing = entries.filter((e) => !lines.has(e));
  if (missing.length === 0) return false;
  if (!dryRun) {
    const addition = `${current && !current.endsWith("\n") ? "\n" : ""}${GITIGNORE_HEADER}\n${missing.join("\n")}\n`;
    fs.appendFileSync(file, addition);
  }
  return true;
}

/**
 * @param {string} target
 * @param {string} content
 * @param {boolean} executable
 */
export function writeFile(target, content, executable) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  if (executable) fs.chmodSync(target, 0o755);
}
