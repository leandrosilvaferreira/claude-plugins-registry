/**
 * Add vendored ECC, ag-kit, and tool artifacts to a plan.
 * Extracted from plan.mjs to keep that orchestrator under 350 lines.
 * @module plan/vendored-artifacts
 */
import path from "node:path";
import { exists, listDirs, readText } from "../util/fs.mjs";
import { GITIGNORE_HEADER } from "../util/gitignore.mjs";
import { getTool } from "../data/asset-catalog.mjs";
import {
  renderGraphifyignore,
  renderGraphifyClaudeMdSection,
  renderGraphifyRootClaudeMdSection,
} from "../generate/misc.mjs";

/** @typedef {import('../profile.mjs').ProjectProfile} ProjectProfile */
/** @typedef {(a: any) => void} AddFn */

/**
 * @typedef {{ agents: string[], skills: string[], rules: string[] }} EccAssets
 */

/**
 * @typedef {{ agents: string[], skills: string[], commands: string[], scripts: string[] }} AgkitAssets
 */

/**
 * Add ECC-sourced assets (agents, skills, rules) to the plan.
 * @param {AddFn} add
 * @param {string} eccRoot
 * @param {EccAssets} ecc
 */
export function addEccArtifacts(add, eccRoot, ecc) {
  for (const name of ecc.agents) {
    const from = path.join(eccRoot, "agents", `${name}.md`);
    if (!exists(from)) continue;
    add({
      id: `ecc-agent:${name}`,
      relPath: `.claude/agents/${name}.md`,
      title: `ECC agent: ${name}`,
      category: "agents",
      rationale: "Stack-specific reviewer/build-resolver from ECC (MIT, Affaan Mustafa).",
      contextCost: 0,
      defaultSelected: true,
      copyFrom: from,
    });
  }
  for (const name of ecc.skills) {
    const from = path.join(eccRoot, "skills", name);
    if (!exists(from)) continue;
    add({
      id: `ecc-skill:${name}`,
      relPath: `.claude/skills/${name}`,
      title: `ECC skill: ${name}`,
      category: "skills",
      rationale: "Stack skill from ECC (MIT, Affaan Mustafa).",
      contextCost: 0,
      defaultSelected: true,
      copyFrom: from,
    });
  }
  for (const dir of ecc.rules) {
    const from = path.join(eccRoot, "rules", dir);
    if (!exists(from)) continue;
    add({
      id: `ecc-rules:${dir}`,
      relPath: `.claude/rules/ecc/${dir}`,
      title: `ECC rules: ${dir}`,
      category: "rules",
      rationale: "Path-scoped rules mirrored from ECC (MIT, Affaan Mustafa).",
      contextCost: 0,
      defaultSelected: true,
      copyFrom: from,
    });
  }
}

/**
 * Add ag-kit-sourced assets (agents, skills, commands, scripts) to the plan.
 * @param {AddFn} add
 * @param {string} agkitRoot
 * @param {AgkitAssets} agkit
 */
export function addAgkitArtifacts(add, agkitRoot, agkit) {
  for (const name of agkit.agents) {
    const from = path.join(agkitRoot, "agents", `${name}.md`);
    if (!exists(from)) continue;
    add({
      id: `agkit-agent:${name}`,
      relPath: `.claude/agents/${name}.md`,
      title: `ag-kit agent: ${name}`,
      category: "agents",
      rationale: "Role-based specialist from ag-kit (MIT, vudovn).",
      contextCost: 0,
      defaultSelected: true,
      copyFrom: from,
    });
  }
  for (const name of agkit.skills) {
    const from = path.join(agkitRoot, "skills", name);
    if (!exists(from)) continue;
    add({
      id: `agkit-skill:${name}`,
      relPath: `.claude/skills/${name}`,
      title: `ag-kit skill: ${name}`,
      category: "skills",
      rationale: "Skill from ag-kit (MIT, vudovn).",
      contextCost: 0,
      defaultSelected: true,
      copyFrom: from,
    });
  }
  for (const name of agkit.commands) {
    const from = path.join(agkitRoot, "commands", `${name}.md`);
    if (!exists(from)) continue;
    add({
      id: `agkit-command:${name}`,
      relPath: `.claude/commands/${name}.md`,
      title: `ag-kit command: /${name}`,
      category: "commands",
      rationale: "Workflow command from ag-kit (MIT, vudovn).",
      contextCost: 0,
      defaultSelected: true,
      copyFrom: from,
    });
  }
  for (const name of agkit.scripts) {
    const from = path.join(agkitRoot, "scripts", `${name}.py`);
    if (!exists(from)) continue;
    add({
      id: `agkit-script:${name}`,
      relPath: `.claude/scripts/${name}.py`,
      title: `ag-kit script: ${name}.py`,
      category: "script",
      rationale: "Optional Python helper from ag-kit (MIT, vudovn).",
      contextCost: 0,
      defaultSelected: false,
      executable: true,
      copyFrom: from,
    });
  }
}

