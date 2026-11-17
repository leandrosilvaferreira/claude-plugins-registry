/**
 * Apply a harness plan to disk. Safe by default: never overwrites an existing,
 * differing file unless `force` is set; updates `.gitignore` idempotently.
 *
 * @module apply
 */
import fs from "node:fs";
import path from "node:path";
import { readText, isDir } from "./util/fs.mjs";
import {
  planGraphifyRebuildHooks,
  applyGraphifyRebuildEdits,
} from "./tools/graphify-hook-adapters.mjs";
import { detectAssetType, validateFrontmatter } from "./validate/frontmatter.mjs";

/**
 * @typedef {Object} ApplyResult
 * @property {string[]} created
 * @property {string[]} updated
 * @property {string[]} skipped
 * @property {{ path: string, error: string }[]} errors
 * @property {boolean} dryRun
 * @property {{ id: string, relPath: string, category: string }[]} differs  Legacy: the pre-merge-default skip-and-report list. Populated only when a caller passes `merge: false` explicitly — the CLI never does, so `apply --json` output always has this empty. See `conflicts` instead.
 * @property {{ id: string, relPath: string, category: string, pendingPath: string, localFix?: { date: string, signature: string, reason: string, ref: string | null } }[]} conflicts
 * @property {string[]} [notes]  Follow-up actions for the user (e.g. "run `pre-commit install`").
 */
import { mergeSettingsJson, mergeMcpJson } from "./apply/merge-json.mjs";
import {
  mergeLines,
  mergeMarkdownSectionStatus,
  mergeMarkdownSection,
} from "./apply/merge-markdown.mjs";
import { pendingPathFor } from "./apply/pending.mjs";
import { ensureGitignore, writeFile } from "./apply/fs-writes.mjs";
import { mergeDirectory } from "./apply/merge-directory.mjs";

export {
  mergeSettingsJson,
  mergeMcpJson,
  mergeLines,
  mergeMarkdownSectionStatus,
  mergeMarkdownSection,
};

/**
 * @param {import('./plan.mjs').HarnessPlan} plan
 * @param {string} root
 * @param {{ selected?: Set<string>, dryRun?: boolean, force?: boolean, merge?: boolean }} [opts]
 * @returns {ApplyResult}
 */
