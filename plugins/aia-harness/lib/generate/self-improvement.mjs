/**
 * Self-improvement section of the generated root CLAUDE.md, plus the proposal
 * ledger model. Lives in its own module because claude-md.mjs is near the
 * 350-line limit.
 *
 * @module generate/self-improvement
 */

/**
 * Sentinel comment marking the self-improvement section. Not an AI-ENRICH
 * comment, so enrichment leaves the section intact.
 */
export const SELF_IMPROVEMENT_MARKER =
  "<!-- aia-harness:self-improvement — non-negotiable; do not edit, reorder, or remove during enrichment -->";

/** Protocol shipped in every generated root CLAUDE.md. Trailing newline included. */
export const SELF_IMPROVEMENT_BLOCK = `## Self-improvement — propose, never apply alone
${SELF_IMPROVEMENT_MARKER}

A real problem that this session hit in the harness or the code is a candidate for a fix at its source. Propose the fix with \`AskUserQuestion\`. Act only after the user answers.

**When — the default is no proposal.** Most sessions end with no candidate. Do not look for improvements to show. Include only problems with evidence from this session. When in doubt, leave the problem out.

- **Harness** — a command, skill, hook, helper script, \`CLAUDE.md\`, rule, agent, memory or \`settings.json\`. It failed, was incomplete, or needed a workaround after 2 or more attempts. The problem comes back next session if nothing changes.
- **Code** — a P0 or P1 defect outside the task, with a concrete scenario. Propose it; do not fix it in the same change. Report an active money or security risk in production at once.
- **Memory** — save or correct memory as \`.claude/memory/INSTRUCTIONS.md\` says, without asking. A memory is a candidate only when its mistake repeated while it was in the index.
- **Not a candidate** — style, preference, rewrites of working text, adjacent refactors, P2 or P3 findings. Also anything that lint, a gate or CI catches, environment or transient failures (network, expired auth), and guesses without evidence.

**Check the ledger first.** Read \`.claude/harness-proposals.md\`. Find lines with the same signature or artifact.

- Same signature, \`declined\`: propose again only with new evidence. Name that evidence in the question.
- Same signature, \`open\`: do not propose again. Report the item as pending.

**Propose.**

- Finish the user's goal first. Then ask, before the turn ends. Put all candidates in one \`AskUserQuestion\` call, at most 4 questions.
- Each question states what failed, the workaround that worked and the minimum fix. It lists the files and mirrored copies that change. It says if the fix changes policy: a gate, a merge rule or a permission. End it with \`(signature: <kebab-case-slug>)\`.
- Options: \`Own branch and PR (recommended)\` · \`Current branch\` · \`Open issue\` (this project's tracker) · \`Do not apply\` (give a reason under Other).
- A subagent cannot ask: it returns the candidate in its final report, and the main session asks. With no way to ask, list the candidate in the final report.

**Record and apply.**

- Append one line per answer to \`.claude/harness-proposals.md\`, in the format its header gives. Always record the reason, also for \`Do not apply\`.
- Apply an approved fix as its option says. \`Own branch and PR\`: a separate branch, a commit and a PR. \`Current branch\`: edit the working tree; the user commits. \`Open issue\`: file it in this project's own tracker. \`Do not apply\`: record the decline and its reason. Tell the user at the end.
- When the fix lands, set \`status\` to \`applied\` and fill \`ref\`: \`#<pr or issue>\`, a commit sha or a URL; \`-\` when none. Write \`date\` as the local date.
- Fix a file that aia-harness provided here, in this project. Never open an issue or PR on the aia-harness repository. Write \`origin\` \`plugin\`, so \`/aia-harness:patch\` keeps your fix. If unsure, write \`project\`.
- Before you apply an approved edit to a review lens, offer \`/aia-harness:lens-check\` when \`.claude/evals/cases/\` exists. It is optional.
`;

/** Ledger path, relative to the project root. Always \`/\`-separated. */
export const LEDGER_REL_PATH = ".claude/harness-proposals.md";

/** Header-only ledger created by the plan; decision lines are appended by the model. */
export const LEDGER_TEMPLATE = `# Harness proposal ledger

<!-- aia-harness:proposal-ledger v1 -->
<!-- One line per decision: - date | signature | artifact | origin | signal | decision | status | ref | reason -->
<!-- origin: project|plugin · decision: pr|branch|issue|declined · status: open|applied|not-applied · signal and ref: "-" when none -->
<!-- date: YYYY-MM-DD (local date) · ref: #<pr or issue>, a commit sha or a URL; "-" when none · signal: family:key, or "-" · declined requires status not-applied · reason: 1 to 300 characters -->
<!-- artifact: relative path, no spaces; separate several with "," · a line must start at column 0 with "- ", or the parser ignores it -->
`;
