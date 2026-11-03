/**
 * Pure text editors that add the graphify rebuild invocation to each hook
 * manager's config (lefthook YAML, pre-commit YAML). simple-git-hooks lives in
 * graphify-hook-sgh.mjs. Each returns the new text, null when already wired, or
 * `{ error }` when the layout is unsupported. Input is LF text (the planner
 * normalizes CRLF). No IO. Node builtins only.
 * @module tools/graphify-hook-editors
 */

/** Marker present on every line the adapters write. */
export const REBUILD_MARKER = "aia-harness:graphify-rebuild";
/** Git hooks that trigger a rebuild. */
export const REBUILD_HOOKS = ["post-commit", "post-checkout", "post-merge", "post-rewrite"];
/** Runner path, relative to the repo root (hooks run from the work-tree root). */
export const SCRIPT = ".claude/hooks/graphify-rebuild.mjs";

/**
 * Shell command that skips silently when the runner is not installed.
 * @param {string} hook
 * @param {string} [args] - extra argument text, with a leading space
 * @returns {string}
 */
export function guarded(hook, args = "") {
  // `test -f`, not `[ -f ]`: a YAML plain scalar cannot start with `[`.
  return `test -f ${SCRIPT} && node ${SCRIPT} ${hook}${args} || true`;
}

/** @param {string} l */
const isContent = (l) => l.trim() !== "" && !l.trim().startsWith("#");
/** @param {string} l */
const indentOf = (l) => l.match(/^(\s*)/)?.[1] ?? "";

/**
 * Index range [start, end) of a top-level YAML key's block. Column-0 sequence
 * items (`- x`) belong to the block, as in `pre-commit sample-config`.
 * @param {string[]} lines
 * @param {string} key
 * @returns {{ start: number, end: number, inline: boolean } | null}
 */
function topBlock(lines, key) {
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(.*)$`);
  const start = lines.findIndex((l) => re.test(l));
  if (start < 0) return null;
  const tail = (lines[start].match(re)?.[1] ?? "").replace(/#.*$/, "").trim();
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]) && !lines[i].startsWith("#") && !/^-(\s|$)/.test(lines[i])) {
      end = i;
      break;
    }
  }
  while (end > start + 1 && lines[end - 1].trim() === "") end--;
  return { start, end, inline: tail !== "" };
}

/**
 * Adds the rebuild command to lefthook YAML text.
 * @param {string} text
 * @param {string} hook
 * @returns {string | null | { error: string }}
 */
export function lefthookAdd(text, hook) {
  const lines = text.split(/\r?\n/);
  const b = topBlock(lines, hook);
  const run = guarded(hook, " {0}");
  const entry = (/** @type {string} */ ind, /** @type {string} */ unit) => [
    `${ind}aia-graphify-rebuild:`,
    `${ind}${unit}run: ${run}  # ${REBUILD_MARKER}`,
  ];
  if (!b) {
    const out = [...lines];
    while (out.length && out[out.length - 1].trim() === "") out.pop();
    out.push("", `${hook}:`, "  commands:", ...entry("    ", "  "));
    return out.join("\n") + "\n";
  }
  if (b.inline)
    return { error: `lefthook: '${hook}:' has an inline value; add the command manually` };
  const block = lines.slice(b.start, b.end);
  if (block.some((l) => l.includes(REBUILD_MARKER))) return null;
  const body = block.slice(1);
  const childInd = indentOf(body.find(isContent) ?? "  x");
  /** @param {string} k @returns {number | { error: string }} index in body, -1 when absent */
  const find = (k) => {
    const re = new RegExp(`^${childInd}${k}:(.*)$`);
    const i = body.findIndex((l) => re.test(l));
    if (i < 0) return -1;
    const tail = (body[i].match(re)?.[1] ?? "").replace(/#.*$/, "").trim();
    return tail
      ? { error: `lefthook: '${hook}.${k}' has an inline value; add the command manually` }
      : i;
  };
  const after = (/** @type {number} */ i) => body.slice(i + 1).find(isContent);
  const out = [...lines];
  const ci = find("commands");
  if (typeof ci === "object") return ci;
  if (ci >= 0) {
    const next = after(ci);
    const unit =
      next && indentOf(next).length > childInd.length
        ? indentOf(next).slice(childInd.length)
        : "  ";
    out.splice(b.start + 2 + ci, 0, ...entry(childInd + unit, unit));
    return out.join("\n");
  }
  const ji = find("jobs");
  if (typeof ji === "object") return ji;
  if (ji >= 0) {
    const next = after(ji);
    const item = next && /^\s*-(\s|$)/.test(next) ? indentOf(next) : childInd + "  ";
    out.splice(
      b.start + 2 + ji,
      0,
      `${item}- name: aia-graphify-rebuild`,
      `${item}  run: ${run}  # ${REBUILD_MARKER}`,
    );
    return out.join("\n");
  }
  out.splice(b.start + 1, 0, "  commands:", ...entry("    ", "  "));
  return out.join("\n");
}

