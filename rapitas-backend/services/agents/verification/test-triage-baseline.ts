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
  /** Files whose baseline runs disagreed or whose item names cannot be compared. */
  unattributed: string[];
}

/**
 * True when every currently-failing item path is among the baseline's, matched
 * exactly. A named failure never matches an unnamed one.
 */
function covers(current: MeasuredFileResult, baseline: MeasuredFileResult): boolean {
  const now = current.failedNames ?? [];
  const before = new Set(baseline.failedNames);
  if (now.length === 0 || before.size === 0) return now.length === before.size;
  return now.every((name) => before.has(name));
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
    if (current.ambiguousNames || first.ambiguousNames) {
      unattributed.push(file);
      continue;
    }
    if (!covers(current, first)) continue;
    // Matching unnamed failures count only when every run is a confirmed Bun load error.
    if (current.unnamedUnconfirmed || first.unnamedUnconfirmed) {
      unattributed.push(file);
      continue;
    }
    const second = await measure(file, baselineRoot);
    const usable = second.failed && !second.ambiguousNames && !second.unnamedUnconfirmed;
    if (usable && covers(current, second)) baselineFailing.add(file);
    else unattributed.push(file);
  }
  return { baselineFailing, unattributed };
}
