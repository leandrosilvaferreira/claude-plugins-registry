/**
 * simple-git-hooks editor: adds the rebuild command to the hooks object of
 * `.simple-git-hooks.json` or the `"simple-git-hooks"` key of package.json.
 * package.json is patched textually (only the hooks object is re-serialized) so
 * the rest of the file stays byte-identical. No IO. Node builtins only.
 * @module tools/graphify-hook-sgh
 */
import { REBUILD_HOOKS, guarded } from "./graphify-hook-editors.mjs";

/**
 * Index just past the `}` matching the `{` at `open`, or -1.
 * @param {string} text
 * @param {number} open
 * @returns {number}
 */
function objectEnd(text, open) {
  let depth = 0;
  let inStr = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * @param {Record<string, any>} target - mutated
 * @returns {boolean} whether anything changed
 */
function addCommands(target) {
  let changed = false;
  for (const h of REBUILD_HOOKS) {
    const cur = typeof target[h] === "string" ? target[h] : "";
    if (cur.includes("graphify-rebuild.mjs")) continue;
    const cmd = guarded(h, ' "$@"');
    target[h] = cur ? `${cmd}; ${cur}` : cmd;
    changed = true;
  }
  return changed;
}

/**
 * @param {string} text - package.json or .simple-git-hooks.json content (LF)
 * @param {boolean} inPackage - hooks live under the "simple-git-hooks" key
 * @returns {string | null | { error: string }}
 */
export function simpleGitHooksAdd(text, inPackage) {
  /** @type {any} */
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { error: "simple-git-hooks: config is not valid JSON; add the hooks manually" };
  }
  const target = inPackage ? json["simple-git-hooks"] : json;
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return {
      error: "simple-git-hooks: config is not an object (module config?); add the hooks manually",
    };
  }
  if (!addCommands(target)) return null;
  const unit = text.match(/^([ \t]+)"/m)?.[1] ?? "  ";
  if (!inPackage) return JSON.stringify(json, null, unit) + (text.endsWith("\n") ? "\n" : "");

  const keyRe = new RegExp(`^${unit}"simple-git-hooks"[ \\t]*:[ \\t]*\\{`, "m");
  const m = keyRe.exec(text);
  const open = m ? m.index + m[0].length - 1 : -1;
  const end = open < 0 ? -1 : objectEnd(text, open);
  if (end < 0) {
    return {
      error:
        "simple-git-hooks: package.json layout is not canonical; add the rebuild commands manually",
    };
  }
  const body = JSON.stringify(target, null, unit).replace(/\n/g, `\n${unit}`);
  return text.slice(0, open) + body + text.slice(end);
}
