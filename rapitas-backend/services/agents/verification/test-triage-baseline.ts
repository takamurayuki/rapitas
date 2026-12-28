/**
 * test-triage-baseline
 *
 * Decides which currently-failing files also fail the same way before the change,
 * by running each of them at most twice in the baseline worktree (task 2361).
 * Not responsible for preparing that worktree — see test-triage.ts.
 */
import { existsSync } from 'fs';
import { join } from 'path';
import type { MeasuredFileResult } from './test-triage-measured';

/** Baseline comparison of the currently-failing files. */
export interface BaselineComparison {
  /** Files whose failure reproduced in both baseline runs. */
  baselineFailing: Set<string>;
  /** Files whose two baseline runs disagreed. */
  unattributed: string[];
}

/**
 * True when the baseline run failed and covers every currently-failing item.
 * Items are compared by count; a named failure never matches an unnamed one.
 */
function reproduces(current: MeasuredFileResult, baseline: MeasuredFileResult): boolean {
  if (!baseline.failed) return false;
  const now = current.failedNames ?? [];
  const before = baseline.failedNames ?? [];
  if (now.length === 0 || before.length === 0) return now.length === before.length;
  const left = new Map<string, number>();
  for (const name of before) left.set(name, (left.get(name) ?? 0) + 1);
  return now.every((name) => {
    const count = left.get(name) ?? 0;
    left.set(name, count - 1);
    return count > 0;
  });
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
    if (!reproduces(current, await measure(file, baselineRoot))) continue;
    if (reproduces(current, await measure(file, baselineRoot))) baselineFailing.add(file);
    else unattributed.push(file);
  }
  return { baselineFailing, unattributed };
}
