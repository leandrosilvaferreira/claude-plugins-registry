// Before and after a fix: 14-day windows and a conditional binomial test
// (contracts §5). Pure, no IO.

/**
 * @typedef {Record<string, { toolCalls: number, signals: Record<string, number> }>} DailySeries
 * Chave `YYYY-MM-DD` (UTC); principal + subagente.
 */

/**
 * @typedef {Object} WindowSide
 * @property {number} count
 * @property {number} toolCalls
 */

/**
 * @typedef {Object} Windows
 * @property {WindowSide} before
 * @property {WindowSide} after
 * @property {boolean} partial
 */

const DAY_MS = 86_400_000;

/**
 * @param {string} day YYYY-MM-DD
 * @param {number} delta
 */
function shiftDay(day, delta) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Soma `keys` e `toolCalls` nas janelas `[cut-days, cut-1]` e `[cut+1, cut+days]`.
 * The cut-off day is not counted on either side.
 * @param {DailySeries} daily
 * @param {string[]} keys
 * @param {string} cut YYYY-MM-DD
 * @param {string} [until] end of the read window; `partial` measures against it, not against the last day with data.
 *   Without `until`, falls back to the last day with data (legacy).
 * @param {number} [days]
 * @returns {Windows}
 */
export function windowCounts(daily, keys, cut, until, days = 14) {
  const beforeStart = shiftDay(cut, -days);
  const afterEnd = shiftDay(cut, days);
  const before = { count: 0, toolCalls: 0 };
  const after = { count: 0, toolCalls: 0 };
  let last = "";
  for (const [day, d] of Object.entries(daily)) {
    if (day > last) last = day;
    const side =
      day >= beforeStart && day < cut ? before : day > cut && day <= afterEnd ? after : null;
    if (!side) continue;
    side.toolCalls += d.toolCalls;
    for (const k of keys) side.count += d.signals[k] ?? 0;
  }
  return { before, after, partial: (until ? until.slice(0, 10) : last) < afterEnd };
}

/**
 * P[X <= k] for X ~ Binomial(n, p), summed in log space.
 * @param {number} k
 * @param {number} n
 * @param {number} p
 */
export function binomCdf(k, n, p) {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  const logFact = [0];
  for (let i = 1; i <= n; i++) logFact[i] = logFact[i - 1] + Math.log(i);
  const lp = Math.log(p);
  const lq = Math.log1p(-p);
  let sum = 0;
  for (let i = 0; i <= k; i++) {
    sum += Math.exp(logFact[n] - logFact[i] - logFact[n - i] + i * lp + (n - i) * lq);
  }
  return Math.min(1, sum);
}

const ALPHA = 0.05;
const MIN_K = 5;
const MIN_TOOL_CALLS = 200;

/**
 * @param {Windows} w
 * @returns {{ pValue: number | null, verdict: "improved" | "worse" | "no-change" | "insufficient" }}
 */
export function compareWindows(w) {
  const { before, after } = w;
  const k = before.count + after.count;
  if (k < MIN_K || before.toolCalls < MIN_TOOL_CALLS || after.toolCalls < MIN_TOOL_CALLS) {
    return { pValue: null, verdict: "insufficient" };
  }
  const p0 = after.toolCalls / (before.toolCalls + after.toolCalls);
  const pLow = binomCdf(after.count, k, p0);
  const pHigh = 1 - binomCdf(after.count - 1, k, p0);
  const verdict = pLow < ALPHA ? "improved" : pHigh < ALPHA ? "worse" : "no-change";
  return { pValue: Math.min(pLow, pHigh), verdict };
}
