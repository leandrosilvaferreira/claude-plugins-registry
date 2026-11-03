/**
 * Per-file directory merge with conflict parking.
 *
 * @module apply/merge-directory
 */
import fs from "node:fs";
import path from "node:path";
import { isDir } from "../util/fs.mjs";
import { pendingPathFor } from "./pending.mjs";

/**
 * Merge a source directory into an already-existing target directory, one
 * file at a time, reusing the same classification the single-file `merge`
 * branch above uses: missing in target -> copy; present and identical ->
 * skip; present and differs -> leave the target untouched and park the
 * freshly rendered file at the pending path as a `conflicts[]` entry. Files
 * present only in the target (user-added) are never visited, so they are
 * never touched or reported.
 *
 * Recurses with `fs.readdirSync` + `fs.statSync` rather than a single
 * `fs.cpSync` call: `fs.cpSync`'s `dereference` option only resolves the
 * top-level `src` argument, not a symlink found while walking nested
 * directory contents (confirmed empirically on Node v24 — see
 * `copyDereferenced()` in `templates/hooks/worktree-seed.mjs` for the same
 * pattern). Using `statSync` (which follows symlinks) instead of
 * `Dirent.isDirectory()` for the type check, and `copyFileSync` per file
 * (which preserves the source file's own mode) sidesteps that gap file by
 * file instead of relying on a single recursive dereference. A dangling
 * symlink (the `statSync` call itself throwing) is caught and reported as
 * an error for that one entry, same as `copyDereferenced()` does.
 *
 * A source/target type mismatch — a directory where the target has a plain
 * file, or vice versa (e.g. a vendored skill restructured between catalog
 * versions while the user's installed copy still has the old shape) — has
 * no meaningful file diff to park as a `conflicts[]` pending review, so it
 * is reported via `result.errors` instead of attempted. The directory-side
 * check sits once at the top of the function so every recursive call
 * re-enters through it, covering every depth including the artifact's own
 * root; the reverse (file-side) check sits in the per-entry loop below.
 *
 * Every other fs call that can throw for a single entry — reading the
 * source directory listing, and the create/compare/park operations for one
 * file (`readFileSync`, `copyFileSync`, `mkdirSync`) — is likewise caught
 * and reported via `result.errors` for that one entry (or, for the listing
 * itself, that one directory) rather than propagating out of `applyPlan`.
 * A permission-restricted file is the realistic POSIX trigger; on Windows,
 * a file locked by an editor, antivirus, or OneDrive.
 *
 * `relPath` is normalized to forward slashes (`path.relative` yields
 * OS-native separators) to match every other `relPath` in this system.
 *
 * @param {import('../plan.mjs').Artifact} artifact  The directory artifact (for `id`/`category` on conflicts).
 * @param {string} srcDir     Absolute path to the source directory being walked.
 * @param {string} targetDir  Absolute path to the matching target directory.
 * @param {string} root       Project root, for root-relative paths in the result.
 * @param {boolean} dryRun
 * @param {import('../apply.mjs').ApplyResult} result
 */
export function mergeDirectory(artifact, srcDir, targetDir, root, dryRun, result) {
  if (fs.existsSync(targetDir) && !isDir(targetDir)) {
    result.errors.push({
      path: path.relative(root, targetDir).split(path.sep).join("/"),
      error: "target exists and is not a directory — source expects a directory here, skipped",
    });
    return;
  }

  let names;
  try {
    names = fs.readdirSync(srcDir);
  } catch (err) {
    result.errors.push({
      path: path.relative(root, targetDir).split(path.sep).join("/"),
      error: `could not read source directory: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }

  for (const name of names) {
    const srcPath = path.join(srcDir, name);
    const targetPath = path.join(targetDir, name);
    const relPath = path.relative(root, targetPath).split(path.sep).join("/");

    let st;
    try {
      st = fs.statSync(srcPath); // follows symlinks, unlike Dirent.isDirectory()
    } catch (err) {
      result.errors.push({
        path: relPath,
        error: `could not stat source entry (dangling symlink?): ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (st.isDirectory()) {
      mergeDirectory(artifact, srcPath, targetPath, root, dryRun, result);
      continue;
    }

    if (fs.existsSync(targetPath) && isDir(targetPath)) {
      result.errors.push({
        path: relPath,
        error: "target exists and is a directory — source expects a file here, skipped",
      });
      continue;
    }

    // A locked/permission-restricted file (an editor, antivirus, or OneDrive
    // hold on Windows; a permission bit on POSIX) can make any of the reads
    // or writes below throw. Guarded per-entry, same as the statSync above,
    // so one bad file is reported and the rest of the directory still merges.
    try {
      if (!fs.existsSync(targetPath)) {
        if (!dryRun) {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.copyFileSync(srcPath, targetPath);
        }
        result.created.push(relPath);
        continue;
      }

      if (fs.readFileSync(srcPath).equals(fs.readFileSync(targetPath))) {
        result.skipped.push(`${relPath} (identical)`);
        continue;
      }

      const pendingPath = pendingPathFor(root, artifact.id, relPath);
      if (!dryRun) {
        fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
        fs.copyFileSync(srcPath, pendingPath);
      }
      result.conflicts.push({ id: artifact.id, relPath, category: artifact.category, pendingPath });
      result.skipped.push(`${relPath} (conflict — pending review)`);
    } catch (err) {
      result.errors.push({
        path: relPath,
        error: `could not merge file: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
}
