/**
 * Pure additive merges for settings.json and .mcp.json (existing value always wins).
 *
 * @module apply/merge-json
 */

/**
 * Hook scripts whose matcher group changed between releases. On merge, an
 * existing group with a legacy matcher loses the script's entry when the
 * incoming settings carry it again (under the new matcher).
 */
const SUPERSEDED_HOOK_MATCHERS = [{ script: "graphify-orient.mjs", matchers: ["Bash|Read|Glob"] }];

/**
 * Merge incoming settings.json content into existing settings.json content.
 * Pure function — no IO. Purely additive, exactly like the hook merge this
 * function generalizes: for every key below, once a value already exists in
 * `existing` it always wins — this function only ever ADDS what's missing,
 * it never repairs or overwrites a value the target already has (see
 * `.claude/memory/merge-settings-hooks-dedup-key.md`).
 *
 * Merge rules, applied key by key:
 *   - `permissions.allow` / `permissions.deny` / `permissions.additionalDirectories`
 *     — array union: existing entries are kept in their existing order, then
 *     any incoming entry not already present (exact string match) is appended.
 *   - `env` / `enabledPlugins` / `extraKnownMarketplaces` — object union by
 *     key: an incoming key absent from existing is added; a key that already
 *     exists in existing is left exactly as it is, never overwritten.
 *   - `hooks` — matcher groups are unioned by matcher string; within each
 *     group, hooks[] entries are unioned by serialized {command, args}
 *     identity (see `hookKey` below). Unchanged from before this function
 *     was generalized from hooks-only to every settings.json key.
 *   - every other key (`$schema`, `model`, `permissions.defaultMode`,
 *     `worktree`, the top-level booleans, ...) — the existing value is kept
 *     when the key is already present; the incoming value is added only when
 *     the key is entirely absent from existing.
 *
 * Exception: wherever a merge step below expects a particular shape from
 * `existing` — a plain object at a handled top-level key (`permissions`;
 * `env` / `enabledPlugins` / `extraKnownMarketplaces`; `hooks`), an array at
 * `permissions.allow` / `.deny` / `.additionalDirectories`, or an array at
 * either level inside `hooks` (an event's matcher-group list, or one
 * group's own `hooks[]`) — an existing value of the wrong shape is not
 * preserved. It is discarded, and that position is rebuilt from `incoming`
 * alone: "existing always wins" holds only for a value that already has the
 * shape the merge expects. This is the opposite of `mergeMcpJson`'s choice
 * for a malformed `existing.mcpServers`, which is left untouched verbatim —
 * see that function's docstring for why. The catch-all "every other key"
 * rule below never inspects a value's shape, so it has no such exception.
 *
 * @param {string} existingJson
 * @param {string} incomingJson
 * @returns {string} merged JSON string (2-space indent, trailing newline)
 */
