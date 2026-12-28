/**
 * failed-item-names
 *
 * The single rule, for every runner, on whether the failed item names of one report
 * can be compared between two versions (task 2361). Not responsible for reading
 * reports or comparing versions.
 */
import { resolve } from 'path';

/** One item of a report, whatever its outcome. */
export interface ReportItem {
  /** Full path from parent to child, as used in the comparison key. */
  path: string[];
  /** The same names with the report's escaping undone, for the file-path check. */
  titles: string[];
  failed: boolean;
}

/** Failed item keys of one report and whether they can be compared. */
export interface FailedNames {
  names: string[];
  ambiguous: boolean;
}

/** Present only on a failed run that may be compared with another version. */
export type Comparison = { kind: 'item-names'; names: string[] } | { kind: 'bun-load-error' };

/** A run whose failed item list cannot be confirmed complete: none of it is used. */
export const UNCOMPARABLE: FailedNames = { names: [], ambiguous: true };

/**
 * Keys the failed items. They are not comparable when a failed path appears on more
 * than one item of the report, or any name equals the test file's path. Both cases
 * end up indeterminate instead of being guessed at.
 *
 * @param items - Every item of the report / レポートの全項目
 * @param cwd - Directory the test ran in / 実行ディレクトリ
 * @param file - The test file that was run / 実行したテストファイル
 * @returns Failed keys and the ambiguity flag / 失敗項目と比較不能の印
 */
export function comparableNames(items: ReportItem[], cwd: string, file: string): FailedNames {
  const seen = new Map<string, number>();
  for (const item of items) {
    const key = JSON.stringify(item.path);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const names = items.filter((item) => item.failed).map((item) => JSON.stringify(item.path));
  const target = resolve(cwd, file);
  const ambiguous =
    names.some((name) => seen.get(name)! > 1) ||
    items.some((item) => item.titles.some((title) => resolve(cwd, title) === target));
  return { names, ambiguous };
}
