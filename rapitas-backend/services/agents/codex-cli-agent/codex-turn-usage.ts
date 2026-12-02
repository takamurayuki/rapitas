/**
 * CodexCliAgent — turn usage accumulation
 *
 * Reads the `usage` payload of Codex `turn.completed` events and sums it
 * across turns in the Claude-style definition (input excludes cached tokens).
 * Not responsible for persistence or for choosing where the totals are stored.
 */

/** Token totals of one Codex execution, already in the Claude-style definition. */
export type CodexUsageTotals = {
  /** Non-cached input tokens (input_tokens minus cached). */
  input: number;
  /** Cached input tokens read from the prompt cache. */
  cacheRead: number;
  output: number;
};

/** Finite, non-negative number, otherwise 0. */
function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Add one `turn.completed` usage payload to the running totals.
 *
 * NOTE: Matches utils/ai-client/codex-cli-provider.ts so agent runs and helper
 * calls record `inputTokens` with the same meaning. Assumes each turn's usage
 * is per-turn, not thread-cumulative (unconfirmed against the CLI source).
 *
 * @param prev - Totals so far, undefined before the first turn / これまでの合計
 * @param rawUsage - The `usage` value of the event, any shape / イベントの usage
 * @returns New totals; `prev` unchanged when the shape is not an object / 新しい合計
 */
export function addTurnUsage(
  prev: CodexUsageTotals | undefined,
  rawUsage: unknown,
): CodexUsageTotals | undefined {
  if (typeof rawUsage !== 'object' || rawUsage === null || Array.isArray(rawUsage)) return prev;
  const usage = rawUsage as Record<string, unknown>;
  const input = nonNegative(usage.input_tokens);
  const cached = Math.min(nonNegative(usage.cached_input_tokens), input);
  const base = prev ?? { input: 0, cacheRead: 0, output: 0 };
  return {
    input: base.input + (input - cached),
    cacheRead: base.cacheRead + cached,
    output: base.output + nonNegative(usage.output_tokens),
  };
}