export function mergeSettingsJson(existingJson, incomingJson) {
  const existing = JSON.parse(existingJson);
  const incoming = JSON.parse(incomingJson);

  /** @param {unknown} v */
  const isPlainObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);

  const merged = { ...existing };

  // permissions.{allow,deny,additionalDirectories}: array union. Every other
  // key inside permissions (e.g. defaultMode) follows the generic keep-
  // existing/add-if-absent rule below, same as any other top-level key.
  const ARRAY_UNION_PERMISSION_KEYS = ["allow", "deny", "additionalDirectories"];
  if (isPlainObject(incoming.permissions)) {
    const mergedPerms = { ...(isPlainObject(merged.permissions) ? merged.permissions : {}) };
    for (const key of ARRAY_UNION_PERMISSION_KEYS) {
      if (!Array.isArray(incoming.permissions[key])) continue;
      const existingArr = Array.isArray(mergedPerms[key]) ? mergedPerms[key] : [];
      const seen = new Set(existingArr);
      const unioned = [...existingArr];
      for (const v of incoming.permissions[key]) {
        if (!seen.has(v)) {
          seen.add(v);
          unioned.push(v);
        }
      }
      mergedPerms[key] = unioned;
    }
    for (const [k, v] of Object.entries(incoming.permissions)) {
      if (ARRAY_UNION_PERMISSION_KEYS.includes(k)) continue;
      if (!(k in mergedPerms)) mergedPerms[k] = v;
    }
    merged.permissions = mergedPerms;
  }

  // env / enabledPlugins / extraKnownMarketplaces: object union by key.
  for (const key of ["env", "enabledPlugins", "extraKnownMarketplaces"]) {
    if (!isPlainObject(incoming[key])) continue;
    const mergedObj = { ...(isPlainObject(merged[key]) ? merged[key] : {}) };
    for (const [k, v] of Object.entries(incoming[key])) {
      if (!(k in mergedObj)) mergedObj[k] = v;
    }
    merged[key] = mergedObj;
  }

  // hooks: unchanged behaviour from before this function covered anything
  // beyond hooks.
  if (isPlainObject(incoming.hooks)) {
    if (!isPlainObject(merged.hooks)) merged.hooks = {};

    /**
     * Normalizes placeholder bracing for key computation ONLY — the stored
     * hook object (whichever one wins) is never rewritten by this function.
     * A bare $CLAUDE_PROJECT_DIR and a braced ${CLAUDE_PROJECT_DIR} refer to
     * the same hook; without this, a routine re-apply after a placeholder
     * fix would add a duplicate instead of recognizing the hook as already
     * present.
     * @param {unknown} v
     */
    const normalizePlaceholders = (v) =>
      typeof v === "string"
        ? v.replace(
            /\$(?!\{)(CLAUDE_PROJECT_DIR|CLAUDE_PLUGIN_ROOT|CLAUDE_PLUGIN_DATA)\b/g,
            "${$1}",
          )
        : v;

    /** @param {{ command?: unknown, args?: unknown }} h */
    const hookKey = (h) =>
      JSON.stringify({
        command: normalizePlaceholders(h.command),
        args: Array.isArray(h.args) ? h.args.map(normalizePlaceholders) : h.args,
      });

    for (const [eventKey, incomingGroups] of Object.entries(incoming.hooks)) {
      if (!Array.isArray(incomingGroups)) continue;

      if (!Array.isArray(merged.hooks[eventKey])) {
        merged.hooks[eventKey] = incomingGroups;
        continue;
      }

      // Drop a hook script from a group whose matcher a newer release replaced,
      // so the incoming group (new matcher) takes over instead of doubling it.
      const incomingCmds = JSON.stringify(incomingGroups);
      const existingGroups = merged.hooks[eventKey].flatMap((/** @type {any} */ g) => {
        const sup = SUPERSEDED_HOOK_MATCHERS.filter(
          (s) => s.matchers.includes(g.matcher ?? "") && incomingCmds.includes(s.script),
        );
        if (sup.length === 0 || !Array.isArray(g.hooks)) return [g];
        const kept = g.hooks.filter(
          (/** @type {any} */ h) =>
            !sup.some((s) => JSON.stringify([h.command, h.args]).includes(s.script)),
        );
        return kept.length === 0 ? [] : [{ ...g, hooks: kept }];
      });
      const result = [...existingGroups];

      for (const inGroup of incomingGroups) {
        const matcherStr = inGroup.matcher ?? "";
        const exIdx = result.findIndex((g) => (g.matcher ?? "") === matcherStr);

        if (exIdx === -1) {
          result.push(inGroup);
          continue;
        }

        const exGroup = result[exIdx];
        const exHooks = Array.isArray(exGroup.hooks) ? exGroup.hooks : [];
        const inHooks = Array.isArray(inGroup.hooks) ? inGroup.hooks : [];

        const seen = new Set(exHooks.map(hookKey));
        const unioned = [...exHooks];
        for (const h of inHooks) {
          const key = hookKey(h);
          if (!seen.has(key)) {
            seen.add(key);
            unioned.push(h);
          }
        }

        result[exIdx] = { ...exGroup, hooks: unioned };
      }

      merged.hooks[eventKey] = result;
    }
  }

  // Every other key: keep the existing value when present, add the incoming
  // value only when the key is entirely absent from existing.
  const HANDLED_TOP_LEVEL_KEYS = new Set([
    "permissions",
    "env",
    "enabledPlugins",
    "extraKnownMarketplaces",
    "hooks",
  ]);
  for (const [k, v] of Object.entries(incoming)) {
    if (HANDLED_TOP_LEVEL_KEYS.has(k)) continue;
    if (!(k in merged)) merged[k] = v;
  }

  return JSON.stringify(merged, null, 2) + "\n";
}

/**
 * Merge incoming `.mcp.json` content into existing `.mcp.json` content. Pure
 * function — no IO. Same additive-only contract as `mergeSettingsJson`: once a
 * server is already declared in `existing`, it always wins — its `env`
 * placeholders and args are the user's — this function only ever ADDS a
 * server that's missing, it never repairs or overwrites one the target
 * already has.
 *
 * Merge rules:
 *   - `mcpServers` — object union by server key: an incoming server absent
 *     from existing is added; a server that already exists in existing is
 *     left exactly as it is, never overwritten.
 *   - every other top-level key — the existing value is kept when the key is
 *     already present; the incoming value is added only when the key is
 *     entirely absent from existing.
 *
 * Deliberate choice for a malformed `existing.mcpServers` (present but not a
 * plain object — e.g. hand-edited into a string or array): it is left
 * completely untouched rather than discarded. This differs from how the
 * array/object-union keys in `mergeSettingsJson` handle the same situation
 * (they coerce a malformed existing value to `{}` and rebuild it from
 * incoming, silently discarding whatever was there) — here, a value that
 * isn't a usable object has no defined slot to add an incoming server into,
 * so nothing is added and the existing (malformed) value survives verbatim.
 * "Existing always wins" is read literally, including when existing is
 * malformed.
 *
 * @param {string} existingJson
 * @param {string} incomingJson
 * @returns {string} merged JSON string (2-space indent, trailing newline)
 */
export function mergeMcpJson(existingJson, incomingJson) {
  const existing = JSON.parse(existingJson);
  const incoming = JSON.parse(incomingJson);

  /** @param {unknown} v */
  const isPlainObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);

  const merged = { ...existing };

  if (isPlainObject(incoming.mcpServers)) {
    if (isPlainObject(merged.mcpServers)) {
      const mergedServers = { ...merged.mcpServers };
      for (const [name, cfg] of Object.entries(incoming.mcpServers)) {
        if (!(name in mergedServers)) mergedServers[name] = cfg;
      }
      merged.mcpServers = mergedServers;
    } else if (!("mcpServers" in merged)) {
      merged.mcpServers = incoming.mcpServers;
    }
    // else: existing.mcpServers is present but not a plain object — left
    // exactly as the initial spread copied it; see docstring above.
  }

  // Every other top-level key: keep the existing value when present, add
  // the incoming value only when the key is entirely absent from existing.
  for (const [k, v] of Object.entries(incoming)) {
    if (k === "mcpServers") continue;
    if (!(k in merged)) merged[k] = v;
  }

  return JSON.stringify(merged, null, 2) + "\n";
}
