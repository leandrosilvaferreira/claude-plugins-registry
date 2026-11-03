/**
 * Pure merges for line-list manifests and single markdown sections.
 *
 * @module apply/merge-markdown
 */

/**
 * Append any line present in `incoming` but missing (exact trimmed match) from
 * `existing`, preserving existing content/order/user edits untouched. Used for
 * line-list manifests (e.g. `.worktreeinclude`) so a tool installed *after* the
 * file already exists (e.g. graphify added via `/add-tools` post-`/init`) still
 * gets its required line patched in on the next `apply`, without clobbering
 * anything the user added by hand.
 * @param {string} existingContent
 * @param {string} incomingContent
 * @returns {string}
 */
export function mergeLines(existingContent, incomingContent) {
  const existingSet = new Set(existingContent.split(/\r?\n/).map((l) => l.trim()));
  const missing = incomingContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !existingSet.has(l));
  if (missing.length === 0) return existingContent;
  const base = existingContent.endsWith("\n") ? existingContent : `${existingContent}\n`;
  return base + missing.join("\n") + "\n";
}

/**
 * Cut `content` into blocks, starting a new one before every heading of level
 * `maxLevel` or shallower (fewer/equal `#`). A shallower heading therefore
 * always starts its own block and can never be absorbed into — and deleted
 * with — a block being replaced; deeper headings stay inside their block.
 * Empty blocks are dropped. Pure.
 *
 * Heading-shaped lines **inside a fenced code block** (```` ``` ````/`~~~`) are
 * not headings and never start a block: callers rejoin blocks with a blank line
 * between them, so splitting on a `# install deps` comment inside a shell fence
 * injects blank lines into the middle of the user's fence. Hence the line walk
 * instead of the one-line `content.split(/(?=^#{1,N} .+$)/m)` this replaced.
 * @param {string} content
 * @param {number} maxLevel  Deepest heading level (1-6) that starts a new block.
 * @returns {string[]}
 */
function splitOnHeadings(content, maxLevel) {
  const headingRe = new RegExp(`^#{1,${maxLevel}} .+$`);
  const fenceRe = /^ {0,3}(`{3,}|~{3,})/;
  /** @type {string[][]} */
  const blocks = [];
  /** @type {string[]} */
  let current = [];
  /** @type {string|null} */
  let openFence = null;

  for (const line of content.split("\n")) {
    const fence = line.match(fenceRe)?.[1] ?? null;
    if (openFence !== null) {
      // A closing fence uses the same character and is at least as long.
      if (fence && fence[0] === openFence[0] && fence.length >= openFence.length) openFence = null;
    } else if (fence !== null) {
      openFence = fence;
    } else if (headingRe.test(line) && current.length > 0) {
      blocks.push(current);
      current = [];
    }
    current.push(line);
  }
  blocks.push(current);

  return blocks.map((b) => b.join("\n")).filter((b) => b.trim() !== "");
}

/**
 * Ensure a single markdown section from `incoming` is present and current
 * inside `existing`, touching no other section. The level is taken from
 * `incoming` itself (its first `#`-`######` line), so callers are not limited
 * to top-level (`# `) sections. If a section with the same header already
 * exists, its block is replaced in place; otherwise the incoming block is
 * appended. Used so a vendored tool (e.g. graphify) can keep its trigger
 * section current in a shared, hand-editable file (root `CLAUDE.md`,
 * `.claude/CLAUDE.md`) across re-applies without clobbering sibling sections a
 * user wrote by hand — and, at a nested level (e.g. `## `), so one subsection
 * of a larger document (e.g. one heading inside
 * `.claude/memory/INSTRUCTIONS.md`) can be refreshed without touching the rest.
 *
 * A section's block runs from its heading until the next heading of the **same
 * or shallower** level (fewer/equal `#`), so a `## ` section being replaced
 * never swallows a following `# ` sibling (e.g. merging a `## graphify` block
 * into a root `CLAUDE.md` must not delete a later `# obsidian-vault` section).
 * Deeper headings (more `#`) stay within the section, as intended.
 *
 * Also reports `sectionPresent`: whether `header` already had a block in
 * `existingContent` (replaced) vs. not (freshly appended). `applyPlan`'s
 * `merge-section` branch needs that distinction under `merge: true`, to tell
 * "nothing to lose, safe to append" apart from "would discard the existing
 * block's content, park as a conflict instead" — this function already
 * computes it internally (`idx === -1` vs not), so it's exposed here rather
 * than re-derived at the call site. `mergeMarkdownSection` below is a thin
 * wrapper that keeps the plain-string return its existing callers rely on.
 *
 * Blocks come from `splitOnHeadings` above, which is also what keeps a
 * heading-shaped line inside a fenced code block from being treated as a
 * heading — see its docstring.
 * @param {string} existingContent
 * @param {string} incomingContent  Exactly one heading-led section, any level `#` through `######`.
 * @returns {{ merged: string, sectionPresent: boolean }}
 */
export function mergeMarkdownSectionStatus(existingContent, incomingContent) {
  const headerMatch = incomingContent.match(/^(#{1,6}) .+$/m);
  if (!headerMatch) return { merged: existingContent, sectionPresent: false };
  const level = headerMatch[1];
  const header = headerMatch[0];
  const incomingBlock = incomingContent.trim();
  if (!existingContent.trim()) return { merged: incomingBlock + "\n", sectionPresent: false };

  const blocks = splitOnHeadings(existingContent, level.length);
  const idx = blocks.findIndex((b) => b.split("\n")[0] === header);
  const sectionPresent = idx !== -1;
  if (idx === -1) blocks.push(incomingBlock);
  else blocks[idx] = incomingBlock;

  return { merged: blocks.map((b) => b.trim()).join("\n\n") + "\n", sectionPresent };
}

/**
 * `mergeMarkdownSectionStatus(existingContent, incomingContent).merged` —
 * same merge, minus the `sectionPresent` flag. Kept as the stable, pure,
 * string-returning entry point for callers (and unit tests) that only need
 * the merged content.
 * @param {string} existingContent
 * @param {string} incomingContent  Exactly one heading-led section, any level `#` through `######`.
 * @returns {string}
 */
export function mergeMarkdownSection(existingContent, incomingContent) {
  return mergeMarkdownSectionStatus(existingContent, incomingContent).merged;
}
