/**
 * Plans the content of one shell-script git hook file (Husky or a plain git
 * hooks directory). Reads the file; writes nothing. Node builtins only.
 * @module tools/graphify-hook-shell
 */
import fs from "node:fs";

import { REBUILD_MARKER, guarded, stripOldGraphifyBlocks } from "./graphify-hook-editors.mjs";

/**
 * @param {string} p
 * @returns {string | null}
 */
export function read(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/**
 * @param {string} hook
 * @returns {string}
 */
export function shellLine(hook) {
  return `${guarded(hook, ' "$@"')}  # ${REBUILD_MARKER}`;
}

/**
 * Plans one shell-script hook file (Husky or plain git hooks dir).
 * @param {string} file
 * @param {string} hook
 * @param {boolean} stripOld - also remove old graphify blocks from this file
 * @returns {{ content: string | null, kind: "create" | "update", note?: string }}
 */
export function shellHookContent(file, hook, stripOld) {
  const orig = read(file);
  let cur = orig;
  const existed = cur !== null;
  if (cur !== null && stripOld) {
    const s = stripOldGraphifyBlocks(cur);
    cur = s.empty ? "" : s.text;
  }
  if (cur && cur.includes(REBUILD_MARKER))
    return { content: cur === orig ? null : cur, kind: "update" };
  const shebang = cur?.match(/^#!(.*)$/m)?.[1] ?? "";
  if (cur && shebang && !/(sh|bash|zsh|dash)\b/.test(shebang)) {
    return {
      content: null,
      kind: "update",
      note: `${hook}: existing hook is not a shell script; add this line manually: ${shellLine(hook)}`,
    };
  }
  const kind = existed ? "update" : "create";
  if (!cur || !cur.trim()) return { content: `#!/usr/bin/env sh\n${shellLine(hook)}\n`, kind };
  // An unconditional top-level exit/exec would make an appended line dead code.
  const lines = cur.replace(/\n*$/, "").split("\n");
  const at = lines.findIndex((l) => /^(exit|exec)(\s|$)/.test(l));
  if (at >= 0) lines.splice(at, 0, shellLine(hook));
  else lines.push(shellLine(hook));
  return { content: `${lines.join("\n")}\n`, kind };
}
