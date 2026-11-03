/**
 * Best-effort graphify-vs-grep usage counter for `graphify-check`. Node builtins only.
 * @module doctor/graphify-usage
 */
import fs from "node:fs";
import path from "node:path";

/**
 * Count graphify lookups vs grep/rg calls in the newest transcripts.
 * @param {string} home
 * @param {string} dir
 * @returns {{ graphify: number, grep: number } | null}
 */
export function readUsage(home, dir) {
  try {
    const slug = path.resolve(dir).replace(/[^a-zA-Z0-9]/g, "-");
    const tdir = path.join(home, ".claude", "projects", slug);
    const files = fs
      .readdirSync(tdir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ f, m: fs.statSync(path.join(tdir, f)) }))
      .filter((x) => x.m.size < 20_000_000)
      .sort((a, b) => b.m.mtimeMs - a.m.mtimeMs)
      .slice(0, 5);
    if (files.length === 0) return null;
    let graphify = 0;
    let grep = 0;
    for (const { f } of files) {
      for (const line of fs.readFileSync(path.join(tdir, f), "utf8").split("\n")) {
        if (!line.includes('"tool_use"')) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const content = msg?.message?.content;
        if (!Array.isArray(content)) continue;
        for (const c of content) {
          if (c?.type !== "tool_use") continue;
          const cmd = String(c.input?.command ?? "");
          if (c.name === "Grep") grep++;
          else if (c.name === "Bash" && /(^|[;&|\s])graphify\s+(query|explain|path)\b/.test(cmd))
            graphify++;
          else if (c.name === "Bash" && /(^|[;&|\s])(rg|grep)\s/.test(cmd)) grep++;
        }
      }
    }
    return { graphify, grep };
  } catch {
    return null;
  }
}
