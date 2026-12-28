/**
 * test-triage-baseline
 *
 * Decides which currently-failing files also fail the same way before the change,
 * by running each of them at most twice in the baseline worktree (task 2361).
 * Not responsible for preparing that worktree — see test-triage.ts.
 */
import { existsSync } from 'fs';
import { join } from 'path';
import type { Comparison } from './failed-item-names';
import type { MeasuredFileResult } from './test-triage-measured';

/** Baseline comparison of the currently-failing files. */
export interface BaselineComparison {
  /** Files whose failure reproduced in both baseline runs. */
  baselineFailing: Set<string>;
  /** Files whose baseline runs disagreed or with a run that may not be compared. */
  unattributed: string[];
}

/** The mark of a run; an empty name list counts as none (`every` would accept it). */
function markOf(result: MeasuredFileResult): Comparison | undefined {
  const mark = result.comparison;
  return mark?.kind === 'item-names' && mark.names.length === 0 ? undefined : mark;
}

/** Load errors match each other; named failures need every current path, matched exactly. */
function matches(current: Comparison, baseline: Comparison): boolean {
  if (current.kind === 'bun-load-error') return baseline.kind === 'bun-load-error';
  if (baseline.kind !== 'item-names') return false;
  const before = new Set(baseline.names);
  return current.names.every((name) => before.has(name));
}

/**
 * Runs each failing file against the baseline. The second run happens only when
 * the first one reproduced the failure.
 *
 * @param failing - Failing files with their current results / 失敗ファイルと今の版の結果
 * @param baselineRoot - Project root inside the baseline worktree / 変更前の版の実行ルート
 * @param measure - Single-file runner / 1ファイルの実行器
 * @returns Reproduced files and files that cannot be decided / 再現したファイルと判定できないファイル
 */
export async function compareWithBaseline(
  failing: Map<string, MeasuredFileResult>,
  baselineRoot: string,
  measure: (file: string, projectRoot: string) => Promise<MeasuredFileResult>,
): Promise<BaselineComparison> {
  const baselineFailing = new Set<string>();
  const unattributed: string[] = [];
  for (const [file, current] of failing) {
    // NOTE: If the file doesn't exist in baseline the agent added it → new failure.
    if (!existsSync(join(baselineRoot, file))) continue;
    const first = await measure(file, baselineRoot);
    // Passing before the change decides it without any name: a new failure.
    if (!first.failed) continue;
    const now = markOf(current);
    const before = markOf(first);
    if (!now || !before) {
      unattributed.push(file);
      continue;
    }
    if (!matches(now, before)) continue;
    const second = await measure(file, baselineRoot);
    const again = second.failed ? markOf(second) : undefined;
    if (again && matches(now, again)) baselineFailing.add(file);
    else unattributed.push(file);
  }
  return { baselineFailing, unattributed };
}
