/**
 * Disk side of the lens replay: reads `lens.json`, the cases in `.claude/evals/cases/` and the
 * records of earlier runs. Also holds the `{ code, json }` result helpers of the `lens-*` commands.
 * IO edge: `fs` comes in as a parameter.
 *
 * @module evolve/case-store
 */
import nodeFs from "node:fs";
import path from "node:path";
import {
  caseHash,
  examDefaults,
  parseJsonText,
  patchHash,
  validateCase,
  validateExam,
  validateExpect,
} from "./exam-schema.mjs";

/**
 * @typedef {{ code: number, json: Record<string, any> }} LensResult
 */

/** @param {Record<string, any>} json @returns {LensResult} */
export const ok = (json) => ({ code: 0, json });

/**
 * Code 1 by default: `{ error, detail }` plus extra fields.
 * @param {string} error @param {string} detail @param {number} [code] @param {Record<string, any>} [extra]
 * @returns {LensResult}
 */
export const fail = (error, detail, code = 1, extra = {}) => ({
  code,
  json: { error, detail, ...extra },
});

/** @param {string} detail @returns {LensResult} */
export const usage = (detail) => fail("usage", detail, 2);

/** @param {string} root @returns {LensResult} */
export const notRepo = (root) => ({
  code: 4,
  json: { error: "not-a-git-repository", dir: root.replace(/\\/g, "/") },
});

/** @param {string} root */
export const evalsDir = (root) => path.join(root, ".claude", "evals");

/** @param {unknown} v */
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * @param {string} file
 * @param {typeof nodeFs} fs
 * @returns {string | null} `null` when the file does not exist
 */
function readOrNull(file, fs) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return null;
    throw e;
  }
}

/** @param {string} root @param {typeof nodeFs} fs @returns {string | null} */
function sonnetPin(root, fs) {
  try {
    const text = readOrNull(path.join(root, ".claude", "settings.json"), fs);
    const pin =
      text === null
        ? null
        : /** @type {any} */ (parseJsonText(text))?.env?.ANTHROPIC_DEFAULT_SONNET_MODEL;
    return typeof pin === "string" && pin ? pin : null;
  } catch {
    return null;
  }
}

/**
 * Validated `lens.json`; a missing file means the defaults. The model comes from the project's
 * Sonnet pin when the file does not set it.
 * @param {string} root
 * @param {typeof nodeFs} [fs]
 * @param {unknown} [_deps] accepted so the caller can pass the shared deps; unused
 * @returns {{ errors: string[], config: import("./exam-schema.mjs").ExamConfig }}
 */
export function readConfig(root, fs = nodeFs, _deps) {
  const pin = sonnetPin(root, fs);
  const fallback = () => examDefaults({ sonnetPin: pin });
  /** @type {string | null} */
  let text;
  try {
    text = readOrNull(path.join(evalsDir(root), "lens.json"), fs);
  } catch (e) {
    return {
      errors: [`lens.json is unreadable: ${/** @type {Error} */ (e).message}`],
      config: fallback(),
    };
  }
  if (text === null) return { errors: [], config: fallback() };
  /** @type {any} */
  let obj;
  try {
    obj = parseJsonText(text);
  } catch (e) {
    return {
      errors: [`lens.json is not valid JSON: ${/** @type {Error} */ (e).message}`],
      config: fallback(),
    };
  }
  const r = validateExam(obj);
  if (pin && isObj(obj) && !(isObj(obj.runner) && obj.runner.model !== undefined)) {
    r.config.runner.model = pin;
  }
  return r;
}

/**
 * @typedef {{
 *   id: string, dir: string, case: any, expect: any, expectText: string | null,
 *   patchText: string | null, patchHashNow: string | null, stale: boolean, errors: string[],
 * }} CaseEntry
 */

/**
 * One case directory. A `change.patch` stored with CRLF counts as its `\n` version when only that one
 * matches `patch.hash` (Windows checkout with `autocrlf`).
 * @param {string} dir @param {string} id @param {typeof nodeFs} fs
 * @returns {CaseEntry}
 */
function readCase(dir, id, fs) {
  /** @type {string[]} */
  const errors = [];
  /** @param {string} f @returns {string | null} */
  const text = (f) => {
    try {
      return readOrNull(path.join(dir, f), fs);
    } catch (e) {
      errors.push(`${f} is unreadable: ${/** @type {Error} */ (e).message}`);
      return null;
    }
  };
  /** @type {any} */
  let c = null;
  const caseText = text("case.json");
  if (caseText === null) errors.push("case.json is missing");
  else {
    try {
      c = parseJsonText(caseText);
    } catch {
      errors.push("case.json is not valid JSON");
    }
  }
  if (caseText !== null && c !== null) errors.push(...validateCase(c, id));
  else if (caseText !== null && !errors.length) errors.push("case.json must be a JSON object");
  const valid = isObj(c);

  /** @type {any} */
  let expect = null;
  const expectText = text("expect.json");
  if (expectText !== null) {
    try {
      expect = parseJsonText(expectText);
    } catch {
      errors.push("expect.json is not valid JSON");
    }
    if (expect === null && !errors.some((x) => x.startsWith("expect.json")))
      errors.push("expect.json must be a JSON object");
    if (expect !== null && valid) {
      errors.push(...validateExpect(expect, c.role).map((e) => `expect.json: ${e}`));
    }
  }

  /** @type {string | null} */
  let patchText = null;
  /** @type {string | null} */
  let patchHashNow = null;
  /** @type {Buffer | null} */
  let bytes = null;
  try {
    bytes = fs.readFileSync(path.join(dir, "change.patch"));
  } catch {
    errors.push("change.patch is missing");
  }
  if (bytes) {
    patchText = bytes.toString("utf8");
    patchHashNow = patchHash(bytes);
    const want = valid ? c.patch?.hash : undefined;
    if (typeof want === "string" && patchHashNow !== want) {
      const lf = Buffer.from(patchText.replace(/\r\n/g, "\n"));
      if (patchHash(lf) === want) {
        patchText = lf.toString("utf8");
        patchHashNow = want;
      } else errors.push("change.patch does not match patch.hash");
    }
  }

  const stale =
    valid &&
    c.status === "approved" &&
    (errors.length > 0 ||
      expectText === null ||
      patchHashNow === null ||
      caseHash({
        role: c.role,
        baseCommit: c.source.baseCommit,
        patchHash: patchHashNow,
        expectText,
      }) !== c.approved.caseHash);
  return { id, dir, case: c, expect, expectText, patchText, patchHashNow, stale, errors };
}

/**
 * Every case of `.claude/evals/cases/`, by id. A missing directory means an empty list.
 * @param {string} root
 * @param {typeof nodeFs} [fs]
 * @returns {CaseEntry[]}
 */
export function readCases(root, fs = nodeFs) {
  const base = path.join(evalsDir(root), "cases");
  /** @type {string[]} */
  let names;
  try {
    names = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
  return names.map((id) => readCase(path.join(base, id), id, fs));
}

/**
 * Writes JSON atomically: a temporary file beside it, then `rename`.
 * @param {string} file
 * @param {unknown} obj
 * @param {typeof import("node:fs")} [fs]
 */
export function writeJson(file, obj, fs = nodeFs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