export function applyPlan(plan, root, opts = {}) {
  const dryRun = opts.dryRun ?? false;
  const force = opts.force ?? false;
  // Merge is the default: a caller that wants the legacy skip-and-report
  // path (populating `differs` instead of `conflicts`) must pass
  // `merge: false` explicitly.
  const merge = opts.merge ?? true;
  const selected = opts.selected;

  /** @type {ApplyResult} */
  const result = {
    created: [],
    updated: [],
    skipped: [],
    errors: [],
    dryRun,
    differs: [],
    conflicts: [],
  };

  for (const a of plan.artifacts) {
    if (selected ? !selected.has(a.id) : !a.defaultSelected) continue;

    const target = path.join(root, a.relPath);

    // Marker-line wiring of the graphify rebuild runner into the project's git
    // hook manager. The one deliberate exception to "never overwrite a differing
    // target": each edit adds/removes only lines carrying the aia-harness marker
    // (or old graphify blocks), and every touched file is listed in the report.
    if (a.special === "graphify-rebuild-wiring") {
      const wiring = planGraphifyRebuildHooks(root);
      const failed = new Set();
      if (!dryRun) {
        for (const err of applyGraphifyRebuildEdits(root, wiring.edits).errors) {
          failed.add(err.path);
          result.errors.push(err);
        }
      }
      for (const e of wiring.edits) {
        if (failed.has(e.relPath)) continue;
        if (e.kind === "create") result.created.push(e.relPath);
        else result.updated.push(e.kind === "delete" ? `${e.relPath} (removed)` : e.relPath);
      }
      if (wiring.edits.length === 0)
        result.skipped.push(`git hooks (${wiring.manager}, already wired)`);
      (result.notes ??= []).push(...wiring.notes);
      continue;
    }

    // Directory artifact (e.g. a vendored ECC skill or mirrored rule dir).
    if (a.content == null && a.copyFrom && isDir(a.copyFrom)) {
      const dirExists = fs.existsSync(target);
      // Existing dirs are left intact unless `force` (refresh: rm + recopy —
      // the deliberate, narrowly-scoped escape hatch for a full vendored
      // skill/hook dir refresh) or `merge` (per-file: create/skip-identical/
      // park a conflict for anything the user changed — same precedence as
      // the single-file path, `force` wins outright).
      if (dirExists && !force) {
        if (merge) {
          mergeDirectory(a, a.copyFrom, target, root, dryRun, result);
        } else {
          result.skipped.push(`${a.relPath}/ (exists)`);
        }
        continue;
      }
      if (!dryRun) {
        if (dirExists) fs.rmSync(target, { recursive: true, force: true });
        fs.cpSync(a.copyFrom, target, { recursive: true });
      }
      result[dirExists ? "updated" : "created"].push(`${a.relPath}/`);
      continue;
    }

    let content = a.content;
    if (content == null && a.copyFrom) content = readText(a.copyFrom);
    if (content == null) {
      result.errors.push({ path: a.relPath, error: "no inline content and source file missing" });
      continue;
    }

    // Normalize frontmatter for distributed .md assets before writing.
    // Errors are auto-fixed silently; warnings are a dev-time concern already
    // resolved in templates by scripts/normalize-frontmatter.mjs.
    if (a.relPath.endsWith(".md")) {
      // relPath in target project is like .claude/agents/foo.md — extract the
      // segment that detectAssetType understands (agents/, skills/, etc.)
      const segMatch = a.relPath.match(/\/(agents|skills|commands|rules)\//);
      if (segMatch) {
        const fakeRel = `x/${segMatch[1]}/${path.basename(a.relPath)}`;
        const type = detectAssetType(fakeRel);
        if (type) {
          const { valid, errors: fmErrors, normalized } = validateFrontmatter(content, type);
          if (!valid) {
            process.stderr.write(
              `[apply] frontmatter: ${a.relPath}: auto-fixed: ${fmErrors.join("; ")}\n`,
            );
            content = normalized;
          }
        }
      }
    }

    if (fs.existsSync(target)) {
      const cur = readText(target);
      if (cur === content) {
        result.skipped.push(`${a.relPath} (identical)`);
        continue;
      }
      // The proposal ledger is append-only: never wipe it, even under force.
      if (!force || a.id === "claude-md:proposal-ledger") {
        if (a.mergeStrategy === "merge-settings") {
          if (cur == null) {
            result.errors.push({
              path: a.relPath,
              error: "could not read existing file for merge",
            });
            continue;
          }
          try {
            content = mergeSettingsJson(cur, content);
          } catch (e) {
            result.errors.push({
              path: a.relPath,
              error: `mergeSettingsJson failed: ${e instanceof Error ? e.message : String(e)}`,
            });
            continue;
          }
          if (content === cur) {
            result.skipped.push(`${a.relPath} (identical after merge)`);
            continue;
          }
          // fall through to write
        } else if (a.mergeStrategy === "merge-mcp") {
          if (cur == null) {
            result.errors.push({
              path: a.relPath,
              error: "could not read existing file for merge",
            });
            continue;
          }
          try {
            content = mergeMcpJson(cur, content);
          } catch (e) {
            result.errors.push({
              path: a.relPath,
              error: `mergeMcpJson failed: ${e instanceof Error ? e.message : String(e)}`,
            });
            continue;
          }
          if (content === cur) {
            result.skipped.push(`${a.relPath} (identical after merge)`);
            continue;
          }
          // fall through to write
        } else if (a.mergeStrategy === "merge-lines") {
          if (cur == null) {
            result.errors.push({
              path: a.relPath,
              error: "could not read existing file for merge",
            });
            continue;
          }
          content = mergeLines(cur, content);
          if (content === cur) {
            result.skipped.push(`${a.relPath} (identical after merge)`);
            continue;
          }
          // fall through to write
        } else if (a.mergeStrategy === "merge-section") {
          if (cur == null) {
            result.errors.push({
              path: a.relPath,
              error: "could not read existing file for merge",
            });
            continue;
          }
          const { merged, sectionPresent } = mergeMarkdownSectionStatus(cur, content);
          if (merged === cur) {
            result.skipped.push(`${a.relPath} (identical after merge)`);
            continue;
          }
          if (merge && sectionPresent) {
            // The section exists and differs: replacing it in place (as the
            // branch below still does outside merge mode) would silently
            // discard whatever the user wrote inside it — the exact
            // data-loss this flag exists to prevent. Park the merged
            // *file* (not the lone incoming section) at the pending path,
            // so the adjudication diff shows only what the replacement would
            // actually change, not "delete everything else in the file".
            const pendingPath = pendingPathFor(root, a.id, a.relPath);
            // Deliberately unguarded, unlike mergeDirectory's per-entry try/catch:
            // every read of the *target* on this path already went through the
            // guarded `readText`, and `pendingPath` is a fresh file this run
            // creates under `.claude/`, not a user file that can be locked.
            if (!dryRun) writeFile(pendingPath, merged, a.executable);
            result.conflicts.push({
              id: a.id,
              relPath: a.relPath,
              category: a.category,
              pendingPath,
            });
            result.skipped.push(`${a.relPath} (conflict — pending review)`);
            continue;
          }
          content = merged;
          // fall through to write (section absent -> mechanical append, same
          // as always; section present and merge:false -> replace in place,
          // same as always)
        } else if (merge) {
          // No mechanical merge strategy for this artifact: don't overwrite the
          // target. Park the freshly rendered content for manual review instead.
          const pendingPath = pendingPathFor(root, a.id, a.relPath);
          // Unguarded for the same reason as the merge-section branch above.
          if (!dryRun) writeFile(pendingPath, content, a.executable);
          result.conflicts.push({
            id: a.id,
            relPath: a.relPath,
            category: a.category,
            pendingPath,
          });
          result.skipped.push(`${a.relPath} (conflict — pending review)`);
          continue;
        } else {
          result.differs.push({ id: a.id, relPath: a.relPath, category: a.category });
          result.skipped.push(`${a.relPath} (exists, differs — left unchanged)`);
          continue;
        }
      }
      if (!dryRun) writeFile(target, content, a.executable);
      result.updated.push(a.relPath);
      continue;
    }

    if (!dryRun) writeFile(target, content, a.executable);
    result.created.push(a.relPath);
  }

  ensureGitignore(root, plan.gitignore, dryRun);
  return result;
}