/**
 * Adds the local rebuild hooks (one per stage) to a pre-commit config.
 * @param {string} text
 * @returns {string | null | { error: string }}
 */
export function preCommitAdd(text) {
  if (text.includes(REBUILD_MARKER)) return null;
  let lines = text.split(/\r?\n/);

  // 1. default_install_hook_types must list every stage we use.
  const want = ["pre-commit", ...REBUILD_HOOKS];
  const di = lines.findIndex((l) => /^default_install_hook_types:/.test(l));
  if (di < 0) {
    const at = lines.findIndex((l) => /^repos:/.test(l));
    lines.splice(at < 0 ? 0 : at, 0, `default_install_hook_types: [${want.join(", ")}]`);
  } else {
    const flow = lines[di].match(/^default_install_hook_types:\s*\[(.*)\]\s*(#.*)?$/);
    if (flow) {
      const have = flow[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const merged = [...have, ...want.filter((w) => !have.includes(w))];
      lines[di] = `default_install_hook_types: [${merged.join(", ")}]`;
    } else if (/^default_install_hook_types:\s*(#.*)?$/.test(lines[di])) {
      let last = di;
      let ind = "  ";
      /** @type {string[]} */
      const have = [];
      for (let i = di + 1; i < lines.length; i++) {
        const m = lines[i].match(/^(\s*)-\s*(\S+)/);
        if (!m) break;
        last = i;
        ind = m[1];
        have.push(m[2]);
      }
      lines.splice(
        last + 1,
        0,
        ...want.filter((w) => !have.includes(w)).map((w) => `${ind}- ${w}`),
      );
    } else {
      return {
        error:
          "pre-commit: unsupported default_install_hook_types layout; add the hook types manually",
      };
    }
  }

  // 2. local repo entry with one hook per stage, indented like the existing items.
  const rb = topBlock(lines, "repos");
  let ind = "  ";
  if (rb && rb.inline) {
    if (!/^repos:\s*\[\s*\]\s*(#.*)?$/.test(lines[rb.start])) {
      return { error: "pre-commit: unsupported inline repos value; add the local hooks manually" };
    }
    lines[rb.start] = "repos:";
  } else if (rb) {
    const first = lines.slice(rb.start + 1, rb.end).find(isContent);
    if (first) {
      if (!/^\s*-(\s|$)/.test(first))
        return { error: "pre-commit: unrecognised repos layout; add the local hooks manually" };
      ind = indentOf(first);
    }
  }
  const entry = [
    `${ind}- repo: local  # ${REBUILD_MARKER}`,
    `${ind}  hooks:`,
    ...REBUILD_HOOKS.flatMap((h) => [
      `${ind}    - id: aia-graphify-rebuild-${h}`,
      `${ind}      name: graphify rebuild (${h})`,
      `${ind}      language: system`,
      `${ind}      entry: sh -c '${guarded(h)}'`,
      `${ind}      stages: [${h}]`,
      `${ind}      always_run: true`,
      `${ind}      pass_filenames: false`,
    ]),
  ];
  const rb2 = topBlock(lines, "repos");
  if (!rb2) {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    lines = [...lines, "repos:", ...entry];
    return lines.join("\n") + "\n";
  }
  lines.splice(rb2.end, 0, ...entry);
  return lines.join("\n");
}

const OLD_BLOCKS = [
  ["# graphify-hook-start", "# graphify-hook-end"],
  ["// graphify-hook-start", "// graphify-hook-end"],
  ["# graphify-checkout-hook-start", "# graphify-checkout-hook-end"],
  ["// graphify-checkout-hook-start", "// graphify-checkout-hook-end"],
];

/**
 * Removes old `graphify hook install` blocks. Returns the remaining text and
 * whether anything was removed; `empty` is true when only a shebang is left.
 * @param {string} text
 * @returns {{ text: string, removed: boolean, empty: boolean }}
 */
export function stripOldGraphifyBlocks(text) {
  let lines = text.split("\n");
  let removed = false;
  for (const [start, end] of OLD_BLOCKS) {
    const s = lines.findIndex((l) => l.trim() === start);
    const e = lines.findIndex((l, i) => i >= s && l.trim() === end);
    if (s >= 0 && e >= s) {
      lines = [...lines.slice(0, s), ...lines.slice(e + 1)];
      removed = true;
    }
  }
  const rest = lines.filter((l) => l.trim() !== "" && !l.startsWith("#!"));
  return { text: lines.join("\n"), removed, empty: rest.length === 0 };
}
