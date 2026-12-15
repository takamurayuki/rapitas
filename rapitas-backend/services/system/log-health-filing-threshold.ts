/**
 * log-health-filing-threshold
 *
 * Chooses which grouped log problems the daily health check files as concerns.
 * A warn or error seen only once or twice in a day was most of the raw log-line
 * noise in the backlog (2026-12-05: 502 open, deleted); a fatal line is filed
 * even once. Not responsible for grouping or suppression (log-health-check.ts,
 * log-health-suppressions.ts).
 */

/** Occurrences in one run before a warn/error group becomes a concern. */
export const MIN_OCCURRENCES_TO_FILE = 3;

const FATAL_LEVEL = 60;

/**
 * Keep the groups worth filing, most severe and most frequent first.
 *
 * @param groups - Grouped log problems / グループ化したログの問題
 * @param max - Most groups to keep / 残す最大件数
 * @returns The groups to file, in filing order / 起票するグループ（起票順）
 */
export function selectGroupsToFile<T extends { level: number; count: number }>(
  groups: readonly T[],
  max: number,
): T[] {
  return groups
    .filter((g) => g.level >= FATAL_LEVEL || g.count >= MIN_OCCURRENCES_TO_FILE)
    .sort((a, b) => b.level - a.level || b.count - a.count)
    .slice(0, max);
}
