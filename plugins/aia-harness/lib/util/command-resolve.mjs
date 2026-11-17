/**
 * Command resolution without a shell (R11). Pure: platform, environment and the
 * file-exists probe are injected, so the win32 branch is testable on any OS.
 *
 * Why: `cmd.exe` hides ENOENT and treats `& | ^ < > ( ) % !` as syntax even inside
 * quotes. A missing binary is therefore detected here, before the spawn, and a
 * `.cmd`/`.bat` is run through `cmd.exe` only when every argument passes the
 * allow-list below. See `.claude/rules/hooks-cross-platform.md` ("Windows API traps").
 *
 * @module util/command-resolve
 */
import path from "node:path";

/**
 * Allow-list of plain-path characters, from `templates/hooks/phpstan-on-edit.mjs`, plus `,` `[` `]`
 * (none is a cmd.exe metacharacter): `--tools Read,Grep` and model ids such as `opus[1m]`.
 */
export const SAFE_WINDOWS_ARG = /^[\w .:\\/,[\]-]+$/;

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} key
 * @param {boolean} caseInsensitive
 * @returns {string | undefined}
 */
function envGet(env, key, caseInsensitive) {
  if (!caseInsensitive) return env[key];
  const found = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
  return found === undefined ? undefined : env[found];
}

/**
 * @param {string} name
 * @param {string} platform
 * @param {Record<string, string | undefined>} env
 * @param {(p: string) => boolean} isFile
 * @returns {string | null} Resolved path, or `name` itself when it has a separator.
 */
export function resolveOnPath(name, platform, env, isFile) {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  if (name.includes("/") || (win && name.includes("\\"))) return name;
  const dirs = (envGet(env, "PATH", win) ?? "")
    .split(p.delimiter)
    .map((d) => d.replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  /** @type {string[]} */
  let suffixes = [""];
  if (win) {
    const exts = (envGet(env, "PATHEXT", true) || DEFAULT_PATHEXT).split(";").filter(Boolean);
    const hasExt = exts.some((e) => name.toLowerCase().endsWith(e.toLowerCase()));
    suffixes = hasExt ? ["", ...exts] : exts;
  }
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = p.join(dir, name + suffix);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * @param {string[]} argv `argv[0]` is the command name or path.
 * @param {string} platform `process.platform` value.
 * @param {Record<string, string | undefined>} env
 * @param {(p: string) => boolean} isFile
 * @returns {{ file: string, args: string[], verbatim: boolean } | { error: "not-found" | "unsafe-arg" }}
 */
export function buildInvocation(argv, platform, env, isFile) {
  const [name, ...rest] = argv;
  const resolved = name ? resolveOnPath(name, platform, env, isFile) : null;
  if (!resolved) return { error: "not-found" };
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(resolved)) {
    return { file: resolved, args: rest, verbatim: false };
  }
  // The resolved path is quoted in the cmd line; `"` and `%` still break out of quotes.
  if (/["%]/.test(resolved) || !rest.every((a) => SAFE_WINDOWS_ARG.test(a))) {
    return { error: "unsafe-arg" };
  }
  const quoted = [resolved, ...rest].map((s) => `"${s}"`).join(" ");
  return {
    file: envGet(env, "ComSpec", true) || "cmd.exe",
    args: ["/d", "/s", "/c", `"${quoted}"`],
    verbatim: true,
  };
}
