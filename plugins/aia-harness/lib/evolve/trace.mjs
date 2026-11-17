// Stream of `claude -p --output-format stream-json` -> trial record fields.
// Pure: no IO. Format verified in the probe of CLI 2.1.325 (tests/fixtures/evolve/stream).

/** `result` subtypes that mean a trial limit (failure, not infra). */
export const LIMIT_SUBTYPES = ["error_max_turns", "error_max_budget_usd"];

/**
 * @typedef {object} TraceFields
 * @property {boolean} hasResult
 * @property {boolean} apiError
 * @property {string | null} resultSubtype
 * @property {number | null} costUsd `null` when no `result` event arrived: the real spend is unknown
 * @property {number} turns
 * @property {number} durationMs
 * @property {{ input: number, output: number, cacheRead: number, cacheCreation: number }} tokens
 * @property {{ agents: string[], skills: string[] }} activation
 * @property {{ model: string | null, cliVersion: string | null }} pins
 */

/**
 * One JSON per line; an empty or invalid line is skipped.
 * @param {string} text
 * @returns {Array<Record<string, any>>}
 */
export function parseTrace(text) {
  const events = [];
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) events.push(parsed);
    } catch {
      // invalid line (e.g. cut in the middle by a kill of the tree): skipped
    }
  }
  return events;
}

/** @param {unknown} v */
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
/** @param {Set<string>} set */
const sorted = (set) => [...set].sort();

/**
 * @param {Array<Record<string, any>>} events
 * @returns {TraceFields}
 */
export function extractTrialFields(events) {
  const agents = new Set();
  const skills = new Set();
  /** @type {any} */ let init = null;
  /** @type {any} */ let result = null;
  for (const e of /** @type {any[]} */ (events)) {
    if (e.type === "system" && e.subtype === "init" && !init) init = e;
    else if (e.type === "result")
      result = e; // the last one wins
    else if (e.type === "assistant" && Array.isArray(e.message?.content)) {
      for (const block of e.message.content) {
        if (block?.type !== "tool_use") continue;
        if (
          (block.name === "Agent" || block.name === "Task") &&
          typeof block.input?.subagent_type === "string"
        ) {
          agents.add(block.input.subagent_type);
        } else if (block.name === "Skill" && typeof block.input?.skill === "string") {
          skills.add(block.input.skill);
        }
      }
    }
  }
  const usage = result?.usage ?? {};
  const subtype = typeof result?.subtype === "string" ? result.subtype : null;
  // API error: the CLI emits `result` with is_error:true and a subtype different from the limits
  // (observed: subtype "success" + api_error_status). Turn/budget limit also
  // has is_error:true, but it is a trial failure, not infra.
  const apiError =
    Boolean(result) &&
    !LIMIT_SUBTYPES.includes(/** @type {string} */ (subtype)) &&
    (result.is_error === true || (result.api_error_status ?? null) !== null);
  return {
    hasResult: result !== null,
    apiError,
    resultSubtype: subtype,
    costUsd: result ? num(result.total_cost_usd) : null,
    turns: num(result?.num_turns),
    durationMs: num(result?.duration_ms),
    tokens: {
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
      cacheCreation: num(usage.cache_creation_input_tokens),
    },
    activation: { agents: sorted(agents), skills: sorted(skills) },
    pins: {
      model: typeof init?.model === "string" ? init.model : null,
      cliVersion: typeof init?.claude_code_version === "string" ? init.claude_code_version : null,
    },
  };
}

/**
 * Contaminated trace: cites the source repository or the fix commit.
 * @param {string} traceText
 * @param {{ sourceRoots: string[], fixCommit: string | null }} opts
 * @returns {boolean}
 */
export function isContaminated(traceText, { sourceRoots, fixCommit }) {
  for (const root of sourceRoots ?? []) {
    const raw = String(root ?? "").replace(/[\\/]+$/, "");
    if (!raw) continue;
    const variants = new Set([raw, raw.replace(/\\/g, "/"), raw.replace(/\\/g, "\\\\")]);
    for (const v of variants) if (traceText.includes(v)) return true;
  }
  const sha = String(fixCommit ?? "").toLowerCase();
  if (/^[0-9a-f]{7,}$/.test(sha)) {
    // Any prefix >= 7 hex, delimited by a non-hex character on both sides.
    let tail = "";
    for (let i = sha.length - 1; i >= 7; i--) tail = `(?:${sha[i]}${tail})?`;
    const re = new RegExp(`(?<![0-9a-f])${sha.slice(0, 7)}${tail}(?![0-9a-f])`, "i");
    if (re.test(traceText)) return true;
  }
  return false;
}

/**
 * Precedence: spawnError -> contaminated -> wallTimeout (failure) -> no result (infra)
 * -> API error (infra) -> turn/budget limit (failure, grader does not run)
 * -> graderInfra (infra) -> graderExit (0 = passed).
 * @param {{ fields: TraceFields, spawnError?: boolean | string | null, wallTimeout?: boolean,
 *   graderExit?: number | null, graderInfra?: boolean, contaminated?: boolean }} input
 * @returns {{ pass: boolean, infraError: boolean, infraReason: string | null, contaminated: boolean }}
 */
export function classifyTrial({
  fields,
  spawnError,
  wallTimeout,
  graderExit,
  graderInfra,
  contaminated,
}) {
  const out = (
    /** @type {boolean} */ pass,
    /** @type {string | null} */ infraReason,
    c = false,
  ) => ({ pass, infraError: infraReason !== null, infraReason, contaminated: c });
  if (spawnError) return out(false, "spawn");
  if (contaminated) return out(false, "contaminated", true);
  if (wallTimeout) return out(false, null);
  if (!fields.hasResult) return out(false, "no-result");
  if (fields.apiError) return out(false, "api-error");
  if (LIMIT_SUBTYPES.includes(/** @type {string} */ (fields.resultSubtype)))
    return out(false, null);
  if (graderInfra) return out(false, "grader");
  return out(graderExit === 0, null);
}
