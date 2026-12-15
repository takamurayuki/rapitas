/**
 * phase-timeline/run-log/build-run-log-lines
 *
 * Joins the stored lines of an iteration's runs, adding run dividers and
 * diff-review juror headings. Not responsible for the live-stream source
 * choice or for transforming the lines for display.
 */
import type { PhaseIteration } from '../../../hooks/usePhaseTimeline';
import { transformLogsToSimple } from '../../../utils/log-message-transformer';
import type { LogTranslate } from '../../../utils/log-pattern-rules';

/**
 * The divider of a diff-review juror run. Jurors are numbered among themselves:
 * counting the verifier's run made two jurors read 2/3 and 3/3, as if three
 * reviews had run (user report, 2026-12-09).
 *
 * @param runs - Run metadata of the iteration / 実行ごとの情報
 * @param index - Position of the run in `runs` / 実行の位置
 * @param t - Translator scoped to `phaseTimeline` / 区切りの翻訳関数
 * @returns The divider line, null when the run is not a juror's / 区切り行
 */
export function reviewDividerLine(
  runs: PhaseIteration['runs'],
  index: number,
  t: LogTranslate,
): string | null {
  const review = runs?.[index]?.review;
  if (!review) return null;
  const unknown = t('reviewRunUnknown');
  return t('reviewRunDivider', {
    n: (runs ?? []).slice(0, index + 1).filter((run) => run.review).length,
    total: (runs ?? []).filter((run) => run.review).length,
    seat: review.seatId ?? unknown,
    model: review.model ?? unknown,
  });
}

/**
 * Concatenates per-run log lines with a divider before each later run that
 * has something to show.
 *
 * @param groups - Stored lines per run, in execution order / 実行ごとの保存行
 * @param runs - Run metadata aligned with `groups` / 実行ごとの情報
 * @param t - Translator scoped to `phaseTimeline` / 区切りの翻訳関数
 * @param liveLines - Live lines of the last run, empty when not running / 実行中の追加行
 * @returns Lines of all runs; a plain run with nothing to show is left out / 連結した行
 */
export function buildRunLogLines(
  groups: string[][],
  runs: PhaseIteration['runs'],
  t: LogTranslate,
  liveLines: string[],
): string[] {
  const total = groups.length;
  return groups.flatMap((group, i) => {
    const review = runs?.[i]?.review;
    // NOTE: A diff-review juror run writes no log lines (its result is one JSON
    // line in `output`), so its divider names the seat and model and the
    // verdict follows, instead of an empty 「実行 2/3」 (2026-11-26).
    const header = reviewDividerLine(runs, i, t);
    if (review && header !== null) {
      const unknown = t('reviewRunUnknown');
      const result = t('reviewRunResult', {
        verdict: review.verdict ?? unknown,
        findings: review.findings ?? unknown,
      });
      return [header, result, ...group];
    }
    if (total <= 1) return group;
    // Decided on the transformed result: a run can have stored lines that the
    // view removes entirely, which would leave a bare divider. The live lines
    // belong to the last run, so they count towards it.
    const shown = i === total - 1 ? [...group, ...liveLines] : group;
    if (transformLogsToSimple(shown).length === 0) return [];
    // Divider only BETWEEN runs — a leading "実行 1/N" line is just noise.
    // `n` stays the run's own position even when earlier runs are left out.
    return i > 0 ? [t('runDivider', { n: i + 1, total }), ...group] : group;
  });
}
