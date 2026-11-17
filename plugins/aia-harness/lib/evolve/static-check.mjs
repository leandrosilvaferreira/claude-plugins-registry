/**
 * Static checks over `{ path: content }` maps for a lens candidate (contracts section 10).
 * Checks run in a fixed order; the first failure wins. Pure: no IO.
 *
 * @module evolve/static-check
 */
import { checkAgentDescription } from "../validate/agent-description.mjs";
import { detectAssetType, validateFrontmatter } from "../validate/frontmatter.mjs";
import { routingRows, syncRoutingRow } from "./claude-md-regions.mjs";
import { fieldsOf, kernelReason, surfaceOf, unquote } from "./surfaces.mjs";

/**
 * @param {string | undefined} value
 * @returns {string[]} Items of a `paths:` value (block list, inline list or one scalar).
 */
function parsePaths(value) {
  const v = (value ?? "").trim();
  if (v.startsWith("[")) {
    try {
      const j = JSON.parse(v);
      return Array.isArray(j) ? j.map(String) : [];
    } catch {
      return v
        .slice(1, -1)
        .split(",")
        .map((s) => unquote(s));
    }
  }
  const items = v
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return items.map((l) => unquote(l.replace(/^-\s*/, "")));
}

/**
 * @param {{
 *   parent: Record<string, string>, next: Record<string, string | null>,
 *   kernelExtraPaths?: string[], hookSources?: Record<string, string>
 * }} p `next` holds only the changed paths; `null` deletes a file.
 * @returns {{ pass: boolean, reason: string | null, detail?: string, changed: string[],
 *   vendored: string[], routingSync: Record<string, string> | null }}
 */
export function checkFiles(p) {
  const { parent, next } = p;
  const extra = p.kernelExtraPaths ?? [];
  /** @param {string} reason @param {string} [detail] */
  const fail = (reason, detail) => ({
    pass: false,
    reason,
    detail,
    changed: /** @type {string[]} */ ([]),
    vendored: /** @type {string[]} */ ([]),
    routingSync: null,
  });

  // 1. no-op
  /** @type {Record<string, string | null>} */
  const changed = {};
  for (const [path, content] of Object.entries(next)) {
    if (content !== (parent[path] ?? null)) changed[path] = content;
  }
  const paths = Object.keys(changed);
  if (paths.length === 0) return fail("no-op");

  // 2 to 4. code, surface, kernel
  const code = paths.find((x) => x.endsWith(".mjs"));
  if (code) return fail("static.code-file", code);
  const outside = paths.find((x) => surfaceOf(x) === null);
  if (outside) return fail("static.outside-surface", outside);
  for (const path of paths) {
    const why = kernelReason(parent, path, changed[path], extra, p.hookSources);
    if (why) return fail("static.kernel-touched", `${path}: ${why}`);
  }

  // 5. frontmatter (only what the change introduces)
  for (const path of paths) {
    const text = changed[path];
    const type = detectAssetType(path);
    if (text === null || !type || (type !== "agent" && type !== "rule" && type !== "skill"))
      continue;
    const before = parent[path];
    const old = before === undefined ? [] : validateFrontmatter(before, type).errors;
    const fresh = validateFrontmatter(text, type).errors.filter((e) => !old.includes(e));
    if (fresh.length) return fail("static.frontmatter", `${path}: ${fresh[0]}`);
    if (type === "rule") {
      const f = fieldsOf(text);
      if (
        f.has("paths") &&
        !(parsePaths(f.get("paths")).length && parsePaths(f.get("paths")).every(Boolean))
      ) {
        return fail("static.frontmatter", `${path}: paths must be a non-empty list of globs`);
      }
    }
  }

  // 6. agent description
  /** @type {{ name: string, description: string }[]} */
  const described = [];
  for (const path of paths) {
    const text = changed[path];
    if (surfaceOf(path) !== "agents" || text === null) continue;
    const desc = unquote(fieldsOf(text).get("description") ?? "");
    if (desc === unquote(fieldsOf(parent[path]).get("description") ?? "")) continue;
    const check = checkAgentDescription(desc);
    if (!check.ok) return fail("static.agent-description", `${path}: ${check.violations[0]}`);
    const name =
      unquote(fieldsOf(text).get("name") ?? "") ||
      (path.split("/").pop() ?? "").replace(/\.md$/, "");
    described.push({ name, description: desc });
  }

  // 7. routing table sync (reported, never written)
  /** @type {Record<string, string>} */
  const routing = {};
  for (const claudePath of Object.keys(parent).filter((x) => /(^|\/)CLAUDE\.md$/.test(x))) {
    let text = changed[claudePath] ?? parent[claudePath];
    if (text === null) continue;
    const rows = routingRows(text);
    for (const d of described.filter((x) => rows.has(x.name))) {
      const r = syncRoutingRow(text, d.name, d.description);
      if ("error" in r) return fail(r.error, d.name);
      text = r.text;
    }
    if (text !== (changed[claudePath] ?? parent[claudePath])) routing[claudePath] = text;
  }

  // 8. dangling reference to a deleted agent or skill
  for (const path of paths) {
    const name = deletedName(parent, path, changed[path]);
    if (!name) continue;
    const re = new RegExp(`(?<![\\w-])${name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\w-])`);
    // Parent files plus files the candidate adds: a new file may cite the deleted name.
    for (const [other, text] of Object.entries({ ...parent, ...changed })) {
      const now = other in changed ? changed[other] : text;
      if (other !== path && now !== null && re.test(now)) {
        return fail("static.dangling-reference", `${name} is still cited in ${other}`);
      }
    }
  }

  const vendored = paths.filter((x) => (parent[x] ?? "").includes("<!-- Vendored from "));
  return {
    pass: true,
    reason: null,
    changed: paths,
    vendored,
    routingSync: Object.keys(routing).length ? routing : null,
  };
}

/**
 * @param {Record<string, string>} parent
 * @param {string} path
 * @param {string | null} next
 * @returns {string | null} Name of the agent or skill this change deletes.
 */
function deletedName(parent, path, next) {
  if (next !== null || parent[path] === undefined) return null;
  const surface = surfaceOf(path);
  const skillMd = /^\.claude\/skills\/([^/]+)\/SKILL\.md$/.exec(path);
  if (surface !== "agents" && !skillMd) return null;
  const fromFile = skillMd ? skillMd[1] : (path.split("/").pop() ?? "").replace(/\.md$/, "");
  return unquote(fieldsOf(parent[path]).get("name") ?? "") || fromFile;
}
