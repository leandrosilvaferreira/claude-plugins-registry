// Project directory slug and path containment for Claude Code transcript discovery.
// Pure: no filesystem access, so the Windows shapes are tested with injected values.

/**
 * Directory name Claude Code gives a project under `<config>/projects/`:
 * every character outside `[A-Za-z0-9]` becomes `-`.
 * shortcut: the rule for non-BMP characters and very long paths is not proven, so discovery
 * verifies candidates by the `cwd` inside the transcript instead of trusting the slug alone.
 * @param {string} absPath
 * @returns {string}
 */
export function projectSlug(absPath) {
  return absPath.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * @param {string} p
 * @param {string} platform process.platform value
 * @returns {string}
 */
function normalize(p, platform) {
  const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return platform === "win32" ? s.toLowerCase() : s;
}

/**
 * True when `child` is `root` or lives under it. Both slash forms are accepted, a trailing
 * slash is ignored, and the comparison is case-insensitive on `win32` only.
 * `/x/repo-old` is NOT under `/x/repo`: the match needs a path boundary.
 * @param {string} child
 * @param {string} root
 * @param {string} platform process.platform value
 * @returns {boolean}
 */
export function isSameOrUnder(child, root, platform) {
  const c = normalize(child, platform);
  const r = normalize(root, platform);
  return c === r || c.startsWith(`${r}/`);
}