/**
 * Add vendored project-level tools (rtk, graphify, claude-code-worktrees) to the plan.
 * @param {AddFn} add
 * @param {string} toolsRoot
 * @param {string[]} toolIds
 * @param {ProjectProfile} profile
 * @param {string[]} [planGitignore]  Entries `applyPlan` will append to `.gitignore`; folded into the `.graphifyignore` seed so it converges (see below).
 */
export function addToolArtifacts(add, toolsRoot, toolIds, profile, planGitignore = []) {
  for (const id of toolIds) {
    const tool = getTool(id);
    if (!tool) continue;
    // Plugin-strategy tools are installed globally by the marketplace; skip all file copies.
    if (tool.strategy === "plugin") continue;
    if (tool.strategy === "vendor") {
      const skillsDir = path.join(toolsRoot, id, "skills");
      for (const skill of listDirs(skillsDir)) {
        add({
          id: `tool-skill:${id}:${skill}`,
          relPath: `.claude/skills/${skill}`,
          title: `Tool skill: ${skill} (${id})`,
          category: "skills",
          rationale: `${tool.name} skill, vendored (${tool.license}).`,
          contextCost: 0,
          defaultSelected: true,
          copyFrom: path.join(skillsDir, skill),
        });
      }
      const hooksDir = path.join(toolsRoot, id, "hooks");
      if (exists(hooksDir)) {
        add({
          id: `tool-hooks:${id}`,
          relPath: `.claude/hooks/${id}`,
          title: `Tool hooks: ${id}`,
          category: "tools",
          rationale: `${tool.name} hooks, vendored (${tool.license}); wired in settings.json.`,
          contextCost: 0,
          defaultSelected: true,
          copyFrom: hooksDir,
        });
      }
    }
    if (id === "graphify") {
      // Seed = the project `.gitignore` as it will look *after* this apply.
      // `ensureGitignore` appends `planGitignore` under the `# aia-harness`
      // header only once every artifact has been rendered, so seeding from the
      // raw file alone makes apply #2 render a `.graphifyignore` that differs
      // from apply #1's by exactly the lines apply #1 added — a conflict the
      // engine parks against itself, and the first one every `/patch` user
      // sees. Folding the entries in here (and dropping our own header line,
      // which is a marker, not a pattern) makes the render a fixed point.
      const rawGitignore = readText(path.join(profile.root, ".gitignore"));
      const rawLines = rawGitignore ? rawGitignore.replace(/\n$/, "").split("\n") : [];
      const present = new Set(rawLines.map((l) => l.trim()));
      const gitignoreLines = [
        ...rawLines.filter((l) => l.trim() !== GITIGNORE_HEADER),
        ...planGitignore.filter((e) => !present.has(e)),
      ];
      add({
        id: "graphifyignore",
        relPath: ".graphifyignore",
        title: ".graphifyignore",
        category: "tools",
        rationale:
          "Graphify ignore patterns seeded from project .gitignore + stack heuristics + graphify filters.",
        contextCost: 0,
        defaultSelected: true,
        content: renderGraphifyignore(profile, gitignoreLines),
      });
      // Vendored graphify usage skill (query/path/explain/update). Lets `apply`
      // drop it offline — same artifact `graphify install --project` would write,
      // but without requiring the uv-installed binary first. cpSync skips the
      // target if it already exists, so a later `graphify install` is idempotent.
      const skillDir = path.join(toolsRoot, "graphify", "skills", "graphify");
      if (exists(skillDir)) {
        add({
          id: "tool-skill:graphify",
          relPath: ".claude/skills/graphify",
          title: "Tool skill: graphify",
          category: "skills",
          rationale: "Graphify usage skill, vendored (MIT, safishamsi).",
          contextCost: 0,
          defaultSelected: true,
          copyFrom: skillDir,
        });
      }
      // Nested .claude/CLAUDE.md section wiring the /graphify trigger. Merged
      // in place (mergeStrategy "merge-section") so it lands whether the file
      // is missing, or already exists with unrelated hand-written sections.
      const claudeMdSection = renderGraphifyClaudeMdSection();
      add({
        id: "claude-md:graphify-skill",
        relPath: ".claude/CLAUDE.md",
        title: "Nested CLAUDE.md — graphify skill trigger",
        category: "claude-md",
        rationale:
          "Wires the /graphify trigger into .claude/CLAUDE.md (auto-loaded every session).",
        contextCost: Math.ceil(claudeMdSection.length / 4),
        defaultSelected: true,
        mergeStrategy: "merge-section",
        content: claudeMdSection,
      });
      // Root CLAUDE.md `## graphify` section: the always-loaded knowledge-graph
      // usage guide (query/path/explain/update + subagent fan-out). Merged in
      // place (mergeStrategy "merge-section") into the same root CLAUDE.md the
      // base harness generates, so it lands whether the file is missing or
      // already has unrelated hand-written sections. The merge strategy is what
      // makes that safe: a raw `--force` overwrite would replace the whole root
      // file with just this section, so no command ever applies this id with
      // `--force` (patch.md and doctor.md both re-apply it as a merge).
      const graphifyRootSection = renderGraphifyRootClaudeMdSection();
      add({
        id: "claude-md:graphify-root",
        relPath: "CLAUDE.md",
        title: "Root CLAUDE.md — graphify knowledge-graph usage",
        category: "claude-md",
        rationale:
          "Documents the graphify knowledge graph + query/update workflow in the root CLAUDE.md (auto-loaded every session).",
        contextCost: Math.ceil(graphifyRootSection.length / 4),
        defaultSelected: true,
        mergeStrategy: "merge-section",
        content: graphifyRootSection,
      });
      // Cross-platform node hooks (no python3/sh). orient/session-ctx are wired in
      // settings.json by buildPlan; build-runner/spawn/rebuild are their helpers.
      const hookDesc = {
        "graphify-orient.mjs":
          "PreToolUse guard: delegates to `graphify hook-guard` before grep/read",
        "graphify-session-ctx.mjs":
          "SessionStart/SubagentStart: injects the query-the-graph-first rule",
        "graphify-build-runner.mjs": "Detached incremental graph build (AST-only, no API key)",
        "graphify-spawn.mjs": "Helper: spawns the build runner detached",
        "graphify-lock.mjs": "Helper: build lock and safe stop of the running build",
        "graphify-rebuild.mjs":
          "Git-hook entry point: rebuilds the graph after commit/checkout/merge/rewrite",
      };
      for (const [file, rationale] of Object.entries(hookDesc)) {
        const src = path.join(toolsRoot, "graphify", "hooks", file);
        if (!exists(src)) continue;
        add({
          id: `graphify-hook:${file}`,
          relPath: `.claude/hooks/${file}`,
          title: `Graphify hook: ${file}`,
          category: "tools",
          rationale,
          contextCost: 0,
          defaultSelected: true,
          executable: true,
          copyFrom: src,
        });
      }
      if (profile.vcs?.isGit) {
        // Wires graphify-rebuild.mjs into the project's git hook manager (lefthook,
        // Husky, pre-commit, simple-git-hooks or plain hooks dir). Engine-driven:
        // applyPlan plans the marker-line edits and lists every touched file.
        add({
          id: "graphify-git-hooks",
          relPath: ".git/hooks",
          title: "Graphify rebuild git hooks",
          category: "git-hooks",
          rationale:
            "Rebuilds the knowledge graph after commit/checkout/merge/rewrite via the project's hook manager (marker-line edits only).",
          contextCost: 0,
          defaultSelected: true,
          special: "graphify-rebuild-wiring",
        });
      }
    }
  }
}
