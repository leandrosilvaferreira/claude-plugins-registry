/**
 * Glob → RegExp for repository-relative paths. Replaces `path.matchesGlob`, which
 * needs Node 22 while the package supports `node >=18`.
 *
 * Supported: `**` (any path), a leading or inner `**` followed by `/` (zero or more
 * directories), `*` (no `/`), `?` (one char, no `/`), `{a,b}` (flat alternation).
 * Separator is always `/`; callers normalize Windows paths first.
 * shortcut: no `[...]` classes and no nested braces, upgrade when a glob needs them.
 *
 * @module util/glob
 */

/**
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let re = "";
  let inBrace = false;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (ch === "{" && !inBrace && glob.indexOf("}", i) !== -1) {
      inBrace = true;
      re += "(?:";
    } else if (ch === "}" && inBrace) {
      inBrace = false;
      re += ")";
    } else if (ch === "," && inBrace) {
      re += "|";
    } else {
      re += ch.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/**
 * @param {string} path Repository-relative path with `/` separators.
 * @param {string[]} globs
 * @returns {boolean}
 */
export function matchesAny(path, globs) {
  return globs.some((g) => globToRegExp(g).test(path));
}
