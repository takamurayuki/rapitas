/**
 * supervisor-pick
 *
 * The label the supervisor puts on a task it wants run next regardless of its priority
 * (2026-12-08: the supervisor chooses the improvement it judges most effective). Not
 * responsible for the filters a candidate must still pass (auto-run-selection).
 */

/** Task.labels entry that puts a task at the head of auto-run selection. */
export const SUPERVISOR_PICK_LABEL = 'supervisor-pick';

/**
 * Whether stored labels (a JSON string array) carry the supervisor pick.
 *
 * @param labels - Task.labels as stored / 保存されたラベル（JSON 配列の文字列）
 * @returns True when the pick label is present / 指名ラベルがあれば true
 */
export function isSupervisorPick(labels: string | null | undefined): boolean {
  if (!labels) return false;
  try {
    const parsed: unknown = JSON.parse(labels);
    return Array.isArray(parsed) && parsed.includes(SUPERVISOR_PICK_LABEL);
  } catch {
    return false;
  }
}

/**
 * Move picked candidates to the front, keeping the order within each group.
 *
 * @param ordered - Candidates in selection order / 選定順の候補
 * @returns Picks first, then the rest / 指名を先頭にした候補
 */
export function putSupervisorPicksFirst<T extends { labels?: string | null }>(ordered: T[]): T[] {
  const picks = ordered.filter((t) => isSupervisorPick(t.labels));
  if (picks.length === 0) return ordered;
  return [...picks, ...ordered.filter((t) => !isSupervisorPick(t.labels))];
}
